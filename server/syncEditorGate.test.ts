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
import { HttpError, pageSaving } from './errors.js';
import * as gitSync from './gitSync.js';
import * as session from './auth/session.js';
import { createHash } from 'node:crypto';
import * as fs from 'node:fs/promises';
import * as http from 'node:http';
import * as path from 'node:path';
import WS from 'ws';
import * as Y from 'yjs';
import { WebsocketProvider } from 'y-websocket';
import * as collab from './collab.js';
import * as guestLinks from './guestLinks.js';
import * as links from './links.js';
import { query } from './db/pool.js';
import * as storage from './storage.js';
import { DEFAULT_PAUSE_WAIT_MS, __setPauseWaitMsForTests, withSpaceWrite } from './spaceWrites.js';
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
    __setPauseWaitMsForTests(20);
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
    __setPauseWaitMsForTests(DEFAULT_PAUSE_WAIT_MS);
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

  it('waits briefly for a merge pause to end on metadata and body PUTs without clobbering merged frontmatter or failing after a rename', async () => {
    __setPauseWaitMsForTests(500);
    try {
      // 1. Metadata PUT waits for pause and keeps merged body.
      const { id } = await storage.createPage({ space, title: 'Pause wait meta', parentPath: '', kind: 'doc' });
      await storage.writeDocBody(id, '# Base\n');
      const { absPath } = await storage.requireEntry(id);
      const merged = (await fs.readFile(absPath, 'utf8')).replace('Base', 'Remote');
      let endMerge!: () => void;
      const mergeGate = new Promise<void>((resolve) => { endMerge = resolve; });
      const merging = collab.withSpaceSavesPaused(space, async () => {
        await fs.writeFile(absPath, merged);
        await mergeGate;
      });
      await new Promise((resolve) => setTimeout(resolve, 15));
      const metaPut = put(id, { order: 77, icon: 'sun' });
      await new Promise((resolve) => setTimeout(resolve, 30));
      endMerge();
      await merging;
      expect((await metaPut).statusCode).toBe(200);
      expect(await storage.readFreshDocBody(id)).toBe('# Remote\n');
      expect(await storage.requireEntry(id)).toMatchObject({ explicitOrder: 77, icon: 'sun' });

      // 2. Body PUT waits for pause while merge updates frontmatter and renames the file:
      // re-reading entry inside the lock preserves merged icon/status/order and follows the new path.
      const bodyPage = await storage.createPage({ space, title: 'Pause wait body', parentPath: '', kind: 'doc' });
      await storage.writeDocBody(bodyPage.id, '# Old\n', 'old');
      const before = await storage.requireEntry(bodyPage.id);
      const renamedAbs = path.join(path.dirname(before.absPath), 'pause-wait-renamed.md');
      let endBodyMerge!: () => void;
      const bodyMergeGate = new Promise<void>((resolve) => { endBodyMerge = resolve; });
      const bodyMerging = collab.withSpaceSavesPaused(space, async () => {
        const raw = await fs.readFile(before.absPath, 'utf8');
        const updated = raw.replace('icon: old', 'icon: remote\nstatus: draft\norder: 42');
        await fs.writeFile(renamedAbs, updated);
        await fs.rm(before.absPath);
        await storage.scanMergedSpace(space);
        await bodyMergeGate;
      });
      await new Promise((resolve) => setTimeout(resolve, 15));
      const bodyPut = put(bodyPage.id, { markdown: '# Updated Body\n', baseRevision: collab.bodyRevision('# Old\n') });
      await new Promise((resolve) => setTimeout(resolve, 30));
      endBodyMerge();
      await bodyMerging;
      expect((await bodyPut).statusCode).toBe(200);
      const after = await storage.requireEntry(bodyPage.id);
      expect(after.absPath).toBe(renamedAbs);
      expect(after).toMatchObject({ icon: 'remote', explicitStatus: 'draft', explicitOrder: 42 });
      const onDisk = await fs.readFile(renamedAbs, 'utf8');
      expect(onDisk).toContain('icon: remote');
      expect(onDisk).toContain('status: draft');
      expect(onDisk).toContain('order: 42');
      expect(onDisk).toContain('# Updated Body');
    } finally {
      __setPauseWaitMsForTests(20);
    }
  });

  it('waits outside the page file lock so admitted writers drain immediately and concurrent waiters share one timeout window', async () => {
    const waitMs = 3_000;
    __setPauseWaitMsForTests(waitMs);
    try {
      const { id } = await storage.createPage({ space, title: 'Lock order pause', parentPath: '', kind: 'doc' });
      await storage.writeDocBody(id, '# Base\n');

      // An admitted write needs withDocFileLock while a waiting direct write arrives during pause:
      // the merge must start as soon as the admitted write finishes, not after the waiter's timeout.
      let releaseAdmitted!: () => void;
      const admittedGate = new Promise<void>((resolve) => { releaseAdmitted = resolve; });
      const admitted = withSpaceWrite(space, async () => {
        await admittedGate;
        await storage.withDocFileLock(id, async () => undefined);
      });
      const started = Date.now();
      let mergeStarted = false;
      let endMerge!: () => void;
      const mergeGate = new Promise<void>((resolve) => { endMerge = resolve; });
      const merging = collab.withSpaceSavesPaused(space, async () => {
        mergeStarted = true;
        await mergeGate;
      });
      await new Promise((resolve) => setTimeout(resolve, 10));
      let answered = 0;
      const waitingFour = Promise.all([1, 2, 3, 4].map((n) => put(id, { markdown: `# W${n}\n`, baseRevision: collab.bodyRevision('# Base\n') }).then((r) => { answered++; return r; })));
      await new Promise((resolve) => setTimeout(resolve, 20));
      releaseAdmitted();
      await admitted;
      await vi.waitFor(() => expect(mergeStarted).toBe(true), { timeout: waitMs });
      // The merge did not have to wait for any of them to give up.
      expect(answered).toBe(0);
      const results = await waitingFour;
      const totalMs = Date.now() - started;
      endMerge();
      await merging;
      expect(results.map((r) => r.statusCode)).toEqual([503, 503, 503, 503]);
      // 4 concurrent waiters fail together after about one window rather than serially (4 windows).
      expect(totalMs).toBeLessThan(3 * waitMs);
    } finally {
      __setPauseWaitMsForTests(20);
    }
  }, 30_000);

  it('keeps remote merge edits when link rewrites after a rename or move wait across a space pause', async () => {
    __setPauseWaitMsForTests(800);
    try {
      // 1A. Rename link rewrite arriving during a pause where REMOTE EDIT lands at the end of the pause.
      const target = await storage.createPage({ space, title: 'Link Target Old', parentPath: '', kind: 'doc' });
      const source = await storage.createPage({ space, title: 'Link Source Rename', parentPath: '', kind: 'doc' });
      const targetBefore = await storage.requireEntry(target.id);
      await storage.writeDocBody(source.id, `# Source\n\nSee [target](./${targetBefore.relPath}).\n`);
      const targetAfter = await storage.requireEntry(target.id);
      const renamedRel = 'link-target-new.md';
      const renamedAbs = path.join(path.dirname(targetAfter.absPath), renamedRel);
      await fs.rename(targetAfter.absPath, renamedAbs);
      await storage.scanSpace(space);

      const sourceEntry = await storage.requireEntry(source.id);
      let endMerge!: () => void;
      const mergeGate = new Promise<void>((resolve) => { endMerge = resolve; });
      const merging = collab.withSpaceSavesPaused(space, async () => {
        await mergeGate;
        const raw = await fs.readFile(sourceEntry.absPath, 'utf8');
        await fs.writeFile(sourceEntry.absPath, `${raw}\nREMOTE EDIT\n`);
      });
      await new Promise((resolve) => setTimeout(resolve, 15));
      const rewriting = collab.rewriteLinksAfterMove([
        {
          id: target.id,
          oldRelPath: targetBefore.relPath,
          newRelPath: renamedRel,
          backlinks: [storage.toPageMeta(sourceEntry)],
        },
      ]);
      await new Promise((resolve) => setTimeout(resolve, 60));
      endMerge();
      await merging;
      await rewriting;
      const afterRename = await storage.readFreshDocBody(source.id);
      expect(afterRename).toContain('REMOTE EDIT');
      expect(afterRename).toContain(renamedRel);

      // 1B. Pause starts AFTER readFreshDocBody and BEFORE editDocBody: baseRevision rejects
      // the stale write and the retry recomputes the link rewrite on top of REMOTE BETWEEN.
      const target2 = await storage.createPage({ space, title: 'Link Target Mid', parentPath: '', kind: 'doc' });
      const source2 = await storage.createPage({ space, title: 'Link Source Mid', parentPath: '', kind: 'doc' });
      const t2Before = await storage.requireEntry(target2.id);
      await storage.writeDocBody(source2.id, `# Source 2\n\nSee [mid](./${t2Before.relPath}).\n`);
      const t2After = await storage.requireEntry(target2.id);
      const renamed2Rel = 'link-target-mid-new.md';
      await fs.rename(t2After.absPath, path.join(path.dirname(t2After.absPath), renamed2Rel));
      await storage.scanSpace(space);
      const s2Entry = await storage.requireEntry(source2.id);
      const realReadBody = storage.readFreshDocBody;
      let midPauseDone: Promise<void> | undefined;
      const readSpy = vi.spyOn(storage, 'readFreshDocBody').mockImplementationOnce(async (docId) => {
        const body = await realReadBody(docId);
        let releaseMid!: () => void;
        const midGate = new Promise<void>((resolve) => { releaseMid = resolve; });
        midPauseDone = collab.withSpaceSavesPaused(space, async () => {
          await midGate;
          const raw = await fs.readFile(s2Entry.absPath, 'utf8');
          await fs.writeFile(s2Entry.absPath, `${raw}\nREMOTE BETWEEN\n`);
        });
        setTimeout(() => releaseMid(), 60);
        return body;
      });
      try {
        await collab.rewriteLinksAfterMove([
          {
            id: target2.id,
            oldRelPath: t2Before.relPath,
            newRelPath: renamed2Rel,
            backlinks: [storage.toPageMeta(s2Entry)],
          },
        ]);
      } finally {
        readSpy.mockRestore();
        await midPauseDone;
      }
      const afterMid = await storage.readFreshDocBody(source2.id);
      expect(afterMid).toContain('REMOTE BETWEEN');
      expect(afterMid).toContain(renamed2Rel);

      // 2. Move link rewrite where a pause starts right after movePageTracked and writes at the end of the pause.
      const movedPage = await storage.createPage({ space, title: 'Moved Page', parentPath: '', kind: 'doc' });
      const linker = await storage.createPage({ space, title: 'Linker Move', parentPath: '', kind: 'doc' });
      const movedBefore = await storage.requireEntry(movedPage.id);
      await storage.writeDocBody(linker.id, `# Linker\n\nSee [moved](./${movedBefore.relPath}).\n`);
      const linkerEntry = await storage.requireEntry(linker.id);
      const realMoveTracked = storage.movePageTracked;
      let movePauseDone: Promise<void> | undefined;
      const moveSpy = vi.spyOn(storage, 'movePageTracked').mockImplementationOnce(async (...args) => {
        const res = await realMoveTracked(...args);
        let releaseMoveMerge!: () => void;
        const moveMergeGate = new Promise<void>((resolve) => { releaseMoveMerge = resolve; });
        movePauseDone = collab.withSpaceSavesPaused(space, async () => {
          await moveMergeGate;
          const raw = await fs.readFile(linkerEntry.absPath, 'utf8');
          await fs.writeFile(linkerEntry.absPath, `${raw}\nREMOTE MOVE EDIT\n`);
        });
        setTimeout(() => releaseMoveMerge(), 200);
        return res;
      });
      try {
        await collab.movePage(movedPage.id, 'moved-dest', { name: 'Tester', email: 't@example.test' });
      } finally {
        moveSpy.mockRestore();
        await movePauseDone;
      }
      const movedAfter = await storage.requireEntry(movedPage.id);
      const afterMove = await storage.readFreshDocBody(linker.id);
      expect(afterMove).toContain('REMOTE MOVE EDIT');
      expect(afterMove).toContain(movedAfter.relPath);

      // 3. Repeated edits landing during both baseRevision attempts (e.g. continuous typing
      // in a live linking page): rewriteDocLinks falls back to an atomic changeDocBody transform
      // instead of failing the post-move link rewrite with 409.
      const target3 = await storage.createPage({ space, title: 'Target Continuous', parentPath: '', kind: 'doc' });
      const liveSource = await storage.createPage({ space, title: 'Live Typing Source', parentPath: '', kind: 'doc' });
      const t3Before = await storage.requireEntry(target3.id);
      await storage.writeDocBody(liveSource.id, `# Live Source\n\nSee [target3](./${t3Before.relPath}).\n`);
      const liveEntry = await storage.requireEntry(liveSource.id);
      collab.initCollab();
      const wsServer = http.createServer();
      collab.attachToServer(wsServer);
      await new Promise<void>((resolve) => wsServer.listen(0, '127.0.0.1', resolve));
      const wsAddr = wsServer.address() as { port: number };
      const wsUrl = `ws://127.0.0.1:${wsAddr.port}/collab`;
      const CookieWs = class extends WS {
        constructor(url: string, protocols?: string | string[]) {
          super(url, protocols, { headers: { Cookie: cookies.editor } });
        }
      } as unknown as typeof globalThis.WebSocket;
      const ydoc = new Y.Doc();
      const provider = new WebsocketProvider(wsUrl, liveSource.id, ydoc, { WebSocketPolyfill: CookieWs });
      await new Promise<void>((resolve, reject) => {
        if (provider.synced) return resolve();
        const timer = setTimeout(() => reject(new Error('ws sync timeout')), 10_000);
        const onSync = (synced: boolean) => {
          if (synced) {
            clearTimeout(timer);
            provider.off('sync', onSync);
            resolve();
          }
        };
        provider.on('sync', onSync);
      });
      const renamed3Rel = 'target-continuous-renamed.md';
      const liveText = ydoc.getText('content');
      const waitLiveContains = async (needle: string): Promise<void> => {
        const deadline = Date.now() + 5_000;
        while (Date.now() < deadline) {
          if (collab.getLiveText(liveSource.id)?.includes(needle)) return;
          await new Promise((r) => setTimeout(r, 10));
        }
        throw new Error(`live room never received ${needle}`);
      };
      let armed = false;
      let typingAttempt = 0;
      const realRewriteRelative = links.rewriteRelativeLinks;
      const rewriteSpy = vi.spyOn(links, 'rewriteRelativeLinks').mockImplementation((...args) => {
        if (typingAttempt < 3) armed = true;
        return realRewriteRelative(...args);
      });
      const realGetEntry = storage.getEntry;
      const getEntrySpy = vi.spyOn(storage, 'getEntry').mockImplementation(async (id) => {
        const res = await realGetEntry(id);
        // Fires inside applyMarkdownUpdate after rewriteDocLinks already read currentBody,
        // forcing RevisionConflictError on attempts 0 and 1 and exercising the atomic changeDocBody fallback on attempt 2.
        if (id === liveSource.id && armed && typingAttempt < 3) {
          armed = false;
          typingAttempt++;
          const marker = `TYPING-${typingAttempt}`;
          liveText.insert(liveText.length, `${marker}\n`);
          await waitLiveContains(marker);
        }
        return res;
      });
      try {
        await collab.rewriteLinksAfterMove([
          {
            id: target3.id,
            oldRelPath: t3Before.relPath,
            newRelPath: renamed3Rel,
            backlinks: [storage.toPageMeta(liveEntry)],
          },
        ]);
      } finally {
        rewriteSpy.mockRestore();
        getEntrySpy.mockRestore();
        await collab.flushDoc(liveSource.id).catch(() => {});
        provider.destroy();
        ydoc.destroy();
        wsServer.closeAllConnections?.();
        await new Promise<void>((resolve) => wsServer.close(() => resolve()));
      }
      expect(typingAttempt).toBe(3);
      const afterContinuous = await storage.readFreshDocBody(liveSource.id);
      expect(afterContinuous).toContain('TYPING-1');
      expect(afterContinuous).toContain('TYPING-2');
      expect(afterContinuous).toContain('TYPING-3');
      expect(afterContinuous).toContain(renamed3Rel);

      // 4. Guest arrives, adds a link to a distinct moved target, saves and leaves (clearing WRITING)
      // right between rewritingLinks and the attempt-2 changeDocBody fallback: the fallback must refuse
      // to rewrite un-tracked text, retry rewritingLinks on the fresh text, and keep the exact
      // rewritten guest target marked in page_guest_links while leaving the member's target unmarked.
      const target4Member = await storage.createPage({ space, title: 'Target Member Race', parentPath: '', kind: 'doc' });
      const target4Guest = await storage.createPage({ space, title: 'Target Guest Race', parentPath: '', kind: 'doc' });
      const guestPage = await storage.createPage({ space, title: 'Guest Race Source', parentPath: '', kind: 'doc' });
      const t4MemberBefore = await storage.requireEntry(target4Member.id);
      const t4GuestBefore = await storage.requireEntry(target4Guest.id);
      await storage.writeDocBody(guestPage.id, `# Guest Source\n\nSee [member](./${t4MemberBefore.relPath}).\n`);
      const guestEntry = await storage.requireEntry(guestPage.id);
      const renamed4MemberRel = 'sub/target-member-renamed.md';
      const renamed4GuestRel = 'sub/target-guest-renamed.md';
      let guestRaceHit = 0;
      let guestArmed = false;
      const realRewrite4 = links.rewriteRelativeLinks;
      const rewriteSpy4 = vi.spyOn(links, 'rewriteRelativeLinks').mockImplementation((...args) => {
        if (guestRaceHit < 3) guestArmed = true;
        return realRewrite4(...args);
      });
      const realGetEntry4 = storage.getEntry;
      // Open a live room so attempts 0 and 1 conflict via live typing and attempt 2 hits the guest race.
      const wsServer4 = http.createServer();
      collab.attachToServer(wsServer4);
      await new Promise<void>((resolve) => wsServer4.listen(0, '127.0.0.1', resolve));
      const wsAddr4 = wsServer4.address() as { port: number };
      const ydoc4 = new Y.Doc();
      const provider4 = new WebsocketProvider(`ws://127.0.0.1:${wsAddr4.port}/collab`, guestPage.id, ydoc4, { WebSocketPolyfill: CookieWs });
      await new Promise<void>((resolve, reject) => {
        if (provider4.synced) return resolve();
        const timer = setTimeout(() => reject(new Error('ws4 sync timeout')), 10_000);
        const onSync = (synced: boolean) => {
          if (synced) {
            clearTimeout(timer);
            provider4.off('sync', onSync);
            resolve();
          }
        };
        provider4.on('sync', onSync);
      });
      const ytext4 = ydoc4.getText('content');
      const waitLive4 = async (needle: string): Promise<void> => {
        const deadline = Date.now() + 5_000;
        while (Date.now() < deadline) {
          if (collab.getLiveText(guestPage.id)?.includes(needle)) return;
          await new Promise((r) => setTimeout(r, 10));
        }
        throw new Error(`live room 4 never received ${needle}`);
      };
      const getEntrySpy4 = vi.spyOn(storage, 'getEntry').mockImplementation(async (id) => {
        const res = await realGetEntry4(id);
        if (id === guestPage.id && guestArmed && guestRaceHit < 3) {
          guestArmed = false;
          guestRaceHit++;
          if (guestRaceHit < 3) {
            const m = `EDIT-${guestRaceHit}`;
            ytext4.insert(ytext4.length, `${m}\n`);
            await waitLive4(m);
          } else {
            // Between rewritingLinks and attempt-2 changeDocBody: guest arrives, inserts a link to
            // a distinct target, flushes and leaves.
            await guestLinks.guestArrives(guestPage.id);
            const gLink = `[guest-link](./${t4GuestBefore.relPath})`;
            ytext4.insert(ytext4.length, `${gLink}\n`);
            await waitLive4(gLink);
            await guestLinks.guestLeaves(guestPage.id, async () => {
              await collab.flushDoc(guestPage.id);
              return true;
            });
          }
        }
        return res;
      });
      try {
        await collab.rewriteLinksAfterMove([
          {
            id: target4Member.id,
            oldRelPath: t4MemberBefore.relPath,
            newRelPath: renamed4MemberRel,
            backlinks: [storage.toPageMeta(guestEntry)],
          },
          {
            id: target4Guest.id,
            oldRelPath: t4GuestBefore.relPath,
            newRelPath: renamed4GuestRel,
            backlinks: [storage.toPageMeta(guestEntry)],
          },
        ]);
      } finally {
        rewriteSpy4.mockRestore();
        getEntrySpy4.mockRestore();
        await collab.flushDoc(guestPage.id).catch(() => {});
        provider4.destroy();
        ydoc4.destroy();
        wsServer4.closeAllConnections?.();
        await new Promise<void>((resolve) => wsServer4.close(() => resolve()));
      }
      expect(guestRaceHit).toBe(3);
      const afterGuest = await storage.readFreshDocBody(guestPage.id);
      expect(afterGuest).toContain(`[member](${renamed4MemberRel})`);
      expect(afterGuest).toContain(`[guest-link](${renamed4GuestRel})`);
      const guestMarks = new Set((await query<{ link: string }>('SELECT link FROM page_guest_links WHERE page_id = $1', [guestPage.id])).map((r) => r.link));
      const guestTargetHash = createHash('sha256').update(`markdown:${renamed4GuestRel}`).digest('hex');
      const memberTargetHash = createHash('sha256').update(`markdown:${renamed4MemberRel}`).digest('hex');
      expect(guestMarks.has(guestTargetHash)).toBe(true);
      expect(guestMarks.has(memberTargetHash)).toBe(false);

      // 5. Light-footprint page whose body starts with `---` hitting the changeDocBody fallback
      // must succeed without keepInBody rejecting the leading horizontal rule.
      await storage.setSpaceScanSettings(space, { lightFootprint: true });
      try {
        const target5 = await storage.createPage({ space, title: 'Target Hr', parentPath: '', kind: 'doc' });
        const hrPage = await storage.createPage({ space, title: 'Hr Source', parentPath: '', kind: 'doc' });
        const t5Before = await storage.requireEntry(target5.id);
        await storage.writeDocBody(hrPage.id, `# Hr Source\n\nSee [hr](./${t5Before.relPath}).\n`);
        const hrEntry = await storage.requireEntry(hrPage.id);
        const renamed5Rel = 'target-hr-renamed.md';
        const wsServer5 = http.createServer();
        collab.attachToServer(wsServer5);
        await new Promise<void>((resolve) => wsServer5.listen(0, '127.0.0.1', resolve));
        const wsAddr5 = wsServer5.address() as { port: number };
        const ydoc5 = new Y.Doc();
        const provider5 = new WebsocketProvider(`ws://127.0.0.1:${wsAddr5.port}/collab`, hrPage.id, ydoc5, { WebSocketPolyfill: CookieWs });
        await new Promise<void>((resolve, reject) => {
          if (provider5.synced) return resolve();
          const timer = setTimeout(() => reject(new Error('ws5 sync timeout')), 10_000);
          const onSync = (synced: boolean) => {
            if (synced) {
              clearTimeout(timer);
              provider5.off('sync', onSync);
              resolve();
            }
          };
          provider5.on('sync', onSync);
        });
        const ytext5 = ydoc5.getText('content');
        // User types a leading `---` separator block at line 1 in the live light-footprint room,
        // which keepInBody=true would reject with 400.
        ytext5.insert(0, '---\n---\n\n');
        {
          const deadline = Date.now() + 5_000;
          while (Date.now() < deadline && !collab.getLiveText(hrPage.id)?.startsWith('---\n---')) await new Promise((r) => setTimeout(r, 10));
        }
        let hrAttempt = 0;
        let hrArmed = false;
        const realRewrite5 = links.rewriteRelativeLinks;
        const rewriteSpy5 = vi.spyOn(links, 'rewriteRelativeLinks').mockImplementation((...args) => {
          if (hrAttempt < 3) hrArmed = true;
          return realRewrite5(...args);
        });
        const realGetEntry5 = storage.getEntry;
        const getEntrySpy5 = vi.spyOn(storage, 'getEntry').mockImplementation(async (id) => {
          const res = await realGetEntry5(id);
          if (id === hrPage.id && hrArmed && hrAttempt < 3) {
            hrArmed = false;
            hrAttempt++;
            const m = `HR-${hrAttempt}`;
            ytext5.insert(ytext5.length, `${m}\n`);
            const deadline = Date.now() + 5_000;
            while (Date.now() < deadline && !collab.getLiveText(hrPage.id)?.includes(m)) await new Promise((r) => setTimeout(r, 10));
          }
          return res;
        });
        try {
          await collab.rewriteLinksAfterMove([
            {
              id: target5.id,
              oldRelPath: t5Before.relPath,
              newRelPath: renamed5Rel,
              backlinks: [storage.toPageMeta(hrEntry)],
            },
          ]);
        } finally {
          rewriteSpy5.mockRestore();
          getEntrySpy5.mockRestore();
          await collab.flushDoc(hrPage.id).catch(() => {});
          provider5.destroy();
          ydoc5.destroy();
          wsServer5.closeAllConnections?.();
          await new Promise<void>((resolve) => wsServer5.close(() => resolve()));
        }
        expect(hrAttempt).toBe(3);
        const afterHr = await storage.readFreshDocBody(hrPage.id);
        expect(afterHr).toContain('HR-3');
        expect(afterHr).toContain(renamed5Rel);
      } finally {
        await storage.setSpaceScanSettings(space, { lightFootprint: false });
      }
    } finally {
      __setPauseWaitMsForTests(20);
    }
  }, 30_000);

  // Holds a merge pause open until `end()`; `atEnd` is what the merge does to the files before it is over.
  const startMerge = (atEnd: () => Promise<void> = async () => {}) => {
    let open!: () => void;
    const gate = new Promise<void>((resolve) => { open = resolve; });
    const done = collab.withSpaceSavesPaused(space, async () => {
      await gate;
      await atEnd();
    });
    return { end: () => { open(); return done; } };
  };
  const pause = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

  // Starts `write` on a new pdf page during a merge that renames its file.
  async function acrossRename<T>(name: string, write: (id: string) => Promise<T>) {
    const pdf = await storage.uploadFilePage(space, '', `${name}.pdf`, '.pdf', Buffer.from('%PDF-1.4 old'));
    const { absPath } = await storage.requireEntry(pdf.id);
    const moved = path.join(path.dirname(absPath), `${name}-remote.pdf`);
    const merge = startMerge(async () => {
      await fs.rename(absPath, moved);
      await storage.scanMergedSpace(space);
    });
    const writing = write(pdf.id);
    writing.catch(() => {});
    await pause(200);
    await merge.end();
    return { id: pdf.id, moved, absPath, result: await writing };
  }

  it('writes the new bytes of a file page to where the merge moved it', async () => {
    __setPauseWaitMsForTests(5_000);
    try {
      const { moved, absPath } = await acrossRename('replaced-bytes', (id) => storage.writeFilePageBytes(id, Buffer.from('%PDF-1.4 new')));
      expect(await fs.readFile(moved, 'utf8')).toBe('%PDF-1.4 new');
      await expect(fs.stat(absPath)).rejects.toMatchObject({ code: 'ENOENT' });
    } finally {
      __setPauseWaitMsForTests(20);
    }
  }, 30_000);

  it('changes the extension of the file the merge has renamed', async () => {
    __setPauseWaitMsForTests(5_000);
    try {
      const { id } = await acrossRename('changed-ext', (id) => storage.changeFilePageExtension(id, '.docx'));
      expect((await storage.requireEntry(id)).relPath).toBe('changed-ext-remote.docx');
    } finally {
      __setPauseWaitMsForTests(20);
    }
  }, 30_000);

  it('copies the file from where the merge moved it', async () => {
    __setPauseWaitMsForTests(5_000);
    try {
      const { result } = await acrossRename('copied-file', (id) => storage.copyPage(id, space, '', undefined, false));
      expect(await fs.readFile((await storage.requireEntry(result.id)).absPath, 'utf8')).toBe('%PDF-1.4 old');
    } finally {
      __setPauseWaitMsForTests(20);
    }
  }, 30_000);

  it('rewrites the links of an open page while a merge pause outlasts the wait', async () => {
    const target = await storage.createPage({ space, title: 'Open Target', parentPath: '', kind: 'doc' });
    const source = await storage.createPage({ space, title: 'Open Source', parentPath: '', kind: 'doc' });
    const { relPath } = await storage.requireEntry(target.id);
    await storage.writeDocBody(source.id, `# Open\n\n[t](${relPath})\n`);
    const entry = await storage.requireEntry(source.id);
    await collab.ensureDocSeeded(source.id);
    const merge = startMerge();
    try {
      await collab.rewriteLinksAfterMove([{ id: target.id, oldRelPath: relPath, newRelPath: 'open-target-new.md', backlinks: [storage.toPageMeta(entry)] }]);
      expect(collab.getLiveText(source.id)).toContain('(open-target-new.md)');
    } finally {
      await merge.end();
      await collab.flushDoc(source.id);
    }
  }, 30_000);

  it('still rewrites the other pages and commits the move when one page cannot be rewritten', async () => {
    const target = await storage.createPage({ space, title: 'Partial Target', parentPath: '', kind: 'doc' });
    const { relPath } = await storage.requireEntry(target.id);
    const sources: string[] = [];
    for (const title of ['Partial One', 'Partial Two']) {
      const { id } = await storage.createPage({ space, title, parentPath: '', kind: 'doc' });
      await storage.writeDocBody(id, `# ${title}\n\n[t](${relPath})\n`);
      sources.push(id);
    }
    const realRead = storage.readFreshDocBody;
    let failed: string | undefined;
    const read = vi.spyOn(storage, 'readFreshDocBody').mockImplementation(async (id) => {
      if (sources.includes(id) && (failed ??= id) === id) throw pageSaving();
      return realRead(id);
    });
    const logged = vi.spyOn(console, 'error').mockImplementation(() => {});
    const commit = vi.spyOn(gitSync, 'commitNow');
    try {
      await collab.movePage(target.id, 'partial-dest', { name: 'Tester', email: 't@example.test' });
      expect(commit).toHaveBeenCalledWith(space, expect.stringContaining('docs: move '), expect.anything());
      expect(logged).toHaveBeenCalledWith(expect.stringContaining(failed!), expect.anything());
    } finally {
      read.mockRestore();
      logged.mockRestore();
      commit.mockRestore();
    }
    const moved = (await storage.requireEntry(target.id)).relPath;
    expect(await storage.readFreshDocBody(sources.find((id) => id !== failed)!)).toContain(moved);
  }, 30_000);

  it('refuses a write of the whole content without a revision during a merge, so it cannot replace what the merge brings', async () => {
    __setPauseWaitMsForTests(5_000);
    try {
      const make = (title: string, kind: 'doc' | 'board' | 'form') => storage.createPage({ space, title, parentPath: '', kind });
      const [doc, board, form] = [await make('Whole doc', 'doc'), await make('Whole board', 'board'), await make('Whole form', 'form')];
      const file = async (id: string) => (await storage.requireEntry(id)).absPath;
      const svg = await fs.readFile(await file(board.id), 'utf8');
      const definition = await storage.readFreshFormDoc(form.id);
      const remote = { [doc.id]: '\nREMOTE\n', [board.id]: '<!-- REMOTE -->\n' };
      let merged!: () => void;
      const filesWritten = new Promise<void>((resolve) => { merged = resolve; });
      const merge = startMerge(async () => {
        for (const [id, text] of Object.entries(remote)) await fs.appendFile(await file(id), text);
        merged();
      });
      const refused = async () => {
        expect((await put(doc.id, { markdown: '# Local\n' })).statusCode).toBe(503);
        expect((await put(board.id, { svg })).statusCode).toBe(503);
        await expect(storage.writeFormDoc(form.id, { ...definition, title: 'Local' })).rejects.toMatchObject({ status: 503 });
      };
      await refused();
      const ending = merge.end();
      await filesWritten;
      await ending;
      for (const id of Object.keys(remote)) expect(await fs.readFile(await file(id), 'utf8')).toContain('REMOTE');
      expect((await put(doc.id, { markdown: '# Local\n' })).statusCode).toBe(200);
    } finally {
      __setPauseWaitMsForTests(20);
    }
  }, 30_000);
});
