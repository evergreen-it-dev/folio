/**
 * A page's Y.Doc on disk, through y-indexeddb — one IndexedDB database per
 * page, holding the document's full Yjs state.
 *
 * What is kept, and for how long (deliberately NOT "everything, forever"):
 *  - a page created offline: from creation until it exists on the server
 *    and an open session has synced with it;
 *  - a server page: while a session is open, and after it closes ONLY if it
 *    closed with edits the server had not confirmed.
 * A copy that outlives its sync is a liability, not a cache: the day the
 * server's copy of that page gets a new CRDT history, a stale local one
 * merges into it as a second, unrelated document and the page doubles.
 * `clear()` after a confirmed sync keeps that window as small as it can be.
 *
 * No IndexedDB (jsdom, a locked-down private window): every function here
 * degrades to a no-op and `whenLoaded` resolves at once — the editor works
 * exactly as it did before offline mode existed.
 */
import { IndexeddbPersistence, clearDocument } from 'y-indexeddb';
import { ulid } from 'ulidx';
import * as Y from 'yjs';
import { hasIndexedDb } from './db';
import { reserveLegacy, clearVerifiedUpdates } from './retireLegacy';
import type { LocalPage } from './localPages';

/**
 * The user the local copies are kept for. A browser profile can host several accounts and each keeps its own draft of
 * a page, so the IndexedDB name carries the owner. Without one (before sign-in is known, tests) the old, owner-less
 * name is used.
 */
let persistenceOwner: string | undefined;

export function setPersistenceOwner(userId: string | null): void {
  persistenceOwner = userId ?? undefined;
}

/** The account local copies are being kept for right now; undefined when none is known (then nothing may be kept on disk). */
export function getPersistenceOwner(): string | undefined {
  return persistenceOwner;
}

/** `owner` undefined: the current one; null: the old, owner-less name. */
export function yPersistName(pageId: string, owner?: string | null): string {
  const who = owner === undefined ? persistenceOwner : (owner ?? undefined);
  return who === undefined ? `folio-y-${pageId}` : `folio-y-${who}:${pageId}`;
}

/** Set while everything in the copy of a page is known to be on the server. Without it the copy is never deleted unseen. */
const cleanKey = (pageId: string, owner: string): string => `folio:clean:${owner}:${pageId}`;
/**
 * One key for each unconfirmed edit, with the session (`tabId`) that made it. A key is never written twice: whoever has
 * read one, waited and then removes it cannot hit a later edit. localStorage has nothing to compare and remove at once.
 */
const dirtyPrefix = (pageId: string, owner: string): string => `folio:dirty-tabs:${owner}:${pageId}:`;

/** None when localStorage is switched off. No copy is noted or taken as clean then either. */
function dirtyNotes(pageId: string, owner: string, tabId?: string): string[] {
  const prefix = dirtyPrefix(pageId, owner) + (tabId === undefined ? '' : `${tabId}:`);
  try {
    return Object.keys(localStorage).filter((key) => key.startsWith(prefix));
  } catch {
    return [];
  }
}

function settle(notes: string[]): void {
  for (const key of notes) localStorage.removeItem(key);
}

/** localStorage, because a tab can be closed right after the keystroke. `false`: not noted, the caller has to queue the page. */
export function noteEdit(pageId: string, owner: string | undefined, tabId: string): boolean {
  if (owner === undefined) return true;
  try {
    localStorage.removeItem(cleanKey(pageId, owner)); // first: this works without free space
    const earlier = dirtyNotes(pageId, owner, tabId);
    localStorage.setItem(`${dirtyPrefix(pageId, owner)}${tabId}:${ulid()}`, '1');
    settle(earlier); // the new note stands for them
    return true;
  } catch {
    return false;
  }
}

/** The server has the edits behind `settled`. Any other edit still keeps the copy. */
function noteClean(pageId: string, owner: string, settled: string[]): void {
  try {
    settle(settled);
    if (dirtyNotes(pageId, owner).length === 0) localStorage.setItem(cleanKey(pageId, owner), '1');
  } catch {
    // Not noted as clean: the copy stays.
  }
}

export function noteConfirmed(pageId: string, owner: string | undefined, tabId: string): void {
  if (owner !== undefined) noteClean(pageId, owner, dirtyNotes(pageId, owner, tabId));
}

const openLock = (pageId: string, owner: string): string => `folio-y-open:${owner}:${pageId}`;

/** Browsers offer locks only over https and on localhost. */
const locks = (): LockManager | undefined => (typeof navigator === 'undefined' ? undefined : navigator.locks);

/** Says to every tab that the copy is in use, until `release` or until the browser finds this tab gone. No `held`: no locks. */
function holdOpen(name: string): { held?: Promise<void>; release: () => void } {
  const manager = locks();
  if (!manager) return { release: () => undefined };
  let release!: () => void;
  const closed = new Promise<void>((resolve) => (release = resolve));
  const held = new Promise<void>((resolve) => {
    manager.request(name, { mode: 'shared' }, () => (resolve(), closed)).catch(() => resolve());
  });
  return { held, release };
}

/**
 * Deletes the copies other accounts left in this browser by closing a tab with the page open: no cleanup runs then.
 * Only copies noted as clean go. `waiting` holds the `owner:pageId` keys of unsynced pages, which stay in any case.
 * Without locks nothing goes: nobody can tell then whether a tab is still writing to the copy.
 */
export async function dropLeftoverCopies(account: string | null, waiting: () => Promise<Set<string> | null>): Promise<void> {
  const manager = locks();
  if (!hasIndexedDb() || !indexedDB.databases || !manager) return;
  const names = (await indexedDB.databases()).map((db) => db.name ?? '');
  // Read after the names: whatever was queued before a copy was listed is then known.
  const keep = await waiting();
  if (!keep) return;
  for (const name of names) {
    const [, owner, pageId] = /^folio-y-([^:]+):(.+)$/.exec(name) ?? [];
    if (!owner || !pageId || owner === account || keep.has(`${owner}:${pageId}`)) continue;
    await manager.request(openLock(pageId, owner), { ifAvailable: true }, async (lock) => {
      if (!lock) return; // a tab still has the page open and may be writing to the copy: it goes the next time
      if (localStorage.getItem(cleanKey(pageId, owner)) !== '1' || dirtyNotes(pageId, owner).length > 0) return;
      await clearPersistedState(pageId, owner);
    });
  }
}

/** How long opening one IndexedDB database may take before the caller gives up on it (a blocked or stuck open never resolves). */
export const OPEN_TIMEOUT_MS = 5_000;

/** Opens `name` into `doc`, bounded. `null` when it did not open in time or failed; the half-open instance is dropped. */
async function openBounded(name: string, doc: Y.Doc): Promise<IndexeddbPersistence | null> {
  let persistence: IndexeddbPersistence;
  try {
    persistence = new IndexeddbPersistence(name, doc);
  } catch {
    return null;
  }
  let timer: ReturnType<typeof setTimeout> | undefined;
  const opened = await Promise.race([
    persistence.whenSynced.then(
      () => true,
      () => false,
    ),
    new Promise<boolean>((resolve) => {
      timer = setTimeout(() => resolve(false), OPEN_TIMEOUT_MS);
    }),
  ]);
  clearTimeout(timer);
  if (!opened) {
    void persistence.destroy().catch(() => undefined);
    return null;
  }
  return persistence;
}

const isEmptyDoc = (doc: Y.Doc): boolean => Y.encodeStateVector(doc).length <= 1 && doc.share.size === 0;

const hex = (bytes: Uint8Array): string => Array.from(bytes, (b) => b.toString(16).padStart(2, '0')).join('');

/** A failed move can mean that the database belongs to another account.
 * Check the source reservation before falling back to it or discarding it.
 * A private scratch doc keeps an unverified update out of the editor.
 */
export async function canUseLegacySource(pageId: string, owner: string): Promise<boolean> {
  if (!hasIndexedDb()) return true; // no on-disk source to open or delete
  const scratch = new Y.Doc();
  const source = await openBounded(yPersistName(pageId, null), scratch);
  try {
    return !!source && await reserveLegacy(source.db, owner, OPEN_TIMEOUT_MS);
  } catch {
    return false;
  } finally {
    await source?.destroy().catch(() => undefined);
    scratch.destroy();
  }
}

/** What the old, owner-less database of a page holds, or null when it is empty, missing, or could not be read. */
export async function peekLegacyCopy(pageId: string): Promise<Uint8Array | null> {
  if (!hasIndexedDb()) return null;
  const doc = new Y.Doc();
  const persistence = await openBounded(yPersistName(pageId, null), doc);
  if (!persistence) {
    doc.destroy();
    return null;
  }
  try {
    return isEmptyDoc(doc) ? null : Y.encodeStateAsUpdate(doc);
  } finally {
    await persistence.destroy().catch(() => undefined);
    doc.destroy();
  }
}

/**
 * Moves a copy kept under the old, owner-less name to the owner's name (merging into one already there) and deletes
 * the old one. The caller has established that `owner` owns the old copy: its own queue entry or local page record.
 *
 * Resolves `true` only when the copy is safely under the owner's name (or there was nothing to move): the old copy is
 * deleted ONLY after the new database has been reopened and found to hold everything the old one did. Any failure (a
 * quota error that dropped the write, a database that never opens, a crash between the steps) resolves `false` and
 * leaves the old copy exactly where it was, so the caller must not treat the page as migrated.
 */
export async function migrateLegacyCopy(pageId: string, owner: string): Promise<boolean> {
  if (!hasIndexedDb()) return true;
  // A concurrent edit can invalidate a verified copy. Retry once, then leave the queue pending.
  for (let attempt = 0; attempt < 2; attempt++) {
    const moved = await moveSnapshot(pageId, owner);
    if (moved !== 'changed') return moved;
  }
  return false;
}

async function moveSnapshot(pageId: string, owner: string): Promise<boolean | 'changed'> {
  const oldName = yPersistName(pageId, null);
  const newName = yPersistName(pageId, owner);
  const from = new Y.Doc();
  try {
    const fromPersistence = await openBounded(oldName, from);
    if (!fromPersistence) return false;
    const version = fromPersistence.db?.version;
    try {
      if (!(await reserveLegacy(fromPersistence.db, owner, OPEN_TIMEOUT_MS))) return false;
    } finally {
      await fromPersistence.destroy().catch(() => undefined);
    }
    if (!isEmptyDoc(from)) {
      const target = new Y.Doc();
      const toPersistence = await openBounded(newName, target);
      if (!toPersistence) {
        target.destroy();
        return false;
      }
      try {
        Y.applyUpdate(target, Y.encodeStateAsUpdate(from));
        // y-indexeddb writes from the doc's own 'update' event, asynchronously: one turn lets the write start before close.
        await new Promise((resolve) => setTimeout(resolve, 0));
      } finally {
        await toPersistence.destroy().catch(() => undefined);
        target.destroy();
      }
      // Verify from a FRESH open of the new name: it must now hold everything the old copy held.
      const check = new Y.Doc();
      const checkPersistence = await openBounded(newName, check);
      if (!checkPersistence) {
        check.destroy();
        return false;
      }
      try {
        const before = hex(Y.encodeStateAsUpdate(check));
        Y.applyUpdate(check, Y.encodeStateAsUpdate(from));
        if (hex(Y.encodeStateAsUpdate(check)) !== before) return false;
      } finally {
        await checkPersistence.destroy().catch(() => undefined);
        check.destroy();
      }
    }
    const snapshot = hex(Y.encodeStateAsUpdate(from));
    const result = await clearVerifiedUpdates(oldName, version, (updates) => {
      for (const update of updates) Y.applyUpdate(from, update);
      return hex(Y.encodeStateAsUpdate(from)) === snapshot;
    }, OPEN_TIMEOUT_MS);
    return result === 'changed' ? 'changed' : result === 'done';
  } catch (error) {
    // eslint-disable-next-line no-console
    console.warn(`[offline] could not move the local copy of page ${pageId} under its owner:`, error);
    return false;
  } finally {
    from.destroy();
  }
}

export interface YDocPersistence {
  /** Resolves after a load, a failure or the timeout. Check isLoaded before confirming or deleting data. */
  whenLoaded: Promise<void>;
  /** False until IndexedDB actually supplied its contents, including after a timeout. */
  isLoaded?(): boolean;
  /** Stop persisting. False if disk holds edits outside the acknowledged snapshot or cleanup failed. */
  clear(): Promise<void | boolean>;
  /** Stop persisting, keep the on-disk copy for next time. */
  destroy(): void;
  /** False when nothing is being kept (no IndexedDB, or this session gave up after failed reopens). Absent = true. */
  isActive?(): boolean;
}

const NOOP: YDocPersistence = {
  whenLoaded: Promise.resolve(),
  isLoaded: () => false,
  clear: async () => undefined,
  destroy: () => undefined,
  isActive: () => false,
};

/** How many times one session reopens its database after losing the connection, before it gives up on local storage. */
export const MAX_REOPENS = 5;

interface StoreUpdateInternals {
  _storeUpdate: (update: Uint8Array, origin: unknown) => void;
}

/** `owner` null: the old, owner-less database (a copy that could not be moved yet). */
export function persistYDoc(pageId: string, doc: Y.Doc, ownerArg?: string | null): YDocPersistence {
  // No known account (and no explicit old-name request): nothing is kept on disk. Writing under the old owner-less
  // name could load, and later wipe, somebody else's unclaimed copy.
  const owner = ownerArg === undefined ? persistenceOwner : ownerArg;
  if (owner === undefined) return NOOP;
  if (!hasIndexedDb()) return NOOP;
  let persistence: IndexeddbPersistence | undefined;
  let done = false;
  let reopens = 0;

  /**
   * y-indexeddb writes every update from inside the doc's own 'update' event,
   * and throws there when its connection is gone: another tab deleting this
   * page's database (its session closed after syncing — collabOffline.ts)
   * makes lib0 close every other connection to it, and Safari drops idle
   * connections on its own. An exception in that event escapes the
   * transaction that caused it — the editor's sync binding among them — and
   * was how typed text stopped reaching the document at all (06.10.2026,
   * editor/collab-sync.ts). So the write is guarded, and a lost connection is
   * replaced: a fresh IndexeddbPersistence stores the doc's whole current
   * state as soon as it opens, the update that failed included.
   */
  const guard = (instance: IndexeddbPersistence): void => {
    const internals = instance as unknown as StoreUpdateInternals;
    const store = internals._storeUpdate;
    doc.off('update', store);
    const safeStore = (update: Uint8Array, origin: unknown) => {
      try {
        store(update, origin);
      } catch (error) {
        replace(instance, error);
      }
    };
    // y-indexeddb's destroy() unregisters whatever this property holds.
    internals._storeUpdate = safeStore;
    doc.on('update', safeStore);
  };

  const open = (): IndexeddbPersistence => {
    const instance = new IndexeddbPersistence(yPersistName(pageId, owner), doc);
    guard(instance);
    return instance;
  };

  const replace = (broken: IndexeddbPersistence, error: unknown): void => {
    if (broken !== persistence || done) return;
    // eslint-disable-next-line no-console
    console.warn(`[offline] lost the local copy's connection for page ${pageId}; reopening:`, error);
    void broken.destroy().catch(() => undefined);
    if (reopens >= MAX_REOPENS) {
      done = true;
      // Editing goes on (the server copy is unaffected), but nothing more is
      // kept in this browser for this page while the session lasts.
      // eslint-disable-next-line no-console
      console.error(`[offline] gave up keeping a local copy of page ${pageId} after ${MAX_REOPENS} reopen attempts; edits now rely on the server alone`);
      return;
    }
    reopens += 1;
    try {
      persistence = open();
    } catch (reopenError) {
      done = true;
      // eslint-disable-next-line no-console
      console.warn(`[offline] could not reopen local storage for page ${pageId}:`, reopenError);
    }
  };

  const { held, release } = holdOpen(openLock(pageId, owner ?? ''));
  // Not before the lock: what is written while another tab deletes the copy goes with it. An edit typed until then is
  // not lost, because y-indexeddb stores the whole doc when it opens.
  const start = (): Promise<unknown> | undefined => (done ? undefined : (persistence = open()).whenSynced);
  let opened: Promise<unknown>;
  try {
    opened = held ? held.then(start) : Promise.resolve(start());
  } catch (error) {
    // eslint-disable-next-line no-console
    console.warn(`[offline] could not open local storage for page ${pageId}:`, error);
    return NOOP;
  }
  // Bounded: a database that is blocked or stuck never reports synced, and nobody waiting on it may hang for good.
  let didLoad = false;
  const loaded = opened.then(
    () => { didLoad = true; },
    (error) => {
      // eslint-disable-next-line no-console
      console.warn(`[offline] could not read the local copy of page ${pageId}:`, error);
    },
  );
  const whenLoaded = new Promise<void>((resolve) => {
    const timer = setTimeout(() => {
      // eslint-disable-next-line no-console
      console.warn(`[offline] the local copy of page ${pageId} did not open within ${OPEN_TIMEOUT_MS} ms; going on without it`);
      resolve();
    }, OPEN_TIMEOUT_MS);
    void loaded.then(() => {
      clearTimeout(timer);
      resolve();
    });
  });
  return {
    whenLoaded,
    isLoaded: () => didLoad,
    isActive: () => !done && didLoad,
    clear: async () => {
      if (done || !persistence) {
        done = true;
        release();
        return false;
      }
      done = true;
      // Freeze the acknowledged history before the first await. Replaying all stored updates
      // detects both inserts and deletions by another tab (vectors alone miss deletions).
      const version = persistence.db?.version;
      const snapshot = new Y.Doc();
      try {
        Y.applyUpdate(snapshot, Y.encodeStateAsUpdate(doc));
        await persistence.destroy();
        if (!didLoad || owner === null) return false;
        const before = hex(Y.encodeStateAsUpdate(snapshot));
        const noted = dirtyNotes(pageId, owner);
        const result = await clearVerifiedUpdates(yPersistName(pageId, owner), version, (updates) => {
          for (const update of updates) Y.applyUpdate(snapshot, update);
          return hex(Y.encodeStateAsUpdate(snapshot)) === before;
        }, OPEN_TIMEOUT_MS);
        // Nothing unconfirmed was on disk, so notes from before (of tabs that were killed) are settled.
        if (result === 'done') noteClean(pageId, owner, noted);
        return result === 'done';
      } catch (error) {
        // eslint-disable-next-line no-console
        console.warn(`[offline] could not clear the confirmed copy of page ${pageId}:`, error);
        return false;
      } finally {
        snapshot.destroy();
        release();
      }
    },
    destroy: () => {
      release();
      if (done) return;
      done = true;
      void persistence?.destroy();
    },
  };
}

/**
 * The on-disk Yjs state of a page nobody has open, as one merged update —
 * what the sync engine sends as `ydocState`. `null` when there is nothing
 * stored (or nowhere to store it).
 */
export async function readPersistedState(pageId: string, ownerArg?: string | null): Promise<Uint8Array | null> {
  const owner = ownerArg === undefined ? persistenceOwner : ownerArg;
  if (!hasIndexedDb() || owner === undefined) return null;
  const doc = new Y.Doc();
  const persistence = persistYDoc(pageId, doc, owner);
  try {
    await persistence.whenLoaded;
    if (!persistence.isLoaded?.()) throw new Error('Offline draft could not be read yet');
    const state = Y.encodeStateAsUpdate(doc);
    // An empty document still encodes to a couple of bytes; "nothing stored"
    // is a doc with no structs and no deletions at all.
    const empty = Y.encodeStateVector(doc).length <= 1 && doc.share.size === 0;
    return empty ? null : state;
  } finally {
    persistence.destroy();
    doc.destroy();
  }
}

export async function clearPersistedState(pageId: string, ownerArg?: string | null): Promise<void> {
  const owner = ownerArg === undefined ? persistenceOwner : ownerArg;
  if (!hasIndexedDb() || owner === undefined) return;
  try {
    const noted = owner === null ? [] : dirtyNotes(pageId, owner);
    await clearDocument(yPersistName(pageId, owner));
    if (owner !== null) {
      localStorage.removeItem(cleanKey(pageId, owner));
      settle(noted);
    }
  } catch (error) {
    // eslint-disable-next-line no-console
    console.warn(`[offline] could not delete the local copy of page ${pageId}:`, error);
  }
}

/** The very first state of a page made offline: a document opens with its title as the H1, a board opens blank. */
export function initialLocalState(page: Pick<LocalPage, 'kind' | 'title'>): Uint8Array {
  const doc = new Y.Doc();
  if (page.kind === 'doc') doc.getText('content').insert(0, `# ${page.title}\n\n`);
  const state = Y.encodeStateAsUpdate(doc);
  doc.destroy();
  return state;
}

/**
 * Writes `initialLocalState` to disk at CREATION time, so the page's CRDT
 * history starts exactly once — every session that opens it afterwards
 * loads this and continues it, never seeds a second one of its own.
 */
export async function seedLocalPage(page: Pick<LocalPage, 'id' | 'kind' | 'title' | 'owner'>): Promise<void> {
  if (!hasIndexedDb()) return;
  const doc = new Y.Doc();
  const persistence = persistYDoc(page.id, doc, page.owner);
  try {
    await persistence.whenLoaded;
    if (persistence.isLoaded?.() && page.kind === 'doc' && doc.getText('content').length === 0) {
      Y.applyUpdate(doc, initialLocalState(page));
      // y-indexeddb writes on the doc's own 'update' event, asynchronously;
      // one turn of the event loop is what lets that write start before the
      // persistence is torn down below.
      await new Promise((resolve) => setTimeout(resolve, 0));
    }
  } finally {
    persistence.destroy();
    doc.destroy();
  }
}

/** Base64 for `CreatePageBody.ydocState` — chunked, because `String.fromCharCode(...bytes)` overflows the stack on a large board. */
export function encodeYState(bytes: Uint8Array): string {
  let binary = '';
  const CHUNK = 0x8000;
  for (let i = 0; i < bytes.length; i += CHUNK) {
    binary += String.fromCharCode(...bytes.subarray(i, i + CHUNK));
  }
  return btoa(binary);
}
