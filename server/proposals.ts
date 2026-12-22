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
import type { User } from '../shared/contracts.js';
import { PROPOSAL_CHANGED_CODE, PROPOSAL_STALE_CODE, type DecideProposalBody } from '../shared/proposals.js';
import type { PageProposalDetail, PageProposalSummary, ProposalKind, ProposalStatus, AgentWriteMode } from '../shared/proposals.js';
import { recordAudit } from './audit.js';
import { isAgentPath } from './agentPath.js';
import * as session from './auth/session.js';
import * as collab from './collab.js';
import { query, queryOne } from './db/pool.js';
import { badRequest, conflict, forbidden, HttpError, notFound } from './errors.js';
import * as gitSync from './gitSync.js';
import * as notifications from './notifications/dispatch.js';
import { spaceRoleSql } from './access/roleSql.js';
import { parseOwner } from '../shared/verification.js';
import * as storage from './storage.js';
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

/** Use the same revision as the write. Markdown indentation and trailing spaces matter. */
export function hashText(text: string): string {
  return collab.bodyRevision(text);
}

/** What the page says right now: the live room when one is open, else the file. */
export async function currentText(pageId: string): Promise<string> {
  // A room still closing has not written its last text to the file yet: read after it has.
  await collab.roomSettled(pageId);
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
}

// The detail and the decision use the same expression. Include the exact body,
// target and base, even when two submissions have the same timestamp.
const REVISION = `encode(sha256(convert_to(json_build_array(
  p.id, p.space_slug, p.page_id, p.parent_path, p.title, p.base_hash, p.markdown, p.author_id, p.token_id, p.source
)::text, 'UTF8')), 'hex')`;

const SELECT = 'SELECT p.*, a.name AS author_name, r.name AS reviewer_name';
const FROM = `FROM page_proposals p
             LEFT JOIN users a ON a.id = p.author_id
             LEFT JOIN users r ON r.id = p.reviewer_id`;

type ProposalDetailRow = ProposalRow & { proposal_revision: string };

async function loadRow(id: string): Promise<ProposalDetailRow | undefined> {
  if (!/^[0-9a-f-]{36}$/i.test(id)) return undefined;
  return queryOne<ProposalDetailRow>(`${SELECT}, ${REVISION} AS proposal_revision ${FROM} WHERE p.id = $1`, [id]);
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

function newPageKey(parentPath: string, title: string): string {
  return `new:${storage.normalizeDirParam(parentPath)}/${title.trim().toLowerCase()}`;
}

/**
 * Queues an edit. The same author with the same token proposing again for the same
 * page (or the same new page) REPLACES the open proposal — same row, same id — and
 * tells nobody again: reviewers were already told there is something to look at.
 */
export async function submitProposal(input: Submission): Promise<SubmitResult> {
  const key = input.pageId ?? newPageKey(input.parentPath ?? '', input.title ?? '');
  return withProposalLock(key, () => submitLocked(input, key));
}

// One writer process serves the queue. Wait in memory, never on a pooled
// connection: the page write itself needs the pool. Keep page file locks separate.
function withProposalLock<T>(key: string, fn: () => Promise<T>): Promise<T> {
  return storage.withDocFileLock(`proposal:${key}`, fn);
}

async function submitLocked(input: Submission, dedupeKey: string): Promise<SubmitResult> {
  collab.requireStorableText(input.markdown);
  let title = input.title ?? '';
  let baseHash: string | null = null;
  let current: string | undefined;
  if (input.pageId) {
    const entry = await storage.requireEntry(input.pageId);
    if (entry.kind !== 'doc') throw badRequest('only document pages can be sent for review');
    title = entry.title;
    current = await currentText(entry.id);
    if (input.baseRevision !== undefined && collab.bodyRevision(current) !== input.baseRevision) throw new collab.RevisionConflictError(collab.bodyRevision(current));
    if (storage.opensFrontMatter(input.markdown)) (await storage.bodyKeptCheck(entry))(input.markdown);
    baseHash = hashText(current);
  } else {
    if (!title.trim()) throw badRequest('title is required');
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
  return withProposalLock(input.pageId, async () => {
    for (let attempt = 1; ; attempt++) {
      const current = collab.normalizeEol(await currentText(input.pageId));
      const revision = collab.bodyRevision(current);
      if (input.baseRevision !== undefined && revision !== input.baseRevision) throw new collab.RevisionConflictError(revision);
      const open = await queryOne<{ id: string; markdown: string; base_hash: string | null }>(
        "SELECT id, markdown, base_hash FROM page_proposals WHERE dedupe_key = $1 AND author_id = $2 AND token_id = $3 AND status = 'pending'",
        [input.pageId, input.author.id, input.tokenId],
      );
      if (open && open.base_hash !== revision) {
        throw conflict(
          `stale_proposal: the page has changed since your open proposal ${open.id} was made, so these edits were not added to it; nothing was sent, and the proposal still waits for review as it was. Ask a reviewer to accept or reject it, then edit again. Or start over from the page as it is now: read it and send its whole new text with update_page, which replaces that proposal and drops the edits it holds`,
        );
      }
      const text = open ? collab.normalizeEol(open.markdown) : current;
      const markdown = await edit(text);
      if (markdown === text) return null;
      try {
        // Naming the revision keeps the queued text and the base it is compared with in step.
        const sent = await submitLocked({ ...input, markdown, baseRevision: revision }, input.pageId);
        return { ...sent, currentMarkdown: current, markdown };
      } catch (err) {
        if (!(err instanceof collab.RevisionConflictError) || input.baseRevision !== undefined || attempt === EDIT_ATTEMPTS) throw err;
      }
    }
  });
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
    await notifications.deliverToSpace(await spaceAdminsOf(input.space), 'proposal_pending', input.space, { ...payload, pageTitle: input.title });
    return;
  }
  // The owner first; an owner who is gone or can no longer read the page leaves the proposal with the space's admins.
  const told = await notifications.deliverToPage(await pageOwnersOf(input.pageId), 'proposal_pending', input.pageId, payload);
  if (told.length === 0) await notifications.deliverToPage(await spaceAdminsOf(input.space), 'proposal_pending', input.pageId, payload);
}

// ---------------------------------------------------------------------------
// Reading
// ---------------------------------------------------------------------------

/** May `user` review (see, accept, reject) this proposal. Page-level restrictions and `.agent/**` apply. */
async function mayReview(user: User, row: ProposalRow): Promise<boolean> {
  if (session.isSystemUser(user)) return false;
  if (!session.roleAtLeast(await session.effectiveRole(user, row.space_slug), 'editor')) return false;
  const pageId = row.page_id ?? row.result_page_id;
  const entry = pageId ? await storage.getEntry(pageId) : undefined;
  if (row.page_id) {
    // The page may be gone (trashed): a space editor can still reject the proposal.
    if (!entry) return true;
    return session.roleAtLeast(await session.effectivePageRole(user, entry), 'editor');
  }
  if (isAgentPath(row.parent_path) && !(await session.canAdministerSpace(user, row.space_slug))) return false;
  return true;
}

async function pageTextOf(row: ProposalRow): Promise<string | null> {
  const entry = row.page_id ? await storage.getEntry(row.page_id) : undefined;
  return entry?.kind === 'doc' ? currentText(entry.id) : null;
}

async function summarize(row: ProposalRow, current?: string | null): Promise<PageProposalSummary> {
  let status: ProposalStatus = row.status;
  if (row.status === 'pending' && row.page_id) {
    const text = current === undefined ? await pageTextOf(row) : current;
    if (text === null || hashText(text) !== row.base_hash) status = 'stale';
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
    `${SELECT} ${FROM} WHERE p.space_slug = $1 AND p.status ${which === 'open' ? "= 'pending'" : "<> 'pending'"} ORDER BY p.updated_at DESC LIMIT 200`,
    [space],
  );
  const out: PageProposalSummary[] = [];
  for (const row of rows) if (await mayReview(user, row)) out.push(await summarize(row));
  return out;
}

export async function listPageProposals(user: User, entry: PageIndexEntry): Promise<PageProposalSummary[]> {
  if (!session.roleAtLeast(await session.effectivePageRole(user, entry), 'editor')) return [];
  const rows = await query<ProposalRow>(`${SELECT} ${FROM} WHERE p.page_id = $1 AND p.status = 'pending' ORDER BY p.updated_at DESC`, [entry.id]);
  const out: PageProposalSummary[] = [];
  for (const row of rows) if (await mayReview(user, row)) out.push(await summarize(row));
  return out;
}

export async function getProposal(user: User, id: string): Promise<PageProposalDetail> {
  const row = await loadRow(id);
  if (!row || !(await mayReview(user, row))) throw notFound('proposal');
  const current = await pageTextOf(row);
  const summary = await summarize(row, current);
  return { ...summary, proposalRevision: row.proposal_revision, markdown: row.markdown, currentMarkdown: current, currentHash: current === null ? null : collab.bodyRevision(current) };
}

// ---------------------------------------------------------------------------
// Deciding
// ---------------------------------------------------------------------------

function changedProposal(): HttpError {
  return new HttpError(409, 'The proposal changed. Reload it and review the new differences before deciding.', PROPOSAL_CHANGED_CODE);
}

function staleProposal(): HttpError {
  return new HttpError(409, 'The page changed. Review the differences against the current text before accepting.', PROPOSAL_STALE_CODE);
}

export async function decideProposal(reviewer: User, id: string, decision: DecideProposalBody): Promise<PageProposalDetail> {
  // The database cannot hold it, and by then the page would be written.
  collab.requireStorableText(decision.comment ?? '');
  const target = await loadRow(id);
  if (!target) throw notFound('proposal');
  const { row, resultPageId } = await withProposalLock(target.dedupe_key, async () => {
    if (!(await mayReview(reviewer, target))) throw notFound('proposal');
    const current = decision.decision === 'accept' && target.page_id ? await pageTextOf(target) : null;

    // The slot and its target are fixed, but a submission may have replaced
    // the text while we waited. Check the latest row before writing anything.
    const row = await loadRow(id);
    if (!row) throw notFound('proposal');
    if (row.status !== 'pending') throw conflict('this proposal has already been decided');
    if (row.proposal_revision !== decision.proposalRevision) throw changedProposal();

    let resultPageId: string | null = null;
    if (decision.decision === 'accept') {
      let baseRevision: string | undefined;
      if (row.page_id) {
        if (current === null) throw conflict('the page no longer exists; reject this proposal');
        baseRevision = collab.bodyRevision(current);
        // Even a page that returned to its original text can differ from the displayed diff.
        if ((decision.currentHash ?? row.base_hash) !== baseRevision) throw staleProposal();
      }
      try {
        resultPageId = await applyAccepted(reviewer, row, baseRevision);
      } catch (err) {
        if (err instanceof collab.RevisionConflictError) throw staleProposal();
        throw err;
      }
    }

    // Only publish the decision after the write succeeded. An interrupted
    // update stays open against its old base and shows as stale.
    const decided = await queryOne(
      `UPDATE page_proposals p SET status = $2, reviewer_id = $3, review_comment = $4, result_page_id = $5, decided_at = now(), updated_at = now()
        WHERE id = $1 AND status = 'pending' AND ${REVISION} = $6 RETURNING id`,
      [id, decision.decision === 'accept' ? 'accepted' : 'rejected', reviewer.id, decision.comment?.trim() || null, resultPageId, decision.proposalRevision],
    );
    if (!decided) throw changedProposal();
    return { row, resultPageId };
  });

  if (decision.decision === 'accept') {
    gitSync.recordEditor(row.space_slug, { name: reviewer.name, email: reviewer.email });
    gitSync.noteActivity(row.space_slug);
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

/** Writes the accepted text through the path every direct write takes. Returns the id of a page that was created. */
async function applyAccepted(reviewer: User, row: ProposalRow, baseRevision: string | undefined): Promise<string | null> {
  const space = row.space_slug;
  if (row.page_id) {
    await collab.editDocBody(row.page_id, row.markdown, undefined, undefined, baseRevision);
    recordAudit(reviewer.id, 'page.updated', row.page_id, { source: 'proposal', proposalId: row.id, authorId: row.author_id, tokenId: row.token_id });
    return null;
  }
  const title = row.title ?? '';
  const { icon, cover, body } = storage.splitLeadingFrontmatter(row.markdown);
  // A journal day a person (or another agent) already made since the proposal was sent: the proposed text is added to that page, never a second `<date>-2.md`.
  const day = await journalDayAt(space, row.parent_path, title);
  if (day) {
    const added = body.replace(/^\s*#\s+[^\n]*\n?/, '').trim();
    if (added) {
      const current = await currentText(day.id);
      await collab.editDocBody(day.id, `${current.trimEnd()}\n\n${added}\n`, icon, cover, collab.bodyRevision(current));
    }
    recordAudit(reviewer.id, 'page.updated', day.id, { source: 'proposal', proposalId: row.id, authorId: row.author_id, tokenId: row.token_id });
    return day.id;
  }
  // Publish the final document in one write. The submitted title still names
  // the file when the reviewed body starts with a different heading.
  const docBody = row.markdown.trim() ? collab.normalizeEol(storage.ensureLeadingTitle(body, title)) : undefined;
  const meta = await storage.createPage(
    { space, parentPath: row.parent_path, title, kind: 'doc', fileStem: day === null ? title : undefined },
    { docBody, docIcon: icon, docCover: cover, keepRequestedTitle: true, exactName: day === null },
  );
  recordAudit(reviewer.id, 'page.created', meta.id, { source: 'proposal', proposalId: row.id, authorId: row.author_id, tokenId: row.token_id });
  return meta.id;
}

async function tellAuthor(reviewer: User, row: ProposalRow, decision: DecideProposalBody, pageId: string | null): Promise<void> {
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
