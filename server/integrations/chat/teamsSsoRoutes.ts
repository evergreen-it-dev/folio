/**
 * POST /api/integrations/teams/sso — the Teams tab signs in with the Entra token TeamsJS gave it
 * (validated and mapped in teamsSso.ts). Public scope: the token is the credential.
 *
 *   body { token, linkCode? }
 *   200 { ok: true, user }            + a Teams-tab session cookie (session.setTeamsSessionCookie)
 *   401 { error: 'invalid_token' }
 *   401 { error: 'link_required', connectUrl }   the person is not linked yet. `connectUrl` is the
 *       ordinary "Connect Folio" sign-in URL with a ticket for THIS Entra user (the token proved
 *       who they are); the tab opens it with authentication.authenticate(), gets a one-time code
 *       from the popup and calls this endpoint again with it as `linkCode`.
 * No matching by email, ever.
 */
import type { FastifyInstance } from 'fastify';
import { z } from 'zod';
import * as session from '../../auth/session.js';
import * as authStore from '../../auth/store.js';
import { recordAudit } from '../../audit.js';
import { issuerFor } from '../../oauth/routes.js';
import { teamsConfig } from './config.js';
import { completeTeamsLink } from './links.js';
import { signTicket } from './ticket.js';
import { teamsConnectUrl } from './teams.js';
import { mapTeamsUser, verifyTeamsSsoToken } from './teamsSso.js';

const bodySchema = z.object({ token: z.string().max(8192), linkCode: z.string().min(1).max(200).optional() });

const hits = new Map<string, number[]>();
function limited(ip: string): boolean {
  const now = Date.now();
  const recent = (hits.get(ip) ?? []).filter((t) => t > now - 60_000);
  recent.push(now);
  hits.set(ip, recent);
  if (hits.size > 5000) hits.clear();
  return recent.length > 60;
}
export function __resetTeamsSsoRateLimitForTests(): void {
  hits.clear();
}

export function registerTeamsSsoRoutes(app: FastifyInstance): void {
  app.post('/api/integrations/teams/sso', async (request, reply) => {
    reply.header('cache-control', 'no-store');
    const cfg = teamsConfig();
    if (!cfg?.ssoAppId) return reply.status(404).send({ error: 'not found' });
    // Login CSRF: the endpoint sets a SameSite=None session cookie, so only this instance's own page may call it.
    if (!session.teamsOriginAllowed(request.headers.origin, request.headers.host)) return reply.status(403).send({ error: 'cross-origin request refused' });
    if (limited(request.ip)) return reply.status(429).send({ error: 'too many requests' });
    const parsed = bodySchema.safeParse(request.body);
    if (!parsed.success) return reply.status(400).send({ error: 'bad request' });
    const base = issuerFor(request);
    const result = await verifyTeamsSsoToken(parsed.data.token, { appId: cfg.ssoAppId, tenantId: cfg.tenantId }, new URL(base).host);
    if (!result.ok) {
      request.log.info({ reason: result.reason }, 'teams sso refused');
      return reply.status(401).send({ error: 'invalid_token' });
    }
    const { claims } = result;
    if (parsed.data.linkCode) {
      await completeTeamsLink(parsed.data.linkCode, { tenantId: claims.tenantId, platformUserId: claims.oid, platformUserName: claims.name });
    }
    const user = await mapTeamsUser(claims);
    if (!user) {
      const ticket = signTicket({ tenantId: claims.tenantId, platformUserId: claims.oid, platformUserName: claims.name });
      return reply.status(401).send({ error: 'link_required', connectUrl: teamsConnectUrl(base, ticket) });
    }
    const created = await authStore.createSession(user.id, { userAgent: request.headers['user-agent'], ip: request.ip }, { teams: true });
    session.setTeamsSessionCookie(reply, created.token);
    recordAudit(user.id, 'auth.teams_sso', claims.oid);
    return { ok: true, user: { id: user.id, name: user.name } };
  });
}
