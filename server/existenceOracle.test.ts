/**
 * Existence oracle: a caller who may not see a space, page, form or file gets exactly the answer of one that does
 * not exist (same status, same body). 403 stays only for a caller who can see the thing but holds too low a role.
 * Real PG schema, the protected routes as server/index.ts mounts them, and a real http server for WS /collab.
 */
import * as fs from 'node:fs/promises';
import * as http from 'node:http';
import * as path from 'node:path';
import Fastify, { type FastifyInstance, type FastifyRequest } from 'fastify';
import * as fastifyCookieModule from '@fastify/cookie';
import { ulid } from 'ulidx';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import type { User } from '../shared/contracts.js';
import { applyAccessBulk } from './access/routes.js';
import * as authStore from './auth/store.js';
import * as session from './auth/session.js';
import * as collab from './collab.js';
import * as confluenceImport from './confluenceImport.js';
import { deleteTestSpace, setUpTestSchema } from './db/testSchema.js';
import { HttpError } from './errors.js';
import { registerFileRoutes } from './fileAccess.js';
import { registerPublicFormRoutes } from './forms/routes.js';
import * as pageAccess from './pageAccess.js';
import { registerProtectedRoutes } from './protectedRoutes.js';
import { __resetRateLimitsForTests } from './rateLimit.js';
import * as shares from './shares.js';
import * as storage from './storage.js';
import { __setTrashRootForTests } from './trash/paths.js';

vi.setConfig({ testTimeout: 60_000, hookTimeout: 60_000 });

const UNKNOWN_SPACE = 'no-such-space-oracle';
const UNKNOWN_PAGE = '01JZZZZZZZZZZZZZZZZZZZZZZZ';

describe('existence oracle: hidden answers like absent', () => {
  let teardown: () => Promise<void>;
  let app: FastifyInstance;
  let server: http.Server;
  let port: number;
  let trashRoot: string;
  let priv: string;
  let mine: string;
  const extraSpaces: string[] = [];
  const users: Record<string, User> = {};
  const cookie: Record<string, string> = {};
  const pages: Record<string, storage.PageIndexEntry> = {};

  async function user(name: string, isAdmin = false): Promise<void> {
    const stamp = `${Date.now()}-${Math.random().toString(36).slice(2, 7)}`;
    users[name] = await authStore.createUser({ email: `oracle-${name}-${stamp}@example.com`, name, passwordHash: 'x', isAdmin });
    cookie[name] = `${session.SESSION_COOKIE_NAME}=${(await authStore.createSession(users[name].id)).token}`;
  }
  const inject = (method: 'GET' | 'POST', url: string, who?: string, payload?: unknown) =>
    app.inject({ method, url, headers: who ? { cookie: cookie[who] } : {}, ...(method === 'POST' ? { payload: (payload ?? {}) as object } : {}) });
  const answer = (res: { statusCode: number; json: () => unknown }) => [res.statusCode, res.json()];
  /** Status and message of what `run` throws, for the session helpers called without HTTP. */
  async function refusal(run: () => Promise<unknown>): Promise<[number, string] | 'passed'> {
    try {
      await run();
      return 'passed';
    } catch (err) {
      if (err instanceof HttpError) return [err.status, err.message];
      throw err;
    }
  }
  const as = (who: string) => ({ authUser: users[who] }) as unknown as FastifyRequest;

  /** Status of a raw WebSocket upgrade on /collab/<id> (101 when accepted). */
  function upgradeStatus(id: string, who?: string): Promise<number> {
    return new Promise((resolve, reject) => {
      const req = http.request({
        host: '127.0.0.1',
        port,
        path: `/collab/${encodeURIComponent(id)}`,
        headers: {
          Connection: 'Upgrade',
          Upgrade: 'websocket',
          'Sec-WebSocket-Version': '13',
          'Sec-WebSocket-Key': 'dGhlIHNhbXBsZSBub25jZQ==',
          ...(who ? { cookie: cookie[who] } : {}),
        },
      });
      req.on('response', (res) => {
        res.resume();
        resolve(res.statusCode ?? 0);
      });
      req.on('upgrade', (_res, socket) => {
        socket.destroy();
        resolve(101);
      });
      req.on('error', reject);
      req.end();
    });
  }

  beforeAll(async () => {
    teardown = await setUpTestSchema();
    trashRoot = await fs.mkdtemp(path.join(path.dirname(storage.REPOS_DIR), '.trash-test-'));
    __setTrashRootForTests(trashRoot);
    await user('owner');
    await user('viewer');
    await user('outsider');
    await user('instAdmin', true);
    priv = (await storage.createSpace(`Oracle Private ${Date.now()}`, users.owner.id)).slug;
    mine = (await storage.createSpace(`Oracle Mine ${Date.now()}`, users.outsider.id)).slug;
    await authStore.setMembership(priv, users.owner.id, 'admin');
    await authStore.setMembership(priv, users.viewer.id, 'viewer');
    await authStore.setMembership(mine, users.outsider.id, 'editor');

    const doc = async (title: string, body: string) => {
      const meta = await storage.createPage({ space: priv, parentPath: '', title, kind: 'doc' });
      await storage.writeDocBody(meta.id, `# ${title}\n\n${body}\n`);
      return storage.requireEntry(meta.id);
    };
    pages.open = await doc('Open', 'Open text.');
    pages.secret = await doc('Secret', 'Secret text.\n\n![chart](secret/chart.png)');
    await pageAccess.setAccess(users.owner, pages.secret, 'restricted', []);
    pages.base = await storage.requireEntry((await storage.createPage({ space: priv, parentPath: '', title: 'Base', kind: 'base' })).id);
    const table = await storage.createPage({ space: priv, parentPath: '', title: 'Signup', kind: 'table', columns: [{ id: 'name', name: 'Name', type: 'text' }] } as never);
    pages.form = await storage.requireEntry((await storage.createFormFromTable(table.id)).id);
    await storage.writeFormDoc(pages.form.id, { ...(await storage.readFreshFormDoc(pages.form.id)), public: true });
    await fs.mkdir(path.join(storage.getSpaceDir(priv), 'secret'), { recursive: true });
    await fs.writeFile(path.join(storage.getSpaceDir(priv), 'secret/chart.png'), 'SECRET-CHART');

    const a = Fastify();
    a.decorateRequest('authUser', null);
    a.setErrorHandler((err, _request, reply) => {
      if (err instanceof HttpError) return reply.status(err.status).send({ error: err.message });
      return reply.status(500).send({ error: err instanceof Error ? err.message : 'internal error' });
    });
    await a.register(fastifyCookieModule.default);
    registerPublicFormRoutes(a);
    await a.register(registerFileRoutes);
    await a.register(async (scope) => registerProtectedRoutes(scope));
    await a.ready();
    app = a;

    collab.initCollab();
    server = http.createServer();
    collab.attachToServer(server);
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    const addr = server.address();
    port = typeof addr === 'object' && addr ? addr.port : 0;
  });

  afterAll(async () => {
    server?.closeAllConnections?.();
    await new Promise<void>((resolve) => (server ? server.close(() => resolve()) : resolve()));
    await app?.close();
    for (const s of [priv, mine, ...extraSpaces]) await deleteTestSpace(s).catch(() => {});
    __setTrashRootForTests(null);
    if (trashRoot) await fs.rm(trashRoot, { recursive: true, force: true });
    await teardown?.();
  });

  describe('session helpers', () => {
    it('requireSpaceRole: unknown and private spaces are the same 404; a viewer below the role gets 403', async () => {
      const absent = await refusal(() => session.requireSpaceRole(as('outsider'), UNKNOWN_SPACE, 'viewer'));
      expect(absent).toEqual([404, 'space not found']);
      expect(await refusal(() => session.requireSpaceRole(as('outsider'), priv, 'viewer'))).toEqual(absent);
      expect(await refusal(() => session.requireSpaceRole(as('instAdmin'), priv, 'viewer'))).toEqual(absent);
      expect(await refusal(() => session.requireSpaceRole(as('viewer'), priv, 'editor'))).toEqual([403, 'requires editor+ role in this space']);
      expect(await refusal(() => session.requireSpaceRole(as('viewer'), priv, 'viewer'))).toBe('passed');
    });

    it('requireSpaceAdministrator: unknown and private spaces are the same 404; a viewer gets 403; an instance admin passes', async () => {
      const absent = await refusal(() => session.requireSpaceAdministrator(as('outsider'), UNKNOWN_SPACE));
      expect(absent).toEqual([404, 'space not found']);
      expect(await refusal(() => session.requireSpaceAdministrator(as('outsider'), priv))).toEqual(absent);
      expect(await refusal(() => session.requireSpaceAdministrator(as('instAdmin'), UNKNOWN_SPACE))).toEqual(absent);
      expect(await refusal(() => session.requireSpaceAdministrator(as('viewer'), priv))).toEqual([403, 'requires instance admin, or admin role in this space']);
      expect(await refusal(() => session.requireSpaceAdministrator(as('instAdmin'), priv))).toBe('passed');
      expect(await refusal(() => session.requireSpaceAdministrator(as('owner'), priv))).toBe('passed');
    });

    it('requirePageRole: unknown, unreadable-space and restricted pages are the same 404 (instance admin included); 403 only below the role', async () => {
      const absent = await refusal(() => session.requirePageRole(as('outsider'), UNKNOWN_PAGE, 'viewer'));
      expect(absent).toEqual([404, 'page not found']);
      expect(await refusal(() => session.requirePageRole(as('outsider'), pages.open.id, 'viewer'))).toEqual(absent);
      expect(await refusal(() => session.requirePageRole(as('viewer'), pages.secret.id, 'viewer'))).toEqual(absent);
      expect(await refusal(() => session.requirePageRole(as('instAdmin'), pages.secret.id, 'viewer'))).toEqual(absent);
      expect(await refusal(() => session.requirePageRole(as('viewer'), pages.open.id, 'editor'))).toEqual([403, 'requires editor+ role on this page']);
    });

    it('applyAccessBulk: one error for an unknown and a private space; the role error only for a member below admin', async () => {
      const change = (space: string) => ({ space, userId: users.viewer.id, role: 'editor' as const });
      const outsider = await applyAccessBulk(users.outsider, { changes: [change(UNKNOWN_SPACE), change(priv)] });
      expect(outsider.applied).toEqual([]);
      expect(outsider.errors.map((e) => e.error)).toEqual(['space not found or not administered', 'space not found or not administered']);
      const viewer = await applyAccessBulk(users.viewer, { changes: [change(priv)] });
      expect(viewer.errors.map((e) => e.error)).toEqual(['requires instance admin, or admin role in this space']);
      expect(await authStore.getMembershipRole(priv, users.viewer.id)).toBe('viewer');
    });
  });

  describe('HTTP routes', () => {
    it('GET /api/pages/:id/my-role: an unknown id answers like a hidden page', async () => {
      const absent = answer(await inject('GET', `/api/pages/${UNKNOWN_PAGE}/my-role`, 'outsider'));
      expect(absent).toEqual([200, { role: null }]);
      expect(answer(await inject('GET', `/api/pages/${pages.open.id}/my-role`, 'outsider'))).toEqual(absent);
      expect(answer(await inject('GET', `/api/pages/${pages.secret.id}/my-role`, 'viewer'))).toEqual(absent);
    });

    it('POST /api/pages: an invalid payload is the same 400 whether the id is unknown or someone else\'s page', async () => {
      const create = (id: string, extra: Record<string, unknown>) => inject('POST', '/api/pages', 'outsider', { space: mine, parentPath: '', title: 'Probe', id, ...extra });
      for (const extra of [{ kind: 'doc', ydocState: 'not base64!' }, { kind: 'base', base: 'filters: [' }]) {
        const absent = answer(await create(ulid(), extra));
        expect(absent[0]).toBe(400);
        expect(answer(await create(pages.secret.id, extra))).toEqual(absent);
      }
    });

    describe('POST /api/pages with a client id', () => {
      const create = (payload: Record<string, unknown>) => inject('POST', '/api/pages', 'outsider', { space: mine, parentPath: '', title: 'Probe', ...payload });

      it('an id the app minted (a ULID of now) is accepted; ids outside the client window get the malformed-id 400, before any lookup', async () => {
        const ok = await create({ id: ulid() });
        expect(ok.statusCode).toBe(201);
        const malformed = answer(await create({ id: 'not-a-ulid' }));
        expect(malformed[0]).toBe(400);
        // The id a space + path derive (taken by a real page, or free): the identical 400 either way, nothing created.
        const derivedTaken = storage.stableUlid(priv, pages.open.relPath);
        const derivedFree = storage.stableUlid(priv, 'no/such/path.md');
        for (const id of [derivedTaken, derivedFree, ulid(Date.UTC(2026, 7, 31)), ulid(Date.now() + 8 * 86_400_000), ulid(Date.now() + 5000 * 365 * 86_400_000)]) {
          expect(answer(await create({ id }))).toEqual(malformed);
          expect(await storage.getEntry(id)).toBeUndefined();
        }
        // Slightly ahead of the server clock (a device a day off) still passes.
        expect((await create({ id: ulid(Date.now() + 86_400_000) })).statusCode).toBe(201);
      });

      it('a body createPage would refuse is the same 400 whether the id is taken elsewhere or free', async () => {
        const taken = pages.secret.id;
        for (const extra of [{ kind: 'pdf' }, { kind: 'canvas' }, { kind: 'doc', fileStem: 'a/b' }, { title: '   ' }, { parentPath: 'x.artifact' }, { parentPath: 'x.artifact/sub' }]) {
          const free = answer(await create({ ...extra, id: ulid() }));
          expect(free[0]).toBe(400);
          expect(answer(await create({ ...extra, id: taken }))).toEqual(free);
        }
      });
    });

    it('POST /api/access-requests: 202 { ok: true } for unknown and private spaces and pages; 409 when access is there; 429 past the limit', async () => {
      __resetRateLimitsForTests();
      const absent = answer(await inject('POST', '/api/access-requests', 'outsider', { space: UNKNOWN_SPACE }));
      expect(absent).toEqual([202, { ok: true }]);
      expect(answer(await inject('POST', '/api/access-requests', 'outsider', { space: priv }))).toEqual(absent);
      expect(answer(await inject('POST', '/api/access-requests', 'outsider', { space: priv }))).toEqual(absent); // already pending
      expect(answer(await inject('POST', '/api/access-requests', 'outsider', { space: priv, pageId: pages.secret.id }))).toEqual(absent);
      expect(answer(await inject('POST', '/api/access-requests', 'viewer', { space: priv, pageId: UNKNOWN_PAGE }))).toEqual(absent);
      expect(answer(await inject('POST', '/api/access-requests', 'viewer', { space: priv, pageId: pages.secret.id }))).toEqual(absent);
      expect((await inject('POST', '/api/access-requests', 'viewer', { space: priv })).statusCode).toBe(409);
      expect((await inject('POST', '/api/access-requests', 'viewer', { space: priv, pageId: pages.open.id })).statusCode).toBe(409);

      __resetRateLimitsForTests();
      for (let i = 0; i < 10; i++) expect((await inject('POST', '/api/access-requests', 'outsider', { space: UNKNOWN_SPACE })).statusCode).toBe(202);
      const limited = await inject('POST', '/api/access-requests', 'outsider', { space: UNKNOWN_SPACE });
      expect(limited.statusCode).toBe(429);
      expect(Number(limited.headers['retry-after'])).toBeGreaterThan(0);
      // Per requester: another person is not held back.
      expect((await inject('POST', '/api/access-requests', 'instAdmin', { space: UNKNOWN_SPACE })).statusCode).toBe(202);
      __resetRateLimitsForTests();
    });

    it('GET /files: an unknown and a private space, and a hidden page or hidden-page file and a missing file, answer alike', async () => {
      const absentSpace = answer(await inject('GET', `/files/${UNKNOWN_SPACE}/secret/chart.png`, 'outsider'));
      expect(absentSpace).toEqual([404, { error: 'space not found' }]);
      expect(answer(await inject('GET', `/files/${priv}/secret/chart.png`, 'outsider'))).toEqual(absentSpace);
      const absentFile = answer(await inject('GET', `/files/${priv}/secret/missing.png`, 'viewer'));
      expect(absentFile).toEqual([404, { error: 'file not found' }]);
      const hidden = await inject('GET', `/files/${priv}/secret/chart.png`, 'viewer');
      expect(answer(hidden)).toEqual(absentFile);
      expect(hidden.body).not.toContain('SECRET-CHART');
      const hiddenPageFile = await inject('GET', `/files/${priv}/${pages.secret.relPath}`, 'viewer');
      expect(answer(hiddenPageFile)).toEqual(absentFile);
      expect((await inject('GET', `/files/${priv}/secret/chart.png`, 'owner')).body).toBe('SECRET-CHART');
    });

    it('POST /api/forms/:id/submit: no role, no or a wrong share token answer like an unknown form', async () => {
      const values = { values: { name: 'Ada' } };
      const absent = answer(await inject('POST', `/api/forms/${UNKNOWN_PAGE}/submit`, 'outsider', values));
      expect(absent).toEqual([404, { error: 'form not found' }]);
      expect(answer(await inject('POST', `/api/forms/${pages.form.id}/submit`, 'outsider', values))).toEqual(absent);
      expect(answer(await inject('POST', `/api/forms/${pages.form.id}/submit`, undefined, values))).toEqual(absent);
      const other = await shares.createShareLink(pages.open.id, users.owner.id, 'view', 'http://acme.example.com');
      const wrongToken = other.url.slice(other.url.lastIndexOf('/') + 1);
      expect(answer(await inject('POST', `/api/forms/${pages.form.id}/submit`, undefined, { ...values, shareToken: wrongToken }))).toEqual(absent);
      expect(answer(await inject('POST', `/api/forms/${pages.form.id}/submit`, undefined, { ...values, shareToken: 'no-such-token' }))).toEqual(absent);
      expect((await inject('POST', `/api/forms/${pages.form.id}/submit`, 'viewer', values)).statusCode).toBe(201);
    });

    it('POST /api/forms/:id/submit: a signed-in user with no role who opens a share link of the public form submits as the link\'s guest', async () => {
      const values = { values: { name: 'Link guest' } };
      const link = await shares.createShareLink(pages.form.id, users.owner.id, 'view', 'http://acme.example.com');
      const token = link.url.slice(link.url.lastIndexOf('/') + 1);
      const table = (await storage.readFreshFormDoc(pages.form.id)).table;
      const tableId = (await storage.getEntryIdByExactPath(priv, table))!;
      const rows = async () => (await (await import('./tables/service.js')).getTableSnapshot(tableId)).rows;
      const before = (await rows()).length;
      const res = await inject('POST', `/api/forms/${pages.form.id}/submit`, 'outsider', { ...values, shareToken: token });
      expect(res.statusCode).toBe(201);
      expect((await rows()).length).toBe(before + 1);
      // Recorded as the guest of the link, not as the person's name.
      expect(JSON.stringify((await rows()).at(-1))).not.toContain(users.outsider.name);
      // No valid token for this form: still the uniform 404.
      expect(answer(await inject('POST', `/api/forms/${pages.form.id}/submit`, 'outsider', { ...values, shareToken: 'no-such-token' }))).toEqual([404, { error: 'form not found' }]);
      expect(answer(await inject('POST', `/api/forms/${pages.form.id}/submit`, 'outsider', values))).toEqual([404, { error: 'form not found' }]);
      expect((await rows()).length).toBe(before + 1);
    });
  });

  describe('POST /api/import/confluence', () => {
    const pageUrl = 'https://wiki.example.com/wiki/spaces/ENG/pages/1/Hello';
    beforeEach(() => {
      vi.spyOn(confluenceImport, 'startImportJob').mockImplementation((source) => ({
        id: 'job',
        status: 'queued',
        total: 0,
        done: 0,
        currentTitle: null,
        error: null,
        targetSpace: source.targetSpace ?? null,
      }));
      vi.spyOn(globalThis, 'fetch').mockRejectedValue(new Error('no network in this test'));
    });
    afterEach(() => vi.restoreAllMocks());
    const importInto = (who: string, targetSpace: string, targetSpaceMode?: 'existing' | 'new') =>
      inject('POST', '/api/import/confluence', who, { pageUrl, auth: { kind: 'pat', token: 'conf-token' }, targetSpace, ...(targetSpaceMode ? { targetSpaceMode } : {}) });

    it("'existing': an unknown and a private space are the same 404, a viewer gets 403, and no space is created", async () => {
      const before = (await storage.listSpaces()).length;
      const absent = answer(await importInto('outsider', UNKNOWN_SPACE, 'existing'));
      expect(absent).toEqual([404, { error: 'space not found' }]);
      expect(answer(await importInto('outsider', priv, 'existing'))).toEqual(absent);
      expect((await importInto('viewer', priv, 'existing')).statusCode).toBe(403);
      expect((await storage.listSpaces()).length).toBe(before);
      const ok = await importInto('outsider', mine, 'existing');
      expect([ok.statusCode, ok.json().targetSpace]).toEqual([201, mine]);
    });

    it("'new' and no mode: a private slug as the name creates a new space instead of confirming the private one", async () => {
      for (const mode of ['new', undefined] as const) {
        const res = await importInto('outsider', priv, mode);
        expect(res.statusCode).toBe(201);
        const created = res.json().targetSpace as string;
        extraSpaces.push(created);
        expect(created).not.toBe(priv);
        expect(await authStore.getMembershipRole(created, users.outsider.id)).toBe('admin');
      }
      // No mode still finds a space the caller can see.
      expect((await importInto('outsider', mine)).json().targetSpace).toBe(mine);
    });
  });

  describe('WS /collab', () => {
    it('anonymous: unknown, restricted and non-Yjs pages are all 401', async () => {
      for (const id of [UNKNOWN_PAGE, pages.secret.id, pages.base.id, pages.open.id]) expect(await upgradeStatus(id), id).toBe(401);
    });

    it('signed in without access: unknown, unreadable-space, restricted and non-Yjs pages are all 404', async () => {
      for (const id of [UNKNOWN_PAGE, pages.open.id, pages.base.id]) expect(await upgradeStatus(id, 'outsider'), id).toBe(404);
      expect(await upgradeStatus(pages.secret.id, 'viewer')).toBe(404);
      expect(await upgradeStatus(pages.secret.id, 'instAdmin')).toBe(404);
    });

    it('with access: a non-Yjs page is a 400, a doc opens', async () => {
      expect(await upgradeStatus(pages.base.id, 'viewer')).toBe(400);
      expect(await upgradeStatus(pages.open.id, 'viewer')).toBe(101);
    });
  });
});
