/**
 * The owner's review of #79 (REVIEW-2026-12-18.md, items 1 to 4), each as described there. Real PG and real
 * files; database cuts are a `query` spy.
 */
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import * as fs from 'node:fs/promises';
import * as path from 'node:path';
import { createRequire } from 'node:module';
import * as Y from 'yjs';
import { setUpTestSchema, deleteTestSpace, allowDelete } from './db/testSchema.js';
import * as db from './db/pool.js';
import * as storage from './storage.js';
import * as collab from './collab.js';
import * as gitSync from './gitSync.js';
import * as git from './git.js';
import * as tables from './tables/service.js';
import * as proposals from './proposals.js';
import * as cluster from './cluster/index.js';
import * as pendingSnapshots from './pendingSnapshots.js';
import { pendingSnapshotPath, readPendingSnapshot, removePendingSnapshot, writePendingSnapshot } from './pendingSnapshots.js';
import { guestArrives } from './guestLinks.js';
import { HttpError, httpErrorReply } from './errors.js';
import { decodeScenePayload, extractScenePayload, renderSceneSvg, type ExcalidrawElement, type ExcalidrawScene } from './confluenceWhiteboard.js';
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
/** The copy of Yjs the server's rooms are made of; a browser tab has its own (`Y`). */
const YCjs = createRequire(import.meta.url)('yjs') as typeof Y;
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


/** Only the first statement matching `match` waits for release(); later ones go through. */
function hangFirst(match: RegExp): { release: () => void; reached: () => boolean } {
  let release!: () => void;
  const gate = new Promise<void>((resolve) => {
    release = resolve;
  });
  let used = false;
  vi.spyOn(db, 'query').mockImplementation((async (sql: string, params?: unknown[]) => {
    if (!used && match.test(sql)) {
      used = true;
      await gate;
    }
    return realQuery(sql, params);
  }) as never);
  return { release, reached: () => used };
}

describe('persist order, the owner review', () => {
  beforeAll(() => collab.initCollab());
  beforeEach(() => collab.setClosingWaitMsForTests(1_000));
  afterEach(() => collab.setClosingWaitMsForTests(15_000));

  /** The git calls of a sync with a remote, mocked; `merge` runs where the merge would rewrite the file. */
  function mockSync(id: string, merged: string, hooks: { fetch?: () => Promise<void>; merge: () => Promise<void> }, rel: string): void {
    vi.spyOn(git, 'commitAll').mockResolvedValue(undefined as never);
    vi.spyOn(git, 'hasRemote').mockResolvedValue(true);
    vi.spyOn(git, 'fetch').mockImplementation((async () => hooks.fetch?.()) as never);
    vi.spyOn(git, 'headSha').mockResolvedValue('abc' as never);
    vi.spyOn(git, 'mergeFetchedRemote').mockImplementation((async () => {
      await hooks.merge();
      return { conflict: false };
    }) as never);
    vi.spyOn(git, 'filesChangedBetween').mockResolvedValue([rel] as never);
    vi.spyOn(git, 'showFileAt').mockResolvedValue(merged as never);
    // As git would answer: the file in the working tree is the committed merge result when it holds exactly `merged`.
    vi.spyOn(git, 'fileMatchesCommit').mockImplementation((async (dir: string, _rev: string, relPath: string) => {
      return (await fs.readFile(path.join(dir, relPath), 'utf8').catch(() => undefined)) === merged;
    }) as never);
    vi.spyOn(git, 'listConflictedFiles').mockResolvedValue([] as never);
    vi.spyOn(git, 'readConflictLedger').mockResolvedValue([] as never);
    vi.spyOn(git, 'writeConflictLedger').mockResolvedValue(undefined as never);
    vi.spyOn(git, 'filesDifferingFromRemote').mockResolvedValue([] as never);
    vi.spyOn(git, 'push').mockResolvedValue(undefined as never);
    vi.spyOn(git, 'aheadBehind').mockResolvedValue({ ahead: 0, behind: 0 });
    void id;
  }

  it('1: a late write of a timed-out close does not take the text back from a later session', async () => {
    const id = await newPage('Owner One', '# O\n\nbase\n');
    const r1 = await liveRoom(id);
    r1.getText('content').insert(r1.getText('content').length, 'line one\n');
    const hung = hangFirst(SNAPSHOT_STEP);
    const closing = closeRoom(id);
    await vi.waitFor(() => expect(hung.reached()).toBe(true));
    const opening = liveRoom(id);
    await vi.advanceTimersByTimeAsync(1_500);
    const r2 = await opening;
    r2.getText('content').insert(r2.getText('content').length, 'line two\n');
    await closeRoom(id);
    const both = '# O\n\nbase\nline one\nline two\n';
    expect(await storage.readFreshDocBody(id)).toBe(both);
    hung.release();
    await closing;
    restoreDatabase();
    // The row holds the second session's state and its hash, not the late write's.
    const row = await collab.loadSnapshotRow(id);
    const stored = new Y.Doc();
    Y.applyUpdate(stored, row!.snapshot);
    expect(stored.getText('content').toString()).toBe(both);
    expect(await hashes(id)).toEqual({ marker: collab.docHash(both), pending: null });
    const r3 = await liveRoom(id);
    expect(r3.getText('content').toString()).toBe(both);
    await closeRoom(id);
    expect(await storage.readFreshDocBody(id)).toBe(both);
  });

  /** Rejects only the `nth` (1-based) statement matching `match`. */
  function cutNth(match: RegExp, nth: number): void {
    let seen = 0;
    const rejects = (sql: string): boolean => match.test(sql) && ++seen === nth;
    vi.spyOn(db, 'query').mockImplementation((async (sql: string, params?: unknown[]) => {
      if (rejects(sql)) throw new Error('database cut (test)');
      return realQuery(sql, params);
    }) as never);
    vi.spyOn(db, 'queryOne').mockImplementation((async (sql: string, params?: unknown[]) => {
      if (rejects(sql)) throw new Error('database cut (test)');
      return (await realQuery(sql, params))[0];
    }) as never);
  }

  describe('2: a table whose final save fails while it is being prepared', () => {
    async function closeWithSecondLookupFailing(title: string): Promise<string> {
      const id = await newTable(title);
      const room = await liveRoom(id);
      setOwner(room, 0, 'changed');
      cutNth(/FROM pages_index/, 2);
      await closeRoom(id);
      restoreDatabase();
      return id;
    }

    it('the cell is saved by the retry once the database is back', async () => {
      const id = await closeWithSecondLookupFailing('Owner Two Retry');
      await collab.retryKeptStates();
      expect(parseTableFile(await tableFile(id))).toMatchObject({ rows: [{ values: { owner: 'changed' } }, { values: { owner: 'va' } }] });
      const saved = new Y.Doc();
      Y.applyUpdate(saved, (await collab.loadSnapshotRow(id))!.snapshot);
      expect(owners(saved)).toEqual(['changed', 'va']);
      expect(await hashes(id)).toEqual({ marker: collab.tableHash(await tableFile(id)), pending: null });
    });

    it('the cell is there when the table is opened again', async () => {
      const id = await closeWithSecondLookupFailing('Owner Two Reopen');
      const reopened = await liveRoom(id);
      expect(owners(reopened)).toEqual(['changed', 'va']);
      await closeRoom(id);
      expect(parseTableFile(await tableFile(id))).toMatchObject({ rows: [{ values: { owner: 'changed' } }, { values: { owner: 'va' } }] });
    });
  });

  it('renaming a closed table keeps the newer row stored when its file write failed', async () => {
    const id = await newTable('Table rename after failed save');
    const room = await liveRoom(id);
    setOwner(room, 1, 'kept on close');
    await withFileStepFailing(id, () => closeRoom(id));
    if (!(await collab.applyH1Rename(id, 'New title'))) await storage.renameTableFile(id, 'New title');
    const reopened = await liveRoom(id);
    try {
      expect(owners(reopened)).toEqual(['sk', 'kept on close']);
      expect(collab.tableRoots(reopened).head.toString()).toContain('New title');
    } finally {
      await closeRoom(id);
    }
  });

  it('renaming a closed document keeps the newer text stored when its file write failed', async () => {
    const id = await newPage('Document rename after failed save', '# Previous\n\nBody.\n');
    const room = await liveRoom(id);
    const text = room.getText('content');
    text.insert(text.length, 'kept on close\n');
    await withFileStepFailing(id, () => closeRoom(id));
    if (!(await collab.applyH1Rename(id, 'New heading'))) await storage.renameDocDirect(id, 'New heading');
    const reopened = await liveRoom(id);
    try {
      expect(reopened.getText('content').toString()).toBe('# New heading\n\nBody.\nkept on close\n');
    } finally {
      await closeRoom(id);
    }
  });

  it('renaming a closed document keeps an external edit made after the last snapshot', async () => {
    const id = await newPage('Document rename after pull', '# Previous\n\nBody.\n');
    await liveRoom(id);
    await closeRoom(id);
    expect(await collab.loadSnapshotRow(id)).toBeDefined();
    const { absPath } = await storage.requireEntry(id);
    await fs.writeFile(absPath, (await fs.readFile(absPath, 'utf8')).replace('Body.', 'Updated in Git.'));
    expect(await collab.applyH1Rename(id, 'New heading')).toBe(true);
    expect(await storage.readFreshDocBody(id)).toBe('# New heading\n\nUpdated in Git.\n');
    expect(yws.docs.has(id)).toBe(false);
  });

  it('never falls back to the file when the snapshot check fails during rename', async () => {
    const id = await newPage('Rename database failure', '# Original\n');
    cutDatabase(/FROM ydoc_state/);
    try {
      await expect(collab.applyH1Rename(id, 'New heading')).rejects.toMatchObject({ status: 503, code: 'page_saving' });
    } finally {
      restoreDatabase();
    }
    expect(await storage.readFreshDocBody(id)).toBe('# Original\n');
  });

  it('3: a row changed through the table service after a close whose file write failed keeps the earlier change of the user', async () => {
    const id = await newTable('Owner Three');
    const room = await liveRoom(id);
    setOwner(room, 1, 'users change');
    await withFileStepFailing(id, () => closeRoom(id)); // the snapshot is stored, the file write fails
    await tables.updateRowCells(id, 'r0000001', { owner: 'via api' });
    const reopened = await liveRoom(id);
    expect(owners(reopened)).toEqual(['via api', 'users change']);
    await closeRoom(id);
    expect(parseTableFile(await tableFile(id))).toMatchObject({ rows: [{ values: { owner: 'via api' } }, { values: { owner: 'users change' } }] });
  });

  it('3b: a direct change of a closed table whose newer state cannot be recovered now is a retryable 503, and changes nothing', async () => {
    const id = await newTable('Owner Three Outage');
    const room = await liveRoom(id);
    setOwner(room, 1, 'users change');
    await withFileStepFailing(id, () => closeRoom(id)); // the snapshot is stored, the file write fails
    const before = await tableFile(id);
    cutDatabase(/SELECT snapshot/);
    await expect(tables.updateRowCells(id, 'r0000001', { owner: 'via api' })).rejects.toMatchObject({ status: 503, code: 'page_saving' });
    restoreDatabase();
    expect(await tableFile(id)).toBe(before);
    await tables.updateRowCells(id, 'r0000001', { owner: 'via api' });
    expect(owners(await liveRoom(id))).toEqual(['via api', 'users change']);
    await closeRoom(id);
  });

  describe('4: a table closed during a git sync', () => {
    async function tableSync(title: string, remote: (merged: TableDoc) => void, local: (room: Y.Doc) => void): Promise<{ id: string; merged: TableDoc }> {
      const id = await newTable(title);
      const room = await liveRoom(id);
      await collab.flushDoc(id);
      const entry = await storage.requireEntry(id);
      const rel = path.posix.join(storage.getRootPath(space), entry.relPath);
      const merged = parseTableFile(await tableFile(id)) as TableDoc;
      remote(merged);
      const mergedText = serializeTableFile(merged);
      mockSync(id, mergedText, { merge: async () => {
        await fs.writeFile(entry.absPath, mergedText, 'utf8');
        local(room);
        const saving = yws.getPersistence().writeState(id, room).then(() => room.destroy());
        yws.docs.delete(id);
        await saving;
      } }, rel);
      expect((await gitSync.performSync(space)).lastError).toBeNull();
      return { id, merged };
    }

    it('changes of different rows, local and remote, both survive', async () => {
      const { id } = await tableSync('Owner Four', (m) => { m.rows[0].values.owner = 'remote one'; }, (room) => setOwner(room, 1, 'local two'));
      expect(parseTableFile(await tableFile(id))).toMatchObject({ rows: [{ values: { owner: 'remote one' } }, { values: { owner: 'local two' } }] });
      const reopened = await liveRoom(id);
      expect(owners(reopened)).toEqual(['remote one', 'local two']);
      await closeRoom(id);
    });

    it('a change of the same cell keeps the local value in a backup', async () => {
      const { id } = await tableSync('Owner Four Conflict', (m) => { m.rows[0].values.owner = 'remote one'; }, (room) => setOwner(room, 0, 'local one'));
      const saved = await realQuery<{ body: string }>('SELECT body FROM page_text_backups WHERE page_id = $1', [id]);
      expect(saved.map((b) => b.body).join('\n')).toContain('local one');
    });
  });

  it('4c: only a cell changed on both sides, to different values, is a conflict', () => {
    const base = tableFixture('t');
    const edit = (f: (d: TableDoc) => void): TableDoc => {
      const d = structuredClone(base);
      f(d);
      return d;
    };
    const room = edit((d) => { d.rows[1].values.owner = 'local'; });
    expect(collab.tableCellConflict(base, room, edit((d) => { d.rows[0].values.owner = 'remote'; }))).toBe(false);
    expect(collab.tableCellConflict(base, room, edit((d) => { d.rows[1].values.owner = 'remote'; }))).toBe(true);
    expect(collab.tableCellConflict(base, room, edit((d) => { d.rows[1].values.owner = 'local'; }))).toBe(false);
    expect(collab.tableCellConflict(base, room, base)).toBe(false);
  });

  describe('round 4', () => {
    it('R: a page closed during a reset and reopened before the pause ends shows the reset text', async () => {
      const id = await newPage('R Reset Reopen', '# R\n\nbase\n');
      const room = await liveRoom(id);
      room.getText('content').insert(room.getText('content').length, 'local text\n');
      await collab.flushDoc(id);
      const entry = await storage.requireEntry(id);
      const remote = (await fs.readFile(entry.absPath, 'utf8')).replace('local text\n', 'remote text\n');
      vi.spyOn(git, 'hasRemote').mockResolvedValue(true);
      vi.spyOn(git, 'aheadBehind').mockResolvedValue({ ahead: 0, behind: 0 });
      vi.spyOn(git, 'resetToRemote').mockImplementation((async () => {
        await fs.writeFile(entry.absPath, remote, 'utf8');
        const saving = yws.getPersistence().writeState(id, room).then(() => room.destroy());
        yws.docs.delete(id);
        await saving;
        return { backupRef: null, changed: [path.posix.join(storage.getRootPath(space), entry.relPath)] };
      }) as never);
      const realScan = storage.scanMergedSpace;
      let r2: Y.Doc | undefined;
      vi.spyOn(storage, 'scanMergedSpace').mockImplementation((async (...args: unknown[]) => {
        if (!r2) r2 = await liveRoom(id); // the tab reloads while the reset rescans
        return (realScan as (...a: unknown[]) => Promise<unknown>)(...args);
      }) as never);
      expect((await gitSync.resetSpaceToRemote(space)).status).toBe('clean');
      await vi.advanceTimersByTimeAsync(2_000);
      await collab.flushDoc(id);
      expect(r2!.getText('content').toString()).toBe('# R\n\nbase\nremote text\n');
      expect(await storage.readFreshDocBody(id)).toBe('# R\n\nbase\nremote text\n');
      await closeRoom(id);
    });

    it('Z: a room that closes during the first pass, just before its turn, still gets the merge before it is saved', async () => {
      const id = await newPage('Z Pass Race', '# M\n\nbase\n');
      const room = await liveRoom(id);
      room.getText('content').insert(room.getText('content').length, 'local\n');
      await collab.flushDoc(id);
      const entry = await storage.requireEntry(id);
      const rel = path.posix.join(storage.getRootPath(space), entry.relPath);
      const merged = (await fs.readFile(entry.absPath, 'utf8')).replace('base\n', 'base from remote\n');
      let saving: Promise<void> | undefined;
      mockSync(id, merged, { merge: async () => { await fs.writeFile(entry.absPath, merged, 'utf8'); } }, rel);
      vi.spyOn(git, 'showFileAt').mockImplementation((async () => {
        if (!saving) {
          room.getText('content').insert(room.getText('content').length, 'typed\n');
          saving = yws.getPersistence().writeState(id, room).then(() => room.destroy());
          yws.docs.delete(id);
        }
        return merged;
      }) as never);
      expect((await gitSync.performSync(space)).lastError).toBeNull();
      await saving;
      expect(await storage.readFreshDocBody(id)).toBe('# M\n\nbase from remote\nlocal\ntyped\n');
    });

    it('a direct edit of a page that closed during a merge is refused with a 503 instead of being written over by its save', async () => {
      const id = await newPage('Edit During Merge', '# M\n\nbase\n');
      const room = await liveRoom(id);
      await collab.flushDoc(id);
      const entry = await storage.requireEntry(id);
      const rel = path.posix.join(storage.getRootPath(space), entry.relPath);
      let edit: unknown;
      mockSync(id, '# M\n\nbase\n', { merge: async () => {
        room.getText('content').insert(room.getText('content').length, 'typed\n');
        const saving = yws.getPersistence().writeState(id, room).then(() => room.destroy());
        yws.docs.delete(id);
        await saving;
        edit = await collab.editDocBody(id, '# M\n\nrest edit\n').then(() => 'accepted', (err: unknown) => err);
      } }, rel);
      expect((await gitSync.performSync(space)).lastError).toBeNull();
      expect(edit).toMatchObject({ status: 503, code: 'page_saving' });
      expect(await storage.readFreshDocBody(id)).toBe('# M\n\nbase\ntyped\n');
    });
  });

  it('a rename with no save after it: the last save with the database down writes the file at the new path', async () => {
    const id = await newPage('Rename No Save', '# Old\n\nbase\n');
    const room = await liveRoom(id);
    const before = (await storage.requireEntry(id)).absPath;
    await collab.renamePageSlug(id, 'renamed-without-save', gitSync.authorFor(space));
    const after = (await storage.requireEntry(id)).absPath;
    expect(after).not.toBe(before);
    room.getText('content').insert(room.getText('content').length, 'typed after the rename\n');
    cutDatabase(/./, { from: true });
    await closeRoom(id);
    restoreDatabase();
    expect(await fs.readFile(after, 'utf8')).toContain('typed after the rename');
  });

  describe('the last save of a table or a whiteboard with the database down', () => {
    function element(id: string, x: number): ExcalidrawElement {
      return {
        id, type: 'rectangle', x, y: 0, width: 100, height: 80, angle: 0, strokeColor: '#1e1e1e', backgroundColor: 'transparent',
        fillStyle: 'solid', strokeWidth: 1, strokeStyle: 'solid', roughness: 0, opacity: 100, groupIds: [], frameId: null, index: 'a0',
        roundness: null, seed: 1, version: 1, versionNonce: 1, isDeleted: false, boundElements: null, updated: 1, link: null, locked: false,
      } as ExcalidrawElement;
    }
    const drawn = (room: Y.Doc): string[] => [...collab.boardRoots(room).elements.keys()].sort();
    const fileText = (abs: string): Promise<string> => fs.readFile(abs, 'utf8');

    /** What the two kinds have in common: a page, one edit of it, and what its file, room and index say of that edit. */
    const kinds = {
      table: {
        create: newTable,
        edit: (room: Y.Doc) => setOwner(room, 0, 'typed in the outage'),
        inFile: (text: string) => (parseTableFile(text) as TableDoc).rows.map((r) => r.values.owner),
        inRoom: owners,
        before: ['sk', 'va'],
        after: ['typed in the outage', 'va'],
      },
      board: {
        create: async (title: string) => {
          const page = await storage.createPage({ space, parentPath: '', title, kind: 'board' });
          const scene: ExcalidrawScene = { type: 'excalidraw', version: 2, source: 'test', elements: [element('a', 0)], appState: { viewBackgroundColor: '#ffffff' }, files: {} };
          await storage.writeBoardSvg(page.id, renderSceneSvg(scene), true);
          return page.id;
        },
        edit: (room: Y.Doc) => room.transact(() => collab.boardRoots(room).elements.set('b', { ...element('b', 200), index: 'a1' })),
        inFile: (text: string) => decodeScenePayload(extractScenePayload(text)!).elements.map((e) => e.id).sort(),
        inRoom: drawn,
        before: ['a'],
        after: ['a', 'b'],
      },
    };
    const both = Object.entries(kinds).map(([kind, k]) => ({ kind, ...k }));
    const documents = {
      kind: 'doc',
      create: (title: string) => newPage(title, '# Before\n\nbase\n'),
      edit: (room: Y.Doc) => room.getText('content').insert(room.getText('content').length, 'typed in the outage\n'),
    };
    const absOf = async (id: string): Promise<string> => (await storage.requireEntry(id)).absPath;
    /** The index row says what the last save of the file set: a table's text, a board's date. */
    async function indexedSince(id: string, kind: string, before: Date): Promise<boolean> {
      const [row] = await realQuery<{ plain_text: string | null; updated_at: Date }>('SELECT plain_text, updated_at FROM pages_index WHERE id = $1', [id]);
      return new Date(row.updated_at) > before && (kind === 'board' || row.plain_text!.includes('typed in the outage'));
    }
    async function indexedAt(id: string): Promise<Date> {
      return new Date((await realQuery<{ updated_at: Date }>('SELECT updated_at FROM pages_index WHERE id = $1', [id]))[0].updated_at);
    }
    afterEach(() => collab.setShuttingDownForTests(false));

    it.each(both)('$kind: a closing room writes its file, and the retry stores the state once the database is back', async ({ kind, create, edit, inFile, inRoom, after }) => {
      const id = await create(`Outage Close ${kind}`);
      const abs = await absOf(id);
      const room = await liveRoom(id);
      const indexed = await indexedAt(id);
      const activity = vi.spyOn(gitSync, 'noteActivity');
      edit(room);
      cutDatabase(/./, { from: true });
      await closeRoom(id);
      expect(inFile(await fileText(abs))).toEqual(after); // still down
      expect(activity).toHaveBeenCalledWith(space);
      restoreDatabase();

      await collab.retryKeptStates();
      const stored = new Y.Doc();
      Y.applyUpdate(stored, (await collab.loadSnapshotRow(id))!.snapshot);
      expect(inRoom(stored)).toEqual(after);
      expect(await indexedSince(id, kind, indexed)).toBe(true);
      const opened = vi.spyOn(storage, 'getEntry');
      await collab.retryKeptStates(); // nothing is kept any more
      expect(opened).not.toHaveBeenCalled();
      expect(inRoom(await liveRoom(id))).toEqual(after);
      await closeRoom(id);
      expect(inFile(await fileText(abs))).toEqual(after);
    });

    it.each(both)('$kind: the shutdown flush writes the file, and the next process opens it', async ({ kind, create, edit, inFile, inRoom, after }) => {
      const id = await create(`Outage Shutdown ${kind}`);
      const abs = await absOf(id);
      edit(await liveRoom(id));
      cutDatabase(/./, { from: true });
      await collab.flushAll({ shutdown: true });
      expect(inFile(await fileText(abs))).toEqual(after);
      collab.clearRoomsAfterFlush(); // the process ends: what it kept in memory is gone
      restoreDatabase();
      expect(inRoom(await liveRoom(id))).toEqual(after);
      await closeRoom(id);
      expect(inFile(await fileText(abs))).toEqual(after);
    });

    it.each(both)('$kind: an open room writes no file while the database is down', async ({ kind, create, edit, inFile, before, after }) => {
      const id = await create(`Outage Open ${kind}`);
      const abs = await absOf(id);
      edit(await liveRoom(id));
      cutDatabase(/./, { from: true });
      await collab.flushDoc(id);
      expect(inFile(await fileText(abs))).toEqual(before);
      restoreDatabase();
      await closeRoom(id);
      expect(inFile(await fileText(abs))).toEqual(after);
    });

    it.each(both)('$kind: only the snapshot step fails: the file is written and noted for the next commit', async ({ kind, create, edit, inFile, inRoom, after }) => {
      const id = await create(`Outage Snapshot ${kind}`);
      const abs = await absOf(id);
      const room = await liveRoom(id);
      const activity = vi.spyOn(gitSync, 'noteActivity');
      edit(room);
      cutDatabase(SNAPSHOT_STEP);
      await closeRoom(id);
      restoreDatabase();
      expect(inFile(await fileText(abs))).toEqual(after);
      expect(activity).toHaveBeenCalledWith(space);
      expect(inRoom(await liveRoom(id))).toEqual(after);
      await closeRoom(id);
    });

    it.each(both)('$kind: after a rename with no save, the file is written at the new path', async ({ kind, create, edit, inFile, after }) => {
      const id = await create(`Outage Rename ${kind}`);
      const room = await liveRoom(id);
      const old = await absOf(id);
      await collab.renamePageSlug(id, `outage-renamed-${kind}`, gitSync.authorFor(space));
      const abs = await absOf(id);
      expect(abs).not.toBe(old);
      edit(room);
      cutDatabase(/./, { from: true });
      await closeRoom(id);
      restoreDatabase();
      expect(inFile(await fileText(abs))).toEqual(after);
      await expect(fs.access(old)).rejects.toMatchObject({ code: 'ENOENT' });
    });

    it.each(both)('$kind: an order and icon set while the room was open stay in the file', async ({ kind, create, edit, inFile, after }) => {
      const id = await create(`Outage Order ${kind}`);
      const abs = await absOf(id);
      const room = await liveRoom(id);
      await storage.setPageDecoration(await storage.requireEntry(id), kind as 'table' | 'board', { order: 4200, icon: '🧭' });
      edit(room);
      cutDatabase(/./, { from: true });
      await closeRoom(id);
      restoreDatabase();
      expect(inFile(await fileText(abs))).toEqual(after);
      await storage.scanSpace(space);
      expect(await storage.requireEntry(id)).toMatchObject({ explicitOrder: 4200, icon: '🧭' });
    });

    it.each(both)('$kind: a file that is another page now is not overwritten, and the edit is kept', async ({ kind, create, edit, inRoom, after }) => {
      const id = await create(`Outage Swapped ${kind}`);
      const other = await fileText(await absOf(await create(`Outage Other ${kind}`)));
      const abs = await absOf(id);
      const room = await liveRoom(id);
      const own = await fileText(abs);
      edit(room);
      await fs.writeFile(abs, other, 'utf8');
      cutDatabase(/./, { from: true });
      await closeRoom(id);
      expect(await fileText(abs)).toBe(other);
      restoreDatabase();
      await fs.writeFile(abs, own, 'utf8');
      expect(inRoom(await liveRoom(id))).toEqual(after);
      await closeRoom(id);
    });

    it('a write by a remembered path refuses a file that is another page now', async () => {
      const write = {
        table: (id: string, hint: storage.PageIndexEntry) => storage.writeTableDoc(id, tableFixture(id), hint),
        board: async (id: string, hint: storage.PageIndexEntry) => storage.writeRoomBoardSvg(id, own.board, undefined, hint),
      };
      const own = { table: '', board: '' };
      for (const kind of ['table', 'board'] as const) {
        const a = await storage.requireEntry(await kinds[kind].create(`Hint One ${kind}`));
        const b = await storage.requireEntry(await kinds[kind].create(`Hint Two ${kind}`));
        own[kind] = await fileText(a.absPath);
        const other = await fileText(b.absPath);
        cutDatabase(/./, { from: true });
        await expect(write[kind](a.id, { ...a, absPath: b.absPath })).rejects.toMatchObject({ status: 409 });
        restoreDatabase();
        expect(await fileText(b.absPath)).toBe(other);
      }
    });

    it.each(both)('$kind: a file with git conflict markers is not overwritten, and the edit survives repair before retry', async ({ kind, create, edit, inRoom, after }) => {
      const id = await create(`Outage Conflict ${kind}`);
      const abs = await absOf(id);
      const own = await fileText(abs);
      const room = await liveRoom(id);
      const conflicted = own.trimEnd() + '\n<<<<<<< HEAD\none\n=======\ntwo\n>>>>>>> theirs\n';
      edit(room);
      await fs.writeFile(abs, conflicted, 'utf8');
      cutDatabase(/./, { from: true });
      await closeRoom(id);
      expect(await fileText(abs)).toBe(conflicted);
      restoreDatabase();
      await fs.writeFile(abs, own, 'utf8');
      expect(inRoom(await liveRoom(id))).toEqual(after);
      await closeRoom(id);
    });

    it('a remembered-path write rethrows 404 when the database answers that the page was deleted', async () => {
      const write = {
        table: (id: string, hint: storage.PageIndexEntry) => storage.writeTableDoc(id, tableFixture(id), hint),
        board: async (id: string, hint: storage.PageIndexEntry) => storage.writeRoomBoardSvg(id, own.board, undefined, hint),
      };
      const own = { table: '', board: '' };
      for (const kind of ['table', 'board'] as const) {
        const entry = await storage.requireEntry(await kinds[kind].create(`Deleted Hint ${kind}`));
        own[kind] = await fileText(entry.absPath);
        await storage.deletePage(entry.id, null, allowDelete);
        await fs.writeFile(entry.absPath, own[kind], 'utf8');
        await expect(write[kind](entry.id, entry)).rejects.toMatchObject({ status: 404 });
      }
    });

    it('a transient 503 during a board save keeps the room state instead of dropping it as a refusal', async () => {
      const { create, edit, inRoom, after } = kinds.board;
      const id = await create('Board Transient 503');
      const room = await liveRoom(id);
      edit(room);
      const err = new HttpError(503, 'transient');
      const spy = vi.spyOn(storage, 'writeRoomBoardSvg').mockRejectedValueOnce(err);
      await closeRoom(id);
      spy.mockRestore();
      expect(inRoom(await liveRoom(id))).toEqual(after);
      await closeRoom(id);
    });

    it('a superseded board room whose readBoardSvg wakes up late does not drop a newer room kept state via the seatbelt', async () => {
      const { create, edit, inRoom, after } = kinds.board;
      const id = await create('Superseded Board Seatbelt');
      const r1 = await liveRoom(id);
      // Shrink r1 so it trips the seatbelt once unseeded.
      r1.transact(() => collab.boardRoots(r1).elements.delete('a'));
      let releaseRead!: () => void;
      const readGate = new Promise<void>((resolve) => {
        releaseRead = resolve;
      });
      const realRead = storage.readBoardSvg;
      let hung = false;
      const readSpy = vi.spyOn(storage, 'readBoardSvg').mockImplementation(async (...args) => {
        if (!hung) {
          hung = true;
          const svg = await realRead(...args);
          await readGate;
          return svg;
        }
        return realRead(...args);
      });
      const closing = closeRoom(id);
      await vi.waitFor(() => expect(hung).toBe(true));
      const opening = liveRoom(id);
      await vi.advanceTimersByTimeAsync(1_100);
      const r2 = await opening;
      edit(r2);
      await withFileStepFailing(id, async () => {
        cutDatabase(/./, { from: true });
        await closeRoom(id);
      });
      // r2 closed and cleared seededDocs while keeping its state; r1 now wakes up.
      releaseRead();
      await closing;
      readSpy.mockRestore();
      restoreDatabase();
      expect(inRoom(await liveRoom(id))).toEqual(after);
      await closeRoom(id);
    });

    it('a table a guest may be writing in waits for the database: a link nobody noted as theirs does not reach the file', async () => {
      const { create, edit, inFile, inRoom, before, after } = kinds.table;
      const id = await create('Outage Guest table');
      const abs = await absOf(id);
      await guestArrives(id);
      edit(await liveRoom(id));
      cutDatabase(/./, { from: true });
      await closeRoom(id);
      expect(inFile(await fileText(abs))).toEqual(before);
      restoreDatabase();
      expect(inRoom(await liveRoom(id))).toEqual(after);
      await closeRoom(id);
      expect(inFile(await fileText(abs))).toEqual(after);
    });

    /** A copy of a board's file, as git may bring it: the id inside is another page's, so this page has its id in the index only. */
    async function copiedBoard(name: string): Promise<storage.PageIndexEntry> {
      const source = await absOf(await kinds.board.create(`Source of ${name}`));
      const file = `${name}.excalidraw.svg`;
      await fs.copyFile(source, path.join(path.dirname(source), file));
      await storage.scanSpace(space);
      const id = (await storage.getEntryIdByExactPath(space, file))!;
      expect(id).toMatch(/^board-[0-9a-f]{24}$/);
      return storage.requireEntry(id);
    }

    it('a board with its id in the index only does not overwrite a new board made at its path', async () => {
      const { id, absPath } = await copiedBoard('outage-reused');
      const room = await liveRoom(id);
      await storage.deletePage(id, null, allowDelete);
      const next = await storage.createPage({ space, parentPath: '', title: 'Outage Reused', kind: 'board' });
      expect(await absOf(next.id)).toBe(absPath);
      const fresh = await fileText(absPath);
      kinds.board.edit(room);
      cutDatabase(/./, { from: true });
      await closeRoom(id);
      expect(await fileText(absPath)).toBe(fresh);
      restoreDatabase();
    });

    it('a board with its id in the index only waits for the database, then its edit is saved', async () => {
      const { id, absPath } = await copiedBoard('outage-copied');
      const before = await fileText(absPath);
      kinds.board.edit(await liveRoom(id));
      cutDatabase(/./, { from: true });
      await closeRoom(id);
      expect(await fileText(absPath)).toBe(before);
      restoreDatabase();
      await collab.retryKeptStates();
      expect(kinds.board.inFile(await fileText(absPath))).toEqual(['a', 'b']);
    });

    /** A copy of a table's file, as git may bring it: the id inside is another page's, so this page has its id in the index only. */
    async function copiedTable(name: string): Promise<{ copy: storage.PageIndexEntry; source: storage.PageIndexEntry }> {
      const source = await storage.requireEntry(await kinds.table.create(`Source of ${name}`));
      const file = `${name}.table.md`;
      await fs.copyFile(source.absPath, path.join(path.dirname(source.absPath), file));
      await storage.scanSpace(space);
      const id = (await storage.getEntryIdByExactPath(space, file))!;
      expect(id).toMatch(/^table-[0-9a-f]{24}$/);
      return { copy: await storage.requireEntry(id), source };
    }

    it('a table with its id in the index only does not overwrite the original moved into its path', async () => {
      const { copy, source } = await copiedTable('outage-reused-table');
      const room = await liveRoom(copy.id);
      await storage.deletePage(copy.id, null, allowDelete);
      await fs.rename(source.absPath, copy.absPath);
      await storage.scanSpace(space);
      const original = await fileText(copy.absPath);
      kinds.table.edit(room);
      cutDatabase(/./, { from: true });
      await closeRoom(copy.id);
      expect(await fileText(copy.absPath)).toBe(original);
      restoreDatabase();
    });

    it('a table with its id in the index only waits for the database, then its edit is saved', async () => {
      const { copy } = await copiedTable('outage-copied-table');
      const before = await fileText(copy.absPath);
      kinds.table.edit(await liveRoom(copy.id));
      cutDatabase(/./, { from: true });
      await closeRoom(copy.id);
      expect(await fileText(copy.absPath)).toBe(before);
      restoreDatabase();
      await collab.retryKeptStates();
      expect(kinds.table.inFile(await fileText(copy.absPath))).toEqual(['typed in the outage', 'va']);
    });

    it.each([documents, ...both])('$kind: opening the page again redoes its index, with no edit and before any retry', async ({ kind, create, edit }) => {
      const id = await create(`Outage Reopen ${kind}`);
      const room = await liveRoom(id);
      const indexed = await indexedAt(id);
      edit(room);
      cutDatabase(/./, { from: true });
      await closeRoom(id);
      restoreDatabase();
      vi.clearAllTimers(); // the retry of kept states
      await liveRoom(id);
      await vi.advanceTimersByTimeAsync(1_000); // the writer's debounce
      await vi.waitFor(async () => expect(await indexedSince(id, kind, indexed)).toBe(true));
      await closeRoom(id);
    });

    it('a superseded table room whose late snapshot-only save fails does not keep its old state over a later session', async () => {
      const id = await newTable('Late Snapshot Only');
      const abs = await absOf(id);
      const own = await fileText(abs);
      const r1 = await liveRoom(id);
      setOwner(r1, 0, 'first session');
      await fs.writeFile(abs, 'not a table\n', 'utf8'); // the save stores the snapshot only
      let fail!: () => void;
      const gate = new Promise<void>((_, reject) => {
        fail = () => reject(new Error('connection reset (test)'));
      });
      let used = false;
      vi.spyOn(db, 'query').mockImplementation((async (sql: string, params?: unknown[]) => {
        if (!used && SNAPSHOT_STEP.test(sql)) {
          used = true;
          await gate;
        }
        return realQuery(sql, params);
      }) as never);
      const closing = closeRoom(id);
      await vi.waitFor(() => expect(used).toBe(true));
      await fs.writeFile(abs, own, 'utf8');
      const opening = liveRoom(id);
      await vi.advanceTimersByTimeAsync(1_500);
      setOwner(await opening, 1, 'second session');
      await withFileStepFailing(id, () => closeRoom(id)); // only the row has it: the file is still the one the first room knew
      fail();
      await closing;
      restoreDatabase();
      expect(owners(await liveRoom(id))).toEqual(['first session', 'second session']);
      await closeRoom(id);
    });

    const ANY_INDEX_UPDATE = /UPDATE pages_index/;
    /** Opens the page and edits nothing: the index update still owed is done by the open or by the writer. */
    async function openAndExpectIndex(id: string, kind: string, indexed: Date): Promise<void> {
      vi.clearAllTimers(); // the retry of kept states
      await liveRoom(id);
      await vi.advanceTimersByTimeAsync(1_000); // the writer's debounce
      await vi.waitFor(async () => expect(await indexedSince(id, kind, indexed)).toBe(true));
      await closeRoom(id);
    }

    it.each([documents, ...both])('$kind: an index update that fails again in the retry is still owed to the next open', async ({ kind, create, edit }) => {
      const id = await create(`Outage Index Twice ${kind}`);
      const room = await liveRoom(id);
      const indexed = await indexedAt(id);
      edit(room);
      cutDatabase(/./, { from: true });
      await closeRoom(id);
      restoreDatabase();
      cutDatabase(ANY_INDEX_UPDATE);
      await collab.retryKeptStates();
      restoreDatabase();
      expect(await indexedSince(id, kind, indexed)).toBe(false);
      await openAndExpectIndex(id, kind, indexed);
    });

    it.each([documents, ...both.filter((k) => k.kind === 'table')])('$kind: an index update that fails in every open is still owed after a restart', async ({ kind, create, edit }) => {
      const id = await create(`Outage Index Restart ${kind}`);
      const room = await liveRoom(id);
      const indexed = await indexedAt(id);
      edit(room);
      cutDatabase(ANY_INDEX_UPDATE);
      await closeRoom(id);
      collab.clearRoomsAfterFlush(); // what the process kept in memory is gone
      await liveRoom(id);
      await closeRoom(id);
      collab.clearRoomsAfterFlush();
      await liveRoom(id);
      collab.clearRoomsAfterFlush(); // this time with the page still open, before any save
      restoreDatabase();
      expect(await indexedSince(id, kind, indexed)).toBe(false);
      await openAndExpectIndex(id, kind, indexed);
    });

    it.each([documents, ...both])('$kind: a later retry redoes an index update that failed in the first one, with nobody opening the page', async ({ kind, create, edit }) => {
      const id = await create(`Outage Index Retry ${kind}`);
      const room = await liveRoom(id);
      const indexed = await indexedAt(id);
      edit(room);
      cutDatabase(ANY_INDEX_UPDATE);
      await closeRoom(id);
      restoreDatabase();
      cutDatabase(ANY_INDEX_UPDATE);
      await collab.retryKeptStates();
      restoreDatabase();
      expect(await indexedSince(id, kind, indexed)).toBe(false);
      await collab.retryKeptStates();
      expect(await indexedSince(id, kind, indexed)).toBe(true);
    });

    it.each([
      { ...documents, text: (room: Y.Doc) => room.getText('content').toString() },
      { kind: 'table', create: newTable, edit: kinds.table.edit, text: (room: Y.Doc) => String(owners(room)) },
    ])('$kind: after an open that could not redo the index, the file is still the own write of the room', async ({ kind, create, edit, text }) => {
      const id = await create(`Outage Index Marker ${kind}`);
      edit(await liveRoom(id));
      cutDatabase(ANY_INDEX_UPDATE);
      await closeRoom(id);
      collab.clearRoomsAfterFlush();
      const room = await liveRoom(id);
      if (kind === 'doc') room.getText('content').insert(room.getText('content').length, 'after the restart\n');
      else setOwner(room, 1, 'after the restart');
      restoreDatabase();
      await withFileStepFailing(id, () => closeRoom(id)); // only the row has the last edit
      collab.clearRoomsAfterFlush();
      expect(text(await liveRoom(id))).toContain('after the restart');
      await closeRoom(id);
    });

    it('a board whose file cannot be written resumes its newer snapshot, not the state an earlier close kept', async () => {
      const id = await kinds.board.create('Older Kept Board');
      const abs = await absOf(id);
      const add = (room: Y.Doc, name: string, x: number) => room.transact(() => collab.boardRoots(room).elements.set(name, { ...element(name, x), index: `a${name}` }));
      const r1 = await liveRoom(id);
      add(r1, 'b', 200);
      await withFileStepFailing(id, async () => {
        cutDatabase(/./, { from: true });
        await closeRoom(id); // neither the row nor the file: kept in memory
      });
      restoreDatabase();
      const r2 = await liveRoom(id);
      add(r2, 'c', 400);
      await withFileStepFailing(id, () => closeRoom(id)); // the row only
      expect(drawn(await liveRoom(id))).toEqual(['a', 'b', 'c']);
      await closeRoom(id);
      expect(kinds.board.inFile(await fileText(abs))).toEqual(['a', 'b', 'c']);
    });

    /** The kinds whose file wins over the row when neither hash of the row knows it. */
    const hashed = [
      { ...documents, text: (room: Y.Doc) => room.getText('content').toString(), type: (room: Y.Doc, s: string) => room.getText('content').insert(room.getText('content').length, `${s}\n`) },
      { kind: 'table', create: newTable, edit: kinds.table.edit, text: (room: Y.Doc) => String(owners(room)), type: (room: Y.Doc, s: string) => setOwner(room, 1, s) },
    ];

    it.each(hashed.flatMap((k) => [
      { ...k, what: 'the whole database', cut: () => cutDatabase(/./, { from: true }) },
      { ...k, what: 'only the index update', cut: () => cutDatabase(ANY_INDEX_UPDATE) },
    ]))('$kind: an edit after an outage of $what outlives a failed file write', async ({ kind, what, create, edit, text, type, cut }) => {
      const id = await create(`Outage Then Edit ${kind} ${what}`);
      edit(await liveRoom(id));
      cut();
      await closeRoom(id); // the file is written, the row does not know it as its own
      restoreDatabase();
      type(await liveRoom(id), 'second');
      await withFileStepFailing(id, () => closeRoom(id)); // only the row has it
      const reopened = text(await liveRoom(id));
      expect(reopened).toContain('second');
      expect(reopened).toContain('typed in the outage');
      expect(await backups(id)).toBe(0);
      await closeRoom(id);
      expect(await fileText(await absOf(id))).toContain('second');
    });

    it.each(hashed)('$kind: an edit on a kept state newer than its file outlives a failed file write', async ({ kind, create, edit, text, type }) => {
      const id = await create(`Kept Ahead ${kind}`);
      edit(await liveRoom(id));
      cutDatabase(SNAPSHOT_STEP);
      await closeRoom(id); // the file is written, the row does not know it
      type(await liveRoom(id), 'second');
      await withFileStepFailing(id, () => closeRoom(id)); // kept in memory, newer than that file
      restoreDatabase();
      type(await liveRoom(id), 'third');
      await withFileStepFailing(id, () => closeRoom(id)); // only the row has it
      expect(text(await liveRoom(id))).toContain('third');
      expect(await backups(id)).toBe(0);
      await closeRoom(id);
      expect(await fileText(await absOf(id))).toContain('third');
    });

    it.each(hashed)('$kind: a file merged while its room was closed is never taken for the own write of the room that resumes', async ({ kind, create, edit, text }) => {
      const id = await create(`Merged Meanwhile ${kind}`);
      const abs = await absOf(id);
      const room = await liveRoom(id);
      const merged = (await fileText(abs)).replace(kind === 'doc' ? 'base' : /\bsk\b/, 'from the remote');
      edit(room);
      await collab.withSpaceSavesPaused(space, async () => {
        await fs.writeFile(abs, merged, 'utf8');
        await closeRoom(id);
        await liveRoom(id); // resumes the closed room, on the merged file
        await closeRoom(id);
      }, { resumeClosed: new Map() });
      collab.clearRoomsAfterFlush(); // the process ends before the merge reaches the room
      expect(text(await liveRoom(id))).toContain('from the remote');
      await closeRoom(id);
      expect(await fileText(abs)).toBe(merged);
    });

    it('an open board redoes an index update that failed, without closing', async () => {
      const id = await kinds.board.create('Open Board Index');
      const room = await liveRoom(id);
      const indexed = await indexedAt(id);
      kinds.board.edit(room);
      cutDatabase(ANY_INDEX_UPDATE);
      await collab.flushDoc(id);
      restoreDatabase();
      expect(await indexedSince(id, 'board', indexed)).toBe(false);
      await vi.advanceTimersByTimeAsync(3_000); // the writer's retry
      await vi.waitFor(async () => expect(await indexedSince(id, 'board', indexed)).toBe(true));
      expect(yws.docs.get(id)).toBe(room);
      await closeRoom(id);
    });

    it('a snapshot-only save the row refuses is tried again with a new number', async () => {
      const id = await newTable('Refused Snapshot Only');
      const abs = await absOf(id);
      const own = await fileText(abs);
      const room = await liveRoom(id);
      await realQuery("UPDATE ydoc_state SET room_epoch = nextval('ydoc_room_epoch_seq') WHERE page_id = $1", [id]);
      await fs.writeFile(abs, 'not a table\n', 'utf8');
      setOwner(room, 0, 'typed');
      await collab.flushDoc(id);
      const stored = async (): Promise<unknown[]> => {
        const doc = new Y.Doc();
        Y.applyUpdate(doc, (await collab.loadSnapshotRow(id))!.snapshot);
        return owners(doc);
      };
      expect(await stored()).toEqual(['sk', 'va']);
      vi.clearAllTimers(); // the writer's debounce of the edit: only the retry is left to save it
      await collab.flushDoc(id);
      expect(await stored()).toEqual(['typed', 'va']);
      await fs.writeFile(abs, own, 'utf8');
      await closeRoom(id);
    });

    it.each([
      { what: 'table, snapshot only', kind: 'table' as const, first: true },
      { what: 'board, file written', kind: 'board' as const, first: true },
      { what: 'board, file unchanged', kind: 'board' as const, first: false },
    ])('a superseded room whose late save lands does not drop the state a later session keeps ($what)', async ({ what, kind, first }) => {
      const id = await kinds[kind].create(`Late Landing ${what}`);
      const abs = await absOf(id);
      const own = await fileText(abs);
      const r1 = await liveRoom(id);
      if (first) kinds[kind].edit(r1);
      if (kind === 'table') await fs.writeFile(abs, 'not a table\n', 'utf8');
      let release!: () => void;
      const gate = new Promise<void>((resolve) => {
        release = resolve;
      });
      let hung = false;
      let down = false;
      const answer = async (sql: string, params?: unknown[]): Promise<unknown[]> => {
        if (!hung && SNAPSHOT_STEP.test(sql)) {
          hung = true;
          await gate;
        } else if (down) throw new Error('database cut (test)');
        return realQuery(sql, params);
      };
      vi.spyOn(db, 'query').mockImplementation(answer as never);
      vi.spyOn(db, 'queryOne').mockImplementation((async (sql: string, params?: unknown[]) => (await answer(sql, params))[0]) as never);
      const closing = closeRoom(id);
      await vi.waitFor(() => expect(hung).toBe(true));
      if (kind === 'table') await fs.writeFile(abs, own, 'utf8');
      const opening = liveRoom(id);
      await vi.advanceTimersByTimeAsync(1_100);
      const r2 = await opening;
      if (kind === 'table') setOwner(r2, 1, 'second session');
      else r2.transact(() => collab.boardRoots(r2).elements.set('c', { ...element('c', 400), index: 'a2' }));
      await withFileStepFailing(id, async () => {
        down = true;
        await closeRoom(id); // neither the row nor the file: only memory has it
      });
      release();
      await closing;
      restoreDatabase();
      const reopened = await liveRoom(id);
      if (kind === 'table') expect(owners(reopened)).toEqual(['typed in the outage', 'second session']);
      else expect(drawn(reopened)).toEqual(first ? ['a', 'b', 'c'] : ['a', 'c']);
      await closeRoom(id);
    });

    it('the retry also redoes the index of a document whose file was written in the outage', async () => {
      const id = await newPage('Outage Index', '# Before\n\nbase\n');
      const text = (await liveRoom(id)).getText('content');
      text.insert(text.length, 'typed in the outage\n');
      cutDatabase(/./, { from: true });
      await closeRoom(id);
      restoreDatabase();
      await collab.retryKeptStates();
      const [row] = await realQuery<{ plain_text: string }>('SELECT plain_text FROM pages_index WHERE id = $1', [id]);
      expect(row.plain_text).toContain('typed in the outage');
    });
  });

  describe('a tab that stays open over a shutdown with the database down', () => {
    /** Both ways, as when a tab connects. */
    function sync(room: Y.Doc, tab: Y.Doc): void {
      YCjs.applyUpdate(room, Y.encodeStateAsUpdate(tab, YCjs.encodeStateVector(room)));
      Y.applyUpdate(tab, YCjs.encodeStateAsUpdate(room, Y.encodeStateVector(tab)));
    }
    const element = { id: 'shape', type: 'rectangle', x: 0, y: 0, width: 10, height: 10, index: 'a0', version: 1, versionNonce: 1, isDeleted: false } as ExcalidrawElement;
    const table = (text: string): TableDoc => parseTableFile(text) as TableDoc;
    const tableState = ({ head, rows }: TableDoc) => ({ head, rows: rows.map((r) => [r.id, r.values.goal]) });
    const kinds = {
      doc: {
        create: () => newPage('Open Tab', '# Tab\n\nbase\n'),
        edit: (tab: Y.Doc) => tab.getText('content').insert(tab.getText('content').length, 'typed in the outage\n'),
        ofRoom: (room: Y.Doc): unknown => room.getText('content').toString(),
        ofFile: (raw: string): unknown => raw.replace(/^---\n[\s\S]*?\n---\n+/, ''),
        after: '# Tab\n\nbase\ntyped in the outage\n' as unknown,
        outside: (raw: string) => raw.replace('typed in the outage', 'changed outside'),
        afterOutside: '# Tab\n\nbase\nchanged outside\n' as unknown,
        elsewhere: (raw: string) => raw.replace('base', 'base from remote'),
        afterElsewhere: '# Tab\n\nbase from remote\ntyped in the outage\n' as unknown,
        indexed: 'typed in the outage',
      },
      table: {
        create: () => newTable('Open Tab Table'),
        edit: (tab: Y.Doc) =>
          tab.transact(() => {
            const { head, rows } = collab.tableRoots(tab);
            head.insert(head.length, 'Text above.\n\n');
            const goal = rows.get(0).get('goal') as Y.Text;
            goal.insert(goal.length, ' today');
            rows.push([new Y.Map<unknown>([['id', 'r0000003'], ['owner', 'new'], ['goal', new Y.Text('Third')]])]);
          }),
        ofRoom: (room: Y.Doc): unknown => tableState(collab.tableDocFromYDoc(room)),
        ofFile: (raw: string): unknown => tableState(table(raw)),
        after: { head: '# Plan\n\nText above.\n\n', rows: [['r0000001', 'Ship it today'], ['r0000002', 'Review it'], ['r0000003', 'Third']] } as unknown,
        outside: (raw: string) => raw.replace('Ship it today', 'Changed outside'),
        afterOutside: { head: '# Plan\n\nText above.\n\n', rows: [['r0000001', 'Changed outside'], ['r0000002', 'Review it'], ['r0000003', 'Third']] } as unknown,
        elsewhere: (raw: string) => raw.replace('Review it', 'Reviewed'),
        afterElsewhere: { head: '# Plan\n\nText above.\n\n', rows: [['r0000001', 'Ship it today'], ['r0000002', 'Reviewed'], ['r0000003', 'Third']] } as unknown,
        indexed: 'Ship it today',
      },
      board: {
        create: async () => (await storage.createPage({ space, parentPath: '', title: 'Open Tab Board', kind: 'board' })).id,
        edit: (tab: Y.Doc) => tab.transact(() => collab.boardRoots(tab).elements.set('shape', element)),
        ofRoom: (room: Y.Doc): unknown => [...collab.boardRoots(room).elements.values()].map((e) => [e.id, e.x]).sort(),
        ofFile: (raw: string): unknown => decodeScenePayload(extractScenePayload(raw)!).elements.map((e) => [e.id, e.x]),
        after: [['shape', 0]] as unknown,
        outside: (raw: string) => {
          const scene = decodeScenePayload(extractScenePayload(raw)!);
          return renderSceneSvg({ ...scene, elements: scene.elements.map((e) => ({ ...e, x: 50, version: 2 })) }).replace('<svg', `${/<!-- folio-id:.*?-->/.exec(raw)?.[0] ?? ''}\n<svg`);
        },
        afterOutside: [['shape', 50]] as unknown,
      },
    };
    const all = Object.entries(kinds).map(([kind, k]) => ({ kind, ...k }));
    const texts = (['doc', 'table'] as const).map((kind) => ({ kind, ...kinds[kind] }));
    const absOf = async (id: string): Promise<string> => (await storage.requireEntry(id)).absPath;
    /** The process ends: what it kept in memory is gone. */
    const restart = (): void => collab.clearRoomsAfterFlush();
    const localFile = (id: string): Promise<boolean> => fs.access(pendingSnapshotPath(id)).then(() => true, () => false);

    /** A change of the closed page past its room, as the API makes it. */
    const direct = {
      doc: (id: string) => collab.changeDocBody(id, (text) => ({ text: `${text}via api\n` })),
      table: (id: string) => tables.updateRowCells(id, 'r0000002', { owner: 'via api' }),
    };
    const hasDirect = (room: Y.Doc, kind: 'doc' | 'table'): boolean => (kind === 'doc' ? room.getText('content').toString().endsWith('via api\n') : owners(room)[1] === 'via api');

    describe('a local snapshot older than the row of the database', () => {
      const folder = path.dirname(pendingSnapshotPath('any'));
      afterEach(() => fs.chmod(folder, 0o700).catch(() => undefined));

      /** A page resumed from its local snapshot, whose file could not be removed (EACCES) once the row had the state. */
      async function unremovable(id: string, edit: (tab: Y.Doc) => void): Promise<{ room: Y.Doc; tab: Y.Doc }> {
        const tab = await outage(id, edit);
        await fs.chmod(folder, 0o500);
        const room = await liveRoom(id);
        await collab.flushDoc(id);
        expect(await localFile(id)).toBe(true);
        return { room, tab };
      }

      it.each(all)('$kind: does not come back over what later rooms stored', async ({ kind, create, edit, ofRoom }) => {
        const id = await create();
        const { room, tab } = await unremovable(id, edit);
        sync(room, tab);
        if (kind === 'doc') tab.getText('content').insert(tab.getText('content').length, 'newer\n');
        else if (kind === 'table') (collab.tableRoots(tab).rows.get(1).get('goal') as Y.Text).insert(0, 'Newer: ');
        else tab.transact(() => collab.boardRoots(tab).elements.set('newer', { ...element, id: 'newer', index: 'a1' }));
        sync(room, tab);
        const newest = ofRoom(tab);
        // Only the row takes it: the file is still the one the local snapshot was saved with.
        await withFileStepFailing(id, () => closeRoom(id));
        restart();
        await fs.chmod(folder, 0o700);

        const reopened = await liveRoom(id);
        expect(ofRoom(reopened)).toEqual(newest);
        expect(await localFile(id)).toBe(false);
        sync(reopened, tab);
        expect(ofRoom(reopened)).toEqual(newest);
        await closeRoom(id);
      });

      it.each(texts)('$kind: does not block a direct change while its file cannot be removed', async ({ kind, create, edit }) => {
        const id = await create();
        await unremovable(id, edit);
        await closeRoom(id);
        await direct[kind](id);
        expect(await fs.readFile(await absOf(id), 'utf8')).toContain('via api');
      });

      it.each(texts)('$kind: the page does not open while the row cannot be read, and the local snapshot stays', async ({ create, edit, ofRoom, after }) => {
        const id = await create();
        await outage(id, edit);
        cutDatabase(/room_epoch FROM ydoc_state/);
        await expect(liveRoom(id)).rejects.toThrow('database cut');
        restoreDatabase();
        expect(await localFile(id)).toBe(true);
        expect(ofRoom(await liveRoom(id))).toEqual(after);
        await closeRoom(id);
      });

      it.each(all)('$kind: one that cannot be read keeps the page closed and stays, and is resumed once it can be', async ({ kind, create, edit, ofRoom, after }) => {
        const id = await create();
        const tab = await outage(id, edit);
        const file = pendingSnapshotPath(id);
        await fs.chmod(file, 0o000);
        try {
          await expect(liveRoom(id)).rejects.toMatchObject({ code: 'EACCES' });
          expect(yws.docs.has(id)).toBe(false);
          if (kind !== 'board') await expect(direct[kind as 'doc' | 'table'](id)).rejects.toMatchObject({ status: 503, code: 'page_saving' });
          expect(await localFile(id)).toBe(true);
        } finally {
          await fs.chmod(file, 0o600).catch(() => undefined);
        }
        const room = await liveRoom(id);
        sync(room, tab);
        expect(ofRoom(room)).toEqual(after);
        await closeRoom(id);
        expect(await localFile(id)).toBe(false);
      });

      it.each(all)('$kind: a late write of an earlier room leaves the one of a later room alone', async ({ create, edit, ofRoom, after }) => {
        const id = await create();
        await liveRoom(id);
        let release!: () => void;
        const gate = new Promise<void>((resolve) => (release = resolve));
        let hung = false;
        vi.spyOn(db, 'query').mockImplementation((async (sql: string, params?: unknown[]) => {
          if (SNAPSHOT_STEP.test(sql)) {
            if (hung) throw new Error('database cut (test)');
            hung = true;
            await gate; // the earlier room's write: slow, but it lands
          }
          return realQuery(sql, params);
        }) as never);
        const closing = closeRoom(id);
        await vi.waitFor(() => expect(hung).toBe(true));
        const opening = liveRoom(id);
        await vi.advanceTimersByTimeAsync(1_100);
        const later = await opening;
        const tab = new Y.Doc();
        sync(later, tab);
        edit(tab);
        sync(later, tab);
        await closeRoom(id);
        const saved = await fs.readFile(pendingSnapshotPath(id), 'utf8');
        release();
        await closing;
        restoreDatabase();
        expect((await collab.loadSnapshotRow(id))!.roomEpoch).toBeLessThan((JSON.parse(saved) as { epoch: number }).epoch);
        expect(await fs.readFile(pendingSnapshotPath(id), 'utf8').catch(() => 'gone')).toBe(saved);
        restart();
        const reopened = await liveRoom(id);
        sync(reopened, tab);
        expect(ofRoom(reopened)).toEqual(after);
        await closeRoom(id);
      });

      it.each(all)('$kind: one saved by the same room after its last stored edit is newer than the row', async ({ kind, create, edit, ofRoom }) => {
        const id = await create();
        const room = await liveRoom(id);
        const first = new Y.Doc();
        sync(room, first);
        if (kind === 'doc') first.getText('content').insert(0, 'first\n');
        else if (kind === 'table') collab.tableRoots(first).head.insert(0, 'First. ');
        else first.transact(() => collab.boardRoots(first).elements.set('first', { ...element, id: 'first', index: 'Zz' }));
        sync(room, first);
        await collab.flushDoc(id);
        const tab = await outage(id, edit);
        expect(JSON.parse(await fs.readFile(pendingSnapshotPath(id), 'utf8'))).toMatchObject({ epoch: (await collab.loadSnapshotRow(id))!.roomEpoch });
        const reopened = await liveRoom(id);
        const resumed = YCjs.decodeStateVector(YCjs.encodeStateVector(reopened)).get(tab.clientID);
        expect(resumed).toBe(Y.decodeStateVector(Y.encodeStateVector(tab)).get(tab.clientID));
        sync(reopened, tab);
        expect(ofRoom(reopened)).toEqual(ofRoom(tab));
        await closeRoom(id);
      });
    });

    /** A tab edits page `id`, the database goes (`mid-save`: once the save has looked the page up), the room closes or stays open, the server shuts down and its process ends. */
    async function outage(id: string, edit: (tab: Y.Doc) => void, how: 'shutdown' | 'close' | 'mid-save' = 'shutdown'): Promise<Y.Doc> {
      const room = await liveRoom(id);
      const tab = new Y.Doc();
      sync(room, tab);
      if (how === 'mid-save') cutDatabase(/UPDATE pages_index|INSERT INTO ydoc_state/);
      else cutDatabase(/./, { from: true });
      edit(tab);
      sync(room, tab);
      if (how !== 'shutdown') await closeRoom(id);
      await collab.flushAll({ shutdown: true });
      await collab.settleForShutdown(10_000);
      restart();
      restoreDatabase();
      return tab;
    }
    afterEach(() => collab.setShuttingDownForTests(false));

    it.each(all.flatMap((k) => (['shutdown', 'close', 'mid-save'] as const).map((how) => ({ ...k, how }))))(
      '$kind, $how: the tab that comes back doubles nothing',
      async ({ create, edit, ofRoom, ofFile, after, how }) => {
        const id = await create();
        const tab = await outage(id, edit, how);
        const abs = await absOf(id);
        expect(ofFile(await fs.readFile(abs, 'utf8'))).toEqual(after);

        const room = await liveRoom(id);
        const resumed = YCjs.decodeStateVector(YCjs.encodeStateVector(room)).get(tab.clientID);
        sync(room, tab);
        expect(ofRoom(room)).toEqual(after);
        expect(ofRoom(tab)).toEqual(after);
        // The room opened with the tab's own operations, not with a copy of them under another client id.
        expect(resumed).toBe(Y.decodeStateVector(Y.encodeStateVector(tab)).get(tab.clientID));
        await closeRoom(id);
        expect(ofFile(await fs.readFile(abs, 'utf8'))).toEqual(after);
        // Stored in the database now, so the local copy is gone.
        expect(await localFile(id)).toBe(false);
        const stored = new Y.Doc();
        Y.applyUpdate(stored, (await collab.loadSnapshotRow(id))!.snapshot);
        expect(ofRoom(stored)).toEqual(after);
      },
    );

    it.each(all)('$kind: a file changed while the server was down wins, and the local snapshot is dropped', async ({ kind, create, edit, ofRoom, ofFile, outside, afterOutside }) => {
      const id = await create();
      await outage(id, edit);
      expect(await localFile(id)).toBe(true);
      const abs = await absOf(id);
      await fs.writeFile(abs, outside(await fs.readFile(abs, 'utf8')), 'utf8');
      const room = await liveRoom(id);
      expect(await localFile(id)).toBe(false);
      expect(ofRoom(room)).toEqual(afterOutside);
      if (kind === 'doc') {
        const kept = await realQuery<{ body: string }>('SELECT body FROM page_text_backups WHERE page_id = $1', [id]);
        expect(kept.map((b) => b.body)).toContain('# Tab\n\nbase\ntyped in the outage\n');
      }
      await closeRoom(id);
      expect(ofFile(await fs.readFile(abs, 'utf8'))).toEqual(afterOutside);
    });

    it.each(texts.flatMap((k) => [
      { ...k, where: 'in the text typed in the outage', change: k.outside, expected: k.afterOutside },
      { ...k, where: 'elsewhere in the page', change: k.elsewhere, expected: k.afterElsewhere },
    ]))('$kind: a file changed $where while the server was down wins, and the tab that comes back doubles nothing', async ({ create, edit, ofRoom, ofFile, change, expected }) => {
      const id = await create();
      const tab = await outage(id, edit);
      const abs = await absOf(id);
      await fs.writeFile(abs, change(await fs.readFile(abs, 'utf8')), 'utf8');
      const room = await liveRoom(id);
      sync(room, tab);
      expect(ofRoom(room)).toEqual(expected);
      expect(ofRoom(tab)).toEqual(expected);
      await closeRoom(id);
      expect(ofFile(await fs.readFile(abs, 'utf8'))).toEqual(expected);
      expect(await localFile(id)).toBe(false);
    });

    it.each(texts.flatMap((k) => (['shutdown', 'mid-save'] as const).map((how) => ({ ...k, how }))))(
      '$kind, $how: the next process redoes the index update the outage cut, though the file does not change',
      async ({ create, edit, how, indexed }) => {
        const id = await create();
        await outage(id, edit, how);
        const inIndex = async () => (await realQuery<{ plain_text: string }>('SELECT plain_text FROM pages_index WHERE id = $1', [id]))[0].plain_text;
        expect(await inIndex()).not.toContain(indexed);
        await liveRoom(id);
        await closeRoom(id);
        expect(await inIndex()).toContain(indexed);
        expect(await localFile(id)).toBe(false);
      },
    );

    it.each(texts.flatMap((k) => [{ ...k, where: 'in memory' as const }, { ...k, where: 'on the local disk' as const }]))(
      '$kind: a read of a closed page whose state is kept $where answers while the database takes no writes, and opens no room',
      async ({ kind, create, edit, ofRoom, after, where }) => {
        const id = await create();
        if (where === 'on the local disk') await outage(id, edit);
        else {
          const room = await liveRoom(id);
          const tab = new Y.Doc();
          sync(room, tab);
          edit(tab);
          sync(room, tab);
          cutDatabase(/./, { from: true });
          await closeRoom(id);
          restoreDatabase();
        }
        const abs = await absOf(id);
        const before = await fs.readFile(abs, 'utf8');
        cutDatabase(/INSERT INTO|UPDATE |DELETE FROM|nextval/);
        const opened = vi.spyOn(yws.docs, 'set');
        if (kind === 'doc') {
          expect(await proposals.currentText(id)).toBe(after);
          expect(await collab.readDocBody(id)).toBe(after);
        } else expect(tableState(await collab.readTableForService(id))).toEqual(after);
        expect(opened).not.toHaveBeenCalled();
        restoreDatabase();
        expect(await fs.readFile(abs, 'utf8')).toBe(before);
        expect(await localFile(id)).toBe(true);
        expect(ofRoom(await liveRoom(id))).toEqual(after);
        await closeRoom(id);
      },
    );

    it('a direct change of a document whose last text is in memory only is made on that text', async () => {
      const { create, edit, ofFile } = kinds.doc;
      const id = await create();
      edit(await liveRoom(id));
      cutDatabase(SNAPSHOT_STEP);
      await withFileStepFailing(id, () => closeRoom(id)); // neither the row, nor the file, nor the local disk
      restoreDatabase();
      expect(await localFile(id)).toBe(false);
      await direct.doc(id);
      expect(ofFile(await fs.readFile(await absOf(id), 'utf8'))).toBe('# Tab\n\nbase\ntyped in the outage\nvia api\n');
    });

    it.each(all)('$kind: the log speaks of a backup only for a page that has a text', async ({ kind, create }) => {
      const id = await create();
      await liveRoom(id);
      const { release, reached } = hangFirst(SNAPSHOT_STEP);
      const closing = closeRoom(id);
      await vi.waitFor(() => expect(reached()).toBe(true));
      await storage.deletePage(id, null, allowDelete);
      release();
      await closing;
      restoreDatabase();
      const [line] = vi.mocked(console.warn).mock.calls.map(([text]) => String(text)).filter((text) => text.includes(id) && text.includes('was deleted while'));
      expect(line).toBeDefined();
      expect(line.includes('backup')).toBe(kind === 'doc');
    });

    it.each(texts)('$kind: a direct change is refused while the state on the local disk cannot be stored', async ({ kind, create, edit }) => {
      const id = await create();
      await outage(id, edit);
      const abs = await absOf(id);
      const before = await fs.readFile(abs, 'utf8');
      const local = await fs.readFile(pendingSnapshotPath(id), 'utf8');
      cutDatabase(SNAPSHOT_STEP);
      await expect(direct[kind](id)).rejects.toMatchObject({ status: 503, code: 'page_saving' });
      restoreDatabase();
      expect(await fs.readFile(abs, 'utf8')).toBe(before);
      expect(JSON.parse(await fs.readFile(pendingSnapshotPath(id), 'utf8'))).toMatchObject({ fileHash: JSON.parse(local).fileHash });
      await liveRoom(id);
      await closeRoom(id);
    });

    it.each(texts.flatMap((k) => [{ ...k, when: 'after the close' as const }, { ...k, when: 'during the close' as const }]))(
      '$kind: a direct change $when, in the process that kept the state, stores that state first',
      async ({ kind, create, edit, ofRoom, when }) => {
        const id = await create();
        const room = await liveRoom(id);
        const tab = new Y.Doc();
        sync(room, tab);
        edit(tab);
        sync(room, tab);
        if (when === 'after the close') {
          cutDatabase(/./, { from: true });
          await closeRoom(id);
          restoreDatabase();
          await direct[kind](id);
        } else {
          let fail!: () => void;
          const gate = new Promise<void>((resolve) => (fail = resolve));
          let cut = false;
          vi.spyOn(db, 'query').mockImplementation((async (sql: string, params?: unknown[]) => {
            if (!cut && SNAPSHOT_STEP.test(sql)) {
              cut = true;
              await gate;
              throw new Error('database cut (test)');
            }
            return realQuery(sql, params);
          }) as never);
          const closing = closeRoom(id);
          await vi.waitFor(() => expect(cut).toBe(true));
          const change = direct[kind](id);
          await new Promise((resolve) => setImmediate(resolve));
          fail();
          await closing;
          await change;
          restoreDatabase();
        }
        restart();
        const reopened = await liveRoom(id);
        const alone = ofRoom(reopened);
        expect(hasDirect(reopened, kind)).toBe(true);
        sync(reopened, tab);
        expect(ofRoom(reopened)).toEqual(alone);
        await closeRoom(id);
      },
    );

    it.each(all.flatMap((k) => (['page', 'space'] as const).flatMap((what) => [{ ...k, what, edited: true }, { ...k, what, edited: false }])))(
      '$kind (edited: $edited): a $what deleted while the room closes leaves no local snapshot and nothing to retry',
      async ({ kind, create, edit, what, edited }) => {
        const shared = space;
        if (what === 'space') space = (await storage.createSpace(`Closing Space ${Date.now()}`, null)).slug;
        const own = space;
        try {
          const id = await create();
          const room = await liveRoom(id);
          if (edited) {
            const tab = new Y.Doc();
            sync(room, tab);
            edit(tab);
            sync(room, tab);
          }
          const { release, reached } = hangFirst(SNAPSHOT_STEP);
          const closing = closeRoom(id);
          await vi.waitFor(() => expect(reached()).toBe(true));
          if (what === 'page') await storage.deletePage(id, null, allowDelete);
          else await storage.deleteSpace(own);
          release();
          await closing;
          restoreDatabase();
          expect(await localFile(id)).toBe(false);
          const looked = vi.spyOn(storage, 'getEntry');
          await collab.retryKeptStates();
          expect(looked).not.toHaveBeenCalled();
          if (kind === 'doc' && edited) {
            const kept = await realQuery<{ body: string }>('SELECT body FROM page_text_backups WHERE page_id = $1', [id]);
            expect(kept.map((b) => b.body)).toContain('# Tab\n\nbase\ntyped in the outage\n');
          }
        } finally {
          space = shared;
          if (own !== shared) await deleteTestSpace(own);
        }
      },
    );

    it('a late local write of a room that a newer one replaced does not land', async () => {
      const id = await kinds.doc.create();
      const first = await liveRoom(id);
      first.getText('content').insert(first.getText('content').length, 'first\n');
      let release!: () => void;
      const gate = new Promise<void>((resolve) => (release = resolve));
      let waiting = false;
      const write = pendingSnapshots.writePendingSnapshot;
      vi.spyOn(pendingSnapshots, 'writePendingSnapshot').mockImplementationOnce(async (...args) => {
        waiting = true;
        await gate;
        return write(...args);
      });
      cutDatabase(SNAPSHOT_STEP);
      const closing = closeRoom(id);
      await vi.waitFor(() => expect(waiting).toBe(true));
      restoreDatabase();
      const opening = liveRoom(id);
      await vi.advanceTimersByTimeAsync(1_100);
      const second = await opening;
      second.getText('content').insert(second.getText('content').length, 'second\n');
      await collab.flushDoc(id);
      // The newer room keeps a state of its own, in memory only: neither the row nor the file takes it.
      second.getText('content').insert(second.getText('content').length, 'third\n');
      await withFileStepFailing(id, async () => {
        cutDatabase(SNAPSHOT_STEP);
        await closeRoom(id);
        restoreDatabase();
      });
      release();
      await closing;
      expect(await localFile(id)).toBe(false);
      expect((await liveRoom(id)).getText('content').toString()).toBe('# Tab\n\nbase\nfirst\nsecond\nthird\n');
      await closeRoom(id);
    });

    describe('the local file', () => {
      const snapshot = (text: string) => ({ state: new TextEncoder().encode(text), fileHash: text });
      const page = 'a page id/../../with a path';
      const read = async () => (await readPendingSnapshot(page))?.fileHash;
      afterEach(() => removePendingSnapshot(page));

      it('a write still running when the page is deleted does not bring the file back', async () => {
        await Promise.all([writePendingSnapshot(page, snapshot('late')), removePendingSnapshot(page)]);
        expect(await read()).toBeUndefined();
      });

      it('a write that is not wanted any more lands nowhere, and leaves the later one alone', async () => {
        expect(await writePendingSnapshot(page, snapshot('unwanted'), () => false)).toBe(false);
        expect(await read()).toBeUndefined();
        let wanted = true;
        const older = writePendingSnapshot(page, snapshot('older'), () => {
          const now = wanted;
          wanted = false; // replaced while the file is being written
          return now;
        });
        const newer = writePendingSnapshot(page, snapshot('newer'));
        expect(await older).toBe(false);
        expect(await newer).toBe(true);
        expect(await read()).toBe('newer');
      });

      it('a removal up to a room number leaves a later one, and one it cannot read, alone', async () => {
        const removed = async (epoch: number | undefined, maxEpoch: number) => {
          await writePendingSnapshot(page, { ...snapshot('kept'), epoch });
          await removePendingSnapshot(page, { maxEpoch });
          return !(await localFile(page));
        };
        expect([await removed(6, 5), await removed(6, 6), await removed(6, 7), await removed(undefined, 0)]).toEqual([false, true, true, true]);
        const file = pendingSnapshotPath(page);
        await writePendingSnapshot(page, { ...snapshot('kept'), epoch: 6 });
        await fs.chmod(file, 0o000);
        await removePendingSnapshot(page, { maxEpoch: 7 });
        expect(await localFile(page)).toBe(true);
        await fs.chmod(file, 0o600);
        await fs.writeFile(file, 'damaged', 'utf8');
        await removePendingSnapshot(page, { maxEpoch: 0 });
        expect(await localFile(page)).toBe(false);
      });

      it('only the server\'s own user can read it, also in a folder that was open to others', async () => {
        await writePendingSnapshot(page, snapshot('first'));
        const file = pendingSnapshotPath(page);
        const mode = async (p: string) => ((await fs.stat(p)).mode & 0o777).toString(8);
        await fs.chmod(path.dirname(file), 0o755);
        await fs.chmod(file, 0o644);
        await writePendingSnapshot(page, snapshot('second'));
        expect([await mode(path.dirname(file)), await mode(file)]).toEqual(['700', '600']);
      });
    });

    it.each([
      { what: 'cut short', damage: (raw: string) => raw.slice(0, raw.length / 2) },
      { what: 'empty', damage: () => '' },
      { what: 'with other bytes', damage: (raw: string) => raw.replace(/"state":"..../, '"state":"AAAA') },
      { what: 'of another version', damage: (raw: string) => raw.replace('"version":1', '"version":2') },
      { what: 'with an epoch that is no room number', damage: (raw: string) => raw.replace(/"epoch":\d+/, '"epoch":-1') },
      { what: 'with a field of another type', damage: (raw: string) => raw.replace(/"version":1,(?:"indexBehind":\w+,)?/, '"version":1,"indexBehind":"yes",').replace(/,"indexBehind":(?:true|false)/, '') },
    ])('a local snapshot $what is ignored: the page opens from its file', async ({ damage }) => {
      const { create, edit, ofRoom, after } = kinds.table;
      const id = await create();
      await outage(id, edit);
      const file = pendingSnapshotPath(id);
      await fs.writeFile(file, damage(await fs.readFile(file, 'utf8')), 'utf8');
      expect(ofRoom(await liveRoom(id))).toEqual(after);
      expect(vi.mocked(console.warn).mock.calls.map(([text]) => String(text))).toContain(`[collab] ignoring the local snapshot of page ${id}:`);
      expect(await localFile(id)).toBe(false);
      await closeRoom(id);
    });

    it('a direct change of the closed page before the tab is back goes on top of the local snapshot', async () => {
      const doc = await kinds.doc.create();
      const docTab = await outage(doc, kinds.doc.edit);
      await collab.editDocBody(doc, '# Tab\n\nbase\ntyped in the outage\nvia api\n');
      const docRoom = await liveRoom(doc);
      sync(docRoom, docTab);
      expect(docRoom.getText('content').toString()).toBe('# Tab\n\nbase\ntyped in the outage\nvia api\n');
      await closeRoom(doc);

      const id = await kinds.table.create();
      const tab = await outage(id, kinds.table.edit);
      await tables.updateRowCells(id, 'r0000002', { owner: 'via api' });
      const room = await liveRoom(id);
      sync(room, tab);
      expect(kinds.table.ofRoom(room)).toEqual(kinds.table.after);
      expect(owners(room)).toEqual(['sk', 'via api', 'new']);
      await closeRoom(id);
    });

    it('a page or a space that is deleted takes its local snapshot along', async () => {
      const id = await kinds.doc.create();
      await outage(id, kinds.doc.edit);
      expect(await localFile(id)).toBe(true);
      await storage.deletePage(id, null, allowDelete);
      expect(await localFile(id)).toBe(false);

      const other = (await storage.createSpace(`Outage Space ${Date.now()}`, null)).slug;
      const page = await storage.createPage({ space: other, parentPath: '', title: 'Going', kind: 'doc' });
      await outage(page.id, kinds.doc.edit);
      expect(await localFile(page.id)).toBe(true);
      await storage.deleteSpace(other);
      expect(await localFile(page.id)).toBe(false);
      await deleteTestSpace(other);
    });

    it('in cluster mode no local snapshot is written, read or removed', async () => {
      const { create, edit } = kinds.doc;
      const mode = vi.spyOn(cluster, 'isClusterMode');
      mode.mockReturnValue(true);
      await writePendingSnapshot('cluster-page', { state: new Uint8Array([0, 0]), fileHash: 'hash' });
      expect(await localFile('cluster-page')).toBe(false);
      mode.mockReturnValue(false);
      const id = await create();
      await outage(id, edit);
      mode.mockReturnValue(true);
      expect(await readPendingSnapshot(id)).toBeUndefined();
      await removePendingSnapshot(id);
      mode.mockReturnValue(false);
      expect(await localFile(id)).toBe(true);
      await liveRoom(id);
      await closeRoom(id);
    });
  });

  describe('an index update the database will always refuse', () => {
    /** More distinct words than a tsvector holds (1 MB): PostgreSQL answers 54000 every time. */
    const words = Array.from({ length: 160_000 }, (_, i) => `w${i.toString(36)}`).join(' ');
    // In a space of their own: every later scan of the shared one would read these pages again.
    const shared = { space: '' };
    beforeAll(async () => {
      shared.space = space;
      space = (await storage.createSpace(`Too Long ${Date.now()}`, null)).slug;
    });
    afterAll(async () => {
      await deleteTestSpace(space);
      space = shared.space;
    });
    const refuseBoardDate = () =>
      vi.spyOn(db, 'query').mockImplementation((async (sql: string, params?: unknown[]) => {
        if (/UPDATE pages_index SET updated_at/.test(sql)) throw Object.assign(new Error('program limit exceeded (test)'), { code: '54000' });
        return realQuery(sql, params);
      }) as never);

    it.each([
      { kind: 'doc', create: () => newPage('Too Long', '# Too Long\n\nbase\n'), edit: (room: Y.Doc) => room.getText('content').insert(room.getText('content').length, words), refuse: () => undefined },
      { kind: 'table', create: () => newTable('Too Long Table'), edit: (room: Y.Doc) => room.transact(() => collab.tableRoots(room).head.insert(0, `${words}\n\n`)), refuse: () => undefined },
      {
        kind: 'board',
        create: async () => (await storage.createPage({ space, parentPath: '', title: 'Too Long Board', kind: 'board' })).id,
        edit: (room: Y.Doc) => room.transact(() => collab.boardRoots(room).elements.set('b', { id: 'b', type: 'rectangle', x: 0, y: 0, width: 10, height: 10, index: 'a0', version: 1, isDeleted: false } as ExcalidrawElement)),
        refuse: refuseBoardDate,
      },
    ])('$kind: it is logged and given up; the file and the snapshot are stored, and nothing is kept or tried again', async ({ create, edit, refuse }) => {
      const id = await create();
      const room = await liveRoom(id);
      edit(room);
      vi.clearAllTimers();
      refuse();
      expect(await collab.persistDoc(id, room)).toBe(true); // nothing for the writer to retry
      edit(room);
      await closeRoom(id);
      const refusals = vi.mocked(console.error).mock.calls.filter(([text]) => /index update .* refused/.test(String(text)));
      expect(refusals.length).toBeGreaterThan(0);

      const opened = vi.spyOn(storage, 'getEntry');
      await collab.retryKeptStates();
      expect(opened).not.toHaveBeenCalled();
      const { marker, pending } = await hashes(id);
      expect(pending).toBeNull();
      expect(marker).not.toBeNull();
      const stored = YCjs.decodeStateVector(YCjs.encodeStateVector(await liveRoom(id)));
      for (const [client, clock] of YCjs.decodeStateVector(YCjs.encodeStateVector(room))) expect(stored.get(client)).toBe(clock);
      await closeRoom(id);
    });

    it('a table whose refused update was left pending in its row opens without owing it again', async () => {
      const id = await newTable('Too Long Row');
      const room = await liveRoom(id);
      room.transact(() => collab.tableRoots(room).head.insert(0, `${words}\n\n`));
      cutDatabase(MARKER_STEP);
      await closeRoom(id);
      collab.clearRoomsAfterFlush();
      restoreDatabase();
      expect((await hashes(id)).pending).not.toBeNull();
      await liveRoom(id);
      expect((await hashes(id)).pending).toBeNull();
      await closeRoom(id);
    });
  });

  describe('epoch ordering of the rooms of a page', () => {
    it('a second wait that runs out on the same superseded room does not put its old state back over a later session', async () => {
      const id = await newPage('W1 Second Timeout', '# W\n\nbase\n');
      const r1 = await liveRoom(id);
      r1.getText('content').insert(r1.getText('content').length, 'typed\n');
      const hung = hangFirst(SNAPSHOT_STEP);
      const closing1 = closeRoom(id);
      await vi.waitFor(() => expect(hung.reached()).toBe(true)); // the closing room's write is the one that hangs
      const opening2 = liveRoom(id);
      await vi.advanceTimersByTimeAsync(1_500);
      const r2 = await opening2;
      r2.getText('content').insert(r2.getText('content').length, 'newer\n');
      await withFileStepFailing(id, () => closeRoom(id)); // snapshot stored, file write fails
      const opening3 = liveRoom(id);
      await vi.advanceTimersByTimeAsync(1_500);
      const r3 = await opening3;
      const text = r3.getText('content').toString();
      hung.release();
      await closing1;
      restoreDatabase();
      await closeRoom(id);
      const file = await storage.readFreshDocBody(id);
      expect(text).toBe('# W\n\nbase\ntyped\nnewer\n');
      expect(file).toBe('# W\n\nbase\ntyped\nnewer\n');
    });

      it('a page opened at the moment a late save lands does not resume the late (older) state', async () => {
      const id = await newPage('W2 Open While Landing', '# W\n\nbase\n');
      const r1 = await liveRoom(id);
      r1.getText('content').insert(r1.getText('content').length, 'typed\n');
      const hung = hangFirst(SNAPSHOT_STEP);
      const closing1 = closeRoom(id);
      await vi.waitFor(() => expect(hung.reached()).toBe(true));
      const opening2 = liveRoom(id);
      await vi.advanceTimersByTimeAsync(1_500);
      const r2 = await opening2;
      r2.getText('content').insert(r2.getText('content').length, 'newer\n');
      await closeRoom(id); // saved fine: file and row hold 'newer'
      hung.release(); // the late write reaches the database ...
      const r3 = await liveRoom(id); // ... as the page is opened again
      const text = r3.getText('content').toString();
      await closing1;
      restoreDatabase();
      await vi.advanceTimersByTimeAsync(2_000);
      await closeRoom(id);
      const both = '# W\n\nbase\ntyped\nnewer\n';
      expect(text).toBe(both);
      expect(await storage.readFreshDocBody(id)).toBe(both);
    });

  it('the late write of a superseded room lands nowhere: the row holds the newer state with nothing in memory to repair it', async () => {
      const id = await newPage('Epoch Row', '# E\n\nbase\n');
      const r1 = await liveRoom(id);
      r1.getText('content').insert(r1.getText('content').length, 'typed\n');
      const hung = hangFirst(SNAPSHOT_STEP);
      const closing1 = closeRoom(id);
      await vi.waitFor(() => expect(hung.reached()).toBe(true));
      const opening2 = liveRoom(id);
      await vi.advanceTimersByTimeAsync(1_500);
      const r2 = await opening2;
      r2.getText('content').insert(r2.getText('content').length, 'newer\n');
      await closeRoom(id);
      hung.release();
      await closing1;
      restoreDatabase();
      const both = '# E\n\nbase\ntyped\nnewer\n';
      // Read straight from the database, as a restarted process would find it.
      const row = await collab.loadSnapshotRow(id);
      const stored = new Y.Doc();
      Y.applyUpdate(stored, row!.snapshot);
      expect(stored.getText('content').toString()).toBe(both);
      expect(await hashes(id)).toEqual({ marker: collab.docHash(both), pending: null });
      expect(await storage.readFreshDocBody(id)).toBe(both);
    });

    it('a snapshot-only write of a superseded room (a close during a pause) lands nowhere either', async () => {
      const id = await newPage('Epoch Snapshot Only', '# E\n\nbase\n');
      const r1 = await liveRoom(id);
      r1.getText('content').insert(r1.getText('content').length, 'typed\n');
      let hung!: ReturnType<typeof hangFirst>;
      let closing1!: Promise<void>;
      await collab.withSpaceSavesPaused(space, async () => {
        hung = hangFirst(SNAPSHOT_STEP); // armed once the pause has settled the writers
        closing1 = closeRoom(id); // stores only its snapshot, and that write hangs
        await vi.waitFor(() => expect(hung.reached()).toBe(true));
      });
      const opening2 = liveRoom(id);
      await vi.advanceTimersByTimeAsync(1_500);
      const r2 = await opening2;
      r2.getText('content').insert(r2.getText('content').length, 'newer\n');
      await closeRoom(id);
      hung.release();
      await closing1;
      restoreDatabase();
      const both = '# E\n\nbase\ntyped\nnewer\n';
      const row = await collab.loadSnapshotRow(id);
      const stored = new Y.Doc();
      Y.applyUpdate(stored, row!.snapshot);
      expect(stored.getText('content').toString()).toBe(both);
      expect(await storage.readFreshDocBody(id)).toBe(both);
    });

    it('a write numbered lower than the row is refused, a higher one applies, and rows from before the migration (epoch 0) give way', async () => {
      const id = await newPage('Epoch Rule', '# E\n\nbase\n');
      await realQuery("INSERT INTO ydoc_state (page_id, snapshot, room_epoch) VALUES ($1, $2, 0)", [id, Buffer.from(Y.encodeStateAsUpdate(new Y.Doc()))]);
      const first = new Y.Doc();
      first.getText('content').insert(0, 'first');
      expect(await collab.storeSnapshot(id, first)).toBe(true); // a doc that is no room takes a fresh, higher number
      const [{ room_epoch }] = await realQuery<{ room_epoch: string }>('SELECT room_epoch::text FROM ydoc_state WHERE page_id = $1', [id]);
      expect(Number(room_epoch)).toBeGreaterThan(0);
      await realQuery('UPDATE ydoc_state SET room_epoch = room_epoch + 1000000 WHERE page_id = $1', [id]);
      const second = new Y.Doc();
      second.getText('content').insert(0, 'second');
      // A fresh number from the sequence is still lower than the raised row: refused.
      expect(await collab.storeSnapshot(id, second)).toBe(false);
    });

  });

  it('a page opened between the end of the pause and the merge into its closed room waits for the save instead of getting a fork applied', async () => {
    const id = await newPage('Open After Pause', '# M\n\nbase\n');
    const room = await liveRoom(id);
    room.getText('content').insert(room.getText('content').length, 'local\n');
    await collab.flushDoc(id);
    const entry = await storage.requireEntry(id);
    const rel = path.posix.join(storage.getRootPath(space), entry.relPath);
    const merged = (await fs.readFile(entry.absPath, 'utf8')).replace('base\n', 'base from remote\n');
    mockSync(id, merged, { merge: async () => {
      await fs.writeFile(entry.absPath, merged, 'utf8');
      room.getText('content').insert(room.getText('content').length, 'typed during merge\n');
      const saving = yws.getPersistence().writeState(id, room).then(() => room.destroy());
      yws.docs.delete(id);
      await saving;
    } }, rel);
    let calls = 0;
    let opening: Promise<Y.Doc> | undefined;
    vi.spyOn(git, 'filesChangedBetween').mockImplementation((async () => {
      calls += 1;
      if (calls === 3) opening = liveRoom(id); // the pause is over; the closed room is not merged and saved yet
      return [rel];
    }) as never);
    expect((await gitSync.performSync(space)).lastError).toBeNull();
    const reopened = await opening!;
    const expected = '# M\n\nbase from remote\nlocal\ntyped during merge\n';
    expect(reopened.getText('content').toString()).toBe(expected);
    expect(await backups(id)).toBe(0);
    await closeRoom(id);
    expect(await storage.readFreshDocBody(id)).toBe(expected);
  });

  it('a merge that cannot be applied to a page closed during it leaves the merged file and keeps the room text in the backup', async () => {
    const id = await newPage('Merge Reconcile Fails', '# M\n\nbase\n');
    const room = await liveRoom(id);
    await collab.flushDoc(id);
    const entry = await storage.requireEntry(id);
    const rel = path.posix.join(storage.getRootPath(space), entry.relPath);
    const merged = (await fs.readFile(entry.absPath, 'utf8')).replace('base\n', 'base from remote\n');
    mockSync(id, merged, { merge: async () => {
      await fs.writeFile(entry.absPath, merged, 'utf8');
      room.getText('content').insert(room.getText('content').length, 'typed during merge\n');
      const saving = yws.getPersistence().writeState(id, room).then(() => room.destroy());
      yws.docs.delete(id);
      await saving;
    } }, rel);
    vi.spyOn(git, 'showFileAt').mockRejectedValue(new Error('git show failed (test)'));
    // The merge cannot be applied from the file on disk either (inside the pause it is tried first).
    vi.spyOn(collab, 'reconcileLiveRoomAfterMerge').mockImplementation(() => {
      throw new Error('reconcile failed (test)');
    });
    expect((await gitSync.performSync(space)).lastError).toBeNull();
    expect(await storage.readFreshDocBody(id)).toBe('# M\n\nbase from remote\n');
    const saved = await realQuery<{ body: string }>('SELECT body FROM page_text_backups WHERE page_id = $1', [id]);
    expect(saved.map((b) => b.body).join('\n')).toContain('typed during merge');
    const reopened = await liveRoom(id);
    expect(reopened.getText('content').toString()).toBe('# M\n\nbase from remote\n');
    await closeRoom(id);
  });

  it('a page closed during a merge whose git show fails gets the merge from the file on disk, and keeps what it typed', async () => {
    const id = await newPage('Closed Disk Fallback', '# M\n\nbase\n');
    const room = await liveRoom(id);
    await collab.flushDoc(id);
    const entry = await storage.requireEntry(id);
    const rel = path.posix.join(storage.getRootPath(space), entry.relPath);
    const merged = (await fs.readFile(entry.absPath, 'utf8')).replace('base\n', 'base from remote\n');
    mockSync(id, merged, { merge: async () => {
      await fs.writeFile(entry.absPath, merged, 'utf8');
      room.getText('content').insert(room.getText('content').length, 'typed during merge\n');
      const saving = yws.getPersistence().writeState(id, room).then(() => room.destroy());
      yws.docs.delete(id);
      await saving;
    } }, rel);
    vi.spyOn(git, 'showFileAt').mockRejectedValue(new Error('git show failed (test)'));
    expect((await gitSync.performSync(space)).lastError).toBeNull();
    expect(await storage.readFreshDocBody(id)).toBe('# M\n\nbase from remote\ntyped during merge\n');
  });
});
