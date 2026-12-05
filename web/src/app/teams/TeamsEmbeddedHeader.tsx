import { useTranslation } from 'react-i18next';
import { openInBrowser } from './teamsClient';

/** The only chrome of the Teams tab: the page title and a way out to the full app. */
export function TeamsEmbeddedHeader({ title }: { title?: string }) {
  const { t } = useTranslation('app');
  const open = () => void openInBrowser(`${window.location.origin}${window.location.pathname}${window.location.search}${window.location.hash}`);
  return (
    <header className="flex h-10 shrink-0 items-center gap-3 border-b border-neutral-200 px-3 text-sm dark:border-neutral-800">
      <span className="min-w-0 flex-1 truncate font-medium text-neutral-900 dark:text-neutral-100">{title ?? ''}</span>
      <button type="button" onClick={open} className="shrink-0 text-xs text-neutral-500 underline-offset-2 hover:underline dark:text-neutral-400">
        {t('teams.openInBrowser')}
      </button>
    </header>
  );
}
