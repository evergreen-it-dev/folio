/**
 * Trash routes over HTTP with a personal access token: a token gets the
 * ordinary trash scope (the spaces its owner administers) even for an
 * instance admin, never reaches a deleted space (kind='space'), and must name
 * the space it empties. The same requests on a cookie session keep the
 * instance-admin `all` scope.
 */
import * as fs from 'node:fs/promises';
import * as path from 'node:path';
import Fastify, { type FastifyInstance } from 'fastify';
import * as fastifyCookieModule from '@fastify/cookie';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { ApiTokenScope, User } from '../../shared/contracts.js';
import * as authStore from '../auth/store.js';
import * as session from '../auth/session.js';
import { allowDelete, deleteTestSpace, setUpTestSchema } from '../db/testSchema.js';
import { queryOne } from '../db/pool.js';
import { HttpError } from '../errors.js';
import * as gitSync from '../gitSync.js';
import * as storage from '../storage.js';
import { listPageChanges } from '../pageChanges.js';
import { registerRoutes } from '../routes.js';
import { registerPageChangeRoutes } from '../pageChangesRoutes.js';
import { registerTrashRoutes } from './routes.js';
import type { TrashRow } from './service.js';
import { __setTrashRootForTests, getTrashRoot } from './paths.js';

interface TrashList {
  items: { id: string; pageId: string; kind: string; space: string }[];
  spaces: string[];
}
const viaBrowserOnly = /not available via API token/;

describe('trash routes: a token never gets the instance-admin scope nor a deleted space', () => {
  let teardown: () => Promise<void>;
  let app: FastifyInstance;
  let admin: User;
  let spaceAdmin: User;
  let adminCookie: string;
  let adminRead: string;
  let adminWrite: string;
  const slugs = new Set<string>();
  const run = Date.now().toString(36);

  const cookieOf = async (u: User) => `${session.SESSION_COOKIE_NAME}=${(await authStore.createSession(u.id)).token}`;
  const patOf = async (u: User, scopes: ApiTokenScope[]) => (await authStore.createApiToken(u.id, `t-${scopes.join('-')}`, scopes)).token;
  const call = (method: 'GET' | 'POST' | 'DELETE', url: string, auth: { cookie?: string; pat?: string }, payload?: object) =>
    app.inject({
      method,
      url,
      headers: { ...(auth.cookie ? { cookie: auth.cookie } : {}), ...(auth.pat ? { authorization: `Bearer ${auth.pat}` } : {}) },
      ...(payload ? { payload } : {}),
    });
  const list = async (auth: { cookie?: string; pat?: string }): Promise<TrashList> => {
    const res = await call('GET', '/api/trash', auth);
    expect(res.statusCode).toBe(200);
    return res.json() as TrashList;
  };

  async function space(name: string, owner: User): Promise<string> {
    const s = await storage.createSpace(`${name} ${run}`, owner.id);
    slugs.add(s.slug);
    await authStore.setMembership(s.slug, owner.id, 'admin');
    return s.slug;
  }
  async function trashedPage(slug: string, title: string): Promise<TrashRow> {
    const p = await storage.createPage({ space: slug, parentPath: '', title, kind: 'doc' });
    await storage.deletePage(p.id, null, allowDelete);
    return (await queryOne<TrashRow>('SELECT * FROM trash_items WHERE page_id = $1', [p.id]))!;
  }
  async function trashedSpace(name: string, owner: User): Promise<TrashRow> {
    const slug = await space(name, owner);
    await storage.deleteSpace(slug, owner.id);
    return (await queryOne<TrashRow>(`SELECT * FROM trash_items WHERE kind = 'space' AND page_id = $1`, [slug]))!;
  }
  const rowExists = async (id: string) => (await queryOne('SELECT 1 FROM trash_items WHERE id = $1', [id])) !== undefined;
  const rowCount = async () => Number((await queryOne<{ n: string }>('SELECT count(*)::text AS n FROM trash_items'))!.n);
  const onDisk = (row: TrashRow) =>
    fs.access(path.join(getTrashRoot(), row.trash_path)).then(
      () => true,
      () => false,
    );

  let trashRoot: string;

  beforeAll(async () => {
    teardown = await setUpTestSchema();
    // A trash root of its own (never the checkout's data/.trash, which the boot backfill would record), on the repos' filesystem (EXDEV from /tmp).
    await fs.mkdir(path.dirname(storage.REPOS_DIR), { recursive: true });
    trashRoot = await fs.mkdtemp(path.join(path.dirname(storage.REPOS_DIR), '.trash-test-'));
    __setTrashRootForTests(trashRoot);
    admin = await authStore.createUser({ email: `trash-adm-${run}@test.local`, name: 'Admin', passwordHash: 'x', isAdmin: true });
    spaceAdmin = await authStore.createUser({ email: `trash-sa-${run}@test.local`, name: 'Space Admin', passwordHash: 'x', isAdmin: false });
    adminCookie = await cookieOf(admin);
    adminRead = await patOf(admin, ['read']);
    adminWrite = await patOf(admin, ['read', 'write']);
    const a = Fastify();
    a.decorateRequest('authUser', null);
    a.setErrorHandler((err, _req, reply) =>
      err instanceof HttpError ? reply.status(err.status).send({ error: err.message }) : reply.status(500).send({ error: String(err) }),
    );
    await a.register(fastifyCookieModule.default);
    await a.register(async (scope) => {
      scope.addHook('onRequest', session.requireSession);
      registerRoutes(scope);
      registerTrashRoutes(scope);
      registerPageChangeRoutes(scope);
    });
    await a.ready();
    app = a;
  });

  afterAll(async () => {
    await app?.close();
    await gitSync.flushAllPendingSyncs();
    for (const s of slugs) await deleteTestSpace(s).catch(() => {});
    await teardown?.();
    __setTrashRootForTests(null);
    await fs.rm(trashRoot, { recursive: true, force: true }).catch(() => {});
  });

  it('an instance-admin read token lists only the spaces it administers; its cookie also sees the other space', async () => {
    const mine = await trashedPage(await space('Mine', admin), 'Mine page');
    const theirs = await trashedPage(await space('Theirs', spaceAdmin), 'Their page');
    const gone = await trashedSpace('Listed gone', admin);

    const tokenList = await list({ pat: adminRead });
    const byToken = tokenList.items.map((i) => i.id);
    expect(byToken).toContain(mine.id);
    expect(byToken).not.toContain(theirs.id);
    expect(byToken).not.toContain(gone.id);
    expect(tokenList.spaces).toContain(mine.space_slug);
    expect(tokenList.spaces).not.toContain(theirs.space_slug);
    expect(tokenList.spaces).not.toContain(gone.space_slug);

    const byCookie = (await list({ cookie: adminCookie })).items.map((i) => i.id);
    expect(byCookie).toEqual(expect.arrayContaining([mine.id, theirs.id]));
  });

  it('a write token cannot restore a deleted space, even one its owner administered; the cookie can', async () => {
    const row = await trashedSpace('Gone', admin);

    const tokenList = await list({ pat: adminWrite });
    expect(tokenList.items.map((i) => i.id)).not.toContain(row.id);
    expect(tokenList.spaces).not.toContain(row.space_slug);
    const res = await call('POST', `/api/trash/${row.id}/restore`, { pat: adminWrite });
    expect(res.statusCode).toBe(403);
    expect(res.json().error).toMatch(viaBrowserOnly);
    expect(await storage.spaceExists(row.page_id)).toBe(false);
    expect(await rowExists(row.id)).toBe(true);
    expect(await onDisk(row)).toBe(true);

    const ok = await call('POST', `/api/trash/${row.id}/restore`, { cookie: adminCookie });
    expect(ok.statusCode).toBe(200);
    expect(await storage.spaceExists(row.page_id)).toBe(true);
  });

  it('a write token cannot purge another space item nor a space item: rows and files stay', async () => {
    const theirs = await trashedPage(await space('Not mine', spaceAdmin), 'Kept page');
    const spaceRow = await trashedSpace('Gone kept', admin);

    for (const row of [theirs, spaceRow]) {
      const res = await call('DELETE', `/api/trash/${row.id}`, { pat: adminWrite });
      expect(res.statusCode).toBe(403);
      expect(res.json().error).toMatch(viaBrowserOnly);
      expect(await rowExists(row.id)).toBe(true);
      expect(await onDisk(row)).toBe(true);
    }
  });

  it('DELETE /api/trash by token needs ?space (400, nothing removed); with it, only that space is emptied', async () => {
    const first = await space('Empty one', admin);
    const firstRow = await trashedPage(first, 'Emptied');
    const secondRow = await trashedPage(await space('Empty two', admin), 'Untouched');
    const before = await rowCount();

    const refused = await call('DELETE', '/api/trash', { pat: adminWrite });
    expect(refused.statusCode).toBe(400);
    expect(await rowCount()).toBe(before);
    expect(await onDisk(firstRow)).toBe(true);

    const res = await call('DELETE', `/api/trash?space=${first}`, { pat: adminWrite });
    expect(res.statusCode).toBe(200);
    expect(res.json()).toEqual({ removed: 1 });
    expect(await rowExists(firstRow.id)).toBe(false);
    expect(await onDisk(firstRow)).toBe(false);
    expect(await rowExists(secondRow.id)).toBe(true);
    expect(await onDisk(secondRow)).toBe(true);
    expect(await rowCount()).toBe(before - 1);
  });

  it('DELETE /api/trash?space= by token removes nothing in a space it does not administer nor in a deleted space', async () => {
    const theirs = await trashedPage(await space('Empty theirs', spaceAdmin), 'Not emptied');
    const gone = await trashedSpace('Empty gone', admin);

    for (const row of [theirs, gone]) {
      const res = await call('DELETE', `/api/trash?space=${row.space_slug}`, { pat: adminWrite });
      expect(res.statusCode).toBe(200);
      expect(res.json()).toEqual({ removed: 0 });
      expect(await rowExists(row.id)).toBe(true);
      expect(await onDisk(row)).toBe(true);
    }
  });

  it('the admin of a deleted space (per its snapshot) sees it with a cookie, not with a token', async () => {
    const row = await trashedSpace('Snapshot', spaceAdmin);
    expect((await list({ cookie: await cookieOf(spaceAdmin) })).items.map((i) => i.id)).toContain(row.id);
    const tokenList = await list({ pat: await patOf(spaceAdmin, ['read']) });
    expect(tokenList.items.map((i) => i.id)).not.toContain(row.id);
    expect(tokenList.spaces).not.toContain(row.space_slug);
  });

  it('a write token gets the browser-session refusal only for a row its cookie would see; otherwise the same refusal for every kind', async () => {
    const ownGone = await trashedSpace('Own gone', spaceAdmin);
    const saWrite = await patOf(spaceAdmin, ['read', 'write']);
    const outsider = await authStore.createUser({ email: `trash-out-${run}@test.local`, name: 'Outsider', passwordHash: 'x', isAdmin: false });
    const outWrite = await patOf(outsider, ['read', 'write']);
    const othersGone = await trashedSpace('Others gone', spaceAdmin);
    const othersPage = await trashedPage(await space('Others page', spaceAdmin), 'Others page');

    const cases: [string, TrashRow, RegExp][] = [
      [saWrite, ownGone, viaBrowserOnly],
      [outWrite, othersGone, /requires admin role in this space/],
      [outWrite, othersPage, /requires admin role in this space/],
    ];
    const outsiderErrors: Record<'POST' | 'DELETE', string[]> = { POST: [], DELETE: [] };
    for (const [pat, row, error] of cases) {
      for (const [method, url] of [
        ['POST', `/api/trash/${row.id}/restore`],
        ['DELETE', `/api/trash/${row.id}`],
      ] as const) {
        const res = await call(method, url, { pat });
        expect(res.statusCode, `${method} ${row.kind}`).toBe(403);
        expect(res.json().error, `${method} ${row.kind}`).toMatch(error);
        if (pat === outWrite) outsiderErrors[method].push(res.json().error);
      }
      expect(await rowExists(row.id)).toBe(true);
      expect(await onDisk(row)).toBe(true);
    }
    // No oracle on the row kind: the outsider's space and page refusals are the very same message.
    expect(outsiderErrors.POST[0]).toBe(outsiderErrors.POST[1]);
    expect(outsiderErrors.DELETE[0]).toBe(outsiderErrors.DELETE[1]);
  });

  it('a stranger creating a space with the name of a deleted one gets another slug and none of its trash', async () => {
    const oldSlug = await space('Reused', spaceAdmin);
    const p = await storage.createPage({ space: oldSlug, parentPath: '', title: 'Old private page', kind: 'doc' });
    await storage.deletePage(p.id, spaceAdmin.id, allowDelete);
    await storage.deleteSpace(oldSlug, spaceAdmin.id);
    const stranger = await authStore.createUser({ email: `trash-stranger-${run}@test.local`, name: 'Stranger', passwordHash: 'x', isAdmin: false });
    const strangerCookie = await cookieOf(stranger);

    const created = await call('POST', '/api/spaces', { cookie: strangerCookie }, { name: `Reused ${run}` });
    expect(created.statusCode).toBe(201);
    const freshSlug = (created.json() as { slug: string }).slug;
    slugs.add(freshSlug);
    expect(freshSlug).not.toBe(oldSlug);
    expect(await list({ cookie: strangerCookie })).toMatchObject({ items: [], spaces: [] });
  });

  it('undo by token: an instance admin cannot restore its own deletion in a space it does not administer', async () => {
    const slug = await space('Undo elsewhere', spaceAdmin);
    await authStore.setMembership(slug, admin.id, 'editor');
    const p = await storage.createPage({ space: slug, parentPath: '', title: 'Undone', kind: 'doc' });
    expect((await call('DELETE', `/api/pages/${p.id}`, { cookie: adminCookie })).statusCode).toBe(200);
    const change = (await listPageChanges(admin.id, slug)).find((c) => c.action === 'page.delete')!;
    const row = (await queryOne<TrashRow>('SELECT * FROM trash_items WHERE page_id = $1', [p.id]))!;

    const res = await call('POST', `/api/spaces/${slug}/changes/${change.id}/undo`, { pat: adminWrite });
    expect(res.statusCode).toBe(403);
    expect(res.json().error).toMatch(viaBrowserOnly);
    expect(await rowExists(row.id)).toBe(true);
    expect(await onDisk(row)).toBe(true);
    expect(await storage.getEntry(p.id)).toBeUndefined();

    const ok = await call('POST', `/api/spaces/${slug}/changes/${change.id}/undo`, { cookie: adminCookie });
    expect(ok.statusCode).toBe(200);
    expect(await rowExists(row.id)).toBe(false);
  });
});
