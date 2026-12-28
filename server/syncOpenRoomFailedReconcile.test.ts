/**
 * A sync merge that cannot be applied to a room that stays open (`git show` fails): the room must not write its pre-merge
 * state over the merged file, its text stays recoverable, the sync reports an error, and the next sync applies the merge.
 * Real PG and real files.
 */
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import * as fs from 'node:fs/promises';
import * as path from 'node:path';
import { createRequire } from 'node:module';
import * as Y from 'yjs';
import { setUpTestSchema, deleteTestSpace } from './db/testSchema.js';
import * as db from './db/pool.js';
import * as storage from './storage.js';
import { DEFAULT_PAUSE_WAIT_MS, __setPauseWaitMsForTests } from './spaceWrites.js';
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
  __setPauseWaitMsForTests(0);
  teardownSchema = await setUpTestSchema();
  space = (await storage.createSpace(`Persist Order ${Date.now()}`, null)).slug;
});
afterAll(async () => {
  __setPauseWaitMsForTests(DEFAULT_PAUSE_WAIT_MS);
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

describe('an open room a sync merge could not be applied to', () => {
  beforeAll(() => collab.initCollab());

  /** The git calls of a sync with a remote, mocked; `merge` runs where the merge would rewrite the file. */
  function mockSync(id: string, merged: string, hooks: { conflict?: boolean; fetch?: () => Promise<void>; merge: () => Promise<void> }, rel: string): void {
    vi.spyOn(git, 'commitAll').mockResolvedValue(undefined as never);
    vi.spyOn(git, 'hasRemote').mockResolvedValue(true);
    vi.spyOn(git, 'fetch').mockImplementation((async () => hooks.fetch?.()) as never);
    vi.spyOn(git, 'headSha').mockResolvedValue('abc' as never);
    vi.spyOn(git, 'mergeFetchedRemote').mockImplementation((async () => {
      await hooks.merge();
      return { conflict: hooks.conflict ?? false };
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


  /** A merge that rewrites the file of `id` and cannot be applied to its open room: every `git show` fails. */
  function failingMerge(id: string, mergedText: string, rel: string, absPath: string, typeLocal: () => void): void {
    mockSync(id, mergedText, { merge: async () => {
      await fs.writeFile(absPath, mergedText, 'utf8');
      typeLocal();
    } }, rel);
    vi.spyOn(git, 'showFileAt').mockRejectedValue(new Error('git show failed (test)'));
    // The merge cannot be applied from the file on disk either (it would be read inside the pause).
    vi.spyOn(collab, 'reconcileLiveRoomAfterMerge').mockImplementation(() => {
      throw new Error('reconcile failed (test)');
    });
  }

  it('keeps unresolved markers through repeated flushes until the file is resolved', async () => {
    const id = await newPage('Held conflict', '# Doc\nbase\n');
    const room = await liveRoom(id);
    await collab.flushDoc(id);
    const entry = await storage.requireEntry(id);
    const rel = path.posix.join(storage.getRootPath(space), entry.relPath);
    const base = await fs.readFile(entry.absPath, 'utf8');
    const raw = base.replace('base\n', '<<<<<<< HEAD\nbase\n=======\nremote\n>>>>>>> origin/main\n');
    mockSync(id, raw, { conflict: true, merge: async () => {
      await fs.writeFile(entry.absPath, raw);
      const text = room.getText('content');
      text.insert(text.length, 'local\n');
    } }, rel);
    vi.spyOn(git, 'showFileAt').mockRejectedValue(new Error('git show failed'));
    vi.spyOn(git, 'fileMatchesCommit').mockResolvedValue(false);
    vi.spyOn(git, 'recordMergeConflicts').mockResolvedValue([]);
    vi.spyOn(git, 'commitConflictState').mockResolvedValue();
    try {
      expect((await gitSync.performSync(space)).status).toBe('conflict');
      await collab.flushDoc(id);
      await collab.flushDoc(id);
      expect(collab.isRoomHeldBack(id)).toBe(true);
      expect(await fs.readFile(entry.absPath, 'utf8')).toBe(raw);
      expect(await backups(id)).toBeGreaterThan(0);
      await fs.writeFile(entry.absPath, base.replace('base', 'resolved'));
      await collab.flushDoc(id);
      expect(collab.isRoomHeldBack(id)).toBe(false);
      expect(await storage.readFreshDocBody(id)).toContain('resolved');
    } finally {
      await closeRoom(id);
    }
  });

  it('a refused live body and icon edit must not partially apply the body', async () => {
    const id = await newPage('Live revision', '# Before\n');
    const room = await liveRoom(id);
    try {
      const current = room.getText('content').toString();
      await collab.withSpaceSavesPaused(space, async () => {
        await expect(collab.editDocBody(id, '# After\n', 'star', undefined, collab.bodyRevision(current))).rejects.toMatchObject({ status: 503 });
        expect(room.getText('content').toString()).toBe(current);
      });
    } finally {
      await closeRoom(id);
    }
  });

  it('retains both concurrent API edits to separate rows of a closed table', async () => {
    const id = await newTable('Concurrent API');
    await Promise.all([
      tables.updateRowCells(id, 'r0000001', { owner: 'first' }),
      tables.updateRowCells(id, 'r0000002', { owner: 'second' }),
    ]);
    const result = await storage.readFreshTableDoc(id);
    expect(result.rows.map((row) => row.values.owner)).toEqual(['first', 'second']);
  });

  it('refuses direct document and table renames during a Git pause', async () => {
    const doc = await newPage('Rename pause', '# Old\n');
    const table = await newTable('Rename table pause');
    await collab.withSpaceSavesPaused(space, async () => {
      const busy = { status: 503, code: 'page_saving' };
      await expect(collab.applyH1Rename(doc, 'New')).rejects.toMatchObject(busy);
      await expect(collab.applyH1Rename(table, 'New')).rejects.toMatchObject(busy);
      await expect(storage.renameDocDirect(doc, 'New')).rejects.toMatchObject(busy);
      await expect(storage.renameTableFile(table, 'New')).rejects.toMatchObject(busy);
    });
  });

  it('refuses form definition, pairing and metadata writes during a Git pause', async () => {
    const { id } = await storage.createPage({ space, parentPath: '', title: 'Form pause', kind: 'form' });
    const entry = await storage.requireEntry(id);
    const doc = await storage.readFreshFormDoc(id);
    const original = await fs.readFile(entry.absPath, 'utf8');
    await collab.withSpaceSavesPaused(space, async () => {
      const busy = { status: 503, code: 'page_saving' };
      await expect(storage.writeFormDoc(id, { ...doc, title: 'Change' })).rejects.toMatchObject(busy);
      await expect(storage.healFormTablePath(id, 'replacement.table.md')).rejects.toMatchObject(busy);
      await expect(storage.setFormIcon(entry, 'star')).rejects.toMatchObject(busy);
      await expect(storage.setFormOrder(entry, 13)).rejects.toMatchObject(busy);
    });
    expect(await fs.readFile(entry.absPath, 'utf8')).toBe(original);
  });

  it('refuses direct scene and header writes to a closed board during a Git pause', async () => {
    const { id } = await storage.createPage({ space, parentPath: '', title: 'Board pause', kind: 'board' });
    const entry = await storage.requireEntry(id);
    const original = await storage.readBoardSvg(id);
    await collab.withSpaceSavesPaused(space, async () => {
      const busy = { status: 503, code: 'page_saving' };
      await expect(storage.writeBoardSvg(id, original.replace('</svg>', '<!-- change --></svg>'), true)).rejects.toMatchObject(busy);
      await expect(storage.setBoardTitle(id, 'Changed')).rejects.toMatchObject(busy);
      await expect(storage.setBoardIcon(entry, 'star')).rejects.toMatchObject(busy);
      await expect(storage.setBoardOrder(entry, 13)).rejects.toMatchObject(busy);
    });
    expect(await storage.readBoardSvg(id)).toBe(original);
  });

  it('excludes direct repository writes while paused', async () => {
    const id = await newPage('Trash Demo', '# Trash\n');
    const table = await newTable('Table Demo');
    await collab.withSpaceSavesPaused(space, async () => {
      const busy = { status: 503, code: 'page_saving' };
      await expect(storage.saveAssetIntoRepo(space, 'test.txt', Buffer.from('abc'))).rejects.toMatchObject(busy);
      await expect(tables.updateRowCells(table, 'r0000001', { owner: 'new owner' })).rejects.toMatchObject(busy);
      await expect(storage.deletePage(id, null, async () => {})).rejects.toMatchObject(busy);
      await expect(storage.scanSpace(space)).rejects.toMatchObject(busy);
    });
    expect(await storage.readFreshDocBody(id)).toBe('# Trash\n');
  });

  it('a table: the file keeps the remote change, the local edit is in the backup, the sync is an error; the next sync merges both, even after a close in between', async () => {
    for (const closeBetween of [false, true]) {
      const id = await newTable(`Open Table ${closeBetween}`);
      const room = await liveRoom(id);
      await collab.flushDoc(id);
      const entry = await storage.requireEntry(id);
      const rel = path.posix.join(storage.getRootPath(space), entry.relPath);
      const remote = parseTableFile(await tableFile(id)) as TableDoc;
      remote.rows[0].values.owner = 'remote';
      const mergedText = serializeTableFile(remote);
      failingMerge(id, mergedText, rel, entry.absPath, () => setOwner(room, 1, 'local'));
      const res = await gitSync.performSync(space);
      expect(res.status).toBe('error');
      expect(res.lastError).toContain('could not be applied');
      // Nothing has saved since: the file is the merge result, and the local edit is in the backup.
      expect(parseTableFile(await tableFile(id))).toMatchObject({ rows: [{ values: { owner: 'remote' } }, { values: { owner: 'va' } }] });
      const saved = await realQuery<{ body: string }>('SELECT body FROM page_text_backups WHERE page_id = $1', [id]);
      expect(saved.map((b) => b.body).join('\n')).toContain('local');
      vi.restoreAllMocks();
      vi.spyOn(console, 'error').mockImplementation(() => undefined);
      vi.spyOn(console, 'warn').mockImplementation(() => undefined);
      if (closeBetween) {
        // The last save of the room applies the merge from the file on disk first: nothing is lost.
        await closeRoom(id);
        expect(parseTableFile(await tableFile(id))).toMatchObject({ rows: [{ values: { owner: 'remote' } }, { values: { owner: 'local' } }] });
        continue;
      }
      // The room's next save applies the merge from the file on disk (git show is not needed for that) and writes both.
      await collab.flushDoc(id);
      expect(parseTableFile(await tableFile(id))).toMatchObject({ rows: [{ values: { owner: 'remote' } }, { values: { owner: 'local' } }] });
      // The next sync, with `git show` working.
      mockSync(id, mergedText, { merge: async () => undefined }, rel);
      vi.spyOn(git, 'filesChangedBetween').mockResolvedValue([]); // nothing new came from the remote
      expect((await gitSync.performSync(space)).lastError).toBeNull();
      await collab.flushDoc(id);
      expect(parseTableFile(await tableFile(id))).toMatchObject({ rows: [{ values: { owner: 'remote' } }, { values: { owner: 'local' } }] });
      await closeRoom(id);
      vi.restoreAllMocks();
      vi.spyOn(console, 'error').mockImplementation(() => undefined);
      vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    }
  });

  it('a document: the same, with the retry on the next sync and with a close before it', async () => {
    for (const closeBetween of [false, true]) {
      const id = await newPage(`Open Doc ${closeBetween}`, '# M\n\nbase\n');
      const room = await liveRoom(id);
      await collab.flushDoc(id);
      const entry = await storage.requireEntry(id);
      const rel = path.posix.join(storage.getRootPath(space), entry.relPath);
      const merged = (await fs.readFile(entry.absPath, 'utf8')).replace('base\n', 'base from remote\n');
      failingMerge(id, merged, rel, entry.absPath, () => room.getText('content').insert(room.getText('content').length, 'local\n'));
      const res = await gitSync.performSync(space);
      expect(res.status).toBe('error');
      // Nothing has saved since: the file is the merge result, and the local edit is in the backup.
      expect(await storage.readFreshDocBody(id)).toBe('# M\n\nbase from remote\n');
      const saved = await realQuery<{ body: string }>('SELECT body FROM page_text_backups WHERE page_id = $1', [id]);
      expect(saved.map((b) => b.body).join('\n')).toContain('local');
      vi.restoreAllMocks();
      vi.spyOn(console, 'error').mockImplementation(() => undefined);
      vi.spyOn(console, 'warn').mockImplementation(() => undefined);
      if (closeBetween) {
        // The last save of the room applies the merge from the file on disk first: nothing is lost.
        await closeRoom(id);
        expect(await storage.readFreshDocBody(id)).toBe('# M\n\nbase from remote\nlocal\n');
        continue;
      }
      await collab.flushDoc(id);
      expect(await storage.readFreshDocBody(id)).toBe('# M\n\nbase from remote\nlocal\n');
      mockSync(id, merged, { merge: async () => undefined }, rel);
      vi.spyOn(git, 'filesChangedBetween').mockResolvedValue([]); // nothing new came from the remote
      expect((await gitSync.performSync(space)).lastError).toBeNull();
      await collab.flushDoc(id);
      expect(await storage.readFreshDocBody(id)).toBe('# M\n\nbase from remote\nlocal\n');
      await closeRoom(id);
      vi.restoreAllMocks();
      vi.spyOn(console, 'error').mockImplementation(() => undefined);
      vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    }
  });

  it('while the merge cannot be applied even from the file on disk, the room writes nothing but its snapshot, and the next save applies it', async () => {
    const id = await newPage('Held Back', '# M\n\nbase\n');
    const room = await liveRoom(id);
    await collab.flushDoc(id);
    const entry = await storage.requireEntry(id);
    const rel = path.posix.join(storage.getRootPath(space), entry.relPath);
    const merged = (await fs.readFile(entry.absPath, 'utf8')).replace('base\n', 'base from remote\n');
    failingMerge(id, merged, rel, entry.absPath, () => room.getText('content').insert(room.getText('content').length, 'local\n'));
    expect((await gitSync.performSync(space)).status).toBe('error');
    // The lookup the retry makes inside the next save fails (the first lookup of the save itself goes through).
    let lookups = 0;
    const realGet = storage.getEntry;
    const spy = vi.spyOn(storage, 'getEntry').mockImplementation((async (key: string) => {
      if (key === id && ++lookups === 2) throw new Error('lookup failed (test)');
      return realGet(key);
    }) as never);
    await collab.flushDoc(id);
    spy.mockRestore();
    expect(await storage.readFreshDocBody(id)).toBe('# M\n\nbase from remote\n'); // held back, not overwritten
    await collab.flushDoc(id);
    expect(await storage.readFreshDocBody(id)).toBe('# M\n\nbase from remote\nlocal\n');
    await closeRoom(id);
  });

  it('a board: the same holds back its scene until the merge is applied, then both changes are there', async () => {
    const el = (id: string, x: number): ExcalidrawElement =>
      ({ id, type: 'rectangle', x, y: 0, width: 100, height: 80, angle: 0, strokeColor: '#1e1e1e', backgroundColor: 'transparent', fillStyle: 'solid', strokeWidth: 1, strokeStyle: 'solid', roughness: 0, opacity: 100, groupIds: [], frameId: null, index: 'a0', roundness: null, seed: 1, version: 1, versionNonce: 1, isDeleted: false, boundElements: null, updated: 1, link: null, locked: false }) as ExcalidrawElement;
    const scene = (elements: ExcalidrawElement[]): ExcalidrawScene => ({ type: 'excalidraw', version: 2, source: 'test', elements, appState: { viewBackgroundColor: '#ffffff' }, files: {} });
    const page = await storage.createPage({ space, parentPath: '', title: 'Held Board', kind: 'board' });
    await storage.writeBoardSvg(page.id, renderSceneSvg(scene([el('a', 0)])), true);
    const id = page.id;
    const room = await liveRoom(id);
    await collab.flushDoc(id);
    const entry = await storage.requireEntry(id);
    const rel = path.posix.join(storage.getRootPath(space), entry.relPath);
    const mergedSvg = renderSceneSvg(scene([el('a', 0), el('remote', 300)]));
    failingMerge(id, mergedSvg, rel, entry.absPath, () => room.transact(() => collab.boardRoots(room).elements.set('local', { ...el('local', 600), version: 3 })));
    expect((await gitSync.performSync(space)).status).toBe('error');
    const ids = async (): Promise<string[]> => decodeScenePayload(extractScenePayload(await fs.readFile(entry.absPath, 'utf8'))!).elements.map((e) => e.id).sort();
    expect(await ids()).toEqual(['a', 'remote']); // held back: the merge result stands
    await collab.flushDoc(id); // the next save applies the merge from the file on disk
    expect(await ids()).toEqual(['a', 'local', 'remote']);
    await closeRoom(id);
  });

  it('git show failing is not enough to hold a room back: inside the pause the merge is applied from the file on disk', async () => {
    const id = await newPage('Disk Fallback', '# M\n\nbase\n');
    const room = await liveRoom(id);
    await collab.flushDoc(id);
    const entry = await storage.requireEntry(id);
    const rel = path.posix.join(storage.getRootPath(space), entry.relPath);
    const merged = (await fs.readFile(entry.absPath, 'utf8')).replace('base\n', 'base from remote\n');
    mockSync(id, merged, { merge: async () => {
      await fs.writeFile(entry.absPath, merged, 'utf8');
      room.getText('content').insert(room.getText('content').length, 'local\n');
    } }, rel);
    vi.spyOn(git, 'showFileAt').mockRejectedValue(new Error('git show failed (test)'));
    const res = await gitSync.performSync(space);
    expect(res.lastError).toBeNull();
    expect(room.getText('content').toString()).toBe('# M\n\nbase from remote\nlocal\n');
    await collab.flushDoc(id);
    expect(await storage.readFreshDocBody(id)).toBe('# M\n\nbase from remote\nlocal\n');
    await closeRoom(id);
  });

  it('G1b: a save that fires while the post-pause git show still runs does not write the pre-merge text', async () => {
    const id = await newPage('G1b Save In Gap', '# M\n\nbase\n');
    const room = await liveRoom(id);
    await collab.flushDoc(id);
    const entry = await storage.requireEntry(id);
    const rel = path.posix.join(storage.getRootPath(space), entry.relPath);
    const merged = (await fs.readFile(entry.absPath, 'utf8')).replace('base\n', 'base from remote\n');
    mockSync(id, merged, { merge: async () => {
      await fs.writeFile(entry.absPath, merged, 'utf8');
      room.getText('content').insert(room.getText('content').length, 'local\n');
    } }, rel);
    // The merge cannot be applied from the file on disk either, so the room is held back.
    vi.spyOn(collab, 'reconcileLiveRoomAfterMerge').mockImplementation(() => {
      throw new Error('reconcile failed (test)');
    });
    let calls = 0;
    let inGap = '';
    vi.spyOn(git, 'showFileAt').mockImplementation((async () => {
      calls += 1;
      if (calls === 3) {
        // After the pause: the room's rescheduled save fires while git show runs.
        await collab.flushDoc(id);
        inGap = await storage.readFreshDocBody(id);
      }
      throw new Error('git show failed (test)');
    }) as never);
    await gitSync.performSync(space);
    vi.restoreAllMocks();
    vi.spyOn(console, 'error').mockImplementation(() => undefined);
    vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    await collab.flushDoc(id);
    expect(inGap).toContain('base from remote');
    expect(await storage.readFreshDocBody(id)).toBe('# M\n\nbase from remote\nlocal\n');
    await closeRoom(id);
  });

  it('a held-back room whose file changed outside after the merge was read takes the file in full, with its text in the backup, and no fork', async () => {
    const id = await newPage('Held Then Edited', '# M\n\nbase\n');
    const room = await liveRoom(id);
    await collab.flushDoc(id);
    const entry = await storage.requireEntry(id);
    const rel = path.posix.join(storage.getRootPath(space), entry.relPath);
    const merged = (await fs.readFile(entry.absPath, 'utf8')).replace('base\n', 'base from remote\n');
    failingMerge(id, merged, rel, entry.absPath, () => room.getText('content').insert(room.getText('content').length, 'local\n'));
    expect((await gitSync.performSync(space)).status).toBe('error');
    vi.restoreAllMocks();
    vi.spyOn(console, 'error').mockImplementation(() => undefined);
    vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    await fs.writeFile(entry.absPath, merged.replace('base from remote', 'edited outside'), 'utf8');
    await collab.flushDoc(id);
    expect(room.getText('content').toString()).toBe('# M\n\nedited outside\n');
    expect(await storage.readFreshDocBody(id)).toBe('# M\n\nedited outside\n');
    const saved = await realQuery<{ body: string }>('SELECT body FROM page_text_backups WHERE page_id = $1', [id]);
    expect(saved.map((b) => b.body).join('\n')).toContain('local');
    await closeRoom(id);
  });

  it('G2: a reset while the room is held back does not double its text on the next save', async () => {
    const id = await newPage('G2 Reset Held', '# M\n\nbase\n');
    const room = await liveRoom(id);
    await collab.flushDoc(id);
    const entry = await storage.requireEntry(id);
    const rel = path.posix.join(storage.getRootPath(space), entry.relPath);
    const merged = (await fs.readFile(entry.absPath, 'utf8')).replace('base\n', 'base from remote\n');
    failingMerge(id, merged, rel, entry.absPath, () => room.getText('content').insert(room.getText('content').length, 'local\n'));
    expect((await gitSync.performSync(space)).status).toBe('error');
    vi.restoreAllMocks();
    vi.spyOn(console, 'error').mockImplementation(() => undefined);
    vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    const remote = (await fs.readFile(entry.absPath, 'utf8')).replace('base from remote\n', 'reset text\n');
    vi.spyOn(git, 'hasRemote').mockResolvedValue(true);
    vi.spyOn(git, 'aheadBehind').mockResolvedValue({ ahead: 0, behind: 0 });
    vi.spyOn(git, 'resetToRemote').mockImplementation((async () => {
      await fs.writeFile(entry.absPath, remote, 'utf8');
      return { backupRef: null, changed: [rel] };
    }) as never);
    expect((await gitSync.resetSpaceToRemote(space)).status).toBe('clean');
    vi.restoreAllMocks();
    vi.spyOn(console, 'error').mockImplementation(() => undefined);
    vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    await collab.flushDoc(id);
    expect(room.getText('content').toString()).toBe('# M\n\nreset text\n');
    expect(await storage.readFreshDocBody(id)).toBe('# M\n\nreset text\n');
    await closeRoom(id);
  });

  it('G3: a reorder of the open page during the merge, with git show failing, does not double its text: a file that is not the merge result is not forked in', async () => {
    const id = await newPage('G3 Reorder', '# M\n\nbase\n');
    const room = await liveRoom(id);
    await collab.flushDoc(id);
    const entry = await storage.requireEntry(id);
    const rel = path.posix.join(storage.getRootPath(space), entry.relPath);
    const merged = (await fs.readFile(entry.absPath, 'utf8')).replace('base\n', 'base from remote\n');
    mockSync(id, merged, { merge: async () => {
      await fs.writeFile(entry.absPath, merged, 'utf8');
      room.getText('content').insert(room.getText('content').length, 'local\n');
      // A frontmatter-only write that carries the live text (the old behaviour of the sidebar's Up/Down).
      await storage.setDocOrder(await storage.requireEntry(id), 5, collab.getLiveText(id)!);
    } }, rel);
    vi.spyOn(git, 'showFileAt').mockRejectedValue(new Error('git show failed (test)'));
    await gitSync.performSync(space);
    vi.restoreAllMocks();
    vi.spyOn(console, 'error').mockImplementation(() => undefined);
    vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    await collab.flushDoc(id);
    const text = room.getText('content').toString();
    await closeRoom(id);
    expect(text.split('local').length - 1).toBe(1);
  });
});
