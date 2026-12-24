/** Reading a part of a page over MCP: read_page `heading` and `startLine`/`endLine`. Real PG and files. */
import * as fs from 'node:fs/promises';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import * as authStore from './auth/store.js';
import { deleteTestSpace, setUpTestSchema } from './db/testSchema.js';
import { buildFolioMcpServer } from './mcp.js';
import * as storage from './storage.js';

const BODY = '# Runbook\n\nIntro.\n\n## Hosts\n\n| Host | Address |\n|---|---|\n| web | 192.0.2.1 (static) |\n\n## Tasks\n\n- check the logs\n\n### Weekly\n\nRestart.\n';

describe('MCP read_page: a part of a page (real PG)', () => {
  let teardown: () => Promise<void>;
  let space: string;
  let client: Client;

  beforeAll(async () => {
    teardown = await setUpTestSchema();
    const stamp = Date.now();
    const viewer = await authStore.createUser({ email: `read-part-${stamp}@test.local`, name: 'Viewer', passwordHash: 'x', isAdmin: false });
    space = (await storage.createSpace(`Read part ${stamp}`, null)).slug;
    await authStore.setMembership(space, viewer.id, 'viewer');
    const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
    client = new Client({ name: 'test-client', version: '1.0.0' });
    await Promise.all([client.connect(clientTransport), buildFolioMcpServer({ user: viewer, scopes: ['read'], tokenId: 'read-part-token' }).connect(serverTransport)]);
  });
  afterAll(async () => {
    await client.close();
    await deleteTestSpace(space);
    await teardown();
  });

  async function call(name: string, args: Record<string, unknown>) {
    const result = await client.callTool({ name, arguments: args });
    return { isError: result.isError === true, text: (result.content as Array<{ text?: string }>)[0]?.text ?? '', data: (result.structuredContent ?? {}) as Record<string, any> };
  }

  it('returns a section or lines, numbered as get_page_metadata numbers them, with the revision of the whole body', async () => {
    const page = await storage.createPage({ space, parentPath: '', title: 'Runbook', kind: 'doc' }, { docBody: BODY });
    const { id } = page;
    const file = (await storage.requireEntry(id)).absPath;
    await fs.writeFile(file, (await fs.readFile(file, 'utf8')).replace(/\n/g, '\r\n'));
    const whole = await call('read_page', { id });
    expect(whole.data.range).toBeUndefined();
    const headings = (await call('get_page_metadata', { id })).data.headings as Array<{ slug: string; line: number }>;

    const tasks = await call('read_page', { id, heading: 'tasks' });
    expect(tasks.data.markdown).toBe('## Tasks\n\n- check the logs\n\n### Weekly\n\nRestart.');
    expect(tasks.data.range).toMatchObject({ startLine: headings.find((h) => h.slug === 'tasks')!.line, totalLines: 17, heading: { slug: 'tasks' } });
    expect(tasks.data.bodyRevision).toBe(whole.data.bodyRevision);
    expect((await call('read_page', { id, startLine: 9, endLine: 9 })).data.markdown).toBe('| web | 192.0.2.1 (static) |');

    expect((await call('read_page', { id, heading: 'nope' })).text).toContain('"#hosts" (line 5: Hosts)');
    expect((await call('read_page', { id, heading: 'tasks', startLine: 1 })).isError).toBe(true);
    const table = await storage.createPage({ space, parentPath: '', title: 'Table', kind: 'table' });
    expect((await call('read_page', { id: table.id, heading: 'tasks' })).text).toContain('documents only');
  });
});
