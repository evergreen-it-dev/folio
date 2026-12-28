// @vitest-environment jsdom
/**
 * The local copy of a page that was open when the tab was closed. No effect cleanup runs then, so the session never
 * gets to delete its copy (collabOffline.ts, dispose). It goes when the account it belongs to is no longer signed in,
 * unless it may hold an edit the server does not have.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { cleanup, renderHook } from '@testing-library/react';
import * as Y from 'yjs';
import type { UseQueryResult } from '@tanstack/react-query';
import type { WebsocketProvider } from 'y-websocket';
import type { AuthState } from '@shared/contracts';
import type { ServerAck } from '../collabAck';

const fake = await vi.hoisted(() => import('./fakeYIndexedDb'));
/** The stores of folio-offline: they outlive a page load, like the copies. */
const disk = vi.hoisted(() => ({ stores: new Map<string, Map<string, unknown>>(), broken: '', slow: null as Promise<void> | null, meanwhile: null as (() => void) | null, beforeDelete: null as (() => void) | null }));
vi.mock('y-indexeddb', () => ({
  IndexeddbPersistence: fake.FakeIndexeddbPersistence,
  clearDocument: async (name: string) => {
    disk.beforeDelete?.();
    await fake.clearDocument(name);
    disk.meanwhile?.();
  },
}));
vi.mock('./db', async (original) => ({
  ...(await original<typeof import('./db')>()),
  hasIndexedDb: () => true,
  openStore: (name: string, keyOf: (value: unknown) => string) => {
    const items = disk.stores.get(name) ?? new Map<string, unknown>();
    disk.stores.set(name, items);
    return {
      isDurable: () => disk.broken !== name,
      getAll: async () => {
        await disk.slow;
        return disk.broken === name ? [] : [...items.values()];
      },
      put: async (value: unknown) => void items.set(keyOf(value), value),
      delete: async (key: string) => void items.delete(key),
    };
  },
}));
vi.mock('./retireLegacy', () => ({
  reserveLegacy: async () => true,
  clearVerifiedUpdates: async (name: string, _version: number, matches: (updates: Uint8Array[]) => boolean) => {
    if (!matches(fake.databases.get(name) ?? [])) return 'changed';
    fake.databases.set(name, []);
    disk.meanwhile?.(); // the answer reaches the tab a moment later
    return 'done';
  },
}));
vi.mock('./savedDocuments', () => ({ setOfflineReaderAccount: async () => {}, clearOfflineReaderAccount: async () => {} }));
vi.mock('./readerAccess', () => ({ verifyOfflineDocuments: async () => {} }));

const TEXT = 'Severance budget 2027: 400';
/** What the server has of page P. */
const served = new Y.Doc();
served.getText('content').insert(0, TEXT);
/** Without the empty databases that looking for a copy of an older version leaves behind. */
const copies = () => [...fake.databases.keys()].filter((name) => fake.textInFakeDb(name));
const settle = () => new Promise((resolve) => setTimeout(resolve, 20));

/** Web Locks as far as they are used here. A holder keeps the lock until its promise settles or its tab is gone. */
const openTabs = new Map<string, Set<object>>();
/** Another tab is deleting the copy: it has the exclusive lock until this settles. */
let deleting: Promise<void> | null = null;
const lockManager = {
  async request(name: string, options: { mode?: string; ifAvailable?: boolean }, use: (lock: object | null) => unknown) {
    const holders = openTabs.get(name) ?? new Set();
    openTabs.set(name, holders);
    if (options.mode !== 'shared' && holders.size > 0) return use(null);
    if (options.mode === 'shared') await deleting;
    const lock = {};
    holders.add(lock);
    try {
      return await use(lock);
    } finally {
      holders.delete(lock);
    }
  },
};
const setLocks = (value: unknown) => Object.defineProperty(navigator, 'locks', { configurable: true, value });

const authOf = (user: string | null) =>
  ({ data: { user: user && { id: user } }, dataUpdatedAt: 1, isFetchedAfterMount: true, isSuccess: true, refetch: vi.fn() }) as unknown as UseQueryResult<AuthState>;

/** Folio is opened again in this browser with `user` signed in, or nobody. The other tabs are closed, unless `beside`. */
async function openFolio(user: string | null, { beside = false } = {}) {
  cleanup();
  if (!beside) openTabs.clear();
  vi.resetModules();
  const { useOfflineReaderSession } = await import('./useOfflineReaderSession');
  const { rerender } = renderHook(({ auth }) => useOfflineReaderSession(auth), { initialProps: { auth: authOf(user) } });
  await settle();
  return { nowSignedIn: (next: string | null) => rerender({ auth: authOf(next) }) };
}

type Tab = Awaited<ReturnType<typeof annOpens>>;

/** Ann opens page P in a tab. Tabs that are not closed yet share the browser. */
async function annOpens() {
  const { setSyncOwner } = await import('./syncEngine');
  const { attachOfflineSession } = await import('../collabOffline');
  setSyncOwner('ann');
  const doc = new Y.Doc();
  const listeners = new Set<() => void>();
  const state = { confirmed: true };
  const provider = { wsconnected: true, synced: true, on: (_: string, l: () => void) => listeners.add(l), off: (_: string, l: () => void) => listeners.delete(l), connect() {} };
  const ack = { isConfirmed: () => state.confirmed, subscribe: (l: () => void) => (listeners.add(l), () => listeners.delete(l)), dispose() {} } as unknown as ServerAck;
  const session = attachOfflineSession({ pageId: 'P', kind: 'doc', doc, provider: provider as unknown as WebsocketProvider, ack, getSpace: () => 'hr', owner: 'ann' });
  await session.ready;
  const receive = (update: Uint8Array) => Y.applyUpdate(doc, update, provider);
  receive(Y.encodeStateAsUpdate(served));
  const confirm = () => {
    state.confirmed = true;
    for (const listener of listeners) listener();
  };
  return {
    /** The first exchange with the server is done, or it has confirmed what was typed. */
    confirm,
    type: () => {
      state.confirmed = false;
      doc.getText('content').insert(0, 'typed ');
    },
    leave: () => session.dispose(),
    receive,
    state: () => Y.encodeStateAsUpdate(doc),
  };
}

/** Ann opens page P, does something, and closes the tab with it open: nothing is cleaned up. */
async function annCloses(act: (tab: Tab) => void = () => {}) {
  vi.resetModules();
  const tab = await annOpens();
  tab.confirm();
  act(tab);
  await settle();
  expect(fake.textInFakeDb('folio-y-ann:P')).toContain(TEXT);
}

/** localStorage has no room left. Removing still works. */
function fillStorage() {
  return vi.spyOn(Storage.prototype, 'setItem').mockImplementation(() => {
    throw new DOMException('full', 'QuotaExceededError');
  });
}

beforeEach(() => {
  fake.resetFakeYIndexedDb();
  disk.stores.clear();
  disk.broken = '';
  disk.slow = null;
  disk.meanwhile = null;
  disk.beforeDelete = null;
  openTabs.clear();
  deleting = null;
  localStorage.clear();
  vi.stubGlobal('fetch', vi.fn(async () => new Response('{}', { status: 503 })));
  setLocks(lockManager);
  vi.stubGlobal('indexedDB', { databases: async () => [...fake.databases.keys()].map((name) => ({ name, version: 1 })) });
});
afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

describe('a copy left by a closed tab', () => {
  it.each([null, 'bob'])('of a page that was only read is deleted when %s is signed in', async (next) => {
    await annCloses();
    await openFolio('ann');
    expect(copies()).toEqual(['folio-y-ann:P']); // her own, still signed in
    await openFolio(next);
    expect(copies()).toEqual([]);
    expect(Object.keys(localStorage).filter((key) => key.includes(':ann:'))).toEqual([]);
  });

  it('is deleted when the server has confirmed what was typed', async () => {
    await annCloses((tab) => {
      tab.type();
      tab.confirm();
    });
    await openFolio(null);
    expect(copies()).toEqual([]);
  });

  it('stays when the server never confirmed what was typed, also on a connection that looked alive', async () => {
    await annCloses((tab) => tab.type());
    expect([...(disk.stores.get('dirty2') ?? [])]).toEqual([]); // the queue does not know of it
    await openFolio(null);
    await openFolio('bob');
    expect(copies()).toEqual(['folio-y-ann:P']);
  });

  it('stays when an earlier version of Folio left it: nothing says what it holds', async () => {
    fake.seedFakeDb('folio-y-ann:P', 'typed before the update');
    await openFolio(null);
    await openFolio('bob');
    expect(copies()).toEqual(['folio-y-ann:P']);
  });

  it('stays when there was no room to note the edit', async () => {
    await annCloses((tab) => {
      const full = fillStorage();
      tab.type();
      full.mockRestore();
    });
    expect([...(disk.stores.get('dirty2')?.keys() ?? [])]).toEqual(['ann:P']); // the queue has it instead
    await openFolio(null);
    expect(copies()).toEqual(['folio-y-ann:P']);
  });

  it('stays when there is no room to note that it is clean', async () => {
    fillStorage();
    await annCloses();
    await openFolio(null);
    expect(copies()).toEqual(['folio-y-ann:P']);
  });

  it('stays while one of two tabs has an edit the server never confirmed, whatever the other one confirms', async () => {
    vi.resetModules();
    const [live, dead] = [await annOpens(), await annOpens()];
    live.confirm();
    dead.confirm();
    const clean = () => localStorage.getItem('folio:clean:ann:P');
    expect(clean()).toBe('1');
    dead.type();
    expect(clean()).toBeNull();
    live.type();
    live.confirm();
    expect(clean()).toBeNull();
    await openFolio(null);
    expect(copies()).toEqual(['folio-y-ann:P']);
    dead.confirm();
    await openFolio(null);
    expect(copies()).toEqual([]);
  });

  it('stays when one of two tabs is left while the other has such an edit', async () => {
    vi.resetModules();
    const [live, dead] = [await annOpens(), await annOpens()];
    live.confirm();
    dead.type();
    live.leave(); // finds the edit on the disk and does not delete the copy
    await settle();
    disk.stores.clear(); // the queue entry that leaves is another protection
    await openFolio(null);
    expect(copies()).toEqual(['folio-y-ann:P']);
  });

  it('stays when a tab types again while another one empties the copy', async () => {
    vi.resetModules();
    const [typing, leaving] = [await annOpens(), await annOpens()];
    leaving.confirm();
    typing.type();
    leaving.receive(typing.state()); // the server had that edit and passed it on, so the copy holds nothing unknown
    disk.meanwhile = () => {
      disk.meanwhile = null;
      typing.type();
      fake.databases.set('folio-y-ann:P', [typing.state()]); // its connection was closed: it stores everything again
    };
    leaving.leave();
    await settle();
    expect(disk.meanwhile).toBeNull();
    expect(localStorage.getItem('folio:clean:ann:P')).toBeNull();
    await openFolio(null);
    expect(copies()).toEqual(['folio-y-ann:P']);
  });

  it('stays when a tab types at the moment another one removes the note of its last edit', async () => {
    vi.resetModules();
    const [typing, leaving] = [await annOpens(), await annOpens()];
    leaving.confirm();
    typing.type();
    leaving.receive(typing.state());
    const removeItem = Storage.prototype.removeItem;
    let typed = false;
    vi.spyOn(Storage.prototype, 'removeItem').mockImplementation(function (this: Storage, key) {
      if (!typed && key.startsWith('folio:dirty-tabs:')) {
        typed = true; // the other tab has looked at the note already
        typing.type();
        fake.databases.set('folio-y-ann:P', [typing.state()]);
      }
      removeItem.call(this, key);
    });
    leaving.leave();
    await settle();
    expect(typed).toBe(true);
    await openFolio(null);
    expect(fake.textInFakeDb('folio-y-ann:P')).toBe(`typed typed ${TEXT}`);
  });

  it('leaves one note for each tab, however much was typed', async () => {
    await annCloses((tab) => {
      tab.type();
      tab.type();
      tab.type();
    });
    expect(Object.keys(localStorage).filter((key) => key.startsWith('folio:dirty-tabs:'))).toHaveLength(1);
  });

  it('keeps the bytes of an edit typed in a tab that is still open', async () => {
    vi.resetModules();
    const tab = await annOpens();
    tab.confirm();
    let typed = false;
    const type = () => {
      if (!typed) tab.type();
      typed = true;
    };
    disk.beforeDelete = type; // after every look at the notes, just before the database goes
    await openFolio('bob', { beside: true });
    type();
    await openFolio('bob'); // the tab was killed without another keystroke
    expect(fake.textInFakeDb('folio-y-ann:P')).toBe(`typed ${TEXT}`);
  });

  it('goes once the tab that had the page open is closed', async () => {
    vi.resetModules();
    (await annOpens()).confirm();
    await openFolio('bob', { beside: true });
    expect(copies()).toEqual(['folio-y-ann:P']);
    await openFolio('bob');
    expect(copies()).toEqual([]);
  });

  it('is not held any more by a tab that left the page', async () => {
    vi.resetModules();
    const [one, two] = [await annOpens(), await annOpens()];
    const holders = () => [...openTabs.values()].reduce((sum, set) => sum + set.size, 0);
    expect(holders()).toBe(2);
    one.type();
    one.leave(); // keeps the copy
    await settle();
    expect(holders()).toBe(1);
    two.confirm();
    two.leave(); // empties it if it can
    await settle();
    expect(holders()).toBe(0);
  });

  it('stays without locks, which browsers offer only over https: a tab may still be writing to it', async () => {
    setLocks(undefined);
    await annCloses();
    await openFolio(null);
    expect(copies()).toEqual(['folio-y-ann:P']);
  });

  it('gets nothing while another tab deletes it, and then the edit that was typed meanwhile', async () => {
    vi.resetModules();
    let deleted!: () => void;
    deleting = new Promise((resolve) => (deleted = resolve));
    const tab = await annOpens(); // the editor opens without its copy after a moment
    tab.type();
    await settle();
    expect(fake.databases.has('folio-y-ann:P')).toBe(false);
    deleted();
    await settle();
    expect(fake.textInFakeDb('folio-y-ann:P')).toBe(`typed ${TEXT}`);
  });

  it('is never opened by a page that was left before its turn came', async () => {
    vi.resetModules();
    let deleted!: () => void;
    deleting = new Promise((resolve) => (deleted = resolve));
    const tab = await annOpens();
    tab.leave();
    deleted();
    await settle();
    expect(fake.databases.has('folio-y-ann:P')).toBe(false);
    expect([...openTabs.values()].every((holders) => holders.size === 0)).toBe(true);
  });

  it('stays noted when a tab that holds no lock types while its copy is deleted', async () => {
    vi.resetModules();
    const tab = await annOpens();
    tab.confirm();
    disk.meanwhile = () => tab.type();
    await openFolio(null);
    expect(Object.keys(localStorage).filter((key) => key.startsWith('folio:dirty-tabs:ann:P:'))).toHaveLength(1);
    expect(localStorage.getItem('folio:clean:ann:P')).toBeNull();
  });

  it('is deleted again after an edit of a killed tab has reached the server', async () => {
    await annCloses((tab) => tab.type());
    vi.resetModules();
    const again = await annOpens();
    again.confirm();
    again.leave();
    await settle();
    await annCloses();
    await openFolio(null);
    expect(copies()).toEqual([]);
  });

  it('stays while its page is queued, was created offline, has no owner, or has an unconfirmed edit', async () => {
    for (const name of ['folio-y-ann:QUEUED', 'folio-y-ann:LOCAL', 'folio-y-OLD', 'folio-y-ann:READ']) fake.seedFakeDb(name, TEXT);
    fake.seedFakeDb('folio-y-ann:TYPED', TEXT);
    localStorage.setItem('folio:dirty-tabs:ann:TYPED:tab', '1');
    for (const id of ['QUEUED', 'LOCAL', 'READ', 'TYPED']) localStorage.setItem(`folio:clean:ann:${id}`, '1');
    disk.stores.set('dirty2', new Map([['ann:QUEUED', { pageId: 'QUEUED', kind: 'doc', space: 'hr', since: '', owner: 'ann' }]]));
    disk.stores.set('pages', new Map([['LOCAL', { id: 'LOCAL', owner: 'ann', state: 'pending', createdAt: '' }]]));
    await openFolio(null);
    expect(copies()).toEqual(['folio-y-ann:QUEUED', 'folio-y-ann:LOCAL', 'folio-y-OLD', 'folio-y-ann:TYPED']);
  });

  it.each(['dirty2', 'dirty', 'pages'])('stays when the store %s cannot be read', async (name) => {
    await annCloses();
    disk.broken = name;
    await openFolio(null);
    expect(copies()).toEqual(['folio-y-ann:P']);
  });
});

it('the document is loaded again only once the queue of unsynced pages is on disk', async () => {
  const reload = vi.fn();
  vi.stubGlobal('location', { ...window.location, reload });
  const { nowSignedIn } = await openFolio('ann');
  let written!: () => void;
  disk.slow = new Promise((resolve) => (written = resolve));
  nowSignedIn(null);
  await settle();
  expect(reload).not.toHaveBeenCalled();
  written();
  await settle();
  expect(reload).toHaveBeenCalled();
});

it('leaving a page that was only read deletes its copy also when localStorage is switched off', async () => {
  vi.resetModules();
  const off = () => {
    throw new DOMException('off', 'SecurityError');
  };
  vi.stubGlobal('localStorage', new Proxy({}, { get: off, ownKeys: off }));
  const tab = await annOpens();
  tab.confirm();
  tab.leave();
  await settle();
  expect(copies()).toEqual([]);
  expect([...(disk.stores.get('dirty2')?.keys() ?? [])]).toEqual([]);
});
