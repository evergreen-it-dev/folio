/**
 * The /mcp mount: stateless Streamable HTTP, authenticated with a personal access token
 * (`folio_pat_…`), a Folio OAuth 2.1 access token (`folio_oat_…`, issued by server/oauth),
 * or — when FOLIO_MCP_JWT_ISSUER and FOLIO_MCP_JWT_AUDIENCE are configured — an external
 * OIDC / RFC 9068 Bearer JWT verified against the issuer's JWKS (server/mcpJwt.ts).
 * Cookie sessions are never accepted here. OAuth and external JWT tokens exist only for
 * this endpoint: the REST API's own auth does not know them.
 *
 * A request without valid credentials gets 401 plus `WWW-Authenticate: Bearer resource_metadata=…`
 * (RFC 9728), which is what makes an MCP client start the OAuth flow by itself.
 */
import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import { StreamableHTTPServerTransport } from '@modelcontextprotocol/sdk/server/streamableHttp.js';
import type { ApiTokenScope, User } from '../shared/contracts.js';
import * as authStore from './auth/store.js';
import * as session from './auth/session.js';
import { isDemoMode } from './demo.js';
import {
  DEMO_MCP_MAX_BODY_BYTES,
  checkDemoMcpAnonymousRate,
  checkDemoMcpRate,
  checkDemoMcpWrites,
  inspectMcpBody,
  type DemoLimitResult,
} from './demoLimits.js';
import { MCP_WRITE_TOOL_NAMES, buildFolioMcpServer } from './mcp.js';
import { isMcpJwtEnabled, resolveExternalMcpJwt } from './mcpJwt.js';
import * as oauthStore from './oauth/store.js';
import { issuerFor, mcpResourceFor, protectedResourceMetadataUrl } from './oauth/routes.js';
import { requestOrigin } from './publicUrl.js';

export interface McpAuth {
  user: User;
  scopes: ApiTokenScope[];
  /** PAT id, OAuth grant id, or deterministic external-JWT token id. */
  tokenId: string;
}

export type McpAuthOutcome =
  | { status: 'ok'; auth: McpAuth }
  | { status: 'unauthenticated' }
  | { status: 'forbidden'; message: string }
  | { status: 'unavailable'; message: string };

/** Resolves a PAT, a Folio OAuth access token, or an opt-in external OIDC JWT. */
export async function resolveMcpAuthOutcome(request: FastifyRequest): Promise<McpAuthOutcome> {
  const header = request.headers.authorization;
  if (!header) return { status: 'unauthenticated' };
  const match = /^Bearer\s+(\S+)$/i.exec(header.trim());
  if (!match) return { status: 'unauthenticated' };
  const token = match[1];

  if (token.startsWith(oauthStore.ACCESS_TOKEN_PREFIX)) {
    const access = await oauthStore.resolveAccessToken(token);
    // Audience binding: a token minted for another resource (or another host of this server) is not valid here.
    if (!access || access.resource !== mcpResourceFor(issuerFor(request))) return { status: 'unauthenticated' };
    const user = await authStore.findUserById(access.userId);
    if (!user || user.disabled || session.isSystemUser(user)) return { status: 'unauthenticated' };
    oauthStore.touchGrantLastUsed(access.grantId);
    return { status: 'ok', auth: { user, scopes: access.scopes, tokenId: access.grantId } };
  }

  if (token.startsWith(session.PAT_PREFIX)) {
    const resolved = await session.resolvePatOnly(request);
    if (!resolved) return { status: 'unauthenticated' };
    return { status: 'ok', auth: { user: resolved.user, scopes: resolved.tokenScopes ?? [], tokenId: resolved.tokenId! } };
  }

  if (isMcpJwtEnabled()) {
    return resolveExternalMcpJwt(token, { log: request.log });
  }

  return { status: 'unauthenticated' };
}

function sendUnauthorized(request: FastifyRequest, reply: FastifyReply, message: string): void {
  const presented = Boolean(request.headers.authorization);
  // A refused external JWT belongs to the external IdP: do not send the client into Folio's own OAuth flow.
  const externalJwt = presented && isMcpJwtEnabled() && /^Bearer\s+[^\s.]+\.[^\s.]+\.[^\s.]+$/i.test(request.headers.authorization!.trim()) && !/^Bearer\s+folio_/i.test(request.headers.authorization!.trim());
  const challenge = externalJwt
    ? 'Bearer error="invalid_token"'
    : `Bearer resource_metadata="${protectedResourceMetadataUrl(request)}"${presented ? ', error="invalid_token"' : ''}`;
  reply.header('WWW-Authenticate', challenge).status(401).send({ jsonrpc: '2.0', error: { code: -32001, message }, id: null });
}

/**
 * Handles non-ok auth outcomes uniformly. Valid external JWTs whose account is missing or
 * disabled get 403 (and IdP/JWKS outages get 503) WITHOUT WWW-Authenticate so an upstream
 * OAuth proxy or MCP client does not loop on re-authentication.
 */
function sendAuthFailure(request: FastifyRequest, reply: FastifyReply, outcome: Exclude<McpAuthOutcome, { status: 'ok' }>, unauthMessage: string): void {
  if (outcome.status === 'forbidden') {
    reply.status(403).send({ jsonrpc: '2.0', error: { code: -32001, message: outcome.message }, id: null });
    return;
  }
  if (outcome.status === 'unavailable') {
    reply.header('Retry-After', '5').status(503).send({ jsonrpc: '2.0', error: { code: -32000, message: outcome.message }, id: null });
    return;
  }
  const anon = checkDemoMcpAnonymousRate(request.ip);
  if (anon.limited) {
    sendLimited(reply, 429, rateMessage('too many requests', anon), null, anon.retryAfterSeconds);
    return;
  }
  sendUnauthorized(request, reply, unauthMessage);
}

/** A JSON-RPC error a client can show: HTTP 429 (+ Retry-After) for a limit, 413 for a size cap. */
function sendLimited(reply: FastifyReply, status: 429 | 413, message: string, id: string | number | null, retryAfterSeconds?: number): void {
  if (retryAfterSeconds !== undefined) reply.header('Retry-After', String(retryAfterSeconds));
  reply.status(status).send({ jsonrpc: '2.0', error: { code: status === 429 ? -32029 : -32030, message }, id });
}

function rateMessage(what: string, r: DemoLimitResult): string {
  return `Rate limit reached in the public demo (${what}). Retry in ${r.retryAfterSeconds} s.`;
}

/** Largest /mcp body outside the demo (was 1 MB): room for publish_artifact with its data inlined. Bigger bundles go through the web upload (50 MB). */
const MCP_MAX_BODY_BYTES = 25 * 1024 * 1024;

export function registerMcpRoutes(app: FastifyInstance): void {
  // Public demo: refuse an oversized body from its Content-Length before it is read (the route's own bodyLimit covers chunked uploads).
  const refuseOversizedInDemo = async (request: FastifyRequest, reply: FastifyReply) => {
    if (!isDemoMode()) return;
    const length = Number(request.headers['content-length']);
    if (Number.isFinite(length) && length > DEMO_MCP_MAX_BODY_BYTES) {
      sendLimited(reply, 413, 'Request too large for the public demo (limit 1 MB).', null);
      return reply;
    }
  };

  // publish_artifact carries a whole page (an artifact with its data inlined), so the cap is the artifact limit
  // outside the demo; the demo keeps its 1 MB (chunked bodies included).
  const bodyLimit = isDemoMode() ? DEMO_MCP_MAX_BODY_BYTES : MCP_MAX_BODY_BYTES;
  app.post('/mcp', { bodyLimit, onRequest: refuseOversizedInDemo }, async (request, reply) => {
    const outcome = await resolveMcpAuthOutcome(request);
    if (outcome.status !== 'ok') {
      sendAuthFailure(request, reply, outcome, 'authentication required: Authorization: Bearer <folio_pat_… or OAuth access token>');
      return;
    }
    const { auth } = outcome;
    if (isDemoMode()) {
      const body = inspectMcpBody(request.body, MCP_WRITE_TOOL_NAMES);
      const rate = checkDemoMcpRate(auth.user.id, request.ip);
      if (rate.limited) return sendLimited(reply, 429, rateMessage('requests per minute', rate), body.id, rate.retryAfterSeconds);
      if (body.oversizedWrite) return sendLimited(reply, 413, 'A write in the public demo may carry at most 200 KB of content.', body.id);
      const writes = checkDemoMcpWrites(request.ip, body.writeCalls);
      if (writes.limited) return sendLimited(reply, 429, rateMessage('writes per hour', writes), body.id, writes.retryAfterSeconds);
    }
    reply.hijack();
    const server = buildFolioMcpServer({ user: auth.user, scopes: auth.scopes, tokenId: auth.tokenId }, { origin: requestOrigin(request) });
    const transport = new StreamableHTTPServerTransport({ sessionIdGenerator: undefined });
    try {
      await server.connect(transport);
      await transport.handleRequest(request.raw, reply.raw, request.body);
      reply.raw.on('close', () => {
        void transport.close();
        void server.close();
      });
    } catch (err) {
      app.log.error(err);
      if (!reply.raw.headersSent) {
        reply.raw.writeHead(500, { 'content-type': 'application/json' });
        reply.raw.end(JSON.stringify({ jsonrpc: '2.0', error: { code: -32603, message: 'internal server error' }, id: null }));
      }
    }
  });
  // Stateless mode has no session to stream (GET) or terminate (DELETE) — same
  // 405 the SDK's own stateless example returns for both.
  for (const method of ['get', 'delete'] as const) {
    app[method]('/mcp', async (request, reply) => {
      const outcome = await resolveMcpAuthOutcome(request);
      if (outcome.status !== 'ok') {
        sendAuthFailure(request, reply, outcome, 'authentication required');
        return;
      }
      const { auth } = outcome;
      const rate = checkDemoMcpRate(auth.user.id, request.ip);
      if (rate.limited) return sendLimited(reply, 429, rateMessage('requests per minute', rate), null, rate.retryAfterSeconds);
      reply.status(405).send({ jsonrpc: '2.0', error: { code: -32000, message: 'Method not allowed.' }, id: null });
    });
  }
}
