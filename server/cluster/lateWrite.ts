/**
 * Zero-time-window late-write detection (issue #39, stage 2, spec §8).
 *
 * A fenced former leader stalled on a hard NFS mount may finish a write long after it lost the lease. Every mutation of
 * a file under data/repos is therefore recorded, under the live lease term, in page_inflight_writes BEFORE it touches
 * the disk, and cleared together with the file's generation (page_file_generations: lossless bytes) only while that
 * same term is still live. A row left behind by an older term is a write that may still land: the new leader repairs
 * the file from its generation whenever a reader, a scan, a commit or a push meets those bytes on disk.
 *
 * Every path here is repo-root-relative (`docs/intro.md`), derived from the absolute path only.
 */
import { createHash } from 'node:crypto';
import * as fs from 'node:fs/promises';
import * as path from 'node:path';
// On the pool, never on a caller's transaction: what is recorded about a write is committed before the file changes.
import { getPool, poolQuery as query, poolQueryOne as queryOne, withTransaction } from '../db/pool.js';
import { assertInsideOwnRepo, isInsideOwnRepo, isOwnPath, openInOwnRepo, readInOwnRepo } from '../repoBoundary.js';
import { REPOS_DIR } from '../reposDir.js';
import { isAtomicTempName, notifyRepoPathMutation, rawWriteFileAtomic, registerRepoWriteHook, type RepoWriteHook } from '../atomicWrite.js';
import { badRequest, pageSaving } from '../errors.js';
import * as cluster from './index.js';
import type { HeldLease } from './index.js';
import { gitOk, runGit, runGitBytes } from './gitExec.js';
import { rethrowRefusal, unlessRefused } from './spaceContext.js';

/** Covers every Markdown doc, table, board, form, canvas, base and sidecar; larger files are tracked by hash only. */
export const MAX_LOSSLESS_GENERATION_BYTES = 4 * 1024 * 1024;

export interface RepoLoc {
  spaceSlug: string;
  relPath: string;
}

export function sha256Hex(bytes: Buffer): string {
  return createHash('sha256').update(bytes).digest('hex');
}

function isEnoent(err: unknown): boolean {
  return (err as NodeJS.ErrnoException | null)?.code === 'ENOENT';
}

// --- canonical paths ---------------------------------------------------------

function repoSegments(abs: string): string[] | null {
  const rel = path.relative(REPOS_DIR, path.resolve(abs));
  if (!rel || rel.startsWith('..') || path.isAbsolute(rel)) return null;
  const parts = rel.split(path.sep);
  if (parts.slice(1).some((p) => p === '.git')) return null;
  return parts;
}

/** `{ spaceSlug, relPath }` of a file under data/repos, or null outside it, inside `.git/`, or for an atomic temp file. */
export function resolveRepoRelPath(abs: string): RepoLoc | null {
  const parts = repoSegments(abs);
  if (!parts || parts.length < 2) return null;
  if (parts.some((p) => isAtomicTempName(p))) return null;
  return { spaceSlug: parts[0]!, relPath: parts.slice(1).join('/') };
}

/** True for a space's repo root itself or anything under it outside `.git/`. */
export function isUnderOrEqualRepoRoot(abs: string): boolean {
  const parts = repoSegments(abs);
  return !!parts && parts.length >= 1;
}

function absOf(loc: RepoLoc): string {
  return path.join(REPOS_DIR, loc.spaceSlug, ...loc.relPath.split('/'));
}

function keyOf(loc: RepoLoc): string {
  return `${loc.spaceSlug}\0${loc.relPath}`;
}

// --- per-path FIFO lock ------------------------------------------------------

const pathTails = new Map<string, Promise<void>>();

function acquirePath(key: string): Promise<() => void> {
  const prev = pathTails.get(key) ?? Promise.resolve();
  let release!: () => void;
  const mine = new Promise<void>((r) => (release = r));
  const tail = prev.then(() => mine);
  pathTails.set(key, tail);
  return prev.then(() => () => {
    release();
    if (pathTails.get(key) === tail) pathTails.delete(key);
  });
}

/** Serializes every tracked write, delete, rename, copy and repair of the same files. Keys are sorted: no deadlock. */
export async function withLateWritePathLock<T>(locs: readonly RepoLoc[], fn: () => Promise<T>): Promise<T> {
  const keys = [...new Set(locs.map(keyOf))].sort();
  const releases: Array<() => void> = [];
  try {
    for (const k of keys) releases.push(await acquirePath(k));
    return await fn();
  } finally {
    for (const r of releases.reverse()) r();
  }
}

// --- lease ---------------------------------------------------------------------

function requireLease(): HeldLease {
  const lease = cluster.getHeldLease();
  if (!lease) throw pageSaving();
  return lease;
}

function lost(reason: string): never {
  cluster.fencePod(reason);
  throw pageSaving();
}

const LIVE_SQL = (pod: string, term: string) => `SELECT 1 FROM cluster_instance_lease WHERE id = 1 AND holder_pod_id = ${pod} AND term = ${term} AND lease_until > now()`;

interface InflightInput extends RepoLoc {
  op: 'write' | 'unlink' | 'rename_from' | 'swap';
  source?: RepoLoc;
  sha: string;
}

/** Records the mutations about to happen. Null when the lease is no longer live in PostgreSQL. */
async function insertInflight(rows: readonly InflightInput[], lease: HeldLease): Promise<Map<string, number> | null> {
  if (rows.length === 0) return new Map();
  const res = await query<{ id: string; space_slug: string; rel_path: string; op: string }>(
    `INSERT INTO page_inflight_writes (space_slug, rel_path, op, file_sha256, pod_id, lease_term, source_space, source_path)
     SELECT s, r, o, h, $5, $6, ss, sp
       FROM unnest($1::text[], $2::text[], $3::text[], $4::text[], $7::text[], $8::text[]) AS t(s, r, o, h, ss, sp)
      WHERE EXISTS (${LIVE_SQL('$5', '$6')})
     RETURNING id, space_slug, rel_path, op`,
    [rows.map((r) => r.spaceSlug), rows.map((r) => r.relPath), rows.map((r) => r.op), rows.map((r) => r.sha), lease.podId, lease.term.toString(),
      rows.map((r) => r.source?.spaceSlug ?? null), rows.map((r) => r.source?.relPath ?? null)],
  );
  if (res.length === 0) return null;
  return new Map(res.map((r) => [`${r.space_slug}\0${r.rel_path}\0${r.op}`, Number(r.id)]));
}

interface GenerationInput extends RepoLoc {
  sha: string;
  content: Buffer | null;
  tombstone: boolean;
  /** The inflight row this generation completes; null takes a fresh sequence number (no-op writes, adoptions, external changes). */
  inflightId: number | null;
}

/**
 * Commits generations + accepted hashes and clears the given inflight rows, all only if `lease` is still live.
 * Monotonic per file on (lease_term, last_inflight_id): a late retry never downgrades a newer generation.
 * Returns whether the lease was live.
 */
async function commitGenerations(items: readonly GenerationInput[], clearIds: readonly number[], lease: HeldLease): Promise<boolean> {
  const { rows } = await getPool().query<{ live: boolean }>(
    `WITH live AS (${LIVE_SQL('$7', '$8')}),
     input AS (
       SELECT * FROM unnest($1::text[], $2::text[], $3::text[], $4::bytea[], $5::boolean[], $6::bigint[]) AS t(s, r, h, c, tomb, iid)
     ),
     upserted AS (
       INSERT INTO page_file_generations (space_slug, rel_path, file_sha256, lease_term, last_inflight_id, is_tombstone, content, updated_at)
       SELECT s, r, h, $8, COALESCE(iid, nextval('page_inflight_writes_id_seq')), tomb, c, now() FROM input, live
       ON CONFLICT (space_slug, rel_path) DO UPDATE
         SET file_sha256 = EXCLUDED.file_sha256,
             lease_term = EXCLUDED.lease_term,
             last_inflight_id = EXCLUDED.last_inflight_id,
             is_tombstone = EXCLUDED.is_tombstone,
             content = EXCLUDED.content,
             updated_at = now()
       WHERE (page_file_generations.lease_term, page_file_generations.last_inflight_id)
             < (EXCLUDED.lease_term, EXCLUDED.last_inflight_id)
       RETURNING 1
     ),
     accepted AS (
       INSERT INTO cluster_accepted_hashes (space_slug, rel_path, file_sha256, lease_term)
       SELECT s, r, h, $8 FROM input, live WHERE NOT tomb
       ON CONFLICT DO NOTHING
     ),
     cleared AS (
       DELETE FROM page_inflight_writes WHERE id = ANY($9::bigint[]) AND EXISTS (SELECT 1 FROM live) RETURNING id
     )
     SELECT EXISTS (SELECT 1 FROM live) AS live`,
    [
      items.map((i) => i.spaceSlug),
      items.map((i) => i.relPath),
      items.map((i) => (i.tombstone ? '' : i.sha)),
      items.map((i) => (i.tombstone ? null : i.content)),
      items.map((i) => i.tombstone),
      items.map((i) => (i.inflightId === null ? null : String(i.inflightId))),
      lease.podId,
      lease.term.toString(),
      clearIds.map(String),
    ],
  );
  return rows[0]?.live === true;
}

async function deleteInflightIfLive(ids: readonly number[], lease: HeldLease): Promise<void> {
  if (ids.length === 0) return;
  await query(`DELETE FROM page_inflight_writes WHERE id = ANY($1::bigint[]) AND EXISTS (${LIVE_SQL('$2', '$3')})`, [ids.map(String), lease.podId, lease.term.toString()]);
}

// --- post-write retries (a PostgreSQL blip after the disk write) ------------

interface PendingCommit {
  items: GenerationInput[];
  clearIds: number[];
  lease: HeldLease;
}
const pendingCommits: PendingCommit[] = [];
let retryTimer: NodeJS.Timeout | undefined;

export function isTransientDbError(err: unknown): boolean {
  const code = (err as { code?: string } | null)?.code;
  // Class 22/23 (data, integrity), 42 (the statement) and 54 (a limit of PostgreSQL, such as 1 MB for a tsvector) would
  // fail again; anything else (connection, timeout) may pass on a retry.
  return !(typeof code === 'string' && /^(?:22|23|42|54)/.test(code));
}

function scheduleRetry(): void {
  if (retryTimer) return;
  retryTimer = setTimeout(() => {
    retryTimer = undefined;
    void flushPendingRetries(5_000);
  }, 1_000);
  retryTimer.unref?.();
}

/** Retries the generation commits a blip deferred, while the term that wrote them is still held. */
export async function flushPendingRetries(budgetMs: number): Promise<void> {
  const deadline = performance.now() + budgetMs;
  while (pendingCommits.length > 0 && performance.now() < deadline) {
    const next = pendingCommits[0]!;
    if (cluster.getHeldLease()?.term !== next.lease.term) {
      pendingCommits.shift();
      continue;
    }
    try {
      const live = await commitGenerations(next.items, next.clearIds, next.lease);
      pendingCommits.shift();
      if (!live) cluster.fencePod('lease lost while retrying a repo file generation');
    } catch {
      scheduleRetry();
      return;
    }
  }
}

/** On fence: a fenced pod never commits generations again. */
export function discardPendingRetries(): void {
  pendingCommits.length = 0;
  if (retryTimer) clearTimeout(retryTimer);
  retryTimer = undefined;
}

export function pendingRetryCount(): number {
  return pendingCommits.length;
}

async function commitOrQueue(items: GenerationInput[], clearIds: number[], lease: HeldLease, reason: string): Promise<void> {
  let live: boolean;
  try {
    live = await commitGenerations(items, clearIds, lease);
  } catch (err) {
    if (isTransientDbError(err) && cluster.getHeldLease()?.term === lease.term) {
      pendingCommits.push({ items, clearIds, lease });
      scheduleRetry();
      return;
    }
    throw err;
  }
  if (!live) lost(reason);
}

// --- tracked mutations ----------------------------------------------------------

async function readIfExists(abs: string): Promise<Buffer | null> {
  try {
    return await fs.readFile(abs);
  } catch (err) {
    if (isEnoent(err) || (err as NodeJS.ErrnoException).code === 'EISDIR') return null;
    throw err;
  }
}

/** readIfExists for a path a sync may have turned into a link, or put one above: then there is no file of ours, and the target is never opened. */
async function readOwnIfExists(abs: string): Promise<Buffer | null> {
  try {
    return await readInOwnRepo(abs);
  } catch (err) {
    const { code, status } = err as NodeJS.ErrnoException & { status?: number };
    if (isEnoent(err) || code === 'EISDIR' || code === 'ENOTDIR' || status === 400) return null;
    throw err;
  }
}

/**
 * Failure-test hook (server/cluster/failover.integration.test.ts, deploy/cluster-test): FOLIO_CLUSTER_TEST_STALL_WRITE=
 * "<marker>=<ms>" holds a write whose bytes contain the marker between its inflight record and its disk write, the
 * way a hard NFS mount stalls a syscall. Disabled when NODE_ENV=production unless FOLIO_CLUSTER_ALLOW_TEST_FAILPOINTS=1,
 * and capped at 30 s so a stray setting cannot lock a path indefinitely.
 */
const MAX_TEST_STALL_MS = 30_000;
let warnedTestStall = false;

function warnIfTestStallEnabled(): void {
  if (warnedTestStall || !process.env.FOLIO_CLUSTER_TEST_STALL_WRITE) return;
  warnedTestStall = true;
  if (process.env.NODE_ENV === 'production' && process.env.FOLIO_CLUSTER_ALLOW_TEST_FAILPOINTS !== '1') {
    // eslint-disable-next-line no-console
    console.warn('[cluster] ignoring FOLIO_CLUSTER_TEST_STALL_WRITE in production (set FOLIO_CLUSTER_ALLOW_TEST_FAILPOINTS=1 only in test harnesses)');
    return;
  }
  // eslint-disable-next-line no-console
  console.warn('[cluster] WARNING: FOLIO_CLUSTER_TEST_STALL_WRITE is enabled (test failpoint — do not use in production)');
}

async function testStall(bytes: Buffer): Promise<void> {
  const spec = process.env.FOLIO_CLUSTER_TEST_STALL_WRITE;
  if (!spec) return;
  if (process.env.NODE_ENV === 'production' && process.env.FOLIO_CLUSTER_ALLOW_TEST_FAILPOINTS !== '1') return;
  warnIfTestStallEnabled();
  const eq = spec.lastIndexOf('=');
  const needle = spec.slice(0, eq);
  const rawMs = Number(spec.slice(eq + 1));
  const ms = Number.isFinite(rawMs) ? Math.min(rawMs, MAX_TEST_STALL_MS) : 0;
  if (eq > 0 && needle && ms > 0 && bytes.includes(needle)) await new Promise((r) => setTimeout(r, ms));
}

/** The write protocol of spec §8.1 for one file, with its path lock already held. */
async function trackedWriteInner(
  loc: RepoLoc,
  abs: string,
  bytes: Buffer,
  perform: () => Promise<void>,
  opts: { exclusive: boolean; skipBaseline?: boolean },
  lease = requireLease(),
): Promise<void> {
  const sha = sha256Hex(bytes);
  const stored = bytes.byteLength <= MAX_LOSSLESS_GENERATION_BYTES ? bytes : null;
  let preGen: GenMeta | null | undefined;
  let preDisk: Buffer | null | undefined;
  if (!opts.skipBaseline) {
    const r = await repairInner(loc, abs, lease);
    preGen = r.gen;
    preDisk = r.disk;
  }
  const disk = preDisk !== undefined ? preDisk : !opts.exclusive || !opts.skipBaseline ? await readIfExists(abs) : null;
  const diskSha = disk ? sha256Hex(disk) : null;
  if (!opts.exclusive && disk && diskSha === sha) {
    // The bytes are already there: no inflight row (it could never be told apart from the file), only the generation.
    // A refused monotonic upsert is fine here; only a dead lease is not.
    const live = await commitGenerations([{ ...loc, sha, content: stored, tombstone: false, inflightId: null }], [], lease);
    if (!live) lost('lease lost during no-op repo file write');
    return;
  }
  if (!opts.skipBaseline && disk && diskSha) {
    // Legacy pre-cluster file or edited while in `off` mode: record its current bytes as the authoritative baseline
    // BEFORE inserting the inflight row, so if the new write stalls and lands after failover, repair restores these
    // bytes instead of treating the file as a phantom creation or restoring an older pre-off generation.
    await ensureBaselineFromDisk(loc, abs, disk, diskSha, preGen, lease);
  }
  const ids = await insertInflight([{ ...loc, op: 'write', sha }], lease);
  if (!ids) lost('lease lost before repo file write');
  const id = ids.get(`${loc.spaceSlug}\0${loc.relPath}\0write`)!;
  try {
    await testStall(bytes);
    await perform();
  } catch (err) {
    // Nothing reached the file (the temp was never renamed): the record goes, while we still hold the term.
    await deleteInflightIfLive([id], lease).catch(() => undefined);
    throw err;
  }
  await commitOrQueue([{ ...loc, sha, content: stored, tombstone: false, inflightId: id }], [id], lease, 'lease lost during repo file write');
}

/** Snapshots pre-existing disk bytes into page_file_generations when missing or stale (pre-cluster / off-mode edits). */
async function ensureBaselineFromDisk(loc: RepoLoc, abs: string, disk: Buffer, diskSha: string, knownGen: GenMeta | null | undefined, lease: HeldLease): Promise<Buffer | null> {
  const gen =
    knownGen !== undefined
      ? knownGen
      : await queryOne<GenMeta>(
          `SELECT file_sha256, lease_term, last_inflight_id, is_tombstone, (content IS NOT NULL) AS has_content
             FROM page_file_generations WHERE space_slug = $1 AND rel_path = $2`,
          [loc.spaceSlug, loc.relPath],
        );
  if (gen && !gen.is_tombstone && gen.file_sha256 === diskSha) return disk;
  // Never promote a stale late write that landed between repairInner and a subsequent disk read: re-repair instead.
  const staleMatch = await queryOne<{ id: string }>(
    `SELECT id FROM page_inflight_writes
      WHERE space_slug = $1 AND rel_path = $2 AND op = 'write' AND lease_term < $4 AND repaired_at IS NULL
        AND (file_sha256 = $3 OR EXISTS (
          SELECT 1 FROM cluster_accepted_hashes a WHERE a.space_slug = source_space AND a.rel_path = source_path
            AND a.lease_term > page_inflight_writes.lease_term AND a.file_sha256 = $3))
      LIMIT 1`,
    [loc.spaceSlug, loc.relPath, diskSha, lease.term.toString()],
  );
  if (staleMatch) {
    const r = await repairInner(loc, abs, lease);
    return r.disk !== undefined ? r.disk : readIfExists(abs);
  }
  const item: GenerationInput = {
    ...loc,
    sha: diskSha,
    content: disk.byteLength <= MAX_LOSSLESS_GENERATION_BYTES ? disk : null,
    tombstone: false,
    inflightId: null,
  };
  if (!(await commitGenerations([item], [], lease))) lost('lease lost while snapshotting pre-write baseline');
  return disk;
}

async function repairAndBaseline(loc: RepoLoc, abs: string, lease: HeldLease): Promise<Buffer | null> {
  const r = await repairInner(loc, abs, lease);
  const disk = r.disk !== undefined ? r.disk : await readIfExists(abs);
  if (disk) return ensureBaselineFromDisk(loc, abs, disk, sha256Hex(disk), r.gen, lease);
  return null;
}

/** The writeFileAtomic hook: every write under data/repos in cluster mode. */
export const repoWriteHook: RepoWriteHook = {
  tracks(abs) {
    return cluster.isClusterMode() && resolveRepoRelPath(abs) !== null;
  },
  async write(abs, bytes, perform, opts) {
    const loc = resolveRepoRelPath(abs)!;
    await withLateWritePathLock([loc], () => trackedWriteInner(loc, abs, bytes, perform, opts));
  },
};

export function installRepoWriteHook(): void {
  warnIfTestStallEnabled();
  registerRepoWriteHook(repoWriteHook);
}

/** Regular files under `abs` (or `abs` itself), absolute paths. Symlinks are not followed and not tracked; `.git/` is never walked (never tracked). */
async function listLeafFiles(abs: string): Promise<string[]> {
  let st;
  try {
    st = await fs.lstat(abs);
  } catch (err) {
    if (isEnoent(err)) return [];
    throw err;
  }
  if (st.isFile()) return [abs];
  if (!st.isDirectory()) return [];
  const out: string[] = [];
  for (const name of await fs.readdir(abs)) if (name !== '.git') out.push(...(await listLeafFiles(path.join(abs, name))));
  return out;
}

/** Deletes a file or directory under data/repos (force; recursive for a directory). Records tombstones in cluster mode. */
export async function removeRepoPath(abs: string): Promise<void> {
  await assertInsideOwnRepo(path.dirname(abs)); // a link itself is removed, never followed; its parents must not lead out
  notifyRepoPathMutation(abs);
  try {
    if (!cluster.isClusterMode() || !isUnderOrEqualRepoRoot(abs)) {
      await fs.rm(abs, { recursive: true, force: true });
      return;
    }
    const leaves = (await listLeafFiles(abs)).map((a) => ({ abs: a, loc: resolveRepoRelPath(a) })).filter((l): l is { abs: string; loc: RepoLoc } => l.loc !== null);
    await withLateWritePathLock(
      leaves.map((l) => l.loc),
      async () => {
        const lease = requireLease();
        // Under the lock: repair & baseline any pre-cluster file before deleting, and skip a leaf deleted meanwhile.
        const present: typeof leaves = [];
        for (const l of leaves) {
          if ((await fs.lstat(l.abs).catch(() => null))?.isFile()) {
            const disk = await repairAndBaseline(l.loc, l.abs, lease);
            if (disk !== null) present.push(l);
          }
        }
        const ids = await insertInflight(present.map((l) => ({ ...l.loc, op: 'unlink' as const, sha: '' })), lease);
        if (!ids) lost('lease lost before repo file delete');
        const idList = [...ids.values()];
        try {
          await fs.rm(abs, { recursive: true, force: true });
        } catch (err) {
          await deleteInflightIfLive(idList, lease).catch(() => undefined);
          throw err;
        }
        await commitOrQueue(
          present.map((l) => ({ ...l.loc, sha: '', content: null, tombstone: true, inflightId: ids.get(`${l.loc.spaceSlug}\0${l.loc.relPath}\0unlink`) ?? null })),
          idList,
          lease,
          'lease lost during repo file delete',
        );
      },
    );
  } finally {
    notifyRepoPathMutation(abs);
  }
}

/**
 * fs.rename for files, directories and whole space roots, with one side or both under data/repos. A source under
 * data/repos gets tombstones, a destination under it gets generations (the moved bytes).
 */
export async function renameRepoPath(fromAbs: string, toAbs: string): Promise<void> {
  // Folio's own copies of restricted files, set aside in `.git/folio-held` during a merge, come back from there.
  if (!/\/\.git\/folio-held(\/|$)/.test(path.dirname(fromAbs).split(path.sep).join('/'))) await assertInsideOwnRepo(path.dirname(fromAbs));
  await assertInsideOwnRepo(path.dirname(toAbs));
  notifyRepoPathMutation(fromAbs);
  notifyRepoPathMutation(toAbs);
  try {
    const fromTracked = isUnderOrEqualRepoRoot(fromAbs);
    const toTracked = isUnderOrEqualRepoRoot(toAbs);
    if (!cluster.isClusterMode() || (!fromTracked && !toTracked)) {
      await fs.rename(fromAbs, toAbs);
      return;
    }
    const leaves = await listLeafFiles(fromAbs);
    const moves = leaves.map((src) => {
      const dest = path.join(toAbs, path.relative(fromAbs, src));
      return { src, dest, from: fromTracked ? resolveRepoRelPath(src) : null, to: toTracked ? resolveRepoRelPath(dest) : null };
    });
    const locs = moves.flatMap((m) => [m.from, m.to].filter((l): l is RepoLoc => l !== null));
    await withLateWritePathLock(locs, async () => {
      const lease = requireLease();
      // Repair and baseline tracked sources (and any pre-existing tracked destination) BEFORE moving them.
      const liveMoves: typeof moves = [];
      const bytesOf = new Map<string, Buffer>();
      for (const m of moves) {
        const bytes = m.from ? await repairAndBaseline(m.from, m.src, lease) : await readIfExists(m.src);
        if (bytes === null) continue; // phantom stale file removed by repairInner
        if (m.to) await repairAndBaseline(m.to, m.dest, lease);
        liveMoves.push(m);
        if (m.to) bytesOf.set(m.src, bytes);
      }
      const rows: InflightInput[] = [];
      for (const m of liveMoves) {
        if (m.from) rows.push({ ...m.from, op: 'rename_from', sha: '' });
        if (m.to) rows.push({ ...m.to, source: m.from ?? undefined, op: 'write', sha: sha256Hex(bytesOf.get(m.src)!) });
      }
      const ids = await insertInflight(rows, lease);
      if (!ids) lost('lease lost before repo rename');
      const idList = [...ids.values()];
      try {
        await fs.rename(fromAbs, toAbs);
      } catch (err) {
        await deleteInflightIfLive(idList, lease).catch(() => undefined);
        throw err;
      }
      const gens = new Map<string, GenerationInput>();
      for (const m of liveMoves) {
        if (m.from) gens.set(keyOf(m.from), { ...m.from, sha: '', content: null, tombstone: true, inflightId: ids.get(`${keyOf(m.from)}\0rename_from`) ?? null });
      }
      for (const m of liveMoves) {
        if (!m.to) continue;
        const bytes = bytesOf.get(m.src)!;
        gens.set(keyOf(m.to), { ...m.to, sha: sha256Hex(bytes), content: bytes.byteLength <= MAX_LOSSLESS_GENERATION_BYTES ? bytes : null, tombstone: false, inflightId: ids.get(`${keyOf(m.to)}\0write`) ?? null });
      }
      await commitOrQueue([...gens.values()], idList, lease, 'lease lost during repo rename');
    });
  } finally {
    notifyRepoPathMutation(fromAbs);
    notifyRepoPathMutation(toAbs);
  }
}

type CopyFilter = (src: string, dest: string) => boolean | Promise<boolean>;

/** fs.cp (recursive) of a folder, or one file, into data/repos. In cluster mode every destination file goes through the write protocol. */
export async function copyRepoPath(fromAbs: string, toAbs: string, opts: { filter?: CopyFilter } = {}): Promise<void> {
  await assertInsideOwnRepo(path.dirname(fromAbs));
  await assertInsideOwnRepo(path.dirname(toAbs));
  const st = await fs.lstat(fromAbs);
  if (st.isDirectory() && !(await isOwnPath(fromAbs))) throw badRequest('this path leads through a symbolic link');
  if (!cluster.isClusterMode() || !isUnderOrEqualRepoRoot(toAbs)) {
    if (st.isDirectory()) await fs.cp(fromAbs, toAbs, { recursive: true, ...(opts.filter ? { filter: opts.filter } : {}) });
    else {
      const file = await openInOwnRepo(fromAbs);
      try {
        await fs.writeFile(toAbs, file.createReadStream({ autoClose: false }), { mode: (await file.stat()).mode & 0o777 });
      } finally {
        await file.close();
      }
    }
    return;
  }
  const walk = async (src: string, dest: string): Promise<void> => {
    if (opts.filter && !(await opts.filter(src, dest))) return;
    const s = await fs.lstat(src);
    if (s.isDirectory()) {
      await fs.mkdir(dest, { recursive: true });
      for (const name of await fs.readdir(src)) await walk(path.join(src, name), path.join(dest, name));
      return;
    }
    if (!s.isFile()) return;
    // Repair any stale late write on a tracked source before copying its bytes to a new path.
    const bytes = await readRepoBytes(src);
    const loc = resolveRepoRelPath(dest);
    if (!loc) {
      await rawWriteFileAtomic(dest, bytes);
      return;
    }
    await withLateWritePathLock([loc], () => trackedWriteInner(loc, dest, bytes, () => rawWriteFileAtomic(dest, bytes), { exclusive: false }));
    if (s.mode & 0o111) await fs.chmod(dest, s.mode & 0o7777);
  };
  await walk(fromAbs, toAbs);
}

/**
 * Swaps a fully built staging directory (a dot-named temp sibling, untracked) in place of `targetAbs`: rename the old
 * one aside, rename the new one in, remove the old one. In cluster mode every old file is recorded as unlinked (the
 * first rename removes them all) and every new file as written, under the final paths.
 */
export async function replaceRepoDir(stagingAbs: string, targetAbs: string, oldAbs: string): Promise<void> {
  await assertInsideOwnRepo(path.dirname(targetAbs));
  const swap = async () => {
    notifyRepoPathMutation(targetAbs);
    try {
      let hadOld = false;
      try {
        await fs.rename(targetAbs, oldAbs);
        hadOld = true;
      } catch (err) {
        if (!isEnoent(err)) throw err;
      }
      try {
        await fs.rename(stagingAbs, targetAbs);
      } catch (err) {
        if (hadOld) await fs.rename(oldAbs, targetAbs).catch(() => {});
        throw err;
      }
      if (hadOld) await fs.rm(oldAbs, { recursive: true, force: true }).catch(() => {});
    } finally {
      notifyRepoPathMutation(targetAbs);
    }
  };
  if (!cluster.isClusterMode() || !isUnderOrEqualRepoRoot(targetAbs)) {
    await swap();
    return;
  }
  const oldLeaves = (await listLeafFiles(targetAbs)).map((a) => resolveRepoRelPath(a)).filter((l): l is RepoLoc => l !== null);
  const newFiles: Array<{ loc: RepoLoc; bytes: Buffer }> = [];
  for (const src of await listLeafFiles(stagingAbs)) {
    const loc = resolveRepoRelPath(path.join(targetAbs, path.relative(stagingAbs, src)));
    if (loc) newFiles.push({ loc, bytes: await fs.readFile(src) });
  }
  await withLateWritePathLock([...oldLeaves, ...newFiles.map((f) => f.loc)], async () => {
    const lease = requireLease();
    // Baseline any pre-cluster/off-mode files at targetAbs before recording unlink/write inflight rows.
    const baselineLocs = new Map<string, RepoLoc>();
    for (const l of oldLeaves) baselineLocs.set(keyOf(l), l);
    for (const f of newFiles) baselineLocs.set(keyOf(f.loc), f.loc);
    for (const l of baselineLocs.values()) await repairAndBaseline(l, absOf(l), lease);
    const rows: InflightInput[] = [...oldLeaves.map((l) => ({ ...l, op: 'unlink' as const, sha: '' })), ...newFiles.map((f) => ({ ...f.loc, op: 'write' as const, sha: sha256Hex(f.bytes) }))];
    const target = resolveRepoRelPath(targetAbs);
    if (target && oldLeaves.length) {
      const backup = path.basename(oldAbs);
      if (!isAtomicTempName(backup) || path.dirname(oldAbs) !== path.dirname(targetAbs)) throw new Error('invalid swap backup');
      rows.push({ ...target, op: 'swap', sha: '', source: { spaceSlug: target.spaceSlug, relPath: backup } });
    }
    const ids = await insertInflight(rows, lease);
    if (!ids) lost('lease lost before repo directory swap');
    const idList = [...ids.values()];
    try {
      await swap();
    } catch (err) {
      // A failed rollback leaves the backup as the only intact tree.
      if (!(await fs.stat(oldAbs).then(() => true, (e) => !isEnoent(e)))) {
        await deleteInflightIfLive(idList, lease).catch(() => undefined);
      }
      throw err;
    }
    const gens = new Map<string, GenerationInput>();
    for (const l of oldLeaves) gens.set(keyOf(l), { ...l, sha: '', content: null, tombstone: true, inflightId: ids.get(`${keyOf(l)}\0unlink`) ?? null });
    for (const f of newFiles) {
      gens.set(keyOf(f.loc), { ...f.loc, sha: sha256Hex(f.bytes), content: f.bytes.byteLength <= MAX_LOSSLESS_GENERATION_BYTES ? f.bytes : null, tombstone: false, inflightId: ids.get(`${keyOf(f.loc)}\0write`) ?? null });
    }
    await commitOrQueue([...gens.values()], idList, lease, 'lease lost during repo directory swap');
  });
}

// --- detection & repair -------------------------------------------------------

export interface LateWriteDetection {
  at: string;
  spaceSlug: string;
  relPath: string;
  stalePodId: string;
  staleTerm: string;
  currentTerm: string;
  diskSha: string;
  action: 'restored' | 'removed' | 'unrecoverable';
}
const detections: LateWriteDetection[] = [];

export function getLateWriteDetections(): readonly LateWriteDetection[] {
  return detections;
}

export interface RepairResult {
  repaired: boolean;
  stalePodId?: string;
  staleTerm?: bigint;
  currentTerm?: bigint;
}

interface GenMeta {
  file_sha256: string;
  lease_term: string;
  last_inflight_id: string;
  is_tombstone: boolean;
  has_content: boolean;
}

/** The bytes a stale write destroyed: the generation's content, else (over 4 MiB) the file at git HEAD. */
async function restoreBytes(loc: RepoLoc, expectedHash: string): Promise<Buffer | null> {
  const row = await queryOne<{ content: Buffer | null }>('SELECT content FROM page_file_generations WHERE space_slug = $1 AND rel_path = $2', [loc.spaceSlug, loc.relPath]);
  if (row?.content) return sha256Hex(row.content) === expectedHash ? row.content : null;
  try {
    // HEAD may predate an accepted but uncommitted generation.
    const bytes = await runGitBytes(path.join(REPOS_DIR, loc.spaceSlug), ['show', `HEAD:${loc.relPath}`]);
    return sha256Hex(bytes) === expectedHash ? bytes : null;
  } catch (err) {
    rethrowRefusal(err);
    return null;
  }
}

function record(d: Omit<LateWriteDetection, 'at'>): void {
  // eslint-disable-next-line no-console
  console.error(`[cluster] stale late write detected on ${d.spaceSlug}/${d.relPath} from pod ${d.stalePodId} (term ${d.staleTerm} < ${d.currentTerm}, hash ${d.diskSha || 'deleted'}): ${d.action}`);
  detections.push({ at: new Date().toISOString(), ...d });
  if (detections.length > 100) detections.shift();
}

async function repairInner(loc: RepoLoc, abs: string, lease: HeldLease): Promise<RepairResult & { gen: GenMeta | null; disk?: Buffer | null }> {
  const cur = lease.term.toString();
  const meta = await queryOne<GenMeta & { has_stale: boolean }>(
    `SELECT g.file_sha256, g.lease_term, g.last_inflight_id, g.is_tombstone, (g.content IS NOT NULL) AS has_content,
            EXISTS (SELECT 1 FROM page_inflight_writes w
                     WHERE w.space_slug = $1 AND w.rel_path = $2 AND w.lease_term < $3 AND w.repaired_at IS NULL) AS has_stale
       FROM (SELECT 1) one
       LEFT JOIN page_file_generations g ON g.space_slug = $1 AND g.rel_path = $2`,
    [loc.spaceSlug, loc.relPath, cur],
  );
  const gen = meta && meta.file_sha256 !== null ? meta : null;
  // Steady state: no write of an older term is pending for this file, nothing can be stale (one indexed lookup).
  if (!meta?.has_stale) return { repaired: false, gen };
  // A folder above the file turned into a link out of the space: whatever is there is not this file, leave it alone.
  if (!(await isInsideOwnRepo(path.dirname(abs)))) return { repaired: false, gen };
  let disk = await readOwnIfExists(abs);
  if (disk === null) {
    await restoreParkedBundles(lease.term, loc);
    disk = await readOwnIfExists(abs);
  }

  if (disk === null) {
    if (!gen || gen.is_tombstone) return { repaired: false, gen, disk: null };
    const row = await queryOne<{ id: string; pod_id: string; lease_term: string }>(
      `SELECT id, pod_id, lease_term FROM page_inflight_writes
        WHERE space_slug = $1 AND rel_path = $2 AND op IN ('unlink', 'rename_from') AND lease_term < $3 AND repaired_at IS NULL
        ORDER BY lease_term DESC, id DESC LIMIT 1`,
      [loc.spaceSlug, loc.relPath, cur],
    );
    if (!row) return { repaired: false, gen, disk: null };
    const bytes = await restoreBytes(loc, gen.file_sha256);
    const base = { spaceSlug: loc.spaceSlug, relPath: loc.relPath, stalePodId: row.pod_id, staleTerm: row.lease_term, currentTerm: cur, diskSha: '' };
    if (bytes) {
      await assertInsideOwnRepo(path.dirname(abs));
      await fs.mkdir(path.dirname(abs), { recursive: true });
      await trackedWriteInner(loc, abs, bytes, () => rawWriteFileAtomic(abs, bytes), { exclusive: false, skipBaseline: true }, lease);
      record({ ...base, action: 'restored' });
    } else {
      record({ ...base, action: 'unrecoverable' });
      throw pageSaving();
    }
    await query('UPDATE page_inflight_writes SET repaired_at = now() WHERE id = $1', [row.id]);
    return {
      repaired: !!bytes,
      stalePodId: row.pod_id,
      staleTerm: BigInt(row.lease_term),
      currentTerm: lease.term,
      gen: bytes ? { file_sha256: sha256Hex(bytes), lease_term: cur, last_inflight_id: '0', is_tombstone: false, has_content: bytes.byteLength <= MAX_LOSSLESS_GENERATION_BYTES } : gen,
      disk: bytes ?? null,
    };
  }

  const diskSha = sha256Hex(disk);
  if (gen && !gen.is_tombstone && gen.file_sha256 === diskSha) return { repaired: false, gen, disk };
  const row = await queryOne<{ id: string; pod_id: string; lease_term: string }>(
    `SELECT id, pod_id, lease_term FROM page_inflight_writes
      WHERE space_slug = $1 AND rel_path = $2 AND op = 'write' AND lease_term < $4 AND repaired_at IS NULL
        AND (file_sha256 = $3 OR EXISTS (
          SELECT 1 FROM cluster_accepted_hashes a WHERE a.space_slug = source_space AND a.rel_path = source_path
            AND a.lease_term > page_inflight_writes.lease_term AND a.file_sha256 = $3))
      ORDER BY lease_term DESC, id DESC LIMIT 1`,
    [loc.spaceSlug, loc.relPath, diskSha, cur],
  );
  if (!row) return { repaired: false, gen, disk };
  const base = { spaceSlug: loc.spaceSlug, relPath: loc.relPath, stalePodId: row.pod_id, staleTerm: row.lease_term, currentTerm: cur, diskSha };
  let action: LateWriteDetection['action'];
  let nextGen: GenMeta | null = gen;
  let finalDisk: Buffer | null = disk;
  if (!gen || gen.is_tombstone) {
    const ids = await insertInflight([{ ...loc, op: 'unlink', sha: '' }], lease);
    if (!ids) lost('lease lost before stale file removal');
    const id = [...ids.values()][0]!;
    await fs.rm(abs, { force: true });
    await commitOrQueue([{ ...loc, sha: '', content: null, tombstone: true, inflightId: id }], [id], lease, 'lease lost during stale file removal');
    action = 'removed';
    nextGen = { file_sha256: '', lease_term: cur, last_inflight_id: String(id), is_tombstone: true, has_content: false };
    finalDisk = null;
  } else {
    const bytes = await restoreBytes(loc, gen.file_sha256);
    if (bytes) {
      await trackedWriteInner(loc, abs, bytes, () => rawWriteFileAtomic(abs, bytes), { exclusive: false, skipBaseline: true }, lease);
      action = 'restored';
      nextGen = { file_sha256: sha256Hex(bytes), lease_term: cur, last_inflight_id: '0', is_tombstone: false, has_content: bytes.byteLength <= MAX_LOSSLESS_GENERATION_BYTES };
      finalDisk = bytes;
    } else {
      record({ ...base, action: 'unrecoverable' });
      throw pageSaving();
    }
  }
  record({ ...base, action });
  // Marked, not deleted: the pre-push audit still needs it until a verified push.
  await query('UPDATE page_inflight_writes SET repaired_at = now() WHERE id = $1', [row.id]);
  return { repaired: true, stalePodId: row.pod_id, staleTerm: BigInt(row.lease_term), currentTerm: lease.term, gen: nextGen, disk: finalDisk };
}

/** Detects and repairs a stale write of an older term on this one file (spec §8.2). A no-op outside cluster mode. */
export async function repairIfStaleLateWrite(abs: string): Promise<RepairResult> {
  if (!cluster.isClusterMode()) return { repaired: false };
  const loc = resolveRepoRelPath(abs);
  if (!loc) return { repaired: false };
  const lease = requireLease();
  return withLateWritePathLock([loc], async () => {
    const { gen: _gen, disk: _disk, ...res } = await repairInner(loc, abs, lease);
    return res;
  });
}

/** Every file of `space` an older term may still write: zero disk I/O when there is none. */
export async function repairStaleLateWritesForSpace(space: string): Promise<number> {
  if (!cluster.isClusterMode()) return 0;
  const lease = requireLease();
  const rows = await query<{ rel_path: string }>(
    'SELECT DISTINCT rel_path FROM page_inflight_writes WHERE space_slug = $1 AND lease_term < $2 AND repaired_at IS NULL',
    [space, lease.term.toString()],
  );
  let repaired = 0;
  for (const r of rows) {
    if ((await repairIfStaleLateWrite(absOf({ spaceSlug: space, relPath: r.rel_path }))).repaired) repaired++;
  }
  return repaired;
}

export async function readRepoBytes(abs: string): Promise<Buffer> {
  await assertInsideOwnRepo(abs);
  const loc = cluster.isClusterMode() ? resolveRepoRelPath(abs) : null;
  if (!loc) return readInOwnRepo(abs);
  const lease = requireLease();
  return withLateWritePathLock([loc], async () => {
    // A stalled writer on another pod can still rename after inspection.
    // Use exactly the bytes we checked, including a verified absence.
    const { disk } = await repairInner(loc, abs, lease);
    if (disk === null) throw Object.assign(new Error('file not found'), { code: 'ENOENT', path: abs });
    return disk ?? readInOwnRepo(abs);
  });
}

export async function readRepoTextFile(abs: string): Promise<string> {
  return (await readRepoBytes(abs)).toString('utf8');
}

/**
 * Like readRepoTextFile, returning undefined ONLY when the file does not exist on disk (ENOENT/ENOTDIR/EISDIR).
 * PostgreSQL errors (e.g. 57P01) and lease errors (pageSaving 503) always propagate so RMW callers never clobber data.
 */
export async function readRepoTextFileOptional(abs: string): Promise<string | undefined> {
  try {
    return await readRepoTextFile(abs);
  } catch (err) {
    const code = (err as NodeJS.ErrnoException | null)?.code;
    if (code === 'ENOENT' || code === 'ENOTDIR' || code === 'EISDIR') return undefined;
    throw err;
  }
}

/**
 * A change that did not come through the write protocol but is legitimate (a git merge or reset from the remote, an
 * external edit or restore a scan accepted): the file's generation advances to what is on disk now.
 * `repairFirst: true` (default, for scans/external edits) repairs any stale late write on disk first;
 * `repairFirst: false` (for git merges/resets from remote) records the remote's bytes verbatim so a deliberate
 * remote revert to an older hash is never overwritten back.
 */
export async function recordExternalFileGeneration(abs: string, opts: { repairFirst?: boolean } = {}): Promise<void> {
  if (!cluster.isClusterMode()) return;
  const loc = resolveRepoRelPath(abs);
  if (!loc) return;
  const lease = requireLease();
  const repairFirst = opts.repairFirst ?? true;
  await withLateWritePathLock([loc], async () => {
    const inspected = repairFirst ? (await repairInner(loc, abs, lease)).disk : undefined;
    const disk = inspected === undefined ? await readOwnIfExists(abs) : inspected;
    const item: GenerationInput = disk
      ? { ...loc, sha: sha256Hex(disk), content: disk.byteLength <= MAX_LOSSLESS_GENERATION_BYTES ? disk : null, tombstone: false, inflightId: null }
      : { ...loc, sha: '', content: null, tombstone: true, inflightId: null };
    if (!(await commitGenerations([item], [], lease))) lost('lease lost while recording an external change');
  });
}

/** recordExternalFileGeneration for repo-root-relative paths of one space (a merge's or reset's changed files). */
export async function recordExternalPaths(space: string, relPaths: readonly string[]): Promise<void> {
  if (!cluster.isClusterMode()) return;
  if (!relPaths.length) return;
  const dir = path.join(REPOS_DIR, space);
  const head = (await runGit(dir, ['rev-parse', '--verify', 'HEAD'])).trim();
  const lease = requireLease();
  // The working tree can already contain a late write. Trust the immutable merge/reset result.
  const tree = await runGit(dir, ['ls-tree', '-r', '-z', head]);
  const blobs = new Map<string, string>();
  for (const entry of tree.split('\0')) {
    const tab = entry.indexOf('\t');
    if (tab < 0) continue;
    const [mode, type, oid] = entry.slice(0, tab).split(' ');
    if (type === 'blob' && mode !== '120000') blobs.set(entry.slice(tab + 1), oid);
  }
  for (const relPath of relPaths) {
    const loc = { spaceSlug: space, relPath };
    const abs = absOf(loc);
    if (!resolveRepoRelPath(abs)) continue;
    await withLateWritePathLock([loc], async () => {
      const oid = blobs.get(relPath);
      const bytes = oid ? await runGitBytes(dir, ['cat-file', 'blob', oid]) : null;
      const item = { ...loc, sha: bytes ? sha256Hex(bytes) : '', tombstone: !bytes, inflightId: null,
        content: bytes && bytes.length <= MAX_LOSSLESS_GENERATION_BYTES ? bytes : null };
      if (!(await commitGenerations([item], [], lease))) lost('lease lost while recording a Git change');
      await repairInner(loc, abs, lease);
    });
  }
}

// --- acquisition reconciliation (spec §6.2 step 5) ---------------------------

interface InflightRow {
  id: number;
  space_slug: string;
  rel_path: string;
  op: string;
  source_space: string | null;
  source_path: string | null;
  file_sha256: string;
  lease_term: bigint;
}

async function restoreParkedBundles(myTerm: bigint, loc?: RepoLoc): Promise<void> {
  // Restore the parked tree before interpreting missing leaves as completed deletions.
  const swaps = await query<{ id: string; space_slug: string; rel_path: string; source_path: string }>(
    `SELECT id, space_slug, rel_path, source_path FROM page_inflight_writes
      WHERE op = 'swap' AND lease_term < $1 AND ($2::text IS NULL OR (space_slug = $2 AND starts_with($3, rel_path || '/')))
      ORDER BY id DESC`,
    [myTerm.toString(), loc?.spaceSlug ?? null, loc?.relPath ?? null],
  );
  for (const row of swaps) {
    const lease = requireLease();
    const target = absOf({ spaceSlug: row.space_slug, relPath: row.rel_path });
    if (!isAtomicTempName(row.source_path) || path.basename(row.source_path) !== row.source_path) throw new Error('invalid swap backup');
    const backup = path.join(path.dirname(target), row.source_path);
    const exists = async (file: string) => fs.lstat(file).then(() => true, (err) => {
      if (!isEnoent(err)) throw err;
      return false;
    });
    if (!(await exists(backup))) continue; // The first rename may still be stalled.
    if (!(await exists(target))) {
      if (requireLease().term !== myTerm) throw pageSaving();
      await fs.rename(backup, target);
    }
    await deleteInflightIfLive([Number(row.id)], lease);
  }
}

function tupleLess(a: [bigint, number], b: [bigint, number]): boolean {
  return a[0] < b[0] || (a[0] === b[0] && a[1] < b[1]);
}

/**
 * Settles the rows earlier terms left behind before this term writes or scans anything: a row a later generation of
 * its own term proves finished goes; a row of the latest term whose target is on disk is adopted at this term; every
 * other row stays, so a write still stalled somewhere is caught whenever it lands.
 */
export async function reconcileInflightWritesOnAcquire(myTerm: bigint): Promise<{ deleted: number; adopted: number; kept: number }> {
  await restoreParkedBundles(myTerm);
  const raw = await query<{ id: string; space_slug: string; rel_path: string; op: string; source_space: string | null; source_path: string | null; file_sha256: string; lease_term: string }>(
    `SELECT id, space_slug, rel_path, op, source_space, source_path, file_sha256, lease_term FROM page_inflight_writes
      WHERE op <> 'swap' AND repaired_at IS NULL AND lease_term < $1
      ORDER BY space_slug, rel_path, lease_term, id`,
    [myTerm.toString()],
  );
  const groups = new Map<string, InflightRow[]>();
  for (const r of raw) {
    const row: InflightRow = { ...r, id: Number(r.id), lease_term: BigInt(r.lease_term) };
    const k = `${r.space_slug}\0${r.rel_path}`;
    const g = groups.get(k);
    if (g) g.push(row);
    else groups.set(k, [row]);
  }
  let deleted = 0;
  let adopted = 0;
  let kept = 0;
  for (const group of groups.values()) {
    const loc: RepoLoc = { spaceSlug: group[0]!.space_slug, relPath: group[0]!.rel_path };
    await withLateWritePathLock([loc], async () => {
      const lease = requireLease();
      const g = await queryOne<{ lease_term: string; last_inflight_id: string }>('SELECT lease_term, last_inflight_id FROM page_file_generations WHERE space_slug = $1 AND rel_path = $2', [loc.spaceSlug, loc.relPath]);
      const gen = g ? { term: BigInt(g.lease_term), last: Number(g.last_inflight_id) } : null;
      const maxRow = group[group.length - 1]!;
      const maxTerm = maxRow.lease_term;
      // Every advancement of last_inflight_id within a term is serialized per path, so a lower id of that term finished first.
      const superseded = (r: InflightRow) => !!gen && gen.term === r.lease_term && gen.last > r.id;
      const drop = group.filter(superseded).map((r) => r.id);
      const remaining = group.filter((r) => r.lease_term === maxTerm && !superseded(r));
      let adoptedRow: InflightRow | undefined;
      if (remaining.length > 0 && !(gen && gen.term > maxTerm) && (!gen || tupleLess([gen.term, gen.last], [maxTerm, maxRow.id]))) {
        const disk = await readIfExists(absOf(loc));
        const diskSha = disk ? sha256Hex(disk) : null;
        adoptedRow = [...remaining].reverse().find((r) => (r.op === 'write' ? diskSha === r.file_sha256 : disk === null));
        // Equal bytes at both paths do not prove the rename has run.
        if (adoptedRow?.source_space && adoptedRow.source_path) {
          const src = absOf({ spaceSlug: adoptedRow.source_space, relPath: adoptedRow.source_path });
          if ((await readIfExists(src)) !== null) adoptedRow = undefined;
        }
        if (adoptedRow) {
          const item: GenerationInput =
            adoptedRow.op === 'write'
              ? { ...loc, sha: diskSha!, content: disk!.byteLength <= MAX_LOSSLESS_GENERATION_BYTES ? disk : null, tombstone: false, inflightId: null }
              : { ...loc, sha: '', content: null, tombstone: true, inflightId: null };
          const done = remaining.filter((r) => r.id <= adoptedRow!.id).map((r) => r.id);
          const clearAll = [...drop, ...done];
          // Atomic: adopting into page_file_generations and deleting the settled inflight rows happen in one CTE.
          if (!(await commitGenerations([item], clearAll, lease))) lost('lease lost during acquisition reconciliation');
          deleted += clearAll.length;
          adopted++;
          kept += group.length - clearAll.length;
          return;
        }
      }
      if (drop.length > 0) {
        await deleteInflightIfLive(drop, lease);
        deleted += drop.length;
      }
      kept += group.length - drop.length;
    });
  }
  return { deleted, adopted, kept };
}

// --- git provenance (spec §8.3.4) ----------------------------------------------

type StaleSet = Map<string, Set<string>>;

async function anyOlderRows(space: string, term: bigint): Promise<boolean> {
  const row = await queryOne<{ any: boolean }>('SELECT EXISTS (SELECT 1 FROM page_inflight_writes WHERE space_slug = $1 AND lease_term < $2) AS any', [space, term.toString()]);
  return row?.any === true;
}

/** (path -> hashes) whose presence in a commit means a stale write reached git: written by an older term, never re-accepted later. */
async function staleBlobSet(space: string, term: bigint): Promise<StaleSet> {
  const rows = await query<{ rel_path: string; file_sha256: string }>(
    `WITH candidates AS (
       SELECT w.rel_path, w.file_sha256, w.lease_term FROM page_inflight_writes w
        WHERE w.space_slug = $1 AND w.op = 'write' AND w.lease_term < $2
       UNION
       SELECT w.rel_path, a.file_sha256, w.lease_term FROM page_inflight_writes w
         JOIN cluster_accepted_hashes a ON a.space_slug = w.source_space AND a.rel_path = w.source_path AND a.lease_term > w.lease_term
        WHERE w.space_slug = $1 AND w.op = 'write' AND w.lease_term < $2
     )
     SELECT w.rel_path, w.file_sha256 FROM candidates w
      WHERE NOT EXISTS (SELECT 1 FROM cluster_accepted_hashes a
                         WHERE a.space_slug = $1 AND a.rel_path = w.rel_path
                           AND a.file_sha256 = w.file_sha256 AND a.lease_term > w.lease_term)
     UNION
     SELECT w.rel_path, '' FROM page_inflight_writes w
       JOIN page_file_generations g USING (space_slug, rel_path)
      WHERE w.space_slug = $1 AND w.op IN ('unlink', 'rename_from') AND w.lease_term < $2 AND NOT g.is_tombstone`,
    [space, term.toString()],
  );
  const set: StaleSet = new Map();
  for (const r of rows) {
    const s = set.get(r.rel_path) ?? new Set<string>();
    s.add(r.file_sha256);
    set.set(r.rel_path, s);
  }
  return set;
}

async function blobSha(dir: string, rev: string, relPath: string): Promise<string | null> {
  try {
    return sha256Hex(await runGitBytes(dir, ['cat-file', 'blob', `${rev}:${relPath}`]));
  } catch (err) {
    rethrowRefusal(err);
    return null;
  }
}

async function commitContaminated(dir: string, sha: string, stale: StaleSet): Promise<boolean> {
  if (stale.size === 0) return false;
  const touched = (await runGit(dir, ['diff-tree', '-r', '-z', '--name-only', '--no-commit-id', '--root', '-m', sha])).split('\0').filter(Boolean);
  for (const p of new Set(touched)) {
    const hashes = stale.get(p);
    if (!hashes) continue;
    const h = await blobSha(dir, sha, p);
    if (hashes.has(h ?? '')) return true;
  }
  return false;
}

/** Any commit reachable from HEAD that holds a stale blob at its path (local-only spaces, before pruning). */
async function historyContaminated(dir: string, stale: StaleSet): Promise<boolean> {
  for (const [p, hashes] of stale) {
    const shas = (await runGit(dir, ['rev-list', 'HEAD', '--', p]).catch(unlessRefused(''))).split('\n').filter(Boolean);
    for (const sha of shas) {
      const h = await blobSha(dir, sha, p);
      if (hashes.has(h ?? '')) return true;
    }
  }
  return false;
}

async function hasOrigin(dir: string): Promise<boolean> {
  return (await runGit(dir, ['remote']).catch(unlessRefused(''))).split('\n').some((l) => l.trim() === 'origin');
}

async function headSha(dir: string): Promise<string | null> {
  return runGit(dir, ['rev-parse', '--verify', '-q', 'HEAD']).then(
    (s) => s.trim() || null,
    unlessRefused(null),
  );
}

async function undoCommit(dir: string, rev: string): Promise<void> {
  if (await gitOk(dir, ['rev-parse', '--verify', '-q', `${rev}~1`])) await runGit(dir, ['reset', '-q', '--mixed', `${rev}~1`]);
  else await runGit(dir, ['update-ref', '-d', 'HEAD']);
}

async function markVerified(space: string, sha: string): Promise<void> {
  await query('INSERT INTO cluster_verified_commits (space_slug, commit_sha) VALUES ($1, $2) ON CONFLICT DO NOTHING', [space, sha]);
}

const PRUNE_ACCEPTED_SQL = `DELETE FROM cluster_accepted_hashes a
  WHERE a.space_slug = $1
    AND NOT EXISTS (SELECT 1 FROM page_inflight_writes w
                     WHERE w.source_space = a.space_slug AND w.source_path = a.rel_path AND w.lease_term < a.lease_term)
    AND NOT EXISTS (SELECT 1 FROM page_inflight_writes w
                     WHERE w.space_slug = a.space_slug AND w.rel_path = a.rel_path
                       AND w.file_sha256 = a.file_sha256 AND w.lease_term < a.lease_term)`;

async function pruneLocalOnly(space: string): Promise<void> {
  await withTransaction(async (c) => {
    await c.query('DELETE FROM page_inflight_writes WHERE space_slug = $1 AND repaired_at IS NOT NULL', [space]);
    await c.query('DELETE FROM cluster_verified_commits WHERE space_slug = $1', [space]);
    await c.query(PRUNE_ACCEPTED_SQL, [space]);
  });
}

function alert(message: string): void {
  // eslint-disable-next-line no-console
  console.error(`[cluster] HIGH SEVERITY: ${message}`);
}

/**
 * git.commitAll with the late-write guard: stale files repaired first, the new commit checked against stale blobs
 * afterwards and rebuilt once if a stale write slipped in between. `commit` is the caller's git.commitAll.
 */
export async function commitAllVerified(space: string, dir: string, commit: () => Promise<boolean>): Promise<boolean> {
  if (!cluster.isClusterMode()) return commit();
  const lease = requireLease();
  await repairStaleLateWritesForSpace(space);
  if (!(await commit())) return false;
  const remote = await hasOrigin(dir);
  if (!(await anyOlderRows(space, lease.term))) {
    // Local-only: nothing is ever pushed, so prune accepted hashes now and skip cluster_verified_commits.
    if (remote) {
      const head = await headSha(dir);
      if (head) await markVerified(space, head);
    } else {
      await query(PRUNE_ACCEPTED_SQL, [space]);
    }
    return true;
  }
  for (let attempt = 0; ; attempt++) {
    const head = await headSha(dir);
    if (!head) return true;
    const stale = await staleBlobSet(space, lease.term);
    if (!(await commitContaminated(dir, head, stale))) {
      if (remote) await markVerified(space, head);
      else if (!(await historyContaminated(dir, stale))) await pruneLocalOnly(space);
      return true;
    }
    if (attempt >= 1) {
      alert(`commit ${head} of space "${space}" still holds a stale late write after a rebuild; its push is deferred`);
      return true;
    }
    await undoCommit(dir, head);
    await repairStaleLateWritesForSpace(space);
    if (!(await commit())) return true;
  }
}

export interface PushGate {
  ok: boolean;
  pushStartedAt: Date;
  outgoingShas: string[];
}

async function outgoing(dir: string, remoteRef: string | null): Promise<string[]> {
  const out = await runGit(dir, ['rev-list', remoteRef ? `${remoteRef}..HEAD` : 'HEAD']);
  return out.split('\n').filter(Boolean);
}

/**
 * Before git push: every outgoing commit not verified at commit time is checked for stale blobs; contaminated history
 * is rebuilt once (never amended, never pushed). Null outside cluster mode.
 */
export async function beforePush(space: string, dir: string, branch: string, commit: () => Promise<boolean>): Promise<PushGate | null> {
  if (!cluster.isClusterMode()) return null;
  const lease = requireLease();
  // The database clock, like repaired_at: the purge after the push compares the two.
  const { rows } = await getPool().query<{ now: Date }>('SELECT now() AS now');
  const pushStartedAt = rows[0]!.now;
  const remoteRef = (await gitOk(dir, ['rev-parse', '--verify', '-q', `refs/remotes/origin/${branch}`])) ? `refs/remotes/origin/${branch}` : null;
  let ok = true;
  if (await anyOlderRows(space, lease.term)) {
    for (let attempt = 0; ; attempt++) {
      const shas = await outgoing(dir, remoteRef);
      const verified = new Set((await query<{ commit_sha: string }>('SELECT commit_sha FROM cluster_verified_commits WHERE space_slug = $1 AND commit_sha = ANY($2::text[])', [space, shas])).map((r) => r.commit_sha));
      const stale = await staleBlobSet(space, lease.term);
      const bad: string[] = [];
      for (const sha of shas) if (!verified.has(sha) && (await commitContaminated(dir, sha, stale))) bad.push(sha);
      if (bad.length === 0) break;
      if (attempt >= 1) {
        alert(`outgoing history of space "${space}" still holds a stale late write after a rebuild; push aborted`);
        return { ok: false, pushStartedAt, outgoingShas: [] };
      }
      let hadMerge = false;
      if (remoteRef) {
        hadMerge = (await runGit(dir, ['rev-list', '--merges', `${remoteRef}..HEAD`])).trim() !== '';
        await runGit(dir, ['reset', '-q', '--mixed', remoteRef]);
      } else {
        await undoCommit(dir, bad[bad.length - 1]!); // rev-list lists newest first: the oldest contaminated commit is last
      }
      await repairStaleLateWritesForSpace(space);
      await commit();
      // A merge in the rewritten range is redone by the next sync cycle rather than pushed as a squash.
      if (hadMerge) ok = false;
    }
  }
  // After any rebuild: the purge must name exactly what is pushed.
  return { ok, pushStartedAt, outgoingShas: await outgoing(dir, remoteRef) };
}

/** After a successful push: what the pushed history proved clean is pruned, keeping every accepted hash a retained row needs. */
export async function afterPush(space: string, gate: PushGate | null): Promise<void> {
  if (!gate) return;
  await withTransaction(async (c) => {
    await c.query('DELETE FROM page_inflight_writes WHERE space_slug = $1 AND repaired_at IS NOT NULL AND repaired_at <= $2', [space, gate.pushStartedAt]);
    await c.query('DELETE FROM cluster_verified_commits WHERE space_slug = $1 AND commit_sha = ANY($2::text[])', [space, gate.outgoingShas]);
    await c.query(PRUNE_ACCEPTED_SQL, [space]);
  });
}

/** Tests only: the batch primitives, to replay orderings a real run produces only under failures. */
export const __internalForTests = { insertInflight, commitGenerations };
