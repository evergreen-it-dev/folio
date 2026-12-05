import { useEffect } from 'react';
import { Navigate, useLocation } from 'react-router';
import { useTranslation } from 'react-i18next';
import { TeamsGate } from './TeamsGate';
import { markTeamsEmbedded } from './teamsClient';

/** `/teams/tab?space=&page=` — the tab's contentUrl: sign in with Teams, then show the page in the chrome-less layout. */
export function TeamsTab() {
  const { search } = useLocation();
  const params = new URLSearchParams(search);
  const space = params.get('space') ?? '';
  const page = params.get('page') ?? '';
  const fallback = space && page ? `/s/${encodeURIComponent(space)}/p/${encodeURIComponent(page)}` : '/';
  return (
    <TeamsGate fallbackHref={fallback}>
      <EmbeddedRedirect to={space && page ? fallback : null} />
    </TeamsGate>
  );
}

function EmbeddedRedirect({ to }: { to: string | null }) {
  const { t } = useTranslation('app');
  useEffect(() => {
    markTeamsEmbedded();
  }, []);
  if (!to) return <div className="flex h-full items-center justify-center p-6 text-sm text-neutral-500">{t('teams.noPage')}</div>;
  // The marker is set in the effect above, which runs before this navigation lands on the Shell route.
  markTeamsEmbedded();
  return <Navigate to={to} replace />;
}
