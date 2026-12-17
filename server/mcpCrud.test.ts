/**
 * End-to-end tests for the MCP CRUD parity tools:
 * delete_page, rename_page, create_space and resolve_comment,
 * plus the shared per-kind title rename and undo path.
 */
import { createRequire } from 'node:module';
import { execFile } from 'node:child_process';
import fs from 'node:fs/promises';
import path from 'node:path';
import { promisify } from 'node:util';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import * as Y from 'yjs';
import { setUpTestSchema, deleteTestSpace } from './db/testSchema.js';
import { query } from './db/pool.js';
import * as redisMod from './db/redis.js';
import * as storage from './storage.js';
import * as authStore from './auth/store.js';
import * as pageAccess from './pageAccess.js';
import * as collab from './collab.js';
import * as comments from './comments.js';
import * as gitSync from './gitSync.js';
import * as proposals from './proposals.js';
import { createArtifact } from './artifact/service.js';
import { listPageChanges, undoPageChange } from './pageChanges.js';
import { createHardening, isDeleteTool } from './assistant/runtime/guard/hardened.js';
import { __resetDemoConfigForTests } from './demo.js';
import { buildFolioMcpServer, MCP_WRITE_TOOL_NAMES, type McpActor } from './mcp.js';
import { REVIEW_DIRECT_TOOL_NAMES, REVIEW_REFUSED_TOOL_NAMES } from './mcpReviewGuard.js';
import type { User } from '../shared/contracts.js';

const execFileAsync = promisify(execFile);

async function callMcp(actor: McpActor, name: string, args: Record<string, unknown> = {}) {
  const server = buildFolioMcpServer(actor);
  const [ct, st] = InMemoryTransport.createLinkedPair();
  const client = new Client({ name: 'mcp-crud-test', version: '0.0.0' });
  await Promise.all([client.connect(ct), server.connect(st)]);
  try {
    const res = await client.callTool({ name, arguments: args });
    const text = ((res.content as Array<{ type: string; text?: string }>)[0]?.text) ?? '';
    let json: unknown = text;
    try {
      json = JSON.parse(text);
    } catch {
      // plain text error
    }
    return { isError: Boolean(res.isError), text, json, structured: res.structuredContent as Record<string, unknown> | undefined };
  } finally {
    await client.close();
    await server.close();
  }
}

async function listToolsFor(actor: McpActor) {
  const server = buildFolioMcpServer(actor);
  const [ct, st] = InMemoryTransport.createLinkedPair();
  const client = new Client({ name: 'mcp-crud-list', version: '0.0.0' });
  await Promise.all([client.connect(ct), server.connect(st)]);
  try {
    return (await client.listTools()).tools;
  } finally {
    await client.close();
    await server.close();
  }
}

describe('MCP CRUD parity: delete_page, rename_page, create_space, resolve_comment', () => {
  let teardownSchema: () => Promise<void>;
  let admin: User;
  let editor: User;
  let viewer: User;
  let outsider: User;
  let space: string;
  let otherSpace: string;
  let publicSpace: string;
  const createdSpaces: string[] = [];

  const actorOf = (user: User, scopes: Array<'read' | 'write'> = ['read', 'write'], extra: Partial<McpActor> = {}): McpActor => ({
    user,
    scopes,
    tokenId: `tok-${user.id}`,
    ...extra,
  });

  beforeAll(async () => {
    teardownSchema = await setUpTestSchema();
    const stamp = Date.now();
    const mk = (name: string, extra: Partial<{ isAdmin: boolean; lang: string }> = {}) =>
      authStore.createUser({
        email: `${name.toLowerCase()}-${stamp}@example.com`,
        name,
        passwordHash: 'x',
        isAdmin: extra.isAdmin ?? false,
        username: `${name.toLowerCase()}${stamp}`,
      });
    [admin, editor, viewer, outsider] = await Promise.all([mk('Alice'), mk('Bob'), mk('Carol'), mk('Dave')]);
    editor = await authStore.updateUserLang(editor.id, 'fr');

    space = (await storage.createSpace(`Crud Space ${stamp}`, admin.id)).slug;
    otherSpace = (await storage.createSpace(`Other Space ${stamp}`, admin.id)).slug;
    publicSpace = (await storage.createSpace(`Public Space ${stamp}`, admin.id)).slug;
    createdSpaces.push(space, otherSpace, publicSpace);

    await authStore.setMembership(space, admin.id, 'admin');
    await authStore.setMembership(space, editor.id, 'editor');
    await authStore.setMembership(space, viewer.id, 'viewer');
    await authStore.setMembership(otherSpace, admin.id, 'admin');
    await authStore.setMembership(otherSpace, editor.id, 'editor');
    await authStore.setMembership(publicSpace, admin.id, 'admin');
    await query('UPDATE spaces SET visibility = $2 WHERE slug = $1', [publicSpace, 'public']);
  });

  afterAll(async () => {
    await gitSync.flushAllPendingSyncs().catch(() => {});
    for (const s of createdSpaces) await deleteTestSpace(s).catch(() => {});
    await teardownSchema();
  });

  // -------------------------------------------------------------------------
  // delete_page
  // -------------------------------------------------------------------------

  describe('delete_page', () => {
    it('deletes a single page to trash, records change history, audit, and Git commit author (001-AC1, 001-AC23)', async () => {
      const page = await storage.createPage({ space, parentPath: '', title: 'Disposable Note', kind: 'doc' });
      // Commit the page first so the deletion produces a real git removal commit.
      await gitSync.commitNow(space, 'seed disposable note', { name: admin.name, email: admin.email });
      const res = await callMcp(actorOf(editor), 'delete_page', { id: page.id });
      expect(res.isError, res.text).toBe(false);
      expect(res.structured).toMatchObject({ ok: true, childrenCount: 0, trashItemId: expect.any(String) });
      const trashItemId = String(res.structured?.trashItemId);

      // Gone from list_tree and present in trash_items.
      const tree = await callMcp(actorOf(editor), 'list_tree', { space });
      expect(tree.text).not.toContain(page.id);
      const trashRows = await query<{ id: string; children_count: number }>('SELECT id, children_count FROM trash_items WHERE id = $1', [trashItemId]);
      expect(trashRows).toHaveLength(1);
      expect(trashRows[0].children_count).toBe(0);

      // Personal change history points at this trashItemId.
      const changes = await listPageChanges(editor.id, space, 10);
      const delChange = changes.find((c) => c.action === 'page.delete' && c.pageId === page.id);
      expect(delChange?.after.trashItemId).toBe(trashItemId);

      // Audit event carries source: 'mcp' and tool: 'delete_page'.
      const audit = await query<{ meta: { source?: string; tool?: string } }>(
        "SELECT meta FROM audit_log WHERE action = 'page.deleted' AND target = $1",
        [page.id],
      );
      expect(audit.some((a) => a.meta.source === 'mcp' && a.meta.tool === 'delete_page')).toBe(true);

      // Flushed Git commit removes the page and is authored by the caller.
      await gitSync.flushAllPendingSyncs();
      const { stdout } = await execFileAsync('git', ['-C', storage.getSpaceDir(space), 'log', '-1', '--format=%an <%ae>', '--name-status']);
      expect(stdout).toContain(`${editor.name} <${editor.email}>`);
      expect(stdout).toMatch(/D\s+disposable-note\.md/);
    });

    it('refuses a page with editable subpages without includeChildren and names the count (001-AC2)', async () => {
      const parent = await storage.createPage({ space, parentPath: '', title: 'Folder Parent', kind: 'doc' });
      await storage.createPage({ space, parentPath: 'folder-parent', title: 'Child One', kind: 'doc' });
      await storage.createPage({ space, parentPath: 'folder-parent', title: 'Child Two', kind: 'doc' });

      const res = await callMcp(actorOf(editor), 'delete_page', { id: parent.id });
      expect(res.isError).toBe(true);
      expect(res.text).toContain('2');
      expect(res.text).toContain('includeChildren');
      // Nothing moved.
      expect(await storage.getEntry(parent.id)).toBeDefined();
    });

    it('deletes both subtree shapes as one trash item with includeChildren: true (001-AC3)', async () => {
      // Shape 1: folder/index.md with children.
      const dir = storage.getSpaceDir(space);
      await fs.mkdir(path.join(dir, 'shape-index'), { recursive: true });
      await fs.writeFile(path.join(dir, 'shape-index', 'index.md'), '# Shape Index\n\nBody\n');
      await fs.writeFile(path.join(dir, 'shape-index', 'sub-a.md'), '# Sub A\n');
      await fs.writeFile(path.join(dir, 'shape-index', 'sub-b.md'), '# Sub B\n');
      await storage.scanSpace(space);
      const indexEntry = (await storage.listEntryMetadata(space)).find((e) => e.relPath === 'shape-index/index.md')!;

      const res1 = await callMcp(actorOf(editor), 'delete_page', { id: indexEntry.id, includeChildren: true });
      expect(res1.isError, res1.text).toBe(false);
      expect(res1.structured).toMatchObject({ ok: true, childrenCount: 2, trashItemId: expect.any(String) });
      const [row1] = await query<{ children_count: number }>('SELECT children_count FROM trash_items WHERE id = $1', [res1.structured?.trashItemId]);
      expect(row1.children_count).toBe(2);

      // Shape 2: X.md with sibling X/ folder.
      const leafParent = await storage.createPage({ space, parentPath: '', title: 'Shape Sibling', kind: 'doc' });
      await storage.createPage({ space, parentPath: 'shape-sibling', title: 'Nested One', kind: 'doc' });

      const res2 = await callMcp(actorOf(editor), 'delete_page', { id: leafParent.id, includeChildren: true });
      expect(res2.isError, res2.text).toBe(false);
      expect(res2.structured).toMatchObject({ ok: true, childrenCount: 1, trashItemId: expect.any(String) });
      const [row2] = await query<{ children_count: number }>('SELECT children_count FROM trash_items WHERE id = $1', [res2.structured?.trashItemId]);
      expect(row2.children_count).toBe(1);
    });

    it('returns the same fixed refusal with no count or title when a subpage is closed or viewer-only (001-AC4)', async () => {
      const parent = await storage.createPage({ space, parentPath: '', title: 'Mixed Parent', kind: 'doc' });
      const secret = await storage.createPage({ space, parentPath: 'mixed-parent', title: 'Top Secret Child', kind: 'doc' });
      const readOnlyChild = await storage.createPage({ space, parentPath: 'mixed-parent', title: 'Read Only Child', kind: 'doc' });
      await pageAccess.setAccess(admin, await storage.requireEntry(secret.id), 'restricted', []);
      await pageAccess.setAccess(admin, await storage.requireEntry(readOnlyChild.id), 'restricted', [{ userId: editor.id, role: 'viewer' }]);

      const withoutFlag = await callMcp(actorOf(editor), 'delete_page', { id: parent.id });
      const withFlag = await callMcp(actorOf(editor), 'delete_page', { id: parent.id, includeChildren: true });
      expect(withoutFlag.isError).toBe(true);
      expect(withFlag.isError).toBe(true);
      expect(withoutFlag.text).toBe(withFlag.text);
      expect(withoutFlag.text).not.toMatch(/\d/);
      expect(withoutFlag.text).not.toContain('Top Secret');
      expect(withoutFlag.text).not.toContain('Read Only');
      expect(await storage.getEntry(parent.id)).toBeDefined();
      expect(await storage.getEntry(secret.id)).toBeDefined();
    });

    it('refuses deleting the space root (index.md and root README.md) (001-AC5)', async () => {
      const rootEntry = (await storage.listEntryMetadata(space)).find((e) => e.isIndex && e.dirPath === '')!;
      const resIndex = await callMcp(actorOf(admin), 'delete_page', { id: rootEntry.id });
      expect(resIndex.isError).toBe(true);
      expect(await storage.getEntry(rootEntry.id)).toBeDefined();

      // A space whose root is README.md.
      const readmeSpace = (await storage.createSpace(`Readme Root ${Date.now()}`, admin.id)).slug;
      createdSpaces.push(readmeSpace);
      await authStore.setMembership(readmeSpace, admin.id, 'admin');
      const dir = storage.getSpaceDir(readmeSpace);
      await fs.unlink(path.join(dir, 'index.md'));
      await fs.writeFile(path.join(dir, 'README.md'), '# Readme Home\n');
      await storage.scanSpace(readmeSpace);
      const readmeRoot = (await storage.listEntryMetadata(readmeSpace)).find((e) => e.isIndex && e.dirPath === '')!;
      expect(readmeRoot.relPath).toBe('README.md');

      const resReadme = await callMcp(actorOf(admin), 'delete_page', { id: readmeRoot.id });
      expect(resReadme.isError).toBe(true);
      expect(await storage.getEntry(readmeRoot.id)).toBeDefined();
    });

    it('enforces scope, role, confinement, public site, .agent, and demo guards (001-AC7, 001-AC8)', async () => {
      const target = await storage.createPage({ space, parentPath: '', title: 'Guarded Delete', kind: 'doc' });
      const pubPage = await storage.createPage({ space: publicSpace, parentPath: '', title: 'Public Doc', kind: 'doc' });
      const agentPage = await storage.createPage({ space, parentPath: '.agent', title: 'Agent Rule', kind: 'doc' });
      const dir = storage.getSpaceDir(space);
      await fs.writeFile(path.join(dir, '.agent', 'index.md'), '# Agent Root\n');
      await storage.scanSpace(space);
      const agentRoot = (await storage.listEntryMetadata(space)).find((e) => e.relPath === '.agent/index.md')!;

      // Read-only token, viewer, confined outside space, public actor, non-admin on .agent.
      expect((await callMcp(actorOf(editor, ['read']), 'delete_page', { id: target.id })).isError).toBe(true);
      expect((await callMcp(actorOf(viewer), 'delete_page', { id: target.id })).isError).toBe(true);
      expect((await callMcp(actorOf(editor, ['read', 'write'], { confineSpace: otherSpace }), 'delete_page', { id: target.id })).text).toBe('page not found');
      expect((await callMcp(actorOf(viewer, ['read', 'write'], { publicSpace }), 'delete_page', { id: pubPage.id })).isError).toBe(true);
      expect((await callMcp(actorOf(editor), 'delete_page', { id: agentPage.id })).text).toBe('page not found');

      // Demo account deleting .agent root.
      const prevMode = process.env.FOLIO_DEMO_MODE;
      const prevAccounts = process.env.FOLIO_DEMO_ACCOUNTS;
      try {
        process.env.FOLIO_DEMO_MODE = '1';
        process.env.FOLIO_DEMO_ACCOUNTS = JSON.stringify([{ email: admin.email, password: 'x', name: admin.name }]);
        __resetDemoConfigForTests();
        const demoRes = await callMcp(actorOf(admin), 'delete_page', { id: agentRoot.id });
        expect(demoRes.isError).toBe(true);
        expect(demoRes.text).toMatch(/public demo/i);
      } finally {
        if (prevMode === undefined) delete process.env.FOLIO_DEMO_MODE;
        else process.env.FOLIO_DEMO_MODE = prevMode;
        if (prevAccounts === undefined) delete process.env.FOLIO_DEMO_ACCOUNTS;
        else process.env.FOLIO_DEMO_ACCOUNTS = prevAccounts;
        __resetDemoConfigForTests();
      }

      // Annotations, classification, hardened Agent approval (001-AC8).
      const tools = await listToolsFor(actorOf(editor));
      const delTool = tools.find((t) => t.name === 'delete_page');
      expect(delTool?.annotations).toEqual({ readOnlyHint: false, destructiveHint: true, idempotentHint: true, openWorldHint: false });
      expect(MCP_WRITE_TOOL_NAMES.has('delete_page')).toBe(true);
      expect(REVIEW_REFUSED_TOOL_NAMES.has('delete_page')).toBe(true);
      expect(isDeleteTool('delete_page')).toBe(true);
      expect(createHardening({ runMode: 'agent', serverSecrets: [] }).needsApproval('delete_page')).toBe(true);
      expect(createHardening({ runMode: 'ask', serverSecrets: [] }).needsApproval('delete_page')).toBe(false);
    });

    it('re-checks subtree and root on the fresh entry inside storage.deletePage lock (001-AC21)', async () => {
      const parent = await storage.createPage({ space, parentPath: '', title: 'Lock Check Parent', kind: 'doc' });
      await storage.createPage({ space, parentPath: 'lock-check-parent', title: 'Lock Check Child', kind: 'doc' });

      let seenChildren = -1;
      await expect(
        storage.deletePage(parent.id, editor.id, async (fresh) => {
          seenChildren = await storage.countPageChildren(fresh);
          throw new Error('stop-in-check');
        }),
      ).rejects.toThrow('stop-in-check');
      expect(seenChildren).toBe(1);

      const rootEntry = (await storage.listEntryMetadata(space)).find((e) => e.isIndex && e.dirPath === '')!;
      await expect(storage.deletePage(rootEntry.id, admin.id, async () => {})).rejects.toThrow(/root/i);
    });
  });

  // -------------------------------------------------------------------------
  // rename_page + shared per-kind rename + undo
  // -------------------------------------------------------------------------

  describe('rename_page', () => {
    it('validates title vs slug exclusivity and trims empty values (001-AC9, 001-AC11)', async () => {
      const doc = await storage.createPage({ space, parentPath: '', title: 'Valid Target', kind: 'doc' });
      expect((await callMcp(actorOf(editor), 'rename_page', { id: doc.id })).isError).toBe(true);
      expect((await callMcp(actorOf(editor), 'rename_page', { id: doc.id, title: 'A', slug: 'a' })).isError).toBe(true);
      expect((await callMcp(actorOf(editor), 'rename_page', { id: doc.id, title: '   \n  ' })).isError).toBe(true);
      expect((await callMcp(actorOf(editor), 'rename_page', { id: doc.id, slug: '   ' })).isError).toBe(true);
    });

    it('renames doc (auto-slug vs custom slug), table, form (restricted paired table skipped), artifact, canvas, base, board and refuses pdf/root (001-AC9, 001-AC22, 001-AC23)', async () => {
      const rootEntry = (await storage.listEntryMetadata(space)).find((e) => e.isIndex && e.dirPath === '')!;
      const rootRes = await callMcp(actorOf(admin), 'rename_page', { id: rootEntry.id, title: 'Blocked Root Title' });
      expect(rootRes.isError).toBe(true);
      expect(rootRes.text).toMatch(/space root/i);

      // Doc with auto-derived slug follows the new title.
      const autoDoc = await storage.createPage({ space, parentPath: '', title: 'Original Auto', kind: 'doc' });
      const renamedAuto = await callMcp(actorOf(editor), 'rename_page', { id: autoDoc.id, title: 'Updated Auto' });
      expect(renamedAuto.isError, renamedAuto.text).toBe(false);
      expect(renamedAuto.structured).toMatchObject({ title: 'Updated Auto', path: 'updated-auto.md' });

      // Doc with custom slug keeps its slug.
      const customDoc = await storage.createPage({ space, parentPath: '', title: 'Custom Slug Doc', kind: 'doc' });
      await collab.renamePageSlug(customDoc.id, 'pinned-slug', { name: editor.name, email: editor.email });
      const renamedCustom = await callMcp(actorOf(editor), 'rename_page', { id: customDoc.id, title: 'Renamed Custom' });
      expect(renamedCustom.isError, renamedCustom.text).toBe(false);
      expect(renamedCustom.structured).toMatchObject({ title: 'Renamed Custom', path: 'pinned-slug.md' });

      // Doc missing H1 renamed to its current title adds the H1 with no history and no audit.
      const dir = storage.getSpaceDir(space);
      await fs.writeFile(path.join(dir, 'no-heading.md'), 'Just body text.\n');
      await storage.scanSpace(space);
      const noH1 = (await storage.listEntryMetadata(space)).find((e) => e.relPath === 'no-heading.md')!;
      const changesBefore = await listPageChanges(editor.id, space, 20);
      const sameTitleRes = await callMcp(actorOf(editor), 'rename_page', { id: noH1.id, title: noH1.title });
      expect(sameTitleRes.isError, sameTitleRes.text).toBe(false);
      expect(await fs.readFile(path.join(dir, 'no-heading.md'), 'utf8')).toContain(`# ${noH1.title}`);
      const changesAfter = await listPageChanges(editor.id, space, 20);
      expect(changesAfter.filter((c) => c.pageId === noH1.id)).toHaveLength(changesBefore.filter((c) => c.pageId === noH1.id).length);
      const sameAudit = await query("SELECT 1 FROM audit_log WHERE action = 'page.renamed' AND target = $1", [noH1.id]);
      expect(sameAudit).toHaveLength(0);

      // Table rename + undo.
      const table = await storage.createPage({ space, parentPath: '', title: 'Old Table', kind: 'table' });
      const renamedTable = await callMcp(actorOf(editor), 'rename_page', { id: table.id, title: 'New Table' });
      expect(renamedTable.isError, renamedTable.text).toBe(false);
      expect(renamedTable.structured?.title).toBe('New Table');

      // Form + paired table: when paired table is restricted to admin, editor renames form alone.
      const form = await storage.createPage({ space, parentPath: '', title: 'Survey Form', kind: 'form' });
      const formDoc = await storage.readFreshFormDoc(form.id);
      const pairedTable = (await storage.resolvePairedTableEntry(await storage.requireEntry(form.id), formDoc.table))!;
      await pageAccess.setAccess(admin, pairedTable, 'restricted', []);
      const renamedForm = await callMcp(actorOf(editor), 'rename_page', { id: form.id, title: 'Survey Form v2' });
      expect(renamedForm.isError, renamedForm.text).toBe(false);
      expect((await storage.requireEntry(form.id)).title).toBe('Survey Form v2');
      expect((await storage.requireEntry(pairedTable.id)).title).toBe('Survey Form');

      // Artifact rename + undo (001-AC22: undo restores artifact title instead of calling setBoardTitle).
      const artifact = (
        await createArtifact(
          space,
          { parentPath: '', title: 'Old Widget', html: '<!doctype html><html><body>Hi</body></html>' },
          { id: editor.id, name: editor.name, email: editor.email },
        )
      ).page;
      const renamedArtifact = await callMcp(actorOf(editor), 'rename_page', { id: artifact.id, title: 'New Widget' });
      expect(renamedArtifact.isError, renamedArtifact.text).toBe(false);
      expect(renamedArtifact.structured?.title).toBe('New Widget');

      // Board rename + undo.
      const board = await storage.createPage({ space, parentPath: '', title: 'Old Board', kind: 'board' });
      const renamedBoard = await callMcp(actorOf(editor), 'rename_page', { id: board.id, title: 'New Board' });
      expect(renamedBoard.isError, renamedBoard.text).toBe(false);
      expect(renamedBoard.structured?.title).toBe('New Board');

      // Canvas and base rename by file (records page.slug + page.slug_changed).
      await fs.writeFile(path.join(dir, 'Old Map.canvas'), JSON.stringify({ nodes: [], edges: [] }));
      await fs.writeFile(path.join(dir, 'Old View.base'), 'views:\n  - type: table\n    name: All\n');
      await fs.writeFile(path.join(dir, 'manual.pdf'), '%PDF-1.4\n');
      await storage.scanSpace(space);
      const entries = await storage.listEntryMetadata(space);
      const canvasEntry = entries.find((e) => e.relPath === 'Old Map.canvas')!;
      const baseEntry = entries.find((e) => e.relPath === 'Old View.base')!;
      const pdfEntry = entries.find((e) => e.relPath === 'manual.pdf')!;

      const renamedCanvas = await callMcp(actorOf(editor), 'rename_page', { id: canvasEntry.id, title: 'New Map' });
      expect(renamedCanvas.isError, renamedCanvas.text).toBe(false);
      expect(renamedCanvas.structured?.path).toBe('New Map.canvas');

      const renamedBase = await callMcp(actorOf(editor), 'rename_page', { id: baseEntry.id, title: 'New View' });
      expect(renamedBase.isError, renamedBase.text).toBe(false);
      expect(renamedBase.structured?.path).toBe('New View.base');

      // PDF refused with hint to use slug.
      const pdfRes = await callMcp(actorOf(editor), 'rename_page', { id: pdfEntry.id, title: 'Guide' });
      expect(pdfRes.isError).toBe(true);
      expect(pdfRes.text).toMatch(/slug/i);

      // Undo restores title for doc (without changing slug), table, form, artifact, board (001-AC22).
      const history = await listPageChanges(editor.id, space, 20);
      for (const [pageId, expectedTitle, expectedPath] of [
        [autoDoc.id, 'Original Auto', 'updated-auto.md'],
        [table.id, 'Old Table', undefined],
        [form.id, 'Survey Form', undefined],
        [artifact.id, 'Old Widget', undefined],
        [board.id, 'Old Board', undefined],
      ] as const) {
        const change = history.find((c) => c.action === 'page.rename' && c.pageId === pageId);
        expect(change, `page.rename change for ${pageId}`).toBeDefined();
        const undone = await undoPageChange(editor, space, change!.id, false);
        expect(undone.page?.title).toBe(expectedTitle);
        if (expectedPath) expect(undone.page?.path).toBe(expectedPath);
      }

      // Audit checks (001-AC23).
      const renamedAudit = await query<{ meta: { source?: string; tool?: string } }>(
        "SELECT meta FROM audit_log WHERE action = 'page.renamed' AND target = $1",
        [autoDoc.id],
      );
      expect(renamedAudit.some((a) => a.meta.source === 'mcp' && a.meta.tool === 'rename_page')).toBe(true);
      const slugAudit = await query<{ meta: { source?: string; tool?: string } }>(
        "SELECT meta FROM audit_log WHERE action = 'page.slug_changed' AND target = $1",
        [canvasEntry.id],
      );
      expect(slugAudit.some((a) => a.meta.source === 'mcp' && a.meta.tool === 'rename_page')).toBe(true);
    });

    it('renames slug, rewrites backlinks in one commit, rejects collisions/invalid/root, and no-ops unchanged slug (001-AC10, 001-AC12)', async () => {
      const target = await storage.createPage({ space, parentPath: '', title: 'Slug Source', kind: 'doc' });
      const sibling = await storage.createPage({ space, parentPath: '', title: 'Taken Name', kind: 'doc' });
      const linker = await storage.createPage({ space, parentPath: '', title: 'Linker Doc', kind: 'doc' }, { docBody: '# Linker Doc\n\nSee [target](./slug-source.md).\n' });

      const renamed = await callMcp(actorOf(editor), 'rename_page', { id: target.id, slug: 'slug-renamed' });
      expect(renamed.isError, renamed.text).toBe(false);
      expect(renamed.structured?.path).toBe('slug-renamed.md');
      expect(await storage.readFreshDocBody(linker.id)).toContain('slug-renamed.md');

      // Collision and invalid slug fail without moving.
      expect((await callMcp(actorOf(editor), 'rename_page', { id: target.id, slug: 'taken-name' })).isError).toBe(true);
      expect((await callMcp(actorOf(editor), 'rename_page', { id: target.id, slug: 'BAD SLUG!' })).isError).toBe(true);
      expect((await storage.requireEntry(target.id)).relPath).toBe('slug-renamed.md');
      expect(sibling.id).toBeTruthy();

      // Unchanged slug: no commit, no history entry, no audit event.
      const beforeSha = (await execFileAsync('git', ['-C', storage.getSpaceDir(space), 'rev-parse', 'HEAD'])).stdout.trim();
      const beforeHistory = (await listPageChanges(editor.id, space, 20)).filter((c) => c.pageId === target.id && c.action === 'page.slug').length;
      const beforeAudit = (await query("SELECT 1 FROM audit_log WHERE action = 'page.slug_changed' AND target = $1", [target.id])).length;
      const noop = await callMcp(actorOf(editor), 'rename_page', { id: target.id, slug: 'slug-renamed' });
      expect(noop.isError, noop.text).toBe(false);
      const afterSha = (await execFileAsync('git', ['-C', storage.getSpaceDir(space), 'rev-parse', 'HEAD'])).stdout.trim();
      expect(afterSha).toBe(beforeSha);
      expect((await listPageChanges(editor.id, space, 20)).filter((c) => c.pageId === target.id && c.action === 'page.slug')).toHaveLength(beforeHistory);
      expect(await query("SELECT 1 FROM audit_log WHERE action = 'page.slug_changed' AND target = $1", [target.id])).toHaveLength(beforeAudit);

      // Root slug refused, including when the entry becomes root between first read and locked re-read.
      const rootEntry = (await storage.listEntryMetadata(space)).find((e) => e.isIndex && e.dirPath === '')!;
      expect((await callMcp(actorOf(admin), 'rename_page', { id: rootEntry.id, slug: 'moved-root' })).isError).toBe(true);

      // Re-read root refusal inside renamePageSlug, renameDocDirect and applyH1Rename.
      const freshSpace = (await storage.createSpace(`Root Guard ${Date.now()}`, admin.id)).slug;
      createdSpaces.push(freshSpace);
      await authStore.setMembership(freshSpace, admin.id, 'admin');
      const freshRoot = (await storage.listEntryMetadata(freshSpace)).find((e) => e.isIndex && e.dirPath === '')!;

      // Direct path refuses space root when refuseSpaceRoot: true, and allows it for web (default).
      await expect(storage.renameDocDirect(freshRoot.id, 'Blocked', { refuseSpaceRoot: true })).rejects.toThrow(/space root/i);
      const webRenamed = await storage.renameDocDirect(freshRoot.id, 'Web Space Name');
      expect(webRenamed.title).toBe('Web Space Name');

      // Live Y.Doc path refuses space root when refuseSpaceRoot: true, and allows it for web (default).
      const nodeRequire = createRequire(import.meta.url);
      const ywsUtils = nodeRequire('y-websocket/bin/utils') as { docs: Map<string, Y.Doc> };
      const liveDoc = new Y.Doc();
      liveDoc.getText('content').insert(0, '# Web Space Name\n\nBody\n');
      ywsUtils.docs.set(freshRoot.id, liveDoc);
      try {
        await expect(collab.applyH1Rename(freshRoot.id, 'Blocked Live', { refuseSpaceRoot: true })).rejects.toThrow(/space root/i);
        expect(await collab.applyH1Rename(freshRoot.id, 'Web Live Space Name')).toBe(true);
        expect((await storage.requireEntry(freshRoot.id)).title).toBe('Web Live Space Name');
      } finally {
        ywsUtils.docs.delete(freshRoot.id);
      }

      // renamePageSlug re-read check: first read is non-root, locked re-read returns root -> refused.
      const raceSpace = (await storage.createSpace(`Slug Race ${Date.now()}`, admin.id)).slug;
      createdSpaces.push(raceSpace);
      const raceRoot = (await storage.listEntryMetadata(raceSpace)).find((e) => e.isIndex && e.dirPath === '')!;
      const leaf = await storage.createPage({ space: raceSpace, parentPath: '', title: 'Leaf', kind: 'doc' });
      const origAbs = raceRoot.absPath;
      // Interpose right after the pre-lock read (which saw non-root `leaf.md`) and before the locked re-read.
      const lockSpy = vi.spyOn(redisMod, 'withSpaceLock').mockImplementationOnce(async (_s, fn) => {
        await query('DELETE FROM pages_index WHERE id = $1', [raceRoot.id]);
        await query("UPDATE pages_index SET path = 'index.md', is_index = true WHERE id = $1", [leaf.id]);
        return fn();
      });
      try {
        await expect(storage.renamePageSlug(leaf.id, 'after-race')).rejects.toThrow(/space root/i);
      } finally {
        lockSpy.mockRestore();
      }
      expect(await fs.stat(origAbs)).toBeTruthy();

      // Role, scope, confinement, public site, demo .agent root (001-AC12).
      expect((await callMcp(actorOf(editor, ['read']), 'rename_page', { id: target.id, title: 'No Scope' })).isError).toBe(true);
      expect((await callMcp(actorOf(viewer), 'rename_page', { id: target.id, title: 'No Role' })).isError).toBe(true);
      expect((await callMcp(actorOf(editor, ['read', 'write'], { confineSpace: otherSpace }), 'rename_page', { id: target.id, title: 'Confined' })).text).toBe('page not found');
      const pubDoc = await storage.createPage({ space: publicSpace, parentPath: '', title: 'Pub Rename', kind: 'doc' });
      expect((await callMcp(actorOf(viewer, ['read', 'write'], { publicSpace }), 'rename_page', { id: pubDoc.id, title: 'No Pub' })).isError).toBe(true);

      const agentRootDir = path.join(storage.getSpaceDir(space), '.agent');
      await fs.mkdir(agentRootDir, { recursive: true });
      await fs.writeFile(path.join(agentRootDir, 'index.md'), '# Agent Root\n');
      await storage.scanSpace(space);
      const agentRoot = (await storage.listEntryMetadata(space)).find((e) => e.relPath === '.agent/index.md')!;
      const prevMode = process.env.FOLIO_DEMO_MODE;
      const prevAccounts = process.env.FOLIO_DEMO_ACCOUNTS;
      try {
        process.env.FOLIO_DEMO_MODE = '1';
        process.env.FOLIO_DEMO_ACCOUNTS = JSON.stringify([{ email: admin.email, password: 'x', name: admin.name }]);
        __resetDemoConfigForTests();
        const demoTitle = await callMcp(actorOf(admin), 'rename_page', { id: agentRoot.id, title: 'Renamed Agent' });
        expect(demoTitle.isError).toBe(true);
        expect(demoTitle.text).toMatch(/public demo/i);
        const demoSlug = await callMcp(actorOf(admin), 'rename_page', { id: agentRoot.id, slug: 'agent-moved' });
        expect(demoSlug.isError).toBe(true);
        expect(demoSlug.text).toMatch(/public demo/i);
      } finally {
        if (prevMode === undefined) delete process.env.FOLIO_DEMO_MODE;
        else process.env.FOLIO_DEMO_MODE = prevMode;
        if (prevAccounts === undefined) delete process.env.FOLIO_DEMO_ACCOUNTS;
        else process.env.FOLIO_DEMO_ACCOUNTS = prevAccounts;
        __resetDemoConfigForTests();
      }
    });
  });

  // -------------------------------------------------------------------------
  // Review mode (001-AC6)
  // -------------------------------------------------------------------------

  describe('review mode', () => {
    it('refuses delete_page and rename_page in review mode and hides invisible targets (001-AC6)', async () => {
      const reviewSpace = (await storage.createSpace(`Review Crud ${Date.now()}`, admin.id)).slug;
      createdSpaces.push(reviewSpace);
      await authStore.setMembership(reviewSpace, admin.id, 'admin');
      await authStore.setMembership(reviewSpace, editor.id, 'editor');
      await proposals.setAgentWriteMode(reviewSpace, 'review');

      const openDoc = await storage.createPage({ space: reviewSpace, parentPath: '', title: 'Open In Review', kind: 'doc' });
      const hiddenDoc = await storage.createPage({ space: reviewSpace, parentPath: '', title: 'Hidden In Review', kind: 'doc' });
      await pageAccess.setAccess(admin, await storage.requireEntry(hiddenDoc.id), 'restricted', []);

      // Visible targets get the review refusal and nothing moves.
      const delRefused = await callMcp(actorOf(editor), 'delete_page', { id: openDoc.id });
      expect(delRefused.isError).toBe(true);
      expect(delRefused.text).toMatch(/review/i);
      const renRefused = await callMcp(actorOf(editor), 'rename_page', { id: openDoc.id, title: 'Blocked' });
      expect(renRefused.isError).toBe(true);
      expect(renRefused.text).toMatch(/review/i);
      expect((await storage.requireEntry(openDoc.id)).title).toBe('Open In Review');

      // Hidden page answers "page not found", same as nonexistent id, for delete_page, rename_page and move_page.
      for (const [tool, args] of [
        ['delete_page', { id: hiddenDoc.id }],
        ['rename_page', { id: hiddenDoc.id, title: 'Probe' }],
        ['move_page', { id: hiddenDoc.id, parentPath: '' }],
      ] as const) {
        const res = await callMcp(actorOf(editor), tool, args);
        expect(res.isError, tool).toBe(true);
        expect(res.text, tool).toBe('page not found');
      }

      // Private review space answers "space not found" to outsider for rename_tag and create_board.
      expect((await callMcp(actorOf(outsider), 'rename_tag', { space: reviewSpace, from: 'a', to: 'b' })).text).toBe('space not found');
      expect(
        (
          await callMcp(actorOf(outsider), 'create_board', {
            space: reviewSpace,
            parentPath: '',
            title: 'Probe',
            sketch: { nodes: [{ id: 'a', type: 'rectangle', label: 'A', x: 0, y: 0 }] },
          })
        ).text,
      ).toBe('space not found');
    });
  });

  // -------------------------------------------------------------------------
  // create_space (001-AC15)
  // -------------------------------------------------------------------------

  describe('create_space', () => {
    it('creates an empty space with starter templates in caller language, makes caller admin, and enforces guards (001-AC15, 001-AC23)', async () => {
      expect(REVIEW_DIRECT_TOOL_NAMES.has('create_space')).toBe(true);

      const res = await callMcp(actorOf(editor), 'create_space', { name: `MCP Space ${Date.now()}` });
      expect(res.isError, res.text).toBe(false);
      const slug = String(res.structured?.slug);
      createdSpaces.push(slug);
      expect(res.structured).toMatchObject({ slug, myRole: 'admin' });
      expect(await authStore.getMembershipRole(slug, editor.id)).toBe('admin');

      // Starter templates created in caller's language (fr).
      const templates = await callMcp(actorOf(editor), 'list_templates', { space: slug });
      expect(templates.isError, templates.text).toBe(false);
      expect((templates.structured?.templates as unknown[]).length).toBeGreaterThanOrEqual(3);

      // Audit event.
      const audit = await query<{ meta: { source?: string; tool?: string } }>(
        "SELECT meta FROM audit_log WHERE action = 'space.created' AND target = $1",
        [slug],
      );
      expect(audit.some((a) => a.meta.source === 'mcp' && a.meta.tool === 'create_space')).toBe(true);

      // Refused for read token, confined actor, public actor, and demo mode (even for non-demo account).
      expect((await callMcp(actorOf(editor, ['read']), 'create_space', { name: 'Read Denied' })).isError).toBe(true);
      expect((await callMcp(actorOf(editor, ['read', 'write'], { confineSpace: space }), 'create_space', { name: 'Confined Denied' })).isError).toBe(true);
      expect((await callMcp(actorOf(viewer, ['read', 'write'], { publicSpace }), 'create_space', { name: 'Public Denied' })).isError).toBe(true);

      const prevMode = process.env.FOLIO_DEMO_MODE;
      try {
        process.env.FOLIO_DEMO_MODE = '1';
        __resetDemoConfigForTests();
        const demoRes = await callMcp(actorOf(editor), 'create_space', { name: 'Demo Denied' });
        expect(demoRes.isError).toBe(true);
        expect(demoRes.text).toMatch(/public demo/i);
      } finally {
        if (prevMode === undefined) delete process.env.FOLIO_DEMO_MODE;
        else process.env.FOLIO_DEMO_MODE = prevMode;
        __resetDemoConfigForTests();
      }
    });
  });

  // -------------------------------------------------------------------------
  // resolve_comment (001-AC16)
  // -------------------------------------------------------------------------

  describe('resolve_comment', () => {
    it('resolves and reopens threads for starter or moderator, hides invisible pages, works in review mode (001-AC16, 001-AC23)', async () => {
      expect(REVIEW_DIRECT_TOOL_NAMES.has('resolve_comment')).toBe(true);

      const reviewSpace = (await storage.createSpace(`Comment Review ${Date.now()}`, admin.id)).slug;
      createdSpaces.push(reviewSpace);
      await authStore.setMembership(reviewSpace, admin.id, 'admin');
      await authStore.setMembership(reviewSpace, editor.id, 'editor');
      await authStore.setMembership(reviewSpace, viewer.id, 'viewer');
      await proposals.setAgentWriteMode(reviewSpace, 'review');

      const doc = await storage.createPage({ space: reviewSpace, parentPath: '', title: 'Commented Doc', kind: 'doc' }, { docBody: '# Commented Doc\n\nAlpha beta gamma.\n' });
      const hidden = await storage.createPage({ space: reviewSpace, parentPath: '', title: 'Hidden Commented', kind: 'doc' }, { docBody: '# Hidden Commented\n\nSecret text.\n' });
      await pageAccess.setAccess(admin, await storage.requireEntry(hidden.id), 'restricted', []);

      const viewerThread = await comments.createThread(doc.id, viewer.id, { ...(await collab.anchorQuote(doc.id, 'Alpha'))!, body: 'Check this' });
      const editorThread = await comments.createThread(doc.id, editor.id, { ...(await collab.anchorQuote(doc.id, 'beta'))!, body: 'Also this' });
      const hiddenThread = await comments.createThread(hidden.id, admin.id, { ...(await collab.anchorQuote(hidden.id, 'Secret'))!, body: 'Private note' });

      // Read token refused.
      expect((await callMcp(actorOf(viewer, ['read']), 'resolve_comment', { threadId: viewerThread.id, status: 'resolved' })).isError).toBe(true);

      // Viewer who is NOT the starter cannot resolve editor's thread.
      expect((await callMcp(actorOf(viewer), 'resolve_comment', { threadId: editorThread.id, status: 'resolved' })).isError).toBe(true);

      // Starter (viewer) resolves their own thread directly even in review mode.
      const resolved = await callMcp(actorOf(viewer), 'resolve_comment', { threadId: viewerThread.id, status: 'resolved' });
      expect(resolved.isError, resolved.text).toBe(false);
      expect((resolved.structured?.thread as { status?: string })?.status).toBe('resolved');

      // Moderator (editor) reopens viewer's thread.
      const reopened = await callMcp(actorOf(editor), 'resolve_comment', { threadId: viewerThread.id, status: 'open' });
      expect(reopened.isError, reopened.text).toBe(false);
      expect((reopened.structured?.thread as { status?: string })?.status).toBe('open');

      // Hidden page or outside confined space -> "comment thread not found".
      expect((await callMcp(actorOf(editor), 'resolve_comment', { threadId: hiddenThread.id, status: 'resolved' })).text).toBe('comment thread not found');
      expect((await callMcp(actorOf(editor, ['read', 'write'], { confineSpace: otherSpace }), 'resolve_comment', { threadId: viewerThread.id, status: 'resolved' })).text).toBe('comment thread not found');

      // Public actor refused.
      expect((await callMcp(actorOf(viewer, ['read', 'write'], { publicSpace }), 'resolve_comment', { threadId: viewerThread.id, status: 'resolved' })).isError).toBe(true);

      // Audit event recorded.
      const audit = await query<{ meta: { source?: string; tool?: string; status?: string } }>(
        "SELECT meta FROM audit_log WHERE action = 'comment.thread_status' AND target = $1",
        [doc.id],
      );
      expect(audit.some((a) => a.meta.source === 'mcp' && a.meta.tool === 'resolve_comment' && a.meta.status === 'resolved')).toBe(true);
    });
  });
});
