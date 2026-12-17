/**
 * deletePage / deleteSpace write the trash row before moving the files, undo
 * what they did on a failure, and every trash operation takes the space lock
 * once and re-reads its row under it: a purge or a restore never acts between
 * a deletion's insert and its rename, and nothing is ever left in the trash
 * without a row.
 *
 * Real fs + real PG + real Redis (the lock is a no-op without it), on a trash
 * root of its own next to data/repos.
 */
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import * as fs from 'node:fs/promises';
import * as path from 'node:path';
import { DatabaseError, type Pool, type PoolClient } from 'pg';
import { allowDelete, deleteTestSpace, setUpTestSchema } from '../db/testSchema.js';
import * as storage from '../storage.js';
import * as authStore from '../auth/store.js';
import * as pool from '../db/pool.js';
import { closeRedis, getRedis, isRedisReady } from '../db/redis.js';
import * as propsSidecar from '../propsSidecar.js';
import type { User } from '../../shared/contracts.js';
import { backfillTrashFromDisk } from './backfill.js';
import { emptyTrash, purgeTrashItem, restoreTrashItem, type TrashRow } from './service.js';
import { __setTrashRootForTests } from './paths.js';

vi.mock('node:fs/promises', async (importOriginal) => {
  const actual = await importOriginal<typeof import('node:fs/promises')>();
  const rename = vi.fn(actual.rename);
  const readFile = vi.fn(actual.readFile);
  // propsSidecar reads through the default export.
  return { ...actual, rename, readFile, default: { ...actual, rename, readFile } };
});
vi.mock('../db/pool.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../db/pool.js')>();
  return { ...actual, query: vi.fn(actual.query), queryOne: vi.fn(actual.queryOne), getPool: vi.fn(actual.getPool) };
});

const RUN = `trash-order-${Date.now().toString(36)}`;
const realFs = await vi.importActual<typeof import('node:fs/promises')>('node:fs/promises');
const realPool = await vi.importActual<typeof import('../db/pool.js')>('../db/pool.js');
const { query, queryOne } = realPool;

const exists = (p: string) =>
  realFs.lstat(p).then(
    () => true,
    () => false,
  );
const rowById = (id: string) => queryOne<TrashRow>('SELECT * FROM trash_items WHERE id = $1', [id]);
const rowsFor = (slug: string) => query<TrashRow>('SELECT * FROM trash_items WHERE space_slug = $1', [slug]);
const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));
const forced = (what: string) => Object.assign(new Error(`EIO: forced, ${what}`), { code: 'EIO' });
/** An error the PostgreSQL server reported (SQLSTATE 40P01): the statement rolled back. */
const serverError = (what: string) => Object.assign(new DatabaseError(`forced, ${what}`, 0, 'error'), { code: '40P01' });
/** What pg-protocol builds from a message it cannot parse: a DatabaseError with no SQLSTATE (the server may have committed). */
const codelessDbError = (what: string) => new DatabaseError(`forced, ${what}`, 0, 'error');
/** Errors the DELETE can surface after its commit landed: a client-side one and a server-reported one. */
const AFTER_COMMIT = [
  ['client', forced],
  ['server', serverError],
] as const;

/** Every statement the code under test sent (pool.query / pool.queryOne), to tell where a concurrent operation stands. */
const seen: Array<{ sql: string; params?: unknown[] }> = [];
const recordingQuery = (async (sql: string, params?: unknown[]) => {
  seen.push({ sql, params });
  return realPool.query(sql, params);
}) as typeof pool.query;
const recordingQueryOne = (async (sql: string, params?: unknown[]) => {
  seen.push({ sql, params });
  return realPool.queryOne(sql, params);
}) as typeof pool.queryOne;
/** What happened to each client taken with getPool().connect(): 'connect', then 'release', or 'destroy' (released with an error). */
const clientLog: string[] = [];
type ClientHook = (sql: string, params: unknown[] | undefined, real: PoolClient) => Promise<unknown[]>;
let clientHook: { match: (sql: string) => boolean; hook: ClientHook } | undefined;
let connectError: Error | undefined;
/** The real client behind the last connect(), to emit what pg emits when the server drops the connection. */
let lastClient: PoolClient | undefined;
const connectionDropped = () => Object.assign(new Error('terminating connection due to administrator command'), { code: '57P01' });

/** The real pool, with connect() failing on demand and its clients' query/release observed (or hooked). */
function trackingPool(): Pool {
  const real = realPool.getPool();
  const bound = (target: object, key: string | symbol) => {
    const v = Reflect.get(target, key);
    return typeof v === 'function' ? v.bind(target) : v;
  };
  const wrapClient = (c: PoolClient) =>
    new Proxy(c, {
      get(target, key) {
        if (key === 'query') {
          return (sql: string, params?: unknown[]) =>
            clientHook?.match(sql) ? clientHook.hook(sql, params, target).then((rows) => ({ rows, rowCount: rows.length })) : target.query(sql, params);
        }
        if (key === 'release') {
          return (err?: Error | boolean) => {
            clientLog.push(err ? 'destroy' : 'release');
            target.release(err);
          };
        }
        return bound(target, key);
      },
    });
  return new Proxy(real, {
    get(target, key) {
      if (key !== 'connect') return bound(target, key);
      return async () => {
        if (connectError) throw connectError;
        const c = await target.connect();
        lastClient = c;
        clientLog.push('connect');
        return wrapClient(c);
      };
    },
  });
}

/** The DELETE on deleteSpace's client runs `hook` (given the real client), its other statements run for real. */
function onClientQuery(match: (sql: string) => boolean, hook: ClientHook): void {
  clientHook = { match, hook };
}

function resetMocks(): void {
  vi.mocked(fs.rename).mockImplementation(realFs.rename);
  vi.mocked(fs.readFile).mockImplementation(realFs.readFile);
  vi.mocked(pool.query).mockImplementation(recordingQuery);
  vi.mocked(pool.queryOne).mockImplementation(recordingQueryOne);
  vi.mocked(pool.getPool).mockImplementation(trackingPool);
  clientHook = undefined;
  connectError = undefined;
  lastClient = undefined;
  seen.length = 0;
  clientLog.length = 0;
}

/** How many times the code read trash row `id` (requireVisibleRow before the lock, rereadRow under it). */
const rowReads = (id: string) => seen.filter((c) => c.sql === 'SELECT * FROM trash_items WHERE id = $1' && c.params?.[0] === id).length;

async function until(cond: () => boolean): Promise<void> {
  for (let i = 0; !cond(); i++) {
    if (i > 500) throw new Error('barrier never reached');
    await sleep(10);
  }
}

/** True while `p` is still unsettled. */
const unsettled = (p: Promise<unknown>) =>
  Promise.race([
    p.then(
      () => false,
      () => false,
    ),
    sleep(50).then(() => true),
  ]);

/** fs.rename runs `hook` when its source is `src`, real everywhere else. */
function onRenameFrom(src: string, hook: (from: string, to: string) => Promise<void>): void {
  vi.mocked(fs.rename).mockImplementation(async (from, to) => {
    if (String(from) === src) return hook(String(from), String(to));
    return realFs.rename(from, to);
  });
}

/** pool.query runs `hook` for the statements `match` picks, real everywhere else. */
function onQuery(match: (sql: string) => boolean, hook: (sql: string, params?: unknown[]) => Promise<unknown[]>): void {
  vi.mocked(pool.query).mockImplementation((async (sql: string, params?: unknown[]) => (match(sql) ? hook(sql, params) : recordingQuery(sql, params))) as typeof pool.query);
}

/** A rename from `src` waits until the returned release is called (then runs, or fails when `fail`); `reached` resolves once it is waiting (the row is inserted by then). */
function gateRenameFrom(src: string, fail = false): { reached: Promise<void>; release: () => void } {
  let release!: () => void;
  let reach!: () => void;
  const reached = new Promise<void>((resolve) => (reach = resolve));
  const open = new Promise<void>((resolve) => (release = resolve));
  onRenameFrom(src, async (from, to) => {
    reach();
    await open;
    if (fail) throw forced('gated rename');
    return realFs.rename(from, to);
  });
  return { reached, release };
}

/** Every file under `dir`, relative, sorted. */
async function listTree(dir: string): Promise<string[]> {
  const out = (await realFs.readdir(dir, { recursive: true }).catch(() => [])) as string[];
  return out.sort();
}

describe('trash write order and space locks', () => {
  let teardownSchema: () => Promise<void>;
  let admin: User;
  let root: string;
  const slugs = new Set<string>();

  async function makeSpace(name: string): Promise<string> {
    const info = await storage.createSpace(`${RUN} ${name}`, null);
    slugs.add(info.slug);
    return info.slug;
  }

  beforeAll(async () => {
    teardownSchema = await setUpTestSchema();
    await getRedis().ping();
    expect(isRedisReady()).toBe(true);
    admin = await authStore.createUser({ email: `${RUN}-admin@t.local`, name: 'Admin', passwordHash: 'x', isAdmin: true });
    await fs.mkdir(path.dirname(storage.REPOS_DIR), { recursive: true });
    root = await fs.mkdtemp(path.join(path.dirname(storage.REPOS_DIR), '.trash-test-'));
    __setTrashRootForTests(root);
  });

  beforeEach(resetMocks);
  afterEach(() => {
    const opened = clientLog.filter((e) => e === 'connect').length;
    const closed = clientLog.length - opened;
    resetMocks();
    // Every client deleteSpace takes goes back to the pool, or is destroyed.
    expect(closed).toBe(opened);
  });

  afterAll(async () => {
    for (const slug of slugs) {
      await deleteTestSpace(slug);
      for (const suffixed of [`${slug}-restored`]) await deleteTestSpace(suffixed);
    }
    await teardownSchema();
    await closeRedis();
    __setTrashRootForTests(null);
    await fs.rm(root, { recursive: true, force: true });
  });

  it('a space restore takes the lock once and finishes in under 5 s', async () => {
    const slug = await makeSpace('restore');
    await storage.deleteSpace(slug, admin.id);
    const row = (await rowsFor(slug)).find((r) => r.kind === 'space')!;
    const started = Date.now();
    await restoreTrashItem(admin, row.id, false);
    expect(Date.now() - started).toBeLessThan(5000);
    expect(await storage.spaceExists(slug)).toBe(true);
    expect(await rowById(row.id)).toBeUndefined();
  });

  describe('behind deletePage between its insert and its rename', () => {
    async function heldDelete(name: string) {
      const slug = await makeSpace(name);
      const page = await storage.createPage({ space: slug, parentPath: '', title: 'Held', kind: 'doc' });
      const src = path.join(storage.getSpaceDir(slug), page.path);
      const gate = gateRenameFrom(src);
      const deleting = storage.deletePage(page.id, admin.id, allowDelete);
      await gate.reached;
      const row = (await rowsFor(slug))[0]!;
      expect(row.page_id).toBe(page.id);
      return { slug, page, src, row, gate, deleting, trashed: path.join(root, row.trash_path) };
    }

    /**
     * The waiting operation has sent its pre-lock statement (`reached`), is still pending, has not re-read
     * the row under the lock (`readsBefore` unchanged), and the row and the files are untouched.
     */
    async function stillUntouched(h: Awaited<ReturnType<typeof heldDelete>>, op: Promise<unknown>, reached: () => boolean, readsBefore: number): Promise<void> {
      await until(reached);
      expect(await unsettled(op)).toBe(true);
      await sleep(300);
      expect(await unsettled(op)).toBe(true);
      expect(rowReads(h.row.id)).toBe(readsBefore);
      expect(await rowById(h.row.id)).toBeDefined();
      expect(await exists(h.src)).toBe(true);
    }
    const listedAll = () => seen.some((c) => c.sql === 'SELECT * FROM trash_items ORDER BY deleted_at');

    it('emptyTrash(space) waits, then purges row and files together', async () => {
      const h = await heldDelete('empty');
      const emptying = emptyTrash(admin, false, h.slug);
      await stillUntouched(h, emptying, listedAll, 0);
      h.gate.release();
      await h.deleting;
      expect(await emptying).toEqual({ removed: 1 });
      expect(await rowById(h.row.id)).toBeUndefined();
      expect(await exists(h.trashed)).toBe(false);
      expect(await listTree(root)).not.toContain(h.row.trash_path.split('/')[0]);
    });

    it('purgeTrashItem waits, then purges row and files together', async () => {
      const h = await heldDelete('purge');
      const purging = purgeTrashItem(admin, h.row.id, false);
      await stillUntouched(h, purging, () => rowReads(h.row.id) === 1, 1);
      h.gate.release();
      await h.deleting;
      await purging;
      expect(await rowById(h.row.id)).toBeUndefined();
      expect(await exists(h.trashed)).toBe(false);
    });

    it('a page restore waits, then brings the page back and drops the row', async () => {
      const h = await heldDelete('restore-page');
      const restoring = restoreTrashItem(admin, h.row.id, false);
      await stillUntouched(h, restoring, () => rowReads(h.row.id) === 1, 1);
      h.gate.release();
      await h.deleting;
      const restored = await restoring;
      expect(restored.restoredPath).toBe(h.page.path);
      expect(await exists(h.src)).toBe(true);
      expect(await exists(h.trashed)).toBe(false);
      expect(await rowById(h.row.id)).toBeUndefined();
    });

    it('a purge behind a deletePage whose move fails finds no row: 404, page intact', async () => {
      const slug = await makeSpace('purge-failed-delete');
      const page = await storage.createPage({ space: slug, parentPath: '', title: 'Kept', kind: 'doc' });
      const src = path.join(storage.getSpaceDir(slug), page.path);
      const bytes = await realFs.readFile(src);
      const gate = gateRenameFrom(src, true);
      const deleting = storage.deletePage(page.id, admin.id, allowDelete);
      await gate.reached;
      const [row] = await rowsFor(slug);
      const purging = purgeTrashItem(admin, row.id, false);
      await until(() => rowReads(row.id) === 1);
      expect(await unsettled(purging)).toBe(true);
      gate.release();
      await expect(deleting).rejects.toThrow(/forced, gated rename/);
      await expect(purging).rejects.toMatchObject({ status: 404 });
      expect(Buffer.compare(await realFs.readFile(src), bytes)).toBe(0);
      expect(await rowsFor(slug)).toEqual([]);
    });
  });

  it('a space restore behind deleteSpace between its insert and its rename waits, then restores the space', async () => {
    const slug = await makeSpace('restore-held-space');
    const repo = storage.getRepoDir(slug);
    const gate = gateRenameFrom(repo);
    const deleting = storage.deleteSpace(slug, admin.id);
    await gate.reached;
    const row = (await rowsFor(slug)).find((r) => r.kind === 'space')!;
    const restoring = restoreTrashItem(admin, row.id, false);
    await until(() => rowReads(row.id) === 1);
    expect(await unsettled(restoring)).toBe(true);
    await sleep(300);
    expect(await unsettled(restoring)).toBe(true);
    expect(rowReads(row.id)).toBe(1);
    expect(await rowById(row.id)).toBeDefined();
    expect(await exists(path.join(repo, '.git'))).toBe(true);
    gate.release();
    await deleting;
    expect(await restoring).toMatchObject({ space: slug, renamed: false });
    expect(await storage.spaceExists(slug)).toBe(true);
    expect(await exists(path.join(repo, '.git'))).toBe(true);
    expect(await rowById(row.id)).toBeUndefined();
  });

  it('a purge behind deleteSpace between its insert and its rename finds row and repo at the end', async () => {
    const slug = await makeSpace('purge-space');
    const repo = storage.getRepoDir(slug);
    const gate = gateRenameFrom(repo);
    const deleting = storage.deleteSpace(slug, admin.id);
    await gate.reached;
    const row = (await rowsFor(slug)).find((r) => r.kind === 'space')!;
    const purging = purgeTrashItem(admin, row.id, false);
    await until(() => rowReads(row.id) === 1);
    expect(await unsettled(purging)).toBe(true);
    await sleep(300);
    expect(await unsettled(purging)).toBe(true);
    expect(rowReads(row.id)).toBe(1);
    expect(await rowById(row.id)).toBeDefined();
    expect(await exists(path.join(repo, '.git'))).toBe(true);
    gate.release();
    await deleting;
    await purging;
    expect(await rowById(row.id)).toBeUndefined();
    expect(await exists(path.join(root, row.trash_path))).toBe(false);
    expect(await exists(repo)).toBe(false);
  });

  describe('deleteSpace undoes a failed step', () => {
    const isTrashInsert = (sql: string) => sql.includes('INSERT INTO trash_items');
    const isSpaceDelete = (sql: string) => sql.startsWith('DELETE FROM spaces WHERE slug');

    async function expectSpaceLive(slug: string): Promise<void> {
      expect(await storage.spaceExists(slug)).toBe(true);
      expect(await exists(path.join(storage.getRepoDir(slug), '.git'))).toBe(true);
      expect(await rowsFor(slug)).toEqual([]);
      expect(await listTree(root)).toEqual(trashBefore);
    }
    let trashBefore: string[] = [];

    it.each(['insert', 'rename', 'delete'] as const)('a failed %s leaves the space live, its repo in place, no trash row', async (step) => {
      const slug = await makeSpace(`fail-${step}`);
      trashBefore = await listTree(root);
      if (step === 'insert') onQuery(isTrashInsert, async () => Promise.reject(forced('insert')));
      if (step === 'rename') onRenameFrom(storage.getRepoDir(slug), async () => Promise.reject(forced('rename')));
      if (step === 'delete') onClientQuery(isSpaceDelete, async () => Promise.reject(serverError('delete spaces')));
      await expect(storage.deleteSpace(slug, admin.id)).rejects.toThrow(/forced/);
      await expectSpaceLive(slug);
      // A server-reported error leaves the connection healthy: back to the pool.
      if (step === 'delete') expect(clientLog).toEqual(['connect', 'release']);
    });

    it('a database out of reach before the move leaves the space live, no trash row, nothing in the trash', async () => {
      const slug = await makeSpace('connect-refused');
      trashBefore = await listTree(root);
      connectError = Object.assign(new Error('connect ECONNREFUSED 127.0.0.1:5432'), { code: 'ECONNREFUSED' });
      await expect(storage.deleteSpace(slug, admin.id)).rejects.toThrow(/ECONNREFUSED/);
      await expectSpaceLive(slug);
    });

    it('a connection dropped while the repo moves: no uncaught error, the move is undone, the client destroyed', async () => {
      const slug = await makeSpace('dropped-during-move');
      trashBefore = await listTree(root);
      const gate = gateRenameFrom(storage.getRepoDir(slug));
      const deleting = storage.deleteSpace(slug, admin.id);
      await gate.reached;
      // What pg does when the server drops the connection: emit 'error' on the client (throws if nobody listens).
      lastClient!.emit('error', connectionDropped());
      gate.release();
      await expect(deleting).rejects.toThrow(/terminating connection/);
      await expectSpaceLive(slug);
      expect(clientLog).toEqual(['connect', 'destroy']);
    });

    it('a connection dropped right after a DELETE that succeeded: the space is deleted, the client destroyed, not pooled', async () => {
      const slug = await makeSpace('dropped-after-delete');
      onClientQuery(isSpaceDelete, async (sql, params, real) => {
        const { rows } = await real.query(sql, params);
        real.emit('error', connectionDropped());
        return rows;
      });
      await storage.deleteSpace(slug, admin.id);
      expect(await storage.spaceExists(slug)).toBe(false);
      expect(await rowsFor(slug)).toHaveLength(1);
      expect(clientLog).toEqual(['connect', 'destroy']);
    });

    it('a connection dropped during the DELETE keeps the row and the moved repo, and destroys the client', async () => {
      const slug = await makeSpace('dropped-during-delete');
      onClientQuery(isSpaceDelete, async (_sql, _params, real) => {
        const err = connectionDropped();
        real.emit('error', err);
        throw err;
      });
      await expect(storage.deleteSpace(slug, admin.id)).rejects.toThrow(/terminating connection/);
      expect(await storage.spaceExists(slug)).toBe(true);
      const rows = await rowsFor(slug);
      expect(rows).toHaveLength(1);
      expect(await exists(path.join(root, rows[0].trash_path, '.git'))).toBe(true);
      expect(clientLog).toEqual(['connect', 'destroy']);
    });

    it('a failed DELETE FROM spaces whose rename back fails keeps the row', async () => {
      const slug = await makeSpace('fail-back');
      const repo = storage.getRepoDir(slug);
      onClientQuery(isSpaceDelete, async () => Promise.reject(serverError('delete spaces')));
      vi.mocked(fs.rename).mockImplementation(async (from, to) => {
        if (String(to) === repo) throw forced('rename back');
        return realFs.rename(from, to);
      });
      await expect(storage.deleteSpace(slug, admin.id)).rejects.toThrow(/forced, delete spaces/);
      const rows = await rowsFor(slug);
      expect(rows).toHaveLength(1);
      expect(await exists(path.join(root, rows[0].trash_path, '.git'))).toBe(true);
    });

    it.each([
      ['client', forced],
      ['codeless DatabaseError', codelessDbError],
    ] as const)('a DELETE FROM spaces failing without a server SQLSTATE (%s; the commit may still land) keeps the row and the moved repo', async (kind, error) => {
      const slug = await makeSpace(`no-sqlstate-${kind.split(' ')[0]}`);
      onClientQuery(isSpaceDelete, async () => Promise.reject(error('connection lost')));
      await expect(storage.deleteSpace(slug, admin.id)).rejects.toThrow(/forced, connection lost/);
      expect(clientLog).toEqual(['connect', 'destroy']);
      expect(await storage.spaceExists(slug)).toBe(true);
      const rows = await rowsFor(slug);
      expect(rows).toHaveLength(1);
      expect(await exists(path.join(root, rows[0].trash_path, '.git'))).toBe(true);
      expect(await exists(storage.getRepoDir(slug))).toBe(false);
    });

    it('a DELETE FROM spaces that touches no row keeps the row and the moved repo', async () => {
      const slug = await makeSpace('vanished');
      onClientQuery(isSpaceDelete, async (sql, params, real) => {
        await real.query(sql, params); // gone meanwhile
        return [];
      });
      await expect(storage.deleteSpace(slug, admin.id)).rejects.toMatchObject({ status: 404 });
      const rows = await rowsFor(slug);
      expect(rows).toHaveLength(1);
      expect(await exists(path.join(root, rows[0].trash_path, '.git'))).toBe(true);
      expect(await exists(storage.getRepoDir(slug))).toBe(false);
    });

    it.each(AFTER_COMMIT)('a DELETE FROM spaces that commits, then errors (%s), neither moves the repo back nor drops the row', async (kind, error) => {
      const slug = await makeSpace(`commit-then-error-${kind}`);
      onClientQuery(isSpaceDelete, async (sql, params, real) => {
        await real.query(sql, params);
        throw error('connection lost after commit');
      });
      await expect(storage.deleteSpace(slug, admin.id)).rejects.toMatchObject({ status: 404 });
      expect(await storage.spaceExists(slug)).toBe(false);
      const rows = await rowsFor(slug);
      expect(rows).toHaveLength(1);
      expect(await exists(path.join(root, rows[0].trash_path, '.git'))).toBe(true);
      expect(await exists(storage.getRepoDir(slug))).toBe(false);
    });

    it.each(AFTER_COMMIT)('a DELETE FROM spaces that commits, then errors (%s), with the check failing too keeps the row and the moved repo and rethrows', async (kind, error) => {
      const slug = await makeSpace(`commit-then-unknown-${kind}`);
      onClientQuery(isSpaceDelete, async (sql, params, real) => {
        await real.query(sql, params);
        throw error('connection lost after commit');
      });
      vi.mocked(pool.queryOne).mockImplementation((async (sql: string, params?: unknown[]) => {
        if (sql === 'SELECT 1 FROM spaces WHERE slug = $1') throw forced('check failed');
        return recordingQueryOne(sql, params);
      }) as typeof pool.queryOne);
      await expect(storage.deleteSpace(slug, admin.id)).rejects.toThrow(/forced, connection lost after commit/);
      const rows = await rowsFor(slug);
      expect(rows).toHaveLength(1);
      expect(await exists(path.join(root, rows[0].trash_path, '.git'))).toBe(true);
      expect(await exists(storage.getRepoDir(slug))).toBe(false);
    });
  });

  describe('deletePage records fail-closed', () => {
    it('a failed insert leaves the page and its sidecar byte for byte, nothing in the trash', async () => {
      const slug = await makeSpace('page-insert');
      const board = await storage.createPage({ space: slug, parentPath: '', title: 'Board', kind: 'board' });
      const spaceRoot = storage.getSpaceDir(slug);
      await propsSidecar.putSidecarText(spaceRoot, board.path, 'status: draft\n');
      const pageAbs = path.join(spaceRoot, board.path);
      const pageBytes = await realFs.readFile(pageAbs);
      const trashBefore = await listTree(root);
      onQuery(
        (sql) => sql.includes('INSERT INTO trash_items'),
        async () => Promise.reject(forced('insert')),
      );
      await expect(storage.deletePage(board.id, admin.id, allowDelete)).rejects.toThrow(/forced/);
      expect(Buffer.compare(await realFs.readFile(pageAbs), pageBytes)).toBe(0);
      expect(await propsSidecar.readSidecarText(spaceRoot, board.path)).toBe('status: draft\n');
      expect(await listTree(root)).toEqual(trashBefore);
      expect(await rowsFor(slug)).toEqual([]);
    });

    /** `notes/p.md` with its children directory `notes/p/` and a sidecar. */
    async function nestedPage(name: string) {
      const slug = await makeSpace(name);
      const page = await storage.createPage({ space: slug, parentPath: 'notes', title: 'P', kind: 'doc' });
      expect(page.path).toBe('notes/p.md');
      const spaceRoot = storage.getSpaceDir(slug);
      const childDir = path.join(spaceRoot, 'notes', 'p');
      await fs.mkdir(childDir, { recursive: true });
      await fs.writeFile(path.join(childDir, 'child.md'), '# Child\n', 'utf8');
      await propsSidecar.putSidecarText(spaceRoot, page.path, 'status: draft\n');
      await storage.scanSpace(slug);
      return { slug, page, spaceRoot, childDir };
    }

    it('a failed move of a nested page puts it back, drops the row, keeps its sidecar, leaves no empty directory, and the backfill adds nothing', async () => {
      const { slug, page, spaceRoot, childDir } = await nestedPage('page-move');
      const trashBefore = await listTree(root);
      // The children directory fails after the page itself moved: the page has to come back.
      onRenameFrom(childDir, async () => Promise.reject(forced('rename children')));
      await expect(storage.deletePage(page.id, admin.id, allowDelete)).rejects.toThrow(/forced/);
      expect(await exists(path.join(spaceRoot, 'notes', 'p.md'))).toBe(true);
      expect(await exists(path.join(childDir, 'child.md'))).toBe(true);
      expect(await propsSidecar.readSidecarText(spaceRoot, page.path)).toBe('status: draft\n');
      expect(await rowsFor(slug)).toEqual([]);
      expect(await listTree(root)).toEqual(trashBefore);
      vi.mocked(fs.rename).mockImplementation(realFs.rename);
      expect((await backfillTrashFromDisk(root)).recorded).toBe(0);
      expect(await rowsFor(slug)).toEqual([]);
    });

    it('a move back that fails too keeps the row, its trash path, and rethrows the original error', async () => {
      const { slug, page, spaceRoot, childDir } = await nestedPage('page-move-back');
      const pageAbs = path.join(spaceRoot, page.path);
      vi.mocked(fs.rename).mockImplementation(async (from, to) => {
        if (String(from) === childDir) throw forced('rename children');
        if (String(to) === pageAbs) throw forced('rename back');
        return realFs.rename(from, to);
      });
      await expect(storage.deletePage(page.id, admin.id, allowDelete)).rejects.toThrow(/forced, rename children/);
      const rows = await rowsFor(slug);
      expect(rows).toHaveLength(1);
      expect(await exists(path.join(root, rows[0].trash_path))).toBe(true);
    });

    it('a sidecar whose first read fails is never removed unsaved', async () => {
      const slug = await makeSpace('page-sidecar-read');
      const page = await storage.createPage({ space: slug, parentPath: '', title: 'S', kind: 'doc' });
      const spaceRoot = storage.getSpaceDir(slug);
      await propsSidecar.putSidecarText(spaceRoot, page.path, 'status: draft\n');
      let failed = 0;
      vi.mocked(fs.readFile).mockImplementation((async (p: Parameters<typeof realFs.readFile>[0], opts?: Parameters<typeof realFs.readFile>[1]) => {
        if (failed === 0 && String(p).endsWith(`${page.path}${propsSidecar.SIDECAR_SUFFIX}`)) {
          failed++;
          throw forced('read sidecar');
        }
        return realFs.readFile(p, opts);
      }) as typeof realFs.readFile);
      const trashId = await storage.deletePage(page.id, admin.id, allowDelete);
      expect(failed).toBe(1);
      const row = (await rowById(trashId))!;
      const saved = ((row.payload as { props?: Array<{ path: string }> } | null)?.props ?? []).map((p) => p.path);
      // Saved in the trash item, or still on disk: never neither.
      expect(saved).not.toContain(page.path);
      expect(await propsSidecar.readSidecarText(spaceRoot, page.path)).toBe('status: draft\n');
    });

    it('a crash between the insert and the move leaves a row the self-heal drops', async () => {
      const slug = await makeSpace('page-crash');
      const page = await storage.createPage({ space: slug, parentPath: '', title: 'Crash', kind: 'doc' });
      const src = path.join(storage.getSpaceDir(slug), page.path);
      // The process "dies" after the insert: the move never happens and nothing undoes the row.
      onRenameFrom(src, async () => Promise.reject(forced('crash')));
      onQuery(
        (sql) => sql.startsWith('DELETE FROM trash_items WHERE id'),
        async () => Promise.reject(forced('crash')),
      );
      await expect(storage.deletePage(page.id, admin.id, allowDelete)).rejects.toThrow(/forced/);
      resetMocks();
      const [row] = await rowsFor(slug);
      expect(row).toBeDefined();
      expect(await exists(src)).toBe(true);
      await expect(restoreTrashItem(admin, row.id, false)).rejects.toMatchObject({ status: 404 });
      expect(await rowById(row.id)).toBeUndefined();
      expect(await exists(src)).toBe(true);
    });
  });
});
