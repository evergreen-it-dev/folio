/**
 * The small key-value stores offline mode keeps in the browser, behind one
 * interface with two implementations: IndexedDB where there is one, plain
 * memory where there is not (jsdom, a private window that refuses storage).
 * Memory means "this tab only" — offline work then survives everything
 * except closing the tab, which is still strictly better than refusing to
 * work at all.
 *
 * Not localStorage: a board's Yjs state alone can outgrow its ~5 MB, and its
 * API is synchronous. The Yjs documents themselves are NOT in here — they
 * live in their own per-page databases, written by y-indexeddb (see
 * ydocPersistence.ts); this database holds the bookkeeping around them.
 */
const DB_NAME = 'folio-offline';
const DB_VERSION = 2;

/** `pages`: pages created offline, not on the server yet. `dirty`: the same for entries kept by versions before owners (read for migration, and owner-less entries stay here); `dirty2`: server pages with local edits the server has not seen, keyed by owner + page. */
export type StoreName = 'pages' | 'dirty' | 'dirty2';

const KEY_PATH: Record<StoreName, string> = { pages: 'id', dirty: 'pageId', dirty2: 'key' };

export interface KeyValueStore<T> {
  getAll(): Promise<T[]>;
  put(value: T): Promise<void>;
  delete(key: string): Promise<void>;
  /** False once the store fell back to memory: a write then has NOT reached disk. Absent = always true. */
  isDurable?(): boolean;
}

let opening: Promise<IDBDatabase> | null = null;

/**
 * True while the database upgrade is waiting for another tab (an older version of the app) to let go of it. The open
 * is NOT given up on: it completes by itself the moment that tab closes or reloads, and every read made meanwhile
 * waits for it (so the queue is read after the upgrade, not skipped). The shell shows a gentle note if it takes long.
 */
let blocked = false;
const blockedListeners = new Set<() => void>();

function setBlocked(next: boolean): void {
  if (blocked === next) return;
  blocked = next;
  for (const listener of [...blockedListeners]) listener();
}

export function isOfflineStoreBlocked(): boolean {
  return blocked;
}

export function subscribeOfflineStoreBlocked(listener: () => void): () => void {
  blockedListeners.add(listener);
  return () => blockedListeners.delete(listener);
}

function openDb(): Promise<IDBDatabase> {
  opening ??= new Promise<IDBDatabase>((resolve, reject) => {
    const request = indexedDB.open(DB_NAME, DB_VERSION);
    request.onupgradeneeded = () => {
      const db = request.result;
      for (const name of Object.keys(KEY_PATH) as StoreName[]) {
        if (!db.objectStoreNames.contains(name)) db.createObjectStore(name, { keyPath: KEY_PATH[name] });
      }
    };
    request.onsuccess = () => {
      setBlocked(false);
      const db = request.result;
      // A future upgrade must never be held up by this tab: let go of the database, the next use reopens it.
      db.onversionchange = () => {
        db.close();
        if (opening) opening = null;
      };
      resolve(db);
    };
    request.onerror = () => reject(request.error ?? new Error('indexedDB open failed'));
    // Another tab still holds the old version open: keep waiting (success follows once it lets go).
    request.onblocked = () => setBlocked(true);
  }).catch((error) => {
    opening = null;
    throw error;
  });
  return opening;
}

function run<R>(name: StoreName, mode: IDBTransactionMode, work: (store: IDBObjectStore) => IDBRequest<R>, retried = false): Promise<R> {
  return openDb()
    .then(
      (db) =>
        new Promise<R>((resolve, reject) => {
          const tx = db.transaction(name, mode);
          const request = work(tx.objectStore(name));
          tx.oncomplete = () => resolve(request.result);
          tx.onerror = () => reject(tx.error ?? request.error ?? new Error('indexedDB transaction failed'));
          tx.onabort = () => reject(tx.error ?? new Error('indexedDB transaction aborted'));
        }),
    )
    .catch((error: unknown) => {
      // The connection was closed under us by an upgrade in another tab (onversionchange): reopen once.
      if (!retried && error instanceof Error && error.name === 'InvalidStateError') {
        opening = null;
        return run(name, mode, work, true);
      }
      throw error;
    });
}

export function memoryStore<T>(keyOf: (value: T) => string): KeyValueStore<T> {
  const items = new Map<string, T>();
  return {
    getAll: async () => [...items.values()],
    put: async (value) => void items.set(keyOf(value), value),
    delete: async (key) => void items.delete(key),
  };
}

export function hasIndexedDb(): boolean {
  return typeof indexedDB !== 'undefined' && indexedDB !== null;
}

/**
 * IndexedDB when it works, memory when it does not — decided per call, so a
 * store that failed once (quota, a browser that revokes storage mid-session)
 * keeps answering from memory instead of rejecting every write after it.
 */
export function openStore<T>(name: StoreName, keyOf: (value: T) => string): KeyValueStore<T> {
  const memory = memoryStore<T>(keyOf);
  if (!hasIndexedDb()) return memory;
  let broken = false;
  const guard = async <R>(idb: () => Promise<R>, fallback: () => Promise<R>): Promise<R> => {
    if (broken) return fallback();
    try {
      return await idb();
    } catch (error) {
      broken = true;
      // eslint-disable-next-line no-console
      console.warn(`[offline] IndexedDB store "${name}" unavailable, keeping this tab's data in memory:`, error);
      return fallback();
    }
  };
  return {
    isDurable: () => !broken,
    getAll: () => guard(() => run<T[]>(name, 'readonly', (store) => store.getAll() as IDBRequest<T[]>), memory.getAll),
    put: async (value) => {
      // Memory always gets the write too: it is what a later fallback reads.
      await memory.put(value);
      await guard(() => run(name, 'readwrite', (store) => store.put(value)).then(() => undefined), async () => undefined);
    },
    delete: async (key) => {
      await memory.delete(key);
      await guard(() => run(name, 'readwrite', (store) => store.delete(key)).then(() => undefined), async () => undefined);
    },
  };
}
