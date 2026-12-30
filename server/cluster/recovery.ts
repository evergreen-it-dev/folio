/**
 * Acquisition recovery (spec §6.2): what a new leader does, while still renewing its lease and before it serves, to
 * take over spaces a previous leader may have left mid-operation (killed mid-merge, locks held, restricted pages
 * parked under .git/folio-held, writes stalled on the volume).
 */
import * as path from 'node:path';
import * as spaceFs from './spaceFs.js';
import { rethrowRefusal, unlessRefused } from './spaceContext.js';
import { getPool } from '../db/pool.js';
import { REPOS_DIR } from '../reposDir.js';
import * as git from '../git.js';
import * as gitRestricted from '../gitRestricted.js';
import { lockFilesUnder, noteRecoveryFailed, quarantineLock, recoveryBudget } from '../gitLocks.js';
import * as storage from '../storage.js';
import { clearSpaceAppearanceCache } from '../spaceAppearance.js';
import * as gitSync from '../gitSync.js';
import * as collab from '../collab.js';
import * as assistantRuns from '../assistant/runs.js';
import { cleanupCodexRunRoot } from '../assistant/codexHome.js';
import { prepareGitCredentials } from '../gitCredentials.js';
import { importJsonIfNeeded } from '../auth/importJson.js';
import { backfillTrashFromDisk } from '../trash/backfill.js';
import { settlePendingRestores } from '../trash/service.js';
import { runBootScan } from '../bootScan.js';
import { adoptSpaces } from '../fileAdoption.js';
import { startReviewReminders, stopReviewReminders } from '../verification.js';
import { startTreeSignal, stopTreeSignal } from '../treeSignal.js';
import type { AcquireContext } from './coordinator.js';
import type { PodRegistry } from './registry.js';
import { discardPendingRetries, reconcileInflightWritesOnAcquire } from './lateWrite.js';
import { runSweeperOnce } from './sweeper.js';
import { runGit } from './gitExec.js';

export class AcquisitionAborted extends Error {
  constructor() {
    super('acquisition aborted: the pod no longer holds the lease for this term');
  }
}

/**
 * One space's git working tree made usable again: initialized if local and missing, stale locks moved aside (not deleted: a
 * remote kernel may still hold one), an interrupted merge undone or finished, parked restricted files put back. `limit`: when
 * it aborts, the merge is left for a later sync, so that one space does not hold the takeover of the others up.
 */
export async function recoverSpaceGit(slug: string, ctx?: AcquireContext, limit?: AbortSignal): Promise<{ initialized: boolean; locks: number; mergeAborted: boolean; restored: number; collisions: number }> {
  const check = () => {
    if (ctx && !ctx.isStillAcquiring()) throw new AcquisitionAborted();
  };
  check();
  const dir = path.join(REPOS_DIR, slug);
  // A transient volume error is not an invitation to initialize a new repository.
  // An unfinished `.git` counts as none: git would skip it and work on an enclosing repository.
  const hasRepo = await spaceFs.stat(path.join(dir, '.git')).then(async () => !(await git.isUnfinishedRepository(dir)), (err) => {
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
  // The lease makes this pod the only writer, so every lock goes, whatever its age.
  const locks = await lockFilesUnder(gitDir, ['objects', 'folio-stale-locks', 'folio-held', 'folio-quarantine']);
  if (locks.length > 0) {
    const stamp = new Date().toISOString().replace(/[:.]/g, '-');
    for (const lock of locks) {
      // .git internals: never a page file, so not a tracked repo mutation.
      check();
      await quarantineLock(gitDir, lock, stamp);
    }
    // eslint-disable-next-line no-console
    console.warn(`[cluster] ${slug}: quarantined ${locks.length} stale git lock(s) under ${path.join(gitDir, 'folio-stale-locks')}`);
  }
  const left = (err: unknown): 'left' => {
    rethrowRefusal(err);
    check();
    ctx?.signal.throwIfAborted();
    // eslint-disable-next-line no-console
    console.error(`[cluster] ${slug}: an interrupted merge could not be settled:`, err);
    return 'left';
  };
  const merge = await git.settleInterruptedMerge(dir, check, AbortSignal.any([ctx?.signal, limit].filter((s) => s !== undefined))).catch(left);
  // The marker keeps this space from being scanned or committed, the others are served.
  if (merge === 'left') {
    await noteRecoveryFailed(dir).catch(() => undefined);
    return { initialized: false, locks: locks.length, mergeAborted: false, restored: 0, collisions: 0 };
  }
  let mergeAborted = merge === 'undone';
  // Without a marker (a merge of an older version, or a person's) MERGE_HEAD is all there is to go by.
  if (merge === 'none' && (await git.readMergeHead(dir)) !== null) {
    check();
    await git.abortMerge(dir, ctx?.signal);
    mergeAborted = true;
    // eslint-disable-next-line no-console
    console.warn(`[cluster] ${slug}: interrupted merge aborted`);
  }
  check();
  const held = await git.recoverHeld(dir, check).catch((err) => {
    if (merge === 'none') throw err;
    return left(err); // the marker is still there
  });
  if (held === 'left') return { initialized: false, locks: locks.length, mergeAborted, restored: 0, collisions: 0 };
  const { restored, trackedCollisions } = held;
  const heldRoot = await git.heldRootFor(dir);
  check();
  // One space's stuck file must not stop the acquisition: its scan keeps the old index, its sync reports the error.
  if (trackedCollisions.length > 0) await gitRestricted.settleCollisions(slug, dir, heldRoot, trackedCollisions).catch((err) => console.error(`[cluster] ${slug}: restricted files stay set aside:`, err));
  await removeEmptyDirs(heldRoot, check);
  check();
  await git.clearMergeMarker(dir).catch(left);
  return { initialized: false, locks: locks.length, mergeAborted, restored: restored.length, collisions: trackedCollisions.length };
}

async function removeEmptyDirs(dir: string, check: () => void): Promise<void> {
  const entries = await spaceFs.readdir(dir, { withFileTypes: true }).catch(unlessRefused(null));
  if (!entries) return;
  for (const e of entries) if (e.isDirectory()) await removeEmptyDirs(path.join(dir, e.name), check);
  check();
  await spaceFs.rmdir(dir).catch(unlessRefused(undefined)); // fails while not empty: exactly what we want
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
  await prepareGitCredentials();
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
  // Restores an earlier term left half done, before git recovery commits or a scan indexes their content.
  await settlePendingRestores();
  check();
  // A broken Git recovery must stop acquisition. Only indexing errors are isolated per space.
  const budget = recoveryBudget();
  for (const slug of slugs) await recoverSpaceGit(slug, ctx, budget());
  await runBootScan(slugs, async (slug) => {
    if (!ctx.isStillAcquiring()) return;
    await storage.scanSpaceForBoot(slug, { signal: ctx.signal });
  });
  check();
  // Every service registered below must be rolled back immediately if a fence lands mid-await.
  try {
    o.registry.register('lateWrite.retries', discardPendingRetries);
    // What an earlier leader saved while the database was failing, before a sync can change those files.
    await collab.settleRoomSpool();
    check();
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
    // The upgrade to file owners (fileAdoption.ts): the leader only, and behind the service, which is down until this
    // function returns. Until a space is through, its files are judged by the reference rule, as before.
    void adoptSpaces(ctx.signal);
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
