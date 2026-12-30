/**
 * Git sync loop (round 3): auto-commit on a quiet period after write-backs,
 * manual sync (POST /api/spaces/:space/sync), periodic background fetch,
 * conflict detection, and page history/restore. All mutating git ops run
 * under the space's Redis advisory lock (server/db/redis.ts) — a killed
 * process can't leave the lock stuck since it's a TTL'd key, not a local
 * file lock.
 *
 * Author attribution: DEV-PLAN wants the commit's --author to be "whoever
 * edited in this window, last editor if mixed, others as Co-authored-by".
 * Collab write-backs are debounced/async and not tied 1:1 to an HTTP
 * request, so exact per-edit attribution isn't observable here — this
 * module tracks the most recent identified editor per space (recordEditor,
 * called from routes.ts wherever a request's session user is doing a
 * write) and uses THAT as --author, falling back to Folio's own identity
 * when nothing was recorded (a system-driven change, or the very first
 * commit). Full multi-editor Co-authored-by trailers are not implemented —
 * documented simplification, not silently dropped.
 */
import path from 'node:path';
import * as spaceFs from './cluster/spaceFs.js';
import { rethrowRefusal, unlessRefused } from './cluster/spaceContext.js';
import { readInOwnRepo } from './cluster/spaceFs.js';
import { matter } from '../shared/frontMatter.js';
import type { Doc as YDoc } from 'yjs';
import { query } from './db/pool.js';
import { withGitSpaceLock } from './db/redis.js';
import * as storageMod from './storage.js';
import type { PageIndexEntry } from './storage.js';
import * as fileAccess from './fileAccess.js';
import * as git from './git.js';
import * as gitRestricted from './gitRestricted.js';
import { recoverInterruptedMerge, releaseStaleLocks } from './gitLocks.js';
import type { GitIdentity } from './git.js';
import { ensureAskpassScript, hasSpaceToken } from './gitCredentials.js';
import { canAdministerSpace, effectivePageRole, effectiveRole, requireMayDelete, roleAtLeast } from './auth/session.js';
import { HttpError, badRequest, forbidden, notFound } from './errors.js';
import type { GitConflictChoice, PageAtShaResponse, PageHistoryEntry, SpaceGitConflict, User } from '../shared/contracts.js';
// Circular import with collab.ts, which itself imports `* as gitSync from
// './gitSync.js'` (for noteActivity). Safe here because every use below is
// inside a function body, called long after both modules have finished
// loading — never at this module's own top level.
import * as collab from './collab.js';
import * as cluster from './cluster/index.js';
import * as lateWrite from './cluster/lateWrite.js';
import { pageSaving } from './errors.js';
import { pageRelOfSidecar } from './propsSidecar.js';
import { assertInsideOwnRepo } from './repoBoundary.js';

const FOLIO_IDENTITY: GitIdentity = { name: 'Folio', email: 'folio@instance' };
const QUIET_PERIOD_MS = 90_000;
const FETCH_INTERVAL_MS = 3 * 60_000;

// --- last-known editor per space (best-effort commit author) -------------

const lastEditor = new Map<string, GitIdentity>();

export function recordEditor(space: string, identity: GitIdentity): void {
  lastEditor.set(space, identity);
}
/** Best-effort commit author for a space: the last known editor, else the instance identity. */
export function authorFor(space: string): GitIdentity {
  return lastEditor.get(space) ?? FOLIO_IDENTITY;
}

// --- quiet-period auto-commit --------------------------------------------

const quietTimers = new Map<string, ReturnType<typeof setTimeout>>();
/** Cluster handover drain: activity is only recorded (no 90 s timer), and committed by flushAllPendingSyncs({ commitOnly }). */
let draining = false;
const dirtyDuringDrain = new Set<string>();

export function setDraining(on: boolean): void {
  draining = on;
}

/** Cluster fence: drops every pending auto-commit without committing (the next leader commits what is on disk). */
export function cancelAllQuietTimers(): void {
  for (const t of quietTimers.values()) clearTimeout(t);
  quietTimers.clear();
  dirtyDuringDrain.clear();
}

/** Called after every write-back (collab debounce flush, direct PUT, structural mutation). Resets the space's ~90s quiet timer. */
export function noteActivity(space: string): void {
  if (draining) {
    dirtyDuringDrain.add(space);
    return;
  }
  const existing = quietTimers.get(space);
  if (existing) clearTimeout(existing);
  quietTimers.set(
    space,
    setTimeout(() => {
      quietTimers.delete(space);
      performSync(space).catch((err) => {
        // eslint-disable-next-line no-console
        console.error(`[git-sync] auto-commit failed for "${space}":`, err);
      });
    }, QUIET_PERIOD_MS),
  );
}

/**
 * Cancels every pending quiet timer and runs its sync immediately — used on graceful shutdown so a killed process doesn't lose an in-flight edit's commit.
 * `commitOnly` (cluster handover): commits each dirty space under its git lock, never pushes, and stops at `deadlineMs`
 * (performance.now() based); what is left uncommitted stays on the shared volume for the next leader.
 */
export async function flushAllPendingSyncs(opts: { commitOnly?: boolean; deadlineMs?: number } = {}): Promise<void> {
  const spaces = [...new Set([...quietTimers.keys(), ...dirtyDuringDrain])];
  for (const space of spaces) {
    const t = quietTimers.get(space);
    if (t) clearTimeout(t);
    quietTimers.delete(space);
  }
  dirtyDuringDrain.clear();
  if (!opts.commitOnly) {
    await Promise.all(spaces.map((space) => performSync(space).catch(() => {})));
    return;
  }
  for (const space of spaces) {
    if (opts.deadlineMs !== undefined && performance.now() >= opts.deadlineMs) break;
    await withGitSpaceLock(space, async () => {
      const dir = storageMod.getRepoDir(space);
      await recoverRepo(space, dir);
      await commitVerified(space, dir, 'folio:update', authorFor(space));
    }).catch((err) => console.error(`[git-sync] handover commit failed for "${space}":`, err));
  }
}

/** Under the space's git lock, before anything commits: an interrupted merge, abandoned locks, then restricted files a sync left set aside. */
async function recoverRepo(space: string, dir: string, opts: { force?: boolean } = {}): Promise<void> {
  if ((await recoverInterruptedMerge(space, dir, opts)) === 'left') throw new Error(MERGE_LEFT_MESSAGE);
  await releaseStaleLocks(space, dir);
  await gitRestricted.settleLeftovers(space, dir);
}

const MERGE_LEFT_MESSAGE = 'an interrupted merge left files behind that could not be taken back, so this space is not synced; "Take the version from Git" repairs it and keeps a backup branch';

/** recoverRepo for "Take the version from Git", which is the way out when an interrupted merge cannot be undone: only one that may still be running stops it. */
async function recoverRepoForReset(space: string, dir: string, branch: string): Promise<void> {
  const merge = await recoverInterruptedMerge(space, dir, { force: true });
  await releaseStaleLocks(space, dir);
  if (merge === 'left') {
    assertLease();
    await git.dropMergeState(dir);
  }
  await gitRestricted.settleLeftoversForReset(space, dir, branch);
}

/** What a member reads as the error of a space: without the place of its repository on the server. */
function errorText(err: unknown, dir: string): string {
  const message = err instanceof Error ? err.message : String(err);
  return message.split(`${dir}${path.sep}`).join('').split(dir).join('.');
}

/** git.commitAll with the cluster late-write guard (lateWrite.commitAllVerified); plain commitAll in single-instance mode. */
function commitVerified(space: string, dir: string, message: string, author: GitIdentity): Promise<boolean> {
  return lateWrite.commitAllVerified(space, dir, () => git.commitAll(dir, message, author));
}

/** Cluster mode: a sync phase that mutates the clone never starts once this pod lost the lease. */
function assertLease(): void {
  if (cluster.isClusterMode() && !cluster.getHeldLease()) throw pageSaving();
}

// --- core sync -------------------------------------------------------------

async function setSpaceStatus(
  space: string,
  fields: { status: string; lastSyncAt?: boolean; lastError?: string | null },
  actor: GitIdentity,
): Promise<void> {
  await query(
    `UPDATE spaces
        SET status = $2,
            last_sync_at = CASE WHEN $6 THEN now() ELSE last_sync_at END,
            last_sync_by_name = CASE WHEN $6 THEN $4 ELSE last_sync_by_name END,
            last_sync_by_email = CASE WHEN $6 THEN $5 ELSE last_sync_by_email END,
            last_error = $3
      WHERE slug = $1`,
    [space, fields.status, fields.lastError ?? null, actor.name, actor.email, Boolean(fields.lastSyncAt)],
  );
}

const UNRESOLVED_MESSAGE = 'unresolved conflicts remain';

async function fileExists(abs: string): Promise<boolean> {
  return spaceFs.access(abs).then(
    () => true,
    unlessRefused(false),
  );
}

/**
 * Every conflict that still blocks a push, pruning the ledger as it goes.
 * A ledger entry is resolved when its file is gone (deleted on purpose), and —
 * for text conflicts — once the markers are out of the file (or the remote
 * already carries the identical file). Deletion and binary conflicts stay
 * until resolveConflict records an explicit choice. Marker files the ledger
 * does not know (merged before the ledger existed) block as text conflicts.
 */
async function unresolvedConflicts(dir: string, branch: string, askpass: string | undefined, space: string): Promise<git.ConflictRecord[]> {
  const ledger = await git.readConflictLedger(dir);
  const markers = await git.listConflictedFiles(dir);
  const differing = markers.length > 0 ? new Set(await git.filesDifferingFromRemote(dir, branch, askpass, space)) : new Set<string>();
  const blocking = new Set(markers.filter((p) => differing.has(p)));
  const unresolved: git.ConflictRecord[] = [];
  const kept: git.ConflictRecord[] = [];
  for (const rec of ledger) {
    if (!(await fileExists(path.join(dir, rec.path)))) continue;
    if (rec.kind === 'text' && !blocking.has(rec.path)) continue;
    unresolved.push(rec);
    kept.push(rec);
  }
  const known = new Set(ledger.map((r) => r.path));
  for (const p of blocking) if (!known.has(p)) unresolved.push({ path: p, kind: 'text' });
  if (kept.length !== ledger.length) await git.writeConflictLedger(dir, kept);
  return unresolved;
}

/**
 * A file arrived from the remote at the path of a restricted file (which never goes to git): see
 * gitRestricted.settleCollisions. Inside the sync's pause, before the scan. Returns the repository paths where the local
 * file stayed: what the remote has there must not reach a room or the late-write baseline.
 */
async function settleRestrictedCollisions(space: string, dir: string, collisions: readonly string[] | undefined): Promise<Set<string>> {
  if (!collisions || collisions.length === 0) return new Set();
  return gitRestricted.settleCollisions(space, dir, await git.heldRootFor(dir), collisions);
}

export interface SyncResult {
  status: string;
  ahead: number;
  behind: number;
  lastError: string | null;
}

/**
 * Commit any local changes, then (if a remote is configured) fetch, merge
 * (not rebase), push, and refresh ahead/behind. Never throws for an
 * ordinary git failure (network down, diverged history it can't fast
 * merge, etc.) — it's recorded as status='error'/lastError and returned;
 * callers (the sync route) surface that in the response body.
 */
export async function performSync(space: string, requestedBy?: GitIdentity): Promise<SyncResult> {
  return withGitSpaceLock(space, async () => {
    const actor = requestedBy ?? authorFor(space);
    const dir = storageMod.getRepoDir(space);
    // A pod that lost the lease (or never had it) neither commits nor reports a status.
    if (cluster.isClusterMode() && !cluster.getHeldLease()) return { status: 'error', ahead: 0, behind: 0, lastError: 'this instance does not hold the cluster lease' };
    const branch = await storageMod.getSpaceInfo(space).then((s) => s?.git?.branch ?? 'main');

    await setSpaceStatus(space, { status: 'syncing' }, actor);
    try {
      await recoverRepo(space, dir, { force: requestedBy !== undefined });
      const remote = await git.hasRemote(dir);
      const askpass = remote && (await hasSpaceToken(space)) ? await ensureAskpassScript() : undefined;
      // Open rooms first: whatever they still hold unwritten goes into this
      // commit, so git merges it with the remote (three-way, on files) rather
      // than the room writing it over the merge result later. See
      // reconcileMergedRooms for the other half.
      // Open rooms a former merge was not applied to get it now, from the file on disk (the merge result).
      let heldBack = await collab.retryUnmergedRooms(space);
      let roomBases = await collab.settleRoomsForSync(space);
      // Before the fetch: a fetch that fails (no network, an expired token, a deleted remote) must not keep the
      // local edits out of the history.
      await commitVerified(space, dir, 'folio:update', actor);

      if (remote) {
        assertLease();
        // A fetch only brings objects in: the working tree is not touched, so the rooms keep saving while it runs,
        // and what they saved meanwhile is settled and committed once more before the merge.
        await git.fetch(dir, branch, askpass, space);
        if (!(await git.fetchMergeBlobs(dir, branch, askpass, space))) {
          const ab = await git.aheadBehind(dir, branch);
          await setSpaceStatus(space, { status: 'behind', lastSyncAt: true, lastError: null }, actor);
          return { status: 'behind', ahead: ab.ahead, behind: ab.behind, lastError: null };
        }
        // "Sync now" always takes the full path: it is how somebody asks Folio to read files changed on the disk.
        if (!requestedBy && storageMod.isSpaceFullyScanned(space) && (await git.remoteIsMerged(dir, branch))) {
          // Remote brought nothing new and this process has lately completed a full, clean scan
          // of the space: skip pausing writes and rescanning, while still settling and committing
          // edits made during fetch before pushing (held-back rooms were already retried above).
          await collab.settleRoomsForSync(space);
          assertLease();
          await commitVerified(space, dir, 'folio:update', actor);
        } else {
          roomBases = await collab.settleRoomsForSync(space);
          // No room save writes a file of this space while the merge rewrites them: a room closing meanwhile would put its
          // pre-merge text over the merge result. A room closing then stores only its snapshot, and the merge is applied to
          // its state like to an open room's; it is saved once the pause is over (collab.withSpaceSavesPaused).
          const closed = new Map<string, YDoc>();
          const reconciled = new Set<string>();
          // Pages the merge touched and the merge could not be applied to (a failing `git show`, say).
          const failed = new Set<string>();
          let preMerge: string;
          let conflict: boolean;
          let kept = new Set<string>();
          try {
            ({ conflict, preMerge } = await collab.withSpaceSavesPaused(space, async () => {
              // Include direct edits admitted while fetching. A dirty working tree here
              // could otherwise make Git refuse to merge a file we have just edited.
              await commitVerified(space, dir, 'folio:update', actor);
              assertLease();
              const base = await git.headSha(dir);
              storageMod.markSpaceNeedsScan(space);
              const merge = await git.mergeFetchedRemote(dir, branch, askpass, space);
              kept = await settleRestrictedCollisions(space, dir, merge.collisions);
              // What the remote brought is legitimate content: a later stale write is repaired to it, not to the old bytes.
              if (cluster.isClusterMode()) await lateWrite.recordExternalPaths(space, (await git.filesChangedBetween(dir, base, 'HEAD')).filter((p) => !kept.has(p)));
              if (merge.conflict) {
                // Remember every conflicted path durably BEFORE the commit below
                // clears git's unmerged index entries: deletion and binary conflicts
                // leave no text markers, so without the ledger the next sync would
                // read the clone as clean and push the unresolved merge.
                await git.recordMergeConflicts(dir);
                await git.commitConflictState(dir);
              }
              await storageMod.scanMergedSpace(space);
              // A room's merge is applied once (a second fork of the same base would insert the merged text twice): a room
              // is marked done only when the merge reached it, and a second pass picks up the rooms that closed meanwhile.
              await reconcileMergedRooms(space, dir, base, roomBases, askpass, reconciled, undefined, failed, true, kept);
              await reconcileMergedRooms(space, dir, base, roomBases, askpass, reconciled, undefined, failed, true, kept);
              return { conflict: merge.conflict, preMerge: base };
            }, { resumeClosed: closed }));
          } catch (err) {
            // The merge failed: nothing is saved over the files; the pages open the ordinary way.
            collab.releaseClosedRooms(closed);
            throw err;
          }
          // Rooms that closed in the last moments of the pause have not had the merge yet: it is applied to their state
          // now, before they are saved.
          let applied = false;
          try {
            await reconcileMergedRooms(space, dir, preMerge, roomBases, askpass, reconciled, closed, failed, false, kept);
            applied = true;
          } finally {
            // Saved only when the merge reached them: their pre-merge text would be written over the merged files otherwise.
            if (applied) {
              // A closed room the merge touched but did not reach would write its pre-merge text over the merged file: it is
              // given up instead (its text goes to the backup, and the file wins when the page opens).
              const unmerged = new Map([...closed].filter(([id]) => failed.has(id)));
              await collab.discardClosedRooms(unmerged);
              await collab.saveClosedRooms(new Map([...closed].filter(([id]) => !failed.has(id))));
            } else collab.releaseClosedRooms(closed);
          }
          // An open room the merge could not be applied to is held back (collab.holdRoomBack, inside the pause) and keeps its
          // file back until it is applied; its text goes to the backup, and the sync is not clean meanwhile.
          for (const id of failed) {
            if (closed.has(id) || !collab.isRoomHeldBack(id)) continue;
            await collab.backupHeldRoom(id);
            heldBack += 1;
          }
          collab.endHoldWindow(space);
          if (conflict) {
            await setSpaceStatus(space, { status: 'conflict', lastSyncAt: true, lastError: 'merge produced conflict markers' }, actor);
            const ab = await git.aheadBehind(dir, branch);
            return { status: 'conflict', ahead: ab.ahead, behind: ab.behind, lastError: 'merge produced conflict markers' };
          }
        }

        // Unresolved conflicts block the push: text conflicts (markers still
        // in the file — whole-tree check, so a conflict outside this space's
        // rootPath in a shared repo counts too, unless the remote already
        // carries the same marker file) and every deletion / binary conflict
        // recorded in the ledger until someone explicitly resolves it.
        const unresolved = await unresolvedConflicts(dir, branch, askpass, space);
        const stillConflicted = unresolved.length > 0;
        let pushDeferred = false;
        if (!stillConflicted) {
          assertLease();
          // Cluster mode: no outgoing commit may carry a stale late write (lateWrite.beforePush); null otherwise.
          const gate = await lateWrite.beforePush(space, dir, branch, () => git.commitAll(dir, 'folio:update', actor));
          if (gate && !gate.ok) pushDeferred = true;
          else {
            await git.push(dir, branch, askpass, space);
            await lateWrite.afterPush(space, gate);
          }
        }
        const ab = await git.aheadBehind(dir, branch);
        if (heldBack > 0) {
          const message = `the merge could not be applied to ${heldBack} open page(s); their local edits are kept and the next sync tries again`;
          await setSpaceStatus(space, { status: 'error', lastSyncAt: true, lastError: message }, actor);
          return { status: 'error', ahead: ab.ahead, behind: ab.behind, lastError: message };
        }
        const status = stillConflicted ? 'conflict' : ab.ahead > 0 ? 'ahead' : ab.behind > 0 ? 'behind' : 'clean';
        const lastError = stillConflicted ? UNRESOLVED_MESSAGE : pushDeferred ? 'push deferred: outgoing history is being rebuilt after a stale write' : null;
        await setSpaceStatus(space, { status, lastSyncAt: true, lastError }, actor);
        return { status, ahead: ab.ahead, behind: ab.behind, lastError };
      }

      await setSpaceStatus(space, { status: 'local', lastSyncAt: true, lastError: null }, actor);
      return { status: 'local', ahead: 0, behind: 0, lastError: null };
    } catch (err) {
      collab.endHoldWindow(space); // a sync that failed midway applies nothing more: the held rooms may retry
      if (cluster.isClusterMode() && !cluster.getHeldLease()) return { status: 'error', ahead: 0, behind: 0, lastError: 'this instance lost the cluster lease' };
      const message = errorText(err, dir);
      await setSpaceStatus(space, { status: 'error', lastSyncAt: true, lastError: message }, actor);
      return { status: 'error', ahead: 0, behind: 0, lastError: message };
    }
  });
}

/**
 * Inside the pause the working tree is the merge result (open rooms do not write; direct edits of open pages go through the
 * room), so when `git show` fails the merged file is read from disk right there. When that cannot be applied either, the
 * hash of what was read is kept with the held-back room: it is forked in later only while the file still is that.
 */
async function applyMergeFromDisk(entry: storageMod.PageIndexEntry, id: string, base: Uint8Array | undefined, dir: string, repoRelPath: string): Promise<boolean> {
  // The pause does not stop every writer of an open page's file (a direct write can still reach it), so the file is
  // verified to be the merge result, without `git show`, before it is used as one.
  if (!(await git.fileMatchesCommit(dir, 'HEAD', repoRelPath))) return false;
  let raw: string;
  try {
    await assertInsideOwnRepo(entry.absPath);
    raw = await spaceFs.readFile(entry.absPath, 'utf8');
  } catch (err) {
    rethrowRefusal(err);
    return false;
  }
  try {
    return collab.reconcileLiveRoomAfterMerge(entry, raw, base);
  } catch (err) {
    // eslint-disable-next-line no-console
    console.error(`[git-sync] the merged file of ${id} could not be applied from disk either:`, err);
    collab.noteHeldFileHash(id, collab.fileBodyHash(raw));
    return false;
  }
}

/**
 * The other half of performSync's room handling (01.10.2026): a merge rewrites
 * files on disk, outside any Y.Doc, and an open room would otherwise keep the
 * pre-merge content and write it straight back. Every open room of `space`
 * whose file the merge changed (preMerge..HEAD) gets the merged file through
 * collab.reconcileLiveRoomAfterMerge. Runs after scanSpace, so a page the remote
 * renamed is found under its new path. Content comes from the merge commit, not
 * the working tree: a room write that slipped in right after the merge cannot
 * pass for the merge result, and the reconcile's own write repairs the file.
 */
async function reconcileMergedRooms(
  space: string,
  dir: string,
  preMerge: string,
  roomBases: Map<string, Uint8Array>,
  askpass: string | undefined,
  reconciled = new Set<string>(),
  closedRooms = new Map<string, YDoc>(),
  failed = new Set<string>(),
  inPause = false,
  kept: ReadonlySet<string> = new Set(),
): Promise<void> {
  // Rooms that closed during the pause count too: their state is what the page reopens with.
  const live = [...new Set([...collab.liveRoomIds(), ...collab.closedDuringPause(space).keys(), ...closedRooms.keys()])];
  if (live.length === 0) return;
  const changed = new Set(await git.filesChangedBetween(dir, preMerge, 'HEAD'));
  if (changed.size === 0) return;
  const rootPath = storageMod.getRootPath(space);
  for (const id of live) {
    if (reconciled.has(id)) continue;
    const entry = await storageMod.getEntry(id);
    if (!entry || entry.space !== space) continue;
    const repoRelPath = rootPath ? `${rootPath}/${entry.relPath}` : entry.relPath;
    if (!changed.has(repoRelPath) || kept.has(repoRelPath)) continue;
    try {
      const merged = await git.showFileAt(dir, 'HEAD', repoRelPath, askpass, space);
      if (collab.reconcileLiveRoomAfterMerge(entry, merged, roomBases.get(id), closedRooms.get(id))) {
        reconciled.add(id);
        failed.delete(id);
      }
    } catch (err) {
      failed.add(id);
      // An open room is held back before anything is awaited: a save of it that fires meanwhile must not write over the merge.
      if (!closedRooms.has(id)) collab.holdRoomBack(id, roomBases.get(id), space);
      // eslint-disable-next-line no-console
      console.error(`[git-sync] failed to bring live room ${id} up to the merge in "${space}":`, err);
      if (inPause && !closedRooms.has(id) && (await applyMergeFromDisk(entry, id, roomBases.get(id), dir, repoRelPath))) {
        reconciled.add(id);
        failed.delete(id);
      }
    }
  }
}

/**
 * Commits whatever's on disk right now under `space` with a caller-chosen
 * message, under the space's own lock — used by structural operations
 * (round 22: slug rename) that want their own dedicated, immediately-visible
 * commit rather than folding into a later generic 'folio: update' from the
 * quiet-period auto-commit. Deliberately never pushes: pushing stays the
 * job of the next debounced/manual sync, exactly like every other mutation
 * in this app (move/rename/delete/PUT all just commit-eventually too) —
 * this only changes WHEN and with WHAT MESSAGE the local commit happens,
 * not the push cadence. Returns whether a commit was actually made (false
 * if there was nothing to commit, or nothing may be committed because of an interrupted merge).
 */
export async function commitNow(space: string, message: string, author: GitIdentity): Promise<boolean> {
  return withGitSpaceLock(space, async () => {
    const dir = storageMod.getRepoDir(space);
    // The change is on disk already, and is committed with the rest once the merge is settled.
    if ((await recoverInterruptedMerge(space, dir)) === 'left') return false;
    await recoverRepo(space, dir);
    return commitVerified(space, dir, message, author);
  });
}

// --- reset-to-remote ("Take the version from Git") -------------------------

export interface ResetToRemoteResult {
  status: string;
  ahead: number;
  behind: number;
  lastError: string | null;
  backupRef: string | null;
  changedCount: number;
}

/**
 * Maps a repo-root-relative path (as git.resetToRemote's `changed` and
 * git.listConflictedFiles both report) to the page it belongs to, or null
 * when the path falls outside this space's own rootPath. Shared by
 * resetSpaceToRemote (mapping changed files -> pages to invalidate) and
 * getSpaceConflicts (mapping conflicted files -> pages to surface in the
 * UI), so the two can't drift on how the prefix strip is done.
 */
function relPathUnderRoot(rootPath: string, repoRelPath: string): string | null {
  if (!rootPath) return repoRelPath;
  const prefix = `${rootPath}/`;
  return repoRelPath.startsWith(prefix) ? repoRelPath.slice(prefix.length) : null;
}

/**
 * "Take the version from Git" (owner ask: nobody is ever going to resolve a
 * git-native space's conflicts by hand) — throws away everything local for
 * `space` and makes it match `origin/<branch>` exactly. Mirrors performSync's
 * own shape (withGitSpaceLock, askpass wiring, setSpaceStatus bracketing the
 * work) but calls git.resetToRemote instead of
 * mergeFetchedRemote/commitConflictState.
 *
 * Live collab: every page whose file the reset just rewrote gets
 * collab.reconcileLiveRoomsAfterReset run on it — see that function's own doc
 * comment for the full explanation — BEFORE storage.scanSpace runs, using
 * the PRE-reset pages_index (via getEntryIdByExactPath) to resolve each
 * changed repo-relative path to a page id, since scanSpace is about to
 * replace that index with whatever the reset just put on disk.
 */
export async function resetSpaceToRemote(space: string, requestedBy?: GitIdentity): Promise<ResetToRemoteResult> {
  return withGitSpaceLock(space, async () => {
    const actor = requestedBy ?? authorFor(space);
    const dir = storageMod.getRepoDir(space);
    const rootPath = storageMod.getRootPath(space);
    const branch = await storageMod.getSpaceInfo(space).then((s) => s?.git?.branch ?? 'main');

    if (!(await git.hasRemote(dir))) {
      throw badRequest('space has no git remote configured');
    }

    await setSpaceStatus(space, { status: 'syncing' }, actor);
    try {
      await recoverRepoForReset(space, dir, branch);
      const askpass = (await hasSpaceToken(space)) ? await ensureAskpassScript() : undefined;
      // Land every pending editor write on disk FIRST: it then goes into the
      // backup branch instead of being written over the reset file afterwards.
      await collab.flushAll();
      // Until the open rooms hold the reset files, a save firing meanwhile would write their old state back over them.
      const { backupRef, changed } = await collab.withSpaceSavesPaused(space, async () => {
        assertLease();
        storageMod.markSpaceNeedsScan(space);
        const reset = await git.resetToRemote(dir, branch, askpass, space);
        const kept = await settleRestrictedCollisions(space, dir, reset.collisions);
        // The files are the remote's, the restricted ones are back: whatever a merge had left is gone.
        await git.clearMergeMarker(dir);
        await lateWrite.recordExternalPaths(space, reset.changed.filter((p) => !kept.has(p)));
        const affectedPageIds: string[] = [];
        for (const repoRelPath of reset.changed) {
          const relPath = relPathUnderRoot(rootPath, repoRelPath);
          if (relPath === null) continue; // outside this space's rootPath — not one of its pages
          const id = await storageMod.getEntryIdByExactPath(space, relPath);
          if (id) affectedPageIds.push(id);
        }
        if (affectedPageIds.length > 0) {
          await collab.reconcileLiveRoomsAfterReset(affectedPageIds);
        }
        await storageMod.scanMergedSpace(space);
        return reset;
      });

      const ab = await git.aheadBehind(dir, branch);
      await setSpaceStatus(space, { status: 'clean', lastSyncAt: true, lastError: null }, actor);
      return { status: 'clean', ahead: ab.ahead, behind: ab.behind, lastError: null, backupRef, changedCount: changed.length };
    } catch (err) {
      const message = errorText(err, dir);
      await setSpaceStatus(space, { status: 'error', lastSyncAt: true, lastError: message }, actor);
      return { status: 'error', ahead: 0, behind: 0, lastError: message, backupRef: null, changedCount: 0 };
    }
  });
}

/**
 * Every file `space`'s clone currently has unresolved git conflict markers
 * in, across the WHOLE working tree, each mapped to its page (id + title)
 * when the path falls under `space`'s own rootPath and resolves to an
 * indexed page — path-only otherwise (outside rootPath, e.g. a shared repo's
 * conflict in another space's folder, or a path this space's index doesn't
 * know, e.g. one the conflicted merge itself created).
 *
 * Deliberately left for the CALLER to gate on `status === 'conflict'`
 * (routes.ts does, on every response type that carries SpaceGitInfo) rather
 * than checking it in here itself: every caller runs this across every space
 * a request can see, often on a poll (GET /api/spaces, the admin spaces
 * list) — a `git grep` per space on every such call would be needless load
 * for the overwhelming majority of spaces, which aren't conflicted at all.
 *
 * `viewer` filters the list by page access (no instance-admin or space-admin bypass, same as every page route):
 * a conflict on a page the viewer cannot read is left out entirely, path included.
 */
export async function getSpaceConflicts(space: string, viewer: User): Promise<SpaceGitConflict[]> {
  const dir = storageMod.getRepoDir(space);
  const rootPath = storageMod.getRootPath(space);
  const found: Array<{ path: string; kind: SpaceGitConflict['kind']; deletedBy?: 'folio' | 'git' }> = [];
  try {
    for (const rec of await git.readConflictLedger(dir)) {
      if (rec.kind !== 'text' && (await fileExists(path.join(dir, rec.path)))) found.push({ path: rec.path, kind: rec.kind, deletedBy: rec.deletedBy });
    }
    const have = new Set(found.map((f) => f.path));
    for (const p of await git.listConflictedFiles(dir)) if (!have.has(p)) found.push({ path: p, kind: 'text' });
  } catch (err) {
    rethrowRefusal(err);
    return [];
  }
  const out: SpaceGitConflict[] = [];
  for (const f of found) {
    const base: SpaceGitConflict = { path: f.path, kind: f.kind, ...(f.deletedBy ? { deletedBy: f.deletedBy } : {}) };
    const relPath = relPathUnderRoot(rootPath, f.path);
    if (relPath !== null) {
      const id = await storageMod.getEntryIdByExactPath(space, relPath);
      if (id) {
        const entry = await storageMod.getEntry(id);
        // A page the viewer cannot read (restricted to named people, or `.agent/**` for a non-admin) is dropped whole:
        // its path and title are exactly what the restriction hides.
        if (entry && !roleAtLeast(await effectivePageRole(viewer, entry), 'viewer')) continue;
        out.push({ ...base, pageId: id, title: entry?.title });
        continue;
      }
      // An attachment only restricted pages reference is hidden from this viewer, as /files hides it.
      try {
        await fileAccess.requireUnindexedFileAccess(viewer, space, relPath);
      } catch (err) {
        if (err instanceof HttpError && err.status === 404) continue;
        throw err;
      }
    }
    out.push(base);
  }
  return out;
}

/**
 * The explicit per-path resolution of a deletion or binary conflict recorded
 * by the merge (text conflicts resolve by editing the markers away).
 *  - deleted: 'keep-page' (the file as the merge left it) or 'delete-page'.
 *  - binary:  'keep-mine' (this clone's file, as the merge left it) or 'take-git'
 *    (the remote's version, read from the blob the merge recorded).
 * The choice is committed right away; the next sync pushes once nothing else is
 * unresolved. Both competing versions stay in history (the merge commit's
 * parents), so nothing is lost.
 */
async function validateResolution(space: string, repoPath: string, choice: GitConflictChoice): Promise<void> {
  const rec = (await git.readConflictLedger(storageMod.getRepoDir(space))).find((r) => r.path === repoPath);
  if (!rec || rec.kind === 'text') throw badRequest('no unresolved deletion or binary conflict for this path');
  const allowed: GitConflictChoice[] = rec.kind === 'deleted' ? ['keep-page', 'delete-page'] : ['keep-mine', 'take-git'];
  if (!allowed.includes(choice)) throw badRequest(`choice "${choice}" does not fit a ${rec.kind} conflict`);
}

/**
 * Write access to the file a conflict resolution is about. An indexed page needs the editor role on THAT page
 * (restrictions apply, no admin bypass; 404 when the caller cannot even read it, like every page route). A file
 * the index does not know (an attachment under `assets/`, most binary conflicts) follows the attachment rule of
 * /files: the route already required a space editor, and a file only restricted pages reference is hidden (404).
 * Removing such a file outright stays with a space admin, as in v0.4.9, and so does any choice about files or folders
 * whose name begins with a dot (`.folio/`, `.agent/`, `.gitignore`), which /files never serves. The properties file of a
 * page follows that page.
 */
async function assertMayResolveFile(space: string, repoPath: string, relPath: string | null, id: string | null | undefined, user: User, viaToken: boolean, choice: GitConflictChoice): Promise<void> {
  const pageOfProps = relPath !== null && choice !== 'delete-page' ? pageRelOfSidecar(relPath) : null;
  const entry = id ? await storageMod.getEntry(id) : pageOfProps ? await storageMod.getEntryByExactPath(space, pageOfProps) : undefined;
  if (entry) {
    const role = await effectivePageRole(user, entry);
    if (!role) throw notFound('page');
    if (!roleAtLeast(role, 'editor')) throw forbidden('requires editor+ role on this page');
    return;
  }
  const dotPath = (relPath ?? repoPath).split('/').some((part) => part.startsWith('.'));
  if (choice === 'delete-page' || dotPath) {
    // No index row = no page-level check possible, yet the file gets removed, or belongs to the administrators: only a space admin may.
    if (!(viaToken ? (await effectiveRole(user, space)) === 'admin' : await canAdministerSpace(user, space))) {
      throw forbidden(dotPath ? 'only a space admin can decide about this file' : 'only a space admin can delete a file that is not an indexed page');
    }
    return;
  }
  // Outside the content root there is no page that could reference it; inside, the same rule as reading it.
  if (relPath !== null) await fileAccess.requireUnindexedFileAccess(user, space, relPath);
}

/** `viaToken`: the request came with an API token, which acts only through its own membership (no instance-admin bypass). */
export async function resolveConflict(space: string, repoPath: string, choice: GitConflictChoice, requestedBy: GitIdentity | undefined, user: User, viaToken = false): Promise<SyncResult> {
  await validateResolution(space, repoPath, choice);
  // Every choice writes or removes the conflicted file and commits it, so the caller needs write access to that file
  // (a restricted page included), not just to the space. Re-checked under the lock below.
  const relPath = relPathUnderRoot(storageMod.getRootPath(space), repoPath);
  const id = relPath !== null ? await storageMod.getEntryIdByExactPath(space, relPath) : null;
  // "Delete it" goes through the ordinary page delete (trash, property sidecar, index row, links). It takes the
  // space lock itself, so it runs before the locked section below.
  if (choice === 'delete-page' && id) await storageMod.deletePage(id, user.id, (e) => requireMayDelete(user, e));
  else await assertMayResolveFile(space, repoPath, relPath, id, user, viaToken, choice);
  return withGitSpaceLock(space, async () => {
    await recoverRepo(space, storageMod.getRepoDir(space));
    const actor = requestedBy ?? authorFor(space);
    const dir = storageMod.getRepoDir(space);
    const branch = await storageMod.getSpaceInfo(space).then((s) => s?.git?.branch ?? 'main');
    const ledger = await git.readConflictLedger(dir);
    const rec = ledger.find((r) => r.path === repoPath);
    if (!rec || rec.kind === 'text') throw badRequest('no unresolved deletion or binary conflict for this path');

    // Access may have changed, or the file been indexed, since the check above (deletePage re-checks itself).
    if (choice !== 'delete-page') await assertMayResolveFile(space, repoPath, relPath, relPath !== null ? await storageMod.getEntryIdByExactPath(space, relPath) : null, user, viaToken, choice);
    // Land pending editor writes first, so they are not written over the choice afterwards.
    await collab.flushAll();
    const abs = path.join(dir, rec.path);
    storageMod.markSpaceNeedsScan(space);
    if (choice === 'delete-page') {
      // An indexed page was already moved to the trash by deletePage above: removing the path again could delete a
      // file recreated since, with no trash copy. Only a file the index never knew still needs removing.
      if (!id) await spaceFs.removeRepoPath(abs);
    } else if (choice === 'take-git') {
      if (!rec.theirsSha) throw badRequest('the remote version of this file is not recorded');
      const askpass = (await hasSpaceToken(space)) ? await ensureAskpassScript() : undefined;
      await storageMod.writeFileAtomic(abs, await git.readBlob(dir, rec.theirsSha, askpass, space));
    }
    await git.writeConflictLedger(dir, ledger.filter((r) => r.path !== rec.path));
    await commitVerified(space, dir, `folio: resolve conflict in ${rec.path} (${choice})`, actor);
    await storageMod.scanSpace(space);

    const askpass = (await hasSpaceToken(space)) ? await ensureAskpassScript() : undefined;
    const unresolved = await unresolvedConflicts(dir, branch, askpass, space);
    const ab = await git.aheadBehind(dir, branch);
    const status = unresolved.length > 0 ? 'conflict' : ab.ahead > 0 ? 'ahead' : ab.behind > 0 ? 'behind' : 'clean';
    const lastError = unresolved.length > 0 ? UNRESOLVED_MESSAGE : null;
    await setSpaceStatus(space, { status, lastSyncAt: true, lastError }, actor);
    return { status, ahead: ab.ahead, behind: ab.behind, lastError };
  });
}

// --- periodic background fetch (every ~3 min per space with a remote,
// staggered so N spaces don't all hit their remote in the same instant) ---

const periodicTimers = new Map<string, ReturnType<typeof setInterval>>();

export async function startPeriodicFetchForSpace(space: string): Promise<void> {
  if (periodicTimers.has(space)) return;
  const stagger = Math.floor(Math.random() * FETCH_INTERVAL_MS);
  const timer = setTimeout(() => {
    const interval = setInterval(() => {
      performSync(space).catch((err) => {
        // eslint-disable-next-line no-console
        console.error(`[git-sync] periodic fetch failed for "${space}":`, err);
      });
    }, FETCH_INTERVAL_MS);
    periodicTimers.set(space, interval);
    performSync(space).catch(() => {});
  }, stagger);
  // store the stagger timer itself under the same key until it fires and replaces itself
  periodicTimers.set(space, timer as unknown as ReturnType<typeof setInterval>);
}

export function stopAllPeriodicFetch(): void {
  for (const t of periodicTimers.values()) clearTimeout(t as unknown as ReturnType<typeof setTimeout>);
  periodicTimers.clear();
}

/** Called once at boot: starts the periodic loop for every space that currently has a remote configured. */
export async function startPeriodicFetchForAllSpaces(): Promise<void> {
  const rows = await query<{ slug: string }>(`SELECT slug FROM spaces WHERE repo_url IS NOT NULL`);
  for (const row of rows) await startPeriodicFetchForSpace(row.slug);
}

// --- history / restore ------------------------------------------------------

function stripFrontmatterBody(raw: string): string {
  if (!raw.startsWith('---')) return raw;
  const end = raw.indexOf('\n---', 3);
  if (end === -1) return raw;
  const rest = raw.slice(end + 4);
  return rest.startsWith('\n') ? rest.slice(1) : rest;
}

/** The id a page file carries itself (front matter, or a board's leading comment); undefined for one that carries none. */
function fileIdOf(kind: PageIndexEntry['kind'], raw: string): string | undefined {
  if (kind === 'board') return storageMod.extractBoardId(raw) ?? undefined;
  // Only a bare `---` line: gray-matter picks its parser from the word after it, `js` among them.
  if (!/^---[ \t]*\r?\n/.test(raw)) return undefined;
  try {
    const id: unknown = matter(raw, {}).data.id;
    return typeof id === 'string' && id ? id : undefined;
  } catch {
    return undefined;
  }
}

/** The kinds whose id only pages_index knows (storage.ts "Index-only page ids"); a doc of a light-footprint space is told by its text. */
const KINDS_WITHOUT_FILE_ID = new Set<PageIndexEntry['kind']>(['pdf', 'office', 'canvas', 'base', 'artifact']);

/** A page's file in the repo and how to tell its old versions from those of another page. */
async function openPageFile(pageId: string) {
  const entry = await storageMod.requireEntry(pageId);
  const dir = storageMod.getRepoDir(entry.space);
  const rootPath = storageMod.getRootPath(entry.space);
  const repoPath = rootPath ? `${rootPath}/${entry.relPath}` : entry.relPath;
  // Partial clone (server/git.ts clone(): --filter=blob:none): `--follow`'s
  // rename detection and `git show` may need to lazily fetch a historical blob
  // from the promisor remote, same as performSync's merge above — needs credentials.
  const askpass = (await hasSpaceToken(entry.space)) ? await ensureAskpassScript() : undefined;
  const carriesId = !KINDS_WITHOUT_FILE_ID.has(entry.kind);
  // The id in the file can differ from the page's (another page has it, storage.ts fileIdIsOwn): both are this page.
  const inFile = carriesId ? fileIdOf(entry.kind, (await readInOwnRepo(entry.absPath).catch(unlessRefused(''))).toString()) : undefined;
  const whose = (raw: string): 'page' | 'other' | 'unknown' => {
    const id = carriesId ? fileIdOf(entry.kind, raw) : undefined;
    if (id === undefined) return 'unknown';
    return id === entry.id || id === inFile ? 'page' : 'other';
  };
  const textAt = (sha: string, at: string) => git.showFileAt(dir, sha, at, askpass, entry.space);
  return { entry, dir, rootPath, repoPath, askpass, carriesId, whose, textAt };
}
type PageFile = Awaited<ReturnType<typeof openPageFile>>;

/**
 * The commits of `git log --follow` that belong to THIS page. A path is reused
 * (a page is deleted or moved away, another one is created there), and
 * `--follow` also walks into a file the page was copied from or resembles, so
 * the log can go on with another page's commits.
 *
 * The boundary is the commit that created the file: added (A), copied (C), or
 * the path deleted before it (D). Older commits count only when the text just
 * behind the boundary carries the page's id (deleted and restored from the
 * trash). Between boundaries a page can still be replaced within one commit;
 * there the id in the text changes, and that change is looked up by bisection
 * instead of reading every version. A file that carries no id (pdf, office,
 * canvas, base, artifact, a doc of a light-footprint space) ends at the first
 * boundary; a replacement within one commit cannot be told there
 * (docs/LIMITATIONS.md).
 */
async function ownRevisions(file: PageFile, max?: number): Promise<git.FileRevision[]> {
  const { entry, dir, repoPath, askpass } = file;
  // One more than asked for: whether a deletion belongs to the page shows in the commit before it.
  const revisions = await git.fileRevisions(dir, repoPath, max === undefined ? undefined : max + 1, askpass, entry.space);
  if (entry.kind === 'artifact') {
    // A folder: only the commit that left nothing of it is a deletion.
    for (const rev of revisions) if (rev.status !== 'D' || (await git.pathExistsAt(dir, rev.sha, repoPath))) rev.status = 'M';
  }
  const whoseAt = async (rev: git.FileRevision) => (file.carriesId ? file.whose(await file.textAt(rev.sha, rev.path)) : 'unknown');

  const own: git.FileRevision[] = [];
  let deletions: git.FileRevision[] = [];
  for (let i = 0; i < revisions.length; ) {
    if (revisions[i].status === 'D') {
      deletions.push(revisions[i++]);
      continue;
    }
    let end = i;
    while (end + 1 < revisions.length && !['A', 'C'].includes(revisions[end].status) && revisions[end + 1].status !== 'D') end++;
    const newest = await whoseAt(revisions[i]);
    if (newest === 'other' || ((i > 0 || deletions.length > 0) && newest !== 'page')) break;
    // revisions[i..last] are the page's. Its newest text says what counts as the same page: its id where it has one, else any text without another page's id.
    const same = (whose: string) => (newest === 'page' ? whose === 'page' : whose !== 'other');
    let last = end;
    if (end > i && !same(await whoseAt(revisions[end]))) {
      let bad = end;
      last = i;
      while (bad - last > 1) {
        const middle = (last + bad) >> 1;
        if (same(await whoseAt(revisions[middle]))) last = middle;
        else bad = middle;
      }
      // The text before the page's id was written into it (a file that came from the repository without one) is still the page's.
      if ((await whoseAt(revisions[bad])) === 'unknown') last = end;
    }
    own.push(...deletions, ...revisions.slice(i, last + 1));
    deletions = [];
    if (last < end) break;
    i = end + 1;
  }
  return max === undefined ? own : own.slice(0, max);
}

export async function getPageHistory(pageId: string, max = 100): Promise<PageHistoryEntry[]> {
  const revisions = await ownRevisions(await openPageFile(pageId), max);
  return revisions.map(({ sha, author, date, message }) => ({ sha, author, date, message }));
}

/** A commit as page history lists it. Nothing else a caller sends as a revision (a branch, `HEAD`, an option) reaches git. */
const SHA_PATTERN = /^[0-9a-f]{7,64}$/i;

/** The commit `sha` (full or abbreviated) of the page's own history, with the path its file had then. */
async function findOwnRevision(file: PageFile, sha: string): Promise<git.FileRevision | undefined> {
  const wanted = sha.toLowerCase();
  return (await ownRevisions(file)).find((revision) => revision.sha.startsWith(wanted));
}

export interface FilePageRevisionInfo {
  /** Space-relative path the file had at that revision (differs from today's after an extension change). */
  path: string;
  /** Lowercase extension with the dot: .pdf, .docx, .xlsx, .pptx. */
  ext: string;
  size: number;
}

/** Where a file page's revision lives in the repo: its path then (renames followed) relative to the repo root. Throws 404 when `sha` is not in the page's history. */
async function locateFilePageRevision(pageId: string, sha: string) {
  if (!SHA_PATTERN.test(sha)) throw badRequest('invalid revision');
  const file = await openPageFile(pageId);
  const { entry, dir, askpass, rootPath } = file;
  if (entry.kind !== 'pdf' && entry.kind !== 'office') throw badRequest('page is not a pdf/office file');
  const revision = await findOwnRevision(file, sha);
  if (!revision) throw notFound('revision');
  const repoPath = revision.path;
  const relPath = rootPath && repoPath.startsWith(`${rootPath}/`) ? repoPath.slice(rootPath.length + 1) : repoPath;
  return { entry, dir, askpass, repoPath, relPath, sha: revision.sha };
}

/** Path, extension and size of a file page at a revision, without reading the bytes. */
export async function getFilePageRevisionInfo(pageId: string, sha: string): Promise<FilePageRevisionInfo> {
  const found = await locateFilePageRevision(pageId, sha);
  let size: number;
  try {
    size = await git.fileSizeAt(found.dir, found.sha, found.repoPath, found.askpass, found.entry.space);
  } catch (err) {
    rethrowRefusal(err);
    throw notFound('revision');
  }
  return { path: found.relPath, ext: path.posix.extname(found.relPath).toLowerCase(), size };
}

/** A file page's bytes at a revision (for download and for restoring it). */
export async function getFilePageRevisionBytes(pageId: string, sha: string): Promise<FilePageRevisionInfo & { bytes: Buffer }> {
  const found = await locateFilePageRevision(pageId, sha);
  let bytes: Buffer;
  try {
    bytes = await git.showFileBytesAt(found.dir, found.sha, found.repoPath, found.askpass, found.entry.space);
  } catch (err) {
    rethrowRefusal(err);
    throw notFound('revision');
  }
  return { path: found.relPath, ext: path.posix.extname(found.relPath).toLowerCase(), size: bytes.length, bytes };
}

/**
 * Doc -> { markdown } (frontmatter stripped, same as a normal GET). Board ->
 * { svg } (the raw file at that sha — boards carry no frontmatter to strip,
 * just the leading folio-id comment, which stays as it was at that
 * revision).
 *
 * Table (round 26) -> ALSO { markdown }, but the RAW file, frontmatter
 * included — spec §12b's documented trap: for an ordinary doc, frontmatter
 * is metadata (id/order/status), so stripping it on a historical read is
 * correct and matches a normal GET. For a table, the "frontmatter" IS the
 * schema (columns/views/options) — stripFrontmatterBody-ing it here would
 * silently return a revision with its column schema cut off, and restoring
 * from that (routes.ts's POST /:id/restore/:sha, which round-trips this
 * response straight back through the same write path) would permanently
 * destroy the table's columns on restore. `PageAtShaResponse` deliberately
 * has no third content field for tables (spec §12b.3: "we do not add a third
 * content field to the contracts") — the raw table file (frontmatter + body) is
 * carried in the SAME `markdown` field a doc uses, just unstripped; a
 * consumer distinguishes the two only via the page's own `kind`, exactly as
 * every other kind-dependent response in this codebase already does.
 */
export async function getPageAtSha(pageId: string, sha: string): Promise<PageAtShaResponse> {
  if (!SHA_PATTERN.test(sha)) throw badRequest('invalid revision');
  const entry = await storageMod.requireEntry(pageId);
  // A pdf/office's bytes are never read as text (see server/storage.ts's
  // Binary page files module doc comment): the answer describes the file
  // (`file`) and the bytes themselves come from GET /api/pages/:id/history/:sha/file.
  if (entry.kind === 'pdf' || entry.kind === 'office') {
    const info = await getFilePageRevisionInfo(pageId, sha);
    return { file: { path: info.path, ext: info.ext, size: info.size } };
  }
  const file = await openPageFile(pageId);
  // Text that carries the page's id is the page's; any other has to be in its own history (where it may have had another path).
  let raw = file.carriesId ? await file.textAt(sha, file.repoPath).catch(unlessRefused(undefined)) : undefined;
  if (raw === undefined || file.whose(raw) !== 'page') {
    const revision = await findOwnRevision(file, sha);
    raw = revision ? await file.textAt(revision.sha, revision.path).catch(unlessRefused(undefined)) : undefined;
    if (raw === undefined || file.whose(raw) === 'other') throw notFound('revision');
  }
  if (entry.kind === 'board') return { svg: raw };
  // A canvas: the file as it was (JSON), never restored through Folio (POST restore refuses it).
  if (entry.kind === 'canvas') return { markdown: raw };
  // Round FORMS: same "restore trap" as a table — a form's definition
  // (fields/table ref/public/…) lives in frontmatter too, so stripping it
  // here would restore a form with no fields at all.
  if (entry.kind === 'table' || entry.kind === 'form') return { markdown: raw }; // raw file — schema-in-frontmatter must survive a restore
  if (entry.kind === 'base') return { markdown: raw }; // a `.base` is YAML, never a document with front matter
  if (entry.kind === 'artifact') return { markdown: raw }; // an artifact bundle is a folder: `git show` lists its files at that commit (never restored through Folio)
  return { markdown: stripFrontmatterBody(raw) };
}
