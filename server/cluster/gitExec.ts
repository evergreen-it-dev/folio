/**
 * The one place that starts git. Every call of the server goes through `spawnGit` (server/cluster/gitExecGuard.test.ts
 * fails on a direct one), so each has: an args ARRAY and no shell, a timeout, an output limit, an optional AbortSignal,
 * an environment without Folio's secrets (server/gitEnv.ts), an entry in the list shutdown waits for, and errors
 * without credentials in them. Git runs in a process group of its own, so that stopping it stops its helpers (ssh,
 * git-remote-https, hooks) as well. What to run and how a failure reads is up to the callers: server/git.ts for the
 * operations of a space, the helpers below for the cluster code.
 */
import { spawn, type ChildProcess } from 'node:child_process';
import { redactUrlUserinfo } from '../../shared/redactUrl.js';
import { gitEnv } from '../gitEnv.js';
import { assertPathAllowed, SpaceOwnershipLostError } from './spaceContext.js';

export const GIT_TIMEOUT_MS = 60_000;
export const GIT_MAX_BUFFER = 64 * 1024 * 1024;
export const GIT_MAX_BUFFER_BYTES = 256 * 1024 * 1024;
/** Between SIGTERM, on which git removes its lock files, and SIGKILL. */
const TERMINATE_GRACE_MS = 2_000;

export interface SpawnGitOptions {
  cwd: string;
  args: readonly string[];
  /** Added to the cleaned environment of this process; wins over it. */
  env?: NodeJS.ProcessEnv;
  /** Written to git's stdin. */
  input?: string | Buffer;
  timeoutMs?: number;
  maxBuffer?: number;
  signal?: AbortSignal;
  onStderrChunk?: (chunk: string) => void;
}

/** What `spawnGit` rejects with: an error as `execFile` makes them, its texts without credentials. */
export interface GitExecFailure extends Error {
  /** The exit code; a string (`ENOENT`, `ABORT_ERR`, `ERR_CHILD_PROCESS_STDIO_MAXBUFFER`) when git did not exit by itself. */
  code?: number | string | null;
  killed?: boolean;
  signal?: NodeJS.Signals | null;
  /** Absent when no process was started (an argument Node refuses). */
  stderr?: string;
  cmd?: string;
}

/** Git process groups started here that may still hold lock files: a helper can outlive git, even with redirected stdio. */
const runningGit = new Map<ChildProcess, Promise<void>>();
/** Those that were told to stop from here. */
const stoppedGit = new WeakSet<ChildProcess>();

function groupAlive(child: ChildProcess): boolean {
  return process.platform !== 'win32' && signalGroup(child, 0);
}

function trackGit(child: ChildProcess): void {
  let finish!: () => void;
  const done = new Promise<void>((resolve) => (finish = resolve));
  runningGit.set(child, done);
  let settled = false;
  const untrack = () => {
    if (settled) return;
    settled = true;
    runningGit.delete(child);
    finish();
  };
  const onClose = () => {
    if (!groupAlive(child)) return untrack();
    // A helper with redirected stdio outlived git: keep tracking the group until it exits.
    const poll = setInterval(() => {
      if (!groupAlive(child)) {
        clearInterval(poll);
        untrack();
      }
    }, 50);
    poll.unref();
  };
  child.once('close', onClose).once('error', untrack);
}

/** Signals git and everything it started. False: nothing of the group is left. */
function signalGroup(child: ChildProcess, signal: NodeJS.Signals | 0): boolean {
  if (!child.pid) return false;
  if (signal) stoppedGit.add(child);
  try {
    if (process.platform === 'win32') return child.kill(signal); // no process groups there
    return process.kill(-child.pid, signal);
  } catch {
    return false; // ESRCH; EPERM on macOS when only zombies are left
  }
}

/** SIGTERM to the group, and SIGKILL to what is still there after the grace period. */
function stopGroup(child: ChildProcess): void {
  if (!signalGroup(child, 'SIGTERM')) return;
  const kill = setTimeout(() => signalGroup(child, 'SIGKILL'), TERMINATE_GRACE_MS);
  kill.unref();
  // Once the whole group is gone its number may go to another process.
  const ended = () => {
    if (!signalGroup(child, 0)) clearTimeout(kill);
  };
  child.once('exit', ended).once('close', ended);
  runningGit.get(child)?.then(() => clearTimeout(kill));
}

/** For a pod that lost the lease: none of its git processes may go on changing a repository. */
export function stopRunningGit(): void {
  for (const child of runningGit.keys()) stopGroup(child);
}

/**
 * Shutdown: a git still running when the process exits is SIGKILLed by the container and leaves its lock files.
 * Waits up to `waitMs`, then sends SIGTERM, on which git removes them itself. What ignores that is killed.
 */
export async function finishRunningGit(waitMs: number): Promise<void> {
  const exited = (ms: number) => {
    let timer: NodeJS.Timeout | undefined;
    return Promise.race([
      Promise.all([...runningGit.values()]),
      new Promise((resolve) => (timer = setTimeout(resolve, ms))),
    ]).finally(() => clearTimeout(timer));
  };
  await exited(waitMs);
  if (runningGit.size === 0) return;
  const stopped = [...runningGit.keys()];
  for (const child of stopped) signalGroup(child, 'SIGTERM');
  await exited(1_000);
  // The number of a group that has ended may belong to another process by now.
  for (const child of stopped) if (runningGit.has(child)) signalGroup(child, 'SIGKILL');
}

const abortError = (signal: AbortSignal | undefined): Error =>
  Object.assign(new Error('The operation was aborted', { cause: signal?.reason }), { name: 'AbortError', code: 'ABORT_ERR' });

/** Takes the userinfo of URLs, and the token this call was given, out of a text git wrote. */
function withoutCredentials(text: string, token: string | undefined): string {
  const clean = redactUrlUserinfo(text);
  return token ? clean.split(token).join('***') : clean;
}

export function spawnGit(options: SpawnGitOptions & { encoding: 'buffer' }): Promise<{ stdout: Buffer; stderr: string }>;
export function spawnGit(options: SpawnGitOptions & { encoding?: 'utf8' }): Promise<{ stdout: string; stderr: string }>;
export function spawnGit(options: SpawnGitOptions & { encoding?: 'utf8' | 'buffer' }): Promise<{ stdout: string | Buffer; stderr: string }> {
  const token = options.env?.FOLIO_ONEOFF_TOKEN;
  const maxBuffer = options.maxBuffer ?? GIT_MAX_BUFFER;
  return new Promise((resolve, reject) => {
    assertPathAllowed(options.cwd);
    if (options.signal?.aborted) return reject(Object.assign(abortError(options.signal), { killed: false, stderr: '' }));
    const child = spawn('git', [...options.args], {
      cwd: options.cwd,
      detached: process.platform !== 'win32',
      stdio: 'pipe',
      // A partial clone fetches a missing blob in the middle of a local command, from an address nobody checked. Only a call
      // whose environment comes with a checked remote (server/git.ts, remoteAuthEnv) turns that on.
      env: gitEnv({ GIT_NO_LAZY_FETCH: '1', ...options.env }),
    });
    trackGit(child);
    const out = { stdout: [] as Buffer[], stderr: [] as Buffer[] };
    const size = { stdout: 0, stderr: 0 };
    /** Why git was stopped from here; undefined when it ended by itself. */
    let stopped: Error | undefined;
    let settled = false;
    let timer: NodeJS.Timeout | undefined;

    const settle = (code: number | null, signal: NodeJS.Signals | null, startError?: Error): void => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      options.signal?.removeEventListener('abort', onAbort);
      const stdout = Buffer.concat(out.stdout);
      const stderr = withoutCredentials(Buffer.concat(out.stderr).toString('utf8'), token);
      if (code === 0 && !stopped && !startError) return resolve({ stdout: options.encoding === 'buffer' ? stdout : stdout.toString('utf8'), stderr });
      const cmd = `git ${options.args.join(' ')}`;
      const failure: GitExecFailure = startError ?? stopped ?? new Error(`Command failed: ${cmd}\n${stderr}`);
      // An error Node made has a code of its own; the command line and what git wrote may hold credentials.
      failure.code ??= code;
      failure.killed = stoppedGit.has(child);
      failure.signal = signal;
      failure.message = withoutCredentials(failure.message, token);
      if (failure.stack) failure.stack = withoutCredentials(failure.stack, token);
      failure.cmd = withoutCredentials(cmd, token);
      delete (failure as { spawnargs?: unknown }).spawnargs; // Node's copy of the arguments, `cmd` has them
      failure.stderr = stderr;
      reject(failure);
    };
    /** A helper that outlives git may hold the pipes open: they are closed here, or `close` would wait for it. */
    const end = (): void => {
      stopGroup(child);
      child.stdout?.destroy();
      child.stderr?.destroy();
    };
    const stop = (why: Error): void => {
      if (settled || stopped) return;
      stopped = why;
      end();
    };
    const collect = (name: 'stdout' | 'stderr') => (chunk: Buffer) => {
      size[name] += chunk.length;
      if (size[name] > maxBuffer) stop(Object.assign(new RangeError(`${name} maxBuffer length exceeded`), { code: 'ERR_CHILD_PROCESS_STDIO_MAXBUFFER' }));
      else out[name].push(chunk);
    };
    const onAbort = (): void => {
      stop(abortError(options.signal));
      settle(null, null);
    };
    child.once('error', (err) => settle(null, null, err));
    // Out of file descriptors (EMFILE, ENFILE), Node returns a child without pipes; its `error` event follows and says why.
    if (!child.stdout || !child.stderr || !child.stdin) return;
    timer = setTimeout(() => {
      // Git has succeeded and only a helper it left behind is still there: that is no failure of the call.
      if (child.exitCode === 0) end();
      else stop(new Error(`Command failed: git ${options.args.join(' ')}\n${Buffer.concat(out.stderr).toString('utf8')}`));
    }, options.timeoutMs ?? GIT_TIMEOUT_MS);

    child.stdout.on('data', collect('stdout'));
    child.stderr.on('data', collect('stderr'));
    if (options.onStderrChunk) child.stderr.on('data', (chunk: Buffer) => options.onStderrChunk!(chunk.toString('utf8')));
    child.once('close', (code, signal) => settle(code, signal));
    options.signal?.addEventListener('abort', onAbort, { once: true });
    // A git that exits before it read everything reports why itself; the broken pipe on this side adds nothing.
    child.stdin.on('error', () => {});
    if (options.input !== undefined) child.stdin.end(options.input);
  });
}

/** The refusal of a space is no failure of git: it goes on as it is. */
function describeFailure(args: readonly string[], err: GitExecFailure | SpaceOwnershipLostError): Error {
  if (err instanceof SpaceOwnershipLostError) return err;
  return new Error(`git ${redactUrlUserinfo(args.join(' '))} failed: ${err.stderr?.trim() || err.message}`);
}

/** Local, read-mostly calls of the cluster code (history inspection, recovery). Remote operations stay in server/git.ts. */
export async function runGit(dir: string, args: string[], signal?: AbortSignal): Promise<string> {
  try {
    return (await spawnGit({ cwd: dir, args, signal })).stdout;
  } catch (err) {
    throw describeFailure(args, err as GitExecFailure);
  }
}

export async function runGitBytes(dir: string, args: string[], signal?: AbortSignal, timeoutMs?: number): Promise<Buffer> {
  try {
    return (await spawnGit({ cwd: dir, args, encoding: 'buffer', maxBuffer: GIT_MAX_BUFFER_BYTES, signal, timeoutMs })).stdout;
  } catch (err) {
    throw describeFailure(args, err as GitExecFailure);
  }
}

export async function gitOk(dir: string, args: string[], signal?: AbortSignal): Promise<boolean> {
  return runGit(dir, args, signal).then(
    () => true,
    (err) => {
      if (err instanceof SpaceOwnershipLostError) throw err;
      return false;
    },
  );
}
