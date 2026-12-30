/**
 * A shutdown while the database is down, with a tab still open (review of #130, F1): the room state goes to
 * data/room-spool, the next process resumes it, and what was typed is in the page once. Then what may never happen with
 * such an entry, and index updates PostgreSQL refuses for good (F2). Real PG and real files; the outage is a `query` spy.
 */
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import * as fs from 'node:fs/promises';
import * as os from 'node:os';
import * as path from 'node:path';
import { createRequire } from 'node:module';
import * as Y from 'yjs';
import { setUpTestSchema, deleteTestSpace, allowDelete } from './db/testSchema.js';
import * as db from './db/pool.js';
import * as storage from './storage.js';
import * as collab from './collab.js';
import * as cluster from './cluster/index.js';
import * as spool from './roomSpool.js';
import * as authStore from './auth/store.js';
import { emptyTrash, listTrash, purgeTrashItem, restoreTrashItem } from './trash/service.js';
import { __setTrashRootForTests, getTrashRoot, TRASH_DIR } from './trash/paths.js';
import { decodeScenePayload, extractScenePayload, renderSceneSvg, type ExcalidrawElement, type ExcalidrawScene } from './confluenceWhiteboard.js';
import { parseTableFile } from '../shared/tables/index.js';
import type { TableColumn, TableDoc, User } from '../shared/contracts.js';

const require = createRequire(import.meta.url);
const YCjs = require('yjs') as typeof Y;
const yws = require('y-websocket/bin/utils') as {
  docs: Map<string, Y.Doc>;
  getPersistence: () => { writeState(id: string, doc: Y.Doc): Promise<void> };
};
const realQuery = db.query;
const SECRET = 'typed in the outage';

let teardownSchema: () => Promise<void>;
let space: string;
let other: string;
let admin: User;
let spoolDir: string;
let trashBefore: string;
let trashRoot: string;
const logged: string[] = [];

beforeAll(async () => {
  teardownSchema = await setUpTestSchema();
  admin = await authStore.createUser({ name: 'Spool Admin', email: `spool-${Date.now()}@example.com`, passwordHash: 'x', isAdmin: true });
  space = (await storage.createSpace(`Room Spool ${Date.now()}`, null)).slug;
  other = (await storage.createSpace(`Room Spool Other ${Date.now()}`, null)).slug;
  trashBefore = getTrashRoot();
  trashRoot = await fs.mkdtemp(path.join(path.dirname(TRASH_DIR), '.trash-spool-test-'));
  __setTrashRootForTests(trashRoot);
  collab.initCollab();
});
afterAll(async () => {
  __setTrashRootForTests(trashBefore);
  await fs.rm(trashRoot, { recursive: true, force: true });
  await deleteTestSpace(space);
  await deleteTestSpace(other);
  await teardownSchema();
});
beforeEach(async () => {
  spoolDir = path.join(await fs.mkdtemp(path.join(os.tmpdir(), 'folio-spool-')), 'room-spool');
  spool.setRoomSpoolForTests({ dir: spoolDir });
  collab.setSettleMaxBytesForTests();
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
  logged.length = 0;
  const note = (...args: unknown[]) => void logged.push(args.map((a) => (a instanceof Error ? `${a.message} ${a.stack}` : String(a))).join(' '));
  for (const level of ['error', 'warn', 'log'] as const) vi.spyOn(console, level).mockImplementation(note);
});
afterEach(async () => {
  restoreDatabase();
  collab.setShuttingDownForTests(false);
  cluster.configureCluster(null);
  cluster.setClusterRuntime(null);
  collab.clearRoomsAfterFlush();
  await spool.spoolSettled();
  vi.clearAllTimers();
  vi.useRealTimers();
  vi.restoreAllMocks();
  await fs.rm(path.dirname(spoolDir), { recursive: true, force: true });
});

function cutDatabase(match = /./, code?: string): void {
  const answer = async (sql: string, params?: unknown[]): Promise<unknown[]> => {
    if (match.test(sql)) throw Object.assign(new Error('database cut (test)'), code ? { code } : {});
    return realQuery(sql, params);
  };
  vi.spyOn(db, 'query').mockImplementation(answer as never);
  vi.spyOn(db, 'queryOne').mockImplementation((async (sql: string, params?: unknown[]) => (await answer(sql, params))[0]) as never);
}
function restoreDatabase(): void {
  for (const fn of [db.query, db.queryOne]) if (vi.isMockFunction(fn)) fn.mockRestore();
}

async function liveRoom(id: string): Promise<Y.Doc> {
  await collab.ensureDocSeeded(id);
  return yws.docs.get(id)!;
}
async function closeRoom(id: string): Promise<void> {
  const saving = yws.getPersistence().writeState(id, yws.docs.get(id)!);
  yws.docs.delete(id);
  await saving;
}
/** What server/index.ts does on SIGTERM; then the process, with all it holds in memory, is gone. */
async function shutDown(): Promise<void> {
  await collab.flushAll({ shutdown: true });
  await collab.settleForShutdown(10_000);
  collab.clearRoomsAfterFlush();
  vi.clearAllTimers();
}
const absOf = async (id: string): Promise<string> => (await storage.requireEntry(id)).absPath;
const fileOf = async (id: string): Promise<string> => fs.readFile(await absOf(id), 'utf8');
const entries = (): Promise<string[]> => fs.readdir(spoolDir).catch(() => []);
/** The entries alone, without the counts of tries beside them. */
const rooms = async (): Promise<string[]> => (await entries()).filter((name) => name.endsWith('.room'));

/** The browser: a document of its own that talks to a room by updates, and outlives the server. */
class Tab {
  doc = new Y.Doc();
  async open(id: string): Promise<this> {
    this.sync(await liveRoom(id));
    return this;
  }
  /** Both ways, as the sync protocol does when a connection opens. */
  sync(room: Y.Doc): void {
    Y.applyUpdate(this.doc, YCjs.encodeStateAsUpdate(room, Y.encodeStateVector(this.doc)));
    YCjs.applyUpdate(room, Y.encodeStateAsUpdate(this.doc, YCjs.encodeStateVector(room)));
  }
}

const COLUMNS: TableColumn[] = [
  { id: 'owner', name: 'Owner', type: 'text' },
  { id: 'goal', name: 'Goal', type: 'longtext' },
];
const element = (id: string, x: number, index: string): ExcalidrawElement => ({
  id, type: 'rectangle', x, y: 0, width: 100, height: 80, angle: 0, strokeColor: '#1e1e1e', backgroundColor: 'transparent', fillStyle: 'solid',
  strokeWidth: 1, strokeStyle: 'solid', roughness: 0, opacity: 100, groupIds: [], frameId: null, index, roundness: null, seed: 1, version: 1,
  versionNonce: 1, isDeleted: false, boundElements: null, updated: 1, link: null, locked: false,
}) as ExcalidrawElement;

interface Kind {
  kind: string;
  create(title: string, where?: string): Promise<string>;
  /** What a person does in the tab. */
  type(doc: Y.Doc): void;
  /** What the page says, from its file; `typed` is what it has to say after type(), each thing once. */
  read(file: string): unknown;
  typed: unknown;
  /** Another version of the file, as git or an editor on the disk makes it. */
  outside(file: string): string;
}
const doc: Kind = {
  kind: 'doc',
  create: async (title, where = space) => {
    const { id } = await storage.createPage({ space: where, parentPath: '', title, kind: 'doc' });
    await storage.writeDocBody(id, '# Before\n\nbase\n');
    return id;
  },
  type: (d) => d.getText('content').insert(d.getText('content').length, `${SECRET}\n`),
  read: (file) => storage.splitLeadingFrontmatter(file).body.trim(),
  typed: `# Before\n\nbase\n${SECRET}`,
  outside: (file) => file.replace(SECRET, 'from outside'),
};
const table: Kind = {
  kind: 'table',
  create: async (title, where = space) => {
    const { id } = await storage.createPage({ space: where, parentPath: '', title, kind: 'table', columns: COLUMNS });
    await storage.writeTableDoc(id, {
      meta: { id, version: 1, rowIds: 'column' }, head: '# Plan\n\nprose\n\n', tail: '', columns: COLUMNS.map((c) => ({ ...c })), views: [],
      rows: [{ id: 'r0000001', values: { owner: 'sk', goal: 'Ship it' } }],
    });
    return id;
  },
  type: (d) => d.transact(() => {
    const { rows, head } = collab.tableRoots(d);
    const goal = rows.get(0).get('goal') as Y.Text;
    goal.insert(goal.length, ` ${SECRET}`);
    head.insert(head.toString().indexOf('prose') + 5, ` ${SECRET}`);
    const row = new Y.Map<unknown>();
    rows.push([row]);
    row.set('id', 'r0000003');
    row.set('owner', 'new row');
    row.set('goal', new Y.Text('its text'));
  }),
  read: (file) => {
    const { head, rows } = parseTableFile(file) as TableDoc;
    return { head: head.trim(), rows: rows.map((r) => [r.id, r.values.owner, r.values.goal]) };
  },
  typed: { head: `# Plan\n\nprose ${SECRET}`, rows: [['r0000001', 'sk', `Ship it ${SECRET}`], ['r0000003', 'new row', 'its text']] },
  outside: (file) => file.replaceAll(SECRET, 'from outside'),
};
const boardFile = (els: ExcalidrawElement[]): string =>
  renderSceneSvg({ type: 'excalidraw', version: 2, source: 'test', elements: els, appState: { viewBackgroundColor: '#ffffff' }, files: {} } as ExcalidrawScene);
const board: Kind = {
  kind: 'board',
  create: async (title, where = space) => {
    const { id } = await storage.createPage({ space: where, parentPath: '', title, kind: 'board' });
    await storage.writeBoardSvg(id, boardFile([element('a', 0, 'a0')]), true);
    return id;
  },
  type: (d) => d.transact(() => {
    const elements = d.getMap<ExcalidrawElement>('elements');
    elements.set('b', element('b', 200, 'a1'));
    elements.set('a', { ...elements.get('a')!, x: 50, version: 2 });
  }),
  read: (file) => decodeScenePayload(extractScenePayload(file)!).elements.map((e) => [e.id, e.x]),
  typed: [['a', 50], ['b', 200]],
  outside: (file) => file.replace(/<svg[\s\S]*$/, boardFile([element('z', 7, 'a0')])),
};
const kinds = [doc, table, board];
const texts = [doc, table];

/** The page is open in a tab, the database goes, the person types, the server stops. */
async function outage(k: Kind, title: string, tab = new Tab()): Promise<{ id: string; tab: Tab }> {
  const id = await k.create(title);
  await tab.open(id);
  const room = yws.docs.get(id)!;
  const abs = await absOf(id);
  cutDatabase();
  k.type(tab.doc);
  tab.sync(room);
  await shutDown();
  expect(k.read(await fs.readFile(abs, 'utf8'))).toEqual(k.typed);
  return { id, tab };
}
describe('a shutdown while the database is down, with a tab still open', () => {
  it.each(kinds)('$kind: what was typed is there once after the tab returns', async (k) => {
    const { id, tab } = await outage(k, `Returns ${k.kind}`);
    restoreDatabase();
    const room = await liveRoom(id);
    tab.sync(room);
    await closeRoom(id);
    expect(k.read(await fileOf(id))).toEqual(k.typed);
    expect(await entries()).toEqual([]);
    // And it stays so: the row has the state now.
    tab.sync(await liveRoom(id));
    await closeRoom(id);
    expect(k.read(await fileOf(id))).toEqual(k.typed);
  });

  it.each(kinds)('$kind: the start stores the state before anybody opens the page, and the tab may return later', async (k) => {
    const { id, tab } = await outage(k, `At start ${k.kind}`);
    expect(await entries()).toHaveLength(1);
    restoreDatabase();
    await collab.settleRoomSpool();
    expect(await entries()).toEqual([]);
    expect(yws.docs.has(id)).toBe(false);
    collab.clearRoomsAfterFlush(); // nothing of it is only in memory
    tab.sync(await liveRoom(id));
    await closeRoom(id);
    expect(k.read(await fileOf(id))).toEqual(k.typed);
    const [row] = await realQuery<{ plain_text: string | null }>('SELECT plain_text FROM pages_index WHERE id = $1', [id]);
    if (k !== board) expect(row.plain_text).toContain(SECRET);
  });

  it.each(kinds)('$kind: a room that closed in the outage, and then a crash', async (k) => {
    const id = await k.create(`Crash ${k.kind}`);
    const tab = await new Tab().open(id);
    cutDatabase();
    k.type(tab.doc);
    tab.sync(yws.docs.get(id)!);
    await closeRoom(id);
    collab.clearRoomsAfterFlush();
    restoreDatabase();
    tab.sync(await liveRoom(id));
    await closeRoom(id);
    expect(k.read(await fileOf(id))).toEqual(k.typed);
  });

  it.each(kinds)('$kind: the database comes back before the process ends: the state is stored and nothing stays on disk', async (k) => {
    const id = await k.create(`Back ${k.kind}`);
    const tab = await new Tab().open(id);
    cutDatabase();
    k.type(tab.doc);
    tab.sync(yws.docs.get(id)!);
    await closeRoom(id);
    expect(await entries()).toHaveLength(1);
    restoreDatabase();
    await collab.retryKeptStates();
    await spool.spoolSettled();
    expect(await entries()).toEqual([]);
    tab.sync(await liveRoom(id));
    await closeRoom(id);
    expect(k.read(await fileOf(id))).toEqual(k.typed);
  });

  it('two outages in a row: the second state replaces the first', async () => {
    const { id, tab } = await outage(doc, 'Twice');
    restoreDatabase();
    const room = await liveRoom(id);
    tab.sync(room);
    cutDatabase();
    tab.doc.getText('content').insert(tab.doc.getText('content').length, 'second\n');
    tab.sync(room);
    await shutDown();
    expect(await entries()).toHaveLength(1);
    restoreDatabase();
    tab.sync(await liveRoom(id));
    await closeRoom(id);
    expect(doc.read(await fileOf(id))).toBe(`${String(doc.typed)}\nsecond`);
  });

  it('a save that reaches the database leaves nothing on disk', async () => {
    const id = await doc.create('No outage');
    const tab = await new Tab().open(id);
    doc.type(tab.doc);
    tab.sync(yws.docs.get(id)!);
    await shutDown();
    expect(await entries()).toEqual([]);
  });

  it('a state is not called lost when it is on disk', async () => {
    await outage(doc, 'Not lost');
    expect(logged.join('\n')).not.toMatch(/lost with the process/);
    expect(logged.join('\n')).toMatch(/1 kept room state\(s\) wait on disk/);
  });
});

describe('the start does not hang on an entry', () => {
  it.each(kinds)('$kind: a state that fails every time is given up, and the page opens with its text', async (k) => {
    const { id } = await outage(k, `Fails ${k.kind}`);
    restoreDatabase();
    for (let i = 0; i < 3; i++) {
      cutDatabase(/room_epoch::text/);
      await collab.settleRoomSpool();
      restoreDatabase();
      expect(await entries()).not.toEqual([]);
    }
    cutDatabase(/room_epoch::text/);
    await collab.settleRoomSpool();
    expect(await entries()).toEqual([]);
    restoreDatabase();
    await liveRoom(id);
    await closeRoom(id);
    expect(k.read(await fileOf(id))).toEqual(k.typed);
  });

  it('a large entry waits for the opening of its page, and is not counted as tried; one of a page that is gone is still dropped', async () => {
    const { id, tab } = await outage(doc, 'Large');
    restoreDatabase();
    collab.setSettleMaxBytesForTests(10);
    for (let i = 0; i < 5; i++) await collab.settleRoomSpool();
    expect(await entries()).toHaveLength(1);
    tab.sync(await liveRoom(id));
    await closeRoom(id);
    await spool.spoolSettled();
    expect(await entries()).toEqual([]);
    expect(doc.read(await fileOf(id))).toBe(doc.typed);
    await spool.writeSpool({ pageId: 'gone', fileHash: 'h', epoch: 1, indexBehind: false, state: new Uint8Array(100) });
    await collab.settleRoomSpool();
    expect(await entries()).toEqual([]);
  });

  it('other work gets its turn between two entries', async () => {
    for (const pageId of ['a', 'b', 'c']) await spool.writeSpool({ pageId, fileHash: 'h', epoch: 1, indexBehind: false, state: new Uint8Array(1) });
    const order: string[] = [];
    vi.spyOn(storage, 'getEntry').mockImplementation(async () => {
      order.push('entry');
      setImmediate(() => order.push('other'));
      return undefined;
    });
    await collab.settleRoomSpool();
    expect(order.slice(0, 5)).toEqual(['entry', 'other', 'entry', 'other', 'entry']);
  });
});

describe('a page that was only read in the outage', () => {
  it.each(kinds)('$kind: writes no entry and is not called lost, nor does one whose edits are stored', async (k) => {
    const id = await k.create(`Only read ${k.kind}`);
    await liveRoom(id);
    await closeRoom(id); // the row has a snapshot
    const abs = await absOf(id);
    const before = await fs.readFile(abs, 'utf8');
    const tab = await new Tab().open(id);
    cutDatabase();
    await shutDown();
    expect(await entries()).toEqual([]);
    expect(logged.join('\n')).not.toMatch(/lost with the process/);
    expect(await fs.readFile(abs, 'utf8')).toBe(before);
    restoreDatabase();
    tab.sync(await liveRoom(id));
    const room = yws.docs.get(id)!;
    k.type(tab.doc);
    tab.sync(room);
    await collab.flushDoc(id); // stored: nothing is ahead of the row again
    cutDatabase();
    await shutDown();
    expect(await entries()).toEqual([]);
    restoreDatabase();
    tab.sync(await liveRoom(id));
    await closeRoom(id);
    expect(k.read(await fileOf(id))).toEqual(k.typed);
  });

  it('a change the file does not show still goes to disk: a tab would bring it back', async () => {
    const id = await doc.create('Undone');
    const tab = await new Tab().open(id);
    cutDatabase();
    const text = tab.doc.getText('content');
    text.insert(0, 'x');
    text.delete(0, 1);
    tab.sync(yws.docs.get(id)!);
    await shutDown();
    expect(await entries()).toHaveLength(1);
  });
});

describe('a kept room state never brings content back', () => {
  it.each(kinds)('$kind: a file changed meanwhile wins, and the entry goes', async (k) => {
    const { id } = await outage(k, `Outside ${k.kind}`);
    restoreDatabase();
    const outside = k.outside(await fileOf(id));
    await fs.writeFile(await absOf(id), outside);
    await liveRoom(id);
    expect(await entries()).toEqual([]);
    await closeRoom(id);
    if (k === board) expect(k.read(await fileOf(id))).toContainEqual(['z', 7]);
    else expect(await fileOf(id)).toBe(outside);
    if (k === board) expect(k.read(await fileOf(id))).not.toContainEqual(['b', 200]);
  });

  it.each(kinds)('$kind: a newer state in the database wins over the entry', async (k) => {
    const { id } = await outage(k, `Newer ${k.kind}`);
    const [name] = await entries();
    const saved = await fs.readFile(path.join(spoolDir, name));
    restoreDatabase();
    await liveRoom(id);
    await closeRoom(id);
    await spool.spoolSettled();
    const row = async () => (await realQuery<{ room_epoch: string }>('SELECT room_epoch::text FROM ydoc_state WHERE page_id = $1', [id]))[0].room_epoch;
    // The entry as a second process, or a delete that failed, would leave it: the file still has its hash.
    await fs.writeFile(path.join(spoolDir, name), saved);
    const before = await row();
    const read = vi.spyOn(console, 'warn');
    await collab.settleRoomSpool();
    expect(read.mock.calls.flat().join()).toMatch(/out of date/);
    expect(await entries()).toEqual([]);
    expect(await row()).toBe(before);
  });

  it.each([
    ['cut short', (b: Buffer) => b.subarray(0, b.length - 5)],
    ['a flipped byte', (b: Buffer) => { const c = Buffer.from(b); c[c.length - 3] ^= 0xff; return c; }],
    ['empty', () => Buffer.alloc(0)],
    ['no entry at all', () => Buffer.from('<html>not an entry, but long enough to look for a header in it</html>')],
  ])('a damaged entry (%s) is dropped and the page opens from its file', async (_what, damage) => {
    const { id } = await outage(doc, `Damaged ${_what}`);
    const file = path.join(spoolDir, (await entries())[0]);
    await fs.writeFile(file, damage(await fs.readFile(file)));
    restoreDatabase();
    expect((await liveRoom(id)).getText('content').toString().trim()).toBe(doc.typed);
    expect(await entries()).toEqual([]);
    await closeRoom(id);
    await fs.writeFile(file, damage(Buffer.from('x'.repeat(100))));
    await collab.settleRoomSpool();
    expect(await entries()).toEqual([]);
  });

  it('an entry whose state does not say what the file says is not used', async () => {
    const { id } = await outage(doc, 'Forged');
    const forged = new Y.Doc();
    forged.getText('content').insert(0, 'something else\n');
    const entry = (await spool.readSpool(id))!;
    await spool.writeSpool({ ...entry, state: Y.encodeStateAsUpdate(forged) });
    restoreDatabase();
    expect((await liveRoom(id)).getText('content').toString().trim()).toBe(doc.typed);
    await closeRoom(id);
    expect(doc.read(await fileOf(id))).toBe(doc.typed);
  });

  it.each(kinds)('$kind: a purged page takes its entry along', async (k) => {
    const { id } = await outage(k, `Purged ${k.kind}`);
    restoreDatabase();
    await storage.deletePage(id, null, allowDelete);
    const item = (await listTrash(admin, false, { space })).items[0];
    expect(await entries()).toHaveLength(1); // the page may still be restored
    await purgeTrashItem(admin, item.id, false);
    await spool.spoolSettled();
    expect(await entries()).toEqual([]);
  });

  it('a purge also forgets a state that is still in memory', async () => {
    const id = await doc.create('Purged early');
    const tab = await new Tab().open(id);
    cutDatabase();
    doc.type(tab.doc);
    tab.sync(yws.docs.get(id)!);
    await closeRoom(id);
    restoreDatabase();
    await storage.deletePage(id, null, allowDelete);
    await emptyTrash(admin, false, space);
    await collab.retryKeptStates();
    await spool.spoolSettled();
    expect(await entries()).toEqual([]);
    expect(await realQuery('SELECT 1 FROM page_text_backups WHERE page_id = $1', [id])).toEqual([]);
  });

  it('a page in the trash is not brought back by the start; its entry goes', async () => {
    const { id } = await outage(doc, 'Trashed');
    restoreDatabase();
    const abs = await absOf(id);
    await storage.deletePage(id, null, allowDelete);
    await collab.settleRoomSpool();
    expect(await entries()).toEqual([]);
    await expect(fs.access(abs)).rejects.toMatchObject({ code: 'ENOENT' });
    expect(await storage.getEntry(id)).toBeUndefined();
  });

  it('a page restored from the trash resumes its entry: the text is there once', async () => {
    const { id, tab } = await outage(doc, 'Restored');
    restoreDatabase();
    await storage.deletePage(id, null, allowDelete);
    const item = (await listTrash(admin, false, { space })).items[0];
    await restoreTrashItem(admin, item.id, false);
    tab.sync(await liveRoom(id));
    await closeRoom(id);
    expect(doc.read(await fileOf(id))).toBe(doc.typed);
  });

  it.each(texts)('$kind: a page whose file moved to another space is saved there only', async (k) => {
    const { id, tab } = await outage(k, `Moved ${k.kind}`);
    restoreDatabase();
    const from = await absOf(id);
    const to = path.join(path.dirname(await absOf(await doc.create('Neighbour', other))), path.basename(from));
    await fs.rename(from, to);
    await storage.scanSpace(other);
    await storage.scanSpace(space);
    expect((await storage.requireEntry(id)).space).toBe(other);
    tab.sync(await liveRoom(id));
    await closeRoom(id);
    expect(k.read(await fs.readFile(to, 'utf8'))).toEqual(k.typed);
    await expect(fs.access(from)).rejects.toMatchObject({ code: 'ENOENT' });
  });

  it('a page restricted meanwhile stays restricted: the entry says nothing of who may read it', async () => {
    const { id } = await outage(doc, 'Restricted');
    restoreDatabase();
    await realQuery('INSERT INTO page_access (page_id, owner_id) VALUES ($1, $2)', [id, admin.id]);
    const rule = () => realQuery('SELECT * FROM page_access WHERE page_id = $1', [id]);
    const before = await rule();
    await collab.settleRoomSpool();
    expect(await rule()).toEqual(before);
    expect(await entries()).toEqual([]);
  });

  it('a save that did not write the file keeps nothing on disk', async () => {
    const id = await doc.create('Not written');
    const tab = await new Tab().open(id);
    const dir = path.dirname(await absOf(id));
    cutDatabase();
    doc.type(tab.doc);
    tab.sync(yws.docs.get(id)!);
    await fs.chmod(dir, 0o555);
    try {
      await shutDown();
    } finally {
      await fs.chmod(dir, 0o755);
    }
    expect(await entries()).toEqual([]);
    expect(logged.join('\n')).toMatch(/1 kept room state\(s\) could not be saved before shutdown and are lost/);
  });

  it('an entry whose file cannot be read now stays for the next open', async () => {
    const { id } = await outage(doc, 'Unreadable');
    restoreDatabase();
    const abs = await absOf(id);
    await fs.rename(abs, `${abs}.away`);
    await collab.settleRoomSpool();
    expect(await rooms()).toHaveLength(1);
    await fs.rename(`${abs}.away`, abs);
    await collab.settleRoomSpool();
    expect(await entries()).toEqual([]);
  });
});

describe('the files of data/room-spool', () => {
  const entry = (pageId: string, size = 10): spool.SpooledState => ({ pageId, fileHash: 'h', epoch: 1, indexBehind: false, state: new Uint8Array(size) });

  it('only the owner may read them, the name tells nothing, and no log line has the text', async () => {
    const { id } = await outage(doc, 'Private');
    const [name] = await entries();
    expect(name).toMatch(/^[0-9a-f]{64}\.room$/);
    expect(name).not.toContain(id);
    expect((await fs.stat(spoolDir)).mode & 0o777).toBe(0o700);
    expect((await fs.stat(path.join(spoolDir, name))).mode & 0o777).toBe(0o600);
    restoreDatabase();
    await collab.settleRoomSpool();
    expect(logged.join('\n')).not.toContain(SECRET);
  });

  it('are beside the repositories, and git ignores them', async () => {
    const root = path.resolve(import.meta.dirname, '..');
    const ignored = (await fs.readFile(path.join(root, '.gitignore'), 'utf8')).split('\n');
    expect(ignored.includes('data/room-spool/') || ignored.includes('data/')).toBe(true);
  });

  it('a page id cannot lead out of the directory', async () => {
    expect(await spool.writeSpool(entry('../../escape'))).toBe(true);
    expect(await spool.readSpool('../../escape')).toMatchObject({ pageId: '../../escape' });
    expect(await rooms()).toHaveLength(1);
  });

  it('a full disk: the save goes on as without an entry, and no half file stays', async () => {
    const id = await doc.create('Full disk');
    const tab = await new Tab().open(id);
    await fs.writeFile(spoolDir, 'a file where the directory should be'); // every write in it fails, like ENOSPC
    cutDatabase();
    doc.type(tab.doc);
    tab.sync(yws.docs.get(id)!);
    await shutDown();
    restoreDatabase();
    expect(doc.read(await fileOf(id))).toBe(doc.typed);
    expect((await liveRoom(id)).getText('content').toString().trim()).toBe(doc.typed);
    await closeRoom(id);
  });

  it('a state over the limit, or over what the directory may hold, is not kept', async () => {
    spool.setRoomSpoolForTests({ dir: spoolDir, limits: { entry: 1_000, total: 2_000 } });
    expect(await spool.writeSpool(entry('large', 2_000))).toBe(false);
    const kept = await Promise.all(['a', 'b', 'c', 'd'].map((id) => spool.writeSpool(entry(id, 700))));
    expect(kept.filter(Boolean)).toHaveLength(2);
    expect(await entries()).toHaveLength(2);
  });

  it('old entries and what a crash left half written are deleted', async () => {
    await spool.writeSpool(entry('old'));
    const [name] = await entries();
    const long = new Date(Date.now() - 31 * 24 * 60 * 60 * 1000);
    await fs.utimes(path.join(spoolDir, name), long, long);
    await fs.writeFile(path.join(spoolDir, `${name}.1.x.tmp`), 'half');
    await fs.utimes(path.join(spoolDir, `${name}.1.x.tmp`), long, long);
    await fs.writeFile(path.join(spoolDir, `${name}.2.y.tmp`), 'being written');
    await fs.writeFile(path.join(spoolDir, `${'0'.repeat(64)}.room.tries`), '..');
    await fs.utimes(path.join(spoolDir, `${'0'.repeat(64)}.room.tries`), long, long);
    expect(await spool.spooledPages()).toEqual([]);
    expect(await entries()).toEqual([`${name}.2.y.tmp`]);
  });

  it('an entry tried three times without success is given up, also when each try ended the process', async () => {
    await spool.writeSpool(entry('p'));
    for (let i = 0; i < 3; i++) expect(await spool.readSpool('p')).toMatchObject({ pageId: 'p' }); // and then a crash
    expect((await entries()).sort()).toHaveLength(2);
    expect((await spool.spooledPages()).map((p) => p.pageId)).toEqual(['p']); // the count is not taken for litter
    expect(await spool.readSpool('p')).toBeUndefined();
    expect(logged.join('\n')).toMatch(/given up/);
    expect(await entries()).toEqual([]);
  });

  it('a new entry of the page starts to count again, and a deleted one leaves no count', async () => {
    await spool.writeSpool(entry('p'));
    for (let i = 0; i < 3; i++) await spool.readSpool('p');
    await spool.writeSpool({ ...entry('p'), epoch: 2 });
    expect(await spool.readSpool('p')).toMatchObject({ epoch: 2 });
    await spool.dropSpool('p');
    expect(await entries()).toEqual([]);
  });

  it('two writers of one page: a reader finds one whole entry', async () => {
    await Promise.all(Array.from({ length: 20 }, (_, i) => spool.writeSpool({ ...entry('p', 1_000 + i), epoch: i + 1 })));
    expect(await spool.readSpool('p')).toMatchObject({ epoch: 20 });
    expect(await rooms()).toHaveLength(1);
  });

  describe('hot standby', () => {
    let lease: cluster.HeldLease | null;
    beforeEach(() => {
      lease = { podId: 'pod', term: 1n, generation: 1 };
      cluster.configureCluster({ mode: 'hot-standby' } as never);
      cluster.setClusterRuntime({ state: 'active', podId: 'pod', isServing: () => !!lease, getHeldLease: () => lease, fencePod: () => undefined });
    });

    it('a pod without the lease neither writes, reads, lists nor deletes', async () => {
      expect(await spool.writeSpool(entry('kept'))).toBe(true);
      lease = null;
      expect(await spool.writeSpool(entry('fenced'))).toBe(false);
      expect(await spool.readSpool('kept')).toBeUndefined();
      expect(await spool.spooledPages()).toEqual([]);
      await spool.dropSpool('kept');
      expect(await entries()).toHaveLength(1);
      lease = { podId: 'next', term: 2n, generation: 2 };
      expect(await spool.readSpool('kept')).toMatchObject({ pageId: 'kept' });
    });

    it('work of an earlier lease generation is refused too', async () => {
      await cluster.withLeaseGeneration(1, async () => {
        lease = { podId: 'pod', term: 3n, generation: 2 };
        expect(await spool.writeSpool(entry('late'))).toBe(false);
      });
      expect(await entries()).toEqual([]);
    });
  });

  it('a fence leaves the entries for the next leader', async () => {
    const id = await doc.create('Fenced');
    const tab = await new Tab().open(id);
    cutDatabase();
    doc.type(tab.doc);
    tab.sync(yws.docs.get(id)!);
    await closeRoom(id);
    collab.fenceAllRooms();
    expect(await entries()).toHaveLength(1);
    restoreDatabase();
    tab.sync(await liveRoom(id));
    await closeRoom(id);
    expect(doc.read(await fileOf(id))).toBe(doc.typed);
  });
});

describe('an index update PostgreSQL refuses for good', () => {
  const INDEX_UPDATE = /UPDATE pages_index/;
  const TOO_LONG = '54000';

  it.each(kinds)('$kind: is not tried again, keeps no state and is not called lost', async (k) => {
    const id = await k.create(`Refused ${k.kind}`);
    const tab = await new Tab().open(id);
    cutDatabase(INDEX_UPDATE, TOO_LONG);
    k.type(tab.doc);
    tab.sync(yws.docs.get(id)!);
    await closeRoom(id);
    expect(k.read(await fileOf(id))).toEqual(k.typed);
    expect(collab.hasKeptState(id)).toBe(false);
    if (k !== board) expect(await collab.loadSnapshotRow(id)).toMatchObject({ pendingFileSha256: null });
    const opened = vi.spyOn(storage, 'getEntry');
    await collab.retryKeptStates({ once: true });
    expect(opened).not.toHaveBeenCalled();
    expect(logged.join('\n')).not.toMatch(/lost with the process/);
    expect(logged.join('\n')).toMatch(/refuses the index update/);
  });

  it('a hash an earlier version left pending for it is settled by the next open', async () => {
    const id = await doc.create('Refused pending');
    const tab = await new Tab().open(id);
    cutDatabase(INDEX_UPDATE);
    doc.type(tab.doc);
    tab.sync(yws.docs.get(id)!);
    await closeRoom(id);
    collab.clearRoomsAfterFlush();
    expect((await collab.loadSnapshotRow(id))!.pendingFileSha256).not.toBeNull();
    restoreDatabase();
    cutDatabase(INDEX_UPDATE, TOO_LONG);
    await liveRoom(id);
    expect((await collab.loadSnapshotRow(id))!.pendingFileSha256).toBeNull();
    await closeRoom(id);
    expect(collab.hasKeptState(id)).toBe(false);
  });

  it.each(kinds)('$kind: a connection failure is still owed', async (k) => {
    const id = await k.create(`Owed ${k.kind}`);
    const tab = await new Tab().open(id);
    cutDatabase(INDEX_UPDATE, '57P01');
    k.type(tab.doc);
    tab.sync(yws.docs.get(id)!);
    await closeRoom(id);
    expect(collab.hasKeptState(id)).toBe(true);
    await collab.retryKeptStates({ once: true });
    expect(logged.join('\n')).not.toMatch(/lost with the process/);
    restoreDatabase();
    await collab.retryKeptStates();
    expect(collab.hasKeptState(id)).toBe(false);
  });

  it('a table PostgreSQL has too many words of is saved, and closing it leaves nothing to retry', async () => {
    const id = await table.create('Heavy');
    const tab = await new Tab().open(id);
    const words = Array.from({ length: 170_000 }, (_, i) => `w${i.toString(36)}x${(i * 7919).toString(36)}`).join(' ');
    const goal = collab.tableRoots(tab.doc).rows.get(0).get('goal') as Y.Text;
    goal.insert(goal.length, words);
    tab.sync(yws.docs.get(id)!);
    await closeRoom(id);
    expect(await fileOf(id)).toContain(words.slice(-40));
    expect(collab.hasKeptState(id)).toBe(false);
  });
});
