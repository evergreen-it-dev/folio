/**
 * Agent write mode, REST side: the twin of server/mcpReviewGuard.ts for API tokens.
 *
 * In a space set to `review`, a token may not write over REST what the review queue does not cover. One
 * `preHandler` on the protected scope (server/protectedRoutes.ts) refuses a token write whose route pattern resolves
 * to a space (`:space`, `/api/pages/:id`, `/api/tables/:pageId`) in review mode, unless the route is exempt below.
 * Every non-safe route of the scope must be one or the other: `assertRouteClassified` (an `onRoute` hook) stops the
 * server from starting on a route that is neither.
 *
 * Cookie sessions (people) are never affected.
 */
import type { FastifyRequest } from 'fastify';
import type { User } from '../shared/contracts.js';
import * as session from './auth/session.js';
import * as proposals from './proposals.js';
import * as storage from './storage.js';

/**
 * Why a route is left to its handler:
 * - `handler`: the handler runs the review check itself, after its own access checks (404/403 first);
 * - `direct-by-design`: does not change what a page says (comments, templates) or only syncs git;
 * - `not-content`: operational state beside the page, not its content (the shared timer, an artifact's own saved state, server/artifact/state.ts);
 * - `read-only`: a POST that writes nothing;
 * - `cookie-only`: refused to every token ("not available via API token"), so the review message would hide that;
 * - `new-space`: creates a space, which starts in direct mode.
 */
export type ReviewExemptReason = 'handler' | 'direct-by-design' | 'not-content' | 'read-only' | 'cookie-only' | 'new-space';

/** `"METHOD url"` (the Fastify route pattern) → why the hook lets it through. */
export const REVIEW_EXEMPT_ROUTES: ReadonlyMap<string, ReviewExemptReason> = new Map<string, ReviewExemptReason>([
  // handler
  ['POST /api/pages', 'handler'],
  ['PUT /api/pages/:id', 'handler'],
  ['POST /api/pages/:id/restore/:sha', 'handler'],
  ['POST /api/pages/:id/copy', 'handler'],
  ['POST /api/trash/:id/restore', 'handler'],
  ['DELETE /api/trash/:id', 'handler'],
  ['DELETE /api/trash', 'handler'],
  ['POST /api/import/confluence', 'handler'],
  ['POST /api/spaces/:space/git/resolve-conflict', 'handler'],
  // direct-by-design
  ['POST /api/pages/from-template', 'direct-by-design'],
  ['POST /api/pages/:id/make-template', 'direct-by-design'],
  ['POST /api/pages/:id/comments', 'direct-by-design'],
  ['POST /api/comment-threads/:threadId/comments', 'direct-by-design'],
  ['PATCH /api/comments/:commentId', 'direct-by-design'],
  ['DELETE /api/comments/:commentId', 'direct-by-design'],
  ['PATCH /api/comment-threads/:threadId', 'direct-by-design'],
  ['POST /api/spaces/:space/sync', 'direct-by-design'],
  // not-content
  ['POST /api/pages/:id/timer', 'not-content'],
  ['POST /api/spaces/:space/timer', 'not-content'],
  ['PUT /api/pages/:id/artifact/state', 'not-content'],
  // read-only
  ['POST /api/pages/validate-recents', 'read-only'],
  ['POST /api/spaces/:space/base/preview', 'read-only'],
  ['POST /api/tables/:pageId/infer', 'read-only'],
  ['POST /api/git/branches', 'read-only'],
  // new-space
  ['POST /api/spaces', 'new-space'],
  // cookie-only: session.requireCookieAuth in the handler (or its guard), checked by the probe in reviewModeRest.test.ts
  ...cookieOnly(
    // routes.ts
    'POST /api/invite/:token/accept-existing',
    'PATCH /api/admin/spaces/:space',
    'DELETE /api/admin/spaces/:space',
    'POST /api/spaces/:space/git/reset-to-remote',
    'POST /api/spaces/:space/connect-git',
    'PUT /api/spaces/:space/git/token',
    'PATCH /api/spaces/:space/scan-settings',
    'POST /api/pages/:id/access/self-grant',
    'PUT /api/pages/:id/access',
    'POST /api/pages/:id/files',
    'POST /api/spaces/:space/files/release',
    'POST /api/admin/spaces/:space/file-upgrade',
    'DELETE /api/pages/:id/files',
    'POST /api/pages/:id/shares',
    'PATCH /api/shares/:id',
    'DELETE /api/shares/:id',
    'POST /api/invites',
    'DELETE /api/invites/:id',
    // auth/routes.ts, auth/sessionRoutes.ts
    'POST /api/auth/logout',
    'POST /api/users',
    'PATCH /api/users/:id',
    'POST /api/users/:id/confirm-email',
    'PUT /api/spaces/:space/members/:identifier',
    'DELETE /api/spaces/:space/members/:identifier',
    'POST /api/me/tokens',
    'DELETE /api/me/tokens/:id',
    'POST /api/me/git-credentials',
    'DELETE /api/me/git-credentials/:id',
    'POST /api/me/confluence-credentials',
    'DELETE /api/me/confluence-credentials/:id',
    'DELETE /api/me/sessions/:id',
    'POST /api/me/sessions/revoke-others',
    'DELETE /api/users/:id/sessions/:sessionId',
    'DELETE /api/users/:id/sessions',
    // access/routes.ts, groups/routes.ts
    'POST /api/access/bulk',
    'PATCH /api/spaces/:space',
    'POST /api/groups',
    'PATCH /api/groups/:id',
    'DELETE /api/groups/:id',
    'POST /api/groups/:id/members',
    'PUT /api/groups/:id/members/:userId',
    'DELETE /api/groups/:id/members/:userId',
    'PUT /api/spaces/:space/groups/:groupId',
    'DELETE /api/spaces/:space/groups/:groupId',
    // space settings: publicSiteRoutes.ts, spaceAppearanceRoutes.ts, propertiesRoutes.ts, export/routes.ts, proposalsRoutes.ts
    'PUT /api/spaces/:space/public-settings',
    'PUT /api/spaces/:space/appearance',
    'POST /api/spaces/:space/appearance/assets',
    'DELETE /api/spaces/:space/appearance/assets/:name',
    'PUT /api/spaces/:space/property-types',
    'PUT /api/spaces/:space/export-settings',
    'PATCH /api/spaces/:space/agent-settings',
    'PATCH /api/spaces/:space/journal-settings',
    'POST /api/proposals/:id/decision',
    // trash/routes.ts, notifications/routes.ts, integrations/chat/routes.ts
    'PUT /api/trash/settings',
    'POST /api/access-requests',
    'POST /api/notifications/read',
    'POST /api/access-requests/:id/decision',
    'DELETE /api/me/chat-links/:id',
    'DELETE /api/admin/integrations/chat/links/:id',
    // assistant/routes.ts
    'PUT /api/assistant/settings/model',
    'POST /api/assistant/settings/check',
    'PUT /api/assistant/settings/key',
    'DELETE /api/assistant/settings/key',
    'PUT /api/assistant/settings/providers/:provider/key',
    'DELETE /api/assistant/settings/providers/:provider/key',
    'POST /api/assistant/settings/providers/codex/login',
    'DELETE /api/assistant/settings/providers/codex/login',
    'POST /api/assistant/settings/providers/:provider/check',
    'POST /api/assistant/settings/providers/openai/models',
    'PUT /api/spaces/:space/assistant-key',
    'DELETE /api/spaces/:space/assistant-key',
    'PUT /api/spaces/:space/assistant-providers/:provider/key',
    'POST /api/spaces/:space/assistant-providers/openai/models',
    'DELETE /api/spaces/:space/assistant-providers/:provider/key',
    'PUT /api/assistant/messages/:messageId/feedback',
    'POST /api/assistant/conversations/:conversationId/survey',
    'POST /api/assistant/runs',
    'POST /api/assistant/warm',
    'POST /api/assistant/runs/:runId/stop',
    'POST /api/assistant/runs/:runId/approvals/:approvalId',
    'POST /api/assistant/chat/stream',
    'POST /api/assistant/chat/:conversationId/stop',
    // assistant/adminRoutes.ts, auth/providerRoutes.ts, scim/routes.ts
    'PUT /api/admin/assistant/key',
    'DELETE /api/admin/assistant/key',
    'PUT /api/admin/assistant/key-policy',
    'PUT /api/admin/assistant/providers/:provider/key',
    'POST /api/admin/assistant/providers/openai/models',
    'DELETE /api/admin/assistant/providers/:provider/key',
    'POST /api/admin/auth/providers',
    'PATCH /api/admin/auth/providers/:id',
    'DELETE /api/admin/auth/providers/:id',
    'POST /api/admin/auth/providers/:id/scim/token',
    'DELETE /api/admin/auth/providers/:id/scim/token',
  ),
]);

function cookieOnly(...keys: string[]): Array<[string, ReviewExemptReason]> {
  return keys.map((k) => [k, 'cookie-only']);
}

/** The caller's own account and settings, never a space's content. Says nothing about cookie-only. */
export const REVIEW_EXEMPT_PREFIXES: readonly string[] = ['/api/me/'];

export type ReviewRouteKind = 'exempt' | 'space' | 'page' | 'table';

/** How the hook finds the space a route writes to. Exemption first, so an exempt route is never resolved. */
export function reviewRouteKind(method: string, url: string): ReviewRouteKind | undefined {
  if (REVIEW_EXEMPT_ROUTES.has(`${method} ${url}`) || REVIEW_EXEMPT_PREFIXES.some((p) => url.startsWith(p))) return 'exempt';
  if (url.startsWith('/api/spaces/:space/')) return 'space';
  if (url === '/api/pages/:id' || url.startsWith('/api/pages/:id/')) return 'page';
  if (url.startsWith('/api/tables/:pageId/')) return 'table';
  return undefined;
}

/** The target's space when the caller can see it; undefined leaves the request to the handler's own 404/403. */
async function visibleTargetSpace(user: User, kind: Exclude<ReviewRouteKind, 'exempt'>, params: Record<string, string>): Promise<string | undefined> {
  if (kind === 'space') return (await session.effectiveRole(user, params.space)) ? params.space : undefined;
  const id = kind === 'page' ? params.id : params.pageId;
  if (id.startsWith('dir:')) return undefined;
  const entry = await storage.getEntry(id);
  return entry && (await session.effectivePageRole(user, entry)) ? entry.space : undefined;
}

const SAFE_METHODS = new Set(['GET', 'HEAD', 'OPTIONS']);

/** onRoute hook of the protected scope: a non-safe route that is neither resolvable nor exempt fails the server's start. */
export function assertRouteClassified(route: { method: string | string[]; url: string }): void {
  for (const method of [route.method].flat()) {
    if (!SAFE_METHODS.has(method) && reviewRouteKind(method, route.url) === undefined) throw new Error(`review mode: unclassified route ${method} ${route.url}`);
  }
}

/**
 * preHandler: a token write to a visible target in a review space gets the 403 of proposals.assertTokenMayWriteDirect.
 * A database error while resolving throws, so the request fails instead of passing unchecked.
 */
export async function refuseTokenWritesInReviewSpaces(request: FastifyRequest): Promise<void> {
  if (request.tokenScopes === undefined || SAFE_METHODS.has(request.method)) return;
  const url = request.routeOptions.url;
  if (!url) return;
  const kind = reviewRouteKind(request.method, url);
  // undefined cannot happen: assertRouteClassified refused such a route at start.
  if (kind === undefined || kind === 'exempt') return;
  const space = await visibleTargetSpace(request.authUser!, kind, request.params as Record<string, string>);
  if (space !== undefined) await proposals.assertTokenMayWriteDirect(space, `${request.method} ${url}`);
}
