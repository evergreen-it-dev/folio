import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { CreatePageBody, PageMeta } from '@shared/contracts';

const createPage = vi.fn<(body: CreatePageBody, account?: string) => Promise<PageMeta>>();
const listSpaces = vi.fn<() => Promise<{ spaces: { slug: string; myRole?: string }[] }>>();

vi.mock('../api', () => {
  class ApiError extends Error {
    constructor(
      readonly status: number,
      message: string,
      readonly body?: unknown,
    ) {
      super(message);
    }
  }
  return { ApiError, api: { createPage: (body: CreatePageBody, account?: string) => createPage(body, account), listOfflineSpaces: () => listSpaces() } };
});

const clearPersistedState = vi.fn<(pageId: string) => Promise<void>>(async () => undefined);

vi.mock('./ydocPersistence', async (original) => ({
  ...(await original<typeof import('./ydocPersistence')>()),
  clearPersistedState: (pageId: string) => clearPersistedState(pageId),
}));

import { ApiError } from '../api';
import { resetConnectivityForTests } from './connectivity';
import { memoryStore } from './db';
import { resetDirtyDocsForTests } from './dirtyDocs';
import { onLocalPageSynced } from './events';
import { createLocalPage, discardLocalPage, getLocalPage, isLocalPageId, listLocalPages, removeLocalPage, resetLocalPagesForTests, updateLocalPage, localPagesReady, type LocalPage } from './localPages';
import { registerOpenSession, resetOpenSessionsForTests } from './openSessions';
import { requestSync, resetSyncEngineForTests, retryLocalPage, setSyncOwner } from './syncEngine';

const meta = (body: CreatePageBody, path: string): PageMeta => ({
  id: body.id!,
  space: body.space,
  path,
  kind: body.kind ?? 'doc',
  title: body.title,
  order: 0,
  status: 'draft',
  updatedAt: '2026-09-29T00:00:00.000Z',
});

beforeEach(() => {
  createPage.mockReset();
  listSpaces.mockReset();
  clearPersistedState.mockClear();
  resetOpenSessionsForTests();
  resetLocalPagesForTests(memoryStore<LocalPage>((page) => page.id));
  resetDirtyDocsForTests(memoryStore((doc) => doc.pageId));
  resetSyncEngineForTests();
  resetConnectivityForTests();
});

afterEach(() => vi.restoreAllMocks());

describe('the sync engine', () => {
  it('creates the page on the server under the id it already has, with its Yjs state', async () => {
    const page = await createLocalPage({ space: 's', parentPath: 'notes', title: 'Plan', kind: 'doc' });
    createPage.mockImplementation(async (body) => meta(body, 'notes/plan.md'));
    const synced: string[] = [];
    onLocalPageSynced('*', (m) => synced.push(m.id));

    await requestSync();

    expect(createPage).toHaveBeenCalledTimes(1);
    const body = createPage.mock.calls[0][0];
    expect(body).toMatchObject({ id: page.id, space: 's', parentPath: 'notes', title: 'Plan', kind: 'doc' });
    expect(typeof body.ydocState).toBe('string');
    expect(body.ydocState!.length).toBeGreaterThan(0);
    expect(listLocalPages()).toEqual([]);
    expect(synced).toEqual([page.id]);
  });

  it('syncs a parent before its child, and creates the child in the parent\'s REAL directory', async () => {
    const parent = await createLocalPage({ space: 's', parentPath: '', title: 'Parent', kind: 'doc' });
    const child = await createLocalPage({ space: 's', parentPath: parent.path.replace(/\.md$/, ''), title: 'Child', kind: 'board' });
    expect(child.parentId).toBe(parent.id);
    // The server picks its own (transliterated) file name for the parent.
    createPage.mockImplementation(async (body) => meta(body, body.id === parent.id ? 'batko.md' : 'batko/dytyna.excalidraw.svg'));

    await requestSync();

    expect(createPage.mock.calls.map(([body]) => body.id)).toEqual([parent.id, child.id]);
    expect(createPage.mock.calls[1][0].parentPath).toBe('batko');
    expect(listLocalPages()).toEqual([]);
  });

  it('never clears a copy on the strength of the create response alone', async () => {
    const closed = await createLocalPage({ space: 's', parentPath: '', title: 'Closed', kind: 'doc' });
    const open = await createLocalPage({ space: 's', parentPath: '', title: 'Open', kind: 'doc' });
    registerOpenSession(open.id);
    createPage.mockImplementation(async (body) => meta(body, `${body.title}.md`));

    await requestSync();

    expect(clearPersistedState).not.toHaveBeenCalled();
    expect(getLocalPage(closed.id)).toBeUndefined();
  });

  it('keeps everything and stops when the network is still down', async () => {
    const first = await createLocalPage({ space: 's', parentPath: '', title: 'One', kind: 'doc' });
    await createLocalPage({ space: 's', parentPath: '', title: 'Two', kind: 'doc' });
    createPage.mockRejectedValue(new TypeError('Failed to fetch'));

    await requestSync();

    expect(createPage).toHaveBeenCalledTimes(1);
    expect(listLocalPages().map((p) => p.state)).toEqual(['pending', 'pending']);
    expect(getLocalPage(first.id)?.attempts).toBe(1);
  });

  it('marks a page the server refused as failed, moves on, and retries it on request', async () => {
    const refused = await createLocalPage({ space: 's', parentPath: '', title: 'No', kind: 'doc' });
    const fine = await createLocalPage({ space: 's', parentPath: '', title: 'Yes', kind: 'doc' });
    createPage.mockImplementation(async (body) => {
      if (body.id === refused.id) throw new ApiError(403, 'forbidden');
      return meta(body, 'yes.md');
    });

    await requestSync();

    expect(getLocalPage(refused.id)).toMatchObject({ state: 'failed', error: 'forbidden' });
    expect(getLocalPage(fine.id)).toBeUndefined();

    // A failed page is not retried by itself…
    createPage.mockClear();
    await requestSync();
    expect(createPage).not.toHaveBeenCalled();

    // …only when the author asks.
    createPage.mockImplementation(async (body) => meta(body, 'no.md'));
    await retryLocalPage(refused.id);
    expect(listLocalPages()).toEqual([]);
  });

  it('does nothing while the connection is known to be offline', async () => {
    await createLocalPage({ space: 's', parentPath: '', title: 'One', kind: 'doc' });
    resetConnectivityForTests({ state: 'offline' });

    await requestSync();

    expect(createPage).not.toHaveBeenCalled();
    expect(listLocalPages()).toHaveLength(1);
  });
});

describe('offline-created pages belong to the account that made them', () => {
  it('B neither sees, opens, syncs, retries nor deletes A\'s page; A syncs it later', async () => {
    const store = memoryStore<LocalPage>((page) => page.id);
    resetLocalPagesForTests(store, null);
    setSyncOwner('A');
    const page = await createLocalPage({ space: 's', parentPath: '', title: 'A secret plan', kind: 'doc' });
    expect(page.owner).toBe('A');
    createPage.mockImplementation(async (body) => meta(body, 'a-secret-plan.md'));

    setSyncOwner('B');
    expect(listLocalPages()).toEqual([]);
    expect(listLocalPages('s')).toEqual([]);
    expect(getLocalPage(page.id)).toBeUndefined();
    expect(isLocalPageId(page.id)).toBe(false);
    expect(await updateLocalPage(page.id, { title: 'mine now' })).toBeUndefined();
    await retryLocalPage(page.id);
    expect(await discardLocalPage(page.id)).toEqual([]);
    await removeLocalPage(page.id);
    await requestSync();
    expect(createPage).not.toHaveBeenCalled();
    expect((await store.getAll()).map((p) => [p.id, p.title])).toEqual([[page.id, 'A secret plan']]);

    setSyncOwner('A');
    expect(listLocalPages().map((p) => p.id)).toEqual([page.id]);
    await requestSync();
    expect(createPage).toHaveBeenCalledTimes(1);
    expect(createPage.mock.calls[0][0].id).toBe(page.id);
    expect(listLocalPages()).toEqual([]);
  });

  it('a record from before owners existed is hidden from everyone, kept, and adopted by the first account that can create in its space', async () => {
    const store = memoryStore<LocalPage>((page) => page.id);
    const legacy: LocalPage = { id: '01JZ0000000000000000000001', space: 's', kind: 'doc', title: 'Old draft', parentPath: '', path: 'old-draft.md', createdAt: '2026-10-01T00:00:00.000Z', state: 'pending', attempts: 0 };
    await store.put(legacy);
    resetLocalPagesForTests(store, null);
    await localPagesReady();
    createPage.mockImplementation(async (body) => meta(body, 'old-draft.md'));

    // A viewer cannot create there: it stays hidden and untouched.
    listSpaces.mockResolvedValue({ spaces: [{ slug: 's', myRole: 'viewer' }] });
    setSyncOwner('B');
    await requestSync();
    expect(listLocalPages()).toEqual([]);
    expect(createPage).not.toHaveBeenCalled();
    expect(await discardLocalPage(legacy.id)).toEqual([]);
    expect((await store.getAll()).length).toBe(1);

    listSpaces.mockResolvedValue({ spaces: [{ slug: 's', myRole: 'editor' }] });
    setSyncOwner('C');
    await requestSync();
    expect(createPage).toHaveBeenCalledTimes(1);
    expect(listLocalPages()).toEqual([]);
  });

  it('pins a queued create to its owner and retains the draft on a cookie mismatch', async () => {
    const page = await createLocalPage({ space: 's', parentPath: '', title: 'Private draft', kind: 'doc' });
    createPage.mockRejectedValueOnce(new ApiError(409, 'changed account', { code: 'offline_account_changed' }));
    await requestSync();
    expect(createPage.mock.calls[0][1]).toBe(page.owner);
    expect(page.owner).toBeTruthy();
    expect(getLocalPage(page.id)?.state).toBe('pending');
    expect(clearPersistedState).not.toHaveBeenCalled();
  });

  it('an account switch while a create is in flight stops the run before the next page', async () => {
    resetLocalPagesForTests(memoryStore<LocalPage>((page) => page.id), null);
    setSyncOwner('A');
    await createLocalPage({ space: 's', parentPath: '', title: 'One', kind: 'doc' });
    await createLocalPage({ space: 's', parentPath: '', title: 'Two', kind: 'doc' });
    createPage.mockImplementation(async (body) => {
      setSyncOwner('B');
      return meta(body, `${body.title}.md`);
    });
    await requestSync();
    expect(createPage).toHaveBeenCalledTimes(1);
  });
});
