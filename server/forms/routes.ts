/**
 * Round FORMS — two route groups, registered separately by server/index.ts
 * (mirrors registerTableRoutes vs registerPublicShareRoutes there):
 *
 *  - registerFormRoutes: protected (session required) — "Create a form" on
 *    an existing table.
 *  - registerPublicFormRoutes: OUTSIDE index.ts's protectedScope, same
 *    reasoning as the /files/ share-token scope and /api/share/:token
 *    itself — POST /api/forms/:id/submit must be reachable by an anonymous
 *    share-link guest, and protectedScope's blanket requireSession hook
 *    would 401 them before this handler ever ran. It still accepts a signed-
 *    in session (a space member submitting while logged in) — it just does
 *    that check itself instead of via the hook.
 */
import type { FastifyInstance } from 'fastify';
import { submitFormBodySchema, type SubmitFormResponse } from '../../shared/contracts.js';
import { badRequest, forbidden, notFound, tooManyRequests } from '../errors.js';
import * as storage from '../storage.js';
import { isAgentPath } from '../agentPath.js';
import * as session from '../auth/session.js';
import * as shares from '../shares.js';
import * as gitSync from '../gitSync.js';
import * as proposals from '../proposals.js';
import { parseBody } from '../validate.js';
import { editablePairedTable, FormValidationError, resolvePairedTableId, submitForm } from './service.js';
import { checkAnonymousSubmitRateLimit } from './rateLimit.js';

/** "Create a form" on an existing table page (spec: fields derived from its columns). Editor+ — this writes a new file next to the table. */
export function registerFormRoutes(app: FastifyInstance): void {
  app.post('/api/pages/:id/create-form', async (request, reply) => {
    const { id } = request.params as { id: string };
    const entry = await session.requirePageRole(request, id, 'editor');
    session.requireWriteScope(request);
    if (entry.kind !== 'table') throw badRequest('page is not a data table');
    await session.requireAgentWriteAllowed(request.authUser!, entry.space, storage.childFolderOf(entry));
    gitSync.recordEditor(entry.space, { name: request.authUser!.name, email: request.authUser!.email });
    const meta = await storage.createFormFromTable(id);
    gitSync.noteActivity(entry.space);
    reply.status(201);
    return meta;
  });

  /**
   * Bugfix (owner repro, 22.09.2026): the paired table's page id used to be
   * resolved CLIENT-side, from the form's `table` frontmatter path, via the
   * generic `GET /api/resolve?path=...` — which 404s the instant that path
   * has gone stale (see storage.resolvePairedTableEntry's doc comment for
   * why nothing ever kept it fresh) and, with the query's own `retry:
   * false`, stayed broken forever with a "try again" message that lied.
   * Resolving it HERE instead — where resolvePairedTableId's tree-position
   * fallback and self-heal actually live — fixes both: a stale path now
   * resolves anyway, and a genuine failure reports why.
   */
  app.get('/api/forms/:id/table', async (request) => {
    const { id } = request.params as { id: string };
    const entry = await session.requirePageRole(request, id, 'editor');
    if (entry.kind !== 'form') throw badRequest('page is not a form');
    const form = await storage.readFreshFormDoc(id);
    // Healing writes the file: a token (read scope, or write in a review space, where GET passes the guard) never heals.
    const editable = await editablePairedTable(entry, request.authUser!);
    if (editable && request.tokenScopes === undefined) await resolvePairedTableId(entry, form.table, { tableId: form.tableId, heal: true }).catch(() => {});
    return { id: editable ?? (await resolvePairedTableId(entry, form.table, { tableId: form.tableId })) };
  });
}

export function registerPublicFormRoutes(app: FastifyInstance): void {
  app.post('/api/forms/:id/submit', async (request, reply) => {
    const { id } = request.params as { id: string };
    const body = parseBody(submitFormBodySchema, request.body);
    const entry = await storage.getEntry(id);
    if (!entry || entry.kind !== 'form') throw notFound('form');

    // Space member (viewer+ — spec: submitting is allowed at the READ role,
    // deliberately looser than the editor+ every other write on this page
    // kind needs) takes priority over a share token even if one was sent.
    // Outside the protected scope: request.tokenScopes is never set here, the token's scopes come from resolveAuth.
    const resolved = await session.resolveAuth(request);
    // Same CSRF rule requireSession applies: a Teams-tab cookie is SameSite=None, so a foreign Origin is refused.
    if (session.teamsCrossOriginRefused(resolved, request)) return reply.status(403).send({ error: 'cross-origin request refused' });
    const authed = resolved?.user ?? null;
    let submitterLabel: string;
    let guestShareId: string | undefined;
    // A signed-in caller who may read the form's page submits as that person. One who may not (no role in the space,
    // a page restriction they do not pass, `.agent/**`) is treated like /collab treats them: with a share token for
    // THIS form they fall through to the guest path below (the link is the capability, and the answer is recorded as the
    // guest's, not as the user's name); without one it is the 404 of an unknown form, so the id is no existence probe.
    let asMember = false;
    if (authed) {
      const role = await session.effectiveRole(authed, entry.space);
      // Page gate, same as session.requirePageRole(viewer): a `.agent/**` form 404s for anyone who can't administer the
      // space, and a page the caller cannot read (a restriction they don't pass) 404s the same way; a role too low would be a 403,
      // but viewer is the lowest. The responses table's role is deliberately NOT required: people may submit without seeing the responses.
      asMember =
        session.roleAtLeast(role, 'viewer') &&
        !(isAgentPath(entry.relPath) && !(await session.canAdministerSpace(authed, entry.space))) &&
        session.roleAtLeast(await session.effectivePageRole(authed, entry), 'viewer');
      if (!asMember && !body.shareToken) throw notFound('form');
    }
    if (authed && asMember) {
      const scopes = resolved?.tokenScopes;
      if (scopes !== undefined) {
        if (!scopes.includes('write')) throw forbidden('this action requires a token with write scope');
        await proposals.assertTokenMayWriteDirect(entry.space, 'submitting a form');
      }
      submitterLabel = authed.name;
    } else {
      // The token is checked FIRST: an absent, unknown or other-page token is the 404 of an unknown form (a 403 would
      // confirm the form id exists to a prober). Only a guest holding a VALID token for this very form already knows the
      // page exists, so they keep the localized 403 when the form takes no anonymous answers.
      if (!body.shareToken) throw notFound('form');
      const share = await shares.resolveShareToken(body.shareToken);
      if (!share || share.pageId !== id) throw notFound('form');
      const form = await storage.readFreshFormDoc(id);
      if (!form.public) throw forbidden('this form does not accept anonymous submissions');
      const limit = checkAnonymousSubmitRateLimit(body.shareToken, request.ip);
      if (limit.limited) {
        reply.header('Retry-After', String(limit.retryAfterSeconds ?? 60));
        throw tooManyRequests('too many submissions from this link — try again in a minute');
      }
      submitterLabel = 'anonymous';
      guestShareId = share.id;
    }

    try {
      const result = await submitForm(entry, submitterLabel, body.values, {
        anonymous: !asMember,
        administrator: asMember && authed !== null && (await session.canAdministerSpace(authed, entry.space)),
      });
      gitSync.recordEditor(
        entry.space,
        asMember && authed ? { name: authed.name, email: authed.email } : { name: `Guest via share ${guestShareId!.slice(0, 8)}`, email: 'guest@folio.local' },
      );
      gitSync.noteActivity(entry.space);
      reply.status(201);
      return { ok: true, rowId: result.rowId } satisfies SubmitFormResponse;
    } catch (err) {
      if (err instanceof FormValidationError) {
        reply.status(400);
        return { error: 'validation failed', fields: err.errors };
      }
      throw err;
    }
  });
}
