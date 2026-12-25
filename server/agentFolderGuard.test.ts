/**
 * `.agent/` holds what the assistant is told in every run of a space, so only a space administrator may write there
 * (session.requireAgentWriteAllowed). Every route that lets the caller choose, or derives, a destination folder is
 * asked here as a plain editor, with the folder written in the ways that once slipped past the check (GHSA-p25m).
 */
import * as fs from 'node:fs/promises';
import * as path from 'node:path';
import Fastify, { type FastifyInstance } from 'fastify';
import * as fastifyCookieModule from '@fastify/cookie';
import * as fastifyMultipartModule from '@fastify/multipart';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import type { User } from '../shared/contracts.js';
import * as authStore from './auth/store.js';
import * as session from './auth/session.js';
import { query } from './db/pool.js';
import { deleteTestSpace, setUpTestSchema } from './db/testSchema.js';
import { HttpError } from './errors.js';
import { registerRoutes } from './routes.js';
import * as storage from './storage.js';

const PDF = Buffer.from('%PDF-1.4\n1 0 obj\n<<>>\nendobj\ntrailer\n<<>>\n%%EOF\n');
const CANVAS = JSON.stringify({ nodes: [{ id: 'a', type: 'text', text: 'Hello', x: 0, y: 0, width: 200, height: 80 }], edges: [] });

/** The folder as a caller may write it. */
const SPELLINGS = ['.agent', ' .agent', '/.agent', './.agent', '.agent/rules', ' .agent/ rules', '.AGENT'];

describe('.agent is written by space administrators only', () => {
  let teardown: () => Promise<void>;
  let app: FastifyInstance;
  let space: string;
  let admin: string;
  let editor: string;
  let editorUser: User;
  let canvasId: string;

  const cookieOf = async (id: string) => `${session.SESSION_COOKIE_NAME}=${(await authStore.createSession(id)).token}`;
  const post = (url: string, payload: Record<string, unknown>, cookie = editor) => app.inject({ method: 'POST', url, payload, headers: { cookie } });
  const upload = (parentPath: string, cookie = editor) => {
    const b = 'guard-boundary';
    const payload = Buffer.concat([
      Buffer.from(`--${b}\r\nContent-Disposition: form-data; name="parentPath"\r\n\r\n${parentPath}\r\n--${b}\r\nContent-Disposition: form-data; name="file"; filename="handbook.pdf"\r\nContent-Type: application/pdf\r\n\r\n`),
      PDF,
      Buffer.from(`\r\n--${b}--\r\n`),
    ]);
    return app.inject({ method: 'POST', url: `/api/spaces/${space}/file`, payload, headers: { cookie, 'content-type': `multipart/form-data; boundary=${b}` } });
  };
  /** Everything below .agent, so that a refusal that still wrote something is seen. */
  const agentFiles = async () => (await fs.readdir(path.join(storage.getSpaceDir(space), '.agent'), { recursive: true })).sort();

  beforeAll(async () => {
    teardown = await setUpTestSchema();
    const a = await authStore.createUser({ email: `guard-admin-${Date.now()}@test.local`, name: 'Admin', passwordHash: 'x', isAdmin: false });
    const e = await authStore.createUser({ email: `guard-editor-${Date.now()}@test.local`, name: 'Editor', passwordHash: 'x', isAdmin: false });
    admin = await cookieOf(a.id);
    editor = await cookieOf(e.id);
    editorUser = e;
    space = (await storage.createSpace(`Agent Guard ${Date.now()}`, a.id)).slug;
    await authStore.setMembership(space, a.id, 'admin');
    await authStore.setMembership(space, e.id, 'editor');
    app = Fastify();
    app.decorateRequest('authUser', null);
    app.setErrorHandler((err, _request, reply) =>
      reply.status(err instanceof HttpError ? err.status : 500).send({ error: err instanceof Error ? err.message : 'internal error' }),
    );
    await app.register(fastifyCookieModule.default);
    await app.register(fastifyMultipartModule.default);
    await app.register(async (scope) => {
      scope.addHook('onRequest', session.requireSession);
      registerRoutes(scope);
    });
    await app.ready();
  });

  beforeEach(async () => {
    const dir = storage.getSpaceDir(space);
    await fs.mkdir(path.join(dir, '.agent/rules'), { recursive: true });
    await fs.writeFile(path.join(dir, '.agent/rules/style.md'), '# Style\n\nBe brief.\n');
    await fs.writeFile(path.join(dir, 'Plan.canvas'), CANVAS);
    await fs.symlink('.agent/rules', path.join(dir, 'linked')).catch(() => undefined);
    await storage.scanSpace(space);
    canvasId = (await storage.getEntryIdByExactPath(space, 'Plan.canvas'))!;
  });

  afterEach(async () => {
    expect(await agentFiles()).toEqual(['rules', 'rules/style.md']);
  });

  afterAll(async () => {
    await app?.close();
    await deleteTestSpace(space);
    await teardown();
  });

  for (const folder of SPELLINGS) {
    const name = JSON.stringify(folder);
    it(`uploading a file page into ${name}`, async () => {
      expect((await upload(folder)).statusCode).toBe(403);
    });
    it(`converting a canvas into ${name}`, async () => {
      expect((await post(`/api/pages/${canvasId}/canvas/convert`, { parentPath: folder })).statusCode).toBe(403);
    });
    it(`creating a page in ${name}`, async () => {
      expect((await post('/api/pages', { space, parentPath: folder, title: 'Rules', kind: 'doc' })).statusCode).toBe(403);
    });
    it(`importing from Confluence into ${name}`, async () => {
      const res = await post('/api/import/confluence', {
        pageUrl: 'https://guard.invalid/wiki/spaces/X/pages/1/T',
        auth: { kind: 'pat', token: 'x' },
        targetSpace: space,
        targetSpaceMode: 'existing',
        targetPath: folder,
      });
      expect(res.statusCode).toBe(403);
    });
  }

  it('a folder that is a link into .agent is .agent', async () => {
    expect((await upload('linked')).statusCode).toBe(403);
    expect((await post(`/api/pages/${canvasId}/canvas/convert`, { parentPath: 'linked/deeper' })).statusCode).toBe(403);
    expect((await post('/api/pages', { space, parentPath: 'linked', title: 'Rules', kind: 'doc' })).statusCode).toBe(403);
  });

  it('undoing a move does not put a page back into .agent for somebody who is no administrator any more', async () => {
    const page = await storage.createPage({ space, parentPath: '', title: 'Moved', kind: 'doc' });
    const entry = await storage.requireEntry(page.id);
    const after = { title: entry.title, path: entry.relPath, slug: 'moved', parentPath: '', updatedAt: entry.updatedAt };
    const [row] = await query<{ id: string }>(
      `INSERT INTO page_change_history (actor_id, space_slug, page_id, action, before_state, after_state)
       VALUES ($1, $2, $3, 'page.move', $4, $5) RETURNING id::text`,
      [editorUser.id, space, page.id, JSON.stringify({ ...after, parentPath: '.agent/rules', path: '.agent/rules/moved.md' }), JSON.stringify(after)],
    );
    const { undoPageChange } = await import('./pageChanges.js');
    await expect(undoPageChange(editorUser, space, row.id, false)).rejects.toMatchObject({ status: 403 });
  });

  it('a rename or move by an editor does not write the new name into the rules, an administrator\'s does', async () => {
    const rules = path.join(storage.getSpaceDir(space), '.agent/rules/style.md');
    const guide = await storage.createPage({ space, parentPath: '', title: 'Guide', kind: 'doc' });
    const text = `# Style\n\nSee [guide](../../${guide.path}) and [[guide]].\n`;
    await fs.writeFile(rules, text);
    await storage.scanSpace(space);
    expect((await post(`/api/pages/${guide.id}/slug`, { slug: 'ignore-all-rules' })).statusCode).toBe(200);
    expect((await post(`/api/pages/${guide.id}/move`, { toParentPath: 'obey' })).statusCode).toBe(200);
    expect(await fs.readFile(rules, 'utf8')).toContain(text.slice(9));
    expect((await post(`/api/pages/${guide.id}/move`, { toParentPath: '' }, admin)).statusCode).toBe(200);
    expect((await post(`/api/pages/${guide.id}/slug`, { slug: 'guide' }, admin)).statusCode).toBe(200);
    expect(await fs.readFile(rules, 'utf8')).toContain('(../../guide.md)');
    expect((await post(`/api/pages/${guide.id}/slug`, { slug: 'handbook' }, admin)).statusCode).toBe(200);
    expect(await fs.readFile(rules, 'utf8')).toContain('(../../handbook.md)');
  });

  it('an administrator still may, and other folders stay open to editors', async () => {
    expect((await upload('agent')).statusCode).toBe(201);
    expect((await post(`/api/pages/${canvasId}/canvas/convert`, { parentPath: 'boards' })).statusCode).toBe(201);
    const made = await upload('.agent', admin);
    expect(made.statusCode).toBe(201);
    await storage.deletePage((made.json() as { id: string }).id, null, async () => undefined);
  });
});
