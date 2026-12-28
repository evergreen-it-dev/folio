/**
 * Server pages that hold edits the server has not seen: typed while the
 * socket was down, kept in the page's y-indexeddb database.
 *
 * An OPEN page needs no bookkeeping — its own session syncs the moment the
 * socket is back. This list is for the other case: the tab was closed (or
 * the page navigated away from) while still offline. Nobody may ever open
 * that page again, so the sync engine walks this list when the network
 * returns and flushes each one through a headless session.
 *
 * Marked by a session on its first local edit made while disconnected,
 * cleared by whoever confirms the sync (the session itself, or the engine).
 */
import { useSyncExternalStore } from 'react';
import { memoryStore, openStore, type KeyValueStore } from './db';

export type DirtyKind = 'doc' | 'board';

export interface DirtyDoc {
  pageId: string;
  kind: DirtyKind;
  space: string;
  since: string;
  /**
   * The account the unsynced edits belong to (user id). One browser profile can host several accounts, each with its
   * own draft of the same page: the queue entry and the Yjs copy are both keyed by owner + page, so they live side by
   * side and each syncs under its own account. Absent on entries written before owners existed: those are kept aside
   * (see listUnclaimedDirtyDocs) and their copy stays under the old, owner-less database name.
   */
  owner?: string;
  /** Storage key of an owned entry (`owner:pageId`); the IndexedDB key path of the `dirty2` store. */
  key?: string;
  /**
   * An owned entry written before copies were keyed by owner: its Yjs copy is still under the old name and is moved
   * under the owner's name the first time the owner's session or the sync engine needs it.
   */
  legacyCopy?: true;
}

/** The confirmed signed-in user; null until known and after sign-out. Entries of any other owner are invisible. */
let currentOwner: string | null = null;

/** Owned entries (`dirty2`, keyed by owner + page) and the old owner-less store (`dirty`, keyed by page). */
let ownedStore: KeyValueStore<DirtyDoc> = openStore<DirtyDoc>('dirty2', (doc) => doc.key!);
let legacyStore: KeyValueStore<DirtyDoc> = openStore<DirtyDoc>('dirty', (doc) => doc.pageId);
const docs = new Map<string, DirtyDoc>();
const listeners = new Set<() => void>();
let snapshot: readonly DirtyDoc[] = [];
let ready: Promise<void> | null = null;
let loaded = false;

const keyOf = (pageId: string, owner: string | undefined): string => `${owner ?? ''}:${pageId}`;
const keyOfDoc = (doc: DirtyDoc): string => keyOf(doc.pageId, doc.owner);

function ownedByCurrent(doc: DirtyDoc): boolean {
  return currentOwner !== null && doc.owner === currentOwner;
}

function currentEntry(pageId: string): DirtyDoc | undefined {
  return currentOwner === null ? undefined : docs.get(keyOf(pageId, currentOwner));
}

function persist(doc: DirtyDoc): Promise<void> {
  return doc.owner !== undefined ? ownedStore.put({ ...doc, key: keyOfDoc(doc) }) : legacyStore.put(doc);
}

function unpersist(doc: DirtyDoc): Promise<void> {
  return doc.owner !== undefined ? ownedStore.delete(keyOfDoc(doc)) : legacyStore.delete(doc.pageId);
}

function publish(): void {
  snapshot = [...docs.values()].filter(ownedByCurrent);
  for (const listener of [...listeners]) listener();
}

export function dirtyDocsReady(): Promise<void> {
  ready ??= Promise.all([ownedStore.getAll(), legacyStore.getAll()])
    .then(([owned, old]) => {
      for (const doc of owned) {
        const key = keyOfDoc(doc);
        // Keep a newly queued edit when a startup read finishes after that edit.
        // An older pending migration must still protect the legacy source.
        if (!docs.has(key) || doc.legacyCopy) docs.set(key, doc);
      }
      for (const doc of old) {
        if (doc.owner === undefined) {
          docs.set(keyOfDoc(doc), doc);
          continue;
        }
        // Written by the previous version: owned, but keyed by page alone and with its copy under the old name.
        const key = keyOfDoc(doc);
        // A tab may have edited the new copy before the legacy read completed.
        // Keep that entry's identity *and* the claim on the old bytes until both copies merge.
        const migrated: DirtyDoc = { ...(docs.get(key) ?? doc), legacyCopy: true };
        docs.set(key, migrated);
        void persist(migrated).then(() => (ownedStore.isDurable?.() === false ? undefined : legacyStore.delete(doc.pageId)));
      }
      loaded = true;
      publish();
    })
    .catch((error) => {
      // eslint-disable-next-line no-console
      console.warn('[offline] could not read the unsynced-pages list:', error);
    });
  return ready;
}

/** `owner:pageId` of every account's entries as they are on disk now (other tabs write too). `null`: the disk cannot tell. */
export async function storedDirtyKeys(): Promise<string[] | null> {
  const stored = (await Promise.all([ownedStore.getAll(), legacyStore.getAll()])).flat();
  return ownedStore.isDurable?.() === false || legacyStore.isDurable?.() === false ? null : stored.map(keyOfDoc);
}

/** An empty fallback store is not evidence that a draft has no owner. */
export function dirtyOwnershipKnown(owner: string | null = currentOwner): boolean {
  return currentOwner === owner && loaded && legacyStore.isDurable?.() !== false && ownedStore.isDurable?.() !== false;
}

export function dirtyDocsLoaded(): boolean {
  return loaded;
}

/** The CURRENT account's unsynced copy of this page: another account's draft of the same page does not count. */
export function isDocDirty(pageId: string): boolean {
  return currentEntry(pageId) !== undefined;
}

/** Only the current account's entries. */
export function listDirtyDocs(): readonly DirtyDoc[] {
  return snapshot;
}

/** The current account's entry for this page, when it still has its copy under the old (owner-less) name. */
export function hasLegacyCopy(pageId: string, owner: string | null = currentOwner): boolean {
  return currentOwner === owner && currentEntry(pageId)?.legacyCopy === true;
}

/** Any account's entry for this page that still has a claim on the old-name copy (no owner, or not yet moved). */
export function hasPendingLegacyOwner(pageId: string): boolean {
  return [...docs.values()].some((d) => d.pageId === pageId && (d.owner === undefined || d.legacyCopy === true));
}

export function markCopyMigrated(pageId: string): void {
  const doc = currentEntry(pageId);
  if (!doc?.legacyCopy) return;
  const next: DirtyDoc = { ...doc };
  delete next.legacyCopy;
  docs.set(keyOfDoc(next), next);
  publish();
  void persist(next);
}

/** Entries from before owners existed: invisible to everyone, never deleted, adopted by an editor of the page. */
export function listUnclaimedDirtyDocs(): readonly DirtyDoc[] {
  return [...docs.values()].filter((doc) => doc.owner === undefined);
}

/**
 * The current account adopts an owner-less entry (its copy has already been moved under the account's name). If the
 * account already has an entry for the page, that one stays and the owner-less one is dropped.
 */
export function claimDirtyDoc(pageId: string): void {
  const doc = docs.get(keyOf(pageId, undefined));
  if (!doc || currentOwner === null) return;
  docs.delete(keyOfDoc(doc));
  const next = currentEntry(pageId) ?? { ...doc, owner: currentOwner };
  docs.set(keyOfDoc(next), next);
  // An existing in-memory entry may still be waiting for its own write.
  void persist(next).then(() => (ownedStore.isDurable?.() === false ? undefined : unpersist(doc)));
  publish();
}

/** Removes the current account's entry for this page whatever its state: only an explicit Discard calls this. */
export function dropDirtyDoc(pageId: string): void {
  const doc = currentEntry(pageId);
  if (!doc) return;
  docs.delete(keyOfDoc(doc));
  publish();
  void unpersist(doc);
}

/** Who the visible queue belongs to. Switching accounts hides the previous account's entries (they stay on disk). */
export function setDirtyOwner(userId: string | null): void {
  if (currentOwner === userId) return;
  currentOwner = userId;
  publish();
}

/** Hand a newly created page to the server-page queue before retiring its local record.
 * POST acknowledges the page id, including on replay. It cannot acknowledge subsequent editor updates.
 */
export async function queueCreatedPage(pageId: string, kind: DirtyKind, space: string, owner: string): Promise<boolean> {
  if (currentOwner !== owner || !loaded) return false;
  const entry = currentEntry(pageId) ?? { pageId, kind, space, owner, since: new Date().toISOString() };
  await persist(entry);
  if (ownedStore.isDurable?.() === false) return false;
  docs.set(keyOfDoc(entry), entry);
  publish();
  return currentOwner === owner;
}

/** Idempotent and cheap: a session calls this on every local update made while disconnected. */
export function markDocDirty(pageId: string, kind: DirtyKind, space: string, owner = currentOwner): void {
  if (docs.has(keyOf(pageId, owner ?? undefined))) return;
  const doc: DirtyDoc = { pageId, kind, space, since: new Date().toISOString(), ...(owner !== null ? { owner } : {}) };
  docs.set(keyOfDoc(doc), doc);
  publish();
  // A pre-load write must not overwrite an existing legacyCopy claim in dirty2.
  if (loaded) void persist(doc);
  else void dirtyDocsReady().then(() => {
    if (docs.get(keyOfDoc(doc)) === doc) return persist(doc);
  });
}

export function markDocClean(pageId: string, owner = currentOwner): void {
  if (owner !== currentOwner) return;
  // Only the current account's own entry: another account's draft of this page is none of this session's business.
  const doc = currentEntry(pageId);
  if (!doc) return;
  // The old-name copy has not been moved yet: this entry is what keeps it findable, and the server may only have
  // confirmed an empty document. It goes away once the copy has moved and been synced.
  if (doc.legacyCopy) return;
  docs.delete(keyOfDoc(doc));
  publish();
  void unpersist(doc);
}

export function subscribeDirtyDocs(listener: () => void): () => void {
  listeners.add(listener);
  return () => listeners.delete(listener);
}

export function useDirtyDocs(): readonly DirtyDoc[] {
  return useSyncExternalStore(
    subscribeDirtyDocs,
    () => snapshot,
    () => snapshot,
  );
}

/** Tests only. The queue starts as a signed-in test user's, so tests that do not care about accounts need no setup. */
export function resetDirtyDocsForTests(legacy?: KeyValueStore<DirtyDoc>, owner: string | null = 'test-user', owned?: KeyValueStore<DirtyDoc>): void {
  legacyStore = legacy ?? openStore<DirtyDoc>('dirty', (doc) => doc.pageId);
  ownedStore = owned ?? (legacy ? memoryStore<DirtyDoc>((doc) => doc.key!) : openStore<DirtyDoc>('dirty2', (doc) => doc.key!));
  docs.clear();
  ready = null;
  loaded = legacy === undefined;
  currentOwner = owner;
  publish();
}
