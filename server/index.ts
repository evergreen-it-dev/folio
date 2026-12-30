// Must stay the first import: error reporting is initialised before the modules it instruments (server/instrument.ts).
import './instrument.js';
import Fastify from 'fastify';
// These @fastify/* plugins are CJS (`export =`); this project has no
// esModuleInterop, so import the namespace and pull out `.default` (typed as
// a plain callable plugin, unlike the namespace binding itself).
import * as fastifyCorsModule from '@fastify/cors';
import * as fastifyMultipartModule from '@fastify/multipart';
import * as fastifyStaticModule from '@fastify/static';
import path from 'node:path';
import fs from 'node:fs';
import * as fastifyCookieModule from '@fastify/cookie';
import { SERVER_PORT } from '../shared/contracts.js';
import { loadEnv } from './env.js';
import { HttpError, httpErrorReply } from './errors.js';
import * as storage from './storage.js';
import { abortPausedSpaceWaits } from './spaceWrites.js';
import { clearSpaceAppearanceCache } from './spaceAppearance.js';
import * as collab from './collab.js';
import { instanceNewPageMode } from './newPageMode.js';
import { registerPublicShareRoutes, registerPublicInviteRoutes } from './routes.js';
import { registerPublicFormRoutes } from './forms/routes.js';
import { registerPublicExportRoutes } from './export/routes.js';
import { registerPublicSiteRoutes } from './publicSiteRoutes.js';
import { publicSiteForShell } from './publicSites.js';
import { resolvePublicSiteHead } from './publicSiteMeta.js';
import { registerLinkPreviewImageRoute } from './linkPreviewImage.js';
import { registerPublicLlmsRoutes } from './publicLlms.js';
import { registerPublicSeoRoutes } from './publicSeo.js';
import { startReviewReminders } from './verification.js';
import { registerPublicAssistantRoutes } from './assistant/publicRoutes.js';
import * as notificationSocket from './notifications/socket.js';
import { startTreeSignal, stopTreeSignal } from './treeSignal.js';
import * as assistantRuns from './assistant/runs.js';
import { cleanupCodexRunRoot } from './assistant/codexHome.js';
import { shutdownCodexLogins } from './assistant/codexLogin.js';
import { shutdownCodexRuns } from './assistant/codexHome.js';
import { registerCodexRunMcpRoutes, setCodexRunMcpPort } from './assistant/codexRunMcp.js';
import { registerMcpRoutes } from './mcpRoutes.js';
import { parseMcpJwtConfig } from './mcpJwt.js';
import { registerProtectedRoutes } from './protectedRoutes.js';
import { registerOAuthRoutes } from './oauth/routes.js';
import { registerChatIntegrationRoutes } from './integrations/chat/routes.js';
import { registerPublicAuthRoutes } from './auth/routes.js';
import { registerOidcRoutes } from './auth/oidc.js';
import { registerSamlRoutes } from './auth/saml.js';
import { registerScimRoutes } from './scim/routes.js';
import { syncEnvProviders } from './auth/providers.js';
import { registerGitHubConnectRoutes } from './auth/githubConnect.js';
import { requestLogSerializers } from './logRedaction.js';
import { importJsonIfNeeded } from './auth/importJson.js';
import { settlePendingRestores } from './trash/service.js';
import { ensurePgReachable, getPool, closePool } from './db/pool.js';
import { migrateOnClient } from '../db/migrate.js';
import { withBootLock } from './bootLock.js';
import { getRedis, closeRedis } from './db/redis.js';
import { registerAssetRoute } from './assetRoute.js';
import { registerFileRoutes } from './fileAccess.js';
import { registerArtifactServeRoutes } from './artifact/serve.js';
import { prepareGitCredentials } from './gitCredentials.js';
import { startPeriodicFetchForAllSpaces, stopAllPeriodicFetch, flushAllPendingSyncs } from './gitSync.js';
import { stopGitTreeCache } from './gitTree.js';
import { shouldServeSpaFallback, spaStaticOptions } from './spaFallback.js';
import { registerPwaKillSwitch } from './pwa.js';
import { matchShareRoute, renderShareIndexHtml } from './shareMeta.js';
import { renderIndexHtml } from './pageMeta.js';
import { appShellFramingCsp } from './appFraming.js';
import { publicUrlOrOrigin, requestOrigin as originOf } from './publicUrl.js';
import { runBootScan } from './bootScan.js';
import { adoptSpaces } from './fileAdoption.js';
import { demoMaxUploadBytes, isDemoMode } from './demo.js';
import { parseTrustProxy } from './trustProxy.js';
import { flushSentry } from './sentry.js';
import * as cluster from './cluster/index.js';
import { parseClusterConfig } from './cluster/config.js';
import { checkMountOptions } from './cluster/mountCheck.js';
import { checkSecretFingerprint, ClusterCoordinator, runClusterBootMigrations, type CoordinatorHooks, type DrainContext } from './cluster/coordinator.js';
import { acquireAllSpaces } from './cluster/recovery.js';
import { activeRequestCount, registerProbesAndGate, type Readiness } from './cluster/httpGate.js';
import { discardPendingRetries, flushPendingRetries, installRepoWriteHook } from './cluster/lateWrite.js';
import { compareSchemaFloor, readAppliedFloor, type ClusterVersion } from './cluster/version.js';
import { getLocalSchemaVersion } from '../db/migrate.js';
import { newClusterLeaseClient } from './db/pool.js';
import { REPOS_DIR } from './reposDir.js';
import { closeAllWarmSlots } from './assistant/warmSlots.js';
import { fenceCodexRuns } from './assistant/codexHome.js';
import { stopReviewReminders } from './verification.js';
import { invalidatePublicSiteCache } from './publicSites.js';
import * as gitSync from './gitSync.js';
import { releaseStaleLocksAtBoot } from './gitLocks.js';
import { finishRunningGit } from './git.js';

loadEnv();

// FOLIO_CLUSTER_MODE and friends (server/cluster/config.ts): a bad value stops the process here, before anything starts.
const clusterConfig = parseClusterConfig();
cluster.configureCluster(clusterConfig);
let coordinator: ClusterCoordinator | null = null;

const fastifyCors = fastifyCorsModule.default;
const fastifyMultipart = fastifyMultipartModule.default;
const fastifyStatic = fastifyStaticModule.default;
const fastifyCookie = fastifyCookieModule.default;

// `PORT` overrides the shared SERVER_PORT contract for THIS process only — used to run a
// second, disposable instance for smoke-testing while another one (e.g. `npm run dev`) is
// already bound to the default port. The contract itself (and the web dev proxy) is untouched.
const PORT = process.env.PORT ? Number(process.env.PORT) : SERVER_PORT;

// TRUST_PROXY (server/trustProxy.ts): off unless the operator says how many
// reverse proxies sit in front, so a client can't forge X-Forwarded-For.
const trustProxy = parseTrustProxy(process.env.TRUST_PROXY);
// Fail fast if FOLIO_MCP_JWT_* is partially or unsafely configured.
parseMcpJwtConfig();
// Same as `logger: true`, except OAuth callback query strings (one-time codes) are redacted — see logRedaction.ts.
const app = Fastify({ logger: { level: 'info', serializers: requestLogSerializers }, trustProxy });
app.decorateRequest('authUser', null);

app.setErrorHandler((err, request, reply) => {
  if (err instanceof HttpError) {
    const { headers, body } = httpErrorReply(err);
    reply.headers(headers).status(err.status).send(body);
    return;
  }
  const message = err instanceof Error ? err.message : 'invalid request';
  // fastify's own body/schema validation errors carry a `validation` array.
  if ((err as { validation?: unknown }).validation) {
    reply.status(400).send({ error: message });
    return;
  }
  // Fastify's own built-in errors (malformed JSON body, unsupported media type,
  // payload too large, etc. — e.g. FST_ERR_CTP_INVALID_JSON_BODY) already carry
  // the right client-error status on `statusCode`; respect it instead of
  // reporting every non-HttpError as a misleading 500.
  const fastifyStatus = (err as { statusCode?: number }).statusCode;
  if (fastifyStatus && fastifyStatus >= 400 && fastifyStatus < 500) {
    reply.status(fastifyStatus).send({ error: message });
    return;
  }
  request.log.error(err);
  reply.status(500).send({ error: 'internal server error' });
});

let spaFallbackRoot: string | null = null;

app.setNotFoundHandler(async (request, reply) => {
  if (!spaFallbackRoot || !shouldServeSpaFallback(request.raw.method, request.url)) {
    reply.status(404).send({ error: 'not found' });
    return;
  }
  const indexPath = path.join(spaFallbackRoot, 'index.html');
  // Every index.html response carries the link-preview meta (pageMeta.ts), a
  // cheap string rewrite. /share/:token(/p/:pageId) is the ONE route that also
  // needs a DB lookup (shareMeta.ts); matchShareRoute is a single regex test,
  // so a non-share route never pays for it.
  const pathname = request.url.split('?')[0];
  const requestOrigin = originOf(request);
  // A published space (public sites): its own host, or /public/<slug>, gets the
  // page's SEO head (publicSiteMeta.ts: title, description, canonical, lang,
  // favicon, noindex) and, on its own host, the folio-public-site marker. A page
  // that is not on the site answers 404 with the same shell (the SPA still
  // renders its not-found view; a crawler sees the status).
  const head = await resolvePublicSiteHead(request.hostname, pathname, requestOrigin);
  // An id the page used to have: the same address with the current one, permanently.
  if (head?.redirectTo) {
    const query = request.url.includes('?') ? request.url.slice(request.url.indexOf('?')) : '';
    reply.redirect(`${head.redirectTo}${query}`, 301);
    return;
  }
  const site = head ? head.site : await publicSiteForShell(request.hostname, pathname);
  const indexHtml = renderIndexHtml(fs.readFileSync(indexPath, 'utf8'), requestOrigin, pathname, site);
  const shareMatch = matchShareRoute(pathname);
  // The app (Teams tab included) may be framed only by itself and Teams/Microsoft 365; public sites and share links are left alone.
  const framingCsp = appShellFramingCsp(pathname, site);
  if (framingCsp) reply.header('Content-Security-Policy', framingCsp);
  if (pathname === '/teams' || pathname.startsWith('/teams/')) reply.header('Cache-Control', 'no-store');
  if (!shareMatch) {
    reply.status(head?.status ?? 200).type('text/html').send(indexHtml);
    return;
  }
  // Share links are unlisted, not public — same header the JSON share
  // endpoint sets (routes.ts's registerPublicShareRoutes), now also on the
  // HTML a preview bot/crawler actually fetches for these routes.
  reply.header('X-Robots-Tag', 'noindex');
  const origin = publicUrlOrOrigin(requestOrigin);
  const html = await renderShareIndexHtml(indexHtml, pathname, `${origin}${request.url}`);
  reply.type('text/html').send(html);
});

let shuttingDown = false;
let schemaOutdatedMode = false;

/** PostgreSQL answers within 2 s. */
async function pgReachable(): Promise<boolean> {
  let timer: NodeJS.Timeout | undefined;
  const timeout = new Promise<boolean>((resolve) => {
    timer = setTimeout(() => resolve(false), 2_000);
  });
  const ping = getPool()
    .query('SELECT 1')
    .then(() => true, () => false);
  const ok = await Promise.race([ping, timeout]);
  clearTimeout(timer);
  return ok;
}

async function readiness(): Promise<Readiness> {
  if (!cluster.isClusterMode()) {
    if (shuttingDown) return { status: 503, body: { ok: false, mode: 'single', reason: 'shutting_down' } };
    if (!(await pgReachable())) return { status: 503, body: { ok: false, mode: 'single', reason: 'database_unreachable' } };
    return { status: 200, body: { ok: true, mode: 'single' } };
  }
  const c = coordinator;
  if (!c) return { status: 503, body: { ok: false, mode: 'hot-standby', state: 'outdated', reason: 'schema_outdated' } };
  if (!c.isServing()) return { status: 503, body: { ok: false, mode: 'hot-standby', podId: c.podId, state: c.state, reason: c.state === 'active' ? 'lease_deadline' : `state_${c.state}` } };
  if (!(await pgReachable())) return { status: 503, body: { ok: false, mode: 'hot-standby', podId: c.podId, state: c.state, reason: 'database_unreachable' } };
  return { status: 200, body: { ok: true, mode: 'hot-standby', podId: c.podId, term: String(c.term), role: 'active' } };
}

/** Every application route, the static SPA included. */
async function registerAppRoutes(opts: { skipBootBackfill: boolean }): Promise<void> {
  // Redis is best-effort (transient-only: rate limiting, advisory locks) — instantiate it but
  // never block boot on it; server/db/redis.ts degrades every caller gracefully if it's down.
  getRedis();

  await app.register(fastifyCors, { origin: true, exposedHeaders: ['WWW-Authenticate'] });
  // Public demo (FOLIO_DEMO_MODE): a much smaller cap (FOLIO_DEMO_MAX_UPLOAD_MB, default 5).
  await app.register(fastifyMultipart, { limits: { fileSize: demoMaxUploadBytes() ?? 50 * 1024 * 1024 } });
  // Populates request.cookies for every route (public and protected) — /api/auth/state
  // needs to read the session cookie without requiring one, so this is registered globally
  // rather than only inside the protected scope below.
  await app.register(fastifyCookie);

  // --- Public: the auth gate's own three routes (health probes: registerProbes) ---
  registerPublicAuthRoutes(app);
  // Single sign-on (OpenID Connect, docs/AUTH.md): GET /api/auth/oidc/:slug/start|callback, the old
  // GET /api/auth/google/start|callback, POST /api/auth/sso/discover — same public trust boundary as login above.
  registerOidcRoutes(app);
  // SAML 2.0: GET /api/auth/saml/:slug/start|metadata, POST /api/auth/saml/:slug/acs (the IdP's form POST) — same boundary.
  registerSamlRoutes(app);
  // GET /api/auth/github-connect/start|callback — "Connect with GitHub" (links a
  // github.com token to the signed-in user; does its own cookie-session check).
  registerGitHubConnectRoutes(app);
  // Round 8: GET /api/share/:token, PUT /api/share/:token/board — no session
  // at all, same public scope as the auth routes above.
  registerPublicShareRoutes(app);
  // Round 9: GET /api/invite/:token, POST /api/invite/:token/accept — same.
  registerPublicInviteRoutes(app);
  // Round 23: GET /share/:token.md — raw markdown for an AI agent/script, same
  // public trust boundary as the share routes above (token IS the auth).
  registerPublicExportRoutes(app);
  // Round FORMS: POST /api/forms/:id/submit — same "must reach an anonymous
  // share-link guest" reasoning as the share routes above; the handler does
  // its own session-or-share-token check (see server/forms/routes.ts).
  registerPublicFormRoutes(app);
  // Public sites (13.10.2026): GET /api/public/** — anonymous, read-only views of
  // a space whose visibility is 'public'. Never touches request.authUser.
  registerPublicSiteRoutes(app);
  registerLinkPreviewImageRoute(app);
  // "Ask Folio AI" on a public site: POST/GET /api/public/spaces/:slug/assistant/** —
  // anonymous, Ask-only, confined to that one space, limited per IP and per space.
  registerPublicAssistantRoutes(app);
  // Public sites, SEO (14.10.2026): GET /robots.txt, /sitemap.xml (both by Host) and
  // /public/:slug/sitemap.xml. Real routes, so they win over the SPA fallback.
  registerPublicSeoRoutes(app);
  // Public sites, agent files (03.11.2026): GET /llms.txt, /llms-full.txt, /index.md, /p/:id.md (by Host) and the same
  // under /public/:slug/. Same visibility filter as the HTML site.
  registerPublicLlmsRoutes(app);

  // Round 8 follow-up (prod bug: images inside a shared page were 401ing for a
  // guest — this route used to live inside the session-gated scope below).
  // GET /a/:sha/:filename is keyed purely by a 64-hex SHA-256 content hash
  // (assets.getAsset itself rejects anything not matching that shape) with NO
  // space/page association stored anywhere — the hash IS the access control,
  // exactly the same "unguessable capability URL" trust model the share token
  // uses. A shared page's rendered <img>/<a> tags point straight at this URL
  // regardless of who's viewing it, so it has to work with no session.
  // TRADEOFF, explicit: anyone who obtains the exact /a/<sha>/<filename> URL
  // (page source, browser network tab, a forwarded link) can fetch that asset
  // indefinitely — with no session and, unlike a share link, no revocation
  // path short of deleting the asset row itself. Accepted for the same reason
  // an inline image in an emailed PDF or a shared Google Doc is: the asset
  // was already handed to the page's recipient by design; this only removes
  // the redundant SEPARATE credential check for fetching what the page
  // already links to.
  // The response type/disposition/CSP come from the bytes (server/safeServe.ts),
  // never from the MIME type the uploader claimed — see assetRoute.ts.
  registerAssetRoute(app);

  // Round 8 follow-up: /files/<space>/<path> accepts a share token (?share=)
  // as an alternative to a session. Its own scope — deliberately NOT inside
  // protectedScope below — because that scope's blanket requireSession hook
  // runs first and would 401 a guest before this route ever got a chance to
  // check the token; onRequest hooks apply by registration scope, not route
  // order, so the only way to let a guest in here is to never put this route
  // under that blanket hook in the first place.
  // Who may read which file — page access for a session, the share's own
  // page set for a guest, no dotfiles/.git ever — is server/fileAccess.ts.
  await app.register(registerFileRoutes);

  // Artifacts (21.10.2026): /art/<token>/<path> serves the files of an artifact bundle to its sandboxed iframe.
  // The frame has an opaque origin and no Folio cookies, so the signed token in the URL is the whole credential
  // (server/artifact/token.ts) — outside the session scope below, like /files.
  registerArtifactServeRoutes(app);

  // SCIM 2.0 provisioning (/scim/v2): its own bearer token per sign-in provider, outside the session scope.
  await registerScimRoutes(app);

  // --- MCP (round 7): PAT Bearer ONLY, cookie sessions rejected ------------
  // Registered outside the protected scope below (which accepts cookie OR
  // PAT) — this mount does its own auth check instead of session.requireSession,
  // since MCP must reject a cookie session even though requireSession would
  // happily accept it. Stateless Streamable HTTP (no sessionIdGenerator): a
  // fresh McpServer + transport per POST, matching the SDK's own reference
  // implementation (dist/esm/examples/server/simpleStatelessStreamableHttp.js)
  // — see server/mcp.ts's module doc comment for why not one shared instance.
  registerMcpRoutes(app);

  // Codex runs: the CLI is a child process, so a run's tools are served to it over loopback HTTP, per run and token-bound
  // (server/assistant/codexRunMcp.ts). Outside the session scope on purpose: it must neither need nor accept a cookie.
  registerCodexRunMcpRoutes(app);

  // OAuth 2.1 for MCP (connectors in claude.ai / ChatGPT): discovery documents, /oauth/*, and
  // "Connected apps". Without a login the SPA's own login screen is shown at /oauth/authorize.
  await registerOAuthRoutes(app, { serveSpa: (_request, reply) => reply.callNotFound() });

  // Link previews in Slack and Microsoft Teams (16.10.2026): the platforms' webhooks (each
  // authenticates its caller: Slack's v0 signature, the Bot Framework JWT) and the browser's
  // "Connect Folio" flow, which goes through the OAuth routes above. See server/integrations/chat.
  await registerChatIntegrationRoutes(app);

  // --- Everything else: session required ----------------------------------
  // A Fastify child scope, not registration order, is what actually exempts
  // the routes above: onRequest hooks apply to every route in this scope
  // (and its children) regardless of where in the file they're registered,
  // so `requireSession` must live on its OWN scope that the public routes
  // are never part of.
  await app.register(async (protectedScope) => {
    // /files/<space>/... (share-token-or-session) and /a/:sha/:filename (fully
    // public) both moved OUT of this scope in round 8's follow-up — see the
    // dedicated filesScope above and the public /a/ route above that, plus
    // their doc comments for why each had to leave this blanket-requireSession
    // scope specifically.
    registerProtectedRoutes(protectedScope, opts);
  });

  // Production: the built SPA is served by this same process (Docker image has no
  // separate web server). Static assets under /assets/* plus an index.html fallback
  // for client-side routes; API/collab/files/asset routes above always win because
  // the fallback only runs from the not-found handler.
  // FOLIO_PWA=off: /sw.js becomes the worker that removes the offline reader (pwa.ts). Before static serving.
  registerPwaKillSwitch(app);
  if (process.env.NODE_ENV === 'production') {
    const distRoot = path.resolve(import.meta.dirname, '../web/dist');
    // `/` and `/index.html` are the one static file that must be rewritten per
    // request (link-preview meta, pageMeta.ts): answer them here, before the
    // static plugin's own routes are registered below.
    app.addHook('onRequest', async (request, reply) => {
      if (request.method !== 'GET' && request.method !== 'HEAD') return;
      const pathname = request.url.split('?')[0];
      if (pathname !== '/' && pathname !== '/index.html') return;
      const origin = originOf(request);
      // On a site's own host '/' is the site's home page: its SEO head (publicSiteMeta.ts).
      const head = await resolvePublicSiteHead(request.hostname, '/', origin);
      const siteShell = head ? head.site : await publicSiteForShell(request.hostname, '/');
      const html = renderIndexHtml(fs.readFileSync(path.join(distRoot, 'index.html'), 'utf8'), origin, '/', siteShell);
      const framingCsp = appShellFramingCsp('/', siteShell);
      if (framingCsp) reply.header('Content-Security-Policy', framingCsp);
      return reply.status(head?.status ?? 200).header('Cache-Control', 'no-cache').type('text/html; charset=utf-8').send(html);
    });
    await app.register(fastifyStatic, spaStaticOptions(distRoot));
    spaFallbackRoot = distRoot;
  }

}

async function listenAndAttach(): Promise<void> {
  await app.listen({ port: PORT, host: process.env.NODE_ENV === 'production' ? '0.0.0.0' : '127.0.0.1' });
  const address = app.server.address();
  if (address && typeof address === 'object') setCodexRunMcpPort(address.port);
  // Node removes its own 'error' listener before it emits 'upgrade': without one here, a client that resets ends the process.
  app.server.on('upgrade', (req, socket) => {
    socket.on('error', () => socket.destroy());
    let pathname = '';
    try {
      pathname = new URL(req.url ?? '/', 'http://internal').pathname;
    } catch {
      // Not a path: neither listener below takes it.
    }
    // A path that neither listener below takes would stay open, unanswered.
    if (!pathname.startsWith('/collab') && pathname !== '/events') socket.destroy();
  });
  collab.attachToServer(app.server);
  // Round 31: a second 'upgrade' listener — the /events socket. Both return
  // early for a path that is not theirs, so the order here does not matter (see notifications/socket.ts).
  notificationSocket.attachToServer(app.server);
}

async function main(): Promise<void> {
  registerProbesAndGate(app, readiness, () => (schemaOutdatedMode ? 'outdated' : cluster.clusterState()));
  if (cluster.isClusterMode()) return mainCluster();
  // PostgreSQL is the core database (DEV-PLAN round 4): fail fast with a clear hint rather
  // than limping along and failing confusingly on the first request.
  await ensurePgReachable().catch((err: Error) => {
    throw new Error(`${err.message}\n(server refusing to start — Folio's storage layer requires PostgreSQL)`);
  });
  // Another process starting on the same database (rolling update, crash loop, replica) waits here for this one's
  // migrations and registry, and the other way round (server/bootLock.ts). Only PostgreSQL, local files and local git
  // run inside: no Redis, no routes. Page indexing (runBootScan) runs after listen, outside the lock.
  const spacesToIndex = await withBootLock(getPool(), async (signal, client) => {
    await migrateOnClient(client, signal);
    signal.throwIfAborted();
    // A `running` ai_runs row with no in-memory RunState behind it (runs.ts) is
    // a run this process died mid-turn — mark it `error` so it doesn't sit
    // "running" forever after a restart (05.09.2026, continuous runs).
    await assistantRuns.recoverAfterRestart();
    signal.throwIfAborted();
    // Single sign-on providers defined in the environment (FOLIO_OIDC_<SLUG>_*, FOLIO_SAML_<SLUG>_*, GOOGLE_*) -> auth_providers rows.
    await syncEnvProviders().catch((err) => app.log.error({ err: err instanceof Error ? err.message : err }, 'sso: syncing providers from the environment failed'));
    signal.throwIfAborted();
    // Migrates any leftover data/spaces/<slug> into data/repos/<slug> (git-initializing it) and registers every
    // data/repos dir not yet in the `spaces` table (round 3). The one-shot JSON import inserts space_members rows
    // with a foreign key on spaces(slug), so the registry must exist by the time it runs.
    //
    // Incident 15.09: boot used to await the WHOLE scan (every space's pages) before app.listen, in one unguarded
    // loop; a single space's scan that threw killed the process before it opened its port, on every restart. Now
    // only the registry (fast, and what importJsonIfNeeded/periodic fetch/collab lookups need) runs before listen;
    // page indexing runs after, per space and isolated — see server/bootScan.ts.
    // Restores a stopped process left half done, before anything scans, commits or adopts a directory.
    await settlePendingRestores();
    signal.throwIfAborted();
    await prepareGitCredentials();
    signal.throwIfAborted();
    const slugs = await storage.prepareSpacesRegistry();
    signal.throwIfAborted();
    await importJsonIfNeeded();
    return slugs;
  });
  // A Codex run directory left by a crash may still hold a user's auth.json: gone before anything can start.
  await cleanupCodexRunRoot();

  await registerAppRoutes({ skipBootBackfill: false });

  // Before anything syncs or commits: lock files a killed git left on the volume (server/gitLocks.ts).
  await releaseStaleLocksAtBoot(spacesToIndex);
  // What the last process saved while the database was down, before a sync or a request can change those files.
  await collab.settleRoomSpool();
  await startPeriodicFetchForAllSpaces();

  instanceNewPageMode(); // reads FOLIO_NEW_PAGE_MODE now so a bad value is warned about at boot
  collab.initCollab();
  startReviewReminders();

  if (isDemoMode() && trustProxy === false) {
    app.log.warn('demo mode without TRUST_PROXY: behind a reverse proxy every visitor shares one IP, so the login rate limit (10/min) is shared by all. Set TRUST_PROXY=true.');
  }
  await listenAndAttach();
  // The sidebar's live "tree changed" signal rides on that same socket — see server/treeSignal.ts.
  // Not awaited past its first attempt and never fatal: without it the sidebar still refetches on focus and by the poll.
  await startTreeSignal();

  // Deliberately not awaited: the server is up and serving while this catches up.
  // The upgrade to file owners reads the indexed pages: after the scan.
  void runBootScan(spacesToIndex).then(() => adoptSpaces());
}

// --- hot standby (issue #39, stage 2: server/cluster) ---------------------------

function waitUntil(cond: () => boolean, budgetMs: number): Promise<void> {
  return new Promise((resolve) => {
    const deadline = performance.now() + budgetMs;
    const poll = () => {
      if (cond() || performance.now() >= deadline) resolve();
      else setTimeout(poll, 50).unref();
    };
    poll();
  });
}

/** Handover drain steps 2-7 (spec §7): everything is bounded by the drain deadline, the lease keeps renewing meanwhile. */
async function drainForHandover(ctx: DrainContext): Promise<void> {
  const check = () => {
    if (!ctx.stillHolding()) throw new Error('lease lost during drain');
  };
  check();
  const cfg = clusterConfig;
  gitSync.setDraining(true);
  stopAllPeriodicFetch();
  stopReviewReminders();
  collab.stopBackupPruning();
  await coordinator?.registry.dispose('sweeper');
  check();
  assistantRuns.stopMaintenanceTimer();
  await waitUntil(() => activeRequestCount() === 0, Math.min(5_000, Math.floor(cfg.handoverTimeoutMs * 0.2), ctx.remainingMs()));
  check();
  await assistantRuns.markRunsInterrupted(Math.min(3_000, ctx.remainingMs())).catch(() => 0);
  check();
  assistantRuns.fenceAllRuns();
  collab.stopRoomInput();
  if (ctx.stillHolding() && ctx.remainingMs() > 0) {
    await collab.flushAll({ shutdown: true });
    check();
    await collab.settleForShutdown(Math.min(10_000, Math.floor(cfg.handoverTimeoutMs * 0.4), ctx.remainingMs()));
    check();
  }
  // Sockets close either way: their clients reconnect to whoever leads next.
  notificationSocket.closeAll(false);
  collab.clearRoomsAfterFlush();
  if (ctx.stillHolding() && ctx.remainingMs() > 0) {
    await gitSync.flushAllPendingSyncs({ commitOnly: true, deadlineMs: performance.now() + ctx.remainingMs() });
    check();
  }
  await flushPendingRetries(ctx.remainingMs());
  check();
  await closeAllWarmSlots().catch(() => undefined);
  check();
  shutdownCodexLogins();
  await fenceCodexRuns(Math.min(3_000, ctx.remainingMs())).catch(() => undefined);
  check();
  await stopTreeSignal().catch(() => undefined);
  check();
  await stopGitTreeCache().catch(() => undefined);
  check();
  // Only effective if this pod ever leads again (a failed canary rolled back).
  if (ctx.reason === 'version') gitSync.setDraining(false);
}

/** Fence steps (spec §5.3): synchronous stops first, then the async cleanups. Never a repo write, never ydoc_state. */
async function fenceLocal(): Promise<void> {
  stopAllPeriodicFetch();
  gitSync.cancelAllQuietTimers();
  stopReviewReminders();
  collab.stopBackupPruning();
  collab.fenceAllRooms();
  abortPausedSpaceWaits();
  notificationSocket.closeAll(true);
  assistantRuns.fenceAllRuns();
  shutdownCodexLogins();
  discardPendingRetries();
  storage.clearSpaceCaches();
  clearSpaceAppearanceCache();
  invalidatePublicSiteCache();
  await Promise.all([closeAllWarmSlots(), fenceCodexRuns(2_000), stopTreeSignal(), stopGitTreeCache()].map((p) => p.catch(() => undefined)));
}

async function mainCluster(): Promise<void> {
  const cfg = clusterConfig;
  await checkMountOptions(REPOS_DIR, cfg.mountCheck);
  await ensurePgReachable().catch((err: Error) => {
    throw new Error(`${err.message}\n(server refusing to start: hot standby requires PostgreSQL)`);
  });
  installRepoWriteHook();
  const me: ClusterVersion = { ...(await getLocalSchemaVersion()), codeVersion: cfg.codeVersion };
  const pool = getPool();
  const budgetMs = cfg.handoverTimeoutMs + cfg.leaseTtlMs + 5_000;

  // The database already carries a migration this build does not know: probes only, for good.
  if (compareSchemaFloor(me, await readAppliedFloor(pool)) < 0) return startSchemaOutdated();
  await checkSecretFingerprint(pool, cfg.secretFingerprint!, null);

  const runMigrations = () =>
    runClusterBootMigrations({
      pool,
      me,
      secretFingerprint: cfg.secretFingerprint,
      selfPodId: () => coordinator?.podId ?? null,
      syncEnvProviders: () => syncEnvProviders().catch((err) => app.log.error({ err: err instanceof Error ? err.message : err }, 'sso: syncing providers from the environment failed')),
      budgetMs,
    });
  const hooks: CoordinatorHooks = {
    acquire: (ctx) => cluster.withLeaseGeneration(ctx.generation, () =>
      acquireAllSpaces(ctx, { registry: coordinator!.registry, sweepIntervalMs: Math.max(cfg.leaseTtlMs, 10_000) }).then(() => undefined)),
    drain: (ctx) => cluster.withLeaseGeneration(cluster.getHeldLease()?.generation, () => drainForHandover(ctx)),
    fenceLocal,
    afterRelease: () => {
      abortPausedSpaceWaits();
      storage.clearSpaceCaches();
      clearSpaceAppearanceCache();
      invalidatePublicSiteCache();
    },
    runMigrations,
    exitHard: () => process.exit(1),
  };
  const c = new ClusterCoordinator({ config: cfg, me, hooks, newClient: newClusterLeaseClient, migrationsApplied: false, log: (m) => app.log.info(m) });
  coordinator = c;
  cluster.setClusterRuntime(c);

  // Never migrate under a live older leader; a newer pod already live means this one starts outdated.
  let superseded = false;
  if (await c.registerPod()) {
    c.startLoops();
    superseded = (await c.waitForOlderLeader(budgetMs)) === 'superseded';
  }
  if (!superseded) {
    const result = await runMigrations();
    if (result === 'hard_outdated') {
      await c.kill();
      coordinator = null;
      cluster.setClusterRuntime(null);
      return startSchemaOutdated();
    }
    c.migrationsApplied = result === 'applied';
  }

  await registerAppRoutes({ skipBootBackfill: true });
  instanceNewPageMode();
  collab.initCollab({ startPruning: false });
  await listenAndAttach();
  // First 077 -> 078 boot: cluster_pods did not exist before the migrations.
  await c.registerPod();
  app.log.info(`[cluster] pod ${c.podId} (${me.codeVersion}, ${me.maxMigration}) joining as ${c.migrationsApplied ? 'standby' : 'outdated'}`);
  await c.start(c.migrationsApplied ? 'standby' : 'outdated');
}

/** A build older than the schema: probes only (/healthz 200, /readyz 503), every other request 503, no route, no socket. */
async function startSchemaOutdated(): Promise<void> {
  schemaOutdatedMode = true;
  app.log.warn('[cluster] the database schema is newer than this build: serving probes only');
  await app.listen({ port: PORT, host: process.env.NODE_ENV === 'production' ? '0.0.0.0' : '127.0.0.1' });
}

// A rejection nobody handled used to end the process silently from Node's side
// and invisibly from ours (no host logs reachable). Record it; don't die for it.
process.on('unhandledRejection', (reason) => {
  // eslint-disable-next-line no-console
  console.error('[process] unhandled rejection:', reason);
});
// A genuine uncaught exception leaves the process in an unknown state, so it
// still exits — but only after saying what it was.
process.on('uncaughtException', (err) => {
  // eslint-disable-next-line no-console
  console.error('[process] uncaught exception:', err);
  // Sentry has already queued it (its own handler runs first); give it a moment to leave.
  void flushSentry(2000).finally(() => process.exit(1));
});

async function shutdown(signal: string): Promise<void> {
  if (shuttingDown) return;
  shuttingDown = true;
  if (cluster.isClusterMode()) {
    app.log.info(`received ${signal}, handing over the cluster lease before shutdown`);
    const c = coordinator;
    if (c) {
      await c.beginStepDown('sigterm');
      // A version step-down that was already running ends 'outdated': stop that pod too.
      if (c.state !== 'stopped') await c.beginStepDown('sigterm');
    }
    await app.close().catch(() => undefined);
    await finishRunningGit(2_000);
    await closePool().catch(() => {});
    await closeRedis().catch(() => {});
    await flushSentry(2000);
    process.exit(0);
  }
  app.log.info(`received ${signal}, flushing collab writes and pending git syncs before shutdown`);
  stopAllPeriodicFetch();
  // Release this process's live assistant runs first: a conversation must not stay blocked until a heartbeat goes stale.
  await assistantRuns.markRunsInterrupted(3_000).catch(() => {});
  try {
    await collab.flushAll({ shutdown: true });
    // Room states a failed save kept in memory would be lost with the process: one more try, not longer than 10 s.
    await collab.settleForShutdown(10_000);
    await flushAllPendingSyncs();
    // Round 19: removes every cached GET /api/git/tree shallow clone's temp
    // dir under os.tmpdir() rather than leaving them for the next boot.
    await stopGitTreeCache();
  } catch (err) {
    app.log.error(err);
  }
  await stopTreeSignal();
  shutdownCodexLogins();
  // Active Codex runs are stopped and given a few seconds to store the refreshed sign-in and remove their auth.json.
  await shutdownCodexRuns(5_000).catch(() => {});
  await app.close();
  // Last: a sync the flush above did not start (a periodic fetch) may still be in git.
  await finishRunningGit(2_000);
  await closePool().catch(() => {});
  await closeRedis().catch(() => {});
  await flushSentry(2000);
  process.exit(0);
}
process.on('SIGINT', () => void shutdown('SIGINT'));
process.on('SIGTERM', () => void shutdown('SIGTERM'));

main().catch((err) => {
  app.log.error(err);
  process.exit(1);
});
