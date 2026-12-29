/**
 * Access withdrawn while a collaboration socket is open (collabAccess.ts), end
 * to end: real triggers, the real LISTEN connection, a real http server and
 * real WebSocket clients.
 */
import { EventEmitter } from 'node:events';
import * as fs from 'node:fs/promises';
import * as http from 'node:http';
import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest';
import WS from 'ws';
import { WebsocketProvider } from 'y-websocket';
import * as Y from 'yjs';
import type { PageMeta, User } from '../shared/contracts.js';
import * as authStore from './auth/store.js';
import * as collab from './collab.js';
import { newListenClient, query } from './db/pool.js';
import { deleteTestSpace, setUpTestSchema } from './db/testSchema.js';
import * as pageAccess from './pageAccess.js';
import * as shares from './shares.js';
import * as storage from './storage.js';
import { startTreeSignal, stopTreeSignal } from './treeSignal.js';

interface Client {
  provider: WebsocketProvider;
  text: Y.Text;
  /** Close codes of this client's connections, in order. */
  closes: number[];
  synced(): Promise<void>;
}

async function until(check: () => boolean | Promise<boolean>, what: string, timeoutMs = 8000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (!(await check())) {
    if (Date.now() > deadline) throw new Error(`timed out waiting: ${what}`);
    await new Promise((resolve) => setTimeout(resolve, 25));
  }
}

describe('access withdrawn from an open collaboration socket', { timeout: 30_000 }, () => {
  let teardownSchema: () => Promise<void>;
  let server: http.Server;
  let port: number;
  let owner: User;
  let space: string;
  let page: PageMeta;
  const clients: Client[] = [];

  function connect(options: { token?: string; share?: string; pageId?: string }): Client {
    const headers: Record<string, string> = options.token ? { Cookie: `folio_session=${options.token}` } : {};
    const Socket = class extends WS {
      constructor(url: string, protocols?: string | string[]) {
        super(url, protocols, { headers });
      }
    } as unknown as typeof globalThis.WebSocket;
    const doc = new Y.Doc();
    const provider = new WebsocketProvider(`ws://127.0.0.1:${port}/collab`, options.pageId ?? page.id, doc, {
      WebSocketPolyfill: Socket,
      disableBc: true,
      ...(options.share ? { params: { share: options.share } } : {}),
    });
    const closes: number[] = [];
    provider.on('connection-close', (event: { code: number } | null) => closes.push(event?.code ?? 0));
    const client: Client = { provider, text: doc.getText('content'), closes, synced: () => until(() => provider.synced, 'sync') };
    clients.push(client);
    return client;
  }

  async function member(name: string, role: 'viewer' | 'editor' | null): Promise<{ user: User; token: string }> {
    const user = await authStore.createUser({ email: `${name}-${Date.now()}@example.com`, name, passwordHash: 'x', isAdmin: false });
    if (role) await authStore.setMembership(space, user.id, role);
    return { user, token: (await authStore.createSession(user.id)).token };
  }

  const fileBody = () => storage.readFreshDocBody(page.id);

  beforeAll(async () => {
    teardownSchema = await setUpTestSchema();
    owner = await authStore.createUser({ email: 'owner@example.com', name: 'Owner', passwordHash: 'x', isAdmin: false });
    space = (await storage.createSpace(`Live access ${Date.now()}`, owner.id)).slug;
    page = await storage.createPage({ space, parentPath: '', title: 'Plan', kind: 'doc' });
    collab.initCollab();
    server = http.createServer();
    collab.attachToServer(server);
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    port = (server.address() as { port: number }).port;
    await startTreeSignal();
  });

  afterEach(async () => {
    for (const client of clients.splice(0)) client.provider.destroy();
    await collab.roomSettled(page.id);
  });

  afterAll(async () => {
    await stopTreeSignal();
    server.closeAllConnections();
    await new Promise<void>((resolve) => server.close(() => resolve()));
    await deleteTestSpace(space);
    await teardownSchema();
  });

  it('a removed member is cut off and refused, their accepted edits stay, a colleague notices nothing', async () => {
    const leaver = await member('leaver', 'editor');
    const colleague = await member('colleague', 'editor');
    const a = connect({ token: leaver.token });
    const b = connect({ token: colleague.token });
    await Promise.all([a.synced(), b.synced()]);
    a.text.insert(a.text.length, '\naccepted before\n');
    await until(() => b.text.toString().includes('accepted before'), 'the edit reaches the colleague');

    await authStore.removeMembership(space, leaver.user.id);
    await until(() => a.closes.length > 0, 'the socket closes');
    expect(a.closes[0]).toBe(4403);
    await until(() => a.closes.length > 1, 'the reconnect is refused');
    expect(a.provider.synced).toBe(false);

    b.text.insert(b.text.length, '\nwritten after\n');
    await until(async () => (await fileBody()).includes('written after'), 'the colleague keeps saving');
    expect(await fileBody()).toContain('accepted before');
    expect(a.text.toString()).not.toContain('written after');
    expect(b.closes).toEqual([]);
  });

  it('an editor made a viewer reconnects read-only and keeps the text they had', async () => {
    const demoted = await member('demoted', 'editor');
    const a = connect({ token: demoted.token });
    const b = connect({ token: (await member('witness', 'viewer')).token });
    await Promise.all([a.synced(), b.synced()]);
    const before = a.text.toString();

    await authStore.setMembership(space, demoted.user.id, 'viewer');
    await until(() => a.closes.length > 0, 'the socket closes');
    await a.synced();
    expect(a.text.toString()).toBe(before);
    a.text.insert(0, 'not allowed any more ');
    await new Promise((resolve) => setTimeout(resolve, 500));
    expect(b.text.toString()).not.toContain('not allowed any more');
    expect(a.closes).toEqual([4403]);
    expect(b.closes).toEqual([]);
  });

  it('a restricted page closes for the members its restriction shuts out, an archived group for its people', async () => {
    const secret = await storage.createPage({ space, parentPath: '', title: 'Secret', kind: 'doc' });
    const outsider = connect({ token: (await member('shut-out', 'viewer')).token, pageId: secret.id });
    const grouped = await member('grouped', null);
    const [group] = await query<{ id: string }>(`INSERT INTO groups (id, slug, name) VALUES (gen_random_uuid(), 'crew', 'Crew') RETURNING id`);
    await query(`INSERT INTO group_members (group_id, user_id) VALUES ($1, $2)`, [group.id, grouped.user.id]);
    await query(`INSERT INTO space_group_roles (space_slug, group_id, role) VALUES ($1, $2, 'editor')`, [space, group.id]);
    const viaGroup = connect({ token: grouped.token });
    await Promise.all([outsider.synced(), viaGroup.synced()]);

    await authStore.setMembership(space, owner.id, 'admin');
    await pageAccess.setAccess(owner, await storage.requireEntry(secret.id), 'restricted', []);
    await until(() => outsider.closes.includes(4403), 'the restricted page closes');
    expect(viaGroup.closes).toEqual([]);

    await query('UPDATE groups SET archived_at = now() WHERE id = $1', [group.id]);
    await until(() => viaGroup.closes.includes(4403), 'the archived group closes');
    outsider.provider.destroy();
    await collab.roomSettled(secret.id);
  });

  it('guests go with their link and visitors with the published site; another link keeps working', async () => {
    const link = await shares.createShareLink(page.id, owner.id, 'edit', 'http://folio.example.com');
    const other = await shares.createShareLink(page.id, owner.id, 'view', 'http://folio.example.com');
    const guest = connect({ share: link.url.split('/share/')[1] });
    const otherGuest = connect({ share: other.url.split('/share/')[1] });
    await query(`UPDATE spaces SET visibility = 'public' WHERE slug = $1`, [space]);
    const visitor = connect({});
    await Promise.all([guest.synced(), otherGuest.synced(), visitor.synced()]);

    await query(`UPDATE spaces SET visibility = 'private' WHERE slug = $1`, [space]);
    await until(() => visitor.closes.includes(4403), 'the visitor is gone');
    expect(guest.closes).toEqual([]);

    await shares.revokeShare(link.id);
    await until(() => guest.closes.includes(4403), 'the guest is gone');
    expect(otherGuest.closes).toEqual([]);
  });

  /** Until the signals of earlier changes have been heard and answered: only what comes next can close a socket. */
  async function signalsSettled(): Promise<void> {
    const { accessMark } = await import('./collabAccess.js');
    let mark: number;
    do {
      mark = accessMark();
      await new Promise((resolve) => setTimeout(resolve, 800));
    } while (mark !== accessMark());
  }

  it.each<[string, (entry: storage.PageIndexEntry) => Promise<unknown>]>([
    ['is moved to the trash', (entry) => storage.deletePage(entry.id, owner.id, async () => {})],
    ['leaves the index while its file stays', (entry) => storage.setSpaceScanSettings(space, { scanIgnore: [entry.relPath] })],
    [
      'is taken out of the index by another process',
      async (entry) => {
        const other = newListenClient();
        await other.connect();
        await other.query('DELETE FROM pages_index WHERE id = $1', [entry.id]).finally(() => other.end());
      },
    ],
  ])('a visitor of the public site goes by the signal alone when the page %s, a member stays', async (_, withdraw) => {
    const bulletin = await storage.createPage({ space, parentPath: '', title: 'Bulletin', kind: 'doc' });
    try {
      await query(`UPDATE spaces SET visibility = 'public' WHERE slug = $1`, [space]);
      const reader = connect({ token: (await member('subscriber', 'editor')).token, pageId: bulletin.id });
      const visitor = connect({ pageId: bulletin.id });
      await Promise.all([reader.synced(), visitor.synced()]);
      await signalsSettled();
      expect(visitor.closes).toEqual([]);

      await withdraw(await storage.requireEntry(bulletin.id));
      expect(await storage.getEntry(bulletin.id)).toBeUndefined();
      // Well below the timer that asks once a minute.
      await until(() => visitor.closes.length > 1, 'the visitor is gone and refused', 4000);
      expect(visitor.closes[0]).toBe(4403);
      expect(reader.closes).toEqual([]);
      reader.text.insert(0, 'typed later');
      await new Promise((resolve) => setTimeout(resolve, 300));
      expect(visitor.text.toString()).not.toContain('typed later');
    } finally {
      for (const client of clients.splice(0)) client.provider.destroy();
      await query(`UPDATE spaces SET visibility = 'private' WHERE slug = $1`, [space]);
      await storage.setSpaceScanSettings(space, { scanIgnore: [] });
      await collab.roomSettled(bulletin.id);
    }
  });

  it('a page moved below a restricted page closes at once for those the restriction shuts out', async () => {
    const vault = await storage.createPage({ space, parentPath: '', title: 'Vault', kind: 'doc' });
    const loose = await storage.createPage({ space, parentPath: '', title: 'Loose', kind: 'doc' });
    await authStore.setMembership(space, owner.id, 'admin');
    await pageAccess.setAccess(owner, await storage.requireEntry(vault.id), 'restricted', []);
    const outsider = connect({ token: (await member('mover', 'editor')).token, pageId: loose.id });
    await outsider.synced();

    await storage.movePage(loose.id, 'vault');
    await until(() => outsider.closes.includes(4403), 'the moved page closes');
    outsider.provider.destroy();
    await collab.roomSettled(loose.id);
  });

  it('a change that leaves the socket able to do the same closes nothing', async () => {
    const boss = await member('boss', null);
    await authStore.setMembership(space, boss.user.id, 'admin');
    const [group] = await query<{ id: string }>(`INSERT INTO groups (slug, name) VALUES ('writers', 'Writers') RETURNING id`);
    await query('INSERT INTO group_members (group_id, user_id) VALUES ($1, $2)', [group.id, boss.user.id]);
    await query(`INSERT INTO space_group_roles (space_slug, group_id, role) VALUES ($1, $2, 'editor')`, [space, group.id]);
    const a = connect({ token: boss.token });
    await a.synced();

    // Administrator -> editor (the group), then the direct membership goes while the group keeps them an editor.
    await authStore.setMembership(space, boss.user.id, 'editor');
    await authStore.removeMembership(space, boss.user.id);
    const { recheckOpenSockets } = await import('./collabAccess.js');
    await recheckOpenSockets();
    expect(a.closes).toEqual([]);
    await query('DELETE FROM group_members WHERE group_id = $1', [group.id]);
    await until(() => a.closes.includes(4403), 'the last source of access is gone');
  });

  it('the migration can be run again over existing data', async () => {
    const sql = await fs.readFile(new URL('../db/migrations/082_access_change_notify.sql', import.meta.url), 'utf8');
    await query(sql);
    await query(sql);
  });

  it('a question the database could not answer closes nothing', async () => {
    const { recheckOpenSockets, trackCollabSocket, accessMark } = await import('./collabAccess.js');
    const closes: unknown[] = [];
    const socket = Object.assign(new EventEmitter(), { close: (code?: number) => void closes.push(code) });
    // The lookup of a synthetic id throws, as a lost connection does.
    const entry = { ...(await storage.requireEntry(page.id)), id: 'dir:unanswerable' };
    trackCollabSocket(
      { socket, credentials: { sessionToken: undefined, shareToken: null, expectedOwner: null }, entry, granted: { role: 'editor', via: 'session' } },
      accessMark(),
    );
    await recheckOpenSockets();
    expect(closes).toEqual([]);
    socket.emit('close');
  });
});
