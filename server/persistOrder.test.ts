/**
 * Persist order of a document or table room (snapshot, file, marker), against real PG
 * and real files. Database cuts are a `query` spy that rejects matching
 * statements; a file-step failure is a read-only page directory.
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

describe('document save order', () => {
  it('stores the snapshot with the pending hash before writing the file, then promotes it to the marker', async () => {
    const id = await newPage('Ordered', '# Ordered\n\nbase\n');
    const { room, type } = await open(id);
    type('typed\n');
    const expected = '# Ordered\n\nbase\ntyped\n';
    const seenAtSnapshot: Array<{ file: string; pending: string | null }> = [];
    vi.spyOn(db, 'query').mockImplementation((async (sql: string, params?: unknown[]) => {
      const rows = await realQuery(sql, params);
      if (SNAPSHOT_STEP.test(sql)) seenAtSnapshot.push({ file: await storage.readFreshDocBody(id), pending: (await hashes(id)).pending });
      return rows;
    }) as never);

    expect(await collab.persistDoc(id, room)).toBe(true);
    expect(seenAtSnapshot).toEqual([{ file: '# Ordered\n\nbase\n', pending: collab.docHash(expected) }]);
    expect(await storage.readFreshDocBody(id)).toBe(expected);
    expect(await hashes(id)).toEqual({ marker: collab.docHash(expected), pending: null });
  });

  it('writes no file and changes no hash while every query fails from the snapshot step on, and the retry finishes once the database is back', async () => {
    const id = await newPage('Outage', '# Outage\n\nbase\n');
    const { room, type } = await open(id);
    const before = await hashes(id);
    type('during outage\n');

    cutDatabase(SNAPSHOT_STEP, { from: true });
    expect(await collab.persistDoc(id, room)).toBe(false);
    restoreDatabase();
    expect(await storage.readFreshDocBody(id)).toBe('# Outage\n\nbase\n');
    expect(await hashes(id)).toEqual(before);

    // The room's own writer retries on a timer.
    const { docs } = createRequire(import.meta.url)('y-websocket/bin/utils') as { docs: Map<string, Y.Doc> };
    docs.set(id, room);
    try {
      cutDatabase(SNAPSHOT_STEP, { from: true });
      await collab.flushDoc(id);
      restoreDatabase();
      expect(await storage.readFreshDocBody(id)).toBe('# Outage\n\nbase\n');
      // The retry timer, then the debounce: the run is in flight; settle waits for it without starting another.
      await vi.advanceTimersByTimeAsync(3_000);
      await collab.settleRoomsForSync(space);
      expect(await storage.readFreshDocBody(id)).toBe('# Outage\n\nbase\nduring outage\n');
      expect(await hashes(id)).toEqual({ marker: collab.docHash('# Outage\n\nbase\nduring outage\n'), pending: null });
    } finally {
      docs.delete(id);
    }
  });

  it('writes no file when only the snapshot step fails', async () => {
    const id = await newPage('Snapshot Cut', '# Snapshot Cut\n\nbase\n');
    const { room, type } = await open(id);
    type('typed\n');
    cutDatabase(SNAPSHOT_STEP);
    expect(await collab.persistDoc(id, room)).toBe(false);
    restoreDatabase();
    expect(await storage.readFreshDocBody(id)).toBe('# Snapshot Cut\n\nbase\n');
  });

  it('a file write that fails after the snapshot step keeps the room state on reopen and rewrites the file without a backup', async () => {
    const id = await newPage('Disk Full', '# Disk Full\n\nbase\n');
    const { room, type } = await open(id);
    type('typed\n');
    expect(await withFileStepFailing(id, () => collab.persistDoc(id, room))).toBe(false);
    expect(await hashes(id)).toEqual({ marker: collab.docHash('# Disk Full\n\nbase\n'), pending: collab.docHash('# Disk Full\n\nbase\ntyped\n') });

    const reopened = await reopen(id);
    expect(reopened.getText('content').toString()).toBe('# Disk Full\n\nbase\ntyped\n');
    await collab.flushDoc(id);
    expect(await storage.readFreshDocBody(id)).toBe('# Disk Full\n\nbase\ntyped\n');
    expect(await backups(id)).toBe(0);
  });

  it('a file written whose marker step failed is recognized by its pending hash on reopen and promoted', async () => {
    const id = await newPage('Marker Cut', '# Marker Cut\n\nbase\n');
    const { room, type } = await open(id);
    type('typed\n');
    const written = collab.docHash('# Marker Cut\n\nbase\ntyped\n');
    cutDatabase(MARKER_STEP);
    expect(await collab.persistDoc(id, room)).toBe(false);
    restoreDatabase();
    expect(await storage.readFreshDocBody(id)).toBe('# Marker Cut\n\nbase\ntyped\n');
    expect(await hashes(id)).toEqual({ marker: collab.docHash('# Marker Cut\n\nbase\n'), pending: written });
    expect(collab.docFileWins('# Marker Cut\n\nbase\ntyped\n', collab.docHash('# Marker Cut\n\nbase\n'), written)).toBe(false);

    const reopened = await reopen(id);
    expect(reopened.getText('content').toString()).toBe('# Marker Cut\n\nbase\ntyped\n');
    expect(await hashes(id)).toEqual({ marker: written, pending: null });
    expect(await backups(id)).toBe(0);
  });

  it('the next save of a room whose marker step failed promotes that file first, so its own failed file write still wins on reopen', async () => {
    const id = await newPage('Twice', '# Twice\n\nbase\n');
    const { room, type } = await open(id);
    type('first\n');
    cutDatabase(MARKER_STEP);
    expect(await collab.persistDoc(id, room)).toBe(false);
    restoreDatabase();

    type('second\n');
    expect(await withFileStepFailing(id, () => collab.persistDoc(id, room))).toBe(false);
    expect(await hashes(id)).toEqual({ marker: collab.docHash('# Twice\n\nbase\nfirst\n'), pending: collab.docHash('# Twice\n\nbase\nfirst\nsecond\n') });

    const reopened = await reopen(id);
    expect(reopened.getText('content').toString()).toBe('# Twice\n\nbase\nfirst\nsecond\n');
    await collab.flushDoc(id);
    expect(await storage.readFreshDocBody(id)).toBe('# Twice\n\nbase\nfirst\nsecond\n');
    expect(await backups(id)).toBe(0);
  });

  it('a file edited outside that matches neither hash wins over a cut save, and the room text is backed up', async () => {
    const id = await newPage('Outside', '# Outside\n\nbase\n');
    const { room, type } = await open(id);
    type('room only\n');
    expect(await withFileStepFailing(id, () => collab.persistDoc(id, room))).toBe(false);
    await storage.writeDocBody(id, '# Outside\n\nedited elsewhere\n');

    const reopened = await reopen(id);
    expect(reopened.getText('content').toString()).toBe('# Outside\n\nedited elsewhere\n');
    expect(await backups(id)).toBe(1);
    expect(await hashes(id)).toEqual({ marker: collab.docHash('# Outside\n\nedited elsewhere\n'), pending: null });
  });

  it('a snapshot row without a pending hash is decided by its marker alone; with neither hash the file wins', async () => {
    expect(collab.docFileWins('# A\n\nfile\n', null, null)).toBe(true);
    expect(collab.docFileWins('# A\n\nfile\n', collab.docHash('# A\n\nfile\n'), null)).toBe(false);
    expect(collab.docFileWins('# A\n\nfile\n', collab.docHash('# A\n\nother\n'), null)).toBe(true);

    const id = await newPage('Legacy', '# Legacy\n\nfile\n');
    const older = new Y.Doc();
    older.getText('content').insert(0, '# Legacy\n\nfile\nnewer room text\n');
    await collab.storeSnapshot(id, older, { marker: collab.docHash('# Legacy\n\nfile\n') });
    await realQuery('UPDATE ydoc_state SET pending_file_sha256 = NULL WHERE page_id = $1', [id]);
    expect((await reopen(id)).getText('content').toString()).toBe('# Legacy\n\nfile\nnewer room text\n');

    await realQuery('UPDATE ydoc_state SET file_body_sha256 = NULL, pending_file_sha256 = NULL WHERE page_id = $1', [id]);
    expect((await reopen(id)).getText('content').toString()).toBe('# Legacy\n\nfile\n');
  });

  it('a seatbelt refusal stores no snapshot and writes no file', async () => {
    const id = await newPage('Seatbelt', '# Seatbelt\n\na long body that a cold room must not shrink\n');
    const cold = new Y.Doc();
    cold.getText('content').insert(0, 'short');
    expect(await collab.persistDoc(id, cold)).toBe(true);
    expect(await collab.loadSnapshotRow(id)).toBeUndefined();
    expect(await storage.readFreshDocBody(id)).toBe('# Seatbelt\n\na long body that a cold room must not shrink\n');
  });
});

describe('an open that adopts the file records it, so a later cut save still wins', () => {
  async function typeFailReopen(id: string, room: Y.Doc, typed: string): Promise<string> {
    const text = room.getText('content');
    text.insert(text.length, typed);
    expect(await withFileStepFailing(id, () => collab.persistDoc(id, room))).toBe(false);
    return (await reopen(id)).getText('content').toString();
  }

  it('first seed from an empty file', async () => {
    const page = await storage.createPage({ space, parentPath: '', title: 'Empty Seed', kind: 'doc' });
    await fs.writeFile((await storage.requireEntry(page.id)).absPath, `---\nid: ${page.id}\n---\n`, 'utf8');
    const { room } = await open(page.id);
    expect(await hashes(page.id)).toEqual({ marker: collab.docHash(''), pending: null });
    expect(await typeFailReopen(page.id, room, 'typed into an empty page\n')).toBe('typed into an empty page\n');
  });

  it('an outside edit that won on open', async () => {
    const id = await newPage('Won', '# Won\n\nv1\n');
    await collab.persistDoc(id, (await open(id)).room);
    await storage.writeDocBody(id, '# Won\n\nv2 from outside\n');
    const { room } = await open(id);
    expect(await typeFailReopen(id, room, 'typed after\n')).toBe('# Won\n\nv2 from outside\ntyped after\n');
  });

  it('a resumed room whose text equals a file it did not write, with no replace and no backup', async () => {
    const id = await newPage('Equal', '# Equal\n\nsame\n');
    const stored = new Y.Doc();
    stored.getText('content').insert(0, '# Equal\n\nsame\n');
    await collab.storeSnapshot(id, stored, { marker: collab.docHash('# Equal\n\nsomething else\n') });
    const { room } = await open(id);
    expect(await hashes(id)).toEqual({ marker: collab.docHash('# Equal\n\nsame\n'), pending: null });
    expect(await backups(id)).toBe(0);
    expect(await typeFailReopen(id, room, 'typed\n')).toBe('# Equal\n\nsame\ntyped\n');
  });

  it('the open-time snapshot write failed: the first save promotes the adopted file', async () => {
    const id = await newPage('Open Cut', '# Open Cut\n\nv1\n');
    await collab.persistDoc(id, (await open(id)).room);
    await storage.writeDocBody(id, '# Open Cut\n\nv2 from outside\n');
    cutDatabase(SNAPSHOT_STEP);
    const { room } = await open(id);
    restoreDatabase();
    expect(room.getText('content').toString()).toBe('# Open Cut\n\nv2 from outside\n');
    expect(await typeFailReopen(id, room, 'typed\n')).toBe('# Open Cut\n\nv2 from outside\ntyped\n');
  });

  it('a first seed whose file cannot be read fails the open and stores nothing', async () => {
    const id = await newPage('Unreadable', '# Unreadable\n\nbody\n');
    const abs = (await storage.requireEntry(id)).absPath;
    await fs.chmod(abs, 0o000);
    try {
      await expect(collab.ensureDocSeeded(id)).rejects.toThrow();
    } finally {
      await fs.chmod(abs, 0o644);
    }
    expect(await collab.loadSnapshotRow(id)).toBeUndefined();
    const { docs } = createRequire(import.meta.url)('y-websocket/bin/utils') as { docs: Map<string, Y.Doc> };
    expect(docs.has(id)).toBe(false);
  });
});

describe('an offline-created document', () => {
  it('stores the hash of the created body as its marker, so its first cut save wins on reopen', async () => {
    const client = new Y.Doc();
    client.getText('content').insert(0, '# Offline Made\n\nwritten offline');
    const page = await storage.createPage({ space, parentPath: '', title: 'Untitled', kind: 'doc' }, { docBody: '# Offline Made\n\nwritten offline' });
    await collab.storeClientSnapshot(space, page.id, Y.encodeStateAsUpdate(client), '# Offline Made\n\nwritten offline');
    expect(await hashes(page.id)).toEqual({ marker: collab.docHash('# Offline Made\n\nwritten offline'), pending: null });

    const { room, type } = await open(page.id);
    type(' and online');
    expect(await withFileStepFailing(page.id, () => collab.persistDoc(page.id, room))).toBe(false);
    expect((await reopen(page.id)).getText('content').toString()).toBe('# Offline Made\n\nwritten offline and online');
  });

  it('stores no marker for a blank client body (the starter file is written instead)', async () => {
    const page = await storage.createPage({ space, parentPath: '', title: 'Blank Made', kind: 'doc' });
    await collab.storeClientSnapshot(space, page.id, Y.encodeStateAsUpdate(new Y.Doc()), '  ');
    expect(await hashes(page.id)).toEqual({ marker: null, pending: null });
  });
});

describe('the index update after the file write fails', () => {
  it('still notes the activity, returns false, and a next save cut at the file step keeps its room state', async () => {
    const id = await newPage('Index Cut', '# Index Cut\n\nbase\n');
    const noted = vi.spyOn(gitSync, 'noteActivity').mockImplementation(() => undefined);
    const { room, type } = await open(id);
    type('first\n');
    cutDatabase(INDEX_AFTER_WRITE);
    expect(await collab.persistDoc(id, room)).toBe(false);
    restoreDatabase();
    expect(noted).toHaveBeenCalledWith(space);
    expect(await storage.readFreshDocBody(id)).toBe('# Index Cut\n\nbase\nfirst\n');

    type('second\n');
    expect(await withFileStepFailing(id, () => collab.persistDoc(id, room))).toBe(false);
    expect((await reopen(id)).getText('content').toString()).toBe('# Index Cut\n\nbase\nfirst\nsecond\n');
  });

  it('a write outside a room still throws, as a FileWrittenError', async () => {
    const id = await newPage('Direct', '# Direct\n\nbase\n');
    cutDatabase(INDEX_AFTER_WRITE);
    await expect(storage.writeDocBody(id, '# Direct\n\nedited\n')).rejects.toBeInstanceOf(storage.FileWrittenError);
    restoreDatabase();
    expect(await storage.readFreshDocBody(id)).toBe('# Direct\n\nedited\n');
  });
});

describe('marker and pending bookkeeping', () => {
  it('runs the marker step when the file is found unchanged', async () => {
    const id = await newPage('Unchanged', '# Unchanged\n\nbase\n');
    const { room, type } = await open(id);
    await realQuery(`UPDATE ydoc_state SET file_body_sha256 = 'stale' WHERE page_id = $1`, [id]);
    expect(await collab.persistDoc(id, room)).toBe(true);
    expect(await hashes(id)).toEqual({ marker: collab.docHash('# Unchanged\n\nbase\n'), pending: null });

    type('typed\n');
    expect(await withFileStepFailing(id, () => collab.persistDoc(id, room))).toBe(false);
    expect((await reopen(id)).getText('content').toString()).toBe('# Unchanged\n\nbase\ntyped\n');
  });

  it('a failed promotion on open is remembered, so the first save promotes it', async () => {
    const id = await newPage('Promote Cut', '# Promote Cut\n\nbase\n');
    const first = await open(id);
    first.type('first\n');
    cutDatabase(MARKER_STEP);
    expect(await collab.persistDoc(id, first.room)).toBe(false);
    restoreDatabase();

    cutDatabase(MARKER_STEP);
    const { room, type } = await open(id);
    restoreDatabase();
    expect(await hashes(id)).toEqual({ marker: collab.docHash('# Promote Cut\n\nbase\n'), pending: collab.docHash('# Promote Cut\n\nbase\nfirst\n') });
    type('second\n');
    expect(await withFileStepFailing(id, () => collab.persistDoc(id, room))).toBe(false);
    expect((await reopen(id)).getText('content').toString()).toBe('# Promote Cut\n\nbase\nfirst\nsecond\n');
  });

  it('the marker step leaves a pending hash another save stored meanwhile', async () => {
    const id = await newPage('Guard', '# Guard\n\nbase\n');
    const { room, type } = await open(id);
    const before = (await hashes(id)).marker;
    type('typed\n');
    vi.spyOn(db, 'query').mockImplementation((async (sql: string, params?: unknown[]) => {
      if (MARKER_STEP.test(sql)) await realQuery(`UPDATE ydoc_state SET pending_file_sha256 = 'later' WHERE page_id = $1`, [id]);
      return realQuery(sql, params);
    }) as never);
    expect(await collab.persistDoc(id, room)).toBe(true);
    restoreDatabase();
    expect(await hashes(id)).toEqual({ marker: before, pending: 'later' });
  });

  it('a promoted written hash is forgotten after a successful save', async () => {
    const id = await newPage('Forget', '# Forget\n\none\n');
    const { room, type } = await open(id);
    type('two\n');
    cutDatabase(MARKER_STEP);
    expect(await collab.persistDoc(id, room)).toBe(false);
    restoreDatabase();
    type('three\n');
    expect(await collab.persistDoc(id, room)).toBe(true);
    type('four\n');
    expect(await withFileStepFailing(id, () => collab.persistDoc(id, room))).toBe(false);
    expect((await reopen(id)).getText('content').toString()).toBe('# Forget\n\none\ntwo\nthree\nfour\n');
  });

  it('a snapshot write without hashes keeps the marker and the pending hash', async () => {
    const id = await newPage('Keep', '# Keep\n\nbase\n');
    const { room, type } = await open(id);
    type('typed\n');
    cutDatabase(MARKER_STEP);
    expect(await collab.persistDoc(id, room)).toBe(false);
    restoreDatabase();
    const before = await hashes(id);
    await collab.storeSnapshot(id, room);
    expect(await hashes(id)).toEqual(before);
  });

  it('a body without a final newline: a cut marker step, then a cut file step, still keeps the room text', async () => {
    const page = await storage.createPage({ space, parentPath: '', title: 'Bare', kind: 'doc' });
    const id = page.id;
    await fs.writeFile((await storage.requireEntry(id)).absPath, `---\nid: ${id}\n---\n# Bare\n\nno final newline`, 'utf8');
    const { room, type } = await open(id);
    expect(room.getText('content').toString()).toBe('# Bare\n\nno final newline');
    type(' one');
    cutDatabase(MARKER_STEP);
    expect(await collab.persistDoc(id, room)).toBe(false);
    restoreDatabase();
    type(' two');
    expect(await withFileStepFailing(id, () => collab.persistDoc(id, room))).toBe(false);
    expect((await reopen(id)).getText('content').toString()).toBe('# Bare\n\nno final newline one two');
  });

  it('a retry after a failed index update brings the index up to date though the file is unchanged', async () => {
    const id = await newPage('Index Retry', '# Index Retry\n\nbase\n');
    const { room, type } = await open(id);
    type('zanzibar\n');
    cutDatabase(INDEX_AFTER_WRITE);
    expect(await collab.persistDoc(id, room)).toBe(false);
    restoreDatabase();
    const plainText = async (): Promise<string> => (await realQuery<{ plain_text: string }>('SELECT plain_text FROM pages_index WHERE id = $1', [id]))[0].plain_text;
    expect(await plainText()).not.toContain('zanzibar');
    expect(await collab.persistDoc(id, room)).toBe(true);
    expect(await plainText()).toContain('zanzibar');
  });
});

type Persistence = { writeState: (name: string, doc: Y.Doc) => Promise<void> };
const YCjs = createRequire(import.meta.url)('yjs') as typeof Y;
const yws = createRequire(import.meta.url)('y-websocket/bin/utils') as { docs: Map<string, Y.Doc>; getPersistence: () => Persistence };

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

describe('room lifecycle', () => {
  beforeAll(() => collab.initCollab());

  it('a closing room writes its file even when the snapshot step fails, and the next open resumes that state', async () => {
    const id = await newPage('Closing', '# Closing\n\nbase\n');
    const room = await liveRoom(id);
    const before = await hashes(id);
    room.getText('content').insert(room.getText('content').length, 'last words\n');
    cutDatabase(SNAPSHOT_STEP);
    await closeRoom(id);
    restoreDatabase();
    expect(await storage.readFreshDocBody(id)).toBe('# Closing\n\nbase\nlast words\n');
    expect(await hashes(id)).toEqual(before);

    // In this process the unstored state is kept in memory; after a restart the file would win over the older row, with a backup.
    const reopened = await liveRoom(id);
    expect(reopened.getText('content').toString()).toBe('# Closing\n\nbase\nlast words\n');
    expect(await backups(id)).toBe(0);
    expect(await hashes(id)).toEqual({ marker: collab.docHash('# Closing\n\nbase\nlast words\n'), pending: null });
    await closeRoom(id);
  });

  it('the shutdown flush writes the file even when the snapshot step fails', async () => {
    const id = await newPage('Shutdown', '# Shutdown\n\nbase\n');
    const room = await liveRoom(id);
    const before = await hashes(id);
    room.getText('content').insert(room.getText('content').length, 'last words\n');
    cutDatabase(SNAPSHOT_STEP);
    try {
      await collab.flushAll({ shutdown: true });
    } finally {
      collab.setShuttingDownForTests(false);
      restoreDatabase();
    }
    expect(await storage.readFreshDocBody(id)).toBe('# Shutdown\n\nbase\nlast words\n');
    expect(await hashes(id)).toEqual(before);
    await closeRoom(id);
  });

  it('a reopen waits for the closing room\'s final save, holds its text and keeps its own writer', async () => {
    const id = await newPage('Reopen Race', '# Reopen Race\n\nbase\n');
    const old = await liveRoom(id);
    old.getText('content').insert(old.getText('content').length, 'typed before closing\n');
    let release!: () => void;
    const gate = new Promise<void>((resolve) => (release = resolve));
    vi.spyOn(db, 'query').mockImplementation((async (sql: string, params?: unknown[]) => {
      if (SNAPSHOT_STEP.test(sql)) await gate;
      return realQuery(sql, params);
    }) as never);
    let loads = 0;
    vi.spyOn(db, 'queryOne').mockImplementation((async (sql: string, params?: unknown[]) => {
      if (/SELECT snapshot/.test(sql)) loads += 1;
      return (await realQuery(sql, params))[0];
    }) as never);
    const closing = closeRoom(id);
    const opening = collab.ensureDocSeeded(id);
    // Real time for the new room to reach its load, were it not waiting.
    for (const until = Date.now() + 200; Date.now() < until; ) await new Promise((resolve) => setImmediate(resolve));
    expect(loads).toBe(0);
    release();
    await closing;
    await opening;
    restoreDatabase();

    const fresh = yws.docs.get(id)!;
    expect(fresh.getText('content').toString()).toBe('# Reopen Race\n\nbase\ntyped before closing\n');
    expect(collab.isDocSeeded(id)).toBe(true);
    fresh.getText('content').insert(fresh.getText('content').length, 'typed after reopening\n');
    await collab.flushDoc(id);
    expect(await storage.readFreshDocBody(id)).toBe('# Reopen Race\n\nbase\ntyped before closing\ntyped after reopening\n');
    await closeRoom(id);
  });

  it('a room y-websocket creates on its own during a close waits for it and keeps its writer', async () => {
    const id = await newPage('Own Writer', '# Own Writer\n\nbase\n');
    const old = await liveRoom(id);
    old.getText('content').insert(old.getText('content').length, 'old\n');
    let release!: () => void;
    const gate = new Promise<void>((resolve) => (release = resolve));
    vi.spyOn(db, 'query').mockImplementation((async (sql: string, params?: unknown[]) => {
      if (SNAPSHOT_STEP.test(sql)) await gate;
      return realQuery(sql, params);
    }) as never);
    const closing = closeRoom(id);
    // A room y-websocket creates on its own (getYDoc), without waiting for the close.
    const fresh = new Y.Doc();
    yws.docs.set(id, fresh);
    const binding = collab.bindState(id, fresh);
    await new Promise((resolve) => setImmediate(resolve));
    expect(fresh.getText('content').length).toBe(0); // waits for the close
    release();
    await closing;
    await binding;
    restoreDatabase();
    fresh.getText('content').insert(fresh.getText('content').length, 'fresh\n');
    await collab.flushDoc(id);
    expect(await storage.readFreshDocBody(id)).toContain('fresh\n');
    await closeRoom(id);
  });

  it('a client that kept editing reconnects after a close whose snapshot step failed, without doubling the text', async () => {
    const id = await newPage('Reconnect', '# Reconnect\n\nbase\n');
    const room = await liveRoom(id);
    const client = new Y.Doc();
    Y.applyUpdate(client, YCjs.encodeStateAsUpdate(room));
    const text = client.getText('content');
    text.insert(text.length, 'typed before the drop\n');
    YCjs.applyUpdate(room, Y.encodeStateAsUpdate(client));
    cutDatabase(SNAPSHOT_STEP);
    await closeRoom(id); // the connection dropped while the database refused writes
    restoreDatabase();
    expect(await storage.readFreshDocBody(id)).toBe('# Reconnect\n\nbase\ntyped before the drop\n');

    text.insert(text.length, 'typed while offline\n');
    const fresh = await liveRoom(id);
    YCjs.applyUpdate(fresh, Y.encodeStateAsUpdate(client, YCjs.encodeStateVector(fresh)));
    Y.applyUpdate(client, YCjs.encodeStateAsUpdate(fresh, Y.encodeStateVector(client)));
    expect(fresh.getText('content').toString()).toBe('# Reconnect\n\nbase\ntyped before the drop\ntyped while offline\n');
    expect(client.getText('content').toString()).toBe(fresh.getText('content').toString());
    expect(await hashes(id)).toMatchObject({ marker: collab.docHash('# Reconnect\n\nbase\ntyped before the drop\n') });
    await closeRoom(id);
  });

  it('a body write waits for a closing room\'s final save instead of being overwritten by it', async () => {
    const id = await newPage('Body Write', '# Body Write\n\nbase\n');
    const room = await liveRoom(id);
    room.getText('content').insert(room.getText('content').length, 'room text\n');
    let release!: () => void;
    const gate = new Promise<void>((resolve) => (release = resolve));
    vi.spyOn(db, 'query').mockImplementation((async (sql: string, params?: unknown[]) => {
      if (SNAPSHOT_STEP.test(sql)) await gate;
      return realQuery(sql, params);
    }) as never);
    const closing = closeRoom(id);
    const writing = collab.editDocBody(id, '# Body Write\n\nwritten by an agent\n');
    await new Promise((resolve) => setImmediate(resolve));
    release();
    await closing;
    await writing;
    restoreDatabase();
    expect(await storage.readFreshDocBody(id)).toBe('# Body Write\n\nwritten by an agent\n');
  });

  it('a flush outside shutdown stays strict: a failed snapshot step writes no file', async () => {
    const id = await newPage('Strict Flush', '# Strict Flush\n\nbase\n');
    const room = await liveRoom(id);
    await collab.flushAll();
    room.getText('content').insert(room.getText('content').length, 'typed\n');
    cutDatabase(SNAPSHOT_STEP);
    await collab.flushAll();
    expect(await collab.persistDoc(id, room)).toBe(false);
    restoreDatabase();
    expect(await storage.readFreshDocBody(id)).toBe('# Strict Flush\n\nbase\n');
    await closeRoom(id);
  });

  it('an open whose snapshot cannot be loaded fails, writes nothing, leaves no room, and a later open resumes the stored state', async () => {
    const id = await newPage('Load Cut', '# Load Cut\n\nfile\n');
    const stored = new Y.Doc();
    stored.getText('content').insert(0, '# Load Cut\n\nfile\nnewer stored state\n');
    await collab.storeSnapshot(id, stored, { marker: collab.docHash('# Load Cut\n\nfile\n'), pending: null });
    const before = await collab.loadSnapshotRow(id);

    cutDatabase(/SELECT snapshot, file_body_sha256/);
    await expect(collab.ensureDocSeeded(id)).rejects.toThrow('database cut');
    restoreDatabase();
    expect(yws.docs.has(id)).toBe(false);
    expect(await collab.loadSnapshotRow(id)).toEqual(before);

    const room = await liveRoom(id);
    expect(room.getText('content').toString()).toBe('# Load Cut\n\nfile\nnewer stored state\n');
    await closeRoom(id);
  });
});

// ===========================================================================
// Tables
// ===========================================================================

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

async function tableOnDisk(id: string): Promise<TableDoc> {
  const parsed = parseTableFile(await tableFile(id));
  if (isTableParseError(parsed)) throw new Error(parsed.message);
  return parsed;
}

/** Writes the table file as an outside tool would. */
async function editTableOutside(id: string, edit: (doc: TableDoc) => void): Promise<void> {
  const doc = await tableOnDisk(id);
  edit(doc);
  await fs.writeFile((await storage.requireEntry(id)).absPath, serializeTableFile(doc), 'utf8');
}

function owners(room: Y.Doc): unknown[] {
  return collab.tableDocFromYDoc(room).rows.map((r) => r.values.owner);
}

function setOwner(room: Y.Doc, index: number, owner: string): void {
  room.transact(() => collab.tableRoots(room).rows.get(index).set('owner', owner));
}

/** Runs the save the room's writer has scheduled on its own, if any; writes nothing otherwise. */
async function settleScheduled(id: string, room: Y.Doc): Promise<void> {
  yws.docs.set(id, room);
  try {
    await collab.settleRoomsForSync(space);
  } finally {
    yws.docs.delete(id);
  }
}

describe('table save order', () => {
  it('stores the snapshot with the pending table hash before writing the file, then promotes it to the marker', async () => {
    const id = await newTable('Table Ordered');
    const room = await reopen(id);
    setOwner(room, 0, 'typed');
    const before = await tableFile(id);
    const seenAtSnapshot: Array<{ file: string; pending: string | null }> = [];
    vi.spyOn(db, 'query').mockImplementation((async (sql: string, params?: unknown[]) => {
      const rows = await realQuery(sql, params);
      if (SNAPSHOT_STEP.test(sql)) seenAtSnapshot.push({ file: await tableFile(id), pending: (await hashes(id)).pending });
      return rows;
    }) as never);

    expect(await collab.persistDoc(id, room)).toBe(true);
    restoreDatabase();
    const after = await tableFile(id);
    expect(seenAtSnapshot).toEqual([{ file: before, pending: collab.tableHash(after) }]);
    expect((await tableOnDisk(id)).rows[0].values.owner).toBe('typed');
    expect(await hashes(id)).toEqual({ marker: collab.tableHash(after), pending: null });
  });

  it('writes no file and changes no hash while every query fails from the snapshot step on, and the retry finishes once the database is back', async () => {
    const id = await newTable('Table Outage');
    const room = await reopen(id);
    const before = { file: await tableFile(id), hashes: await hashes(id) };
    setOwner(room, 0, 'during outage');

    cutDatabase(SNAPSHOT_STEP, { from: true });
    expect(await collab.persistDoc(id, room)).toBe(false);
    restoreDatabase();
    expect(await tableFile(id)).toBe(before.file);
    expect(await hashes(id)).toEqual(before.hashes);

    yws.docs.set(id, room);
    try {
      cutDatabase(SNAPSHOT_STEP, { from: true });
      await collab.flushDoc(id);
      restoreDatabase();
      expect(await tableFile(id)).toBe(before.file);
      await vi.advanceTimersByTimeAsync(3_000);
      await collab.settleRoomsForSync(space);
      expect((await tableOnDisk(id)).rows[0].values.owner).toBe('during outage');
      expect(await hashes(id)).toEqual({ marker: collab.tableHash(await tableFile(id)), pending: null });
    } finally {
      yws.docs.delete(id);
    }
  });

  it('a failed file write returns false, leaves the previous file intact, keeps the room state in ydoc_state and is retried', async () => {
    const id = await newTable('Table Disk Full');
    const room = await reopen(id);
    const before = await tableFile(id);
    setOwner(room, 0, 'typed');
    expect(await withFileStepFailing(id, () => collab.persistDoc(id, room))).toBe(false);
    expect(await tableFile(id)).toBe(before);
    expect((await fs.readdir(path.dirname((await storage.requireEntry(id)).absPath))).filter((n) => n.endsWith('.tmp'))).toEqual([]);
    const stored = new Y.Doc();
    Y.applyUpdate(stored, (await collab.loadSnapshot(id))!);
    expect(owners(stored)).toEqual(['typed', 'va']);

    yws.docs.set(id, room);
    try {
      await withFileStepFailing(id, () => collab.flushDoc(id));
      expect(await tableFile(id)).toBe(before);
      await vi.advanceTimersByTimeAsync(3_000);
      await collab.settleRoomsForSync(space);
      expect((await tableOnDisk(id)).rows[0].values.owner).toBe('typed');
    } finally {
      yws.docs.delete(id);
    }
  });

  it('a file write cut after the snapshot step keeps the room state on reopen, with no reconcile from the file, and rewrites the file', async () => {
    const id = await newTable('Table Own Write');
    const room = await reopen(id);
    setOwner(room, 0, 'room only');
    expect(await withFileStepFailing(id, () => collab.persistDoc(id, room))).toBe(false);

    const reopened = await reopen(id);
    expect(owners(reopened)).toEqual(['room only', 'va']);
    await settleScheduled(id, reopened);
    expect((await tableOnDisk(id)).rows[0].values.owner).toBe('room only');
  });

  it('writes no table file when only the snapshot step fails', async () => {
    const id = await newTable('Table Snapshot Cut');
    const room = await reopen(id);
    const before = await tableFile(id);
    setOwner(room, 0, 'typed');
    cutDatabase(SNAPSHOT_STEP);
    expect(await collab.persistDoc(id, room)).toBe(false);
    restoreDatabase();
    expect(await tableFile(id)).toBe(before);
  });

  it('a table file edited outside that matches neither hash wins by key over a cut save', async () => {
    const id = await newTable('Table Outside');
    const room = await reopen(id);
    setOwner(room, 0, 'room only');
    expect(await withFileStepFailing(id, () => collab.persistDoc(id, room))).toBe(false);
    await editTableOutside(id, (doc) => (doc.rows[1].values.owner = 'outside'));

    const reopened = await reopen(id);
    expect(owners(reopened)).toEqual(['sk', 'outside']);
    expect(await hashes(id)).toEqual({ marker: collab.tableHash(await tableFile(id)), pending: null });
  });

  it('a table file written whose marker step failed is recognized by its pending hash on reopen and promoted, keeping a newer stored state', async () => {
    const id = await newTable('Table Marker Cut');
    const room = await reopen(id);
    const marker = (await hashes(id)).marker;
    setOwner(room, 0, 'typed');
    cutDatabase(MARKER_STEP);
    expect(await collab.persistDoc(id, room)).toBe(false);
    restoreDatabase();
    const written = collab.tableHash(await tableFile(id));
    expect(await hashes(id)).toEqual({ marker, pending: written });
    // A snapshot write without a file in hand keeps both hashes.
    setOwner(room, 1, 'later');
    await collab.storeSnapshot(id, room);

    const reopened = await reopen(id);
    expect(owners(reopened)).toEqual(['typed', 'later']);
    expect(await hashes(id)).toEqual({ marker: written, pending: null });
    await settleScheduled(id, reopened);
    expect((await tableOnDisk(id)).rows.map((r) => r.values.owner)).toEqual(['typed', 'later']);
  });

  it('a snapshot row without a pending hash is decided by its marker alone; with neither hash the table file wins', async () => {
    const id = await newTable('Table Legacy');
    const stored = new Y.Doc();
    stored.transact(() => {
      collab.seedTableYDoc(stored, { ...tableFixture(id), rows: [{ id: 'r0000001', values: { owner: 'newer', goal: 'Ship it' } }, tableFixture(id).rows[1]] });
      collab.tableRoots(stored).meta.set('seeded', true);
    });
    await collab.storeSnapshot(id, stored, { marker: collab.tableHash(await tableFile(id)) });
    await realQuery('UPDATE ydoc_state SET pending_file_sha256 = NULL WHERE page_id = $1', [id]);
    expect(owners(await reopen(id))).toEqual(['newer', 'va']);

    await collab.storeSnapshot(id, stored);
    await realQuery('UPDATE ydoc_state SET file_body_sha256 = NULL, pending_file_sha256 = NULL WHERE page_id = $1', [id]);
    expect(owners(await reopen(id))).toEqual(['sk', 'va']);
  });

  it('a table file that does not parse is never overwritten by a room restored from a seeded snapshot', async () => {
    const id = await newTable('Table Broken File');
    const room = await reopen(id);
    setOwner(room, 0, 'saved');
    expect(await collab.persistDoc(id, room)).toBe(true);
    const broken = `---\nfolio: table\nversion: 1\nid: ${id}\ncolumns: []\n---\n\n# Broken\n\nno markers here at all\n`;
    await fs.writeFile((await storage.requireEntry(id)).absPath, broken, 'utf8');
    const before = await collab.loadSnapshotRow(id);

    const reopened = await reopen(id);
    expect(collab.isTableYDocSeeded(reopened)).toBe(true); // the restored snapshot carries the flag
    setOwner(reopened, 0, 'typed');
    expect(await collab.persistDoc(id, reopened)).toBe(true);
    expect(await tableFile(id)).toBe(broken);
    // The room state is stored (persistOrderGaps.test.ts), but with the hashes of the file untouched.
    const after = await collab.loadSnapshotRow(id);
    expect({ marker: after?.fileBodySha256, pending: after?.pendingFileSha256 }).toEqual({ marker: before?.fileBodySha256, pending: before?.pendingFileSha256 });
  });

  it('a file with an empty id cell is never recognized as an own write: the file wins by key over a cut save', async () => {
    const id = await newTable('Table Empty Id');
    const noId = tableFixture(id);
    noId.rows[0].id = '';
    await fs.writeFile((await storage.requireEntry(id)).absPath, serializeTableFile(noId), 'utf8');
    const room = await reopen(id);
    setOwner(room, 0, 'typed');
    expect(await withFileStepFailing(id, () => collab.persistDoc(id, room))).toBe(false);
    expect(owners(await reopen(id))).toEqual(['sk', 'va']);
  });

  it('the pending hash is the canonical one: a padded cell written with a cut marker step still counts as an own write', async () => {
    const id = await newTable('Table Padded Pending');
    const room = await reopen(id);
    setOwner(room, 1, '  padded  ');
    cutDatabase(MARKER_STEP);
    expect(await collab.persistDoc(id, room)).toBe(false);
    restoreDatabase();
    setOwner(room, 0, 'later');
    expect(await withFileStepFailing(id, () => collab.persistDoc(id, room))).toBe(false);
    expect(owners(await reopen(id))).toEqual(['later', '  padded  ']);
  });

  it('a promoted written hash is forgotten after a successful table save', async () => {
    const id = await newTable('Table Forget');
    const room = await reopen(id);
    setOwner(room, 0, 'one');
    cutDatabase(MARKER_STEP);
    expect(await collab.persistDoc(id, room)).toBe(false);
    restoreDatabase();
    setOwner(room, 0, 'two');
    expect(await collab.persistDoc(id, room)).toBe(true);
    setOwner(room, 0, 'three');
    expect(await withFileStepFailing(id, () => collab.persistDoc(id, room))).toBe(false);
    expect(owners(await reopen(id))).toEqual(['three', 'va']);
  });

  it('a failed pending promotion on table open is remembered, so the first save promotes it', async () => {
    const id = await newTable('Table Promote Cut');
    const first = await reopen(id);
    setOwner(first, 0, 'one');
    cutDatabase(MARKER_STEP);
    expect(await collab.persistDoc(id, first)).toBe(false);
    const room = await reopen(id);
    restoreDatabase();
    setOwner(room, 0, 'two');
    expect(await withFileStepFailing(id, () => collab.persistDoc(id, room))).toBe(false);
    expect(owners(await reopen(id))).toEqual(['two', 'va']);
  });

  it('an exception before the snapshot step makes a table save return false', async () => {
    const id = await newTable('Table Throws');
    const room = await reopen(id);
    setOwner(room, 0, 'typed');
    vi.spyOn(storage, 'withTablePageFields').mockImplementation(() => {
      throw new Error('compose failed (test)');
    });
    expect(await collab.persistDoc(id, room)).toBe(false);
  });

  it('an unchanged table save notes no activity and keeps the file as it is', async () => {
    const id = await newTable('Table Unchanged');
    const room = await reopen(id);
    const abs = (await storage.requireEntry(id)).absPath;
    const mtime = (await fs.stat(abs)).mtimeMs;
    const noted = vi.spyOn(gitSync, 'noteActivity').mockImplementation(() => undefined);
    expect(await collab.persistDoc(id, room)).toBe(true);
    expect(noted).not.toHaveBeenCalled();
    expect((await fs.stat(abs)).mtimeMs).toBe(mtime);
  });

  it('a clean table file equal to the stored state schedules no save on open', async () => {
    const id = await newTable('Table Clean Open');
    await reopen(id);
    const room = await reopen(id);
    let snapshots = 0;
    vi.spyOn(db, 'query').mockImplementation((async (sql: string, params?: unknown[]) => {
      if (SNAPSHOT_STEP.test(sql)) snapshots += 1;
      return realQuery(sql, params);
    }) as never);
    await settleScheduled(id, room);
    expect(snapshots).toBe(0);
  });

  it('refusals (git conflict markers, the table seatbelt) store nothing, write nothing and are not retried', async () => {
    const id = await newTable('Table Refusals');
    const seeded = new Y.Doc();
    seeded.transact(() => {
      collab.seedTableYDoc(seeded, tableFixture(id));
      collab.tableRoots(seeded).meta.set('seeded', true);
    });
    setOwner(seeded, 0, 'typed');
    const abs = (await storage.requireEntry(id)).absPath;
    const conflicted = `${await tableFile(id)}<<<<<<< ours\nmine\n=======\ntheirs\n>>>>>>> theirs\n`;
    await fs.writeFile(abs, conflicted, 'utf8');
    expect(await collab.persistDoc(id, seeded)).toBe(true);
    expect(await tableFile(id)).toBe(conflicted);
    expect(await collab.loadSnapshotRow(id)).toBeUndefined();

    await storage.writeTableDoc(id, tableFixture(id));
    const clean = await tableFile(id);
    const unseeded = new Y.Doc();
    unseeded.transact(() => collab.seedTableYDoc(unseeded, tableFixture(id)));
    setOwner(unseeded, 0, 'typed');
    expect(await collab.persistDoc(id, unseeded)).toBe(true);
    expect(await tableFile(id)).toBe(clean);
    expect(await collab.loadSnapshotRow(id)).toBeUndefined();
  });
});

describe('the table hash', () => {
  const ALL_COLUMNS: TableColumn[] = [
    { id: 'text_c', name: 'Text', type: 'text' },
    { id: 'longtext_c', name: 'Longtext', type: 'longtext' },
    { id: 'number_c', name: 'Number', type: 'number', precision: 1 },
    { id: 'date_c', name: 'Date', type: 'date' },
    { id: 'checkbox_c', name: 'Done', type: 'checkbox' },
    { id: 'select_c', name: 'Select', type: 'select', multiple: true, options: [{ value: 'Discovery', color: 'blue' }, { value: 'Delivery, extra', color: 'green' }] },
    { id: 'status_c', name: 'Status', type: 'status', options: [{ value: 'IN PROG', color: 'blue' }, { value: 'DONE', color: 'green' }] },
    { id: 'user_c', name: 'Owner', type: 'user' },
    { id: 'link_c', name: 'Link', type: 'link' },
  ];

  function codecDoc(overrides: Partial<TableDoc> = {}): TableDoc {
    return {
      meta: { id: '01JCXYZ8Q0W3M4E5R6', version: 1, rowIds: 'column' },
      head: '\n# Weekly plan\n\nText above the table.\n\n',
      tail: '\nText below the table.\n',
      columns: ALL_COLUMNS,
      views: [{ id: 'all', name: 'All entries', columns: { hidden: [], order: [], width: {} }, sort: [], filter: { op: 'and', rules: [] }, frozen: 0, rowHeight: 'short' }],
      rows: [
        {
          id: 'r7k2mq4a',
          values: {
            text_c: 'Hello | world',
            longtext_c: 'line one\nline two',
            number_c: -1234.5,
            date_c: '2026-08-26',
            checkbox_c: true,
            select_c: ['Discovery', 'Delivery, extra'],
            status_c: 'IN PROG',
            user_c: 'sk',
            link_c: '[Folio](https://example.com/folio)',
          },
        },
        { id: 'r7k2mq4b', values: { text_c: null, longtext_c: null, number_c: null, date_c: null, checkbox_c: false, select_c: [], status_c: null, user_c: null, link_c: null } },
      ],
      ...overrides,
    };
  }

  /** The whole file a save writes for `doc`, with page fields the codec does not know. */
  function writtenFile(doc: TableDoc): string {
    const prev = storage.composeTableFile(doc, { explicitOrder: undefined, icon: undefined }, undefined).replace(/^---\n/, '---\nreviewed: true\n');
    return storage.composeTableFile(doc, { explicitOrder: 4, icon: 'star' }, prev);
  }

  it('the hash of a serialized doc equals the hash of the file written from it, for the codec fixtures', () => {
    const fixtures = [
      codecDoc(),
      codecDoc({ head: '', tail: '' }),
      codecDoc({ rows: [] }),
      codecDoc({ meta: { id: '01JCXYZ8Q0W3M4E5R6', version: 1, rowIds: 'none' } }),
    ];
    for (const doc of fixtures) {
      const file = writtenFile(doc);
      expect(file).toContain('reviewed: true');
      expect(collab.tableHash(file)).toBeDefined();
      expect(collab.tableHash(file)).toBe(collab.tableHash(serializeTableFile(doc)));
    }
  });

  it('is stable for a room doc whose cells hold padding spaces, <br/> in a long text and empty labels', () => {
    const room = new Y.Doc();
    room.transact(() =>
      collab.seedTableYDoc(
        room,
        codecDoc({
          rows: [
            {
              id: 'r7k2mq4c',
              values: {
                text_c: '  padded  ',
                longtext_c: `${'a long line of text '.repeat(20)}<br/>after the break `,
                number_c: 1,
                date_c: null,
                checkbox_c: false,
                select_c: [],
                status_c: null,
                user_c: ' ',
                link_c: '[](https://example.com/empty)',
              },
            },
          ],
        }),
      ),
    );
    const doc = collab.tableDocFromYDoc(room);
    const file = writtenFile(doc);
    expect(collab.tableHash(file)).toBeDefined();
    expect(collab.tableHash(file)).toBe(collab.tableHash(serializeTableFile(doc)));
    // A second save from the file's own parse gives the same hash.
    const reparsed = parseTableFile(file);
    if (isTableParseError(reparsed)) throw new Error(reparsed.message);
    expect(collab.tableHash(writtenFile(reparsed))).toBe(collab.tableHash(file));
  });


  it('is undefined for a file that does not parse', () => {
    expect(collab.tableHash('# not a table\n')).toBeUndefined();
  });
});

describe('a table open that adopts the file records it, so a later cut save still wins', () => {
  async function typeFailReopen(id: string, room: Y.Doc, owner: string): Promise<unknown[]> {
    setOwner(room, 0, owner);
    expect(await withFileStepFailing(id, () => collab.persistDoc(id, room))).toBe(false);
    return owners(await reopen(id));
  }

  it('first seed from the file', async () => {
    const id = await newTable('Table Seed');
    const room = await reopen(id);
    expect(await hashes(id)).toEqual({ marker: collab.tableHash(await tableFile(id)), pending: null });
    expect(await typeFailReopen(id, room, 'typed')).toEqual(['typed', 'va']);
  });

  it('a reconcile after an outside edit', async () => {
    const id = await newTable('Table Reconciled');
    await collab.persistDoc(id, await reopen(id));
    await editTableOutside(id, (doc) => (doc.rows[1].values.owner = 'outside'));
    const room = await reopen(id);
    expect(await hashes(id)).toEqual({ marker: collab.tableHash(await tableFile(id)), pending: null });
    expect(await typeFailReopen(id, room, 'typed')).toEqual(['typed', 'outside']);
  });

  it('the open-time snapshot write failed: the first save promotes the adopted file', async () => {
    const id = await newTable('Table Open Cut');
    await collab.persistDoc(id, await reopen(id));
    await editTableOutside(id, (doc) => (doc.rows[1].values.owner = 'outside'));
    cutDatabase(SNAPSHOT_STEP);
    const room = await reopen(id);
    restoreDatabase();
    expect(owners(room)).toEqual(['sk', 'outside']);
    expect(await typeFailReopen(id, room, 'typed')).toEqual(['typed', 'outside']);
  });

  it('order, icon and properties written outside the room do not make the file look edited', async () => {
    const id = await newTable('Table Page Fields');
    const room = await reopen(id);
    setOwner(room, 0, 'saved');
    expect(await collab.persistDoc(id, room)).toBe(true);
    await storage.setTableOrder(await storage.requireEntry(id), 7);
    await storage.setTableIcon(await storage.requireEntry(id), 'star');
    await storage.rewriteTableFormFrontmatter(id, (raw) => raw.replace(/^---\n/, '---\nreviewed: true\n'));
    const file = await tableFile(id);
    expect(file).toMatch(/order: 7/);
    expect(file).toMatch(/icon: star/);
    expect(file).toMatch(/reviewed: true/);

    setOwner(room, 0, 'typed');
    expect(await withFileStepFailing(id, () => collab.persistDoc(id, room))).toBe(false);
    const reopened = await reopen(id);
    expect(owners(reopened)).toEqual(['typed', 'va']);
    await settleScheduled(id, reopened);
    const rewritten = await tableFile(id);
    expect((await tableOnDisk(id)).rows[0].values.owner).toBe('typed');
    expect(rewritten).toMatch(/order: 7/);
    expect(rewritten).toMatch(/reviewed: true/);
  });
});

describe('table page fields are written atomically', () => {
  it('setTableOrder and setTableIcon go through a temp file: a directory refusing new files fails them and leaves the file intact', async () => {
    const id = await newTable('Table Atomic Fields');
    const before = await tableFile(id);
    await expect(withFileStepFailing(id, async () => storage.setTableOrder(await storage.requireEntry(id), 9))).rejects.toThrow();
    await expect(withFileStepFailing(id, async () => storage.setTableIcon(await storage.requireEntry(id), 'star'))).rejects.toThrow();
    expect(await tableFile(id)).toBe(before);
  });
});

describe('the table index update after the file write fails', () => {
  it('still notes the activity, returns false, and a next save cut at the file step keeps its room state', async () => {
    const id = await newTable('Table Index Cut');
    const noted = vi.spyOn(gitSync, 'noteActivity').mockImplementation(() => undefined);
    const room = await reopen(id);
    setOwner(room, 0, 'first');
    cutDatabase(INDEX_AFTER_WRITE);
    expect(await collab.persistDoc(id, room)).toBe(false);
    restoreDatabase();
    expect(noted).toHaveBeenCalledWith(space);
    expect((await tableOnDisk(id)).rows[0].values.owner).toBe('first');

    setOwner(room, 1, 'second');
    expect(await withFileStepFailing(id, () => collab.persistDoc(id, room))).toBe(false);
    expect(owners(await reopen(id))).toEqual(['first', 'second']);
  });

  it('a retry brings the index up to date though the file is unchanged', async () => {
    const id = await newTable('Table Index Retry');
    const room = await reopen(id);
    setOwner(room, 0, 'zanzibar');
    cutDatabase(INDEX_AFTER_WRITE);
    expect(await collab.persistDoc(id, room)).toBe(false);
    restoreDatabase();
    const plainText = async (): Promise<string> => (await realQuery<{ plain_text: string }>('SELECT plain_text FROM pages_index WHERE id = $1', [id]))[0].plain_text;
    expect(await plainText()).not.toContain('zanzibar');
    expect(await collab.persistDoc(id, room)).toBe(true);
    expect(await plainText()).toContain('zanzibar');
  });

  it('an index catch-up that fails again returns false again', async () => {
    const id = await newTable('Table Index Twice');
    const room = await reopen(id);
    setOwner(room, 0, 'typed');
    cutDatabase(INDEX_AFTER_WRITE);
    expect(await collab.persistDoc(id, room)).toBe(false);
    expect(await collab.persistDoc(id, room)).toBe(false);
    restoreDatabase();
  });

  it('a table write outside a room still throws, as a FileWrittenError', async () => {
    const id = await newTable('Table Direct');
    cutDatabase(INDEX_AFTER_WRITE);
    const edited = tableFixture(id);
    edited.rows[0].values.owner = 'direct';
    await expect(storage.writeTableDoc(id, edited)).rejects.toBeInstanceOf(storage.FileWrittenError);
    restoreDatabase();
    expect((await tableOnDisk(id)).rows[0].values.owner).toBe('direct');
  });
});

describe('table room lifecycle', () => {
  beforeAll(() => collab.initCollab());

  it('an open whose table snapshot cannot be loaded fails, leaves no room, and a later open resumes the stored state', async () => {
    const id = await newTable('Table Load Cut');
    const stored = new Y.Doc();
    stored.transact(() => {
      collab.seedTableYDoc(stored, { ...tableFixture(id), rows: [{ id: 'r0000001', values: { owner: 'stored', goal: 'Ship it' } }, tableFixture(id).rows[1]] });
      collab.tableRoots(stored).meta.set('seeded', true);
    });
    await collab.storeSnapshot(id, stored, { marker: collab.tableHash(await tableFile(id)), pending: null });
    const before = await collab.loadSnapshotRow(id);

    cutDatabase(/SELECT snapshot, file_body_sha256/);
    await expect(collab.ensureDocSeeded(id)).rejects.toThrow('database cut');
    restoreDatabase();
    expect(yws.docs.has(id)).toBe(false);
    expect(await collab.loadSnapshotRow(id)).toEqual(before);

    const room = await liveRoom(id);
    expect(owners(room)).toEqual(['stored', 'va']);
    await closeRoom(id);
  });

  it('a closing table room writes its file even when the snapshot step fails, and the next open resumes it without doubling', async () => {
    const id = await newTable('Table Closing');
    const room = await liveRoom(id);
    const before = await hashes(id);
    setOwner(room, 0, 'last words');
    (collab.tableRoots(room).rows.get(0).get('goal') as Y.Text).insert('Ship it'.length, ' now');
    const client = new Y.Doc();
    Y.applyUpdate(client, YCjs.encodeStateAsUpdate(room));
    cutDatabase(SNAPSHOT_STEP);
    await closeRoom(id);
    restoreDatabase();
    expect((await tableOnDisk(id)).rows[0].values.owner).toBe('last words');
    expect(await hashes(id)).toEqual(before);

    setOwner(client, 1, 'typed while offline');
    const fresh = await liveRoom(id);
    YCjs.applyUpdate(fresh, Y.encodeStateAsUpdate(client, YCjs.encodeStateVector(fresh)));
    Y.applyUpdate(client, YCjs.encodeStateAsUpdate(fresh, Y.encodeStateVector(client)));
    expect(owners(fresh)).toEqual(['last words', 'typed while offline']);
    expect(collab.tableDocFromYDoc(fresh).rows[0].values.goal).toBe('Ship it now');
    expect(collab.tableDocFromYDoc(client)).toEqual(collab.tableDocFromYDoc(fresh));
    expect(await hashes(id)).toEqual({ marker: collab.tableHash(await tableFile(id)), pending: null });
    await closeRoom(id);
  });
});

describe('room saves paused around a reset', () => {
  beforeAll(() => collab.initCollab());

  /** resetSpaceToRemote with git stubbed: the "reset" writes `content` to the page's file, and a retry of the room's save fires right then. */
  async function resetWithRetryInside(id: string, room: Y.Doc, content: string): Promise<void> {
    const entry = await storage.requireEntry(id);
    vi.spyOn(git, 'hasRemote').mockResolvedValue(true);
    vi.spyOn(git, 'aheadBehind').mockResolvedValue({ ahead: 0, behind: 0 });
    vi.spyOn(git, 'resetToRemote').mockImplementation((async () => {
      await fs.writeFile(entry.absPath, content, 'utf8');
      await collab.persistDoc(id, room);
      return { backupRef: null, changed: [path.posix.join(storage.getRootPath(space), entry.relPath)] };
    }) as never);
    expect((await gitSync.resetSpaceToRemote(space)).status).toBe('clean');
  }

  it('a document save firing during the reset does not undo it', async () => {
    const id = await newPage('Reset Doc', '# Reset Doc\n\nbase\n');
    const room = await liveRoom(id);
    room.getText('content').insert(room.getText('content').length, 'room text\n');
    await collab.flushDoc(id);
    const abs = (await storage.requireEntry(id)).absPath;
    const remote = (await fs.readFile(abs, 'utf8')).replace('room text\n', 'remote text\n');

    await resetWithRetryInside(id, room, remote);
    expect(await storage.readFreshDocBody(id)).toBe('# Reset Doc\n\nbase\nremote text\n');
    expect(room.getText('content').toString()).toBe('# Reset Doc\n\nbase\nremote text\n');
    await closeRoom(id);
    expect(await storage.readFreshDocBody(id)).toBe('# Reset Doc\n\nbase\nremote text\n');
  });

  it('a save already running when the pause starts finishes before the paused work reads the files', async () => {
    const id = await newPage('Pause Running', '# Pause Running\n\nbase\n');
    const room = await liveRoom(id);
    room.getText('content').insert(room.getText('content').length, 'typed\n');
    let release!: () => void;
    const gate = new Promise<void>((resolve) => (release = resolve));
    let atSnapshotStep = false;
    vi.spyOn(db, 'query').mockImplementation((async (sql: string, params?: unknown[]) => {
      if (SNAPSHOT_STEP.test(sql)) {
        atSnapshotStep = true;
        await gate;
      }
      return realQuery(sql, params);
    }) as never);
    const saving = collab.flushDoc(id);
    while (!atSnapshotStep) await new Promise((resolve) => setImmediate(resolve));
    let seen = '';
    const paused = collab.withSpaceSavesPaused(space, async () => {
      seen = await storage.readFreshDocBody(id);
    });
    for (const until = Date.now() + 100; Date.now() < until; ) await new Promise((resolve) => setImmediate(resolve));
    release();
    await paused;
    await saving;
    restoreDatabase();
    expect(seen).toBe('# Pause Running\n\nbase\ntyped\n');
    await closeRoom(id);
  });

  it('an edit refused during a long pause is not a failure: no retries, nothing given up, and it reaches the file as soon as the pause ends', async () => {
    const id = await newPage('Long Pause', '# Long Pause\n\nbase\n');
    const room = await liveRoom(id);
    const gaveUp = (): boolean => vi.mocked(console.error).mock.calls.some((c) => String(c[0]).includes(`giving up writing page ${id}`));
    await collab.withSpaceSavesPaused(space, async () => {
      room.getText('content').insert(room.getText('content').length, 'typed during the pause\n');
      // Far longer than the whole retry budget (8 attempts, up to a minute apart).
      for (let i = 0; i < 20; i++) {
        await vi.advanceTimersByTimeAsync(60_000);
        for (const until = Date.now() + 10; Date.now() < until; ) await new Promise((resolve) => setImmediate(resolve));
      }
      expect(gaveUp()).toBe(false);
    });
    expect(await storage.readFreshDocBody(id)).toBe('# Long Pause\n\nbase\n');
    await vi.advanceTimersByTimeAsync(1_000);
    await collab.settleRoomsForSync(space);
    expect(await storage.readFreshDocBody(id)).toBe('# Long Pause\n\nbase\ntyped during the pause\n');
    await closeRoom(id);
  });

  it('a table save firing during the reset does not undo it', async () => {
    const id = await newTable('Reset Table');
    const room = await liveRoom(id);
    setOwner(room, 0, 'room value');
    await collab.flushDoc(id);
    const remote = tableFixture(id);
    remote.rows[0].values.owner = 'remote value';

    await resetWithRetryInside(id, room, serializeTableFile(remote));
    expect((await tableOnDisk(id)).rows[0].values.owner).toBe('remote value');
    expect(owners(room)).toEqual(['remote value', 'va']);
    await closeRoom(id);
    expect((await tableOnDisk(id)).rows[0].values.owner).toBe('remote value');
  });
});

describe('a direct table write and a closing room', () => {
  beforeAll(() => collab.initCollab());

  it('a REST or MCP table patch waits for the closing room\'s final save instead of being overwritten by it', async () => {
    const id = await newTable('Table Patch Closing');
    const room = await liveRoom(id);
    setOwner(room, 1, 'room value');
    let release!: () => void;
    const gate = new Promise<void>((resolve) => (release = resolve));
    vi.spyOn(db, 'query').mockImplementation((async (sql: string, params?: unknown[]) => {
      if (SNAPSHOT_STEP.test(sql)) await gate;
      return realQuery(sql, params);
    }) as never);
    const closing = closeRoom(id);
    const patching = tables.updateRowCells(id, 'r0000001', { owner: 'via api' });
    for (const until = Date.now() + 200; Date.now() < until; ) await new Promise((resolve) => setImmediate(resolve));
    release();
    await closing;
    await patching;
    restoreDatabase();
    expect((await tableOnDisk(id)).rows.map((r) => r.values.owner)).toEqual(['via api', 'room value']);
  });
});

describe('a closing save whose snapshot step and file write both fail', () => {
  beforeAll(() => collab.initCollab());

  it('keeps the room state in memory: the next open resumes it over the older file, which it then rewrites', async () => {
    const id = await newPage('Both Cut', '# Both Cut\n\nbase\n');
    const room = await liveRoom(id);
    room.getText('content').insert(room.getText('content').length, 'last words\n');
    cutDatabase(SNAPSHOT_STEP);
    await withFileStepFailing(id, () => closeRoom(id));
    restoreDatabase();
    expect(await storage.readFreshDocBody(id)).toBe('# Both Cut\n\nbase\n');

    // The file is still what the room last knew, not an outside edit: the kept state is the newer one.
    const reopened = await liveRoom(id);
    expect(reopened.getText('content').toString()).toBe('# Both Cut\n\nbase\nlast words\n');
    await closeRoom(id);
    expect(await storage.readFreshDocBody(id)).toBe('# Both Cut\n\nbase\nlast words\n');
    expect(await backups(id)).toBe(0);
  });
});

describe('the shutdown flush of a table', () => {
  beforeAll(() => collab.initCollab());

  it('writes the file even when the snapshot step fails', async () => {
    const id = await newTable('Table Shutdown');
    const room = await liveRoom(id);
    setOwner(room, 0, 'last words');
    cutDatabase(SNAPSHOT_STEP);
    try {
      await collab.flushAll({ shutdown: true });
    } finally {
      collab.setShuttingDownForTests(false);
      restoreDatabase();
    }
    expect((await tableOnDisk(id)).rows[0].values.owner).toBe('last words');
    await closeRoom(id);
  });
});
