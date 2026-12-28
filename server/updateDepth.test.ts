import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import * as fs from 'node:fs/promises';
import * as http from 'node:http';
import { createRequire } from 'node:module';
import WS from 'ws';
import { WebsocketProvider } from 'y-websocket';
import * as Y from 'yjs';
import * as encoding from 'lib0/encoding';
import * as authStore from './auth/store.js';
import * as collab from './collab.js';
import { query } from './db/pool.js';
import { deleteTestSpace, setUpTestSchema } from './db/testSchema.js';
import * as storage from './storage.js';
import { nestsTooDeep, withoutDeepTypes } from './updateDepth.js';

type Id = [client: number, clock: number];
interface Raw { parent?: string | Id; origin?: Id; right?: Id; sub?: string; any?: unknown[]; text?: string }

/** An update as no honest client writes it. A struct without `any` is a Y.Map. */
function raw(blocks: { client: number; clock: number; structs: Raw[] }[]): Uint8Array {
  const e = encoding.createEncoder();
  const id = (value: Id) => value.forEach((n) => encoding.writeVarUint(e, n));
  encoding.writeVarUint(e, blocks.length);
  for (const { client, clock, structs } of blocks) {
    [structs.length, client, clock].forEach((n) => encoding.writeVarUint(e, n));
    for (const s of structs) {
      encoding.writeUint8(e, (s.any ? 8 : s.text !== undefined ? 4 : 7) | (s.origin ? 0x80 : 0) | (s.right ? 0x40 : 0) | (s.sub !== undefined ? 0x20 : 0));
      if (s.origin) id(s.origin);
      if (s.right) id(s.right);
      if (!s.origin && !s.right) {
        encoding.writeVarUint(e, typeof s.parent === 'string' ? 1 : 0);
        if (typeof s.parent === 'string') encoding.writeVarString(e, s.parent);
        else id(s.parent!);
        if (s.sub !== undefined) encoding.writeVarString(e, s.sub);
      }
      if (s.text !== undefined) encoding.writeVarString(e, s.text);
      else if (s.any) {
        encoding.writeVarUint(e, s.any.length);
        for (const value of s.any) encoding.writeAny(e, value as never);
      } else encoding.writeVarUint(e, 1);
    }
  }
  encoding.writeVarUint(e, 0);
  return encoding.toUint8Array(e);
}

const chain = (client: number, from: number, count: number, first: Raw): Raw[] =>
  Array.from({ length: count }, (_, i) => (i === 0 ? first : { parent: [client, from + i - 1] as Id, sub: 'x' }));

function docWithChain(levels: number): Y.Doc {
  const doc = new Y.Doc();
  let cur = doc.getMap<unknown>('root');
  for (let i = 0; i < levels; i++) {
    const next = new Y.Map<unknown>();
    cur.set('x', next);
    cur = next;
  }
  return doc;
}

describe('nestsTooDeep', () => {
  it('lets through what rooms hold, and refuses a chain', () => {
    expect(nestsTooDeep(Y.encodeStateAsUpdate(docWithChain(8)))).toBe(false);
    expect(nestsTooDeep(Y.encodeStateAsUpdate(docWithChain(9)))).toBe(true);
    expect(nestsTooDeep(new Uint8Array([1, 2, 3]))).toBe(true);
  });

  it('refuses a client that comes in two blocks: Yjs takes the last, whatever the first says', () => {
    const decoy = { client: 7, clock: 0, structs: Array.from({ length: 50 }, () => ({ parent: 'junk', any: [1] })) };
    const real = { client: 7, clock: 0, structs: chain(7, 0, 50, { parent: 'root', sub: 'x' }) };
    expect(nestsTooDeep(raw([real]))).toBe(true);
    expect(nestsTooDeep(raw([decoy, real]))).toBe(true);
    expect(nestsTooDeep(raw([decoy, { client: 8, clock: 0, structs: [{ parent: 'junk', any: [1] }] }, real]))).toBe(true);
  });

  it('goes by what the room has, not by what an update says about it', () => {
    const room = new Y.Doc();
    Y.applyUpdate(room, raw([{ client: 7, clock: 0, structs: chain(7, 0, 7, { parent: 'root', sub: 'x' }) }]));
    // The deepest struct of the room once more, now "in a root type", and six levels under it.
    const lie = raw([{ client: 7, clock: 6, structs: chain(7, 6, 7, { parent: 'junk', any: [1] }) }]);
    expect(nestsTooDeep(lie, room)).toBe(true);
    expect(nestsTooDeep(raw([{ client: 7, clock: 7, structs: [{ parent: [7, 6], sub: 'x' }] }]), room)).toBe(false);
  });

  it('refuses a struct the room has in part when it names another place', () => {
    const room = new Y.Doc();
    // A letter in a type in "root"; then "ab" from that letter on, said to lie in "junk": Yjs would put the b in the type.
    Y.applyUpdate(room, raw([{ client: 7, clock: 0, structs: [{ parent: 'root', sub: 'x' }, { parent: [7, 0], text: 'a' }] }]));
    const part = (place: Raw) => raw([{ client: 7, clock: 1, structs: [{ ...place, text: 'ab' }, { origin: [7, 2] }] }]);
    expect(nestsTooDeep(part({ parent: 'junk' }), room)).toBe(true);
    expect(nestsTooDeep(part({ parent: [7, 0] }), room)).toBe(false);
    // The right parent under another key: Yjs would miss it in a delete, and fail for good when it cleans up.
    expect(nestsTooDeep(part({ parent: [7, 0], sub: 'k' }), room)).toBe(true);
  });

  it('lets a tab send again what the room has in part', () => {
    const tab = new Y.Doc();
    const root = tab.getMap<unknown>('root');
    root.set('t', new Y.Text());
    const texts = [tab.getText('content'), root.get('t') as Y.Text];
    const room = new Y.Doc();
    for (const text of texts) {
      text.insert(0, 'one');
      Y.applyUpdate(room, Y.encodeStateAsUpdate(tab, Y.encodeStateVector(room)));
      text.insert(3, 'two');
      expect(nestsTooDeep(Y.encodeStateAsUpdate(tab), room)).toBe(false);
      Y.applyUpdate(room, Y.encodeStateAsUpdate(tab));
      expect(room.getMap('root').toJSON()).toEqual(root.toJSON());
    }
    texts[1].insert(6, 'x');
    Y.applyUpdate(room, Y.encodeStateAsUpdate(tab, Y.encodeStateVector(room)));
    texts[1].insert(7, 'y');
    const late = Y.encodeStateAsUpdate(tab);
    room.getMap('root').delete('t');
    expect(nestsTooDeep(late, room)).toBe(false);
  });

  it('refuses to cut a value under a key in two, however it is asked for', () => {
    const value = { client: 1, clock: 0, structs: [{ parent: 'root', sub: 'x', any: [1, 2, 3] }] };
    const room = new Y.Doc();
    Y.applyUpdate(room, raw([value]));
    const at = (structs: Raw[]) => ({ client: 2, clock: 0, structs });
    for (const place of [{ origin: [1, 0] }, { origin: [1, 1] }, { right: [1, 1] }] as Raw[]) {
      expect(nestsTooDeep(raw([at([{ ...place, any: [9] }])]), room)).toBe(true);
      expect(nestsTooDeep(raw([value, at([{ ...place, any: [9] }])]))).toBe(true);
    }
    for (const place of [{ origin: [1, 2] }, { right: [1, 0] }] as Raw[]) expect(nestsTooDeep(raw([at([{ ...place, any: [9] }])]), room)).toBe(false);
    // A struct the room has already, sent again with another neighbour.
    Y.applyUpdate(room, raw([{ client: 3, clock: 0, structs: [{ parent: 'other', any: [1] }] }]));
    expect(nestsTooDeep(raw([{ client: 3, clock: 0, structs: [{ right: [1, 1], any: [1] }] }]), room)).toBe(true);
    expect(nestsTooDeep(raw([{ client: 3, clock: 0, structs: [{ parent: 'other', any: [1] }] }]), room)).toBe(false);
    // The last byte of an update is an empty delete set; here it takes a part, or all, of the value.
    const deleting = (clock: number, len: number) => new Uint8Array([0, 1, 1, 1, clock, len]);
    expect(nestsTooDeep(deleting(1, 2), room)).toBe(true);
    expect(nestsTooDeep(deleting(0, 1), room)).toBe(true);
    expect(nestsTooDeep(deleting(0, 3), room)).toBe(false);
  });

  it('takes the undo that brings back two values as one', () => {
    const room = new Y.Doc();
    const [ann, bob] = [new Y.Doc(), new Y.Doc()];
    const undo = new Y.UndoManager(bob.getMap('row'), { captureTimeout: 100_000 });
    const sync = () => {
      for (const tab of [ann, bob]) {
        const update = Y.encodeStateAsUpdate(tab, Y.encodeStateVector(room));
        expect(nestsTooDeep(update, room)).toBe(false);
        Y.applyUpdate(room, update);
      }
      for (const tab of [ann, bob]) Y.applyUpdate(tab, Y.encodeStateAsUpdate(room, Y.encodeStateVector(tab)), 'net');
    };
    for (const value of ['first', 'second']) {
      ann.getMap('row').set('cell', value);
      sync();
      bob.getMap('row').delete('cell');
      sync();
    }
    undo.undo();
    expect(bob.getMap('row').get('cell')).toBe('second');
    sync();
    expect(ann.getMap('row').get('cell')).toBe('second');
    const state = Y.encodeStateAsUpdate(room);
    expect(Y.decodeUpdate(state).structs.some((struct) => struct.length > 1 && struct instanceof Y.Item && !(struct.content instanceof Y.ContentDeleted))).toBe(true);
    expect(nestsTooDeep(state)).toBe(false);
    ann.getMap('row').set('cell', 'third');
    sync();
    expect(room.getMap('row').get('cell')).toBe('third');
  });

  it('refuses a struct that lies in a later one', () => {
    expect(nestsTooDeep(raw([{ client: 1, clock: 5, structs: [{ parent: [1, 6], sub: 'x' }] }]))).toBe(true);
  });

  it('follows neighbours, circles and several clients, and refuses empty structs', () => {
    const levels = Array.from({ length: 12 }, (_, i) => ({ client: 100 + i, clock: 0, structs: [i === 0 ? { parent: 'root' } : { parent: [99 + i, 0] as Id }, { origin: [100 + i, 0] as Id }] }));
    const beside = levels.map((block, i) => (i === 0 ? block : { ...block, structs: [{ parent: [99 + i, 1] as Id }, { origin: [100 + i, 0] as Id }] }));
    expect(nestsTooDeep(raw(beside))).toBe(true);
    expect(nestsTooDeep(raw([{ client: 1, clock: 0, structs: [{ origin: [2, 0] }] }, { client: 2, clock: 0, structs: [{ origin: [1, 0] }] }]))).toBe(true);
    expect(nestsTooDeep(raw([{ client: 1, clock: 0, structs: [{ parent: 'root', any: [] }] }]))).toBe(true);
  });

  it('no mix of odd updates gets anything deeper into a room, or into a list its parent does not know of', () => {
    let seed = Number(process.env.FOLIO_DEPTH_SEED ?? 1);
    const rand = (n: number) => {
      seed = (Math.imul(seed, 1103515245) + 12345) >>> 0;
      return Math.floor((seed / 2 ** 32) * n);
    };
    let accepted = 0;
    let deepest = 0;
    for (let round = 0; round < Number(process.env.FOLIO_DEPTH_ROUNDS ?? 150); round++) {
      const room = new Y.Doc();
      (room as unknown as { on: (event: string, listener: () => void) => void }).on('error', () => undefined);
      // Close to the limit from the start, where the check has something to say.
      Y.applyUpdate(room, raw([{ client: 1, clock: 0, structs: chain(1, 0, 6, { parent: 'root', sub: 'x' }) }]));
      for (let step = 0; step < 60; step++) {
        const clients = [1, 2, 3].filter(() => rand(2) === 0);
        if (rand(8) === 0) clients.push(1 + rand(3));
        const someId = (): Id => {
          const client = 1 + rand(3);
          return [client, Math.max(0, Y.getState(room.store, client) - 1 - rand(3) + rand(4))];
        };
        const update = raw(clients.map((client) => ({
          client,
          clock: Math.max(0, Y.getState(room.store, client) - (rand(3) === 0 ? 1 + rand(2) : 0) + (rand(12) === 0 ? 1 : 0)),
          structs: Array.from({ length: 1 + rand(4) }, () => {
            const place = rand(4);
            const what: Raw = rand(3) === 0 ? { text: 'abc'.slice(0, 1 + rand(3)) } : {};
            if (place === 0) return { ...what, origin: someId(), ...(rand(2) ? { right: someId() } : {}) };
            if (place === 1) return { ...what, right: someId() };
            return { ...what, parent: rand(6) === 0 ? 'root' : someId(), ...(rand(2) ? { sub: 'x' } : {}) };
          }),
        })));
        if (nestsTooDeep(update, room)) continue;
        accepted++;
        try {
          Y.applyUpdate(room, update);
        } catch {
          // Yjs gives up on some; what it had put in stays
        }
        room.store.pendingStructs = null;
        room.store.pendingDs = null;
        expect((room as unknown as { _transactionCleanups: unknown[] })._transactionCleanups).toEqual([]);
        let level = [...room.share.values()] as Y.AbstractType<unknown>[];
        for (let depth = 0; level.length > 0; depth++) {
          expect(depth).toBeLessThanOrEqual(8);
          deepest = Math.max(deepest, depth);
          const next: Y.AbstractType<unknown>[] = [];
          for (const type of level) {
            const { _start, _map } = type as unknown as { _start: Y.Item | null; _map: Map<string, Y.Item> };
            const visit = (item: Y.Item) => {
              expect(item.parent === type).toBe(true);
              const inner = (item.content as { type?: Y.AbstractType<unknown> }).type;
              if (inner) next.push(inner);
            };
            for (let item = _start; item; item = item.right) visit(item);
            for (const last of _map.values()) for (let item: Y.Item | null = last; item; item = item.left) visit(item);
          }
          level = next;
        }
      }
    }
    expect(accepted).toBeGreaterThan(500);
    expect(deepest).toBe(8);
  });

  it('is asked for a page made offline, whatever its kind', () => {
    const state = Buffer.from(Y.encodeStateAsUpdate(docWithChain(3000))).toString('base64');
    for (const kind of ['doc', 'board'] as const) expect(() => collab.decodeClientState(kind, state, 'u')).toThrow(/valid Yjs update/);
  });
});

describe('withoutDeepTypes', () => {
  it('takes only the deep parts out and keeps the history', () => {
    const doc = docWithChain(3000);
    doc.getText('content').insert(0, 'Hello');
    doc.getText('content').delete(0, 1);
    let deep: unknown = 1;
    for (let i = 0; i < 300; i++) deep = [deep];
    doc.getMap('board').set('bg', deep);
    doc.getMap('board').set('bg', 'white');
    const older = new Y.Doc();
    Y.applyUpdate(older, Y.encodeStateAsUpdate(doc));

    const clean = withoutDeepTypes(Y.encodeStateAsUpdate(doc));
    expect(nestsTooDeep(clean)).toBe(false);
    const loaded = new Y.Doc();
    Y.applyUpdate(loaded, clean);
    expect(loaded.store.pendingStructs).toBeNull();
    expect(Y.encodeStateVector(loaded)).toEqual(Y.encodeStateVector(doc));
    expect(loaded.getText('content').toString()).toBe('ello');
    expect(loaded.getMap('board').get('bg')).toBe('white');
    loaded.getMap('root').delete('x');
    // A tab with the old copy: its next edit fits, nothing comes twice.
    older.getText('content').insert(4, '!');
    Y.applyUpdate(loaded, Y.encodeStateAsUpdate(older, Y.encodeStateVector(loaded)));
    expect(loaded.getText('content').toString()).toBe('ello!');
  });

  it('gives back the same state when there is nothing deep in it', () => {
    const doc = docWithChain(3);
    doc.getText('content').insert(0, 'abc');
    doc.getText('content').delete(1, 1);
    const again = new Y.Doc();
    Y.applyUpdate(again, withoutDeepTypes(Y.encodeStateAsUpdate(doc)));
    expect(again.getMap('root').toJSON()).toEqual(doc.getMap('root').toJSON());
    expect(again.getText('content').toString()).toBe('ac');
  });
});

describe('an open page', () => {
  let teardown: () => Promise<void>;
  let server: http.Server;
  let url: string;
  let slug: string;
  let cookie: string;
  const open: WebsocketProvider[] = [];

  beforeAll(async () => {
    teardown = await setUpTestSchema();
    collab.initCollab();
    server = http.createServer();
    collab.attachToServer(server);
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    url = `ws://127.0.0.1:${(server.address() as { port: number }).port}/collab`;
    const user = await authStore.createUser({ email: `depth-${Date.now()}@collab-test.local`, name: 'Ann', passwordHash: 'x', isAdmin: false });
    slug = (await storage.createSpace(`Depth ${Date.now()}`, user.id)).slug;
    await authStore.setMembership(slug, user.id, 'editor');
    cookie = (await authStore.createSession(user.id)).token;
  });
  afterAll(async () => {
    for (const p of open) p.destroy();
    server.closeAllConnections?.();
    await new Promise<void>((resolve) => server.close(() => resolve()));
    await deleteTestSpace(slug);
    await teardown();
  });

  const until = async (check: () => boolean | Promise<boolean>, what: string) => {
    for (const end = Date.now() + 8_000; !(await check()); await new Promise((r) => setTimeout(r, 50))) if (Date.now() > end) throw new Error(`not reached: ${what}`);
  };
  async function connect(page: string): Promise<{ doc: Y.Doc; provider: WebsocketProvider }> {
    const doc = new Y.Doc();
    const Socket = class extends WS {
      constructor(address: string, protocols?: string | string[]) {
        super(address, protocols, { headers: { Cookie: `folio_session=${cookie}` } });
      }
    };
    const provider = new WebsocketProvider(url, page, doc, { WebSocketPolyfill: Socket as unknown as typeof globalThis.WebSocket, disableBc: true });
    open.push(provider);
    await until(() => provider.synced && doc.getText('content').length > 0, 'the page in the browser');
    return { doc, provider };
  }
  const send = (provider: WebsocketProvider, update: Uint8Array) => {
    const frame = encoding.createEncoder();
    encoding.writeVarUint(frame, 0);
    encoding.writeVarUint(frame, 2);
    encoding.writeVarUint8Array(frame, update);
    (provider.ws as unknown as WS).send(encoding.toUint8Array(frame));
  };

  it('a room in which Yjs gave up saves what it holds, and opens anew for its tabs', async () => {
    const page = await storage.createPage({ space: slug, parentPath: '', title: 'Stuck', kind: 'doc' });
    const file = (await storage.requireEntry(page.id)).absPath;
    const ann = await connect(page.id);
    const { docs } = createRequire(import.meta.url)('y-websocket/bin/utils') as { docs: Map<string, Y.Doc> };
    const stuck = docs.get(page.id)!;
    // What is left of a transaction that ended in an exception.
    (stuck as unknown as { _transactionCleanups: unknown[] })._transactionCleanups.push({});
    const text = ann.doc.getText('content');
    text.insert(text.length, '\nfirst\n');
    await until(() => docs.get(page.id) !== undefined && docs.get(page.id) !== stuck && ann.provider.synced, 'the new room');
    text.insert(text.length, '\nsecond\n');
    await until(async () => /first[^]*second/.test(await fs.readFile(file, 'utf8')), 'both edits in the file');
    expect((await fs.readFile(file, 'utf8')).match(/first/g)).toHaveLength(1);
  }, 30_000);

  const waiting = (count: number) => Array.from({ length: count }, (_, i) => count - 1 - i).map((k) => raw([{ client: 4242, clock: k, structs: [k === 0 ? { parent: 'zz', sub: 'x' } : { parent: [4242, k - 1], sub: 'x' }] }]));
  it.each([
    ['two that lie in each other', [raw([{ client: 4242, clock: 6, structs: [{ parent: [4242, 5], sub: 'x' }] }]), raw([{ client: 4242, clock: 5, structs: [{ parent: [4242, 6], sub: 'x' }] }])]],
    ['a chain sent from its far end', waiting(40)],
  ])('keeps saving and opens again after structs that wait for others: %s', async (name, updates) => {
    const page = await storage.createPage({ space: slug, parentPath: '', title: `Page ${name}`, kind: 'doc' });
    const file = (await storage.requireEntry(page.id)).absPath;
    const ann = await connect(page.id);
    const bad = await connect(page.id);
    for (const update of updates) send(bad.provider, update);
    await new Promise((r) => setTimeout(r, 200));
    ann.doc.getText('content').insert(ann.doc.getText('content').length, '\nstill here\n');
    await until(async () => (await fs.readFile(file, 'utf8')).includes('still here'), 'the edit in the file');
    for (const { provider } of [ann, bad]) provider.destroy();
    await until(() => !collab.isDocLive(page.id), 'the room closed');
    const [{ snapshot }] = await query<{ snapshot: Buffer }>('SELECT snapshot FROM ydoc_state WHERE page_id = $1', [page.id]);
    const stored = new Y.Doc();
    Y.applyUpdate(stored, snapshot);
    expect(stored.store.pendingStructs).toBeNull();
    expect(Y.getState(stored.store, 4242)).toBeLessThan(2);
    // Also a state stored with such structs waiting in it, by an earlier version.
    for (const update of updates.slice(0, 2)) Y.applyUpdate(stored, update);
    await query('UPDATE ydoc_state SET snapshot = $2 WHERE page_id = $1', [page.id, Buffer.from(Y.encodeStateAsUpdate(stored))]);
    expect((await connect(page.id)).doc.getText('content').toString()).toContain('still here');
  }, 30_000);
});
