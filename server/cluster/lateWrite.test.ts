import { randomBytes } from 'node:crypto';
import * as fs from 'node:fs/promises';
import * as os from 'node:os';
import * as path from 'node:path';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { setUpTestSchema } from '../db/testSchema.js';
import { getPool, query } from '../db/pool.js';
import { REPOS_DIR } from '../reposDir.js';
import { rawWriteFileAtomic, registerRepoWriteHook, writeFileAtomic } from '../atomicWrite.js';
import * as git from '../git.js';
import { parseClusterConfig } from './config.js';
import * as cluster from './index.js';
import type { HeldLease } from './index.js';
import * as lw from './lateWrite.js';
import { runGit, runGitBytes } from './gitExec.js';

vi.mock('node:fs/promises', async (original) => ({ ...await original<typeof import('node:fs/promises')>() }));

/**
 * The late-write engine against a real PostgreSQL and real files. "Pod A" is the fenced former leader (term 1),
 * "pod B" the new one. A write stalled in another process is replayed as what that process leaves behind: its
 * page_inflight_writes row, and later its bytes landing on disk with no lease check at all.
 */
const runCommand = promisify(execFile);
let teardown: () => Promise<void>;
let lease: HeldLease | null = null;
const fences: string[] = [];
const slugs: string[] = [];
let tmpRoot: string;

beforeAll(async () => {
  teardown = await setUpTestSchema();
  cluster.configureCluster(parseClusterConfig({ FOLIO_CLUSTER_MODE: 'hot-standby', FOLIO_SECRET: 'x'.repeat(32) }));
  cluster.setClusterRuntime({
    get state() {
      return lease ? 'active' : 'fenced';
    },
    get podId() {
      return lease?.podId ?? 'none';
    },
    isServing: () => lease !== null,
    getHeldLease: () => lease,
    fencePod: (reason) => {
      fences.push(reason);
      lease = null;
    },
  });
  lw.installRepoWriteHook();
  tmpRoot = await fs.mkdtemp(path.join(os.tmpdir(), 'folio-latewrite-'));
});

afterAll(async () => {
  registerRepoWriteHook(null);
  cluster.setClusterRuntime(null);
  cluster.configureCluster(null);
  for (const s of slugs) await fs.rm(path.join(REPOS_DIR, s), { recursive: true, force: true });
  await fs.rm(tmpRoot, { recursive: true, force: true });
  await teardown();
});

beforeEach(() => {
  fences.length = 0;
});

/** This process becomes `pod` holding `term` (PostgreSQL and the local runtime agree). */
async function become(pod: string, term: bigint): Promise<void> {
  await query(`UPDATE cluster_instance_lease SET holder_pod_id = $1, term = $2, lease_until = now() + interval '1 hour' WHERE id = 1`, [pod, term.toString()]);
  lease = { podId: pod, term, generation: Number(term) };
}

/** Another pod takes the lease in PostgreSQL; this process does not know yet. */
async function leaseMovesTo(pod: string, term: bigint): Promise<void> {
  await query(`UPDATE cluster_instance_lease SET holder_pod_id = $1, term = $2, lease_until = now() + interval '1 hour' WHERE id = 1`, [pod, term.toString()]);
}

async function newSpace(): Promise<{ slug: string; abs: (rel: string) => string; dir: string }> {
  const slug = `lw-${randomBytes(4).toString('hex')}`;
  slugs.push(slug);
  const dir = path.join(REPOS_DIR, slug);
  await fs.mkdir(path.join(dir, 'docs'), { recursive: true });
  return { slug, dir, abs: (rel) => path.join(dir, ...rel.split('/')) };
}

const sha = (s: string) => lw.sha256Hex(Buffer.from(s));

/** What a write stalled in another pod leaves: its inflight row now, its bytes on disk whenever `land` is called. */
async function stalledElsewhere(slug: string, rel: string, bytes: string | null, pod: string, term: bigint, op: 'write' | 'unlink' = 'write') {
  const [row] = await query<{ id: string }>(
    `INSERT INTO page_inflight_writes (space_slug, rel_path, op, file_sha256, pod_id, lease_term) VALUES ($1, $2, $3, $4, $5, $6) RETURNING id`,
    [slug, rel, op, bytes === null ? '' : sha(bytes), pod, term.toString()],
  );
  const abs = path.join(REPOS_DIR, slug, ...rel.split('/'));
  return {
    id: Number(row!.id),
    land: async () => {
      if (bytes === null) await fs.rm(abs, { force: true });
      else await fs.writeFile(abs, bytes); // no lease check, no protocol: the stalled syscall finishing
    },
  };
}

async function gen(slug: string, rel: string) {
  const [row] = await query<{ file_sha256: string; lease_term: string; last_inflight_id: string; is_tombstone: boolean; content: Buffer | null }>(
    'SELECT file_sha256, lease_term, last_inflight_id, is_tombstone, content FROM page_file_generations WHERE space_slug = $1 AND rel_path = $2',
    [slug, rel],
  );
  return row;
}

async function inflight(slug: string) {
  return query<{ id: string; rel_path: string; op: string; lease_term: string; repaired_at: Date | null }>('SELECT id, rel_path, op, lease_term, repaired_at FROM page_inflight_writes WHERE space_slug = $1 ORDER BY id', [slug]);
}

describe('canonical paths', () => {
  it('are repo-root-relative POSIX paths, never inside .git or a temp file', () => {
    expect(lw.resolveRepoRelPath(path.join(REPOS_DIR, 'team', 'docs', 'intro.md'))).toEqual({ spaceSlug: 'team', relPath: 'docs/intro.md' });
    expect(lw.resolveRepoRelPath(path.join(REPOS_DIR, 'team', '.git', 'folio-held', 'a.md'))).toBeNull();
    expect(lw.resolveRepoRelPath(path.join(REPOS_DIR, 'team', 'docs', '.a.md.123.abc.tmp'))).toBeNull();
    expect(lw.resolveRepoRelPath(path.join(REPOS_DIR, 'team', '.b.artifact.9.ff.tmp', 'index.html'))).toBeNull();
    expect(lw.resolveRepoRelPath(path.join(REPOS_DIR, '..', 'assets', 'x'))).toBeNull();
    expect(lw.resolveRepoRelPath(path.join(REPOS_DIR, 'team'))).toBeNull();
    expect(lw.isUnderOrEqualRepoRoot(path.join(REPOS_DIR, 'team'))).toBe(true);
    expect(lw.isUnderOrEqualRepoRoot(path.join(REPOS_DIR, 'team', '.git', 'folio-held', 'x'))).toBe(false);
  });
});

describe('write protocol (spec §8.1)', () => {
  it('records the lossless generation and the accepted hash, leaves no inflight row, skips identical bytes', async () => {
    await become('pod-a', 1n);
    const { slug, abs } = await newSpace();
    const doc = '---\nid: p1\n---\n# Intro\n\n<!-- obsidian comment -->\n> [!note] directive\n';
    await writeFileAtomic(abs('docs/intro.md'), doc);
    const g = await gen(slug, 'docs/intro.md');
    expect(g?.content?.toString()).toBe(doc);
    expect(g?.lease_term).toBe('1');
    expect(await inflight(slug)).toEqual([]);
    const accepted = await query('SELECT 1 FROM cluster_accepted_hashes WHERE space_slug = $1 AND rel_path = $2 AND file_sha256 = $3 AND lease_term = 1', [slug, 'docs/intro.md', sha(doc)]);
    expect(accepted).toHaveLength(1);
    const before = Number(g!.last_inflight_id);
    await writeFileAtomic(abs('docs/intro.md'), doc); // no-op: same bytes
    expect(await inflight(slug)).toEqual([]);
    expect(Number((await gen(slug, 'docs/intro.md'))!.last_inflight_id)).toBeGreaterThan(before);
  });

  it('refuses to touch the disk once the lease is gone in PostgreSQL, and fences', async () => {
    await become('pod-a', 1n);
    const { abs } = await newSpace();
    await writeFileAtomic(abs('docs/a.md'), 'V0');
    await leaseMovesTo('pod-b', 2n);
    await expect(writeFileAtomic(abs('docs/a.md'), 'V1')).rejects.toMatchObject({ status: 503 });
    expect(fences).toEqual(['lease lost before repo file write']);
    expect(await fs.readFile(abs('docs/a.md'), 'utf8')).toBe('V0');
  });

  it('a write stalled across the lease loss fences at its post-write step and is repaired to V0 by the new leader (no V2 saved)', async () => {
    await become('pod-a', 1n);
    const { slug, abs } = await newSpace();
    await writeFileAtomic(abs('docs/a.md'), 'V0');
    let release!: () => void;
    const gate = new Promise<void>((r) => (release = r));
    const stalled = lw.repoWriteHook.write(abs('docs/a.md'), Buffer.from('V1'), async () => {
      await gate;
      await rawWriteFileAtomic(abs('docs/a.md'), 'V1');
    }, { exclusive: false });
    await new Promise((r) => setTimeout(r, 100));
    await leaseMovesTo('pod-b', 2n); // pod A is fenced while its write hangs on the volume
    release();
    await expect(stalled).rejects.toMatchObject({ status: 503 });
    expect(fences).toEqual(['lease lost during repo file write']);
    expect(await fs.readFile(abs('docs/a.md'), 'utf8')).toBe('V1'); // the late bytes landed
    await become('pod-b', 2n);
    expect(await lw.readRepoTextFile(abs('docs/a.md'))).toBe('V0');
    const rows = await inflight(slug);
    expect(rows).toHaveLength(1);
    expect(rows[0]?.repaired_at).not.toBeNull();
    expect(lw.getLateWriteDetections().at(-1)).toMatchObject({ spaceSlug: slug, relPath: 'docs/a.md', stalePodId: 'pod-a', action: 'restored' });
  });

  it('a step-6 retry of an older write never downgrades a newer generation of the same term', async () => {
    await become('pod-a', 1n);
    const { slug } = await newSpace();
    const l = lease!;
    const ids = await lw.__internalForTests.insertInflight(
      [
        { spaceSlug: slug, relPath: 'docs/t.table.md', op: 'write', sha: sha('A') },
      ],
      l,
    );
    const idA = [...ids!.values()][0]!;
    const idsB = await lw.__internalForTests.insertInflight([{ spaceSlug: slug, relPath: 'docs/t.table.md', op: 'write', sha: sha('B') }], l);
    const idB = [...idsB!.values()][0]!;
    expect(idB).toBeGreaterThan(idA);
    const item = (s: string, id: number) => ({ spaceSlug: slug, relPath: 'docs/t.table.md', sha: sha(s), content: Buffer.from(s), tombstone: false, inflightId: id });
    expect(await lw.__internalForTests.commitGenerations([item('B', idB)], [idB], l)).toBe(true);
    expect(await lw.__internalForTests.commitGenerations([item('A', idA)], [idA], l)).toBe(true); // the late retry
    expect((await gen(slug, 'docs/t.table.md'))?.content?.toString()).toBe('B');
    expect(await inflight(slug)).toEqual([]);
  });
});

describe('detection & repair (spec §8.2, AC8)', () => {
  it('V2 saved by the new leader survives the stalled V1 landing later, through readers and the space sweep', async () => {
    const { slug, abs } = await newSpace();
    await become('pod-b', 2n);
    await writeFileAtomic(abs('docs/doc.md'), '---\nid: d\n---\n# V2 <!-- c -->\n');
    await writeFileAtomic(abs('docs/t.table.md'), 'T2');
    await writeFileAtomic(abs('docs/b.excalidraw.svg'), '<svg>B2</svg>');
    const s1 = await stalledElsewhere(slug, 'docs/doc.md', '# V1\n', 'pod-a', 1n);
    const s2 = await stalledElsewhere(slug, 'docs/t.table.md', 'T1', 'pod-a', 1n);
    const s3 = await stalledElsewhere(slug, 'docs/b.excalidraw.svg', '<svg>B1</svg>', 'pod-a', 1n);
    for (const s of [s1, s2, s3]) await s.land();
    expect(await lw.readRepoTextFile(abs('docs/doc.md'))).toBe('---\nid: d\n---\n# V2 <!-- c -->\n');
    // Same size, same second: the sweep the scan runs first does not rely on mtime/size.
    expect(await lw.repairStaleLateWritesForSpace(slug)).toBe(2);
    expect(await fs.readFile(abs('docs/t.table.md'), 'utf8')).toBe('T2');
    expect(await fs.readFile(abs('docs/b.excalidraw.svg'), 'utf8')).toBe('<svg>B2</svg>');
    expect((await inflight(slug)).every((r) => r.repaired_at !== null)).toBe(true);
    expect(await lw.repairStaleLateWritesForSpace(slug)).toBe(0); // steady state again
  });

  it('a stalled brand-new file is removed and tombstoned; a stalled delete of a live file is undone', async () => {
    const { slug, abs } = await newSpace();
    await become('pod-b', 2n);
    const phantom = await stalledElsewhere(slug, 'docs/new.md', 'N1', 'pod-a', 1n);
    await phantom.land();
    await lw.repairStaleLateWritesForSpace(slug);
    await expect(fs.stat(abs('docs/new.md'))).rejects.toMatchObject({ code: 'ENOENT' });
    expect((await gen(slug, 'docs/new.md'))?.is_tombstone).toBe(true);

    await writeFileAtomic(abs('docs/keep.md'), 'K2');
    const del = await stalledElsewhere(slug, 'docs/keep.md', null, 'pod-a', 1n, 'unlink');
    await del.land();
    expect(await lw.readRepoTextFile(abs('docs/keep.md'))).toBe('K2');
  });

  it('never repairs a deliberate revert to the stale bytes (zero false positive)', async () => {
    const { slug, abs } = await newSpace();
    await become('pod-b', 2n);
    await stalledElsewhere(slug, 'docs/r.md', 'V1', 'pod-a', 1n);
    await writeFileAtomic(abs('docs/r.md'), 'V1'); // the user reverts to exactly what the stalled write carries
    expect(await lw.repairIfStaleLateWrite(abs('docs/r.md'))).toEqual({ repaired: false });
    expect(await fs.readFile(abs('docs/r.md'), 'utf8')).toBe('V1');
  });
});

describe('acquisition reconciliation (spec §6.2 step 5)', () => {
  it('adopts a write that reached the disk before its pod died (SIGKILL between step 5 and 6), never reverting it', async () => {
    const { slug, abs } = await newSpace();
    await become('pod-a', 1n);
    await writeFileAtomic(abs('docs/k.md'), 'V0');
    const s = await stalledElsewhere(slug, 'docs/k.md', 'V1', 'pod-a', 1n);
    await s.land();
    await become('pod-b', 2n);
    const r = await lw.reconcileInflightWritesOnAcquire(2n);
    expect(r.adopted).toBe(1);
    expect(await inflight(slug)).toEqual([]);
    expect(await lw.readRepoTextFile(abs('docs/k.md'))).toBe('V1');
    expect((await gen(slug, 'docs/k.md'))?.lease_term).toBe('2');
  });

  it('keeps a stalled row of an earlier term when a later term wrote the same bytes (A/B/C guard)', async () => {
    const { slug, abs } = await newSpace();
    await stalledElsewhere(slug, 'docs/h.md', 'H1', 'pod-a', 1n);
    await become('pod-b', 2n);
    await writeFileAtomic(abs('docs/h.md'), 'H1');
    await become('pod-c', 3n);
    const r = await lw.reconcileInflightWritesOnAcquire(3n);
    expect(r.kept).toBeGreaterThanOrEqual(1);
    expect((await inflight(slug)).map((x) => x.lease_term)).toEqual(['1']);
  });

  it('adopts the highest-id write found on disk and keeps the later stalled one of the same term', async () => {
    const { slug, abs } = await newSpace();
    await become('pod-a', 1n);
    await writeFileAtomic(abs('docs/f.md'), 'V0');
    const w10 = await stalledElsewhere(slug, 'docs/f.md', 'H10', 'pod-a', 1n);
    const w11 = await stalledElsewhere(slug, 'docs/f.md', 'H11', 'pod-a', 1n);
    await w10.land(); // #10 finished on disk, #11 still hangs
    await become('pod-b', 2n);
    await lw.reconcileInflightWritesOnAcquire(2n);
    expect((await inflight(slug)).map((x) => Number(x.id))).toEqual([w11.id]);
    expect(await lw.readRepoTextFile(abs('docs/f.md'))).toBe('H10');
    await w11.land();
    expect(await lw.readRepoTextFile(abs('docs/f.md'))).toBe('H10');
  });
});

describe('directory-aware mutations', () => {
  it('rename, copy, remove and directory swap record tombstones and generations under the final paths', async () => {
    const { slug, abs, dir } = await newSpace();
    await become('pod-b', 2n);
    await writeFileAtomic(abs('docs/a.md'), 'A');
    await fs.mkdir(abs('docs/sub'), { recursive: true });
    await writeFileAtomic(abs('docs/sub/x.md'), 'X');
    await lw.renameRepoPath(abs('docs/sub'), abs('docs/moved'));
    expect((await gen(slug, 'docs/sub/x.md'))?.is_tombstone).toBe(true);
    expect((await gen(slug, 'docs/moved/x.md'))?.content?.toString()).toBe('X');
    await lw.copyRepoPath(abs('docs/moved'), abs('docs/copy'));
    expect((await gen(slug, 'docs/copy/x.md'))?.content?.toString()).toBe('X');
    await lw.removeRepoPath(abs('docs/copy'));
    expect((await gen(slug, 'docs/copy/x.md'))?.is_tombstone).toBe(true);
    // A bundle swap: every old file is unlinked, every new one written.
    await fs.mkdir(abs('docs/b.artifact'), { recursive: true });
    await writeFileAtomic(abs('docs/b.artifact/old.html'), 'old');
    await writeFileAtomic(abs('docs/b.artifact/keep.html'), 'k1');
    const staging = path.join(dir, 'docs', '.b.artifact.1.ab.tmp');
    await fs.mkdir(staging);
    await fs.writeFile(path.join(staging, 'keep.html'), 'k2');
    await lw.replaceRepoDir(staging, abs('docs/b.artifact'), path.join(dir, 'docs', '.b.artifact.1.abo.tmp'));
    expect((await gen(slug, 'docs/b.artifact/old.html'))?.is_tombstone).toBe(true);
    expect((await gen(slug, 'docs/b.artifact/keep.html'))?.content?.toString()).toBe('k2');
    // A space root moved out of data/repos (deleteSpace to the trash): tombstones only.
    // Same filesystem as data/repos, like data/.trash.
    const trash = path.join(path.dirname(REPOS_DIR), `.trash-test-${slug}`);
    await lw.renameRepoPath(dir, trash);
    expect((await gen(slug, 'docs/a.md'))?.is_tombstone).toBe(true);
    await lw.renameRepoPath(trash, dir); // and back
    expect((await gen(slug, 'docs/a.md'))?.content?.toString()).toBe('A');
    expect(await inflight(slug)).toEqual([]);
  });
});

describe('git provenance (spec §8.3.4)', () => {
  const author = { name: 'Test', email: 'test@example.com' };

  async function gitSpace(withRemote: boolean, pushInitial = true) {
    const s = await newSpace();
    await become('pod-b', 2n);
    await writeFileAtomic(s.abs('docs/p.md'), 'V0');
    await git.initWithCommit(s.dir, 'init');
    let bare: string | null = null;
    if (withRemote) {
      bare = path.join(tmpRoot, `${s.slug}.git`);
      await runGit(tmpRoot, ['init', '-q', '--bare', '-b', 'main', bare]);
      await runGit(s.dir, ['remote', 'add', 'origin', bare]);
      if (pushInitial) {
        await runGit(s.dir, ['push', '-q', 'origin', 'HEAD:main']);
        await runGit(s.dir, ['fetch', '-q', 'origin']);
      }
    }
    const commit = (msg = 'folio:update') => () => git.commitAll(s.dir, msg, author);
    const push = async () => {
      const gate = await lw.beforePush(s.slug, s.dir, 'main', commit());
      if (!gate?.ok) return gate;
      await runGit(s.dir, ['push', '-q', 'origin', 'HEAD:main']);
      await runGit(s.dir, ['fetch', '-q', 'origin']);
      await lw.afterPush(s.slug, gate);
      return gate;
    };
    return { ...s, bare, commit, push };
  }

  async function blobsOf(dir: string, rev: string, rel: string): Promise<string[]> {
    const shas = (await runGit(dir, ['rev-list', rev, '--', rel])).split('\n').filter(Boolean);
    const out: string[] = [];
    for (const c of shas) out.push((await runGitBytes(dir, ['show', `${c}:${rel}`]).catch(() => Buffer.from('<none>'))).toString());
    return out;
  }

  it('rebuilds a commit if a stale deletion arrives during git add', async () => {
    const s = await gitSpace(true);
    await writeFileAtomic(s.abs('docs/p.md'), 'V2');
    const stale = await stalledElsewhere(s.slug, 'docs/p.md', null, 'pod-a', 1n, 'unlink');
    let first = true;
    await lw.commitAllVerified(s.slug, s.dir, async () => {
      if (first) await stale.land();
      first = false;
      return s.commit()();
    });
    expect(await blobsOf(s.dir, 'HEAD', 'docs/p.md')).toEqual(['V2', 'V0']);
  });

  it('records remote bytes from the merge commit when stale data lands before the scan', async () => {
    const s = await gitSpace(false);
    const stale = await stalledElsewhere(s.slug, 'docs/p.md', 'stale', 'pod-a', 1n);
    await fs.writeFile(s.abs('docs/p.md'), 'remote');
    await s.commit()();
    await stale.land();
    await lw.recordExternalPaths(s.slug, ['docs/p.md']);
    expect(await lw.readRepoTextFile(s.abs('docs/p.md'))).toBe('remote');
  });

  it('a stale write slipping in between the repair and `git add` is undone and recommitted clean', async () => {
    const s = await gitSpace(true);
    await writeFileAtomic(s.abs('docs/p.md'), 'V2');
    const stale = await stalledElsewhere(s.slug, 'docs/p.md', 'V1', 'pod-a', 1n);
    let landed = false;
    const made = await lw.commitAllVerified(s.slug, s.dir, async () => {
      if (!landed) {
        landed = true;
        await stale.land();
      }
      return git.commitAll(s.dir, 'folio:update', author);
    });
    expect(made).toBe(true);
    expect((await runGitBytes(s.dir, ['show', 'HEAD:docs/p.md'])).toString()).toBe('V2');
    expect(await blobsOf(s.dir, 'HEAD', 'docs/p.md')).not.toContain('V1');
    const head = (await runGit(s.dir, ['rev-parse', 'HEAD'])).trim();
    expect(await query('SELECT 1 FROM cluster_verified_commits WHERE space_slug = $1 AND commit_sha = $2', [s.slug, head])).toHaveLength(1);
  });

  it('pre-push: an unverified contaminated commit is rebuilt, even after the disk was repaired, and pruning waits for the push', async () => {
    const s = await gitSpace(true);
    await writeFileAtomic(s.abs('docs/p.md'), 'V2');
    const stale = await stalledElsewhere(s.slug, 'docs/p.md', 'V1', 'pod-a', 1n);
    await stale.land();
    // Commit A slipped past any verification (a plain commit): it holds V1.
    await git.commitAll(s.dir, 'A', author);
    await writeFileAtomic(s.abs('docs/q.md'), 'Q');
    // Commit B: its pre-commit repair puts V2 back and marks the row repaired, not deleted.
    await lw.commitAllVerified(s.slug, s.dir, s.commit('B'));
    expect((await inflight(s.slug)).every((r) => r.repaired_at !== null)).toBe(true);
    const gate = await s.push();
    expect(gate?.ok).toBe(true);
    expect(await blobsOf(s.dir, 'origin/main', 'docs/p.md')).not.toContain('V1');
    expect((await runGitBytes(s.dir, ['show', 'origin/main:docs/p.md'])).toString()).toBe('V2');
    expect(await inflight(s.slug)).toEqual([]);
  });

  it('first push to an empty remote rebuilds a contaminated root commit', async () => {
    const s = await newSpace();
    await become('pod-b', 2n);
    await writeFileAtomic(s.abs('docs/p.md'), 'V2');
    const stale = await stalledElsewhere(s.slug, 'docs/p.md', 'V1', 'pod-a', 1n);
    await stale.land();
    await git.initWithCommit(s.dir, 'root holds V1');
    await writeFileAtomic(s.abs('docs/z.md'), 'Z');
    await lw.commitAllVerified(s.slug, s.dir, () => git.commitAll(s.dir, 'second', author));
    const bare = path.join(tmpRoot, `${s.slug}.git`);
    await runGit(tmpRoot, ['init', '-q', '--bare', '-b', 'main', bare]);
    await runGit(s.dir, ['remote', 'add', 'origin', bare]);
    const gate = await lw.beforePush(s.slug, s.dir, 'main', () => git.commitAll(s.dir, 'rebuilt', author));
    expect(gate?.ok).toBe(true);
    await runGit(s.dir, ['push', '-q', 'origin', 'HEAD:main']);
    expect(await blobsOf(bare, 'main', 'docs/p.md')).toEqual(['V2']);
    expect((await runGitBytes(bare, ['show', 'main:docs/z.md'])).toString()).toBe('Z');
  });

  it('a deliberate revert committed while a concurrent V3 is written verifies clean with no history rewrite, and its accepted hash survives the prune', async () => {
    const s = await gitSpace(true);
    await stalledElsewhere(s.slug, 'docs/p.md', 'V1', 'pod-a', 1n); // still hanging
    await writeFileAtomic(s.abs('docs/p.md'), 'V1'); // the revert
    await lw.commitAllVerified(s.slug, s.dir, s.commit('A'));
    await writeFileAtomic(s.abs('docs/p.md'), 'V3');
    await lw.commitAllVerified(s.slug, s.dir, s.commit('B'));
    const before = (await runGit(s.dir, ['rev-parse', 'HEAD'])).trim();
    const gate = await s.push();
    expect(gate?.ok).toBe(true);
    expect((await runGit(s.dir, ['rev-parse', 'origin/main'])).trim()).toBe(before);
    expect(await blobsOf(s.dir, 'origin/main', 'docs/p.md')).toContain('V1');
    // Term 1's V1 is still in flight: the term-2 acceptance of V1 must stay for the next cycle.
    expect(await query('SELECT 1 FROM cluster_accepted_hashes WHERE space_slug = $1 AND rel_path = $2 AND file_sha256 = $3 AND lease_term = 2', [s.slug, 'docs/p.md', sha('V1')])).toHaveLength(1);
    await writeFileAtomic(s.abs('docs/p.md'), 'V1');
    await lw.commitAllVerified(s.slug, s.dir, s.commit('C'));
    expect((await s.push())?.ok).toBe(true);
    expect((await runGitBytes(s.dir, ['show', 'origin/main:docs/p.md'])).toString()).toBe('V1');
  });

  it('local-only spaces record nothing and prune accepted hashes in the nominal case', async () => {
    const s = await gitSpace(false);
    await writeFileAtomic(s.abs('docs/p.md'), 'V5');
    await lw.commitAllVerified(s.slug, s.dir, s.commit());
    expect(await query('SELECT 1 FROM cluster_verified_commits WHERE space_slug = $1', [s.slug])).toHaveLength(0);
    expect(await query('SELECT 1 FROM cluster_accepted_hashes WHERE space_slug = $1', [s.slug])).toHaveLength(0);
    expect(await lw.beforePush(s.slug, s.dir, 'main', s.commit())).toMatchObject({ ok: true });
    await getPool().query('SELECT 1');
  });

  it('recordExternalPaths preserves a legitimate remote git revert to an older inflight hash', async () => {
    const s = await newSpace();
    await become('pod-b', 2n);
    await writeFileAtomic(s.abs('docs/p.md'), 'V2');
    await stalledElsewhere(s.slug, 'docs/p.md', 'V1', 'pod-a', 1n);
    // Remote git merge/reset writes V1 legitimately on disk.
    await fs.writeFile(s.abs('docs/p.md'), 'V1', 'utf8');
    await git.initWithCommit(s.dir, 'remote revert');
    await lw.recordExternalPaths(s.slug, ['docs/p.md']);
    expect(await fs.readFile(s.abs('docs/p.md'), 'utf8')).toBe('V1');
    const g = await gen(s.slug, 'docs/p.md');
    expect(g?.file_sha256).toBe(sha('V1'));
  });

  it('renameRepoPath and copyRepoPath repair a stale source before moving or copying it', async () => {
    const s = await newSpace();
    await become('pod-b', 2n);
    await writeFileAtomic(s.abs('docs/a.md'), 'V2');
    const staleA = await stalledElsewhere(s.slug, 'docs/a.md', 'V1', 'pod-a', 1n);
    await staleA.land();
    await lw.renameRepoPath(s.abs('docs/a.md'), s.abs('docs/b.md'));
    expect(await fs.readFile(s.abs('docs/b.md'), 'utf8')).toBe('V2');
    expect((await gen(s.slug, 'docs/b.md'))?.file_sha256).toBe(sha('V2'));
    expect((await gen(s.slug, 'docs/a.md'))?.is_tombstone).toBe(true);

    await writeFileAtomic(s.abs('docs/c.md'), 'C2');
    const staleC = await stalledElsewhere(s.slug, 'docs/c.md', 'C1', 'pod-a', 1n);
    await staleC.land();
    await lw.copyRepoPath(s.abs('docs/c.md'), s.abs('docs/d.md'));
    expect(await fs.readFile(s.abs('docs/d.md'), 'utf8')).toBe('C2');
    expect((await gen(s.slug, 'docs/d.md'))?.file_sha256).toBe(sha('C2'));
  });

  it('recordExternalFileGeneration adopts a trash-restored file over a tombstone', async () => {
    const s = await newSpace();
    await become('pod-b', 2n);
    await writeFileAtomic(s.abs('docs/r.md'), 'R1');
    await lw.removeRepoPath(s.abs('docs/r.md'));
    expect((await gen(s.slug, 'docs/r.md'))?.is_tombstone).toBe(true);
    // Simulate trash/service.ts raw restore + scan adoption:
    await fs.writeFile(s.abs('docs/r.md'), 'R1-restored', 'utf8');
    await lw.recordExternalFileGeneration(s.abs('docs/r.md'));
    const g = await gen(s.slug, 'docs/r.md');
    expect(g?.is_tombstone).toBe(false);
    expect(g?.file_sha256).toBe(sha('R1-restored'));
    expect((await lw.repairIfStaleLateWrite(s.abs('docs/r.md'))).repaired).toBe(false);
    expect(await fs.readFile(s.abs('docs/r.md'), 'utf8')).toBe('R1-restored');
  });

  it('recordExternalFileGeneration takes a page that became a link for gone and does not open what it points to', async () => {
    await become('pod-a', 1n);
    const s = await newSpace();
    await fs.mkdir(s.abs('docs'), { recursive: true });
    const outside = path.join(tmpRoot, 'pipe');
    await runCommand('mkfifo', [outside]); // a read of it would never end
    await fs.symlink(outside, s.abs('docs/linked.md'));
    await fs.symlink(tmpRoot, s.abs('folder'));
    await fs.writeFile(path.join(tmpRoot, 'secret.md'), 'OUTSIDE');
    for (const rel of ['docs/linked.md', 'folder/secret.md']) {
      await lw.recordExternalFileGeneration(s.abs(rel));
      const [row] = await query<{ is_tombstone: boolean; content: Buffer | null }>(
        'SELECT is_tombstone, content FROM page_file_generations WHERE space_slug = $1 AND rel_path = $2', [s.slug, rel]);
      expect(row).toEqual({ is_tombstone: true, content: null });
    }
  }, 10_000);

  it('nested .folio sidecar RMW via writeFolioFile repairs a stale sidecar before modifying it', async () => {
    const s = await newSpace();
    await become('pod-b', 2n);
    const spaceAppearance = await import('../spaceAppearance.js');
    await git.initWithCommit(s.dir, 'init');
    await query(`INSERT INTO spaces (slug, name, root_path, status) VALUES ($1, $1, '', 'local')`, [s.slug]);
    const sidecarRel = '.folio/sub/board.excalidraw.svg.props.yaml';
    await fs.mkdir(path.dirname(s.abs(sidecarRel)), { recursive: true });
    await writeFileAtomic(s.abs(sidecarRel), 'latest: V2\n');
    const stale = await stalledElsewhere(s.slug, sidecarRel, 'latest: V1\n', 'pod-a', 1n);
    await stale.land();
    let seenInput: string | null = null;
    await spaceAppearance.writeFolioFile(
      s.slug,
      author,
      'sub/board.excalidraw.svg.props.yaml',
      (cur) => {
        seenInput = cur?.content ?? null;
        return `${cur?.content ?? ''}changed: true\n`;
      },
    );
    expect(seenInput).toBe('latest: V2\n');
    expect(await fs.readFile(s.abs(sidecarRel), 'utf8')).toBe('latest: V2\nchanged: true\n');
  });

  it('pre-cluster legacy page and off-mode edit are baselined before first inflight write (never deleted or reverted to OLD)', async () => {
    const s = await newSpace();
    // 1. Legacy page created before cluster mode (zero rows in page_file_generations).
    await fs.writeFile(s.abs('docs/legacy.md'), 'ORIGINAL-LEGACY\n', 'utf8');
    await become('pod-a', 1n);
    // 2. Write a page in cluster mode, then simulate an edit while in `off` mode (no generation update).
    await writeFileAtomic(s.abs('docs/off-edit.md'), 'OLD\n');
    await fs.writeFile(s.abs('docs/off-edit.md'), 'EDITED-IN-OFF-MODE\n', 'utf8');
    // Stall both writes between inflight insert and disk rename via FOLIO_CLUSTER_TEST_STALL_WRITE.
    process.env.FOLIO_CLUSTER_TEST_STALL_WRITE = 'STALL-H1=600';
    try {
      const pLegacy = writeFileAtomic(s.abs('docs/legacy.md'), 'STALL-H1-V1\n').catch(() => {});
      const pOff = writeFileAtomic(s.abs('docs/off-edit.md'), 'STALL-H1-V2\n').catch(() => {});
      // Wait until both inflight rows exist (meaning pre-write baselines were committed before the stall).
      for (let i = 0; i < 40; i++) {
        if ((await inflight(s.slug)).length >= 2) break;
        await new Promise((r) => setTimeout(r, 25));
      }
      // Pod B takes over at term 2 while Pod A's writes are still stalled in flight.
      await become('pod-b', 2n);
      await Promise.all([pLegacy, pOff]);
      // Pod A's Step 6 fenced the shared in-process mock runtime on lease loss; restore Pod B as the active leader.
      await become('pod-b', 2n);
    } finally {
      delete process.env.FOLIO_CLUSTER_TEST_STALL_WRITE;
    }
    // Both stalled writes have now landed on disk after Pod B took term 2.
    expect(await fs.readFile(s.abs('docs/legacy.md'), 'utf8')).toBe('STALL-H1-V1\n');
    expect(await fs.readFile(s.abs('docs/off-edit.md'), 'utf8')).toBe('STALL-H1-V2\n');
    // Pod B reads/repairs: legacy.md is RESTORED (NOT deleted!) and off-edit.md is RESTORED to EDITED-IN-OFF-MODE (NOT OLD!).
    expect(await lw.readRepoTextFile(s.abs('docs/legacy.md'))).toBe('ORIGINAL-LEGACY\n');
    expect(await lw.readRepoTextFile(s.abs('docs/off-edit.md'))).toBe('EDITED-IN-OFF-MODE\n');
  });

  it('readRepoTextFileOptional, readManifestText and readSidecarText propagate DB/lease errors while returning empty on ENOENT', async () => {
    const s = await newSpace();
    await become('pod-b', 2n);
    const { readManifestText } = await import('../artifact/bundle.js');
    const { readSidecarText } = await import('../propsSidecar.js');
    expect(await lw.readRepoTextFileOptional(s.abs('docs/does-not-exist.md'))).toBeUndefined();
    expect(await readManifestText(s.abs('demo.artifact'))).toBeNull();
    expect(await readSidecarText(s.dir, 'docs/board.excalidraw.svg')).toBeNull();
    // Create existing artifact manifest & sidecar, then simulate lost lease (pageSaving 503): MUST throw, never return null/undefined.
    await fs.mkdir(s.abs('demo.artifact'), { recursive: true });
    await writeFileAtomic(s.abs('demo.artifact/artifact.yaml'), 'title: Quarterly\nentry: main.html\n');
    await fs.mkdir(s.abs('.folio/docs'), { recursive: true });
    await writeFileAtomic(s.abs('.folio/docs/board.excalidraw.svg.props.yaml'), 'owner: alice\n');
    const prevRuntime = cluster.clusterRuntime();
    try {
      cluster.setClusterRuntime({ state: 'fenced', podId: 'pod-b', isServing: () => false, getHeldLease: () => null, fencePod: () => {} });
      await expect(lw.readRepoTextFileOptional(s.abs('docs/does-not-exist.md'))).rejects.toThrow();
      await expect(readManifestText(s.abs('demo.artifact'))).rejects.toThrow();
      await expect(readSidecarText(s.dir, 'docs/board.excalidraw.svg')).rejects.toThrow();
    } finally {
      cluster.setClusterRuntime(prevRuntime);
    }
  });

  it('readManifestText and readSidecarText repair a stale unlink before lstat', async () => {
    const s = await newSpace();
    await become('pod-b', 2n);
    const { readManifestText } = await import('../artifact/bundle.js');
    const { readSidecarText } = await import('../propsSidecar.js');
    const manifestRel = 'demo.artifact/artifact.yaml';
    const sidecarRel = '.folio/docs/board.excalidraw.svg.props.yaml';
    await fs.mkdir(s.abs('demo.artifact'), { recursive: true });
    await writeFileAtomic(s.abs(manifestRel), 'title: Quarterly\nowner: alice\nentry: main.html\n');
    await fs.mkdir(s.abs('.folio/docs'), { recursive: true });
    await writeFileAtomic(s.abs(sidecarRel), 'owner: alice\nstatus: final\n');
    const staleManifestUnlink = await stalledElsewhere(s.slug, manifestRel, null, 'pod-a', 1n, 'unlink');
    const staleSidecarUnlink = await stalledElsewhere(s.slug, sidecarRel, null, 'pod-a', 1n, 'unlink');
    await staleManifestUnlink.land();
    await staleSidecarUnlink.land();
    // Both files are gone on disk; repair must run before lstat so neither caller sees null.
    expect(await readManifestText(s.abs('demo.artifact'))).toBe('title: Quarterly\nowner: alice\nentry: main.html\n');
    expect(await readSidecarText(s.dir, 'docs/board.excalidraw.svg')).toBe('owner: alice\nstatus: final\n');
    expect(await fs.readFile(s.abs(manifestRel), 'utf8')).toBe('title: Quarterly\nowner: alice\nentry: main.html\n');
    expect(await fs.readFile(s.abs(sidecarRel), 'utf8')).toBe('owner: alice\nstatus: final\n');
  });

  it('listSidecars isolates an unreadable sidecar while still propagating DB/lease errors', async () => {
    const s = await newSpace();
    await become('pod-b', 2n);
    const { listSidecars } = await import('../propsSidecar.js');
    await fs.mkdir(s.abs('.folio/docs'), { recursive: true });
    await writeFileAtomic(s.abs('.folio/docs/a.pdf.props.yaml'), 'tag: a\n');
    await writeFileAtomic(s.abs('.folio/docs/b.pdf.props.yaml'), 'tag: b\n');
    await writeFileAtomic(s.abs('.folio/docs/c.pdf.props.yaml'), 'tag: c\n');
    const unreadable = s.abs('.folio/docs/b.pdf.props.yaml');
    await fs.chmod(unreadable, 0o000);
    try {
      if (process.getuid?.() !== 0) {
        const listed = await listSidecars(s.dir);
        expect([...listed.keys()].sort()).toEqual(['docs/a.pdf', 'docs/c.pdf']);
        expect(listed.get('docs/a.pdf')).toBe('tag: a\n');
        expect(listed.get('docs/c.pdf')).toBe('tag: c\n');
      }
      const prevRuntime = cluster.clusterRuntime();
      try {
        cluster.setClusterRuntime({ state: 'fenced', podId: 'pod-b', isServing: () => false, getHeldLease: () => null, fencePod: () => {} });
        await expect(listSidecars(s.dir)).rejects.toThrow();
      } finally {
        cluster.setClusterRuntime(prevRuntime);
      }
    } finally {
      await fs.chmod(unreadable, 0o644);
    }
  });
});

describe('late-write read consistency', () => {
  it('returns the verified buffer when a stale write lands just after inspection', async () => {
    const { slug, abs } = await newSpace();
    const file = abs('docs/a.md');
    const old = await stalledElsewhere(slug, 'docs/a.md', 'stale', 'pod-a', 1n);
    await become('pod-b', 2n);
    await writeFileAtomic(file, 'current');
    const read = fs.readFile;
    const spy = vi.spyOn(fs, 'readFile').mockImplementationOnce(async () => {
      const current = await read(file);
      await old.land();
      return current;
    });
    try {
      expect(await lw.readRepoTextFile(file)).toBe('current');
    } finally {
      spy.mockRestore();
    }
    expect(await lw.readRepoTextFile(file)).toBe('current');
  });

  it('does not replace an uncommitted large generation with unrelated HEAD bytes', async () => {
    const { slug, abs, dir } = await newSpace();
    const file = abs('docs/b.bin');
    await fs.writeFile(file, 'old HEAD');
    await git.initWithCommit(dir, 'init');
    const old = await stalledElsewhere(slug, 'docs/b.bin', 'stale', 'pod-a', 1n);
    await become('pod-b', 2n);
    await writeFileAtomic(file, Buffer.alloc(lw.MAX_LOSSLESS_GENERATION_BYTES + 1, 65));
    const before = await gen(slug, 'docs/b.bin');
    await old.land();
    await expect(lw.readRepoBytes(file)).rejects.toMatchObject({ status: 503 });
    expect(await gen(slug, 'docs/b.bin')).toEqual(before);
    expect((await inflight(slug))[0]?.repaired_at).toBeNull();
  });
});

describe('recovery of multi-path operations', () => {
  it('restores both sides of a stalled rename that moved newer source bytes', async () => {
    const { slug, abs } = await newSpace();
    await become('pod-a', 1n);
    await writeFileAtomic(abs('docs/a'), 'X');
    await writeFileAtomic(abs('docs/b'), 'X');
    await lw.__internalForTests.insertInflight([
      { spaceSlug: slug, relPath: 'docs/a', op: 'rename_from', sha: '' },
      { spaceSlug: slug, relPath: 'docs/b', op: 'write', sha: sha('X'), source: { spaceSlug: slug, relPath: 'docs/a' } },
    ], lease!);
    await become('pod-b', 2n);
    await lw.reconcileInflightWritesOnAcquire(2n);
    await writeFileAtomic(abs('docs/a'), 'Y');
    await writeFileAtomic(abs('docs/b'), 'Z');
    await fs.rename(abs('docs/a'), abs('docs/b'));
    expect(await lw.readRepoTextFile(abs('docs/b'))).toBe('Z');
    expect(await lw.readRepoTextFile(abs('docs/a'))).toBe('Y');
  });

  it('restores the parked bundle after a crash between the two renames', async () => {
    const { slug, abs } = await newSpace();
    const backup = '.x.artifact.1.old.tmp';
    await become('pod-a', 1n);
    await fs.mkdir(abs('docs/x.artifact'));
    await writeFileAtomic(abs('docs/x.artifact/index.html'), 'original');
    await lw.__internalForTests.insertInflight([
      { spaceSlug: slug, relPath: 'docs/x.artifact/index.html', op: 'unlink', sha: '' },
      { spaceSlug: slug, relPath: 'docs/x.artifact', op: 'swap', sha: '', source: { spaceSlug: slug, relPath: backup } },
    ], lease!);
    await become('pod-b', 2n);
    await lw.reconcileInflightWritesOnAcquire(2n);
    await fs.rename(abs('docs/x.artifact'), abs('docs/' + backup));
    await become('pod-c', 3n);
    await lw.reconcileInflightWritesOnAcquire(3n);
    expect(await lw.readRepoTextFile(abs('docs/x.artifact/index.html'))).toBe('original');
  });

  it('does not follow a link that replaces a file after its boundary check', async () => {
    const { abs } = await newSpace();
    await become('pod-a', 1n);
    const file = abs('docs/linked.md');
    await writeFileAtomic(file, 'own');
    const outside = path.join(tmpRoot, 'outside.md');
    await fs.writeFile(outside, 'OUTSIDE');
    const { realpath } = await vi.importActual<typeof import('node:fs/promises')>('node:fs/promises');
    let swapped = false;
    const spy = vi.spyOn(fs, 'realpath').mockImplementation((async (at: string) => {
      const real = await realpath(at);
      if (at === file && !swapped) {
        swapped = true;
        await fs.rm(file);
        await fs.symlink(outside, file);
      }
      return real;
    }) as typeof fs.realpath);
    const read = await lw.readRepoTextFile(file).catch((err: { status?: number }) => err.status);
    spy.mockRestore();
    expect(swapped).toBe(true);
    expect(read).toBe(400);
  });
});
