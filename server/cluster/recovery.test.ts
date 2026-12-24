import { randomBytes, randomUUID } from 'node:crypto';
import * as fs from 'node:fs/promises';
import * as path from 'node:path';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { setUpTestSchema } from '../db/testSchema.js';
import { getPool, query } from '../db/pool.js';
import { REPOS_DIR } from '../reposDir.js';
import * as authStore from '../auth/store.js';
import * as assistantStore from '../assistant/store.js';
import * as gitSync from '../gitSync.js';
import * as storage from '../storage.js';
import { PodRegistry } from './registry.js';
import { AcquisitionAborted, acquireAllSpaces, recoverSpaceGit } from './recovery.js';
import { runSweeperOnce } from './sweeper.js';
import { runGit } from './gitExec.js';

// A temporary REPOS_DIR: no real data/repos is touched.
vi.mock('../reposDir.js', async () => {
  const { mkdtemp, realpath } = await import('node:fs/promises');
  const { tmpdir } = await import('node:os');
  const { join } = await import('node:path');
  return { REPOS_DIR: await realpath(await mkdtemp(join(tmpdir(), 'folio-recovery-'))) };
});

/** AC7: a space left by a leader killed mid-merge, with stale locks and parked restricted files, plus the sweeper. */
let teardown: () => Promise<void>;
const slugs: string[] = [];

beforeAll(async () => {
  teardown = await setUpTestSchema();
});

afterAll(async () => {
  for (const s of slugs) await fs.rm(path.join(REPOS_DIR, s), { recursive: true, force: true });
  await teardown();
  await fs.rm(REPOS_DIR, { recursive: true, force: true });
});

async function space(): Promise<string> {
  const slug = `rec-${randomBytes(4).toString('hex')}`;
  slugs.push(slug);
  await fs.mkdir(path.join(REPOS_DIR, slug, 'docs'), { recursive: true });
  return path.join(REPOS_DIR, slug);
}

const git = (dir: string, ...args: string[]) => runGit(dir, ['-c', 'user.name=Test', '-c', 'user.email=test@example.com', ...args]);

describe('recoverSpaceGit (AC7)', () => {
  it('quarantines stale locks, aborts the interrupted merge and puts parked restricted files back', async () => {
    const dir = await space();
    await git(dir, 'init', '-q', '-b', 'main');
    await fs.writeFile(path.join(dir, 'docs', 'a.md'), 'base\n');
    await git(dir, 'add', '-A');
    await git(dir, 'commit', '-q', '-m', 'base');
    await git(dir, 'checkout', '-q', '-b', 'other');
    await fs.writeFile(path.join(dir, 'docs', 'a.md'), 'theirs\n');
    await git(dir, 'commit', '-q', '-am', 'theirs');
    await git(dir, 'checkout', '-q', 'main');
    await fs.writeFile(path.join(dir, 'docs', 'a.md'), 'ours\n');
    await git(dir, 'commit', '-q', '-am', 'ours');
    await git(dir, 'merge', 'other').catch(() => undefined); // conflicts: MERGE_HEAD stays, as after a SIGKILL mid-merge
    const gitDir = path.join(dir, '.git');
    await expect(fs.stat(path.join(gitDir, 'MERGE_HEAD'))).resolves.toBeTruthy();
    // Locks a killed git left behind, and a restricted page parked for the merge.
    await fs.writeFile(path.join(gitDir, 'index.lock'), '');
    await fs.writeFile(path.join(gitDir, 'refs', 'heads', 'main.lock'), '');
    await fs.mkdir(path.join(gitDir, 'folio-held', 'docs'), { recursive: true });
    await fs.writeFile(path.join(gitDir, 'folio-held', 'docs', 'secret.md'), '# Restricted\n');

    const r = await recoverSpaceGit(path.basename(dir));
    expect(r).toMatchObject({ initialized: false, locks: 2, mergeAborted: true, restored: 1, collisions: 0 });
    await expect(fs.stat(path.join(gitDir, 'index.lock'))).rejects.toMatchObject({ code: 'ENOENT' });
    const quarantined = await fs.readdir(path.join(gitDir, 'folio-stale-locks'));
    expect(quarantined.some((n) => n.startsWith('index.lock.'))).toBe(true);
    expect(quarantined.some((n) => n.startsWith('refs__heads__main.lock.'))).toBe(true);
    await expect(fs.stat(path.join(gitDir, 'MERGE_HEAD'))).rejects.toMatchObject({ code: 'ENOENT' });
    expect(await fs.readFile(path.join(dir, 'docs', 'secret.md'), 'utf8')).toBe('# Restricted\n');
    await expect(fs.stat(path.join(gitDir, 'folio-held'))).rejects.toMatchObject({ code: 'ENOENT' });
    expect(await fs.readFile(path.join(dir, 'docs', 'a.md'), 'utf8')).toBe('ours\n');
    // git works again: the next commit goes through.
    await git(dir, 'add', '-A');
    await git(dir, 'commit', '-q', '-m', 'after recovery');
  });

  it('leaves the new owner’s lock untouched if fenced during discovery', async () => {
    const dir = await space();
    await git(dir, 'init', '-q');
    const lock = path.join(dir, '.git/index.lock');
    await fs.writeFile(lock, 'new owner');
    let checks = 0;
    await expect(recoverSpaceGit(path.basename(dir), {
      podId: 'old', term: 1n, generation: 1, signal: new AbortController().signal,
      isStillAcquiring: () => ++checks === 1,
    })).rejects.toBeInstanceOf(AcquisitionAborted);
    expect(await fs.readFile(lock, 'utf8')).toBe('new owner');
  });

  it('leaves a missing checkout of a remote space for sync to report', async () => {
    const dir = await space();
    const slug = path.basename(dir);
    await query("INSERT INTO spaces (slug, name, repo_url, branch, status) VALUES ($1, 'Remote', 'https://git.example.com/acme/docs.git', 'main', 'clean')", [slug]);
    expect((await recoverSpaceGit(slug)).initialized).toBe(false);
    await expect(fs.stat(path.join(dir, '.git'))).rejects.toMatchObject({ code: 'ENOENT' });
  });

  it('initializes a space directory that has no repository', async () => {
    const dir = await space();
    await query("INSERT INTO spaces (slug, name, branch, status) VALUES ($1, 'Local', 'main', 'local')", [path.basename(dir)]);
    await fs.writeFile(path.join(dir, 'docs', 'x.md'), 'x\n');
    const r = await recoverSpaceGit(path.basename(dir));
    expect(r.initialized).toBe(true);
    expect((await runGit(dir, ['log', '--format=%s'])).trim()).toBe('folio: initialize repository');
  });

  it('finishes a repository an earlier start left without HEAD', async () => {
    const dir = await space();
    await query("INSERT INTO spaces (slug, name, branch, status) VALUES ($1, 'Local', 'main', 'local')", [path.basename(dir)]);
    await fs.writeFile(path.join(dir, 'docs', 'x.md'), 'x\n');
    await fs.mkdir(path.join(dir, '.git'));
    await fs.writeFile(path.join(dir, '.git', 'folio-first-commit'), '');
    expect((await recoverSpaceGit(path.basename(dir))).initialized).toBe(true);
    expect((await runGit(dir, ['log', '--format=%s'])).trim()).toBe('folio: initialize repository');
  });

  it('does not stop on a folder without a repository that git cannot take in', async () => {
    const dir = await space();
    await query("INSERT INTO spaces (slug, name, branch, status) VALUES ($1, 'Local', 'main', 'local')", [path.basename(dir)]);
    await fs.writeFile(path.join(dir, 'docs', 'x.md'), 'x\n', { mode: 0o000 });
    const error = vi.spyOn(console, 'error').mockImplementation(() => {});
    try {
      expect((await recoverSpaceGit(path.basename(dir))).initialized).toBe(false);
      expect(String(error.mock.calls[0]![0])).toContain('could not create a git repository');
    } finally {
      error.mockRestore();
    }
  });
});

describe('sweeper (AC7)', () => {
  it("errors a dead pod's running runs (and pre-cluster ones), removes its row, keeps a live pod's, and never touches data/repos", async () => {
    const run = async (podId: string | null) => {
      const user = await authStore.createUser({ email: `sweep-${randomUUID()}@example.com`, name: 'Sweep', passwordHash: 'x', isAdmin: false });
      const conversation = await assistantStore.insertConversation({ userId: user.id, title: 't', cursorAgentId: `agent-${randomUUID()}`, model: 'auto' });
      const [row] = await query<{ id: string }>(`INSERT INTO ai_runs (conversation_id, user_id, run_mode, status, pod_id) VALUES ($1, $2, 'ask', 'running', $3) RETURNING id`, [conversation.id, user.id, podId]);
      return row!.id;
    };
    await query(`INSERT INTO cluster_pods (id, code_version, migration_count, max_migration, lease_until) VALUES ('dead', '0.4.14', 78, '078', now() - interval '1 minute'), ('live', '0.4.14', 78, '078', now() + interval '1 minute'), ('me', '0.4.14', 78, '078', now() + interval '1 minute')`);
    await query(`INSERT INTO cluster_pods (id, code_version, migration_count, max_migration, lease_until, draining)
      VALUES ('outdated', '0.4.13', 78, '078', now() + interval '1 minute', true)`);
    const outdatedRun = await run('outdated');
    const deadRun = await run('dead');
    const liveRun = await run('live');
    const legacyRun = await run(null);
    const dir = await space();
    await fs.writeFile(path.join(dir, 'docs', 'keep.md'), 'keep');

    const r = await runSweeperOnce(getPool(), 'me');
    expect(r).toEqual({ pods: 1, runs: 3 });
    const status = async (id: string) => (await query<{ status: string; error: string | null }>('SELECT status, error FROM ai_runs WHERE id = $1', [id]))[0];
    expect((await status(outdatedRun))?.status).toBe('error');
    expect(await status(deadRun)).toEqual({ status: 'error', error: 'pod lease expired' });
    expect(await status(legacyRun)).toEqual({ status: 'error', error: 'pod lease expired' });
    expect((await status(liveRun))?.status).toBe('running');
    expect((await query<{ id: string }>('SELECT id FROM cluster_pods ORDER BY id')).map((p) => p.id)).toEqual(['live', 'me', 'outdated']);
    expect(await fs.readFile(path.join(dir, 'docs', 'keep.md'), 'utf8')).toBe('keep');
  });

  it('rolls back registered services and leaves PodRegistry empty if fenced during periodic fetch startup', async () => {
    const registry = new PodRegistry();
    let acquiring = true;
    const stopSpy = vi.spyOn(gitSync, 'stopAllPeriodicFetch');
    const prepSpy = vi.spyOn(storage, 'prepareSpacesRegistry').mockResolvedValue([]);
    const startSpy = vi.spyOn(gitSync, 'startPeriodicFetchForAllSpaces').mockImplementation(async () => {
      // Simulate fence hitting mid-await (registry drained while startPeriodicFetchForAllSpaces is suspended).
      acquiring = false;
      await registry.drainAll();
    });
    try {
      await expect(
        acquireAllSpaces(
          { podId: 'p-fence', term: 1n, generation: 1, signal: new AbortController().signal, isStillAcquiring: () => acquiring },
          { registry, sweepIntervalMs: 10_000 },
        ),
      ).rejects.toBeInstanceOf(AcquisitionAborted);
      expect(registry.size).toBe(0);
      expect(stopSpy).toHaveBeenCalled();
    } finally {
      startSpy.mockRestore();
      prepSpy.mockRestore();
      stopSpy.mockRestore();
    }
  });
});
