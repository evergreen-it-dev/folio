/**
 * Agent write mode over REST (server/reviewModeGuard.ts): in a space set to `review`, an API token may not write
 * what the review queue does not cover. Mounted through registerProtectedRoutes, as server/index.ts does, so the
 * route list below is the production one.
 */
import * as fs from 'node:fs/promises';
import * as path from 'node:path';
import Fastify, { type FastifyInstance, type RouteOptions } from 'fastify';
import * as fastifyCookieModule from '@fastify/cookie';
import * as fastifyMultipartModule from '@fastify/multipart';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi, type MockInstance } from 'vitest';
import type { ApiTokenScope, User } from '../shared/contracts.js';
import * as authStore from './auth/store.js';
import * as confluenceImport from './confluenceImport.js';
import * as session from './auth/session.js';
import * as pool from './db/pool.js';
import { allowDelete, deleteTestSpace, setUpTestSchema } from './db/testSchema.js';
import { HttpError } from './errors.js';
import { registerPublicFormRoutes } from './forms/routes.js';
import * as pageAccess from './pageAccess.js';
import { registerProtectedRoutes } from './protectedRoutes.js';
import * as proposals from './proposals.js';
import * as shares from './shares.js';
import { REVIEW_EXEMPT_PREFIXES, REVIEW_EXEMPT_ROUTES, reviewRouteKind } from './reviewModeGuard.js';
import * as storage from './storage.js';
import { __setTrashRootForTests } from './trash/paths.js';
import * as userConfluenceCredentials from './userConfluenceCredentials.js';

const REVIEW = /This space is in review mode/;
const COOKIE_ONLY = 'not available via API token';
const SAFE = new Set(['GET', 'HEAD', 'OPTIONS']);
const DUMMY = '00000000-0000-4000-8000-000000000000';

type Method = 'POST' | 'PUT' | 'PATCH' | 'DELETE';
type Auth = { cookie?: string; pat?: string };

describe('review mode covers token writes over REST', () => {
  let teardown: () => Promise<void>;
  let app: FastifyInstance;
  let trashRoot: string;
  const routes: Array<{ method: string; url: string }> = [];
  const slugs: string[] = [];
  const run = Date.now().toString(36);

  let admin: User;
  let editor: User;
  /** Instance admin with no membership in `closed`. */
  let outsiderWrite: string;
  let adminRead: string;
  let adminWrite: string;
  let editorWrite: string;
  let editorRead: string;
  let editorCookie: string;
  let adminCookie: string;
  /** Session of the instance admin with no membership in `closed`. */
  let outsiderCookie: string;
  /** Direct space, review space, private review space the editor is not in. */
  let direct: string;
  let review: string;
  let closed: string;
  const fx = {} as Record<
    'directPage' | 'directTable' | 'reviewPage' | 'reviewTable' | 'reviewTemplate' | 'restricted' | 'restrictedTable' | 'agentPage' | 'closedPage',
    string
  >;

  const call = (method: Method, url: string, auth: Auth, payload?: unknown, headers: Record<string, string> = {}) =>
    app.inject({
      method,
      url,
      payload: payload as never,
      headers: { ...headers, ...(auth.cookie ? { cookie: auth.cookie } : {}), ...(auth.pat ? { authorization: `Bearer ${auth.pat}` } : {}) },
    });
  const fileOf = async (id: string) => {
    const e = await storage.requireEntry(id);
    return fs.readFile(path.join(storage.getRepoDir(e.space), e.relPath), 'utf8');
  };
  const multipart = (bytes = 16) => {
    const boundary = '----folio-review-mode-test';
    const head = Buffer.from(`--${boundary}\r\nContent-Disposition: form-data; name="file"; filename="a.png"\r\nContent-Type: image/png\r\n\r\n`);
    const tail = Buffer.from(`\r\n--${boundary}--\r\n`);
    return { payload: Buffer.concat([head, Buffer.alloc(bytes, 1), tail]), headers: { 'content-type': `multipart/form-data; boundary=${boundary}` } };
  };

  beforeAll(async () => {
    teardown = await setUpTestSchema();
    // On the repos' filesystem (deletePage renames into it), never the checkout's data/.trash.
    await fs.mkdir(path.dirname(storage.REPOS_DIR), { recursive: true });
    trashRoot = await fs.mkdtemp(path.join(path.dirname(storage.REPOS_DIR), '.trash-test-'));
    __setTrashRootForTests(trashRoot);

    admin = await authStore.createUser({ email: `rm-admin-${run}@example.com`, name: 'Admin', passwordHash: 'x', isAdmin: true });
    editor = await authStore.createUser({ email: `rm-editor-${run}@example.com`, name: 'Editor', passwordHash: 'x', isAdmin: false });
    const pat = async (u: User, scopes: ApiTokenScope[]) => (await authStore.createApiToken(u.id, scopes.join('-'), scopes)).token;
    adminRead = await pat(admin, ['read']);
    adminWrite = await pat(admin, ['read', 'write']);
    editorWrite = await pat(editor, ['read', 'write']);
    editorRead = await pat(editor, ['read']);
    editorCookie = `${session.SESSION_COOKIE_NAME}=${(await authStore.createSession(editor.id)).token}`;
    adminCookie = `${session.SESSION_COOKIE_NAME}=${(await authStore.createSession(admin.id)).token}`;
    const outsider = await authStore.createUser({ email: `rm-outsider-${run}@example.com`, name: 'Outsider', passwordHash: 'x', isAdmin: true });
    outsiderWrite = await pat(outsider, ['read', 'write']);
    outsiderCookie = `${session.SESSION_COOKIE_NAME}=${(await authStore.createSession(outsider.id)).token}`;

    const space = async (name: string, withEditor: boolean) => {
      const s = (await storage.createSpace(`${name} ${run}`, admin.id)).slug;
      slugs.push(s);
      await authStore.setMembership(s, admin.id, 'admin');
      if (withEditor) await authStore.setMembership(s, editor.id, 'editor');
      return s;
    };
    direct = await space('RM Direct', true);
    review = await space('RM Review', true);
    closed = await space('RM Closed', false);
    const doc = async (s: string, title: string, parentPath = '') =>
      (await storage.createPage({ space: s, parentPath, title, kind: 'doc' }, { docBody: `# ${title}\n` })).id;
    const table = async (s: string) =>
      (await storage.createPage({ space: s, parentPath: '', title: 'Table', kind: 'table', columns: [{ id: 'a', name: 'A', type: 'text' }] } as never)).id;
    fx.directPage = await doc(direct, 'Direct page');
    fx.directTable = await table(direct);
    fx.reviewPage = await doc(review, 'Review page');
    fx.reviewTable = await table(review);
    fx.reviewTemplate = await doc(review, 'Tpl', '_templates');
    fx.restricted = await doc(review, 'Restricted');
    await pageAccess.setAccess(admin, await storage.requireEntry(fx.restricted), 'restricted', []);
    fx.restrictedTable = await table(review);
    await pageAccess.setAccess(admin, await storage.requireEntry(fx.restrictedTable), 'restricted', []);
    fx.agentPage = await doc(review, 'Agent notes', '.agent');
    fx.closedPage = await doc(closed, 'Closed page');
    await proposals.setAgentWriteMode(review, 'review');
    await proposals.setAgentWriteMode(closed, 'review');

    const a = Fastify();
    a.decorateRequest('authUser', null);
    a.setErrorHandler((err, _request, reply) => {
      if (err instanceof HttpError) return reply.status(err.status).send({ error: err.message });
      return reply.status(500).send({ error: err instanceof Error ? err.message : 'internal error' });
    });
    await a.register(fastifyMultipartModule.default, { limits: { fileSize: 50 * 1024 * 1024 } });
    await a.register(fastifyCookieModule.default);
    registerPublicFormRoutes(a);
    await a.register(async (protectedScope) => {
      protectedScope.addHook('onRoute', (r: RouteOptions) => {
        for (const method of [r.method].flat()) routes.push({ method, url: r.url });
      });
      registerProtectedRoutes(protectedScope);
    });
    await a.ready();
    app = a;
  });

  afterAll(async () => {
    await app?.close();
    for (const s of slugs) await deleteTestSpace(s);
    __setTrashRootForTests(null);
    if (trashRoot) await fs.rm(trashRoot, { recursive: true, force: true });
    await teardown?.();
  });

  const unsafe = () => routes.filter((r) => !SAFE.has(r.method));

  it('classifies every non-safe route of the protected scope, with no stale exemption', () => {
    expect(unsafe().length).toBeGreaterThan(100);
    expect(unsafe().filter((r) => reviewRouteKind(r.method, r.url) === undefined).map((r) => `${r.method} ${r.url}`)).toEqual([]);
    const registered = new Set(unsafe().map((r) => `${r.method} ${r.url}`));
    expect([...REVIEW_EXEMPT_ROUTES.keys()].filter((k) => !registered.has(k))).toEqual([]);
    expect(REVIEW_EXEMPT_PREFIXES.filter((p) => !unsafe().some((r) => r.url.startsWith(p)))).toEqual([]);
  });

  it('declares cookie-only exactly the routes that refuse every token, in direct and review spaces', async () => {
    const urlFor = (url: string, s: string, page: string, table: string) =>
      url.replace(/:(\w+)/g, (_m, p: string) =>
        p === 'space' || p === 'slug' ? s : p === 'id' && url.startsWith('/api/pages/:id') ? page : p === 'pageId' ? table : p === 'provider' ? 'openai' : DUMMY,
      );
    const probe = async (s: string, page: string, table: string, list: Array<{ method: string; url: string }>) => {
      const refused: string[] = [];
      for (const r of list) {
        const res = await call(r.method as Method, urlFor(r.url, s, page, table), { pat: adminRead }, {});
        if (res.json<{ error?: string }>().error === COOKIE_ONLY) refused.push(`${r.method} ${r.url}`);
      }
      return refused.sort();
    };
    const declared = [...REVIEW_EXEMPT_ROUTES].filter(([, why]) => why === 'cookie-only').map(([k]) => k).sort();
    const before = { page: await fileOf(fx.directPage), table: await fileOf(fx.directTable) };
    // The Codex sign-in routes answer 404 before their cookie check while the provider is off.
    vi.stubEnv('FOLIO_CODEX_ENABLED', '1');
    try {
      expect(await probe(direct, fx.directPage, fx.directTable, unsafe())).toEqual(declared);
      const declaredRoutes = unsafe().filter((r) => REVIEW_EXEMPT_ROUTES.get(`${r.method} ${r.url}`) === 'cookie-only');
      expect(await probe(review, fx.reviewPage, fx.reviewTable, declaredRoutes)).toEqual(declared);
    } finally {
      vi.unstubAllEnvs();
    }
    // A read token writes nothing: the fixtures are as they were.
    expect({ page: await fileOf(fx.directPage), table: await fileOf(fx.directTable) }).toEqual(before);
  });

  it('refuses a token write in a review space, whichever parameter names the target, and changes nothing', async () => {
    const pat = { pat: editorWrite };
    const page = await fileOf(fx.reviewPage);

    // Advisory 2a: delete; 2b: rename (`:id`).
    const del = await call('DELETE', `/api/pages/${fx.reviewPage}`, pat);
    expect(del.statusCode).toBe(403);
    expect(del.json().error).toMatch(REVIEW);
    expect(del.json().error).toBe(proposals.reviewRefusal('DELETE /api/pages/:id'));
    const rename = await call('POST', `/api/pages/${fx.reviewPage}/rename`, pat, { title: 'Renamed' });
    expect([rename.statusCode, rename.json().error]).toEqual([403, expect.stringMatching(REVIEW)]);
    expect(await fileOf(fx.reviewPage)).toBe(page);
    expect((await storage.requireEntry(fx.reviewPage)).title).toBe('Review page');

    // `:space`: tag rename, blank template, asset mode (space admin token).
    const tags = await call('POST', `/api/spaces/${review}/tags/rename`, pat, { from: 'a', to: 'b' });
    expect([tags.statusCode, tags.json().error]).toEqual([403, expect.stringMatching(REVIEW)]);
    const templatesBefore = (await storage.listTemplates(review)).length;
    const tpl = await call('POST', `/api/spaces/${review}/templates`, pat, { title: 'Blank' });
    expect([tpl.statusCode, tpl.json().error]).toEqual([403, expect.stringMatching(REVIEW)]);
    expect((await storage.listTemplates(review)).length).toBe(templatesBefore);
    const mode = await call('PUT', `/api/spaces/${review}/asset-mode`, { pat: adminWrite }, { assetMode: 'repo' });
    expect([mode.statusCode, mode.json().error]).toEqual([403, expect.stringMatching(REVIEW)]);
    expect((await storage.getSpaceInfo(review))?.assetMode).toBe('store');

    // `:pageId`: table rows.
    const table = await fileOf(fx.reviewTable);
    const rows = await call('POST', `/api/tables/${fx.reviewTable}/rows`, pat, { rows: [{ a: 'x' }] });
    expect([rows.statusCode, rows.json().error]).toEqual([403, expect.stringMatching(REVIEW)]);
    expect(await fileOf(fx.reviewTable)).toBe(table);

    // Multipart: refused before the body is read, nothing stored.
    const assetsBefore = (await pool.queryOne<{ n: string }>('SELECT count(*) AS n FROM assets'))!.n;
    const upload = multipart();
    const asset = await call('POST', `/api/spaces/${review}/assets`, pat, upload.payload, upload.headers);
    expect([asset.statusCode, asset.json().error]).toEqual([403, expect.stringMatching(REVIEW)]);
    expect((await pool.queryOne<{ n: string }>('SELECT count(*) AS n FROM assets'))!.n).toBe(assetsBefore);
  });

  it('answers a refused multipart upload over a real socket without waiting for the unread body', async () => {
    const address = await app.listen({ port: 0, host: '127.0.0.1' });
    const upload = multipart(2 * 1024 * 1024);
    const res = await fetch(`${address}/api/spaces/${review}/assets`, {
      method: 'POST',
      body: upload.payload,
      headers: { ...upload.headers, authorization: `Bearer ${editorWrite}` },
      signal: AbortSignal.timeout(5000),
    });
    expect(res.status).toBe(403);
    expect(((await res.json()) as { error: string }).error).toMatch(REVIEW);
  });

  it('lets through a cookie, a direct space, reads, and the writes exempt by design', async () => {
    const pat = { pat: editorWrite };
    expect((await app.inject({ method: 'GET', url: `/api/pages/${fx.reviewPage}`, headers: { authorization: `Bearer ${editorWrite}` } })).statusCode).toBe(200);
    expect((await app.inject({ method: 'GET', url: `/api/tables/${fx.reviewTable}/rows`, headers: { authorization: `Bearer ${editorWrite}` } })).statusCode).toBe(200);
    expect((await call('POST', `/api/pages/${fx.directPage}/rename`, pat, { title: 'Direct renamed' })).statusCode).toBe(200);
    expect((await call('POST', `/api/pages/${fx.reviewPage}/rename`, { cookie: editorCookie }, { title: 'Cookie renamed' })).statusCode).toBe(200);
    expect((await storage.requireEntry(fx.reviewPage)).title).toBe('Cookie renamed');
    expect((await call('POST', `/api/tables/${fx.directTable}/rows`, pat, { rows: [{ a: 'x' }] })).statusCode).toBe(201);

    const sync = await call('POST', `/api/spaces/${review}/sync`, pat);
    expect([sync.statusCode, sync.json().error]).toEqual([200, undefined]);
    const fromTemplate = await call('POST', '/api/pages/from-template', pat, { templateId: fx.reviewTemplate, space: review, parentPath: '' });
    expect(fromTemplate.statusCode).toBe(201);
    expect((await call('POST', `/api/pages/${fx.reviewPage}/make-template`, pat, {})).statusCode).toBe(201);
    const thread = await call('POST', `/api/pages/${fx.reviewPage}/comments`, pat, { anchorFrom: 'AAAA', anchorTo: 'AAAA', quotedText: 'Review', body: 'A remark' });
    expect(thread.statusCode).toBe(201);
    expect((await call('POST', `/api/comment-threads/${thread.json().id}/comments`, pat, { body: 'A reply' })).statusCode).toBe(201);
    const empty = await call('POST', '/api/pages', pat, { space: review, parentPath: '', title: 'Empty doc', kind: 'doc' });
    expect(empty.statusCode).toBe(201);
  });

  it("leaves an invisible target to the handler's own 404", async () => {
    const pat = { pat: editorWrite };
    // Private review space the editor is not in: the same 404 as a missing space.
    const tpl = await call('POST', `/api/spaces/${closed}/templates`, pat, { title: 'Blank' });
    expect([tpl.statusCode, tpl.json().error]).toEqual([404, 'space not found']);
    const missing = await call('POST', `/api/spaces/no-such-space-${run}/templates`, pat, { title: 'Blank' });
    expect([missing.statusCode, missing.json().error]).toEqual([404, expect.not.stringMatching(REVIEW)]);
    // Restricted page in a review space the editor is in.
    const del = await call('DELETE', `/api/pages/${fx.restricted}`, pat);
    expect([del.statusCode, del.json().error]).toEqual([404, 'page not found']);
    const unknown = await call('DELETE', `/api/pages/${DUMMY}`, pat);
    expect([unknown.statusCode, unknown.json().error]).toEqual([404, expect.not.stringMatching(REVIEW)]);
    expect(await storage.getEntry(fx.restricted)).toBeDefined();
    // Restricted table (`:pageId`), `.agent` page below space admin, synthetic folder id.
    const rows = await call('POST', `/api/tables/${fx.restrictedTable}/rows`, pat, { rows: [{ a: 'x' }] });
    expect([rows.statusCode, rows.json().error]).toEqual([404, 'page not found']);
    const agent = await call('DELETE', `/api/pages/${fx.agentPage}`, pat);
    expect([agent.statusCode, agent.json().error]).toEqual([404, 'page not found']);
    const folder = await call('DELETE', '/api/pages/dir:foo', pat);
    expect([folder.statusCode, folder.json().error]).toEqual([400, 'not a page id (synthetic folder node)']);
    // The handler validates the body before it looks the id up: its own 400 comes first.
    const folderRename = await call('POST', '/api/pages/dir:foo/rename', pat, {});
    expect([folderRename.statusCode, folderRename.json().error]).toEqual([400, expect.not.stringMatching(/synthetic folder|review mode/)]);
    // An instance admin is no member of a private space: no role there, so the handler answers.
    const outsider = { pat: outsiderWrite };
    const outTpl = await call('POST', `/api/spaces/${closed}/templates`, outsider, { title: 'Blank' });
    expect([outTpl.statusCode, outTpl.json().error]).toEqual([404, 'space not found']);
    const outDel = await call('DELETE', `/api/pages/${fx.closedPage}`, outsider);
    expect([outDel.statusCode, outDel.json().error]).toEqual([404, 'page not found']);
    expect(await storage.getEntry(fx.closedPage)).toBeDefined();
  });

  it('refuses to start with a non-safe route that is neither resolvable nor exempt', async () => {
    const boot = async (extra: (scope: FastifyInstance) => void) => {
      const a = Fastify();
      a.decorateRequest('authUser', null);
      await a.register(fastifyMultipartModule.default);
      await a.register(async (scope) => {
        registerProtectedRoutes(scope);
        extra(scope);
      });
      try {
        await a.ready();
      } finally {
        await a.close();
      }
    };
    const ok = async () => ({ ok: true });
    await expect(boot(() => {})).resolves.toBeUndefined();
    await expect(boot((scope) => scope.post('/api/zz/:x', ok))).rejects.toThrow('review mode: unclassified route POST /api/zz/:x');
    // Only /api/me/ is exempt by prefix: a new admin route must be classified too.
    await expect(boot((scope) => scope.post('/api/admin/zz', ok))).rejects.toThrow('review mode: unclassified route POST /api/admin/zz');
    // A nested plugin, as spaceAppearanceRoutes.ts registers its upload route, and a route with several methods.
    await expect(boot((scope) => void scope.register(async (child) => void child.delete('/api/zz/nested', ok)))).rejects.toThrow(
      'review mode: unclassified route DELETE /api/zz/nested',
    );
    await expect(boot((scope) => scope.route({ method: ['GET', 'PATCH'], url: '/api/zz/multi', handler: ok }))).rejects.toThrow(
      'review mode: unclassified route PATCH /api/zz/multi',
    );
    await expect(boot((scope) => scope.get('/api/zz/read', ok))).resolves.toBeUndefined();
  });

  it('fails the request when the target cannot be resolved, and writes nothing', async () => {
    const victim = (await storage.createPage({ space: review, parentPath: '', title: 'Victim', kind: 'doc' }, { docBody: '# Victim\n' })).id;
    const realQueryOne = pool.queryOne;
    let failed = false;
    const flaky = vi.spyOn(pool, 'queryOne').mockImplementation(async (text, params) => {
      if (!failed && params?.[0] === victim && text.includes('FROM pages_index WHERE id')) {
        failed = true;
        throw new Error('connection reset');
      }
      return realQueryOne(text, params);
    });
    try {
      const res = await call('DELETE', `/api/pages/${victim}`, { pat: editorWrite });
      expect([res.statusCode, res.json().error]).toEqual([500, 'connection reset']);
    } finally {
      flaky.mockRestore();
    }
    expect(failed).toBe(true);
    expect(await storage.getEntry(victim)).toBeDefined();
  });
  // ---------------------------------------------------------------------------
  // Routes exempt with reason `handler`: the handler checks the mode after its own access checks.
  // ---------------------------------------------------------------------------

  const pagesIn = async (s: string) => Number((await pool.queryOne<{ n: string }>('SELECT count(*) AS n FROM pages_index WHERE space_slug = $1', [s]))!.n);
  const refusedForReview = (res: { statusCode: number; json: () => { error?: string } }) => expect([res.statusCode, res.json().error]).toEqual([403, expect.stringMatching(REVIEW)]);

  it('POST /api/pages: a token in a review space creates only an empty doc outside _templates', async () => {
    const pat = { pat: editorWrite };
    const before = await pagesIn(review);
    const columns = [{ id: 'a', name: 'A', type: 'text' }];
    refusedForReview(await call('POST', '/api/pages', pat, { space: review, parentPath: '', title: 'With columns', kind: 'doc', columns }));
    refusedForReview(await call('POST', '/api/pages', pat, { space: review, parentPath: '', title: 'A table', kind: 'table' }));
    refusedForReview(await call('POST', '/api/pages', pat, { space: review, parentPath: '', title: 'A board', kind: 'board' }));
    refusedForReview(await call('POST', '/api/pages', pat, { space: review, parentPath: '', title: 'A base', kind: 'base' }));
    refusedForReview(await call('POST', '/api/pages', pat, { space: review, parentPath: '_templates', title: 'Blank template', kind: 'doc' }));
    refusedForReview(await call('POST', '/api/pages', pat, { space: review, parentPath: ' ./_templates/./ ', title: 'Aliased template', kind: 'doc' }));
    expect(await pagesIn(review)).toBe(before);

    // Order: a space the token's owner is not in answers with the handler's own refusal.
    const closedCreate = await call('POST', '/api/pages', pat, { space: closed, parentPath: '', title: 'Outside', kind: 'doc' });
    expect([closedCreate.statusCode, closedCreate.json().error]).toEqual([404, 'space not found']);

    // Passes: an empty doc; the same requests by cookie, and by the same token in a direct space.
    expect((await call('POST', '/api/pages', pat, { space: review, parentPath: '', title: 'Plain doc', kind: 'doc' })).statusCode).toBe(201);
    expect((await call('POST', '/api/pages', { cookie: editorCookie }, { space: review, parentPath: '', title: 'Cookie table', kind: 'table', columns })).statusCode).toBe(201);
    expect((await call('POST', '/api/pages', pat, { space: direct, parentPath: '', title: 'Direct table', kind: 'table', columns })).statusCode).toBe(201);
    expect((await call('POST', '/api/pages', pat, { space: direct, parentPath: '_templates', title: 'Direct template', kind: 'doc' })).statusCode).toBe(201);
  });

  it('refuses a title with a line break where it becomes the page heading, before writing anything', async () => {
    const pat = { pat: editorWrite };
    const before = await pagesIn(review);
    const single = (res: { statusCode: number; json: () => { error?: string } }) =>
      expect([res.statusCode, res.json().error]).toEqual([400, 'title: must be a single line']);
    for (const title of ['Ok\n\nBody', 'Ok\r\n\r\nBody']) {
      single(await call('POST', '/api/pages', pat, { space: review, parentPath: '', title, kind: 'doc' }));
      single(await call('POST', '/api/pages/from-template', pat, { templateId: fx.reviewTemplate, space: review, parentPath: '', title }));
      single(await call('POST', `/api/pages/${fx.reviewPage}/make-template`, pat, { title }));
      // The same contract for a cookie.
      single(await call('POST', '/api/pages', { cookie: editorCookie }, { space: review, parentPath: '', title, kind: 'doc' }));
      // The other bodies whose title becomes a heading (rename, blank template), in a direct space.
      single(await call('POST', `/api/pages/${fx.directPage}/rename`, pat, { title }));
      single(await call('POST', `/api/spaces/${direct}/templates`, pat, { title }));
    }
    expect(await pagesIn(review)).toBe(before);
    expect((await storage.requireEntry(fx.directPage)).title).not.toMatch(/\n|\r/);
    // A duplicate flattens instead: the sidebar sends `${indexedTitle} (copy)`, and a row indexed before titles were flattened may hold a line break.
    const dup = await call('POST', `/api/pages/${fx.directPage}/duplicate`, pat, { title: 'Dup\r\n\r\n## Injected' });
    expect(dup.statusCode).toBe(201);
    expect((await storage.requireEntry((dup.json() as { id: string }).id)).title).toBe('Dup ## Injected');
  });

  it('fills {{author}} from a display name with line breaks on one line in a page made from a template', async () => {
    const author = await authStore.createUser({ email: `rm-author-${run}@example.com`, name: 'Author', passwordHash: 'x', isAdmin: false });
    await authStore.setMembership(review, author.id, 'editor');
    const authorPat = { pat: (await authStore.createApiToken(author.id, 'author', ['read', 'write'])).token };
    const renamed = await call('PATCH', '/api/me/preferences', authorPat, { name: 'Ann\r\n\r\n## Injected' });
    expect(renamed.statusCode).toBe(200);
    expect((await authStore.findUserById(author.id))?.name).toMatch(/\n/);

    const tpl = (await storage.createPage({ space: review, parentPath: '_templates', title: 'Notes', kind: 'doc' }, { docBody: '# Notes\n\n**Author:** {{author}}\n' })).id;
    const made = await call('POST', '/api/pages/from-template', authorPat, { templateId: tpl, space: review, parentPath: '' });
    expect(made.statusCode).toBe(201);
    const body = await storage.readFreshDocBody(made.json().id);
    expect(body).not.toMatch(/^## Injected/m);
    expect(body).toContain('**Author:** Ann ## Injected\n');
  });

  it('PUT /api/pages/:id: a token in a review space may not change icon, cover or order; markdown alone becomes a proposal', async () => {
    const pat = { pat: editorWrite };
    const id = (await storage.createPage({ space: review, parentPath: '', title: 'Iconed', kind: 'doc' }, { docBody: '# Iconed\n' })).id;
    const proposalsOf = async () => Number((await pool.queryOne<{ n: string }>('SELECT count(*) AS n FROM page_proposals WHERE page_id = $1', [id]))!.n);
    const file = await fileOf(id);

    refusedForReview(await call('PUT', `/api/pages/${id}`, pat, { icon: '🙂' }));
    refusedForReview(await call('PUT', `/api/pages/${id}`, pat, { cover: 'https://example.com/cover.png' }));
    refusedForReview(await call('PUT', `/api/pages/${id}`, pat, { markdown: '# Iconed\n\nNew text\n', icon: '🙂' }));
    refusedForReview(await call('PUT', `/api/pages/${id}`, pat, { order: 3 }));
    expect(await proposalsOf()).toBe(0);
    expect((await storage.requireEntry(id)).icon).toBeFalsy();
    expect((await storage.requireEntry(id)).cover).toBeFalsy();
    expect(await fileOf(id)).toBe(file);

    const proposed = await call('PUT', `/api/pages/${id}`, pat, { markdown: '# Iconed\n\nNew text\n' });
    expect([proposed.statusCode, proposed.json().status]).toEqual([202, 'proposed']);
    expect(await proposalsOf()).toBe(1);
    expect(await fileOf(id)).toBe(file);

    // Passes: cookie in the review space, token in a direct space.
    expect((await call('PUT', `/api/pages/${id}`, { cookie: editorCookie }, { icon: '🙂' })).statusCode).toBe(200);
    expect((await storage.requireEntry(id)).icon).toBe('🙂');
    expect((await call('PUT', `/api/pages/${fx.directPage}`, pat, { icon: '🙂' })).statusCode).toBe(200);
  });

  it('POST /api/pages/:id/copy: checks the mode of the destination, after the source and destination access checks', async () => {
    const pat = { pat: editorWrite };
    const before = await pagesIn(review);
    refusedForReview(await call('POST', `/api/pages/${fx.directPage}/copy`, pat, { toSpace: review, toParentPath: '' }));
    expect(await pagesIn(review)).toBe(before);

    // Passes: cookie into review, token out of review into direct, token within direct.
    expect((await call('POST', `/api/pages/${fx.directPage}/copy`, { cookie: editorCookie }, { toSpace: review, toParentPath: '' })).statusCode).toBe(201);
    expect((await call('POST', `/api/pages/${fx.reviewPage}/copy`, pat, { toSpace: direct, toParentPath: '' })).statusCode).toBe(201);
    expect((await call('POST', `/api/pages/${fx.directPage}/copy`, pat, { toSpace: direct, toParentPath: '' })).statusCode).toBe(201);

    // Order: a hidden source, a private destination.
    const hidden = await call('POST', `/api/pages/${fx.restricted}/copy`, pat, { toSpace: review, toParentPath: '' });
    expect([hidden.statusCode, hidden.json().error]).toEqual([404, 'page not found']);
    const closedDest = await call('POST', `/api/pages/${fx.directPage}/copy`, pat, { toSpace: closed, toParentPath: '' });
    expect([closedDest.statusCode, closedDest.json().error]).toEqual([404, 'space not found']);
  });

  describe('trash', () => {
    const trashed = async (s: string, title: string) => {
      const pageId = (await storage.createPage({ space: s, parentPath: '', title, kind: 'doc' }, { docBody: `# ${title}\n` })).id;
      await storage.deletePage(pageId, admin.id, allowDelete);
      const row = (await pool.queryOne<{ id: string; trash_path: string }>('SELECT id, trash_path FROM trash_items WHERE page_id = $1', [pageId]))!;
      return { pageId, itemId: row.id, file: path.join(trashRoot, row.trash_path) };
    };
    const kept = async (t: { pageId: string; itemId: string; file: string }) => {
      expect(await pool.queryOne('SELECT id FROM trash_items WHERE id = $1', [t.itemId])).toBeTruthy();
      await expect(fs.access(t.file)).resolves.toBeUndefined();
      expect(await storage.getEntry(t.pageId)).toBeFalsy();
    };

    it('refuses a token restore, purge or bulk purge of a review space, and keeps files and rows', async () => {
      const pat = { pat: adminWrite };
      const t = await trashed(review, 'Trashed one');
      const u = await trashed(review, 'Trashed two');
      refusedForReview(await call('POST', `/api/trash/${t.itemId}/restore`, pat));
      refusedForReview(await call('DELETE', `/api/trash/${t.itemId}`, pat));
      refusedForReview(await call('DELETE', `/api/trash?space=${review}`, pat));
      await kept(t);
      await kept(u);

      // Passes: the same token in a direct space, a cookie in the review space.
      const d = await trashed(direct, 'Direct trashed');
      expect((await call('POST', `/api/trash/${d.itemId}/restore`, pat)).statusCode).toBe(200);
      const e = await trashed(direct, 'Direct purged');
      expect((await call('DELETE', `/api/trash/${e.itemId}`, pat)).statusCode).toBe(200);
      await trashed(direct, 'Bulk purged');
      const bulk = await call('DELETE', `/api/trash?space=${direct}`, pat);
      expect([bulk.statusCode, bulk.json()]).toEqual([200, { removed: 1 }]);
      expect((await call('POST', `/api/trash/${t.itemId}/restore`, { cookie: adminCookie })).statusCode).toBe(200);
      expect(await storage.getEntry(t.pageId)).toBeTruthy();
      expect((await call('DELETE', `/api/trash/${u.itemId}`, { cookie: adminCookie })).statusCode).toBe(200);
    });

    it("answers a token that cannot see the row or the space with the service's own refusal", async () => {
      const t = await trashed(review, 'Not for editors');
      const editorPat = { pat: editorWrite };
      const restore = await call('POST', `/api/trash/${t.itemId}/restore`, editorPat);
      expect([restore.statusCode, restore.json().error]).toEqual([403, 'requires admin role in this space, or instance admin']);
      const purge = await call('DELETE', `/api/trash/${t.itemId}`, editorPat);
      expect([purge.statusCode, purge.json().error]).toEqual([403, 'requires admin role in this space, or instance admin']);
      // `?space` outside the caller's trash scope: nothing to purge, no word about the mode.
      const bulk = await call('DELETE', `/api/trash?space=${review}`, editorPat);
      expect([bulk.statusCode, bulk.json()]).toEqual([200, { removed: 0 }]);
      await kept(t);
    });
  });

  it('POST /api/spaces/:space/git/resolve-conflict: a token needs its own editor role, then passes the review check', async () => {
    const body = { path: 'nothing.md', choice: 'keep-page' };
    refusedForReview(await call('POST', `/api/spaces/${review}/git/resolve-conflict`, { pat: editorWrite }, body));
    // Passes the guard, then fails on the absent conflict: cookie in review, token in direct, and an instance admin's
    // cookie on a private space it has no role in (the administrator bypass stays for people).
    const noConflict = [400, 'no unresolved deletion or binary conflict for this path'];
    for (const [s, auth] of [
      [review, { cookie: editorCookie }],
      [direct, { pat: editorWrite }],
      [closed, { cookie: outsiderCookie }],
    ] as Array<[string, Auth]>) {
      const res = await call('POST', `/api/spaces/${s}/git/resolve-conflict`, auth, body);
      expect([res.statusCode, res.json().error]).toEqual(noConflict);
    }
    // An instance admin's token has no role in a private space: no administrator bypass for it.
    const outsider = await call('POST', `/api/spaces/${closed}/git/resolve-conflict`, { pat: outsiderWrite }, body);
    expect([outsider.statusCode, outsider.json().error]).toEqual([404, 'space not found']);
  });

  describe('POST /api/import/confluence', () => {
    const pageUrl = 'https://wiki.example.com/wiki/spaces/ENG/pages/1/Hello';
    let started: MockInstance<typeof confluenceImport.startImportJob>;
    let saved: MockInstance<typeof userConfluenceCredentials.saveCredential>;
    let network: MockInstance<typeof fetch>;
    beforeEach(() => {
      started = vi.spyOn(confluenceImport, 'startImportJob').mockImplementation(
        (source) => ({ id: DUMMY, status: 'queued', total: 0, done: 0, currentTitle: null, error: null, targetSpace: source.targetSpace ?? null }),
      );
      saved = vi.spyOn(userConfluenceCredentials, 'saveCredential');
      network = vi.spyOn(globalThis, 'fetch').mockRejectedValue(new Error('no network in this test'));
    });
    afterEach(() => vi.restoreAllMocks());

    const importInto = (targetSpace: string, auth: Auth, extra: Record<string, unknown> = { auth: { kind: 'pat', token: 'conf-token' }, save: true }) =>
      call('POST', '/api/import/confluence', auth, { pageUrl, targetSpace, ...extra });
    const nothingDone = () => {
      expect(started).not.toHaveBeenCalled();
      expect(saved).not.toHaveBeenCalled();
      expect(network).not.toHaveBeenCalled();
    };

    it('refuses a token import into an existing review space, named by slug or by name, before saving or starting anything', async () => {
      refusedForReview(await importInto(review, { pat: editorWrite }));
      refusedForReview(await importInto(`RM Review ${run}`, { pat: editorWrite }));
      // The target is refused before the credential is even looked at.
      refusedForReview(await importInto(review, { pat: editorWrite }, { auth: { kind: 'basic', token: 'conf-token' }, save: true }));
      nothingDone();
    });

    it('never joins a target the lookup did not return: a new space is created instead', async () => {
      vi.spyOn(confluenceImport, 'findTargetSpace').mockResolvedValueOnce(undefined);
      const res = await importInto(review, { pat: editorWrite }, { auth: { kind: 'pat', token: 'conf-token' } });
      expect(res.statusCode).toBe(201);
      const created = res.json().targetSpace as string;
      slugs.push(created);
      expect(created).not.toBe(review);
      expect(started.mock.calls.map(([source]) => source.targetSpace)).toEqual([created]);
    });

    it('refuses a bad credential or URL with save before creating the new target space', async () => {
      const name = `RM Import New ${run}`;
      const noEmail = await importInto(name, { pat: editorWrite }, { auth: { kind: 'basic', token: 'conf-token' }, save: true });
      expect([noEmail.statusCode, noEmail.json().error]).toEqual([400, 'email is required for a cloud (email + API token) Confluence credential']);
      const badUrl = await call('POST', '/api/import/confluence', { pat: editorWrite }, {
        pageUrl: 'https://wiki.example.com/not-confluence/1',
        targetSpace: name,
        auth: { kind: 'pat', token: 'conf-token' },
        save: true,
      });
      expect([badUrl.statusCode, badUrl.json().error]).toEqual([400, expect.stringMatching(/does not look like a Confluence URL/)]);
      const patOnWhiteboard = await call('POST', '/api/import/confluence', { pat: editorWrite }, {
        pageUrl: 'https://example-team.atlassian.net/wiki/spaces/ENG/whiteboard/1',
        targetSpace: name,
        auth: { kind: 'pat', token: 'conf-token' },
        save: true,
      });
      expect([patOnWhiteboard.statusCode, patOnWhiteboard.json().error]).toEqual([400, expect.stringMatching(/email \+ API token/)]);
      expect(await confluenceImport.findTargetSpace(name)).toBeUndefined();
      nothingDone();
    });

    it('lets a cookie into a review space and a token into a direct or new space; saves only a raw auth, after the checks', async () => {
      const ok = (res: { statusCode: number }) => expect(res.statusCode).toBe(201);
      ok(await importInto(review, { cookie: editorCookie }, { auth: { kind: 'pat', token: 'conf-token' } }));
      ok(await importInto(direct, { pat: editorWrite }, { auth: { kind: 'pat', token: 'conf-token' } }));
      expect(started.mock.calls.map(([source]) => source.targetSpace)).toEqual([review, direct]);
      expect(saved).not.toHaveBeenCalled();

      const cred = await userConfluenceCredentials.saveCredential(editor.id, 'wiki.example.com', 'pat', 'conf-token');
      saved.mockClear();
      ok(await importInto(direct, { cookie: editorCookie }, { credentialId: cred.id, save: true }));
      // As with saved git access: whoever holds an API token does not get to use what its owner saved.
      expect((await importInto(direct, { pat: editorWrite }, { credentialId: cred.id })).statusCode).toBe(403);
      expect(saved).not.toHaveBeenCalled();

      const name = `RM Import Fresh ${run}`;
      const fresh = await importInto(name, { pat: editorWrite });
      ok(fresh);
      const slug = (await confluenceImport.findTargetSpace(name))!;
      slugs.push(slug);
      expect(fresh.json().targetSpace).toBe(slug);
      expect(saved).toHaveBeenCalledExactlyOnceWith(editor.id, 'wiki.example.com', 'pat', 'conf-token', { email: undefined });

      // The new space starts direct; once in review, the same token is refused there.
      await proposals.setAgentWriteMode(slug, 'review');
      const calls = [started.mock.calls.length, saved.mock.calls.length];
      refusedForReview(await importInto(slug, { pat: editorWrite }));
      expect([started.mock.calls.length, saved.mock.calls.length]).toEqual(calls);
      expect(network).not.toHaveBeenCalled();
    });

    it("answers a token without access with the handler's own refusal, not the review message", async () => {
      for (const pat of [editorWrite, outsiderWrite]) {
        const res = await importInto(closed, { pat }, { auth: { kind: 'pat', token: 'conf-token' }, save: true, targetSpaceMode: 'existing' });
        expect([res.statusCode, res.json().error]).toEqual([404, 'space not found']);
      }
      nothingDone();
    });
  });

  describe('POST /api/forms/:id/submit', () => {
    const publicForm = async (s: string) => {
      const table = await storage.createPage({ space: s, parentPath: '', title: `Signup ${s}`, kind: 'table', columns: [{ id: 'name', name: 'Name', type: 'text' }] } as never);
      const form = await storage.createFormFromTable(table.id);
      await storage.writeFormDoc(form.id, { ...(await storage.readFreshFormDoc(form.id)), public: true });
      const share = await shares.createShareLink(form.id, admin.id, 'view', 'http://folio.example');
      return { formId: form.id, tableId: table.id, shareToken: share.url.slice(share.url.lastIndexOf('/') + 1) };
    };
    const submit = (formId: string, auth: Auth, shareToken?: string) => call('POST', `/api/forms/${formId}/submit`, auth, { values: { name: 'Ada' }, ...(shareToken ? { shareToken } : {}) });

    it('refuses a token submission into a review space and a read token anywhere; cookie and share link unchanged', async () => {
      const r = await publicForm(review);
      const d = await publicForm(direct);
      const table = await fileOf(r.tableId);
      refusedForReview(await submit(r.formId, { pat: editorWrite }));
      expect(await fileOf(r.tableId)).toBe(table);

      const readDirect = await submit(d.formId, { pat: editorRead });
      expect([readDirect.statusCode, readDirect.json().error]).toEqual([403, 'this action requires a token with write scope']);
      // The token wins over a valid share link, as a member wins over it.
      const readWithShare = await submit(d.formId, { pat: editorRead }, d.shareToken);
      expect([readWithShare.statusCode, readWithShare.json().error]).toEqual([403, 'this action requires a token with write scope']);

      expect((await submit(r.formId, { cookie: editorCookie })).statusCode).toBe(201);
      const anon = await submit(r.formId, {}, r.shareToken);
      expect([anon.statusCode, anon.json().error]).toEqual([201, undefined]);
      expect((await submit(d.formId, { pat: editorWrite })).statusCode).toBe(201);

      // Order: a token whose owner is not in the review space gets the membership refusal (the 404 of an unknown form).
      const c = await publicForm(closed);
      const outside = await submit(c.formId, { pat: editorWrite });
      expect([outside.statusCode, outside.json().error]).toEqual([404, 'form not found']);
    });
  });

  describe('GET /api/forms/:id/table', () => {
    // A form whose paired table changed slug: its stored `table:` path is stale until something heals it.
    const stalePair = async (s: string) => {
      const form = await storage.createPage({ space: s, parentPath: '', title: `Stale ${s}`, kind: 'form' } as never);
      const tableId = (await storage.getEntryIdByExactPath(s, (await storage.readFreshFormDoc(form.id)).table))!;
      await storage.renamePageSlug(tableId, `stale-answers-${run}`);
      return { formId: form.id, tableId };
    };
    const resolveTable = (formId: string, auth: Auth) =>
      app.inject({ method: 'GET', url: `/api/forms/${formId}/table`, headers: auth.cookie ? { cookie: auth.cookie } : { authorization: `Bearer ${auth.pat}` } });

    it('a token resolves the table without rewriting the form, in a direct and a review space; a web session heals it', async () => {
      for (const [s, pat] of [[direct, editorRead], [review, editorWrite]] as const) {
        const { formId, tableId } = await stalePair(s);
        const before = await fileOf(formId);
        const res = await resolveTable(formId, { pat });
        expect([res.statusCode, res.json().id]).toEqual([200, tableId]);
        expect(await fileOf(formId)).toBe(before);
      }
      const { formId, tableId } = await stalePair(direct);
      expect((await resolveTable(formId, { cookie: editorCookie })).json().id).toBe(tableId);
      expect((await storage.readFreshFormDoc(formId)).table).toBe((await storage.requireEntry(tableId)).relPath);
    });
  });
});
