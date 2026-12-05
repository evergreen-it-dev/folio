/**
 * The browser side of the Teams tab: TeamsJS start-up (with a timeout, so a page opened outside
 * Teams does not hang), single sign-on against POST /api/integrations/teams/sso, the "Connect
 * Folio account" fallback, theme following, and the marker that tells the Shell to draw the
 * chrome-less embedded layout.
 */
import { app, authentication } from '@microsoft/teams-js';
import { applyTheme } from '../../theme';

export const TEAMS_INIT_TIMEOUT_MS = 3000;
const EMBEDDED_KEY = 'folio:teams-embedded';

/** True once a Teams tab started in this browsing context (sessionStorage of the framed page). */
export function isTeamsEmbedded(): boolean {
  try {
    return sessionStorage.getItem(EMBEDDED_KEY) === '1';
  } catch {
    return false;
  }
}

export function markTeamsEmbedded(): void {
  try {
    sessionStorage.setItem(EMBEDDED_KEY, '1');
  } catch {
    /* storage can be blocked; the tab then shows the normal layout after navigating */
  }
}

let initialized: Promise<boolean> | null = null;

/** Starts TeamsJS; resolves false when there is no Teams host (outside Teams) or it does not answer in time. */
export function initTeams(): Promise<boolean> {
  initialized ??= new Promise<boolean>((resolve) => {
    const timer = setTimeout(() => resolve(false), TEAMS_INIT_TIMEOUT_MS);
    app
      .initialize()
      .then(async () => {
        clearTimeout(timer);
        await followTeamsTheme();
        resolve(true);
      })
      .catch(() => {
        clearTimeout(timer);
        resolve(false);
      });
  });
  return initialized;
}

export function themeFromTeams(theme: string | undefined): 'light' | 'dark' {
  return theme === 'dark' || theme === 'contrast' ? 'dark' : 'light';
}

async function followTeamsTheme(): Promise<void> {
  try {
    const ctx = await app.getContext();
    applyTheme(themeFromTeams(ctx.app.theme));
    app.registerOnThemeChangeHandler((theme) => applyTheme(themeFromTeams(theme)));
  } catch {
    /* keep the app's own theme */
  }
}

export type SignInResult =
  | { status: 'ok' }
  | { status: 'link_required'; connectUrl: string }
  | { status: 'error'; reason: 'token' | 'refused' | 'network' };

/** Asks Teams for a token and exchanges it for a Folio session cookie. `linkCode` completes a just-made link. */
export async function signInWithTeams(linkCode?: string): Promise<SignInResult> {
  let token: string;
  try {
    token = await authentication.getAuthToken();
  } catch {
    return { status: 'error', reason: 'token' };
  }
  try {
    const res = await fetch('/api/integrations/teams/sso', {
      method: 'POST',
      credentials: 'same-origin',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ token, ...(linkCode ? { linkCode } : {}) }),
    });
    if (res.ok) return { status: 'ok' };
    const body = (await res.json().catch(() => ({}))) as { error?: string; connectUrl?: string };
    if (res.status === 401 && body.error === 'link_required' && typeof body.connectUrl === 'string') return { status: 'link_required', connectUrl: body.connectUrl };
    return { status: 'error', reason: 'refused' };
  } catch {
    return { status: 'error', reason: 'network' };
  }
}

/** Opens the "Connect Folio" popup; resolves with the one-time code the popup hands back, or null when it was closed or failed. */
export async function connectFolioAccount(connectUrl: string): Promise<string | null> {
  try {
    const code = await authentication.authenticate({ url: connectUrl, width: 600, height: 700 });
    return typeof code === 'string' && code ? code : null;
  } catch {
    return null;
  }
}

/** Opens a URL outside the tab (Teams may ask the person first); a plain new tab when TeamsJS cannot. */
export async function openInBrowser(url: string): Promise<void> {
  try {
    await app.openLink(url);
  } catch {
    window.open(url, '_blank', 'noopener');
  }
}
