import { useState } from 'react';
import { useMutation } from '@tanstack/react-query';
import { useTranslation } from 'react-i18next';
import { api, ApiError } from '../api';
import { useApiErrorText } from '../errorText';
import { useRequestSent } from './RequestAccessButton';
import '../i18n/register';

const BUTTON = 'rounded-md bg-blue-600 px-3 py-1.5 text-sm font-medium text-white hover:bg-blue-700 disabled:opacity-50';
const NOTE = 'max-w-sm text-sm text-neutral-500 dark:text-neutral-400';

/**
 * "Request access" for ONE restricted page, on the "no access" screen (routes/NoAccess.tsx) — for a person who has
 * a role in the space but is shut out by the page's restriction, or whose page answered 404 (it may not exist). The
 * request goes to the owner of the restriction. Asking the server whether a request is pending would tell a restricted
 * page from a missing one, so "request sent" is remembered by this tab only.
 */
export function RequestPageAccessButton({ space, pageId }: { space: string; pageId: string }) {
  const { t } = useTranslation('app');
  const errorText = useApiErrorText();
  const [error, setError] = useState<string | null>(null);
  const [alreadyHasAccess, setAlreadyHasAccess] = useState(false);
  const [sent, captureSent] = useRequestSent(`${space}:${pageId}`);

  const send = useMutation({
    mutationFn: () => api.createAccessRequest(space, pageId),
    onMutate: () => {
      setError(null);
      setAlreadyHasAccess(false);
      return captureSent();
    },
    onSuccess: (_data, _vars, commitSent) => commitSent?.(),
    onError: (err) => {
      if (err instanceof ApiError && err.status === 409) {
        setAlreadyHasAccess(true);
        return;
      }
      setError(errorText(err, 'notifications.requestAccess.failed'));
    },
  });

  if (alreadyHasAccess) return <p className={NOTE}>{t('notifications.requestAccess.pageAlready')}</p>;
  if (sent) return <p className={NOTE}>{t('notifications.requestAccess.pageSent')}</p>;
  return (
    <div className="flex flex-col items-center gap-2">
      <button type="button" disabled={send.isPending} onClick={() => send.mutate()} className={BUTTON}>
        {send.isPending ? t('notifications.requestAccess.sending') : t('notifications.requestAccess.action')}
      </button>
      {error && <p className="max-w-sm text-sm text-red-600 dark:text-red-400">{error}</p>}
    </div>
  );
}

/**
 * "Give myself access" for an instance admin on a restricted page: a recorded grant (space access log), then the
 * page is opened again. There is no admin bypass, so this is the only way in besides being added by the owner.
 */
export function GiveMyselfAccessButton({ pageId, onDone }: { pageId: string; onDone?: () => void }) {
  const { t } = useTranslation('app');
  const errorText = useApiErrorText();
  const [error, setError] = useState<string | null>(null);
  // The server answers 404 when the page does not exist (a page that is only hidden would have been granted): the flow
  // ends here on a plain "not found" instead of a button that can never work.
  const [notFound, setNotFound] = useState(false);
  const grant = useMutation({
    mutationFn: () => api.selfGrantPageAccess(pageId),
    onMutate: () => setError(null),
    onSuccess: () => (onDone ?? (() => window.location.reload()))(),
    onError: (err) => {
      if (err instanceof ApiError && err.status === 404) {
        setNotFound(true);
        return;
      }
      setError(errorText(err, 'notifications.requestAccess.selfGrantFailed'));
    },
  });
  if (notFound) return <p className={NOTE}>{t('notifications.requestAccess.selfGrantNotFound')}</p>;
  return (
    <div className="flex flex-col items-center gap-2">
      <button type="button" disabled={grant.isPending} onClick={() => grant.mutate()} className={BUTTON}>
        {grant.isPending ? t('notifications.requestAccess.selfGranting') : t('notifications.requestAccess.selfGrant')}
      </button>
      {error && <p className="max-w-sm text-sm text-red-600 dark:text-red-400">{error}</p>}
    </div>
  );
}
