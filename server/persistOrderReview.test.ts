/**
 * Second review of #79: a kept room state that a newer one must replace, a hung
 * final save of a room that a reopened room has superseded, shutdown, boards and
 * the pause of a sync. Real PG and real files; database cuts are a `query` spy.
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

describe('persist order, second review', () => {
  beforeAll(() => collab.initCollab());
  beforeEach(() => collab.setClosingWaitMsForTests(1_000));
  afterEach(() => collab.setClosingWaitMsForTests(15_000));

  it('a hung close of a room resumed from a kept state keeps its newer text for the reopen', async () => {
    const id = await newPage('Stale Kept', '# S\n\nbase\n');
    const r0 = await liveRoom(id);
    r0.getText('content').insert(r0.getText('content').length, 'k1\n');
    cutDatabase(/./, { from: true });
    await closeRoom(id); // kept K1
    restoreDatabase();
    cutDatabase(SNAPSHOT_STEP); // the database answers, but ydoc_state writes fail
    const r1 = await liveRoom(id);
    expect(r1.getText('content').toString()).toBe('# S\n\nbase\nk1\n');
    r1.getText('content').insert(r1.getText('content').length, 'k2\n');
    restoreDatabase();
    const hung = hangDatabase(SNAPSHOT_STEP);
    const closing = closeRoom(id);
    await vi.advanceTimersByTimeAsync(0);
    const opening = liveRoom(id);
    await vi.advanceTimersByTimeAsync(1_500);
    const r2 = await opening;
    const reopenedText = r2.getText('content').toString();
    hung.release();
    await closing;
    restoreDatabase();
    await closeRoom(id);
    const finalFile = await storage.readFreshDocBody(id);
    expect(reopenedText).toBe('# S\n\nbase\nk1\nk2\n');
    expect(finalFile).toBe('# S\n\nbase\nk1\nk2\n');
  });

  it('the late final save of a room that timed out does not overwrite the reopened room\'s newer file', async () => {
    const id = await newPage('Late Save', '# L\n\nbase\n');
    const r1 = await liveRoom(id);
    r1.getText('content').insert(r1.getText('content').length, 'typed\n');
    const hung = hangFirst(SNAPSHOT_STEP);
    const closing = closeRoom(id);
    // The closing room's snapshot write is the one that hangs, not the reopened room's.
    await vi.waitFor(() => expect(hung.reached()).toBe(true));
    const opening = liveRoom(id);
    await vi.advanceTimersByTimeAsync(1_500);
    const r2 = await opening;
    r2.getText('content').insert(r2.getText('content').length, 'newer\n');
    await collab.flushDoc(id);
    const afterR2 = await storage.readFreshDocBody(id);
    hung.release();
    await closing;
    // The reopened room rewrites its snapshot at once.
    await vi.waitFor(async () => {
      const row = await collab.loadSnapshotRow(id);
      const doc = new Y.Doc();
      Y.applyUpdate(doc, row!.snapshot);
      expect(doc.getText('content').toString()).toBe('# L\n\nbase\ntyped\nnewer\n');
    });
    restoreDatabase();
    const afterLate = await storage.readFreshDocBody(id);
    const row = await collab.loadSnapshotRow(id);
    const stored = new Y.Doc();
    Y.applyUpdate(stored, row!.snapshot);
    expect(afterLate).toBe('# L\n\nbase\ntyped\nnewer\n');
    expect(stored.getText('content').toString()).toBe('# L\n\nbase\ntyped\nnewer\n');
    await closeRoom(id);
  });

  it('a superseded room whose late final save fails does not keep its stale state over the reopened room', async () => {
    const id = await newPage('Late Fail', '# F\n\nbase\n');
    const r1 = await liveRoom(id);
    r1.getText('content').insert(r1.getText('content').length, 'typed\n');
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
    const opening = liveRoom(id);
    await vi.advanceTimersByTimeAsync(1_500);
    const r2 = await opening;
    r2.getText('content').insert(r2.getText('content').length, 'newer\n');
    await collab.flushDoc(id);
    fail();
    await closing;
    restoreDatabase();
    await closeRoom(id);
    expect(await storage.readFreshDocBody(id)).toBe('# F\n\nbase\ntyped\nnewer\n');
    const reopened = await liveRoom(id);
    expect(reopened.getText('content').toString()).toBe('# F\n\nbase\ntyped\nnewer\n');
    await closeRoom(id);
  });

  it('the last save of a closing room writes its file even when the page lookup fails', async () => {
    const id = await newPage('Outage File', '# O\n\nbase\n');
    const room = await liveRoom(id);
    room.getText('content').insert(room.getText('content').length, 'typed during outage\n');
    cutDatabase(/./, { from: true });
    await closeRoom(id);
    restoreDatabase();
    // From the entry the room was opened with, without the database.
    expect(await storage.readFreshDocBody(id)).toBe('# O\n\nbase\ntyped during outage\n');
    const reopened = await liveRoom(id);
    expect(reopened.getText('content').toString()).toBe('# O\n\nbase\ntyped during outage\n');
    await closeRoom(id);
  });

  it('shutdown gives each kept state one more try before the process goes', async () => {
    const id = await newPage('Kept At Shutdown', '# K\n\nbase\n');
    const room = await liveRoom(id);
    room.getText('content').insert(room.getText('content').length, 'typed\n');
    cutDatabase(SNAPSHOT_STEP);
    await withFileStepFailing(id, () => closeRoom(id)); // neither step took: the state is kept in memory
    restoreDatabase();
    expect(await storage.readFreshDocBody(id)).toBe('# K\n\nbase\n');
    await collab.settleForShutdown(5_000);
    expect(await storage.readFreshDocBody(id)).toBe('# K\n\nbase\ntyped\n');
    const row = await collab.loadSnapshotRow(id);
    expect(row!.fileBodySha256).toBe(collab.docHash('# K\n\nbase\ntyped\n'));
  });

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
    vi.spyOn(git, 'listConflictedFiles').mockResolvedValue([] as never);
    vi.spyOn(git, 'readConflictLedger').mockResolvedValue([] as never);
    vi.spyOn(git, 'writeConflictLedger').mockResolvedValue(undefined as never);
    vi.spyOn(git, 'filesDifferingFromRemote').mockResolvedValue([] as never);
    vi.spyOn(git, 'push').mockResolvedValue(undefined as never);
    vi.spyOn(git, 'aheadBehind').mockResolvedValue({ ahead: 0, behind: 0 });
    void id;
  }

  it('a room closing during a sync merge has the merge applied to its state, and keeps what it typed meanwhile', async () => {
    const id = await newPage('Merge Closed', '# M\n\nbase\n');
    const room = await liveRoom(id);
    room.getText('content').insert(room.getText('content').length, 'local\n');
    await collab.flushDoc(id);
    const entry = await storage.requireEntry(id);
    const rel = path.posix.join(storage.getRootPath(space), entry.relPath);
    const merged = (await fs.readFile(entry.absPath, 'utf8')).replace('base\n', 'base from remote\n');
    mockSync(id, merged, {
      merge: async () => {
        await fs.writeFile(entry.absPath, merged, 'utf8');
        room.getText('content').insert(room.getText('content').length, 'typed during merge\n');
        await closeRoom(id);
      },
    }, rel);
    expect((await gitSync.performSync(space)).lastError).toBeNull();
    const expected = '# M\n\nbase from remote\nlocal\ntyped during merge\n';
    expect(await storage.readFreshDocBody(id)).toBe(expected);
    expect(await backups(id)).toBe(0);
    const reopened = await liveRoom(id);
    expect(reopened.getText('content').toString()).toBe(expected);
    await closeRoom(id);
  });

  it('open rooms keep saving while the fetch runs: the pause starts with the merge', async () => {
    const id = await newPage('Fetch Saves', '# F\n\nbase\n');
    const room = await liveRoom(id);
    const entry = await storage.requireEntry(id);
    const rel = path.posix.join(storage.getRootPath(space), entry.relPath);
    let savedDuringFetch = '';
    mockSync(id, '# F\n\nbase\n', {
      fetch: async () => {
        room.getText('content').insert(room.getText('content').length, 'typed during fetch\n');
        await collab.flushDoc(id);
        savedDuringFetch = await storage.readFreshDocBody(id);
      },
      merge: async () => undefined,
    }, rel);
    await gitSync.performSync(space);
    expect(savedDuringFetch).toBe('# F\n\nbase\ntyped during fetch\n');
    await closeRoom(id);
  });

  describe('boards', () => {
    function element(id: string, x: number): ExcalidrawElement {
      return {
        id, type: 'rectangle', x, y: 0, width: 100, height: 80, angle: 0, strokeColor: '#1e1e1e', backgroundColor: 'transparent',
        fillStyle: 'solid', strokeWidth: 1, strokeStyle: 'solid', roughness: 0, opacity: 100, groupIds: [], frameId: null, index: 'a0',
        roundness: null, seed: 1, version: 1, versionNonce: 1, isDeleted: false, boundElements: null, updated: 1, link: null, locked: false,
      } as ExcalidrawElement;
    }
    const sceneOf = (elements: ExcalidrawElement[]): ExcalidrawScene => ({ type: 'excalidraw', version: 2, source: 'test', elements, appState: { viewBackgroundColor: '#ffffff' }, files: {} });
    async function newBoard(title: string): Promise<{ id: string; abs: string }> {
      const page = await storage.createPage({ space, parentPath: '', title, kind: 'board' });
      await storage.writeBoardSvg(page.id, renderSceneSvg(sceneOf([element('a', 0)])), true);
      return { id: page.id, abs: (await storage.requireEntry(page.id)).absPath };
    }
    const scenePayload = async (abs: string): Promise<ExcalidrawScene> => decodeScenePayload(extractScenePayload(await fs.readFile(abs, 'utf8'))!);

    it('a board closing during a reset or a merge does not write its old scene over the new file', async () => {
      const { id, abs } = await newBoard('Board Paused');
      const room = await liveRoom(id);
      const roots = collab.boardRoots(room);
      room.transact(() => roots.elements.set('b', { ...element('b', 200), version: 3 }));
      const fromGit = renderSceneSvg(sceneOf([element('a', 0), element('g', 400)]));
      await collab.withSpaceSavesPaused(space, async () => {
        await fs.writeFile(abs, fromGit, 'utf8'); // what a reset or a merge writes
        await closeRoom(id);
      });
      expect(await fs.readFile(abs, 'utf8')).toBe(fromGit);
      expect((await scenePayload(abs)).elements.map((e) => e.id)).toEqual(['a', 'g']);
    });

    it('an open board does not write while the pause lasts, and does after it', async () => {
      const { id, abs } = await newBoard('Board Open Paused');
      const room = await liveRoom(id);
      room.transact(() => collab.boardRoots(room).elements.set('b', { ...element('b', 200), version: 3 }));
      const before = await fs.readFile(abs, 'utf8');
      await collab.withSpaceSavesPaused(space, async () => {
        await collab.flushDoc(id);
        expect(await fs.readFile(abs, 'utf8')).toBe(before);
      });
      await collab.flushDoc(id);
      expect((await scenePayload(abs)).elements.map((e) => e.id)).toContain('b');
      await closeRoom(id);
    });
  });

  it('an internal reader of a page waits for its closing room instead of reading the file before the last save', async () => {
    const id = await newPage('Reader Waits', '# R\n\nbase\n');
    const room = await liveRoom(id);
    room.getText('content').insert(room.getText('content').length, 'typed\n');
    // The file step waits behind a snapshot step that is slow to answer.
    const slow = hangDatabase(SNAPSHOT_STEP);
    const closing = closeRoom(id);
    await vi.advanceTimersByTimeAsync(0);
    let text: string | undefined;
    const reading = proposals.currentText(id).then((v) => (text = v));
    await new Promise((resolve) => setImmediate(resolve));
    expect(text).toBeUndefined(); // not read yet
    slow.release();
    await closing;
    await reading;
    restoreDatabase();
    expect(text).toBe('# R\n\nbase\ntyped\n');
  });

  it('saves held back by a pause are not counted as failures, and a pause does not wait for other spaces', async () => {
    const id = await newPage('Pause Not Failure', '# P\n\nbase\n');
    const room = await liveRoom(id);
    await collab.withSpaceSavesPaused(space, async () => {
      for (let i = 0; i < 12; i++) {
        room.getText('content').insert(room.getText('content').length, `${i}\n`);
        await collab.flushDoc(id);
      }
    });
    expect(console.error).not.toHaveBeenCalledWith(expect.stringContaining('giving up writing page'));
    expect(await storage.readFreshDocBody(id)).toBe('# P\n\nbase\n');
    await collab.flushDoc(id); // the pause's end rescheduled the writer; this is its run
    expect(await storage.readFreshDocBody(id)).toContain('11\n');
    await closeRoom(id);

    // A writer of another space that never settles does not hold this space's pause.
    const other = (await storage.createSpace(`Other ${Date.now()}`, null)).slug;
    try {
      const page = await storage.createPage({ space: other, parentPath: '', title: 'Other Page', kind: 'doc' });
      const otherRoom = await liveRoom(page.id);
      const slow = hangDatabase(SNAPSHOT_STEP);
      otherRoom.getText('content').insert(otherRoom.getText('content').length, 'x');
      const flushing = collab.flushDoc(page.id);
      await vi.advanceTimersByTimeAsync(0);
      let paused = false;
      await collab.withSpaceSavesPaused(space, async () => {
        paused = true;
      });
      expect(paused).toBe(true);
      slow.release();
      await flushing;
      restoreDatabase();
      await closeRoom(page.id);
    } finally {
      await deleteTestSpace(other);
    }
  });

  describe('kept states that cannot be saved', () => {
    it('the text of a page deleted meanwhile goes to the backup, not away', async () => {
      const id = await newPage('Gone Kept', '# G\n\nbase\n');
      const room = await liveRoom(id);
      room.getText('content').insert(room.getText('content').length, 'typed before deletion\n');
      cutDatabase(/./, { from: true });
      await closeRoom(id);
      restoreDatabase();
      await realQuery('DELETE FROM pages_index WHERE id = $1', [id]);
      await collab.retryKeptStates();
      const saved = await realQuery<{ body: string }>('SELECT body FROM page_text_backups WHERE page_id = $1', [id]);
      expect(saved.map((b) => b.body)).toEqual(['# G\n\nbase\ntyped before deletion\n']);
      expect(console.warn).toHaveBeenCalledWith(expect.stringContaining(`page ${id} is gone`));
      // Nothing is kept any more.
      await collab.retryKeptStates();
      expect(await backups(id)).toBe(1);
    });

    it('a board whose save is refused does not keep its state for ever', async () => {
      const page = await storage.createPage({ space, parentPath: '', title: 'Board Refused', kind: 'board' });
      const room = await liveRoom(page.id);
      room.transact(() => collab.boardRoots(room).elements.set('b', { id: 'b', type: 'rectangle', x: 1, y: 1, width: 10, height: 10, version: 2, versionNonce: 2, isDeleted: false, index: 'a0' } as never));
      cutDatabase(/./, { from: true });
      await closeRoom(page.id);
      restoreDatabase();
      const abs = (await storage.requireEntry(page.id)).absPath;
      await fs.writeFile(abs, `<<<<<<< HEAD\n${await fs.readFile(abs, 'utf8')}=======\nother\n>>>>>>> theirs\n`, 'utf8');
      await collab.retryKeptStates();
      expect(console.error).toHaveBeenCalledWith(expect.stringContaining(`board ${page.id}: the kept room state is dropped`));
      expect(collab.liveRoomIds()).not.toContain(page.id);
    });
  });

  it('a refusal for a page still saving is a 503 with Retry-After and a message that tells an MCP client what to do', async () => {
    const id = await newPage('Saving 503', '# S\n\nbase\n');
    const room = await liveRoom(id);
    room.getText('content').insert(room.getText('content').length, 'typed\n');
    const hung = hangDatabase(SNAPSHOT_STEP);
    const closing = closeRoom(id);
    await vi.advanceTimersByTimeAsync(0);
    const editing = collab.editDocBody(id, '# S\n\nreplaced\n').then(
      () => undefined,
      (err: unknown) => err,
    );
    await vi.advanceTimersByTimeAsync(1_500);
    const err = (await editing) as import('./errors.js').HttpError;
    expect(err).toMatchObject({ status: 503, code: 'page_saving' });
    const reply = httpErrorReply(err);
    expect(reply.headers).toEqual({ 'Retry-After': '5' });
    expect(reply.body).toEqual({ error: expect.stringMatching(/^the page is still being saved.*try the same call again/), code: 'page_saving' });
    expect(httpErrorReply(new (await import('./errors.js')).HttpError(404, 'x')).headers).toEqual({});
    hung.release();
    await closing;
    restoreDatabase();
  });

  it('a sync whose fetch fails still commits the local edits and reports the error', async () => {
    await newPage('Fetch Fails', '# F\n\nbase\n');
    const commit = vi.spyOn(git, 'commitAll').mockResolvedValue(undefined as never);
    vi.spyOn(git, 'hasRemote').mockResolvedValue(true);
    vi.spyOn(git, 'fetch').mockRejectedValue(new Error('could not resolve host'));
    const res = await gitSync.performSync(space);
    expect(res.status).toBe('error');
    expect(res.lastError).toContain('could not resolve host');
    expect(commit).toHaveBeenCalled();
  });

  it('a deletion typed in a room that closes (and is destroyed) during a merge is saved', async () => {
    const id = await newPage('X2 Merge Delete', '# M\n\nbase\nlong paragraph to delete\n');
    const room = await liveRoom(id);
    await collab.flushDoc(id);
    const entry = await storage.requireEntry(id);
    const rel = path.posix.join(storage.getRootPath(space), entry.relPath);
    const merged = (await fs.readFile(entry.absPath, 'utf8')).replace('base\n', 'base from remote\n');
    mockSync(id, merged, { merge: async () => {
      await fs.writeFile(entry.absPath, merged, 'utf8');
      const t = room.getText('content');
      t.delete(t.toString().indexOf('long paragraph'), 'long paragraph to delete\n'.length);
      const saving = yws.getPersistence().writeState(id, room).then(() => room.destroy());
      yws.docs.delete(id);
      await saving;
    } }, rel);
    expect((await gitSync.performSync(space)).lastError).toBeNull();
    expect(await storage.readFreshDocBody(id)).toBe('# M\n\nbase from remote\n');
  });

  it('a row deleted in a table room that closes during a merge is saved too', async () => {
    const id = await newTable('X2 Table Delete');
    const room = await liveRoom(id);
    await collab.flushDoc(id);
    const entry = await storage.requireEntry(id);
    const rel = path.posix.join(storage.getRootPath(space), entry.relPath);
    const merged = await fs.readFile(entry.absPath, 'utf8');
    mockSync(id, merged, { merge: async () => {
      room.transact(() => collab.tableRoots(room).rows.delete(1, 1));
      const saving = yws.getPersistence().writeState(id, room).then(() => room.destroy());
      yws.docs.delete(id);
      await saving;
    } }, rel);
    expect((await gitSync.performSync(space)).lastError).toBeNull();
    expect(parseTableFile(await tableFile(id))).toMatchObject({ rows: [{ values: { owner: 'sk' } }] });
    expect((parseTableFile(await tableFile(id)) as TableDoc).rows).toHaveLength(1);
  });

  it('a reload during the merge (the room closes and the page is opened again while paused) keeps the typing and does not double', async () => {
    const id = await newPage('Reload During Merge', '# M\n\nbase\n');
    const room = await liveRoom(id);
    room.getText('content').insert(room.getText('content').length, 'local\n');
    await collab.flushDoc(id);
    const entry = await storage.requireEntry(id);
    const rel = path.posix.join(storage.getRootPath(space), entry.relPath);
    const merged = (await fs.readFile(entry.absPath, 'utf8')).replace('base\n', 'base from remote\n');
    let r2: Y.Doc | undefined;
    mockSync(id, merged, { merge: async () => {
      await fs.writeFile(entry.absPath, merged, 'utf8');
      room.getText('content').insert(room.getText('content').length, 'typed during merge\n');
      const saving = yws.getPersistence().writeState(id, room).then(() => room.destroy());
      yws.docs.delete(id);
      await saving;
      r2 = await liveRoom(id); // the page is opened again while the pause is on
    } }, rel);
    expect((await gitSync.performSync(space)).lastError).toBeNull();
    const expected = '# M\n\nbase from remote\nlocal\ntyped during merge\n';
    expect(r2!.getText('content').toString()).toBe(expected);
    expect(await backups(id)).toBe(0);
    await collab.flushDoc(id);
    expect(await storage.readFreshDocBody(id)).toBe(expected);
    await closeRoom(id);
  });

  it('a page opened while the closed rooms of a merge are being saved waits for that save', async () => {
    const id = await newPage('Open During Closed Save', '# M\n\nbase\n');
    const room = await liveRoom(id);
    room.getText('content').insert(room.getText('content').length, 'typed\n');
    const saving = yws.getPersistence().writeState(id, room).then(() => room.destroy());
    yws.docs.delete(id);
    await saving;
    const hung = hangDatabase(SNAPSHOT_STEP);
    const closedSave = collab.saveClosedRooms(new Map([[id, room]]));
    await vi.advanceTimersByTimeAsync(0);
    let opened = false;
    const opening = liveRoom(id).then((r) => {
      opened = true;
      return r;
    });
    for (const until = Date.now() + 200; Date.now() < until; ) await new Promise((resolve) => setImmediate(resolve));
    expect(opened).toBe(false);
    hung.release();
    await closedSave;
    const reopened = await opening;
    restoreDatabase();
    expect(reopened.getText('content').toString()).toBe('# M\n\nbase\ntyped\n');
    await closeRoom(id);
  });

  it('shutdown waits for a retry of kept states that is already running, then tries what is left', async () => {
    const id = await newPage('Shutdown Waits', '# S\n\nbase\n');
    const room = await liveRoom(id);
    room.getText('content').insert(room.getText('content').length, 'typed\n');
    cutDatabase(SNAPSHOT_STEP);
    await withFileStepFailing(id, () => closeRoom(id)); // kept in memory
    restoreDatabase();
    // The run is stuck at its first look at the page, before any room is open: nothing else is there to wait for.
    const slow = hangDatabase(/FROM pages_index/);
    const running = collab.retryKeptStates();
    for (const until = Date.now() + 100; Date.now() < until; ) await new Promise((resolve) => setImmediate(resolve));
    let settled = false;
    const shutting = collab.settleForShutdown(5_000).then(() => (settled = true));
    for (const until = Date.now() + 200; Date.now() < until; ) await new Promise((resolve) => setImmediate(resolve));
    expect(settled).toBe(false); // it waits for the run in progress
    slow.release();
    await running;
    await shutting;
    restoreDatabase();
    expect(await storage.readFreshDocBody(id)).toBe('# S\n\nbase\ntyped\n');
  });

  it('the last save falls back on the entry as the index knew it at the last successful save, not on the one from the open', async () => {
    const id = await newPage('Old Slug Name', '# Old\n\nbase\n');
    const room = await liveRoom(id);
    const before = (await storage.requireEntry(id)).absPath;
    await storage.renamePageSlug(id, 'renamed-slug');
    const after = (await storage.requireEntry(id)).absPath;
    expect(after).not.toBe(before);
    room.getText('content').insert(room.getText('content').length, 'saved after rename\n');
    await collab.flushDoc(id);
    room.getText('content').insert(room.getText('content').length, 'last words\n');
    cutDatabase(/./, { from: true });
    await closeRoom(id);
    restoreDatabase();
    expect(await fs.readFile(after, 'utf8')).toContain('last words');
  });

  it('a last save by the remembered entry refuses to overwrite a file that is another page now', async () => {
    const a = await newPage('Hint A', '# A\n\nbase\n');
    const b = await newPage('Hint B', '# B\n\nbase\n');
    const entryA = await storage.requireEntry(a);
    const entryB = await storage.requireEntry(b);
    const bBefore = await fs.readFile(entryB.absPath, 'utf8');
    cutDatabase(/./, { from: true });
    await expect(storage.writeDocBodyIfChanged(a, '# A\n\nnew\n', undefined, undefined, { ...entryA, absPath: entryB.absPath })).rejects.toMatchObject({ status: 409 });
    restoreDatabase();
    expect(await fs.readFile(entryB.absPath, 'utf8')).toBe(bBefore);
  });

  it('sentinel: a destroyed room still takes updates and encodes its state, which the merge and the closed-room save rely on', () => {
    // True of yjs 13.6.x, which does not check isDestroyed in applyUpdate; a yjs upgrade that does breaks saveClosedRooms and
    // reconcileLiveRoomAfterMerge on closed rooms (see HANDOFF: persist order).
    const doc = new Y.Doc();
    doc.getText('content').insert(0, 'abc');
    const state = Y.encodeStateAsUpdate(doc);
    doc.destroy();
    const other = new Y.Doc();
    other.getText('content').insert(0, 'xyz');
    expect(() => Y.applyUpdate(doc, Y.encodeStateAsUpdate(other))).not.toThrow();
    expect(doc.getText('content').toString()).toContain('xyz');
    expect(doc.getText('content').toString()).toContain('abc');
    expect(Y.encodeStateAsUpdate(doc).length).toBeGreaterThanOrEqual(state.length);
  });

  it('a late close keeps the newer snapshot even when the second session\'s file write failed', async () => {
    const id = await newPage('Two sessions and a failed write', '# Text\n');
    const first = (await liveRoom(id)).getText('content');
    first.insert(first.length, '1\n');
    const blocked = hangFirst(SNAPSHOT_STEP);
    const closing = closeRoom(id);
    const expected = '# Text\n1\n2\n';
    try {
      await vi.waitFor(() => expect(blocked.reached()).toBe(true));
      const opening = liveRoom(id);
      await vi.advanceTimersByTimeAsync(1_500);
      const second = (await opening).getText('content');
      second.insert(second.length, '2\n');
      await withFileStepFailing(id, () => closeRoom(id));
      expect((await hashes(id)).pending).toBe(collab.docHash(expected));
    } finally {
      blocked.release();
      await closing;
      restoreDatabase();
    }
    const before = await storage.readFreshDocBody(id);
    expect(before).toBe('# Text\n');
    expect(await hashes(id)).toEqual({ marker: collab.docHash(before), pending: collab.docHash(expected) });
    const reopened = await liveRoom(id);
    expect(reopened.getText('content').toString()).toBe(expected);
    await closeRoom(id);
    expect(await storage.readFreshDocBody(id)).toBe(expected);
  });

  it('the service reads the latest snapshot before it checks a change of another row', async () => {
    const id = await newTable('Read before change');
    const room = await liveRoom(id);
    setOwner(room, 1, 'typed in the tab');
    await withFileStepFailing(id, () => closeRoom(id));
    expect((await hashes(id)).pending).toBeTruthy();
    const before = await tables.getTableSnapshot(id);
    expect(before.rows[1].values.owner).toBe('typed in the tab');
    expect((await hashes(id)).pending).toBeTruthy();
    await tables.updateRowCells(id, 'r0000001', { owner: 'API' });
    const after = await tables.getTableSnapshot(id);
    expect(after.rows.map((row) => row.values.owner)).toEqual(['API', 'typed in the tab']);
    const reopened = await liveRoom(id);
    expect(owners(reopened)).toEqual(['API', 'typed in the tab']);
    await closeRoom(id);
  });

  it('the service takes an outside change of the file made after the last snapshot into account', async () => {
    const id = await newTable('Outside edit');
    const room = await liveRoom(id);
    setOwner(room, 1, 'from the snapshot');
    await withFileStepFailing(id, () => closeRoom(id));
    const file = await storage.readFreshTableDoc(id);
    file.rows[1].values.owner = 'from the file';
    const entry = await storage.requireEntry(id);
    await fs.writeFile(entry.absPath, serializeTableFile(file), 'utf8');
    expect((await tables.getTableSnapshot(id)).rows[1].values.owner).toBe('from the file');
    await tables.updateRowCells(id, 'r0000001', { owner: 'API' });
    expect(owners(await liveRoom(id))).toEqual(['API', 'from the file']);
    await closeRoom(id);
  });

  it('a table closing before the merged file is written keeps the changes of different rows in the snapshot and the file', async () => {
    const id = await newTable('Independent rows');
    const room = await liveRoom(id);
    const entry = await storage.requireEntry(id);
    const remote = await storage.readFreshTableDoc(id);
    remote.rows[0].values.owner = 'Git';
    const merged = serializeTableFile(remote);
    mockSync(id, merged, {
      merge: async () => {
        setOwner(room, 1, 'tab');
        await closeRoom(id);
        room.destroy();
        await fs.writeFile(entry.absPath, merged, 'utf8');
      },
    }, path.posix.join(storage.getRootPath(space), entry.relPath));
    expect((await gitSync.performSync(space)).lastError).toBeNull();
    const saved = new Y.Doc();
    Y.applyUpdate(saved, (await collab.loadSnapshotRow(id))!.snapshot);
    expect(owners(saved)).toEqual(['Git', 'tab']);
    saved.destroy();
    expect((await storage.readFreshTableDoc(id)).rows.map((row) => row.values.owner)).toEqual(['Git', 'tab']);
  });
});
