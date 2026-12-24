/**
 * Acquisition recovery (spec §6.2): what a new leader does, while still renewing its lease and before it serves, to
 * take over spaces a previous leader may have left mid-operation (killed mid-merge, locks held, restricted pages
 * parked under .git/folio-held, writes stalled on the volume).
 */
import * as fs from 'node:fs/promises';
import * as path from 'node:path';
import { getPool } from '../db/pool.js';
import { REPOS_DIR } from '../reposDir.js';
import * as git from '../git.js';
import * as gitRestricted from '../gitRestricted.js';
import * as storage from '../storage.js';
import { clearSpaceAppearanceCache } from '../spaceAppearance.js';
import * as gitSync from '../gitSync.js';
import * as collab from '../collab.js';
import * as assistantRuns from '../assistant/runs.js';
import { cleanupCodexRunRoot } from '../assistant/codexHome.js';
import { ensureAskpassScript } from '../gitCredentials.js';
import { importJsonIfNeeded } from '../auth/importJson.js';
import { backfillTrashFromDisk } from '../trash/backfill.js';
import { runBootScan } from '../bootScan.js';
import { startReviewReminders, stopReviewReminders } from '../verification.js';
import { startTreeSignal, stopTreeSignal } from '../treeSignal.js';
import type { AcquireContext } from './coordinator.js';
import type { PodRegistry } from './registry.js';
import { discardPendingRetries, reconcileInflightWritesOnAcquire } from './lateWrite.js';
import { runSweeperOnce } from './sweeper.js';
import { gitOk, runGit } from './gitExec.js';

export class AcquisitionAborted extends Error {
  constructor() {
    super('acquisition aborted: the pod no longer holds the lease for this term');
  }
}

/** Lock files under these parts of a git dir; objects/ is skipped (huge, and git never leaves a .lock there that matters). */
async function staleLockFiles(gitDir: string): Promise<string[]> {
  const out: string[] = [];
  const walk = async (abs: string, depth: number): Promise<void> => {
    const entries = await fs.readdir(abs, { withFileTypes: true }).catch((err) => {
      if (err.code === 'ENOENT') return [];
      throw err;
    });
    for (const e of entries) {
      const p = path.join(abs, e.name);
      if (e.isDirectory()) {
        if (depth === 0 && (e.name === 'objects' || e.name === 'folio-stale-locks' || e.name === 'folio-held')) continue;
        if (depth < 16) await walk(p, depth + 1);
      } else if (e.name.endsWith('.lock')) {
        out.push(p);
      }
    }
  };
  await walk(gitDir, 0);
  return out;
}

/**
 * One space's git working tree made usable again: initialized if local and missing, stale locks moved aside (not deleted: a
 * remote kernel may still hold one), an interrupted merge aborted, parked restricted files put back.
 */
export async function recoverSpaceGit(slug: string, ctx?: AcquireContext): Promise<{ initialized: boolean; locks: number; mergeAborted: boolean; restored: number; collisions: number }> {
  const check = () => {
    if (ctx && !ctx.isStillAcquiring()) throw new AcquisitionAborted();
  };
  check();
  const dir = path.join(REPOS_DIR, slug);
  // A transient volume error is not an invitation to initialize a new repository.
  // An unfinished `.git` counts as none: git would skip it and work on an enclosing repository.
  const hasRepo = await fs.stat(path.join(dir, '.git')).then(async () => !(await git.isUnfinishedRepository(dir)), (err) => {
    if (err.code === 'ENOENT') return false;
    throw err;
  });
  if (!hasRepo) {
    check();
    const local = await storage.canInitializeSpaceRepository(slug);
    check();
    if (!local) return { initialized: false, locks: 0, mergeAborted: false, restored: 0, collisions: 0 };
    // Nothing was interrupted here, so a folder git cannot take in (an unreadable file) does not stop the acquisition:
    // the scan tries once more and the space is served without history, as in single-instance mode.
    const initialized = await git.ensureRepository(dir, 'folio: initialize repository', ctx?.signal).then(
      (r) => r.created,
      (err) => {
        check();
        // eslint-disable-next-line no-console
        console.error(`[cluster] ${slug}: could not create a git repository:`, err);
        return false;
      },
    );
    return { initialized, locks: 0, mergeAborted: false, restored: 0, collisions: 0 };
  }
  const gitDir = (await runGit(dir, ['rev-parse', '--absolute-git-dir'], ctx?.signal)).trim();
  const locks = await staleLockFiles(gitDir);
  if (locks.length > 0) {
    const quarantine = path.join(gitDir, 'folio-stale-locks');
    check();
    await fs.mkdir(quarantine, { recursive: true });
    const stamp = new Date().toISOString().replace(/[:.]/g, '-');
    for (const lock of locks) {
      const flat = path.relative(gitDir, lock).split(path.sep).join('__');
      // .git internals: never a page file, so not a tracked repo mutation.
      check();
      await fs.rename(lock, path.join(quarantine, `${flat}.${stamp}`)).catch((err) => {
        if (err.code !== 'ENOENT') throw err;
      });
    }
    // eslint-disable-next-line no-console
    console.warn(`[cluster] ${slug}: quarantined ${locks.length} stale git lock(s) under ${quarantine}`);
  }
  let mergeAborted = false;
  if (await fs.stat(path.join(gitDir, 'MERGE_HEAD')).then(() => true, (err) => {
    if (err.code === 'ENOENT') return false;
    throw err;
  })) {
    check();
    mergeAborted = await gitOk(dir, ['merge', '--abort'], ctx?.signal);
    if (!mergeAborted) {
      check();
      mergeAborted = await gitOk(dir, ['reset', '--merge'], ctx?.signal);
    }
    if (!mergeAborted) throw new Error(`[cluster] ${slug}: could not abort interrupted merge`);
    // eslint-disable-next-line no-console
    console.warn(`[cluster] ${slug}: interrupted merge aborted`);
  }
  check();
  const { restored, trackedCollisions } = await git.recoverHeld(dir, check);
  const heldRoot = await git.heldRootFor(dir);
  check();
  if (trackedCollisions.length > 0) await gitRestricted.settleCollisions(slug, dir, heldRoot, trackedCollisions);
  await removeEmptyDirs(heldRoot, check);
  return { initialized: false, locks: locks.length, mergeAborted, restored: restored.length, collisions: trackedCollisions.length };
}

async function removeEmptyDirs(dir: string, check: () => void): Promise<void> {
  const entries = await fs.readdir(dir, { withFileTypes: true }).catch(() => null);
  if (!entries) return;
  for (const e of entries) if (e.isDirectory()) await removeEmptyDirs(path.join(dir, e.name), check);
  check();
  await fs.rmdir(dir).catch(() => undefined); // fails while not empty: exactly what we want
}

export interface AcquireOptions {
  registry: PodRegistry;
  sweepIntervalMs: number;
}

/** The whole acquisition, step by step, abandoned the moment the term is no longer ours (spec §6.2). */
export async function acquireAllSpaces(ctx: AcquireContext, o: AcquireOptions): Promise<{ spaces: number }> {
  const check = () => {
    if (!ctx.isStillAcquiring()) throw new AcquisitionAborted();
  };
  check();
  gitSync.setDraining(false);
  await runSweeperOnce(getPool(), ctx.podId);
  storage.clearSpaceCaches();
  clearSpaceAppearanceCache();
  // Deferred single-owner startup steps: only the lease holder may touch data/.
  check();
  await cleanupCodexRunRoot();
  check();
  await ensureAskpassScript();
  check();
  const slugs = await storage.prepareSpacesRegistry();
  check();
  await importJsonIfNeeded();
  check();
  await backfillTrashFromDisk();
  check();
  // Before any write or scan of this term: settle what earlier terms left in flight.
  const rec = await reconcileInflightWritesOnAcquire(ctx.term);
  if (rec.deleted + rec.adopted + rec.kept > 0) {
    // eslint-disable-next-line no-console
    console.log(`[cluster] in-flight writes of earlier terms: ${rec.deleted} settled, ${rec.adopted} adopted, ${rec.kept} kept for late detection`);
  }
  check();
  // A broken Git recovery must stop acquisition. Only indexing errors are isolated per space.
  for (const slug of slugs) await recoverSpaceGit(slug, ctx);
  await runBootScan(slugs, async (slug) => {
    if (!ctx.isStillAcquiring()) return;
    await storage.scanSpaceForBoot(slug, { signal: ctx.signal });
  });
  check();
  // Every service registered below must be rolled back immediately if a fence lands mid-await.
  try {
    o.registry.register('lateWrite.retries', discardPendingRetries);
    await gitSync.startPeriodicFetchForAllSpaces();
    o.registry.register('gitSync.timers', () => {
      gitSync.stopAllPeriodicFetch();
      gitSync.cancelAllQuietTimers();
    });
    check();
    startReviewReminders();
    o.registry.register('verification.reminders', stopReviewReminders);
    collab.startBackupPruning();
    o.registry.register('collab.backupPruning', collab.stopBackupPruning);
    assistantRuns.startMaintenanceTimer();
    o.registry.register('assistant.maintenance', assistantRuns.stopMaintenanceTimer);
    await startTreeSignal();
    o.registry.register('treeSignal', stopTreeSignal);
    check();
    const sweeper = setInterval(() => {
      void runSweeperOnce(getPool(), ctx.podId).catch((err) => console.warn('[cluster] sweeper failed:', err instanceof Error ? err.message : err));
    }, o.sweepIntervalMs);
    sweeper.unref();
    o.registry.register('sweeper', () => clearInterval(sweeper));
    check();
  } catch (err) {
    if (err instanceof AcquisitionAborted) await o.registry.drainAll();
    throw err;
  }
  return { spaces: slugs.length };
}
