import type { ReactNode } from 'react';
import { useTranslation } from 'react-i18next';
import { useTeamsSession } from './useTeamsSession';

function Center({ children }: { children: ReactNode }) {
  return (
    <div className="flex h-full flex-col items-center justify-center gap-3 bg-white p-6 text-center text-sm text-neutral-600 dark:bg-neutral-950 dark:text-neutral-300">
      {children}
    </div>
  );
}

const BUTTON = 'rounded-md bg-neutral-900 px-3 py-1.5 text-sm font-medium text-white hover:bg-neutral-700 dark:bg-neutral-100 dark:text-neutral-900 dark:hover:bg-neutral-300';

/** Renders `children` once the Teams single sign-on has produced a session; otherwise the matching short message. */
export function TeamsGate({ children, fallbackHref }: { children: ReactNode; fallbackHref: string }) {
  const { t } = useTranslation('app');
  const { state, connect, retry } = useTeamsSession();

  switch (state.phase) {
    case 'ready':
      return <>{children}</>;
    case 'starting':
      return <Center>{t('teams.connecting')}</Center>;
    case 'outside':
      return (
        <Center>
          <h1 className="text-base font-semibold text-neutral-900 dark:text-neutral-100">{t('teams.outsideTitle')}</h1>
          <p>{t('teams.outsideBody')}</p>
          <a className="underline underline-offset-2" href={fallbackHref}>
            {t('teams.openFolio')}
          </a>
        </Center>
      );
    case 'link':
      return (
        <Center>
          <h1 className="text-base font-semibold text-neutral-900 dark:text-neutral-100">{t('teams.connectTitle')}</h1>
          <p className="max-w-sm">{t('teams.connectBody')}</p>
          {state.failed && <p className="text-red-600 dark:text-red-400">{t('teams.connectFailed')}</p>}
          <button type="button" className={BUTTON} onClick={connect}>
            {t('teams.connectButton')}
          </button>
        </Center>
      );
    case 'error':
      return (
        <Center>
          <p>{state.reason === 'token' ? t('teams.errorConsent') : t('teams.error')}</p>
          <button type="button" className={BUTTON} onClick={retry}>
            {t('teams.retry')}
          </button>
        </Center>
      );
  }
}
