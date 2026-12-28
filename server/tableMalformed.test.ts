/** What somebody with an edit link can write into an open table must not stop its saving, nor make it unreadable. */
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import * as fs from 'node:fs/promises';
import * as http from 'node:http';
import WS from 'ws';
import * as Y from 'yjs';
import { WebsocketProvider } from 'y-websocket';
import { setUpTestSchema, deleteTestSpace } from './db/testSchema.js';
import * as storage from './storage.js';
import * as collab from './collab.js';
import * as authStore from './auth/store.js';
import * as shares from './shares.js';
import { query } from './db/pool.js';
import { isTableParseError, parseTableFile, serializeTableFile } from '../shared/tables/index.js';
import type { TableColumn, TableDoc } from '../shared/contracts.js';
import * as client from '../web/src/tables/collab/ydoc.js';

const COLUMNS: TableColumn[] = [
  { id: 'owner', name: 'Owner', type: 'text' },
  { id: 'goal', name: 'Goal', type: 'longtext' },
  { id: 'tags', name: 'Tags', type: 'select', multiple: true, options: [{ value: 'a', color: 'blue' }] },
  { id: 'people', name: 'People', type: 'user', multiple: true },
];

function fixture(id: string): TableDoc {
  const row = (rowId: string, owner: string) => ({ id: rowId, values: { owner, goal: `Goal of ${owner}`, tags: ['a'], people: ['sk'] } });
  return {
    meta: { id, version: 1, rowIds: 'column' },
    head: '# Plan\n\nIntro.\n\n',
    tail: '\nEnd.\n',
    columns: structuredClone(COLUMNS),
    views: [{ id: 'all', name: 'All', columns: { hidden: [], order: [], width: {} }, sort: [], filter: { op: 'and', rules: [] }, frozen: 0, rowHeight: 'short' }],
    rows: [row('r0000001', 'ann'), row('r0000002', 'bob')],
  };
}

async function until(check: () => Promise<boolean> | boolean, what: string, timeoutMs = 8_000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (await check()) return;
    await new Promise((r) => setTimeout(r, 50));
  }
  throw new Error(`not reached: ${what}`);
}

type Roots = ReturnType<typeof collab.tableRoots>;
const junk = (value: unknown) => [value] as never;
const deep = () => {
  let value: unknown = 1;
  for (let i = 0; i < 500; i++) value = [value];
  return value;
};
const columnMap = (fields: Record<string, unknown>) => {
  const m = new Y.Map<unknown>();
  for (const [k, v] of Object.entries(fields)) m.set(k, v);
  return m;
};

/** Grown after it is in the document: a chain built before would overflow the stack of the sender. */
const deepType = (target: Y.Map<unknown>, key: string) => {
  let cur = target;
  for (let i = 0; i < 3000; i++) {
    const next = new Y.Map<unknown>();
    cur.set(i === 0 ? key : 'x', next);
    cur = next;
  }
};

const ATTACKS: [string, (r: Roots) => void][] = [
  ['a column of an unknown type', (r) => r.columns.get(0).set('type', 'nonsense')],
  ['a column without a name', (r) => r.columns.get(0).set('name', '')],
  ['a column without a type', (r) => r.columns.get(0).delete('type')],
  ['a column under an id no column has', (r) => r.columns.get(0).set('id', 'NOT VALID')],
  ['a column width out of range', (r) => r.columns.get(0).set('width', 5)],
  ['a column default that is no JSON', (r) => r.columns.get(0).set('default', 10n)],
  ['a column default nested too deep', (r) => r.columns.get(0).set('default', deep())],
  ['column options that are no list', (r) => r.columns.get(2).set('options', 7)],
  ['a broken option', (r) => (r.columns.get(2).get('options') as Y.Array<unknown>).push([5])],
  ['a new column with nothing in it', (r) => r.columns.push([new Y.Map<unknown>()])],
  ['a new column that is half a column', (r) => r.columns.push([columnMap({ id: 'extra', type: 'nonsense' })])],
  ['a column that is no map', (r) => r.columns.push(junk(5))],
  ['a column that is null', (r) => r.columns.insert(0, junk(null))],
  ['a view without a name', (r) => r.views.get(0).delete('name')],
  ['a view with broken columns', (r) => r.views.get(0).set('columns', 'x')],
  ['a view with a filter value that is no JSON', (r) => r.views.get(0).set('filter', { op: 'and', rules: [{ column: 'owner', operator: 'is', value: 10n }] })],
  ['a view that is no map', (r) => r.views.push(junk('x'))],
  ['a new view with nothing in it', (r) => r.views.push([new Y.Map<unknown>()])],
  ['a row that is null', (r) => r.rows.push(junk(null))],
  ['a row that is a list', (r) => r.rows.insert(0, junk(new Y.Array<unknown>()))],
  ['numbers in a list of labels', (r) => r.rows.get(1).set('tags', [1, 2])],
  ['an object in a list of people', (r) => r.rows.get(1).set('people', [{ a: 1 }])],
  ['a BigInt in a cell', (r) => r.rows.get(1).set('owner', 10n)],
  ['a map in a cell', (r) => r.rows.get(1).set('owner', new Y.Map<unknown>())],
  ['bytes in a cell', (r) => r.rows.get(1).set('owner', new Uint8Array([1, 2]))],
  ['a chain of nested types in a cell', (r) => deepType(r.rows.get(1), 'owner')],
  ['a chain of nested types in meta', (r) => deepType(r.meta, 'x')],
  ['a chain of nested types under an unknown key of a column', (r) => deepType(r.columns.get(0), 'zzz')],
  ['a chain of nested types under an unknown key of a view', (r) => deepType(r.views.get(0), 'zzz')],
  ['a second column under a taken id', (r) => r.columns.insert(0, [columnMap({ id: 'owner', name: 'Dup', type: 'number' })])],
  ['a column renamed to the id of another', (r) => r.columns.get(1).set('id', 'owner')],
  ['a row under the id of another', (r) => r.rows.get(1).set('id', 'r0000001')],
  ['a rule at the start of the text above', (r) => r.head.insert(0, '---\n')],
  ['a broken block at the start of the text above', (r) => r.head.insert(0, '---\n: : [bad\n---\n')],
  ['a NUL character in a cell', (r) => r.rows.get(1).set('owner', 'a\0b')],
  ['a NUL character in the title', (r) => r.head.insert(3, '\0')],
  ['the seeded mark taken away', (r) => r.meta.delete('seeded')],
  ['the seeded mark made false', (r) => r.meta.set('seeded', false)],
  ['another table id', (r) => r.meta.set('id', 'other')],
  ['every key of meta gone', (r) => r.meta.clear()],
  ['the begin marker in the text above', (r) => r.head.insert(r.head.length, '<!-- folio:table:begin -->\n')],
  ['the end marker in the text above', (r) => r.head.insert(r.head.length, '  <!-- folio:table:end -->  \n')],
  ['the begin marker in the text below', (r) => r.tail.insert(0, '<!-- folio:table:begin -->\n')],
  ['a git conflict mark in the text above', (r) => r.head.insert(r.head.length, '<<<<<<< HEAD\n')],
  ['a git conflict mark in the text below', (r) => r.tail.insert(r.tail.length, '>>>>>>> main\n')],
];

describe('malformed content in an open table', () => {
  let teardown: () => Promise<void>;
  let server: http.Server;
  let port: number;
  let slug: string;
  let pageId: string;
  let file: string;
  let providers: WebsocketProvider[] = [];

  beforeAll(async () => {
    teardown = await setUpTestSchema();
    collab.initCollab();
    server = http.createServer();
    collab.attachToServer(server);
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    port = (server.address() as { port: number }).port;
  });
  afterAll(async () => {
    server.closeAllConnections?.();
    await new Promise<void>((resolve) => server.close(() => resolve()));
    await teardown();
  });

  async function connect(params: Record<string, string>, cookie?: string, doc = new Y.Doc()): Promise<Y.Doc> {
    const Socket = cookie
      ? class extends WS {
          constructor(url: string, protocols?: string | string[]) {
            super(url, protocols, { headers: { Cookie: `folio_session=${cookie}` } });
          }
        }
      : WS;
    providers.push(
      new WebsocketProvider(`ws://127.0.0.1:${port}/collab`, pageId, doc, {
        params: { tableOrder: 'rank', ...params },
        WebSocketPolyfill: Socket as unknown as typeof globalThis.WebSocket,
        disableBc: true,
      }),
    );
    await until(() => collab.tableRoots(doc).rows.length === 2, 'the table in the browser');
    return doc;
  }

  let member: Y.Doc;
  let guest: Y.Doc;
  let memberCookie: string;

  beforeEach(async () => {
    const owner = await authStore.createUser({ email: `m-${Date.now()}-${Math.random()}@collab-test.local`, name: 'Owner', passwordHash: 'x', isAdmin: false });
    const space = await storage.createSpace(`Malformed ${Date.now()}`, owner.id);
    slug = space.slug;
    await authStore.setMembership(slug, owner.id, 'editor');
    const page = await storage.createPage({ space: slug, parentPath: '', title: 'Plan', kind: 'table', columns: COLUMNS });
    pageId = page.id;
    await storage.writeTableDoc(pageId, fixture(pageId));
    file = (await storage.requireEntry(pageId)).absPath;
    memberCookie = (await authStore.createSession(owner.id)).token;
    member = await connect({}, memberCookie);
    const link = await shares.createShareLink(pageId, owner.id, 'edit', 'http://fallback.test');
    guest = await connect({ share: link.url.split('/share/')[1] });
  });
  afterEach(async () => {
    for (const p of providers) p.destroy();
    providers = [];
    await until(() => !collab.isDocLive(pageId), 'the room closed').catch(() => undefined);
    await query('DELETE FROM ydoc_state WHERE page_id = $1', [pageId]).catch(() => undefined);
    await deleteTestSpace(slug);
  });

  const setOwner = (doc: Y.Doc, value: string) =>
    doc.transact(() => {
      const rows = collab.tableRoots(doc).rows;
      for (let i = 0; i < rows.length; i++) {
        const row = rows.get(i) as unknown;
        if (row instanceof Y.Map && row.get('id') === 'r0000001') row.set('owner', value);
      }
    });
  const saved = async (value: string) => (await fs.readFile(file, 'utf8')).includes(value);

  async function expectStillWorking(): Promise<void> {
    for (const value of ['first-edit', 'second-edit']) {
      setOwner(member, value);
      await until(() => saved(value), `"${value}" in the file`);
    }
    const parsed = parseTableFile(await fs.readFile(file, 'utf8'));
    if (isTableParseError(parsed)) throw new Error(parsed.message);
    // Nobody's data goes with the junk.
    for (const col of COLUMNS) expect(parsed.columns.map((c) => c.id)).toContain(col.id);
    expect(parsed.rows.map((r) => r.id)).toEqual(['r0000001', 'r0000002']);
    expect(parsed.rows[0].values).toMatchObject({ owner: 'second-edit', goal: 'Goal of ann', tags: ['a'], people: ['sk'] });
    expect(parsed.views[0]?.id).toBe('all');
    // The table is also read: over the API, and in the browser of the member.
    const live = collab.getLiveTable(pageId);
    expect(() => JSON.stringify(live)).not.toThrow();
    expect(live?.rows).toHaveLength(2);
    expect(client.isTableYDocSeeded(member)).toBe(true);
    expect(client.tableDocFromYDoc(member).rows[0].values.owner).toBe('second-edit');
    // The index follows (search), and the save has settled.
    await until(async () => {
      const rows = await query<{ plain_text: string }>('SELECT plain_text FROM pages_index WHERE id = $1', [pageId]);
      return rows[0].plain_text.includes('second-edit');
    }, 'the index');
  }

  it.each(ATTACKS)('%s does not stop the saving', async (_name, attack) => {
    guest.transact(() => attack(collab.tableRoots(guest)));
    await new Promise((r) => setTimeout(r, 100));
    await expectStillWorking();
  }, 40_000);

  it('a chain of nested types grown over many messages does not get in', async () => {
    let cur: Y.Map<unknown> = collab.tableRoots(guest).rows.get(1);
    for (let i = 0; i < 2500; i++) {
      const next = new Y.Map<unknown>();
      cur.set('goal', next);
      cur = next;
    }
    await new Promise((r) => setTimeout(r, 500));
    await expectStillWorking();
  }, 40_000);

  it('a table stored with a chain of nested types opens, and a tab that comes back does not double it', async () => {
    setOwner(member, 'before');
    await until(() => saved('before'), 'the first save');
    for (const p of providers) p.destroy();
    providers = [];
    await until(() => !collab.isDocLive(pageId), 'the room closed');
    const [row] = await query<{ snapshot: Buffer }>('SELECT snapshot FROM ydoc_state WHERE page_id = $1', [pageId]);
    const stored = new Y.Doc();
    Y.applyUpdate(stored, row.snapshot);
    const oldTab = new Y.Doc();
    Y.applyUpdate(oldTab, row.snapshot);
    deepType(collab.tableRoots(stored).rows.get(1), 'owner');
    await query('UPDATE ydoc_state SET snapshot = $2 WHERE page_id = $1', [pageId, Buffer.from(Y.encodeStateAsUpdate(stored))]);
    expect((await collab.readTableForService(pageId)).rows).toHaveLength(2);
    member = await connect({}, memberCookie, oldTab);
    guest = await connect({}, memberCookie);
    await new Promise((r) => setTimeout(r, 300));
    await expectStillWorking();
  }, 40_000);

  it('a room stored with malformed content is cleaned when it opens', async () => {
    const state = () => query<{ state: Buffer }>('SELECT snapshot AS state FROM ydoc_state WHERE page_id = $1', [pageId]);
    setOwner(member, 'before');
    await until(() => saved('before'), 'the first save');
    await until(async () => (await state()).length > 0, 'the stored state');
    for (const p of providers) p.destroy();
    providers = [];
    await until(() => !collab.isDocLive(pageId), 'the room closed');
    // As an earlier version stored it: the junk is in the snapshot, the file is this room's own.
    const stored = new Y.Doc();
    Y.applyUpdate(stored, (await state())[0].state);
    stored.transact(() => {
      const r = collab.tableRoots(stored);
      r.columns.get(0).set('type', 'nonsense');
      r.rows.push(junk(null));
      r.views.push(junk(5));
      r.rows.get(1).set('tags', [1]);
    });
    await query('UPDATE ydoc_state SET snapshot = $2 WHERE page_id = $1', [pageId, Buffer.from(Y.encodeStateAsUpdate(stored))]);
    member = await connect({}, memberCookie).catch(async () => { throw new Error('the room did not open with two rows'); });
    await expectStillWorking();
  }, 40_000);
});

describe('serializeTableFile', () => {
  it('keeps a file readable whose prose spells a marker of its own format', () => {
    const doc = fixture('t1');
    doc.head += '<!-- folio:table:begin -->\n<!-- folio:table:end -->\n<<<<<<< HEAD\n';
    doc.tail += '>>>>>>> main\n';
    const raw = serializeTableFile(doc);
    const parsed = parseTableFile(raw);
    if (isTableParseError(parsed)) throw new Error(parsed.message);
    expect(parsed.rows).toEqual(doc.rows);
    expect(raw).not.toMatch(/^(<<<<<<<|>>>>>>>) /m);
    // Written again, it stays as it is: a file that changed on every save would never be the room's own.
    expect(serializeTableFile(parsed)).toBe(raw);
  });

  it.each(['---\n', '---\nfoo: 1\n---\n', '---\n: : [bad\n---\n', '\uFEFF---\nx: [1\n', '\n---\n'])('takes text that starts like front matter for text: %j', (start) => {
    const doc = fixture('t1');
    doc.head = start + doc.head;
    const raw = serializeTableFile(doc);
    expect(parseTableFile(raw)).toEqual(doc);
    expect(raw.indexOf('foo: 1')).toBe(start.includes('foo') ? raw.lastIndexOf('foo: 1') : -1);
  });

  it('reads back a table without columns and row ids', () => {
    const doc = fixture('t1');
    doc.meta.rowIds = 'none';
    doc.columns = [];
    const parsed = parseTableFile(serializeTableFile(doc));
    if (isTableParseError(parsed)) throw new Error(parsed.message);
    expect(parsed.columns).toEqual([]);
    expect(parsed.rows).toHaveLength(2);
  });
});
