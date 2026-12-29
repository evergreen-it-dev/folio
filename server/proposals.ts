/**
 * Agent write mode and the review queue (migration 062, contract shared/proposals.ts).
 *
 * In a space set to `review`, a Markdown edit made by an AGENT — edit_page, update_page
 * and create_page over MCP (external agents and the built-in assistant alike), PUT
 * /api/pages/:id with an API token — is not written. It lands here as a proposal;
 * an editor accepts it (the text is then applied through collab.editDocBody, the
 * path every direct write takes) or rejects it. Typing in the browser never comes
 * through here.
 *
 * Git: an accepted proposal is recorded under the REVIEWER's name (the editor who
 * pressed Accept is who published the text); who proposed it, and with which token,
 * stays in audit_log (proposal.created / proposal.accepted).
 *
 * The HTTP wrapper is server/proposalsRoutes.ts; the MCP tools call
 * submitProposal() and submitPageEdit() from server/mcp.ts.
 */
import { createHash } from 'node:crypto';
import type { User } from '../shared/contracts.js';
import { PROPOSAL_CHANGED_CODE, PROPOSAL_STALE_CODE } from '../shared/proposals.js';
import type { PageProposalDetail, PageProposalSummary, ProposalKind, ProposalStatus, AgentWriteMode } from '../shared/proposals.js';
import { recordAudit } from './audit.js';
import { isAgentPath } from './agentPath.js';
import * as session from './auth/session.js';
import * as collab from './collab.js';
import { query, queryOne } from './db/pool.js';
import { badRequest, conflict, forbidden, HttpError, notFound } from './errors.js';
import * as gitSync from './gitSync.js';
import * as notifications from './notifications/dispatch.js';
import { loadUnindexedRuleSources, resolvePageRole } from './access/roles.js';
import { spaceRoleSql } from './access/roleSql.js';
import { parseOwner } from '../shared/verification.js';
import * as pageAccess from './pageAccess.js';
import * as storage from './storage.js';
import { rulesOfTrashedPage, trashedRulesAbove } from './trash/access.js';
import { journalDayAt } from './journal.js';
import type { PageIndexEntry } from './storage.js';

/** Told to the agent (and to a model reading a tool result), so English. */
export const PROPOSED_MESSAGE =
  'The edit was sent for review and will be applied when an editor accepts it; there is no need to repeat it. Sending a new edit to the same page replaces this one while it is open.';

/** The same for edit_page, whose next call builds on the open proposal (submitPageEdit). */
export const PROPOSED_EDIT_MESSAGE =
  'The edit was sent for review and will be applied when an editor accepts it; there is no need to repeat it. Another edit_page call on the same page adds to this proposal while it is open and the page is unchanged; `change` shows everything it holds.';

export function reviewRefusal(what: string): string {
  return `This space is in review mode: ${what} is not available to agents, because only Markdown page edits (edit_page, update_page, create_page) can be sent for review so far. Ask a person to make this change, or ask a space admin to switch the space back to direct mode.`;
}

// ---------------------------------------------------------------------------
// The setting
// ---------------------------------------------------------------------------

export async function getAgentWriteMode(space: string): Promise<AgentWriteMode> {
  const row = await queryOne<{ agent_write_mode: AgentWriteMode }>('SELECT agent_write_mode FROM spaces WHERE slug = $1', [space]);
  return row?.agent_write_mode === 'review' ? 'review' : 'direct';
}

/** Slugs of every space in review mode: one query for the whole space list. */
export async function reviewModeSpaces(): Promise<Set<string>> {
  const rows = await query<{ slug: string }>("SELECT slug FROM spaces WHERE agent_write_mode = 'review'");
  return new Set(rows.map((r) => r.slug));
}

export async function setAgentWriteMode(space: string, mode: AgentWriteMode): Promise<AgentWriteMode> {
  const row = await queryOne<{ agent_write_mode: AgentWriteMode; previous: AgentWriteMode }>(
    `UPDATE spaces s SET agent_write_mode = $2
       FROM (SELECT agent_write_mode AS previous FROM spaces WHERE slug = $1) old
      WHERE s.slug = $1 RETURNING s.agent_write_mode, old.previous`,
    [space, mode],
  );
  if (!row) throw notFound('space');
  return row.previous;
}

/** REST: a token-authenticated request to something the review queue does not cover is refused in a review space. */
export async function assertTokenMayWriteDirect(space: string, what: string): Promise<void> {
  if ((await getAgentWriteMode(space)) === 'review') throw forbidden(reviewRefusal(what));
}

// ---------------------------------------------------------------------------
// Hash of a page's text
// ---------------------------------------------------------------------------

/** Line endings and surrounding blank space do not change a text's meaning, so they do not make a proposal stale. */
export function hashText(text: string): string {
  return createHash('sha256').update(collab.normalizeEol(text).trim()).digest('hex');
}

/** What the page says right now: the live room when one is open, else the file. */
export async function currentText(pageId: string): Promise<string> {
  // A room still closing has not written its last text to the file yet: read after it has.
  await collab.roomSettled(pageId, false);
  return collab.getLiveText(pageId) ?? (await storage.readFreshDocBody(pageId));
}

// ---------------------------------------------------------------------------
// Rows
// ---------------------------------------------------------------------------

interface ProposalRow {
  id: string;
  space_slug: string;
  page_id: string | null;
  parent_path: string;
  title: string | null;
  dedupe_key: string;
  base_hash: string | null;
  markdown: string;
  author_id: string;
  author_name: string | null;
  token_id: string;
  source: 'mcp' | 'rest' | 'assistant';
  status: 'pending' | 'accepted' | 'rejected';
  reviewer_id: string | null;
  reviewer_name: string | null;
  review_comment: string | null;
  result_page_id: string | null;
  created_at: Date;
  updated_at: Date;
  decided_at: Date | null;
  proposal_revision: string;
}

/**
 * What a proposal says, as one value: resubmitting replaces the row under the same id, so a decision names the version the
 * reviewer read, and the claim below applies only to the row as it was loaded.
 */
const REVISION = `encode(sha256(convert_to(json_build_array(p.id, p.page_id, p.parent_path, p.title, p.base_hash, p.markdown)::text, 'UTF8')), 'hex')`;

const SELECT = `SELECT p.*, a.name AS author_name, r.name AS reviewer_name, ${REVISION} AS proposal_revision
                  FROM page_proposals p
                  LEFT JOIN users a ON a.id = p.author_id
                  LEFT JOIN users r ON r.id = p.reviewer_id`;

async function loadRow(id: string): Promise<ProposalRow | undefined> {
  if (!/^[0-9a-f-]{36}$/i.test(id)) return undefined;
  return queryOne<ProposalRow>(`${SELECT} WHERE p.id = $1`, [id]);
}

export interface Submission {
  space: string;
  /** The page being changed; omit for a page that does not exist yet. */
  pageId?: string;
  parentPath?: string;
  title?: string;
  markdown: string;
  /** The bodyRevision the agent read. A proposal built on text that has changed since is refused, as a direct write is. */
  baseRevision?: string;
  author: User;
  tokenId: string;
  source: 'mcp' | 'rest' | 'assistant';
}

export interface SubmitResult {
  proposalId: string;
  /** True when an open proposal of the same token on the same page was replaced instead of a new one being added. */
  replaced: boolean;
  /** The page's text the proposal was made against; absent for a new page. */
  currentMarkdown?: string;
}

function newPageKey(space: string, parentPath: string, title: string): string {
  return `new:${space}:${storage.normalizeDirParam(parentPath)}/${title.trim().toLowerCase()}`;
}

/**
 * Queues an edit. The same author with the same token proposing again for the same
 * page (or the same new page) REPLACES the open proposal — same row, same id — and
 * tells nobody again: reviewers were already told there is something to look at.
 */
export async function submitProposal(input: Submission): Promise<SubmitResult> {
  // Nothing could be stored: 400 here, not an error from the database.
  storage.requireStorableText(input.title, 'title');
  storage.requireStorableMarkdown(input.markdown);
  const key = input.pageId ?? newPageKey(input.space, input.parentPath ?? '', input.title ?? '');
  return withProposalLock(key, () => submitLocked(input));
}

// One writer process serves the queue. Wait in memory, never on a pooled connection: the page write itself needs the
// pool. Keys are apart from the page file locks, so a holder may write the page. Two kinds of key: `proposal:` orders
// what is queued, `decision:` keeps a decision and a targeted edit (which reads the page and the open proposal) apart;
// a plain submission does not wait for a decision. Only submitPageEdit takes both, in that order.
function withDecisionLock<T>(key: string, fn: () => Promise<T>): Promise<T> {
  return storage.withDocFileLock(`decision:${key}`, fn);
}

function withProposalLock<T>(key: string, fn: () => Promise<T>): Promise<T> {
  return storage.withDocFileLock(`proposal:${key}`, fn);
}

async function submitLocked(input: Submission): Promise<SubmitResult> {
  let title = input.title ?? '';
  let baseHash: string | null = null;
  let current: string | undefined;
  let dedupeKey: string;
  if (input.pageId) {
    const entry = await storage.requireEntry(input.pageId);
    if (entry.kind !== 'doc') throw badRequest('only document pages can be sent for review');
    title = entry.title;
    current = await currentText(entry.id);
    if (input.baseRevision !== undefined && collab.bodyRevision(current) !== input.baseRevision) throw new collab.RevisionConflictError(collab.bodyRevision(current));
    baseHash = hashText(current);
    dedupeKey = entry.id;
  } else {
    if (!title.trim()) throw badRequest('title is required');
    dedupeKey = newPageKey(input.space, input.parentPath ?? '', title);
  }

  const rows = await query<{ id: string; inserted: boolean }>(
    `INSERT INTO page_proposals (space_slug, page_id, parent_path, title, dedupe_key, base_hash, markdown, author_id, token_id, source)
     VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10)
     ON CONFLICT (dedupe_key, author_id, token_id) WHERE status = 'pending'
     DO UPDATE SET markdown = EXCLUDED.markdown, base_hash = EXCLUDED.base_hash, title = EXCLUDED.title, source = EXCLUDED.source, updated_at = now()
     RETURNING id, (xmax = 0) AS inserted`,
    [input.space, input.pageId ?? null, storage.normalizeDirParam(input.parentPath ?? ''), title, dedupeKey, baseHash, input.markdown, input.author.id, input.tokenId, input.source],
  );
  const { id, inserted } = rows[0];

  recordAudit(input.author.id, 'proposal.created', id, {
    space: input.space,
    pageId: input.pageId ?? null,
    tokenId: input.tokenId,
    source: input.source,
    replaced: !inserted,
  });
  if (inserted) {
    // A failure of the bell never fails the write that was just queued.
    await announce(id, input).catch((err) => {
      // eslint-disable-next-line no-console
      console.error('[proposals] could not notify reviewers:', err);
    });
  }
  return { proposalId: id, replaced: !inserted, currentMarkdown: current };
}

/** Tries before an edit without `baseRevision` gives up on a page that keeps changing while it is queued. */
const EDIT_ATTEMPTS = 5;

/**
 * Queues a targeted edit of a page (edit_page): the proposal holds the whole resulting text. `edit` gets the page's
 * text as it is now — or this token's own open proposal, so that several edits in a row add up instead of the last one
 * replacing the others. Once the page is no longer the text that proposal was made from, the edits fit neither: they are
 * refused, and the proposal stays as it is. Null when the edit changes nothing.
 */
export async function submitPageEdit(
  input: Omit<Submission, 'markdown'> & { pageId: string },
  edit: (text: string) => Promise<string>,
): Promise<(SubmitResult & { currentMarkdown: string; markdown: string }) | null> {
  // One at a time per page: two parallel edits would each start from the proposal without the other.
  return withProposalLock(input.pageId, () => withDecisionLock(input.pageId, async () => {
    for (let attempt = 1; ; attempt++) {
      const current = collab.normalizeEol(await currentText(input.pageId));
      const revision = collab.bodyRevision(current);
      if (input.baseRevision !== undefined && revision !== input.baseRevision) throw new collab.RevisionConflictError(revision);
      const open = await queryOne<{ id: string; markdown: string; base_hash: string | null }>(
        "SELECT id, markdown, base_hash FROM page_proposals WHERE dedupe_key = $1 AND author_id = $2 AND token_id = $3 AND status = 'pending'",
        [input.pageId, input.author.id, input.tokenId],
      );
      if (open && open.base_hash !== hashText(current)) {
        throw conflict(
          `stale_proposal: the page has changed since your open proposal ${open.id} was made, so these edits were not added to it; nothing was sent, and the proposal still waits for review as it was. Ask a reviewer to accept or reject it, then edit again. Or start over from the page as it is now: read it and send its whole new text with update_page, which replaces that proposal and drops the edits it holds`,
        );
      }
      const text = open ? collab.normalizeEol(open.markdown) : current;
      const markdown = await edit(text);
      if (markdown === text) return null;
      // An edit must not turn the start of the text into front matter; a whole text sent with update_page may carry one.
      if (!storage.opensFrontMatter(text) && storage.opensFrontMatter(markdown)) (await storage.bodyKeptCheck(await storage.requireEntry(input.pageId)))(markdown);
      try {
        // Naming the revision keeps the queued text and the base it is compared with in step.
        storage.requireStorableMarkdown(markdown);
        const sent = await submitLocked({ ...input, markdown, baseRevision: revision });
        return { ...sent, currentMarkdown: current, markdown };
      } catch (err) {
        if (!(err instanceof collab.RevisionConflictError) || input.baseRevision !== undefined || attempt === EDIT_ATTEMPTS) throw err;
      }
    }
  }));
}

/** The page's owner (a restricted page has one), else the admins of the space. */
/** Who owns the page: the `owner` property (shared/verification.ts), else the owner of a closed page. Empty when it has neither. */
async function pageOwnersOf(pageId: string): Promise<string[]> {
  const page = await queryOne<{ frontmatter: Record<string, unknown> | null }>('SELECT frontmatter FROM pages_index WHERE id = $1', [pageId]);
  const username = parseOwner(page?.frontmatter?.owner);
  if (username) {
    const user = await queryOne<{ id: string }>('SELECT id FROM users WHERE username = $1 AND NOT disabled AND NOT is_system', [username]);
    if (user) return [user.id];
  }
  const closed = await queryOne<{ owner_id: string }>('SELECT owner_id FROM page_access WHERE page_id = $1', [pageId]);
  return closed ? [closed.owner_id] : [];
}

async function spaceAdminsOf(space: string): Promise<string[]> {
  const admins = await query<{ id: string }>(
    `SELECT u.id FROM users u WHERE u.disabled = false AND NOT u.is_system AND ${spaceRoleSql('u.id', '$1')} = 'admin'`,
    [space],
  );
  return admins.map((a) => a.id);
}

async function announce(proposalId: string, input: Submission): Promise<void> {
  const payload = {
    proposalId,
    proposalKind: input.pageId ? 'update' : 'create',
    pageTitle: input.title,
    authorId: input.author.id,
    authorName: input.author.name,
  };
  // A page that does not exist yet has no page to check the reader against: the
  // space is the unit (deliverToSpace), so a proposal to create a page is not lost.
  if (!input.pageId) {
    // Below a restricted page the proposed title is as private as that page: only an admin let in there hears of it.
    const admins: string[] = [];
    for (const id of await spaceAdminsOf(input.space)) {
      if (await mayReviewBelow(id, input.space, storage.normalizeDirParam(input.parentPath ?? ''))) admins.push(id);
    }
    await notifications.deliverToSpace(admins, 'proposal_pending', input.space, { ...payload, pageTitle: input.title });
    return;
  }
  // The owner first; an owner who is gone or can no longer read the page leaves the proposal with the space's admins.
  const told = await notifications.deliverToPage(await pageOwnersOf(input.pageId), 'proposal_pending', input.pageId, payload);
  if (told.length === 0) await notifications.deliverToPage(await spaceAdminsOf(input.space), 'proposal_pending', input.pageId, payload);
}

// ---------------------------------------------------------------------------
// Reading
// ---------------------------------------------------------------------------

/** Is the user let in as an editor by every one of these rules of trashed pages: as its owner or by name, like the trash itself decides (trash/access.ts canReadTrashedTarget). */
function passesTrashedRules(userId: string, rules: ReadonlyArray<storage.TrashAccessEntry>): boolean {
  const restrictions = rules.map((rule) => ({ pageId: rule.pageId, ownerId: rule.ownerId, userGrant: rule.grants.find((grant) => grant.userId === userId)?.role }));
  return session.roleAtLeast(resolvePageRole(userId, 'editor', { restrictions }), 'editor');
}

/**
 * The page of a proposal is not in the index any more. Its restriction still decides who may read the proposed text:
 * the rule the trash keeps, or the row that outlives the index (a file a sync took away). When neither knows the
 * page (deleted for good), nothing says who was let in, so nobody is.
 */
async function mayReviewGonePage(user: User, space: string, pageId: string): Promise<boolean> {
  const kept = await loadUnindexedRuleSources(user.id, pageId, space);
  if (!session.roleAtLeast(resolvePageRole(user.id, 'editor', kept), 'editor')) return false;
  const trashed = await rulesOfTrashedPage(space, pageId);
  return trashed ? passesTrashedRules(user.id, trashed) : kept.restrictions.length > 0;
}

/** A page proposed for `parentPath` would inherit the restrictions of the pages above it: may the user edit there. */
async function mayReviewBelow(userId: string, space: string, parentPath: string): Promise<boolean> {
  if (!parentPath) return true;
  if (!session.roleAtLeast(await pageAccess.roleInFolder(userId, space, parentPath), 'editor')) return false;
  return passesTrashedRules(userId, await trashedRulesAbove(space, parentPath));
}

/** May `user` review (see, accept, reject) this proposal. Page-level restrictions and `.agent/**` apply. */
async function mayReview(user: User, row: ProposalRow): Promise<boolean> {
  if (session.isSystemUser(user)) return false;
  if (!session.roleAtLeast(await session.effectiveRole(user, row.space_slug), 'editor')) return false;
  const pageId = row.page_id ?? row.result_page_id;
  if (isAgentPath(row.parent_path) && !(await session.canAdministerSpace(user, row.space_slug))) return false;
  if (!pageId) return mayReviewBelow(user.id, row.space_slug, row.parent_path);
  const entry = await storage.getEntry(pageId);
  // Gone (trashed): whoever could edit the page can still reject the proposal.
  if (!entry) return mayReviewGonePage(user, row.space_slug, pageId);
  return session.roleAtLeast(await session.effectivePageRole(user, entry), 'editor');
}

async function currentHashOf(row: ProposalRow): Promise<string | null | undefined> {
  if (!row.page_id) return null;
  const entry = await storage.getEntry(row.page_id);
  if (!entry || entry.kind !== 'doc') return undefined;
  return hashText(await currentText(entry.id));
}

async function summarize(row: ProposalRow, known?: { hash: string | null | undefined }): Promise<PageProposalSummary> {
  let status: ProposalStatus = row.status;
  if (row.status === 'pending' && row.page_id) {
    const hash = known ? known.hash : await currentHashOf(row);
    if (hash === undefined || hash !== row.base_hash) status = 'stale';
  }
  const entry = row.page_id ? await storage.getEntry(row.page_id) : undefined;
  return {
    id: row.id,
    space: row.space_slug,
    kind: (row.page_id ? 'update' : 'create') satisfies ProposalKind,
    pageId: row.page_id,
    title: entry?.title ?? row.title ?? '',
    parentPath: row.parent_path,
    status,
    authorId: row.author_id,
    authorName: row.author_name,
    tokenId: row.token_id,
    source: row.source,
    reviewerName: row.reviewer_name,
    reviewComment: row.review_comment,
    createdAt: row.created_at.toISOString(),
    updatedAt: row.updated_at.toISOString(),
    decidedAt: row.decided_at ? row.decided_at.toISOString() : null,
    resultPageId: row.result_page_id,
  };
}

/** Open proposals (pending, stale) of a space the caller may review, newest first; or the decided ones. */
export async function listProposals(user: User, space: string, which: 'open' | 'decided' = 'open'): Promise<PageProposalSummary[]> {
  const rows = await query<ProposalRow>(
    `${SELECT} WHERE p.space_slug = $1 AND p.status ${which === 'open' ? "= 'pending'" : "<> 'pending'"} ORDER BY p.updated_at DESC LIMIT 200`,
    [space],
  );
  const out: PageProposalSummary[] = [];
  for (const row of rows) if (await mayReview(user, row)) out.push(await summarize(row));
  return out;
}

export async function listPageProposals(user: User, entry: PageIndexEntry): Promise<PageProposalSummary[]> {
  if (!session.roleAtLeast(await session.effectivePageRole(user, entry), 'editor')) return [];
  const rows = await query<ProposalRow>(`${SELECT} WHERE p.page_id = $1 AND p.status = 'pending' ORDER BY p.updated_at DESC`, [entry.id]);
  const out: PageProposalSummary[] = [];
  for (const row of rows) if (await mayReview(user, row)) out.push(await summarize(row));
  return out;
}

export async function getProposal(user: User, id: string): Promise<PageProposalDetail> {
  const row = await loadRow(id);
  if (!row || !(await mayReview(user, row))) throw notFound('proposal');
  const hash = await currentHashOf(row);
  const summary = await summarize(row, { hash });
  const current = row.page_id && hash !== undefined ? await currentText(row.page_id) : null;
  return { ...summary, proposalRevision: row.proposal_revision, markdown: row.markdown, currentMarkdown: current, currentHash: hash ?? null };
}

// ---------------------------------------------------------------------------
// Deciding
// ---------------------------------------------------------------------------

export interface Decision {
  decision: 'accept' | 'reject';
  comment?: string;
  /** For a stale proposal: the currentHash of the detail the reviewer was shown. */
  currentHash?: string;
  /** The proposalRevision of that detail. Optional for older API clients; when sent, a replaced proposal is not decided. */
  proposalRevision?: string;
}

function changedProposal(): HttpError {
  return new HttpError(409, 'The proposal changed. Reload it and review the new differences before deciding.', PROPOSAL_CHANGED_CODE);
}

function staleProposal(): HttpError {
  // The page has changed since the proposal: it can be accepted only by someone who was shown the differences.
  return new HttpError(409, 'The page changed after this proposal was made: review the differences against the current text before accepting.', PROPOSAL_STALE_CODE);
}

export async function decideProposal(reviewer: User, id: string, decision: Decision): Promise<PageProposalDetail> {
  storage.requireStorableText(decision.comment);
  const target = await loadRow(id);
  if (!target) throw notFound('proposal');
  // Not beside a targeted edit of the same page: one that runs while the text is being written would start from the
  // page without it, and its proposal would take the accepted text out again.
  return withDecisionLock(target.dedupe_key, () => decideLocked(reviewer, id, decision));
}

async function decideLocked(reviewer: User, id: string, decision: Decision): Promise<PageProposalDetail> {
  const row = await loadRow(id);
  if (!row || !(await mayReview(reviewer, row))) throw notFound('proposal');
  if (row.status !== 'pending') throw conflict('this proposal has already been decided');
  if (decision.proposalRevision !== undefined && decision.proposalRevision !== row.proposal_revision) throw changedProposal();

  // The revision of the very text the check below looks at: the write is refused if anyone typed after this read.
  let baseRevision: string | undefined;
  if (decision.decision === 'accept' && row.page_id) {
    const entry = await storage.getEntry(row.page_id);
    if (!entry || entry.kind !== 'doc') throw conflict('the page no longer exists; reject this proposal');
    const current = await currentText(entry.id);
    const hash = hashText(current);
    if (hash !== row.base_hash && decision.currentHash !== hash) throw staleProposal();
    baseRevision = collab.bodyRevision(current);
  }

  // Claim the row first: two reviewers pressing the button at once apply the text once.
  // The revision condition: a resubmission since the row was loaded leaves it open.
  const claimed = await queryOne<{ id: string }>(
    `UPDATE page_proposals p SET status = $2, reviewer_id = $3, review_comment = $4, decided_at = now(), updated_at = now()
      WHERE p.id = $1 AND p.status = 'pending' AND ${REVISION} = $5 RETURNING p.id`,
    [id, decision.decision === 'accept' ? 'accepted' : 'rejected', reviewer.id, decision.comment?.trim() || null, row.proposal_revision],
  );
  if (!claimed) {
    if ((await loadRow(id))?.status === 'pending') throw changedProposal();
    throw conflict('this proposal has already been decided');
  }

  let resultPageId: string | null = null;
  if (decision.decision === 'accept') {
    try {
      resultPageId = await applyAccepted(reviewer, row, baseRevision);
    } catch (err) {
      await reopen(id);
      if (err instanceof collab.RevisionConflictError) throw staleProposal();
      throw err;
    }
    if (resultPageId) await query('UPDATE page_proposals SET result_page_id = $2 WHERE id = $1', [id, resultPageId]);
  }

  recordAudit(reviewer.id, decision.decision === 'accept' ? 'proposal.accepted' : 'proposal.rejected', id, {
    space: row.space_slug,
    pageId: row.page_id ?? resultPageId,
    authorId: row.author_id,
    tokenId: row.token_id,
    source: row.source,
  });

  await tellAuthor(reviewer, row, decision, resultPageId ?? row.page_id).catch((err) => {
    // eslint-disable-next-line no-console
    console.error('[proposals] could not notify the author:', err);
  });
  return getProposal(reviewer, id);
}

/** Puts back in the queue a claimed proposal whose text could not be written. */
async function reopen(id: string): Promise<void> {
  try {
    await query("UPDATE page_proposals SET status = 'pending', reviewer_id = NULL, review_comment = NULL, decided_at = NULL WHERE id = $1", [id]);
  } catch (err) {
    // The author sent a newer proposal while this one was claimed, and only one of the two can be open: that one replaces it.
    if ((err as { code?: string }).code !== '23505') throw err;
    await query("UPDATE page_proposals SET status = 'rejected', reviewer_id = NULL, review_comment = NULL, decided_at = now() WHERE id = $1", [id]);
  }
}

/** Writes the accepted text through the path every direct write takes. Returns the id of a page that was created. */
async function applyAccepted(reviewer: User, row: ProposalRow, baseRevision: string | undefined): Promise<string | null> {
  const space = row.space_slug;
  gitSync.recordEditor(space, { name: reviewer.name, email: reviewer.email });
  if (row.page_id) {
    await collab.editDocBody(row.page_id, row.markdown, undefined, undefined, baseRevision);
    gitSync.noteActivity(space);
    recordAudit(reviewer.id, 'page.updated', row.page_id, { source: 'proposal', proposalId: row.id, authorId: row.author_id, tokenId: row.token_id });
    return null;
  }
  const title = row.title ?? '';
  const { icon, cover, body } = storage.splitLeadingFrontmatter(row.markdown);
  // A journal day a person (or another agent) already made since the proposal was sent: the proposed text is added to that page, never a second `<date>-2.md`.
  const day = await journalDayAt(space, row.parent_path, title);
  // A move that finished since the row was loaded took the proposal along (storage.ts moveProposedPages): the old folder may be open now.
  const confirmFolder = async (): Promise<void> => {
    if ((await loadRow(row.id))?.parent_path !== row.parent_path) throw changedProposal();
  };
  if (day) {
    await confirmFolder();
    // The reviewer was checked for the folder; the page of the day can have a restriction of its own.
    if (!session.roleAtLeast(await session.effectivePageRole(reviewer, await storage.requireEntry(day.id)), 'editor')) throw notFound('page');
    const added = body.replace(/^\s*#\s+[^\n]*\n?/, '').trim();
    if (added) {
      // What is on screen, not only what has reached the file; and only if it is still that when written.
      const current = await currentText(day.id);
      await collab.editDocBody(day.id, `${current.trimEnd()}\n\n${added}\n`, icon, cover, collab.bodyRevision(current));
    }
    gitSync.noteActivity(space);
    recordAudit(reviewer.id, 'page.updated', day.id, { source: 'proposal', proposalId: row.id, authorId: row.author_id, tokenId: row.token_id });
    return day.id;
  }
  // The page is published with its text in one write: a second one could fail and leave an empty page, or land on text
  // typed into the new page. A journal day takes its exact name, so one made since the lookup above answers 409 (the
  // proposal stays open and the next accept appends to it) instead of becoming `<date>-2.md`.
  const meta = await storage.createPage(
    { space, parentPath: row.parent_path, title, kind: 'doc', fileStem: day === null ? title : undefined },
    {
      docBody: row.markdown.trim() ? collab.normalizeEol(storage.ensureLeadingTitle(body, title)) : undefined,
      docIcon: icon,
      docCover: cover,
      keepRequestedTitle: true,
      exactName: day === null,
      confirmFolder,
    },
  );
  gitSync.noteActivity(space);
  recordAudit(reviewer.id, 'page.created', meta.id, { source: 'proposal', proposalId: row.id, authorId: row.author_id, tokenId: row.token_id });
  return meta.id;
}

async function tellAuthor(reviewer: User, row: ProposalRow, decision: Decision, pageId: string | null): Promise<void> {
  if (row.author_id === reviewer.id) return;
  const payload = {
    proposalId: row.id,
    decision: decision.decision === 'accept' ? 'accepted' : 'rejected',
    pageTitle: row.title ?? '',
    reviewerName: reviewer.name,
    ...(decision.comment?.trim() ? { excerpt: decision.comment.trim().slice(0, 300) } : {}),
  };
  if (pageId && (await storage.getEntry(pageId))) await notifications.deliverToPage([row.author_id], 'proposal_decided', pageId, payload);
  else await notifications.deliverToSpace([row.author_id], 'proposal_decided', row.space_slug, payload);
}
