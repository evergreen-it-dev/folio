/**
 * A page closed through its restricted parent stays closed when a page of another kind with the parent's stem is moved,
 * renamed or shared, when the folder gets an index.md, when the parent goes on the scan-ignore list and when the space
 * root is copied. Real PG and files, through the routes as server/index.ts mounts them and /mcp with a personal token.
 */
import * as fs from 'node:fs/promises';
import * as path from 'node:path';
import Fastify, { type FastifyInstance } from 'fastify';
import * as fastifyCookieModule from '@fastify/cookie';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import type { TreeNode, User } from '../shared/contracts.js';
import * as authStore from './auth/store.js';
import * as session from './auth/session.js';
import * as collab from './collab.js';
import { query } from './db/pool.js';
import { deleteTestSpace, setUpTestSchema } from './db/testSchema.js';
import { HttpError } from './errors.js';
import { registerFileRoutes } from './fileAccess.js';
import * as gitSync from './gitSync.js';
import { registerMcpRoutes } from './mcpRoutes.js';
import { registerProtectedRoutes } from './protectedRoutes.js';
import { registerPublicShareRoutes } from './routes.js';
import * as storage from './storage.js';

vi.setConfig({ testTimeout: 60_000, hookTimeout: 60_000 });

/** One word in every page of the closed section (for search), and one per page (to know whose text was served). */
const WORD = 'quartzword';
const TEXT = { plans: 'text-of-plans', alpha: 'text-of-alpha', beta: 'text-of-beta' };
const SECTION = Object.values(TEXT);
const body = (title: string, text: string) => `# ${title}\n\n${WORD} ${text}\n`;

type Who = 'owner' | 'spaceAdmin' | 'editor' | 'viewer';

describe('an inherited restriction follows the pages, not the index row of the restricted page', () => {
  let teardown: () => Promise<void>;
  let app: FastifyInstance;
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
  const idAt = async (space: string, rel: string) => (await storage.getEntryIdByExactPath(space, rel))!;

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
  const EVERYTHING = { page: SECTION, tree: SECTION, search: SECTION, mcp: SECTION };

  async function join(space: string) {
    spaces.push(space);
    await authStore.setMembership(space, users.owner.id, 'admin');
    await authStore.setMembership(space, users.spaceAdmin.id, 'admin');
    await authStore.setMembership(space, users.editor.id, 'editor');
    await authStore.setMembership(space, users.viewer.id, 'viewer');
  }
  async function newSpace(): Promise<string> {
    const { slug } = await storage.createSpace(`Follow ${Date.now()} ${++seq}`, users.owner.id);
    await join(slug);
    return slug;
  }
  async function newDoc(space: string, parentPath: string, title: string, text: string): Promise<string> {
    const { id } = await ok('POST', '/api/pages', 'owner', { space, parentPath, title, kind: 'doc' });
    await ok('PUT', `/api/pages/${id}`, 'owner', { markdown: body(title, text) });
    return id;
  }
  const restrict = (id: string) => ok('PUT', `/api/pages/${id}/access`, 'owner', { visibility: 'restricted', grants: [] });

  /** plans.md, restricted to its owner, with two child pages that have no rule of their own. */
  async function closedSection(space: string) {
    const plans = await newDoc(space, '', 'Plans', TEXT.plans);
    const alpha = await newDoc(space, 'plans', 'Alpha', TEXT.alpha);
    await newDoc(space, 'plans', 'Beta', TEXT.beta);
    await restrict(plans);
    expect((await pageRows(space)).map((row) => row.path)).toEqual(expect.arrayContaining(['plans.md', 'plans/alpha.md', 'plans/beta.md']));
    expect(await reach(space, 'owner')).toEqual(EVERYTHING);
    expect(await reach(space, 'editor')).toEqual(NOTHING);
    return { plans, alpha };
  }

  beforeAll(async () => {
    teardown = await setUpTestSchema();
    collab.initCollab();
    app = Fastify();
    app.decorateRequest('authUser', null);
    app.setErrorHandler((err, _request, reply) => {
      if (err instanceof HttpError) return reply.status(err.status).send({ error: err.message });
      return reply.status((err as { statusCode?: number }).statusCode ?? 500).send({ error: err instanceof Error ? err.message : 'internal error' });
    });
    await app.register(fastifyCookieModule.default);
    registerPublicShareRoutes(app);
    await app.register(registerFileRoutes);
    registerMcpRoutes(app);
    await app.register(async (scope) => registerProtectedRoutes(scope));
    await app.ready();
    for (const who of ['owner', 'spaceAdmin', 'editor', 'viewer'] as const) {
      users[who] = await authStore.createUser({ email: `follow-${who}-${Date.now()}@acme.example`, name: who, passwordHash: 'x', isAdmin: false });
      cookie[who] = `${session.SESSION_COOKIE_NAME}=${(await authStore.createSession(users[who].id)).token}`;
      token[who] = (await authStore.createApiToken(users[who].id, 'follow', ['read', 'write'])).token;
    }
  });
  afterAll(async () => {
    await gitSync.flushAllPendingSyncs().catch(() => undefined);
    await app?.close();
    for (const space of spaces) await deleteTestSpace(space).catch(() => undefined);
    await teardown();
  });

  it.each([
    ['moved', 'table', async (id: string) => (await call('POST', `/api/pages/${id}/move`, 'editor', { toParentPath: 'archive' })).statusCode],
    ['renamed', 'board', async (id: string) => (await call('POST', `/api/pages/${id}/slug`, 'editor', { slug: 'roadmap' })).statusCode],
    ['moved over MCP', 'form', async (id: string) => {
      const { isError, text } = await mcp('editor', 'move_page', { id, parentPath: 'archive' });
      if (isError) expect(text).toMatch(/you cannot|another page|conflict|denied|forbidden|role|permission|restricted|already exists|not found/i); // a refusal, not a crash
      return isError ? 403 : 200;
    }],
  ] as const)('an open page with the stem of a restricted page is %s (%s): the children of the restricted page stay closed', async (_how, kind, act) => {
    const space = await newSpace();
    const { alpha } = await closedSection(space);
    const twin = await ok('POST', '/api/pages', 'editor', { space, parentPath: '', title: 'Plans', kind });
    // The ordinary ways are shut: the child itself, and a deletion that would take the children along.
    expect((await call('POST', `/api/pages/${alpha}/move`, 'editor', { toParentPath: '' })).statusCode).toBe(404);
    if (twin.path.startsWith('plans.')) expect((await call('DELETE', `/api/pages/${twin.id}`, 'editor')).statusCode).toBe(403);
    expect(await reach(space, 'editor')).toEqual(NOTHING);

    // Refusing and moving the page alone are both correct.
    expect([200, 403, 409]).toContain(await act(twin.id));
    expect.soft(await reach(space, 'editor')).toEqual(NOTHING);
    expect.soft((await call('PUT', `/api/pages/${alpha}`, 'editor', { markdown: '# Changed\n' })).statusCode).toBe(404);
    expect((await pageRows(space)).map((row) => row.path)).toEqual(expect.arrayContaining(['plans.md', 'plans/alpha.md', 'plans/beta.md']));
  });

  it('a child page with a rule of its own does not fall back to that rule when its restricted parent loses the folder', async () => {
    const space = await newSpace();
    const { alpha } = await closedSection(space);
    // The child's own rule admits the editor, the parent's does not: the parent's wins.
    await ok('PUT', `/api/pages/${alpha}/access`, 'owner', { visibility: 'restricted', grants: [{ userId: users.editor.id, role: 'viewer' }] });
    const twin = await ok('POST', '/api/pages', 'editor', { space, parentPath: '', title: 'Plans', kind: 'table' });
    expect((await call('GET', `/api/pages/${alpha}`, 'editor')).statusCode).toBe(404);

    expect([200, 403, 409]).toContain((await call('POST', `/api/pages/${twin.id}/move`, 'editor', { toParentPath: 'archive' })).statusCode);
    expect((await call('GET', `/api/pages/${alpha}`, 'editor')).statusCode).toBe(404);
  });

  it('a share link with child pages on an open page with the stem of a restricted page does not serve the children of the restricted page', async () => {
    const space = await newSpace();
    const { plans, alpha } = await closedSection(space);
    const twin = await ok('POST', '/api/pages', 'editor', { space, parentPath: '', title: 'Plans', kind: 'board' });
    // Shut: a link to the restricted page or to its child. The editor's own view of the subtree is empty.
    for (const id of [plans, alpha]) expect((await call('POST', `/api/pages/${id}/shares`, 'editor', { mode: 'view', includeChildren: true })).statusCode).toBe(404);
    expect(JSON.stringify(await ok('GET', `/api/pages/${twin.id}/subtree`, 'editor'))).not.toContain(alpha);

    const link = await ok('POST', `/api/pages/${twin.id}/shares`, 'editor', { mode: 'view', includeChildren: true });
    const share = `/api/share/${link.url.split('/share/')[1]}`;
    const root = await call('GET', share);
    expect(root.statusCode).toBe(200);
    expect.soft(root.json().children).toEqual([]);
    const child = await call('GET', `${share}?page=${alpha}`);
    expect.soft(child.statusCode).toBe(404);
    expect.soft(child.body).not.toContain(TEXT.alpha);
    expect((await call('GET', `${share}?page=${plans}`)).statusCode).toBe(404);
  });

  it.each(['made by an editor', 'that arrives as a file'])('a new index.md %s beside a restricted README.md folder page: the other pages of the folder stay closed after the next scan', async (how) => {
    const space = await newSpace();
    const dir = path.join(storage.getSpaceDir(space), 'plans');
    await fs.mkdir(dir);
    await fs.writeFile(path.join(dir, 'README.md'), body('Plans', TEXT.plans));
    await fs.writeFile(path.join(dir, 'alpha.md'), body('Alpha', TEXT.alpha));
    await fs.writeFile(path.join(dir, 'beta.md'), body('Beta', TEXT.beta));
    await storage.scanSpace(space);
    const readme = await idAt(space, 'plans/README.md');
    await restrict(readme);
    // An ordinary edit in Folio: the row keeps the time of the file before it, so the next full scan reads the file again.
    await ok('PUT', `/api/pages/${readme}`, 'owner', { markdown: `${body('Plans', TEXT.plans)}\nEdited.\n` });
    expect(await reach(space, 'owner')).toEqual(EVERYTHING);
    expect(await reach(space, 'editor')).toEqual(NOTHING);

    const note = await ok('POST', '/api/pages', 'editor', { space, parentPath: '', title: 'Note', kind: 'doc' });
    if (how === 'made by an editor') {
      // Another free name and a refusal are both correct; the other case keeps the scan itself covered.
      expect([200, 201, 403, 404, 409]).toContain((await call('POST', '/api/pages', 'editor', { space, parentPath: 'plans', title: 'Index', kind: 'doc' })).statusCode);
    } else {
      await fs.writeFile(path.join(dir, 'index.md'), '# Index\n');
    }
    expect.soft(await reach(space, 'editor'), 'before a full scan').toEqual(NOTHING);
    await ok('POST', `/api/pages/${note.id}/slug`, 'editor', { slug: 'note-2' }); // runs a full scan
    expect(await reach(space, 'editor'), 'after a full scan').toEqual(NOTHING);
  });

  /** Every way to put a page named `index` into the folder `plans/`, as an editor who cannot open its restricted README. */
  const INTO_FOLDER: Array<[string, (space: string) => Promise<unknown>]> = [
    ['POST /api/pages', (space) => call('POST', '/api/pages', 'editor', { space, parentPath: 'plans', title: 'Index', kind: 'doc' })],
    ['POST /api/pages with a file name', (space) => call('POST', '/api/pages', 'editor', { space, parentPath: 'plans', title: 'Anything', kind: 'doc', fileStem: 'index' })],
    ['a table', (space) => call('POST', '/api/pages', 'editor', { space, parentPath: 'plans', title: 'Index', kind: 'table' })],
    ['MCP', (space) => mcp('editor', 'create_page', { space, parentPath: 'plans', title: 'Index', markdown: '# Index\n' })],
    ['a move and a rename', async (space) => {
      const { id } = await ok('POST', '/api/pages', 'editor', { space, parentPath: '', title: 'Other', kind: 'doc' });
      expect((await call('POST', `/api/pages/${id}/move`, 'editor', { toParentPath: 'plans' })).statusCode).toBe(404);
      // Somebody the restriction admits, as below.
      await ok('POST', `/api/pages/${id}/move`, 'owner', { toParentPath: 'plans' });
      return ok('POST', `/api/pages/${id}/slug`, 'owner', { slug: 'index' });
    }],
    ['a rename', async (space) => {
      const { id } = await ok('POST', '/api/pages', 'owner', { space, parentPath: 'plans', title: 'Gamma', kind: 'doc' });
      // Somebody the restriction admits: the name is what matters here.
      return ok('POST', `/api/pages/${id}/slug`, 'owner', { slug: 'index' });
    }],
    ['a copy', async (space) => {
      const { id } = await ok('POST', '/api/pages', 'editor', { space, parentPath: '', title: 'Index', kind: 'doc', fileStem: 'index-2' });
      return call('POST', `/api/pages/${id}/copy`, 'editor', { toSpace: space, toParentPath: 'plans' });
    }],
    ['index.mdx on disk', (space) => fs.writeFile(path.join(storage.getSpaceDir(space), 'plans', 'index.mdx'), '# Index\n')],
    ['index.artifact on disk', async (space) => {
      await fs.mkdir(path.join(storage.getSpaceDir(space), 'plans', 'index.artifact'));
      await fs.writeFile(path.join(storage.getSpaceDir(space), 'plans', 'index.artifact', 'index.html'), '<p>Index</p>');
    }],
    ['index.pdf on disk', (space) => fs.writeFile(path.join(storage.getSpaceDir(space), 'plans', 'index.pdf'), '%PDF-1.4\n')],
  ];
  it.each(INTO_FOLDER.flatMap(([how, put]) => (['README.md', 'README.mdx'] as const).map((readme) => [how, readme, put] as const)))(
    'an index page put into a folder by %s does not open what the restricted %s of the folder closes',
    async (_how, readme, put) => {
      const space = await newSpace();
      const dir = path.join(storage.getSpaceDir(space), 'plans');
      await fs.mkdir(dir);
      await fs.writeFile(path.join(dir, readme), body('Plans', TEXT.plans));
      await fs.writeFile(path.join(dir, 'alpha.md'), body('Alpha', TEXT.alpha));
      await fs.writeFile(path.join(dir, 'beta.md'), body('Beta', TEXT.beta));
      await storage.scanSpace(space);
      await restrict(await idAt(space, `plans/${readme}`));
      expect(await reach(space, 'editor')).toEqual(NOTHING);
      await put(space);
      expect.soft(await reach(space, 'editor'), 'before the README is read again').toEqual(NOTHING);
      await fs.appendFile(path.join(dir, readme), '\nEdited.\n');
      await storage.scanSpace(space);
      expect(await reach(space, 'editor'), 'after it').toEqual(NOTHING);
      expect(await reach(space, 'owner')).toEqual(EVERYTHING);
    },
  );

  it.each([['plans.md'], ['*.md']])('scan-ignore entry %s, set by a space admin the restriction shuts out: the children of the ignored page stay closed', async (entry) => {
    const space = await newSpace();
    const { plans } = await closedSection(space);
    expect(await reach(space, 'spaceAdmin')).toEqual(NOTHING);
    expect((await call('PUT', `/api/pages/${plans}/access`, 'spaceAdmin', { visibility: 'space', grants: [] })).statusCode).toBe(404);
    expect((await call('PATCH', `/api/spaces/${space}/scan-settings`, 'editor', { scanIgnore: [entry] })).statusCode).toBe(403);

    await ok('PATCH', `/api/spaces/${space}/scan-settings`, 'spaceAdmin', { scanIgnore: [entry] });
    expect(await storage.getEntry(plans)).toBeUndefined();
    expect.soft(await reach(space, 'spaceAdmin'), 'the space admin').toEqual(NOTHING);
    expect.soft(await reach(space, 'editor'), 'an editor').toEqual(NOTHING);
    await ok('PATCH', `/api/spaces/${space}/scan-settings`, 'spaceAdmin', { scanIgnore: [] });
    expect(await reach(space, 'editor'), 'the list put back').toEqual(NOTHING);
  });

  describe('a deletion that would take along a restricted section out of the index', () => {
    const DELETE: Array<[string, (id: string) => Promise<boolean>]> = [
      ['REST', async (id) => (await call('DELETE', `/api/pages/${id}`, 'editor')).statusCode === 403],
      ['MCP', async (id) => {
        const { isError, text } = await mcp('editor', 'delete_page', { id, includeChildren: true });
        return isError && text.includes('you cannot delete this page');
      }],
    ];
    const exists = (space: string, rel: string) => fs.access(path.join(storage.getSpaceDir(space), rel)).then(() => true, () => false);
    async function ignoredSection() {
      const space = await newSpace();
      const dir = path.join(storage.getSpaceDir(space), 'secret');
      await fs.mkdir(dir);
      await fs.writeFile(path.join(dir, 'index.md'), body('Secret', TEXT.plans));
      await fs.writeFile(path.join(dir, 'alpha.md'), body('Alpha', TEXT.alpha));
      await storage.scanSpace(space);
      const secret = await idAt(space, 'secret/index.md');
      await restrict(secret);
      await ok('PATCH', `/api/spaces/${space}/scan-settings`, 'spaceAdmin', { scanIgnore: ['secret/'] });
      return { space, secret };
    }

    it.each(DELETE)('is refused for a page with the name of the section: %s', async (_how, refused) => {
      const { space, secret } = await ignoredSection();
      const twin = await ok('POST', '/api/pages', 'editor', { space, parentPath: '', title: 'Secret', kind: 'table' });
      expect(twin.path).toBe('secret.table.md');
      expect(await refused(twin.id)).toBe(true);
      expect(await exists(space, 'secret/alpha.md')).toBe(true);
      expect(await exists(space, twin.path)).toBe(true);
      await ok('PATCH', `/api/spaces/${space}/scan-settings`, 'spaceAdmin', { scanIgnore: [] });
      expect(await idAt(space, 'secret/index.md')).toBe(secret);
      expect(await reach(space, 'editor')).toEqual(NOTHING);
    });

    it.each(DELETE)('is refused for a folder that holds what a lost page still closes: %s', async (_how, refused) => {
      const space = await newSpace();
      const dir = path.join(storage.getSpaceDir(space), 'team');
      await fs.mkdir(path.join(dir, 'plans'), { recursive: true });
      await fs.writeFile(path.join(dir, 'index.md'), '# Team\n');
      await fs.writeFile(path.join(dir, 'plans.md'), body('Plans', TEXT.plans));
      await fs.writeFile(path.join(dir, 'plans', 'notes.txt'), 'not a page');
      await storage.scanSpace(space);
      await restrict(await idAt(space, 'team/plans.md'));
      await fs.rm(path.join(dir, 'plans.md'));
      await storage.scanSpace(space);
      expect(await refused(await idAt(space, 'team/index.md'))).toBe(true);
      expect(await exists(space, 'team/plans/notes.txt')).toBe(true);
    });

    it('goes ahead for whoever the restriction admits, and where nothing is left to take', async () => {
      const { space } = await ignoredSection();
      const twin = await ok('POST', '/api/pages', 'owner', { space, parentPath: '', title: 'Secret', kind: 'table' });
      await ok('DELETE', `/api/pages/${twin.id}`, 'owner');
      expect(await exists(space, 'secret')).toBe(false);

      const gone = await newSpace();
      const plans = await newDoc(gone, '', 'Plans', TEXT.plans);
      await restrict(plans);
      await fs.rm(path.join(storage.getSpaceDir(gone), 'plans.md'));
      await storage.scanSpace(gone);
      const mine = await ok('POST', '/api/pages', 'editor', { space: gone, parentPath: '', title: 'Plans', kind: 'table' });
      await ok('DELETE', `/api/pages/${mine.id}`, 'editor');
      expect(await exists(gone, 'plans.table.md')).toBe(false);
    });
  });

  it('a copy of the space root leaves behind a restricted section that is on the scan-ignore list', async () => {
    const space = await newSpace();
    await closedSection(space);
    const root = await idAt(space, 'index.md');
    const { slug: mine } = await ok('POST', '/api/spaces', 'viewer', { name: `Follow copy ${Date.now()}` });
    spaces.push(mine);
    const copyRoot = (toParentPath: string) => ok('POST', `/api/pages/${root}/copy`, 'viewer', { toSpace: mine, toParentPath });
    await copyRoot('indexed');
    expect(await reach(mine, 'viewer'), 'while the section is in the index').toEqual(NOTHING);

    // Both the page and its folder: nothing of the section is in the index of the source space.
    await ok('PATCH', `/api/spaces/${space}/scan-settings`, 'owner', { scanIgnore: ['plans.md', 'plans/'] });
    expect(await reach(space, 'viewer')).toEqual(NOTHING);
    for (const file of ['plans.md', 'plans/alpha.md']) expect((await call('GET', `/files/${space}/${file}`, 'viewer')).statusCode).toBe(404);
    await copyRoot('ignored');
    expect(await reach(mine, 'viewer'), 'while the section is ignored').toEqual(NOTHING);
  });
});
