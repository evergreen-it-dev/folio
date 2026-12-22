/**
 * list_tree with `path`, `depth` and `compact` (real fs + real PG, in-memory MCP transport; the client validates every
 * answer against the output schema): the part asked for, the counts of what was cut, and what neither may reveal.
 */
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import * as fs from 'node:fs/promises';
import * as path from 'node:path';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { setUpTestSchema, deleteTestSpace } from './db/testSchema.js';
import * as storage from './storage.js';
import * as authStore from './auth/store.js';
import * as pageAccess from './pageAccess.js';
import { query } from './db/pool.js';
import { buildFolioMcpServer, type McpActor } from './mcp.js';
import type { User } from '../shared/contracts.js';

interface Node {
  id: string;
  path: string;
  title: string;
  kind: string;
  children?: Node[];
  pagesBelow?: number;
}

const FILES = [
  'index.md',
  'guides/index.md',
  'guides/install.md',
  'guides/advanced/tuning.md',
  'guides/advanced/deep/limits.md',
  'team.md',
  'team/onboarding.md',
  'Projects/Apollo/plan.md',
  'Projects/Apollo/notes/kickoff.md',
  // A page of its own next to nothing but hidden pages, a folder of hidden pages only, and one with both.
  'vault/keys.md',
  'vault/old/keys.md',
  'mixed/open.md',
  'mixed/closed.md',
  'mixed/deep/closed.md',
];
const HIDDEN = ['vault/keys.md', 'vault/old/keys.md', 'mixed/closed.md', 'mixed/deep/closed.md'];

describe('MCP list_tree: path, depth, compact', () => {
  let teardown: () => Promise<void>;
  let owner: User;
  let reader: User;
  let space: string;

  const actor = (user: User): McpActor => ({ user, scopes: ['read'], tokenId: 'list-tree' });
  const list = async (who: McpActor, args: Record<string, unknown> = {}) => {
    const server = buildFolioMcpServer(who);
    const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
    const client = new Client({ name: 'test-client', version: '1.0.0' });
    await Promise.all([client.connect(clientTransport), server.connect(serverTransport)]);
    try {
      await client.listTools(); // the client validates every later result against the cached outputSchema
      const r = await client.callTool({ name: 'list_tree', arguments: { space, ...args } });
      const text = (r.content as Array<{ text: string }>)[0]!.text;
      return { isError: r.isError === true, text, tree: ((r.structuredContent as { tree?: Node[] } | undefined)?.tree ?? []) as Node[] };
    } finally {
      await client.close();
    }
  };
  /** "path+n" for each node, n = pagesBelow. */
  const outline = (nodes: Node[] = []): string[] => nodes.flatMap((n) => [n.pagesBelow === undefined ? n.path : `${n.path}+${n.pagesBelow}`, ...outline(n.children)]);

  beforeAll(async () => {
    teardown = await setUpTestSchema();
    const mk = (name: string) => authStore.createUser({ email: `list-tree-${name}@example.com`, name, passwordHash: 'x', isAdmin: false });
    owner = await mk('owner');
    reader = await mk('reader');
    space = (await storage.createSpace(`List tree ${Date.now()}`, null)).slug;
    await authStore.setMembership(space, owner.id, 'admin');
    await authStore.setMembership(space, reader.id, 'viewer');
    for (const rel of FILES) {
      const abs = path.join(storage.getSpaceDir(space), rel);
      await fs.mkdir(path.dirname(abs), { recursive: true });
      await fs.writeFile(abs, `# ${rel}\n`);
    }
    await storage.scanSpace(space);
    for (const rel of HIDDEN) {
      const id = (await storage.getEntryIdByExactPath(space, rel))!;
      await pageAccess.setAccess(owner, (await storage.getEntry(id))!, 'restricted', []);
    }
  });
  afterAll(async () => {
    await deleteTestSpace(space);
    await teardown();
  });

  it('without the new parameters the answer is the whole tree, as before', async () => {
    const all = await list(actor(owner));
    expect(all.text).toBe(JSON.stringify(await storage.getTree(space), null, 2));
    expect(all.tree).toEqual(JSON.parse(all.text));
    expect(all.text).not.toContain('pagesBelow');
  });

  it('depth cuts the tree and counts the pages below a cut node, folders without a page not included', async () => {
    const top = await list(actor(owner), { depth: 1 });
    expect(outline(top.tree).sort()).toEqual(['Projects+2', 'guides/index.md+3', 'index.md', 'mixed+3', 'team.md+1', 'vault+2']);
    expect(outline((await list(actor(owner), { path: 'guides', depth: 1 })).tree)).toEqual(['guides/index.md', 'guides/advanced+2', 'guides/install.md']);
    expect(outline((await list(actor(owner), { path: 'guides', depth: 9 })).tree)).toHaveLength(6);
    for (const depth of [0, -1, 1.5]) expect((await list(actor(owner), { depth })).isError).toBe(true);
  });

  it('path takes a folder, its page or a leaf page, in the usual spellings, and nothing outside the space', async () => {
    const first = async (p: string) => (await list(actor(owner), { path: p })).tree.map((n) => n.path);
    for (const p of ['guides', '/guides/', './guides//', 'guides/index.md', 'GUIDES']) expect(await first(p), p).toEqual(['guides/index.md']);
    for (const p of ['team', 'team.md']) expect(outline((await list(actor(owner), { path: p })).tree), p).toEqual(['team.md', 'team/onboarding.md']);
    expect(await first('projects/apollo')).toEqual(['Projects/Apollo']);
    expect(await first('guides/install.md')).toEqual(['guides/install.md']);
    for (const p of ['', '/']) expect(await first(p), p).toEqual(['index.md']);
    for (const p of ['..', 'guides/../vault', '../other']) expect(await list(actor(owner), { path: p }), p).toMatchObject({ isError: true, text: 'invalid path' });
  });

  it('compact keeps id, path, title and kind, on one line', async () => {
    const { text, tree } = await list(actor(owner), { path: 'team', compact: true });
    const id = await storage.getEntryIdByExactPath(space, 'team.md');
    const childId = await storage.getEntryIdByExactPath(space, 'team/onboarding.md');
    expect(tree).toEqual([{ id, path: 'team.md', title: 'team.md', kind: 'doc', children: [{ id: childId, path: 'team/onboarding.md', title: 'team/onboarding.md', kind: 'doc', children: [] }] }]);
    expect(text).toBe(JSON.stringify(tree));
    expect((await list(actor(owner), { compact: true, depth: 1 })).tree[0]!.children!.find((n) => n.path === 'vault')).toEqual({ id: 'dir:vault', path: 'vault', title: 'Vault', kind: 'folder', children: [], pagesBelow: 2 });
  });

  it('a hidden page is in no count, and a folder of hidden pages answers like one that does not exist', async () => {
    const top = await list(actor(reader), { depth: 1 });
    expect(outline(top.tree)).toContain('mixed+1');
    expect(top.text).not.toContain('vault');
    expect(outline((await list(actor(reader), { path: 'mixed' })).tree)).toEqual(['mixed', 'mixed/open.md']);

    const missing = await list(actor(reader), { path: 'no-such-folder' });
    expect(missing.isError).toBe(true);
    for (const p of ['vault', 'VAULT/', 'vault/old', 'vault/keys.md', 'mixed/deep', 'mixed/closed.md', '_templates', '.agent']) expect(await list(actor(reader), { path: p }), p).toEqual(missing);
  });

  it('on a public site the same holds for the pages the site does not show', async () => {
    await query(`UPDATE spaces SET visibility = 'public' WHERE slug = $1`, [space]);
    try {
      const visitor: McpActor = { user: reader, scopes: ['read'], tokenId: 'list-tree-public', publicSpace: space };
      expect(outline((await list(visitor, { depth: 1 })).tree)).toContain('mixed+1');
      expect(await list(visitor, { path: 'vault' })).toEqual(await list(visitor, { path: 'no-such-folder' }));
    } finally {
      await query(`UPDATE spaces SET visibility = 'private' WHERE slug = $1`, [space]);
    }
  });
});
