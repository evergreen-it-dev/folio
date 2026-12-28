/**
 * Framing policy of the SPA shell (index.html). The authenticated app may be framed only by
 * itself and by Microsoft Teams / Microsoft 365 hosts (the Teams tab): the Teams session cookie is
 * SameSite=None; Partitioned, so without this any page nested under a Microsoft top-level site
 * could frame Folio and clickjack it. `frame-ancestors` checks the WHOLE ancestor chain, so
 * evil.com anywhere above the frame is refused.
 *
 * Left alone: public sites (their own host or /public/<slug>) and /share/* links, which
 * publishers embed on purpose. The client loads a new document when it leaves those for the app
 * (web/src/app/App.tsx), because the policy belongs to the document. Artifacts and routes with
 * their own headers never reach the shell.
 */
import { PUBLIC_SITE_PATH_PREFIX } from '../shared/contracts.js';
import { TEAMS_FRAME_ANCESTORS } from './integrations/chat/teams.js';

// `/share` without a token is no share link: the client opens the signed-in app there.
const UNFRAMED_PATH = new RegExp(`^(?:${PUBLIC_SITE_PATH_PREFIX}(?:/|$)|/share/[^/])`);

/** The Content-Security-Policy value for a shell response, or undefined when the route keeps the default. */
export function appShellFramingCsp(pathname: string, publicSite: unknown): string | undefined {
  if (publicSite || UNFRAMED_PATH.test(pathname)) return undefined;
  return TEAMS_FRAME_ANCESTORS;
}
