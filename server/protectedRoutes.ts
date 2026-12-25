/**
 * Every route that needs a session (cookie or API token). server/index.ts mounts it in its own child scope;
 * tests mount the same function, so they run the same hooks as production.
 */
import type { FastifyInstance } from 'fastify';
import * as session from './auth/session.js';
import { assertRouteClassified, refuseTokenWritesInReviewSpaces } from './reviewModeGuard.js';
import { registerRoutes } from './routes.js';
import { registerTableRoutes } from './tables/routes.js';
import { registerFormRoutes } from './forms/routes.js';
import { registerExportRoutes } from './export/routes.js';
import { registerAccessRoutes } from './access/routes.js';
import { registerGroupRoutes } from './groups/routes.js';
import { registerPublicSiteAdminRoutes } from './publicSiteRoutes.js';
import { registerSpaceAppearanceRoutes } from './spaceAppearanceRoutes.js';
import { registerPageTimerRoutes } from './pageTimerRoutes.js';
import { registerPropertiesRoutes } from './propertiesRoutes.js';
import { registerBaseRoutes } from './bases/routes.js';
import { registerFileOwnerRoutes } from './fileOwnerRoutes.js';
import { registerSpaceFilesRoutes } from './spaceFilesRoutes.js';
import { registerTrashRoutes } from './trash/routes.js';
import { registerPageChangeRoutes } from './pageChangesRoutes.js';
import { registerTagRoutes } from './tagsRoutes.js';
import { registerSavedSearchRoutes } from './savedSearchesRoutes.js';
import { registerCommentRoutes } from './commentsRoutes.js';
import { registerProposalRoutes } from './proposalsRoutes.js';
import { registerJournalRoutes } from './journalRoutes.js';
import { registerAssistantRoutes } from './assistant/routes.js';
import { registerAssistantAdminRoutes } from './assistant/adminRoutes.js';
import { registerNotificationRoutes } from './notifications/routes.js';
import { registerChatIntegrationProtectedRoutes } from './integrations/chat/routes.js';
import { registerProtectedAuthRoutes } from './auth/routes.js';
import { registerSessionRoutes } from './auth/sessionRoutes.js';
import { registerAuditRoutes } from './auditRoutes.js';
import { registerAuthProviderRoutes } from './auth/providerRoutes.js';
import { registerScimAdminRoutes } from './scim/routes.js';
import { registerArtifactRoutes } from './artifact/routes.js';

/** `skipBootBackfill` (cluster mode): the trash backfill writes data/, so it runs on lease acquisition instead (server/cluster/recovery.ts). */
export function registerProtectedRoutes(protectedScope: FastifyInstance, opts: { skipBootBackfill?: boolean } = {}): void {
  protectedScope.addHook('onRequest', session.requireSession);
  // Agent write mode for API tokens (server/reviewModeGuard.ts). onRoute before the routes: it sees only routes added after it.
  protectedScope.addHook('onRoute', assertRouteClassified);
  protectedScope.addHook('preHandler', refuseTokenWritesInReviewSpaces);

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
  registerFileOwnerRoutes(protectedScope);
  registerTrashRoutes(protectedScope, opts);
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
  // Journal / daily notes of a space (migration 072).
  registerJournalRoutes(protectedScope);
  // Chat link previews: the person's own links, and the instance admin's status page.
  registerChatIntegrationProtectedRoutes(protectedScope);
}
