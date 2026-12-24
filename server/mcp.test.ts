/**
 * Round 26 (DATA TABLES) — end-to-end smoke test for the eight new
 * folio_table_* MCP tools (spec §9), plus create_page's/update_page's
 * table-aware extensions. There is no pre-existing MCP test harness in this
 * codebase (server/mcp.ts had zero test files before this round) — this
 * establishes one using the SDK's own InMemoryTransport (a linked
 * Client<->Server pair within one process, no HTTP/stdio involved), which
 * exercises the REAL tool registration (names, zod input schemas, JSON-RPC
 * envelope) rather than calling buildFolioMcpServer's handler closures
 * directly. Everything below routes through server/tables/service.ts
 * underneath (already covered in depth by server/tables/service.test.ts) —
 * this file's job is proving the MCP WIRING (role checks, write-scope gate,
 * schema validation, tool naming) is correct, not re-testing service.ts's
 * own logic.
 */
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { setUpTestSchema, deleteTestSpace } from './db/testSchema.js';
import * as storage from './storage.js';
import * as authStore from './auth/store.js';
import * as pageAccess from './pageAccess.js';
import { readFileSync } from 'node:fs';
import { buildFolioMcpServer, FOLIO_MCP_INSTRUCTIONS, FOLIO_SERVER_VERSION, MCP_WRITE_TOOL_NAMES, type McpActor } from './mcp.js';
import type { User } from '../shared/contracts.js';

async function connectedClient(actor: McpActor): Promise<{ client: Client; close: () => Promise<void> }> {
  const server = buildFolioMcpServer(actor);
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  const client = new Client({ name: 'test-client', version: '1.0.0' });
  await Promise.all([client.connect(clientTransport), server.connect(serverTransport)]);
  return { client, close: async () => client.close() };
}

/** Every tool result in this file is `{ content: [{ type: 'text', text }] }` (textResult/errorResult in mcp.ts) — parse it back to JSON (or return the raw string for markdown-format results). */
function resultJson(result: Awaited<ReturnType<Client['callTool']>>): unknown {
  const text = (result.content as Array<{ type: string; text?: string }>)[0]?.text ?? '';
  try {
    return JSON.parse(text);
  } catch {
    return text;
  }
}
function resultText(result: Awaited<ReturnType<Client['callTool']>>): string {
  return (result.content as Array<{ type: string; text?: string }>)[0]?.text ?? '';
}

describe('server/mcp.ts — server identity', () => {
  it('reports the product version from package.json on initialize, not a hard-coded one', async () => {
    const pkg = JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8')) as { version: string };
    expect(FOLIO_SERVER_VERSION).toBe(pkg.version);

    const actor: McpActor = { user: { id: 'nobody' } as User, scopes: ['read'], tokenId: 'test-identity-token' };
    const { client, close } = await connectedClient(actor);
    try {
      expect(client.getServerVersion()).toMatchObject({ name: 'folio', version: pkg.version });
    } finally {
      await close();
    }
  });
});

describe('server/mcp.ts — tool annotations and instructions', () => {
  const actor: McpActor = { user: { id: 'nobody' } as User, scopes: ['read'], tokenId: 'test-annotations-token' };

  it('annotates all 59 tools: a title, explicit booleans, and readOnlyHint or destructiveHint', async () => {
    const { client, close } = await connectedClient(actor);
    try {
      const { tools } = await client.listTools();
      expect(tools).toHaveLength(59);
      for (const tool of tools) {
        const a = tool.annotations;
        expect(a?.title ?? tool.title, `${tool.name} title`).toBeTruthy();
        expect(typeof a?.readOnlyHint, `${tool.name} readOnlyHint`).toBe('boolean');
        expect(typeof a?.destructiveHint, `${tool.name} destructiveHint`).toBe('boolean');
        expect(a?.openWorldHint, `${tool.name} openWorldHint`).toBe(false);
        // A read-only tool can never be destructive.
        if (a?.readOnlyHint) expect(a.destructiveHint).toBe(false);
      }
      const readOnly = tools.filter((t) => t.annotations?.readOnlyHint).map((t) => t.name).sort();
      expect(readOnly).toHaveLength(25);
      expect(readOnly).toContain('search_pages');
      for (const name of ['get_page_metadata', 'list_unresolved_links', 'list_orphans', 'get_graph', 'query_base', 'list_tags', 'list_properties']) expect(readOnly).toContain(name);
      // ChatGPT deep research needs these two exact names, and they must never count as writes.
      expect(readOnly).toContain('search');
      expect(readOnly).toContain('fetch');
      // Tools that replace or delete content say so.
      const byName = new Map(tools.map((t) => [t.name, t.annotations]));
      for (const name of ['update_page', 'edit_page', 'move_page', 'rename_page', 'delete_page', 'update_board', 'folio_table_update', 'folio_table_move_row', 'folio_table_delete', 'set_page_properties', 'save_base', 'rename_tag', 'update_form', 'folio_table_update_column', 'folio_table_delete_column', 'folio_table_save_view', 'folio_table_delete_view']) expect(byName.get(name)?.destructiveHint, name).toBe(true);
      for (const name of ['create_page', 'create_space', 'resolve_comment', 'create_board', 'folio_table_insert', 'folio_table_create', 'folio_table_add_column', 'create_form', 'convert_canvas_to_board']) expect(byName.get(name)?.destructiveHint, name).toBe(false);
      // rename_tag rewrites many files, so clients should ask; it is not the same call twice (the second finds nothing)
      expect(byName.get('rename_tag')?.destructiveHint).toBe(true);
      expect(byName.get('rename_tag')?.idempotentHint).toBe(false);
    } finally {
      await close();
    }
  });

  it('catalog hygiene: every tool declares an object outputSchema and describes every input parameter', async () => {
    const { client, close } = await connectedClient(actor);
    try {
      const { tools } = await client.listTools();
      for (const tool of tools) {
        expect(tool.outputSchema?.type, `${tool.name} outputSchema`).toBe('object');
        const props = (tool.inputSchema.properties ?? {}) as Record<string, { description?: string }>;
        for (const [param, def] of Object.entries(props)) expect(def.description, `${tool.name}.${param} description`).toBeTruthy();
      }
    } finally {
      await close();
    }
  });

  it('read-only annotation matches the real behaviour: every non-read-only tool refuses a read-scoped token', async () => {
    const { client, close } = await connectedClient(actor);
    try {
      const { tools } = await client.listTools();
      const writers = tools.filter((t) => !t.annotations?.readOnlyHint);
      expect(writers.map((t) => t.name).sort()).toEqual(
        [
          'add_comment', 'board_ops', 'convert_canvas_to_board', 'create_board', 'create_form', 'create_page', 'create_page_from_template', 'create_space', 'create_template', 'delete_page', 'edit_page', 'folio_table_add_column', 'folio_table_create', 'folio_table_delete',
          'folio_table_delete_column', 'folio_table_delete_view', 'folio_table_insert', 'folio_table_move_row', 'folio_table_save_view', 'folio_table_update', 'folio_table_update_column', 'journal_day', 'move_page', 'publish_artifact', 'rename_page', 'rename_tag',
          'reply_comment', 'resolve_comment', 'save_base', 'save_page_as_template', 'set_page_properties', 'update_board', 'update_form', 'update_page',
        ],
      );
      // The public demo's write limit (demoLimits.ts) counts exactly these names: a new write tool must be added to the list.
      expect([...MCP_WRITE_TOOL_NAMES].sort()).toEqual(writers.map((t) => t.name).sort());
    } finally {
      await close();
    }
  });

  it('sends short English instructions on initialize', async () => {
    const { client, close } = await connectedClient(actor);
    try {
      expect(client.getInstructions()).toBe(FOLIO_MCP_INSTRUCTIONS);
      expect(FOLIO_MCP_INSTRUCTIONS.length).toBeLessThanOrEqual(2048);
      expect(FOLIO_MCP_INSTRUCTIONS.slice(0, 512)).toContain('Folio is a team wiki');
      expect(FOLIO_MCP_INSTRUCTIONS).toMatch(/Git/);
    } finally {
      await close();
    }
  });
});

describe('server/mcp.ts — folio_table_* tools (real fs + real PG, in-memory MCP transport)', () => {
  let teardownSchema: () => Promise<void>;
  let editorUser: User;
  let viewerUser: User;
  let spaceSlug: string;

  beforeAll(async () => {
    teardownSchema = await setUpTestSchema();
    const stamp = Date.now();
    editorUser = await authStore.createUser({ email: `mcp-editor-${stamp}@test.local`, name: 'Editor', passwordHash: 'x', isAdmin: false });
    viewerUser = await authStore.createUser({ email: `mcp-viewer-${stamp}@test.local`, name: 'Viewer', passwordHash: 'x', isAdmin: false });
    const space = await storage.createSpace(`MCP Tables ${stamp}`, null);
    spaceSlug = space.slug;
    await authStore.setMembership(spaceSlug, editorUser.id, 'editor');
    await authStore.setMembership(spaceSlug, viewerUser.id, 'viewer');
  });
  afterAll(async () => {
    await deleteTestSpace(spaceSlug);
    await teardownSchema();
  });

  const editorActor = (): McpActor => ({ user: editorUser, scopes: ['read', 'write'], tokenId: 'test-editor-token' });
  // Write-scoped token, but the underlying user only has 'viewer' ROLE in the space —
  // isolates the ROLE gate from the separate SCOPE gate (covered by its own test below).
  const viewerActor = (): McpActor => ({ user: viewerUser, scopes: ['read', 'write'], tokenId: 'test-viewer-token' });

  it('folio_table_create makes a table page with the given column schema', async () => {
    const { client, close } = await connectedClient(editorActor());
    try {
      const result = await client.callTool({
        name: 'folio_table_create',
        arguments: {
          space: spaceSlug,
          parentPath: '',
          title: 'Sprint Board',
          columns: [
            { name: 'Owner', type: 'text' },
            { name: 'Status', type: 'status', options: [{ value: 'DONE', color: 'green' }, { value: 'IN PROG', color: 'blue' }] },
          ],
        },
      });
      const meta = resultJson(result) as { id: string; kind: string; title: string };
      expect(meta.kind).toBe('table');
      expect(meta.title).toBe('Sprint Board');

      const doc = await storage.readFreshTableDoc(meta.id);
      expect(doc.columns.map((c) => c.id)).toEqual(['owner', 'status']);
    } finally {
      await close();
    }
  });

  it('create_page(kind: "table") creates a table via the generic tool too', async () => {
    const { client, close } = await connectedClient(editorActor());
    try {
      const result = await client.callTool({
        name: 'create_page',
        arguments: { space: spaceSlug, parentPath: '', title: 'Via Create Page', kind: 'table', columns: [{ name: 'Note', type: 'text' }] },
      });
      const meta = resultJson(result) as { kind: string };
      expect(meta.kind).toBe('table');
    } finally {
      await close();
    }
  });

  it('create_page writes the optional markdown into a document and ignores it for a table', async () => {
    const { client, close } = await connectedClient(editorActor());
    try {
      const doc = resultJson(
        await client.callTool({ name: 'create_page', arguments: { space: spaceSlug, parentPath: '', title: 'Ready Text', markdown: '# Ready Text\n\nBody from create_page.\n' } }),
      ) as { id: string; kind: string };
      expect(doc.kind).toBe('doc');
      expect(await storage.readFreshDocBody(doc.id)).toContain('Body from create_page.');

      const table = resultJson(
        await client.callTool({ name: 'create_page', arguments: { space: spaceSlug, parentPath: '', title: 'Table Ignores Text', kind: 'table', markdown: 'ignored text' } }),
      ) as { id: string; kind: string };
      expect(table.kind).toBe('table');
      expect(JSON.stringify(await storage.readFreshTableDoc(table.id))).not.toContain('ignored text');
    } finally {
      await close();
    }
  });

  describe('create_page: the requested title always names the page', () => {
    async function createDoc(arguments_: { title: string; markdown?: string }): Promise<{ meta: { id: string; title: string; path: string; kind: string }; body: string }> {
      const { client, close } = await connectedClient(editorActor());
      try {
        const meta = resultJson(await client.callTool({ name: 'create_page', arguments: { space: spaceSlug, parentPath: '', ...arguments_ } })) as {
          id: string;
          title: string;
          path: string;
          kind: string;
        };
        return { meta, body: await storage.readFreshDocBody(meta.id) };
      } finally {
        await close();
      }
    }
    const h1Lines = (body: string): string[] => body.split('\n').filter((line) => /^# /.test(line));

    it('markdown without an H1 is given the requested title as its first heading (the observed agent call)', async () => {
      const { meta, body } = await createDoc({
        title: 'Release notes',
        markdown: 'A short summary of what shipped this week.\n\n## Done\n\n- one\n- two\n',
      });
      expect(meta.title).toBe('Release notes');
      expect(meta.path).toMatch(/release-notes(-\d+)?\.md$/);
      expect(body.startsWith('# Release notes\n\nA short summary of what shipped this week.\n')).toBe(true);
      expect(body).toContain('## Done');
      // the stored index agrees with the response, not just the tool's reply
      expect((await storage.requireEntry(meta.id)).title).toBe('Release notes');
    });

    it('does not double the heading when the markdown already opens with the same H1, with or without leading blank lines', async () => {
      const plain = await createDoc({ title: 'Same H1 plain', markdown: '# Same H1 plain\n\nBody.\n' });
      expect(plain.meta.title).toBe('Same H1 plain');
      expect(h1Lines(plain.body)).toEqual(['# Same H1 plain']);

      const padded = await createDoc({ title: 'Same H1 padded', markdown: '\n\n# Same H1 padded\n\nBody.\n' });
      expect(padded.meta.title).toBe('Same H1 padded');
      expect(h1Lines(padded.body)).toEqual(['# Same H1 padded']);
    });

    it('keeps a different leading H1 as the page title and says so in the reply (the H1 is the title, the `title` argument only names the file)', async () => {
      const { meta, body } = await createDoc({ title: 'File name only', markdown: '# Heading the author chose\n\nBody.\n' });
      expect(meta.title).toBe('Heading the author chose');
      expect(meta.path).toMatch(/file-name-only(-\d+)?\.md$/);
      expect(h1Lines(body)).toEqual(['# Heading the author chose']);
    });

    it('treats a front matter block as metadata, not as content: icon and cover are applied, the heading goes below it', async () => {
      const withoutH1 = await createDoc({ title: 'Front matter no H1', markdown: '---\nicon: "\u{1F4DD}"\n---\nJust a paragraph.\n' });
      expect(withoutH1.meta.title).toBe('Front matter no H1');
      expect(withoutH1.body.startsWith('# Front matter no H1\n\nJust a paragraph.\n')).toBe(true);
      expect(withoutH1.body).not.toContain('---');
      expect((await storage.requireEntry(withoutH1.meta.id)).icon).toBe('\u{1F4DD}');

      const withH1 = await createDoc({ title: 'Front matter with H1', markdown: '---\nicon: "\u{1F4DD}"\n---\n\n# Front matter with H1\n\nBody.\n' });
      expect(withH1.meta.title).toBe('Front matter with H1');
      expect(h1Lines(withH1.body)).toEqual(['# Front matter with H1']);
      expect(withH1.body).not.toContain('---');
    });

    it('works for a non-ASCII title (the file name is transliterated, the title is not)', async () => {
      const title = '\u041D\u043E\u0442\u0430\u0442\u043A\u0438 \u0440\u0435\u043B\u0456\u0437\u0443';
      const { meta, body } = await createDoc({ title, markdown: 'Short summary without a heading.\n' });
      expect(meta.title).toBe(title);
      expect(body.startsWith(`# ${title}\n\nShort summary without a heading.\n`)).toBe(true);
      expect(meta.path).toMatch(/\.md$/);
    });

    it('a fenced code block that opens the markdown is not mistaken for a heading, even if a line inside starts with "#"', async () => {
      const { meta, body } = await createDoc({ title: 'Install guide', markdown: '```bash\n# install deps\nnpm ci\n```\n' });
      expect(meta.title).toBe('Install guide');
      expect(body.startsWith('# Install guide\n\n```bash\n')).toBe(true);
    });

    it('empty markdown gives the same blank starter page as omitting it', async () => {
      const { meta, body } = await createDoc({ title: 'Empty markdown', markdown: '' });
      expect(meta.title).toBe('Empty markdown');
      expect(body).toBe('# Empty markdown\n');
    });

    it('omitting markdown is unchanged: the blank starter page is just the title as an H1', async () => {
      const { meta, body } = await createDoc({ title: 'No markdown at all' });
      expect(meta.title).toBe('No markdown at all');
      expect(body).toBe('# No markdown at all\n');
    });
  });

  it('update_page refuses a table page with a clear pointer to the dedicated tools, instead of a generic "not doc" error', async () => {
    const { client, close } = await connectedClient(editorActor());
    try {
      const created = resultJson(
        await client.callTool({ name: 'folio_table_create', arguments: { space: spaceSlug, parentPath: '', title: 'Update Page Guard' } }),
      ) as { id: string };
      const result = await client.callTool({ name: 'update_page', arguments: { id: created.id, markdown: '# nope\n' } });
      expect(result.isError).toBe(true);
      expect(resultText(result)).toMatch(/folio_table_insert|folio_table_update/);
    } finally {
      await close();
    }
  });

  describe('full round-trip: schema -> insert -> query -> update -> delete', () => {
    it('walks a table through its whole MCP lifecycle', async () => {
      const editor = await connectedClient(editorActor());
      try {
        const created = resultJson(
          await editor.client.callTool({
            name: 'folio_table_create',
            arguments: {
              space: spaceSlug,
              parentPath: '',
              title: 'Weekly Plan MCP',
              columns: [
                { name: 'Owner', type: 'text' },
                { name: 'Status', type: 'status', options: [{ value: 'PLANNING', color: 'purple' }, { value: 'DONE', color: 'green' }] },
              ],
            },
          }),
        ) as { id: string };
        const pageId = created.id;

        // schema-first: folio_table_schema reflects the REAL column ids, not guessed ones
        const schema = resultJson(await editor.client.callTool({ name: 'folio_table_schema', arguments: { id: pageId } })) as {
          columns: { id: string; name: string }[];
        };
        expect(schema.columns.map((c) => c.id)).toEqual(['owner', 'status']);

        // add a column via the dedicated tool
        const addColResult = resultJson(
          await editor.client.callTool({ name: 'folio_table_add_column', arguments: { id: pageId, name: 'Priority', type: 'number' } }),
        ) as { id: string };
        expect(addColResult.id).toBe('priority');

        // insert rows
        const inserted = resultJson(
          await editor.client.callTool({
            name: 'folio_table_insert',
            arguments: { id: pageId, rows: [{ owner: 'alice', status: 'PLANNING', priority: 1 }, { owner: 'bob', status: 'PLANNING', priority: 2 }] },
          }),
        ) as { rows: { id: string; values: Record<string, unknown> }[] };
        expect(inserted.rows).toHaveLength(2);
        const [aliceRow, bobRow] = inserted.rows;

        // query with a filter, markdown format
        const queried = await editor.client.callTool({
          name: 'folio_table_query',
          arguments: { id: pageId, filter: { op: 'and', rules: [{ column: 'owner', operator: 'is', value: 'alice' }] }, format: 'markdown' },
        });
        const md = resultText(queried);
        expect(md).toContain('alice');
        expect(md).not.toContain('bob');

        // update by rowId (filter omitted entirely — the exact case that used to
        // misfire as "filter requires limit", see mcpFilterSchema's doc comment in mcp.ts)
        const updated = resultJson(
          await editor.client.callTool({ name: 'folio_table_update', arguments: { id: pageId, rowId: aliceRow.id, values: { status: 'DONE' } } }),
        ) as { values: Record<string, unknown> };
        expect(updated.values.status).toBe('DONE');

        // update by filter WITHOUT limit is refused
        const noLimit = await editor.client.callTool({ name: 'folio_table_update', arguments: { id: pageId, filter: { op: 'and', rules: [] }, values: { status: 'DONE' } } });
        expect(noLimit.isError).toBe(true);

        // update by filter WITH limit succeeds
        const byFilter = resultJson(
          await editor.client.callTool({
            name: 'folio_table_update',
            arguments: { id: pageId, filter: { op: 'and', rules: [{ column: 'owner', operator: 'is', value: 'bob' }] }, limit: 10, values: { status: 'DONE' } },
          }),
        ) as { affected: number };
        expect(byFilter.affected).toBe(1);

        // 005-AC11: folio_table_update still needs `values`: a filtered call without them is refused, never a bulk no-op
        const noValues = await editor.client.callTool({ name: 'folio_table_update', arguments: { id: pageId, filter: { op: 'and', rules: [] }, limit: 10 } });
        expect(noValues.isError).toBe(true);

        // 005-AC11: folio_table_move_row places a row by anchor or at an end, and refuses bad targets
        const order = async () => (await storage.readFreshTableDoc(pageId)).rows.map((r) => r.id);
        const movedRow = resultJson(
          await editor.client.callTool({ name: 'folio_table_move_row', arguments: { id: pageId, rowId: bobRow.id, beforeRowId: aliceRow.id } }),
        ) as { id: string };
        expect(movedRow.id).toBe(bobRow.id);
        expect(await order()).toEqual([bobRow.id, aliceRow.id]);
        await editor.client.callTool({ name: 'folio_table_move_row', arguments: { id: pageId, rowId: bobRow.id, position: 'end' } });
        expect(await order()).toEqual([aliceRow.id, bobRow.id]);
        for (const args of [
          { rowId: bobRow.id, beforeRowId: 'gone' },
          { rowId: bobRow.id, afterRowId: bobRow.id },
          { rowId: bobRow.id, beforeRowId: aliceRow.id, position: 'start' },
          { rowId: bobRow.id },
          { rowId: 'no-such-row', position: 'start' },
        ]) {
          const refused = await editor.client.callTool({ name: 'folio_table_move_row', arguments: { id: pageId, ...args } });
          expect(refused.isError, JSON.stringify(args)).toBe(true);
        }
        expect(await order()).toEqual([aliceRow.id, bobRow.id]);

        // list picks this table up in its space
        const listed = resultJson(await editor.client.callTool({ name: 'folio_table_list', arguments: { space: spaceSlug } })) as { id: string }[];
        expect(listed.some((p) => p.id === pageId)).toBe(true);

        // delete
        const del = resultJson(await editor.client.callTool({ name: 'folio_table_delete', arguments: { id: pageId, rowIds: [bobRow.id] } })) as { affected: number };
        expect(del.affected).toBe(1);

        const finalDoc = await storage.readFreshTableDoc(pageId);
        expect(finalDoc.rows).toHaveLength(1);
        expect(finalDoc.rows[0].values.owner).toBe('alice');
      } finally {
        await editor.close();
      }
    });
  });

  it('folio_table_insert gives an unfilled checkbox the same value the grid does (false, not null), and update leaves it alone', async () => {
    const { client, close } = await connectedClient(editorActor());
    try {
      const created = resultJson(
        await client.callTool({
          name: 'folio_table_create',
          arguments: {
            space: spaceSlug,
            parentPath: '',
            title: 'Checkbox Defaults',
            columns: [
              { name: 'Task', type: 'text' },
              { name: 'Done', type: 'checkbox' },
              { name: 'Reviewed', type: 'checkbox', default: true },
              { name: 'Note', type: 'text' },
            ],
          },
        }),
      ) as { id: string };

      const inserted = resultJson(
        await client.callTool({ name: 'folio_table_insert', arguments: { id: created.id, rows: [{ task: 'omit the checkboxes' }, { task: 'tick one', done: true }] } }),
      ) as { rows: { id: string; values: Record<string, unknown> }[] };
      // unfilled checkbox -> false; its own `default` still wins; other column types stay null
      expect(inserted.rows[0].values).toEqual({ task: 'omit the checkboxes', done: false, reviewed: true, note: null });
      expect(inserted.rows[1].values).toEqual({ task: 'tick one', done: true, reviewed: true, note: null });

      // folio_table_update touches only the listed columns: the checkbox stays false and no other column gains a value
      const updated = resultJson(
        await client.callTool({ name: 'folio_table_update', arguments: { id: created.id, rowId: inserted.rows[0].id, values: { note: 'edited' } } }),
      ) as { values: Record<string, unknown> };
      expect(updated.values).toEqual({ task: 'omit the checkboxes', done: false, reviewed: true, note: 'edited' });

      const queried = resultJson(await client.callTool({ name: 'folio_table_query', arguments: { id: created.id, format: 'json' } })) as {
        rows: { values: Record<string, unknown> }[];
      };
      expect(queried.rows.map((r) => r.values.done)).toEqual([false, true]);
    } finally {
      await close();
    }
  });

  it('a read-scoped (viewer) actor can query but every write tool is refused', async () => {
    const editor = await connectedClient(editorActor());
    const viewer = await connectedClient(viewerActor());
    try {
      const created = resultJson(
        await editor.client.callTool({ name: 'folio_table_create', arguments: { space: spaceSlug, parentPath: '', title: 'Viewer Guard Table', columns: [{ name: 'X', type: 'text' }] } }),
      ) as { id: string };

      const read = await viewer.client.callTool({ name: 'folio_table_schema', arguments: { id: created.id } });
      expect(read.isError).toBeFalsy();

      const write = await viewer.client.callTool({ name: 'folio_table_insert', arguments: { id: created.id, rows: [{ x: 'nope' }] } });
      expect(write.isError).toBe(true);
      expect(resultText(write)).toMatch(/editor|role/i);
    } finally {
      await editor.close();
      await viewer.close();
    }
  });

  it('a read-only PAT (scopes without "write") is refused even for an editor-role user', async () => {
    const readOnlyEditorActor: McpActor = { user: editorUser, scopes: ['read'], tokenId: 'test-readonly-token' };
    const { client, close } = await connectedClient(readOnlyEditorActor);
    try {
      const result = await client.callTool({ name: 'folio_table_create', arguments: { space: spaceSlug, parentPath: '', title: 'Should Not Exist' } });
      expect(result.isError).toBe(true);
      expect(resultText(result)).toMatch(/write scope/);
    } finally {
      await close();
    }
  });
});

describe('server/mcp.ts — move_page (real fs + real PG, in-memory MCP transport)', () => {
  let teardownSchema: () => Promise<void>;
  let editorUser: User;
  let viewerUser: User;
  let spaceSlug: string;

  beforeAll(async () => {
    teardownSchema = await setUpTestSchema();
    const stamp = Date.now();
    editorUser = await authStore.createUser({ email: `mcp-mv-editor-${stamp}@test.local`, name: 'Mover', passwordHash: 'x', isAdmin: false });
    viewerUser = await authStore.createUser({ email: `mcp-mv-viewer-${stamp}@test.local`, name: 'Looker', passwordHash: 'x', isAdmin: false });
    const space = await storage.createSpace(`MCP Move ${stamp}`, null);
    spaceSlug = space.slug;
    await authStore.setMembership(spaceSlug, editorUser.id, 'editor');
    await authStore.setMembership(spaceSlug, viewerUser.id, 'viewer');
  });
  afterAll(async () => {
    await deleteTestSpace(spaceSlug);
    await teardownSchema();
  });

  const actorOf = (user: User, scopes: McpActor['scopes'] = ['read', 'write']): McpActor => ({ user, scopes, tokenId: `test-move-${user.id}` });
  const mk = async (client: Client, parentPath: string, title: string) =>
    resultJson(await client.callTool({ name: 'create_page', arguments: { space: spaceSlug, parentPath, title, markdown: `# ${title}\n\nBody.\n` } })) as { id: string; path: string };

  it('moves a page into another folder (path changes), and back to the space root with ""', async () => {
    const { client, close } = await connectedClient(actorOf(editorUser));
    try {
      const folder = await mk(client, '', 'Move target');
      const doc = await mk(client, '', 'Moving doc');
      const dir = folder.path.replace(/\.md$/, '');
      const moved = await client.callTool({ name: 'move_page', arguments: { id: doc.id, parentPath: dir } });
      expect(moved.isError, resultText(moved)).toBeFalsy();
      const meta = moved.structuredContent as { id: string; path: string; space: string };
      expect(meta).toMatchObject({ id: doc.id, space: spaceSlug });
      expect(meta.path.startsWith(`${dir}/`)).toBe(true);
      expect((await storage.requireEntry(doc.id)).relPath).toBe(meta.path);

      const back = await client.callTool({ name: 'move_page', arguments: { id: doc.id, parentPath: '' } });
      expect(back.isError, resultText(back)).toBeFalsy();
      expect((back.structuredContent as { path: string }).path.includes('/')).toBe(false);
    } finally {
      await close();
    }
  });

  it('refuses a viewer and a read-only token', async () => {
    const editor = await connectedClient(actorOf(editorUser));
    const viewer = await connectedClient(actorOf(viewerUser));
    const readOnly = await connectedClient(actorOf(editorUser, ['read']));
    try {
      const doc = await mk(editor.client, '', 'Guarded doc');
      const asViewer = await viewer.client.callTool({ name: 'move_page', arguments: { id: doc.id, parentPath: '' } });
      expect(asViewer.isError).toBe(true);
      expect(resultText(asViewer)).toMatch(/editor|role/i);
      const asReadOnly = await readOnly.client.callTool({ name: 'move_page', arguments: { id: doc.id, parentPath: '' } });
      expect(asReadOnly.isError).toBe(true);
      expect(resultText(asReadOnly)).toMatch(/write scope/);
    } finally {
      await editor.close();
      await viewer.close();
      await readOnly.close();
    }
  });

  it('refuses a non-admin moving a page into .agent, and into the templates folder', async () => {
    const { client, close } = await connectedClient(actorOf(editorUser));
    try {
      const doc = await mk(client, '', 'Not for agent');
      const agent = await client.callTool({ name: 'move_page', arguments: { id: doc.id, parentPath: '.agent' } });
      expect(agent.isError).toBe(true);
      expect(resultText(agent)).toMatch(/\.agent is admin-only/);
      const tpl = await client.callTool({ name: 'move_page', arguments: { id: doc.id, parentPath: '_templates' } });
      expect(tpl.isError).toBe(true);
      expect(resultText(tpl)).toMatch(/templates/);
    } finally {
      await close();
    }
  });

  it('moving a page into its own subtree is an error result, not a thrown error', async () => {
    const { client, close } = await connectedClient(actorOf(editorUser));
    try {
      const parent = await mk(client, '', 'Outer page');
      const dir = parent.path.replace(/\.md$/, '');
      await mk(client, dir, 'Inner page');
      const result = await client.callTool({ name: 'move_page', arguments: { id: parent.id, parentPath: dir } });
      expect(result.isError).toBe(true);
      expect(resultText(result)).toMatch(/own subtree/);
    } finally {
      await close();
    }
  });
});

describe('server/mcp.ts — search and fetch (ChatGPT deep research format; real fs + real PG)', () => {
  let teardownSchema: () => Promise<void>;
  let admin: User;
  let editor: User;
  let viewer: User;
  let outsider: User;
  let ownSpace: string;
  let otherSpace: string;
  const stamp = Date.now();
  const marker = `zebrafish${stamp}`;
  const originalPublicUrl = process.env.PUBLIC_URL;
  let openDocId: string;
  let privateDocId: string;
  let restrictedDocId: string;
  let agentDocId: string;
  let tableId: string;

  const actorFor = (user: User): McpActor => ({ user, scopes: ['read'], tokenId: `test-sf-${user.id}` });
  const call = async (user: User, name: string, args: Record<string, unknown>, options?: { origin?: string }) => {
    const server = buildFolioMcpServer(actorFor(user), options);
    const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
    const client = new Client({ name: 'test-client', version: '1.0.0' });
    await Promise.all([client.connect(clientTransport), server.connect(serverTransport)]);
    try {
      return await client.callTool({ name, arguments: args });
    } finally {
      await client.close();
    }
  };

  beforeAll(async () => {
    process.env.PUBLIC_URL = 'https://folio.example.com';
    teardownSchema = await setUpTestSchema();
    const mk = (n: string) => authStore.createUser({ email: `sf-${n}-${stamp}@test.local`, name: n, passwordHash: 'x', isAdmin: false });
    [admin, editor, viewer, outsider] = await Promise.all([mk('admin'), mk('editor'), mk('viewer'), mk('outsider')]);
    ownSpace = (await storage.createSpace(`SF Own ${stamp}`, admin.id)).slug;
    otherSpace = (await storage.createSpace(`SF Other ${stamp}`, null)).slug;
    await authStore.setMembership(ownSpace, admin.id, 'admin');
    await authStore.setMembership(ownSpace, editor.id, 'editor');
    await authStore.setMembership(ownSpace, viewer.id, 'viewer');

    const doc = (space: string, parentPath: string, title: string, body: string) =>
      storage.createPage({ space, parentPath, title, kind: 'doc' }, { docBody: body });
    openDocId = (await doc(ownSpace, '', 'Open handbook', `# Open handbook\n\nThe ${marker} lives here.\n`)).id;
    privateDocId = (await doc(otherSpace, '', 'Hidden handbook', `# Hidden handbook\n\nThe ${marker} hides here.\n`)).id;
    restrictedDocId = (await doc(ownSpace, '', 'Restricted note', `# Restricted note\n\nThe ${marker} is restricted.\n`)).id;
    agentDocId = (await doc(ownSpace, '.agent', 'Agent rules', `# Agent rules\n\nThe ${marker} is a rule.\n`)).id;
    await pageAccess.setAccess(admin, await storage.requireEntry(restrictedDocId), 'restricted', [{ userId: editor.id, role: 'editor' }]);
    const table = await storage.createPage({ space: ownSpace, parentPath: '', title: 'Fish table', kind: 'table', columns: [{ id: 'species', name: 'Species', type: 'text' }] as never });
    tableId = table.id;
  });
  afterAll(async () => {
    if (originalPublicUrl === undefined) delete process.env.PUBLIC_URL;
    else process.env.PUBLIC_URL = originalPublicUrl;
    await deleteTestSpace(ownSpace);
    await deleteTestSpace(otherSpace);
    await teardownSchema();
  });

  const parsed = (r: Awaited<ReturnType<typeof call>>) => JSON.parse(resultText(r)) as Record<string, any>;

  it('search returns { results: [{ id, title, url }] } as structuredContent and as a JSON string in content', async () => {
    const r = await call(editor, 'search', { query: marker });
    expect(r.isError).toBeFalsy();
    const body = parsed(r);
    expect(Object.keys(body)).toEqual(['results']);
    expect(r.structuredContent).toEqual(body);
    const hit = body.results.find((x: { id: string }) => x.id === openDocId);
    expect(hit).toEqual({ id: openDocId, title: 'Open handbook', url: `https://folio.example.com/s/${ownSpace}/p/${openDocId}` });
    expect((r.content as unknown[]).length).toBe(1);
  });

  it('search finds nothing for an empty query and for a word nobody wrote', async () => {
    expect(parsed(await call(editor, 'search', { query: '   ' }))).toEqual({ results: [] });
    expect(parsed(await call(editor, 'search', { query: `nothing${stamp}at-all` }))).toEqual({ results: [] });
  });

  it('url falls back to the request origin when PUBLIC_URL is unset', async () => {
    delete process.env.PUBLIC_URL;
    try {
      const body = parsed(await call(editor, 'search', { query: marker }, { origin: 'http://wiki.local:4871' }));
      expect(body.results.find((x: { id: string }) => x.id === openDocId).url).toBe(`http://wiki.local:4871/s/${ownSpace}/p/${openDocId}`);
    } finally {
      process.env.PUBLIC_URL = 'https://folio.example.com';
    }
  });

  it('fetch returns { id, title, text, url, metadata } with the page as markdown', async () => {
    const r = await call(viewer, 'fetch', { id: openDocId });
    expect(r.isError).toBeFalsy();
    const body = parsed(r);
    expect(r.structuredContent).toEqual(body);
    expect(Object.keys(body).sort()).toEqual(['id', 'metadata', 'text', 'title', 'url']);
    expect(body).toMatchObject({ id: openDocId, title: 'Open handbook', url: `https://folio.example.com/s/${ownSpace}/p/${openDocId}` });
    expect(body.text).toContain(`The ${marker} lives here.`);
    expect(body.metadata).toMatchObject({ space: ownSpace, kind: 'doc' });
    expect(body.metadata.path).toMatch(/\.md$/);
    expect(Number.isNaN(Date.parse(body.metadata.updatedAt))).toBe(false);
  });

  it('fetch renders a data table as a markdown table', async () => {
    const editorClient = await call(editor, 'fetch', { id: tableId });
    // Empty table: header and the row count line.
    expect(parsed(editorClient).text).toContain('| Species |');
    expect(parsed(editorClient).text).toContain('0 of 0 row(s) shown');
    expect(parsed(editorClient).metadata.kind).toBe('table');
  });

  it("someone else's private space is neither searched nor fetched, and fetch answers like for an id that does not exist", async () => {
    const found = parsed(await call(editor, 'search', { query: marker }));
    expect(found.results.map((x: { id: string }) => x.id)).not.toContain(privateDocId);
    const hidden = await call(editor, 'fetch', { id: privateDocId });
    const missing = await call(editor, 'fetch', { id: 'no-such-page-id' });
    expect(hidden.isError).toBe(true);
    expect(missing.isError).toBe(true);
    expect(resultText(hidden)).toBe('page not found');
    expect(resultText(hidden)).toBe(resultText(missing));
    // An outsider with no membership anywhere sees nothing at all.
    expect(parsed(await call(outsider, 'search', { query: marker }))).toEqual({ results: [] });
    expect(resultText(await call(outsider, 'fetch', { id: openDocId }))).toBe('page not found');
  });

  it('page-level access: a restricted page is searched and fetched only by those it is shared with', async () => {
    const forEditor = parsed(await call(editor, 'search', { query: marker })).results.map((x: { id: string }) => x.id);
    const forViewer = parsed(await call(viewer, 'search', { query: marker })).results.map((x: { id: string }) => x.id);
    expect(forEditor).toContain(restrictedDocId);
    expect(forViewer).not.toContain(restrictedDocId);
    expect(forViewer).toContain(openDocId);
    expect((await call(editor, 'fetch', { id: restrictedDocId })).isError).toBeFalsy();
    const denied = await call(viewer, 'fetch', { id: restrictedDocId });
    expect(denied.isError).toBe(true);
    expect(resultText(denied)).toBe('page not found');
  });

  it('.agent pages are visible to a space admin and invisible to an editor, in search and in fetch', async () => {
    const forAdmin = parsed(await call(admin, 'search', { query: marker })).results.map((x: { id: string }) => x.id);
    const forEditor = parsed(await call(editor, 'search', { query: marker })).results.map((x: { id: string }) => x.id);
    expect(forAdmin).toContain(agentDocId);
    expect(forEditor).not.toContain(agentDocId);
    expect(parsed(await call(admin, 'fetch', { id: agentDocId })).text).toContain('is a rule');
    const denied = await call(editor, 'fetch', { id: agentDocId });
    expect(denied.isError).toBe(true);
    expect(resultText(denied)).toBe('page not found');
  });

  it('every read tool answers with structuredContent that matches its outputSchema (the client validates it) and keeps the JSON text', async () => {
    const check = async (name: string, args: Record<string, unknown>) => {
      const r = await call(editor, name, args);
      expect(r.isError, `${name}: ${resultText(r)}`).toBeFalsy();
      expect(r.structuredContent, `${name} structuredContent`).toBeTruthy();
      expect(resultText(r), `${name} text`).toBeTruthy();
      return r.structuredContent as Record<string, any>;
    };
    const spaces = await check('list_spaces', {});
    expect(spaces.spaces.map((x: { slug: string }) => x.slug)).toContain(ownSpace);
    const tree = await check('list_tree', { space: ownSpace });
    expect(tree.tree.length).toBeGreaterThan(0);
    expect(await check('read_page', { id: openDocId })).toMatchObject({ id: openDocId, markdown: expect.stringContaining(marker) });
    expect((await check('search_pages', { query: marker })).hits.map((x: { id: string }) => x.id)).toContain(openDocId);
    expect((await check('get_backlinks', { id: openDocId })).backlinks).toEqual([]);
    expect(await check('get_page_metadata', { id: openDocId })).toMatchObject({ id: openDocId, headings: expect.any(Array), links: expect.any(Array), properties: expect.any(Object) });
    expect(await check('list_unresolved_links', { space: ownSpace })).toMatchObject({ links: expect.any(Array), total: expect.any(Number) });
    expect(await check('list_orphans', { space: ownSpace })).toMatchObject({ pages: expect.any(Array) });
    expect(await check('resolve_folio_url', { url: `/s/${ownSpace}/p/${openDocId}` })).toMatchObject({ id: openDocId, parentPathForChildren: expect.any(String) });
    expect((await check('folio_table_list', { space: ownSpace })).tables.map((x: { id: string }) => x.id)).toContain(tableId);
    expect(await check('folio_table_schema', { id: tableId })).toMatchObject({ rowCount: 0, columns: [expect.objectContaining({ id: 'species' })] });
    expect(await check('folio_table_query', { id: tableId })).toMatchObject({ total: 0, rows: [] });
    expect(await check('folio_table_query', { id: tableId, format: 'markdown' })).toMatchObject({ total: 0, markdown: expect.stringContaining('Species') });
    expect(await check('page_history', { id: openDocId })).toHaveProperty('revisions');
  });

  it('write tools return the changed page as structuredContent too (docs, boards, board_ops, tables)', async () => {
    const writer: McpActor = { user: admin, scopes: ['read', 'write'], tokenId: 'test-sf-writer' };
    const { client, close } = await connectedClient(writer);
    const run = async (name: string, args: Record<string, unknown>) => {
      const r = await client.callTool({ name, arguments: args });
      expect(r.isError, `${name}: ${resultText(r)}`).toBeFalsy();
      expect(r.structuredContent, `${name} structuredContent`).toBeTruthy();
      return r.structuredContent as Record<string, any>;
    };
    try {
      await client.listTools(); // the client validates every later result against the cached outputSchema
      const doc = await run('create_page', { space: ownSpace, parentPath: '', title: 'Structured doc', markdown: '# Structured doc\n\nBody.\n' });
      expect(doc).toMatchObject({ kind: 'doc', title: 'Structured doc' });
      expect(await run('update_page', { id: doc.id, markdown: '# Structured doc\n\nChanged.\n' })).toMatchObject({ id: doc.id });
      const board = await run('create_board', { space: ownSpace, parentPath: '', title: 'Structured board', sketch: { nodes: [{ id: 'a', type: 'rectangle', label: 'A', x: 0, y: 0 }, { id: 'b', type: 'rectangle', label: 'B', x: 300, y: 40 }], edges: [{ from: 'a', to: 'b' }] } });
      expect(board).toMatchObject({ kind: 'board' });
      expect(await run('update_board', { id: board.id, sketch: { nodes: [{ id: 'a', type: 'rectangle', label: 'A', x: 0, y: 0 }], edges: [] } })).toMatchObject({ id: board.id });
      const shapeId = (await run('read_page', { id: board.id })).scene.shapes[0].id as string;
      expect(await run('board_ops', { id: board.id, ops: [{ op: 'move', ids: [shapeId], dx: 20, dy: 0 }] })).toHaveProperty('summary');
      const table = await run('folio_table_create', { space: ownSpace, parentPath: '', title: 'Structured table', columns: [{ name: 'Name', type: 'text' }] });
      const added = await run('folio_table_add_column', { id: table.id, name: 'Count', type: 'number' });
      expect(added).toMatchObject({ name: 'Count', type: 'number' });
      const inserted = await run('folio_table_insert', { id: table.id, rows: [{ name: 'x', count: 1 }] });
      expect(inserted.rows).toHaveLength(1);
      expect(await run('folio_table_update', { id: table.id, rowId: inserted.rows[0].id, values: { count: 2 } })).toMatchObject({ id: inserted.rows[0].id });
      expect(await run('folio_table_update', { id: table.id, filter: { op: 'and', rules: [] }, limit: 10, values: { count: 3 } })).toMatchObject({ affected: 1 });
      expect(await run('folio_table_move_row', { id: table.id, rowId: inserted.rows[0].id, position: 'start' })).toMatchObject({ id: inserted.rows[0].id });
      expect(await run('folio_table_delete', { id: table.id, rowIds: [inserted.rows[0].id] })).toMatchObject({ affected: 1 });
    } finally {
      await close();
    }
  });

  it('a disabled user searches and fetches nothing', async () => {
    const disabled = { ...editor, disabled: true } as User;
    expect(parsed(await call(disabled, 'search', { query: marker }))).toEqual({ results: [] });
    expect((await call(disabled, 'fetch', { id: openDocId })).isError).toBe(true);
  });
});
