/**
 * The one place that starts git. Every call of the server goes through `spawnGit` (server/cluster/gitExecGuard.test.ts
 * fails on a direct one), so each has: an args ARRAY and no shell, a timeout, an output limit, an optional AbortSignal,
 * an environment without Folio's secrets (server/gitEnv.ts), an entry in the list shutdown waits for, and errors
 * without credentials in them. What to run and how a failure reads is up to the callers: server/git.ts for the
 * operations of a space, the helpers below for the cluster code.
 */
import { execFile, type ChildProcess } from 'node:child_process';
import { redactUrlUserinfo } from '../../shared/redactUrl.js';
import { gitEnv } from '../gitEnv.js';

export const GIT_TIMEOUT_MS = 60_000;
export const GIT_MAX_BUFFER = 64 * 1024 * 1024;
export const GIT_MAX_BUFFER_BYTES = 256 * 1024 * 1024;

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

/** What `spawnGit` rejects with: the error of `execFile`, its texts without credentials. */
export interface GitExecFailure extends Error {
  /** The exit code; a string (`ENOENT`, `ABORT_ERR`, `ERR_CHILD_PROCESS_STDIO_MAXBUFFER`) when git did not exit by itself. */
  code?: number | string | null;
  killed?: boolean;
  signal?: NodeJS.Signals | null;
  /** Absent when no process was started (an argument Node refuses). */
  stderr?: string;
}

/** Git processes started here that may hold lock files. */
const runningGit = new Set<ChildProcess>();

function trackGit(child: ChildProcess): void {
  runningGit.add(child);
  const done = () => runningGit.delete(child);
  child.once('exit', done).once('error', done);
}

/**
 * Shutdown: a git still running when the process exits is SIGKILLed by the container and leaves its lock files.
 * Waits up to `waitMs`, then sends SIGTERM, on which git removes them itself.
 */
export async function finishRunningGit(waitMs: number): Promise<void> {
  const exited = (ms: number) => {
    let timer: NodeJS.Timeout | undefined;
    return Promise.race([
      Promise.all([...runningGit].map((child) => new Promise((resolve) => child.once('exit', resolve).once('error', resolve)))),
      new Promise((resolve) => (timer = setTimeout(resolve, ms))),
    ]).finally(() => clearTimeout(timer));
  };
  await exited(waitMs);
  if (runningGit.size === 0) return;
  for (const child of runningGit) child.kill('SIGTERM');
  await exited(1_000);
}

/** Takes the userinfo of URLs, and the token this call was given, out of a text git wrote. */
function withoutCredentials(text: string, token: string | undefined): string {
  const clean = redactUrlUserinfo(text);
  return token ? clean.split(token).join('***') : clean;
}

export function spawnGit(options: SpawnGitOptions & { encoding: 'buffer' }): Promise<{ stdout: Buffer; stderr: string }>;
export function spawnGit(options: SpawnGitOptions & { encoding?: 'utf8' }): Promise<{ stdout: string; stderr: string }>;
export function spawnGit(options: SpawnGitOptions & { encoding?: 'utf8' | 'buffer' }): Promise<{ stdout: string | Buffer; stderr: string }> {
  const token = options.env?.FOLIO_ONEOFF_TOKEN;
  return new Promise((resolve, reject) => {
    const child = execFile(
      'git',
      [...options.args],
      {
        cwd: options.cwd,
        timeout: options.timeoutMs ?? GIT_TIMEOUT_MS,
        maxBuffer: options.maxBuffer ?? GIT_MAX_BUFFER,
        signal: options.signal,
        encoding: options.encoding ?? 'utf8',
        // A partial clone fetches a missing blob in the middle of a local command, from an address nobody checked. Only a call
        // whose environment comes with a checked remote (server/git.ts, remoteAuthEnv) turns that on.
        env: gitEnv({ GIT_NO_LAZY_FETCH: '1', ...options.env }),
      } as { encoding: 'buffer' },
      (err, stdout, rawStderr) => {
        const stderr = withoutCredentials(String(rawStderr), token);
        if (!err) return resolve({ stdout, stderr });
        // Node repeats the command line and stderr in the message, the command line in `cmd` and both in the stack.
        const failure = err as GitExecFailure & { cmd?: string };
        failure.message = withoutCredentials(failure.message, token);
        if (failure.stack) failure.stack = withoutCredentials(failure.stack, token);
        if (failure.cmd) failure.cmd = withoutCredentials(failure.cmd, token);
        failure.stderr = stderr;
        reject(failure);
      },
    );
    trackGit(child);
    if (options.onStderrChunk) child.stderr?.on('data', (chunk: Buffer | string) => options.onStderrChunk!(String(chunk)));
    if (options.input !== undefined) {
      // A git that exits before it read everything reports why itself; the broken pipe on this side adds nothing.
      child.stdin?.on('error', () => {});
      child.stdin?.end(options.input);
    }
  });
}

function describeFailure(args: readonly string[], err: GitExecFailure): Error {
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
    () => false,
  );
}
