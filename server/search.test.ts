import * as fs from 'node:fs/promises';
import * as path from 'node:path';
import Fastify, { type FastifyInstance } from 'fastify';
import * as fastifyCookieModule from '@fastify/cookie';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { SearchHit, User } from '../shared/contracts.js';
import * as session from './auth/session.js';
import { HttpError } from './errors.js';
import { buildFolioMcpServer, type McpActor } from './mcp.js';
import { registerRoutes } from './routes.js';
import { deleteTestSpace, setUpTestSchema, allowDelete } from './db/testSchema.js';
import { query } from './db/pool.js';
import * as storage from './storage.js';
import * as pageAccess from './pageAccess.js';
import { clampSearchLimit, clampSearchOffset, searchPages, searchPublicSpace, withinRelaxedBudget } from './search.js';
import * as authStore from './auth/store.js';

describe('search (real PG: tsvector/simple + unaccent + pg_trgm)', () => {
  let teardownSchema: () => Promise<void>;
  let memberId: string;
  let outsiderId: string;
  let spaceASlug: string;

  beforeAll(async () => {
    teardownSchema = await setUpTestSchema();

    memberId = (await authStore.createUser({ email: 'member@search-test.local', name: 'Member', passwordHash: 'x', isAdmin: false })).id;
    outsiderId = (await authStore.createUser({ email: 'outsider@search-test.local', name: 'Outsider', passwordHash: 'x', isAdmin: false })).id;

    const spaceA = await storage.createSpace(`Search Test A ${Date.now()}`, memberId);
    spaceASlug = spaceA.slug;
    await authStore.setMembership(spaceASlug, memberId, 'admin'); // outsider is deliberately NOT added

    await storage.createPage({
      space: spaceASlug,
      parentPath: '',
      title: 'Roadmap Alpha',
      kind: 'doc',
    });
  });

  afterAll(async () => {
    await deleteTestSpace(spaceASlug);
    await teardownSchema();
  });

  it('a member sees hits from their own space', async () => {
    const hits = await searchPages('Roadmap', { userId: memberId });
    expect(hits.some((h) => h.title === 'Roadmap Alpha')).toBe(true);
  });

  it('indexes a status tag as its text: found by the label, never by the colour attribute, snippet without the syntax', async () => {
    const meta = await storage.createPage({ space: spaceASlug, parentPath: '', title: 'Status Index Page', kind: 'doc' });
    await storage.writeDocBody(meta.id, '# Status Index Page\n\nVerdict: :status[Zanzibar]{color=purple} for now\n');
    const byLabel = await searchPages('Zanzibar', { userId: memberId });
    const hit = byLabel.find((h) => h.id === meta.id);
    expect(hit).toBeDefined();
    expect(hit!.snippet).not.toContain(':status');
    expect(hit!.snippet).not.toContain('color=');
    const byAttribute = await searchPages('purple', { userId: memberId });
    expect(byAttribute.some((h) => h.id === meta.id)).toBe(false);
  });

  it('a non-member sees NO hits from a space they cannot see — filtered in-query, not post-filtered', async () => {
    const hits = await searchPages('Roadmap', { userId: outsiderId });
    expect(hits.some((h) => h.space === spaceASlug)).toBe(false);
  });

  // Round 27 (access and rights): the old instance-admin search bypass is gone —
  // an instance-admin with NO explicit membership sees exactly what any other
  // non-member sees: nothing from a private space. `isAdmin` grants nothing
  // extra to search (spec-access.md §1/§2); SearchOptions no longer even
  // accepts an admin flag. See server/access/accessBoundary.test.ts's "path
  // 3" test for the full six-path acceptance version of this.
  it('an instance admin with NO explicit membership sees NOTHING from a private space — the old admin bypass is gone', async () => {
    const adminId = (await authStore.createUser({ email: 'admin@search-test.local', name: 'Admin', passwordHash: 'x', isAdmin: true })).id;
    const hits = await searchPages('Roadmap', { userId: adminId });
    expect(hits.some((h) => h.space === spaceASlug)).toBe(false);
  });

  it('a space with visibility "instance" is searchable by any active user, membership or not — including an instance-admin', async () => {
    const anyUserId = (await authStore.createUser({ email: 'any-instance-vis@search-test.local', name: 'Any', passwordHash: 'x', isAdmin: false })).id;
    const adminId = (await authStore.createUser({ email: 'admin2@search-test.local', name: 'Admin2', passwordHash: 'x', isAdmin: true })).id;
    await authStore.setSpaceVisibility(spaceASlug, 'instance');
    try {
      expect((await searchPages('Roadmap', { userId: anyUserId })).some((h) => h.title === 'Roadmap Alpha')).toBe(true);
      expect((await searchPages('Roadmap', { userId: adminId })).some((h) => h.title === 'Roadmap Alpha')).toBe(true);
    } finally {
      await authStore.setSpaceVisibility(spaceASlug, 'private');
    }
  });

  it('pg_trgm catches a typo in the title that a token match would miss', async () => {
    // "Rodmap" is not a token of "Roadmap Alpha" at all (missing the 'a'), so
    // plain tsvector/tsquery matching alone would find nothing here — only
    // title similarity (pg_trgm's `%` operator) can.
    const hits = await searchPages('Rodmap', { userId: memberId });
    expect(hits.some((h) => h.title === 'Roadmap Alpha')).toBe(true);
  });

  it('an empty query returns no hits', async () => {
    const hits = await searchPages('   ', { userId: memberId });
    expect(hits).toEqual([]);
  });
});

describe('search v2 grammar (real PG): phrases, exclusions, tag:, kind:, status:, in:, prop:, operator-only listings, paging, ACL', () => {
  let teardownSchema: () => Promise<void>;
  let owner: User;
  let outsider: User;
  let slug: string;
  let ids: Record<string, string>;

  const search = async (q: string, extra: { userId?: string; limit?: number; offset?: number; space?: string } = {}) =>
    (await searchPages(q, { userId: extra.userId ?? owner.id, space: extra.space ?? slug, limit: extra.limit, offset: extra.offset })).map((h) => h.path);

  beforeAll(async () => {
    teardownSchema = await setUpTestSchema();
    const stamp = Date.now();
    owner = await authStore.createUser({ email: `s2-owner-${stamp}@search-test.local`, name: 'Owner', passwordHash: 'x', isAdmin: false });
    outsider = await authStore.createUser({ email: `s2-outsider-${stamp}@search-test.local`, name: 'Outsider', passwordHash: 'x', isAdmin: false });
    slug = (await storage.createSpace(`Search V2 ${stamp}`, owner.id)).slug;
    await authStore.setMembership(slug, owner.id, 'admin');

    const dir = storage.getSpaceDir(slug);
    const put = async (rel: string, text: string): Promise<void> => {
      await fs.mkdir(path.dirname(path.join(dir, rel)), { recursive: true });
      await fs.writeFile(path.join(dir, rel), text, 'utf8');
    };
    await put(
      'docs/alpha.md',
      '---\nstatus: draft\nowner: Ada\nrating: 5\ndone: true\nreviewers: [Bob, Cleo]\ndate: 2026-10-14\ntags: [Team/Core]\n---\n# Alpha plan\n\nRolling update strategy for the cluster. #project/alpha\n',
    );
    await put('docs/beta.md', '---\nstatus: archived\nowner: Grace\nrating: 3\n---\n# Beta notes\n\nAnother cluster note about deploys. #project/beta #projection\n');
    await put('docs/sub/delta.md', '# Delta deep\n\nRolling stones gather no moss, said the cluster. #project\n');
    await put('notes/gamma.md', '# Gamma list\n\nThe cluster again, plain. #inbox\n');
    await put('notes/epsilon.md', '---\nlabels: [Legacy]\n---\n# Epsilon\n\nOld labels note about the cluster.\n');
    await storage.scanSpace(slug);
    await storage.scanSpace(slug);

    ids = {};
    for (const rel of ['docs/alpha.md', 'docs/beta.md', 'docs/sub/delta.md', 'notes/gamma.md', 'notes/epsilon.md']) ids[rel] = (await storage.getEntryIdByExactPath(slug, rel))!;
    // A deterministic "newest first": alpha oldest ... epsilon newest.
    const order = ['docs/alpha.md', 'docs/beta.md', 'docs/sub/delta.md', 'notes/gamma.md', 'notes/epsilon.md'];
    for (const [i, rel] of order.entries()) await query('UPDATE pages_index SET updated_at = $2 WHERE id = $1', [ids[rel], new Date(Date.UTC(2026, 0, 1 + i)).toISOString()]);
  });

  afterAll(async () => {
    await deleteTestSpace(slug);
    await teardownSchema();
  });

  const call = async (name: string, args: Record<string, unknown>) => {
    const actor: McpActor = { user: owner, scopes: ['read'], tokenId: 'search-v2' };
    const server = buildFolioMcpServer(actor);
    const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
    const client = new Client({ name: 'test', version: '1.0.0' });
    await Promise.all([client.connect(clientTransport), server.connect(serverTransport)]);
    try {
      return { result: await client.callTool({ name, arguments: args }), tools: (await client.listTools()).tools };
    } finally {
      await client.close();
    }
  };

  const agent = (q: string, window: { limit?: number; offset?: number } = {}) =>
    searchPages(q, { userId: owner.id, space: slug, relax: true, ...window });

  it('answers a question with the rare word first, counting each word once', async () => {
    const question = 'Where is the cluster strategy?';
    expect(await search(question)).toEqual([]);
    const hits = await agent(question);
    expect(hits[0]).toMatchObject({ path: 'docs/alpha.md', relaxed: true });
    expect(hits).toHaveLength(5);
    expect(await agent(question + ' cluster CLUSTER')).toEqual(hits);
  });

  it('finds a word form and a typo in the body alone', async () => {
    for (const q of ['updates', 'stratgey']) {
      const hits = await agent(q);
      expect(hits.map((h) => h.path), q).toEqual(['docs/alpha.md']);
      expect(hits[0].relaxed).toBe(true);
    }
  });

  it('relaxes only ordinary words, keeping every explicit condition', async () => {
    const q = 'cluster missingword';
    for (const filter of ['"rolling update"', '-stones -another -plain -labels', 'tag:project/alpha', 'status:draft', 'prop:rating=5']) {
      expect((await agent(q + ' ' + filter)).map((h) => h.path), filter).toEqual(['docs/alpha.md']);
    }
    expect(await agent(q + ' kind:board')).toEqual([]);
    expect(await agent(q + ' in:docs/ -"rolling update" -stones')).toMatchObject([{ path: 'docs/beta.md' }]);
    expect(await agent('tag:project/alpha')).toEqual(await searchPages('tag:project/alpha', { userId: owner.id, space: slug }));
    expect(await agent('"rolling cluster"')).toEqual([]);
  });

  it('pages one sequence of strict then distinct relaxed hits, even across the boundary', async () => {
    for (const q of ['cluster missingword', 'cluster strategy', 'cluster rolling']) {
      const strict = await search(q);
      const all = await agent(q);
      expect(all.map((h) => h.path).slice(0, strict.length)).toEqual(strict);
      expect(all).toHaveLength(5);
      expect(new Set(all.map((h) => h.id)).size).toBe(5);
      expect(all.map((h) => h.relaxed)).toEqual(all.map((_, i) => i < strict.length ? undefined : true));
      for (const limit of [1, 2, 3]) {
        for (let offset = 0; offset <= all.length + 1; offset++) {
          expect(await agent(q, { limit, offset }), `${q} ${limit}/${offset}`).toEqual(all.slice(offset, offset + limit));
        }
      }
    }
  });

  it('marks a mixed MCP result only when the returned window contains a relaxed hit', async () => {
    const query = 'rolling update';
    const first = (await call('search_pages', { query, space: slug, limit: 1 })).result;
    const mixed = (await call('search_pages', { query, space: slug, limit: 2 })).result;
    const hits = JSON.parse((mixed.content as { text: string }[])[0].text);
    expect(hits).toMatchObject([{ path: 'docs/alpha.md' }, { path: 'docs/sub/delta.md', relaxed: true }]);
    expect(hits[0].relaxed).toBeUndefined();
    expect(first.structuredContent).toEqual({ hits: [{ ...hits[0], hasMore: true }], hasMore: true });
    expect(mixed.structuredContent).toEqual({ hits, relaxed: true });
    const chat = (await call('search', { query })).result;
    expect(chat.structuredContent).toEqual({ results: hits.map((h: SearchHit) => ({ id: h.id, title: h.title, url: expect.any(String) })) });
  });

  it('drops empty full-text operands without losing usable words', async () => {
    expect(await agent('zzq ²')).toEqual([]);
    expect(await agent('zzq ² strategy')).toMatchObject([{ path: 'docs/alpha.md' }]);
  });

  it('bounds hostile agent input and treats syntax as data', async () => {
    expect(await agent('cluster missingword in:%_\\/')).toEqual([]);
    expect(await agent('cluster missingword tag:%_\\')).toEqual([]);
    expect(await agent("cluster &!('missing:*|foo') <> \\%_ prop:rating=5")).toMatchObject([{ path: 'docs/alpha.md' }]);
    for (const q of ['x'.repeat(100000), 'x\0y', 'a-'.repeat(450), 'prop:x=0 '.repeat(1000)]) {
      expect(await agent(q)).toEqual([]);
    }
  });

  it('searches an oversized agent query strictly instead of answering nothing', async () => {
    // More than 96 lexemes, and more than the parser's length: the strict answer, as before.
    for (const q of ['cluster '.repeat(100), 'cluster ' + 'x'.repeat(2000), 'rolling update ' + '-zzz '.repeat(100)]) {
      const strict = await search(q);
      expect((await agent(q)).map((h) => h.path), q.slice(0, 20)).toEqual(strict);
    }
    expect((await search('cluster '.repeat(100))).length).toBeGreaterThan(0);
  });

  it('plain words are ANDed exactly as before; "or" is just a word', async () => {
    expect(await search('rolling cluster')).toEqual(expect.arrayContaining(['docs/alpha.md', 'docs/sub/delta.md']));
    expect(await search('rolling update')).toEqual(['docs/alpha.md']);
    expect(await search('rolling or update')).toEqual([]);
  });

  it('"a phrase" matches the words in order, adjacent', async () => {
    expect(await search('"rolling update"')).toEqual(['docs/alpha.md']);
    expect(await search('"update rolling"')).toEqual([]);
    expect(await search('"rolling stones" cluster')).toEqual(['docs/sub/delta.md']);
  });

  it('-word and -"phrase" exclude pages that contain them', async () => {
    const all = await search('cluster in:docs/');
    expect(all).toEqual(expect.arrayContaining(['docs/alpha.md', 'docs/beta.md', 'docs/sub/delta.md']));
    expect(await search('cluster in:docs/ -rolling')).toEqual(['docs/beta.md']);
    expect(await search('cluster in:docs/ -"rolling stones"')).toEqual(expect.arrayContaining(['docs/alpha.md', 'docs/beta.md']));
    expect(await search('cluster in:docs/ -"rolling stones"')).not.toContain('docs/sub/delta.md');
    // Exclusion alone lists everything else (here only the space's own root page does not mention the word).
    expect(await search('-cluster')).toEqual(['index.md']);
    expect(await search('in:docs/ -rolling')).toEqual(['docs/beta.md']);
  });

  it('tag: matches the tag and its children, not a longer name; tags AND; front matter tags count, labels: is a synonym', async () => {
    expect((await search('tag:project')).sort()).toEqual(['docs/alpha.md', 'docs/beta.md', 'docs/sub/delta.md']);
    expect(await search('tag:project/alpha')).toEqual(['docs/alpha.md']);
    expect(await search('tag:proj')).toEqual([]);
    expect((await search('tag:projection'))).toEqual(['docs/beta.md']);
    expect(await search('tag:Team/Core')).toEqual(['docs/alpha.md']);
    expect(await search('tag:#project tag:team')).toEqual(['docs/alpha.md']);
    expect(await search('tag:project tag:inbox')).toEqual([]);
    expect(await search('tag:legacy')).toEqual(['notes/epsilon.md']);
    // Words and tag together.
    expect(await search('cluster tag:project')).toEqual(expect.arrayContaining(['docs/beta.md', 'docs/sub/delta.md']));
    expect(await search('rolling tag:project/alpha')).toEqual(['docs/alpha.md']);
  });

  it('kind: and status: filter by equality lists; a page without a status is published', async () => {
    const board = await storage.createPage({ space: slug, parentPath: '', title: 'Sketch board', kind: 'board' });
    try {
      const boards = await searchPages('kind:board', { userId: owner.id, space: slug });
      expect(boards.map((h) => h.id)).toEqual([board.id]);
      expect(boards[0].kind).toBe('board');
      expect(await search('kind:doc,board in:notes/')).toEqual(expect.arrayContaining(['notes/gamma.md', 'notes/epsilon.md']));
      expect(await search('kind:table')).toEqual([]);
    } finally {
      await storage.deletePage(board.id, owner.id, allowDelete);
    }
    expect(await search('status:draft')).toEqual(['docs/alpha.md']);
    expect(await search('status:archived cluster')).toEqual(['docs/beta.md']);
    expect(await search('status:draft,archived')).toEqual(expect.arrayContaining(['docs/alpha.md', 'docs/beta.md']));
    const published = await search('status:published');
    expect(published).toEqual(expect.arrayContaining(['docs/sub/delta.md', 'notes/gamma.md']));
    expect(published).not.toContain('docs/alpha.md');
    expect(published).not.toContain('docs/beta.md');
  });

  it('in: is a folder prefix (a similarly named folder does not match)', async () => {
    expect((await search('in:docs/')).sort()).toEqual(['docs/alpha.md', 'docs/beta.md', 'docs/sub/delta.md']);
    expect(await search('in:docs/sub')).toEqual(['docs/sub/delta.md']);
    expect(await search('in:doc')).toEqual([]);
    expect((await search('in:notes/ in:docs/sub/')).sort()).toEqual(['docs/sub/delta.md', 'notes/epsilon.md', 'notes/gamma.md']);
    expect(await search('cluster in:notes')).toEqual(expect.arrayContaining(['notes/gamma.md', 'notes/epsilon.md']));
  });

  it('prop: matches front matter — text (any case), a number (5 = 5.0), a boolean, a list element, a date — and prop:key tests that the key exists', async () => {
    expect(await search('prop:owner=Ada')).toEqual(['docs/alpha.md']);
    expect(await search('prop:owner=ada')).toEqual(['docs/alpha.md']);
    expect(await search('prop:owner=Ad')).toEqual([]);
    expect(await search('prop:rating=5')).toEqual(['docs/alpha.md']);
    expect(await search('prop:rating=5.0')).toEqual(['docs/alpha.md']);
    expect(await search('prop:rating=3')).toEqual(['docs/beta.md']);
    expect(await search('prop:done=true')).toEqual(['docs/alpha.md']);
    expect(await search('prop:reviewers=bob')).toEqual(['docs/alpha.md']);
    expect(await search('prop:reviewers=Dan')).toEqual([]);
    expect(await search('prop:date=2026-10-14')).toEqual(['docs/alpha.md']);
    expect(await search('prop:date=2026-10-15')).toEqual([]);
    expect((await search('prop:owner')).sort()).toEqual(['docs/alpha.md', 'docs/beta.md']);
    expect(await search('prop:nothing')).toEqual([]);
    expect(await search('prop:owner=Ada rolling')).toEqual(['docs/alpha.md']);
    expect(await search('prop:owner=Ada tag:inbox')).toEqual([]);
  });

  it('a query of operators alone lists the matching pages, most recently changed first', async () => {
    expect(await search('in:docs/')).toEqual(['docs/sub/delta.md', 'docs/beta.md', 'docs/alpha.md']);
    expect(await search('in:notes/')).toEqual(['notes/epsilon.md', 'notes/gamma.md']);
    const hits = await searchPages('in:notes/', { userId: owner.id, space: slug });
    expect(hits[0].snippet).toContain('Epsilon');
  });

  it('hits carry the page kind and its normalized tags (front matter tags and labels included)', async () => {
    const hits = await searchPages('tag:project/alpha', { userId: owner.id, space: slug });
    expect(hits).toHaveLength(1);
    expect(hits[0].kind).toBe('doc');
    expect(hits[0].tags).toEqual(['project/alpha', 'team/core']);
    const epsilon = (await searchPages('epsilon', { userId: owner.id, space: slug }))[0];
    expect(epsilon.tags).toEqual(['legacy']);
    const plain = (await searchPages('gamma', { userId: owner.id, space: slug }))[0];
    expect(plain.tags).toEqual(['inbox']);
  });

  it('limit and offset page the results; the cap is 100', async () => {
    const all = await search('in:docs/ in:notes/');
    expect(all).toHaveLength(5);
    expect(await search('in:docs/ in:notes/', { limit: 2 })).toEqual(all.slice(0, 2));
    expect(await search('in:docs/ in:notes/', { limit: 2, offset: 2 })).toEqual(all.slice(2, 4));
    expect(await search('in:docs/ in:notes/', { limit: 2, offset: 4 })).toEqual(all.slice(4));
    expect(await search('in:docs/ in:notes/', { limit: 0 })).toHaveLength(1); // clamped to 1
    expect(clampSearchLimit('500')).toBe(100);
    expect(clampSearchLimit(undefined)).toBe(50);
    expect(clampSearchLimit('abc')).toBe(50);
    expect(clampSearchOffset('-3')).toBe(0);
  });

  it('the ACL still applies to every operator: a restricted page and a non-member are never returned', async () => {
    const secretId = ids['notes/gamma.md'];
    await pageAccess.setAccess(owner, (await storage.getEntry(secretId))!, 'restricted', []);
    try {
      const member = await authStore.createUser({ email: `s2-member-${Date.now()}@search-test.local`, name: 'Member', passwordHash: 'x', isAdmin: false });
      await authStore.setMembership(slug, member.id, 'editor');
      for (const q of ['gamma', 'tag:inbox', 'in:notes/', 'status:published in:notes/', 'kind:doc cluster', 'cluster -rolling', 'prop:owner']) {
        const forMember = await search(q, { userId: member.id });
        expect(forMember, q).not.toContain('notes/gamma.md');
        expect(await search(q, { userId: outsider.id }), q).toEqual([]);
      }
      expect(await search('tag:inbox')).toEqual(['notes/gamma.md']); // the owner still sees it
    } finally {
      await pageAccess.setAccess(owner, (await storage.getEntry(secretId))!, 'space', []);
    }
  });

  it('GET /api/search reads the same grammar and pages with limit and offset; the MCP tools read it too and say so', async () => {
    const app = Fastify();
    app.decorateRequest('authUser', null);
    app.setErrorHandler((err, _request, reply) => {
      if (err instanceof HttpError) return reply.status(err.status).send({ error: err.message });
      return reply.status(500).send({ error: err instanceof Error ? err.message : 'internal error' });
    });
    await app.register(fastifyCookieModule.default);
    await app.register(async (scope) => {
      scope.addHook('onRequest', session.requireSession);
      registerRoutes(scope);
    });
    await app.ready();
    try {
      const auth = { cookie: `${session.SESSION_COOKIE_NAME}=${(await authStore.createSession(owner.id)).token}` };
      const get = async (q: string, extra = ''): Promise<SearchHit[]> =>
        (await app.inject({ method: 'GET', url: `/api/search?q=${encodeURIComponent(q)}&space=${slug}${extra}`, headers: auth })).json<{ hits: SearchHit[] }>().hits;
      expect((await get('tag:project/alpha')).map((h) => [h.path, h.kind, h.tags])).toEqual([['docs/alpha.md', 'doc', ['project/alpha', 'team/core']]]);
      expect((await get('"rolling update" -stones')).map((h) => h.path)).toEqual(['docs/alpha.md']);
      const all = (await get('in:docs/ in:notes/')).map((h) => h.path);
      expect(all).toHaveLength(5);
      expect((await get('in:docs/ in:notes/', '&limit=2&offset=1')).map((h) => h.path)).toEqual(all.slice(1, 3));
      expect(await get('in:docs/ in:notes/', '&limit=2&offset=99')).toEqual([]);
      expect((await get('in:docs/ in:notes/', '&limit=1000&offset=-5')).map((h) => h.path)).toEqual(all); // clamped
      expect((await app.inject({ method: 'GET', url: `/api/search?q=tag%3Aproject&space=${slug}`, headers: { cookie: 'x=y' } })).statusCode).toBe(401);

      const question = 'Where is the cluster strategy?';
      expect(await get(question)).toEqual([]);
      const answer = (await call('search_pages', { query: question, space: slug, limit: 0 })).result;
      const text = JSON.parse((answer.content as { text: string }[])[0].text);
      expect(text).toMatchObject([{ path: 'docs/alpha.md', relaxed: true }]);
      expect(answer.structuredContent).toEqual({ hits: text, relaxed: true, hasMore: true });
      const chat = (await call('search', { query: question })).result;
      const results = (chat.structuredContent as { results: SearchHit[] }).results;
      expect(results[0]).toEqual({ id: ids['docs/alpha.md'], title: 'Alpha plan', url: expect.any(String) });
      expect(chat.structuredContent).toEqual({ results });
      const viaPages = await call('search_pages', { query: 'tag:project -rolling prop:owner=Grace', space: slug });
      expect((viaPages.result.structuredContent as { hits: SearchHit[] }).hits.map((h) => [h.path, h.kind, h.tags])).toEqual([['docs/beta.md', 'doc', ['project/beta', 'projection']]]);
      const viaSearch = await call('search', { query: 'tag:project -rolling prop:owner=Grace' });
      expect((viaSearch.result.structuredContent as { results: Array<{ id: string }> }).results.map((r) => r.id)).toEqual([ids['docs/beta.md']]);
      for (const name of ['search_pages', 'search']) {
        const description = viaPages.tools.find((t) => t.name === name)!.description!;
        for (const op of ['tag:', 'kind:', 'status:', 'in:', 'prop:', '-excluded', '"an exact phrase"']) expect(description, `${name} mentions ${op}`).toContain(op);
      }
    } finally {
      await app.close();
    }
  });

  it('the public reader gets the text grammar and body tags only: prop: is ignored, front matter tags are neither matched nor returned', async () => {
    await authStore.setSpaceVisibility(slug, 'public');
    try {
      expect(await searchPublicSpace('cluster missingword', slug)).toEqual([]);
      expect(await searchPublicSpace('cluster missingword tag:project/alpha', slug, { relax: true })).toMatchObject([{ path: 'docs/alpha.md', relaxed: true, tags: ['project/alpha'] }]);
      expect(await searchPublicSpace('cluster missingword tag:team', slug, { relax: true })).toEqual([]);
      const bodyTag = await searchPublicSpace('tag:project/alpha', slug);
      expect(bodyTag.map((h) => h.path)).toEqual(['docs/alpha.md']);
      expect(bodyTag[0].tags).toEqual(['project/alpha']); // `team/core` came from the front matter
      expect(await searchPublicSpace('tag:team/core', slug)).toEqual([]);
      expect(await searchPublicSpace('tag:legacy', slug)).toEqual([]);
      expect((await searchPublicSpace('"rolling update"', slug)).map((h) => h.path)).toEqual(['docs/alpha.md']);
      expect((await searchPublicSpace('cluster -rolling in:docs/', slug)).map((h) => h.path)).toEqual(['docs/beta.md']);
      // prop: names front matter, which the site does not publish: ignored, so it filters nothing.
      expect((await searchPublicSpace('rolling prop:owner=nobody', slug)).map((h) => h.path).sort()).toEqual(['docs/alpha.md', 'docs/sub/delta.md']);
      expect(await searchPublicSpace('   ', slug)).toEqual([]);
    } finally {
      await authStore.setSpaceVisibility(slug, 'private');
    }
  });

  it('ranks title and heading matches above body matches, irrespective of repetition', async () => {
    const doc = (title: string, text: string) => storage.createPage({ space: slug, parentPath: '', title, kind: 'doc' }, { docBody: `# ${title}\n\n${text}\n` });
    const body = await doc('Appendix', 'Quartz '.repeat(20));
    const heading = await doc('Materials', '## Quartz');
    const title = await doc('Quartz catalogue', 'Index');
    expect((await agent('quartz absentword')).map((h) => h.id)).toEqual([title.id, heading.id, body.id]);
  });

  it('one rare body term outranks two words shared by nearly every note', async () => {
    const rare = await storage.createPage({ space: slug, parentPath: '', title: 'Minerals', kind: 'doc' }, { docBody: '# Minerals\n\nRhodonite\n' });
    const hits = await agent('the cluster rhodonite');
    expect(hits.length).toBeGreaterThan(1);
    expect(hits[0].id).toBe(rare.id);
  });

  it('a restricted page changes neither the hits nor the frequency ranking for a viewer', async () => {
    const viewer = await authStore.createUser({ email: 'reader@example.com', name: 'Reader', passwordHash: 'x', isAdmin: false });
    await authStore.setMembership(slug, viewer.id, 'viewer');
    const find = () => searchPages('strategy deploys', { userId: viewer.id, space: slug, relax: true, sections: true, lookAhead: true, limit: 2 });
    const before = await find();
    expect(before).toHaveLength(2);
    expect(before.every((hit) => hit.sections?.length === 1)).toBe(true);
    // Both words occur once. Counting a hidden copy of the winner would put the runner-up first.
    const word = before[0].path === 'docs/alpha.md' ? 'strategy' : 'deploys';
    const hidden = await storage.createPage({ space: slug, parentPath: '', title: 'Private', kind: 'doc' }, { docBody: `# Private\n\n## ${word}\n` });
    await pageAccess.setAccess(owner, await storage.requireEntry(hidden.id), 'restricted', []);
    expect(await find()).toEqual(before);
    await storage.writeDocBody(hidden.id, '# Private\n\n## Strategy deploys\n');
    const ownerHits = await agent('strategy deploys');
    expect(ownerHits[0].id).toBe(hidden.id);
    expect(ownerHits.slice(1).map((hit) => hit.relaxed)).toEqual([true, true]);
    expect(await find()).toEqual(before);
  });

  it('search_pages points to the best three sections using the exact metadata anchors and body lines', async () => {
    const docBody = '# Handbook\n\n## Setup\n\nNotes\n\n## Setup\n\nCertificates for routers\n\n## Certificates\n\n## Details\n\nCertificates\n\n## Appendix\n\nCertificates\n';
    const page = await storage.createPage({ space: slug, parentPath: '', title: 'Handbook', kind: 'doc' }, { docBody });
    const metadata = (await call('get_page_metadata', { id: page.id })).result.structuredContent as { headings: Array<{ text: string; slug: string; line: number }> };
    const headings = metadata.headings.map(({ text, slug, line }) => ({ text, slug, line }));
    expect(headings[2]).toEqual({ text: 'Setup', slug: 'setup-2', line: 7 });
    for (const query of ['certificates', 'certifciates missingword']) {
      const result = (await call('search_pages', { query, space: slug, limit: 1 })).result;
      const hit = (result.structuredContent as { hits: SearchHit[] }).hits[0];
      expect(hit.sections).toEqual([headings[3], headings[2], headings[4]]);
      expect(JSON.parse((result.content as { text: string }[])[0].text)).toEqual([hit]);
    }
    expect((await searchPages('certificates', { userId: owner.id, space: slug }))[0].sections).toBeUndefined();
  });

  it('ranks a rare section term above common terms and breaks ties by heading depth', async () => {
    const docBody = '# Directory\n\nEndpoint\n\n## Services\n\n' + 'Service port. '.repeat(60) + '\n\n## Notes\n\nService port\n\n## Reference\n\nService port\n\n### Listener\n\n8610 endpoint\n';
    const page = await storage.createPage({ space: slug, parentPath: '', title: 'Directory', kind: 'doc' }, { docBody });
    for (const q of ['service port 8610', 'which service uses port 8610', 'endpoint']) {
      const hits = await searchPages(q, { userId: owner.id, space: slug, relax: true, sections: true });
      expect(hits[0].id).toBe(page.id);
      expect(hits[0].sections?.[0], q).toEqual({ text: 'Listener', slug: 'listener', line: 17 });
      expect(hits[0].snippet, q).toContain('8610 endpoint');
      expect(hits[0].snippet, q).not.toContain('Service port');
    }
  });

  it('uses visible page frequencies when two terms each occur in just one passage', async () => {
    const docBody = '# Directory notes\n\n## Overview\n\nCluster\n\n## Connection\n\n7391\n';
    const page = await storage.createPage({ space: slug, parentPath: '', title: 'Directory notes', kind: 'doc' }, { docBody });
    const hits = await searchPages('cluster 7391 missingword', { userId: owner.id, space: slug, relax: true, sections: true });
    expect(hits[0].id).toBe(page.id);
    expect(hits[0].sections?.map((s) => s.slug)).toEqual(['connection', 'overview']);
  });

  it('keeps strict results alone for single words, explicit queries and three or more hits', async () => {
    // A third strict 'rolling cluster' hit and a near match for the single word 'update'.
    await storage.createPage({ space: slug, parentPath: '', title: 'Release notes', kind: 'doc' }, { docBody: '# Release notes\n\nRolling cluster updates.\n' });
    expect(await search('rolling cluster')).toHaveLength(3);
    for (const q of ['update', 'update UPDATE?', 'rolling cluster tag:project', 'rolling cluster -stones', 'rolling update "cluster"', 'rolling cluster']) {
      const strict = await search(q);
      expect(strict.length, q).toBeGreaterThan(0);
      expect((await agent(q)).map((h) => h.path), q).toEqual(strict);
      expect(await agent(q, { offset: strict.length }), q).toEqual([]);
    }
  });

  it('skips spelling expansion when all the candidate vocabularies together exceed the budget', async () => {
    const doc = await storage.createPage({ space: slug, parentPath: '', title: 'Dictionary', kind: 'doc' }, { docBody: '# Dictionary\n\nStrategy\n' });
    // Twenty individually small vocabularies would need 40,000 lexeme checks for this typo.
    await query(`INSERT INTO pages_index (id, space_slug, path, kind, title, tsv)
      SELECT 'vocab-' || i, $1, 'vocab/' || i || '.md', 'doc', 'Vocabulary', v.tsv
        FROM generate_series(1,20) i CROSS JOIN (
          SELECT to_tsvector('simple', 'strategy ' || string_agg('str' || n, ' ')) AS tsv FROM generate_series(1,1999) n
        ) v`, [slug]);
    expect(await agent('stratgey')).toEqual([]);
    expect((await agent('strategy absentword')).some((h) => h.id === doc.id)).toBe(true);
  });

  it('prefers a focused body match to the same words in a large vocabulary', async () => {
    const make = (title: string, extra: string) => storage.createPage({ space: slug, parentPath: '', title, kind: 'doc' }, { docBody: `# ${title}\n\nGlacier map. ${extra}\n` });
    const long = await make('Atlas', Array.from({ length: 300 }, (_, i) => `entry${i}`).join(' '));
    const short = await make('Summary', '');
    expect((await agent('glacier map absentword')).map((h) => h.id)).toEqual([short.id, long.id]);
  });

  it('finds an identifier far down a long page', async () => {
    const docBody = `# Record\n\n${'Plain filler sentence.\n\n'.repeat(1_500)}Read /srv/ledger-sync-key first.\n`;
    const page = await storage.createPage({ space: slug, parentPath: '', title: 'Record', kind: 'doc' }, { docBody });
    expect(await agent('ledger-sync-key')).toMatchObject([{ id: page.id }]);
  });

  it('finds an identifier buried in a path only on a visible literal miss', async () => {
    const docBody = '# Settings\n\n## Files\n\nRead /etc/acme/edge-api-key and /opt/acme/agent_mode.cfg or /data/a-b and /data/otherXmode.\n';
    const page = await storage.createPage({ space: slug, parentPath: '', title: 'Settings', kind: 'doc' }, { docBody });
    for (const q of ['edge-api-key', 'agent_mode', 'mode.cfg', 'acme/agent', '/etc/', '/acme']) {
      expect(await search(q)).toEqual([]);
      const hits = await searchPages(q, { userId: owner.id, space: slug, relax: true, sections: true });
      expect(hits, q).toMatchObject([{ id: page.id, relaxed: true, sections: [{ slug: 'files' }] }]);
      expect(hits[0].snippet).toContain(q);
    }
    expect(await agent('a-b')).toEqual([]);
    expect(await agent('edge-api-key -files')).toEqual([]);
    expect(await agent('edge-api-key in:docs/')).toEqual([]);
    expect(await agent('"edge-api-key"')).toEqual([]);
    expect(await agent('other_mode')).toEqual([]);
    const exact = await storage.createPage({ space: slug, parentPath: '', title: 'Record', kind: 'doc' }, { docBody: '# Record\n\nedge-api-key\n' });
    expect(await agent('edge-api-key missingword')).toMatchObject([{ id: exact.id }]);
    await pageAccess.setAccess(owner, await storage.requireEntry(exact.id), 'restricted', []);
    await authStore.setSpaceVisibility(slug, 'public');
    try {
      expect(await searchPublicSpace('edge-api-key', slug, { relax: true })).toMatchObject([{ id: page.id }]);
      expect(await searchPublicSpace('edge-api-key', slug)).toEqual([]);
      await pageAccess.setAccess(owner, await storage.requireEntry(page.id), 'restricted', []);
      expect(await searchPublicSpace('edge-api-key', slug, { relax: true })).toEqual([]);
    } finally {
      await authStore.setSpaceVisibility(slug, 'private');
    }
  });

  it('finds the right section under a comment of several lines', async () => {
    const docBody = '# Comments\n\n%%\n## Hidden\n\n2\n3\n4\n5\n6\n%%\n\n## Alpha\n\nnothing\n\n## Beta\n\nZebrafish.\n\n## Gamma\n\nnothing\n';
    const page = await storage.createPage({ space: slug, parentPath: '', title: 'Comments', kind: 'doc' }, { docBody });
    const [hit] = await searchPages('zebrafish', { userId: owner.id, space: slug, relax: true, sections: true });
    expect(hit.id).toBe(page.id);
    expect(hit.sections).toEqual([{ text: 'Beta', slug: 'beta', line: docBody.split('\n').indexOf('## Beta') + 1 }]);
    expect(hit.snippet).toContain('Zebrafish');
    expect(hit.snippet).not.toContain('nothing');
  });

  it('over the shortlist, hidden pages still take no place and every window of the answer is consistent', async () => {
    // Far more matching pages than are scored in full, all better than the one asked for unless the title counts.
    await query(`INSERT INTO pages_index (id, space_slug, path, kind, title, tsv)
      SELECT 'many-' || i, $1, 'many/' || i || '.md', 'doc', 'Filler', to_tsvector('simple', 'quokka habitat ' || (SELECT string_agg('pad' || n, ' ') FROM generate_series(1,40) n))
        FROM generate_series(1,420) i`, [slug]);
    const named = await storage.createPage({ space: slug, parentPath: '', title: 'Quokka notes', kind: 'doc' }, { docBody: '# Quokka notes\n\nQuokka habitat survey.\n' });
    const ask = (limit: number, offset = 0) => searchPages('quokka habitat missingword', { userId: owner.id, space: slug, relax: true, limit, offset });
    const first = await ask(100);
    expect(first[0].id).toBe(named.id);
    expect(await ask(10, 90)).toEqual(first.slice(90, 100));
    expect(await ask(100, 350)).toHaveLength(71);
    const viewer = await authStore.createUser({ email: 'shortlist@example.com', name: 'Shortlist', passwordHash: 'x', isAdmin: false });
    await authStore.setMembership(slug, viewer.id, 'viewer');
    await pageAccess.setAccess(owner, await storage.requireEntry(named.id), 'restricted', []);
    const seen = await searchPages('quokka habitat missingword', { userId: viewer.id, space: slug, relax: true, limit: 100 });
    expect(seen).toHaveLength(100);
    expect(seen.map((hit) => hit.id)).not.toContain(named.id);
  });

  it('answers a relaxed query that runs too long with nothing, and still reports other errors', async () => {
    expect(await withinRelaxedBudget('SELECT pg_sleep(2)', [], 30)).toEqual([]);
    expect(await withinRelaxedBudget<{ one: number }>('SELECT 1 AS one', [])).toEqual([{ one: 1 }]);
    await expect(withinRelaxedBudget('SELECT 1 / 0', [])).rejects.toThrow('division');
    // The setting was the transaction's alone.
    expect((await query<{ statement_timeout: string }>('SHOW statement_timeout'))[0].statement_timeout).not.toBe('30ms');
  });

  it('limits search_pages to ten by default and flags a further hit in both MCP forms', async () => {
    await query(`INSERT INTO pages_index (id, space_slug, path, kind, title, tsv)
      SELECT 'guide-' || i, $1, 'guides/' || i || '.md', 'doc', 'Guide', to_tsvector('simple', 'checklist')
        FROM generate_series(1,101) i`, [slug]);
    const args = { query: 'checklist', space: slug };
    for (const limit of [undefined, 20, 200]) {
      const result = (await call('search_pages', { ...args, limit })).result;
      const hits = JSON.parse((result.content as { text: string }[])[0].text) as SearchHit[];
      expect(hits).toHaveLength(Math.min(limit ?? 10, 100));
      expect(hits.filter((hit) => hit.hasMore)).toEqual([hits.at(-1)]);
      expect(result.structuredContent).toEqual({ hits, hasMore: true });
    }
    const chat = (await call('search', { query: args.query })).result;
    expect((chat.structuredContent as { results: unknown[] }).results).toHaveLength(50);
    expect(await search(args.query)).toHaveLength(50);
  });
});
