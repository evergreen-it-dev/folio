/**
 * Journal / daily notes (migration 072, real PG): the per-space setting and its validation, get-or-create of a
 * day page (file name, title, template, idempotent, concurrent), the month listing, roles, review mode and the
 * MCP tool `journal_day`.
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
import type { JournalDayResponse, JournalListResponse } from '../shared/journal.js';
import * as authStore from './auth/store.js';
import * as session from './auth/session.js';
import * as collab from './collab.js';
import * as pool from './db/pool.js';
import { query } from './db/pool.js';
import { deleteTestSpace, setUpTestSchema } from './db/testSchema.js';
import { HttpError } from './errors.js';
import * as gitSync from './gitSync.js';
import { normalizeJournalFolder } from './journal.js';
import { registerJournalRoutes } from './journalRoutes.js';
import { buildFolioMcpServer } from './mcp.js';
import { refuseTokenWritesInReviewSpaces } from './reviewModeGuard.js';
import { registerProposalRoutes } from './proposalsRoutes.js';
import { registerRoutes } from './routes.js';
import { restoreTrashItem } from './trash/service.js';
import * as pageAccess from './pageAccess.js';
import * as storage from './storage.js';

vi.spyOn(gitSync, 'noteActivity').mockImplementation(() => {});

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
    scope.addHook('preHandler', refuseTokenWritesInReviewSpaces);
    registerRoutes(scope);
    registerProposalRoutes(scope);
    registerJournalRoutes(scope);
  });
  await app.ready();
  return app;
}

describe('journal folder validation', () => {
  it('accepts a relative path and normalizes it', () => {
    expect(normalizeJournalFolder('journal')).toBe('journal');
    expect(normalizeJournalFolder(' notes/daily/ ')).toBe('notes/daily');
  });
  it.each(['assets', 'a/Assets/b', `a/${'x'.repeat(241)}`, '', '  ', '/abs', '..', 'a/../b', 'a//b', '.agent', '.agent/x', '_templates', '_templates/day', '.hidden', 'a\\b', 'C:/x', 'x'.repeat(300)])('refuses %j', (bad) => {
    expect(() => normalizeJournalFolder(bad)).toThrow(HttpError);
  });
});

describe('journal (real PG)', () => {
  let teardownSchema: () => Promise<void>;
  let app: FastifyInstance;
  let admin: User;
  let editor: User;
  let viewer: User;
  let space: string;
  let other: string;
  let cookies: Record<'admin' | 'editor' | 'viewer', { cookie: string }>;
  let editorPat: { authorization: string };

  const cookieOf = async (user: User): Promise<{ cookie: string }> => ({ cookie: `${session.SESSION_COOKIE_NAME}=${(await authStore.createSession(user.id)).token}` });
  const settings = (payload: Record<string, unknown>, who: keyof typeof cookies = 'admin', sp = space) =>
    app.inject({ method: 'PATCH', url: `/api/spaces/${sp}/journal-settings`, headers: cookies[who], payload });
  const openDay = (date: string, who: keyof typeof cookies = 'editor', sp = space) => app.inject({ method: 'POST', url: `/api/spaces/${sp}/journal/${date}`, headers: cookies[who] });
  const list = (from: string, to: string, who: keyof typeof cookies = 'viewer', sp = space) => app.inject({ method: 'GET', url: `/api/spaces/${sp}/journal?from=${from}&to=${to}`, headers: cookies[who] });
  const bodyOf = (id: string) => storage.readFreshDocBody(id);

  async function withMcp<T>(user: User, tokenId: string, fn: (call: (name: string, args: Record<string, unknown>) => Promise<{ isError: boolean; text: string; structured?: Record<string, unknown> }>) => Promise<T>, scopes: ApiTokenScope[] = ['read', 'write']): Promise<T> {
    const server = buildFolioMcpServer({ user, scopes, tokenId });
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

  beforeAll(async () => {
    teardownSchema = await setUpTestSchema();
    app = await buildApp();
    const stamp = Date.now();
    const mk = (n: string) => authStore.createUser({ email: `${n}-${stamp}@journal-test.local`, name: n, passwordHash: 'x', isAdmin: false, username: `${n}${stamp}`.toLowerCase() });
    [admin, editor, viewer] = await Promise.all([mk('Admin'), mk('Editor'), mk('Viewer')]);
    cookies = { admin: await cookieOf(admin), editor: await cookieOf(editor), viewer: await cookieOf(viewer) };
    space = (await storage.createSpace(`Journal ${stamp}`, admin.id)).slug;
    other = (await storage.createSpace(`Journal other ${stamp}`, admin.id)).slug;
    for (const sp of [space, other]) {
      await authStore.setMembership(sp, admin.id, 'admin');
      await authStore.setMembership(sp, editor.id, 'editor');
      await authStore.setMembership(sp, viewer.id, 'viewer');
    }
    editorPat = { authorization: `Bearer ${(await authStore.createApiToken(editor.id, 'agent', ['read', 'write'] as ApiTokenScope[])).token}` };
  });

  afterAll(async () => {
    await app.close();
    await deleteTestSpace(space);
    await deleteTestSpace(other);
    await teardownSchema();
  });

  it('is off by default: the API answers 400 and SpaceInfo has no journal', async () => {
    expect((await openDay('2026-12-15')).statusCode).toBe(400);
    expect((await list('2026-12-01', '2026-12-31')).statusCode).toBe(400);
    const info = (await app.inject({ method: 'GET', url: '/api/spaces', headers: cookies.admin })).json() as { spaces: Array<{ slug: string; journal?: unknown }> };
    expect(info.spaces.find((s) => s.slug === space)?.journal).toBeUndefined();
  });

  it('only a space admin, with a cookie session, changes the setting; the folder is validated; it is audited', async () => {
    expect((await settings({ folder: 'journal' }, 'editor')).statusCode).toBe(403);
    expect((await settings({ folder: 'journal' }, 'viewer')).statusCode).toBe(403);
    expect((await app.inject({ method: 'PATCH', url: `/api/spaces/${space}/journal-settings`, headers: editorPat, payload: { folder: 'journal' } })).statusCode).toBe(403);
    for (const bad of ['../x', '/x', '.agent', '_templates', 'a/../b']) expect((await settings({ folder: bad })).statusCode).toBe(400);
    expect((await settings({ folder: 'journal', template: 'nope' })).statusCode).toBe(400);
    expect((await settings({ folder: 'journal' })).statusCode).toBe(200);
    const info = (await app.inject({ method: 'GET', url: '/api/spaces', headers: cookies.viewer })).json() as { spaces: Array<{ slug: string; journal?: { folder: string } }> };
    expect(info.spaces.find((s) => s.slug === space)?.journal).toEqual({ folder: 'journal' });
    const audit = await query<{ meta: { journal: { folder: string } | null } }>("SELECT meta FROM audit_log WHERE action = 'space.journal_settings' AND target = $1", [space]);
    expect(audit.some((a) => a.meta.journal?.folder === 'journal')).toBe(true);
  });

  it('creates journal/<date>.md titled with the date; the same call again returns the same page', async () => {
    const first = await openDay('2026-12-15');
    expect(first.statusCode).toBe(201);
    const day = first.json() as JournalDayResponse;
    expect(day).toMatchObject({ date: '2026-12-15', path: 'journal/2026-12-15.md', title: '2026-12-15', created: true });
    expect(await bodyOf(day.id)).toBe('# 2026-12-15\n\n');
    const raw = await fs.readFile(path.join(storage.getRepoDir(space), 'journal', '2026-12-15.md'), 'utf8');
    expect(raw).toContain('# 2026-12-15');

    const again = await openDay('2026-12-15', 'admin');
    expect(again.statusCode).toBe(200);
    expect(again.json()).toMatchObject({ id: day.id, created: false });
  });

  it('concurrent calls for one day make exactly one page', async () => {
    const results = await Promise.all(Array.from({ length: 6 }, (_, i) => openDay('2026-12-16', i % 2 ? 'admin' : 'editor')));
    const days = results.map((r) => r.json() as JournalDayResponse);
    expect(new Set(days.map((d) => d.id)).size).toBe(1);
    expect(days.filter((d) => d.created)).toHaveLength(1);
    expect(days[0].path).toBe('journal/2026-12-16.md');
    const rows = await query('SELECT 1 FROM pages_index WHERE space_slug = $1 AND path LIKE $2', [space, 'journal/2026-12-16%']);
    expect(rows).toHaveLength(1);
  });

  it('refuses a date that is not a real calendar date, and a viewer creating a page', async () => {
    for (const bad of ['2026-02-30', '2026-13-01', '15-12-2026', 'today', '2026-1-5']) expect((await openDay(bad)).statusCode).toBe(400);
    expect((await openDay('2026-12-20', 'viewer')).statusCode).toBe(403);
    expect(await query('SELECT 1 FROM pages_index WHERE space_slug = $1 AND path LIKE $2', [space, 'journal/2026-12-20%'])).toHaveLength(0);
  });

  it('lists the existing days of a range for a viewer; only direct children of the folder count', async () => {
    await storage.createPage({ space, parentPath: 'journal', title: 'Not a day', kind: 'doc' });
    await storage.createPage({ space, parentPath: 'journal/sub', title: '2026-12-17', kind: 'doc', fileStem: '2026-12-17' });
    await openDay('2026-11-30');
    const res = await list('2026-12-01', '2026-12-31');
    expect(res.statusCode).toBe(200);
    const body = res.json() as JournalListResponse;
    expect(body.folder).toBe('journal');
    expect(body.days.map((d) => d.date)).toEqual(['2026-12-15', '2026-12-16']);
    expect(body.days[0]).toMatchObject({ path: 'journal/2026-12-15.md', title: '2026-12-15' });
    expect(((await list('2026-11-01', '2026-11-30')).json() as JournalListResponse).days.map((d) => d.date)).toEqual(['2026-11-30']);
    expect((await list('2026-12-31', '2026-12-01')).statusCode).toBe(400);
    expect((await list('2024-01-01', '2026-12-31')).statusCode).toBe(400);
    expect((await app.inject({ method: 'GET', url: `/api/spaces/${space}/journal`, headers: cookies.viewer })).statusCode).toBe(400);
  });

  it('a template is applied with the requested date as {{date}}, the caller as {{author}}', async () => {
    const tpl = await storage.createPage({ space, parentPath: '_templates', title: 'Day', kind: 'doc' }, { docBody: '# {{title}}\n\nDate: {{date}} by {{author}}\n\n## Notes\n' });
    expect((await settings({ folder: 'journal', template: tpl.id })).statusCode).toBe(200);
    const day = (await openDay('2025-03-18')).json() as JournalDayResponse;
    expect(day).toMatchObject({ path: 'journal/2025-03-18.md', title: '2025-03-18', created: true });
    expect(await bodyOf(day.id)).toBe('# 2025-03-18\n\nDate: 2025-03-18 by Editor\n\n## Notes\n');
    const info = (await app.inject({ method: 'GET', url: '/api/spaces', headers: cookies.viewer })).json() as { spaces: Array<{ slug: string; journal?: { template?: string } }> };
    expect(info.spaces.find((s) => s.slug === space)?.journal?.template).toBe(tpl.id);

    // A template whose own H1 is something else still yields a page titled with the date and named after it.
    const odd = await storage.createPage({ space, parentPath: '_templates', title: 'Odd', kind: 'doc' }, { docBody: '# Daily log\n\nOn {{date}}\n' });
    await settings({ folder: 'journal', template: odd.id });
    const day2 = (await openDay('2025-03-19')).json() as JournalDayResponse;
    expect(day2.path).toBe('journal/2025-03-19.md');
    expect(day2.title).toBe('2025-03-19');
    expect(await bodyOf(day2.id)).toContain('On 2025-03-19');
    // A template of another space is refused.
    const foreign = await storage.createPage({ space: other, parentPath: '_templates', title: 'F', kind: 'doc' });
    expect((await settings({ folder: 'journal', template: foreign.id })).statusCode).toBe(400);
  });

  it('a deleted template falls back to the built-in content', async () => {
    const tpl = await storage.createPage({ space, parentPath: '_templates', title: 'Gone', kind: 'doc' }, { docBody: '# {{title}}\n\nfrom template\n' });
    await settings({ folder: 'journal', template: tpl.id });
    await storage.deletePage(tpl.id, admin.id, async () => {});
    const day = (await openDay('2026-12-21')).json() as JournalDayResponse;
    expect(await bodyOf(day.id)).toBe('# 2026-12-21\n\n');
  });

  it('a custom nested folder works, and the folder is created', async () => {
    expect((await settings({ folder: 'notes/daily' }, 'admin', other)).statusCode).toBe(200);
    const day = (await openDay('2026-01-02', 'editor', other)).json() as JournalDayResponse;
    expect(day.path).toBe('notes/daily/2026-01-02.md');
    expect(((await list('2026-01-01', '2026-01-31', 'viewer', other)).json() as JournalListResponse).days).toHaveLength(1);
  });

  it('a template that is a folder (index page with children) still gives one file per day', async () => {
    const tpl = await storage.createPage({ space, parentPath: '_templates/week', title: 'Week', kind: 'doc', fileStem: 'index' }, { docBody: '# Week\n\nDay {{date}}\n' });
    await storage.createPage({ space, parentPath: '_templates/week', title: 'Sub', kind: 'doc' });
    expect((await storage.requireEntry(tpl.id)).isIndex).toBe(true);
    expect((await settings({ folder: 'journal', template: tpl.id })).statusCode).toBe(200);
    const first = (await openDay('2026-12-10')).json() as JournalDayResponse;
    const second = await openDay('2026-12-10');
    expect(first).toMatchObject({ path: 'journal/2026-12-10.md', created: true });
    expect(second.json()).toMatchObject({ id: first.id, created: false });
    expect(await bodyOf(first.id)).toBe('# 2026-12-10\n\nDay 2026-12-10\n');
    const rows = await query('SELECT path FROM pages_index WHERE space_slug = $1 AND path LIKE $2', [space, 'journal/2026-12-10%']);
    expect(rows).toHaveLength(1);
    expect(((await list('2026-12-01', '2026-12-31')).json() as JournalListResponse).days.map((d) => d.date)).toContain('2026-12-10');
    await settings({ folder: 'journal' });
  });

  it('refuses a template that is not a document', async () => {
    const table = await storage.createPage({ space, parentPath: '_templates', title: 'Tracker', kind: 'table' });
    expect((await settings({ folder: 'journal', template: table.id })).statusCode).toBe(400);
  });

  it('refuses a folder the scan does not index: an assets folder, or the space\'s own ignore list', async () => {
    expect((await settings({ folder: 'media/assets' })).statusCode).toBe(400);
    expect((await settings({ folder: 'Assets/days' })).statusCode).toBe(400);
    await query('UPDATE spaces SET scan_ignore = $2 WHERE slug = $1', [space, ['private/', 'tmp*']]);
    try {
      expect((await settings({ folder: 'private/daily' })).statusCode).toBe(400);
      expect((await settings({ folder: 'tmp-notes' })).statusCode).toBe(400);
      expect((await settings({ folder: 'journal' })).statusCode).toBe(200);
      // The list changed after the journal was on: a create is refused, not a 500 with an orphan file.
      await query('UPDATE spaces SET scan_ignore = $2 WHERE slug = $1', [space, ['journal/']]);
      expect((await openDay('2026-12-11')).statusCode).toBe(400);
      expect(await fs.stat(path.join(storage.getRepoDir(space), 'journal', '2026-12-11.md')).catch(() => null)).toBeNull();
    } finally {
      await query('UPDATE spaces SET scan_ignore = $2 WHERE slug = $1', [space, []]);
    }
  });

  it('a file that is on disk but not indexed makes the create a 409, never a -2 page', async () => {
    await fs.mkdir(path.join(storage.getRepoDir(space), 'journal'), { recursive: true });
    await fs.writeFile(path.join(storage.getRepoDir(space), 'journal', '2026-12-30.md'), '# stray\n');
    const res = await openDay('2026-12-30');
    expect(res.statusCode).toBe(409);
    expect(await fs.stat(path.join(storage.getRepoDir(space), 'journal', '2026-12-30-2.md')).catch(() => null)).toBeNull();
    // Once the scan knows the file the day is simply that page.
    await storage.scanSpace(space);
    expect((await openDay('2026-12-30')).json()).toMatchObject({ path: 'journal/2026-12-30.md', created: false });
  });

  it('a day page in the trash: creating the day is a 409 asking to restore it; after the restore it is the day', async () => {
    const day = (await openDay('2026-12-12', 'admin')).json() as JournalDayResponse;
    await storage.deletePage(day.id, admin.id, async () => {});
    const res = await openDay('2026-12-12');
    expect(res.statusCode).toBe(409);
    expect((res.json() as { error: string }).error).toMatch(/in the trash.*restore it from the trash/);
    expect(await query('SELECT 1 FROM pages_index WHERE space_slug = $1 AND path LIKE $2', [space, 'journal/2026-12-12%'])).toHaveLength(0);
    const item = (await query<{ id: string }>('SELECT id FROM trash_items WHERE space_slug = $1 AND page_id = $2', [space, day.id]))[0];
    await restoreTrashItem(admin, item.id, false);
    expect((await openDay('2026-12-12')).json()).toMatchObject({ id: day.id, path: 'journal/2026-12-12.md', created: false });
  });

  it('review: a proposal for a day that a person created meanwhile is added to that page, not saved as -2', async () => {
    await query("UPDATE spaces SET agent_write_mode = 'review' WHERE slug = $1", [space]);
    try {
      await withMcp(editor, 'tok-rv', async (call) => {
        const res = await call('journal_day', { space, date: '2026-12-13' });
        expect(res.structured).toMatchObject({ status: 'proposed' });
      });
      const human = (await openDay('2026-12-13', 'admin')).json() as JournalDayResponse;
      const [proposal] = await query<{ id: string }>("SELECT id FROM page_proposals WHERE space_slug = $1 AND title = $2 AND status = 'pending'", [space, '2026-12-13']);
      await app.inject({ method: 'PATCH', url: `/api/spaces/${space}/agent-settings`, headers: cookies.admin, payload: { agentWriteMode: 'review' } });
      const decided = await app.inject({ method: 'POST', url: `/api/proposals/${proposal.id}/decision`, headers: cookies.admin, payload: { decision: 'accept' } });
      expect(decided.statusCode).toBe(200);
      const rows = await query('SELECT path FROM pages_index WHERE space_slug = $1 AND path LIKE $2', [space, 'journal/2026-12-13%']);
      expect(rows).toHaveLength(1);
      expect(await bodyOf(human.id)).toContain('# 2026-12-13');
    } finally {
      await query("UPDATE spaces SET agent_write_mode = 'direct' WHERE slug = $1", [space]);
    }
  });

  it('review: the proposed text of a day that already has a page is appended', async () => {
    const day = (await openDay('2026-12-14', 'admin')).json() as JournalDayResponse;
    const [{ id: proposalId }] = await query<{ id: string }>(
      `INSERT INTO page_proposals (space_slug, page_id, parent_path, title, dedupe_key, base_hash, markdown, author_id, token_id, source)
       VALUES ($1, NULL, 'journal', '2026-12-14', 'new:journal/2026-12-14', NULL, $2, $3, 'tok-x', 'mcp') RETURNING id`,
      [space, '# 2026-12-14\n\n- agent standup note\n', editor.id],
    );
    const decided = await app.inject({ method: 'POST', url: `/api/proposals/${proposalId}/decision`, headers: cookies.admin, payload: { decision: 'accept' } });
    expect(decided.statusCode).toBe(200);
    expect(await bodyOf(day.id)).toBe('# 2026-12-14\n\n- agent standup note\n');
    expect(await query('SELECT 1 FROM pages_index WHERE space_slug = $1 AND path LIKE $2', [space, 'journal/2026-12-14%'])).toHaveLength(1);
  });

  it('review: a day created between the lookup and the creation never produces a second file', async () => {
    const date = '2026-12-11';
    const [{ id }] = await query<{ id: string }>(
      `INSERT INTO page_proposals (space_slug, parent_path, title, dedupe_key, markdown, author_id, token_id)
       VALUES ($1, 'journal', $2, $3, $4, $5, 'tok-race') RETURNING id`,
      [space, date, 'new:journal/' + date, '# ' + date + '\n\nReviewed.\n', editor.id],
    );
    const accept = () => app.inject({ method: 'POST', url: `/api/proposals/${id}/decision`, headers: cookies.admin, payload: { decision: 'accept' } });
    const create = storage.createPage;
    const spy = vi.spyOn(storage, 'createPage').mockImplementationOnce(async (...args) => {
      await create({ space, parentPath: 'journal', title: date, kind: 'doc' }, { docBody: '# ' + date + '\n\nTyped.\n' });
      return create(...args);
    });
    try {
      expect((await accept()).statusCode).toBe(409);
      const retry = await accept();
      expect(retry.statusCode).toBe(200);
      expect(await bodyOf(retry.json().resultPageId)).toBe('# ' + date + '\n\nTyped.\n\nReviewed.\n');
      expect(await query('SELECT path FROM pages_index WHERE space_slug = $1 AND path LIKE $2', [space, 'journal/' + date + '%'])).toHaveLength(1);
    } finally {
      spy.mockRestore();
    }
  });

  it('review: appending to an open day keeps text that has not reached the file, and text typed during the write', async () => {
    const date = '2026-12-10';
    const day = (await openDay(date, 'admin')).json() as JournalDayResponse;
    const [{ id }] = await query<{ id: string }>(
      `INSERT INTO page_proposals (space_slug, parent_path, title, dedupe_key, markdown, author_id, token_id, source)
       VALUES ($1, 'journal', $2, $3, $4, $5, 'tok-open', 'mcp') RETURNING id`,
      [space, date, `new:journal/${date}`, `# ${date}\n\n- agent note\n`, editor.id],
    );
    const decide = () => app.inject({ method: 'POST', url: `/api/proposals/${id}/decision`, headers: cookies.admin, payload: { decision: 'accept' } });
    await collab.ensureDocSeeded(day.id);
    const rooms = (createRequire(import.meta.url)('y-websocket/bin/utils') as { docs: Map<string, Y.Doc> }).docs;
    const text = rooms.get(day.id)!.getText('content');
    text.insert(text.length, '- typed, not saved yet\n');

    const edit = collab.editDocBody;
    const spy = vi.spyOn(collab, 'editDocBody').mockImplementationOnce(async (...args) => {
      text.insert(text.length, '- typed during the accept\n');
      return edit(...args);
    });
    try {
      const refused = await decide();
      expect(text.toString()).toContain('- typed, not saved yet\n- typed during the accept\n');
      expect(text.toString()).not.toContain('agent note');
      expect(refused.statusCode).toBe(409);
      expect(await query('SELECT status FROM page_proposals WHERE id = $1', [id])).toEqual([{ status: 'pending' }]);
    } finally {
      spy.mockRestore();
    }

    expect((await decide()).statusCode).toBe(200);
    expect(text.toString()).toMatch(/typed, not saved yet[\s\S]*typed during the accept[\s\S]*agent note/);
  });

  it('turning the journal off keeps the pages and answers 400 again', async () => {
    expect((await settings({ folder: null }, 'admin', other)).statusCode).toBe(200);
    expect((await openDay('2026-01-03', 'editor', other)).statusCode).toBe(400);
    expect(await query('SELECT 1 FROM pages_index WHERE space_slug = $1 AND path = $2', [other, 'notes/daily/2026-01-02.md'])).toHaveLength(1);
    const row = await query<{ journal_folder: string | null; journal_template: string | null }>('SELECT journal_folder, journal_template FROM spaces WHERE slug = $1', [other]);
    expect(row[0]).toEqual({ journal_folder: null, journal_template: null });
  });

  it('MCP journal_day: creates, finds, looks up without creating, validates', async () => {
    await settings({ folder: 'journal' });
    await withMcp(editor, 'tok-j', async (call) => {
      const lookup = await call('journal_day', { space, date: '2026-12-22', create: false });
      expect(lookup.isError).toBe(false);
      expect(lookup.structured).toMatchObject({ found: false, created: false, path: 'journal/2026-12-22.md' });
      const made = await call('journal_day', { space, date: '2026-12-22' });
      expect(made.structured).toMatchObject({ found: true, created: true, date: '2026-12-22', path: 'journal/2026-12-22.md', title: '2026-12-22', url: expect.stringContaining('/p/') });
      const again = await call('journal_day', { space, date: '2026-12-22' });
      expect(again.structured).toMatchObject({ created: false, id: made.structured?.id });
      const today = await call('journal_day', { space });
      expect(today.structured).toMatchObject({ created: true, date: new Date().toISOString().slice(0, 10) });
      expect((await call('journal_day', { space, date: '2026-02-30' })).isError).toBe(true);
      // The agent then appends with the ordinary edit tool.
      const id = String(made.structured?.id);
      const upd = await call('update_page', { id, markdown: '# 2026-12-22\n\n- standup done\n' });
      expect(upd.isError).toBe(false);
      expect(await bodyOf(id)).toContain('standup done');
    });
    // Off: an error that says so; a viewer / read-only token may find but not create.
    await withMcp(editor, 'tok-j2', async (call) => {
      const off = await call('journal_day', { space: other });
      expect(off.isError).toBe(true);
      expect(off.text).toMatch(/journal is off/);
    });
    await withMcp(viewer, 'tok-j3', async (call) => {
      expect((await call('journal_day', { space, date: '2026-12-22' })).structured).toMatchObject({ found: true, created: false });
      const denied = await call('journal_day', { space, date: '2026-12-23' });
      expect(denied.isError).toBe(true);
    });
    await withMcp(editor, 'tok-j4', async (call) => {
      expect((await call('journal_day', { space, date: '2026-12-23' })).isError).toBe(true);
    }, ['read']);
    expect(await query('SELECT 1 FROM pages_index WHERE space_slug = $1 AND path LIKE $2', [space, 'journal/2026-12-23%'])).toHaveLength(0);
  });

  it('review mode: a token cannot create over REST; the MCP tool proposes the day page like create_page; a person writes directly', async () => {
    await pool.query("UPDATE spaces SET agent_write_mode = 'review' WHERE slug = $1", [space]);
    try {
      const viaPat = await app.inject({ method: 'POST', url: `/api/spaces/${space}/journal/2026-12-24`, headers: editorPat });
      expect(viaPat.statusCode).toBe(403);
      await withMcp(editor, 'tok-r', async (call) => {
        const res = await call('journal_day', { space, date: '2026-12-24' });
        expect(res.isError).toBe(false);
        expect(res.structured).toMatchObject({ status: 'proposed', created: false, found: false, proposalId: expect.any(String), path: 'journal/2026-12-24.md' });
        // An existing day is simply returned.
        const existing = await call('journal_day', { space, date: '2026-12-22' });
        expect(existing.structured).toMatchObject({ found: true, created: false });
      });
      expect(await query('SELECT 1 FROM pages_index WHERE space_slug = $1 AND path LIKE $2', [space, 'journal/2026-12-24%'])).toHaveLength(0);
      const proposals = await query<{ title: string; parent_path: string; markdown: string }>("SELECT title, parent_path, markdown FROM page_proposals WHERE space_slug = $1 AND status = 'pending'", [space]);
      expect(proposals[0]).toMatchObject({ title: '2026-12-24', parent_path: 'journal' });
      expect(proposals[0].markdown).toContain('# 2026-12-24');
      // A person in the browser creates it at once.
      const direct = await openDay('2026-12-25', 'editor');
      expect(direct.statusCode).toBe(201);
    } finally {
      await pool.query("UPDATE spaces SET agent_write_mode = 'direct' WHERE slug = $1", [space]);
    }
  });

  it('the day pages follow the usual page access: a restricted day page is hidden from the list and cannot be opened by someone without access', async () => {
    const day = (await openDay('2026-12-26', 'admin')).json() as JournalDayResponse;
    expect(((await list('2026-12-26', '2026-12-26', 'viewer')).json() as JournalListResponse).days.map((d) => d.id)).toContain(day.id);
    await pageAccess.setAccess(admin, await storage.requireEntry(day.id), 'restricted', []);
    expect(((await list('2026-12-26', '2026-12-26', 'viewer')).json() as JournalListResponse).days).toHaveLength(0);
    expect((await openDay('2026-12-26', 'editor')).statusCode).toBe(404);
    expect(((await list('2026-12-26', '2026-12-26', 'admin')).json() as JournalListResponse).days).toHaveLength(1);
  });
});
