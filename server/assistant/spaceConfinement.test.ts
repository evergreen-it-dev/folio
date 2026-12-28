/**
 * A run routed through a SPACE-level OpenAI-compatible connection is confined to that space (tools.ts
 * `confineSpace` -> McpActor.confineSpace in mcp.ts): the connection's address was chosen by the space's admin, so the
 * model behind it must not reach the member's other spaces, neither to read nor to write. Real PostgreSQL, real
 * storage, real MCP server over the in-memory transport.
 */
import { randomUUID } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { User } from '../../shared/contracts.js';

const { setUpTestSchema, deleteTestSpace } = await import('../db/testSchema.js');
const authStore = await import('../auth/store.js');
const storage = await import('../storage.js');
const { buildAssistantTools } = await import('./tools.js');
const { confinementOf } = await import('./runtime/confinement.js');

type Tools = Awaited<ReturnType<typeof buildAssistantTools>>;

describe('a run confined to one space (space-level OpenAI-compatible connection)', () => {
  let teardownSchema: () => Promise<void>;
  const stamp = Date.now();
  const createdSpaces: string[] = [];
  const open: Tools[] = [];
  let member: User; // editor in both spaces
  let slugIn: string;
  let slugOut: string;
  const ids = { inside: '', outside: '', outsideTable: '' };
  const markerIn = `insidemarker${stamp}`;
  const markerOut = `outsidemarker${stamp}`;

  async function confined(mode: 'ask' | 'agent', confineSpace: string | null): Promise<Tools> {
    const handle = await buildAssistantTools(member, mode, { runId: randomUUID(), conversationId: 'c', space: slugIn, pageId: null, confineSpace });
    open.push(handle);
    return handle;
  }

  async function call(handle: Tools, name: string, args: Record<string, unknown> = {}): Promise<{ text: string; isError: boolean }> {
    const tool = handle.tools[name];
    if (!tool) throw new Error(`tool ${name} is not offered`);
    const result = (await tool.execute(args as never, {} as never)) as unknown;
    if (typeof result === 'string') return { text: result, isError: false };
    const r = result as { content?: Array<{ text?: string }>; isError?: boolean };
    return { text: (r.content ?? []).map((c) => c.text ?? '').join('\n'), isError: !!r.isError };
  }

  beforeAll(async () => {
    teardownSchema = await setUpTestSchema();
    member = await authStore.createUser({ email: `confine-${stamp}@test.local`, name: 'Confined Member', passwordHash: 'x', isAdmin: false });
    const inside = await storage.createSpace(`Confine In ${stamp}`, member.id);
    const outside = await storage.createSpace(`Confine Out ${stamp}`, member.id);
    [slugIn, slugOut] = [inside.slug, outside.slug];
    createdSpaces.push(slugIn, slugOut);
    await authStore.setMembership(slugIn, member.id, 'editor');
    await authStore.setMembership(slugOut, member.id, 'editor');
    const doc = async (space: string, title: string, body: string) => (await storage.createPage({ space, parentPath: '', title, kind: 'doc' }, { docBody: `# ${title}\n\n${body}\n` })).id;
    ids.inside = await doc(slugIn, `Inside notes ${stamp}`, `Notes of the confined space. ${markerIn}`);
    ids.outside = await doc(slugOut, `Outside notes ${stamp}`, `Notes of the other space. ${markerOut}`);
    ids.outsideTable = (await storage.createPage({ space: slugOut, parentPath: '', title: `Outside table ${stamp}`, kind: 'table', columns: [{ id: 'who', name: 'Who', type: 'text' }] })).id;
  });

  afterAll(async () => {
    await Promise.all(open.map((h) => h.close()));
    for (const slug of createdSpaces) await deleteTestSpace(slug).catch(() => {});
    await teardownSchema();
  });

  it('sanity: the same member, unconfined, reads both spaces', async () => {
    const t = await confined('agent', null);
    expect((await call(t, 'read_page', { id: ids.outside })).text).toContain(markerOut);
    expect((await call(t, 'read_page', { id: ids.inside })).text).toContain(markerIn);
    expect((await call(t, 'list_spaces')).text).toContain(slugOut);
  });

  it('reads a page of its own space and is refused a page of another space the member can open', async () => {
    const t = await confined('agent', slugIn);
    expect((await call(t, 'read_page', { id: ids.inside })).text).toContain(markerIn);
    const refused = await call(t, 'read_page', { id: ids.outside });
    expect(refused.isError).toBe(true);
    expect(refused.text).not.toContain(markerOut);
  });

  it('every read path stops at the space border: lists, searches, links, graph, tags, tables, fetch', async () => {
    const t = await confined('ask', slugIn);
    const spaces = (await call(t, 'list_spaces')).text;
    expect(spaces).toContain(slugIn);
    expect(spaces).not.toContain(slugOut);
    for (const query of [markerOut, 'Outside']) {
      const hits = (await call(t, 'search_pages', { query })).text;
      expect(hits).not.toContain(ids.outside);
    }
    expect((await call(t, 'search_pages', { query: markerIn })).text).toContain(ids.inside);
    // Aimed at the other space explicitly: still its own space (or a refusal), never the other one.
    expect((await call(t, 'search_pages', { query: markerOut, space: slugOut })).text).not.toContain(ids.outside);
    expect((await call(t, 'list_tree', { space: slugOut })).isError).toBe(true);
    expect((await call(t, 'list_templates', { space: slugOut })).isError).toBe(true);
    expect((await call(t, 'list_tags', { space: slugOut })).isError).toBe(true);
    expect((await call(t, 'list_orphans', { space: slugOut })).isError).toBe(true);
    expect((await call(t, 'list_unresolved_links', { space: slugOut })).isError).toBe(true);
    expect((await call(t, 'get_graph', { space: slugOut })).isError).toBe(true);
    expect((await call(t, 'get_backlinks', { id: ids.outside })).isError).toBe(true);
    expect((await call(t, 'get_page_metadata', { id: ids.outside })).isError).toBe(true);
    expect((await call(t, 'page_history', { id: ids.outside })).isError).toBe(true);
    expect((await call(t, 'folio_table_schema', { id: ids.outsideTable })).isError).toBe(true);
    expect((await call(t, 'folio_table_list', {})).text).not.toContain(ids.outsideTable);
    // The space argument is overridden by the confinement: it lists its own space, never the other one.
    expect((await call(t, 'folio_table_list', { space: slugOut })).text).not.toContain(ids.outsideTable);
    const resolved = await call(t, 'resolve_folio_url', { url: `/s/${slugOut}/p/${ids.outside}` });
    expect(resolved.isError).toBe(true);
    expect((await call(t, 'resolve_folio_url', { url: `/s/${slugOut}` })).isError).toBe(true);
    expect((await call(t, 'resolve_folio_url', { url: `/s/${slugIn}/p/${ids.inside}` })).isError).toBe(false);
  });

  it('writes are confined too: nothing is created, changed or moved in another space', async () => {
    const t = await confined('agent', slugIn);
    const created = await call(t, 'create_page', { space: slugOut, parentPath: '', title: 'Planted', body: 'x' });
    expect(created.isError).toBe(true);
    const updated = await call(t, 'update_page', { id: ids.outside, body: 'overwritten' });
    expect(updated.isError).toBe(true);
    expect((await call(t, 'move_page', { id: ids.outside, parentPath: '' })).isError).toBe(true);
    expect((await call(t, 'rename_tag', { space: slugOut, from: 'a', to: 'b' })).isError).toBe(true);
    expect((await call(t, 'folio_table_insert', { id: ids.outsideTable, rows: [{ values: { who: 'x' } }] })).isError).toBe(true);
    expect((await storage.requireEntry(ids.outside)).body ?? '').not.toContain('overwritten');
    // Inside its own space a write still works in Agent mode.
    const ok = await call(t, 'create_page', { space: slugIn, parentPath: '', title: `Written inside ${stamp}`, body: 'hello' });
    expect(ok.isError).toBe(false);
  });

  it('confinementOf: only a space-level openai route is confined', () => {
    const base = { space: 'team', publicSpace: null };
    const route = (provider: 'openai' | 'anthropic', scope?: 'user' | 'space' | 'instance' | 'environment') =>
      ({ provider, modelId: 'm', secret: 's', source: 'space' as const, keyName: null, ...(scope ? { scope } : {}) });
    expect(confinementOf({ ...base, route: route('openai', 'space') })).toBe('team');
    expect(confinementOf({ ...base, route: route('openai', 'user') })).toBeNull();
    expect(confinementOf({ ...base, route: route('openai', 'instance') })).toBeNull();
    expect(confinementOf({ ...base, route: route('openai', 'environment') })).toBeNull();
    expect(confinementOf({ ...base, route: route('anthropic') })).toBeNull();
    expect(() => confinementOf({ space: null, publicSpace: null, route: route('openai', 'space') })).toThrow();
  });
});
