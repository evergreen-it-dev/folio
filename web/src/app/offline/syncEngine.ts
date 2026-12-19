/**
 * Brings what was made offline to the server once it can be reached.
 *
 * Two kinds of work, in this order:
 *
 *  1. LOCAL PAGES (localPages.ts) — created here while offline. Each is
 *     created on the server under the id it already has, together with the
 *     Yjs state its editor has been writing (`POST /api/pages` with `id` +
 *     `ydocState`, see shared/contracts.ts). Oldest first, and a child only
 *     after its parent: the parent's real directory is what the child is
 *     created in. Success removes the page from the registry and tells any
 *     open editor to connect (`emitLocalPageSynced`) — same id, same Y.Doc.
 *
 *  2. UNSYNCED SERVER PAGES (dirtyDocs.ts) that nobody has open — flushed
 *     through a headless y-websocket session: load the local copy, connect,
 *     let Yjs merge, delete the local copy.
 *
 * What stops a run and what does not:
 *  - a network failure stops it — the connection is still bad, and the
 *    connectivity probe will start the next run when it is not;
 *  - a 5xx stops it too (the server is there but not well);
 *  - a 4xx is about THAT page (no rights, the space is gone): it is marked
 *    `failed` with the server's reason and the run moves on. Nothing is
 *    deleted — a failed page stays readable and editable on this device.
 */
import { useSyncExternalStore } from 'react';
import type { QueryClient } from '@tanstack/react-query';
import { WebsocketProvider } from 'y-websocket';
import { trackServerAck } from '../collabAck';
import * as Y from 'yjs';
import type { PageMeta } from '@shared/contracts';
import { ApiError, api } from '../api';
import { getConnectivity, reportRequest, subscribeConnectivity } from './connectivity';
import { hasIndexedDb } from './db';
import { queueCreatedPage, dirtyOwnershipKnown, claimDirtyDoc, dirtyDocsReady, dropDirtyDoc, listDirtyDocs, listUnclaimedDirtyDocs, markDocClean, setDirtyOwner, subscribeDirtyDocs, type DirtyDoc } from './dirtyDocs';
import { emitLocalPageSynced } from './events';
import {
  childDirOfPath,
  claimLocalPage,
  getLocalPage,
  listLocalPages,
  listUnclaimedLocalPages,
  setLocalPagesOwner,
  localOwnershipKnown,
  localPagesReady,
  removeLocalPage,
  subscribeLocalPages,
  updateLocalPage,
  type LocalPage,
} from './localPages';
import { isSessionOpen } from './openSessions';
import { ensureOwnedCopy } from './copyMigration';
import { canUseLegacySource, clearPersistedState, encodeYState, initialLocalState, migrateLegacyCopy, persistYDoc, readPersistedState, setPersistenceOwner } from './ydocPersistence';

export interface SyncStatus {
  running: boolean;
  /** Pages that reached the server in the last finished run. */
  lastSynced: number;
  /** When the last run that synced something finished (ms since epoch). */
  lastSyncedAt: number | null;
}

/** How long a headless flush waits for the room's first sync before giving up for this run. */
const FLUSH_SYNC_TIMEOUT_MS = 15_000;
/** After the first sync: y-websocket has queued our missing updates on the open socket; this is the time they get to leave. */
const FLUSH_SETTLE_MS = 1_500;
/** Retry cadence while something is pending and the connection is not `offline`. */
const RETRY_INTERVAL_MS = 30_000;

let status: SyncStatus = { running: false, lastSynced: 0, lastSyncedAt: null };
const statusListeners = new Set<() => void>();
let queryClient: QueryClient | null = null;
let inFlight: Promise<void> | null = null;
let again = false;
/**
 * Unsynced pages the server answered 404/410 for. A 404 also means "no access right now" (a revoked grant may come
 * back), so the mark and the copy stay; only automatic retries stop until a manual sync or a new session.
 */
const unavailableDocs = new Map<string, string>();
/** Bumped when the signed-in account changes: a run that started under another one stops at its next step. */
let generation = 0;

/** Paused means: this very queue entry (its `since`) was refused. A newer edit makes a new entry and is not paused. */
function isPaused(doc: Pick<DirtyDoc, 'pageId' | 'since'>): boolean {
  return unavailableDocs.get(doc.pageId) === doc.since;
}

/** The account the queue, the local copies and the pause state belong to (user id, null when signed out). */
let syncOwner: string | null = null;

export function setSyncOwner(userId: string | null): void {
  syncOwner = userId;
  setPersistenceOwner(userId);
  generation += 1;
  unavailableDocs.clear();
  setDirtyOwner(userId);
  setLocalPagesOwner(userId);
  emitUnavailable();
  if (userId !== null) {
    void Promise.all([localPagesReady(), dirtyDocsReady()]).then(() => {
      if (pendingCount() > 0) void requestSync();
    });
  }
}
const unavailableListeners = new Set<() => void>();

let unavailableVersion = 0;

function emitUnavailable(): void {
  unavailableVersion += 1;
  for (const listener of [...unavailableListeners]) listener();
}

function setStatus(patch: Partial<SyncStatus>): void {
  status = { ...status, ...patch };
  for (const listener of [...statusListeners]) listener();
}

export function getSyncStatus(): SyncStatus {
  return status;
}

export function useSyncStatus(): SyncStatus {
  return useSyncExternalStore(
    (listener) => {
      statusListeners.add(listener);
      return () => statusListeners.delete(listener);
    },
    getSyncStatus,
    getSyncStatus,
  );
}

function isNetworkError(error: unknown): boolean {
  return error instanceof TypeError;
}

/** A refusal that retrying cannot fix. 408/429 are the two 4xx that are about timing, not about the request. */
function isPermanent(error: unknown): error is ApiError {
  return error instanceof ApiError && error.status >= 400 && error.status < 500 && error.status !== 408 && error.status !== 429;
}

type Outcome = 'synced' | 'queued' | 'blocked' | 'failed' | 'stop';

async function syncLocalPage(page: LocalPage, gen: number): Promise<Outcome> {
  // Another account signed in since this run started, or the record is not the current account's: nothing is created.
  if (gen !== generation || !getLocalPage(page.id)) return 'stop';
  if (page.parentId && getLocalPage(page.parentId)) return 'blocked';
  await updateLocalPage(page.id, { state: 'syncing', error: undefined });
  let meta: PageMeta;
  let needsConfirmation: boolean;
  try {
    // The copy must be where it will be read: if it could not be moved yet, do not create the page from a bare title.
    if (!(await ensureOwnedCopy(page.id, page.owner))) {
      await updateLocalPage(page.id, { state: 'pending' });
      return 'blocked';
    }
    const stored = await readPersistedState(page.id, page.owner);
    needsConfirmation = stored !== null || hasIndexedDb();
    const state = stored ?? initialLocalState(page);
    if (gen !== generation) return 'stop';
    meta = await api.createPage({
      id: page.id,
      space: page.space,
      parentPath: page.parentPath,
      title: page.title,
      kind: page.kind,
      ydocState: encodeYState(state),
    }, page.owner);
    if (gen !== generation || !getLocalPage(page.id)) return 'stop';
    // Even an initially empty board can be edited while POST is in flight.
    // The dirty queue will load the latest state and wait for a Yjs acknowledgement.
    if (needsConfirmation && (!page.owner || !(await queueCreatedPage(page.id, page.kind, page.space, page.owner)))) {
      if (gen === generation) await updateLocalPage(page.id, { state: 'pending' });
      return 'stop';
    }
  } catch (error) {
    if (gen !== generation) return 'stop';
    if (error instanceof ApiError && error.status === 409 && (error.body as { code?: string } | undefined)?.code === 'offline_account_changed') {
      await updateLocalPage(page.id, { state: 'pending' });
      return 'stop';
    }
    if (isPermanent(error)) {
      await updateLocalPage(page.id, { state: 'failed', error: error.message, attempts: page.attempts + 1 });
      return 'failed';
    }
    await updateLocalPage(page.id, { state: 'pending', attempts: page.attempts + 1 });
    if (isNetworkError(error)) reportRequest(false);
    return 'stop';
  }

  if (gen !== generation) return 'stop';
  // Children were waiting for this: the directory they belong in is the
  // parent's REAL one, which only exists as of this response.
  const realDir = childDirOfPath(meta.path, page.kind);
  for (const child of listLocalPages(page.space)) {
    if (gen !== generation) return 'stop';
    if (child.parentId === page.id) await updateLocalPage(child.id, { parentPath: realDir, parentId: undefined });
  }
  if (gen !== generation) return 'stop';
  await removeLocalPage(page.id);
  if (gen !== generation) return 'stop';
  if (queryClient) {
    queryClient.setQueryData(['page', meta.id], (old: unknown) => ({ ...(old as object | undefined), ...meta }));
    void queryClient.invalidateQueries({ queryKey: ['tree', meta.space] });
    void queryClient.invalidateQueries({ queryKey: ['page', meta.id] });
  }
  emitLocalPageSynced(meta);
  return needsConfirmation ? 'queued' : 'synced';
}

function collabUrl(): string {
  return `${location.protocol === 'https:' ? 'wss' : 'ws'}://${location.host}/collab`;
}

/**
 * True when the server will not give this page (404/410: deleted, moved to
 * another space, or not readable by this account any more). Any other
 * answer, a failed request included, is "not known": flush as usual.
 */
async function isPageUnavailable(pageId: string): Promise<boolean> {
  try {
    await api.getPage(pageId);
    return false;
  } catch (error) {
    return error instanceof ApiError && (error.status === 404 || error.status === 410);
  }
}

/** Load the local copy, connect, wait for the merge, delete the local copy. `false` = not this time. */
async function flushDirtyDoc(dirty: DirtyDoc, gen: number): Promise<boolean> {
  const pageId = dirty.pageId;
  /** The entry is still this account's, unchanged: re-checked before anything is deleted. */
  const stillOwned = (): boolean => gen === generation && listDirtyDocs().some((d) => d.pageId === pageId && d.since === dirty.since);
  // y-websocket reconnects a refused socket, so probing first avoids a failing /collab loop every 30 s.
  if (await isPageUnavailable(pageId)) {
    if (!stillOwned()) return false;
    // eslint-disable-next-line no-console
    console.warn(`[offline] page ${pageId} is not available on the server; its unsynced copy is kept and paused until a manual sync`);
    unavailableDocs.set(pageId, dirty.since);
    emitUnavailable();
    return false;
  }
  if (!stillOwned()) return false;
  if (!(await ensureOwnedCopy(pageId, dirty.owner))) return false;
  if (!stillOwned()) return false;
  const doc = new Y.Doc();
  const persistence = persistYDoc(pageId, doc, dirty.owner);
  await persistence.whenLoaded;
  if (persistence.isLoaded?.() === false || !stillOwned() || isSessionOpen(pageId)) {
    persistence.destroy();
    doc.destroy();
    return false;
  }
  // A deletion changes no state-vector clocks. A read-only socket can answer every
  // probe while ignoring the deletion, so do not treat that answer as delivery.
  if (Y.createDeleteSetFromStructStore(doc.store).clients.size > 0) {
    const role = await api.getMyPageRole(pageId, dirty.owner).then((result) => result.role, () => undefined);
    if (!stillOwned() || isSessionOpen(pageId) || (role !== 'admin' && role !== 'editor')) {
      persistence.destroy();
      doc.destroy();
      if (stillOwned() && (role === null || role === 'viewer')) {
        unavailableDocs.set(pageId, dirty.since);
        emitUnavailable();
      }
      return false;
    }
  }
  const provider = new WebsocketProvider(collabUrl(), pageId, doc, {
    connect: false,
    disableBc: true,
    params: dirty.owner ? { offlineOwner: dirty.owner } : undefined,
  });
  const ack = trackServerAck(provider, doc);
  try {
    const synced = new Promise<boolean>((resolve) => {
      const timeout = setTimeout(() => resolve(false), FLUSH_SYNC_TIMEOUT_MS);
      provider.on('sync', (value: boolean) => {
        if (!value) return;
        clearTimeout(timeout);
        resolve(true);
      });
    });
    provider.connect();
    if (!(await synced)) {
      persistence.destroy();
      return false;
    }
    await new Promise((resolve) => setTimeout(resolve, FLUSH_SETTLE_MS));
    // Connected is not delivered: the copy is deleted only once the server's
    // own state vector covers it (app/collabAck.ts). A read-only connection —
    // the server drops a viewer's updates without a word — never confirms, and
    // the copy stays for the user to see in the unsynced list.
    const connected = provider.wsconnected;
    const confirmed = connected && (await ack.whenConfirmed(FLUSH_SYNC_TIMEOUT_MS));
    if (!confirmed || !provider.wsconnected) {
      persistence.destroy();
      // Connected and synced, yet the server never took the edits: the role was lowered to viewer (it drops a viewer's
      // updates without a word). Retrying every 30 s changes nothing, so the page joins the "couldn't be synced" list,
      // where the user can retry or, after a confirmation, discard it. A plain network failure (not connected) retries.
      if (connected && provider.wsconnected && stillOwned()) {
        unavailableDocs.set(pageId, dirty.since);
        emitUnavailable();
      }
      return false;
    }
    if (!stillOwned()) {
      persistence.destroy();
      return false;
    }
    if (isSessionOpen(pageId) || !ack.isConfirmed()) {
      persistence.destroy();
      return false;
    }
    const cleared = await persistence.clear();
    if (cleared === false || !stillOwned()) return false;
    markDocClean(pageId);
    return true;
  } finally {
    ack.dispose();
    provider.destroy();
    doc.destroy();
  }
}

/**
 * A page that is open in the editor syncs itself, so the engine does not flush it. But when the server refuses it
 * (deleted, access revoked, the role lowered to viewer) the open session cannot say so, and the chip would read
 * "waiting to sync" for as long as the page stays open. The engine asks the server instead: a refusal pauses the
 * entry, so it shows as "couldn't be synced" right away; "Sync now" clears the pause and asks again.
 */
async function probeOpenSession(dirty: DirtyDoc, gen: number): Promise<void> {
  if (isPaused(dirty)) return;
  const refused =
    (await isPageUnavailable(dirty.pageId)) ||
    (await api.getMyPageRole(dirty.pageId).then(
      (r) => r.role === null || r.role === 'viewer',
      () => false,
    ));
  if (!refused || gen !== generation) return;
  if (!listDirtyDocs().some((d) => d.pageId === dirty.pageId && d.since === dirty.since)) return;
  unavailableDocs.set(dirty.pageId, dirty.since);
  emitUnavailable();
}

async function run(): Promise<void> {
  await Promise.all([localPagesReady(), dirtyDocsReady()]);
  const gen = generation;
  let synced = 0;

  // Offline-created pages from before owners existed: the first account that can create in their space adopts them.
  const known = dirtyOwnershipKnown() && localOwnershipKnown();
  const legacyPages = known ? listUnclaimedLocalPages() : [];
  if (syncOwner && legacyPages.length > 0) {
    const roles = await api
      .listOfflineSpaces(syncOwner)
      .then(({ spaces }) => new Map(spaces.map((space) => [space.slug, space.myRole])))
      .catch(() => new Map<string, string | undefined>());
    for (const legacy of legacyPages) {
      const role = roles.get(legacy.space);
      if (gen === generation && (role === 'editor' || role === 'admin')) {
        // Adopt only after the copy is verified under the account's name; otherwise it stays aside until the next run.
        if (syncOwner && (await migrateLegacyCopy(legacy.id, syncOwner)) && gen === generation) await claimLocalPage(legacy.id);
      }
    }
  }

  // Passes until nothing moves: a child becomes syncable in the pass after
  // its parent's. Failed pages are left for an explicit retry.
  for (let progressed = true; progressed; ) {
    progressed = false;
    for (const { id } of listLocalPages()) {
      // Re-read by id: the list is a snapshot from the start of the pass, and
      // a parent synced earlier in it has just rewritten its children.
      const page = getLocalPage(id);
      if (!page || page.state === 'failed') continue;
      const outcome = await syncLocalPage(page, gen);
      if (outcome === 'stop') return finish(synced);
      if (outcome === 'synced') synced += 1;
      if (outcome === 'synced' || outcome === 'queued') progressed = true;
    }
  }

  // Only an editor can adopt an owner-less draft.
  for (const legacy of known ? listUnclaimedDirtyDocs() : []) {
    if (gen !== generation) return finish(synced);
    // Reading is not enough: a viewer's server never takes the edits, and Discard would let them drop somebody
    // else's copy. Only someone who can edit the page adopts it.
    const role = await api.getMyPageRole(legacy.pageId, syncOwner ?? undefined).then((r) => r.role, () => null);
    if (gen === generation && (role === 'editor' || role === 'admin')) {
      if (syncOwner && (await migrateLegacyCopy(legacy.pageId, syncOwner)) && gen === generation) claimDirtyDoc(legacy.pageId);
    }
  }

  for (const dirty of listDirtyDocs()) {
    if (gen !== generation) return finish(synced);
    if (getLocalPage(dirty.pageId)) continue; // interrupted hand-off: finish creation first
    if (isSessionOpen(dirty.pageId)) {
      await probeOpenSession(dirty, gen);
      continue;
    }
    if (isPaused(dirty)) continue;
    try {
      if (await flushDirtyDoc(dirty, gen)) synced += 1;
    } catch (error) {
      // eslint-disable-next-line no-console
      console.warn(`[offline] could not flush unsynced page ${dirty.pageId}:`, error);
    }
  }
  finish(synced);
}

function finish(synced: number): void {
  if (synced > 0) setStatus({ lastSynced: synced, lastSyncedAt: Date.now() });
}

/**
 * Starts a run unless the connection is `offline`. A request that arrives
 * mid-run is not dropped: one more run follows the current one, which is
 * what picks up a page created while the first was already past it.
 */
export function requestSync(): Promise<void> {
  if (getConnectivity() === 'offline') return Promise.resolve();
  if (inFlight) {
    again = true;
    return inFlight;
  }
  setStatus({ running: true });
  inFlight = run()
    .catch((error) => {
      // eslint-disable-next-line no-console
      console.error('[offline] sync run failed:', error);
    })
    .finally(() => {
      inFlight = null;
      setStatus({ running: false });
      if (again) {
        again = false;
        void requestSync();
      }
    });
  return inFlight;
}

/** The "sync now" button: also retries the unsynced pages paused after a 404/410. */
export function requestManualSync(): Promise<void> {
  if (unavailableDocs.size > 0) {
    unavailableDocs.clear();
    emitUnavailable();
  }
  return requestSync();
}

let pausedCache: { dirty: readonly DirtyDoc[]; version: number; list: readonly DirtyDoc[] } | null = null;

/** The unsynced pages paused after a 404/410 — shown to the user, never dropped from view. A stable reference until something changes. */
export function pausedDocs(): readonly DirtyDoc[] {
  const dirty = listDirtyDocs();
  if (pausedCache && pausedCache.dirty === dirty && pausedCache.version === unavailableVersion) return pausedCache.list;
  pausedCache = { dirty, version: unavailableVersion, list: dirty.filter((d) => isPaused(d)) };
  return pausedCache.list;
}

export function usePausedDocs(): readonly DirtyDoc[] {
  return useSyncExternalStore(
    (listener) => {
      const offDirty = subscribeDirtyDocs(listener);
      unavailableListeners.add(listener);
      return () => {
        offDirty();
        unavailableListeners.delete(listener);
      };
    },
    pausedDocs,
    () => [],
  );
}

/** Retry for ONE paused page: back in the automatic queue, probed again now. */
export async function retryPausedDoc(pageId: string): Promise<void> {
  if (unavailableDocs.delete(pageId)) emitUnavailable();
  await requestSync();
}

/**
 * Drops the local edits of a paused page. The caller asks the user first: this is the only place the copy and the
 * unsynced mark of a 404/410 page are removed, and only on an explicit action.
 */
export async function discardPausedDoc(pageId: string, since: string): Promise<boolean> {
  // The confirmation names ONE queue entry (page + `since`, under the current account). It is re-verified here, at the
  // moment of the delete: an entry that left the queue and a newer edit of the same page that took its place is a
  // different entry, and nothing is touched. After an account switch the queue shown to the new account never
  // contains the old entry either.
  const entry = listDirtyDocs().find((d) => d.pageId === pageId);
  if (!entry || entry.since !== since || !isPaused(entry)) return false;
  // The page is open in the editor: its session holds these edits in memory and would write the copy back. Close it first.
  if (isSessionOpen(pageId)) return false;
  if (entry.legacyCopy && (!entry.owner || !(await canUseLegacySource(pageId, entry.owner)))) return false;
  if (!listDirtyDocs().includes(entry) || !isPaused(entry) || isSessionOpen(pageId)) return false;
  await clearPersistedState(pageId, entry.owner);
  // The copy of an entry that was never moved is still under the old name: it goes too.
  if (entry.legacyCopy) await clearPersistedState(pageId, null);
  // The queue may have moved while the copy was being deleted: only the same entry is removed.
  if (!listDirtyDocs().includes(entry)) return false;
  dropDirtyDoc(pageId);
  unavailableDocs.delete(pageId);
  emitUnavailable();
  return true;
}

/** Puts a `failed` page back in the queue — the author fixed what the server objected to (or wants to try anyway). */
export async function retryLocalPage(id: string): Promise<void> {
  await updateLocalPage(id, { state: 'pending', error: undefined });
  await requestSync();
}

/** How many things on this device the server has not seen yet (excluding pages paused after 404/410). */
export function pendingCount(): number {
  return listLocalPages().length + listDirtyDocs().filter((d) => !isPaused(d)).length;
}

export function usePendingCount(): number {
  return useSyncExternalStore(
    (listener) => {
      const offPages = subscribeLocalPages(listener);
      const offDirty = subscribeDirtyDocs(listener);
      unavailableListeners.add(listener);
      return () => {
        offPages();
        offDirty();
        unavailableListeners.delete(listener);
      };
    },
    pendingCount,
    () => 0,
  );
}

/** Wires the engine to the connectivity store and a retry timer. Idempotent per client; returns the stop function. */
export function startSyncEngine(client: QueryClient): () => void {
  queryClient = client;
  if (unavailableDocs.size > 0) {
    unavailableDocs.clear();
    emitUnavailable();
  }
  let last = getConnectivity();
  const off = subscribeConnectivity(() => {
    const now = getConnectivity();
    if (last === 'offline' && now !== 'offline') void requestSync();
    last = now;
  });
  const retry = setInterval(() => {
    if (pendingCount() > 0) void requestSync();
  }, RETRY_INTERVAL_MS);
  // Whatever a previous session of this browser left behind.
  void Promise.all([localPagesReady(), dirtyDocsReady()]).then(() => {
    if (pendingCount() > 0) void requestSync();
  });
  return () => {
    off();
    clearInterval(retry);
    if (queryClient === client) queryClient = null;
  };
}

/** Tests only. */
export function resetSyncEngineForTests(): void {
  status = { running: false, lastSynced: 0, lastSyncedAt: null };
  inFlight = null;
  again = false;
  queryClient = null;
  unavailableDocs.clear();
  unavailableListeners.clear();
}
