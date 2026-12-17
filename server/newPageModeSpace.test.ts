/**
 * "Default mode for new pages" per space (migration 071), real PG: PATCH /api/spaces/:space/new-page-mode is for the
 * space admin only, validated and audited; SpaceInfo reports the override and the effective value (the override,
 * else the instance default); a deleted space brings the setting back from the trash.
 */
import Fastify, { type FastifyInstance } from 'fastify';
import * as fastifyCookieModule from '@fastify/cookie';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import type { SpaceInfo } from '../shared/contracts.js';
import * as authStore from './auth/store.js';
import * as session from './auth/session.js';
import { query, queryOne } from './db/pool.js';
import { deleteTestSpace, setUpTestSchema } from './db/testSchema.js';
import { HttpError } from './errors.js';
import { resetInstanceNewPageModeCache } from './newPageMode.js';
import { registerRoutes } from './routes.js';
import * as storage from './storage.js';
import { restoreTrashItem } from './trash/service.js';
import * as fs from 'node:fs/promises';
import { __resetDemoConfigForTests } from './demo.js';

async function buildApp(): Promise<FastifyInstance> {
  const app = Fastify();
  app.decorateRequest('authUser', null);
  app.setErrorHandler((err, _request, reply) => {
    if (err instanceof HttpError) return reply.status(err.status).send({ error: err.message });
    return reply.status(500).send({ error: err instanceof Error ? err.message : 'internal error' });
  });
  await app.register(fastifyCookieModule.default);
  await app.register(async (scope) => {
    scope.addHook('onRequest', session.requireSession);
    registerRoutes(scope);
  });
  await app.ready();
  return app;
}

describe('space new-page mode (real PG)', () => {
  let teardownSchema: () => Promise<void>;
  let app: FastifyInstance;
  let adminId: string;
  const cookies = {} as Record<'admin' | 'editor' | 'viewer', string>;
  const created: string[] = [];
  const saved = process.env.FOLIO_NEW_PAGE_MODE;

  beforeAll(async () => {
    teardownSchema = await setUpTestSchema();
    const stamp = Date.now();
    const users = {
      admin: await authStore.createUser({ email: `npm-admin-${stamp}@test.local`, name: 'NPM Admin', passwordHash: 'x', isAdmin: false }),
      editor: await authStore.createUser({ email: `npm-editor-${stamp}@test.local`, name: 'NPM Editor', passwordHash: 'x', isAdmin: false }),
      viewer: await authStore.createUser({ email: `npm-viewer-${stamp}@test.local`, name: 'NPM Viewer', passwordHash: 'x', isAdmin: false }),
    };
    adminId = users.admin.id;
    for (const key of ['admin', 'editor', 'viewer'] as const) cookies[key] = `${session.SESSION_COOKIE_NAME}=${(await authStore.createSession(users[key].id)).token}`;
    app = await buildApp();
    const space = await makeSpace('seed');
    await authStore.setMembership(space, users.editor.id, 'editor');
    await authStore.setMembership(space, users.viewer.id, 'viewer');
    seeded = space;
  }, 30_000);
  let seeded = '';

  beforeEach(() => {
    delete process.env.FOLIO_NEW_PAGE_MODE;
    resetInstanceNewPageModeCache();
  });
  afterEach(async () => {
    await query('UPDATE spaces SET new_page_mode = NULL WHERE slug = $1', [seeded]);
  });
  afterAll(async () => {
    if (saved === undefined) delete process.env.FOLIO_NEW_PAGE_MODE;
    else process.env.FOLIO_NEW_PAGE_MODE = saved;
    resetInstanceNewPageModeCache();
    await app?.close();
    await Promise.all(created.splice(0).map((s) => deleteTestSpace(s).catch(() => {})));
    await teardownSchema();
  });

  async function makeSpace(name: string): Promise<string> {
    const space = await storage.createSpace(`${name} ${Date.now()}`, adminId);
    await authStore.setMembership(space.slug, adminId, 'admin');
    created.push(space.slug);
    return space.slug;
  }
  const patch = (body: unknown, who: 'admin' | 'editor' | 'viewer' | null = 'admin', space = seeded) =>
    app.inject({ method: 'PATCH', url: `/api/spaces/${space}/new-page-mode`, payload: body as Record<string, unknown>, headers: who ? { cookie: cookies[who] } : {} });
  async function info(who: 'admin' | 'editor' | 'viewer' = 'editor', space = seeded): Promise<SpaceInfo> {
    const res = await app.inject({ method: 'GET', url: '/api/spaces', headers: { cookie: cookies[who] } });
    return (res.json() as { spaces: SpaceInfo[] }).spaces.find((s) => s.slug === space)!;
  }

  it('follows the instance default until a space sets its own', async () => {
    expect(await info()).toMatchObject({ newPageModeOverride: null, newPageMode: 'reading' });
    process.env.FOLIO_NEW_PAGE_MODE = 'source';
    resetInstanceNewPageModeCache();
    expect(await info()).toMatchObject({ newPageModeOverride: null, newPageMode: 'source' });
    expect((await app.inject({ method: 'GET', url: '/api/config', headers: { cookie: cookies.viewer } })).json()).toMatchObject({ newPageMode: 'source' });
    expect((await patch({ newPageMode: 'live' })).json()).toEqual({ slug: seeded, newPageModeOverride: 'live', newPageMode: 'live' });
    expect(await info()).toMatchObject({ newPageModeOverride: 'live', newPageMode: 'live' });
    // Back to the instance default.
    expect((await patch({ newPageMode: null })).json()).toMatchObject({ newPageModeOverride: null, newPageMode: 'source' });
    expect(await info()).toMatchObject({ newPageModeOverride: null, newPageMode: 'source' });
  });

  it('an override of reading beats an instance default of source', async () => {
    process.env.FOLIO_NEW_PAGE_MODE = 'source';
    resetInstanceNewPageModeCache();
    await patch({ newPageMode: 'reading' });
    expect(await info()).toMatchObject({ newPageModeOverride: 'reading', newPageMode: 'reading' });
  });

  it('an invalid instance value falls back to reading', async () => {
    process.env.FOLIO_NEW_PAGE_MODE = 'nonsense';
    resetInstanceNewPageModeCache();
    expect(await info()).toMatchObject({ newPageMode: 'reading' });
  });

  it('only a space admin can change it, and only to a valid value', async () => {
    expect((await patch({ newPageMode: 'live' }, null)).statusCode).toBe(401);
    expect((await patch({ newPageMode: 'live' }, 'editor')).statusCode).toBe(403);
    expect((await patch({ newPageMode: 'live' }, 'viewer')).statusCode).toBe(403);
    expect((await patch({ newPageMode: 'wysiwyg' })).statusCode).toBe(400);
    expect((await patch({})).statusCode).toBe(400);
    expect((await info()).newPageModeOverride).toBeNull();
  });

  it('the database refuses a value outside the three modes', async () => {
    await expect(query('UPDATE spaces SET new_page_mode = $2 WHERE slug = $1', [seeded, 'wysiwyg'])).rejects.toThrow();
  });

  it('writes an audit entry with the previous override', async () => {
    await query("DELETE FROM audit_log WHERE action = 'space.new_page_mode' AND target = $1", [seeded]);
    await patch({ newPageMode: 'live' });
    await patch({ newPageMode: 'source' });
    // recordAudit is fire-and-forget: wait for both rows.
    await vi.waitFor(async () => {
      expect(await query("SELECT 1 FROM audit_log WHERE action = 'space.new_page_mode' AND target = $1", [seeded])).toHaveLength(2);
    });
    const rows = await query<{ meta: { newPageMode: string | null; previous: string | null } }>(
      "SELECT meta FROM audit_log WHERE action = 'space.new_page_mode' AND target = $1 ORDER BY id",
      [seeded],
    );
    expect(rows.map((r) => r.meta)).toEqual([
      { newPageMode: 'live', previous: null },
      { newPageMode: 'source', previous: 'live' },
    ]);
  });

  it('is refused in the public demo (403), whoever asks', async () => {
    process.env.FOLIO_DEMO_MODE = '1';
    __resetDemoConfigForTests();
    try {
      expect((await patch({ newPageMode: 'live' })).statusCode).toBe(403);
    } finally {
      delete process.env.FOLIO_DEMO_MODE;
      __resetDemoConfigForTests();
    }
    expect((await info()).newPageModeOverride).toBeNull();
  });

  it('a read-only API token is refused (403); a write token is let through', async () => {
    const readToken = (await authStore.createApiToken(adminId, 'npm read', ['read'])).token;
    const writeToken = (await authStore.createApiToken(adminId, 'npm write', ['read', 'write'])).token;
    const send = (token: string) => app.inject({ method: 'PATCH', url: `/api/spaces/${seeded}/new-page-mode`, payload: { newPageMode: 'live' }, headers: { authorization: `Bearer ${token}` } });
    expect((await send(readToken)).statusCode).toBe(403);
    expect((await info()).newPageModeOverride).toBeNull();
    expect((await send(writeToken)).statusCode).toBe(200);
  });

  it('comes back from the trash with its space, and under -restored when its slug is taken', async () => {
    const space = await makeSpace('trash');
    await patch({ newPageMode: 'source' }, 'admin', space);
    await storage.deleteSpace(space, adminId);
    const row = (await queryOne<{ id: string; payload: { newPageMode?: string | null } }>('SELECT id, payload FROM trash_items WHERE kind = $1 AND space_slug = $2', ['space', space]))!;
    expect(row.payload.newPageMode).toBe('source');
    await restoreTrashItem({ id: adminId, isAdmin: true } as never, row.id, false);
    expect(await info('admin', space)).toMatchObject({ newPageModeOverride: 'source' });

    // Deleted again with its slug taken on disk: it comes back as <slug>-restored with the setting.
    await storage.deleteSpace(space, adminId);
    const again = (await queryOne<{ id: string }>("SELECT id FROM trash_items WHERE kind = 'space' AND space_slug = $1 ORDER BY deleted_at DESC LIMIT 1", [space]))!;
    await fs.mkdir(storage.getRepoDir(space), { recursive: true });
    created.push(`${space}-restored`);
    expect(await restoreTrashItem({ id: adminId, isAdmin: true } as never, again.id, false)).toMatchObject({ space: `${space}-restored`, renamed: true });
    expect(await info('admin', `${space}-restored`)).toMatchObject({ newPageModeOverride: 'source' });

    // A space without an override restores without one; a snapshot taken before the field restores without one too.
    const plain = await makeSpace('trash-plain');
    await storage.deleteSpace(plain, adminId);
    const plainRow = (await queryOne<{ id: string; payload: Record<string, unknown> }>('SELECT id, payload FROM trash_items WHERE kind = $1 AND space_slug = $2', ['space', plain]))!;
    expect(plainRow.payload.newPageMode).toBeNull();
    await query(`UPDATE trash_items SET payload = payload - 'newPageMode' WHERE id = $1`, [plainRow.id]);
    await restoreTrashItem({ id: adminId, isAdmin: true } as never, plainRow.id, false);
    expect(await info('admin', plain)).toMatchObject({ newPageModeOverride: null });
  });
});
