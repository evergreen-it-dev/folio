/**
 * The HTTP wrapper of server/journal.ts (contract: shared/journal.ts).
 *
 *   PATCH /api/spaces/:space/journal-settings   space admin, COOKIE SESSION ONLY -> { slug, journal }
 *   GET   /api/spaces/:space/journal            viewer+  ?from=YYYY-MM-DD&to=YYYY-MM-DD -> JournalListResponse
 *   POST  /api/spaces/:space/journal/:date      editor+, write scope -> JournalDayResponse (get-or-create, idempotent)
 *
 * In a review-mode space the POST is refused to an API token by the review guard (server/reviewModeGuard.ts);
 * the MCP tool `journal_day` queues the new day page as a proposal instead, exactly like create_page.
 */
import type { FastifyInstance } from 'fastify';
import { updateJournalSettingsBodySchema, type JournalDayResponse, type JournalListResponse, type JournalSettings } from '../shared/journal.js';
import { recordAudit } from './audit.js';
import * as session from './auth/session.js';
import { assertNotDemo } from './demo.js';
import * as journal from './journal.js';
import { parseBody } from './validate.js';

export function registerJournalRoutes(app: FastifyInstance): void {
  app.patch('/api/spaces/:space/journal-settings', async (request): Promise<{ slug: string; journal: JournalSettings | null }> => {
    assertNotDemo('Changing the journal settings');
    session.requireCookieAuth(request);
    const { space } = request.params as { space: string };
    await session.requireSpaceRole(request, space, 'admin');
    session.requireWriteScope(request);
    const body = parseBody(updateJournalSettingsBodySchema, request.body);
    const { previous, current } = await journal.setJournal(space, body);
    recordAudit(request.authUser!.id, 'space.journal_settings', space, { journal: current, previous });
    return { slug: space, journal: current };
  });

  app.get('/api/spaces/:space/journal', async (request): Promise<JournalListResponse> => {
    const { space } = request.params as { space: string };
    const query = request.query as { from?: string; to?: string };
    const role = await session.requireSpaceRole(request, space, 'viewer');
    const from = journal.requireJournalDate(query.from ?? '');
    const to = journal.requireJournalDate(query.to ?? '');
    const readable = await session.readablePageIds(request.authUser!, space, role);
    return journal.listDays(space, from, to, readable);
  });

  app.post('/api/spaces/:space/journal/:date', async (request, reply): Promise<JournalDayResponse> => {
    const { space, date } = request.params as { space: string; date: string };
    await session.requireSpaceRole(request, space, 'editor');
    session.requireWriteScope(request);
    const { day, created } = await journal.ensureDay(request.authUser!, space, journal.requireJournalDate(date), { create: true });
    if (created) reply.status(201);
    return { ...day!, created };
  });
}
