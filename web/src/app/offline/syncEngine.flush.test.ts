/**
 * The sync engine's headless flush of an unsynced page (flushDirtyDoc), in
 * the order it really runs: the local copy is loaded into the doc FIRST, the
 * server-acknowledgement tracker is attached after. The copy may be the only
 * one of an offline edit, so it is deleted only when the server's state
 * vector covers it (review of 90def95: a tracker that started from an empty
 * doc confirmed it at once, and a server that never took the edit — a
 * read-only connection, a dead socket — lost it).
 */
import * as encoding from 'lib0/encoding';
import * as decoding from 'lib0/decoding';
import * as syncProtocol from 'y-protocols/sync';
import * as Y from 'yjs';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { DirtyDoc } from './dirtyDocs';
import type { LocalPage } from './localPages';

const world = vi.hoisted(() => ({
  /** What the page's IndexedDB copy holds. */
  onDisk: null as Uint8Array | null,
  cleared: 0,
  destroyed: 0,
  /** Page ids whose persisted copy was dropped through clearPersistedState (the explicit discard). */
  discarded: [] as string[],
  /** The server's own doc — what its step 1 answers describe. */
  server: null as unknown as import('yjs').Doc,
  /** Whether the server applies what the client sends (false = a read-only connection). */
  accepts: true,
}));

vi.mock('./ydocPersistence', async (original) => ({
  ...(await original<typeof import('./ydocPersistence')>()),
  readPersistedState: async () => world.onDisk,
  clearPersistedState: async (pageId: string) => {
    world.discarded.push(pageId);
  },
  persistYDoc: (_pageId: string, doc: Y.Doc) => {
    if (world.onDisk) Y.applyUpdate(doc, world.onDisk, 'indexeddb');
    return {
      whenLoaded: Promise.resolve(),
      clear: async () => {
        world.cleared += 1;
      },
      destroy: () => {
        world.destroyed += 1;
      },
    };
  },
}));

vi.mock('y-websocket', () => {
  type Handler = (encoder: encoding.Encoder, decoder: decoding.Decoder, provider: unknown, emitSynced: boolean, messageType: number) => void;
  class FakeProvider {
    wsconnected = false;
    synced = false;
    private listeners = new Map<string, Set<(...args: unknown[]) => void>>();
    messageHandlers: Handler[] = [() => undefined];
    ws = {
      readyState: 1,
      // A step 1 from the client: the server answers with its own state vector.
      send: (data: Uint8Array) => {
        const decoder = decoding.createDecoder(data);
        decoding.readVarUint(decoder);
        if (decoding.readVarUint(decoder) === syncProtocol.messageYjsSyncStep1) queueMicrotask(() => this.serverStep1());
      },
    };
    constructor(
      _url: string,
      _room: string,
      private readonly doc: Y.Doc,
    ) {}
    on(event: string, fn: (...args: unknown[]) => void) {
      if (!this.listeners.has(event)) this.listeners.set(event, new Set());
      this.listeners.get(event)!.add(fn);
    }
    off(event: string, fn: (...args: unknown[]) => void) {
      this.listeners.get(event)?.delete(fn);
    }
    connect() {
      this.wsconnected = true;
      // The usual exchange: the client's state reaches the server (if it accepts it), the sync completes.
      if (world.accepts) Y.applyUpdate(world.server, Y.encodeStateAsUpdate(this.doc, Y.encodeStateVector(world.server)));
      this.synced = true;
      for (const fn of this.listeners.get('sync') ?? []) fn(true);
    }
    serverStep1() {
      const response = encoding.createEncoder();
      syncProtocol.writeSyncStep2(response, world.server, Y.encodeStateVector(this.doc));
      this.messageHandlers[0](encoding.createEncoder(), decoding.createDecoder(encoding.toUint8Array(response)), this, true, 0);
      const frame = encoding.createEncoder();
      syncProtocol.writeSyncStep1(frame, world.server);
      this.messageHandlers[0](encoding.createEncoder(), decoding.createDecoder(encoding.toUint8Array(frame)), this, true, 0);
    }
    destroy() {}
  }
  return { WebsocketProvider: FakeProvider };
});

const { memoryStore } = await import('./db');
const { dirtyDocsReady, isDocDirty, listDirtyDocs, listUnclaimedDirtyDocs, markDocClean, markDocDirty, resetDirtyDocsForTests } = await import('./dirtyDocs');
const { createLocalPage, listLocalPages, resetLocalPagesForTests } = await import('./localPages');
const { registerOpenSession, resetOpenSessionsForTests } = await import('./openSessions');
const { resetConnectivityForTests } = await import('./connectivity');
const { discardPausedDoc, pausedDocs, pendingCount, requestManualSync, requestSync, resetSyncEngineForTests, retryPausedDoc, setSyncOwner } = await import('./syncEngine');

beforeEach(() => {
  vi.useFakeTimers();
  vi.spyOn(console, 'warn').mockImplementation(() => undefined);
  vi.stubGlobal('location', { protocol: 'https:', host: 'folio.test' });
  resetOpenSessionsForTests();
  resetLocalPagesForTests(memoryStore<LocalPage>((page) => page.id));
  resetDirtyDocsForTests(memoryStore<DirtyDoc>((doc) => doc.pageId));
  resetSyncEngineForTests();
  resetConnectivityForTests();
  world.server = new Y.Doc();
  world.server.getText('content').insert(0, '# Page\n');
  // The local copy: the server's text plus an edit typed offline.
  const local = new Y.Doc();
  Y.applyUpdate(local, Y.encodeStateAsUpdate(world.server));
  local.getText('content').insert(7, 'typed offline\n');
  world.onDisk = Y.encodeStateAsUpdate(local);
  world.cleared = 0;
  world.destroyed = 0;
  world.discarded = [];
});

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

async function flushOnce(): Promise<void> {
  await dirtyDocsReady();
  markDocDirty('p1', 'doc', 'eng');
  const run = requestSync();
  await vi.advanceTimersByTimeAsync(40_000);
  await run;
}

describe('offline creation hands the copy to the confirmed sync queue', () => {
  it('keeps the original local page if the hand-off hit the storage quota', async () => {
    const { api } = await import('../api');
    const page = await createLocalPage({ space: 'eng', parentPath: '', title: 'Page', kind: 'doc' });
    resetDirtyDocsForTests(memoryStore<DirtyDoc>((doc) => doc.pageId), 'test-user', {
      ...memoryStore<DirtyDoc>((doc) => doc.key!), isDurable: () => false,
    });
    vi.spyOn(api, 'createPage').mockResolvedValue({ ...page, path: 'page.md', status: 'draft', updatedAt: 'now', order: 0 });
    await requestSync();
    expect(listLocalPages()).toMatchObject([{ id: page.id, state: 'pending' }]);
    expect(world.discarded).toEqual([]);
    expect(world.cleared).toBe(0);
  });

  for (const replay of [true, false]) {
    it('retains the latest state until the server confirms it, replay: ' + replay, async () => {
      const { api } = await import('../api');
      const page = await createLocalPage({ space: 'eng', parentPath: '', title: 'Page', kind: 'doc' });
      vi.spyOn(api, 'getPage').mockResolvedValue({} as never);
      vi.spyOn(api, 'createPage').mockImplementation(async () => {
        if (!replay) {
          const later = new Y.Doc();
          Y.applyUpdate(later, world.onDisk!);
          later.getText('content').insert(0, 'later ');
          world.onDisk = Y.encodeStateAsUpdate(later);
          later.destroy();
        }
        // On replay the page already exists and the create endpoint ignores the new state.
        return { ...page, path: 'page.md', status: 'draft', updatedAt: 'now', order: 0 };
      });
      world.accepts = false;
      const first = requestSync();
      await vi.advanceTimersByTimeAsync(40_000);
      await first;
      expect(listLocalPages()).toHaveLength(0);
      expect(world.discarded).toEqual([]);
      expect(isDocDirty(page.id)).toBe(true);
      world.accepts = true;
      const second = requestManualSync();
      await vi.advanceTimersByTimeAsync(40_000);
      await second;
      expect(world.server.getText('content').toString()).toContain(replay ? 'typed offline' : 'later ');
      expect(isDocDirty(page.id)).toBe(false);
      expect(world.cleared).toBe(1);
    });
  }
});

describe('flushDirtyDoc', () => {
  it('keeps the copy (and the page listed) when the server never took the offline edit', async () => {
    world.accepts = false;
    await flushOnce();
    expect(world.cleared).toBe(0);
    expect(world.destroyed).toBe(1);
    expect(isDocDirty('p1')).toBe(true);
  });

  it('retains a deletion-only edit when the account can now only view the page', async () => {
    const { api } = await import('../api');
    const local = new Y.Doc();
    Y.applyUpdate(local, Y.encodeStateAsUpdate(world.server));
    local.getText('content').delete(2, 1);
    world.onDisk = Y.encodeStateAsUpdate(local);
    local.destroy();
    world.accepts = false;
    vi.spyOn(api, 'getPage').mockResolvedValue({} as never);
    vi.spyOn(api, 'getMyPageRole').mockResolvedValue({ role: 'viewer' });
    await flushOnce();
    expect(world.cleared).toBe(0);
    expect(isDocDirty('p1')).toBe(true);
    expect(pausedDocs()).toHaveLength(1);
  });

  it('deletes the copy once the server state vector covers it', async () => {
    world.accepts = true;
    await flushOnce();
    expect(world.server.getText('content').toString()).toBe('# Page\ntyped offline\n');
    expect(world.cleared).toBe(1);
    expect(isDocDirty('p1')).toBe(false);
  });

  it('keeps the mark and the copy of a page the server answers 404 for, and pauses automatic retries', async () => {
    world.accepts = true;
    const fetchMock = vi.fn(async () => new Response(JSON.stringify({ error: 'Not found' }), { status: 404, headers: { 'content-type': 'application/json' } }));
    vi.stubGlobal('fetch', fetchMock);
    await flushOnce();
    // Never connected: nothing reached the server, no headless session was created or torn down.
    expect(world.server.getText('content').toString()).toBe('# Page\n');
    expect(world.destroyed).toBe(0);
    // A 404 may be a revoked grant that comes back: the edit is still pending and its copy is kept,
    // while the header badge drops the paused page so it does not stay stuck indefinitely.
    expect(isDocDirty('p1')).toBe(true);
    expect(pendingCount()).toBe(0);
    expect(world.cleared).toBe(0);
    expect(fetchMock).toHaveBeenCalledTimes(1);
    // The next automatic run does not probe the paused page again.
    await requestSync();
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it('flushes a paused page again on a manual sync once the server gives it back', async () => {
    world.accepts = true;
    vi.stubGlobal('fetch', vi.fn(async () => new Response(JSON.stringify({ error: 'Not found' }), { status: 404, headers: { 'content-type': 'application/json' } })));
    await flushOnce();
    expect(isDocDirty('p1')).toBe(true);
    vi.stubGlobal('fetch', vi.fn(async () => new Response(JSON.stringify({ id: 'p1', space: 'eng' }), { status: 200, headers: { 'content-type': 'application/json' } })));
    const run = requestManualSync();
    await vi.advanceTimersByTimeAsync(40_000);
    await run;
    expect(world.server.getText('content').toString()).toBe('# Page\ntyped offline\n');
    expect(isDocDirty('p1')).toBe(false);
  });

  it('keeps a paused page in view (pausedDocs) while pendingCount drops it, so the panel can offer Retry and Discard', async () => {
    world.accepts = true;
    vi.stubGlobal('fetch', vi.fn(async () => new Response(JSON.stringify({ error: 'Not found' }), { status: 404, headers: { 'content-type': 'application/json' } })));
    await flushOnce();
    expect(pendingCount()).toBe(0);
    expect(pausedDocs().map((d) => d.pageId)).toEqual(['p1']);
    // A stable reference between changes (useSyncExternalStore would loop otherwise).
    expect(pausedDocs()).toBe(pausedDocs());
  });

  it('retryPausedDoc probes the page again and flushes it once the server gives it back', async () => {
    world.accepts = true;
    vi.stubGlobal('fetch', vi.fn(async () => new Response(JSON.stringify({ error: 'Not found' }), { status: 404, headers: { 'content-type': 'application/json' } })));
    await flushOnce();
    vi.stubGlobal('fetch', vi.fn(async () => new Response(JSON.stringify({ id: 'p1', space: 'eng' }), { status: 200, headers: { 'content-type': 'application/json' } })));
    const run = retryPausedDoc('p1');
    await vi.advanceTimersByTimeAsync(40_000);
    await run;
    expect(world.server.getText('content').toString()).toBe('# Page\ntyped offline\n');
    expect(isDocDirty('p1')).toBe(false);
    expect(pausedDocs()).toEqual([]);
  });

  it('retryPausedDoc on a page that is still gone leaves the copy and the mark in place and shows it again', async () => {
    world.accepts = true;
    vi.stubGlobal('fetch', vi.fn(async () => new Response(JSON.stringify({ error: 'Not found' }), { status: 404, headers: { 'content-type': 'application/json' } })));
    await flushOnce();
    const run = retryPausedDoc('p1');
    await vi.advanceTimersByTimeAsync(40_000);
    await run;
    expect(isDocDirty('p1')).toBe(true);
    expect(pausedDocs().map((d) => d.pageId)).toEqual(['p1']);
    expect(world.discarded).toEqual([]);
  });

  it('discardPausedDoc is the only thing that drops the copy and the mark of a paused page', async () => {
    world.accepts = true;
    vi.stubGlobal('fetch', vi.fn(async () => new Response(JSON.stringify({ error: 'Not found' }), { status: 404, headers: { 'content-type': 'application/json' } })));
    await flushOnce();
    // Three more automatic runs and a reconnect later nothing was dropped silently.
    await requestSync();
    await requestSync();
    expect(isDocDirty('p1')).toBe(true);
    expect(world.discarded).toEqual([]);
    await discardPausedDoc('p1', pausedDocs()[0].since);
    expect(world.discarded).toEqual(['p1']);
    expect(isDocDirty('p1')).toBe(false);
    expect(pausedDocs()).toEqual([]);
    expect(pendingCount()).toBe(0);
  });

  const gone = () => new Response(JSON.stringify({ error: 'Not found' }), { status: 404, headers: { 'content-type': 'application/json' } });
  const found = () => new Response(JSON.stringify({ id: 'p1', space: 'eng' }), { status: 200, headers: { 'content-type': 'application/json' } });

  it('account switch: B neither sees nor discards the copy A left paused; after A signs back in, A syncs it', async () => {
    world.accepts = true;
    setSyncOwner('A');
    vi.stubGlobal('fetch', vi.fn(async () => gone()));
    await flushOnce();
    expect(pausedDocs().map((d) => d.pageId)).toEqual(['p1']);
    const aSince = pausedDocs()[0].since;

    setSyncOwner('B');
    expect(pausedDocs()).toEqual([]);
    expect(listDirtyDocs()).toEqual([]);
    expect(pendingCount()).toBe(0);
    await discardPausedDoc('p1', aSince);
    expect(world.discarded).toEqual([]);
    // B's own sync runs find nothing of A's, and B's session cannot clear the mark either.
    await requestSync();
    markDocClean('p1');
    expect(isDocDirty('p1')).toBe(false);

    setSyncOwner('A');
    expect(isDocDirty('p1')).toBe(true);
    expect(pendingCount()).toBe(1);
    vi.stubGlobal('fetch', vi.fn(async () => found()));
    const run = requestManualSync();
    await vi.advanceTimersByTimeAsync(40_000);
    await run;
    expect(world.server.getText('content').toString()).toBe('# Page\ntyped offline\n');
    expect(isDocDirty('p1')).toBe(false);
  });

  it('an entry from before owners existed is hidden and kept for a stranger, and adopted only by an editor of the page', async () => {
    world.accepts = true;
    const legacyStore = memoryStore<DirtyDoc>((doc) => doc.pageId);
    await legacyStore.put({ pageId: 'p1', kind: 'doc', space: 'eng', since: '2026-12-01T00:00:00.000Z' });
    resetDirtyDocsForTests(legacyStore, null);
    await dirtyDocsReady();
    setSyncOwner('B');
    expect(listDirtyDocs()).toEqual([]);
    vi.stubGlobal('fetch', vi.fn(async () => gone()));
    await requestSync();
    expect(listUnclaimedDirtyDocs().map((d) => d.pageId)).toEqual(['p1']);
    expect(listDirtyDocs()).toEqual([]);
    expect(world.discarded).toEqual([]);
    // A viewer can read the page but does not adopt the copy: it stays hidden and cannot be discarded.
    const byRole = (role: string) => async (url: unknown, init?: RequestInit) =>
      String(url).includes('/my-role') ? new Response(JSON.stringify({ role }), {
        status: 200, headers: { 'content-type': 'application/json', 'x-folio-offline-account': new Headers(init?.headers).get('x-folio-offline-account') ?? '' },
      }) : found();
    setSyncOwner('V');
    vi.stubGlobal('fetch', vi.fn(byRole('viewer')));
    await requestSync();
    expect(listDirtyDocs()).toEqual([]);
    await discardPausedDoc('p1', '2026-12-01T00:00:00.000Z');
    expect(world.discarded).toEqual([]);
    expect(listUnclaimedDirtyDocs().map((d) => d.pageId)).toEqual(['p1']);
    // An editor of the page adopts it and syncs it.
    setSyncOwner('A');
    vi.stubGlobal('fetch', vi.fn(byRole('editor')));
    const run = requestSync();
    await vi.advanceTimersByTimeAsync(40_000);
    await run;
    expect(world.server.getText('content').toString()).toBe('# Page\ntyped offline\n');
    expect(isDocDirty('p1')).toBe(false);
  });

  it('a pause belongs to its queue entry: a new offline edit after access came back is queued and auto-synced', async () => {
    world.accepts = true;
    vi.stubGlobal('fetch', vi.fn(async () => gone()));
    await flushOnce();
    expect(pendingCount()).toBe(0);
    // The open editor regained access, synced, and left the queue...
    markDocClean('p1');
    // ...and the next offline edit of the same page makes a NEW entry.
    await vi.advanceTimersByTimeAsync(5);
    markDocDirty('p1', 'doc', 'eng');
    expect(pausedDocs()).toEqual([]);
    expect(pendingCount()).toBe(1);
    vi.stubGlobal('fetch', vi.fn(async () => found()));
    const run = requestSync();
    await vi.advanceTimersByTimeAsync(40_000);
    await run;
    expect(world.server.getText('content').toString()).toBe('# Page\ntyped offline\n');
    expect(isDocDirty('p1')).toBe(false);
  });

  it('a page whose server connection takes no edits (role lowered to viewer) joins the "couldn\'t be synced" list instead of looping', async () => {
    world.accepts = false;
    await flushOnce();
    expect(isDocDirty('p1')).toBe(true);
    expect(pendingCount()).toBe(0);
    expect(pausedDocs().map((d) => d.pageId)).toEqual(['p1']);
    // Discard is the only way out, and it is explicit.
    await discardPausedDoc('p1', pausedDocs()[0].since);
    expect(world.discarded).toEqual(['p1']);
    expect(isDocDirty('p1')).toBe(false);
  });

  it('a stale Discard confirmation does nothing to a NEWER entry of the same page', async () => {
    world.accepts = true;
    vi.stubGlobal('fetch', vi.fn(async () => gone()));
    await flushOnce();
    const oldSince = pausedDocs()[0].since;
    // The queue cleared (the editor synced) and a new offline edit of the same page took its place.
    markDocClean('p1');
    await vi.advanceTimersByTimeAsync(5);
    markDocDirty('p1', 'doc', 'eng');
    const newSince = listDirtyDocs()[0].since;
    expect(newSince).not.toBe(oldSince);

    expect(await discardPausedDoc('p1', oldSince)).toBe(false);
    expect(world.discarded).toEqual([]);
    expect(listDirtyDocs().map((d) => d.since)).toEqual([newSince]);
    // Even the right entry is refused while it is not paused (the pause was lifted).
    expect(await discardPausedDoc('p1', newSince)).toBe(false);
    expect(world.discarded).toEqual([]);
    expect(isDocDirty('p1')).toBe(true);
  });

  describe('a page that stays open in the editor', () => {
    const answerBy = (page: () => Response, role: string | null) => async (url: unknown) =>
      String(url).includes('/my-role') ? new Response(JSON.stringify({ role }), { status: 200, headers: { 'content-type': 'application/json' } }) : page();

    async function openDirty(): Promise<void> {
      await dirtyDocsReady();
      markDocDirty('p1', 'doc', 'eng');
      registerOpenSession('p1');
    }

    it('shows as "couldn\'t be synced" at once when the server answers 404 (access revoked or deleted), without touching the copy', async () => {
      await openDirty();
      vi.stubGlobal('fetch', vi.fn(answerBy(gone, null)));
      expect(pendingCount()).toBe(1);
      await requestSync();
      expect(pendingCount()).toBe(0);
      expect(pausedDocs().map((d) => d.pageId)).toEqual(['p1']);
      expect(isDocDirty('p1')).toBe(true);
      expect(world.cleared).toBe(0);
      // Discard is refused while the editor holds the page.
      expect(await discardPausedDoc('p1', pausedDocs()[0].since)).toBe(false);
      expect(world.discarded).toEqual([]);
    });

    it('does the same for a role lowered to viewer, and "Sync now" asks the server again (back to pending once the role is back)', async () => {
      await openDirty();
      vi.stubGlobal('fetch', vi.fn(answerBy(found, 'viewer')));
      await requestSync();
      expect(pausedDocs().map((d) => d.pageId)).toEqual(['p1']);

      vi.stubGlobal('fetch', vi.fn(answerBy(found, 'editor')));
      await requestManualSync();
      expect(pausedDocs()).toEqual([]);
      expect(pendingCount()).toBe(1);
    });

    it('leaves an open page alone while the server accepts it', async () => {
      await openDirty();
      vi.stubGlobal('fetch', vi.fn(answerBy(found, 'editor')));
      await requestSync();
      expect(pausedDocs()).toEqual([]);
      expect(pendingCount()).toBe(1);
    });
  });
});
