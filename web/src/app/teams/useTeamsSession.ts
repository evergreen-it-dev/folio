import { useCallback, useEffect, useState } from 'react';
import { connectFolioAccount, initTeams, signInWithTeams, type SignInResult } from './teamsClient';

export type TeamsSessionState =
  | { phase: 'starting' }
  | { phase: 'outside' }
  | { phase: 'link'; connectUrl: string; failed: boolean }
  | { phase: 'error'; reason: 'token' | 'refused' | 'network' }
  | { phase: 'ready' };

/** TeamsJS start-up + single sign-on, with the account-linking fallback. `connect` is the button's action. */
export function useTeamsSession(): { state: TeamsSessionState; connect: () => void; retry: () => void } {
  const [state, setState] = useState<TeamsSessionState>({ phase: 'starting' });
  const [attempt, setAttempt] = useState(0);

  const apply = useCallback((result: SignInResult) => {
    if (result.status === 'ok') setState({ phase: 'ready' });
    else if (result.status === 'link_required') setState({ phase: 'link', connectUrl: result.connectUrl, failed: false });
    else setState({ phase: 'error', reason: result.reason });
  }, []);

  useEffect(() => {
    let cancelled = false;
    setState({ phase: 'starting' });
    void (async () => {
      if (!(await initTeams())) {
        if (!cancelled) setState({ phase: 'outside' });
        return;
      }
      const result = await signInWithTeams();
      if (!cancelled) apply(result);
    })();
    return () => {
      cancelled = true;
    };
  }, [attempt, apply]);

  const connect = useCallback(() => {
    if (state.phase !== 'link') return;
    const { connectUrl } = state;
    void (async () => {
      const code = await connectFolioAccount(connectUrl);
      if (!code) {
        setState({ phase: 'link', connectUrl, failed: true });
        return;
      }
      apply(await signInWithTeams(code));
    })();
  }, [state, apply]);

  return { state, connect, retry: () => setAttempt((n) => n + 1) };
}
