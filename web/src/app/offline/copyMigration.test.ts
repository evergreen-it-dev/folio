// @vitest-environment jsdom
/**
 * The failure paths of moving a local copy under its owner's name (copyMigration.ts, ydocPersistence.ts): a quota error
 * that drops the write, a database that never opens, a crash between writing the new copy and deleting the old one.
 * In every one the OLD copy must stay where it was, the caller must be told, and no queue entry may be dropped.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('./db', async (original) => ({ ...(await original<typeof import('./db')>()), hasIndexedDb: () => true }));
const denyReservation = vi.hoisted(() => ({ value: false }));
vi.mock('./retireLegacy', () => ({
  reserveLegacy: async () => !denyReservation.value,
  clearVerifiedUpdates: async (name: string, _version: number, matches: (updates: Uint8Array[]) => boolean) => {
    if (!matches(databases.get(name) ?? [])) return 'changed';
    await (await import('y-indexeddb')).clearDocument(name);
    return 'done';
  },
}));

vi.mock('y-indexeddb', async () => {
  const fake = await import('./fakeYIndexedDb');
  return { IndexeddbPersistence: fake.FakeIndexeddbPersistence, clearDocument: fake.clearDocument };
});
const role = vi.hoisted(() => ({ value: 'editor' as string | null }));
vi.mock('../api', () => ({ api: { getMyPageRole: async () => ({ role: role.value }) } }));

const { databases, faults, resetFakeYIndexedDb, seedFakeDb, textInFakeDb } = await import('./fakeYIndexedDb');
const { canUseLegacySource, migrateLegacyCopy, readPersistedState, persistYDoc, OPEN_TIMEOUT_MS, setPersistenceOwner, yPersistName } = await import('./ydocPersistence');
const { adoptOrphanLegacyCopy, ensureOwnedCopy, resetCopyMigrationForTests } = await import('./copyMigration');
const { memoryStore } = await import('./db');
const { dirtyDocsReady, hasLegacyCopy, isDocDirty, listDirtyDocs, markDocClean, markDocDirty, resetDirtyDocsForTests, setDirtyOwner } = await import('./dirtyDocs');
const { resetLocalPagesForTests } = await import('./localPages');
import * as Y from 'yjs';
import type { DirtyDoc } from './dirtyDocs';

const OLD = yPersistName('P', null);
const NEW = yPersistName('P', 'A');

beforeEach(() => {
  vi.spyOn(console, 'warn').mockImplementation(() => undefined);
  resetFakeYIndexedDb();
  denyReservation.value = false;
  resetCopyMigrationForTests();
  resetLocalPagesForTests();
  role.value = 'editor';
});
afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
});

/** A queue entry from the previous version, owned by A, with its copy still under the old name. */
async function legacyOwnedEntry(): Promise<void> {
  const legacy = memoryStore<DirtyDoc>((d) => d.pageId);
  await legacy.put({ pageId: 'P', kind: 'doc', space: 'eng', since: '2026-12-01T00:00:00.000Z', owner: 'A' });
  resetDirtyDocsForTests(legacy, 'A', memoryStore<DirtyDoc>((d) => d.key!));
  await dirtyDocsReady();
}

describe('clearing an acknowledged version', () => {
  for (const deletion of [true, false]) {
    it('keeps edits made by another tab since acknowledgement, deletion: ' + deletion, async () => {
      seedFakeDb(NEW, 'first');
      const reader = new Y.Doc();
      const session = persistYDoc('P', reader, 'A');
      await session.whenLoaded;
      const writer = new Y.Doc();
      const other = persistYDoc('P', writer, 'A');
      await other.whenLoaded;
      if (deletion) writer.getText('content').delete(0, 1);
      else writer.getText('content').insert(5, ' + later');
      other.destroy();
      expect(await session.clear()).toBe(false);
      expect(textInFakeDb(NEW)).toBe(deletion ? 'irst' : 'first + later');
      reader.destroy();
      writer.destroy();
    });
  }
});

describe('migrateLegacyCopy', () => {
  it('retries when another tab edits the source after the snapshot', async () => {
    seedFakeDb(OLD, 'first');
    const moving = migrateLegacyCopy('P', 'A');
    const writer = new Y.Doc();
    Y.applyUpdate(writer, databases.get(OLD)![0]);
    writer.getText('content').insert(5, ' + later');
    databases.get(OLD)!.push(Y.encodeStateAsUpdate(writer));
    writer.destroy();
    expect(await moving).toBe(true);
    expect(textInFakeDb(NEW)).toBe('first + later');
  });

  it('never reports a timed-out draft as an empty document', async () => {
    vi.useFakeTimers();
    seedFakeDb(NEW, 'full draft');
    faults.hangOpen.add(NEW);
    const failed = expect(readPersistedState('P', 'A')).rejects.toThrow();
    await vi.advanceTimersByTimeAsync(OPEN_TIMEOUT_MS + 10);
    await failed;
    expect(textInFakeDb(NEW)).toBe('full draft');
  });

  it('moves the copy, verifies the new name, and only then deletes the old one', async () => {
    seedFakeDb(OLD, 'draft');
    expect(await migrateLegacyCopy('P', 'A')).toBe(true);
    expect(textInFakeDb(NEW)).toBe('draft');
    expect(databases.has(OLD)).toBe(false);
  });

  it('a write that never reached disk (quota) fails the move and leaves the old copy alone', async () => {
    seedFakeDb(OLD, 'draft');
    faults.dropWrites.add(NEW);
    expect(await migrateLegacyCopy('P', 'A')).toBe(false);
    expect(textInFakeDb(OLD)).toBe('draft');
  });

  it('a database that never opens does not hang: the move gives up after the bound and fails', async () => {
    vi.useFakeTimers();
    seedFakeDb(OLD, 'draft');
    faults.hangOpen.add(NEW);
    const moving = migrateLegacyCopy('P', 'A');
    await vi.advanceTimersByTimeAsync(OPEN_TIMEOUT_MS + 10);
    expect(await moving).toBe(false);
    expect(textInFakeDb(OLD)).toBe('draft');
  });

  it('a crash between writing the new copy and deleting the old one is repaired by running it again, without duplicating text', async () => {
    seedFakeDb(OLD, 'draft');
    faults.failClear.add(OLD);
    expect(await migrateLegacyCopy('P', 'A')).toBe(false);
    expect(textInFakeDb(NEW)).toBe('draft');
    expect(textInFakeDb(OLD)).toBe('draft');
    faults.failClear.clear();
    expect(await migrateLegacyCopy('P', 'A')).toBe(true);
    expect(textInFakeDb(NEW)).toBe('draft');
    expect(databases.has(OLD)).toBe(false);
  });
});

describe('ensureOwnedCopy and the queue entry', () => {
  it('does not open a conflicting legacy reservation as a fallback or allow its deletion', async () => {
    await legacyOwnedEntry();
    seedFakeDb(OLD, 'another account');
    denyReservation.value = true;
    expect(await ensureOwnedCopy('P', 'A')).toBe(false);
    expect(await canUseLegacySource('P', 'A')).toBe(false);
    expect(textInFakeDb(OLD)).toBe('another account');
    expect(databases.has(NEW)).toBe(false);
  });

  it('a failed move reports false, keeps legacyCopy, and an empty server confirmation cannot drop the entry', async () => {
    await legacyOwnedEntry();
    seedFakeDb(OLD, 'draft');
    faults.dropWrites.add(NEW);
    expect(hasLegacyCopy('P')).toBe(true);
    expect(await ensureOwnedCopy('P', 'A')).toBe(false);
    expect(hasLegacyCopy('P')).toBe(true);
    // The server "confirmed" an empty document and the engine would now clean the entry: refused while the copy is unmoved.
    markDocClean('P');
    expect(isDocDirty('P')).toBe(true);
    expect(textInFakeDb(OLD)).toBe('draft');

    faults.dropWrites.clear();
    expect(await ensureOwnedCopy('P', 'A')).toBe(true);
    expect(hasLegacyCopy('P')).toBe(false);
    markDocClean('P');
    expect(isDocDirty('P')).toBe(false);
  });
});

describe('a session that knows no account keeps nothing on disk', () => {
  it('persistYDoc without an owner does not open any database (it could load and wipe somebody\'s unclaimed copy)', () => {
    setPersistenceOwner(null);
    seedFakeDb(OLD, 'somebody else\'s draft');
    const doc = new Y.Doc();
    const p = persistYDoc('P', doc);
    expect(p.isActive?.()).toBe(false);
    doc.getText('content').insert(0, 'typed');
    expect(textInFakeDb(OLD)).toBe('somebody else\'s draft');
  });
});

describe('adoptOrphanLegacyCopy: an old-name copy with no queue entry and no local page', () => {
  beforeEach(() => {
    resetDirtyDocsForTests();
    setDirtyOwner('A');
  });

  it('waits for reliable ownership information even for an editor', async () => {
    const legacy = memoryStore<DirtyDoc>((doc) => doc.pageId);
    resetDirtyDocsForTests({ ...legacy, isDurable: () => false }, 'A', memoryStore((doc) => doc.key!));
    seedFakeDb(OLD, 'private draft');
    expect(await adoptOrphanLegacyCopy('P', 'A', 'doc', 'eng')).toBe(false);
    await dirtyDocsReady();
    expect(await adoptOrphanLegacyCopy('P', 'A', 'doc', 'eng')).toBe(false);
    expect(textInFakeDb(OLD)).toBe('private draft');
    expect(databases.has(NEW)).toBe(false);
  });

  it('rechecks the active account after the asynchronous orphan probe', async () => {
    seedFakeDb(OLD, 'private draft');
    const pickingUp = adoptOrphanLegacyCopy('P', 'A', 'doc', 'eng');
    setDirtyOwner('B');
    expect(await pickingUp).toBe(false);
    expect(isDocDirty('P')).toBe(false);
    expect(textInFakeDb(OLD)).toBe('private draft');
    expect(databases.has(NEW)).toBe(false);
  });

  it('an editor picks it up: merged under their name (verified), old one gone, the page listed as unsynced', async () => {
    seedFakeDb(OLD, 'orphaned edits');
    expect(await adoptOrphanLegacyCopy('P', 'A', 'doc', 'eng')).toBe(true);
    expect(textInFakeDb(NEW)).toBe('orphaned edits');
    expect(databases.has(OLD)).toBe(false);
    expect(listDirtyDocs().map((d) => d.pageId)).toEqual(['P']);
  });

  it('a viewer does not', async () => {
    role.value = 'viewer';
    seedFakeDb(OLD, 'orphaned edits');
    expect(await adoptOrphanLegacyCopy('P', 'A', 'doc', 'eng')).toBe(false);
    expect(textInFakeDb(OLD)).toBe('orphaned edits');
    expect(databases.has(NEW)).toBe(false);
    expect(isDocDirty('P')).toBe(false);
  });

  it('not when another account\'s entry still has a claim on that old copy', async () => {
    const legacy = memoryStore<DirtyDoc>((d) => d.pageId);
    await legacy.put({ pageId: 'P', kind: 'doc', space: 'eng', since: '2026-12-01T00:00:00.000Z', owner: 'B' });
    resetDirtyDocsForTests(legacy, 'A', memoryStore<DirtyDoc>((d) => d.key!));
    await dirtyDocsReady();
    seedFakeDb(OLD, 'B\'s edits');
    expect(await adoptOrphanLegacyCopy('P', 'A', 'doc', 'eng')).toBe(false);
    expect(textInFakeDb(OLD)).toBe('B\'s edits');
  });

  it('a failed move leaves the old copy and marks nothing', async () => {
    seedFakeDb(OLD, 'orphaned edits');
    faults.dropWrites.add(NEW);
    expect(await adoptOrphanLegacyCopy('P', 'A', 'doc', 'eng')).toBe(false);
    expect(textInFakeDb(OLD)).toBe('orphaned edits');
    expect(isDocDirty('P')).toBe(false);
    void markDocDirty;
  });
});
