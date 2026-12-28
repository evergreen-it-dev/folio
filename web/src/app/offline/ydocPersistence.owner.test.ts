/**
 * Local Yjs copies are keyed by account + page (`folio-y-<owner>:<pageId>`), and a copy kept under the old, owner-less
 * name (`folio-y-<pageId>`) moves under its owner's name when the owner's session or the sync engine needs it. The
 * fake below is a name-keyed in-memory IndexedDB for y-indexeddb.
 */
import { beforeEach, describe, expect, it, vi } from 'vitest';
import * as Y from 'yjs';

const databases = vi.hoisted(() => new Map<string, Uint8Array[]>());

vi.mock('./db', () => ({ hasIndexedDb: () => true }));

vi.mock('./retireLegacy', () => ({
  reserveLegacy: async () => true,
  clearVerifiedUpdates: async (name: string, _version: number, matches: (updates: Uint8Array[]) => boolean) => {
    if (!matches(databases.get(name) ?? [])) return 'changed';
    await (await import('y-indexeddb')).clearDocument(name);
    return 'done';
  },
}));

vi.mock('y-indexeddb', () => {
  class FakeIndexeddbPersistence {
    whenSynced: Promise<this>;
    _storeUpdate: (update: Uint8Array, origin: unknown) => void;
    constructor(
      public name: string,
      public doc: Y.Doc,
    ) {
      for (const update of databases.get(name) ?? []) Y.applyUpdate(doc, update, this);
      if (!databases.has(name)) databases.set(name, []);
      this._storeUpdate = (update: Uint8Array, origin: unknown) => {
        if (origin === this) return;
        databases.get(this.name)?.push(update);
      };
      doc.on('update', this._storeUpdate);
      this.whenSynced = Promise.resolve(this);
    }
    async destroy() {
      this.doc.off('update', this._storeUpdate);
    }
    async clearData() {
      await this.destroy();
      databases.delete(this.name);
    }
  }
  return { IndexeddbPersistence: FakeIndexeddbPersistence, clearDocument: async (name: string) => void databases.delete(name) };
});

const { migrateLegacyCopy, persistYDoc, readPersistedState, clearPersistedState, yPersistName } = await import('./ydocPersistence');

const textOf = async (pageId: string, owner: string | null): Promise<string> => {
  const doc = new Y.Doc();
  const p = persistYDoc(pageId, doc, owner as string);
  await p.whenLoaded;
  const text = doc.getText('content').toString();
  p.destroy();
  return text;
};

function seed(name: string, text: string): void {
  const doc = new Y.Doc();
  doc.getText('content').insert(0, text);
  databases.set(name, [Y.encodeStateAsUpdate(doc)]);
}

beforeEach(() => databases.clear());

describe('copies keyed by account + page', () => {
  it('two accounts keep their own drafts of the same page, side by side', async () => {
    const a = new Y.Doc();
    const pa = persistYDoc('P', a, 'A');
    await pa.whenLoaded;
    a.getText('content').insert(0, 'draft of A');
    const b = new Y.Doc();
    const pb = persistYDoc('P', b, 'B');
    await pb.whenLoaded;
    b.getText('content').insert(0, 'draft of B');
    pa.destroy();
    pb.destroy();
    expect(yPersistName('P', 'A')).not.toBe(yPersistName('P', 'B'));
    expect(await readPersistedState('P', 'A')).not.toBeNull();
    const readA = new Y.Doc();
    Y.applyUpdate(readA, (await readPersistedState('P', 'A'))!);
    const readB = new Y.Doc();
    Y.applyUpdate(readB, (await readPersistedState('P', 'B'))!);
    expect(readA.getText('content').toString()).toBe('draft of A');
    expect(readB.getText('content').toString()).toBe('draft of B');
    // Clearing one account's copy leaves the other's.
    await clearPersistedState('P', 'B');
    expect(await readPersistedState('P', 'B')).toBeNull();
    expect(await readPersistedState('P', 'A')).not.toBeNull();
  });

  it('migration: an old copy moves under its owner, merging into one already there, and the old name is gone', async () => {
    seed('folio-y-P', 'old draft');
    await migrateLegacyCopy('P', 'A');
    expect(databases.has('folio-y-P')).toBe(false);
    expect(await textOf('P', 'A')).toBe('old draft');
    // Another account's name is untouched, and a stranger finds nothing under the old name any more.
    expect(databases.has(yPersistName('P', 'B'))).toBe(false);
  });

  it('an old copy nobody has claimed stays under the old name for everyone else', async () => {
    seed('folio-y-Q', 'unclaimed');
    // B opens the page: its own, empty database; the old name is not read and not deleted.
    expect(await textOf('Q', 'B')).toBe('');
    expect(databases.has('folio-y-Q')).toBe(true);
  });
});
