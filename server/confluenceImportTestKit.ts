/**
 * For the tests of what a Confluence import may write: a stub wiki on loopback, three people, a private space, and the
 * routes with the hooks of production. The wiki needs FOLIO_CONFLUENCE_PRIVATE_HOSTS, set for the time of the file.
 */
import * as fs from 'node:fs/promises';
import * as http from 'node:http';
import type { AddressInfo } from 'node:net';
import * as os from 'node:os';
import * as path from 'node:path';
import Fastify, { type FastifyInstance } from 'fastify';
import * as fastifyCookieModule from '@fastify/cookie';
import { afterAll, afterEach, beforeAll, beforeEach, expect, vi } from 'vitest';
import type { ImportJob, User } from '../shared/contracts.js';
import * as authStore from './auth/store.js';
import * as session from './auth/session.js';
import { getJob } from './confluenceImport.js';
import { query } from './db/pool.js';
import { deleteTestSpace, setUpTestSchema } from './db/testSchema.js';
import { HttpError } from './errors.js';
import { registerProtectedRoutes } from './protectedRoutes.js';
import * as storage from './storage.js';

export const ORIGINAL = 'Original text.';
export const IMPORTED = 'Imported text.';

/** A wiki with one root page (id 1), its children (ids 2, 3, ...), the children of page 2 (ids 20, 21, ...) and one whiteboard (id 9). */
export class StubWiki {
  rootTitle = 'Imported root';
  children: string[] = [];
  grandchildren: string[] = [];
  boardTitle = 'Board';
  /** Id of the wiki page a link on the board points to. */
  boardLinkTo: number | undefined;
  /** Awaited before the content of a page (or the board) is answered: what happens while an import runs. */
  beforeContent: () => Promise<void> = async () => undefined;
  text = IMPORTED;
  private readonly server = http.createServer((req, res) => void this.answer(req, res));

  async start(): Promise<void> {
    await new Promise<void>((resolve) => this.server.listen(0, '127.0.0.1', resolve));
  }
  async stop(): Promise<void> {
    this.server.closeAllConnections();
    await new Promise((resolve) => this.server.close(resolve));
  }
  get base(): string {
    return `http://127.0.0.1:${(this.server.address() as AddressInfo).port}/wiki`;
  }

  private async answer(req: http.IncomingMessage, res: http.ServerResponse): Promise<void> {
    const { pathname } = new URL(req.url ?? '/', 'http://internal');
    const chunks: Buffer[] = [];
    for await (const chunk of req) chunks.push(chunk as Buffer);
    const json = (body: unknown) => res.setHeader('Content-Type', 'application/json').end(JSON.stringify(body));

    const content = /^\/wiki\/rest\/api\/content\/(\d+)(\/child\/(?:page|attachment))?$/.exec(pathname);
    if (content) {
      const id = Number(content[1]);
      if (content[2] === '/child/attachment') return void json({ results: [] });
      if (content[2] === '/child/page') {
        const [first, titles] = id === 1 ? [2, this.children] : id === 2 ? [20, this.grandchildren] : [0, []];
        const results = titles.map((title, i) => ({ id: String(first + i), title }));
        return void json({ results, size: results.length });
      }
      await this.beforeContent();
      return void json({
        id: String(id),
        title: id === 1 ? this.rootTitle : id >= 20 ? this.grandchildren[id - 20] : this.children[id - 2],
        ancestors: id === 1 ? [] : [{ id: id >= 20 ? '2' : '1' }],
        body: { export_view: { value: `<p>${this.text}</p>` } },
      });
    }
    if (pathname === '/wiki/api/v2/whiteboards/9') return void json({ id: '9', title: this.boardTitle });
    if (pathname === '/gateway/api/graphql') {
      if (Buffer.concat(chunks).toString().includes('tenantContexts(')) return void json({ data: { tenantContexts: [{ cloudId: 'cloud-1' }] } });
      await this.beforeContent();
      const sticky = { id: 's', type: 'sticky', zIndex: 1, geometry: { position: { x: 100, y: 100 }, size: { x: 160, y: 120 } }, fontScale: 1 };
      const link = { id: 'l', type: 'smartLink', zIndex: 2, geometry: { position: { x: 100, y: 300 }, size: { x: 400, y: 40 } }, url: `${this.base}/spaces/DOCS/pages/${this.boardLinkTo}/Linked` };
      const nodes = this.boardLinkTo === undefined ? { s: sticky } : { s: sticky, l: link };
      const value = JSON.stringify({ version: 1, type: 'whiteboard', nodes, edges: {} });
      return void json({ data: { confluence: { whiteboard: { title: this.boardTitle, body: { whiteboardDocFormat: { representation: 'WHITEBOARD_DOC_FORMAT', value } } } } } });
    }
    res.statusCode = 404;
    json({ message: 'not found' });
  }
}

export type Who = Record<string, string>;
export interface Person {
  user: User;
  cookie: string;
}
export const as = (who: Person): Who => ({ cookie: who.cookie });

/** Call once at the top of a describe block; the fields are set before each test. */
export function importTestKit() {
  let teardown: () => Promise<void>;
  let app: FastifyInstance;
  const kit = {
    wiki: undefined as unknown as StubWiki,
    owner: undefined as unknown as Person,
    editor: undefined as unknown as Person,
    /** Signed in, a member of no space. */
    stranger: undefined as unknown as Person,
    /** A private space: `owner` administers it, `editor` edits it. */
    team: '',
    /** A folder outside the folder of the spaces. */
    outside: '',
  };

  const call = (method: 'GET' | 'POST' | 'PUT' | 'PATCH' | 'DELETE', url: string, headers: Who, payload?: Record<string, unknown>) =>
    app.inject({ method, url, headers, ...(payload ? { payload } : {}) });
  /** Starts an import and waits for its end. A refusal is an answer, a server error is not. */
  const importInto = async (headers: Who, target: Record<string, unknown>, source: 'page' | 'board' = 'page') => {
    const res = await call('POST', '/api/import/confluence', headers, {
      pageUrl: source === 'page' ? `${kit.wiki.base}/spaces/DOCS/pages/1/Root` : `${kit.wiki.base}/spaces/DOCS/whiteboard/9`,
      auth: { kind: 'basic', token: 'stub-token', email: 'importer@example.com' },
      ...target,
    });
    expect([201, 400, 403, 404, 409], res.body).toContain(res.statusCode);
    if (res.statusCode !== 201) return { status: res.statusCode, job: undefined };
    const { id } = res.json() as ImportJob;
    const job = await vi.waitFor(
      () => {
        const now = getJob(id)!;
        if (now.status !== 'done' && now.status !== 'error') throw new Error(`the import is still ${now.status}`);
        return now;
      },
      { timeout: 30_000, interval: 25 },
    );
    return { status: res.statusCode, job };
  };
  const addPage = async (parentPath: string, title: string) => {
    const page = await storage.createPage({ space: kit.team, parentPath, title, kind: 'doc' });
    await storage.writeDocBody(page.id, `# ${title}\n\n${ORIGINAL}\n`);
    return page;
  };
  const read = async (id: string, who = kit.owner) => (await call('GET', `/api/pages/${id}`, as(who))).body;
  const restrict = async (id: string) => {
    expect((await call('PUT', `/api/pages/${id}/access`, as(kit.owner), { visibility: 'restricted', grants: [] })).statusCode).toBe(200);
  };
  const filesOf = async (space: string) => (await fs.readdir(storage.getSpaceDir(space), { recursive: true })).filter((f) => !f.startsWith('.git')).sort();

  beforeAll(async () => {
    vi.stubEnv('FOLIO_CONFLUENCE_PRIVATE_HOSTS', '127.0.0.1');
    teardown = await setUpTestSchema();
    const person = async (name: string): Promise<Person> => {
      const user = await authStore.createUser({ email: `${name}@acme.example`, name, passwordHash: 'x', isAdmin: false });
      return { user, cookie: `${session.SESSION_COOKIE_NAME}=${(await authStore.createSession(user.id)).token}` };
    };
    kit.owner = await person('owner');
    kit.editor = await person('editor');
    kit.stranger = await person('stranger');
    app = Fastify();
    app.decorateRequest('authUser', null);
    app.setErrorHandler((err, _request, reply) =>
      reply.status(err instanceof HttpError ? err.status : 500).send({ error: err instanceof Error ? err.message : 'internal error' }),
    );
    await app.register(fastifyCookieModule.default);
    await app.register(async (scope) => registerProtectedRoutes(scope));
    await app.ready();
  });

  beforeEach(async () => {
    kit.wiki = new StubWiki();
    await kit.wiki.start();
    kit.team = (await storage.createSpace(`Team ${Date.now()}`, kit.owner.user.id)).slug;
    await authStore.setMembership(kit.team, kit.owner.user.id, 'admin');
    await authStore.setMembership(kit.team, kit.editor.user.id, 'editor');
    kit.outside = await fs.mkdtemp(path.join(os.tmpdir(), 'folio-import-'));
  });

  afterEach(async () => {
    await kit.wiki.stop();
    for (const { slug } of await query<{ slug: string }>('SELECT slug FROM spaces')) await deleteTestSpace(slug);
    await query('DELETE FROM confluence_credentials');
    await fs.rm(kit.outside, { recursive: true, force: true });
  });

  afterAll(async () => {
    await app?.close();
    await teardown?.();
    vi.unstubAllEnvs();
  });
  return Object.assign(kit, { call, importInto, addPage, read, restrict, filesOf });
}
