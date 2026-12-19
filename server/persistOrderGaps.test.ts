/**
 * Gaps of the persist order (see persistOrder.test.ts) found in review of #79:
 * a room closing during a reset or a sync merge, a closing save the database
 * cannot take, a hung final save. Real PG and real files; database cuts are a
 * `query` spy that rejects matching statements, a file-step failure is a
 * read-only page directory.
 */
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import * as fs from 'node:fs/promises';
import * as path from 'node:path';
import { createRequire } from 'node:module';
import * as Y from 'yjs';
import { setUpTestSchema, deleteTestSpace } from './db/testSchema.js';
import * as db from './db/pool.js';
import * as storage from './storage.js';
import * as collab from './collab.js';
import * as gitSync from './gitSync.js';
import * as git from './git.js';
import * as tables from './tables/service.js';
import { isTableParseError, parseTableFile, serializeTableFile } from '../shared/tables/index.js';
import type { TableColumn, TableDoc } from '../shared/contracts.js';

const SNAPSHOT_STEP = /INSERT INTO ydoc_state/;
const MARKER_STEP = /SET file_body_sha256 = pending_file_sha256/;
const INDEX_AFTER_WRITE = /UPDATE pages_index SET\s+title/;
const realQuery = db.query;

let teardownSchema: () => Promise<void>;
let space: string;
beforeAll(async () => {
  teardownSchema = await setUpTestSchema();
  space = (await storage.createSpace(`Persist Order ${Date.now()}`, null)).slug;
});
afterAll(async () => {
  await deleteTestSpace(space);
  await teardownSchema();
});
// Writer timers are fake: a room's debounced save never fires behind a test's back.
beforeEach(() => {
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
  vi.spyOn(console, 'error').mockImplementation(() => undefined);
  vi.spyOn(console, 'warn').mockImplementation(() => undefined);
});
afterEach(() => {
  vi.clearAllTimers();
  vi.useRealTimers();
  vi.restoreAllMocks();
});

async function newPage(title: string, body: string): Promise<string> {
  const page = await storage.createPage({ space, parentPath: '', title, kind: 'doc' });
  await storage.writeDocBody(page.id, body);
  return page.id;
}

async function hashes(id: string): Promise<{ marker: string | null; pending: string | null }> {
  const row = await collab.loadSnapshotRow(id);
  return { marker: row?.fileBodySha256 ?? null, pending: row?.pendingFileSha256 ?? null };
}

async function backups(id: string): Promise<number> {
  return (await realQuery('SELECT 1 FROM page_text_backups WHERE page_id = $1', [id])).length;
}

/** Rejects matching statements; with `from`, every statement after the first match too. */
function cutDatabase(match: RegExp, opts: { from?: boolean } = {}): void {
  let cut = false;
  const rejects = (sql: string): boolean => {
    if (cut || match.test(sql)) {
      if (opts.from) cut = true;
      return true;
    }
    return false;
  };
  vi.spyOn(db, 'query').mockImplementation((async (sql: string, params?: unknown[]) => {
    if (rejects(sql)) throw new Error('database cut (test)');
    return realQuery(sql, params);
  }) as never);
  vi.spyOn(db, 'queryOne').mockImplementation((async (sql: string, params?: unknown[]) => {
    if (rejects(sql)) throw new Error('database cut (test)');
    return (await realQuery(sql, params))[0];
  }) as never);
}

/** Statements matching `match` do not answer until `release()`; the others go through. */
function hangDatabase(match: RegExp): { release: () => void } {
  let release!: () => void;
  const gate = new Promise<void>((resolve) => {
    release = resolve;
  });
  vi.spyOn(db, 'query').mockImplementation((async (sql: string, params?: unknown[]) => {
    if (match.test(sql)) await gate;
    return realQuery(sql, params);
  }) as never);
  vi.spyOn(db, 'queryOne').mockImplementation((async (sql: string, params?: unknown[]) => {
    if (match.test(sql)) await gate;
    return (await realQuery(sql, params))[0];
  }) as never);
  return { release };
}

function restoreDatabase(): void {
  for (const fn of [db.query, db.queryOne]) if (vi.isMockFunction(fn)) fn.mockRestore();
}

/** Runs `fn` while the page's file cannot be replaced (writes are temp file + rename, so the directory refuses). */
async function withFileStepFailing<T>(id: string, fn: () => Promise<T>): Promise<T> {
  const dir = path.dirname((await storage.requireEntry(id)).absPath);
  await fs.chmod(dir, 0o555);
  try {
    return await fn();
  } finally {
    await fs.chmod(dir, 0o755);
  }
}

/** A fresh room, as after a restart: the closed room's timers are gone. */
async function reopen(id: string): Promise<Y.Doc> {
  vi.clearAllTimers();
  const room = new Y.Doc();
  await collab.bindState(id, room);
  return room;
}

async function open(id: string): Promise<{ room: Y.Doc; type: (s: string) => void }> {
  const room = await reopen(id);
  const text = room.getText('content');
  return { room, type: (s) => text.insert(text.length, s) };
}
type Persistence = { writeState(id: string, doc: Y.Doc): Promise<void> };
const yws = createRequire(import.meta.url)('y-websocket/bin/utils') as {
  docs: Map<string, Y.Doc>;
  getPersistence: () => Persistence;
  WSSharedDoc: new (name: string) => Y.Doc & { conns: Map<unknown, unknown> };
};

/** What y-websocket's closeConn does for a room's last connection: start the final save, drop the room at once. */
function closeRoom(id: string): Promise<void> {
  const room = yws.docs.get(id)!;
  const saving = yws.getPersistence().writeState(id, room);
  yws.docs.delete(id);
  return saving;
}

async function liveRoom(id: string): Promise<Y.Doc> {
  await collab.ensureDocSeeded(id);
  return yws.docs.get(id)!;
}

const TABLE_COLUMNS: TableColumn[] = [
  { id: 'owner', name: 'Owner', type: 'text' },
  { id: 'goal', name: 'Goal', type: 'longtext' },
];

function tableFixture(id: string): TableDoc {
  return {
    meta: { id, version: 1, rowIds: 'column' },
    head: '# Plan\n\n',
    tail: '',
    columns: TABLE_COLUMNS.map((c) => ({ ...c })),
    views: [],
    rows: [
      { id: 'r0000001', values: { owner: 'sk', goal: 'Ship it' } },
      { id: 'r0000002', values: { owner: 'va', goal: 'Review it' } },
    ],
  };
}

async function newTable(title: string): Promise<string> {
  const page = await storage.createPage({ space, parentPath: '', title, kind: 'table', columns: TABLE_COLUMNS });
  await storage.writeTableDoc(page.id, tableFixture(page.id));
  return page.id;
}

async function tableFile(id: string): Promise<string> {
  return fs.readFile((await storage.requireEntry(id)).absPath, 'utf8');
}

function owners(room: Y.Doc): unknown[] {
  return collab.tableDocFromYDoc(room).rows.map((r) => r.values.owner);
}

function setOwner(room: Y.Doc, index: number, owner: string): void {
  room.transact(() => collab.tableRoots(room).rows.get(index).set('owner', owner));
}

describe('persist order gaps', () => {
  beforeAll(() => collab.initCollab());

  it('a room closing during a reset does not write its pre-reset text over the reset file', async () => {
    const id = await newPage('Repro Reset Close', '# R\n\nbase\n');
    const room = await liveRoom(id);
    room.getText('content').insert(room.getText('content').length, 'local text\n');
    await collab.flushDoc(id);
    const entry = await storage.requireEntry(id);
    const remote = (await fs.readFile(entry.absPath, 'utf8')).replace('local text\n', 'remote text\n');
    vi.spyOn(git, 'hasRemote').mockResolvedValue(true);
    vi.spyOn(git, 'aheadBehind').mockResolvedValue({ ahead: 0, behind: 0 });
    vi.spyOn(git, 'resetToRemote').mockImplementation((async () => {
      await fs.writeFile(entry.absPath, remote, 'utf8');
      await closeRoom(id); // last tab leaves while the reset runs
      return { backupRef: null, changed: [path.posix.join(storage.getRootPath(space), entry.relPath)] };
    }) as never);
    expect((await gitSync.resetSpaceToRemote(space)).status).toBe('clean');
    expect(await storage.readFreshDocBody(id)).toBe('# R\n\nbase\nremote text\n');
    // The next open takes the reset file as an outside edit; the closed room's text is kept in the backup.
    const reopened = await liveRoom(id);
    expect(reopened.getText('content').toString()).toBe('# R\n\nbase\nremote text\n');
    expect(await backups(id)).toBeGreaterThan(0);
    await closeRoom(id);
    expect(await storage.readFreshDocBody(id)).toBe('# R\n\nbase\nremote text\n');
  });

  it('a closing save that fails in the database and on disk keeps the typed text for a reopen in the same process', async () => {
    const id = await newPage('Both Fail', '# B\n\nbase\n');
    const room = await liveRoom(id);
    room.getText('content').insert(room.getText('content').length, 'last words\n');
    cutDatabase(SNAPSHOT_STEP);
    await withFileStepFailing(id, () => closeRoom(id));
    restoreDatabase();
    expect(await storage.readFreshDocBody(id)).toBe('# B\n\nbase\n');
    const reopened = await liveRoom(id);
    expect(reopened.getText('content').toString()).toBe('# B\n\nbase\nlast words\n');
    await closeRoom(id);
    expect(await storage.readFreshDocBody(id)).toBe('# B\n\nbase\nlast words\n');
  });

  it('a kept state loses to a file edited outside meanwhile, and its text goes to the backup', async () => {
    const id = await newPage('Kept Outside Edit', '# K\n\nbase\n');
    const room = await liveRoom(id);
    room.getText('content').insert(room.getText('content').length, 'last words\n');
    cutDatabase(SNAPSHOT_STEP);
    await withFileStepFailing(id, () => closeRoom(id));
    restoreDatabase();
    await fs.writeFile((await storage.requireEntry(id)).absPath, (await fs.readFile((await storage.requireEntry(id)).absPath, 'utf8')).replace('base', 'base edited outside'), 'utf8');
    const reopened = await liveRoom(id);
    expect(reopened.getText('content').toString()).toBe('# K\n\nbase edited outside\n');
    expect(await backups(id)).toBeGreaterThan(0);
    await closeRoom(id);
  });

  it('a whole-database outage at close keeps the room text, which a reopen in the same process resumes', async () => {
    const id = await newPage('Outage Close', '# E\n\nbase\n');
    const room = await liveRoom(id);
    room.getText('content').insert(room.getText('content').length, 'typed during outage\n');
    cutDatabase(/./, { from: true });
    await closeRoom(id);
    restoreDatabase();
    const reopened = await liveRoom(id);
    expect(reopened.getText('content').toString()).toBe('# E\n\nbase\ntyped during outage\n');
    await closeRoom(id);
    expect(await storage.readFreshDocBody(id)).toBe('# E\n\nbase\ntyped during outage\n');
  });

  it('a kept state is saved by the retry once the database is back, and nothing is left to retry', async () => {
    const id = await newPage('Outage Retry', '# E\n\nbase\n');
    const room = await liveRoom(id);
    room.getText('content').insert(room.getText('content').length, 'typed during outage\n');
    cutDatabase(/./, { from: true });
    await closeRoom(id);
    await collab.retryKeptStates(); // the database is still down: the state stays
    expect(collab.liveRoomIds()).not.toContain(id);
    restoreDatabase();
    // The file was written from the entry the room was opened with; only the snapshot is left to the retry.
    expect(await storage.readFreshDocBody(id)).toBe('# E\n\nbase\ntyped during outage\n');
    await collab.retryKeptStates();
    expect(await storage.readFreshDocBody(id)).toBe('# E\n\nbase\ntyped during outage\n');
    expect(collab.liveRoomIds()).not.toContain(id);
    const row = await collab.loadSnapshotRow(id);
    const stored = new Y.Doc();
    Y.applyUpdate(stored, row!.snapshot);
    expect(stored.getText('content').toString()).toBe('# E\n\nbase\ntyped during outage\n');
    expect(row!.fileBodySha256).toBe(collab.docHash('# E\n\nbase\ntyped during outage\n'));
    // Nothing is kept any more: a second retry changes nothing.
    await collab.retryKeptStates();
    expect(await storage.readFreshDocBody(id)).toBe('# E\n\nbase\ntyped during outage\n');
  });

  it('the retry runs on its own timer, with a growing pause, until the database is back', async () => {
    collab.setKeptRetryBaseMsForTests(10);
    try {
      const id = await newPage('Outage Timer', '# T\n\nbase\n');
      const room = await liveRoom(id);
      room.getText('content').insert(room.getText('content').length, 'typed\n');
      cutDatabase(/./, { from: true });
      await closeRoom(id);
      await vi.advanceTimersByTimeAsync(30); // a first round, still failing
      restoreDatabase();
      await vi.waitFor(async () => expect(await storage.readFreshDocBody(id)).toBe('# T\n\nbase\ntyped\n'), { timeout: 5000 });
    } finally {
      collab.setKeptRetryBaseMsForTests(5_000);
    }
  });

  it('a table whose closing save fails in the database and on disk keeps the typed cell for a reopen in the same process', async () => {
    const id = await newTable('Table Both Fail');
    const room = await liveRoom(id);
    setOwner(room, 0, 'last words');
    const before = await tableFile(id);
    cutDatabase(SNAPSHOT_STEP);
    await withFileStepFailing(id, () => closeRoom(id));
    restoreDatabase();
    expect(await tableFile(id)).toBe(before);
    const reopened = await liveRoom(id);
    expect(owners(reopened)).toEqual(['last words', 'va']);
    await closeRoom(id);
    expect(parseTableFile(await tableFile(id))).toMatchObject({ rows: [{ values: { owner: 'last words' } }, { values: { owner: 'va' } }] });
  });

  it('a table kept through a whole-database outage at close is saved by the retry', async () => {
    const id = await newTable('Table Outage');
    const room = await liveRoom(id);
    setOwner(room, 1, 'typed during outage');
    cutDatabase(/./, { from: true });
    await closeRoom(id);
    restoreDatabase();
    await collab.retryKeptStates();
    expect(parseTableFile(await tableFile(id))).toMatchObject({ rows: [{ values: { owner: 'sk' } }, { values: { owner: 'typed during outage' } }] });
  });

  describe('a final save that hangs', () => {
    beforeEach(() => collab.setClosingWaitMsForTests(1_000));
    afterEach(() => collab.setClosingWaitMsForTests(15_000));

    /** A page whose room is closing with its snapshot step stuck; `finish` lets the save through and waits for it. */
    async function hungClose(title: string): Promise<{ id: string; finish: () => Promise<void> }> {
      const id = await newPage(title, '# H\n\nbase\n');
      const room = await liveRoom(id);
      room.getText('content').insert(room.getText('content').length, 'typed\n');
      const hung = hangDatabase(SNAPSHOT_STEP);
      const closing = closeRoom(id);
      await vi.advanceTimersByTimeAsync(0);
      return {
        id,
        finish: async () => {
          hung.release();
          await closing;
          restoreDatabase();
        },
      };
    }

    it('a reopen stops waiting for it and resumes the room text it kept', async () => {
      const { id, finish } = await hungClose('Hung Reopen');
      const opening = liveRoom(id);
      await vi.advanceTimersByTimeAsync(1_500);
      const reopened = await opening;
      expect(reopened.getText('content').toString()).toBe('# H\n\nbase\ntyped\n');
      expect(console.warn).toHaveBeenCalledWith(expect.stringContaining(`the final save of page ${id} has not finished`));
      await finish();
      await closeRoom(id);
      expect(await storage.readFreshDocBody(id)).toBe('# H\n\nbase\ntyped\n');
    });

    it('a direct edit refuses with a retryable 503 instead of waiting for it', async () => {
      const { id, finish } = await hungClose('Hung Edit');
      const editing = collab.editDocBody(id, '# H\n\nreplaced\n').then(
        () => undefined,
        (err: unknown) => err,
      );
      await vi.advanceTimersByTimeAsync(1_500);
      expect(await editing).toMatchObject({ status: 503, code: 'page_saving' });
      await finish();
      // The late save no longer writes the file (the page went on without it); the kept state does, on retry.
      await collab.retryKeptStates();
      expect(await storage.readFreshDocBody(id)).toBe('# H\n\nbase\ntyped\n');
    });

    it('a git sync does not run on top of it: it reports an error and merges nothing', async () => {
      const { id, finish } = await hungClose('Hung Sync');
      let outcome: unknown = 'pending';
      void collab.settleRoomsForSync(space).then(
        () => (outcome = 'settled'),
        (err: unknown) => (outcome = err),
      );
      // The wait starts after a lookup in the database: let the fake clock run while it answers.
      await vi.waitFor(() => expect(outcome).not.toBe('pending'), { timeout: 4_000 });
      expect(String(outcome)).toContain(`the final save of page ${id} is still running`);
      await finish();
    });
  });

  it('a final save cut by its index update has the index redone when the page is opened again', async () => {
    const id = await newPage('Index Cut', '# Old Title\n\nbase\n');
    const room = await liveRoom(id);
    const t = room.getText('content');
    t.delete(0, '# Old Title'.length); t.insert(0, '# New Title');
    cutDatabase(INDEX_AFTER_WRITE);
    await closeRoom(id);
    restoreDatabase();
    expect(await storage.readFreshDocBody(id)).toBe('# New Title\n\nbase\n');
    await liveRoom(id);
    await closeRoom(id);
    expect((await storage.requireEntry(id)).title).toBe('New Title');
  });

  it('a table save cut by its index update has the index redone when the table is opened again', async () => {
    const id = await newTable('Table Index Cut');
    const room = await liveRoom(id);
    setOwner(room, 0, 'zanzibar');
    cutDatabase(INDEX_AFTER_WRITE);
    await closeRoom(id);
    restoreDatabase();
    const plainText = async (): Promise<string> => (await realQuery<{ plain_text: string }>('SELECT plain_text FROM pages_index WHERE id = $1', [id]))[0].plain_text;
    expect(await plainText()).not.toContain('zanzibar');
    await liveRoom(id);
    await closeRoom(id);
    expect(await plainText()).toContain('zanzibar');
  });

  it('a room closing during a git sync merge does not write its pre-merge text over the merge result', async () => {
    const id = await newPage('Sync Close', '# D\n\nbase\n');
    const room = await liveRoom(id);
    room.getText('content').insert(room.getText('content').length, 'local text\n');
    await collab.flushDoc(id);
    const entry = await storage.requireEntry(id);
    const merged = (await fs.readFile(entry.absPath, 'utf8')).replace('base\n', 'base from remote\n');
    const rel = path.posix.join(storage.getRootPath(space), entry.relPath);
    vi.spyOn(git, 'commitAll').mockResolvedValue(undefined as never);
    vi.spyOn(git, 'hasRemote').mockResolvedValue(true);
    vi.spyOn(git, 'fetch').mockResolvedValue(undefined as never);
    vi.spyOn(git, 'headSha').mockResolvedValue('abc' as never);
    vi.spyOn(git, 'mergeFetchedRemote').mockImplementation((async () => {
      await fs.writeFile(entry.absPath, merged, 'utf8');
      await closeRoom(id); // last tab leaves while the merge runs
      return { conflict: false };
    }) as never);
    vi.spyOn(git, 'filesChangedBetween').mockResolvedValue([rel] as never);
    vi.spyOn(git, 'showFileAt').mockResolvedValue(merged as never);
    vi.spyOn(git, 'listConflictedFiles').mockResolvedValue([] as never);
    vi.spyOn(git, 'readConflictLedger').mockResolvedValue([] as never);
    vi.spyOn(git, 'writeConflictLedger').mockResolvedValue(undefined as never);
    vi.spyOn(git, 'filesDifferingFromRemote').mockResolvedValue([] as never);
    vi.spyOn(git, 'push').mockResolvedValue(undefined as never);
    vi.spyOn(git, 'aheadBehind').mockResolvedValue({ ahead: 0, behind: 0 });
    const res = await gitSync.performSync(space);
    expect(res.lastError).toBeNull();
    expect(await storage.readFreshDocBody(id)).toBe('# D\n\nbase from remote\nlocal text\n');
    // The closed room's text is in the backup; the next open takes the merged file.
    const reopened = await liveRoom(id);
    expect(reopened.getText('content').toString()).toBe('# D\n\nbase from remote\nlocal text\n');
    await closeRoom(id);
    expect(await storage.readFreshDocBody(id)).toBe('# D\n\nbase from remote\nlocal text\n');
  });

  describe('a table whose file does not parse', () => {
    async function storedOwners(id: string): Promise<unknown[]> {
      const row = await collab.loadSnapshotRow(id);
      const stored = new Y.Doc();
      Y.applyUpdate(stored, row!.snapshot);
      return owners(stored);
    }

    it('stores the room state, without touching the hashes or the file', async () => {
      const id = await newTable('Table Broken Stored');
      const first = await liveRoom(id);
      setOwner(first, 0, 'saved');
      await collab.flushDoc(id);
      await closeRoom(id);
      const broken = `---\nfolio: table\nversion: 1\nid: ${id}\ncolumns: []\n---\n\n# Broken\n\nno markers here at all\n`;
      await fs.writeFile((await storage.requireEntry(id)).absPath, broken, 'utf8');
      const before = await hashes(id);

      const room = await liveRoom(id);
      setOwner(room, 0, 'typed');
      expect(await collab.persistDoc(id, room)).toBe(true);
      expect(await storedOwners(id)).toEqual(['typed', 'va']);
      expect(await tableFile(id)).toBe(broken);
      expect(await hashes(id)).toEqual(before);
      await closeRoom(id);
    });
  });

  it('a room y-websocket created whose open fails does not stay as an empty room of an open page', async () => {
    const id = await newPage('Open Fails', '# H\n\nbase\n');
    // What y-websocket's getYDoc does: the room is registered, then bound, and nobody looks at the result.
    const room = new yws.WSSharedDoc(id);
    const conn = { close: vi.fn() };
    room.conns.set(conn, new Set());
    yws.docs.set(id, room);
    cutDatabase(/SELECT snapshot/);
    await expect(collab.bindState(id, room)).rejects.toThrow('database cut');
    restoreDatabase();
    expect(yws.docs.has(id)).toBe(false);
    expect(collab.isDocLive(id)).toBe(false);
    expect(conn.close).toHaveBeenCalled();
    expect(room.conns.size).toBe(0);
    // The next open starts from the stored state, not from the failed room.
    const reopened = await liveRoom(id);
    expect(reopened.getText('content').toString()).toBe('# H\n\nbase\n');
    await closeRoom(id);
  });
});
