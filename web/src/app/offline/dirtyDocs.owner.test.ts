import { beforeEach, describe, expect, it } from 'vitest';
import { memoryStore } from './db';
import {
  dirtyDocsReady,
  hasLegacyCopy,
  isDocDirty,
  listDirtyDocs,
  listUnclaimedDirtyDocs,
  markCopyMigrated,
  markDocClean,
  markDocDirty,
  resetDirtyDocsForTests,
  setDirtyOwner,
  type DirtyDoc,
} from './dirtyDocs';

beforeEach(() => resetDirtyDocsForTests());

describe('the dirty queue is keyed by account + page', () => {
  it('two accounts have their own entries for the same page, and one never clears or sees the other\'s', () => {
    setDirtyOwner('A');
    markDocDirty('P', 'doc', 'eng');
    setDirtyOwner('B');
    expect(listDirtyDocs()).toEqual([]);
    expect(isDocDirty('P')).toBe(false);
    markDocDirty('P', 'doc', 'eng');
    expect(listDirtyDocs().map((d) => d.owner)).toEqual(['B']);
    markDocClean('P');
    expect(isDocDirty('P')).toBe(false);
    setDirtyOwner('A');
    expect(listDirtyDocs().map((d) => [d.pageId, d.owner])).toEqual([['P', 'A']]);
  });

  it('keeps the original record through a pending write and a fallback to memory', async () => {
    const legacy = memoryStore<DirtyDoc>((doc) => doc.pageId);
    const owned = memoryStore<DirtyDoc>((doc) => doc.key!);
    await legacy.put({ pageId: 'P', kind: 'doc', space: 'eng', since: 't0', owner: 'A' });
    let finish!: () => void;
    const pending = new Promise<void>((resolve) => { finish = resolve; });
    let durable = true;
    resetDirtyDocsForTests(legacy, 'A', { ...owned, put: () => pending, isDurable: () => durable });
    await dirtyDocsReady();
    expect(await legacy.getAll()).toHaveLength(1);
    durable = false;
    finish();
    await pending;
    expect(await legacy.getAll()).toHaveLength(1);
  });

  it('entries written by the previous version move to the owned store; the owner keeps the page\'s old copy to migrate; owner-less ones stay aside', async () => {
    const legacy = memoryStore<DirtyDoc>((d) => d.pageId);
    const owned = memoryStore<DirtyDoc>((d) => d.key!);
    await legacy.put({ pageId: 'P', kind: 'doc', space: 'eng', since: '2026-12-01T00:00:00.000Z', owner: 'A' });
    await legacy.put({ pageId: 'Q', kind: 'doc', space: 'eng', since: '2026-12-01T00:00:00.000Z' });
    resetDirtyDocsForTests(legacy, 'B', owned);
    await dirtyDocsReady();

    expect(listDirtyDocs()).toEqual([]);
    expect(listUnclaimedDirtyDocs().map((d) => d.pageId)).toEqual(['Q']);
    setDirtyOwner('A');
    expect(listDirtyDocs().map((d) => d.pageId)).toEqual(['P']);
    expect(hasLegacyCopy('P')).toBe(true);
    await new Promise((r) => setTimeout(r, 0));
    expect((await owned.getAll()).map((d) => d.key)).toEqual(['A:P']);
    expect((await legacy.getAll()).map((d) => d.pageId)).toEqual(['Q']);

    markCopyMigrated('P');
    expect(hasLegacyCopy('P')).toBe(false);
  });

  it('retains the old owner when a new edit already has a separate queue entry', async () => {
    const legacy = memoryStore<DirtyDoc>((doc) => doc.pageId);
    const owned = memoryStore<DirtyDoc>((doc) => doc.key!);
    const old: DirtyDoc = { pageId: 'P', kind: 'doc', space: 's', since: 'old', owner: 'A' };
    await legacy.put(old);
    await owned.put({ ...old, since: 'new', key: 'A:P' });
    resetDirtyDocsForTests(legacy, 'B', owned);
    await dirtyDocsReady();
    expect(listDirtyDocs()).toEqual([]);
    setDirtyOwner('A');
    expect(listDirtyDocs()).toMatchObject([{ since: 'new', legacyCopy: true }]);
    expect(await owned.getAll()).toMatchObject([{ since: 'new', legacyCopy: true }]);
  });
});
