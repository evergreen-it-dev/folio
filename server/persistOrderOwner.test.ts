/**
 * The owner's review of #79 (REVIEW-2026-12-18.md, items 1 to 4), each as described there. Real PG and real
 * files; database cuts are a `query` spy.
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
import * as proposals from './proposals.js';
import { httpErrorReply } from './errors.js';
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
