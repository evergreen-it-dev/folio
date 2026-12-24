import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import { execFile, spawn } from 'node:child_process';
import * as fs from 'node:fs/promises';
import * as os from 'node:os';
import * as path from 'node:path';
import { promisify } from 'node:util';
import { setUpTestSchema } from './db/testSchema.js';
import { parseClusterConfig } from './cluster/config.js';
import * as cluster from './cluster/index.js';
import * as git from './git.js';
import * as gitSync from './gitSync.js';
import { STALE_LOCK_AGE_MS, releaseStaleLocks } from './gitLocks.js';
import * as storage from './storage.js';

/** A git killed mid-operation leaves its lock files on the volume; every later commit of the space failed on them. */
git.__allowLocalRepoPathsForTests();
const run = promisify(execFile);
const ME = { name: 'Other', email: 'o@example.test' };
const OLD = STALE_LOCK_AGE_MS + 60_000;
const cleanup: string[] = [];

async function tmp(name: string): Promise<string> {
  const d = await fs.mkdtemp(path.join(os.tmpdir(), `folio-locks-${name}-`));
  cleanup.push(d);
  return d;
}

async function repo(): Promise<string> {
  const dir = await tmp('repo');
  await fs.writeFile(path.join(dir, 'a.md'), 'a\n');
  await git.initWithCommit(dir, 'seed');
  return dir;
}

async function lock(file: string, ageMs = OLD): Promise<void> {
  await fs.mkdir(path.dirname(file), { recursive: true });
  await fs.writeFile(file, '');
  const at = new Date(Date.now() - ageMs);
  await fs.utimes(file, at, at);
}

const exists = (p: string) => fs.access(p).then(() => true, () => false);

afterAll(async () => {
  await Promise.all(cleanup.map((d) => fs.rm(d, { recursive: true, force: true })));
});

describe('abandoned git lock files', () => {
  afterEach(() => {
    cluster.configureCluster(null);
    vi.restoreAllMocks();
  });

  it('are moved aside once old, refs in subfolders included, and the commit works again', async () => {
    const dir = await repo();
    const names = ['index.lock', 'HEAD.lock', 'config.lock', 'shallow.lock', 'packed-refs.lock', 'refs/heads/main.lock', 'refs/remotes/origin/feature/x.lock'];
    for (const n of names) await lock(path.join(dir, '.git', n));
    await fs.writeFile(path.join(dir, 'a.md'), 'edited\n');
    await expect(git.commitAll(dir, 'x', ME)).rejects.toThrow(/File exists/);
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    expect((await releaseStaleLocks('one', dir)).sort()).toEqual([...names].sort());
    expect(warn.mock.calls.flat().join('\n')).toMatch(/one: removed abandoned lock index\.lock, 16m old/);
    expect(await git.commitAll(dir, 'x', ME)).toBe(true);
  });

  it('leaves a fresh lock alone', async () => {
    const dir = await repo();
    await lock(path.join(dir, '.git', 'index.lock'), 30_000);
    expect(await releaseStaleLocks('fresh', dir)).toEqual([]);
    expect(await exists(path.join(dir, '.git', 'index.lock'))).toBe(true);
  });

  it('leaves the lock of a live git alone, however old', async () => {
    const dir = await repo();
    await fs.writeFile(path.join(dir, 'a.md'), 'edited\n');
    // A commit waiting in its editor holds index.lock with no file open.
    const child = spawn('git', ['-c', 'user.name=p', '-c', 'user.email=p@example.test', 'commit', '-a'], {
      cwd: dir,
      env: { ...process.env, GIT_EDITOR: 'touch editor-open; sleep 20; echo message >' },
      stdio: 'ignore',
      detached: true,
    });
    try {
      const index = path.join(dir, '.git', 'index.lock');
      await vi.waitFor(async () => expect(await exists(path.join(dir, 'editor-open'))).toBe(true), { timeout: 10_000 });
      const at = new Date(Date.now() - OLD);
      await fs.utimes(index, at, at);
      expect(await releaseStaleLocks('live', dir)).toEqual([]);
      expect(await exists(index)).toBe(true);
    } finally {
      process.kill(-child.pid!, 'SIGKILL');
    }
  });

  async function keptFor(dir: string, args: string[], env: NodeJS.ProcessEnv = {}): Promise<void> {
    const index = path.join(dir, '.git', 'index.lock');
    const child = spawn('git', [...args, 'cat-file', '--batch'], { cwd: path.dirname(dir), env: { ...process.env, ...env }, stdio: ['pipe', 'pipe', 'ignore'] });
    try {
      // Answering means it is up and has resolved the repository.
      child.stdin.write('HEAD\n');
      await new Promise((resolve) => child.stdout.once('data', resolve));
      await lock(index);
      expect(await releaseStaleLocks('outside', dir)).toEqual([]);
      expect(await exists(index)).toBe(true);
    } finally {
      child.kill();
    }
  }

  it('sees a git pointed at the repository from outside by a relative --git-dir', async () => {
    const dir = await repo();
    await keptFor(dir, [`--git-dir=${path.basename(dir)}/.git`]);
  });

  // The environment of another process is only readable through /proc.
  it.runIf(process.platform === 'linux')('sees a git pointed at the repository by GIT_DIR', async () => {
    const dir = await repo();
    await keptFor(dir, [], { GIT_DIR: path.join(dir, '.git') });
  });

  it('leaves locks while a rebase is in progress', async () => {
    const dir = await repo();
    await fs.mkdir(path.join(dir, '.git', 'rebase-merge'));
    await lock(path.join(dir, '.git', 'index.lock'));
    expect(await releaseStaleLocks('rebase', dir)).toEqual([]);
  });

  it('follows a .git file, and never touches the shared git dir of another repository', async () => {
    const main = await repo();
    const linked = path.join(await tmp('wt'), 'space');
    await run('git', ['worktree', 'add', '-q', '-b', 'space', linked], { cwd: main });
    const own = path.join(main, '.git', 'worktrees', 'space');
    await lock(path.join(own, 'index.lock'));
    await lock(path.join(main, '.git', 'config.lock'));
    await lock(path.join(main, '.git', 'index.lock'));
    expect(await releaseStaleLocks('linked', linked)).toEqual(['index.lock']);
    expect(await exists(path.join(own, 'index.lock'))).toBe(false);
    expect(await exists(path.join(main, '.git', 'config.lock'))).toBe(true);
    expect(await exists(path.join(main, '.git', 'index.lock'))).toBe(true);

    // A .git file pointing at somebody else's git dir is not followed.
    const stranger = await tmp('stranger');
    await fs.writeFile(path.join(stranger, '.git'), `gitdir: ${path.join(main, '.git')}\n`);
    expect(await releaseStaleLocks('stranger', stranger)).toEqual([]);
    expect(await exists(path.join(main, '.git', 'index.lock'))).toBe(true);
  });

  it('a hot-standby pod without the lease touches nothing', async () => {
    const dir = await repo();
    await lock(path.join(dir, '.git', 'index.lock'));
    cluster.configureCluster(parseClusterConfig({ FOLIO_CLUSTER_MODE: 'hot-standby', FOLIO_SECRET: 's'.repeat(32) }));
    expect(await releaseStaleLocks('standby', dir)).toEqual([]);
    expect(await exists(path.join(dir, '.git', 'index.lock'))).toBe(true);
  });

  it('commits an interrupted conflicted merge as it is, keeping both sides', async () => {
    const dir = await repo();
    const g = (...args: string[]) => run('git', ['-c', 'user.name=p', '-c', 'user.email=p@example.test', ...args], { cwd: dir });
    await g('checkout', '-q', '-b', 'other');
    await fs.writeFile(path.join(dir, 'a.md'), 'theirs\n');
    await g('commit', '-qam', 'theirs');
    await g('checkout', '-q', 'main');
    await fs.writeFile(path.join(dir, 'a.md'), 'ours\n');
    await g('commit', '-qam', 'ours');
    await expect(g('merge', 'other')).rejects.toThrow();
    await lock(path.join(dir, '.git', 'index.lock'));
    await releaseStaleLocks('merge', dir);
    expect(await exists(path.join(dir, '.git', 'MERGE_HEAD'))).toBe(false);
    const text = await fs.readFile(path.join(dir, 'a.md'), 'utf8');
    expect(text).toContain('ours');
    expect(text).toContain('theirs');
    expect((await g('rev-list', '--parents', '-1', 'HEAD')).stdout.trim().split(' ')).toHaveLength(3);
  });

  it('shutdown stops a running git, which removes its own lock', async () => {
    const dir = await repo();
    await fs.writeFile(path.join(dir, '.git', 'hooks', 'pre-commit'), '#!/bin/sh\ntouch .git/hook-running\nsleep 3\n', { mode: 0o755 });
    await fs.writeFile(path.join(dir, 'a.md'), 'edited\n');
    const commit = expect(git.commitAll(dir, 'x', ME)).rejects.toThrow();
    await vi.waitFor(async () => expect(await exists(path.join(dir, '.git', 'hook-running'))).toBe(true), { timeout: 10_000 });
    await git.finishRunningGit(0);
    expect(await exists(path.join(dir, '.git', 'index.lock'))).toBe(false);
    await commit;
  });
});

describe('a space with a remote and an abandoned lock', () => {
  let teardownSchema: () => Promise<void>;
  beforeAll(async () => {
    teardownSchema = await setUpTestSchema();
  });
  afterAll(async () => {
    await teardownSchema();
  });

  it('syncs: the accumulated edits are committed and pushed', async () => {
    const bare = await tmp('bare');
    await run('git', ['init', '--bare', '-q', '-b', 'main', bare]);
    const seed = await repo();
    await run('git', ['remote', 'add', 'origin', bare], { cwd: seed });
    await git.push(seed, 'main');
    const space = await storage.createSpaceFromRepo({ name: `Locks ${Date.now()}`, repoUrl: bare, branch: 'main', rootPath: '', createdBy: null });
    const dir = storage.getRepoDir(space.slug);
    cleanup.push(dir);
    await fs.writeFile(path.join(dir, 'a.md'), 'edited while locked\n');
    await fs.writeFile(path.join(dir, 'new.md'), 'new\n');
    await lock(path.join(dir, '.git', 'index.lock'));
    await lock(path.join(dir, '.git', 'refs', 'remotes', 'origin', 'main.lock'));
    const result = await gitSync.performSync(space.slug);
    expect(result).toMatchObject({ status: 'clean', lastError: null });
    expect((await run('git', ['show', 'main:a.md'], { cwd: bare })).stdout).toBe('edited while locked\n');
    expect((await run('git', ['show', 'main:new.md'], { cwd: bare })).stdout).toBe('new\n');
  });
});
