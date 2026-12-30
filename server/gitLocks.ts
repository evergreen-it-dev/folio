/**
 * Lock files a killed git leaves behind (`index.lock` and friends). Git never removes them itself, and on a
 * volume they outlive every restart, so each commit of the space fails from then on.
 *
 * A lock is moved aside only when no git can plausibly still own it:
 *  - it is older than STALE_LOCK_AGE_MS. No git Folio starts may run that long (git.ts: at most 10 minutes), which
 *    covers a second Folio on the same data (rolling update) whose processes this one cannot see. The age is
 *    measured against the volume's own clock (a probe file), so a skewed NFS client clock does not matter;
 *  - no git process visible here works in this repository (a person in a console, a commit waiting in an editor).
 *    When that cannot be told, the lock stays;
 *  - no rebase, cherry-pick, revert or bisect is in progress (Folio starts none, so a person is working there);
 *  - in hot standby, this pod holds the lease.
 * The locks of a merge that Folio's marker shows to be interrupted go at once (recoverInterruptedMerge).
 * Anything left alone is logged.
 */
import { execFile } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import * as path from 'node:path';
import { promisify } from 'node:util';
import * as spaceFs from './cluster/spaceFs.js';
import { rethrowRefusal, unlessRefused } from './cluster/spaceContext.js';
import * as cluster from './cluster/index.js';
import { runGit } from './cluster/gitExec.js';
import { isRedisReady, withGitSpaceLock } from './db/redis.js';
import * as git from './git.js';
import * as gitRestricted from './gitRestricted.js';
import { REPOS_DIR } from './reposDir.js';

export const STALE_LOCK_AGE_MS = 15 * 60_000;

const execFileAsync = promisify(execFile);

/** Every `*.lock` (and `packed-refs.new`) of a git dir, except under the top-level folders in `skip`. Symlinks are not followed. */
export async function lockFilesUnder(gitDir: string, skip: readonly string[]): Promise<string[]> {
  const out: string[] = [];
  const walk = async (abs: string, depth: number): Promise<void> => {
    const entries = await spaceFs.readdir(abs, { withFileTypes: true }).catch((err) => {
      if (err.code === 'ENOENT') return [];
      throw err;
    });
    for (const e of entries) {
      const p = path.join(abs, e.name);
      if (e.isDirectory()) {
        if (depth === 0 && skip.includes(e.name)) continue;
        if (depth < 16) await walk(p, depth + 1);
      } else if (e.name.endsWith('.lock') || (depth === 0 && e.name === 'packed-refs.new')) {
        out.push(p);
      }
    }
  };
  await walk(gitDir, 0);
  return out;
}

/** Moved aside, not deleted: whoever turns out to own it (a remote kernel on a shared volume) loses nothing. False: already gone. */
export async function quarantineLock(gitDir: string, lock: string, stamp: string): Promise<boolean> {
  const quarantine = path.join(gitDir, 'folio-stale-locks');
  await spaceFs.mkdir(quarantine, { recursive: true });
  const flat = path.relative(gitDir, lock).split(path.sep).join('__');
  return spaceFs.rename(lock, path.join(quarantine, `${flat}.${stamp}`)).then(
    () => true,
    (err) => {
      if (err.code === 'ENOENT') return false;
      throw err;
    },
  );
}

interface GitDirs {
  /** Git dir used by this work tree alone. */
  own: string;
  /** Common dir of a linked worktree: another repository's, never touched. */
  shared: string | null;
}

const real = (p: string): Promise<string> => spaceFs.realpath(p).catch(unlessRefused(path.resolve(p)));

/** Null: no repository here, or a `.git` that cannot be shown to belong to this folder. */
async function gitDirsOf(space: string, dir: string): Promise<GitDirs | null> {
  const dotGit = path.join(dir, '.git');
  const st = await spaceFs.lstat(dotGit).catch((err) => {
    if (err.code === 'ENOENT' || err.code === 'ENOTDIR') return null;
    throw err;
  });
  if (!st) return null;
  if (st.isDirectory()) return { own: dotGit, shared: null };
  const leftAlone = (why: string): null => {
    // eslint-disable-next-line no-console
    console.warn(`[git-locks] ${space}: ${why}, its lock files are not checked`);
    return null;
  };
  if (!st.isFile()) return leftAlone('.git is a link');
  const target = /^gitdir: (.+)$/m.exec(await spaceFs.readFile(dotGit, 'utf8'))?.[1]?.trim();
  if (!target) return leftAlone('.git is not a gitdir pointer');
  const own = path.resolve(dir, target);
  const read = (name: string) => spaceFs.readFile(path.join(own, name), 'utf8').then((s) => s.trim(), unlessRefused(null));
  const commondir = await read('commondir');
  if (commondir !== null) {
    // A linked worktree: `gitdir` inside points back at the `.git` file that may use it.
    const back = await read('gitdir');
    if (back === null || (await real(path.resolve(own, back))) !== (await real(dotGit))) return leftAlone(`${own} belongs to another worktree`);
    return { own, shared: path.resolve(own, commondir) };
  }
  // A submodule or separate git dir: its config names the work tree it serves.
  const worktree = await runGit(dir, ['config', '--file', path.join(own, 'config'), '--get', 'core.worktree']).then((s) => s.trim(), unlessRefused(''));
  if (!worktree || (await real(path.resolve(own, worktree))) !== (await real(dir))) return leftAlone(`${own} does not name this folder as its work tree`);
  return { own, shared: null };
}

type Found = 'none' | 'running' | 'unknown';

const isGitCommand = (name: string): boolean => /^git($|-)/.test(path.basename(name.trim()));

function alive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    return (err as NodeJS.ErrnoException).code === 'EPERM';
  }
}

/** Git commands that change neither the work tree, the index nor a ref, and hold no lock (`status` and `diff` may refresh the index). */
const READERS = new Set(['blame', 'cat-file', 'describe', 'diff-tree', 'for-each-ref', 'grep', 'log', 'ls-files', 'ls-remote', 'ls-tree', 'merge-base', 'merge-tree', 'name-rev', 'rev-list', 'rev-parse', 'shortlog', 'show', 'show-ref']);
/** What a reader starts in a partial clone to get a missing object: they write objects only. */
const OBJECT_FETCHERS = new Set(['fetch-pack', 'index-pack', 'remote-http', 'remote-https', 'remote-ssh', 'unpack-objects']);
/** Options before the command that take their value from the next argument. */
const WITH_VALUE = new Set(['-c', '-C', '--git-dir', '--work-tree', '--namespace', '--config-env']);

/** Whether a git with these arguments (the program first) only reads the repository. In doubt, no. */
export function isReader(argv: readonly string[]): boolean {
  const program = path.basename(argv[0] ?? '');
  let i = 1;
  let command = program.startsWith('git-') ? program.slice(4) : undefined;
  if (program === 'git') {
    while (argv[i]?.startsWith('-')) i += WITH_VALUE.has(argv[i]!) ? 2 : 1;
    command = argv[i];
  }
  if (command === undefined) return false;
  if (command === 'fetch') return argv.includes('--no-write-fetch-head') && argv.includes('--stdin');
  return READERS.has(command) || OBJECT_FETCHERS.has(command);
}

/** The variables that point git at a repository from anywhere. */
const GIT_PATH_ENV = /^GIT_(DIR|WORK_TREE|COMMON_DIR|INDEX_FILE)=/;

/**
 * Is a git process visible to us working inside one of `dirs`, by its working folder or by a path it was given
 * (`--git-dir`, `GIT_DIR`; relative to that folder)? `/proc` on Linux, `ps` and `lsof` elsewhere (no environment there).
 * `ignore` leaves out a process by its arguments.
 */
async function gitProcessIn(dirs: readonly string[], ignore: (argv: readonly string[]) => boolean = () => false): Promise<Found> {
  const roots = await Promise.all(dirs.map(real));
  const inside = (p: string) => roots.some((r) => p === r || p.startsWith(`${r}${path.sep}`));
  const pointsInside = async (cwd: string, values: readonly string[]) => {
    for (const value of values) {
      const target = value.replace(/^(--[\w-]+|GIT_\w+)=/, '');
      if (target && !target.startsWith('-') && inside(await real(path.resolve(cwd, target)))) return true;
    }
    return false;
  };
  let unknown = false;
  try {
    if (process.platform === 'linux') {
      for (const pid of await spaceFs.readdir('/proc')) {
        if (!/^\d+$/.test(pid)) continue;
        const comm = await spaceFs.readFile(`/proc/${pid}/comm`, 'utf8').catch(unlessRefused(''));
        if (!isGitCommand(comm)) continue;
        try {
          const command = (await spaceFs.readFile(`/proc/${pid}/cmdline`, 'utf8')).split('\0');
          if (ignore(command)) continue;
          const cwd = await spaceFs.readlink(`/proc/${pid}/cwd`);
          if (inside(cwd)) return 'running';
          const argv = command.slice(1);
          const env = (await spaceFs.readFile(`/proc/${pid}/environ`, 'utf8')).split('\0').filter((v) => GIT_PATH_ENV.test(v));
          if (await pointsInside(cwd, [...argv, ...env])) return 'running';
        } catch (err) {
          // ENOENT, ESRCH: exited meanwhile (or a zombie).
          if (!['ENOENT', 'ESRCH'].includes((err as NodeJS.ErrnoException).code ?? '')) unknown = true;
        }
      }
    } else {
      const { stdout } = await execFileAsync('ps', ['-Ao', 'pid=,comm='], { maxBuffer: 16 * 1024 * 1024 });
      for (const line of stdout.split('\n')) {
        const m = /^\s*(\d+)\s+(.+)$/.exec(line);
        if (!m || !isGitCommand(m[2])) continue;
        const cwd = await execFileAsync('lsof', ['-a', '-d', 'cwd', '-Fn', '-p', m[1]]).then(
          (r) => r.stdout.split('\n').find((l) => l.startsWith('n'))?.slice(1),
          () => undefined,
        );
        if (cwd === undefined) {
          unknown ||= alive(Number(m[1]));
          continue;
        }
        const command = (await execFileAsync('ps', ['-o', 'command=', '-p', m[1]]).then((r) => r.stdout.trim(), () => '')).split(/\s+/);
        if (ignore(command)) continue;
        if (inside(cwd) || (await pointsInside(cwd, command.slice(1)))) return 'running';
      }
    }
  } catch (err) {
    rethrowRefusal(err);
    return 'unknown';
  }
  return unknown ? 'unknown' : 'none';
}

/** "Now" by the clock that stamped the lock files. */
async function volumeNow(gitDir: string): Promise<number> {
  const probe = path.join(gitDir, `folio-clock.${process.pid}.${randomUUID().slice(0, 8)}`);
  await spaceFs.writeFile(probe, '.');
  try {
    return (await spaceFs.stat(probe)).mtimeMs;
  } finally {
    await spaceFs.rm(probe, { force: true });
  }
}

const ageText = (ms: number): string => {
  const s = Math.round(ms / 1000);
  return s < 120 ? `${s}s` : s < 7200 ? `${Math.round(s / 60)}m` : `${Math.round(s / 3600)}h`;
};

const present = (p: string): Promise<boolean> => spaceFs.lstat(p).then(() => true, unlessRefused(false));

/** Not searched for locks; `worktrees` and `modules` hold those of other work trees. */
const OTHER_LOCKS = ['objects', 'folio-stale-locks', 'folio-held', 'folio-quarantine', 'worktrees', 'modules', 'lfs'];

const mayWrite = (): boolean => !cluster.isClusterMode() || cluster.getHeldLease() !== null;

/**
 * Moves the abandoned lock files of one space aside, then finishes what the killed git left half done, without
 * resetting or checking out anything: uncommitted edits stay in the work tree for the next ordinary commit. The
 * caller holds the space's git lock. Returns the locks moved (paths inside the git dir). Never throws for ordinary
 * errors (logs and returns); SpaceOwnershipLostError propagates.
 */
export async function releaseStaleLocks(space: string, dir: string = path.join(REPOS_DIR, space)): Promise<string[]> {
  const moved: string[] = [];
  try {
    if (!mayWrite()) return moved;
    const dirs = await gitDirsOf(space, dir);
    if (!dirs) return moved;
    const gitDir = dirs.own;
    // eslint-disable-next-line no-console
    const warn = (text: string) => console.warn(`[git-locks] ${space}: ${text}`);
    if (dirs.shared) {
      for (const lock of await lockFilesUnder(dirs.shared, OTHER_LOCKS)) warn(`${lock} is in a git dir shared with another repository, left alone`);
    }
    const locks = await lockFilesUnder(gitDir, OTHER_LOCKS);
    if (locks.length === 0) return moved;
    const now = await volumeNow(gitDir);
    const old: { lock: string; rel: string; age: number; mtime: number }[] = [];
    for (const lock of locks) {
      const st = await spaceFs.lstat(lock).catch(unlessRefused(null));
      if (!st) continue;
      const rel = path.relative(gitDir, lock);
      const age = now - st.mtimeMs;
      if (age < STALE_LOCK_AGE_MS) warn(`${rel} is ${ageText(Math.max(0, age))} old, a running git may own it; left until it is ${ageText(STALE_LOCK_AGE_MS)} old`);
      else old.push({ lock, rel, age, mtime: st.mtimeMs });
    }
    if (old.length === 0) return moved;
    for (const name of ['rebase-merge', 'rebase-apply', 'CHERRY_PICK_HEAD', 'REVERT_HEAD', 'BISECT_LOG']) {
      if (await present(path.join(gitDir, name))) {
        warn(`${old.map((o) => o.rel).join(', ')} left: ${name} shows an operation Folio did not start`);
        return moved;
      }
    }
    const running = await gitProcessIn([dir, gitDir]);
    if (running !== 'none') {
      warn(`${old.map((o) => o.rel).join(', ')} left: ${running === 'running' ? 'a git process is working in this repository' : 'cannot tell whether a git process is working in this repository'}`);
      return moved;
    }
    const stamp = new Date().toISOString().replace(/[:.]/g, '-');
    for (const { lock, rel, age, mtime } of old) {
      // Re-read: another git may have replaced it since.
      if (!mayWrite() || (await spaceFs.lstat(lock).then((s) => s.mtimeMs, unlessRefused(null))) !== mtime) continue;
      if (!(await quarantineLock(gitDir, lock, stamp))) continue;
      moved.push(rel);
      warn(`removed abandoned lock ${rel}, ${ageText(age)} old (kept in folio-stale-locks)`);
    }
    if (moved.length > 0 && mayWrite()) await settleInterrupted(space, dir, gitDir, warn);
  } catch (err) {
    rethrowRefusal(err);
    // eslint-disable-next-line no-console
    console.error(`[git-locks] ${space}: could not check or repair the repository:`, err);
  }
  return moved;
}

/** The `index.lock` of the repository at `dir` that a running git may own (see STALE_LOCK_AGE_MS), as a path; undefined when there is none, or it is abandoned. */
export async function runningGitLock(dir: string): Promise<string | undefined> {
  const gitDir = path.join(dir, '.git');
  const lock = path.join(gitDir, 'index.lock');
  let mtimeMs: number;
  try {
    ({ mtimeMs } = await spaceFs.lstat(lock));
  } catch (err) {
    rethrowRefusal(err);
    return ['ENOENT', 'ENOTDIR'].includes((err as NodeJS.ErrnoException).code ?? '') ? undefined : lock;
  }
  const now = await volumeNow(gitDir).catch(unlessRefused(undefined));
  return now !== undefined && now - mtimeMs >= STALE_LOCK_AGE_MS ? undefined : lock;
}

/** What else a killed git (or a killed merge of Folio's) can leave. Throws when the repository cannot be read. */
async function settleInterrupted(space: string, dir: string, gitDir: string, warn: (text: string) => void): Promise<void> {
  // Restricted pages set aside for a merge that never finished go back first (as in cluster recovery).
  const { restored, trackedCollisions } = await git.recoverHeld(dir);
  if (restored.length) warn(`put back ${restored.length} file(s) set aside by an interrupted merge`);
  if (trackedCollisions.length) await gitRestricted.settleCollisions(space, dir, await git.heldRootFor(dir), trackedCollisions);
  await runGit(dir, ['rev-parse', '--verify', 'HEAD']);
  const unmerged = await runGit(dir, ['ls-files', '-u', '-z']); // also proves the index is readable
  if (!(await present(path.join(gitDir, 'MERGE_HEAD')))) return;
  if (!unmerged) return warn('a merge was interrupted before its commit, the next commit completes it');
  // What the sync would have done had it lived: record the conflicts (the ledger blocks the push), commit as they are.
  await git.recordMergeConflicts(dir);
  await git.commitConflictState(dir);
  warn('committed an interrupted merge with its conflicts, to be resolved like any other');
}

/** A git that may be the merge still works there, or another Folio may run one: nothing can be settled, nor reset, until that has ended. */
export class MergeStillRunning extends Error {
  constructor() {
    super('a merge was interrupted and a git process may still be working in this repository; it is settled once that has ended');
  }
}

/** How long a recovery waits for a git that is just ending. */
const RUNNING_WAIT_MS = 3_000;
/** After a recovery that did not succeed, scans and background syncs do not repeat it for this long: each attempt stops the saves of the space. */
export const RECOVERY_PAUSE_MS = 60_000;

/** The last unsuccessful recovery of a repository, by the marker it was about. */
const failedRecoveries = new Map<string, { writtenAt: number; at: number; running: boolean }>();

/**
 * Finishes or undoes a merge of Folio's that was cut short (git.settleInterruptedMerge), puts back what was set aside for
 * it, and only then drops its marker. While that cannot be done nothing may be committed, scanned or put back: it returns
 * `left` (the cause is in the log), or throws MergeStillRunning.
 * The caller holds the space's git lock, so no other merge of Folio's runs; a git that outlived its Folio may.
 * `signal`: when it aborts, the merge is `left` for a later attempt, which goes on from there.
 * `force`: somebody asked for it, or it is the first attempt; others keep RECOVERY_PAUSE_MS between them.
 */
export async function recoverInterruptedMerge(space: string, dir: string, { force = false, signal }: { force?: boolean; signal?: AbortSignal } = {}): Promise<git.InterruptedMerge> {
  const marker = await git.mergeMarker(dir);
  if (!marker) {
    failedRecoveries.delete(dir);
    return 'none';
  }
  const check = () => {
    if (!mayWrite()) throw new Error('this instance does not hold the cluster lease');
  };
  check();
  const last = failedRecoveries.get(dir);
  const soon = !force && last?.writtenAt === marker.writtenAt && performance.now() - last.at < RECOVERY_PAUSE_MS;
  if (soon && !last.running) return 'left';
  const failed = (running: boolean) => void failedRecoveries.set(dir, { writtenAt: marker.writtenAt, at: performance.now(), running });

  const gitDir = path.dirname(marker.file);
  if (await mergeMayRun(dir, gitDir, marker, soon ? 0 : RUNNING_WAIT_MS)) {
    failed(true);
    throw new MergeStillRunning();
  }
  const collab = await import('./collab.js');
  try {
    // Without resumeClosed: a room that closes during recovery stores only its snapshot (like resetSpaceToRemote),
    // so it cannot write unfinished merge text back over a rolled-back file; on reopen bindState takes the recovered file.
    const merge = await collab.withSpaceSavesPaused(space, async () => {
      const stamp = new Date().toISOString().replace(/[:.]/g, '-');
      for (const lock of await lockFilesUnder(gitDir, OTHER_LOCKS)) {
        check();
        if (!(await quarantineLock(gitDir, lock, stamp))) continue;
        // eslint-disable-next-line no-console
        console.warn(`[git-locks] ${space}: removed ${path.relative(gitDir, lock)}, left by an interrupted merge (kept in folio-stale-locks)`);
      }
      const settled = await git.settleInterruptedMerge(dir, check, signal);
      if (settled === 'left') return settled;
      check();
      await gitRestricted.settleLeftovers(space, dir);
      check();
      await git.clearMergeMarker(dir);
      return settled;
    });
    if (merge === 'left') failed(false);
    else failedRecoveries.delete(dir);
    return merge;
  } catch (err) {
    rethrowRefusal(err);
    check();
    // eslint-disable-next-line no-console
    console.error(`[git-locks] ${space}: an interrupted merge could not be settled:`, err);
    failed(false);
    return 'left';
  }
}

/**
 * Whether the merge of `marker` may still be running. A git of this host is seen. One in another container is not: then
 * the marker names another host, and only its age tells, unless the lock in Redis (or the lease) proves that the other
 * Folio is not at work.
 */
async function mergeMayRun(dir: string, gitDir: string, marker: { file: string; writtenAt: number }, waitMs: number): Promise<boolean> {
  // No git Folio starts runs longer than the age of a stale lock.
  const young = async () => (await volumeNow(gitDir)) - marker.writtenAt < STALE_LOCK_AGE_MS;
  if (!cluster.isClusterMode() && !isRedisReady()) {
    const owner = await git.mergeOwner(marker.file);
    if (owner && owner.host !== git.THIS_FOLIO.host && (await young())) return true;
  }
  const deadline = performance.now() + waitMs;
  for (;;) {
    const running = await gitProcessIn([dir, gitDir], isReader);
    if (running === 'none') return false;
    // One that cannot be told may be a process of somebody else that is just ending: asked again, too.
    if (performance.now() >= deadline) return running === 'running' || (await young());
    await new Promise((resolve) => setTimeout(resolve, 200));
  }
}

/** How long the undo of one space, and of all of them, may hold up a start or a takeover. */
const RECOVERY_BUDGET_MS = 60_000;
const RECOVERY_TOTAL_MS = 120_000;
let recoveryBudgetMs = RECOVERY_BUDGET_MS;

export function __setRecoveryBudgetForTests(ms: number = RECOVERY_BUDGET_MS): void {
  recoveryBudgetMs = ms;
}

/** For the recovery a scan starts: somebody waits for it. A background sync has no such limit. */
export const recoveryLimit = (): AbortSignal => AbortSignal.timeout(recoveryBudgetMs);

/** A takeover left the merge of this repository unsettled (cluster/recovery.ts): its scans need not try at once again. */
export async function noteRecoveryFailed(dir: string): Promise<void> {
  const marker = await git.mergeMarker(dir);
  if (marker) failedRecoveries.set(dir, { writtenAt: marker.writtenAt, at: performance.now(), running: false });
}

/** Hands out the time for each space in turn; what is not done by then goes on in the background (a scan, a sync). */
export function recoveryBudget(): () => AbortSignal {
  const started = performance.now();
  return () => AbortSignal.timeout(Math.max(1, Math.min(recoveryBudgetMs, Math.round(RECOVERY_TOTAL_MS - (performance.now() - started)))));
}

/** Start-up pass over every space, before this process runs git in any of them. Hot standby does this at acquisition (cluster/recovery.ts). */
export async function releaseStaleLocksAtBoot(slugs: readonly string[]): Promise<void> {
  const budget = recoveryBudget();
  for (const slug of slugs) {
    await withGitSpaceLock(slug, async () => {
      if ((await recoverInterruptedMerge(slug, path.join(REPOS_DIR, slug), { force: true, signal: budget() })) === 'left') return;
      await releaseStaleLocks(slug);
      // Before the boot scan: it must not read a pushed file as the restricted page it collided with.
      await gitRestricted.settleLeftovers(slug, path.join(REPOS_DIR, slug));
    }).catch((err: Error) => {
      // eslint-disable-next-line no-console
      console.warn(`[git-locks] ${slug}: not checked at start: ${err.message}`);
    });
  }
}
