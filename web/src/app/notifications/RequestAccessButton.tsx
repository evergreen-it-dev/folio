import { useState } from 'react';
import { useMutation } from '@tanstack/react-query';
import { useTranslation } from 'react-i18next';
import { api, ApiError } from '../api';
import { useAuthOptional } from '../auth/AuthProvider';
import { useApiErrorText } from '../errorText';
import '../i18n/register';

function readSent(key: string): boolean {
  try {
    return sessionStorage.getItem(key) === '1';
  } catch {
    return false;
  }
}

/**
 * "Request sent" kept in sessionStorage: the server answers every request the same way (202) and no longer says
 * whether one is pending, so this tab is what remembers it across a reload. Memory only when storage is blocked.
 */
export function useRequestSent(scopeKey: string): [boolean, () => () => void] {
  const userId = useAuthOptional()?.user.id;
  // Scope storage per signed-in user so switching accounts in the same tab never inherits another user's "sent" state.
  const storageKey = userId ? `folio:access-request:${userId}:${scopeKey}` : null;
  const localKey = `${userId ?? ''}:${scopeKey}`;
  const [sentKey, setSentKey] = useState<string | null>(null);
  // Capture the active account and target at mutation start so a late response after an account switch marks only the caller's key.
  const captureSent = () => {
    const capturedStorageKey = storageKey;
    const capturedLocalKey = localKey;
    return () => {
      setSentKey(capturedLocalKey);
      if (!capturedStorageKey) return;
      try {
        sessionStorage.setItem(capturedStorageKey, '1');
      } catch {
        // Storage blocked (private mode, quota): the state lives as long as this screen.
      }
    };
  };
  return [sentKey === localKey || (storageKey !== null && readSent(storageKey)), captureSent];
}

/**
 * "Ask for access" on the "no access" / "not found or no access" screen
 * (routes/NoAccess.tsx) — for a space where the caller has no role (or that
 * may not exist: the server answers both the same way).
 *
 * After success the button is gone — a "request sent" line stays: a button
 * that looks unchanged after a press provokes pressing again and wondering
 * whether it got through.
 *
 * A 409 here is not an error but a separate state: "you already have access".
 * As raw error text it would look like a failure, while the only meaningful
 * action is to reload the page (the rights could have appeared a minute ago,
 * and the tab does not know about it).
 */
export function RequestAccessButton({ space }: { space: string }) {
  const { t } = useTranslation('app');
  const errorText = useApiErrorText();
  const [error, setError] = useState<string | null>(null);
  const [alreadyHasAccess, setAlreadyHasAccess] = useState(false);
  const [sent, captureSent] = useRequestSent(space);

  const send = useMutation({
    mutationFn: () => api.createAccessRequest(space),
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

  if (alreadyHasAccess) {
    return <p className="max-w-sm text-sm text-neutral-500 dark:text-neutral-400">{t('notifications.requestAccess.already')}</p>;
  }

  if (sent) {
    return <p className="max-w-sm text-sm text-neutral-500 dark:text-neutral-400">{t('notifications.requestAccess.sent')}</p>;
  }

  return (
    <div className="flex flex-col items-center gap-2">
      <button
        type="button"
        disabled={send.isPending}
        onClick={() => send.mutate()}
        className="rounded-md bg-blue-600 px-3 py-1.5 text-sm font-medium text-white hover:bg-blue-700 disabled:opacity-50"
      >
        {send.isPending ? t('notifications.requestAccess.sending') : t('notifications.requestAccess.action')}
      </button>
      {error && <p className="max-w-sm text-sm text-red-600 dark:text-red-400">{error}</p>}
    </div>
  );
}
