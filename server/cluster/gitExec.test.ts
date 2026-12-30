import { spawn, type ChildProcess } from 'node:child_process';
import { EventEmitter } from 'node:events';
import { readFileSync } from 'node:fs';
import * as fs from 'node:fs/promises';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import * as git from '../git.js';
import { REPOS_DIR } from '../reposDir.js';
import { gitOk, runGit, runGitBytes, spawnGit, stopRunningGit, type GitExecFailure, type SpawnGitOptions } from './gitExec.js';
import { requireSpaceContext, runWithSpaceContext, SpaceOwnershipLostError } from './spaceContext.js';

vi.mock('node:child_process', async (original) => {
  const real = await original<typeof import('node:child_process')>();
  return { ...real, spawn: vi.fn(real.spawn) };
});

describe('spawnGit', () => {
  let dir: string;
  beforeAll(async () => {
    dir = await fs.mkdtemp(path.join(os.tmpdir(), 'folio-git-exec-'));
    await runGit(dir, ['init', '-b', 'main']);
  });
  afterAll(() => fs.rm(dir, { recursive: true, force: true }));

  const failure = (p: Promise<unknown>): Promise<GitExecFailure> => p.then(() => Promise.reject(new Error('expected a failure')), (e) => e as GitExecFailure);

  it('passes stdin, and returns text or bytes', async () => {
    const { stdout } = await spawnGit({ cwd: dir, args: ['hash-object', '-w', '--stdin'], input: Buffer.from([0xff, 0x00, 0x41]) });
    expect(stdout.trim()).toMatch(/^[0-9a-f]{40}$/);
    expect(await runGitBytes(dir, ['cat-file', 'blob', stdout.trim()])).toEqual(Buffer.from([0xff, 0x00, 0x41]));
  });

  it('keeps the exit code and stderr of a failure', async () => {
    const err = await failure(spawnGit({ cwd: dir, args: ['rev-parse', '--verify', 'refs/heads/none'] }));
    expect(err.code).toBe(128);
    expect(err.stderr).toMatch(/fatal/);
    await expect(runGit(dir, ['rev-parse', '--verify', 'refs/heads/none'])).rejects.toThrow(/^git rev-parse --verify refs\/heads\/none failed: fatal/);
  });

  it('stops a call that takes too long, prints too much or is aborted', async () => {
    // `cat-file --batch` waits for its stdin, which stays open here.
    const waits = { cwd: dir, args: ['cat-file', '--batch'] };
    expect(await failure(spawnGit({ ...waits, timeoutMs: 100 }))).toMatchObject({ killed: true, signal: 'SIGTERM' });
    expect(await failure(spawnGit({ cwd: dir, args: ['help', '-a'], maxBuffer: 10 }))).toMatchObject({ code: 'ERR_CHILD_PROCESS_STDIO_MAXBUFFER' });
    const controller = new AbortController();
    const aborted = failure(spawnGit({ ...waits, signal: controller.signal }));
    controller.abort();
    expect(await aborted).toMatchObject({ name: 'AbortError' });
  });

  it('is waited for, then stopped, at shutdown', async () => {
    const running = failure(spawnGit({ cwd: dir, args: ['cat-file', '--batch'] }));
    await git.finishRunningGit(0);
    expect(await running).toMatchObject({ signal: 'SIGTERM' });
  });

  // `git <alias>` runs a shell that starts a sleep of its own, as a hook or a transport helper would.
  const tree = (script: string) => ({ cwd: dir, args: ['-c', `alias.tree=!${script}`, 'tree'] });
  const alive = (pid: number) => {
    try {
      // A killed process nobody has waited for yet is still listed.
      return !/^State:\s+Z/m.test(readFileSync(`/proc/${pid}/status`, 'utf8'));
    } catch {
      return false;
    }
  };
  async function startedTree(script: string, options: Partial<SpawnGitOptions> = {}): Promise<{ pid: number; ended: Promise<GitExecFailure> }> {
    const pids = path.join(dir, `pid-${Math.random()}`);
    const ended = failure(spawnGit({ ...tree(script.replace('PIDS', pids)), ...options }));
    await vi.waitFor(async () => expect(Number(await fs.readFile(pids, 'utf8'))).toBeGreaterThan(0));
    const pid = Number(await fs.readFile(pids, 'utf8'));
    expect(alive(pid)).toBe(true);
    return { pid, ended };
  }
  const CHILD = 'sleep 60 & echo $! > PIDS; wait';

  it.runIf(process.platform === 'linux')('stops what git started along with git: on a timeout, an abort, a fence and at shutdown', async () => {
    const late = await startedTree(CHILD, { timeoutMs: 500 });
    expect(await late.ended).toMatchObject({ killed: true });
    const controller = new AbortController();
    const aborted = await startedTree(CHILD, { signal: controller.signal });
    controller.abort();
    expect(await aborted.ended).toMatchObject({ name: 'AbortError' });
    const fenced = await startedTree(CHILD);
    stopRunningGit();
    expect(await fenced.ended).toMatchObject({ killed: true, signal: 'SIGTERM' });
    const last = await startedTree(CHILD);
    await git.finishRunningGit(0);
    await last.ended;
    await vi.waitFor(() => expect([late, aborted, fenced, last].map(({ pid }) => alive(pid))).toEqual([false, false, false, false]));
  });

  it.runIf(process.platform === 'linux').each([
    ['a fence', async () => stopRunningGit()],
    ['shutdown', () => git.finishRunningGit(0)],
  ])('stops a helper that outlives git and holds its output open: at %s', async (_when, stop) => {
    const pids = path.join(dir, `pid-${Math.random()}`);
    const ended = spawnGit(tree(`sleep 30 & echo $! > ${pids}; exit 0`));
    await vi.waitFor(async () => expect(Number(await fs.readFile(pids, 'utf8'))).toBeGreaterThan(0));
    const helper = Number(await fs.readFile(pids, 'utf8'));
    // The process group is named after git, which has ended and been waited for before anything is stopped.
    const leader = Number(readFileSync(`/proc/${helper}/stat`, 'utf8').split(' ')[4]);
    expect(leader).not.toBe(helper);
    await vi.waitFor(() => expect(() => readFileSync(`/proc/${leader}/status`)).toThrow());
    expect(alive(helper)).toBe(true);
    await stop();
    await vi.waitFor(() => expect(alive(helper)).toBe(false));
    // Git itself had succeeded.
    await expect(ended).resolves.toMatchObject({ stderr: '' });
  });

  it.runIf(process.platform === 'linux').each([
    ['a fence', async () => stopRunningGit()],
    ['shutdown', () => git.finishRunningGit(0)],
  ])('stops a helper with redirected stdio that outlives git: at %s', async (_when, stop) => {
    const pids = path.join(dir, `pid-${Math.random()}`);
    await expect(spawnGit(tree(`sleep 30 </dev/null >/dev/null 2>&1 & echo $! > ${pids}; exit 0`))).resolves.toMatchObject({ stderr: '' });
    const helper = Number(await fs.readFile(pids, 'utf8'));
    expect(helper).toBeGreaterThan(0);
    expect(alive(helper)).toBe(true);
    await stop();
    await vi.waitFor(() => expect(alive(helper)).toBe(false));
  });

  it.runIf(process.platform === 'linux')('keeps the success of a git whose helper runs into the timeout, and stops the helper', async () => {
    const pids = path.join(dir, `pid-${Math.random()}`);
    // As a hook would that leaves something behind: git is done, its output is still held open.
    const { stdout } = await spawnGit({ ...tree(`echo done; sleep 30 & echo $! > ${pids}; exit 0`), timeoutMs: 700 });
    expect(stdout).toBe('done\n');
    const helper = Number(await fs.readFile(pids, 'utf8'));
    expect(helper).toBeGreaterThan(0);
    await vi.waitFor(() => expect(alive(helper)).toBe(false));
    // One that failed, or is still at work, is a failure as before.
    expect(await failure(spawnGit({ ...tree('sleep 30 & exit 3'), timeoutMs: 700 }))).toMatchObject({ killed: true });
    expect(await failure(spawnGit({ ...tree('sleep 30; exit 0'), timeoutMs: 300 }))).toMatchObject({ killed: true, signal: 'SIGTERM' });
  });

  it('starts nothing for a call that is aborted before it begins', async () => {
    vi.mocked(spawn).mockClear();
    const err = await failure(spawnGit({ cwd: dir, args: ['status'], signal: AbortSignal.abort() }));
    expect(err).toMatchObject({ name: 'AbortError', code: 'ABORT_ERR', killed: false });
    expect(spawn).not.toHaveBeenCalled();
  });

  it('has no process group on Windows, where git alone is stopped', async () => {
    const platform = Object.getOwnPropertyDescriptor(process, 'platform')!;
    Object.defineProperty(process, 'platform', { ...platform, value: 'win32' });
    try {
      const err = await failure(spawnGit({ cwd: dir, args: ['cat-file', '--batch'], timeoutMs: 100 }));
      expect(vi.mocked(spawn).mock.lastCall![2]).toMatchObject({ detached: false });
      expect(err).toMatchObject({ killed: true, signal: 'SIGTERM' });
    } finally {
      Object.defineProperty(process, 'platform', platform);
    }
  });

  it.runIf(process.platform === 'linux')('kills what ignores SIGTERM, and does not wait for it to answer the caller', async () => {
    // The shell and its child ignore the signal, and the child holds stdout open.
    const stubborn = await startedTree('trap "" TERM; sleep 60 & echo $! > PIDS; wait; wait', { timeoutMs: 300 });
    await vi.waitFor(() => expect(alive(stubborn.pid)).toBe(false), 5_000);
    expect(await stubborn.ended).toMatchObject({ killed: true });
  }, 15_000);

  it('reports a git that cannot start and an argument Node refuses', async () => {
    expect(await failure(spawnGit({ cwd: path.join(dir, 'missing'), args: ['status'] }))).toMatchObject({ code: 'ENOENT' });
    expect(await failure(spawnGit({ cwd: dir, args: ['log', 'a\0b'] }))).toMatchObject({ code: 'ERR_INVALID_ARG_VALUE' });
  });

  it.each(['EMFILE', 'ENFILE'])('fails one call when the process is out of file descriptors (%s), and goes on', async (code) => {
    const uncaught: unknown[] = [];
    const note = (err: unknown) => uncaught.push(err);
    process.on('uncaughtException', note);
    try {
      const args = ['fetch', 'https://me:pw-in-url@git.example/x'];
      for (const call of [() => spawnGit({ cwd: dir, args, timeoutMs: 20 }), () => spawnGit({ cwd: dir, args, encoding: 'buffer', timeoutMs: 20, input: 'x', signal: new AbortController().signal })]) {
        // What Node does then: a child without pipes and without a pid, and on the next tick `error`, then `close`.
        vi.mocked(spawn).mockImplementationOnce(() => {
          const child = new EventEmitter();
          process.nextTick(() => {
            child.emit('error', Object.assign(new Error(`spawn git ${code}`), { code, syscall: 'spawn git', spawnargs: args }));
            child.emit('close', code === 'EMFILE' ? -24 : -23, null);
          });
          return child as ChildProcess;
        });
        const err = await failure(call());
        expect(err).toMatchObject({ code, killed: false, stderr: '', message: `spawn git ${code}` });
        expect(JSON.stringify([err, err.stack])).not.toContain('pw-in-url');
      }
      await new Promise((resolve) => setTimeout(resolve, 100)); // past the timeout of both
      expect(uncaught).toEqual([]);
      const started = performance.now();
      await git.finishRunningGit(3_000); // neither is waited for
      expect(performance.now() - started).toBeLessThan(1_000);
    } finally {
      process.off('uncaughtException', note);
    }
  });

  it.runIf(process.platform === 'linux')('kills at shutdown only what has not ended after SIGTERM', async () => {
    const leader = () => vi.mocked(spawn).mock.results.at(-1)!.value.pid as number;
    const obeys = await startedTree(CHILD);
    const obeysPid = leader();
    const stubborn = await startedTree('trap "" TERM; sleep 60 & echo $! > PIDS; wait; wait');
    const stubbornPid = leader();
    const kill = vi.spyOn(process, 'kill');
    try {
      await git.finishRunningGit(0);
      const sent = (signal: string) => kill.mock.calls.filter((call) => call[1] === signal).map(([pid]) => pid);
      expect(sent('SIGTERM')).toEqual([-obeysPid, -stubbornPid]);
      expect(sent('SIGKILL')).toEqual([-stubbornPid]);
    } finally {
      kill.mockRestore();
    }
    await Promise.all([obeys.ended, stubborn.ended]);
  }, 15_000);

  it('names the space of the repository it runs in', async () => {
    requireSpaceContext(true);
    try {
      const status = () => spawnGit({ cwd: path.join(REPOS_DIR, 'no-such-space'), args: ['status'] });
      expect(await failure(status())).toBeInstanceOf(SpaceOwnershipLostError);
      expect(await failure(runWithSpaceContext({ kind: 'space', space: 'no-such-space' }, status))).toMatchObject({ code: 'ENOENT' });
      await runGit(dir, ['status']);
    } finally {
      requireSpaceContext(false);
    }
  });

  it('gives the refusal of a space as it is through every helper, never as an error or an answer of git', async () => {
    const repo = path.join(REPOS_DIR, 'no-such-space');
    requireSpaceContext(true);
    try {
      for (const call of [
        () => runGit(repo, ['status']),
        () => runGitBytes(repo, ['status']),
        () => gitOk(repo, ['status']),
        () => git.headSha(repo),
        () => git.showFileBytesAt(repo, 'HEAD', 'a.md'),
        () => git.listConflictedFiles(repo),
      ]) {
        expect(await failure(call()), String(call)).toBeInstanceOf(SpaceOwnershipLostError);
      }
    } finally {
      requireSpaceContext(false);
    }
  });

  it('keeps credentials out of every text of an error', async () => {
    const token = 'tok-in-an-error';
    const err = await failure(
      spawnGit({
        cwd: dir,
        args: ['-c', `alias.leak=!echo "seen $FOLIO_ONEOFF_TOKEN at https://me:pw-in-url@git.example/x" >&2; exit 3 #`, 'leak', 'https://me:pw-in-url@git.example/x'],
        env: { FOLIO_ONEOFF_TOKEN: token },
      }),
    );
    expect(err.code).toBe(3);
    expect(err.stderr).toContain('seen *** at https://git.example/x');
    const all = JSON.stringify([err, err.message, err.stack, err.stderr]);
    expect(all).not.toContain(token);
    expect(all).not.toContain('pw-in-url');
  });
});
