/**
 * Round 19 point 6-api: GET /api/git/tree — lists a remote repo's
 * SUBDIRECTORIES at a given path, BEFORE any space exists for it (feeds the
 * create-space dialog's lazy directory-tree rootPath picker, round 19 SHELL
 * point 6-ux). There's no space yet at this point — server/storage.ts's own
 * clones live in data/repos/<slug>, keyed by an ALREADY-CREATED space — so
 * this has to talk to the remote directly, same as POST /api/git/branches
 * (git.ts's listRemoteBranches: no space, no data/repos/ involvement at all).
 *
 * Directory listing (unlike branch listing) genuinely needs a real clone —
 * `git ls-remote` only ever returns refs, never a tree; `git archive
 * --remote` would avoid a clone entirely, but GitHub/GitLab both disable the
 * upload-archive service over smart HTTP for security reasons, so it isn't a
 * viable cross-provider option. Decision (see server report for the
 * reasoning in full):
 *  - a BARE, SHALLOW (--depth 1), SINGLE-BRANCH clone into a temp dir — no
 *    working-tree checkout, only that one commit's objects;
 *  - `git ls-tree -d --name-only <branch>:<path>` reads directory NAMES
 *    straight out of that one commit's tree object, no filesystem walk;
 *  - the clone is CACHED per (repoUrl, branch) for ~10 minutes (DEV-PLAN's
 *    own suggestion): the dialog's lazy tree calls this endpoint once per
 *    expanded folder, so without a cache every click would re-clone the same
 *    repo from scratch. A cache HIT only re-runs the fast, local, no-network
 *    ls-tree call for the new path; only a MISS re-clones. Sliding TTL:
 *    every hit reschedules the eviction, so a user actively browsing keeps
 *    the clone alive instead of it expiring mid-session.
 *  - concurrent requests for the SAME (repoUrl, branch) share one in-flight
 *    clone (the cache stores the Promise, not just the eventual directory)
 *    instead of racing to clone the same repo twice.
 *  - each cache entry's temp directory is removed from disk when the entry
 *    is evicted — TTL expiry, explicit invalidateGitTreeCache(), or process
 *    shutdown via stopGitTreeCache() (wired into server/index.ts's
 *    shutdown(), same precedent as gitSync.ts's stopAllPeriodicFetch()).
 *
 * A real provider's smart-HTTP backend (GitHub/GitLab/Bitbucket/self-hosted
 * GitLab/Gitea/...) supports shallow clones fine. The one transport
 * confirmed to NOT support it is git's own "dumb http" static-file protocol
 * (verified directly against a real bare repo: "fatal: dumb http transport
 * does not support shallow capabilities") — a legacy setup serving bare
 * repos as plain static files with no smart backend at all. Rather than
 * fail outright for that one rare case, a clone that fails with exactly
 * that message is retried once as a full (non-shallow) clone.
 */
import * as fs from 'node:fs/promises';
import * as os from 'node:os';
import * as path from 'node:path';
import { createHash, randomUUID } from 'node:crypto';
import { spawnGit } from './cluster/gitExec.js';
import { assertRemoteAllowed, GitError, gitErrorOf, remoteAuthEnv } from './git.js';
import { ensureAskpassScript } from './gitCredentials.js';

// Shallow/bare clones of a repo the user is actively picking a folder from in
// a dialog: generous enough for a real (if slow) remote, but this is an
// interactive call, not a background job -- deliberately shorter than
// git.ts's general GIT_TIMEOUT_MS (60s), longer than its BRANCHES_TIMEOUT_MS
// (15s, ls-remote-only -- no object transfer at all, so it can afford to be
// stricter than a clone that actually moves data).
const CLONE_TIMEOUT_MS = 30_000;
// Purely local (already-cloned bare repo, no network) -- generous only
// because a huge single commit's tree can, in principle, be large.
const LS_TREE_TIMEOUT_MS = 10_000;

/** ~10 minutes, per DEV-PLAN round 19's own suggestion. Overridable per-call ONLY for tests (see invalidateGitTreeCache for the non-time-based alternative tests use instead, where possible). */
const DEFAULT_CACHE_TTL_MS = 10 * 60_000;

async function execGitTree(cwd: string, args: string[], env: NodeJS.ProcessEnv | undefined, timeoutMs: number): Promise<{ stdout: string; stderr: string }> {
  try {
    return await spawnGit({ cwd, args, env, timeoutMs });
  } catch (err) {
    throw gitErrorOf(args, err);
  }
}

/** Thrown when `path` doesn't resolve to a DIRECTORY in that branch's tree (typo, a file path, or genuinely absent). The route maps this specifically to a 404 -- distinct from every other failure (bad url/branch/auth/unreachable host), which maps to a 400. */
export class GitTreePathNotFoundError extends Error {
  constructor(relPath: string) {
    super(`path not found: ${relPath || '(root)'}`);
    this.name = 'GitTreePathNotFoundError';
  }
}

interface CacheEntry {
  dirPromise: Promise<string>;
  timer: ReturnType<typeof setTimeout>;
  ttlMs: number;
}

const cache = new Map<string, CacheEntry>();

/** Shared start of the keys of every cached clone of (repoUrl, branch). */
function cacheKeyPrefix(repoUrl: string, branch: string): string {
  return `${JSON.stringify([repoUrl, branch])}|`;
}

/**
 * A clone answers only the person who made it, with the credential they used: without them in the key, the folder names
 * of a private repository listed with one person's token were served to anyone who knew its address and branch.
 */
function cacheKey(repoUrl: string, branch: string, token: string | undefined, userId: string | undefined): string {
  const credential = token ? createHash('sha256').update(token).digest('hex') : null;
  return cacheKeyPrefix(repoUrl, branch) + JSON.stringify([userId ?? null, credential]);
}

async function rmDir(dir: string): Promise<void> {
  await fs.rm(dir, { recursive: true, force: true }).catch(() => {});
}

function scheduleEviction(key: string): ReturnType<typeof setTimeout> {
  const entry = cache.get(key)!;
  return setTimeout(() => {
    cache.delete(key);
    void entry.dirPromise.then(rmDir, () => {});
  }, entry.ttlMs);
}

/**
 * Clones `repoUrl`@`branch` (bare, shallow, single-branch) into a fresh temp
 * dir, or reuses an already-cached one for this exact (repoUrl, branch, user, token)
 * (sliding TTL: reused on every hit). Validates repoUrl through git.ts's
 * shared assertRemoteAllowed -- same guard, same opt-in local-path escape
 * hatch (__allowLocalRepoPathsForTests) the clone family uses, so this stays
 * directly testable against a plain local bare-repo path while a REQUEST can
 * never reach one. Cloning an arbitrary local path here leaks that repo's
 * directory names, which is the same hole as QA-3's P0, just narrower; the
 * route's own validateRepoUrl call is the primary guard, this is the backstop.
 */
async function cachedCloneDir(repoUrl: string, branch: string, token: string | undefined, userId: string | undefined, ttlMs: number): Promise<string> {
  assertRemoteAllowed(repoUrl);
  const key = cacheKey(repoUrl, branch, token, userId);
  const existing = cache.get(key);
  if (existing) {
    clearTimeout(existing.timer); // sliding TTL: an active browsing session keeps the clone alive
    existing.timer = scheduleEviction(key);
    return existing.dirPromise;
  }

  const dir = path.join(os.tmpdir(), `folio-git-tree-${randomUUID()}`);
  const clonePromise = (async () => {
    const env = await remoteAuthEnv(token ? await ensureAskpassScript() : undefined, undefined, token, repoUrl);
    try {
      await execGitTree('.', ['clone', '--bare', '--depth', '1', '--branch', branch, '--single-branch', repoUrl, dir], env, CLONE_TIMEOUT_MS);
    } catch (err) {
      if (err instanceof GitError && /dumb http transport does not support shallow/i.test(err.stderr)) {
        // Confirmed real behavior (see module doc comment) -- one legacy transport
        // that can't do shallow at all. Retry once, full history, same dest dir.
        await rmDir(dir);
        await execGitTree('.', ['clone', '--bare', '--branch', branch, '--single-branch', repoUrl, dir], env, CLONE_TIMEOUT_MS);
      } else {
        throw err;
      }
    }
    return dir;
  })();

  cache.set(key, { dirPromise: clonePromise, timer: undefined as unknown as ReturnType<typeof setTimeout>, ttlMs });
  cache.get(key)!.timer = scheduleEviction(key);

  try {
    return await clonePromise;
  } catch (err) {
    // A failed clone must never be cached as if it had succeeded -- remove it
    // immediately so the very next call gets a clean retry instead of a
    // rethrown cached rejection for the rest of the TTL window.
    const entry = cache.get(key);
    if (entry && entry.dirPromise === clonePromise) {
      clearTimeout(entry.timer);
      cache.delete(key);
    }
    await rmDir(dir);
    throw err;
  }
}

/**
 * Lists the subdirectory NAMES (not full paths) directly inside `relPath`,
 * sorted — the GitRepoTreeResponse shape (shared/contracts.ts). `token`, if
 * given, authenticates the clone via the same one-off GIT_ASKPASS +
 * FOLIO_ONEOFF_TOKEN wiring git.ts's listRemoteBranches uses (never written
 * to disk, never logged, scoped to this one child process only).
 *
 * Throws GitTreePathNotFoundError if `relPath` doesn't resolve to a
 * directory on that branch (typo, a file path, or a path that simply
 * doesn't exist); throws GitError for anything else (bad branch, auth
 * failure, unreachable host) — the route maps each to a different status.
 *
 * `cacheTtlMs` is a test-only seam (defaults to ~10 minutes always in
 * production callers) — see invalidateGitTreeCache for the non-time-based
 * alternative most cache-behavior tests use instead.
 */
export async function listRepoTreeDirs(
  repoUrl: string,
  branch: string,
  relPath: string,
  token?: string,
  userId?: string,
  cacheTtlMs: number = DEFAULT_CACHE_TTL_MS,
): Promise<string[]> {
  const cleanPath = relPath.replace(/^\/+/, '').replace(/\/+$/, '');
  const spec = `${branch}:${cleanPath}`;
  // Defense in depth: `spec` travels to `git ls-tree` as ONE standalone
  // positional argv element (never shell-interpolated -- an
  // args array throughout this module) -- but if it started with "-", git's
  // OWN arg parser could still mistake it for a flag rather than the
  // tree-ish it's meant to be. branch is the only piece that can put a "-"
  // at position 0 of `spec` (an empty/absent path never does, and `path`
  // itself never reaches position 0 -- it's always preceded by "branch:").
  if (spec.startsWith('-')) throw new Error('invalid branch name');

  const dir = await cachedCloneDir(repoUrl, branch, token, userId, cacheTtlMs);
  try {
    const { stdout } = await execGitTree(dir, ['ls-tree', '-d', '--name-only', spec], undefined, LS_TREE_TIMEOUT_MS);
    return stdout
      .split('\n')
      .map((l) => l.trim())
      .filter(Boolean)
      .sort();
  } catch (err) {
    if (err instanceof GitError && /not a valid object name|not a tree object/i.test(err.stderr)) {
      throw new GitTreePathNotFoundError(relPath);
    }
    throw err;
  }
}

/** Test-only: forces the NEXT call for this (repoUrl, branch) to re-clone rather than reuse the cache -- e.g. after mutating the "remote" mid-test to prove a cache hit really did skip re-cloning. Harmless to call from ops tooling too, if a cached clone is ever suspected stale. */
export function invalidateGitTreeCache(repoUrl: string, branch: string): void {
  const prefix = cacheKeyPrefix(repoUrl, branch);
  for (const [key, existing] of cache) {
    if (!key.startsWith(prefix)) continue;
    clearTimeout(existing.timer);
    cache.delete(key);
    void existing.dirPromise.then(rmDir, () => {});
  }
}

/** Cancels every pending eviction timer and removes every cached clone's temp dir immediately -- called from server/index.ts's shutdown() so a killed process doesn't leak temp directories under os.tmpdir(), same precedent as gitSync.ts's stopAllPeriodicFetch()/flushAllPendingSyncs(). A clone still in-flight at shutdown is allowed to settle (or fail, e.g. from the same SIGTERM reaching the git child process) before its dir is cleaned up; if it never settles, that one temp dir is left for the OS/next boot -- accepted, same class of risk as any killed child process. */
export async function stopGitTreeCache(): Promise<void> {
  const entries = [...cache.values()];
  cache.clear();
  for (const e of entries) clearTimeout(e.timer);
  await Promise.all(entries.map((e) => e.dirPromise.then(rmDir, () => {})));
}
