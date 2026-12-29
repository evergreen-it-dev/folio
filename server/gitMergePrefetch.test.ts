/** The files of a big merge are fetched before it, in parts (git.fetchMergeBlobs), from a real partial clone over http. */
import { execFile } from 'node:child_process';
import * as fs from 'node:fs/promises';
import * as os from 'node:os';
import * as path from 'node:path';
import { promisify } from 'node:util';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import type { User } from '../shared/contracts.js';
import * as git from './git.js';
import * as gitSync from './gitSync.js';
import * as storage from './storage.js';
import { startGitSpaceApp, type GitSpaceApp } from './testGitSpace.js';
import { startGitHttpServer, type GitHttpServer } from './testGitHttp.js';

const run = promisify(execFile);
const FILES = 1_200;

describe('a space far behind its repository', () => {
  let app: GitSpaceApp;
  let admin: User;
  let server: GitHttpServer;
  let tmp: string;

  beforeAll(async () => {
    // The server side of the test repositories allows partial clones, as GitLab and GitHub do.
    vi.stubEnv('GIT_CONFIG_COUNT', '2');
    vi.stubEnv('GIT_CONFIG_KEY_0', 'uploadpack.allowFilter');
    vi.stubEnv('GIT_CONFIG_VALUE_0', 'true');
    vi.stubEnv('GIT_CONFIG_KEY_1', 'uploadpack.allowAnySHA1InWant');
    vi.stubEnv('GIT_CONFIG_VALUE_1', 'true');
    app = await startGitSpaceApp();
    admin = await app.user('Admin', true);
    server = await startGitHttpServer();
    tmp = await fs.mkdtemp(path.join(os.tmpdir(), 'folio-prefetch-'));
  }, 60_000);
  afterAll(async () => {
    await app?.close();
    await server?.close();
    await fs.rm(tmp, { recursive: true, force: true });
    vi.unstubAllEnvs();
  }, 60_000);

  async function behindSpace(name: string) {
    const repoUrl = await server.createSeededRepo(name, { 'README.md': '# Start\n' });
    const { slug } = await app.ok<{ slug: string }>(admin, 'POST', '/api/spaces', { name, repoUrl, branch: 'main' });
    app.spaces.push(slug);
    const clone = path.join(tmp, name);
    await run('git', ['clone', '-q', repoUrl, clone]);
    for (let i = 0; i < FILES; i++) await fs.writeFile(path.join(clone, `note-${i}.txt`), `${name} ${i}\n`);
    await run('git', ['add', '-A'], { cwd: clone });
    await run('git', ['-c', 'user.name=Pusher', '-c', 'user.email=pusher@example.test', 'commit', '-qm', 'many files'], { cwd: clone });
    await run('git', ['push', '-q', 'origin', 'HEAD:refs/heads/main'], { cwd: clone });
    const dir = storage.getRepoDir(slug);
    expect((await run('git', ['config', 'remote.origin.partialclonefilter'], { cwd: dir })).stdout.trim()).toBe('blob:none');
    return { slug, dir };
  }
  const missing = async (dir: string) => {
    const { stdout } = await run('git', ['rev-list', '--objects', '--missing=print', 'refs/remotes/origin/main'], { cwd: dir, env: { ...process.env, GIT_NO_LAZY_FETCH: '1' }, maxBuffer: 1 << 26 });
    return stdout.split('\n').filter((line) => line.startsWith('?')).length;
  };

  it('has every file of the merge before the merge starts', async () => {
    const { slug, dir } = await behindSpace('whole');
    const merge = vi.spyOn(git, 'mergeFetchedRemote');
    let leftForTheMerge = -1;
    merge.mockImplementationOnce(async (...args) => {
      leftForTheMerge = await missing(dir);
      merge.mockRestore();
      return git.mergeFetchedRemote(...args);
    });
    expect(await gitSync.performSync(slug)).toMatchObject({ status: 'clean', behind: 0 });
    expect(leftForTheMerge).toBe(0);
    expect(await fs.readFile(path.join(dir, `note-${FILES - 1}.txt`), 'utf8')).toBe(`whole ${FILES - 1}\n`);
  }, 120_000);

  /** A checkout that stops at the first `note-7*` file, after it has written others. */
  async function stopAtSeven(dir: string) {
    await fs.appendFile(path.join(dir, '.git/info/attributes'), 'note-7*.txt filter=slow\n');
    await run('git', ['config', 'filter.slow.smudge', 'sleep 5; cat'], { cwd: dir });
    git.__setMergeTimeoutForTests(3_000);
    return async () => {
      git.__setMergeTimeoutForTests();
      await run('git', ['config', '--unset', 'filter.slow.smudge'], { cwd: dir });
    };
  }
  const notes = async (dir: string) => (await fs.readdir(dir)).filter((name) => name.startsWith('note-'));

  it('pushes nothing after a merge that was cut off, until the version is taken from Git', async () => {
    const { slug, dir } = await behindSpace('cut-off');
    const remoteHead = async () => (await run('git', ['ls-remote', 'origin', 'refs/heads/main'], { cwd: dir })).stdout;
    const pushed = await remoteHead();
    const restore = await stopAtSeven(dir);
    // Somebody outside of Folio changes a file while the merge runs.
    const outside = vi.waitFor(async () => expect((await notes(dir)).length).toBeGreaterThan(0), { timeout: 30_000, interval: 10 }).then(() => fs.writeFile(path.join(dir, 'README.md'), '# Edited here\n'));
    const cutOff = { status: 'error', lastError: expect.stringContaining('an earlier merge was cut off') };
    try {
      expect(await gitSync.performSync(slug)).toMatchObject(cutOff);
    } finally {
      await restore();
    }
    await outside;
    const left = await notes(dir);
    expect(left.length).toBeGreaterThan(0);

    // As often as it is tried, a restart and an edit in between included.
    await fs.writeFile(path.join(dir, 'mine.md'), '# Mine\n');
    expect(await gitSync.performSync(slug)).toMatchObject(cutOff);
    expect(await remoteHead()).toBe(pushed);
    expect(await notes(dir)).toEqual(left);
    expect(await fs.readFile(path.join(dir, 'README.md'), 'utf8')).toBe('# Edited here\n');

    const { backupRef } = await gitSync.resetSpaceToRemote(slug);
    const saved = (await run('git', ['show', `${backupRef}:README.md`, `${backupRef}:mine.md`], { cwd: dir })).stdout;
    expect(saved).toContain('# Edited here');
    expect(saved).toContain('# Mine');
    expect(await notes(dir)).toHaveLength(FILES);
    expect(await gitSync.performSync(slug)).toMatchObject({ status: 'clean', behind: 0 });
    expect(await remoteHead()).toBe(pushed);
  }, 120_000);

  it('syncs again by itself when git refused before it wrote anything', async () => {
    const { slug, dir } = await behindSpace('refused');
    const merge = git.mergeFetchedRemote;
    const spy = vi.spyOn(git, 'mergeFetchedRemote').mockImplementationOnce(async (...args) => {
      await fs.writeFile(path.join(dir, 'note-5.txt'), 'appeared after the commit\n');
      return merge(...args);
    });
    expect(await gitSync.performSync(slug)).toMatchObject({ status: 'error', lastError: expect.stringContaining('would be overwritten') });
    spy.mockRestore();
    expect(await fs.readFile(path.join(dir, 'note-5.txt'), 'utf8')).toBe('appeared after the commit\n');
    await fs.rm(path.join(dir, 'note-5.txt'));
    expect(await gitSync.performSync(slug)).toMatchObject({ status: 'clean', behind: 0 });
  }, 120_000);

  it('keeps what one sync brought and goes on with the next one', async () => {
    const { slug, dir } = await behindSpace('parts');
    const prefetch = git.fetchMergeBlobs;
    const spy = vi.spyOn(git, 'fetchMergeBlobs');
    // Time for the first part only: the clock jumps once that part is in.
    spy.mockImplementationOnce(async (...args) => {
      const now = performance.now.bind(performance);
      let calls = 0;
      const clock = vi.spyOn(performance, 'now').mockImplementation(() => now() + (calls++ > 1 ? 60_000 : 0));
      return prefetch(...args).finally(() => clock.mockRestore());
    });
    expect(await gitSync.performSync(slug)).toMatchObject({ status: 'behind', behind: 1, lastError: null });
    expect(await missing(dir)).toBe(FILES - 500);

    expect(await gitSync.performSync(slug)).toMatchObject({ status: 'clean', behind: 0 });
    spy.mockRestore();
  }, 120_000);
});
