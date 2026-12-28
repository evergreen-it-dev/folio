/**
 * Who drew a shape: the stamps the history card of a board reads (`customData.folioCreatedBy/folioUpdatedBy`, written by
 * web/src/diagrams/boardYdoc.ts) are a claim of the sender. Real PG, files, HTTP routes, sockets and MCP transport.
 */
import Fastify, { type FastifyInstance } from 'fastify';
import * as fastifyCookieModule from '@fastify/cookie';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import type { AddressInfo } from 'node:net';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import WS from 'ws';
import * as Y from 'yjs';
import * as encoding from 'lib0/encoding';
import { ulid } from 'ulidx';
import { WebsocketProvider } from 'y-websocket';
import type { User } from '../shared/contracts.js';
import * as authStore from './auth/store.js';
import * as session from './auth/session.js';
import * as collab from './collab.js';
import { decodeScenePayload, extractScenePayload, renderSceneSvg, type ExcalidrawElement } from './confluenceWhiteboard.js';
import { deleteTestSpace, setUpTestSchema } from './db/testSchema.js';
import { HttpError } from './errors.js';
import { buildFolioMcpServer } from './mcp.js';
import { registerPublicShareRoutes, registerRoutes } from './routes.js';
import * as shares from './shares.js';
import * as storage from './storage.js';

vi.setConfig({ testTimeout: 30_000, hookTimeout: 60_000 });

type Stamps = { folioCreatedBy?: string; folioCreatedAt?: number; folioUpdatedBy?: string; keep?: number };
type Shape = ExcalidrawElement & { customData?: Stamps };

function shape(id: string, customData?: Stamps, overrides: Record<string, unknown> = {}): Shape {
  return {
    id, type: 'rectangle', x: 0, y: 0, width: 100, height: 80, angle: 0, strokeColor: '#1e1e1e', backgroundColor: 'transparent',
    fillStyle: 'solid', strokeWidth: 1, strokeStyle: 'solid', roughness: 0, opacity: 100, groupIds: [], frameId: null, index: 'a0',
    roundness: null, seed: 1, version: 1, versionNonce: 1, isDeleted: false, boundElements: null, updated: 1, link: null, locked: false,
    ...overrides,
    ...(customData ? { customData } : {}),
  };
}
const svgOf = (elements: Shape[]) => renderSceneSvg({ type: 'excalidraw', version: 2, source: 'test', elements, appState: { viewBackgroundColor: '#ffffff' }, files: {} });

async function until(check: () => boolean, timeoutMs = 10_000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (!check()) {
    if (Date.now() > deadline) throw new Error('condition not met in time');
    await new Promise((r) => setTimeout(r, 25));
  }
}

describe('the author of a shape is the person who sent it', () => {
  let teardown: () => Promise<void>;
  let app: FastifyInstance;
  let port: number;
  let space: string;
  let page: string;
  let shareToken: string;
  const users: Record<string, User> = {};
  const token: Record<string, string> = {};
  const open: WebsocketProvider[] = [];

  /** `who`: a session cookie; `share`: through the edit link. A guest has the link only. */
  async function connect(opts: { who?: string; share?: boolean; doc?: Y.Doc } = {}) {
    const doc = opts.doc ?? new Y.Doc();
    const headers = opts.who ? { Cookie: `folio_session=${token[opts.who]}` } : {};
    const Socket = class extends WS {
      constructor(url: string, protocols?: string | string[]) {
        super(url, protocols, { headers });
      }
    } as unknown as typeof globalThis.WebSocket;
    const provider = new WebsocketProvider(`ws://127.0.0.1:${port}/collab`, page, doc, {
      params: opts.share === false ? {} : { share: shareToken },
      WebSocketPolyfill: Socket,
      disableBc: true,
    });
    open.push(provider);
    await until(() => provider.synced);
    return { doc, elements: doc.getMap<Shape>('elements') };
  }
  /** What another person at the board reads once `ready`. */
  async function stampsSeen(id: string, ready: (el: Shape) => boolean = () => true): Promise<Stamps> {
    const { elements } = await connect({ who: 'ann', share: false });
    await until(() => elements.has(id) && ready(elements.get(id)!));
    return elements.get(id)!.customData ?? {};
  }
  async function stampsInFile(id: string, board = page): Promise<Stamps> {
    const scene = decodeScenePayload(extractScenePayload(await storage.readBoardSvg(board))!);
    return (scene.elements.find((e) => e.id === id) as Shape).customData ?? {};
  }
  const putAsGuest = (elements: Shape[]) => app.inject({ method: 'PUT', url: `/api/share/${shareToken}/board`, payload: { svg: svgOf(elements) } });

  beforeAll(async () => {
    teardown = await setUpTestSchema();
    collab.initCollab();
    app = Fastify();
    app.decorateRequest('authUser', null);
    app.setErrorHandler((err, _request, reply) => reply.status(err instanceof HttpError ? err.status : 500).send({ error: String(err) }));
    await app.register(fastifyCookieModule.default);
    registerPublicShareRoutes(app);
    await app.register(async (scope) => {
      scope.addHook('onRequest', session.requireSession);
      registerRoutes(scope);
    });
    collab.attachToServer(app.server);
    await app.listen({ port: 0, host: '127.0.0.1' });
    port = (app.server.address() as AddressInfo).port;
    space = (await storage.createSpace(`Board Authors ${Date.now()}`, null)).slug;
    for (const name of ['ann', 'eve', 'outsider']) {
      users[name] = await authStore.createUser({ email: `ba-${name}-${Date.now()}@example.com`, name, passwordHash: 'x', isAdmin: false });
      token[name] = (await authStore.createSession(users[name].id)).token;
      if (name !== 'outsider') await authStore.setMembership(space, users[name].id, 'editor');
    }
  });
  beforeEach(async () => {
    for (const provider of open.splice(0)) provider.destroy();
    if (page) await collab.roomSettled(page);
    page = (await storage.createPage({ space, parentPath: '', title: `Plan ${Date.now()}`, kind: 'board' })).id;
    shareToken = (await shares.createShareLink(page, users.ann.id, 'edit', 'http://fallback.test')).url.split('/share/')[1];
  });
  afterAll(async () => {
    for (const provider of open.splice(0)) provider.destroy();
    if (page) await collab.roomSettled(page);
    app.server.closeAllConnections?.();
    await app.close();
    await deleteTestSpace(space);
    await teardown();
  });

  /** Calls an MCP tool with a token of Eve. */
  async function asEve(name: string, args: Record<string, unknown>) {
    const server = buildFolioMcpServer({ user: users.eve, scopes: ['read', 'write'], tokenId: 'test-token' });
    const client = new Client({ name: 'test', version: '1' });
    const [near, far] = InMemoryTransport.createLinkedPair();
    await Promise.all([server.connect(far), client.connect(near)]);
    try {
      const result = await client.callTool({ name, arguments: args });
      expect(result.isError, JSON.stringify(result.content)).toBeFalsy();
      return result.structuredContent as { id: string };
    } finally {
      await client.close();
      await server.close();
    }
  }

  describe('over the socket', () => {
    it('a guest of an edit link cannot leave a new shape in the name of a member', async () => {
      const guest = await connect();
      guest.elements.set('note', shape('note', { folioCreatedBy: users.ann.id, folioCreatedAt: 1_700_000_000_000, folioUpdatedBy: users.ann.id, keep: 1 }));
      const seen = await stampsSeen('note');
      expect(seen.folioCreatedBy).toMatch(/^guest:/);
      expect(seen.folioUpdatedBy).toMatch(/^guest:/);
      expect(seen).toMatchObject({ folioCreatedAt: 1_700_000_000_000, keep: 1 });
    });

    it('an editor cannot sign with the id of a colleague, nor as a guest', async () => {
      const eve = await connect({ who: 'eve', share: false });
      eve.elements.set('a', shape('a', { folioCreatedBy: users.ann.id, folioUpdatedBy: users.ann.id }));
      eve.elements.set('b', shape('b', { folioCreatedBy: 'guest:Ann', folioUpdatedBy: 'guest:Ann' }));
      for (const id of ['a', 'b']) expect(await stampsSeen(id)).toMatchObject({ folioCreatedBy: users.eve.id, folioUpdatedBy: users.eve.id });
    });

    it('a change keeps who drew the shape and names who changed it, whatever the stamps say', async () => {
      const ann = await connect({ who: 'ann', share: false });
      const drawn = { folioCreatedBy: users.ann.id, folioCreatedAt: 1_700_000_000_000, folioUpdatedBy: users.ann.id };
      ann.elements.set('note', shape('note', drawn));
      const guest = await connect();
      await until(() => guest.elements.has('note'));
      // Ann's stamps left as they were on a shape the guest changed, then the shape claimed for somebody else.
      guest.elements.set('note', shape('note', drawn, { version: 2, backgroundColor: '#ff0000' }));
      const first = await stampsSeen('note', (el) => el.version === 2);
      expect(first).toMatchObject({ folioCreatedBy: users.ann.id, folioCreatedAt: 1_700_000_000_000 });
      expect(first.folioUpdatedBy).toMatch(/^guest:/);
      guest.elements.set('note', shape('note', { folioCreatedBy: users.eve.id, folioCreatedAt: 1, folioUpdatedBy: users.eve.id }, { version: 3 }));
      const second = await stampsSeen('note', (el) => el.version === 3);
      expect(second).toMatchObject({ folioCreatedBy: users.ann.id, folioCreatedAt: 1_700_000_000_000 });
      expect(second.folioUpdatedBy).toMatch(/^guest:/);
    });

    it('true stamps are left alone: a guest under the name of their browser, and a signed-in person on a link', async () => {
      const writers = [
        { connection: await connect(), id: 'g', by: 'guest:Amber Fox' },
        { connection: await connect({ who: 'outsider' }), id: 'o', by: users.outsider.id },
      ];
      for (const { connection, id, by } of writers) {
        const stamps = { folioCreatedBy: by, folioCreatedAt: 1_700_000_000_000, folioUpdatedBy: by };
        let answers = 0;
        connection.elements.observe((_event, transaction) => { if (!transaction.local) answers++; });
        connection.elements.set(id, shape(id, stamps));
        expect(await stampsSeen(id)).toEqual(stamps);
        // A rewrite by the server would compete with the next step of a drag.
        expect(answers, by).toBe(0);
      }
    });

    it('a guest cannot leave an update that waits for the next write of a member and is signed as theirs', async () => {
      const ann = await connect({ who: 'ann', share: false });
      await connect();
      const guestSocket = open.at(-1)!.ws!;
      // Written under the client id of Ann's tab, with a gap where her next write goes.
      const forged = Object.assign(new Y.Doc(), { clientID: ann.doc.clientID });
      forged.getMap('elements').set('pad', 1);
      const gap = Y.encodeStateVector(forged);
      forged.getMap<Shape>('elements').set('forged', shape('forged', { folioCreatedBy: users.ann.id, folioUpdatedBy: users.ann.id }));
      const frame = encoding.createEncoder();
      encoding.writeVarUint(frame, 0); // sync
      encoding.writeVarUint(frame, 2); // update
      encoding.writeVarUint8Array(frame, Y.encodeStateAsUpdate(forged, gap));
      guestSocket.send(encoding.toUint8Array(frame));
      await new Promise((resolve) => setTimeout(resolve, 200));
      ann.elements.set('mine', shape('mine'));
      expect(await stampsSeen('mine')).toMatchObject({ folioCreatedBy: users.ann.id });
      const { elements } = await connect({ who: 'eve', share: false });
      await until(() => elements.has('mine'));
      expect(elements.has('forged')).toBe(false);
    });

    it('an update that waits in a stored board is dropped when the board opens', async () => {
      const ann = new Y.Doc();
      const stored = new Y.Doc();
      stored.getMap<Shape>('elements').set('old', shape('old'));
      const forged = Object.assign(new Y.Doc(), { clientID: ann.clientID });
      forged.getMap('elements').set('pad', 1);
      const gap = Y.encodeStateVector(forged);
      forged.getMap<Shape>('elements').set('forged', shape('forged', { folioCreatedBy: users.ann.id, folioUpdatedBy: users.ann.id }));
      Y.applyUpdate(stored, Y.encodeStateAsUpdate(forged, gap));
      expect(stored.store.pendingStructs).not.toBeNull();
      await collab.storeSnapshot(page, stored);
      const tab = await connect({ who: 'ann', share: false, doc: ann });
      await until(() => tab.elements.has('old'));
      tab.elements.set('mine', shape('mine'));
      await stampsSeen('mine');
      expect(tab.elements.has('forged')).toBe(false);
    });

    it('a tab whose own state has a gap is not asked for it over and over, and its later work arrives', async () => {
      const other = new Y.Doc();
      other.getMap('elements').set('pad', 1);
      const gap = Y.encodeStateVector(other);
      other.getMap<Shape>('elements').set('late', shape('late'));
      const doc = new Y.Doc();
      Y.applyUpdate(doc, Y.encodeStateAsUpdate(other, gap));
      const ann = await connect({ who: 'ann', share: false, doc });
      let frames = 0;
      open.at(-1)!.ws!.addEventListener('message', () => { frames += 1; });
      await new Promise((resolve) => setTimeout(resolve, 1_000));
      expect(frames).toBeLessThan(10);
      ann.elements.set('mine', shape('mine'));
      expect(await stampsSeen('mine')).toMatchObject({ folioCreatedBy: users.ann.id });
    });

    it('a lost frame does not lose the shapes drawn after it', async () => {
      const ann = await connect({ who: 'ann', share: false });
      const socket = open.at(-1)!.ws!;
      const send = socket.send;
      socket.send = () => undefined;
      ann.elements.set('lost', shape('lost'));
      socket.send = send;
      for (let i = 0; i < 20; i += 1) ann.elements.set(`s${i}`, shape(`s${i}`));
      for (const id of ['lost', 's0', 's19']) expect(await stampsSeen(id)).toMatchObject({ folioCreatedBy: users.ann.id });
    });

    it('what is not a shape under its own id does not stay on the board', async () => {
      const ann = await connect({ who: 'ann', share: false });
      ann.elements.set('note', shape('note'));
      const guest = await connect();
      await until(() => guest.elements.has('note'));
      const nested = new Y.Map<unknown>(Object.entries(shape('nested', { folioCreatedBy: users.ann.id })));
      guest.elements.set('nested', nested as unknown as Shape);
      guest.elements.set('note', shape('other', { folioCreatedBy: users.ann.id }));
      guest.elements.set('last', shape('last'));
      await stampsSeen('last');
      const { elements } = await connect({ who: 'eve', share: false });
      await until(() => elements.has('last'));
      expect(elements.has('nested')).toBe(false);
      expect(elements.get('note')).toMatchObject({ id: 'note', customData: { folioCreatedBy: users.ann.id } });
    });

    it('a chain of nested types does not get onto the board, nor into a new one', async () => {
      const ann = await connect({ who: 'ann' });
      ann.elements.set('deep-before', shape('deep-before'));
      const guest = await connect();
      await until(() => guest.elements.has('deep-before'));
      const grow = (map: Y.Map<unknown>) => {
        let cur = map;
        for (let i = 0; i < 3000; i++) {
          const next = new Y.Map<unknown>();
          cur.set('x', next);
          cur = next;
        }
      };
      guest.doc.transact(() => grow(guest.elements as unknown as Y.Map<unknown>));
      await new Promise((r) => setTimeout(r, 300));
      ann.elements.set('deep-after', shape('deep-after'));
      const inFile = async () => {
        const payload = extractScenePayload(await storage.readBoardSvg(page));
        return payload !== null && decodeScenePayload(payload).elements.some((el) => el.id === 'deep-after');
      };
      const deadline = Date.now() + 5_000;
      while (!(await inFile()) && Date.now() < deadline) await new Promise((r) => setTimeout(r, 50));
      expect(await inFile()).toBe(true);
      expect(ann.elements.has('x')).toBe(false);

      const fresh = new Y.Doc();
      grow(fresh.getMap('elements'));
      expect(() => collab.decodeClientState('board', Buffer.from(Y.encodeStateAsUpdate(fresh)).toString('base64'), users.ann.id)).toThrow(/valid Yjs update/);
    });

    it('a guest cannot stop the saving of a board with content that is no shape, no colour and no image', async () => {
      const ann = await connect({ who: 'ann', share: false });
      ann.elements.set('before', shape('before'));
      ann.doc.getMap('board').set('viewBackgroundColor', '#ffeeaa');
      await stampsSeen('before');
      const guest = await connect();
      await until(() => guest.elements.has('before'));
      const noText = { toString: 1, valueOf: 1 };
      for (const name of ['elements', 'board', 'files']) {
        const map = guest.doc.getMap(name);
        guest.doc.transact((tr) => new Y.Item(Y.createID(guest.doc.clientID, Y.getState(guest.doc.store, guest.doc.clientID)), null, null, null, null, map, 'poison', new Y.ContentFormat('b', true as never)).integrate(tr, 0));
        map.set('big', name === 'elements' ? shape('big', undefined, { x: 10n }) : 10n);
        map.set('bytes', new Uint8Array(3));
      }
      guest.doc.getMap('board').set('viewBackgroundColor', 10n);
      for (const [i, broken] of [{ x: noText }, { index: noText }, { type: 'arrow', points: [null] }, { type: 'arrow', points: 5 }, { type: 'text', text: 5 }, { type: 'text', text: 'a', fontSize: noText }, { type: 'frame', name: noText }, { opacity: noText }, { customData: 'x' }].entries()) {
        guest.elements.set(`broken${i}`, shape(`broken${i}`, undefined, broken));
      }
      guest.elements.set('last', shape('last'));
      await stampsSeen('last');
      ann.elements.set('after', shape('after'));
      await stampsSeen('after');
      for (const provider of open.splice(0)) provider.destroy();
      await until(() => !collab.isLiveBoard(page));
      await collab.roomSettled(page);
      const scene = decodeScenePayload(extractScenePayload(await storage.readBoardSvg(page))!);
      const ids = scene.elements.map((e) => e.id);
      expect(ids).toEqual(expect.arrayContaining(['before', 'last', 'after']));
      expect(ids.filter((id) => ['poison', 'big', 'bytes'].includes(id))).toEqual([]);
      expect(scene.appState).toEqual({ viewBackgroundColor: '#ffeeaa' });
      expect(scene.files).toEqual({});
    });

    it('70,000 shapes in one message do not stop the saving of a board, and it stays readable over MCP', async () => {
      const ann = await connect({ who: 'ann', share: false });
      ann.elements.set('before', shape('before', undefined, { boundElements: [null] }));
      await stampsSeen('before');
      const guest = await connect();
      guest.elements.set('odd', shape('odd', undefined, { type: 'text', text: 5, originalText: 5, boundElements: 5 }));
      guest.doc.transact(() => {
        for (let i = 0; i < 70_000; i += 1) guest.elements.set(`t${i}`, { id: `t${i}`, x: i, y: 0, width: 1, height: 1 } as Shape);
      });
      guest.elements.set('last', shape('last'));
      await stampsSeen('last');
      for (const provider of open.splice(0)) provider.destroy();
      await until(() => !collab.isLiveBoard(page));
      await collab.roomSettled(page);
      const scene = decodeScenePayload(extractScenePayload(await storage.readBoardSvg(page))!);
      expect(scene.elements).toHaveLength(70_003);
      await asEve('read_page', { id: page });
      await asEve('fetch', { id: page });
      await asEve('board_ops', { id: page, ops: [{ op: 'move', ids: ['last'], dx: 5, dy: 0 }] });
    });

    it.each(['is not read', 'is not written'])('a board whose file %s keeps the drawing for the next open', async (failure) => {
      const ann = await connect({ who: 'ann', share: false });
      ann.elements.set('mine', shape('mine'));
      await stampsSeen('mine');
      ann.elements.set('later', shape('later'));
      const write = failure === 'is not read'
        ? vi.spyOn(storage, 'readBoardSvg').mockImplementation(() => ({ catch: () => { throw new Error('test'); } }) as never)
        : vi.spyOn(storage, 'writeRoomBoardSvg').mockRejectedValue(new Error('ENOSPC'));
      await stampsSeen('later');
      try {
        for (const provider of open.splice(0)) provider.destroy();
        await until(() => !collab.isLiveBoard(page));
        await collab.roomSettled(page);
        expect(write).toHaveBeenCalled();
      } finally {
        write.mockRestore();
      }
      expect(await stampsSeen('later')).toMatchObject({ folioCreatedBy: users.ann.id });
      expect(await stampsSeen('mine')).toMatchObject({ folioCreatedBy: users.ann.id });
    });

    it('a reaction is added and taken back only by its own person', async () => {
      const ann = await connect({ who: 'ann', share: false });
      const ofAnn = `note|👍|${users.ann.id}`;
      ann.doc.getMap('reactions').set(ofAnn, { at: 1 });
      const guest = await connect();
      const reactions = guest.doc.getMap('reactions');
      await until(() => reactions.has(ofAnn));
      reactions.delete(ofAnn);
      reactions.set(`note|🔥|${users.ann.id}`, { at: 2 });
      reactions.set('note|🔥|guest:Amber Fox', { at: 3 });
      guest.elements.set('last', shape('last'));
      await stampsSeen('last');
      const { doc } = await connect({ who: 'eve', share: false });
      await until(() => doc.getMap('reactions').size > 0);
      expect(Object.keys(doc.getMap('reactions').toJSON()).sort()).toEqual([ofAnn, 'note|🔥|guest:Amber Fox'].sort());
      expect(doc.getMap('reactions').get(ofAnn)).toEqual({ at: 1 });
    });

    it('content that is no shape is dropped from a stored board when it opens', async () => {
      const stored = new Y.Doc();
      stored.getMap<Shape>('elements').set('old', shape('old'));
      stored.getMap('elements').set('big', shape('big', undefined, { x: 10n }));
      stored.getMap('board').set('bytes', new Uint8Array(3));
      await collab.storeSnapshot(page, stored);
      const { doc, elements } = await connect({ who: 'ann', share: false });
      await until(() => elements.has('old'));
      expect([...elements.keys()]).toEqual(['old']);
      expect(doc.getMap('board').has('bytes')).toBe(false);
    });

    it('a write that loses against a concurrent one does not sign the shape of the winner', async () => {
      const ann = await connect({ who: 'ann', share: false, doc: Object.assign(new Y.Doc(), { clientID: 4_000_000_000 }) });
      const mine = { folioCreatedBy: users.ann.id, folioCreatedAt: 1_700_000_000_000, folioUpdatedBy: users.ann.id };
      ann.elements.set('note', shape('note', mine, { version: 5 }));
      expect(await stampsSeen('note')).toEqual(mine);
      const offline = Object.assign(new Y.Doc(), { clientID: 1 });
      offline.getMap<Shape>('elements').set('note', shape('note', { folioCreatedBy: users.eve.id, folioUpdatedBy: users.eve.id }));
      const eve = await connect({ who: 'eve', share: false, doc: offline });
      eve.elements.set('after', shape('after'));
      await stampsSeen('after');
      expect(await stampsSeen('note')).toEqual(mine);
    });
  });

  describe('as a whole scene', () => {
    const forged = () => ({ folioCreatedBy: users.ann.id, folioUpdatedBy: users.ann.id });

    it.each(['closed', 'open'])('PUT /api/share/:token/board on a board that is %s', async (state) => {
      const drawn = { ...forged(), folioCreatedAt: 1_700_000_000_000 };
      await storage.writeBoardSvg(page, svgOf([shape('kept', drawn), shape('changed', drawn)]), true);
      if (state === 'open') await connect({ who: 'ann', share: false });
      const sent = [shape('kept', drawn), shape('changed', drawn, { version: 2, width: 300 }), shape('new', forged())];
      expect((await putAsGuest(sent)).statusCode).toBe(200);
      expect(await stampsInFile('kept')).toEqual(drawn);
      const changed = await stampsInFile('changed');
      expect(changed).toMatchObject({ folioCreatedBy: users.ann.id, folioCreatedAt: 1_700_000_000_000 });
      expect(changed.folioUpdatedBy).toMatch(/^guest:/);
      const added = await stampsInFile('new');
      expect(added.folioCreatedBy).toMatch(/^guest:/);
      expect(added.folioUpdatedBy).toMatch(/^guest:/);
    });

    it('a copy of the scene in front of the real one does not take the check', async () => {
      const svg = svgOf([shape('new', forged())]);
      const decoy = `<!-- ${extractScenePayload(svg)} -->`;
      const answer = await app.inject({ method: 'PUT', url: `/api/share/${shareToken}/board`, payload: { svg: svg.replace('<!-- svg-source', `${decoy}<!-- svg-source`) } });
      expect(answer.statusCode).toBe(200);
      expect((await stampsInFile('new')).folioCreatedBy).toMatch(/^guest:/);
    });

    it('POST /api/pages with a board drawn offline', async () => {
      const drawn = new Y.Doc();
      const elements = drawn.getMap<Shape>('elements');
      const own = { folioCreatedBy: users.eve.id, folioCreatedAt: 1_700_000_000_000, folioUpdatedBy: users.eve.id };
      elements.set('own', shape('own', own));
      elements.set('new', shape('new', forged()));
      elements.set('nested', new Y.Map<unknown>(Object.entries(shape('nested', forged()))) as unknown as Shape);
      const create = () => app.inject({
        method: 'POST', url: '/api/pages', headers: { cookie: `folio_session=${token.eve}` },
        payload: { id: ulid(), space, parentPath: '', title: `Drawn ${Date.now()}`, kind: 'board', ydocState: Buffer.from(Y.encodeStateAsUpdate(drawn)).toString('base64') },
      });
      const made = await create();
      expect(made.statusCode).toBe(201);
      page = made.json<{ id: string }>().id;
      const byEve = { folioCreatedBy: users.eve.id, folioUpdatedBy: users.eve.id };
      expect(await stampsInFile('new')).toMatchObject(byEve);
      expect(await stampsInFile('own')).toEqual(own);
      const seen = await connect({ who: 'ann', share: false });
      await until(() => seen.elements.has('new'));
      expect(seen.elements.get('new')!.customData).toMatchObject(byEve);
      expect(seen.elements.has('nested')).toBe(false);
      // The tab that drew it joins with its own copy: no shape twice, no stamp back.
      const back = await connect({ who: 'eve', share: false, doc: drawn });
      await until(() => !back.elements.has('nested'));
      expect(back.elements.get('new')!.customData).toMatchObject(byEve);
    });

    it('PUT /api/pages/:id by an editor', async () => {
      const answer = await app.inject({ method: 'PUT', url: `/api/pages/${page}`, headers: { cookie: `folio_session=${token.eve}` }, payload: { svg: svgOf([shape('new', forged())]) } });
      expect(answer.statusCode).toBe(200);
      expect(await stampsInFile('new')).toMatchObject({ folioCreatedBy: users.eve.id, folioUpdatedBy: users.eve.id });
    });

    it('create_board over MCP', async () => {
      const made = await asEve('create_board', { space, parentPath: '', title: `Made ${Date.now()}`, scene: { elements: [shape('new', forged())] } });
      expect(await stampsInFile('new', made.id)).toMatchObject({ folioCreatedBy: users.eve.id, folioUpdatedBy: users.eve.id });
    });

    it('update_board over MCP', async () => {
      await asEve('update_board', { id: page, scene: { elements: [shape('new', forged())] } });
      expect(await stampsInFile('new')).toMatchObject({ folioCreatedBy: users.eve.id, folioUpdatedBy: users.eve.id });
    });

    it.each(['closed', 'open'])('board_ops over MCP on a board that is %s: only the shape it moves changes hands', async (state) => {
      const drawn = { ...forged(), folioCreatedAt: 1_700_000_000_000 };
      await storage.writeBoardSvg(page, svgOf([shape('kept', drawn), shape('moved', drawn, { index: 'a1', x: 300 })]), true);
      if (state === 'open') await connect({ who: 'ann', share: false });
      await asEve('board_ops', { id: page, ops: [{ op: 'move', ids: ['moved'], dx: 20, dy: 0 }] });
      expect(await stampsInFile('moved')).toEqual({ ...drawn, folioUpdatedBy: users.eve.id });
      expect(await stampsInFile('kept')).toEqual(drawn);
    });
  });
});
