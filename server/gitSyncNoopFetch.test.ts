import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import { execFile } from 'node:child_process';
import { chmodSync, existsSync } from 'node:fs';
import * as fs from 'node:fs/promises';
import * as http from 'node:http';
import type { AddressInfo } from 'node:net';
import * as os from 'node:os';
import * as path from 'node:path';
import { promisify } from 'node:util';
import WS from 'ws';
import * as Y from 'yjs';
import { WebsocketProvider } from 'y-websocket';
import { registerRepoPathMutationObserver } from './atomicWrite.js';
import * as authStore from './auth/store.js';
import * as cluster from './cluster/index.js';
import * as lateWrite from './cluster/lateWrite.js';
import * as collab from './collab.js';
import * as confluenceImport from './confluenceImport.js';
import { getPool, query } from './db/pool.js';
import { deleteTestSpace, setUpTestSchema } from './db/testSchema.js';
import * as git from './git.js';
import * as gitSync from './gitSync.js';
import * as pageIndex from './indexV2/store.js';
import * as pageAccess from './pageAccess.js';
import * as propsSidecar from './propsSidecar.js';
import * as spaceFiles from './spaceFiles.js';
import { withSpaceWrite } from './spaceWrites.js';
import * as storage from './storage.js';
import * as restoring from './trash/restoring.js';

git.__allowLocalRepoPathsForTests();

const run = promisify(execFile);
const tempRoots: string[] = [];

async function sh(cwd: string, ...args: string[]): Promise<string> {
  const { stdout } = await run('git', ['-c', 'user.name=IDE User', '-c', 'user.email=ide@example.test', ...args], { cwd });
  return stdout;
}

function cookieWs(token: string): typeof globalThis.WebSocket {
  return class extends WS {
    constructor(url: string, protocols?: string | string[]) {
      super(url, protocols, { headers: { Cookie: `folio_session=${token}` } });
    }
  } as unknown as typeof globalThis.WebSocket;
}

async function waitSynced(provider: WebsocketProvider, timeoutMs = 10_000): Promise<void> {
  if (provider.synced) return;
  await new Promise<void>((resolve, reject) => {
    const t = setTimeout(() => reject(new Error('sync timeout')), timeoutMs);
    const onSync = (isSynced: boolean) => {
      if (isSynced) {
        clearTimeout(t);
        provider.off('sync', onSync);
        resolve();
      }
    };
    provider.on('sync', onSync);
  });
}

afterAll(async () => {
  for (const dir of tempRoots.splice(0)) await fs.rm(dir, { recursive: true, force: true }).catch(() => {});
});

describe('git.remoteIsMerged', () => {
  it('distinguishes up-to-date, ahead, behind, missing ref, and in-progress merge', async () => {
    const root = await fs.mkdtemp(path.join(os.tmpdir(), 'folio-remote-merged-'));
    tempRoots.push(root);
    const bare = path.join(root, 'remote.git');
    const local = path.join(root, 'local');
    const ide = path.join(root, 'ide');

    await sh(root, 'init', '--bare', '-b', 'main', bare);
    await sh(root, 'clone', bare, ide);
    await fs.writeFile(path.join(ide, 'a.md'), '# A\n');
    await sh(ide, 'add', '-A');
    await sh(ide, 'commit', '-m', 'init');
    await sh(ide, 'push', 'origin', 'HEAD:refs/heads/main');

    await sh(root, 'clone', bare, local);
    await git.fetch(local, 'main');
    expect(await git.remoteIsMerged(local, 'main')).toBe(true);

    // Local commit ahead of origin/main: origin/main is still an ancestor of HEAD.
    await fs.writeFile(path.join(local, 'b.md'), '# B\n');
    await sh(local, 'add', '-A');
    await sh(local, 'commit', '-m', 'local ahead');
    expect(await git.remoteIsMerged(local, 'main')).toBe(true);

    // Missing tracking ref returns false so callers fall back to the full merge path.
    expect(await git.remoteIsMerged(local, 'no-such-branch')).toBe(false);

    // An in-progress merge (MERGE_HEAD present) must not take the fast path.
    const head = (await sh(local, 'rev-parse', 'HEAD')).trim();
    await fs.writeFile(path.join(local, '.git', 'MERGE_HEAD'), `${head}\n`);
    expect(await git.remoteIsMerged(local, 'main')).toBe(false);
    await fs.rm(path.join(local, '.git', 'MERGE_HEAD'));
    expect(await git.remoteIsMerged(local, 'main')).toBe(true);

    // Remote advances ahead of local: behind > 0 -> false.
    await fs.writeFile(path.join(ide, 'c.md'), '# C\n');
    await sh(ide, 'add', '-A');
    await sh(ide, 'commit', '-m', 'remote ahead');
    await sh(ide, 'push', 'origin', 'HEAD:refs/heads/main');
    await git.fetch(local, 'main');
    expect(await git.remoteIsMerged(local, 'main')).toBe(false);
  });
});

describe('performSync no-op fetch fast path', () => {
  let dropSchema!: () => Promise<void>;
  let server!: http.Server;
  let wsUrl!: string;
  const createdSpaces: string[] = [];
  const openClients: Array<{ provider: WebsocketProvider; doc: Y.Doc }> = [];

  beforeAll(async () => {
    dropSchema = await setUpTestSchema();
    collab.initCollab();
    server = http.createServer();
    collab.attachToServer(server);
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    const addr = server.address() as { port: number };
    wsUrl = `ws://127.0.0.1:${addr.port}/collab`;
  });

  afterEach(async () => {
    vi.restoreAllMocks();
    for (const c of openClients.splice(0)) {
      c.provider.destroy();
      c.doc.destroy();
    }
    await collab.flushAll().catch(() => {});
  });

  afterAll(async () => {
    server.closeAllConnections?.();
    await new Promise<void>((resolve) => server.close(() => resolve()));
    for (const slug of createdSpaces) await deleteTestSpace(slug);
    await dropSchema();
  });

  async function makeGitSpace(label: string) {
    const root = await fs.mkdtemp(path.join(os.tmpdir(), 'folio-noop-sync-'));
    tempRoots.push(root);
    const bare = path.join(root, 'remote.git');
    const ide = path.join(root, 'ide');
    await sh(root, 'init', '--bare', '-b', 'main', bare);
    await sh(root, 'clone', bare, ide);
    await fs.writeFile(path.join(ide, 'hello.md'), '---\nid: pg-noop-init\n---\n# Hello\n\ninitial\n');
    await sh(ide, 'add', '-A');
    await sh(ide, 'commit', '-m', 'init');
    await sh(ide, 'push', 'origin', 'HEAD:refs/heads/main');

    const user = await authStore.createUser({
      email: `${label}-${Date.now()}-${Math.random().toString(36).slice(2)}@example.test`,
      name: 'Editor',
      passwordHash: 'x',
      isAdmin: true,
    });
    const session = await authStore.createSession(user.id);
    const created = await storage.createSpaceFromRepo({
      name: `Noop ${label} ${Date.now()}`,
      repoUrl: bare,
      branch: 'main',
      rootPath: '',
      createdBy: user.id,
    });
    createdSpaces.push(created.slug);
    await authStore.setMembership(created.slug, user.id, 'editor');
    await storage.scanSpace(created.slug);
    return { space: created.slug, bare, ide, token: session.token };
  }

  async function openRoom(pageId: string, token: string): Promise<{ provider: WebsocketProvider; doc: Y.Doc }> {
    const doc = new Y.Doc();
    const provider = new WebsocketProvider(wsUrl, pageId, doc, { WebSocketPolyfill: cookieWs(token) });
    openClients.push({ provider, doc });
    await waitSynced(provider);
    return { provider, doc };
  }

  it('skips pausing saves and rescanning when fetch brings no remote commits, while still taking the full merge path when behind > 0', async () => {
    const { space, ide } = await makeGitSpace('skip-pause');
    const pauseSpy = vi.spyOn(collab, 'withSpaceSavesPaused');
    const mergeSpy = vi.spyOn(git, 'mergeFetchedRemote');
    const scanSpy = vi.spyOn(storage, 'scanMergedSpace');

    const res = await gitSync.performSync(space);
    expect(res).toEqual({ status: 'clean', ahead: 0, behind: 0, lastError: null });
    expect(pauseSpy).not.toHaveBeenCalled();
    expect(mergeSpy).not.toHaveBeenCalled();
    expect(scanSpy).not.toHaveBeenCalled();

    // A write arriving during the post-fetch commit succeeds without 503 (before this
    // fast path, the post-fetch commit ran inside withSpaceSavesPaused and rejected it).
    const realCommit = git.commitAll;
    let commitCall = 0;
    let writeDuringPostFetchCommit = false;
    vi.spyOn(git, 'commitAll').mockImplementation(async (...args) => {
      commitCall += 1;
      if (commitCall === 2) {
        await expect(withSpaceWrite(space, async () => 'ok')).resolves.toBe('ok');
        writeDuringPostFetchCommit = true;
      }
      return realCommit(...args);
    });
    expect((await gitSync.performSync(space)).status).toBe('clean');
    expect(writeDuringPostFetchCommit).toBe(true);
    expect(pauseSpy).not.toHaveBeenCalled();
    vi.restoreAllMocks();
    const pauseSpy2 = vi.spyOn(collab, 'withSpaceSavesPaused');
    const mergeSpy2 = vi.spyOn(git, 'mergeFetchedRemote');
    const scanSpy2 = vi.spyOn(storage, 'scanMergedSpace');

    // When the remote actually advances (behind > 0), the full merge + pause + scan path still runs.
    await sh(ide, 'pull', '--ff-only', 'origin', 'main');
    await fs.writeFile(path.join(ide, 'remote-new.md'), '# Remote New\n');
    await sh(ide, 'add', '-A');
    await sh(ide, 'commit', '-m', 'remote change');
    await sh(ide, 'push', 'origin', 'HEAD:refs/heads/main');

    const merged = await gitSync.performSync(space);
    expect(merged).toEqual({ status: 'clean', ahead: 0, behind: 0, lastError: null });
    expect(pauseSpy2).toHaveBeenCalledOnce();
    expect(mergeSpy2).toHaveBeenCalledOnce();
    expect(scanSpy2).toHaveBeenCalledOnce();
  }, 60_000);

  it('still runs scanMergedSpace on the next no-op sync when an earlier merge or reset failed to scan', async () => {
    const { space, ide } = await makeGitSpace('scan-owed');
    await sh(ide, 'pull', '--ff-only', 'origin', 'main');
    await fs.writeFile(path.join(ide, 'from-merge.md'), '# From Merge\n');
    await sh(ide, 'add', '-A');
    await sh(ide, 'commit', '-m', 'remote page for failed scan');
    await sh(ide, 'push', 'origin', 'HEAD:refs/heads/main');

    // First sync merges HEAD forward, then scanMergedSpace fails.
    const scanSpy = vi.spyOn(storage, 'scanMergedSpace').mockRejectedValueOnce(new Error('transient pg error'));
    const failed = await gitSync.performSync(space);
    expect(failed.status).toBe('error');
    expect(await storage.getEntryIdByExactPath(space, 'from-merge.md')).toBeUndefined();

    // Next sync has behind === 0, yet must not skip scanMergedSpace while a scan is owed.
    scanSpy.mockClear();
    const recovered = await gitSync.performSync(space);
    expect(recovered).toEqual({ status: 'clean', ahead: 0, behind: 0, lastError: null });
    expect(scanSpy).toHaveBeenCalledOnce();
    expect(await storage.getEntryIdByExactPath(space, 'from-merge.md')).toBeTruthy();

    // Once scanned, the following no-op sync takes the fast path again.
    scanSpy.mockClear();
    expect((await gitSync.performSync(space)).status).toBe('clean');
    expect(scanSpy).not.toHaveBeenCalled();

    // Same recovery after resetSpaceToRemote fails its scan.
    await fs.writeFile(path.join(ide, 'from-reset.md'), '# From Reset\n');
    await sh(ide, 'add', '-A');
    await sh(ide, 'commit', '-m', 'remote page for failed reset scan');
    await sh(ide, 'push', 'origin', 'HEAD:refs/heads/main');

    scanSpy.mockRejectedValueOnce(new Error('transient reset scan error'));
    const failedReset = await gitSync.resetSpaceToRemote(space);
    expect(failedReset.status).toBe('error');
    expect(await storage.getEntryIdByExactPath(space, 'from-reset.md')).toBeUndefined();

    scanSpy.mockClear();
    const afterReset = await gitSync.performSync(space);
    expect(afterReset).toEqual({ status: 'clean', ahead: 0, behind: 0, lastError: null });
    expect(scanSpy).toHaveBeenCalledOnce();
    expect(await storage.getEntryIdByExactPath(space, 'from-reset.md')).toBeTruthy();

    // Partial per-file scan failure (PG deadlock 40P01 logged, not thrown) must also keep
    // the space eligible for a scan on the next no-op sync.
    await fs.writeFile(path.join(ide, 'partial-fail.md'), '# Partial Fail\n');
    await sh(ide, 'add', '-A');
    await sh(ide, 'commit', '-m', 'remote page for partial scan failure');
    await sh(ide, 'push', 'origin', 'HEAD:refs/heads/main');

    vi.spyOn(console, 'error').mockImplementation(() => undefined);
    const repoDir = storage.getRepoDir(space);
    await query(`
      CREATE OR REPLACE FUNCTION fail_partial_page_once() RETURNS trigger AS $$
      BEGIN
        IF NEW.path = 'partial-fail.md' THEN
          RAISE EXCEPTION 'simulated deadlock' USING ERRCODE = '40P01';
        END IF;
        RETURN NEW;
      END;
      $$ LANGUAGE plpgsql;
    `);
    await query(`CREATE TRIGGER trg_fail_partial_page BEFORE INSERT ON pages_index FOR EACH ROW EXECUTE FUNCTION fail_partial_page_once()`);
    try {
      const partialSync = await gitSync.performSync(space);
      expect(partialSync.status).toBe('clean');
      expect(await storage.getEntryIdByExactPath(space, 'partial-fail.md')).toBeUndefined();
    } finally {
      await query(`DROP TRIGGER IF EXISTS trg_fail_partial_page ON pages_index`);
      await query(`DROP FUNCTION IF EXISTS fail_partial_page_once()`);
    }

    // Next no-op sync must still scan because the prior scan had a failed file.
    scanSpy.mockClear();
    const afterPartial = await gitSync.performSync(space);
    expect(afterPartial).toEqual({ status: 'clean', ahead: 0, behind: 0, lastError: null });
    expect(scanSpy).toHaveBeenCalledOnce();
    expect(await storage.getEntryIdByExactPath(space, 'partial-fail.md')).toBeTruthy();

    // Simulated boot/restart where the boot scan did not complete (clearSpaceCaches drops fullyScannedSpaces):
    // a file already merged on disk before the restart is picked up by the first no-op sync.
    await fs.writeFile(path.join(repoDir, 'pre-boot-merged.md'), '# Pre-Boot Merged\n');
    await sh(repoDir, 'add', '-A');
    await sh(repoDir, 'commit', '-m', 'merged before restart');
    await sh(repoDir, 'push', 'origin', 'HEAD:refs/heads/main');
    storage.clearSpaceCaches();
    expect(await storage.getEntryIdByExactPath(space, 'pre-boot-merged.md')).toBeUndefined();

    scanSpy.mockClear();
    const afterBootMiss = await gitSync.performSync(space);
    expect(afterBootMiss).toEqual({ status: 'clean', ahead: 0, behind: 0, lastError: null });
    expect(scanSpy).toHaveBeenCalledOnce();
    expect(await storage.getEntryIdByExactPath(space, 'pre-boot-merged.md')).toBeTruthy();

    // A full scan or scoped scanPaths that fails during a normal page write (e.g. PG connection drop
    // 57P01 or per-file 40P01) must drop the clean flag so the next no-op sync repairs the index.
    const moved = await storage.createPage({ space, title: 'Move Fail Scan', parentPath: '', kind: 'doc' });
    await storage.writeDocBody(moved.id, '# Move Fail Scan\n');
    expect((await gitSync.performSync(space)).status).toBe('clean');
    expect(storage.isSpaceFullyScanned(space)).toBe(true);

    // 1. Full scan throws during movePage (simulated 57P01 on pages_index).
    await query(`
      CREATE OR REPLACE FUNCTION fail_57p01_once() RETURNS trigger AS $$
      BEGIN
        IF NEW.path = 'moved-dir/move-fail-scan.md' THEN
          RAISE EXCEPTION 'admin shutdown' USING ERRCODE = '57P01';
        END IF;
        RETURN NEW;
      END;
      $$ LANGUAGE plpgsql;
    `);
    await query(`CREATE TRIGGER trg_fail_57p01 BEFORE INSERT ON pages_index FOR EACH ROW EXECUTE FUNCTION fail_57p01_once()`);
    try {
      await expect(storage.movePageTracked(moved.id, 'moved-dir')).rejects.toThrow(/admin shutdown/);
      expect(storage.isSpaceFullyScanned(space)).toBe(false);
    } finally {
      await query(`DROP TRIGGER IF EXISTS trg_fail_57p01 ON pages_index`);
      await query(`DROP FUNCTION IF EXISTS fail_57p01_once()`);
    }
    scanSpy.mockClear();
    expect((await gitSync.performSync(space)).status).toBe('clean');
    expect(scanSpy).toHaveBeenCalledOnce();
    expect(await storage.getEntryIdByExactPath(space, 'moved-dir/move-fail-scan.md')).toBeTruthy();

    // 2. Scoped scanPaths fails on one file (per-file 40P01 logged, not thrown).
    const scopedRel = 'scoped-fail.md';
    await fs.writeFile(path.join(repoDir, scopedRel), '# Scoped Fail\n');
    await query(`
      CREATE OR REPLACE FUNCTION fail_scoped_40p01() RETURNS trigger AS $$
      BEGIN
        IF NEW.path = 'scoped-fail.md' THEN
          RAISE EXCEPTION 'simulated deadlock' USING ERRCODE = '40P01';
        END IF;
        RETURN NEW;
      END;
      $$ LANGUAGE plpgsql;
    `);
    await query(`CREATE TRIGGER trg_fail_scoped BEFORE INSERT ON pages_index FOR EACH ROW EXECUTE FUNCTION fail_scoped_40p01()`);
    try {
      await storage.scanPaths(space, { files: [scopedRel] });
      expect(storage.isSpaceFullyScanned(space)).toBe(false);
      expect(await storage.getEntryIdByExactPath(space, scopedRel)).toBeUndefined();
    } finally {
      await query(`DROP TRIGGER IF EXISTS trg_fail_scoped ON pages_index`);
      await query(`DROP FUNCTION IF EXISTS fail_scoped_40p01()`);
    }
    scanSpy.mockClear();
    expect((await gitSync.performSync(space)).status).toBe('clean');
    expect(scanSpy).toHaveBeenCalledOnce();
    expect(await storage.getEntryIdByExactPath(space, scopedRel)).toBeTruthy();

    // 3a. Overlapping scans (full scan A + failing scoped scan B): A pauses after walking
    // the clean tree, B starts and fails on a new file, then A finishes cleanly.
    // A must not restore the clean flag over B's failure.
    const overlapRel = 'overlap-fail.md';
    let releaseScanA!: () => void;
    const gateA = new Promise<void>((resolve) => { releaseScanA = resolve; });
    let scanAInside!: () => void;
    const insideA = new Promise<void>((resolve) => { scanAInside = resolve; });
    const realSyncFiles = spaceFiles.syncScannedFiles;
    vi.spyOn(spaceFiles, 'syncScannedFiles').mockImplementationOnce(async (...args) => {
      scanAInside();
      await gateA;
      return realSyncFiles(...args);
    });
    const scanA = storage.scanSpace(space);
    await insideA;
    await fs.writeFile(path.join(repoDir, overlapRel), '# Overlap Fail\n');
    await query(`
      CREATE OR REPLACE FUNCTION fail_overlap_40p01() RETURNS trigger AS $$
      BEGIN
        IF NEW.path = 'overlap-fail.md' THEN
          RAISE EXCEPTION 'simulated deadlock' USING ERRCODE = '40P01';
        END IF;
        RETURN NEW;
      END;
      $$ LANGUAGE plpgsql;
    `);
    await query(`CREATE TRIGGER trg_fail_overlap BEFORE INSERT ON pages_index FOR EACH ROW EXECUTE FUNCTION fail_overlap_40p01()`);
    try {
      await storage.scanPaths(space, { files: [overlapRel] });
      expect(storage.isSpaceFullyScanned(space)).toBe(false);
    } finally {
      await query(`DROP TRIGGER IF EXISTS trg_fail_overlap ON pages_index`);
      await query(`DROP FUNCTION IF EXISTS fail_overlap_40p01()`);
      releaseScanA();
    }
    await scanA;
    expect(storage.isSpaceFullyScanned(space)).toBe(false);
    expect(await storage.getEntryIdByExactPath(space, overlapRel)).toBeUndefined();
    scanSpy.mockClear();
    expect((await gitSync.performSync(space)).status).toBe('clean');
    expect(scanSpy).toHaveBeenCalledOnce();
    expect(await storage.getEntryIdByExactPath(space, overlapRel)).toBeTruthy();

    // 3b. Overlapping scoped scans from a clean space: scoped scan A captures wasClean=true
    // and pauses before finishing; scoped scan B fails on another file; A finishing cleanly
    // must not restore the clean flag over B's failure.
    const overlapOkRel = 'overlap-ok.md';
    const overlapFail2Rel = 'overlap-fail-2.md';
    await fs.writeFile(path.join(repoDir, overlapOkRel), '# Overlap Ok\n');
    let releaseScopedA!: () => void;
    const gateScopedA = new Promise<void>((resolve) => { releaseScopedA = resolve; });
    let scopedAInside!: () => void;
    const insideScopedA = new Promise<void>((resolve) => { scopedAInside = resolve; });
    const realIndexPagesMeta = pageIndex.indexPagesMeta;
    vi.spyOn(pageIndex, 'indexPagesMeta').mockImplementationOnce(async (...args) => {
      scopedAInside();
      await gateScopedA;
      return realIndexPagesMeta(...args);
    });
    const scopedA = storage.scanPaths(space, { files: [overlapOkRel] });
    await insideScopedA;
    await fs.writeFile(path.join(repoDir, overlapFail2Rel), '# Overlap Fail 2\n');
    await query(`
      CREATE OR REPLACE FUNCTION fail_overlap2_40p01() RETURNS trigger AS $$
      BEGIN
        IF NEW.path = 'overlap-fail-2.md' THEN
          RAISE EXCEPTION 'simulated deadlock' USING ERRCODE = '40P01';
        END IF;
        RETURN NEW;
      END;
      $$ LANGUAGE plpgsql;
    `);
    await query(`CREATE TRIGGER trg_fail_overlap2 BEFORE INSERT ON pages_index FOR EACH ROW EXECUTE FUNCTION fail_overlap2_40p01()`);
    try {
      await storage.scanPaths(space, { files: [overlapFail2Rel] });
      expect(storage.isSpaceFullyScanned(space)).toBe(false);
    } finally {
      await query(`DROP TRIGGER IF EXISTS trg_fail_overlap2 ON pages_index`);
      await query(`DROP FUNCTION IF EXISTS fail_overlap2_40p01()`);
      releaseScopedA();
    }
    await scopedA;
    expect(storage.isSpaceFullyScanned(space)).toBe(false);
    expect(await storage.getEntryIdByExactPath(space, overlapFail2Rel)).toBeUndefined();
    scanSpy.mockClear();
    expect((await gitSync.performSync(space)).status).toBe('clean');
    expect(scanSpy).toHaveBeenCalledOnce();
    expect(await storage.getEntryIdByExactPath(space, overlapFail2Rel)).toBeTruthy();

    // 3c. Two overlapping full scans (older A still active while newer B finishes):
    // A pauses right before syncScannedFiles with an older snapshot; a file appears,
    // B indexes it and finishes, then A resumes and wipes that file from space_files.
    // B must not mark the space clean while A is still active, so the next sync repairs it.
    const overlapAssetRel = 'overlap-asset.txt';
    let releaseFullA!: () => void;
    const gateFullA = new Promise<void>((resolve) => { releaseFullA = resolve; });
    let fullAInside!: () => void;
    const insideFullA = new Promise<void>((resolve) => { fullAInside = resolve; });
    vi.spyOn(spaceFiles, 'syncScannedFiles').mockImplementationOnce(async (...args) => {
      fullAInside();
      await gateFullA;
      return realSyncFiles(...args);
    });
    const fullA = storage.scanSpace(space);
    await insideFullA;
    await fs.writeFile(path.join(repoDir, overlapAssetRel), 'hello from B\n');
    try {
      await storage.scanSpace(space);
      expect(storage.isSpaceFullyScanned(space)).toBe(false);
      expect((await query<{ path: string }>('SELECT path FROM space_files WHERE space_slug = $1 AND path = $2', [space, overlapAssetRel])).length).toBe(1);
    } finally {
      releaseFullA();
    }
    await fullA;
    expect(storage.isSpaceFullyScanned(space)).toBe(false);
    // Stale A wiped the newly arrived file from space_files; next no-op sync must rescan and restore it.
    expect((await query<{ path: string }>('SELECT path FROM space_files WHERE space_slug = $1 AND path = $2', [space, overlapAssetRel])).length).toBe(0);
    scanSpy.mockClear();
    expect((await gitSync.performSync(space)).status).toBe('clean');
    expect(scanSpy).toHaveBeenCalledOnce();
    expect((await query<{ path: string }>('SELECT path FROM space_files WHERE space_slug = $1 AND path = $2', [space, overlapAssetRel])).length).toBe(1);
  }, 60_000);

  it('aborts the no-op fast path without committing or pushing when the cluster lease is lost during fetch', async () => {
    const { space } = await makeGitSpace('lease-lost');
    const page = await storage.createPage({ space, title: 'Lease Test', parentPath: '', kind: 'doc' });
    await storage.writeDocBody(page.id, '# Lease Test\n\ninitial\n');
    expect((await gitSync.performSync(space)).status).toBe('clean');

    const headBefore = await git.headSha(storage.getRepoDir(space));
    let held = true;
    vi.spyOn(cluster, 'isClusterMode').mockReturnValue(true);
    vi.spyOn(cluster, 'getHeldLease').mockImplementation(() => (held ? { podId: 'p1', term: 1n, generation: 1 } : null));
    const commitSpy = vi.spyOn(git, 'commitAll');
    const pushSpy = vi.spyOn(git, 'push');
    const realFetch = git.fetch;
    vi.spyOn(git, 'fetch').mockImplementationOnce(async (...args) => {
      await realFetch(...args);
      // An edit lands on disk while fetch runs, then the pod loses its cluster lease before the fast-path commit.
      await fs.writeFile(path.join(storage.getRepoDir(space), 'uncommitted-after-lease.md'), '# Should not commit\n');
      held = false;
    });

    const res = await gitSync.performSync(space);
    expect(res.status).toBe('error');
    expect(res.lastError).toContain('cluster lease');
    // Only the pre-fetch commitAll ran; the fast path aborted before committing or pushing.
    expect(commitSpy).toHaveBeenCalledOnce();
    expect(await git.headSha(storage.getRepoDir(space))).toBe(headBefore);
    expect(pushSpy).not.toHaveBeenCalled();
  }, 60_000);

  it('commits and pushes both direct edits and open-room edits made during a no-op fetch', async () => {
    const { space, ide, token } = await makeGitSpace('during-fetch');
    const directPage = await storage.createPage({ space, title: 'Direct', parentPath: '', kind: 'doc' });
    const roomPage = await storage.createPage({ space, title: 'Live Room', parentPath: '', kind: 'doc' });
    await storage.writeDocBody(directPage.id, '# Direct\n\nbase\n');
    await storage.writeDocBody(roomPage.id, '# Live Room\n\nbase\n');
    expect((await gitSync.performSync(space)).status).toBe('clean');

    const { doc } = await openRoom(roomPage.id, token);
    const pauseSpy = vi.spyOn(collab, 'withSpaceSavesPaused');
    const scanSpy = vi.spyOn(storage, 'scanMergedSpace');
    const realFetch = git.fetch;

    vi.spyOn(git, 'fetch').mockImplementationOnce(async (...args) => {
      await realFetch(...args);
      // Both edits arrive while fetch is running and remote has no new commits.
      await storage.writeDocBody(directPage.id, '# Direct\n\nedited during fetch\n');
      doc.getText('content').insert(doc.getText('content').length, 'room edit during fetch\n');
      await new Promise((r) => setTimeout(r, 80));
    });

    const synced = await gitSync.performSync(space);
    expect(synced).toEqual({ status: 'clean', ahead: 0, behind: 0, lastError: null });
    expect(pauseSpy).not.toHaveBeenCalled();
    expect(scanSpy).not.toHaveBeenCalled();

    // Verify both edits reached the bare remote.
    await sh(ide, 'pull', '--ff-only', 'origin', 'main');
    const directEntry = await storage.requireEntry(directPage.id);
    const roomEntry = await storage.requireEntry(roomPage.id);
    expect(await fs.readFile(path.join(ide, directEntry.relPath), 'utf8')).toContain('edited during fetch');
    expect(await fs.readFile(path.join(ide, roomEntry.relPath), 'utf8')).toContain('room edit during fetch');
  }, 60_000);

  it('retries a held-back open room from an earlier merge even when the next sync fetches nothing new', async () => {
    const { space, ide, token } = await makeGitSpace('held-back-retry');
    const page = await storage.createPage({ space, title: 'Held Retry', parentPath: '', kind: 'doc' });
    await storage.writeDocBody(page.id, '# Held Retry\n\nline 1\n\nline 2\n');
    expect((await gitSync.performSync(space)).status).toBe('clean');

    const entry = await storage.requireEntry(page.id);
    const { doc } = await openRoom(page.id, token);
    await collab.flushDoc(page.id);

    // Push a remote edit to line 1 so sync #1 must merge.
    await sh(ide, 'pull', '--ff-only', 'origin', 'main');
    const ideFile = path.join(ide, entry.relPath);
    const orig = await fs.readFile(ideFile, 'utf8');
    await fs.writeFile(ideFile, orig.replace('line 1', 'line 1 from remote'));
    await sh(ide, 'add', '-A');
    await sh(ide, 'commit', '-m', 'remote edit');
    await sh(ide, 'push', 'origin', 'HEAD:refs/heads/main');

    // Make the live-room reconciliation fail in sync #1 so applyMergeFromDisk records the
    // merged file's hash and holds the room back while the open room carries a local edit.
    vi.spyOn(console, 'error').mockImplementation(() => undefined);
    vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    vi.spyOn(git, 'showFileAt').mockRejectedValue(new Error('simulated showFileAt failure'));
    vi.spyOn(collab, 'reconcileLiveRoomAfterMerge').mockImplementation(() => {
      throw new Error('simulated reconcile failure');
    });
    const realMerge = git.mergeFetchedRemote;
    vi.spyOn(git, 'mergeFetchedRemote').mockImplementationOnce(async (...args) => {
      const result = await realMerge(...args);
      doc.getText('content').insert(doc.getText('content').length, 'local line 3\n');
      await vi.waitFor(() => expect(collab.getLiveText(page.id)).toContain('local line 3'), 10_000);
      return result;
    });

    const first = await gitSync.performSync(space);
    expect(first.status).toBe('error');
    expect(first.lastError).toContain('could not be applied');
    expect(collab.isRoomHeldBack(page.id)).toBe(true);

    // Restore mocks and run sync #2 with NO new remote commits (behind === 0).
    vi.restoreAllMocks();
    const pauseSpy = vi.spyOn(collab, 'withSpaceSavesPaused');
    const scanSpy = vi.spyOn(storage, 'scanMergedSpace');

    const second = await gitSync.performSync(space);
    expect(second).toEqual({ status: 'clean', ahead: 0, behind: 0, lastError: null });
    expect(collab.isRoomHeldBack(page.id)).toBe(false);
    expect(pauseSpy).not.toHaveBeenCalled();
    expect(scanSpy).not.toHaveBeenCalled();

    // Verify the remote holds the reconciled file (both remote line 1 and local line 3).
    await sh(ide, 'pull', '--ff-only', 'origin', 'main');
    const pushed = await fs.readFile(ideFile, 'utf8');
    expect(pushed).toContain('line 1 from remote');
    expect(pushed).toContain('local line 3');
  }, 60_000);

  it('invalidates the clean flag when ordinary writes race with a scan or fail to update the index', async () => {
    const { space } = await makeGitSpace('write-scan-race');
    const page = await storage.createPage({ space, title: 'Race Doc', parentPath: '', kind: 'doc' });
    await storage.writeDocBody(page.id, '# Race Doc\n\ninitial\n');
    expect((await gitSync.performSync(space)).status).toBe('clean');
    expect(storage.isSpaceFullyScanned(space)).toBe(true);

    const scanSpy = vi.spyOn(storage, 'scanMergedSpace');

    // 1. Asset upload during an active full scan: scan finishes with its stale file list
    // and deletes the uploaded asset from space_files; next no-op sync must rescan and restore it.
    let releaseScan1!: () => void;
    const gateScan1 = new Promise<void>((resolve) => { releaseScan1 = resolve; });
    let scan1Inside!: () => void;
    const insideScan1 = new Promise<void>((resolve) => { scan1Inside = resolve; });
    const realSyncFiles = spaceFiles.syncScannedFiles;
    vi.spyOn(spaceFiles, 'syncScannedFiles').mockImplementationOnce(async (...args) => {
      scan1Inside();
      await gateScan1;
      return realSyncFiles(...args);
    });
    const scan1 = storage.scanSpace(space);
    await insideScan1;
    let uploadedPath!: string;
    try {
      const uploaded = await storage.saveAssetIntoRepo(space, 'mid-scan.png', Buffer.from('png-bytes'));
      uploadedPath = uploaded.path;
      expect((await query<{ path: string }>('SELECT path FROM space_files WHERE space_slug = $1 AND path = $2', [space, uploadedPath])).length).toBe(1);
    } finally {
      releaseScan1();
    }
    await scan1;
    expect(storage.isSpaceFullyScanned(space)).toBe(false);
    expect((await query<{ path: string }>('SELECT path FROM space_files WHERE space_slug = $1 AND path = $2', [space, uploadedPath])).length).toBe(0);
    scanSpy.mockClear();
    expect((await gitSync.performSync(space)).status).toBe('clean');
    expect(scanSpy).toHaveBeenCalledOnce();
    expect((await query<{ path: string }>('SELECT path FROM space_files WHERE space_slug = $1 AND path = $2', [space, uploadedPath])).length).toBe(1);

    // 2. writeDocBody between a scan's file read and its pages_index upsert:
    // the scan overwrites pages_index with the stale title, so it must leave the space dirty
    // and let the next no-op sync restore the newer title.
    const entry = await storage.requireEntry(page.id);
    const onDisk = await fs.readFile(entry.absPath, 'utf8');
    await fs.writeFile(entry.absPath, onDisk.replace('# Race Doc', '# Stale Disk Title'));
    const lockKey = 777001;
    const lockClient = await getPool().connect();
    await lockClient.query('SELECT pg_advisory_lock($1)', [lockKey]);
    await query(`
      CREATE OR REPLACE FUNCTION hold_stale_upsert() RETURNS trigger AS $$
      BEGIN
        IF NEW.title = 'Stale Disk Title' THEN
          PERFORM pg_advisory_lock_shared(${lockKey});
          PERFORM pg_advisory_unlock_shared(${lockKey});
        END IF;
        RETURN NEW;
      END;
      $$ LANGUAGE plpgsql;
    `);
    await query(`CREATE TRIGGER trg_hold_stale_upsert BEFORE INSERT OR UPDATE ON pages_index FOR EACH ROW EXECUTE FUNCTION hold_stale_upsert()`);
    let scan2: Promise<storage.ScanStats> | undefined;
    try {
      scan2 = storage.scanSpace(space);
      const deadline = Date.now() + 10_000;
      let waiting = false;
      while (Date.now() < deadline) {
        const rows = await query<{ n: number }>(`SELECT 1 AS n FROM pg_locks WHERE database = (SELECT oid FROM pg_database WHERE datname = current_database()) AND locktype = 'advisory' AND classid = 0 AND objid = $1 AND NOT granted`, [lockKey]);
        if (rows.length > 0) {
          waiting = true;
          break;
        }
        await new Promise((r) => setTimeout(r, 15));
      }
      expect(waiting).toBe(true);
      await storage.writeDocBody(page.id, '# Fresh Write Title\n\nnewer body\n');
      expect((await storage.requireEntry(page.id)).title).toBe('Fresh Write Title');
    } finally {
      await lockClient.query('SELECT pg_advisory_unlock($1)', [lockKey]).catch(() => undefined);
      lockClient.release();
      if (scan2) await scan2;
      await query(`DROP TRIGGER IF EXISTS trg_hold_stale_upsert ON pages_index`);
      await query(`DROP FUNCTION IF EXISTS hold_stale_upsert()`);
    }
    expect((await storage.requireEntry(page.id)).title).toBe('Stale Disk Title');
    expect(storage.isSpaceFullyScanned(space)).toBe(false);
    scanSpy.mockClear();
    expect((await gitSync.performSync(space)).status).toBe('clean');
    expect(scanSpy).toHaveBeenCalledOnce();
    expect((await storage.requireEntry(page.id)).title).toBe('Fresh Write Title');

    // 3. spaceFiles.recordFile swallows a PG deadlock outside any scan:
    // the file is on disk, absent from space_files, and the next no-op sync must index it.
    expect(storage.isSpaceFullyScanned(space)).toBe(true);
    vi.spyOn(console, 'error').mockImplementation(() => undefined);
    await query(`
      CREATE OR REPLACE FUNCTION fail_record_file_40p01() RETURNS trigger AS $$
      BEGIN
        IF NEW.path LIKE 'assets/failed-record%' THEN
          RAISE EXCEPTION 'simulated deadlock' USING ERRCODE = '40P01';
        END IF;
        RETURN NEW;
      END;
      $$ LANGUAGE plpgsql;
    `);
    await query(`CREATE TRIGGER trg_fail_record_file BEFORE INSERT ON space_files FOR EACH ROW EXECUTE FUNCTION fail_record_file_40p01()`);
    let failedRecordPath!: string;
    try {
      const uploaded = await storage.saveAssetIntoRepo(space, 'failed-record.png', Buffer.from('png-bytes-2'));
      failedRecordPath = uploaded.path;
    } finally {
      await query(`DROP TRIGGER IF EXISTS trg_fail_record_file ON space_files`);
      await query(`DROP FUNCTION IF EXISTS fail_record_file_40p01()`);
    }
    expect(storage.isSpaceFullyScanned(space)).toBe(false);
    expect((await query<{ path: string }>('SELECT path FROM space_files WHERE space_slug = $1 AND path = $2', [space, failedRecordPath])).length).toBe(0);
    scanSpy.mockClear();
    expect((await gitSync.performSync(space)).status).toBe('clean');
    expect(scanSpy).toHaveBeenCalledOnce();
    expect((await query<{ path: string }>('SELECT path FROM space_files WHERE space_slug = $1 AND path = $2', [space, failedRecordPath])).length).toBe(1);

    // 4. Sidecar deletion via removeRepoPath during an active full scan:
    // scan captures the old sidecar, the last property is deleted and reindexed as {},
    // then the scan resumes and restores the stale sidecar properties; next no-op sync must repair it.
    const board = await storage.createPage({ space, title: 'Sidecar Board', parentPath: '', kind: 'board' });
    const boardEntry = await storage.requireEntry(board.id);
    const spaceRoot = storage.getSpaceDir(space);
    await propsSidecar.putSidecarText(spaceRoot, boardEntry.relPath, 'owner: alice\n');
    await storage.scanSpace(space);
    expect(storage.isSpaceFullyScanned(space)).toBe(true);
    let releaseSidecarScan!: () => void;
    const gateSidecarScan = new Promise<void>((resolve) => { releaseSidecarScan = resolve; });
    let sidecarScanInside!: () => void;
    const insideSidecarScan = new Promise<void>((resolve) => { sidecarScanInside = resolve; });
    vi.spyOn(spaceFiles, 'syncScannedFiles').mockImplementationOnce(async (...args) => {
      sidecarScanInside();
      await gateSidecarScan;
      return realSyncFiles(...args);
    });
    const sidecarScan = storage.scanSpace(space);
    await insideSidecarScan;
    try {
      await propsSidecar.putSidecarText(spaceRoot, boardEntry.relPath, null);
      await storage.reindexSidecarProperties(boardEntry, {});
    } finally {
      releaseSidecarScan();
    }
    await sidecarScan;
    const staleProps = await query<{ frontmatter: Record<string, unknown> | null }>('SELECT frontmatter FROM pages_index WHERE id = $1', [board.id]);
    expect(staleProps[0]?.frontmatter).toEqual({ owner: 'alice' });
    expect(storage.isSpaceFullyScanned(space)).toBe(false);
    scanSpy.mockClear();
    expect((await gitSync.performSync(space)).status).toBe('clean');
    expect(scanSpy).toHaveBeenCalledOnce();
    const repairedProps = await query<{ frontmatter: Record<string, unknown> | null }>('SELECT frontmatter FROM pages_index WHERE id = $1', [board.id]);
    expect(repairedProps[0]?.frontmatter).toEqual({});

    // 5. Post-write DB index failure on a direct page write (setBoardTitle) outside any scan:
    // file reaches disk, UPDATE pages_index fails with 40P01, and next no-op sync repairs the title.
    expect(storage.isSpaceFullyScanned(space)).toBe(true);
    await query(`
      CREATE OR REPLACE FUNCTION fail_board_title_40p01() RETURNS trigger AS $$
      BEGIN
        IF NEW.title = 'Renamed Board Title' THEN
          RAISE EXCEPTION 'simulated deadlock' USING ERRCODE = '40P01';
        END IF;
        RETURN NEW;
      END;
      $$ LANGUAGE plpgsql;
    `);
    await query(`CREATE TRIGGER trg_fail_board_title BEFORE UPDATE ON pages_index FOR EACH ROW EXECUTE FUNCTION fail_board_title_40p01()`);
    try {
      await expect(storage.setBoardTitle(board.id, 'Renamed Board Title')).rejects.toThrow(/simulated deadlock/);
    } finally {
      await query(`DROP TRIGGER IF EXISTS trg_fail_board_title ON pages_index`);
      await query(`DROP FUNCTION IF EXISTS fail_board_title_40p01()`);
    }
    expect((await storage.requireEntry(board.id)).title).toBe('Sidecar Board');
    expect(storage.isSpaceFullyScanned(space)).toBe(false);
    scanSpy.mockClear();
    expect((await gitSync.performSync(space)).status).toBe('clean');
    expect(scanSpy).toHaveBeenCalledOnce();
    expect((await storage.requireEntry(board.id)).title).toBe('Renamed Board Title');

    // 6. A solo scan that stamps an id onto an unstamped doc file (its own writeFileAtomic)
    // must NOT invalidate itself via the repo path mutation observer.
    const nativeSpace = await storage.createSpace(`Noop Native ${Date.now()}`, null);
    createdSpaces.push(nativeSpace.slug);
    await fs.writeFile(path.join(storage.getSpaceDir(nativeSpace.slug), 'unstamped-doc.md'), '# Unstamped Doc\n\nhello\n');
    const stampedStats = await storage.scanSpace(nativeSpace.slug);
    expect(stampedStats.idsStamped).toBeGreaterThanOrEqual(1);
    expect(storage.isSpaceFullyScanned(nativeSpace.slug)).toBe(true);
  }, 60_000);

  it('repairs swallowed indexV2 metadata errors, scan-time meta failures, and failed move/template index updates', async () => {
    const { space } = await makeGitSpace('meta-and-structural');
    const doc = await storage.createPage({ space, title: 'Meta Doc', parentPath: '', kind: 'doc' });
    await storage.writeDocBody(doc.id, '# Meta Doc\n\ninitial\n');
    expect((await gitSync.performSync(space)).status).toBe('clean');
    expect(storage.isSpaceFullyScanned(space)).toBe(true);

    const scanSpy = vi.spyOn(storage, 'scanMergedSpace');
    vi.spyOn(console, 'error').mockImplementation(() => undefined);

    // 1. reindexSavedPage swallows a PG error on page_tags outside any scan:
    // space must become dirty and next no-op sync must re-read the doc and index the tag.
    await query(`
      CREATE OR REPLACE FUNCTION fail_tag_m1_40p01() RETURNS trigger AS $$
      BEGIN
        IF NEW.tag = 'swallowed-tag' THEN
          RAISE EXCEPTION 'simulated tag deadlock' USING ERRCODE = '40P01';
        END IF;
        RETURN NEW;
      END;
      $$ LANGUAGE plpgsql;
    `);
    await query(`CREATE TRIGGER trg_fail_tag_m1 BEFORE INSERT ON page_tags FOR EACH ROW EXECUTE FUNCTION fail_tag_m1_40p01()`);
    try {
      await storage.writeDocBody(doc.id, '# Meta Doc\n\nBody with #swallowed-tag\n');
    } finally {
      await query(`DROP TRIGGER IF EXISTS trg_fail_tag_m1 ON page_tags`);
      await query(`DROP FUNCTION IF EXISTS fail_tag_m1_40p01()`);
    }
    expect(storage.isSpaceFullyScanned(space)).toBe(false);
    expect((await query<{ tag: string }>('SELECT tag FROM page_tags WHERE page_id = $1 AND tag = $2', [doc.id, 'swallowed-tag'])).length).toBe(0);
    scanSpy.mockClear();
    expect((await gitSync.performSync(space)).status).toBe('clean');
    expect(scanSpy).toHaveBeenCalledOnce();
    expect((await query<{ tag: string }>('SELECT tag FROM page_tags WHERE page_id = $1 AND tag = $2', [doc.id, 'swallowed-tag'])).length).toBe(1);

    // 2. Scan-time indexPageMeta failure after pages_index already updated (file_mtime, file_size):
    // next no-op sync must NOT skip the unchanged-mtime doc and must index the new tag.
    const docEntry = await storage.requireEntry(doc.id);
    const currentRaw = await fs.readFile(docEntry.absPath, 'utf8');
    await fs.writeFile(docEntry.absPath, `${currentRaw}\nAnother line with #scan-meta-tag\n`);
    await query(`
      CREATE OR REPLACE FUNCTION fail_tag_m2_40p01() RETURNS trigger AS $$
      BEGIN
        IF NEW.tag = 'scan-meta-tag' THEN
          RAISE EXCEPTION 'simulated scan meta deadlock' USING ERRCODE = '40P01';
        END IF;
        RETURN NEW;
      END;
      $$ LANGUAGE plpgsql;
    `);
    await query(`CREATE TRIGGER trg_fail_tag_m2 BEFORE INSERT ON page_tags FOR EACH ROW EXECUTE FUNCTION fail_tag_m2_40p01()`);
    try {
      await storage.scanSpace(space);
    } finally {
      await query(`DROP TRIGGER IF EXISTS trg_fail_tag_m2 ON page_tags`);
      await query(`DROP FUNCTION IF EXISTS fail_tag_m2_40p01()`);
    }
    expect(storage.isSpaceFullyScanned(space)).toBe(false);
    expect((await query<{ tag: string }>('SELECT tag FROM page_tags WHERE page_id = $1 AND tag = $2', [doc.id, 'scan-meta-tag'])).length).toBe(0);
    scanSpy.mockClear();
    expect((await gitSync.performSync(space)).status).toBe('clean');
    expect(scanSpy).toHaveBeenCalledOnce();
    expect((await query<{ tag: string }>('SELECT tag FROM page_tags WHERE page_id = $1 AND tag = $2', [doc.id, 'scan-meta-tag'])).length).toBe(1);

    // 3. movePageTracked fails in claimIdsForMove after disk rename (before scanSpace):
    // space must become dirty and next no-op sync must index the moved path.
    const folder = await storage.createPage({ space, title: 'Target Folder', parentPath: '', kind: 'doc' });
    const folderEntry = await storage.requireEntry(folder.id);
    const folderDir = folderEntry.relPath.replace(/\.md$/, '');
    const movable = await storage.createPage({ space, title: 'Movable Page', parentPath: '', kind: 'doc' });
    expect((await gitSync.performSync(space)).status).toBe('clean');
    expect(storage.isSpaceFullyScanned(space)).toBe(true);
    const pool = getPool();
    const realPoolQuery = pool.query.bind(pool) as (...args: unknown[]) => unknown;
    let failedClaim = false;
    const poolSpy = vi.spyOn(pool, 'query').mockImplementation(((...args: unknown[]) => {
      if (!failedClaim && typeof args[0] === 'string' && args[0].includes('substr(path, 1, length($3))')) {
        failedClaim = true;
        return Promise.reject(Object.assign(new Error('simulated claimIdsForMove failure'), { code: '57P01' }));
      }
      return realPoolQuery(...args);
    }) as typeof pool.query);
    try {
      await expect(storage.movePageTracked(movable.id, folderDir)).rejects.toThrow(/simulated claimIdsForMove failure/);
    } finally {
      poolSpy.mockRestore();
    }
    expect(storage.isSpaceFullyScanned(space)).toBe(false);
    scanSpy.mockClear();
    expect((await gitSync.performSync(space)).status).toBe('clean');
    expect(scanSpy).toHaveBeenCalledOnce();
    expect(await storage.getEntryIdByExactPath(space, `${folderDir}/movable-page.md`)).toBeTruthy();

    // 4. createFromTemplate fails in patchEntryContent after substituting {{author}} on disk:
    // space must become dirty and next no-op sync must index the substituted text.
    const tpl = await storage.createPage({ space, title: 'Tpl Source', parentPath: '', kind: 'doc' });
    await storage.writeDocBody(tpl.id, '# Tpl Source\n\nWritten by {{author}}\n');
    const template = await storage.makeTemplate(tpl.id, { title: 'Tpl Source' });
    expect((await gitSync.performSync(space)).status).toBe('clean');
    expect(storage.isSpaceFullyScanned(space)).toBe(true);
    await query(`
      CREATE OR REPLACE FUNCTION fail_tpl_patch_40p01() RETURNS trigger AS $$
      BEGIN
        IF NEW.plain_text LIKE '%Written by Alice Example%' THEN
          RAISE EXCEPTION 'simulated template patch deadlock' USING ERRCODE = '40P01';
        END IF;
        RETURN NEW;
      END;
      $$ LANGUAGE plpgsql;
    `);
    await query(`CREATE TRIGGER trg_fail_tpl_patch BEFORE UPDATE ON pages_index FOR EACH ROW EXECUTE FUNCTION fail_tpl_patch_40p01()`);
    try {
      await expect(
        storage.createFromTemplate(template.id, space, '', { title: 'From Tpl', author: 'Alice Example' }),
      ).rejects.toThrow(/simulated template patch deadlock/);
    } finally {
      await query(`DROP TRIGGER IF EXISTS trg_fail_tpl_patch ON pages_index`);
      await query(`DROP FUNCTION IF EXISTS fail_tpl_patch_40p01()`);
    }
    expect(storage.isSpaceFullyScanned(space)).toBe(false);
    scanSpy.mockClear();
    expect((await gitSync.performSync(space)).status).toBe('clean');
    expect(scanSpy).toHaveBeenCalledOnce();
    const repairedTplRows = await query<{ plain_text: string | null }>(
      `SELECT plain_text FROM pages_index WHERE space_slug = $1 AND plain_text LIKE '%Written by Alice Example%'`,
      [space],
    );
    expect(repairedTplRows.length).toBe(1);
  }, 60_000);

  it('guards overlapping stale-meta clears, repo swaps, fs read errors, canvas meta failures, and failed restore completion', async () => {
    const { space } = await makeGitSpace('scan-hardening');
    const doc = await storage.createPage({ space, title: 'Overlap Meta', parentPath: '', kind: 'doc' });
    await storage.writeDocBody(doc.id, '# Overlap Meta\n\nv1\n');
    expect((await gitSync.performSync(space)).status).toBe('clean');
    const scanSpy = vi.spyOn(storage, 'scanMergedSpace');
    vi.spyOn(console, 'error').mockImplementation(() => undefined);

    // 1. Older scan A finishing metadata AFTER newer scan B failed indexPageMeta on the same page
    // must NOT erase B's staleMetaPages retry mark.
    const docEntry = await storage.requireEntry(doc.id);
    const baseRaw = await fs.readFile(docEntry.absPath, 'utf8');
    await fs.writeFile(docEntry.absPath, `${baseRaw}\nedit-A\n`);
    let releaseMetaA!: () => void;
    const gateMetaA = new Promise<void>((resolve) => { releaseMetaA = resolve; });
    let metaAInside!: () => void;
    const insideMetaA = new Promise<void>((resolve) => { metaAInside = resolve; });
    const realIndexPageMeta = pageIndex.indexPageMeta;
    const metaSpy = vi.spyOn(pageIndex, 'indexPageMeta').mockImplementationOnce(async (...args) => {
      metaAInside();
      await gateMetaA;
      return realIndexPageMeta(...args);
    });
    const scanA = storage.scanSpace(space);
    await insideMetaA;
    await fs.writeFile(docEntry.absPath, `${baseRaw}\nedit-B #newer-overlap-tag\n`);
    await query(`
      CREATE OR REPLACE FUNCTION fail_newer_overlap_tag_40p01() RETURNS trigger AS $$
      BEGIN
        IF NEW.tag = 'newer-overlap-tag' THEN
          RAISE EXCEPTION 'simulated newer meta deadlock' USING ERRCODE = '40P01';
        END IF;
        RETURN NEW;
      END;
      $$ LANGUAGE plpgsql;
    `);
    await query(`CREATE TRIGGER trg_fail_newer_overlap_tag BEFORE INSERT ON page_tags FOR EACH ROW EXECUTE FUNCTION fail_newer_overlap_tag_40p01()`);
    try {
      await storage.scanSpace(space);
    } finally {
      await query(`DROP TRIGGER IF EXISTS trg_fail_newer_overlap_tag ON page_tags`);
      await query(`DROP FUNCTION IF EXISTS fail_newer_overlap_tag_40p01()`);
      releaseMetaA();
    }
    await scanA;
    metaSpy.mockRestore();
    expect(storage.isSpaceFullyScanned(space)).toBe(false);
    expect((await query<{ tag: string }>('SELECT tag FROM page_tags WHERE page_id = $1 AND tag = $2', [doc.id, 'newer-overlap-tag'])).length).toBe(0);
    scanSpy.mockClear();
    expect((await gitSync.performSync(space)).status).toBe('clean');
    expect(scanSpy).toHaveBeenCalledOnce();
    expect((await query<{ tag: string }>('SELECT tag FROM page_tags WHERE page_id = $1 AND tag = $2', [doc.id, 'newer-overlap-tag'])).length).toBe(1);

    // 1b. Two successful overlapping scans: Scan A stores stats and pauses before indexPageMeta,
    // Scan B reads newer content, stores new stats, and finishes cleanly, then Scan A resumes and
    // overwrites B's tags and links with older ones. Neither scan failed, yet the next no-op sync
    // must re-read the page (despite matching file stats) and restore B's tags and links.
    const linkTarget = await storage.createPage({ space, title: 'Overlap Link Target', parentPath: '', kind: 'doc' });
    const linkTargetEntry = await storage.requireEntry(linkTarget.id);
    await storage.writeDocBody(linkTarget.id, '# Overlap Link Target\n\ntarget\n');
    await storage.scanSpace(space);
    expect(storage.isSpaceFullyScanned(space)).toBe(true);
    await fs.writeFile(docEntry.absPath, `${baseRaw}\nedit-A2 #stale-overlap-tag\n`);
    let releaseMetaA2!: () => void;
    const gateMetaA2 = new Promise<void>((resolve) => { releaseMetaA2 = resolve; });
    let metaA2Inside!: () => void;
    const insideMetaA2 = new Promise<void>((resolve) => { metaA2Inside = resolve; });
    const metaSpy2 = vi.spyOn(pageIndex, 'indexPageMeta').mockImplementationOnce(async (...args) => {
      metaA2Inside();
      await gateMetaA2;
      return realIndexPageMeta(...args);
    });
    const scanA2 = storage.scanSpace(space);
    await insideMetaA2;
    await fs.writeFile(docEntry.absPath, `${baseRaw}\nedit-B2 #fresh-overlap-tag [target](./${linkTargetEntry.relPath})\n`);
    try {
      // Scan B succeeds completely (stores newer stats, writes #fresh-overlap-tag + link).
      await storage.scanSpace(space);
    } finally {
      releaseMetaA2();
    }
    // Scan A resumes and overwrites B's metadata with #stale-overlap-tag (no link).
    await scanA2;
    metaSpy2.mockRestore();
    expect(storage.isSpaceFullyScanned(space)).toBe(false);
    expect((await query<{ tag: string }>('SELECT tag FROM page_tags WHERE page_id = $1 AND tag = $2', [doc.id, 'fresh-overlap-tag'])).length).toBe(0);
    expect((await query<{ target_page_id: string | null }>('SELECT target_page_id FROM page_links WHERE source_page_id = $1 AND target_page_id = $2', [doc.id, linkTarget.id])).length).toBe(0);
    scanSpy.mockClear();
    expect((await gitSync.performSync(space)).status).toBe('clean');
    expect(scanSpy).toHaveBeenCalledOnce();
    expect(storage.isSpaceFullyScanned(space)).toBe(true);
    expect((await query<{ tag: string }>('SELECT tag FROM page_tags WHERE page_id = $1 AND tag = $2', [doc.id, 'fresh-overlap-tag'])).length).toBe(1);
    expect((await query<{ target_page_id: string | null }>('SELECT target_page_id FROM page_links WHERE source_page_id = $1 AND target_page_id = $2', [doc.id, linkTarget.id])).length).toBe(1);

    // 1c. Concurrent rewriteCanvasFile during an active scan: Scan A pauses before indexCanvasMeta,
    // rewriteCanvasFile saves newer (mtime, size) + #concurrent-canvas-tag and notifies the mutation
    // observer, then Scan A resumes and overwrites tags with #pre-canvas-tag. Next no-op sync must
    // re-read the canvas (despite matching stats) and restore #concurrent-canvas-tag.
    const spaceRoot = storage.getSpaceDir(space);
    const overlapCanvasPath = path.join(spaceRoot, 'overlap-write.canvas');
    await fs.writeFile(overlapCanvasPath, JSON.stringify({ nodes: [{ id: 'n1', type: 'text', text: 'v0', x: 0, y: 0, width: 100, height: 60 }], edges: [] }));
    await storage.scanSpace(space);
    const overlapCanvasId = (await storage.getEntryIdByExactPath(space, 'overlap-write.canvas'))!;
    expect(storage.isSpaceFullyScanned(space)).toBe(true);
    await fs.writeFile(overlapCanvasPath, JSON.stringify({ nodes: [{ id: 'n1', type: 'text', text: 'v1 #pre-canvas-tag', x: 0, y: 0, width: 100, height: 60 }], edges: [] }));
    let releaseCanvasA!: () => void;
    const gateCanvasA = new Promise<void>((resolve) => { releaseCanvasA = resolve; });
    let canvasAInside!: () => void;
    const insideCanvasA = new Promise<void>((resolve) => { canvasAInside = resolve; });
    const realIndexCanvasMeta = pageIndex.indexCanvasMeta;
    const canvasSpy = vi.spyOn(pageIndex, 'indexCanvasMeta').mockImplementationOnce(async (...args) => {
      canvasAInside();
      await gateCanvasA;
      return realIndexCanvasMeta(...args);
    });
    const scanCanvasA = storage.scanSpace(space);
    await insideCanvasA;
    try {
      await storage.rewriteCanvasFile(overlapCanvasId, (raw) => raw.replace('v1 #pre-canvas-tag', 'v2 #concurrent-canvas-tag'));
    } finally {
      releaseCanvasA();
    }
    await scanCanvasA;
    canvasSpy.mockRestore();
    expect(storage.isSpaceFullyScanned(space)).toBe(false);
    expect((await query<{ tag: string }>('SELECT tag FROM page_tags WHERE page_id = $1 AND tag = $2', [overlapCanvasId, 'concurrent-canvas-tag'])).length).toBe(0);
    scanSpy.mockClear();
    expect((await gitSync.performSync(space)).status).toBe('clean');
    expect(scanSpy).toHaveBeenCalledOnce();
    expect(storage.isSpaceFullyScanned(space)).toBe(true);
    expect((await query<{ tag: string }>('SELECT tag FROM page_tags WHERE page_id = $1 AND tag = $2', [overlapCanvasId, 'concurrent-canvas-tag'])).length).toBe(1);

    // 1d. Overlapping scoped scans (scanPaths A + scanPaths B on the same page): Scan A pauses
    // before indexPagesMeta, Scan B writes newer stats + #scoped-fresh-tag, then Scan A resumes
    // and overwrites tags with #scoped-stale-tag. Next no-op sync must restore #scoped-fresh-tag.
    await fs.writeFile(docEntry.absPath, `${baseRaw}\nscoped-A #scoped-stale-tag\n`);
    let releaseScopedA!: () => void;
    const gateScopedA = new Promise<void>((resolve) => { releaseScopedA = resolve; });
    let scopedAInside!: () => void;
    const insideScopedA = new Promise<void>((resolve) => { scopedAInside = resolve; });
    const realIndexPagesMeta = pageIndex.indexPagesMeta;
    const scopedMetaSpy = vi.spyOn(pageIndex, 'indexPagesMeta').mockImplementationOnce(async (...args) => {
      scopedAInside();
      await gateScopedA;
      return realIndexPagesMeta(...args);
    });
    const scopedA = storage.scanPaths(space, { files: [docEntry.relPath] });
    await insideScopedA;
    await fs.writeFile(docEntry.absPath, `${baseRaw}\nscoped-B #scoped-fresh-tag\n`);
    try {
      await storage.scanPaths(space, { files: [docEntry.relPath] });
    } finally {
      releaseScopedA();
    }
    await scopedA;
    scopedMetaSpy.mockRestore();
    expect(storage.isSpaceFullyScanned(space)).toBe(false);
    expect((await query<{ tag: string }>('SELECT tag FROM page_tags WHERE page_id = $1 AND tag = $2', [doc.id, 'scoped-fresh-tag'])).length).toBe(0);
    scanSpy.mockClear();
    expect((await gitSync.performSync(space)).status).toBe('clean');
    expect(scanSpy).toHaveBeenCalledOnce();
    expect(storage.isSpaceFullyScanned(space)).toBe(true);
    expect((await query<{ tag: string }>('SELECT tag FROM page_tags WHERE page_id = $1 AND tag = $2', [doc.id, 'scoped-fresh-tag'])).length).toBe(1);

    // 1e. Overlapping phase-2 resolveLinks: Scan A pauses at resolveLinks, Scan B indexes a new
    // asset file and resolves an existing waiter's link, then Scan A finishes with stale
    // resolution. Using an asset target ensures Scan B does not mark a target page stale, so only
    // staleLinksSpaces can force a full re-resolve on the next no-op sync.
    const waiter = await storage.createPage({ space, title: 'Link Waiter', parentPath: '', kind: 'doc' });
    await storage.writeDocBody(waiter.id, '# Link Waiter\n\nSee ![future](./assets/future-target.png).\n');
    const unrelated = await storage.createPage({ space, title: 'Unrelated Trigger', parentPath: '', kind: 'doc' });
    const unrelatedEntry = await storage.requireEntry(unrelated.id);
    await storage.scanSpace(space);
    expect(storage.isSpaceFullyScanned(space)).toBe(true);
    await fs.writeFile(unrelatedEntry.absPath, `${await fs.readFile(unrelatedEntry.absPath, 'utf8')}\nbump\n`);
    let releaseResolveA!: () => void;
    const gateResolveA = new Promise<void>((resolve) => { releaseResolveA = resolve; });
    let resolveAInside!: () => void;
    const insideResolveA = new Promise<void>((resolve) => { resolveAInside = resolve; });
    const realResolveLinks = pageIndex.resolveLinks;
    const resolveSpy = vi.spyOn(pageIndex, 'resolveLinks').mockImplementationOnce(async (...args) => {
      resolveAInside();
      await gateResolveA;
      // Simulate Scan A writing stale unresolved state after Scan B already resolved the asset link.
      await query(`UPDATE page_links SET kind = 'unresolved', target_page_id = NULL WHERE source_page_id = $1`, [waiter.id]);
      return realResolveLinks(...args);
    });
    const scanResolveA = storage.scanSpace(space);
    await insideResolveA;
    await fs.mkdir(path.join(spaceRoot, 'assets'), { recursive: true });
    await fs.writeFile(path.join(spaceRoot, 'assets', 'future-target.png'), Buffer.from('png'));
    try {
      await storage.scanSpace(space);
    } finally {
      // resolveScope for Scan A only covers unrelated.md, so realResolveLinks leaves waiter unresolved.
      releaseResolveA();
    }
    await scanResolveA;
    resolveSpy.mockRestore();
    expect(storage.isSpaceFullyScanned(space)).toBe(false);
    expect((await query<{ kind: string }>('SELECT kind FROM page_links WHERE source_page_id = $1', [waiter.id]))[0]?.kind).toBe('unresolved');
    scanSpy.mockClear();
    expect((await gitSync.performSync(space)).status).toBe('clean');
    expect(scanSpy).toHaveBeenCalledOnce();
    expect(storage.isSpaceFullyScanned(space)).toBe(true);
    expect((await query<{ kind: string }>('SELECT kind FROM page_links WHERE source_page_id = $1', [waiter.id]))[0]?.kind).toBe('asset');

    // 1f. Scan throws after upsertPagesIndexRow (new stats persisted) before indexPageMeta:
    // scanSpaceImpl's catch must mark the upserted page stale so the next no-op sync re-reads it.
    await fs.writeFile(docEntry.absPath, `${baseRaw}\naborted-scan #aborted-scan-tag\n`);
    const abortSyncSpy = vi.spyOn(spaceFiles, 'syncScannedFiles').mockRejectedValueOnce(
      Object.assign(new Error('simulated connection drop'), { code: '08006' }),
    );
    await expect(storage.scanSpace(space)).rejects.toThrow(/simulated connection drop/);
    abortSyncSpy.mockRestore();
    expect(storage.isSpaceFullyScanned(space)).toBe(false);
    expect((await query<{ tag: string }>('SELECT tag FROM page_tags WHERE page_id = $1 AND tag = $2', [doc.id, 'aborted-scan-tag'])).length).toBe(0);
    scanSpy.mockClear();
    expect((await gitSync.performSync(space)).status).toBe('clean');
    expect(scanSpy).toHaveBeenCalledOnce();
    expect(storage.isSpaceFullyScanned(space)).toBe(true);
    expect((await query<{ tag: string }>('SELECT tag FROM page_tags WHERE page_id = $1 AND tag = $2', [doc.id, 'aborted-scan-tag'])).length).toBe(1);

    // 2. replaceRepoDir swap during an active full scan invalidates the scan's generation.
    let releaseSwapScan!: () => void;
    const gateSwapScan = new Promise<void>((resolve) => { releaseSwapScan = resolve; });
    let swapScanInside!: () => void;
    const insideSwapScan = new Promise<void>((resolve) => { swapScanInside = resolve; });
    const realSyncFiles = spaceFiles.syncScannedFiles;
    vi.spyOn(spaceFiles, 'syncScannedFiles').mockImplementationOnce(async (...args) => {
      swapScanInside();
      await gateSwapScan;
      return realSyncFiles(...args);
    });
    const swapScan = storage.scanSpace(space);
    await insideSwapScan;
    try {
      const stagingDir = path.join(spaceRoot, '.staging-swap-test');
      const targetDir = path.join(spaceRoot, 'swapped-dir');
      const backupDir = path.join(spaceRoot, '.swapped-dir.1.bak.tmp');
      await fs.mkdir(stagingDir, { recursive: true });
      await fs.writeFile(path.join(stagingDir, 'hello.txt'), 'swapped\n');
      await lateWrite.replaceRepoDir(stagingDir, targetDir, backupDir);
    } finally {
      releaseSwapScan();
    }
    await swapScan;
    expect(storage.isSpaceFullyScanned(space)).toBe(false);
    scanSpy.mockClear();
    expect((await gitSync.performSync(space)).status).toBe('clean');
    expect(scanSpy).toHaveBeenCalledOnce();

    // 3. Non-ENOENT filesystem read errors on sidecars, pages, files, and artifact bundles
    // set scanIncomplete so the next no-op sync rescans and restores them.
    const board = await storage.createPage({ space, title: 'Chmod Board', parentPath: '', kind: 'board' });
    const boardEntry = await storage.requireEntry(board.id);
    const sidecarRel = await propsSidecar.putSidecarText(spaceRoot, boardEntry.relPath, 'owner: bob\n');
    const sidecarAbs = path.join(spaceRoot, ...sidecarRel.split('/'));
    const folioDirAbs = path.join(spaceRoot, '.folio');
    const subDirAbs = path.join(spaceRoot, 'perm-sub');
    const subDocRel = 'perm-sub/note.md';
    const subFileRel = 'perm-sub/blob.txt';
    const subArtRel = 'perm-sub/demo.artifact';
    const subArtAbs = path.join(spaceRoot, subArtRel);
    await fs.mkdir(subArtAbs, { recursive: true });
    await fs.writeFile(path.join(spaceRoot, subDocRel), '# Sub Note\n\nhello\n');
    await fs.writeFile(path.join(spaceRoot, subFileRel), 'blob\n');
    await fs.writeFile(path.join(subArtAbs, 'artifact.yaml'), 'title: Demo Artifact\n');
    await fs.writeFile(path.join(subArtAbs, 'index.html'), '<h1>Demo</h1>\n');
    await storage.scanSpace(space);
    expect(storage.isSpaceFullyScanned(space)).toBe(true);
    expect(await storage.getEntryIdByExactPath(space, subDocRel)).toBeTruthy();
    expect(await storage.getEntryIdByExactPath(space, subArtRel)).toBeTruthy();

    // 3a. Unreadable sidecar file.
    await fs.chmod(sidecarAbs, 0o000);
    try {
      await storage.scanSpace(space);
      expect(storage.isSpaceFullyScanned(space)).toBe(false);
    } finally {
      await fs.chmod(sidecarAbs, 0o644);
    }
    scanSpy.mockClear();
    expect((await gitSync.performSync(space)).status).toBe('clean');
    expect(scanSpy).toHaveBeenCalledOnce();
    const restoredBoardProps = await query<{ frontmatter: Record<string, unknown> | null }>('SELECT frontmatter FROM pages_index WHERE id = $1', [board.id]);
    expect(restoredBoardProps[0]?.frontmatter).toEqual({ owner: 'bob' });

    // 3b. Unreadable .folio dir during a full scan (readdir/dirsAreSafe EACCES).
    await fs.chmod(folioDirAbs, 0o000);
    try {
      await storage.scanSpace(space);
      expect(storage.isSpaceFullyScanned(space)).toBe(false);
    } finally {
      await fs.chmod(folioDirAbs, 0o755);
    }
    scanSpy.mockClear();
    expect((await gitSync.performSync(space)).status).toBe('clean');
    expect(scanSpy).toHaveBeenCalledOnce();

    // 3c. Non-searchable folder (0444): readdir succeeds, stat/lstat on doc and file fail with EACCES.
    await fs.chmod(subDirAbs, 0o444);
    try {
      await storage.scanSpace(space);
      expect(storage.isSpaceFullyScanned(space)).toBe(false);
    } finally {
      await fs.chmod(subDirAbs, 0o755);
    }
    scanSpy.mockClear();
    expect((await gitSync.performSync(space)).status).toBe('clean');
    expect(scanSpy).toHaveBeenCalledOnce();
    expect(await storage.getEntryIdByExactPath(space, subDocRel)).toBeTruthy();
    expect(await storage.getEntryIdByExactPath(space, subArtRel)).toBeTruthy();
    expect((await query<{ path: string }>('SELECT path FROM space_files WHERE space_slug = $1 AND path = $2', [space, subFileRel])).length).toBe(1);

    // 3d. Unreadable artifact bundle directory (listBundleFiles EACCES).
    await fs.chmod(subArtAbs, 0o000);
    try {
      await storage.scanSpace(space);
      expect(storage.isSpaceFullyScanned(space)).toBe(false);
    } finally {
      await fs.chmod(subArtAbs, 0o755);
    }
    scanSpy.mockClear();
    expect((await gitSync.performSync(space)).status).toBe('clean');
    expect(scanSpy).toHaveBeenCalledOnce();
    expect((await storage.requireEntry((await storage.getEntryIdByExactPath(space, subArtRel))!)).title).toBe('Demo Artifact');

    // 3e. Scoped scan of a nested board while .folio is unreadable (0000):
    // readSidecarText -> dirsAreSafe must report the read error so the space does not stay clean.
    const nestedBoard = await storage.createPage({ space, title: 'Nested Board', parentPath: 'nested', kind: 'board' });
    const nestedBoardEntry = await storage.requireEntry(nestedBoard.id);
    await propsSidecar.putSidecarText(spaceRoot, nestedBoardEntry.relPath, 'owner: carol\n');
    await storage.scanSpace(space);
    expect(storage.isSpaceFullyScanned(space)).toBe(true);
    // Touch the board file so scanPaths re-reads it and calls sidecarTextOf -> readSidecarText.
    const nbRaw = await fs.readFile(nestedBoardEntry.absPath, 'utf8');
    await fs.writeFile(nestedBoardEntry.absPath, `${nbRaw}\n`);
    await fs.chmod(folioDirAbs, 0o000);
    try {
      await storage.scanPaths(space, { files: [nestedBoardEntry.relPath] });
      expect(storage.isSpaceFullyScanned(space)).toBe(false);
    } finally {
      await fs.chmod(folioDirAbs, 0o755);
    }
    scanSpy.mockClear();
    expect((await gitSync.performSync(space)).status).toBe('clean');
    expect(scanSpy).toHaveBeenCalledOnce();
    const nestedProps = await query<{ frontmatter: Record<string, unknown> | null }>('SELECT frontmatter FROM pages_index WHERE id = $1', [nestedBoard.id]);
    expect(nestedProps[0]?.frontmatter).toEqual({ owner: 'carol' });

    // 3f. Artifact-only non-searchable folder (0444): isolates visitArtifactDir lstat EACCES.
    const artOnlyDir = path.join(spaceRoot, 'art-only-perm');
    const artOnlyBundle = path.join(artOnlyDir, 'solo.artifact');
    await fs.mkdir(artOnlyBundle, { recursive: true });
    await fs.writeFile(path.join(artOnlyBundle, 'artifact.yaml'), 'title: Solo Artifact\n');
    await storage.scanSpace(space);
    expect(storage.isSpaceFullyScanned(space)).toBe(true);
    await fs.chmod(artOnlyDir, 0o444);
    try {
      await storage.scanSpace(space);
      expect(storage.isSpaceFullyScanned(space)).toBe(false);
    } finally {
      await fs.chmod(artOnlyDir, 0o755);
    }
    scanSpy.mockClear();
    expect((await gitSync.performSync(space)).status).toBe('clean');
    expect(scanSpy).toHaveBeenCalledOnce();
    expect(await storage.getEntryIdByExactPath(space, 'art-only-perm/solo.artifact')).toBeTruthy();

    // 3g. Unreadable markdown file content (chmod 0000 on the file itself): stat succeeds,
    // indexDocFile swallows readFile EACCES and returns null. Space must stay dirty so next
    // no-op sync recovers the edited tag once permissions return.
    const unreadableDoc = await storage.createPage({ space, title: 'Unreadable Content', parentPath: '', kind: 'doc' });
    const unreadableEntry = await storage.requireEntry(unreadableDoc.id);
    await storage.scanSpace(space);
    expect(storage.isSpaceFullyScanned(space)).toBe(true);
    await fs.writeFile(unreadableEntry.absPath, `${await fs.readFile(unreadableEntry.absPath, 'utf8')}\n#unreadable-doc-tag\n`);
    await fs.chmod(unreadableEntry.absPath, 0o000);
    try {
      await storage.scanSpace(space);
      expect(storage.isSpaceFullyScanned(space)).toBe(false);
    } finally {
      await fs.chmod(unreadableEntry.absPath, 0o644);
    }
    scanSpy.mockClear();
    expect((await gitSync.performSync(space)).status).toBe('clean');
    expect(scanSpy).toHaveBeenCalledOnce();
    expect(storage.isSpaceFullyScanned(space)).toBe(true);
    expect((await query<{ tag: string }>('SELECT tag FROM page_tags WHERE page_id = $1 AND tag = $2', [unreadableDoc.id, 'unreadable-doc-tag'])).length).toBe(1);

    // 3h. Unreadable canvas file (chmod 0000 on the .canvas file): stat succeeds,
    // readCanvasDocument hits EACCES so indexCanvasFile marks contentUnread (keeping the row/id
    // with file_mtime = null and setting scanIncomplete) until permissions return.
    const permCanvasPath = path.join(spaceRoot, 'perm-read.canvas');
    await fs.writeFile(permCanvasPath, JSON.stringify({ nodes: [{ id: 'n1', type: 'text', text: 'v1 #perm-canvas-v1', x: 0, y: 0, width: 100, height: 60 }], edges: [] }));
    await storage.scanSpace(space);
    const permCanvasId = (await storage.getEntryIdByExactPath(space, 'perm-read.canvas'))!;
    expect(storage.isSpaceFullyScanned(space)).toBe(true);
    await fs.writeFile(permCanvasPath, JSON.stringify({ nodes: [{ id: 'n1', type: 'text', text: 'v2 #perm-canvas-v2', x: 0, y: 0, width: 100, height: 60 }], edges: [] }));
    await fs.chmod(permCanvasPath, 0o000);
    try {
      await storage.scanSpace(space);
      expect(storage.isSpaceFullyScanned(space)).toBe(false);
    } finally {
      await fs.chmod(permCanvasPath, 0o644);
    }
    scanSpy.mockClear();
    expect((await gitSync.performSync(space)).status).toBe('clean');
    expect(scanSpy).toHaveBeenCalledOnce();
    expect(storage.isSpaceFullyScanned(space)).toBe(true);
    expect((await query<{ tag: string }>('SELECT tag FROM page_tags WHERE page_id = $1 AND tag = $2', [permCanvasId, 'perm-canvas-v2'])).length).toBe(1);

    // 3i. Unreadable artifact entry HTML (chmod 0000 on index.html inside bundle):
    // bundleSearchText hits EACCES so indexArtifactDir marks contentUnread (keeping the row/id
    // with file_mtime = null and setting scanIncomplete), and the next no-op sync recovers the entry text.
    const entryArtAbs = path.join(spaceRoot, 'entry-perm.artifact');
    const entryHtmlAbs = path.join(entryArtAbs, 'index.html');
    await fs.mkdir(entryArtAbs, { recursive: true });
    await fs.writeFile(path.join(entryArtAbs, 'artifact.yaml'), 'title: Entry Perm Artifact\nentry: index.html\n');
    await fs.writeFile(entryHtmlAbs, '<h1>Initial Entry</h1>\n');
    await storage.scanSpace(space);
    const entryArtId = (await storage.getEntryIdByExactPath(space, 'entry-perm.artifact'))!;
    expect(storage.isSpaceFullyScanned(space)).toBe(true);
    await fs.writeFile(entryHtmlAbs, '<h1>Recovered Artifact Search Token</h1>\n');
    await fs.chmod(entryHtmlAbs, 0o000);
    try {
      await storage.scanSpace(space);
      expect(storage.isSpaceFullyScanned(space)).toBe(false);
    } finally {
      await fs.chmod(entryHtmlAbs, 0o644);
    }
    scanSpy.mockClear();
    expect((await gitSync.performSync(space)).status).toBe('clean');
    expect(scanSpy).toHaveBeenCalledOnce();
    expect(storage.isSpaceFullyScanned(space)).toBe(true);
    expect((await query<{ plain_text: string | null }>('SELECT plain_text FROM pages_index WHERE id = $1', [entryArtId]))[0]?.plain_text).toContain('Recovered Artifact Search Token');

    // 3j. Restricted canvas and restricted artifact (with child page) moved on disk and made
    // unreadable: the scan must keep their page ids (and page_access restrictions) intact
    // both while unreadable and after permissions return, never exposing the page or its child.
    const adminUser = await authStore.createUser({ email: `admin-restr-${Date.now()}@example.test`, name: 'Admin', isAdmin: true });
    const viewerUser = await authStore.createUser({ email: `viewer-restr-${Date.now()}@example.test`, name: 'Viewer', isAdmin: false });
    await authStore.setMembership(space, adminUser.id, 'admin');
    await authStore.setMembership(space, viewerUser.id, 'viewer');
    const secCanvasOld = path.join(spaceRoot, 'sec-canvas-old.canvas');
    const secCanvasNew = path.join(spaceRoot, 'sec-canvas-new.canvas');
    await fs.writeFile(secCanvasOld, JSON.stringify({ nodes: [{ id: 'n1', type: 'text', text: 'secret #sec-canvas', x: 0, y: 0, width: 100, height: 60 }], edges: [] }));
    const secArtOld = path.join(spaceRoot, 'sec-art-old.artifact');
    const secArtNew = path.join(spaceRoot, 'sec-art-new.artifact');
    await fs.mkdir(secArtOld, { recursive: true });
    await fs.writeFile(path.join(secArtOld, 'artifact.yaml'), 'title: Secret Artifact\nentry: index.html\n');
    await fs.writeFile(path.join(secArtOld, 'index.html'), '<h1>Top Secret</h1>\n');
    const secArtSoloOld = path.join(spaceRoot, 'sec-art-solo-old.artifact');
    const secArtSoloNew = path.join(spaceRoot, 'sec-art-solo-new.artifact');
    await fs.mkdir(secArtSoloOld, { recursive: true });
    await fs.writeFile(path.join(secArtSoloOld, 'artifact.yaml'), 'title: Secret Solo Artifact\nentry: index.html\n');
    await fs.writeFile(path.join(secArtSoloOld, 'index.html'), '<h1>Solo Top Secret</h1>\n');
    const secArtChildOld = path.join(spaceRoot, 'sec-art-old', 'child.md');
    const secArtChildNew = path.join(spaceRoot, 'sec-art-new', 'child.md');
    await fs.mkdir(path.dirname(secArtChildOld), { recursive: true });
    await fs.writeFile(secArtChildOld, '# Secret Child\n\nprivate\n');
    await storage.scanSpace(space);
    const secCanvasId = (await storage.getEntryIdByExactPath(space, 'sec-canvas-old.canvas'))!;
    const secArtId = (await storage.getEntryIdByExactPath(space, 'sec-art-old.artifact'))!;
    const secArtSoloId = (await storage.getEntryIdByExactPath(space, 'sec-art-solo-old.artifact'))!;
    const secChildId = (await storage.getEntryIdByExactPath(space, 'sec-art-old/child.md'))!;
    await pageAccess.setAccess(adminUser, await storage.requireEntry(secCanvasId), 'restricted', [{ userId: adminUser.id, role: 'editor' }]);
    await pageAccess.setAccess(adminUser, await storage.requireEntry(secArtId), 'restricted', [{ userId: adminUser.id, role: 'editor' }]);
    await pageAccess.setAccess(adminUser, await storage.requireEntry(secArtSoloId), 'restricted', [{ userId: adminUser.id, role: 'editor' }]);
    await fs.rename(secCanvasOld, secCanvasNew);
    await fs.rename(secArtOld, secArtNew);
    await fs.rename(secArtSoloOld, secArtSoloNew);
    await fs.rename(path.dirname(secArtChildOld), path.dirname(secArtChildNew));
    await fs.chmod(secCanvasNew, 0o000);
    await fs.chmod(path.join(secArtNew, 'index.html'), 0o000);
    await fs.chmod(path.join(secArtSoloNew, 'index.html'), 0o000);
    try {
      await storage.scanSpace(space);
      expect(storage.isSpaceFullyScanned(space)).toBe(false);
      // Unreadable canvas/artifact rows store file_mtime = NULL (never epoch 0) so Bases fall back to updated_at.
      const unreadMtimes = await query<{ file_mtime: Date | null }>('SELECT file_mtime FROM pages_index WHERE id = ANY($1::text[])', [[secCanvasId, secArtId, secArtSoloId]]);
      expect(unreadMtimes.length).toBe(3);
      for (const row of unreadMtimes) expect(row.file_mtime).toBeNull();
      const readableWhileUnread = await pageAccess.readablePageIds(viewerUser.id, space, false);
      expect(readableWhileUnread.has(secCanvasId)).toBe(false);
      expect(readableWhileUnread.has(secArtId)).toBe(false);
      expect(readableWhileUnread.has(secArtSoloId)).toBe(false);
      expect(readableWhileUnread.has(secChildId)).toBe(false);
    } finally {
      await fs.chmod(secCanvasNew, 0o644);
      await fs.chmod(path.join(secArtNew, 'index.html'), 0o644);
      await fs.chmod(path.join(secArtSoloNew, 'index.html'), 0o644);
    }
    scanSpy.mockClear();
    expect((await gitSync.performSync(space)).status).toBe('clean');
    expect(scanSpy).toHaveBeenCalledOnce();
    expect(storage.isSpaceFullyScanned(space)).toBe(true);
    expect(await storage.getEntryIdByExactPath(space, 'sec-canvas-new.canvas')).toBe(secCanvasId);
    expect(await storage.getEntryIdByExactPath(space, 'sec-art-new.artifact')).toBe(secArtId);
    expect(await storage.getEntryIdByExactPath(space, 'sec-art-solo-new.artifact')).toBe(secArtSoloId);
    const readableAfterRecover = await pageAccess.readablePageIds(viewerUser.id, space, false);
    expect(readableAfterRecover.has(secCanvasId)).toBe(false);
    expect(readableAfterRecover.has(secArtId)).toBe(false);
    expect(readableAfterRecover.has(secArtSoloId)).toBe(false);
    expect(readableAfterRecover.has(secChildId)).toBe(false);

    // 3k. Permanent invalid artifact entry (overlong name -> ENAMETOOLONG) is treated as absent,
    // not a transient read error: artifact indexes by title and leaves the space clean.
    const invalidEntryArtAbs = path.join(spaceRoot, 'invalid-entry.artifact');
    await fs.mkdir(invalidEntryArtAbs, { recursive: true });
    await fs.writeFile(path.join(invalidEntryArtAbs, 'artifact.yaml'), `title: Invalid Entry Artifact\nentry: ${'a'.repeat(300)}.html\n`);
    await storage.scanSpace(space);
    expect(storage.isSpaceFullyScanned(space)).toBe(true);
    expect(await storage.getEntryIdByExactPath(space, 'invalid-entry.artifact')).toBeTruthy();

    // 4. rewriteCanvasFile failing indexCanvasMeta marks the canvas stale via markPageMetaStale
    // so next no-op sync re-reads it even though (file_mtime, file_size) already match.
    const canvasPath = path.join(spaceRoot, 'map.canvas');
    await fs.writeFile(canvasPath, JSON.stringify({ nodes: [{ id: 'n1', type: 'text', text: 'initial', x: 0, y: 0, width: 100, height: 60 }], edges: [] }));
    await storage.scanSpace(space);
    const canvasId = await storage.getEntryIdByExactPath(space, 'map.canvas');
    expect(canvasId).toBeTruthy();
    expect(storage.isSpaceFullyScanned(space)).toBe(true);
    const canvasMetaSpy = vi.spyOn(pageIndex, 'indexCanvasMeta').mockRejectedValueOnce(new Error('simulated canvas meta failure'));
    try {
      await expect(
        storage.rewriteCanvasFile(canvasId!, (raw) => raw.replace('initial', 'updated #canvas-retry-tag')),
      ).rejects.toThrow(/simulated canvas meta failure/);
    } finally {
      canvasMetaSpy.mockRestore();
    }
    expect(storage.isSpaceFullyScanned(space)).toBe(false);
    expect((await query<{ tag: string }>('SELECT tag FROM page_tags WHERE page_id = $1 AND tag = $2', [canvasId!, 'canvas-retry-tag'])).length).toBe(0);
    scanSpy.mockClear();
    expect((await gitSync.performSync(space)).status).toBe('clean');
    expect(scanSpy).toHaveBeenCalledOnce();
    expect((await query<{ tag: string }>('SELECT tag FROM page_tags WHERE page_id = $1 AND tag = $2', [canvasId!, 'canvas-retry-tag'])).length).toBe(1);

    // 5. Failed restoring.completeRestore during a scan sets scanIncomplete so next sync retries.
    const restoringForScanSpy = vi.spyOn(restoring, 'restoringForScan').mockResolvedValueOnce({
      claims: [],
      byId: new Map(),
      byPath: new Map(),
      arrived: ['restore-retry-id'],
    });
    const completeRestoreSpy = vi.spyOn(restoring, 'completeRestore').mockRejectedValueOnce(new Error('simulated trash cleanup failure'));
    try {
      await storage.scanSpace(space);
      expect(storage.isSpaceFullyScanned(space)).toBe(false);
    } finally {
      restoringForScanSpy.mockRestore();
      completeRestoreSpy.mockRestore();
    }
    scanSpy.mockClear();
    expect((await gitSync.performSync(space)).status).toBe('clean');
    expect(scanSpy).toHaveBeenCalledOnce();

    // 6a. syncScannedFiles fails after partially inserting a file into space_files:
    // the next scan sees the file already recorded (added: []), yet staleLinksSpaces must
    // force resolveLinks so links targeting that file resolve on the next no-op sync.
    const partialLinker = await storage.createPage({ space, title: 'Partial Sync Linker', parentPath: '', kind: 'doc' });
    await storage.writeDocBody(partialLinker.id, '# Partial Sync Linker\n\n![pic](./assets/partial-sync.png)\n');
    await storage.scanSpace(space);
    expect(storage.isSpaceFullyScanned(space)).toBe(true);
    expect((await query<{ kind: string }>('SELECT kind FROM page_links WHERE source_page_id = $1', [partialLinker.id]))[0]?.kind).toBe('unresolved');
    await fs.mkdir(path.join(spaceRoot, 'assets'), { recursive: true });
    await fs.writeFile(path.join(spaceRoot, 'assets', 'partial-sync.png'), Buffer.from('png'));
    const partialSyncSpy = vi.spyOn(spaceFiles, 'syncScannedFiles').mockImplementationOnce(async (...args) => {
      await realSyncFiles(...args);
      throw Object.assign(new Error('simulated post-insert files failure'), { code: '08006' });
    });
    try {
      await expect(storage.scanSpace(space)).rejects.toThrow(/simulated post-insert files failure/);
      expect(storage.isSpaceFullyScanned(space)).toBe(false);
    } finally {
      partialSyncSpy.mockRestore();
    }
    expect((await query<{ kind: string }>('SELECT kind FROM page_links WHERE source_page_id = $1', [partialLinker.id]))[0]?.kind).toBe('unresolved');
    scanSpy.mockClear();
    expect((await gitSync.performSync(space)).status).toBe('clean');
    expect(scanSpy).toHaveBeenCalledOnce();
    expect(storage.isSpaceFullyScanned(space)).toBe(true);
    expect((await query<{ kind: string }>('SELECT kind FROM page_links WHERE source_page_id = $1', [partialLinker.id]))[0]?.kind).toBe('asset');

    // 6b. saveAssetIntoRepo when spaceFiles.recordFile inserts into space_files then fails
    // inside resolveLinks: writeRepoAsset must mark staleLinksSpaces so the next no-op sync
    // resolves links to the uploaded asset even though space_files already contains it.
    const uploadLinker = await storage.createPage({ space, title: 'Upload Linker', parentPath: '', kind: 'doc' });
    await storage.writeDocBody(uploadLinker.id, '# Upload Linker\n\n![pic](./assets/upload-resolve-fail.png)\n');
    await storage.scanSpace(space);
    expect(storage.isSpaceFullyScanned(space)).toBe(true);
    expect((await query<{ kind: string }>('SELECT kind FROM page_links WHERE source_page_id = $1', [uploadLinker.id]))[0]?.kind).toBe('unresolved');
    const uploadResolveSpy = vi.spyOn(pageIndex, 'resolveLinks').mockRejectedValueOnce(new Error('simulated upload resolveLinks failure'));
    try {
      await storage.saveAssetIntoRepo(space, 'upload-resolve-fail.png', Buffer.from('png'));
    } finally {
      uploadResolveSpy.mockRestore();
    }
    expect(storage.isSpaceFullyScanned(space)).toBe(false);
    expect((await query<{ kind: string }>('SELECT kind FROM page_links WHERE source_page_id = $1', [uploadLinker.id]))[0]?.kind).toBe('unresolved');
    scanSpy.mockClear();
    expect((await gitSync.performSync(space)).status).toBe('clean');
    expect(scanSpy).toHaveBeenCalledOnce();
    expect(storage.isSpaceFullyScanned(space)).toBe(true);
    expect((await query<{ kind: string }>('SELECT kind FROM page_links WHERE source_page_id = $1', [uploadLinker.id]))[0]?.kind).toBe('asset');

    // 6c. spaceFiles.recordFile hits a filesystem lstat error (EACCES on non-searchable parent):
    // recordFile must return false instead of silently reporting success.
    const permAssetDir = path.join(spaceRoot, 'assets', 'lstat-perm');
    const permAssetAbs = path.join(permAssetDir, 'blocked.png');
    await fs.mkdir(permAssetDir, { recursive: true });
    await fs.writeFile(permAssetAbs, Buffer.from('png'));
    await fs.chmod(permAssetDir, 0o000);
    try {
      expect(await spaceFiles.recordFile(space, 'assets/lstat-perm/blocked.png', permAssetAbs)).toBe(false);
    } finally {
      await fs.chmod(permAssetDir, 0o755);
    }
    expect(await spaceFiles.recordFile(space, 'assets/lstat-perm/blocked.png', permAssetAbs)).toBe(true);
    expect((await query<{ path: string }>('SELECT path FROM space_files WHERE space_slug = $1 AND path = $2', [space, 'assets/lstat-perm/blocked.png'])).length).toBe(1);

    // 6d. copyPage interrupted after writing the destination file (e.g. copySidecar fails) before
    // scanPathsOrAll: copyPageInternal must mark toSpace dirty so the next no-op sync scans and
    // indexes the written copy instead of leaving it unindexed under the fast path.
    const copySrc = await storage.createPage({ space, title: 'Copy Fail Board', parentPath: '', kind: 'board' });
    await storage.scanSpace(space);
    expect(storage.isSpaceFullyScanned(space)).toBe(true);
    const copySidecarSpy = vi.spyOn(propsSidecar, 'copySidecar').mockRejectedValueOnce(new Error('simulated copySidecar failure'));
    try {
      await expect(storage.copyPage(copySrc.id, space, '')).rejects.toThrow(/simulated copySidecar failure/);
    } finally {
      copySidecarSpy.mockRestore();
    }
    expect(storage.isSpaceFullyScanned(space)).toBe(false);
    const copiedOnDisk = (await fs.readdir(spaceRoot)).find((f) => f.startsWith('copy-fail-board-') && f.endsWith('.excalidraw.svg'));
    expect(copiedOnDisk).toBeTruthy();
    expect(await storage.getEntryIdByExactPath(space, copiedOnDisk!)).toBeUndefined();
    scanSpy.mockClear();
    expect((await gitSync.performSync(space)).status).toBe('clean');
    expect(scanSpy).toHaveBeenCalledOnce();
    expect(storage.isSpaceFullyScanned(space)).toBe(true);
    expect(await storage.getEntryIdByExactPath(space, copiedOnDisk!)).toBeTruthy();

    // 6e. Confluence writeImport interrupted after writing the first page file (before storage.scanSpace):
    // locking the target folder after the first file fails the second file write with EACCES.
    // writeImport must mark the space dirty so the next no-op sync indexes the first imported page.
    const prevPrivateHosts = process.env.FOLIO_CONFLUENCE_PRIVATE_HOSTS;
    process.env.FOLIO_CONFLUENCE_PRIVATE_HOSTS = '127.0.0.1';
    const mockConfluence = http.createServer((req, res) => {
      const url = new URL(req.url ?? '/', 'http://internal');
      res.setHeader('Content-Type', 'application/json');
      if (url.pathname === '/wiki/rest/api/content/501/child/page') {
        res.end(JSON.stringify({ results: [{ id: '502', title: 'Child Fail Page', ancestors: [{ id: '501' }], body: { export_view: { value: '<p>child body</p>' } } }], size: 1 }));
      } else if (url.pathname === '/wiki/rest/api/content/502/child/page') {
        res.end(JSON.stringify({ results: [], size: 0 }));
      } else if (url.pathname === '/wiki/rest/api/content/501/child/attachment' || url.pathname === '/wiki/rest/api/content/502/child/attachment') {
        res.end(JSON.stringify({ results: [] }));
      } else if (url.pathname === '/wiki/rest/api/content/501') {
        res.end(JSON.stringify({ id: '501', title: 'Imported Fail Page', ancestors: [], body: { export_view: { value: '<p>imported body</p>' } } }));
      } else if (url.pathname === '/wiki/rest/api/content/502') {
        res.end(JSON.stringify({ id: '502', title: 'Child Fail Page', ancestors: [{ id: '501' }], body: { export_view: { value: '<p>child body</p>' } } }));
      } else {
        res.statusCode = 404;
        res.end(JSON.stringify({ message: 'not found' }));
      }
    });
    await new Promise<void>((resolve) => mockConfluence.listen(0, '127.0.0.1', resolve));
    try {
      const { port } = mockConfluence.address() as AddressInfo;
      const confFailDir = path.join(spaceRoot, 'conf-fail');
      await fs.mkdir(confFailDir, { recursive: true });
      await storage.scanSpace(space);
      expect(storage.isSpaceFullyScanned(space)).toBe(true);
      let firstWrittenAbs: string | undefined;
      let lockedConfDir: string | undefined;
      const stopConfObs = registerRepoPathMutationObserver((abs) => {
        if (!lockedConfDir && abs.startsWith(confFailDir + path.sep) && abs.endsWith('.md') && existsSync(abs)) {
          firstWrittenAbs = abs;
          lockedConfDir = path.dirname(abs);
          chmodSync(lockedConfDir, 0o555);
        }
      });
      try {
        const job = confluenceImport.startImportJob(
          { pageUrl: `http://127.0.0.1:${port}/wiki/spaces/ENG/pages/501/Imported`, auth: { kind: 'pat', token: 'mock-token' }, targetPath: 'conf-fail', includeChildren: true, targetSpace: space },
          adminUser.id,
          { name: adminUser.name, email: adminUser.email },
        );
        const deadline = Date.now() + 15_000;
        while (Date.now() < deadline) {
          const cur = confluenceImport.getJob(job.id);
          if (cur && (cur.status === 'done' || cur.status === 'error')) break;
          await new Promise((r) => setTimeout(r, 25));
        }
        expect(confluenceImport.getJob(job.id)?.status).toBe('error');
      } finally {
        stopConfObs();
        if (lockedConfDir) await fs.chmod(lockedConfDir, 0o755);
      }
      expect(firstWrittenAbs).toBeTruthy();
      const firstWrittenRel = path.relative(spaceRoot, firstWrittenAbs!).split(path.sep).join('/');
      expect(storage.isSpaceFullyScanned(space)).toBe(false);
      expect(await storage.getEntryIdByExactPath(space, firstWrittenRel)).toBeUndefined();
      scanSpy.mockClear();
      expect((await gitSync.performSync(space)).status).toBe('clean');
      expect(scanSpy).toHaveBeenCalledOnce();
      expect(storage.isSpaceFullyScanned(space)).toBe(true);
      expect(await storage.getEntryIdByExactPath(space, firstWrittenRel)).toBeTruthy();
    } finally {
      if (prevPrivateHosts === undefined) delete process.env.FOLIO_CONFLUENCE_PRIVATE_HOSTS;
      else process.env.FOLIO_CONFLUENCE_PRIVATE_HOSTS = prevPrivateHosts;
      await new Promise<void>((resolve) => mockConfluence.close(() => resolve()));
    }

    // 6f. createPage (kind: 'form') interrupted after writing the companion table file but before
    // writing the form file and running scanPathsOrAll: createPage must mark the space dirty so
    // the next no-op sync indexes the companion table file.
    const formFailDir = path.join(spaceRoot, 'form-fail');
    await fs.mkdir(formFailDir, { recursive: true });
    await storage.scanSpace(space);
    expect(storage.isSpaceFullyScanned(space)).toBe(true);
    let writtenTableAbs: string | undefined;
    const stopObserving = registerRepoPathMutationObserver((abs) => {
      if (!writtenTableAbs && abs.startsWith(formFailDir + path.sep) && abs.endsWith('.table.md') && existsSync(abs)) {
        writtenTableAbs = abs;
        chmodSync(formFailDir, 0o555);
      }
    });
    try {
      await expect(storage.createPage({ space, title: 'Broken Form', parentPath: 'form-fail', kind: 'form' })).rejects.toThrow();
    } finally {
      stopObserving();
      await fs.chmod(formFailDir, 0o755);
    }
    expect(writtenTableAbs).toBeTruthy();
    const writtenTableRel = path.relative(spaceRoot, writtenTableAbs!).split(path.sep).join('/');
    expect(storage.isSpaceFullyScanned(space)).toBe(false);
    expect(await storage.getEntryIdByExactPath(space, writtenTableRel)).toBeUndefined();
    scanSpy.mockClear();
    expect((await gitSync.performSync(space)).status).toBe('clean');
    expect(scanSpy).toHaveBeenCalledOnce();
    expect(storage.isSpaceFullyScanned(space)).toBe(true);
    expect(await storage.getEntryIdByExactPath(space, writtenTableRel)).toBeTruthy();
  }, 60_000);
});
