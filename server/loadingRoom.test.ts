/**
 * A page whose live room is still loading: its text is empty until then. Real PG and files, a real room and a real
 * y-websocket client. Based on the test of #106 by nichtlegacy.
 */
import * as http from 'node:http';
import type { AddressInfo } from 'node:net';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { WebsocketProvider } from 'y-websocket';
import WS from 'ws';
import * as Y from 'yjs';
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import type { User } from '../shared/contracts.js';
import * as authStore from './auth/store.js';
import * as session from './auth/session.js';
import * as collab from './collab.js';
import { deleteTestSpace, setUpTestSchema } from './db/testSchema.js';
import { buildFolioMcpServer } from './mcp.js';
import { buildPageDoc } from './pageDoc.js';
import * as storage from './storage.js';

type Answer = { isError: boolean; text: string; data: Record<string, any> };

const BODY = '# Runbook\n\nIntro.\n\nRestart.\n';

describe('reading and writing a page whose room is still loading (real PG)', () => {
  let teardown: () => Promise<void>;
  let httpServer: http.Server;
  let editor: User;
  let space: string;
  const clients: Client[] = [];
  const providers: WebsocketProvider[] = [];

  beforeAll(async () => {
    teardown = await setUpTestSchema();
    const stamp = Date.now();
    editor = await authStore.createUser({ email: `loading-room-${stamp}@test.local`, name: 'Editor', passwordHash: 'x', isAdmin: false });
    space = (await storage.createSpace(`Loading room ${stamp}`, null)).slug;
    await authStore.setMembership(space, editor.id, 'editor');
    httpServer = http.createServer();
    collab.attachToServer(httpServer);
    await new Promise<void>((resolve) => httpServer.listen(0, '127.0.0.1', resolve));
  });
  afterEach(() => {
    vi.restoreAllMocks();
    for (const provider of providers.splice(0)) provider.destroy();
  });
  afterAll(async () => {
    for (const client of clients) await client.close();
    await collab.flushAll();
    await new Promise((resolve) => httpServer.close(resolve));
    await deleteTestSpace(space);
    await teardown();
  });

  async function connect(): Promise<(name: string, args: Record<string, unknown>) => Promise<Answer>> {
    const server = buildFolioMcpServer({ user: editor, scopes: ['read', 'write'], tokenId: 'loading-room-token' });
    const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
    const client = new Client({ name: 'test-client', version: '1.0.0' });
    await Promise.all([client.connect(clientTransport), server.connect(serverTransport)]);
    clients.push(client);
    return async (name, args) => {
      const result = await client.callTool({ name, arguments: args });
      return { isError: result.isError === true, text: (result.content as Array<{ text?: string }>)[0]?.text ?? '', data: (result.structuredContent ?? {}) as Record<string, any> };
    };
  }

  const newPage = async (): Promise<string> => (await storage.createPage({ space, parentPath: '', title: 'Runbook', kind: 'doc' }, { docBody: BODY })).id;

  /** Opens the room of `id` and holds it in the loading state until `release`. */
  function holdLoading(id: string): { loading: Promise<unknown>; release: () => void } {
    let release!: () => void;
    const gate = new Promise<void>((resolve) => { release = resolve; });
    vi.spyOn(storage, 'pendingBodyWrite').mockReturnValueOnce(gate);
    const loading = collab.ensureDocSeeded(id).then(() => undefined, (err: unknown) => err);
    expect(collab.isDocLive(id)).toBe(true);
    return { loading, release };
  }

  const later = () => new Promise((resolve) => setTimeout(resolve, 100));

  async function readEveryWay(id: string): Promise<() => Promise<string[]>> {
    const call = await connect();
    const entry = await storage.requireEntry(id);
    const reads = Promise.all([
      call('read_page', { id }).then((a) => String(a.data.markdown)),
      call('fetch', { id }).then((a) => String(a.data.text)),
      buildPageDoc(entry).then((d) => String(d.markdown)),
    ]);
    return () => reads;
  }

  it('gives readers the text, not the empty text of a room that is still loading', async () => {
    const id = await newPage();
    const { loading, release } = holdLoading(id);
    const reads = await readEveryWay(id);
    await later();
    expect(collab.getLiveText(id)).toBeUndefined();
    release();
    await loading;
    for (const text of await reads()) expect(text).toContain('Restart.');
  });

  it('gives readers the file when the room fails to load', async () => {
    const id = await newPage();
    const { loading, release } = holdLoading(id);
    const reads = await readEveryWay(id);
    await later();
    vi.spyOn(storage, 'getEntry').mockRejectedValueOnce(new Error('load failed'));
    release();
    expect(await loading).toBeInstanceOf(Error);
    for (const text of await reads()) expect(text).toContain('Restart.');
    expect(collab.isDocLive(id)).toBe(false);
  });

  /** A browser tab on the page: a real client of its room. */
  async function openTab(id: string): Promise<Y.Text> {
    const { token } = await authStore.createSession(editor.id);
    const Socket = class extends WS {
      constructor(url: string, protocols?: string | string[]) {
        super(url, protocols, { headers: { Cookie: `${session.SESSION_COOKIE_NAME}=${token}` } });
      }
    } as unknown as typeof globalThis.WebSocket;
    const doc = new Y.Doc();
    const provider = new WebsocketProvider(`ws://127.0.0.1:${(httpServer.address() as AddressInfo).port}/collab`, id, doc, { WebSocketPolyfill: Socket, disableBc: true });
    providers.push(provider);
    await expect.poll(() => provider.synced, { timeout: 10_000 }).toBe(true);
    return doc.getText('content');
  }

  it('does not write into a room that started loading while the previous one was being saved', async () => {
    // Rooms are saved and forgotten when their last tab closes.
    collab.initCollab({ startPruning: false });
    const call = await connect();
    const id = await newPage();
    const tab = await openTab(id);
    tab.insert(tab.toString().indexOf('Restart.'), 'Typed here. ');
    await expect.poll(() => collab.getLiveText(id)).toContain('Typed here.');
    const typed = BODY.replace('Restart.', 'Typed here. Restart.');
    let pending!: Promise<Answer>;
    let reopening!: Promise<void>;
    // The room's last save waits for this lock, and the edit for that save; the page is opened again meanwhile.
    await storage.withDocFileLock(id, async () => {
      providers.pop()!.destroy();
      await expect.poll(() => collab.isDocLive(id)).toBe(false);
      pending = call('update_page', { id, markdown: `${typed}\nNote.\n` });
      await new Promise((resolve) => setTimeout(resolve, 150));
      reopening = collab.ensureDocSeeded(id);
      expect(collab.isDocLive(id)).toBe(true);
    });
    const answer = await pending;
    await reopening;
    expect(answer.isError).toBe(false);
    expect(collab.getLiveText(id)).toBe(`${typed}\nNote.\n`);
  });
});
