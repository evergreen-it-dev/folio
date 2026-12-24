/**
 * Agent write mode and the review queue (real PG): direct mode does not change
 * what a tool answers; in review mode update_page / create_page (MCP, the
 * assistant, REST with a token) queue a proposal and the text stays put until an
 * editor accepts; a person in the browser is never queued; a stale proposal needs
 * the differences to have been shown; the same token proposing again replaces the
 * open proposal without telling the reviewers twice.
 */
import * as fs from 'node:fs/promises';
import { createRequire } from 'node:module';
import * as path from 'node:path';
import Fastify, { type FastifyInstance } from 'fastify';
import * as fastifyCookieModule from '@fastify/cookie';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import type * as Y from 'yjs';
import type { ApiTokenScope, User } from '../shared/contracts.js';
import type { PageProposalDetail, PageProposalSummary, ProposalListResponse } from '../shared/proposals.js';
import * as authStore from './auth/store.js';
import * as session from './auth/session.js';
import * as collab from './collab.js';
import * as pool from './db/pool.js';
import { query } from './db/pool.js';
import { deleteTestSpace, setUpTestSchema } from './db/testSchema.js';
import { HttpError } from './errors.js';
import * as gitSync from './gitSync.js';
import { buildFolioMcpServer, MCP_WRITE_TOOL_NAMES } from './mcp.js';
import { REVIEW_DIRECT_TOOL_NAMES, REVIEW_QUEUED_TOOL_NAMES, REVIEW_REFUSED_TOOL_NAMES } from './mcpReviewGuard.js';
import { listNotifications } from './notifications/routes.js';
import * as pageAccess from './pageAccess.js';
import * as proposals from './proposals.js';
import { registerProposalRoutes } from './proposalsRoutes.js';
import { registerRoutes } from './routes.js';
import * as storage from './storage.js';
import { updateVerification } from './verification.js';

async function buildApp(): Promise<FastifyInstance> {
  const app = Fastify();
  app.decorateRequest('authUser', null);
  app.setErrorHandler((err, _request, reply) => {
    if (err instanceof HttpError) return reply.status(err.status).send({ error: err.message, ...(err.code ? { code: err.code } : {}) });
    return reply.status(500).send({ error: err instanceof Error ? err.message : 'internal error' });
  });
  await app.register(fastifyCookieModule.default);
  await app.register(async (scope) => {
    scope.addHook('onRequest', session.requireSession);
    registerRoutes(scope);
    registerProposalRoutes(scope);
  });
  await app.ready();
  return app;
}

describe('agent write mode and the review queue (real PG)', () => {
  let teardownSchema: () => Promise<void>;
  let app: FastifyInstance;
  let admin: User;
  let editor: User;
  let agentOwner: User;
  let viewer: User;
  let space: string;
  let pageId: string;
  let cookies: Record<'admin' | 'editor' | 'agentOwner' | 'viewer', { cookie: string }>;
  let agentPat: { authorization: string };

  const cookieOf = async (user: User): Promise<{ cookie: string }> => ({ cookie: `${session.SESSION_COOKIE_NAME}=${(await authStore.createSession(user.id)).token}` });

  async function withMcp<T>(user: User, tokenId: string, fn: (call: (name: string, args: Record<string, unknown>) => Promise<{ isError?: boolean; text: string; structured?: Record<string, unknown> }>) => Promise<T>, confineSpace?: string): Promise<T> {
    const server = buildFolioMcpServer({ user, scopes: ['read', 'write'], tokenId, confineSpace });
    const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
    const client = new Client({ name: 'test-client', version: '1.0.0' });
    await Promise.all([client.connect(clientTransport), server.connect(serverTransport)]);
    try {
      return await fn(async (name, args) => {
        const res = await client.callTool({ name, arguments: args });
        const text = (res.content as Array<{ type: string; text: string }>).map((c) => c.text).join('\n');
        return { isError: res.isError === true, text, structured: res.structuredContent as Record<string, unknown> | undefined };
      });
    } finally {
      await client.close();
    }
  }

  const setMode = (mode: 'direct' | 'review', who: keyof typeof cookies = 'admin') =>
    app.inject({ method: 'PATCH', url: `/api/spaces/${space}/agent-settings`, headers: cookies[who], payload: { agentWriteMode: mode } });
  const pageText = async (id = pageId) => (await storage.readFreshDocBody(id)).trim();
  const feed = async (user: User, kind: string) => (await listNotifications(user)).items.filter((i) => i.kind === kind);
  const openProposals = async (): Promise<PageProposalSummary[]> => (app.inject({ method: 'GET', url: `/api/spaces/${space}/proposals`, headers: cookies.editor }).then((r) => (r.json() as ProposalListResponse).items));
  const detail = async (id: string): Promise<PageProposalDetail> => (await app.inject({ method: 'GET', url: `/api/proposals/${id}`, headers: cookies.editor })).json() as PageProposalDetail;
  const decide = (who: keyof typeof cookies, id: string, payload: Record<string, unknown>) =>
    app.inject({ method: 'POST', url: `/api/proposals/${id}/decision`, headers: cookies[who], payload });

  beforeAll(async () => {
    teardownSchema = await setUpTestSchema();
    app = await buildApp();
    const stamp = Date.now();
    const mk = (n: string) => authStore.createUser({ email: `${n}-${stamp}@proposals-test.local`, name: n, passwordHash: 'x', isAdmin: false, username: `${n}${stamp}`.toLowerCase() });
    [admin, editor, agentOwner, viewer] = await Promise.all([mk('Admin'), mk('Editor'), mk('AgentOwner'), mk('Viewer')]);
    cookies = { admin: await cookieOf(admin), editor: await cookieOf(editor), agentOwner: await cookieOf(agentOwner), viewer: await cookieOf(viewer) };
    space = (await storage.createSpace(`Proposals ${stamp}`, admin.id)).slug;
    await authStore.setMembership(space, admin.id, 'admin');
    await authStore.setMembership(space, editor.id, 'editor');
    await authStore.setMembership(space, agentOwner.id, 'editor');
    await authStore.setMembership(space, viewer.id, 'viewer');
    pageId = (await storage.createPage({ space, parentPath: '', title: 'Handbook', kind: 'doc' }, { docBody: '# Handbook\n\nThe retry limit is 3.\n' })).id;
    agentPat = { authorization: `Bearer ${(await authStore.createApiToken(agentOwner.id, 'agent', ['read', 'write'] as ApiTokenScope[])).token}` };
  });

  afterAll(async () => {
    await app.close();
    await deleteTestSpace(space);
    await teardownSchema();
  });

  it('every write tool is classified for review mode: queued, refused or direct', () => {
    const classified = [...REVIEW_QUEUED_TOOL_NAMES, ...REVIEW_REFUSED_TOOL_NAMES, ...REVIEW_DIRECT_TOOL_NAMES].sort();
    expect(classified).toEqual([...MCP_WRITE_TOOL_NAMES].sort());
    expect(new Set(classified).size).toBe(classified.length);
  });

  it('direct mode (the default): update_page and create_page answer with the page, as before', async () => {
    const info = (await app.inject({ method: 'GET', url: '/api/spaces', headers: cookies.admin })).json() as { spaces: Array<{ slug: string; agentWriteMode?: string }> };
    expect(info.spaces.find((s) => s.slug === space)?.agentWriteMode).toBeUndefined();

    await withMcp(agentOwner, 'tok-direct', async (call) => {
      const updated = await call('update_page', { id: pageId, markdown: '# Handbook\n\nThe retry limit is 4.\n' });
      expect(updated.isError).toBe(false);
      expect(updated.structured).toMatchObject({ id: pageId, title: 'Handbook' });
      expect(updated.structured).not.toHaveProperty('proposalId');
      expect(await pageText()).toContain('limit is 4');

      const created = await call('create_page', { space, parentPath: '', title: 'Direct made', markdown: 'Body' });
      expect(created.isError).toBe(false);
      expect(created.structured).toMatchObject({ title: 'Direct made' });
      expect(created.structured).not.toHaveProperty('proposalId');
    });
    expect(await query('SELECT 1 FROM page_proposals WHERE space_slug = $1', [space])).toHaveLength(0);
  });

  it('only a space admin can change the mode', async () => {
    expect((await setMode('review', 'editor')).statusCode).toBe(403);
    expect((await setMode('review', 'viewer')).statusCode).toBe(403);
    expect((await app.inject({ method: 'PATCH', url: `/api/spaces/${space}/agent-settings`, headers: cookies.admin, payload: { agentWriteMode: 'bogus' } })).statusCode).toBe(400);
    expect((await setMode('review')).statusCode).toBe(200);
    const info = (await app.inject({ method: 'GET', url: '/api/spaces', headers: cookies.editor })).json() as { spaces: Array<{ slug: string; agentWriteMode?: string }> };
    expect(info.spaces.find((s) => s.slug === space)?.agentWriteMode).toBe('review');
    const audit = await query<{ meta: { agentWriteMode: string } }>("SELECT meta FROM audit_log WHERE action = 'space.agent_settings' AND target = $1", [space]);
    expect(audit.some((a) => a.meta.agentWriteMode === 'review')).toBe(true);
  });

  it('review mode: update_page over MCP leaves the text alone and queues a proposal', async () => {
    const before = await pageText();
    await withMcp(agentOwner, 'tok-a', async (call) => {
      const res = await call('update_page', { id: pageId, markdown: '# Handbook\n\nThe retry limit is 5.\n' });
      expect(res.isError).toBe(false);
      expect(res.structured).toMatchObject({ status: 'proposed', proposalId: expect.any(String) });
      expect(String(res.structured?.message)).toMatch(/review/i);
    });
    expect(await pageText()).toBe(before);
    const open = await openProposals();
    expect(open).toHaveLength(1);
    expect(open[0]).toMatchObject({ kind: 'update', pageId, status: 'pending', authorId: agentOwner.id, tokenId: 'tok-a', source: 'mcp' });
  });

  it('the same token editing the same page again replaces the open proposal and does not notify again', async () => {
    const [first] = await openProposals();
    const adminBefore = await feed(admin, 'proposal_pending');
    expect(adminBefore).toHaveLength(1);
    expect(adminBefore[0]).toMatchObject({ pageId, payload: { proposalId: first.id, authorName: 'AgentOwner' } });

    await withMcp(agentOwner, 'tok-a', async (call) => {
      const res = await call('update_page', { id: pageId, markdown: '# Handbook\n\nThe retry limit is 6.\n' });
      expect(res.structured?.proposalId).toBe(first.id);
    });
    const open = await openProposals();
    expect(open).toHaveLength(1);
    expect((await detail(first.id)).markdown).toContain('limit is 6');
    expect(await feed(admin, 'proposal_pending')).toHaveLength(1);

    // A different token is a different proposal, and its own notification.
    await withMcp(agentOwner, 'tok-b', async (call) => {
      const res = await call('update_page', { id: pageId, markdown: '# Handbook\n\nThe retry limit is 7.\n' });
      expect(res.structured?.proposalId).not.toBe(first.id);
    });
    expect(await openProposals()).toHaveLength(2);
    expect(await feed(admin, 'proposal_pending')).toHaveLength(2);
    // Viewers and outsiders are told nothing and see no queue.
    expect(await feed(viewer, 'proposal_pending')).toHaveLength(0);
    expect((await app.inject({ method: 'GET', url: `/api/spaces/${space}/proposals`, headers: cookies.viewer })).statusCode).toBe(403);
  });

  it('the built-in assistant (tokenId "assistant") is queued the same way, marked as assistant', async () => {
    await withMcp(agentOwner, 'assistant', async (call) => {
      const res = await call('update_page', { id: pageId, markdown: '# Handbook\n\nThe retry limit is 8.\n' });
      expect(res.structured).toMatchObject({ status: 'proposed' });
    });
    const mine = (await openProposals()).find((p) => p.tokenId === 'assistant');
    expect(mine).toMatchObject({ source: 'assistant', authorId: agentOwner.id });
    expect(await pageText()).toContain('limit is 4');
  });

  it('REST with an API token is queued (202); a browser session writes directly; a token cannot decide', async () => {
    const viaPat = await app.inject({ method: 'PUT', url: `/api/pages/${pageId}`, headers: agentPat, payload: { markdown: '# Handbook\n\nThe retry limit is 9.\n' } });
    expect(viaPat.statusCode).toBe(202);
    const sent = viaPat.json() as { status: string; proposalId: string };
    expect(sent.status).toBe('proposed');
    expect(await pageText()).toContain('limit is 4');
    expect((await detail(sent.proposalId))).toMatchObject({ source: 'rest', status: 'pending' });

    // The agent cannot accept its own proposal with its token.
    const self = await app.inject({ method: 'POST', url: `/api/proposals/${sent.proposalId}/decision`, headers: agentPat, payload: { decision: 'accept' } });
    expect(self.statusCode).toBe(403);
    expect(await pageText()).toContain('limit is 4');

    // A restore through a token is refused too (it would replace the text).
    const restore = await app.inject({ method: 'POST', url: `/api/pages/${pageId}/restore/abcdef0`, headers: agentPat });
    expect(restore.statusCode).toBe(403);

    // A person in the browser: no queue.
    const typed = await app.inject({ method: 'PUT', url: `/api/pages/${pageId}`, headers: cookies.editor, payload: { markdown: '# Handbook\n\nThe retry limit is 10 (typed).\n' } });
    expect(typed.statusCode).toBe(200);
    expect(await pageText()).toContain('(typed)');
    const proposalsBefore = (await openProposals()).length;
    expect(proposalsBefore).toBeGreaterThanOrEqual(3);
  });

  it('review mode: tools without a review path refuse with a plain text; comments stay direct', async () => {
    await withMcp(agentOwner, 'tok-a', async (call) => {
      const board = await call('create_board', { space, parentPath: '', title: 'Board' });
      expect(board.isError).toBe(true);
      expect(board.text).toMatch(/review mode/i);
      const table = await call('folio_table_create', { space, parentPath: '', title: 'T', columns: [{ name: 'A', type: 'text' }] });
      expect(table.isError).toBe(true);
      const props = await call('set_page_properties', { id: pageId, properties: { owner: 'x' } });
      expect(props.isError).toBe(true);
      expect(props.text).toMatch(/review mode/i);
      const tableViaPage = await call('create_page', { space, parentPath: '', title: 'T2', kind: 'table' });
      expect(tableViaPage.isError).toBe(true);
      expect(tableViaPage.text).toMatch(/review mode/i);

      const comment = await call('add_comment', { page: pageId, quote: 'retry limit', body: 'a remark' });
      expect(comment.isError).toBe(false);
    });
  });

  it('a stale proposal cannot be accepted without the differences; reject needs nothing; accept records the reviewer in Git', async () => {
    // The page changed (the typed edit above) after the proposals were made.
    const [target] = (await openProposals()).filter((p) => p.tokenId === 'tok-a');
    expect(target.status).toBe('stale');
    const shown = await detail(target.id);
    expect(shown.currentMarkdown).toContain('(typed)');
    expect(shown.currentHash).toEqual(expect.any(String));

    const blind = await decide('editor', target.id, { decision: 'accept' });
    expect(blind.statusCode).toBe(409);
    expect((blind.json() as { code: string }).code).toBe('proposal_stale');
    const wrong = await decide('editor', target.id, { decision: 'accept', currentHash: 'not-the-hash' });
    expect(wrong.statusCode).toBe(409);
    expect(await pageText()).toContain('(typed)');

    const ok = await decide('editor', target.id, { decision: 'accept', currentHash: shown.currentHash });
    expect(ok.statusCode).toBe(200);
    expect((ok.json() as PageProposalDetail).status).toBe('accepted');
    expect(await pageText()).toContain('limit is 6');
    expect(gitSync.authorFor(space)).toMatchObject({ name: 'Editor' });

    // Decided once.
    expect((await decide('admin', target.id, { decision: 'accept' })).statusCode).toBe(409);

    // The author hears about the decision.
    const told = await feed(agentOwner, 'proposal_decided');
    expect(told).toHaveLength(1);
    expect(told[0]).toMatchObject({ pageId, payload: { decision: 'accepted', reviewerName: 'Editor' } });

    // Reject: text untouched, the reason is kept.
    const other = (await openProposals()).find((p) => p.tokenId === 'tok-b')!;
    const rejected = await decide('admin', other.id, { decision: 'reject', comment: 'not this wording' });
    expect(rejected.statusCode).toBe(200);
    expect(rejected.json()).toMatchObject({ status: 'rejected', reviewComment: 'not this wording', reviewerName: 'Admin' });
    expect(await pageText()).toContain('limit is 6');

    const trail = await query<{ action: string; actor_id: string; meta: { tokenId?: string; authorId?: string } }>(
      "SELECT action, actor_id, meta FROM audit_log WHERE action IN ('proposal.created', 'proposal.accepted', 'proposal.rejected') AND target = ANY($1::text[])",
      [[target.id, other.id]],
    );
    const accepted = trail.find((a) => a.action === 'proposal.accepted')!;
    expect(accepted).toMatchObject({ actor_id: editor.id, meta: { tokenId: 'tok-a', authorId: agentOwner.id } });
    expect(trail.find((a) => a.action === 'proposal.created' && a.meta.tokenId === 'tok-a')?.actor_id).toBe(agentOwner.id);
  });

  it('a fresh proposal on an unchanged page is pending and accepts without a hash', async () => {
    await withMcp(agentOwner, 'tok-c', async (call) => {
      await call('update_page', { id: pageId, markdown: '# Handbook\n\nThe retry limit is 11.\n' });
    });
    const mine = (await openProposals()).find((p) => p.tokenId === 'tok-c')!;
    expect(mine.status).toBe('pending');
    expect((await decide('viewer', mine.id, { decision: 'accept' })).statusCode).toBe(404);
    expect((await decide('editor', mine.id, { decision: 'accept' })).statusCode).toBe(200);
    expect(await pageText()).toContain('limit is 11');
  });

  it('create_page in review mode proposes a page that does not exist yet; admins are told; accepting creates it; the rejection reaches the author', async () => {
    const adminBefore = (await feed(admin, 'proposal_pending')).length;
    let proposalId = '';
    await withMcp(agentOwner, 'tok-new', async (call) => {
      const res = await call('create_page', { space, parentPath: '', title: 'Runbook', markdown: 'Step one.' });
      expect(res.structured).toMatchObject({ status: 'proposed' });
      proposalId = String(res.structured?.proposalId);
      // The same token proposing the same page again replaces it.
      const again = await call('create_page', { space, parentPath: '', title: 'Runbook', markdown: 'Step one, then two.' });
      expect(again.structured?.proposalId).toBe(proposalId);
    });
    expect((await query('SELECT 1 FROM pages_index WHERE space_slug = $1 AND title = $2', [space, 'Runbook']))).toHaveLength(0);

    // Not lost although there is no page yet: exactly one row per admin, however often it was proposed.
    const adminAfter = await feed(admin, 'proposal_pending');
    expect(adminAfter).toHaveLength(adminBefore + 1);
    expect(adminAfter.find((i) => i.payload?.proposalId === proposalId)).toMatchObject({ pageId: null, payload: { proposalKind: 'create', pageTitle: 'Runbook', space } });

    const shown = await detail(proposalId);
    expect(shown).toMatchObject({ kind: 'create', pageId: null, title: 'Runbook', status: 'pending', currentMarkdown: null });
    expect(shown.markdown).toContain('then two');

    const ok = await decide('admin', proposalId, { decision: 'accept' });
    expect(ok.statusCode).toBe(200);
    const created = (ok.json() as PageProposalDetail).resultPageId!;
    expect(await pageText(created)).toContain('then two');
    expect(gitSync.authorFor(space)).toMatchObject({ name: 'Admin' });

    // A second one, rejected: the author is told even though no page exists.
    let second = '';
    await withMcp(agentOwner, 'tok-new', async (call) => {
      second = String((await call('create_page', { space, parentPath: '', title: 'Never made', markdown: 'x' })).structured?.proposalId);
    });
    expect((await decide('admin', second, { decision: 'reject', comment: 'no' })).statusCode).toBe(200);
    const told = (await feed(agentOwner, 'proposal_decided')).find((i) => i.payload?.proposalId === second);
    expect(told).toMatchObject({ pageId: null, payload: { decision: 'rejected', pageTitle: 'Never made' } });
  });

  it('creates the reviewed page with its final body and metadata in one write', async () => {
    await setMode('review');
    const first = await withMcp(agentOwner, 'tok-one-write', (call) => call('create_page', { space, parentPath: '', title: 'Guide', markdown: '---\nicon: book\ncover: blue\n---\n# Manual\n\nReviewed.\n' }));
    const id = String(first.structured?.proposalId);
    // A second write is a window: it can fail (an empty page stays behind) or land on text typed into the new page.
    const spy = vi.spyOn(collab, 'editDocBody').mockRejectedValueOnce(new Error('second write failed'));
    try {
      const accepted = await decide('editor', id, { decision: 'accept' });
      const pages = await query("SELECT path, title, icon, cover FROM pages_index WHERE space_slug = $1 AND path LIKE 'guide%'", [space]);
      expect(pages).toEqual([{ path: 'guide.md', title: 'Manual', icon: 'book', cover: 'blue' }]);
      expect(accepted.statusCode).toBe(200);
      expect(await pageText((accepted.json() as PageProposalDetail).resultPageId!)).toBe('# Manual\n\nReviewed.');
      expect(spy).not.toHaveBeenCalled();
    } finally {
      spy.mockRestore();
    }
  });

  it('keeps the proposed title in the front matter of a reviewed MDX page', async () => {
    const site = (await storage.createSpace('Review site ' + Date.now(), admin.id)).slug;
    try {
      await authStore.setMembership(site, editor.id, 'editor');
      await storage.setSpaceRootPathCache(site, '', true);
      const dir = path.join(storage.getSpaceDir(site), 'guides');
      await fs.mkdir(dir);
      await fs.writeFile(path.join(dir, 'index.mdx'), '# Guides\n');
      const [{ id }] = await query<{ id: string }>(
        `INSERT INTO page_proposals (space_slug, parent_path, title, dedupe_key, markdown, author_id, token_id)
         VALUES ($1, 'guides', 'Guide', 'new:guides/guide', $2, $3, 'site') RETURNING id`,
        [site, '# Manual\n', agentOwner.id],
      );
      expect((await decide('editor', id, { decision: 'accept' })).statusCode).toBe(200);
      expect(await fs.readFile(path.join(dir, 'guide.mdx'), 'utf8')).toBe('---\ntitle: "Guide"\n---\n# Manual\n');
    } finally {
      await deleteTestSpace(site);
    }
  });

  it('back to direct: agents write at once again, and the open queue stays reviewable', async () => {
    expect((await setMode('direct')).statusCode).toBe(200);
    await withMcp(agentOwner, 'tok-d', async (call) => {
      const res = await call('update_page', { id: pageId, markdown: '# Handbook\n\nDirect again.\n' });
      expect(res.structured).toMatchObject({ id: pageId });
      const table = await call('folio_table_create', { space, parentPath: '', title: 'Table now fine', columns: [{ name: 'A', type: 'text' }] });
      expect(table.isError).toBe(false);
    });
    expect(await pageText()).toContain('Direct again');
  });

  it('a proposal built on a stale read is refused, as a direct write with baseRevision is', async () => {
    await setMode('review');
    const page = (await storage.createPage({ space, parentPath: '', title: 'Revisioned', kind: 'doc' }, { docBody: '# Revisioned\n\nOne.\n' })).id;
    await withMcp(agentOwner, 'tok-rev', async (call) => {
      const stale = await call('update_page', { id: page, markdown: '# Revisioned\n\nTwo.\n', baseRevision: 'not-the-revision' });
      expect(stale.isError).toBe(true);
      expect(stale.text).toContain('revision_conflict');
      const read = await call('read_page', { id: page });
      const fresh = await call('update_page', { id: page, markdown: '# Revisioned\n\nTwo.\n', baseRevision: read.structured?.bodyRevision });
      expect(fresh.structured?.status).toBe('proposed');
    });
    const rest = await app.inject({ method: 'PUT', url: `/api/pages/${page}`, headers: agentPat, payload: { markdown: '# Revisioned\n\nThree.\n', baseRevision: 'not-the-revision' } });
    expect(rest.statusCode).toBe(409);
  });

  it('a proposal goes to the page owner when the page has one, not to the admins', async () => {
    await setMode('review');
    const owned = (await storage.createPage({ space, parentPath: '', title: 'Owned', kind: 'doc' }, { docBody: '# Owned\n' })).id;
    await updateVerification((await storage.getEntry(owned))!, editor, { owner: editor.username! });
    const adminBefore = (await feed(admin, 'proposal_pending')).filter((i) => i.pageId === owned);
    await withMcp(agentOwner, 'tok-owner', (call) => call('update_page', { id: owned, markdown: '# Owned\n\nNew.\n' }));
    const toOwner = (await feed(editor, 'proposal_pending')).filter((i) => i.pageId === owned);
    expect(toOwner).toHaveLength(1);
    expect(toOwner[0].payload?.pageTitle).toBe('Owned');
    expect((await feed(admin, 'proposal_pending')).filter((i) => i.pageId === owned)).toEqual(adminBefore);
  });

  it('review mode refuses only targets the caller can see; a hidden space or page answers "not found" as in direct mode', async () => {
    await setMode('review');
    const stamp = Date.now();
    const outsider = await authStore.createUser({ email: `outsider-${stamp}@proposals-test.local`, name: 'Outsider', passwordHash: 'x', isAdmin: false, username: `outsider${stamp}` });
    const own = (await storage.createSpace(`Proposals own ${stamp}`, outsider.id)).slug;
    try {
      await authStore.setMembership(own, outsider.id, 'editor');
      await authStore.setMembership(own, agentOwner.id, 'editor');
      const ownPage = (await storage.createPage({ space: own, parentPath: '', title: 'Own page', kind: 'doc' }, { docBody: '# Own page\n' })).id;
      const restricted = await storage.createPage({ space, parentPath: '', title: 'Restricted', kind: 'doc' }, { docBody: '# Restricted\n' });
      await pageAccess.setAccess(admin, await storage.requireEntry(restricted.id), 'restricted', []);
      await fs.mkdir(path.join(storage.getSpaceDir(space), '.agent'), { recursive: true });
      await fs.writeFile(path.join(storage.getSpaceDir(space), '.agent', 'index.md'), '# Agent\n', 'utf8');
      await storage.scanSpace(space);
      const agentIndex = await storage.getEntryIdByExactPath(space, '.agent/index.md');
      expect(agentIndex).toBeTruthy();
      const hiddenTable = (await storage.createPage({ space, parentPath: '', title: 'Hidden table', kind: 'table', columns: [{ id: 'a', name: 'A', type: 'text' }] as never })).id;

      // A non-member: the review space does not exist for them, every way it is reached.
      await withMcp(outsider, 'tok-out', async (call) => {
        expect(await call('rename_tag', { space, from: 'a', to: 'b' })).toMatchObject({ isError: true, text: 'space not found' });
        expect(await call('move_page', { id: pageId, parentPath: '' })).toMatchObject({ isError: true, text: 'page not found' });
        // The guard never reads `table`: a hidden one is caught by the handler's own table check.
        expect(await call('create_form', { space: own, title: 'F', table: hiddenTable })).toMatchObject({ isError: true, text: 'page not found' });
        // Multi-target calls: the hidden target answers like a missing one, from either argument.
        expect(await call('create_form', { space, title: 'F', table: hiddenTable })).toMatchObject({ isError: true, text: 'space not found' });
        expect(await call('publish_artifact', { space: own, id: pageId, html: '<p>x</p>' })).toMatchObject({ isError: true, text: 'page not found' });
        expect(await call('publish_artifact', { space, id: ownPage, html: '<p>x</p>' })).toMatchObject({ isError: true, text: 'page not found' });
      });

      // A member: the review refusal, also when a co-argument is hidden from them.
      await withMcp(agentOwner, 'tok-member', async (call) => {
        expect((await call('rename_tag', { space, from: 'a', to: 'b' })).text).toMatch(/review mode/i);
        expect((await call('move_page', { id: pageId, parentPath: '' })).text).toMatch(/review mode/i);
        expect(await call('move_page', { id: restricted.id, parentPath: '' })).toMatchObject({ isError: true, text: 'page not found' });
        expect(await call('move_page', { id: agentIndex, parentPath: '' })).toMatchObject({ isError: true, text: 'page not found' });
        // A visible space in review refuses before the hidden id is ever looked up: no timing to measure.
        const reads = [vi.spyOn(pool, 'query'), vi.spyOn(pool, 'queryOne')];
        let refusal;
        try {
          refusal = await call('publish_artifact', { space, id: restricted.id, html: '<p>x</p>' });
          expect(reads.flatMap((spy) => spy.mock.calls).filter(([, params]) => params?.includes(restricted.id))).toEqual([]);
        } finally {
          for (const spy of reads) spy.mockRestore();
        }
        expect(refusal.isError).toBe(true);
        expect(refusal.text).toMatch(/review mode/i);
        expect((await call('publish_artifact', { space, id: ownPage, html: '<p>x</p>' })).text).toBe(refusal.text);
      });

      // A space admin sees .agent: the review refusal.
      await withMcp(admin, 'tok-admin', async (call) => {
        expect((await call('move_page', { id: agentIndex, parentPath: '' })).text).toMatch(/review mode/i);
      });

      // A database error while the guard resolves the page fails the call; it never lets the write through.
      const mover = await storage.createPage({ space, parentPath: 'box', title: 'Mover', kind: 'doc' }, { docBody: '# Mover\n' });
      const before = (await storage.requireEntry(mover.id)).relPath;
      const realQueryOne = pool.queryOne;
      let failed = false;
      const flaky = vi.spyOn(pool, 'queryOne').mockImplementation(async (text, params) => {
        if (!failed && params?.[0] === mover.id && text.includes('FROM pages_index WHERE id')) {
          failed = true;
          throw new Error('connection reset');
        }
        return realQueryOne(text, params);
      });
      try {
        await withMcp(agentOwner, 'tok-flaky', async (call) => {
          expect(await call('move_page', { id: mover.id, parentPath: '' })).toMatchObject({ isError: true, text: 'connection reset' });
        });
      } finally {
        flaky.mockRestore();
      }
      expect(failed).toBe(true);
      expect((await storage.requireEntry(mover.id)).relPath).toBe(before);

      // An assistant run confined to another space: the review space is out of reach.
      await withMcp(agentOwner, 'assistant', async (call) => {
        expect(await call('rename_tag', { space, from: 'a', to: 'b' })).toMatchObject({ isError: true, text: 'space not found' });
        expect(await call('move_page', { id: pageId, parentPath: '' })).toMatchObject({ isError: true, text: 'page not found' });
      }, own);
    } finally {
      await deleteTestSpace(own);
    }
  });

  /** A new page sent for review, with its live room open (as with a browser tab on it). */
  async function proposeOnOpenPage(title: string, token: string) {
    await setMode('review');
    const page = await storage.createPage({ space, parentPath: '', title, kind: 'doc' }, { docBody: `# ${title}\n\nOriginal.\n` });
    const queued = await withMcp(agentOwner, token, (call) => call('update_page', { id: page.id, markdown: `# ${title}\n\nProposed.\n` }));
    await collab.ensureDocSeeded(page.id);
    const rooms = (createRequire(import.meta.url)('y-websocket/bin/utils') as { docs: Map<string, Y.Doc> }).docs;
    const text = rooms.get(page.id)!.getText('content');
    return { page, text, shown: await detail(String(queued.structured?.proposalId)) };
  }

  /** Runs `during` after the decision has checked the page and before it writes it. */
  function beforeTheWrite(during: () => void | Promise<void>) {
    const edit = collab.editDocBody;
    return vi.spyOn(collab, 'editDocBody').mockImplementationOnce(async (...args) => {
      await during();
      return edit(...args);
    });
  }

  it('keeps text typed between the check and the write of an accepted proposal, and leaves it open', async () => {
    const { page, text, shown } = await proposeOnOpenPage('Typed meanwhile', 'tok-window');
    const spy = beforeTheWrite(() => text.insert(text.length, 'Typed here.\n'));
    try {
      const refused = await decide('editor', shown.id, { decision: 'accept', proposalRevision: shown.proposalRevision, currentHash: shown.currentHash });
      expect(text.toString()).toBe('# Typed meanwhile\n\nOriginal.\nTyped here.\n');
      expect(refused.statusCode).toBe(409);
      expect(refused.json()).toMatchObject({ code: 'proposal_stale' });
      const again = await detail(shown.id);
      expect(again).toMatchObject({ status: 'stale', decidedAt: null, reviewerName: null, currentMarkdown: text.toString() });
      // Seen now, so it can be accepted.
      expect((await decide('editor', shown.id, { decision: 'accept', proposalRevision: again.proposalRevision, currentHash: again.currentHash })).statusCode).toBe(200);
      expect(text.toString()).toBe('# Typed meanwhile\n\nProposed.\n');
    } finally {
      spy.mockRestore();
    }
  });

  it('does not decide a proposal its author replaced after the reviewer read it', async () => {
    const { page, text, shown } = await proposeOnOpenPage('Replaced', 'tok-replace');
    await withMcp(agentOwner, 'tok-replace', async (call) => {
      expect((await call('update_page', { id: page.id, markdown: 'Unseen.' })).structured?.proposalId).toBe(shown.id);
    });
    for (const decision of ['accept', 'reject']) {
      const refused = await decide('editor', shown.id, { decision, proposalRevision: shown.proposalRevision, currentHash: shown.currentHash });
      expect(refused.statusCode).toBe(409);
      expect(refused.json()).toMatchObject({ code: 'proposal_changed' });
    }
    expect(text.toString()).toBe('# Replaced\n\nOriginal.\n');
    const latest = await detail(shown.id);
    expect(latest).toMatchObject({ status: 'pending', markdown: 'Unseen.' });
    // A client that sends no proposalRevision keeps working.
    expect((await decide('editor', shown.id, { decision: 'accept' })).statusCode).toBe(200);
    expect(text.toString()).toBe('Unseen.');
  });

  it('leaves a proposal replaced while its decision was being made open, also for an older client', async () => {
    const { page, text, shown } = await proposeOnOpenPage('In flight', 'tok-flight');
    const entry = storage.getEntry;
    const spy = vi.spyOn(storage, 'getEntry');
    let replaced = false;
    spy.mockImplementation(async (id) => {
      // The first look at the page by the decision comes after it has loaded the proposal.
      if (id === page.id && !replaced) {
        replaced = true;
        await query('UPDATE page_proposals SET markdown = $2 WHERE id = $1', [shown.id, 'Replacement.']);
      }
      return entry(id);
    });
    try {
      const refused = await decide('editor', shown.id, { decision: 'accept' });
      expect(refused.statusCode).toBe(409);
      expect(refused.json()).toMatchObject({ code: 'proposal_changed' });
    } finally {
      spy.mockRestore();
    }
    expect(text.toString()).toBe('# In flight\n\nOriginal.\n');
    expect(await detail(shown.id)).toMatchObject({ status: 'pending', markdown: 'Replacement.' });
  });

  it('keeps one open proposal when a newer one arrives during an accept that then fails', async () => {
    const { page, text, shown } = await proposeOnOpenPage('Both', 'tok-both');
    let newer = '';
    const spy = beforeTheWrite(async () => {
      text.insert(text.length, 'Typed here.\n');
      const sent = await withMcp(agentOwner, 'tok-both', (call) => call('update_page', { id: page.id, markdown: 'Newer.' }));
      newer = String(sent.structured?.proposalId);
    });
    try {
      const refused = await decide('editor', shown.id, { decision: 'accept', proposalRevision: shown.proposalRevision });
      expect(refused.statusCode).toBe(409);
    } finally {
      spy.mockRestore();
    }
    expect(await detail(shown.id)).toMatchObject({ status: 'rejected', reviewerName: null });
    expect(await detail(newer)).toMatchObject({ status: 'pending', markdown: 'Newer.' });
    expect(text.toString()).toContain('Typed here.');
  });

  it('queues a whole-page replacement behind a targeted edit, and a decision waits for it', async () => {
    await setMode('review');
    const page = await storage.createPage({ space, parentPath: '', title: 'Draft', kind: 'doc' });
    const target = { space, pageId: page.id, author: agentOwner, tokenId: 'draft', source: 'mcp' as const };
    const first = await proposals.submitProposal({ ...target, markdown: 'First draft.' });
    const soon = <T>(p: Promise<T>) => Promise.race([p, new Promise((resolve) => setTimeout(resolve, 150))]);
    let replacement!: Promise<proposals.SubmitResult>;
    const edited = await proposals.submitPageEdit(target, async (text) => {
      replacement = proposals.submitProposal({ ...target, markdown: 'Second draft.' });
      // Give the replacement time to land if it can bypass the running edit.
      await soon(replacement);
      return text + ' Addition.';
    });
    expect(edited?.markdown).toBe('First draft. Addition.');
    expect((await replacement).proposalId).toBe(first.proposalId);
    expect((await detail(first.proposalId)).markdown).toBe('Second draft.');

    let decision!: Promise<unknown>;
    await proposals.submitPageEdit(target, async (text) => {
      decision = proposals.decideProposal(editor, first.proposalId, { decision: 'reject' });
      await soon(decision);
      expect((await detail(first.proposalId)).status).toBe('pending');
      return text + ' More.';
    });
    await decision;
    expect((await detail(first.proposalId)).status).toBe('rejected');
  });

  it('adds targeted edits to the open proposal only while the page is the one it was made from', async () => {
    await setMode('review');
    const page = await storage.createPage({ space, parentPath: '', title: 'Added', kind: 'doc' }, { docBody: '# Added\n\nText.\n' });
    const target = { space, pageId: page.id, author: agentOwner, tokenId: 'adds', source: 'mcp' as const };
    const first = await proposals.submitPageEdit(target, async (text) => text + 'One.\n');
    const second = await proposals.submitPageEdit(target, async (text) => text + 'Two.\n');
    expect(second?.proposalId).toBe(first?.proposalId);
    expect((await detail(first!.proposalId)).markdown).toBe('# Added\n\nText.\nOne.\nTwo.\n');
    expect((await storage.readFreshDocBody(page.id))).toBe('# Added\n\nText.\n');
    await storage.writeDocBody(page.id, '# Added\n\nSomebody else.\n');
    await expect(proposals.submitPageEdit(target, async (text) => text + 'Three.\n')).rejects.toThrow('stale_proposal');
    expect((await detail(first!.proposalId)).markdown).toBe('# Added\n\nText.\nOne.\nTwo.\n');
    await expect(proposals.submitPageEdit({ ...target, tokenId: 'other' }, async (text) => text + '\0')).rejects.toThrow('NUL');
  });

  describe('a restricted page keeps its proposals to itself', () => {
    const propose = async (tool: 'update_page' | 'create_page', args: Record<string, unknown>) => {
      let id = '';
      await withMcp(agentOwner, `tok-closed-${Math.random()}`, async (call) => {
        const res = await call(tool, args);
        id = String(res.structured?.proposalId);
      });
      expect(id).toMatch(/^[0-9a-f-]{36}$/);
      return id;
    };
    const status = async (who: keyof typeof cookies, id: string) => (await app.inject({ method: 'GET', url: `/api/proposals/${id}`, headers: cookies[who] })).statusCode;
    const listed = async (who: keyof typeof cookies, id: string) =>
      ((await app.inject({ method: 'GET', url: `/api/spaces/${space}/proposals`, headers: cookies[who] })).json() as ProposalListResponse).items.some((i) => i.id === id);
    const newPage = async (title: string, parentPath = '') => storage.requireEntry((await storage.createPage({ space, parentPath, title, kind: 'doc' })).id);
    const trash = (id: string) => storage.deletePage(id, admin.id, async () => {});

    beforeAll(async () => {
      await setMode('review');
    });

    it('after the page went to the trash: only who could edit it sees the text, and can still reject it', async () => {
      const page = await newPage('Closed plan');
      await pageAccess.setAccess(admin, page, 'restricted', [{ userId: agentOwner.id, role: 'editor' }]);
      const id = await propose('update_page', { id: page.id, markdown: '# Closed plan\n\nCLOSED-TEXT\n' });
      expect(await status('editor', id)).toBe(404);
      await trash(page.id);
      expect(await status('editor', id)).toBe(404);
      expect(await listed('editor', id)).toBe(false);
      expect((await decide('editor', id, { decision: 'reject' })).statusCode).toBe(404);
      expect(await status('agentOwner', id)).toBe(200);
      expect(await listed('admin', id)).toBe(true);
      expect((await decide('admin', id, { decision: 'reject' })).statusCode).toBe(200);
    });

    it('the same for a page that inherited its restriction, and once the trash is emptied for nobody', async () => {
      const parent = await newPage('Closed folder');
      const child = await newPage('Inner', 'closed-folder');
      await pageAccess.setAccess(admin, parent, 'restricted', [{ userId: agentOwner.id, role: 'editor' }]);
      const id = await propose('update_page', { id: child.id, markdown: '# Inner\n\nCLOSED-TEXT\n' });
      await trash(child.id);
      expect(await status('editor', id)).toBe(404);
      expect(await status('admin', id)).toBe(200);
      await query('DELETE FROM trash_items WHERE page_id = $1', [child.id]);
      expect(await status('editor', id)).toBe(404);
    });

    it('a trashed page that was open can still be rejected by every editor', async () => {
      const page = await newPage('Open plan');
      const id = await propose('update_page', { id: page.id, markdown: '# Open plan\n\nnew\n' });
      await trash(page.id);
      expect(await status('editor', id)).toBe(200);
      expect((await decide('editor', id, { decision: 'reject' })).statusCode).toBe(200);
    });

    it('new pages of the same name in two spaces are two proposals, each with its own text', async () => {
      const other = (await storage.createSpace(`Other ${Date.now()}`, null)).slug;
      const send = (slug: string, markdown: string) =>
        proposals.submitProposal({ space: slug, parentPath: '', title: 'Same name', markdown, author: agentOwner, tokenId: 'tok-two-spaces', source: 'mcp' });
      const here = await send(space, 'HERE-TEXT');
      const there = await send(other, 'THERE-TEXT');
      expect(there.proposalId).not.toBe(here.proposalId);
      expect(await query('SELECT space_slug, markdown FROM page_proposals WHERE id = ANY($1) ORDER BY markdown', [[here.proposalId, there.proposalId]]))
        .toEqual([{ space_slug: space, markdown: 'HERE-TEXT' }, { space_slug: other, markdown: 'THERE-TEXT' }]);
      expect((await send(space, 'HERE-TEXT 2')).proposalId).toBe(here.proposalId);
      await deleteTestSpace(other);
    });

    it('an open proposal for a new page from before the key named its space is renamed and still replaced', async () => {
      const send = (markdown: string) =>
        proposals.submitProposal({ space, parentPath: '', title: 'Old key', markdown, author: agentOwner, tokenId: 'tok-old-key', source: 'mcp' });
      const before = await send('v1');
      await query("UPDATE page_proposals SET dedupe_key = 'new:/old key' WHERE id = $1", [before.proposalId]);
      const sql = await fs.readFile(new URL('../db/migrations/082_access_change_notify.sql', import.meta.url), 'utf8');
      await query(sql);
      await query(sql);
      expect((await send('v2')).proposalId).toBe(before.proposalId);
    });

    it('the title of a page proposed below a restricted one is announced only to admins let in there', async () => {
      const outsider = await authStore.createUser({ email: `outsider-admin-${Date.now()}@test.local`, name: 'Outsider admin', passwordHash: 'x', isAdmin: false });
      await authStore.setMembership(space, outsider.id, 'admin');
      const parent = await newPage('Quiet area');
      await pageAccess.setAccess(admin, parent, 'restricted', [{ userId: agentOwner.id, role: 'editor' }]);
      await propose('create_page', { space, parentPath: 'quiet-area', title: 'QUIET-TITLE', markdown: 'x' });
      const heard = async (id: string) => (await query("SELECT 1 FROM notifications WHERE user_id = $1 AND payload->>'pageTitle' = 'QUIET-TITLE'", [id])).length;
      expect(await heard(outsider.id)).toBe(0);
      expect(await heard(admin.id)).toBe(1);
      await authStore.removeMembership(space, outsider.id);
    });

    it('a new page proposed below a restricted one follows that restriction, also after the parent was deleted', async () => {
      const parent = await newPage('Closed area');
      await newPage('Existing', 'closed-area');
      await pageAccess.setAccess(admin, parent, 'restricted', [{ userId: agentOwner.id, role: 'editor' }]);
      const inside = await propose('create_page', { space, parentPath: 'closed-area', title: 'Inside', markdown: 'CLOSED-TEXT' });
      const deeper = await propose('create_page', { space, parentPath: 'closed-area/existing', title: 'Deeper', markdown: 'CLOSED-TEXT' });
      const beside = await propose('create_page', { space, parentPath: 'closed-area-2', title: 'Beside', markdown: 'open' });
      for (const id of [inside, deeper]) {
        expect(await status('editor', id)).toBe(404);
        expect(await status('admin', id)).toBe(200);
      }
      expect(await status('editor', beside)).toBe(200);
      const accepted = await decide('admin', deeper, { decision: 'accept' });
      expect(accepted.statusCode).toBe(200);
      expect(await status('editor', deeper)).toBe(404);

      await trash(parent.id);
      expect(await status('editor', inside)).toBe(404);
      expect(await status('editor', deeper)).toBe(404);
      expect(await status('editor', beside)).toBe(200);
      expect((await decide('admin', inside, { decision: 'reject' })).statusCode).toBe(200);
    });
  });
});
