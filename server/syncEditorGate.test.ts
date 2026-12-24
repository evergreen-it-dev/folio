/**
 * 16.10.2026 (owner): "Sync now" (POST /api/spaces/:space/sync) is open to anyone who may edit the space —
 * it commits, pulls and pushes, which the scheduler does anyway. Destructive git actions stay space-admin
 * (connect-git, reset-to-remote: see server/connectGit.test.ts). Same Fastify-inject harness as that file.
 */
import Fastify, { type FastifyInstance } from 'fastify';
import * as fastifyCookieModule from '@fastify/cookie';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import * as authStore from './auth/store.js';
import { setUpTestSchema, deleteTestSpace } from './db/testSchema.js';
import { HttpError } from './errors.js';
import * as session from './auth/session.js';
import * as fs from 'node:fs/promises';
import * as collab from './collab.js';
import * as storage from './storage.js';
import { registerRoutes } from './routes.js';

async function buildApp(): Promise<FastifyInstance> {
  const app = Fastify();
  app.decorateRequest('authUser', null);
  app.setErrorHandler((err, _request, reply) => {
    if (err instanceof HttpError) return reply.status(err.status).send({ error: err.message });
    return reply.status(500).send({ error: err instanceof Error ? err.message : 'internal error' });
  });
  await app.register(fastifyCookieModule.default);
  await app.register(async (protectedScope) => {
    protectedScope.addHook('onRequest', session.requireSession);
    registerRoutes(protectedScope);
  });
  await app.ready();
  return app;
}

describe('POST /api/spaces/:space/sync — role gate', () => {
  let teardownSchema: () => Promise<void>;
  let app: FastifyInstance;
  let space: string;
  const cookies: Record<'admin' | 'editor' | 'viewer' | 'outsider', string> = { admin: '', editor: '', viewer: '', outsider: '' };

  beforeAll(async () => {
    teardownSchema = await setUpTestSchema();
    const stamp = Date.now();
    const users = {
      admin: await authStore.createUser({ email: `sg-admin-${stamp}@test.local`, name: 'SG Admin', passwordHash: 'x', isAdmin: false }),
      editor: await authStore.createUser({ email: `sg-editor-${stamp}@test.local`, name: 'SG Editor', passwordHash: 'x', isAdmin: false }),
      viewer: await authStore.createUser({ email: `sg-viewer-${stamp}@test.local`, name: 'SG Viewer', passwordHash: 'x', isAdmin: false }),
      outsider: await authStore.createUser({ email: `sg-out-${stamp}@test.local`, name: 'SG Out', passwordHash: 'x', isAdmin: false }),
    };
    for (const [k, u] of Object.entries(users)) cookies[k as keyof typeof cookies] = `${session.SESSION_COOKIE_NAME}=${(await authStore.createSession(u.id)).token}`;
    const created = await storage.createSpace(`Sync gate ${stamp}`, users.admin.id);
    space = created.slug;
    await authStore.setMembership(space, users.admin.id, 'admin');
    await authStore.setMembership(space, users.editor.id, 'editor');
    await authStore.setMembership(space, users.viewer.id, 'viewer');
    app = await buildApp();
  });

  afterAll(async () => {
    await app?.close();
    await deleteTestSpace(space).catch(() => {});
    await teardownSchema();
  });

  const sync = (cookie?: string) => app.inject({ method: 'POST', url: `/api/spaces/${space}/sync`, headers: cookie ? { cookie } : {} });

  it('401 without a session, 403 for a viewer, 404 for a non-member, allowed for an editor and the admin', async () => {
    expect((await sync()).statusCode).toBe(401);
    expect((await sync(cookies.viewer)).statusCode).toBe(403);
    expect((await sync(cookies.outsider)).statusCode).toBe(404);
    expect((await sync(cookies.editor)).statusCode).toBe(200);
    expect((await sync(cookies.admin)).statusCode).toBe(200);
  });

  const put = (id: string, payload: Record<string, unknown>) =>
    app.inject({ method: 'PUT', url: '/api/pages/' + id, headers: { cookie: cookies.editor }, payload });

  for (const patch of [{ order: 37 }, { icon: 'star' }, { cover: 'sky' }, { order: 18, icon: 'flag', cover: 'blue' }]) {
    it('updates only the requested metadata outside a pause ' + JSON.stringify(patch), async () => {
      const { id } = await storage.createPage({ space, title: 'Meta ' + Object.keys(patch).join(' '), parentPath: '', kind: 'doc' });
      await storage.writeDocBody(id, '# Base\n');
      await collab.withSpaceSavesPaused(space, async () => {
        expect((await put(id, patch)).statusCode).toBe(503);
      });
      expect((await put(id, patch)).statusCode).toBe(200);
      expect(await storage.readFreshDocBody(id)).toBe('# Base\n');
      expect(await storage.requireEntry(id)).toMatchObject(patch);
    });
  }

  for (const kind of ['board', 'table', 'form'] as const) {
    it('keeps both order and icon after concurrent PUTs and a rescan of a ' + kind, async () => {
      const { id } = await storage.createPage({ space, title: 'Decoration ' + kind, parentPath: '', kind });
      const { absPath } = await storage.requireEntry(id);
      const original = await fs.readFile(absPath, 'utf8');
      await collab.withSpaceSavesPaused(space, async () => {
        expect((await put(id, { order: 43, icon: 'star' })).statusCode).toBe(503);
        expect(await fs.readFile(absPath, 'utf8')).toBe(original);
      });
      expect((await put(id, { order: 43, icon: 'star' })).statusCode).toBe(200);
      expect(await storage.requireEntry(id)).toMatchObject({ explicitOrder: 43, icon: 'star' });
      const results = await Promise.all([put(id, { order: 55 }), put(id, { icon: 'moon' })]);
      expect(results.map((result) => result.statusCode)).toEqual([200, 200]);
      await storage.scanSpace(space);
      expect(await storage.requireEntry(id)).toMatchObject({ explicitOrder: 55, icon: 'moon' });
    });
  }

  for (const during of [true, false]) {
    it('rechecks the pause and the body after acquiring a queued metadata lock, during pause: ' + during, async () => {
      const { id } = await storage.createPage({ space, title: 'Queued ' + during, parentPath: '', kind: 'doc' });
      await storage.writeDocBody(id, '# Base\n');
      const { absPath } = await storage.requireEntry(id);
      const merged = (await fs.readFile(absPath, 'utf8')).replace('Base', 'Remote');
      const queued = vi.spyOn(storage, 'setDocMetadata');
      let release!: () => void;
      const gate = new Promise<void>((resolve) => { release = resolve; });
      const writer = storage.withDocFileLock(id, () => gate);
      const request = put(id, { order: 43, icon: 'star' }).then((response) => response.statusCode);
      try {
        await vi.waitFor(() => expect(queued).toHaveBeenCalledOnce());
        await collab.withSpaceSavesPaused(space, async () => {
          await fs.writeFile(absPath, merged);
          if (during) {
            release();
            expect(await request).toBe(503);
          }
        });
        release();
        expect(await request).toBe(during ? 503 : 200);
        expect(await storage.readFreshDocBody(id)).toBe('# Remote\n');
      } finally {
        release();
        queued.mockRestore();
        await writer;
      }
    });
  }

  for (const during of [true, false]) {
    it('checks a closed document revision inside the lock, during pause: ' + during, async () => {
      const { id } = await storage.createPage({ space, title: 'Revision ' + during, parentPath: '', kind: 'doc' });
      await storage.writeDocBody(id, '# Base\n');
      const { absPath } = await storage.requireEntry(id);
      const merged = (await fs.readFile(absPath, 'utf8')).replace('Base', 'Remote');
      const queued = vi.spyOn(storage, 'rewriteDocBody');
      let release!: () => void;
      const gate = new Promise<void>((resolve) => { release = resolve; });
      const writer = storage.withDocFileLock(id, () => gate);
      const request = put(id, { markdown: '# Local\n', baseRevision: collab.bodyRevision('# Base\n') }).then((r) => r);
      try {
        await vi.waitFor(() => expect(queued).toHaveBeenCalledOnce());
        await collab.withSpaceSavesPaused(space, async () => {
          await fs.writeFile(absPath, merged);
          if (during) {
            release();
            expect((await request).statusCode).toBe(503);
          }
        });
        release();
        const response = await request;
        expect(response.statusCode).toBe(during ? 503 : 409);
        if (!during) expect(response.json().currentRevision).toBe(collab.bodyRevision('# Remote\n'));
        expect(await storage.readFreshDocBody(id)).toBe('# Remote\n');
      } finally {
        release();
        queued.mockRestore();
        await writer;
      }
    });
  }

  it('drains a properties edit before merging and refuses another while paused', async () => {
    const { id } = await storage.createPage({ space, title: 'Properties pause', parentPath: '', kind: 'doc' });
    let release!: () => void;
    let entered!: () => void;
    const gate = new Promise<void>((resolve) => { release = resolve; });
    const read = new Promise<void>((resolve) => { entered = resolve; });
    const events: string[] = [];
    const editing = storage.rewriteDocFrontmatter(id, async (raw) => {
      entered();
      await gate;
      events.push('edit');
      return raw.replace('Properties pause', 'Edited');
    });
    await read;
    const merging = collab.withSpaceSavesPaused(space, async () => {
      events.push('merge');
      await expect(storage.rewriteDocFrontmatter(id, () => null)).rejects.toMatchObject({ status: 503 });
    });
    await new Promise((resolve) => setImmediate(resolve));
    release();
    await Promise.all([editing, merging]);
    expect(events).toEqual(['edit', 'merge']);
  });
});
