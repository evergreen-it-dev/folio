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
import { HttpError } from './errors.js';
import * as storage from './storage.js';
import * as collab from './collab.js';
import { registerRoutes, registerPublicShareRoutes, registerPublicInviteRoutes } from './routes.js';
import { registerTableRoutes } from './tables/routes.js';
import { registerFormRoutes, registerPublicFormRoutes } from './forms/routes.js';
import { registerExportRoutes, registerPublicExportRoutes } from './export/routes.js';
import { registerAccessRoutes } from './access/routes.js';
import { registerGroupRoutes } from './groups/routes.js';
import { registerPublicSiteRoutes, registerPublicSiteAdminRoutes } from './publicSiteRoutes.js';
import { publicSiteForShell } from './publicSites.js';
import { resolvePublicSiteHead } from './publicSiteMeta.js';
import { registerLinkPreviewImageRoute } from './linkPreviewImage.js';
import { registerPublicLlmsRoutes } from './publicLlms.js';
import { registerPublicSeoRoutes } from './publicSeo.js';
import { registerSpaceAppearanceRoutes } from './spaceAppearanceRoutes.js';
import { registerPageTimerRoutes } from './pageTimerRoutes.js';
import { registerPropertiesRoutes } from './propertiesRoutes.js';
import { startReviewReminders } from './verification.js';
import { registerBaseRoutes } from './bases/routes.js';
import { registerSpaceFilesRoutes } from './spaceFilesRoutes.js';
import { registerTrashRoutes } from './trash/routes.js';
import { registerPageChangeRoutes } from './pageChangesRoutes.js';
import { registerTagRoutes } from './tagsRoutes.js';
import { registerSavedSearchRoutes } from './savedSearchesRoutes.js';
import { registerCommentRoutes } from './commentsRoutes.js';
import { registerProposalRoutes } from './proposalsRoutes.js';
import { registerAssistantRoutes } from './assistant/routes.js';
import { registerPublicAssistantRoutes } from './assistant/publicRoutes.js';
import { registerAssistantAdminRoutes } from './assistant/adminRoutes.js';
import { registerNotificationRoutes } from './notifications/routes.js';
import * as notificationSocket from './notifications/socket.js';
import { startTreeSignal, stopTreeSignal } from './treeSignal.js';
import * as assistantRuns from './assistant/runs.js';
import { cleanupCodexRunRoot } from './assistant/codexHome.js';
import { shutdownCodexLogins } from './assistant/codexLogin.js';
import { shutdownCodexRuns } from './assistant/codexHome.js';
import { registerCodexRunMcpRoutes, setCodexRunMcpPort } from './assistant/codexRunMcp.js';
import { registerMcpRoutes } from './mcpRoutes.js';
import { registerOAuthRoutes } from './oauth/routes.js';
import { registerChatIntegrationProtectedRoutes, registerChatIntegrationRoutes } from './integrations/chat/routes.js';
import * as session from './auth/session.js';
import { registerPublicAuthRoutes, registerProtectedAuthRoutes } from './auth/routes.js';
import { registerSessionRoutes } from './auth/sessionRoutes.js';
import { registerAuditRoutes } from './auditRoutes.js';
import { registerOidcRoutes } from './auth/oidc.js';
import { registerSamlRoutes } from './auth/saml.js';
import { registerAuthProviderRoutes } from './auth/providerRoutes.js';
import { registerScimAdminRoutes, registerScimRoutes } from './scim/routes.js';
import { syncEnvProviders } from './auth/providers.js';
import { registerGitHubConnectRoutes } from './auth/githubConnect.js';
import { requestLogSerializers } from './logRedaction.js';
import { importJsonIfNeeded } from './auth/importJson.js';
import { ensurePgReachable, getPool, closePool } from './db/pool.js';
import { runMigrations } from '../db/migrate.js';
import { getRedis, closeRedis } from './db/redis.js';
import { registerAssetRoute } from './assetRoute.js';
import { registerFileRoutes } from './fileAccess.js';
import { registerArtifactServeRoutes } from './artifact/serve.js';
import { registerArtifactRoutes } from './artifact/routes.js';
import { ensureAskpassScript } from './gitCredentials.js';
import { startPeriodicFetchForAllSpaces, stopAllPeriodicFetch, flushAllPendingSyncs } from './gitSync.js';
import { stopGitTreeCache } from './gitTree.js';
import { shouldServeSpaFallback, spaStaticOptions } from './spaFallback.js';
import { registerPwaKillSwitch } from './pwa.js';
import { matchShareRoute, renderShareIndexHtml } from './shareMeta.js';
import { renderIndexHtml } from './pageMeta.js';
import { appShellFramingCsp } from './appFraming.js';
import { publicUrlOrOrigin, requestOrigin as originOf } from './publicUrl.js';
import { runBootScan } from './bootScan.js';
import { demoMaxUploadBytes, isDemoMode } from './demo.js';
import { parseTrustProxy } from './trustProxy.js';
import { flushSentry } from './sentry.js';

loadEnv();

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
// Same as `logger: true`, except OAuth callback query strings (one-time codes) are redacted — see logRedaction.ts.
const app = Fastify({ logger: { level: 'info', serializers: requestLogSerializers }, trustProxy });
app.decorateRequest('authUser', null);

app.setErrorHandler((err, request, reply) => {
  if (err instanceof HttpError) {
    reply.status(err.status).send(err.code ? { error: err.message, code: err.code } : { error: err.message });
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

async function main(): Promise<void> {
  // PostgreSQL is the core database (DEV-PLAN round 4): fail fast with a clear hint rather
  // than limping along and failing confusingly on the first request.
  await ensurePgReachable().catch((err: Error) => {
    throw new Error(`${err.message}\n(server refusing to start — Folio's storage layer requires PostgreSQL)`);
  });
  await runMigrations(getPool());
  // A `running` ai_runs row with no in-memory RunState behind it (runs.ts) is
  // a run this process died mid-turn — mark it `error` so it doesn't sit
  // "running" forever after a restart (05.09.2026, continuous runs).
  await assistantRuns.recoverAfterRestart();
  // A Codex run directory left by a crash may still hold a user's auth.json: gone before anything can start.
  await cleanupCodexRunRoot();
  // Single sign-on providers defined in the environment (FOLIO_OIDC_<SLUG>_*, FOLIO_SAML_<SLUG>_*, GOOGLE_*) -> auth_providers rows.
  await syncEnvProviders().catch((err) => app.log.error({ err: err instanceof Error ? err.message : err }, 'sso: syncing providers from the environment failed'));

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

  // --- Public: health + the auth gate's own three routes ------------------
  app.get('/api/health', async () => ({ ok: true }));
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
    protectedScope.addHook('onRequest', session.requireSession);

    // /files/<space>/... (share-token-or-session) and /a/:sha/:filename (fully
    // public) both moved OUT of this scope in round 8's follow-up — see the
    // dedicated filesScope above and the public /a/ route above that, plus
    // their doc comments for why each had to leave this blanket-requireSession
    // scope specifically.

    registerProtectedAuthRoutes(protectedScope);
    // Stage 4 (groups + SSO): sign-in sessions (own / admin) and the instance audit log screen's API.
    registerSessionRoutes(protectedScope);
    registerAuditRoutes(protectedScope);
    registerRoutes(protectedScope);
    // R26/R23/R27: each round owns its own route module (server/tables,
    // server/export, server/access) instead of growing server/routes.ts —
    // see DEV-PLAN.md's "Round 26" for why (that file is the single biggest
    // source of merge conflicts across parallel rounds). One line each, added
    // once by the orchestrator; the round's own agents never touch this file.
    registerTableRoutes(protectedScope);
    registerFormRoutes(protectedScope);
    registerExportRoutes(protectedScope);
    registerAccessRoutes(protectedScope);
    registerGroupRoutes(protectedScope);
    registerPublicSiteAdminRoutes(protectedScope);
    // 14.10.2026: GET/PUT /api/spaces/:space/appearance and its assets — the space's `.folio/` folder.
    registerSpaceAppearanceRoutes(protectedScope);
    registerPropertiesRoutes(protectedScope);
    // 16.10.2026: Obsidian Bases — a `.base` page's rows, its YAML, the visual editor's writes, ```base blocks.
    registerBaseRoutes(protectedScope);
    // 21.10.2026: artifacts — publish / replace / download a bundle, and the bridge's server-side state.
    registerArtifactRoutes(protectedScope);
    // 16.10.2026: the shared page timer — state in memory, fan-out over the /events socket (server/pageTimer.ts).
    registerPageTimerRoutes(protectedScope);
    registerSpaceFilesRoutes(protectedScope);
    registerTrashRoutes(protectedScope);
    registerPageChangeRoutes(protectedScope);
    registerAssistantRoutes(protectedScope);
    registerAssistantAdminRoutes(protectedScope);
    // /admin/auth: single sign-on providers (instance admin, cookie only).
    registerAuthProviderRoutes(protectedScope);
    registerScimAdminRoutes(protectedScope);
    registerNotificationRoutes(protectedScope);
    // 14.10.2026 (Obsidian wave 3): tag pages + rename, and the person's saved searches.
    registerTagRoutes(protectedScope);
    registerSavedSearchRoutes(protectedScope);
    // 02.11.2026: inline comment threads on doc pages (anchors are opaque Y.RelativePosition bytes).
    registerCommentRoutes(protectedScope);
    // 09.11.2026: agent write mode of a space and its review queue (migration 062).
    registerProposalRoutes(protectedScope);
    // Chat link previews: the person's own links, and the instance admin's status page.
    registerChatIntegrationProtectedRoutes(protectedScope);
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

  await ensureAskpassScript();

  // Boot scan (storage.scanAllSpaces): migrates any leftover data/spaces/<slug> into
  // data/repos/<slug> (git-initializing it), registers every data/repos dir not yet in
  // the `spaces` table (round 3), then indexes every space. This populates `spaces` +
  // `pages_index` from disk FIRST — the one-shot JSON import inserts space_members rows
  // that have a foreign key on spaces(slug), so the spaces registry must already exist
  // by the time it runs.
  //
  // Incident 15.09: this used to await the WHOLE scan — every space's pages —
  // before app.listen, in one unguarded loop. When re-indexing got heavy and a
  // single space's scan threw, main() rejected and the process died before ever
  // opening its port, on every restart and every image. Now only the registry
  // (fast, and what importJsonIfNeeded/periodic fetch/collab lookups need) runs
  // before listen; page indexing runs after, per space and isolated — see
  // server/bootScan.ts.
  const spacesToIndex = await storage.prepareSpacesRegistry();
  await importJsonIfNeeded();
  await startPeriodicFetchForAllSpaces();

  collab.initCollab();
  startReviewReminders();

  if (isDemoMode() && trustProxy === false) {
    app.log.warn('demo mode without TRUST_PROXY: behind a reverse proxy every visitor shares one IP, so the login rate limit (10/min) is shared by all. Set TRUST_PROXY=true.');
  }
  await app.listen({ port: PORT, host: process.env.NODE_ENV === 'production' ? '0.0.0.0' : '127.0.0.1' });
  const address = app.server.address();
  if (address && typeof address === 'object') setCodexRunMcpPort(address.port);
  collab.attachToServer(app.server);
  // Round 31: a second 'upgrade' listener — the /events socket. Both return
  // early for a path that is not theirs, so the order here does not matter (see notifications/socket.ts).
  notificationSocket.attachToServer(app.server);
  // The sidebar's live "tree changed" signal rides on that same socket — see server/treeSignal.ts.
  // Not awaited past its first attempt and never fatal: without it the sidebar still refetches on focus and by the poll.
  await startTreeSignal();

  // Deliberately not awaited: the server is up and serving while this catches up.
  void runBootScan(spacesToIndex);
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

let shuttingDown = false;
async function shutdown(signal: string): Promise<void> {
  if (shuttingDown) return;
  shuttingDown = true;
  app.log.info(`received ${signal}, flushing collab writes and pending git syncs before shutdown`);
  stopAllPeriodicFetch();
  try {
    await collab.flushAll();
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
