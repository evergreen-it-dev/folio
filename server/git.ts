/**
 * Git operations (round 3 "git-native spaces"). Every call shells out to the
 * system `git` via cluster/gitExec.ts with an args ARRAY — never a shell string, so
 * nothing a user supplies (branch name, path, message) can be interpreted
 * by a shell. All ops that touch a space's working tree are expected to be
 * called from inside that space's Redis advisory lock (server/db/redis.ts's
 * withSpaceLock) by the caller (server/storage.ts / server/gitSync.ts).
 */
import { randomUUID } from 'node:crypto';
import type { Stats } from 'node:fs';
import { hostname } from 'node:os';
import path from 'node:path';

/**
 * Never staged: server/atomicWrite.ts's temp files (writeFileAtomic, writeFileAtomicExclusive)
 * (`.<file>.<pid>.<random>.tmp`). One only outlives its write when the process
 * died mid-write, and must not reach a commit then; the next space scan removes it.
 */
export const ATOMIC_TEMP_PATHSPEC = ':(exclude,glob)**/.*.tmp';
// After `add -A` everything else is staged, so "anything to commit" is asked
// with --untracked-files=no: an excluded temp file alone must not start a
// commit with nothing in it.
import { appendFile, assertPathAllowed, lstat, mkdir, open, readFile, readdir, readlink, rename, rm, rmdir, stat, unlink, writeFile } from './cluster/spaceFs.js';
import type { PageHistoryEntry } from '../shared/contracts.js';
import { hasUrlUserinfo, redactUrlUserinfo } from '../shared/redactUrl.js';
import { GIT_MAX_BUFFER_BYTES, GIT_TIMEOUT_MS, runGitBytes, spawnGit, type GitExecFailure } from './cluster/gitExec.js';
import * as cluster from './cluster/index.js';
import { rethrowRefusal, SpaceOwnershipLostError, unlessRefused } from './cluster/spaceContext.js';
import { badRequest } from './errors.js';
import { ensureAskpassScript, spaceTokenEnv } from './gitCredentials.js';
import { checkGitRemote } from './gitRemoteAddress.js';

export { finishRunningGit } from './cluster/gitExec.js';

/** True when cluster mode is enabled and this pod no longer holds the leader lease. */
const leaseLost = (): boolean => cluster.isClusterMode() && cluster.getHeldLease() === null;

/** Committer identity is always Folio's own — DEV-PLAN: never write a real user's identity into the clone's config. Author (a real person) is passed per-call via `--author`/`GIT_AUTHOR_*`. */
const FOLIO_COMMITTER = { name: 'Folio', email: 'folio@instance' };

export interface GitIdentity {
  name: string;
  email: string;
}

export class GitError extends Error {
  constructor(
    public args: string[],
    public stderr: string,
  ) {
    // A repository URL may carry credentials in its userinfo: neither the message nor the kept fields show them.
    super(redactUrlUserinfo(`git ${args.join(' ')} failed: ${stderr.trim() || '(no stderr)'}`));
    this.args = args.map((a) => redactUrlUserinfo(a));
    this.stderr = redactUrlUserinfo(stderr);
    this.name = 'GitError';
  }
}

/** A failed `spawnGit` as the GitError the callers know: git's own words, or why it was stopped. The refusal of a space is thrown as it is. */
export function gitErrorOf(args: string[], err: unknown): GitError {
  if (err instanceof SpaceOwnershipLostError) throw err;
  const e = err as GitExecFailure;
  return new GitError(args, e.stderr?.trim() ? e.stderr : e.message);
}

async function execGit(
  cwd: string,
  args: string[],
  env?: NodeJS.ProcessEnv,
  timeoutMs: number = GIT_TIMEOUT_MS,
  signal?: AbortSignal,
): Promise<{ stdout: string; stderr: string }> {
  signal?.throwIfAborted();
  try {
    return await spawnGit({ cwd, args, env, timeoutMs, signal });
  } catch (err) {
    signal?.throwIfAborted();
    throw gitErrorOf(args, err);
  }
}

/**
 * True only if `dir` has its OWN `.git` entry (directory or, for a worktree/
 * submodule checkout, a file). Deliberately NOT `git rev-parse --git-dir`:
 * that command walks UP through parent directories looking for a `.git`,
 * so for any space dir nested inside a larger git working tree (this whole
 * app's own repo checkout, in dev) it would report "yes, already a repo"
 * by finding the ANCESTOR's .git — causing every git op the caller runs
 * against `dir` (add -A, commit, merge) to silently operate on that
 * ancestor repo instead. A plain fs check has no such ambient discovery.
 */
export async function isGitRepo(dir: string): Promise<boolean> {
  try {
    await stat(path.join(dir, '.git'));
    return true;
  } catch (err) {
    rethrowRefusal(err);
    return false;
  }
}

/** `git init -b main` + a single initial commit (used for the data/spaces -> data/repos layout migration and brand-new empty spaces). No-ops the commit if there's nothing to add. */
export async function initWithCommit(dir: string, message: string): Promise<void> {
  await execGit(dir, ['init', '-b', 'main']);
  await commitAll(dir, message, FOLIO_COMMITTER);
}

/** How long one git call of a folder's first commit may take: `git add` reads every file of a folder nobody measured, attachments included. */
const FIRST_COMMIT_TIMEOUT_MS = 600_000;
/** In the git dir from `git init` until the first commit: a repository Folio created and has not finished, as opposed to one the owner created. */
const FIRST_COMMIT_MARKER = 'folio-first-commit';
/**
 * Usual places of secrets in a dropped-in folder. Written to `.git/info/exclude` of a repository Folio creates, so they
 * stay out of its history and of a remote connected later. A `.gitignore` of the folder outranks it (`!.env` brings one back).
 */
const SECRET_EXCLUDES = ['.env', '.env.*', '!.env.example', '**/.obsidian/plugins/*/data.json', '*.pem', '*.key', '*.p12', '*.pfx', '.npmrc', '.netrc', 'id_rsa', 'id_ed25519'];
/** What a killed first commit (or a killed `git init`) can leave in the git dir. */
const STALE_LOCKS = ['index.lock', 'HEAD.lock', 'refs/heads/main.lock', 'config.lock'];

export interface EnsureRepositoryResult {
  created: boolean;
  /** Folders with a `.git` of their own, left out of the outer repository. */
  nested: string[];
}

/**
 * Gives a folder without a repository one, holding its files as they are in a
 * first commit. The caller holds the space's lock. Left alone: a folder with
 * a `.git` entry (a FILE in a worktree or submodule, a dangling link), unless it
 * is unfinished (isUnfinishedRepository), and a folder whose files an enclosing repository tracks. An enclosing repository
 * that does not know the files (a checkout ignoring its `data/`) does not count,
 * see isGitRepo.
 *
 * A call that is killed or fails half-way leaves the marker behind, and the
 * next call finishes the job. Only "no such file" means "no repository": a
 * volume that cannot be read right now throws.
 */
export async function ensureRepository(dir: string, message: string, signal?: AbortSignal): Promise<EnsureRepositoryResult> {
  signal?.throwIfAborted();
  const untouched: EnsureRepositoryResult = { created: false, nested: [] };
  const gitDir = path.join(dir, '.git');
  const marker = path.join(gitDir, FIRST_COMMIT_MARKER);
  const exists = await entryExists(gitDir);
  const marked = exists && (await entryExists(marker));
  if (marked) {
    // `--git-dir`: in a half-made `.git` git would otherwise walk up and answer for an enclosing repository.
    if (await execGit(dir, ['--git-dir', gitDir, 'rev-parse', '--verify', '-q', 'HEAD'], undefined, undefined, signal).then(Boolean, unlessRefused(false))) {
      // Committed since (the process died before the marker went, or an edit was saved): nothing left to do.
      signal?.throwIfAborted();
      await rm(marker, { force: true });
      return untouched;
    }
    // Left by the git that was killed; no other one runs under the space's lock.
    for (const lock of STALE_LOCKS) {
      signal?.throwIfAborted();
      await rm(path.join(gitDir, lock), { force: true });
    }
  } else if (exists && !(await isUnfinishedRepository(dir))) {
    await execGit(dir, ['--git-dir', gitDir, 'rev-parse', '--git-dir'], undefined, undefined, signal).catch((err: Error) => {
      rethrowRefusal(err);
      signal?.throwIfAborted();
      // eslint-disable-next-line no-console
      console.warn(`[git] ${dir}: .git does not lead to a usable repository, so edits are not committed: ${err.message}`);
    });
    return untouched;
  } else {
    const enclosing = await execGit(dir, ['ls-files', '--', '.'], undefined, undefined, signal).catch(unlessRefused(null)); // fails outside any repository
    if (enclosing?.stdout) {
      // eslint-disable-next-line no-console
      console.warn(`[git] ${dir}: an enclosing repository tracks these files, so no repository is created; edits are committed there`);
      return untouched;
    }
    signal?.throwIfAborted();
    // Not recursive: a missing checkout stays missing. The marker goes before `git init`, so that a start killed
    // anywhere from here on is finished by the next one.
    if (!exists) await mkdir(gitDir);
    await writeFile(marker, '', { signal });
  }
  await prepareOwnRepository(dir, signal);
  const opts = { timeoutMs: FIRST_COMMIT_TIMEOUT_MS, signal };
  const { nested } = await stageAll(dir, opts);
  // Empty when every file is excluded: page history needs a HEAD.
  await commitStaged(dir, message, FOLIO_COMMITTER, { ...opts, allowEmpty: true });
  signal?.throwIfAborted();
  await rm(marker, { force: true });
  return { created: true, nested };
}

/** `git init` and the secret excludes of a repository Folio creates; safe to repeat on a half-made one. */
async function prepareOwnRepository(dir: string, signal?: AbortSignal): Promise<void> {
  await execGit(dir, ['init', '-b', 'main'], undefined, undefined, signal);
  const info = path.join(dir, '.git', 'info');
  signal?.throwIfAborted();
  await mkdir(info, { recursive: true });
  const exclude = path.join(info, 'exclude');
  const lines = new Set((await readFile(exclude, 'utf8').catch(unlessRefused(''))).split('\n'));
  const missing = SECRET_EXCLUDES.filter((line) => !lines.has(line));
  signal?.throwIfAborted();
  if (missing.length) await appendFile(exclude, `\n${missing.join('\n')}\n`);
}

/**
 * A `.git` directory that holds no object and either has no HEAD (an empty or half-made one, which git skips, walking
 * up to an enclosing repository) or still carries the first-commit marker. Not somebody's repository.
 */
export async function isUnfinishedRepository(dir: string): Promise<boolean> {
  const gitDir = path.join(dir, '.git');
  if (!(await entryExists(gitDir)) || !(await lstat(gitDir)).isDirectory()) return false;
  if ((await entryExists(path.join(gitDir, 'HEAD'))) && !(await entryExists(path.join(gitDir, FIRST_COMMIT_MARKER)))) return false;
  const objects = await readdir(path.join(gitDir, 'objects'), { recursive: true, withFileTypes: true }).catch((err: NodeJS.ErrnoException) => {
    if (err.code === 'ENOENT') return [];
    throw err;
  });
  return !objects.some((e) => e.isFile());
}

/** ENOTDIR counts as missing too: the marker's path when `.git` is a file. */
async function entryExists(abs: string): Promise<boolean> {
  return lstat(abs).then(
    () => true,
    (err: NodeJS.ErrnoException) => {
      if (err.code === 'ENOENT' || err.code === 'ENOTDIR') return false;
      throw err;
    },
  );
}

/**
 * An untracked repository appears as a directory in this otherwise file-only list.
 * Leave it to its owner: adding it fails without a HEAD, and walking into it would
 * bypass its local excludes. Recheck at staging in case a folder moved or appeared.
 * Registered submodules are tracked, so they do not appear here.
 *
 * Once files of the folder are tracked (it became a repository later), git lists its
 * new files one by one instead, so the folders above every listed file are looked at too.
 */
async function nestedRepositories(dir: string, opts: StageOptions = {}): Promise<string[]> {
  const { stdout } = await execGit(dir, ['ls-files', '--others', '--exclude-standard', '-z'], undefined, opts.timeoutMs, opts.signal);
  const nested = new Set<string>();
  const seen = new Set<string>();
  for (const listed of stdout.split('\0')) {
    if (listed.endsWith('/')) nested.add(listed.slice(0, -1));
    for (let folder = path.posix.dirname(listed); folder !== '.' && !seen.has(folder); folder = path.posix.dirname(folder)) {
      seen.add(folder);
      // Too long a path to look at from the root is git's to add; it must not stop the commits of the space.
      const isNested = await entryExists(path.join(dir, folder, '.git')).catch((err: NodeJS.ErrnoException) => {
        if (err.code === 'ENAMETOOLONG') return false;
        throw err;
      });
      if (isNested) nested.add(folder);
    }
  }
  const unreported = [...nested].filter((folder) => !reportedNested.has(path.join(dir, folder)));
  if (unreported.length) {
    for (const folder of unreported) reportedNested.add(path.join(dir, folder));
    // eslint-disable-next-line no-console
    console.warn(`[git] ${dir}: skipping nested repositories, their new files are not committed: ${JSON.stringify(unreported)}`);
  }
  return [...nested];
}

/** Nested repositories already logged by this process. */
const reportedNested = new Set<string>();

interface StageOptions {
  timeoutMs?: number;
  signal?: AbortSignal;
}

async function stageAll(dir: string, opts: StageOptions = {}) {
  const set = await prepareStage(dir, opts.signal);
  const nested = await nestedRepositories(dir, opts);
  const skip = nested.map((p) => `:(exclude,literal)${p}`);
  // What is already tracked in there keeps its history; only the new files are left out. Before a first commit nothing
  // is tracked, and git versions refuse `add -u -- .` then.
  if (nested.length && (await execGit(dir, ['ls-files', '--', '.'], undefined, opts.timeoutMs, opts.signal)).stdout) {
    await execGit(dir, ['add', '-u', '--', '.'], undefined, opts.timeoutMs, opts.signal);
  }
  await execGit(dir, ['add', '-A', '--', '.', ATOMIC_TEMP_PATHSPEC, ...skip], undefined, opts.timeoutMs, opts.signal);
  // Again: a `.gitignore` of the repository outranks the exclude block and can bring restricted paths back in.
  if (set && !isEmptySet(set)) await untrackRestricted(dir, set, opts.signal);
  return { set, nested };
}

/** Stages everything and commits if there are changes. Returns whether a commit was made. Committer is always Folio's fixed identity; `author` (a real person, or Folio itself for system commits) is passed via --author, never written to config. */
export async function commitAll(dir: string, message: string, author: GitIdentity, opts: StageOptions = {}): Promise<boolean> {
  await assertNoInterruptedMerge(dir);
  await stageAll(dir, opts);
  return commitStaged(dir, message, author, opts);
}

async function commitStaged(dir: string, message: string, author: GitIdentity, opts: StageOptions & { allowEmpty?: boolean }): Promise<boolean> {
  const run = (args: string[]) => execGit(dir, args, undefined, opts.timeoutMs, opts.signal);
  const { stdout } = await run(['status', '--porcelain', '--untracked-files=no']);
  if (!stdout.trim() && !opts.allowEmpty) return false;
  await run([
    '-c',
    `user.name=${FOLIO_COMMITTER.name}`,
    '-c',
    `user.email=${FOLIO_COMMITTER.email}`,
    'commit',
    ...(opts.allowEmpty ? ['--allow-empty'] : []),
    '--author',
    `${author.name} <${author.email}>`,
    '-m',
    message,
  ]);
  return true;
}

/**
 * Commits ONLY `relPaths` (repo-root-relative POSIX paths; files that exist are
 * staged as they are on disk, missing ones as deletions when git knows them),
 * whatever else is modified or even staged in the working tree. Used by
 * explicit, self-contained commits (the space's `.folio/` settings: "settings:
 * update .folio/site.css") that must never sweep other people's unsaved page
 * edits into a commit with an unrelated message — those keep riding the
 * debounced `folio:update` auto-commit.
 *
 * `git commit --only -- <paths>` builds the commit from HEAD plus exactly those
 * paths, so anything else already staged stays staged and uncommitted. Paths
 * are passed as `:(literal)` pathspecs (no glob magic from a file name).
 * Like commitAll: the committer is Folio, `author` goes to --author, and the
 * caller holds the space's lock. Returns whether a commit was made.
 */
export async function commitPaths(dir: string, relPaths: readonly string[], message: string, author: GitIdentity): Promise<boolean> {
  await assertNoInterruptedMerge(dir);
  const restricted = await restrictedFor(dir);
  const nested = await nestedRepositories(dir);
  const literal = (p: string): string => `:(literal)${p}`;
  const allowed = [...new Set(relPaths.map((p) => p.replace(/^\/+/, '')).filter(Boolean))].filter((p) => !restricted || !isRestrictedPath(restricted, p));
  const inside = allowed.filter((p) => nested.some((folder) => p === folder || p.startsWith(`${folder}/`)));
  const tracked = new Set(inside.length ? (await execGit(dir, ['ls-files', '-z', '--', ...inside.map(literal)])).stdout.split('\0') : []);
  const unique = allowed.filter((p) => !inside.includes(p) || tracked.has(p));
  if (unique.length === 0) return false;
  const present: string[] = [];
  const missing: string[] = [];
  for (const rel of unique) {
    try {
      await stat(path.join(dir, rel));
      present.push(rel);
    } catch (err) {
      rethrowRefusal(err);
      missing.push(rel);
    }
  }
  if (present.length > 0) await execGit(dir, ['add', '-A', '--', ...present.map(literal)]);
  if (missing.length > 0) await execGit(dir, ['rm', '-r', '-q', '--cached', '--ignore-unmatch', '--', ...missing.map(literal)]);

  const { stdout } = await execGit(dir, ['diff', '--cached', '--name-only', '-z', '--no-renames', 'HEAD', '--', ...unique.map(literal)]).catch(
    // A repository without a commit yet has no HEAD to diff against.
    (err) => {
      rethrowRefusal(err);
      return execGit(dir, ['diff', '--cached', '--name-only', '-z', '--no-renames', '--', ...unique.map(literal)]);
    },
  );
  const changed = stdout.split('\0').filter(Boolean);
  if (changed.length === 0) return false;
  await execGit(dir, [
    '-c',
    `user.name=${FOLIO_COMMITTER.name}`,
    '-c',
    `user.email=${FOLIO_COMMITTER.email}`,
    'commit',
    '--author',
    `${author.name} <${author.email}>`,
    '-m',
    message,
    '--only',
    '--',
    ...changed.map(literal),
  ]);
  return true;
}

/**
 * URL hygiene for EVERY path that hands a user-supplied repository URL to
 * git (SSRF/RCE guards): only http(s)/ssh URLs or the scp-like git@host:path
 * form are accepted, everything else is rejected. What that allowlist keeps
 * out, and why each one matters:
 *
 *  - `file:///…` AND a schemeless local path (`/abs`, `./rel`, `../x`,
 *    `~/x`, `C:\…`, plain `foo/bar`) — git treats BOTH as "clone this local
 *    repository". An earlier version of this comment argued that, because
 *    the two are equally dangerous, rejecting one without the other would be
 *    security theatre — and then concluded that the guard therefore
 *    shouldn't be applied to the create-space path at all. That reasoning
 *    got the fix exactly backwards and was the QA-3 P0: any authenticated
 *    user could `POST /api/spaces {repoUrl: "file:///…/data/repos/<someone
 *    else's private space>"}` (or the same path with no scheme at all) and
 *    become admin of a full copy of that space's content. Both forms are
 *    rejected here now, which is what "equally dangerous" actually implies.
 *  - `ext::…` and any other `<helper>::…` remote-helper form — arbitrary
 *    command execution (`ext::sh -c …` is a real git feature, not a
 *    theoretical one). Current git refuses `ext` by default, but that's a
 *    config setting (`protocol.ext.allow`), not a guarantee.
 *  - anything starting with `-`: even inside an execFile args ARRAY (never a
 *    shell string), git's OWN argument parser doesn't know "this came from a
 *    URL field" from "this is a flag", so a leading `-` lets a crafted value
 *    become a git option like `--upload-pack=…` — its own RCE vector.
 *    Verified against the running server: `--upload-pack=/bin/sh` reached
 *    git's argv as an option.
 *
 * Applied at BOTH ends, deliberately (defense in depth):
 *  - at every route that accepts a repoUrl from a request (POST
 *    /api/spaces, POST /api/spaces/:space/connect-git, POST
 *    /api/git/branches, GET /api/git/tree) — that's the trust boundary, and
 *    there it is unconditional;
 *  - inside clone()/isEmptyRemote()/cloneEmptyAndBootstrap()/addRemote()
 *    themselves, so a future caller can't reopen the hole by forgetting the
 *    route-level call.
 *
 * The one legitimate local-path case — tests and ad hoc ops scripts using a
 * plain local bare repo as a stand-in remote — opts in via
 * __allowLocalRepoPathsForTests() below, which no HTTP request can reach.
 */
export function validateRepoUrl(url: string): void {
  if (!url || url.startsWith('-')) throw new Error('invalid repository URL');
  if (/^https?:\/\//i.test(url) || /^ssh:\/\//i.test(url) || /^git@/i.test(url)) return;
  throw new Error('invalid repository URL');
}

/** Shown (400) when a NEW repository URL carries a username or password. */
export const REPO_URL_USERINFO_MESSAGE = 'repository URL must not contain a username or password; put the token in the token field';

/**
 * Rejects a repository URL typed into create-from-repo, connect-git or a remote probe when it carries
 * credentials (`https://user:token@host/x.git`). Only for NEW input: a space whose stored URL already
 * has userinfo keeps syncing, git uses the stored value as is.
 */
export function assertNoRepoUrlUserinfo(url: string): void {
  if (hasUrlUserinfo(url)) throw badRequest(REPO_URL_USERINFO_MESSAGE);
}

/** `ext::`, `transport::`, … — git's remote-helper form, which is command execution by design. */
const REMOTE_HELPER_RE = /^[a-z0-9][a-z0-9+.-]*::/i;

let localRepoPathsAllowed = false;

/**
 * Opt-in escape hatch for the ONE legitimate local-path case: a test (see
 * server/gitNative.test.ts's whole fixture set) or an ad hoc ops script
 * pointing the clone family at a plain local bare repo instead of a real
 * remote. Call it once at the top of such a file.
 *
 * Process-global and write-once-true on purpose: no per-call flag exists
 * that a route handler could accidentally wire to a request field, and no
 * HTTP request can reach this function at all. It additionally refuses to
 * arm in production, so even a stray import can't reopen the hole on a real
 * instance — and it never relaxes the ROUTE-level validateRepoUrl calls,
 * which stay unconditional.
 */
export function __allowLocalRepoPathsForTests(): void {
  if (process.env.NODE_ENV === 'production') throw new Error('local repository paths cannot be enabled in production');
  localRepoPathsAllowed = true;
}

/**
 * The guard the clone family actually calls. Note that even with local paths
 * armed, the two argv-level dangers stay closed: a `-`-prefixed value is a
 * git OPTION rather than a path, and `<helper>::` is command execution —
 * neither is ever a legitimate "local repo standing in for a remote".
 */
export function assertRemoteAllowed(repoUrl: string): void {
  if (!localRepoPathsAllowed) {
    validateRepoUrl(repoUrl);
    return;
  }
  if (!repoUrl || repoUrl.startsWith('-') || REMOTE_HELPER_RE.test(repoUrl)) throw new Error('invalid repository URL');
}

/**
 * Clones a remote into `destDir` (full history — versioning needs it, per
 * DEV-PLAN, so no --depth: page history is read from the git log, and a
 * shallow clone with a single commit would kill it for every imported
 * repository). `askpassScript` + `spaceSlug` wire up
 * GIT_ASKPASS so a stored token (server/gitCredentials.ts)
 * authenticates the clone without ever appearing in argv/logs or being
 * written into the resulting clone's config.
 *
 * `--filter=blob:none` (owner: a space from a large repository "hangs" on
 * creation) — a partial clone: the whole history of COMMITS arrives at once,
 * and blobs are fetched lazily on first access (getPageAtSha and page history
 * work; the first display of an old revision just goes to the remote for the
 * blob). If the server cannot filter, git prints "filtering not recognized by
 * server, ignoring" and silently makes a FULL clone — the degradation is safe
 * by construction. GitLab has supported partial clone since 13.x.
 *
 * The timeout is its own, CLONE_TIMEOUT_MS (5 min), not the general
 * GIT_TIMEOUT_MS (60 s): cloning a large repository legitimately takes more
 * than a minute even with the filter, and it was the 60-second kill of the
 * clone that looked like an endless "Creating…" in the interface.
 */
const CLONE_TIMEOUT_MS = 300_000;

export async function clone(
  repoUrl: string,
  destDir: string,
  branch: string,
  askpassScript?: string,
  spaceSlug?: string,
  onProgress?: (percent: number) => void,
): Promise<void> {
  assertRemoteAllowed(repoUrl);
  const env = await remoteAuthEnv(askpassScript, spaceSlug, undefined, repoUrl);
  assertPathAllowed(destDir); // git runs outside it: spawnGit sees no space
  const args = ['clone', '--progress', '--filter=blob:none', '--branch', branch, '--single-branch', repoUrl, destDir];
  try {
    await spawnGit({
      cwd: '.',
      args,
      env,
      timeoutMs: CLONE_TIMEOUT_MS,
      onStderrChunk: onProgress
        ? (text) => {
            for (const match of text.matchAll(/(?:Receiving objects|Resolving deltas):\s*(\d+)%/g)) {
              onProgress(Math.max(1, Math.min(100, Number(match[1]))));
            }
          }
        : undefined,
    });
  } catch (err) {
    throw gitErrorOf(args, err);
  }
}

/**
 * True if the remote has zero refs — a brand-new empty repo. Checked via
 * `git ls-remote` BEFORE attempting a `--branch`-scoped clone: that clone
 * fails outright against an empty remote ("fatal: Remote branch main not
 * found in upstream origin", exit 128), and parsing that error text would
 * be brittle across git versions/locales. An empty `ls-remote` is a clean,
 * version-independent signal instead. A genuinely bad URL/auth failure
 * still throws GitError here exactly as it would from `clone`.
 */
export async function isEmptyRemote(repoUrl: string, askpassScript?: string, spaceSlug?: string, oneoffToken?: string): Promise<boolean> {
  assertRemoteAllowed(repoUrl);
  const env = await remoteAuthEnv(askpassScript, spaceSlug, oneoffToken, repoUrl);
  const { stdout } = await execGit('.', ['ls-remote', repoUrl], env);
  return stdout.trim() === '';
}

/**
 * Clones a remote that `isEmptyRemote()` already confirmed is empty, then
 * bootstraps it: creates `branch` (explicitly, regardless of whatever
 * default branch name the clone itself landed on), writes a root
 * README.md, commits, and pushes -u so the branch exists on the remote too.
 * Author is always Folio's own identity — same precedent as
 * `initWithCommit`: the very first scaffolding commit of a space is a
 * system action, not attributed to whichever user happened to click
 * "create".
 */
export async function cloneEmptyAndBootstrap(
  repoUrl: string,
  destDir: string,
  branch: string,
  readmeContent: string,
  askpassScript?: string,
  spaceSlug?: string,
): Promise<void> {
  assertRemoteAllowed(repoUrl);
  const env = await remoteAuthEnv(askpassScript, spaceSlug, undefined, repoUrl);
  assertPathAllowed(destDir);
  await execGit('.', ['clone', repoUrl, destDir], env);
  await execGit(destDir, ['checkout', '-b', branch]);
  await writeFile(path.join(destDir, 'README.md'), readmeContent, 'utf8');
  await commitAll(destDir, 'init: bootstrap content repo', FOLIO_COMMITTER);
  await execGit(destDir, ['push', '-u', 'origin', branch], env);
}

const BRANCHES_TIMEOUT_MS = 15_000;

export interface RemoteBranchesRaw {
  branches: string[];
  defaultBranch: string | null;
}

/**
 * Lists a remote's branches WITHOUT cloning — one `git ls-remote --symref`
 * call gets both the symref (-> default branch) and every `refs/heads/*`
 * (tags and anything else under refs/ are filtered out) in one round trip,
 * rather than two separate `ls-remote` invocations. Sorted, default branch
 * first if it's among them.
 *
 * `token`, if given, rides a GIT_ASKPASS + a FOLIO_ONEOFF_TOKEN env var
 * scoped to this ONE child process only — it is never written to disk,
 * never logged, and never appears in argv.
 */
export async function listRemoteBranches(repoUrl: string, token?: string): Promise<RemoteBranchesRaw> {
  validateRepoUrl(repoUrl);
  const env = await remoteAuthEnv(token ? await ensureAskpassScript() : undefined, undefined, token, repoUrl);
  const { stdout } = await execGit('.', ['ls-remote', '--symref', repoUrl], env, BRANCHES_TIMEOUT_MS);

  let defaultBranch: string | null = null;
  const branches: string[] = [];
  for (const line of stdout.split('\n')) {
    if (!line.trim()) continue;
    if (line.startsWith('ref: ')) {
      // "ref: refs/heads/<name>\tHEAD"
      const m = /^ref:\s+refs\/heads\/(\S+)\s+HEAD$/.exec(line.trim());
      if (m) defaultBranch = m[1];
      continue;
    }
    const tab = line.indexOf('\t');
    if (tab === -1) continue;
    const ref = line.slice(tab + 1);
    if (ref.startsWith('refs/heads/')) branches.push(ref.slice('refs/heads/'.length));
  }
  branches.sort();
  if (defaultBranch && branches.includes(defaultBranch)) {
    branches.splice(branches.indexOf(defaultBranch), 1);
    branches.unshift(defaultBranch);
  }
  return { branches, defaultBranch };
}

/**
 * The remote's real default branch (the symref behind HEAD), for callers that
 * were given no branch: a GitHub repository whose default is `master` must not
 * be cloned as `main`. Returns null for an empty remote or when the remote
 * cannot be probed, so the caller keeps its own fallback.
 */
export async function resolveRemoteDefaultBranch(repoUrl: string, token?: string): Promise<string | null> {
  try {
    const { branches, defaultBranch } = await listRemoteBranches(repoUrl, token);
    // An empty remote can advertise an unborn HEAD; only a branch that really exists counts.
    return defaultBranch && branches.includes(defaultBranch) ? defaultBranch : null;
  } catch {
    return null;
  }
}

/**
 * Commits whatever is currently on disk under `dir` (used when
 * auto-creating a space's rootPath folder that didn't exist yet in the
 * cloned repo) and pushes if a remote is configured. Author is always
 * Folio's own identity, same precedent as `initWithCommit`/
 * `cloneEmptyAndBootstrap`. No-ops (returns false, doesn't push) if
 * there's nothing to commit.
 */
export async function commitAndPushIfRemote(
  dir: string,
  branch: string,
  message: string,
  askpassScript?: string,
  spaceSlug?: string,
): Promise<boolean> {
  const committed = await commitAll(dir, message, FOLIO_COMMITTER);
  if (committed && (await hasRemote(dir))) {
    await push(dir, branch, askpassScript, spaceSlug);
  }
  return committed;
}

/**
 * Makes git skip every configured credential helper (macOS keychain, Windows GCM, libsecret, ...) so
 * GIT_ASKPASS is the only source of credentials. Git asks helpers BEFORE askpass and, after a successful
 * authentication, stores `x-access-token:<token>` in them: a stale or wrong token would then be silently
 * replaced by a cached one, and tokens would leak into the user's keychain. An empty `credential.helper`
 * value resets the helper list. Appended after any GIT_CONFIG_COUNT entries already in the environment so
 * they are preserved (and ours is applied last).
 */
function appendGitConfig(env: NodeJS.ProcessEnv, entries: ReadonlyArray<readonly [string, string]>): void {
  const parsed = Number.parseInt(env.GIT_CONFIG_COUNT ?? process.env.GIT_CONFIG_COUNT ?? '0', 10);
  let n = Number.isInteger(parsed) && parsed > 0 ? parsed : 0;
  for (const [key, value] of entries) {
    env[`GIT_CONFIG_KEY_${n}`] = key;
    env[`GIT_CONFIG_VALUE_${n}`] = value;
    n += 1;
  }
  env.GIT_CONFIG_COUNT = String(n);
}

/**
 * Makes git skip every configured credential helper (macOS keychain, Windows GCM, libsecret, ...) so
 * GIT_ASKPASS is the only source of credentials. Git asks helpers BEFORE askpass and, after a successful
 * authentication, stores `x-access-token:<token>` in them: a stale or wrong token would then be silently
 * replaced by a cached one, and tokens would leak into the user's keychain. An empty `credential.helper`
 * value resets the helper list.
 * Entries are appended after any GIT_CONFIG_COUNT entries already in the environment so they are preserved.
 */
function guardAuthenticatedRemote(env: NodeJS.ProcessEnv): void {
  appendGitConfig(env, [['credential.helper', '']]);
}

/** `host[:port]` of an http(s) URL, lowercase and without a default port; null for anything else. Askpass compares the host git asks about with it. */
export function expectedAskpassHost(repoUrl: string): string | null {
  if (!/^https?:\/\//i.test(repoUrl)) return null;
  try {
    return new URL(repoUrl).host.toLowerCase() || null;
  } catch {
    return null;
  }
}

/**
 * Builds the env `fetch`/`push`/clone use to authenticate against a remote:
 * `GIT_ASKPASS` (only if given) + the token of `spaceSlug`, or `oneoffToken`,
 * in `FOLIO_ONEOFF_TOKEN` (only alongside an askpass script) on top of the
 * always-on `GIT_TERMINAL_PROMPT=0`. Factored
 * out so every command that can reach the network — including ones that
 * only do so LAZILY, like a partial clone's `merge`/`log --follow`/`show`
 * fetching a blob from the promisor remote mid-command — builds the same
 * env instead of some getting it and others silently running unauthenticated.
 *
 * `repoUrl` is the address git will connect to: checkGitRemote refuses a private one and pins the checked
 * addresses. It also travels as FOLIO_ASKPASS_HOST so askpass answers only that host. A call inside an existing
 * clone passes `originUrl(dir)`; one that only reads goes through readClone. Without `repoUrl` git also stays off the
 * network for the blobs a partial clone left out (GIT_NO_LAZY_FETCH, see spawnGit).
 *
 * `http.followRedirects=false` always: a redirect leads to a host nobody checked, and with a token askpass would be
 * asked by it. A repository that moved then fails with git's clear "unable to update url base from redirection" and
 * needs its URL updated.
 */
export async function remoteAuthEnv(askpassScript?: string, spaceSlug?: string, oneoffToken?: string, repoUrl?: string): Promise<NodeJS.ProcessEnv> {
  const env: NodeJS.ProcessEnv = { GIT_TERMINAL_PROMPT: '0' };
  appendGitConfig(env, [['http.followRedirects', 'false'], ...(repoUrl ? await checkGitRemote(repoUrl) : [])]);
  if (repoUrl) env.GIT_NO_LAZY_FETCH = '0';
  if (askpassScript) {
    env.GIT_ASKPASS = askpassScript;
    guardAuthenticatedRemote(env);
    // A token is tried before it is saved, so one given here goes before the space's stored one.
    if (oneoffToken) env.FOLIO_ONEOFF_TOKEN = oneoffToken;
    else if (spaceSlug) Object.assign(env, await spaceTokenEnv(spaceSlug));
    const host = repoUrl ? expectedAskpassHost(repoUrl) : null;
    if (host) env.FOLIO_ASKPASS_HOST = host;
  }
  return env;
}

/** The address of origin as git would use it (`url.<base>.insteadOf` applied); without an origin git prints the name back. */
export async function originUrl(dir: string): Promise<string> {
  return (await execGit(dir, ['ls-remote', '--get-url', 'origin'])).stdout.trim();
}

/**
 * A read of the clone. It runs locally first, and again with the remote only when that fails: a partial clone (clone())
 * leaves old blobs out. So an ordinary read waits for no DNS answer, and stays possible when the remote may not be reached.
 */
async function readClone<T>(dir: string, askpassScript: string | undefined, spaceSlug: string | undefined, read: (env?: NodeJS.ProcessEnv) => Promise<T>): Promise<T> {
  try {
    return await read();
  } catch (err) {
    // The commit does not have the path: no blob is missing.
    if (!(err instanceof GitError) || /does not exist in|exists on disk, but not in/.test(err.stderr)) throw err;
    return read(await remoteAuthEnv(askpassScript, spaceSlug, undefined, await originUrl(dir)));
  }
}

/**
 * Throws unless `token` may push to `dir`'s origin. A dry run of HEAD to a branch that does not exist: git
 * authenticates receive-pack and reads the remote refs, but sends no pack and updates nothing, and a new
 * branch is never refused as non-fast-forward when the clone is behind. `ls-remote` would not do: a remote
 * readable without authentication accepts any token there.
 */
export async function checkPushToken(dir: string, askpassScript: string, token: string): Promise<void> {
  const env = await remoteAuthEnv(askpassScript, undefined, token, await originUrl(dir));
  await execGit(dir, ['push', '--dry-run', '--no-verify', 'origin', `HEAD:refs/heads/folio-token-check-${randomUUID()}`], env, BRANCHES_TIMEOUT_MS);
}

const branchRefspec = (branch: string): string => `+refs/heads/${branch}:refs/remotes/origin/${branch}`;

export async function fetch(dir: string, branch: string, askpassScript?: string, spaceSlug?: string): Promise<void> {
  // Only the connected branch: another branch or a tag that cannot be stored beside an earlier one fails the whole fetch.
  // A tag `origin/<branch>` outranks the short name of the remote branch, so this file writes `refs/remotes/origin/<branch>`.
  await execGit(dir, ['fetch', '--no-tags', 'origin', branchRefspec(branch)], await remoteAuthEnv(askpassScript, spaceSlug, undefined, await originUrl(dir)));
}

/** Blobs asked for at once: what a cut connection loses. */
const BLOB_BATCH = 500;

/**
 * Brings in the file contents the coming merge will check out. Clones are partial (`--filter=blob:none`), so the merge
 * would download them itself, with the saves of the space paused, and lose them all at its timeout: a space thousands of
 * files behind never caught up. Every batch stays in the clone. False when `budgetMs` ran out first: the next sync goes
 * on from there. A failed download is left to the merge, which reports it.
 */
export async function fetchMergeBlobs(dir: string, branch: string, askpassScript?: string, spaceSlug?: string, budgetMs = 45_000): Promise<boolean> {
  const started = performance.now();
  const remote = `refs/remotes/origin/${branch}`;
  try {
    const base = (await execGit(dir, ['merge-base', 'HEAD', remote])).stdout.trim();
    const changed = (await execGit(dir, ['diff-tree', '-r', '--raw', '--no-renames', '--no-abbrev', '--diff-filter=AMT', base, remote])).stdout;
    const oids = new Set<string>();
    for (const line of changed.split('\n')) {
      const [, mode, , oid] = line.split(' ');
      if (oid && mode !== '160000') oids.add(oid); // a submodule's commit is not in this repository
    }
    if (oids.size === 0) return true;
    const { stdout } = await spawnGit({ cwd: dir, args: ['cat-file', '--batch-check'], input: `${[...oids].join('\n')}\n` });
    const missing = stdout.split('\n').flatMap((line) => (line.endsWith(' missing') ? [line.slice(0, line.indexOf(' '))] : []));
    if (missing.length === 0) return true;
    const env = await remoteAuthEnv(askpassScript, spaceSlug, undefined, await originUrl(dir));
    // The command git itself runs for the missing objects of a partial clone.
    const args = ['-c', 'fetch.negotiationAlgorithm=noop', '-c', 'maintenance.auto=false', 'fetch', 'origin', '--no-tags', '--no-write-fetch-head', '--recurse-submodules=no', '--filter=blob:none', '--stdin'];
    for (let i = 0; i < missing.length; i += BLOB_BATCH) {
      if (performance.now() - started >= budgetMs) return false;
      await spawnGit({ cwd: dir, args, env, input: `${missing.slice(i, i + BLOB_BATCH).join('\n')}\n` });
    }
  } catch (err) {
    rethrowRefusal(err);
    console.warn(`[git] could not fetch the files of the coming merge ahead of it: ${gitErrorOf(['fetch'], err).message}`);
  }
  return true;
}

export async function push(dir: string, branch: string, askpassScript?: string, spaceSlug?: string, oneoffToken?: string): Promise<void> {
  // Every push of a space repository goes through here: nothing a restricted page holds leaves the server (ensureNothingRestrictedLeaves).
  await ensureNothingRestrictedLeaves(dir, branch);
  await execGit(dir, ['push', 'origin', `HEAD:refs/heads/${branch}`], await remoteAuthEnv(askpassScript, spaceSlug, oneoffToken, await originUrl(dir)));
  await rm(await squashMarker(dir), { force: true });
}

/**
 * merge (not rebase) the already-fetched remote tracking branch into the
 * current one. Conflicts land as unresolved index entries + marker text in
 * the files; caller is responsible for `git add -A` + committing them as-is
 * (DEV-PLAN: conflict markers stay in the text, resolved like any other edit).
 *
 * `askpassScript`/`spaceSlug` (production, 15.09): clones are partial
 * (`--filter=blob:none`, clone() above), so `merge` itself goes to the
 * promisor remote for blobs as soon as it needs them for a trivial
 * diff3/rename detection. Without the same credentials that go into
 * fetch()/push() this failed with `fatal: could not read Username ... fatal:
 * could not fetch <sha> from promisor remote` — it looked like a network
 * error, while in fact merge simply never received GIT_ASKPASS and the token.
 */
export async function mergeFetchedRemote(
  dir: string,
  branch: string,
  askpassScript?: string,
  spaceSlug?: string,
): Promise<{ conflict: boolean; collisions: string[] }> {
  const env = await remoteAuthEnv(askpassScript, spaceSlug, undefined, await originUrl(dir));
  // Restricted pages stay out of git: what the remote changes at their paths must neither overwrite the local files
  // (git replaces ignored files silently) nor bring them back into the tree. They are set aside for the merge.
  const restricted = await restrictedFor(dir);
  const incoming = restricted
    ? (await execGit(dir, ['diff', '--name-only', '-z', '--no-renames', 'HEAD', `refs/remotes/origin/${branch}`], env)).stdout.split('\0').filter(Boolean)
    : [];
  const held = await holdRestricted(dir, restricted, incoming);
  try {
    await writeMergeMarker(dir, branch);
    const merged = await mergeOnce(dir, branch, env, restricted);
    // The next leader may have put the held files back and edited them: from here on they are only ours with the lease.
    assertOwnsRepo();
    const collisions = await restoreHeld(dir, held, assertOwnsRepo);
    assertOwnsRepo();
    // A conflicted merge is finished by commitConflictState, which removes the marker then.
    if (!merged.conflict) await clearMergeMarker(dir);
    return { conflict: merged.conflict, collisions };
  } catch (err) {
    // A git that was killed or ran out of disk leaves part of the merge behind, and its locks.
    if (ownsRepo()) {
      const space = spaceSlug ?? path.basename(path.resolve(dir));
      const { recoverInterruptedMerge } = await import('./gitLocks.js');
      const { settleLeftovers } = await import('./gitRestricted.js');
      const later = (cause: Error) => {
        rethrowRefusal(cause);
        // eslint-disable-next-line no-console
        console.error(`[git] ${space}: a failed merge is not settled yet, the next sync tries again: ${cause.message}`);
      };
      // The held files only once the merge is settled; also without a marker, writing it may be what failed.
      await recoverInterruptedMerge(space, dir, { force: true }).then((merge) => (merge !== 'left' && ownsRepo() ? settleLeftovers(space, dir) : undefined)).catch(later);
    }
    throw err;
  }
}

/** Tens of thousands of files take a slow disk longer than GIT_TIMEOUT_MS to write; a merge cut off starts from nothing. */
const MERGE_TIMEOUT_MS = 300_000;
let mergeTimeoutMs = MERGE_TIMEOUT_MS;
/** For each git process that takes a merge back: it goes through as many files as the merge. */
const UNDO_TIMEOUT_MS = MERGE_TIMEOUT_MS;

export function __setMergeTimeoutForTests(ms: number = MERGE_TIMEOUT_MS): void {
  mergeTimeoutMs = ms;
}

async function mergeOnce(dir: string, branch: string, env: NodeJS.ProcessEnv, restricted: RestrictedSet | null): Promise<{ conflict: boolean }> {
  try {
    // `git merge` is already "merge, never rebase" — --no-rebase is a `git pull` disambiguator
    // (DEV-PLAN's "git pull --no-rebase (merge)"), not a valid `git merge` flag at all.
    // Identity passed explicitly, exactly like commitConflictState below: a
    // non-fast-forward merge WRITES a merge commit, and the container has no
    // global git identity. Without these `-c` flags every space whose local
    // and remote histories had both moved failed with "Committer identity
    // unknown" — which the old catch-all then mislabelled as a conflict (prod,
    // 15.09: 9 of 10 git spaces in `error`; the real message only became
    // visible once non-conflict failures stopped being swallowed).
    await execGit(
      dir,
      [
        '-c',
        `user.name=${FOLIO_COMMITTER.name}`,
        '-c',
        `user.email=${FOLIO_COMMITTER.email}`,
        'merge',
        '--no-edit',
        '-m',
        `Merge remote-tracking branch 'origin/${branch}'`,
        `refs/remotes/origin/${branch}`,
      ],
      env,
      mergeTimeoutMs,
    );
    return { conflict: false };
  } catch (err) {
    if (!(err instanceof GitError)) throw err;
    if (leaseLost()) throw err;
    // A failed `git merge` is NOT necessarily a conflict. It also fails, with a
    // perfectly clean tree and nothing merged, on "refusing to merge unrelated
    // histories", on "not something we can merge", on local changes it would
    // overwrite. Treating all of those as a conflict sent performSync into
    // commitConflictState, whose `git commit` then failed with "nothing to
    // commit" — and that message, not the real one, became every such space's
    // lastError on every tick, forever (7 of 12 git spaces on prod, 15.09).
    // A real conflict is the one that leaves unmerged paths behind; anything
    // else is re-thrown with git's own words so the status says what happened.
    const { stdout } = await execGit(dir, ['diff', '--name-only', '-z', '--diff-filter=U']).catch(unlessRefused({ stdout: '' }));
    if (leaseLost()) throw err;
    const unmerged = stdout.split('\0').filter(Boolean);
    // Unmerged paths without a whole MERGE_HEAD: git was killed between the two, and a commit would not record the remote as merged.
    const mergeHead = await readMergeHead(dir);
    if (leaseLost()) throw err;
    if (unmerged.length > 0 && mergeHead !== null && COMMIT_ID.test(mergeHead)) {
      // The remote changed a file that is a restricted page here (not in this clone's tree any more): it stays deleted in
      // the merge, whatever the remote did to it, and the local file is not touched.
      const mine = restricted ? unmerged.filter((p) => isRestrictedPath(restricted, p)) : [];
      for (let i = 0; i < mine.length; i += UNTRACK_BATCH) {
        if (leaseLost()) throw err;
        await execGit(dir, ['rm', '-q', '-f', '--cached', '--ignore-unmatch', '--', ...mine.slice(i, i + UNTRACK_BATCH).map((p) => `:(literal)${p}`)]);
      }
      if (mine.length === unmerged.length) {
        if (leaseLost()) throw err;
        await execGit(dir, ['-c', `user.name=${FOLIO_COMMITTER.name}`, '-c', `user.email=${FOLIO_COMMITTER.email}`, 'commit', '--no-edit']);
        return { conflict: false };
      }
      return { conflict: true };
    }
    throw err; // mergeFetchedRemote undoes whatever git left
  }
}

/** Commits whatever is currently on disk (including unresolved conflict markers) as-is — used right after a conflicted merge. */
export async function commitConflictState(dir: string): Promise<void> {
  await stageAll(dir);
  await execGit(dir, ['-c', `user.name=${FOLIO_COMMITTER.name}`, '-c', `user.email=${FOLIO_COMMITTER.email}`, 'commit', '-m', 'merge with conflicts']);
  if (ownsRepo()) await clearMergeMarker(dir);
}

// ---------------------------------------------------------------------------
// A merge cut short (SIGKILL, a full disk)
// ---------------------------------------------------------------------------
// `git merge` writes the files first, then the index, then MERGE_HEAD or the commit. Killed in between, it leaves files
// of the remote that look like new local pages: committed as such, they conflict with the remote's own at the next merge.
// The marker, written before git starts, tells the two apart.

/** Which Folio wrote a marker. Containers repeat process ids, so another one is told by the name of its host. */
export interface MergeOwner {
  host: string;
  pid: number;
  /** One per start of Folio. */
  instance: string;
}

interface MergeMarker {
  initialHead: string;
  target: string;
  branch: string;
  createdAt: string;
  /** Absent in a marker of an older version. */
  owner?: MergeOwner;
  /** The conflict ledger before the merge; absent in a marker of an older version. */
  conflictsBefore?: ConflictRecord[];
}

/**
 * finished: git had completed it (or had nothing to do). foreign: not ours to touch, somebody moved HEAD or the marker is
 * unreadable. left: what it wrote cannot be told, so the marker and the held files stay and nothing is committed until
 * somebody takes the version from Git (gitSync.resetSpaceToRemote) or a later recovery can tell.
 */
export type InterruptedMerge = 'none' | 'finished' | 'undone' | 'foreign' | 'left';

const MERGE_MARKER = 'folio-merge-in-progress.json';
/**
 * The marker of the versions before that one, which held the state before the merge and stopped the space whenever the
 * state after it was another. A clone may still carry it. It is also written along with ours, with a text no state is
 * equal to: a server downgraded to such a version in the middle of a merge then stops the space instead of pushing half of it.
 */
const OLD_MERGE_MARKER = 'folio-merge-started';
const OLD_MARKER_NOTE = `see ${MERGE_MARKER}\n`;
const UNDO_STAGING = 'folio-merge-undo';
/** Paths Folio itself moved pages away from since the merge was cut off (noteMovedAway), as one JSON string per line. */
const MOVED_AWAY = 'folio-merge-moved';
const COMMIT_ID = /^(?:[0-9a-f]{40}|[0-9a-f]{64})$/;
export const THIS_FOLIO: MergeOwner = { host: hostname(), pid: process.pid, instance: randomUUID() };

const ownsRepo = (): boolean => !cluster.isClusterMode() || cluster.getHeldLease() !== null;
function assertOwnsRepo(): void {
  if (!ownsRepo()) throw new Error('this instance lost the cluster lease during a merge');
}

/** Before anything is staged: half of a merge on disk must not become a commit of local edits. */
async function assertNoInterruptedMerge(dir: string): Promise<void> {
  if (await mergeMarker(dir)) throw new Error('an interrupted merge is not settled yet; nothing is committed until the next sync has done that');
}

async function gitFile(dir: string, name: string): Promise<string> {
  const { stdout } = await execGit(dir, ['rev-parse', '--git-path', name]);
  return path.resolve(dir, stdout.trim());
}

async function syncFolder(folder: string): Promise<void> {
  const handle = await open(folder, 'r');
  await handle.sync().finally(() => handle.close());
}

async function writeMergeMarker(dir: string, branch: string): Promise<void> {
  const commit = async (rev: string) => (await execGit(dir, ['rev-parse', '--verify', `${rev}^{commit}`])).stdout.trim();
  const marker: MergeMarker = {
    initialHead: await commit('HEAD'),
    target: await commit(`refs/remotes/origin/${branch}`),
    branch,
    createdAt: new Date().toISOString(),
    owner: THIS_FOLIO,
    conflictsBefore: await readConflictLedger(dir),
  };
  const file = await gitFile(dir, MERGE_MARKER);
  const tmp = `${file}.tmp`;
  const handle = await open(tmp, 'w');
  await handle.writeFile(JSON.stringify(marker)).then(() => handle.sync()).finally(() => handle.close());
  await rename(tmp, file);
  // Second here and first in clearMergeMarker, so that this one never stands alone.
  await writeFile(path.join(path.dirname(file), OLD_MERGE_MARKER), OLD_MARKER_NOTE);
  await syncFolder(path.dirname(file));
}

export async function clearMergeMarker(dir: string): Promise<void> {
  const file = await gitFile(dir, MERGE_MARKER);
  await rm(path.join(path.dirname(file), OLD_MERGE_MARKER), { force: true });
  await rm(file, { force: true });
  await rm(path.join(path.dirname(file), MOVED_AWAY), { force: true });
}

/**
 * Before pages are moved in a space whose merge is not settled: without the note, an undo would take the files for ones the
 * merge had removed, and put them back next to their moved copies. Repository paths.
 */
export async function noteMovedAway(dir: string, repoPaths: readonly string[]): Promise<void> {
  await appendFile(await gitFile(dir, MOVED_AWAY), repoPaths.map((p) => `${JSON.stringify(p)}\n`).join(''));
}

/**
 * Whether the merge that is not settled may have written at a repository path: the remote changed it, or it is a file new
 * on this side, while the remote changed one that this side does not have any more (git then writes to the new name).
 * Everything, when the two commits cannot be compared.
 */
export async function mayBeWrittenByMerge(dir: string, branch: string): Promise<(repoPath: string) => boolean> {
  try {
    const found = await mergeMarker(dir);
    const marker = found && parseMergeMarker(await readFile(found.file, 'utf8'));
    const target = marker?.target ?? `refs/remotes/origin/${branch}`;
    const base = (await execGit(dir, ['merge-base', 'HEAD', target])).stdout.trim();
    const changed = async (to: string, filter: string) => new Set((await gitLatin1(dir, ['diff-tree', '-r', '-z', '--name-only', '--no-renames', `--diff-filter=${filter}`, base, to])).split('\0'));
    const theirs = await changed(target, 'ACDMT');
    const [added, gone] = [await changed('HEAD', 'A'), await changed('HEAD', 'D')];
    const renamed = [...gone].some((rel) => rel && theirs.has(rel));
    return (repoPath) => theirs.has(latin1(repoPath)) || (renamed && added.has(latin1(repoPath)));
  } catch (err) {
    rethrowRefusal(err);
    // eslint-disable-next-line no-console
    console.warn(`[git] ${path.basename(path.resolve(dir))}: cannot tell which files an interrupted merge may have written:`, err);
    return () => true;
  }
}

async function movedAway(dir: string): Promise<Set<string>> {
  const text = await readFile(await gitFile(dir, MOVED_AWAY), 'utf8').catch((err: NodeJS.ErrnoException) => {
    if (err.code === 'ENOENT') return '';
    throw err;
  });
  return new Set(text.split('\n').flatMap((line) => {
    try {
      return [latin1(JSON.parse(line) as string)];
    } catch {
      return []; // empty, or cut short by a kill before anything was moved
    }
  }));
}

/** The marker of a merge that never finished and when it was written, by the volume's clock. Cheap without one, for every scan. */
export async function mergeMarker(dir: string): Promise<{ file: string; writtenAt: number } | null> {
  if (!(await entryExists(path.join(dir, '.git')))) return null;
  const file = (await lstat(path.join(dir, '.git'))).isDirectory() ? path.join(dir, '.git', MERGE_MARKER) : await gitFile(dir, MERGE_MARKER);
  for (const found of [file, path.join(path.dirname(file), OLD_MERGE_MARKER)]) {
    const st = await lstatOrNull(found);
    if (st) return { file: found, writtenAt: st.mtimeMs };
  }
  return null;
}

/** Whose merge the marker at `file` speaks of; null: it does not say. */
export async function mergeOwner(file: string): Promise<MergeOwner | null> {
  const owner = parseMergeMarker(await readFile(file, 'utf8'))?.owner;
  return owner && typeof owner.host === 'string' && typeof owner.instance === 'string' ? owner : null;
}

function parseMergeMarker(text: string): MergeMarker | null {
  try {
    const m = JSON.parse(text) as MergeMarker | null;
    return m && COMMIT_ID.test(m.initialHead) && COMMIT_ID.test(m.target) && typeof m.branch === 'string' ? m : null;
  } catch {
    return null;
  }
}

/** Whether a marker of an older version stands for files its merge may have left: something is not committed, and not what was there before. */
async function oldMarkerHolds(dir: string, gitDir: string, signal?: AbortSignal): Promise<boolean> {
  const before = await readFile(path.join(gitDir, OLD_MERGE_MARKER), 'utf8').catch((err: NodeJS.ErrnoException) => {
    if (err.code === 'ENOENT') return null;
    throw err;
  });
  if (before === null || before === OLD_MARKER_NOTE) return false;
  const { stdout: status } = await execGit(dir, ['status', '--porcelain', '-z', '--untracked-files=all'], undefined, UNDO_TIMEOUT_MS, signal);
  return status !== '' && before !== `${await headSha(dir)}\n${status}`;
}

/** The commit being merged; null: no merge waits for its commit. */
export async function readMergeHead(dir: string): Promise<string | null> {
  return readFile(await gitFile(dir, 'MERGE_HEAD'), 'utf8').then(
    (text) => text.trim(),
    (err: NodeJS.ErrnoException) => {
      if (err.code === 'ENOENT') return null;
      throw err;
    },
  );
}

/** Aborts a merge of which nothing but MERGE_HEAD is known. */
export async function abortMerge(dir: string, signal?: AbortSignal): Promise<void> {
  await execGit(dir, ['merge', '--abort'], undefined, UNDO_TIMEOUT_MS, signal).catch((err) => {
    rethrowRefusal(err);
    if (leaseLost()) throw err;
    return execGit(dir, ['reset', '--merge'], undefined, UNDO_TIMEOUT_MS, signal);
  });
}

/** Drops the index of an unfinished merge and MERGE_HEAD with what belongs to it. No file of the working tree is touched. */
export async function dropMergeState(dir: string, signal?: AbortSignal): Promise<void> {
  await execGit(dir, ['reset', '-q'], undefined, UNDO_TIMEOUT_MS, signal);
}

/**
 * Settles the merge the marker speaks of: a completed one stays, one cut short is undone. The caller made sure no git is
 * running here and moved stale locks aside. Unless the answer is `left`, it puts the held files back afterwards and only
 * then removes the marker, so a recovery that is killed itself starts over.
 */
export async function settleInterruptedMerge(dir: string, mayGoOn?: () => void, signal?: AbortSignal): Promise<InterruptedMerge> {
  const check = () => {
    mayGoOn?.();
    signal?.throwIfAborted();
  };
  const found = await mergeMarker(dir);
  if (!found) return 'none';
  // eslint-disable-next-line no-console
  const warn = (text: string) => console.warn(`[git] ${path.basename(path.resolve(dir))}: ${text}`);
  if (await oldMarkerHolds(dir, path.dirname(found.file), signal)) {
    warn('a merge was cut off under an older version of Folio, and its files cannot be told from local edits: nothing is undone or committed until the version is taken from Git');
    return 'left';
  }
  if (path.basename(found.file) === OLD_MERGE_MARKER) {
    check?.();
    await clearMergeMarker(dir);
    return 'none';
  }
  const marker = parseMergeMarker(await readFile(found.file, 'utf8'));
  const mergeHead = await readMergeHead(dir);
  if (!marker) {
    warn(`the marker of an interrupted merge is unreadable, ${mergeHead === null ? 'nothing is undone' : 'the merge in progress is aborted'}`);
    if (mergeHead === null) return 'foreign';
    check?.();
    await abortMerge(dir, signal);
    return 'undone';
  }
  const { initialHead, target } = marker;
  const run = (args: string[]) => execGit(dir, args, undefined, UNDO_TIMEOUT_MS, signal);
  const [head, ...parents] = (await run(['rev-list', '--parents', '-1', 'HEAD'])).stdout.trim().split(' ');
  // A kill can leave MERGE_HEAD half written.
  const ours = mergeHead === null || target.startsWith(mergeHead);
  const completed = head === target || (parents.length === 2 && parents[0] === initialHead && parents[1] === target);
  if (!ours || !(completed || head === initialHead)) {
    warn(`a merge was interrupted at ${initialHead}, but HEAD is ${head}${ours ? '' : ` and ${mergeHead} is being merged`}: nothing is undone, check the repository`);
    return 'foreign';
  }
  if (
    completed ||
    (await run(['merge-base', '--is-ancestor', target, 'HEAD']).then(
      () => true,
      (err) => {
        rethrowRefusal(err);
        if (leaseLost()) throw err;
        return false;
      },
    ))
  ) {
    check?.();
    // Killed after the commit, before git cleaned up behind itself. No file is touched.
    if (mergeHead !== null) await dropMergeState(dir, signal);
    return 'finished';
  }
  check();
  if (leaseLost()) throw new GitError(['merge'], 'lease lost');
  // Git works out the whole merge before it writes a file: one it refused (a name no file system holds, unrelated
  // histories, a text a partial clone could not fetch) needs no undo.
  if (mergeHead === null && (await nothingWritten(dir, found.writtenAt, signal))) {
    check?.();
    // An undo that was stopped at its end may have left these.
    await dropMergeState(dir, signal);
    await rm(await gitFile(dir, UNDO_STAGING), { recursive: true, force: true });
    return 'undone';
  }
  const result = await mergeResultTree(dir, marker, mergeHead, signal);
  if (result === null) {
    warn(`a merge of ${target} was interrupted and what it wrote cannot be told (git merge-tree failed: a damaged repository, or a git older than 2.39?): nothing is undone or committed until a later sync can, or the version is taken from Git`);
    return 'left';
  }
  const { restored, removed, kept, lost } = await undoPartialMerge(dir, marker, result, found.writtenAt, check, signal);
  // A merge git refused (unrelated histories, say) left nothing to undo.
  if (mergeHead !== null || restored + removed + kept.length > 0) warn(`undid a merge that was interrupted: ${restored} file(s) restored, ${removed} removed${kept.length ? `, left as somebody changed them since, or as they cannot be read or replaced: ${JSON.stringify(kept)}` : ''}`);
  if (lost.length === 0) return 'undone';
  // The next commit would record them as deleted.
  warn(`${lost.length} file(s) that merge took away could not be put back, as something else is in their place or they cannot be written: nothing is committed until a later sync can, or the version is taken from Git: ${JSON.stringify(lost.slice(0, 20))}`);
  return 'left';
}

/**
 * The tree the interrupted merge was writing, conflict markers included (they name both sides, so the names are the same);
 * the commit it started from when git refuses such a merge; null when that cannot be told.
 */
async function mergeResultTree(dir: string, marker: MergeMarker, mergeHead: string | null, signal?: AbortSignal): Promise<string | null> {
  const timeoutMs = UNDO_TIMEOUT_MS;
  // Git refuses unrelated histories before it writes anything. Exit code 1: no common commit; any other is a failure.
  if (mergeHead === null && (await spawnGit({ cwd: dir, args: ['merge-base', 'HEAD', marker.target], timeoutMs, signal }).then(() => false, (err: unknown) => { rethrowRefusal(err); return (err as GitExecFailure).code === 1; }))) return marker.initialHead;
  const ref = `refs/remotes/origin/${marker.branch}`;
  const theirs = await execGit(dir, ['rev-parse', ref], undefined, undefined, signal).then((r) => (r.stdout.trim() === marker.target ? ref : marker.target), unlessRefused(marker.target));
  // `--stdin` exits 0 on conflicts too, and answers `<clean?> NUL <tree> NUL ...`.
  const out = await spawnGit({ cwd: dir, args: ['merge-tree', '--write-tree', '--no-messages', '--stdin'], input: `HEAD ${theirs}\n`, timeoutMs, signal }).then((r) => r.stdout, unlessRefused(''));
  signal?.throwIfAborted();
  const tree = out.split('\0')[1] ?? '';
  // Never the remote's own tree instead: merged and conflicted files differ from it and would pass for local edits.
  return COMMIT_ID.test(tree) ? tree : null;
}

/** Whether no file is missing, and none that differs from HEAD is newer than the marker. */
async function nothingWritten(dir: string, since: number, signal?: AbortSignal): Promise<boolean> {
  for (const args of [['diff', '--name-only', '--no-renames', '-z', 'HEAD'], ['ls-files', '--others', '-z']]) {
    const listed = (await gitLatin1(dir, args, signal)).split('\0').filter(Boolean);
    const older = await inParallel(listed, async (rel) => {
      const st = await lookAt(dir, rel);
      return st !== null && st !== UNREACHABLE && st.mtimeMs < since;
    });
    if (older.includes(false)) return false;
  }
  return true;
}

/** With the byte that ends the path. */
const PATH_MAX = process.platform === 'linux' ? 4096 : 1024;
/** How many files the undo looks at, removes or moves at a time. */
const UNDO_PARALLEL = 16;
/** How many paths one git process of the undo gets. */
const UNDO_BATCH = 1_000;

async function inParallel<T, R>(items: readonly T[], fn: (item: T) => Promise<R>): Promise<R[]> {
  const out = new Array<R>(items.length);
  let next = 0;
  let failed = false;
  const work = async () => {
    while (next < items.length && !failed) {
      const i = next++;
      out[i] = await fn(items[i]!).catch((err) => {
        failed = true;
        throw err;
      });
    }
  };
  // Nothing goes on working behind the back of a caller that has already failed.
  const ended = await Promise.allSettled(Array.from({ length: Math.min(UNDO_PARALLEL, items.length) }, work));
  for (const e of ended) if (e.status === 'rejected') throw e.reason;
  return out;
}

// The undo keeps the names of files as the bytes git prints, one character each (latin1): a name need not be UTF-8.
const latin1 = (text: string): string => Buffer.from(text).toString('latin1');
const readable = (rel: string): string => Buffer.from(rel, 'latin1').toString();
const onDisk = (dir: string, rel: string): Buffer => Buffer.from(path.join(latin1(path.resolve(dir)), rel), 'latin1');

async function gitLatin1(dir: string, args: string[], signal?: AbortSignal): Promise<string> {
  signal?.throwIfAborted();
  return (await spawnGit({ cwd: dir, args, encoding: 'buffer', maxBuffer: GIT_MAX_BUFFER_BYTES, timeoutMs: UNDO_TIMEOUT_MS, signal })).stdout.toString('latin1');
}

/** Null: no such file. Any other failure is not taken for that. */
async function lstatOrNull(p: string | Buffer): Promise<Stats | null> {
  return lstat(p).catch((err: NodeJS.ErrnoException) => {
    if (err.code === 'ENOENT' || err.code === 'ENOTDIR') return null;
    throw err;
  });
}

/** A path only git can reach, relative to the repository (longer than PATH_MAX from the root), or nobody can. */
const UNREACHABLE = 'unreachable';
/** What stands in the way of a path for good; any other failure (a full disk, a volume that went away) may pass. */
const STUCK = new Set(['ENAMETOOLONG', 'EACCES', 'EPERM', 'ELOOP', 'EILSEQ', 'EINVAL', 'ENOTDIR', 'EISDIR', 'EEXIST', 'ENOTEMPTY']);
const STUCK_IN_GIT = /name too long|Permission denied|Operation not permitted|symbolic link|Illegal byte sequence|Invalid argument|Not a directory|Is a directory|File exists|Directory not empty/i;
const isStuck = (err: unknown): boolean => STUCK.has((err as NodeJS.ErrnoException).code ?? '');

/** The file at `rel`; null when there is none, or a file or a link stands where one of its folders was. */
async function lookAt(dir: string, rel: string): Promise<Stats | null | typeof UNREACHABLE> {
  if (await blockedAbove(dir, rel, (p) => onDisk(dir, p))) return null;
  return lstatOrNull(onDisk(dir, rel)).catch((err) => {
    if (isStuck(err)) return UNREACHABLE;
    throw err;
  });
}

/**
 * Runs git over `paths` in batches. A batch git fails on is halved until the paths it cannot handle stand alone; those
 * are returned. A failure that is not about a path (a full disk, the time limit) is thrown; `aboutPath` tells by what git said.
 */
async function eachBatch(paths: readonly string[], run: (batch: string[]) => Promise<void>, signal?: AbortSignal, aboutPath = STUCK_IN_GIT): Promise<Set<string>> {
  const stuck = new Set<string>();
  const go = async (batch: string[]): Promise<void> => {
    try {
      signal?.throwIfAborted();
      await run(batch);
    } catch (err) {
      signal?.throwIfAborted();
      const { code, stderr = '' } = err as GitExecFailure;
      // Some versions of git cut a message at 4 KiB: a path that long takes the reason, which comes last, with it.
      if (typeof code !== 'number' || !(aboutPath.test(stderr) || stderr.length >= 4_000)) throw err;
      if (batch.length === 1) return void stuck.add(batch[0]!);
      const half = batch.length >> 1;
      await go(batch.slice(0, half));
      await go(batch.slice(half));
    }
  };
  for (let i = 0; i < paths.length; i += UNDO_BATCH) await go(paths.slice(i, i + UNDO_BATCH));
  return stuck;
}

/** Like hashFiles, for names in latin1; a file git cannot read has no hash. */
async function hashReadable(dir: string, paths: readonly string[], signal?: AbortSignal): Promise<Map<string, string>> {
  const hashes = new Map<string, string>();
  await eachBatch(paths.filter((p) => !/[\r\n]/.test(p)), async (batch) => {
    const input = Buffer.from(batch.map((p) => `${p.startsWith('"') ? './' : ''}${p}\n`).join(''), 'latin1');
    const out = (await spawnGit({ cwd: dir, args: ['hash-object', '--stdin-paths'], input, timeoutMs: UNDO_TIMEOUT_MS, signal })).stdout.split('\n');
    batch.forEach((p, i) => hashes.set(p, out[i]!));
  }, signal, /(?:)/); // whatever it says: without a hash the file counts as somebody's
  return hashes;
}

/** Whether git itself would write at `rel`: a tree of the remote can name anything, and git refuses it only later than we read it. */
function insideWorkTree(rel: string): boolean {
  return !rel.split('/').some((part) => ['', '.', '..', '.git'].includes(part.toLowerCase()));
}

interface TouchedFile {
  /** In latin1, like every path here. */
  rel: string;
  added: boolean;
  before: string;
  after: string;
  /** Of `after`. */
  mode: string;
  st: Stats | null | typeof UNREACHABLE;
}

/**
 * Takes back what the merge wrote, path by path: only a file written since the marker with the bytes of the merge is
 * removed or replaced. One with just their beginning was cut off by the kill, or shortened by somebody: a copy goes to
 * `.git/folio-quarantine` first, as does one too large to compare. Everything else on disk belongs to somebody: no
 * `reset --hard`, no `clean`. HEAD is still the commit the merge started from.
 *
 * The remote chooses the names, so one path that cannot be read or put back does not stop the others. Whatever the merge
 * did to it then stays: the next merge finds the same change on both sides, or records a conflict. `lost`: files of HEAD
 * that are still missing, which must not be committed as deletions.
 */
async function undoPartialMerge(dir: string, marker: MergeMarker, result: string, since: number, check: () => void, signal?: AbortSignal): Promise<{ restored: number; removed: number; kept: string[]; lost: string[] }> {
  const fields = (await gitLatin1(dir, ['diff-tree', '-r', '-z', '--no-abbrev', '--no-renames', marker.initialHead, result], signal)).split('\0');
  const changes: Omit<TouchedFile, 'st'>[] = [];
  // Submodules: the merge makes an empty folder for a new one and removes that of one that goes. Folio checks none out.
  const newLinks: string[] = [];
  const oldLinks: string[] = [];
  for (let i = 0; i + 1 < fields.length; i += 2) {
    const [oldMode, newMode, before, after, status] = fields[i]!.slice(1).split(' ');
    const rel = fields[i + 1]!;
    const [wasLink, isLink] = [oldMode === '160000', newMode === '160000'];
    if (!insideWorkTree(rel) || (wasLink && isLink)) continue;
    if (wasLink) oldLinks.push(rel);
    if (isLink) newLinks.push(rel);
    // A file that made way for a submodule is gone for the merge; one in the place of a submodule is new.
    if (isLink ? status !== 'A' : !wasLink || status !== 'D') changes.push({ rel, added: wasLink || status === 'A', before: before!, after: isLink ? '0'.repeat(after!.length) : after!, mode: newMode! });
  }
  const removeFolders = async (folders: string[]): Promise<void> => {
    for (const folder of folders) {
      if (!(await rmdir(onDisk(dir, folder)).then(() => true, unlessRefused(false)))) break; // not empty
    }
  };
  for (const rel of newLinks) {
    check();
    if (!(await blockedAbove(dir, rel, (p) => onDisk(dir, p)))) await removeFolders([rel, ...foldersOf(rel).reverse()]);
  }
  const touched: TouchedFile[] = await inParallel(changes, async (c) => {
    signal?.throwIfAborted();
    return { ...c, st: await lookAt(dir, c.rel) };
  });
  const unreachable = touched.filter((t) => t.st === UNREACHABLE);
  // A merge git refused touched nothing, and its paths can be the whole repository: older files are not even read.
  const recent = new Map(touched.flatMap((t) => (t.st && t.st !== UNREACHABLE && t.st.mtimeMs >= since ? [[t, t.st] as const] : [])));
  const hashes = await hashReadable(dir, [...recent].filter(([, st]) => st.isFile()).map(([t]) => t.rel), signal);
  const writtenByMerge = async (t: TouchedFile): Promise<'whole' | 'cut' | null> => {
    const st = recent.get(t);
    if (!st || /^0+$/.test(t.after)) return null;
    const isFile = st.isFile();
    if (isFile && hashes.get(t.rel) === t.after) return 'whole';
    // Put back by a recovery that was stopped: it may well be the beginning of the merged version.
    if (isFile && hashes.get(t.rel) === t.before) return null;
    if (!isFile && !st.isSymbolicLink()) return null;
    if (isFile && st.size === 0) return 'whole'; // nothing to keep a copy of
    if (isFile && st.size > GIT_MAX_BUFFER_BYTES) return 'cut'; // too large to compare
    const file = onDisk(dir, t.rel);
    const current = await (isFile ? readFile(file) : readlink(file, 'buffer')).catch((err) => {
      if (isStuck(err)) return null;
      throw err;
    });
    if (!current) return null;
    const args = isFile ? ['cat-file', '--filters', `--path=${readable(t.rel)}`, t.after] : ['cat-file', 'blob', t.after];
    const merged = await runGitBytes(dir, args, signal, UNDO_TIMEOUT_MS).catch(unlessRefused(null));
    signal?.throwIfAborted();
    // Too large to compare. One that is not even here (a partial clone) was never written: the file is somebody's edit.
    if (!merged) return (await execGit(dir, ['cat-file', '-e', t.after], undefined, undefined, signal).then(() => true, unlessRefused(false))) ? 'cut' : null;
    if (!merged.subarray(0, current.length).equals(current)) return null;
    return current.length === merged.length ? 'whole' : 'cut';
  };

  const restore = new Set<string>();
  const remove: string[] = [];
  const kept = new Set<string>();
  // One after the other: almost every file is told by its hash, and the others are read whole.
  const moved = await movedAway(dir);
  for (const t of touched) {
    signal?.throwIfAborted();
    if (t.st === UNREACHABLE || (!t.st && moved.has(t.rel))) continue;
    const written = await writtenByMerge(t);
    if (written === 'cut') {
      check();
      const copy = await moveToQuarantine(dir, onDisk(dir, t.rel), readable(t.rel)).catch((err) => {
        if (isStuck(err)) return null;
        throw err;
      });
      if (copy === null) {
        kept.add(t.rel);
        continue;
      }
      // eslint-disable-next-line no-console
      console.warn(`[git] ${path.basename(path.resolve(dir))}: "${readable(t.rel)}" is, or may be, only the beginning of its merged version, as a killed merge or a later edit leaves it; that copy is kept in ${copy}`);
    }
    if (written && t.added) remove.push(t.rel);
    else if (written || (!t.added && (!t.st || t.st.isDirectory()))) restore.add(t.rel);
    else if (recent.has(t) && hashes.get(t.rel) !== t.before) kept.add(t.rel);
  }

  const removed = (await inParallel(remove, async (rel) => {
    check();
    try {
      await unlink(onDisk(dir, rel));
    } catch (err) {
      const { code } = err as NodeJS.ErrnoException;
      if (code !== 'ENOENT' && code !== 'ENOTDIR') {
        if (!isStuck(err)) throw err;
        kept.add(rel);
        return null;
      }
    }
    await removeFolders(foldersOf(rel).reverse());
    return rel;
  })).filter((rel) => rel !== null);
  // Without its folder a submodule counts as deleted.
  for (const rel of oldLinks) if (!(await blockedAbove(dir, rel, (p) => onDisk(dir, p)))) await mkdir(onDisk(dir, rel), { recursive: true }).catch(unlessRefused(undefined));

  check();
  // Its conflicts may be recorded already, and go with it: the next merge records its own.
  if (Array.isArray(marker.conflictsBefore)) await writeConflictLedger(dir, marker.conflictsBefore);
  check();
  await dropMergeState(dir, signal);
  for (const rel of await namesakesGone(dir, removed, signal)) if (!moved.has(rel)) restore.add(rel);

  // How a file is written depends on the `.gitattributes` there: the old ones first.
  const isAttributes = (rel: string) => path.posix.basename(rel) === '.gitattributes';
  const back = { restored: [] as string[], stuck: [] as string[] };
  for (const part of [[...restore].filter(isAttributes), [...restore].filter((rel) => !isAttributes(rel))]) {
    const done = await putBackFromIndex(dir, part, check, signal);
    back.restored.push(...done.restored);
    back.stuck.push(...done.stuck);
  }
  if (unreachable.length > 0) {
    check();
    for (const rel of await undoThroughGit(dir, unreachable, signal)) kept.add(rel);
  }
  for (const rel of back.stuck) kept.add(rel);
  for (const rel of back.restored) kept.delete(rel);
  const inTheWay = await inParallel(touched, async (t) => {
    if (t.added || moved.has(t.rel) || t.st === UNREACHABLE) return null;
    const now = await lookAt(dir, t.rel);
    return !now || (now !== UNREACHABLE && now.isDirectory()) ? t.rel : null;
  });
  const goneNow = unreachable.length > 0 ? new Set((await gitLatin1(dir, ['ls-files', '-d', '-z'], signal)).split('\0')) : new Set<string>();
  const lost = [...inTheWay.filter((rel) => rel !== null), ...unreachable.filter((t) => !t.added && goneNow.has(t.rel)).map((t) => t.rel)];
  return { restored: back.restored.length, removed: removed.length, kept: [...kept].map(readable), lost: lost.map(readable) };
}

/** On a volume that does not tell upper case from lower, a file the merge added took the place of a tracked one, which went with it. */
async function namesakesGone(dir: string, removed: readonly string[], signal?: AbortSignal): Promise<string[]> {
  if (removed.length === 0) return [];
  const ignoreCase = await execGit(dir, ['config', '--type=bool', '--get', 'core.ignorecase'], undefined, undefined, signal).then((r) => r.stdout.trim() === 'true', unlessRefused(false));
  if (!ignoreCase) return [];
  const fold = (rel: string) => readable(rel).normalize('NFC').toLowerCase();
  const names = new Set(removed.map(fold));
  return (await gitLatin1(dir, ['ls-files', '-d', '-z'], signal)).split('\0').filter((rel) => rel && names.has(fold(rel)));
}

/** Files of the index, over whatever the merge left at their paths. `stuck`: those that cannot be put back. */
async function putBackFromIndex(dir: string, paths: readonly string[], check?: () => void, signal?: AbortSignal): Promise<{ restored: string[]; stuck: string[] }> {
  // Written aside and moved into place: a kill in here must not leave half a page that looks like somebody's edit.
  const staging = await gitFile(dir, UNDO_STAGING);
  await rm(staging, { recursive: true, force: true });
  if (paths.length === 0) return { restored: [], stuck: [] };
  const checkout = (extra: string[]) => async (batch: string[]) => {
    await spawnGit({ cwd: dir, args: ['checkout-index', '-f', '-z', '--stdin', ...extra], input: Buffer.from(batch.map((p) => `${p}\0`).join(''), 'latin1'), timeoutMs: UNDO_TIMEOUT_MS, signal });
  };
  // The path under the staging folder is the longer one: a file that does not fit there git writes straight to its place.
  // Sorted out by length, because a batch that fails is halved down to single paths, a process for each.
  const room = PATH_MAX - Buffer.byteLength(staging) - 2;
  const notStaged = await eachBatch(paths.filter((rel) => rel.length <= room), checkout([`--prefix=${staging}/`]), signal);
  const stuck: string[] = [];
  const direct: string[] = [];
  const restored: string[] = [];
  await inParallel(paths, async (rel) => {
    check?.();
    const there = await lookAt(dir, rel);
    if ((await blockedAbove(dir, rel, (p) => onDisk(dir, p))) || there === UNREACHABLE || there?.isDirectory()) return void stuck.push(rel);
    if (rel.length > room || notStaged.has(rel)) return void direct.push(rel);
    const target = onDisk(dir, rel);
    try {
      await mkdir(onDisk(dir, path.posix.dirname(rel)), { recursive: true });
      await rename(onDisk(staging, rel), target);
      restored.push(rel);
    } catch (err) {
      if (!isStuck(err)) throw err;
      stuck.push(rel);
    }
  });
  check?.();
  const failed = await eachBatch(direct, checkout([]), signal);
  for (const rel of direct) (failed.has(rel) ? stuck : restored).push(rel);
  await rm(staging, { recursive: true, force: true });
  return { restored, stuck };
}

/**
 * The same for paths only git reaches: a file with the merge's bytes is removed or replaced, one that is gone comes back.
 * The index is that of HEAD. Returns what stays as it is.
 */
async function undoThroughGit(dir: string, files: readonly TouchedFile[], signal?: AbortSignal): Promise<string[]> {
  const feed = (args: string[]) => async (lines: string[]) => {
    await spawnGit({ cwd: dir, args, input: Buffer.from(lines.map((l) => `${l}\0`).join(''), 'latin1'), timeoutMs: UNDO_TIMEOUT_MS, signal });
  };
  const listed = async (which: '-d' | '--others') => new Set((await gitLatin1(dir, ['ls-files', which, '-z'], signal)).split('\0'));
  const names = (some: readonly TouchedFile[]) => some.map((t) => t.rel);
  const failed = new Set<string>();

  // The added ones first, as one of them may stand where a file has to come back.
  const others = await listed('--others');
  const added = files.filter((t) => t.added && others.has(t.rel));
  const addedHashes = await hashReadable(dir, names(added), signal);
  const remove = added.filter((t) => addedHashes.get(t.rel) === t.after);
  if (remove.length > 0) {
    // `git rm` takes only what the index knows, and takes it out of there again.
    await feed(['update-index', '-z', '--index-info'])(remove.map((t) => `${t.mode} ${t.after}\t${t.rel}`));
    for (const rel of await eachBatch(names(remove), feed(['--literal-pathspecs', 'rm', '-q', '-f', '--pathspec-from-file=-', '--pathspec-file-nul']), signal)) failed.add(rel);
    await dropMergeState(dir, signal);
  }

  const gone = await listed('-d');
  const before = files.filter((t) => !t.added);
  const hashes = await hashReadable(dir, names(before.filter((t) => !gone.has(t.rel))), signal);
  const restore = before.filter((t) => gone.has(t.rel) || (t.before !== t.after && hashes.get(t.rel) === t.after));
  for (const rel of await eachBatch(names(restore), feed(['checkout-index', '-f', '-z', '--stdin']), signal)) failed.add(rel);

  const settled = new Set([...remove, ...restore]);
  const kept = [...added, ...before].filter((t) => !settled.has(t) && (t.added || hashes.get(t.rel) !== t.before));
  return [...failed, ...names(kept)];
}

/** `git rev-parse HEAD`. */
export async function headSha(dir: string): Promise<string> {
  const { stdout } = await execGit(dir, ['rev-parse', 'HEAD']);
  return stdout.trim();
}

/**
 * True only when `refs/remotes/origin/<branch>` exists, is already an ancestor
 * of `HEAD`, and no merge is in progress. False on any error (missing tracking
 * ref, unborn HEAD, etc.) so callers fall back to the full merge path.
 */
export async function remoteIsMerged(dir: string, branch: string): Promise<boolean> {
  try {
    const inProgress = await execGit(dir, ['rev-parse', '-q', '--verify', 'MERGE_HEAD']).then(
      () => true,
      unlessRefused(false),
    );
    if (inProgress) return false;
    await execGit(dir, ['merge-base', '--is-ancestor', `refs/remotes/origin/${branch}`, 'HEAD']);
    return true;
  } catch (err) {
    rethrowRefusal(err);
    return false;
  }
}

/**
 * Is the file in the working tree exactly what commit `rev` holds at `relPath`? Local and cheap (`git hash-object` against
 * `git rev-parse rev:path`), no blob is fetched. False on any error: the file is then not known to be the merge result.
 */
export async function fileMatchesCommit(dir: string, rev: string, relPath: string): Promise<boolean> {
  try {
    const worktree = await execGit(dir, ['hash-object', '--', relPath]);
    const committed = await execGit(dir, ['rev-parse', `${rev}:${relPath}`]);
    return worktree.stdout.trim() !== '' && worktree.stdout.trim() === committed.stdout.trim();
  } catch (err) {
    rethrowRefusal(err);
    return false;
  }
}

/**
 * Repo-root-relative paths that differ between two commits — what a merge
 * from `from` to `to` changed in the working tree. `--no-renames`: a rename
 * lists both of its paths (and needs no blobs in a partial clone). `-z`: a
 * non-ASCII file name comes back as-is, not C-quoted.
 */
export async function filesChangedBetween(dir: string, from: string, to: string): Promise<string[]> {
  const { stdout } = await execGit(dir, ['diff', '--name-only', '--no-renames', '-z', from, to]);
  return stdout.split('\0').filter(Boolean);
}

export async function hasRemote(dir: string, signal?: AbortSignal): Promise<boolean> {
  const { stdout } = await execGit(dir, ['remote'], undefined, undefined, signal);
  return stdout.split('\n').some((l) => l.trim() === 'origin');
}

/**
 * `git remote add origin <url>` — connects an ALREADY-EXISTING local
 * (git-initialized but remote-less) space to a repository after the fact
 * ("Connect git" on a local space). Distinct from `clone`: this space's
 * working tree and history already exist on disk; the caller is expected to
 * have already confirmed the remote is empty (`isEmptyRemote`) before
 * calling this, and to `push` right after so the two histories are
 * reconciled by "local wins, remote is empty" rather than by a merge.
 */
export async function addRemote(dir: string, repoUrl: string): Promise<void> {
  assertRemoteAllowed(repoUrl);
  await execGit(dir, ['remote', 'add', 'origin', repoUrl]);
}

/** `git remote remove <name>` — best-effort rollback of `addRemote` when the push right after it fails, so a failed "Connect git" attempt doesn't leave a dangling origin pointing at a repo the space was never actually connected to. Caller is expected to swallow the "no such remote" failure itself if it can't guarantee `addRemote` ran first. */
export async function removeRemote(dir: string, name: string): Promise<void> {
  await execGit(dir, ['remote', 'remove', name]);
}

/** `git rev-list --left-right --count HEAD...origin/<branch>` -> { ahead, behind }. Assumes fetch already happened. */
export async function aheadBehind(dir: string, branch: string): Promise<{ ahead: number; behind: number }> {
  try {
    const { stdout } = await execGit(dir, ['rev-list', '--left-right', '--count', `HEAD...refs/remotes/origin/${branch}`]);
    const [ahead, behind] = stdout
      .trim()
      .split(/\s+/)
      .map((n) => Number(n) || 0);
    return { ahead: ahead ?? 0, behind: behind ?? 0 };
  } catch (err) {
    rethrowRefusal(err);
    return { ahead: 0, behind: 0 };
  }
}

export async function currentBranch(dir: string): Promise<string> {
  const { stdout } = await execGit(dir, ['rev-parse', '--abbrev-ref', 'HEAD']);
  return stdout.trim() || 'main';
}

/** One commit of `git log --follow`: what it did to the file (A/M/D/R/C/T, git's status letter) and the path the file had in it. */
export interface FileRevision extends PageHistoryEntry {
  status: string;
  path: string;
}

/**
 * `git log --follow` for one file, newest first, capped at `max`. For a folder
 * (an artifact) the path stays `relPath` and the status is `D` only when the
 * commit did nothing but delete. `--follow` goes past the commit that created
 * the file: to whatever was at the path before, and to a file it was copied
 * from or merely resembles - which of the commits are a PAGE's own is decided
 * by gitSync.ts. `askpassScript`/`spaceSlug`: in a partial clone, `--follow`'s
 * rename detection needs the historical blobs to diff against, so it can
 * lazily fetch from the promisor remote same as `mergeFetchedRemote` above -
 * pass the same credentials or it fails the same way.
 */
export async function fileRevisions(
  dir: string,
  relPath: string,
  max?: number,
  askpassScript?: string,
  spaceSlug?: string,
): Promise<FileRevision[]> {
  const mark = `\x1e${randomUUID()}\x1e`; // a commit subject or author cannot guess it
  const sep = '\x1f'; // unit separator: won't appear in a commit subject
  const format = `${mark}%H${sep}%an${sep}%aI${sep}%s${mark}`;
  const args = ['log', '-z', ...(max === undefined ? [] : [`--max-count=${max}`]), `--pretty=format:${format}`, '--name-status', '--follow', '--', `:(literal)${relPath}`];
  const { stdout } = await readClone(dir, askpassScript, spaceSlug, (env) => execGit(dir, args, env));
  // <mark>header<mark>changes, again and again; changes = `<status> NUL <path> [NUL <path>] NUL ...` (-z leaves every path as it is).
  const records = stdout.split(mark).slice(1);
  return records
    .filter((_, i) => i % 2 === 0)
    .map((header, n) => {
      const [sha, author, date, ...rest] = header.split(sep);
      const fields = (records[2 * n + 1] ?? '').replace(/^[\0\n]+/, '').split('\0');
      const changes: Array<{ status: string; path: string }> = [];
      for (let i = 0; fields[i]; ) {
        const status = fields[i][0];
        const paths = status === 'R' || status === 'C' ? 2 : 1;
        changes.push({ status, path: fields[i + paths] ?? relPath });
        i += paths + 1;
      }
      const one = changes.length === 1 && !changes[0].path.startsWith(`${relPath}/`) ? changes[0] : undefined;
      const status = one?.status ?? (changes.length > 0 && changes.every((change) => change.status === 'D') ? 'D' : 'M');
      return { sha, author, date, message: rest.join(sep), status, path: one?.path ?? relPath };
    });
}

/** `<sha>:<path>`, one argument to git: a revision that starts with a dash would be read as an option instead. */
function fileAt(sha: string, relPath: string): string {
  if (sha.startsWith('-')) throw new GitError(['show'], 'invalid revision');
  return `${sha}:${relPath}`;
}

/** `fileRevisions` as the plain list of commits. */
export async function fileHistory(dir: string, relPath: string, max = 100, askpassScript?: string, spaceSlug?: string): Promise<PageHistoryEntry[]> {
  return (await fileRevisions(dir, relPath, max, askpassScript, spaceSlug)).map(({ sha, author, date, message }) => ({ sha, author, date, message }));
}

/** Does `relPath` (a file or a folder) exist in commit `sha`? */
export async function pathExistsAt(dir: string, sha: string, relPath: string): Promise<boolean> {
  return (await execGit(dir, ['ls-tree', '--name-only', sha, '--', relPath])).stdout.trim() !== '';
}

/**
 * The file's content at `sha` — `git show sha:path`. Throws GitError if that
 * path didn't exist at that commit. `askpassScript`/`spaceSlug`: same partial-
 * clone lazy-fetch story as `fileHistory`/`mergeFetchedRemote` — the blob for
 * an old revision may not be local yet.
 */
export async function showFileAt(
  dir: string,
  sha: string,
  relPath: string,
  askpassScript?: string,
  spaceSlug?: string,
): Promise<string> {
  const { stdout } = await readClone(dir, askpassScript, spaceSlug, (env) => execGit(dir, ['show', fileAt(sha, relPath)], env));
  return stdout;
}

/**
 * The raw BYTES of the file at `sha` — `git show sha:path` without the utf8
 * decoding showFileAt does (which would corrupt a pdf/office file). Same
 * partial-clone lazy-fetch story as showFileAt.
 */
export async function showFileBytesAt(
  dir: string,
  sha: string,
  relPath: string,
  askpassScript?: string,
  spaceSlug?: string,
): Promise<Buffer> {
  return readClone(dir, askpassScript, spaceSlug, (env) => gitBytes(dir, ['show', fileAt(sha, relPath)], env));
}

async function gitBytes(dir: string, args: string[], env?: NodeJS.ProcessEnv): Promise<Buffer> {
  try {
    return (await spawnGit({ cwd: dir, args, env, encoding: 'buffer' })).stdout;
  } catch (err) {
    throw gitErrorOf(args, err);
  }
}

/** Size in bytes of the blob at `sha:path` (`git cat-file -s`), without reading it. */
export async function fileSizeAt(dir: string, sha: string, relPath: string, askpassScript?: string, spaceSlug?: string): Promise<number> {
  const { stdout } = await readClone(dir, askpassScript, spaceSlug, (env) => execGit(dir, ['cat-file', '-s', fileAt(sha, relPath)], env));
  return Number.parseInt(stdout.trim(), 10);
}

/**
 * True if any *.md file under `root` (relative to `dir`) still has an
 * unresolved conflict marker. Plain Node fs recursion rather than `git
 * grep`'s pathspec globbing (whose "does a bare `*.md` cross directory
 * boundaries" behavior is subtle enough not to bet a status flag on).
 */
/**
 * Every tracked file across the WHOLE working tree (deliberately NOT scoped
 * to a rootPath — see hasConflictMarkers's own doc comment for the bug this
 * fixes: a conflict in a file outside the space's rootPath, in a repo shared
 * by multiple spaces, used to go unnoticed and get pushed) that still has an
 * unresolved git conflict marker at the start of a line.
 *
 * `git grep -l -E '^<<<<<<< |^>>>>>>> '` rather than hasConflictMarkers's own
 * hand-rolled fs walk: grep is git's own notion of "tracked file" (no need
 * to hand-maintain the .md/.excalidraw.svg extension list or reimplement
 * .gitignore-ish skipping), and it is git's own conflict-marker convention
 * being tested for, so the two can never drift apart. Called with cwd=dir
 * (the space's repo root), so it naturally covers the whole tree regardless
 * of the caller's own rootPath.
 *
 * Not through execGit, deliberately: `git grep` exits 1 (not an error, no
 * stderr) when nothing matches, which execGit's wrapper would otherwise
 * report as a GitError — this treats "exit 1, no stderr" as the clean "no
 * conflicts" case and only re-throws a genuine failure.
 */
export async function listConflictedFiles(dir: string): Promise<string[]> {
  const args = ['grep', '-l', '-E', '^<<<<<<< |^>>>>>>> '];
  try {
    const { stdout } = await spawnGit({ cwd: dir, args });
    return stdout
      .split('\n')
      .map((l) => l.trim())
      .filter(Boolean);
  } catch (err) {
    const e = err as GitExecFailure;
    if (e.code === 1 && !e.stderr?.trim()) return []; // no matches — not a failure
    throw gitErrorOf(args, err);
  }
}

/**
 * "Take the version from Git" (owner ask: nobody is ever going to resolve a
 * git-native space's conflicts by hand) — throws away everything local and
 * makes HEAD match `origin/<branch>` exactly. The opposite of
 * mergeFetchedRemote/commitConflictState, which keep local conflict markers
 * as the merge's own resolution.
 *
 *  1. `fetch origin` (auth env, same as every other remote op here).
 *  2. Commit whatever is currently uncommitted first — `add -A` then a
 *     commit under FOLIO_COMMITTER, same identity/shape as
 *     commitConflictState — so the backup branch below is a COMPLETE
 *     snapshot of what's about to be discarded. If the index is mid-merge
 *     (MERGE_HEAD present), `add -A` clears every "unmerged path" from the
 *     index, so the plain `git commit` right after completes the merge (as
 *     an ordinary, if odd-shaped, commit) instead of refusing — exactly how
 *     commitConflictState already handles this same situation.
 *  3. If HEAD (after that commit, if any) differs from `origin/<branch>`,
 *     branch HEAD off as `folio-backup/<YYYYMMDD-HHMMSS>` — a real, ordinary
 *     ref this function never deletes, so recovering the discarded state
 *     later is a plain `git checkout`/`cherry-pick` away. `backupRef: null`
 *     when HEAD already matched the remote (nothing would be discarded).
 *  4. `changed` = every path `git diff --name-only HEAD origin/<branch>`
 *     reports — computed BEFORE the reset, i.e. exactly the files the reset
 *     is about to touch (added, removed, or changed).
 *  5. `git reset --hard origin/<branch>` then `git clean -fd` — working tree
 *     and index now match the remote exactly, untracked local-only files
 *     removed too.
 *
 * Every step that can lazily fetch a blob under this repo's partial clone
 * (`--filter=blob:none`, see clone()'s doc comment) — fetch, diff, reset,
 * clean — gets the auth env, not just fetch itself.
 */
/** Paths whose working-tree content differs from `origin/<branch>` — i.e. what a push could change on the remote. Repo-root relative, same as listConflictedFiles. */
export async function filesDifferingFromRemote(
  dir: string,
  branch: string,
  askpassScript?: string,
  spaceSlug?: string,
): Promise<string[]> {
  const { stdout } = await readClone(dir, askpassScript, spaceSlug, (env) => execGit(dir, ['diff', '--name-only', `refs/remotes/origin/${branch}`], env));
  return stdout
    .split('\n')
    .map((l) => l.trim())
    .filter(Boolean);
}

export async function resetToRemote(
  dir: string,
  branch: string,
  askpassScript?: string,
  spaceSlug?: string,
): Promise<{ backupRef: string | null; changed: string[]; collisions: string[] }> {
  const env = await remoteAuthEnv(askpassScript, spaceSlug, undefined, await originUrl(dir));

  await execGit(dir, ['fetch', '--no-tags', 'origin', branchRefspec(branch)], env);

  const { set: restricted } = await stageAll(dir);
  const { stdout: headOut } = await execGit(dir, ['rev-parse', 'HEAD']);
  let snapshot = headOut.trim();
  const { stdout: statusOut } = await execGit(dir, ['status', '--porcelain', '--untracked-files=no']);
  if (statusOut.trim()) {
    // Not on the branch of the space: what is on disk may be half of a merge, and a reset that fails or is killed from
    // here on must not leave it there to be pushed.
    const { stdout: tree } = await execGit(dir, ['write-tree']);
    const identity = { GIT_AUTHOR_NAME: FOLIO_COMMITTER.name, GIT_AUTHOR_EMAIL: FOLIO_COMMITTER.email, GIT_COMMITTER_NAME: FOLIO_COMMITTER.name, GIT_COMMITTER_EMAIL: FOLIO_COMMITTER.email };
    snapshot = (await execGit(dir, ['commit-tree', tree.trim(), '-p', snapshot, '-m', 'folio: snapshot before reset-to-remote'], identity)).stdout.trim();
  }

  const { stdout: remoteOut } = await execGit(dir, ['rev-parse', `refs/remotes/origin/${branch}`]);
  let backupRef: string | null = null;
  let collisions: string[] = [];
  if (snapshot !== remoteOut.trim()) {
    const now = new Date();
    const pad = (n: number) => String(n).padStart(2, '0');
    const stamp =
      `${now.getUTCFullYear()}${pad(now.getUTCMonth() + 1)}${pad(now.getUTCDate())}-` +
      `${pad(now.getUTCHours())}${pad(now.getUTCMinutes())}${pad(now.getUTCSeconds())}`;
    backupRef = `folio-backup/${stamp}`;
    // Taken already by an attempt that failed within the same second.
    if (await execGit(dir, ['rev-parse', '--verify', '-q', `refs/heads/${backupRef}`]).then(() => true, unlessRefused(false))) backupRef += `-${randomUUID().slice(0, 8)}`;
    await execGit(dir, ['branch', backupRef, snapshot]);
  }

  const changed = await filesChangedBetween(dir, snapshot, `refs/remotes/origin/${branch}`);

  // Restricted files live only here: git would overwrite them where the remote has a file of that path, and they are not the remote's to take away.
  const held = await holdRestricted(dir, restricted, changed);
  try {
    await execGit(dir, ['reset', '--hard', `refs/remotes/origin/${branch}`], env);
    // Ignored (restricted) files are not cleaned without -x, unless a `.gitignore` of the remote re-includes them: `-e` outranks it.
    const { stdout: untracked } = await execGit(dir, ['ls-files', '--others', '--exclude-standard', '-z']);
    const keep = restricted ? untracked.split('\0').filter((p) => p && isRestrictedPath(restricted, p)) : [];
    await execGit(dir, ['clean', '-fd', ...keep.flatMap((p) => ['-e', ignoreLine(p, false)])], env);
  } finally {
    collisions = await restoreHeld(dir, held);
  }
  await writeConflictLedger(dir, []);

  return { backupRef, changed, collisions };
}

/**
 * KNOWN BUG, left as-is (server/gitSync.ts's performSync now uses
 * listConflictedFiles instead — see that call site): this only walks
 * `rootPath`, so a conflict left in a file OUTSIDE the space's own rootPath
 * — reachable whenever multiple spaces share one repo — was invisible here
 * and got reported/pushed as clean. Kept around (and still exercised by
 * gitNative.test.ts) because it's a cheap, dependency-free rootPath-scoped
 * check that's still correct for the common case of one repo per space;
 * listConflictedFiles is the whole-tree, git-native replacement for the one
 * caller that actually needs to be right about the shared-repo case.
 */
export async function hasConflictMarkers(dir: string, rootRelPath: string): Promise<boolean> {
  const path = await import('node:path');
  const root = path.join(dir, rootRelPath || '');

  async function walk(abs: string): Promise<boolean> {
    let entries;
    try {
      entries = await readdir(abs, { withFileTypes: true });
    } catch (err) {
      rethrowRefusal(err);
      return false;
    }
    for (const entry of entries) {
      if (entry.name === '.git' || entry.name.startsWith('.')) continue;
      const full = path.join(abs, entry.name);
      if (entry.isDirectory()) {
        if (await walk(full)) return true;
      } else if (entry.isFile() && /\.mdx?$/i.test(entry.name)) {
        const content = await readFile(full, 'utf8').catch(unlessRefused(''));
        if (content.includes('<<<<<<<')) return true;
      }
    }
    return false;
  }

  return walk(root);
}

// --- unresolved-conflict ledger ---------------------------------------------
//
// A conflicted merge is staged and committed (commitConflictState), which
// removes git's unmerged index entries — and deletion / binary conflicts leave
// no text markers behind. The ledger remembers, durably (a file inside the
// clone's own .git, so it survives a restart and is never committed or pushed),
// every path that conflicted until someone explicitly resolves it.

export type ConflictKind = 'text' | 'deleted' | 'binary';

export interface ConflictRecord {
  /** Repo-root-relative path. */
  path: string;
  /** text: markers in the file; deleted: one side deleted what the other edited; binary: both sides changed a file with no mergeable text. */
  kind: ConflictKind;
  /** deleted only: which side removed the file ('folio' = this clone, 'git' = the remote). */
  deletedBy?: 'folio' | 'git';
  /** Blob of this clone's version / the remote's version (absent when that side deleted it). */
  oursSha?: string;
  theirsSha?: string;
}

function ledgerFile(dir: string): string {
  return path.join(dir, '.git', 'folio-conflicts.json');
}

export async function readConflictLedger(dir: string): Promise<ConflictRecord[]> {
  try {
    const parsed = JSON.parse(await readFile(ledgerFile(dir), 'utf8')) as unknown;
    return Array.isArray(parsed) ? (parsed as ConflictRecord[]).filter((r) => r && typeof r.path === 'string') : [];
  } catch (err) {
    rethrowRefusal(err);
    return [];
  }
}

export async function writeConflictLedger(dir: string, records: ConflictRecord[]): Promise<void> {
  if (records.length === 0) {
    await rm(ledgerFile(dir), { force: true });
    return;
  }
  await writeFile(ledgerFile(dir), JSON.stringify(records, null, 2), 'utf8');
}

/**
 * Reads the merge's unmerged index entries (call right after a conflicted
 * mergeFetchedRemote, BEFORE commitConflictState clears them) and adds each
 * path to the ledger. Existing records for the same path are replaced.
 */
export async function recordMergeConflicts(dir: string): Promise<ConflictRecord[]> {
  const { stdout } = await execGit(dir, ['ls-files', '-u', '-z']);
  const byPath = new Map<string, Map<number, string>>();
  for (const row of stdout.split('\0').filter(Boolean)) {
    const tab = row.indexOf('\t');
    if (tab < 0) continue;
    const [, sha, stage] = row.slice(0, tab).split(' ');
    const p = row.slice(tab + 1);
    if (!byPath.has(p)) byPath.set(p, new Map());
    byPath.get(p)!.set(Number(stage), sha);
  }
  const fresh: ConflictRecord[] = [];
  for (const [p, stages] of byPath) {
    const ours = stages.get(2);
    const theirs = stages.get(3);
    if (stages.has(1) && ours && !theirs) fresh.push({ path: p, kind: 'deleted', deletedBy: 'git', oursSha: ours });
    else if (stages.has(1) && theirs && !ours) fresh.push({ path: p, kind: 'deleted', deletedBy: 'folio', theirsSha: theirs });
    else {
      const file = path.join(dir, p);
      // The remote may have left a link here: what it points to may never end or never answer.
      const text = (await lstat(file).catch(unlessRefused(null)))?.isFile() ? await readFile(file, 'utf8').catch(unlessRefused('')) : '';
      const hasMarkers = /^<<<<<<< /m.test(text) && /^>>>>>>> /m.test(text);
      fresh.push({ path: p, kind: hasMarkers ? 'text' : 'binary', oursSha: ours, theirsSha: theirs });
    }
  }
  const keep = (await readConflictLedger(dir)).filter((r) => !byPath.has(r.path));
  const all = [...keep, ...fresh];
  await writeConflictLedger(dir, all);
  return all;
}

/** Binary-safe `git cat-file blob <sha>`. */
export async function readBlob(dir: string, sha: string, askpassScript?: string, spaceSlug?: string): Promise<Buffer> {
  return readClone(dir, askpassScript, spaceSlug, (env) => gitBytes(dir, ['cat-file', 'blob', sha], env));
}

// ---------------------------------------------------------------------------
// Restricted pages never go to git (GHSA-f4q8 B)
// ---------------------------------------------------------------------------

/**
 * What stays out of git for one space's repository, in REPOSITORY paths: exact files, and folders (`prefixes`, each
 * ending in `/`). Computed from the database by server/gitRestricted.ts at every commit and push, so a rule set, lifted
 * or followed by a move changes the next commit. Only a repository WITH a remote is subject to it (a local-only space
 * keeps its full history; connecting it pushes a fresh root commit of the filtered tree, see commitFilteredRoot).
 */
export interface RestrictedSet {
  files: Set<string>;
  prefixes: string[];
  /** Attachments of the set whose bytes the remote already has: not secret, git treats them like any file. */
  published?: Set<string>;
  /** How many pages (a page with a rule and every page below it) the set stands for; informational. */
  pages?: number;
}

export function isRestrictedPath(set: RestrictedSet, p: string): boolean {
  if (set.published?.has(p)) return false;
  if (set.files.has(p)) return true;
  return set.prefixes.some((prefix) => p.startsWith(prefix));
}

function isEmptySet(set: RestrictedSet): boolean {
  return set.files.size === 0 && set.prefixes.length === 0;
}

/** The set to enforce for `dir`, or null: not a space repository, or no remote (nothing can leave it). */
async function restrictedFor(dir: string, signal?: AbortSignal): Promise<RestrictedSet | null> {
  const { restrictedSetForDir } = await import('./gitRestricted.js');
  const set = await restrictedSetForDir(dir);
  if (!set) return null;
  if (!(await hasRemote(dir, signal))) return null;
  await dropUnusableNames(dir, set);
  set.published = await publishedFiles(dir, set, signal);
  return set;
}

/** A name git's line-based files cannot carry, or one no file system holds. */
const CONTROL_CHARS = /[\x00-\x1f\x7f]/g;
const unusableName = (p: string): boolean => p.search(CONTROL_CHARS) >= 0 || p.length > 4096 || p.split('/').some((part) => Buffer.byteLength(part) > 255);

/**
 * A page's text names whatever it likes. A name no file can carry, with nothing on disk under it, is left out of the
 * set: it must not reach git's arguments or the exclude file and stop every commit of the space.
 */
async function dropUnusableNames(dir: string, set: RestrictedSet): Promise<void> {
  const missing = async (p: string): Promise<boolean> => unusableName(p) && !(await lstat(path.join(dir, p)).then(() => true, unlessRefused(false)));
  for (const file of set.files) if (await missing(file)) set.files.delete(file);
  const prefixes: string[] = [];
  for (const prefix of set.prefixes) if (!(await missing(prefix.replace(/\/$/, '')))) prefixes.push(prefix);
  set.prefixes = prefixes;
}

const EXCLUDE_BEGIN = '# >>> folio restricted pages (managed, do not edit)';
const EXCLUDE_END = '# <<< folio restricted pages';

function ignoreLine(p: string, dirOnly: boolean): string {
  // A line cannot hold a line break: each control character matches any one character, which ignores no less.
  const escaped = p.replace(/[\\*?[\]]/g, '\\$&').replace(CONTROL_CHARS, '?').replace(/ +$/, (spaces) => spaces.replace(/ /g, '\\ '));
  return `/${escaped}${dirOnly ? '/' : ''}`;
}

/** Rewrites the Folio-managed block of `.git/info/exclude` (other lines stay) so `git add -A`, `clean -fd` and merges treat the restricted paths as ignored files. */
async function writeExcludeBlock(dir: string, set: RestrictedSet | null, signal?: AbortSignal): Promise<void> {
  const { stdout } = await execGit(dir, ['rev-parse', '--git-path', 'info/exclude'], undefined, undefined, signal);
  const file = path.resolve(dir, stdout.trim());
  const current = await readFile(file, 'utf8').catch(unlessRefused(''));
  const begin = current.indexOf(EXCLUDE_BEGIN);
  const end = begin >= 0 ? current.indexOf(EXCLUDE_END, begin) : -1;
  const without = begin >= 0 && end >= 0 ? current.slice(0, begin) + current.slice(end + EXCLUDE_END.length).replace(/^\n/, '') : current;
  let next = without;
  if (set && !isEmptySet(set)) {
    const lines = [...[...set.files].filter((p) => !set.published?.has(p)).sort().map((p) => ignoreLine(p, false)), ...[...set.prefixes].sort().map((p) => ignoreLine(p.replace(/\/$/, ''), true))];
    next = `${without}${without && !without.endsWith('\n') ? '\n' : ''}${EXCLUDE_BEGIN}\n${lines.join('\n')}\n${EXCLUDE_END}\n`;
  }
  if (next === current) return;
  signal?.throwIfAborted();
  await mkdir(path.dirname(file), { recursive: true });
  const tmp = `${file}.${randomUUID()}.tmp`;
  signal?.throwIfAborted();
  await writeFile(tmp, next, { signal });
  signal?.throwIfAborted();
  await rename(tmp, file);
}

const UNTRACK_BATCH = 100;

async function untrackRestricted(dir: string, set: RestrictedSet, signal?: AbortSignal): Promise<void> {
  const specs = [...set.files, ...[...set.prefixes].map((p) => p.replace(/\/$/, ''))].map((p) => `:(literal)${p}`);
  const published = [...(set.published ?? [])].map((p) => `:(exclude,literal)${p}`);
  for (let i = 0; i < specs.length; i += UNTRACK_BATCH) {
    await execGit(dir, ['rm', '-r', '-q', '-f', '--cached', '--ignore-unmatch', '--', ...specs.slice(i, i + UNTRACK_BATCH), ...published], undefined, undefined, signal);
  }
}

/**
 * Before every `git add -A`: the restricted paths go into the managed exclude block and out of the index (the
 * working-tree files stay), so the commit that follows records their deletion and nothing of theirs is staged.
 * Returns the set that applies (null: none).
 */
export async function prepareStage(dir: string, signal?: AbortSignal): Promise<RestrictedSet | null> {
  const set = await restrictedFor(dir, signal);
  await writeExcludeBlock(dir, set, signal);
  if (set && !isEmptySet(set)) await untrackRestricted(dir, set, signal);
  return set;
}

/** Throws when `HEAD`'s tree, or any commit `push` would send, holds a restricted path (added or changed; a deletion is what we want). */
export async function assertNothingRestrictedPushed(dir: string, branch: string, set: RestrictedSet): Promise<void> {
  const { stdout: tree } = await execGit(dir, ['ls-tree', '-r', '--name-only', '-z', 'HEAD']);
  const inTree = tree.split('\0').find((p) => p && isRestrictedPath(set, p));
  if (inTree) throw new GitError(['push'], `refusing to push: "${inTree}" belongs to a restricted page and stays on the Folio server`);
  const range = await unpushedRange(dir, branch);
  const { stdout } = await execGit(dir, ['log', '-m', '--name-only', '-z', '--format=', '--diff-filter=AMCRT', '--no-renames', range]);
  const inHistory = stdout.split('\0').find((p) => p && isRestrictedPath(set, p));
  if (inHistory) throw new GitError(['push'], `refusing to push: a commit holds "${inHistory}", which belongs to a restricted page and stays on the Folio server`);
}

async function unpushedRange(dir: string, branch: string): Promise<string> {
  const known = await execGit(dir, ['rev-parse', '--verify', '-q', `refs/remotes/origin/${branch}`]).then(
    () => true,
    unlessRefused(false),
  );
  return known ? `refs/remotes/origin/${branch}..HEAD` : 'HEAD';
}

/** In the git dir while commits not pushed yet may hold a page under a path it had before it was restricted, which no rule names. */
async function squashMarker(dir: string): Promise<string> {
  const { stdout } = await execGit(dir, ['rev-parse', '--git-path', 'folio-squash-next-push']);
  return path.resolve(dir, stdout.trim());
}

/** Call when a page becomes restricted: the next push sends the outgoing commits as one, without their history. Ordinary marker-write errors are logged and ignored; SpaceOwnershipLostError from isGitRepo propagates. */
export async function squashNextPush(dir: string): Promise<void> {
  if (!(await isGitRepo(dir))) return;
  await squashMarker(dir).then((file) => writeFile(file, '')).catch((err) => {
    // eslint-disable-next-line no-console
    console.error(`[git] ${dir}: could not note that a page was restricted; commits not pushed yet may hold it under a former path:`, err);
  });
}

/**
 * The last line of defence before a push (guardedPush): leftovers are taken out of the tree with one more commit, a
 * history of not-yet-pushed commits that ever held a restricted file, or may have (squashNextPush), is squashed into a
 * single commit on top of what the remote has (the old tip stays in `refs/folio/pre-squash/*`, local only), and then the
 * whole thing is verified.
 */
async function ensureNothingRestrictedLeaves(dir: string, branch: string): Promise<void> {
  const set = await prepareStage(dir);
  const marked = await entryExists(await squashMarker(dir));
  if (!set || (isEmptySet(set) && !marked)) return;
  const { stdout: pending } = await execGit(dir, ['diff', '--cached', '--name-only']);
  if (pending.trim()) {
    await execGit(dir, ['-c', `user.name=${FOLIO_COMMITTER.name}`, '-c', `user.email=${FOLIO_COMMITTER.email}`, 'commit', '-m', 'folio:update']);
  }
  try {
    if (marked && Number((await execGit(dir, ['rev-list', '--count', await unpushedRange(dir, branch)])).stdout) > 1) {
      throw new GitError(['push'], 'a page was restricted since the last push');
    }
    await assertNothingRestrictedPushed(dir, branch, set);
    return;
  } catch (err) {
    if (!(err instanceof GitError)) throw err;
    const range = await unpushedRange(dir, branch);
    const { stdout } = await execGit(dir, ['ls-tree', '-r', '--name-only', '-z', 'HEAD']);
    if (stdout.split('\0').some((p) => p && isRestrictedPath(set, p))) throw err; // the tree itself is bad: nothing to squash into
    const parent = range === 'HEAD' ? null : `refs/remotes/origin/${branch}`;
    if (parent && !(await execGit(dir, ['merge-base', '--is-ancestor', parent, 'HEAD']).then(() => true, unlessRefused(false)))) throw err;
    const stamp = new Date().toISOString().replace(/[:.]/g, '-');
    await execGit(dir, ['update-ref', `refs/folio/pre-squash/${stamp}`, 'HEAD']);
    const env = { GIT_AUTHOR_NAME: FOLIO_COMMITTER.name, GIT_AUTHOR_EMAIL: FOLIO_COMMITTER.email, GIT_COMMITTER_NAME: FOLIO_COMMITTER.name, GIT_COMMITTER_EMAIL: FOLIO_COMMITTER.email };
    const { stdout: sha } = await execGit(dir, ['commit-tree', 'HEAD^{tree}', ...(parent ? ['-p', parent] : []), '-m', 'folio:update'], env);
    await execGit(dir, ['reset', '--soft', sha.trim()]);
    await assertNothingRestrictedPushed(dir, branch, set);
  }
}

/**
 * A fresh ROOT commit of the working tree without the restricted paths, for connecting a local space to a remote: the
 * repository gets one commit and no history, so nothing restricted that older commits hold can reach it. The previous
 * tip is kept in `refs/folio/pre-connect` (local, never pushed). Returns the number of restricted paths left out.
 */
export async function commitFilteredRoot(dir: string, message: string, author: GitIdentity): Promise<{ previousTip: string | null; restricted: number }> {
  const { set } = await stageAll(dir);
  const previousTip = await execGit(dir, ['rev-parse', '--verify', '-q', 'HEAD']).then(
    (r) => r.stdout.trim(),
    unlessRefused(null),
  );
  if (previousTip) await execGit(dir, ['update-ref', 'refs/folio/pre-connect', previousTip]);
  const { stdout: tree } = await execGit(dir, ['write-tree']);
  const env = { GIT_AUTHOR_NAME: author.name, GIT_AUTHOR_EMAIL: author.email, GIT_COMMITTER_NAME: FOLIO_COMMITTER.name, GIT_COMMITTER_EMAIL: FOLIO_COMMITTER.email };
  const { stdout: sha } = await execGit(dir, ['commit-tree', tree.trim(), '-m', message], env);
  await execGit(dir, ['update-ref', 'HEAD', sha.trim()]);
  return { previousTip, restricted: set?.pages ?? 0 };
}

/** Undoes commitFilteredRoot after a failed connect: the branch goes back to the previous tip and the index to it. */
export async function revertFilteredRoot(dir: string, previousTip: string | null): Promise<void> {
  if (previousTip) {
    await execGit(dir, ['update-ref', 'HEAD', previousTip]);
    await execGit(dir, ['reset', '-q']);
  }
  await writeExcludeBlock(dir, null);
}

async function heldRootOf(dir: string): Promise<string> {
  const { stdout } = await execGit(dir, ['rev-parse', '--git-path', 'folio-held']);
  return path.resolve(dir, stdout.trim());
}

/** Whether a directory above `repoRel` is a file or a symlink: nothing is read or written through it. */
async function blockedAbove(dir: string, repoRel: string, at: (rel: string) => string | Buffer = (rel) => path.join(dir, rel)): Promise<boolean> {
  const parts = repoRel.split('/');
  for (let i = 1; i < parts.length; i += 1) {
    const st = await lstat(at(parts.slice(0, i).join('/'))).catch(unlessRefused(null));
    if (!st) return false;
    if (!st.isDirectory()) return true;
  }
  return false;
}

/** The regular files of the working tree that the set names, exactly or by folder. */
async function localRestrictedFiles(dir: string, set: RestrictedSet): Promise<string[]> {
  const found = new Set<string>();
  const visit = async (rel: string): Promise<void> => {
    if (await blockedAbove(dir, rel)) return;
    const st = await lstat(path.join(dir, rel)).catch(unlessRefused(null));
    if (st?.isFile()) found.add(rel);
    else if (st?.isDirectory()) for (const name of await readdir(path.join(dir, rel))) await visit(`${rel}/${name}`);
  };
  for (const file of set.files) if ((await lstat(path.join(dir, file)).catch(unlessRefused(null)))?.isFile()) await visit(file);
  for (const prefix of set.prefixes) await visit(prefix.replace(/\/$/, ''));
  return [...found];
}

/**
 * The attachments of the set whose local bytes a branch of the remote holds, or held, at the same path (pushed while
 * their page was open, or never the page's own). They are not secret: taking them out of git would only delete other
 * people's files, again after every push. Page files and property sidecars are never published: a restricted page leaves.
 */
export async function publishedPaths(dir: string, repoPaths: readonly string[]): Promise<Set<string>> {
  if (repoPaths.length === 0 || !(await hasRemote(dir))) return new Set();
  return publishedFiles(dir, { files: new Set(repoPaths), prefixes: [] });
}

async function publishedFiles(dir: string, set: RestrictedSet, signal?: AbortSignal): Promise<Set<string>> {
  const published = new Set<string>();
  if (isEmptySet(set)) return published;
  const { isPageFile } = await import('./fileAccess.js');
  const candidates = (await localRestrictedFiles(dir, set)).filter((p) => !isPageFile(p) && !/(^|\/)\.folio\//.test(p));
  if (candidates.length === 0) return published;
  const { stdout: refs } = await execGit(dir, ['for-each-ref', '--format=%(objectname)', 'refs/remotes/origin'], undefined, undefined, signal);
  const tips = refs.split('\n').filter(Boolean);
  if (tips.length === 0) return published;
  // One sync asks for every commit and the push: the answer stands while neither the remote's tips nor the files change.
  const stats = await Promise.all(candidates.map(async (p) => {
    const st = await lstat(path.join(dir, p), { bigint: true });
    return [p, String(st.mtimeNs), String(st.ctimeNs), String(st.size), String(st.ino)];
  }));
  const key = JSON.stringify([tips, stats]);
  const cached = publishedCache.get(dir);
  if (cached?.key === key) return new Set(cached.published);
  const blobs = new Map<string, Set<string>>();
  for (let i = 0; i < candidates.length; i += UNTRACK_BATCH) {
    const specs = candidates.slice(i, i + UNTRACK_BATCH).map((p) => `:(literal)${p}`);
    const { stdout } = await execGit(dir, ['log', ...tips, '-m', '--raw', '-z', '--no-abbrev', '--no-renames', '--format=', '--', ...specs], undefined, undefined, signal);
    const fields = stdout.split('\0');
    for (let n = 0; n + 1 < fields.length; n += 1) {
      const header = fields[n]!.replace(/^\n+/, '');
      if (!header.startsWith(':')) continue;
      const [, , before, after] = header.split(' ');
      const name = fields[n + 1]!;
      const seen = blobs.get(name) ?? new Set<string>();
      blobs.set(name, seen.add(before!).add(after!));
      n += 1;
    }
  }
  const known = candidates.filter((p) => blobs.has(p));
  const hashes = await hashFiles(dir, known, signal);
  for (const p of known) if (blobs.get(p)!.has(hashes.get(p) ?? '')) published.add(p);
  publishedCache.set(dir, { key, published: new Set(published) });
  return published;
}

const publishedCache = new Map<string, { key: string; published: Set<string> }>();

/**
 * The blob each file would have, in one git process. `--stdin-paths` reads one name per line (a leading quote opens a
 * quoted one): a name with a line break cannot be passed and gets no hash, so it stays restricted.
 */
async function hashFiles(dir: string, paths: readonly string[], signal?: AbortSignal): Promise<Map<string, string>> {
  const listed = paths.filter((p) => !/[\r\n]/.test(p));
  if (listed.length === 0) return new Map();
  const input = listed.map((p) => `${p.startsWith('"') ? './' : ''}${p}\n`).join('');
  const hashes = (await spawnGit({ cwd: dir, args: ['hash-object', '--stdin-paths'], input, signal })).stdout.split('\n');
  return new Map(listed.map((p, i) => [p, hashes[i]!]));
}

/** Every folder above `p`, outermost first. */
function foldersOf(p: string): string[] {
  const parts = p.split('/');
  return parts.slice(1).map((_, i) => parts.slice(0, i + 1).join('/'));
}

/**
 * Local restricted files an incoming change would destroy (git overwrites ignored files without a word): moved under
 * `.git/folio-held`. That is a file at the same path, a directory at it, a file or symlink where one of its folders is,
 * and the same names in another case (one file on a case-insensitive volume).
 */
async function holdRestricted(dir: string, set: RestrictedSet | null, incoming: readonly string[]): Promise<string[]> {
  if (!set || isEmptySet(set) || incoming.length === 0) return [];
  const heldRoot = await heldRootOf(dir);
  const names = new Set(incoming.map((p) => p.toLowerCase()));
  const folders = new Set([...names].flatMap(foldersOf));
  const local: string[] = [];
  for (const p of await localRestrictedFiles(dir, set)) {
    const name = p.toLowerCase();
    if (!isRestrictedPath(set, p) || !(names.has(name) || folders.has(name) || foldersOf(name).some((f) => names.has(f)))) continue;
    // A copy an earlier, failed sync could not put back is the only one there is: never replace it. Checked before anything moves.
    if (await lstat(path.join(heldRoot, p)).then(() => true, unlessRefused(false))) throw new Error(`a local copy of the restricted file "${p}" is still set aside in .git/folio-held; restore it before syncing`);
    local.push(p);
  }
  const held: string[] = [];
  try {
    for (const p of local) {
      if (leaseLost()) throw new GitError(['merge'], 'lease lost');
      await mkdir(path.dirname(path.join(heldRoot, p)), { recursive: true });
      await rename(path.join(dir, p), path.join(heldRoot, p));
      held.push(p);
    }
  } catch (err) {
    if (!leaseLost()) {
      for (const p of held) {
        if (leaseLost()) break;
        await rename(path.join(heldRoot, p), path.join(dir, p)).catch(unlessRefused(undefined));
      }
    }
    throw err;
  }
  return held;
}

/**
 * Whether a set-aside file can go back to `repoRel`: no file or symlink among its folders, no directory at it, and the
 * name does not open a file git tracks under another spelling (a case-insensitive volume).
 */
export async function canPutBack(dir: string, repoRel: string): Promise<boolean> {
  if (await blockedAbove(dir, repoRel)) return false;
  const st = await lstat(path.join(dir, repoRel)).catch(unlessRefused(null));
  if (!st) return true;
  if (st.isDirectory()) return false;
  const { stdout } = await execGit(dir, ['ls-files', '-z', '--', `:(icase,literal)${repoRel}`]);
  const names = stdout.split('\0').filter(Boolean);
  return names.length === 0 || names.includes(repoRel);
}

/** What the remote brought to `repoRel` (or to a folder of it): its blob, and the commit and author that put it there. */
export async function pushedAt(dir: string, repoRel: string): Promise<{ incoming?: string; commit?: string; author?: string }> {
  for (const at of [repoRel, ...foldersOf(repoRel).reverse()]) {
    const type = await execGit(dir, ['cat-file', '-t', `HEAD:${at}`]).then((r) => r.stdout.trim(), unlessRefused(null));
    if (at !== repoRel && type !== 'blob') continue;
    const { stdout } = await execGit(dir, ['log', '-1', '--diff-filter=AMT', '--format=%H%x00%an <%ae>', 'HEAD', '--', `:(icase,literal)${at}`]).catch(unlessRefused({ stdout: '' }));
    const [commit, author] = stdout.trim().split('\0');
    if (!commit) continue;
    const incoming = type === 'blob' ? (await execGit(dir, ['rev-parse', `HEAD:${at}`])).stdout.trim() : undefined;
    return { incoming, commit, author };
  }
  return {};
}

/**
 * Puts held files back. A held path git tracks again (the incoming change brought a file there) is a collision and
 * stays under `.git/folio-held` for the caller (gitRestricted.settleCollisions); a path git does not track has at most
 * the remote's leftover on disk (a modify/delete conflict, resolved as "stays deleted"), which gives way to the local
 * file. One that cannot go back at all (canPutBack) is quarantined.
 */
export async function restoreHeld(dir: string, held: readonly string[], check?: () => void): Promise<string[]> {
  if (held.length === 0) return [];
  const assertLease = () => {
    check?.();
    if (leaseLost()) throw new GitError(['merge'], 'lease lost');
  };
  assertLease();
  const heldRoot = await heldRootOf(dir);
  const tracked = await trackedOf(dir, held);
  const collisions: string[] = [];
  let failure: unknown;
  for (const p of held) {
    if (tracked.has(p)) {
      collisions.push(p);
      continue;
    }
    assertLease();
    try {
      if (!(await canPutBack(dir, p))) {
        assertLease();
        await quarantineFile(dir, path.join(heldRoot, p), p, await pushedAt(dir, p));
        continue;
      }
      await keepUnknownFile(dir, p);
      assertLease();
      await rm(path.join(dir, p), { force: true });
      assertLease();
      await mkdir(path.dirname(path.join(dir, p)), { recursive: true });
      assertLease();
      await rename(path.join(heldRoot, p), path.join(dir, p));
    } catch (err) {
      if (leaseLost()) throw err;
      const { STUCK_CODES } = await import('./gitRestricted.js');
      if (STUCK_CODES.has((err as NodeJS.ErrnoException).code ?? '')) await quarantineFile(dir, path.join(heldRoot, p), p);
      else failure ??= err;
    }
  }
  if (failure) throw failure;
  return collisions;
}

async function trackedOf(dir: string, paths: readonly string[]): Promise<Set<string>> {
  // The whole index, not pathspecs: git refuses a pathspec that leads through a symlink.
  const { stdout } = await execGit(dir, ['ls-files', '-z']);
  const all = new Set(stdout.split('\0'));
  return new Set(paths.filter((p) => all.has(p)));
}

/** Where `restoreHeld` leaves the collisions (and where settleCollisions reads them from). */
export const heldRootFor = heldRootOf;

/**
 * Puts back every file a killed process left under `.git/folio-held` (a merge or reset interrupted mid-way): the
 * untracked ones return to their paths, the ones git tracks again are returned as collisions for
 * gitRestricted.settleCollisions. Cluster acquisition runs it before the scan, so a restricted page never vanishes.
 */
export async function recoverHeld(dir: string, check?: () => void): Promise<{ restored: string[]; trackedCollisions: string[] }> {
  const held = await listHeld(dir);
  const trackedCollisions = await restoreHeld(dir, held, check);
  const collided = new Set(trackedCollisions);
  return { restored: held.filter((p) => !collided.has(p)), trackedCollisions };
}

/** Whether anything, or the file `rel`, may be set aside: cheap, for every scan. */
export async function hasHeldFiles(dir: string, rel?: string): Promise<boolean> {
  const git = await lstat(path.join(dir, '.git')).catch(unlessRefused(null));
  if (!git) return false;
  if (git.isDirectory() && !(await lstat(path.join(dir, '.git', 'folio-held')).catch(unlessRefused(null)))) return false;
  const held = await listHeld(dir);
  return rel === undefined ? held.length > 0 : held.includes(rel);
}

/**
 * The set-aside files a killed or failed sync never settled. `untracked` go back as they are, `tracked` are
 * collisions. A copy whose path holds bytes git has never seen is in neither: those are newer restricted content, the
 * copy stays aside and a sync that reaches the path refuses (holdRestricted).
 */
export async function pendingHeld(dir: string): Promise<{ untracked: string[]; tracked: string[] }> {
  const held = await listHeld(dir);
  if (held.length === 0) return { untracked: [], tracked: [] };
  const tracked = await trackedOf(dir, held);
  const untracked: string[] = [];
  for (const p of held) {
    if (tracked.has(p)) continue;
    const st = await lstat(path.join(dir, p)).catch(unlessRefused(null));
    if (!st?.isFile() || (await blockedAbove(dir, p)) || (await gitHasBytes(dir, p))) untracked.push(p);
  }
  return { untracked, tracked: [...tracked] };
}

async function gitHasBytes(dir: string, repoRel: string): Promise<boolean> {
  const { stdout } = await execGit(dir, ['hash-object', `--path=${repoRel}`, '--', repoRel]);
  return execGit(dir, ['cat-file', '-e', stdout.trim()], { GIT_NO_LAZY_FETCH: '1' }).then(
    () => true,
    unlessRefused(false),
  );
}

/** Every file under `.git/folio-held`, by its repository path. */
export async function listHeld(dir: string): Promise<string[]> {
  const heldRoot = await heldRootOf(dir);
  const held: string[] = [];
  const walk = async (abs: string, rel: string): Promise<void> => {
    const entries = await readdir(abs, { withFileTypes: true }).catch((err) => {
      if (err.code === 'ENOENT') return [];
      throw err;
    });
    for (const e of entries) {
      const r = rel ? `${rel}/${e.name}` : e.name;
      if (e.isDirectory()) await walk(path.join(abs, e.name), r);
      else if (e.isFile()) held.push(r);
    }
  };
  await walk(heldRoot, '');
  return held;
}

/**
 * Moves `file` under `.git/folio-quarantine/<when>-<id>/<repoRel>`: a restricted file that cannot go back into the
 * working tree. Nothing there is served, committed, pushed or ever overwritten. Returns the path inside `dir`.
 */
export async function quarantineFile(dir: string, file: string, repoRel: string, pushed: object = {}): Promise<string> {
  const kept = await moveToQuarantine(dir, file, repoRel);
  const { recordAudit } = await import('./audit.js');
  const space = path.basename(path.resolve(dir));
  recordAudit(null, 'git.restricted_quarantined', space, { path: repoRel, quarantine: kept, ...pushed });
  // eslint-disable-next-line no-console
  console.warn(`[git] ${space}: a restricted copy of "${repoRel}" was not put back, it is kept in ${kept}`);
  return kept;
}

async function moveToQuarantine(dir: string, file: string | Buffer, repoRel: string): Promise<string> {
  if (leaseLost()) throw new GitError(['merge'], 'lease lost');
  const { stdout } = await execGit(dir, ['rev-parse', '--git-path', 'folio-quarantine']);
  const stamp = new Date().toISOString().replace(/[:.]/g, '-');
  const folder = path.join(path.resolve(dir, stdout.trim()), `${stamp}-${randomUUID().slice(0, 8)}`);
  let target = path.join(folder, repoRel);
  if (leaseLost()) throw new GitError(['merge'], 'lease lost');
  await mkdir(path.dirname(target), { recursive: true })
    .then(() => {
      if (leaseLost()) throw new GitError(['merge'], 'lease lost');
      return rename(file, target);
    })
    .catch(async (err: NodeJS.ErrnoException) => {
      if (err.code !== 'ENAMETOOLONG') throw err;
      if (leaseLost()) throw new GitError(['merge'], 'lease lost');
      // The path in here is longer than the one the file had.
      target = path.join(folder, 'file-with-a-long-path');
      await mkdir(folder, { recursive: true });
      if (leaseLost()) throw new GitError(['merge'], 'lease lost');
      await rename(file, target);
    });
  return path.relative(dir, target).split(path.sep).join('/');
}

/** Whether the file at `repoRel` is the one `rev` has there, or the beginning of it: what a merge writes, cut off or not. */
export async function beginsLike(dir: string, rev: string, repoRel: string): Promise<boolean> {
  const [current, theirs] = await Promise.all([
    readFile(path.join(dir, repoRel)).catch(unlessRefused(null)),
    runGitBytes(dir, ['cat-file', '--filters', `${rev}:${repoRel}`]).catch(unlessRefused(null)),
  ]);
  return current !== null && theirs !== null && theirs.subarray(0, current.length).equals(current);
}

/** Before a set-aside file replaces the one at `repoRel`: bytes git does not have would be lost, so they are quarantined. */
export async function keepUnknownFile(dir: string, repoRel: string): Promise<void> {
  const file = path.join(dir, repoRel);
  if (!(await lstat(file).catch(unlessRefused(null)))?.isFile()) return;
  if (!(await gitHasBytes(dir, repoRel))) await quarantineFile(dir, file, repoRel);
}
