/**
 * Table filters: what one query may cost. Filters run on the event loop, once per row, and come from a viewer (a query)
 * or an editor (a saved view that runs for every reader).
 * Real server process; the viewer uses a read-only API token over MCP.
 */
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import type { TableColumn } from '../../shared/contracts.js';
import { SESSION_COOKIE_NAME } from '../auth/session.js';
import * as authStore from '../auth/store.js';
import { setUpTestSchema } from '../db/testSchema.js';
import { serverProcess } from '../serverProcessKit.js';

const ROWS = 1000;
const COLUMNS: TableColumn[] = [{ id: 'name', name: 'Name', type: 'text' }];

describe('table filters are bounded', () => {
  let teardownSchema: (() => Promise<void>) | undefined;
  let server: Awaited<ReturnType<typeof serverProcess>> | undefined;
  let space: string;
  let owner: Record<string, string>;
  let token: string;
  let ownerToken: string;

  const ok = async (method: string, url: string, body?: unknown) => {
    const res = await server!.request(method, url, owner, body);
    if (res.status >= 300) throw new Error(`${method} ${url}: ${res.status} ${res.text.slice(0, 300)}`);
    return JSON.parse(res.text);
  };
  async function table(title: string, rows: number): Promise<{ id: string }> {
    const page = await ok('POST', '/api/pages', { space, parentPath: '', title, kind: 'table', columns: COLUMNS });
    await ok('POST', `/api/tables/${page.id}/rows`, { rows: Array.from({ length: rows }, (_, i) => ({ name: `Item ${i}` })) });
    return page;
  }

  beforeAll(async () => {
    teardownSchema = await setUpTestSchema();
    const stamp = Date.now();
    const user = (name: string) => authStore.createUser({ email: `filter-cost-${name}-${stamp}@example.com`, name, passwordHash: 'x', isAdmin: false });
    const [o, v] = [await user('owner'), await user('viewer')];
    owner = { cookie: `${SESSION_COOKIE_NAME}=${(await authStore.createSession(o.id)).token}` };
    token = (await authStore.createApiToken(v.id, 'reads', ['read'])).token;
    ownerToken = (await authStore.createApiToken(o.id, 'writes', ['read', 'write'])).token;
    server = await serverProcess({ heapMb: 1024 });
    await server.ensure();
    space = (await ok('POST', '/api/spaces', { name: `Filter cost ${stamp}` })).slug;
    await authStore.setMembership(space, v.id, 'viewer');
  }, 120_000);

  beforeEach(() => server!.ensure(), 90_000);

  afterAll(async () => {
    await server?.close();
    await teardownSchema?.();
  }, 60_000);

  /** A table tool over HTTP, as the viewer unless told otherwise. */
  async function call(name: string, args: Record<string, unknown>, bearer = token): Promise<{ ms: number; refused: boolean; text: string }> {
    const transport = new StreamableHTTPClientTransport(new URL(`${server!.baseUrl()}/mcp`), { requestInit: { headers: { authorization: `Bearer ${bearer}` } } });
    const client = new Client({ name: 'test', version: '1.0.0' });
    await client.connect(transport);
    const started = performance.now();
    try {
      const result = await client.callTool({ name, arguments: args }, undefined, { timeout: 20_000 });
      return { ms: performance.now() - started, refused: result.isError === true, text: JSON.stringify(result.content) };
    } finally {
      await client.close().catch(() => {});
    }
  }

  const query = (id: string, rules: unknown[]) => call('folio_table_query', { id, limit: 1, filter: { op: 'and', rules } });

  it.each([
    ['many rules', () => Array.from({ length: 20_000 }, () => ({ column: 'name', operator: 'contains', value: 'zzz' }))],
    ['one rule with many values', () => [{ column: 'name', operator: 'is_any_of', value: Array.from({ length: 200_000 }, (_, i) => `v${i}`) }]],
  ])('a filter is not worked through again in full for every row: %s', async (_name, rules) => {
    const one = await table(`One ${Date.now()}`, 1);
    const many = await table(`Many ${Date.now()}`, ROWS);
    await query(many.id, [{ column: 'name', operator: 'contains', value: 'zzz' }]); // warm
    const { ms: control } = await query(one.id, rules()); // the same request, one row: what reading it costs
    const { ms, refused, text } = await query(many.id, rules());
    expect(ms, `${ms.toFixed(0)} ms on ${ROWS} rows, ${control.toFixed(0)} ms on one row`).toBeLessThan(control * 5 + 1000);
    expect(refused, text.slice(0, 300)).toBe(true);
    expect(text).toContain('the filter is too large');
  }, 90_000);

  it('sort keys are limited, over MCP and REST', async () => {
    const { id } = await table(`Sort ${Date.now()}`, ROWS);
    const keys = (n: number) => Array(n).fill({ column: 'name', dir: 'asc' });
    const sorted = (n: number) => call('folio_table_query', { id, limit: 1, sort: keys(n) });
    expect(await sorted(20_000)).toMatchObject({ refused: true });
    const most = await sorted(100);
    expect(most.refused, most.text.slice(0, 300)).toBe(false);
    expect(most.ms).toBeLessThan(2000);
    const rest = async (n: number) => (await server!.request('GET', `/api/tables/${id}/rows?limit=1&sort=${encodeURIComponent(JSON.stringify(keys(n)))}`, owner)).status;
    expect([await rest(100), await rest(101)]).toEqual([200, 400]);
  }, 90_000);

  it('a filter at the limits is answered or saved, over MCP and REST; one over them is refused', async () => {
    const { id } = await table(`Limits ${Date.now()}`, ROWS);
    const anyOf = { column: 'name', operator: 'is_any_of', value: Array.from({ length: 1000 }, (_, i) => `Item ${i * 2}`) };
    const { ms, refused, text } = await query(id, Array(10).fill(anyOf));
    expect(refused, text.slice(0, 300)).toBe(false);
    expect(text).toContain('Item 0');
    expect(ms).toBeLessThan(2000);
    const rest = (rules: number) => server!.request('GET', `/api/tables/${id}/rows?filter=${encodeURIComponent(JSON.stringify({ op: 'and', rules: Array(rules).fill({ column: 'name', operator: 'is', value: 'Item 5' }) }))}`, owner);
    expect(JSON.parse((await rest(100)).text).total).toBe(1);
    expect((await rest(101)).status).toBe(400);
    const nested = await query(id, [{ column: 'name', operator: 'contains', value: [['x'.repeat(200_000)]] }]);
    expect(nested.refused, nested.text.slice(0, 300)).toBe(true);
    const save = (rules: number) => call('folio_table_save_view', { id, name: 'V', filter: { op: 'and', rules: Array(rules).fill({ column: 'name', operator: 'is', value: 'Item 5' }) } }, ownerToken);
    expect((await save(101)).text).toContain('the filter is too large');
    expect(await save(100)).toMatchObject({ refused: false });
  }, 90_000);
});
