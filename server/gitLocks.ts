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
import type { Doc as YDoc } from 'yjs';
import { execFile } from 'node:child_process';
import * as fs from 'node:fs/promises';
import * as path from 'node:path';
import { promisify } from 'node:util';
import * as cluster from './cluster/index.js';
import { runGit } from './cluster/gitExec.js';
import { withGitSpaceLock } from './db/redis.js';
import * as git from './git.js';
import * as gitRestricted from './gitRestricted.js';
import { REPOS_DIR } from './reposDir.js';

export const STALE_LOCK_AGE_MS = 15 * 60_000;

const execFileAsync = promisify(execFile);

/** Every `*.lock` (and `packed-refs.new`) of a git dir, except under the top-level folders in `skip`. Symlinks are not followed. */
export async function lockFilesUnder(gitDir: string, skip: readonly string[]): Promise<string[]> {
  const out: string[] = [];
  const walk = async (abs: string, depth: number): Promise<void> => {
    const entries = await fs.readdir(abs, { withFileTypes: true }).catch((err) => {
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
  await fs.mkdir(quarantine, { recursive: true });
  const flat = path.relative(gitDir, lock).split(path.sep).join('__');
  return fs.rename(lock, path.join(quarantine, `${flat}.${stamp}`)).then(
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

const real = (p: string): Promise<string> => fs.realpath(p).catch(() => path.resolve(p));

/** Null: no repository here, or a `.git` that cannot be shown to belong to this folder. */
async function gitDirsOf(space: string, dir: string): Promise<GitDirs | null> {
  const dotGit = path.join(dir, '.git');
  const st = await fs.lstat(dotGit).catch((err) => {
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
  const target = /^gitdir: (.+)$/m.exec(await fs.readFile(dotGit, 'utf8'))?.[1]?.trim();
  if (!target) return leftAlone('.git is not a gitdir pointer');
  const own = path.resolve(dir, target);
  const read = (name: string) => fs.readFile(path.join(own, name), 'utf8').then((s) => s.trim(), () => null);
  const commondir = await read('commondir');
  if (commondir !== null) {
    // A linked worktree: `gitdir` inside points back at the `.git` file that may use it.
    const back = await read('gitdir');
    if (back === null || (await real(path.resolve(own, back))) !== (await real(dotGit))) return leftAlone(`${own} belongs to another worktree`);
    return { own, shared: path.resolve(own, commondir) };
  }
  // A submodule or separate git dir: its config names the work tree it serves.
  const worktree = await runGit(dir, ['config', '--file', path.join(own, 'config'), '--get', 'core.worktree']).then((s) => s.trim(), () => '');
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

/** The variables that point git at a repository from anywhere. */
const GIT_PATH_ENV = /^GIT_(DIR|WORK_TREE|COMMON_DIR|INDEX_FILE)=/;

/**
 * Is a git process visible to us working inside one of `dirs`, by its working folder or by a path it was given
 * (`--git-dir`, `GIT_DIR`; relative to that folder)? `/proc` on Linux, `ps` and `lsof` elsewhere (no environment there).
 */
async function gitProcessIn(dirs: readonly string[]): Promise<Found> {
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
      for (const pid of await fs.readdir('/proc')) {
        if (!/^\d+$/.test(pid)) continue;
        const comm = await fs.readFile(`/proc/${pid}/comm`, 'utf8').catch(() => '');
        if (!isGitCommand(comm)) continue;
        try {
          const cwd = await fs.readlink(`/proc/${pid}/cwd`);
          if (inside(cwd)) return 'running';
          const argv = (await fs.readFile(`/proc/${pid}/cmdline`, 'utf8')).split('\0').slice(1);
          const env = (await fs.readFile(`/proc/${pid}/environ`, 'utf8')).split('\0').filter((v) => GIT_PATH_ENV.test(v));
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
        if (cwd === undefined) unknown ||= alive(Number(m[1]));
        else if (inside(cwd)) return 'running';
        else {
          const command = await execFileAsync('ps', ['-o', 'command=', '-p', m[1]]).then((r) => r.stdout.trim(), () => '');
          if (await pointsInside(cwd, command.split(/\s+/).slice(1))) return 'running';
        }
      }
    }
  } catch {
    return 'unknown';
  }
  return unknown ? 'unknown' : 'none';
}

/** "Now" by the clock that stamped the lock files. */
async function volumeNow(gitDir: string): Promise<number> {
  const probe = path.join(gitDir, `folio-clock.${process.pid}`);
  await fs.writeFile(probe, '.');
  try {
    return (await fs.stat(probe)).mtimeMs;
  } finally {
    await fs.rm(probe, { force: true });
  }
}

const ageText = (ms: number): string => {
  const s = Math.round(ms / 1000);
  return s < 120 ? `${s}s` : s < 7200 ? `${Math.round(s / 60)}m` : `${Math.round(s / 3600)}h`;
};

const present = (p: string): Promise<boolean> => fs.lstat(p).then(() => true, () => false);

/** Not searched for locks; `worktrees` and `modules` hold those of other work trees. */
const OTHER_LOCKS = ['objects', 'folio-stale-locks', 'folio-held', 'folio-quarantine', 'worktrees', 'modules', 'lfs'];

const mayWrite = (): boolean => !cluster.isClusterMode() || cluster.getHeldLease() !== null;

/**
 * Moves the abandoned lock files of one space aside, then finishes what the killed git left half done, without
 * resetting or checking out anything: uncommitted edits stay in the work tree for the next ordinary commit. The
 * caller holds the space's git lock. Returns the locks moved (paths inside the git dir). Never throws.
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
      const st = await fs.lstat(lock).catch(() => null);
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
      if (!mayWrite() || (await fs.lstat(lock).then((s) => s.mtimeMs, () => null)) !== mtime) continue;
      if (!(await quarantineLock(gitDir, lock, stamp))) continue;
      moved.push(rel);
      warn(`removed abandoned lock ${rel}, ${ageText(age)} old (kept in folio-stale-locks)`);
    }
    if (moved.length > 0 && mayWrite()) await settleInterrupted(space, dir, gitDir, warn);
  } catch (err) {
    // eslint-disable-next-line no-console
    console.error(`[git-locks] ${space}: could not check or repair the repository:`, err);
  }
  return moved;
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

/**
 * Finishes or undoes a merge of Folio's that was cut short (git.settleInterruptedMerge), puts back what was set aside for
 * it, and only then drops its marker. Throws, or returns `left`, while that cannot be done: nothing may be committed, scanned
 * or put back until then.
 * The caller holds the space's git lock, so no other merge of Folio's runs; a git that outlived its Folio may.
 */
export async function recoverInterruptedMerge(space: string, dir: string): Promise<git.InterruptedMerge> {
  const marker = await git.mergeMarker(dir);
  if (!marker) return 'none';
  const check = () => {
    if (!mayWrite()) throw new Error('this instance does not hold the cluster lease');
  };
  check();
  const gitDir = path.dirname(marker.file);
  const running = await gitProcessIn([dir, gitDir]);
  // No git Folio starts runs longer than the age of a stale lock.
  if (running === 'running' || (running === 'unknown' && (await volumeNow(gitDir)) - marker.writtenAt < STALE_LOCK_AGE_MS)) {
    throw new Error('a merge was interrupted and a git process may still be working in this repository; it is settled once that has ended');
  }
  const collab = await import('./collab.js');
  const closed = new Map<string, YDoc>();
  try {
    return await collab.withSpaceSavesPaused(
      space,
      async () => {
        const stamp = new Date().toISOString().replace(/[:.]/g, '-');
        for (const lock of await lockFilesUnder(gitDir, OTHER_LOCKS)) {
          check();
          if (!(await quarantineLock(gitDir, lock, stamp))) continue;
          // eslint-disable-next-line no-console
          console.warn(`[git-locks] ${space}: removed ${path.relative(gitDir, lock)}, left by an interrupted merge (kept in folio-stale-locks)`);
        }
        const merge = await git.settleInterruptedMerge(dir, check);
        if (merge === 'left') return merge;
        check();
        await gitRestricted.settleLeftovers(space, dir);
        check();
        await git.clearMergeMarker(dir);
        return merge;
      },
      { resumeClosed: closed },
    );
  } finally {
    if (closed.size > 0) {
      if (mayWrite()) await collab.saveClosedRooms(closed);
      else collab.releaseClosedRooms(closed);
    }
  }
}

/** Start-up pass over every space, before this process runs git in any of them. Hot standby does this at acquisition (cluster/recovery.ts). */
export async function releaseStaleLocksAtBoot(slugs: readonly string[]): Promise<void> {
  for (const slug of slugs) {
    await withGitSpaceLock(slug, async () => {
      if ((await recoverInterruptedMerge(slug, path.join(REPOS_DIR, slug))) === 'left') return;
      await releaseStaleLocks(slug);
      // Before the boot scan: it must not read a pushed file as the restricted page it collided with.
      await gitRestricted.settleLeftovers(slug, path.join(REPOS_DIR, slug));
    }).catch((err: Error) => {
      // eslint-disable-next-line no-console
      console.warn(`[git-locks] ${slug}: not checked at start: ${err.message}`);
    });
  }
}
