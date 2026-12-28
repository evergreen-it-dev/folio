/**
 * Test support: a name-keyed in-memory stand-in for y-indexeddb that can be told to fail the way a real one does:
 * a write that never reaches disk (quota), a database that never opens (a blocked upgrade), a delete that throws (a
 * crash between two steps). Used through `vi.mock('y-indexeddb', () => import('./fakeYIndexedDb').then(...))`.
 */
import * as Y from 'yjs';

export const databases = new Map<string, Uint8Array[]>();
export const faults = {
  /** Writes to these names are silently dropped (a quota error nobody sees). */
  dropWrites: new Set<string>(),
  /** These names never finish opening. */
  hangOpen: new Set<string>(),
  /** clearDocument throws for these names. */
  failClear: new Set<string>(),
};

export function resetFakeYIndexedDb(): void {
  databases.clear();
  faults.dropWrites.clear();
  faults.hangOpen.clear();
  faults.failClear.clear();
}

export function seedFakeDb(name: string, text: string): void {
  const doc = new Y.Doc();
  doc.getText('content').insert(0, text);
  databases.set(name, [Y.encodeStateAsUpdate(doc)]);
}

export function textInFakeDb(name: string): string | null {
  const updates = databases.get(name);
  if (!updates) return null;
  const doc = new Y.Doc();
  for (const update of updates) Y.applyUpdate(doc, update);
  return doc.getText('content').toString();
}

export class FakeIndexeddbPersistence {
  whenSynced: Promise<this>;
  _storeUpdate: (update: Uint8Array, origin: unknown) => void;
  constructor(
    public name: string,
    public doc: Y.Doc,
  ) {
    const stored = [...(databases.get(name) ?? [])];
    // The real one stores the whole doc when it opens, so what was typed before is kept.
    databases.set(name, doc.store.clients.size > 0 ? [...stored, Y.encodeStateAsUpdate(doc)] : stored);
    for (const update of stored) Y.applyUpdate(doc, update, this);
    this._storeUpdate = (update: Uint8Array, origin: unknown) => {
      if (origin === this || faults.dropWrites.has(this.name)) return;
      databases.get(this.name)?.push(update);
    };
    doc.on('update', this._storeUpdate);
    this.whenSynced = faults.hangOpen.has(name) ? new Promise<this>(() => undefined) : Promise.resolve(this);
  }
  async destroy() {
    this.doc.off('update', this._storeUpdate);
  }
  async clearData() {
    await this.destroy();
    databases.delete(this.name);
  }
}

export async function clearDocument(name: string): Promise<void> {
  if (faults.failClear.has(name)) throw new Error('simulated crash while deleting the old database');
  databases.delete(name);
}
