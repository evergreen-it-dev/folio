import { afterAll, afterEach, describe, expect, it, vi } from 'vitest';
import { execFile } from 'node:child_process';
import * as fs from 'node:fs/promises';
import * as os from 'node:os';
import * as path from 'node:path';
import { promisify } from 'node:util';
import { parseClusterConfig } from './cluster/config.js';
import * as gitExec from './cluster/gitExec.js';
import * as cluster from './cluster/index.js';
import { SpaceOwnershipLostError } from './cluster/spaceContext.js';
import * as spaceFs from './cluster/spaceFs.js';
import * as git from './git.js';
import * as gitRestricted from './gitRestricted.js';

/**
 * Production, 15.09: 7 of 12 git spaces had the status `error` with the
 * lastError "commit -m merge with conflicts failed" on every sync tick.
 * mergeFetchedRemote treated ANY `git merge` error as a conflict, and
 * performSync then called commitConflictState — and `git commit` failed with
 * "nothing to commit", because the merge never started at all. The real cause
 * (e.g. "refusing to merge unrelated histories") got lost. This is pure git
 * logic, without a database.
 */

const run = promisify(execFile);
const roots: string[] = [];

async function sh(cwd: string, ...args: string[]): Promise<void> {
  await run('git', ['-c', 'user.name=t', '-c', 'user.email=t@t', ...args], { cwd });
}

async function tempDir(): Promise<string> {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'folio-merge-'));
  roots.push(dir);
  return dir;
}

async function repoWithCommit(dir: string, file: string, text: string): Promise<void> {
  await fs.mkdir(dir, { recursive: true });
  await sh(dir, 'init', '-q', '-b', 'main');
  await fs.writeFile(path.join(dir, file), text, 'utf8');
  await sh(dir, 'add', '-A');
  await sh(dir, 'commit', '-qm', `add ${file}`);
}

afterAll(async () => {
  await Promise.all(roots.map((dir) => fs.rm(dir, { recursive: true, force: true })));
});

describe('mergeFetchedRemote', () => {
  it('a real conflict returns { conflict: true }', async () => {
    const root = await tempDir();
    const remote = path.join(root, 'remote.git');
    await run('git', ['init', '-q', '--bare', '-b', 'main', remote]);

    const a = path.join(root, 'a');
    await repoWithCommit(a, 'f.md', 'base\n');
    await sh(a, 'remote', 'add', 'origin', remote);
    await sh(a, 'push', '-q', 'origin', 'main');

    const b = path.join(root, 'b');
    await run('git', ['clone', '-q', remote, b]);

    await fs.writeFile(path.join(a, 'f.md'), 'from A\n', 'utf8');
    await sh(a, 'commit', '-qam', 'A');
    await sh(a, 'push', '-q', 'origin', 'main');

    await fs.writeFile(path.join(b, 'f.md'), 'from B\n', 'utf8');
    await sh(b, 'commit', '-qam', 'B');
    await sh(b, 'fetch', '-q', 'origin');

    await expect(git.mergeFetchedRemote(b, 'main')).resolves.toMatchObject({ conflict: true });
  });

  it('a failed merge WITHOUT a conflict throws the real git error and does not pretend to be a conflict', async () => {
    const root = await tempDir();
    const remote = path.join(root, 'remote.git');
    await run('git', ['init', '-q', '--bare', '-b', 'main', remote]);

    const a = path.join(root, 'a');
    await repoWithCommit(a, 'a.md', 'A\n');
    await sh(a, 'remote', 'add', 'origin', remote);
    await sh(a, 'push', '-q', 'origin', 'main');

    // An independent history — this is what happens when two spaces bootstrapped the same empty repository.
    const c = path.join(root, 'c');
    await repoWithCommit(c, 'c.md', 'C\n');
    await sh(c, 'remote', 'add', 'origin', remote);
    await sh(c, 'fetch', '-q', 'origin');

    await expect(git.mergeFetchedRemote(c, 'main')).rejects.toThrow(/unrelated histories/);
    // And the working tree stays usable: no unfinished merge.
    const { stdout } = await run('git', ['status', '--porcelain'], { cwd: c });
    expect(stdout.trim()).toBe('');
  });
});

/**
 * The real cause of "stuck" spaces in production (15.09), which the previous
 * catch-all hid: `git merge` creates a merge commit, and the container has no
 * git identity at all — "Committer identity unknown". On a developer's
 * machine git guesses the name from the system itself, so the test turns on
 * user.useConfigOnly and cuts off the global profile: that is exactly how
 * the container behaves.
 */
describe('mergeFetchedRemote without a git identity in the environment', () => {
  const saved: Record<string, string | undefined> = {};
  const isolate = {
    GIT_CONFIG_GLOBAL: '/dev/null',
    GIT_CONFIG_NOSYSTEM: '1',
    GIT_CONFIG_COUNT: '1',
    GIT_CONFIG_KEY_0: 'user.useConfigOnly',
    GIT_CONFIG_VALUE_0: 'true',
  };

  it('creates the merge commit on behalf of Folio instead of "Committer identity unknown"', async () => {
    const root = await tempDir();
    const remote = path.join(root, 'remote.git');
    await run('git', ['init', '-q', '--bare', '-b', 'main', remote]);

    const a = path.join(root, 'a');
    await repoWithCommit(a, 'base.md', 'base\n');
    await sh(a, 'remote', 'add', 'origin', remote);
    await sh(a, 'push', '-q', 'origin', 'main');

    const b = path.join(root, 'b');
    await run('git', ['clone', '-q', remote, b]);

    // A divergence WITHOUT a conflict: different files — a fast-forward is impossible, a merge commit is needed.
    await fs.writeFile(path.join(a, 'remote-side.md'), 'A\n', 'utf8');
    await sh(a, 'add', '-A');
    await sh(a, 'commit', '-qm', 'remote side');
    await sh(a, 'push', '-q', 'origin', 'main');

    await fs.writeFile(path.join(b, 'local-side.md'), 'B\n', 'utf8');
    await sh(b, 'add', '-A');
    await sh(b, 'commit', '-qm', 'local side');
    await sh(b, 'fetch', '-q', 'origin');

    for (const [key, value] of Object.entries(isolate)) {
      saved[key] = process.env[key];
      process.env[key] = value;
    }
    try {
      await expect(git.mergeFetchedRemote(b, 'main')).resolves.toMatchObject({ conflict: false });
    } finally {
      for (const [key, value] of Object.entries(saved)) {
        if (value === undefined) delete process.env[key];
        else process.env[key] = value;
      }
    }

    const { stdout } = await run('git', ['log', '-1', '--format=%P|%cn'], { cwd: b });
    const [parents, committer] = stdout.trim().split('|');
    expect(parents.split(' ')).toHaveLength(2); // a real merge commit
    expect(committer).toBeTruthy();
  });
});

/**
 * "Take the version from Git" (owner ask): nobody is ever going to resolve
 * the conflicts of a git-native space by hand, so instead of resolving — a
 * full reset to the remote with a backup branch. The same scenario of a real
 * conflict as in the first test of this file, only after commitConflictState
 * we call resetToRemote instead of leaving the markers as they are.
 */
describe('resetToRemote', () => {
  it('the working tree matches the remote, backupRef contains the conflict markers', async () => {
    const root = await tempDir();
    const remote = path.join(root, 'remote.git');
    await run('git', ['init', '-q', '--bare', '-b', 'main', remote]);

    const a = path.join(root, 'a');
    await repoWithCommit(a, 'f.md', 'base\n');
    await sh(a, 'remote', 'add', 'origin', remote);
    await sh(a, 'push', '-q', 'origin', 'main');

    const b = path.join(root, 'b');
    await run('git', ['clone', '-q', remote, b]);

    await fs.writeFile(path.join(a, 'f.md'), 'from A\n', 'utf8');
    await sh(a, 'commit', '-qam', 'A');
    await sh(a, 'push', '-q', 'origin', 'main');

    await fs.writeFile(path.join(b, 'f.md'), 'from B\n', 'utf8');
    await sh(b, 'commit', '-qam', 'B');
    await sh(b, 'fetch', '-q', 'origin');

    const { conflict } = await git.mergeFetchedRemote(b, 'main');
    expect(conflict).toBe(true);
    await git.commitConflictState(b);

    // Trivial listConflictedFiles assertion on the same fixture (round
    // "conflicts must be visible" — the whole-working-tree scan performSync
    // now uses instead of the rootPath-scoped hasConflictMarkers).
    await expect(git.listConflictedFiles(b)).resolves.toEqual(['f.md']);

    const { backupRef, changed } = await git.resetToRemote(b, 'main');

    expect(changed).toContain('f.md');
    expect(backupRef).toBeTruthy();

    const fileContent = await fs.readFile(path.join(b, 'f.md'), 'utf8');
    expect(fileContent).toBe('from A\n'); // origin/main ("a"'s pushed content) wins, local B is gone

    const { stdout: statusOut } = await run('git', ['status', '--porcelain'], { cwd: b });
    expect(statusOut.trim()).toBe('');

    // The discarded conflict state survives on the backup branch.
    const { stdout: backupContent } = await run('git', ['show', `${backupRef}:f.md`], { cwd: b });
    expect(backupContent).toContain('<<<<<<<');
  });
});

describe('mergeFetchedRemote after a cluster fence', () => {
  afterEach(() => {
    vi.restoreAllMocks();
    cluster.setClusterRuntime(null);
    cluster.configureCluster(null);
  });

  function enableClusterLease(): { fence: () => void } {
    let held = true;
    cluster.configureCluster(parseClusterConfig({ FOLIO_CLUSTER_MODE: 'hot-standby', FOLIO_SECRET: 'x'.repeat(32) }));
    cluster.setClusterRuntime({
      get state() {
        return held ? 'active' : 'fenced';
      },
      podId: 'pod-a',
      isServing: () => held,
      getHeldLease: () => (held ? { podId: 'pod-a', term: 1n, generation: 1 } : null),
      fencePod: () => {
        held = false;
      },
    });
    return {
      fence: () => {
        held = false;
      },
    };
  }

  it('does not run git diff or git merge --abort when a fence stops the merge', async () => {
    const root = await tempDir();
    const remote = path.join(root, 'remote.git');
    await run('git', ['init', '-q', '--bare', '-b', 'main', remote]);

    const a = path.join(root, 'a');
    await repoWithCommit(a, 'f.md', 'base\n');
    await sh(a, 'remote', 'add', 'origin', remote);
    await sh(a, 'push', '-q', 'origin', 'main');

    const b = path.join(root, 'b');
    await run('git', ['clone', '-q', remote, b]);
    await fs.writeFile(path.join(a, 'f.md'), 'from A\n', 'utf8');
    await sh(a, 'commit', '-qam', 'A');
    await sh(a, 'push', '-q', 'origin', 'main');
    await sh(b, 'fetch', '-q', 'origin');

    const { fence } = enableClusterLease();
    const realSpawnGit = gitExec.spawnGit;
    let fencedAtMerge = false;
    const afterFenceCalls: string[][] = [];
    vi.spyOn(gitExec, 'spawnGit').mockImplementation(((opts: gitExec.SpawnGitOptions) => {
      if (fencedAtMerge) {
        afterFenceCalls.push([...opts.args]);
        return realSpawnGit(opts as never);
      }
      if (opts.args.includes('merge')) {
        fencedAtMerge = true;
        fence();
        return Promise.reject(Object.assign(new Error('git merge stopped: lease lost'), { killed: true, signal: 'SIGKILL', stderr: '' }));
      }
      return realSpawnGit(opts as never);
    }) as typeof gitExec.spawnGit);

    await expect(git.mergeFetchedRemote(b, 'main')).rejects.toThrow(/lease lost/);
    expect(fencedAtMerge).toBe(true);
    expect(afterFenceCalls).toEqual([]);
    await expect(fs.stat(path.join(b, '.git', 'folio-merge-started'))).resolves.toBeDefined();
  });

  it('does not move held restricted files back after a fence stops the merge', async () => {
    const root = await tempDir();
    const remote = path.join(root, 'remote.git');
    await run('git', ['init', '-q', '--bare', '-b', 'main', remote]);

    const a = path.join(root, 'a');
    await repoWithCommit(a, 'open.md', 'base\n');
    await sh(a, 'remote', 'add', 'origin', remote);
    await sh(a, 'push', '-q', 'origin', 'main');

    const b = path.join(root, 'b');
    await run('git', ['clone', '-q', remote, b]);
    // Local restricted file at a path the remote is about to introduce: holdRestricted parks it in .git/folio-held.
    await fs.writeFile(path.join(b, 'secret.md'), 'local secret\n', 'utf8');
    await fs.writeFile(path.join(a, 'secret.md'), 'remote public\n', 'utf8');
    await sh(a, 'add', '-A');
    await sh(a, 'commit', '-qm', 'add secret.md on remote');
    await sh(a, 'push', '-q', 'origin', 'main');
    await sh(b, 'fetch', '-q', 'origin');

    vi.spyOn(gitRestricted, 'restrictedSetForDir').mockResolvedValue({ files: new Set(['secret.md']), prefixes: [] });
    const { fence } = enableClusterLease();
    const realSpawnGit = gitExec.spawnGit;
    let fencedAtMerge = false;
    const afterFenceCalls: string[][] = [];
    vi.spyOn(gitExec, 'spawnGit').mockImplementation(((opts: gitExec.SpawnGitOptions) => {
      if (fencedAtMerge) {
        afterFenceCalls.push([...opts.args]);
        return realSpawnGit(opts as never);
      }
      if (opts.args.includes('merge')) {
        fencedAtMerge = true;
        fence();
        return Promise.reject(Object.assign(new Error('git merge stopped: lease lost'), { killed: true, signal: 'SIGKILL', stderr: '' }));
      }
      return realSpawnGit(opts as never);
    }) as typeof gitExec.spawnGit);

    await expect(git.mergeFetchedRemote(b, 'main')).rejects.toThrow(/lease lost/);
    expect(fencedAtMerge).toBe(true);
    expect(afterFenceCalls).toEqual([]);
    // Held file stays in .git/folio-held for the new leader's recovery; working tree is untouched.
    await expect(fs.readFile(path.join(b, '.git', 'folio-held', 'secret.md'), 'utf8')).resolves.toBe('local secret\n');
    await expect(fs.stat(path.join(b, 'secret.md'))).rejects.toMatchObject({ code: 'ENOENT' });
  });

  it('restoreHeld refuses to move held files once the lease is lost', async () => {
    const root = await tempDir();
    const b = path.join(root, 'b');
    await repoWithCommit(b, 'open.md', 'base\n');
    await fs.mkdir(path.join(b, '.git', 'folio-held'), { recursive: true });
    await fs.writeFile(path.join(b, '.git', 'folio-held', 'secret.md'), 'local secret\n', 'utf8');

    const { fence } = enableClusterLease();
    fence();

    await expect(git.restoreHeld(b, ['secret.md'])).rejects.toThrow(/lease lost/);
    await expect(fs.readFile(path.join(b, '.git', 'folio-held', 'secret.md'), 'utf8')).resolves.toBe('local secret\n');
    await expect(fs.stat(path.join(b, 'secret.md'))).rejects.toMatchObject({ code: 'ENOENT' });
  });

  it('quarantineFile does not move a held file if the lease is lost before rename', async () => {
    const root = await tempDir();
    const b = path.join(root, 'b');
    await repoWithCommit(b, 'open.md', 'base\n');
    const heldFile = path.join(b, '.git', 'folio-held', 'secret.md');
    await fs.mkdir(path.dirname(heldFile), { recursive: true });
    await fs.writeFile(heldFile, 'local secret\n', 'utf8');

    const { fence } = enableClusterLease();
    const realMkdir = spaceFs.mkdir;
    vi.spyOn(spaceFs, 'mkdir').mockImplementation(async (...args) => {
      const res = await realMkdir(...args);
      if (String(args[0]).includes('folio-quarantine')) fence();
      return res;
    });

    await expect(git.quarantineFile(b, heldFile, 'secret.md')).rejects.toThrow(/lease lost/);
    await expect(fs.readFile(heldFile, 'utf8')).resolves.toBe('local secret\n');
  });

  it('abortMerge does not run git reset --merge if the lease is lost during git merge --abort', async () => {
    const root = await tempDir();
    const b = path.join(root, 'b');
    await repoWithCommit(b, 'open.md', 'base\n');

    const { fence } = enableClusterLease();
    const calls: string[][] = [];
    vi.spyOn(gitExec, 'spawnGit').mockImplementation(((opts: gitExec.SpawnGitOptions) => {
      calls.push([...opts.args]);
      if (opts.args[0] === 'merge' && opts.args[1] === '--abort') {
        fence();
        return Promise.reject(Object.assign(new Error('git merge --abort stopped: lease lost'), { killed: true, signal: 'SIGKILL', stderr: '' }));
      }
      return Promise.resolve({ stdout: '', stderr: '' });
    }) as typeof gitExec.spawnGit);

    await expect(git.abortMerge(b)).rejects.toThrow(/lease lost/);
    expect(calls).toEqual([['merge', '--abort']]);
  });

  it('settleInterruptedMerge rethrows SpaceOwnershipLostError and stops on lease loss during merge-base', async () => {
    const root = await tempDir();
    const b = path.join(root, 'b');
    await repoWithCommit(b, 'open.md', 'base\n');
    const head = (await run('git', ['rev-parse', 'HEAD'], { cwd: b })).stdout.trim();
    const target = '1111111111111111111111111111111111111111';
    await fs.writeFile(
      path.join(b, '.git', 'folio-merge-in-progress.json'),
      JSON.stringify({ initialHead: head, branch: 'main', target, createdAt: new Date().toISOString(), owner: git.THIS_FOLIO }),
      'utf8',
    );

    const realSpawnGit = gitExec.spawnGit;
    // Refusal propagation (H2)
    const refusalCalls: string[][] = [];
    const spy = vi.spyOn(gitExec, 'spawnGit').mockImplementation(((opts: gitExec.SpawnGitOptions) => {
      refusalCalls.push([...opts.args]);
      if (opts.args[0] === 'merge-base') return Promise.reject(new SpaceOwnershipLostError('b'));
      return realSpawnGit(opts as never);
    }) as typeof gitExec.spawnGit);
    await expect(git.settleInterruptedMerge(b)).rejects.toBeInstanceOf(SpaceOwnershipLostError);
    expect(refusalCalls.some((a) => a[0] === 'diff' || a[0] === 'reset')).toBe(false);
    spy.mockRestore();

    // Lease loss during merge-base (H1)
    const { fence } = enableClusterLease();
    const fenceCalls: string[][] = [];
    vi.spyOn(gitExec, 'spawnGit').mockImplementation(((opts: gitExec.SpawnGitOptions) => {
      fenceCalls.push([...opts.args]);
      if (opts.args[0] === 'merge-base') {
        fence();
        return Promise.reject(Object.assign(new Error('git merge-base stopped: lease lost'), { killed: true, signal: 'SIGKILL', stderr: '' }));
      }
      return realSpawnGit(opts as never);
    }) as typeof gitExec.spawnGit);
    await expect(git.settleInterruptedMerge(b)).rejects.toThrow(/lease lost/);
    expect(fenceCalls.some((a) => a[0] === 'diff' || a[0] === 'ls-files')).toBe(false);
  });

  it('mergeOnce does not run git rm --cached or commit if the lease is lost while reading MERGE_HEAD', async () => {
    const root = await tempDir();
    const remote = path.join(root, 'remote.git');
    await run('git', ['init', '-q', '--bare', '-b', 'main', remote]);
    const a = path.join(root, 'a');
    await repoWithCommit(a, 'open.md', 'base\n');
    await sh(a, 'remote', 'add', 'origin', remote);
    await sh(a, 'push', '-q', 'origin', 'main');
    const b = path.join(root, 'b');
    await run('git', ['clone', '-q', remote, b]);
    await fs.writeFile(path.join(a, 'secret.md'), 'remote\n', 'utf8');
    await sh(a, 'add', '-A');
    await sh(a, 'commit', '-qm', 'remote secret');
    await sh(a, 'push', '-q', 'origin', 'main');
    await sh(b, 'fetch', '-q', 'origin');
    const head = (await run('git', ['rev-parse', 'HEAD'], { cwd: b })).stdout.trim();
    await fs.writeFile(path.join(b, '.git', 'MERGE_HEAD'), `${head}\n`, 'utf8');

    vi.spyOn(gitRestricted, 'restrictedSetForDir').mockResolvedValue({ files: new Set(['secret.md']), prefixes: [] });
    const { fence } = enableClusterLease();
    const realSpawnGit = gitExec.spawnGit;
    const realReadFile = spaceFs.readFile;
    const afterFenceCalls: string[][] = [];
    let fenced = false;
    vi.spyOn(spaceFs, 'readFile').mockImplementation((async (...args: unknown[]) => {
      const res = await (realReadFile as (...a: unknown[]) => Promise<unknown>)(...args);
      if (String(args[0]).endsWith('MERGE_HEAD')) {
        fenced = true;
        fence();
      }
      return res;
    }) as typeof spaceFs.readFile);
    vi.spyOn(gitExec, 'spawnGit').mockImplementation(((opts: gitExec.SpawnGitOptions) => {
      if (fenced) afterFenceCalls.push([...opts.args]);
      if (opts.args.includes('merge')) return Promise.reject(Object.assign(new Error('merge conflict'), { code: 1, stderr: 'CONFLICT' }));
      if (opts.args[0] === 'diff' && opts.args.includes('--diff-filter=U')) return Promise.resolve({ stdout: 'secret.md\0', stderr: '' });
      return realSpawnGit(opts as never);
    }) as typeof gitExec.spawnGit);

    await expect(git.mergeFetchedRemote(b, 'main')).rejects.toThrow(/CONFLICT|lease lost/);
    expect(fenced).toBe(true);
    expect(afterFenceCalls).toEqual([]);
  });
});
