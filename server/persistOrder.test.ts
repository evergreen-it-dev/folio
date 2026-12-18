/**
 * Persist order of a document room (snapshot, file, marker), against real PG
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
    await collab.storeClientSnapshot(page.id, Y.encodeStateAsUpdate(client), '# Offline Made\n\nwritten offline');
    expect(await hashes(page.id)).toEqual({ marker: collab.docHash('# Offline Made\n\nwritten offline'), pending: null });

    const { room, type } = await open(page.id);
    type(' and online');
    expect(await withFileStepFailing(page.id, () => collab.persistDoc(page.id, room))).toBe(false);
    expect((await reopen(page.id)).getText('content').toString()).toBe('# Offline Made\n\nwritten offline and online');
  });

  it('stores no marker for a blank client body (the starter file is written instead)', async () => {
    const page = await storage.createPage({ space, parentPath: '', title: 'Blank Made', kind: 'doc' });
    await collab.storeClientSnapshot(page.id, Y.encodeStateAsUpdate(new Y.Doc()), '  ');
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

describe('room lifecycle', () => {
  type Persistence = { writeState: (name: string, doc: Y.Doc) => Promise<void> };
  const YCjs = createRequire(import.meta.url)('yjs') as typeof Y;
  const yws = createRequire(import.meta.url)('y-websocket/bin/utils') as { docs: Map<string, Y.Doc>; getPersistence: () => Persistence };
  beforeAll(() => collab.initCollab());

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
