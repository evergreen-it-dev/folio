/**
 * The id in a page file that arrives by git is a claim: a restricted page that has this id keeps it, and its restriction,
 * also while that page is on the scan-ignore list. Real PG, files and git, through the
 * routes as server/index.ts mounts them and /mcp with a personal token.
 */
import { execFile } from 'node:child_process';
import * as fs from 'node:fs/promises';
import * as os from 'node:os';
import * as path from 'node:path';
import { promisify } from 'node:util';
import Fastify, { type FastifyInstance } from 'fastify';
import * as fastifyCookieModule from '@fastify/cookie';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import type { TreeNode, User } from '../shared/contracts.js';
import { serializeFormFile } from '../shared/forms/codec.js';
import { serializeTableFile } from '../shared/tables/codec.js';
import * as authStore from './auth/store.js';
import * as session from './auth/session.js';
import * as collab from './collab.js';
import { query } from './db/pool.js';
import { deleteTestSpace, setUpTestSchema } from './db/testSchema.js';
import { HttpError } from './errors.js';
import { registerFileRoutes } from './fileAccess.js';
import * as git from './git.js';
import * as gitSync from './gitSync.js';
import { registerMcpRoutes } from './mcpRoutes.js';
import { registerProtectedRoutes } from './protectedRoutes.js';
import * as storage from './storage.js';

git.__allowLocalRepoPathsForTests();
vi.setConfig({ testTimeout: 60_000, hookTimeout: 60_000 });

const run = promisify(execFile);
const COMMITTER = { name: 'Remote', email: 'remote@acme.example' };
/** One word in every page of the closed section (for search), and one per page (to know whose text was served). */
const WORD = 'quartzword';
const TEXT = { plans: 'text-of-plans', alpha: 'text-of-alpha', beta: 'text-of-beta' };
const SECTION = Object.values(TEXT);
const body = (title: string, text: string) => `# ${title}\n\n${WORD} ${text}\n`;

type Who = 'owner' | 'editor';

describe('a file that arrives by git with the id of a restricted page', () => {
  let teardown: () => Promise<void>;
  let app: FastifyInstance;
  let tmp: string;
  let seq = 0;
  const spaces: string[] = [];
  const users = {} as Record<Who, User>;
  const cookie = {} as Record<Who, string>;
  const token = {} as Record<Who, string>;

  const call = (method: 'GET' | 'POST' | 'PUT' | 'PATCH' | 'DELETE', url: string, who?: Who, payload?: object) =>
    app.inject({ method, url, headers: who ? { cookie: cookie[who] } : {}, ...(payload ? { payload } : {}) });
  /** The same, for a step of the scenario that has to succeed. */
  async function ok(method: Parameters<typeof call>[0], url: string, who: Who, payload?: object) {
    const res = await call(method, url, who, payload);
    expect(res.statusCode, `${method} ${url}: ${res.body}`).toBeLessThan(300);
    return res.json();
  }
  async function mcp(who: Who, name: string, args: object): Promise<{ isError: boolean; text: string }> {
    const res = await app.inject({
      method: 'POST',
      url: '/mcp',
      headers: { authorization: `Bearer ${token[who]}`, accept: 'application/json, text/event-stream' },
      payload: { jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name, arguments: args } },
    });
    const { result } = JSON.parse(/^data: (.*)$/m.exec(res.body)![1]) as { result: { isError?: boolean; content: unknown } };
    return { isError: Boolean(result.isError), text: JSON.stringify(result.content) };
  }

  const pageRows = (space: string) => query<{ id: string; path: string; text: string }>("SELECT id, path, COALESCE(plain_text, '') AS text FROM pages_index WHERE space_slug = $1", [space]);

  /** Which pages of the closed section `who` gets from the page API, the tree, search and MCP read_page. */
  async function reach(space: string, who: Who) {
    const rows = await pageRows(space);
    const textsOf = (ids: Set<string>) => SECTION.filter((text) => rows.some((row) => ids.has(row.id) && row.text.includes(text)));
    const flat = (nodes: TreeNode[]): string[] => nodes.flatMap((node) => [node.id, ...flat(node.children)]);
    const pages: string[] = [];
    const read: string[] = [];
    for (const row of rows) {
      const page = await call('GET', `/api/pages/${row.id}`, who);
      if (page.statusCode === 200) pages.push(page.body);
      const viaMcp = await mcp(who, 'read_page', { id: row.id });
      if (!viaMcp.isError) read.push(viaMcp.text);
    }
    const hits = (await ok('GET', `/api/search?q=${WORD}&space=${space}`, who)).hits as Array<{ id: string }>;
    return {
      page: SECTION.filter((text) => pages.some((p) => p.includes(text))),
      tree: textsOf(new Set(flat((await ok('GET', `/api/spaces/${space}/tree`, who)).tree))),
      search: textsOf(new Set(hits.map((hit) => hit.id))),
      mcp: SECTION.filter((text) => read.some((p) => p.includes(text))),
    };
  }
  const NOTHING = { page: [], tree: [], search: [], mcp: [] };

  async function join(space: string) {
    spaces.push(space);
    await authStore.setMembership(space, users.owner.id, 'admin');
    await authStore.setMembership(space, users.editor.id, 'editor');
  }
  async function newDoc(space: string, parentPath: string, title: string, text: string): Promise<string> {
    const { id } = await ok('POST', '/api/pages', 'owner', { space, parentPath, title, kind: 'doc' });
    await ok('PUT', `/api/pages/${id}`, 'owner', { markdown: body(title, text) });
    return id;
  }
  const restrict = (id: string) => ok('PUT', `/api/pages/${id}/access`, 'owner', { visibility: 'restricted', grants: [] });

  beforeAll(async () => {
    teardown = await setUpTestSchema();
    collab.initCollab();
    tmp = await fs.mkdtemp(path.join(os.tmpdir(), 'folio-claim-'));
    app = Fastify();
    app.decorateRequest('authUser', null);
    app.setErrorHandler((err, _request, reply) => {
      if (err instanceof HttpError) return reply.status(err.status).send({ error: err.message });
      return reply.status((err as { statusCode?: number }).statusCode ?? 500).send({ error: err instanceof Error ? err.message : 'internal error' });
    });
    await app.register(fastifyCookieModule.default);
    await app.register(registerFileRoutes);
    registerMcpRoutes(app);
    await app.register(async (scope) => registerProtectedRoutes(scope));
    await app.ready();
    for (const who of ['owner', 'editor'] as const) {
      users[who] = await authStore.createUser({ email: `claim-${who}-${Date.now()}@acme.example`, name: who, passwordHash: 'x', isAdmin: false });
      cookie[who] = `${session.SESSION_COOKIE_NAME}=${(await authStore.createSession(users[who].id)).token}`;
      token[who] = (await authStore.createApiToken(users[who].id, 'claim', ['read', 'write'])).token;
    }
  });
  afterAll(async () => {
    await gitSync.flushAllPendingSyncs().catch(() => undefined);
    await app?.close();
    for (const space of spaces) await deleteTestSpace(space).catch(() => undefined);
    await teardown();
    await fs.rm(tmp, { recursive: true, force: true });
  });

  const INCOMING: Record<string, (id: string) => [file: string, content: string]> = {
    table: (id) => [
      'incoming.table.md',
      serializeTableFile({
        meta: { id, version: 1, rowIds: 'none' },
        columns: [{ id: 'name', name: 'Name', type: 'text' }],
        views: [],
        rows: [],
        head: '# Incoming\n\n',
        tail: '',
      } as unknown as Parameters<typeof serializeTableFile>[0]),
    ],
    form: (id) => ['incoming.form.md', serializeFormFile({ meta: { id, version: 1 }, table: 'answers.table.md', title: 'Incoming', public: false, fields: [], body: '' })],
    board: (id) => ['incoming.excalidraw.svg', storage.withBoardId('<svg xmlns="http://www.w3.org/2000/svg"></svg>\n', id)],
  };
  const sh = async (cwd: string, ...args: string[]) => (await run('git', args, { cwd })).stdout;
  const sync = async (space: string) => expect((await ok('POST', `/api/spaces/${space}/sync`, 'editor')).git).toMatchObject({ status: 'clean' });

  /** A connected space with the closed section; the page was open and synced once, so the remote's history has its id. */
  async function connectedSection(name: string, kind: 'doc' | 'table' = 'doc') {
    const bare = path.join(tmp, `${name}.git`);
    const clone = path.join(tmp, `${name}-clone`);
    await run('git', ['init', '--bare', '-b', 'main', bare]);
    // An empty remote gives a space whose files carry their ids (a repository with content gives a light footprint).
    const { slug: space } = await storage.createSpaceFromRepo({ name: `Claim git ${Date.now()} ${++seq}`, repoUrl: bare, branch: 'main', rootPath: '', createdBy: null });
    await join(space);
    const plans = kind === 'doc' ? await newDoc(space, '', 'Plans', 'an early draft') : (await ok('POST', '/api/pages', 'owner', { space, parentPath: '', title: 'Plans', kind })).id;
    await sync(space);
    await git.clone(bare, clone, 'main');
    expect(await fs.readFile(path.join(clone, kind === 'doc' ? 'plans.md' : 'plans.table.md'), 'utf8')).toContain(plans);
    await restrict(plans);
    if (kind === 'doc') await ok('PUT', `/api/pages/${plans}`, 'owner', { markdown: body('Plans', TEXT.plans) });
    await newDoc(space, 'plans', 'Alpha', TEXT.alpha);
    await newDoc(space, 'plans', 'Beta', TEXT.beta);
    await sync(space);
    const remoteFiles = async () => (await sh(bare, 'ls-tree', '-r', '--name-only', 'main')).split('\n');
    expect((await remoteFiles()).filter((rel) => rel.startsWith('plans'))).toEqual([]);
    expect((await reach(space, 'owner')).page).toEqual(kind === 'doc' ? SECTION : [TEXT.alpha, TEXT.beta]);
    expect(await reach(space, 'editor')).toEqual(NOTHING);
    const pushFile = async ([file, content]: [string, string]) => {
      await sh(clone, 'pull', '-q');
      await fs.writeFile(path.join(clone, file), content);
      await git.commitAll(clone, 'incoming', COMMITTER);
      await git.push(clone, 'main');
    };
    return { space, id: plans, bare, remoteFiles, pushFile };
  }

  it.each(Object.keys(INCOMING))('takes nothing over (%s): page and children stay closed and out of git', async (kind) => {
    const { space, id, bare, remoteFiles, pushFile } = await connectedSection(kind);
    await pushFile(INCOMING[kind](id));

    await sync(space);
    expect.soft(await reach(space, 'editor'), 'after the sync that brings the file').toEqual(NOTHING);
    // Anybody's next edit, and the next sync.
    const note = await ok('POST', '/api/pages', 'editor', { space, parentPath: '', title: 'Note', kind: 'doc' });
    await ok('POST', `/api/pages/${note.id}/slug`, 'editor', { slug: 'note-2' });
    await sync(space);
    expect.soft(await reach(space, 'editor'), 'after the next full scan').toEqual(NOTHING);
    expect.soft((await remoteFiles()).filter((rel) => rel.startsWith('plans'))).toEqual([]);
    const history = await sh(bare, 'log', '-p', '--all');
    expect.soft(SECTION.filter((text) => history.includes(text)), 'texts in the history of the remote').toEqual([]);
    expect((await pageRows(space)).map((row) => row.path)).toContain('plans.md');
  });

  it.each(['doc', 'table'])('takes nothing over while that page is on the scan-ignore list (%s): the section is closed when the list is put back', async (kind) => {
    const { space, id, pushFile } = await connectedSection(`ignored-${kind}`);
    const ignore = (scanIgnore: string[]) => ok('PATCH', `/api/spaces/${space}/scan-settings`, 'owner', { scanIgnore });
    // Control: the list alone changes nothing.
    await ignore(['plans.md', 'plans/']);
    expect(await reach(space, 'editor')).toEqual(NOTHING);
    await ignore([]);
    expect(await reach(space, 'editor')).toEqual(NOTHING);

    await ignore(['plans.md', 'plans/']);
    await pushFile(kind === 'doc' ? ['incoming.md', `---\nid: ${id}\n---\n# Incoming\n`] : INCOMING[kind](id));
    await sync(space);
    await ignore([]);
    expect(await reach(space, 'editor')).toEqual(NOTHING);
  });

  it('takes nothing over from a restricted table that was on the scan-ignore list, over several full scans', async () => {
    const { space, id, pushFile } = await connectedSection('ignored-parent', 'table');
    const ignore = (scanIgnore: string[]) => ok('PATCH', `/api/spaces/${space}/scan-settings`, 'owner', { scanIgnore });
    await ignore(['plans.table.md', 'plans/']);
    await pushFile(INCOMING.table(id));
    await sync(space);
    await ignore([]);
    const note = await ok('POST', '/api/pages', 'editor', { space, parentPath: '', title: 'Note', kind: 'doc' });
    // Two files with one id take turns: the one without an index row is read again by the next full scan.
    for (const slug of ['note-2', 'note-3', 'note-4']) {
      await ok('POST', `/api/pages/${note.id}/slug`, 'editor', { slug }); // runs a full scan
      expect.soft(await reach(space, 'editor'), slug).toEqual(NOTHING);
    }
  });

  it('takes nothing over with front matter that YAML cannot parse, at the path a restricted page of that kind was renamed from (its id is derived from that path)', async () => {
    const { space, pushFile } = await connectedSection('unparseable');
    const unparseable = (text: string) => `---\ntitle: Fix: login\n---\n${body('First', text)}`;
    await pushFile(['first.md', unparseable('an early draft')]);
    await sync(space);
    const id = (await storage.getEntryIdByExactPath(space, 'first.md'))!;
    await ok('POST', `/api/pages/${id}/slug`, 'owner', { slug: 'handbook' });
    await sync(space);
    await restrict(id);
    await newDoc(space, 'handbook', 'Gamma', TEXT.alpha);
    await sync(space);
    expect(await reach(space, 'editor')).toEqual(NOTHING);

    await pushFile(['first.md', unparseable('another page')]);
    await sync(space);
    expect((await pageRows(space)).map((row) => row.path)).toContain('first.md');
    expect(await reach(space, 'editor')).toEqual(NOTHING);
  });

  it('nor does a page made with that id over the API while the restricted page is on the scan-ignore list', async () => {
    const { space, id } = await connectedSection('created');
    const ignore = (scanIgnore: string[]) => ok('PATCH', `/api/spaces/${space}/scan-settings`, 'owner', { scanIgnore });
    // Shut while the page is indexed.
    const create = () => call('POST', '/api/pages', 'editor', { id, space, parentPath: '', title: 'Mine', kind: 'doc' });
    expect((await create()).statusCode).toBeGreaterThanOrEqual(400);
    await ignore(['plans.md', 'plans/']);
    expect([201, 400, 403, 404, 409]).toContain((await create()).statusCode);
    await ignore([]);
    expect(await reach(space, 'editor')).toEqual(NOTHING);
  });
});
