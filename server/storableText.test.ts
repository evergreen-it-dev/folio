/** PostgreSQL holds no NUL character: a text or title with one is refused before the file is written. Real PG and files. */
import * as fs from 'node:fs/promises';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import * as authStore from './auth/store.js';
import * as collab from './collab.js';
import { query } from './db/pool.js';
import { deleteTestSpace, setUpTestSchema } from './db/testSchema.js';
import { buildFolioMcpServer } from './mcp.js';
import * as storage from './storage.js';

type Answer = { isError: boolean; text: string };

describe('a text or title with a NUL character (real PG)', () => {
  let teardown: () => Promise<void>;
  let space: string;
  let client: Client;

  beforeAll(async () => {
    teardown = await setUpTestSchema();
    const stamp = Date.now();
    const editor = await authStore.createUser({ email: `nul-${stamp}@test.local`, name: 'Editor', passwordHash: 'x', isAdmin: false });
    space = (await storage.createSpace(`Storable ${stamp}`, null)).slug;
    await authStore.setMembership(space, editor.id, 'editor');
    const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
    client = new Client({ name: 'test-client', version: '1.0.0' });
    await Promise.all([client.connect(clientTransport), buildFolioMcpServer({ user: editor, scopes: ['read', 'write'], tokenId: 'nul-token' }).connect(serverTransport)]);
  });
  afterAll(async () => {
    await client?.close();
    await deleteTestSpace(space);
    await teardown();
  });

  async function call(name: string, args: Record<string, unknown>): Promise<Answer> {
    const result = await client.callTool({ name, arguments: args });
    return { isError: result.isError === true, text: (result.content as Array<{ text?: string }>)[0]?.text ?? '' };
  }
  const newPage = async (): Promise<string> => (await storage.createPage({ space, parentPath: '', title: 'Runbook', kind: 'doc' })).id;
  const disk = async (id: string) => fs.readFile((await storage.requireEntry(id)).absPath, 'utf8');

  it('refuses a NUL character before anything is written', async () => {
    const id = await newPage();
    const before = await disk(id);
    const pageCount = async () => (await query('SELECT 1 FROM pages_index WHERE space_slug = $1', [space])).length;
    const count = await pageCount();
    for (const answer of [
      await call('update_page', { id, markdown: 'a\0b' }),
      await call('create_page', { space, parentPath: '', title: 'New', markdown: 'a\0b' }),
    ]) {
      expect(answer.isError).toBe(true);
      expect(answer.text).toContain('NUL character');
    }
    expect(await disk(id)).toBe(before);
    expect(await pageCount()).toBe(count);
  });

  it('refuses a NUL character in table cells and columns, form fields, properties and icons', async () => {
    const id = await newPage();
    const table = await storage.createPage({ space, parentPath: '', title: 'Table', kind: 'table', columns: [{ id: 'a', name: 'A', type: 'text' }] });
    const files = async () => (await fs.readdir(storage.getRepoDir(space), { recursive: true })).filter((f) => !f.startsWith('.git')).sort();
    const before = [await files(), await disk(id), await disk(table.id)];
    for (const [tool, args] of [
      ['folio_table_insert', { table: table.id, rows: [{ a: 'x\0y' }] }],
      ['folio_table_add_column', { table: table.id, name: 'B\0', type: 'text' }],
      ['folio_table_create', { space, parentPath: '', title: 'Columns', columns: [{ name: 'A\0', type: 'text' }] }],
      ['create_form', { space, parentPath: '', title: 'Form', fields: [{ label: 'N\0', type: 'text' }] }],
      ['set_page_properties', { id, properties: { note: 'a\0b' } }],
      ['create_page', { space, parentPath: '', title: 'Iconed', markdown: '---\nicon: "a\\0b"\n---\nText.' }],
    ] as const) {
      const answer = await call(tool, args);
      expect(answer.isError, `${tool}: ${answer.text}`).toBe(true);
    }
    await expect(collab.editDocBody(id, 'Text.', 'a\0b')).rejects.toThrow('NUL character');
    await expect(storage.setDocMetadata(await storage.requireEntry(id), { cover: 'a\0b' })).rejects.toThrow('NUL character');
    expect([await files(), await disk(id), await disk(table.id)]).toEqual(before);
  });

  it('refuses a NUL character in a title before anything is created or renamed', async () => {
    const id = await newPage();
    const files = async () => (await fs.readdir(storage.getRepoDir(space), { recursive: true })).filter((f) => !f.startsWith('.git')).sort();
    const before = [await files(), await disk(id)];
    const title = 'Test\0Title';
    for (const [tool, args] of [
      ['create_page', { space, parentPath: '', title, markdown: 'Text.' }],
      ['create_page', { space, parentPath: '', title, kind: 'table' }],
      ['folio_table_create', { space, parentPath: '', title, columns: [{ name: 'Name', type: 'text' }] }],
      ['create_form', { space, parentPath: '', title, fields: [{ label: 'Name', type: 'text' }] }],
      ['create_template', { space, title, markdown: 'Text.' }],
      ['save_page_as_template', { id, title }],
      ['rename_page', { id, title }],
      ['publish_artifact', { space, parentPath: '', title, html: '<p>Text.</p>' }],
    ] as const) {
      const answer = await call(tool, args);
      expect(answer.isError, tool).toBe(true);
      expect(answer.text, tool).toContain('the title holds a NUL character');
    }
    await expect(storage.duplicatePage(id, undefined, title)).rejects.toThrow('NUL character');
    await expect(storage.createSpace(title, null)).rejects.toThrow('NUL character');
    expect([await files(), await disk(id)]).toEqual(before);
  });
});
