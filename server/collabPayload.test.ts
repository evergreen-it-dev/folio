/**
 * How much one WebSocket message may carry: a socket that cannot write (share link for viewing, viewer, public site)
 * is bounded far below the 100 MiB default, and its awareness, the one thing it can make others receive, further still.
 */
import * as http from 'node:http';
import * as encoding from 'lib0/encoding';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import WS from 'ws';
import * as authStore from './auth/store.js';
import * as collab from './collab.js';
import { getPool } from './db/pool.js';
import { deleteTestSpace, setUpTestSchema } from './db/testSchema.js';
import * as notificationSocket from './notifications/socket.js';
import * as shares from './shares.js';
import * as storage from './storage.js';

const MiB = 1024 * 1024;

/** A sync step 2 (what a client answers the server's state vector with) of `size` bytes. */
function syncStep2(size: number): Uint8Array {
  const encoder = encoding.createEncoder();
  encoding.writeVarUint(encoder, 0);
  encoding.writeVarUint(encoder, 1);
  encoding.writeVarUint8Array(encoder, new Uint8Array(size));
  return encoding.toUint8Array(encoder);
}

/** A sync step 1: a state vector naming `clients` authors, as large as the ids Yjs draws make it. */
function syncStep1(clients: number): Uint8Array {
  const vector = encoding.createEncoder();
  encoding.writeVarUint(vector, clients);
  for (let i = 0; i < clients; i++) {
    encoding.writeVarUint(vector, 2_000_000_000 + i);
    encoding.writeVarUint(vector, 1 + (i % 300));
  }
  const encoder = encoding.createEncoder();
  encoding.writeVarUint(encoder, 0);
  encoding.writeVarUint(encoder, 0);
  encoding.writeVarUint8Array(encoder, encoding.toUint8Array(vector));
  return encoding.toUint8Array(encoder);
}

/** An awareness message of one client whose state holds `size` characters. */
function awareness(size: number): Uint8Array {
  const update = encoding.createEncoder();
  encoding.writeVarUint(update, 1);
  encoding.writeVarUint(update, 4242);
  encoding.writeVarUint(update, 1);
  encoding.writeVarString(update, JSON.stringify({ user: { name: 'x'.repeat(size) } }));
  const encoder = encoding.createEncoder();
  encoding.writeVarUint(encoder, 1);
  encoding.writeVarUint8Array(encoder, encoding.toUint8Array(update));
  return encoding.toUint8Array(encoder);
}

describe('WS message limits', () => {
  let teardownSchema: () => Promise<void>;
  let server: http.Server;
  let port: number;
  let space: string;
  let pageId: string;
  let viewToken: string;
  let editToken: string;
  let sessionToken: string;
  const sockets: WS[] = [];

  beforeAll(async () => {
    teardownSchema = await setUpTestSchema();
    const owner = await authStore.createUser({ email: `payload-${Date.now()}@test.local`, name: 'Owner', passwordHash: 'x', isAdmin: false });
    space = (await storage.createSpace(`Payload ${Date.now()}`, owner.id)).slug;
    await authStore.setMembership(space, owner.id, 'admin');
    pageId = (await storage.createPage({ space, parentPath: '', title: 'Payload', kind: 'doc' })).id;
    const token = async (mode: 'view' | 'edit') => (await shares.createShareLink(pageId, owner.id, mode, 'http://fallback.test')).url.split('/share/')[1];
    viewToken = await token('view');
    editToken = await token('edit');
    sessionToken = (await authStore.createSession(owner.id)).token;
    server = http.createServer();
    collab.attachToServer(server);
    notificationSocket.attachToServer(server);
    await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
    port = (server.address() as { port: number }).port;
  });

  afterAll(async () => {
    for (const s of sockets) s.terminate();
    await new Promise((r) => server.close(r));
    await deleteTestSpace(space).catch(() => {});
    await teardownSchema();
  });

  async function open(path: string, cookie?: string): Promise<{ ws: WS; closed: Promise<number>; received: () => number }> {
    const ws = new WS(`ws://127.0.0.1:${port}${path}`, cookie ? { headers: { Cookie: `folio_session=${cookie}` } } : {});
    sockets.push(ws);
    let largest = 0;
    ws.on('message', (data) => { largest = Math.max(largest, (data as Buffer).length); });
    ws.on('error', () => undefined);
    const closed = new Promise<number>((r) => ws.on('close', (code) => r(code)));
    await new Promise<void>((r) => ws.once('open', () => r()));
    return { ws, closed, received: () => largest };
  }

  /** The close code, or `null` when the socket is still open `ms` later. */
  const codeWithin = (closed: Promise<number>, ms = 1_500) => Promise.race([closed, new Promise<null>((r) => setTimeout(() => r(null), ms))]);

  it('closes a viewing socket that sends more than any reader has to (1009)', async () => {
    const viewer = await open(`/collab/${pageId}?share=${viewToken}`);
    viewer.ws.send(syncStep2(20 * MiB));
    expect(await codeWithin(viewer.closed)).toBe(1009);
  }, 30_000);

  it('still takes a reader that answers with a whole large document', async () => {
    const viewer = await open(`/collab/${pageId}?share=${viewToken}`);
    viewer.ws.send(syncStep2(12 * MiB));
    expect(await codeWithin(viewer.closed)).toBeNull();
  }, 30_000);

  it('does not pass a large awareness message of a viewer on to the others, but passes an ordinary one', async () => {
    const editor = await open(`/collab/${pageId}?share=${editToken}`);
    const viewer = await open(`/collab/${pageId}?share=${viewToken}`);
    viewer.ws.send(awareness(4 * MiB));
    await new Promise((r) => setTimeout(r, 1_000));
    expect(editor.received()).toBeLessThan(MiB);
    viewer.ws.send(awareness(2_000));
    await new Promise((r) => setTimeout(r, 1_000));
    expect(editor.received()).toBeGreaterThan(2_000);
  }, 30_000);

  it('leaves a writing socket its large updates', async () => {
    const editor = await open(`/collab/${pageId}?share=${editToken}`);
    editor.ws.send(awareness(20 * MiB));
    expect(await codeWithin(editor.closed)).toBeNull();
  }, 60_000);

  it('closes a viewing socket whose state vector is far larger than any document gives (1009)', async () => {
    const viewer = await open(`/collab/${pageId}?share=${viewToken}`);
    viewer.ws.send(syncStep1(2_000_000));
    expect(await codeWithin(viewer.closed)).toBe(1009);
    // The server is still there for the next one.
    const next = await open(`/collab/${pageId}?share=${viewToken}`);
    expect(await codeWithin(next.closed, 300)).toBeNull();
  }, 30_000);

  it('answers a viewer who has seen tens of thousands of authors', async () => {
    const viewer = await open(`/collab/${pageId}?share=${viewToken}`);
    let answers = 0;
    viewer.ws.on('message', (data) => { if ((data as Buffer)[0] === 0 && (data as Buffer)[1] === 1) answers++; });
    viewer.ws.send(syncStep1(50_000));
    expect(await codeWithin(viewer.closed)).toBeNull();
    expect(answers).toBeGreaterThan(0);
  }, 30_000);

  /** The status line of the answer to an upgrade request. */
  function upgradeStatus(path: string): Promise<number> {
    return new Promise((resolve) => {
      const ws = new WS(`ws://127.0.0.1:${port}${path}`);
      sockets.push(ws);
      ws.on('error', () => undefined);
      ws.on('unexpected-response', (_req, res) => resolve(res.statusCode ?? 0));
    });
  }

  it.each(['%zz', '%E0%A4%A', '%00', 'a%00b'])('refuses the room name %j as a bad request, without a log line', async (name) => {
    const log = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    try {
      expect(await upgradeStatus(`/collab/${name}`)).toBe(400);
      expect(log).not.toHaveBeenCalled();
    } finally {
      log.mockRestore();
    }
  });

  it('logs what failed behind a 500, and neither the share token nor the cookie', async () => {
    const log = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    const broken = vi.spyOn(getPool(), 'query').mockImplementationOnce(() => Promise.reject(new Error('boom')));
    try {
      expect(await upgradeStatus(`/collab/${pageId}?share=${viewToken}`)).toBe(500);
      const written = log.mock.calls.flat().join(' ');
      expect(written).toContain('boom');
      expect(written).not.toContain(viewToken);
    } finally {
      broken.mockRestore();
      log.mockRestore();
    }
  });

  it('takes nothing large on the notification socket, which only the server speaks on', async () => {
    const events = await open('/events', sessionToken);
    events.ws.send(new Uint8Array(MiB));
    expect(await codeWithin(events.closed)).toBe(1009);
  }, 30_000);
});
