// Reserve a source before copying anything. The reservation survives clearing
// "updates" so a legacy tab reconnecting and writing again cannot turn the
// previous owner's draft into an orphan for another account.
export function reserveLegacy(db: IDBDatabase | null, owner: string, timeout: number): Promise<boolean> {
  if (!db) return Promise.resolve(false);
  return new Promise((resolve) => {
    const tx = db.transaction('custom', 'readwrite');
    const store = tx.objectStore('custom');
    const key = 'folio:migrationOwner';
    const request = store.get(key);
    const timer = setTimeout(() => resolve(false), timeout);
    request.onsuccess = () => {
      if (request.result === undefined) store.add(owner, key);
      else if (request.result !== owner) tx.abort();
    };
    tx.onabort = tx.oncomplete = (event) => {
      clearTimeout(timer);
      resolve(event.type === 'complete');
    };
  });
}

/**
 * y-indexeddb stores Yjs updates under auto-incrementing keys in "updates".
 * An upgrade waits for prior writes and excludes other connections until commit.
 * Leave the empty schema in place: deleting the database afterwards could erase
 * a newly opened writer. Unknown schemas and blocked upgrades fail closed.
 */
export function clearVerifiedUpdates(
  name: string,
  version: number | undefined,
  matches: (updates: Uint8Array[]) => boolean,
  timeout: number,
): Promise<'done' | 'changed' | 'failed'> {
  if (version === undefined) return Promise.resolve('failed');
  return new Promise((resolve) => {
    const request = indexedDB.open(name, version + 1);
    let expired = false;
    let result: 'done' | 'changed' | 'failed' = 'failed';
    const timer = setTimeout(() => {
      expired = true;
      resolve('failed');
    }, timeout);
    request.onupgradeneeded = () => {
      const tx = request.transaction!;
      if (expired || !tx.db.objectStoreNames.contains('updates')) return tx.abort();
      const store = tx.objectStore('updates');
      const read = store.getAll();
      read.onsuccess = () => {
        try {
          if (expired) return tx.abort();
          if (!matches(read.result)) {
            result = 'changed';
            return;
          }
          store.clear();
          result = 'done';
        } catch {
          tx.abort();
        }
      };
    };
    request.onerror = () => {
      clearTimeout(timer);
      resolve('failed');
    };
    request.onsuccess = () => {
      clearTimeout(timer);
      request.result.close();
      resolve(result);
    };
  });
}
