import { useEffect, useMemo } from 'react';
import type { UseQueryResult } from '@tanstack/react-query';
import type { AuthState } from '@shared/contracts';
import { UNAUTHORIZED_EVENT } from '../api';
import { getConnectivity, subscribeConnectivity } from './connectivity';
import { clearOfflineReaderAccount, setOfflineReaderAccount } from './savedDocuments';
import { verifyOfflineDocuments } from './readerAccess';
import { storedDirtyKeys } from './dirtyDocs';
import { storedLocalKeys } from './localPages';
import { dropLeftoverCopies } from './ydocPersistence';
import { keepPageListsOf } from '../pageLists';

/** The longest the reload waits for local storage; a blocked database must not keep the old document alive. */
const RELOAD_WAIT_MS = 3_000;

/** The first account confirmed in this document. Every cache in memory may hold what only that account can read. */
let documentAccount: string | undefined;

/** Tests only: what loading the document again does. */
export function resetDocumentAccountForTests(): void {
  documentAccount = undefined;
}

async function waitingCopies(): Promise<Set<string> | null> {
  const [dirty, local] = await Promise.all([storedDirtyKeys(), storedLocalKeys()]);
  return dirty && local && new Set([...dirty, ...local]);
}

/**
 * Follow server-confirmed account changes on the gated app and on the independent invite/sign-out surface.
 * `true`: the account of this document is gone. Draw nothing of it; the document is about to be loaded again.
 */
export function useOfflineReaderSession(auth: UseQueryResult<AuthState>): boolean {
  const { data, isFetchedAfterMount, isSuccess, dataUpdatedAt, refetch } = auth;
  const account = data?.user?.id;
  // A connection failure or a cached result initially supplied by another route cannot select a device account.
  const confirmed = isFetchedAfterMount && isSuccess && data ? (data.user === null ? null : account) : undefined;
  // While rendering, because the components below read their list when they are first drawn.
  const user = data ? (account ?? null) : undefined;
  useMemo(() => user !== undefined && keepPageListsOf(user), [user]);
  const ended = confirmed !== undefined && documentAccount !== undefined && confirmed !== documentAccount;
  useEffect(() => {
    if (confirmed === undefined) return;
    if (confirmed) documentAccount ??= confirmed;
    if (ended) {
      // Reading the queue last lets the entries of the editors that just closed reach the disk first.
      const stored = setOfflineReaderAccount(confirmed).catch(() => {}).then(storedDirtyKeys).catch(() => {});
      void Promise.race([stored, new Promise((resolve) => setTimeout(resolve, RELOAD_WAIT_MS))]).then(() => window.location.reload());
      return;
    }
    void dropLeftoverCopies(confirmed, waitingCopies).catch(() => {});
    const controller = new AbortController();
    void setOfflineReaderAccount(confirmed).then(() => {
      if (confirmed && !controller.signal.aborted) return verifyOfflineDocuments(confirmed, controller.signal);
    }).catch(() => { /* The online wiki also runs in browsers with local storage disabled. */ });
    return () => controller.abort();
  }, [confirmed, ended, dataUpdatedAt]);

  useEffect(() => {
    function unauthorized() {
      if (account) void clearOfflineReaderAccount(account).catch(() => {});
      void refetch();
    }
    // React Query already handles browser reconnects. Folio can also detect a server
    // returning while the interface stays up. Join an auth read already in flight.
    let previous = getConnectivity();
    const unsubscribe = subscribeConnectivity(() => {
      const current = getConnectivity();
      const restored = previous === 'offline' && current !== 'offline';
      previous = current;
      if (restored) void refetch({ cancelRefetch: false });
    });
    window.addEventListener(UNAUTHORIZED_EVENT, unauthorized);
    return () => {
      window.removeEventListener(UNAUTHORIZED_EVENT, unauthorized);
      unsubscribe();
    };
  }, [account, refetch]);
  return ended;
}
