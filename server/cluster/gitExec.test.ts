import * as fs from 'node:fs/promises';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import * as git from '../git.js';
import { runGit, runGitBytes, spawnGit, type GitExecFailure } from './gitExec.js';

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
