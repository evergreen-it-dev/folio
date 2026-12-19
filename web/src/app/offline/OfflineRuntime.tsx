import { useEffect, useRef, useSyncExternalStore } from 'react';
import { useQueryClient } from '@tanstack/react-query';
import { useTranslation } from 'react-i18next';
import { useToast } from '../ui/Toast';
import { startConnectivity, useConnectivity, type Connectivity } from './connectivity';
import { useAuthOptional } from '../auth/AuthProvider';
import { useUnprotectedEdits } from '../collabOffline';
import { isOfflineStoreBlocked, subscribeOfflineStoreBlocked } from './db';
import { setSyncOwner, startSyncEngine, useSyncStatus } from './syncEngine';
import { maintainOfflineReader } from './readerReady';
import { warmUpBoardEditor } from './warmUp';
import '../i18n/register';

/**
 * Mounted once, inside the signed-in shell: starts the connectivity probe
 * and the sync engine, and says out loud what the header pill shows
 * quietly — but only at the moment something CHANGES. Going offline, coming
 * back, and "your offline work is on the server now" are each worth one
 * toast; a connection that flaps between slow and fine is not, so
 * `degraded` is announced only when arriving from `online`, and never
 * un-announced.
 */
const WARM_UP_DELAY_MS = 4_000;

export function OfflineRuntime() {
  const { t } = useTranslation('app');
  const queryClient = useQueryClient();
  const showToast = useToast();
  const connectivity = useConnectivity();
  const sync = useSyncStatus();
  const previous = useRef<Connectivity>(connectivity);
  const announcedSync = useRef<number | null>(sync.lastSyncedAt);
  const warmedUp = useRef(false);
  const userId = useAuthOptional()?.user.id ?? null;
  const unprotected = useUnprotectedEdits();
  const storeBlocked = useSyncExternalStore(subscribeOfflineStoreBlocked, isOfflineStoreBlocked, () => false);

  // An older Folio tab still holds the offline database open and the update is waiting for it (it finishes by itself the
  // moment that tab is closed or reloaded). Say so once, but only if it takes long.
  useEffect(() => {
    if (!storeBlocked) return;
    const timer = window.setTimeout(() => showToast(t('offline.storageBlocked'), 'info'), 8_000);
    return () => window.clearTimeout(timer);
  }, [storeBlocked, showToast, t]);

  // Edits the server has not confirmed and that this browser is not keeping (local storage unavailable): say so, and
  // ask before an in-app link leaves the editor (closing the tab is covered by the editor's beforeunload prompt).
  useEffect(() => {
    if (!unprotected) return;
    showToast(t('offline.unprotected.warning'), 'info');
    const onClick = (event: MouseEvent) => {
      const link = (event.target as Element | null)?.closest?.('a[href]') as HTMLAnchorElement | null;
      if (!link || link.target === '_blank' || event.metaKey || event.ctrlKey || event.shiftKey || event.button !== 0) return;
      if (link.origin !== window.location.origin || link.pathname === window.location.pathname) return;
      if (!window.confirm(t('offline.unprotected.leave'))) {
        event.preventDefault();
        event.stopPropagation();
      }
    };
    document.addEventListener('click', onClick, true);
    return () => document.removeEventListener('click', onClick, true);
  }, [unprotected, showToast, t]);

  // The unsynced queue belongs to the confirmed account: switching accounts in one browser profile hides (and stops
  // syncing) the previous account's offline work until that account signs in again.
  useEffect(() => {
    setSyncOwner(userId);
  }, [userId]);

  useEffect(() => {
    void maintainOfflineReader();
    const stopConnectivity = startConnectivity();
    const stopEngine = startSyncEngine(queryClient);
    return () => {
      stopEngine();
      stopConnectivity();
    };
  }, [queryClient]);

  // A board can be created offline only if the board editor is already on
  // the device — see warmUp.ts. Once, a few seconds after the app has
  // settled, and only while the connection is good.
  useEffect(() => {
    if (connectivity !== 'online' || warmedUp.current) return;
    const timer = setTimeout(() => {
      warmedUp.current = true;
      void warmUpBoardEditor().then((done) => {
        // Not this time (a file did not arrive, the connection dropped):
        // the next change of state to `online` tries again.
        if (!done) warmedUp.current = false;
      });
    }, WARM_UP_DELAY_MS);
    return () => clearTimeout(timer);
  }, [connectivity]);

  useEffect(() => {
    const before = previous.current;
    previous.current = connectivity;
    if (before === connectivity) return;
    if (connectivity === 'offline') showToast(t('offline.toast.offline'), 'info');
    else if (before === 'offline') showToast(t('offline.toast.online'), 'info');
    else if (connectivity === 'degraded' && before === 'online') showToast(t('offline.toast.degraded'), 'info');
  }, [connectivity, showToast, t]);

  useEffect(() => {
    if (sync.lastSyncedAt === null || sync.lastSyncedAt === announcedSync.current) return;
    announcedSync.current = sync.lastSyncedAt;
    showToast(t('offline.toast.synced', { count: sync.lastSynced }), 'info');
  }, [sync.lastSyncedAt, sync.lastSynced, showToast, t]);

  return null;
}
