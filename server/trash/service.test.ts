/**
 * Trash round — server/trash/service.ts (+ the deletePage hook in
 * server/storage.ts), tested directly against a real PG test schema and the
 * real filesystem, same pattern as server/access/routes.test.ts (no HTTP
 * harness in this codebase — the exported functions carry the authorization
 * themselves).
 *
 * These tests exercise the REAL data/.trash directory (deletePage's own
 * target), so every space they create carries a unique run prefix and the
 * afterAll sweep removes exactly those stamp directories whose contents
 * belong to this run's spaces — pre-existing trash content on the machine
 * is never touched (repo rule: agents must not disturb the owner's data).
 */
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { execFile } from 'node:child_process';
import * as fs from 'node:fs/promises';
import * as os from 'node:os';
import * as path from 'node:path';
import { promisify } from 'node:util';
import { setUpTestSchema, deleteTestSpace, allowDelete } from '../db/testSchema.js';
import * as storage from '../storage.js';
import * as authStore from '../auth/store.js';
import * as gitSync from '../gitSync.js';
import * as git from '../git.js';
import * as pool from '../db/pool.js';
import { query, queryOne } from '../db/pool.js';
import type { User } from '../../shared/contracts.js';
import { emptyTrash, getTrashSettings, listTrash, purgeTrashItem, restoreTrashItem, setTrashRetention, type TrashRow } from './service.js';
import { getTrashRoot } from './paths.js';
import { translitSlug } from '../translit.js';
import * as gitCredentials from '../gitCredentials.js';
import * as redis from '../db/redis.js';
import { __setCredentialsFileForTests, hasSpaceToken, removeSpaceToken, setSpaceToken } from '../gitCredentials.js';
import { getAgentWriteMode, setAgentWriteMode } from '../proposals.js';
import { setJournal } from '../journal.js';

git.__allowLocalRepoPathsForTests();
const run = promisify(execFile);
const RUN = `trash-svc-${Date.now().toString(36)}`;
const createdSlugs = new Set<string>();
const tmpDirs: string[] = [];

async function makeSpace(name: string) {
  const info = await storage.createSpace(`${RUN} ${name}`, null);
  createdSlugs.add(info.slug);
  return info;
}

async function rowForPage(pageId: string): Promise<TrashRow | undefined> {
  return queryOne<TrashRow>('SELECT * FROM trash_items WHERE page_id = $1', [pageId]);
}

async function pathExists(p: string): Promise<boolean> {
  try {
    await fs.access(p);
    return true;
  } catch {
    return false;
  }
}

/** Removes ONLY this run's stamp dirs from the real data/.trash: a stamp is swept iff every space-level child belongs to a space this run created. */
async function sweepOwnTrashStamps(): Promise<void> {
  const root = getTrashRoot();
  let stamps: string[] = [];
  try {
    stamps = await fs.readdir(root);
  } catch {
    return;
  }
  for (const stamp of stamps) {
    const stampAbs = path.join(root, stamp);
    let children: string[] = [];
    try {
      children = await fs.readdir(stampAbs);
    } catch {
      continue; // a file, or vanished concurrently — not ours to judge
    }
    if (children.length > 0 && children.every((c) => createdSlugs.has(c))) {
      await fs.rm(stampAbs, { recursive: true, force: true }).catch(() => {});
    }
  }
}

let credsDir: string;
/** A token still in the file of 0.4.17: removing it has to rewrite that file, which a test can make fail. */
async function leaveTokenInFile(slug: string, token: string): Promise<void> {
  await fs.writeFile(path.join(credsDir, 'git-credentials.json'), JSON.stringify({ [slug]: { token } }), { mode: 0o600 });
}

describe('trash service (trash round, real fs + real PG)', () => {
  let teardownSchema: () => Promise<void>;
  let admin: User;

  beforeAll(async () => {
    teardownSchema = await setUpTestSchema();
    admin = await authStore.createUser({ email: `${RUN}-admin@t.local`, name: 'Instance Admin', passwordHash: 'x', isAdmin: true });
    credsDir = await fs.mkdtemp(path.join(os.tmpdir(), `${RUN}-creds-`));
    tmpDirs.push(credsDir);
    __setCredentialsFileForTests(path.join(credsDir, 'git-credentials.json'));
  });

  afterAll(async () => {
    __setCredentialsFileForTests(null);
    for (const slug of createdSlugs) await deleteTestSpace(slug);
    await sweepOwnTrashStamps();
    await teardownSchema();
    await Promise.all(tmpDirs.map((d) => fs.rm(d, { recursive: true, force: true }).catch(() => {})));
  });

  // -----------------------------------------------------------------------
  // deletePage hook + doc restore
  // -----------------------------------------------------------------------

  it('deleting a doc records a trash row (kind/path/title/deleted_by) and moves the file into data/.trash', async () => {
    const sp = await makeSpace('doc-basic');
    const page = await storage.createPage({ space: sp.slug, parentPath: '', title: 'Alpha', kind: 'doc' });
    await storage.deletePage(page.id, admin.id, allowDelete);

    const row = await rowForPage(page.id);
    expect(row).toBeDefined();
    expect(row!.kind).toBe('doc');
    expect(row!.space_slug).toBe(sp.slug);
    expect(row!.orig_path).toBe(page.path);
    expect(row!.title).toBe('Alpha');
    expect(row!.deleted_by).toBe(admin.id);
    expect(row!.children_count).toBe(0);
    expect(row!.payload).toBeNull();

    // the file left the space and landed at the recorded trash path
    expect(await pathExists(path.join(storage.getSpaceDir(sp.slug), page.path))).toBe(false);
    expect(await pathExists(path.join(getTrashRoot(), row!.trash_path))).toBe(true);
    expect(await storage.getEntry(page.id)).toBeUndefined();

    // and the list surfaces it with the resolved deleter name
    const list = await listTrash(admin, false, { space: sp.slug });
    const item = list.items.find((i) => i.pageId === page.id);
    expect(item).toBeDefined();
    expect(item!.deletedBy).toEqual({ id: admin.id, name: admin.name });
  });

  it('restores a doc to its original path with the same page id, removes the row, and lands a dedicated "docs: restore" commit', async () => {
    const sp = await makeSpace('doc-restore');
    const page = await storage.createPage({ space: sp.slug, parentPath: '', title: 'Beta', kind: 'doc' });
    await storage.deletePage(page.id, admin.id, allowDelete);
    // commit the deletion like prod's quiet-period auto-commit would, so the
    // restore commit below has an actual diff to record
    await gitSync.commitNow(sp.slug, 'docs: update', { name: admin.name, email: admin.email });

    const row = await rowForPage(page.id);
    const res = await restoreTrashItem(admin, row!.id, false);
    expect(res).toEqual({ restoredPath: page.path, pageId: page.id, space: sp.slug, renamed: false });

    const entry = await storage.getEntry(page.id);
    expect(entry?.relPath).toBe(page.path);
    expect(entry?.title).toBe('Beta');
    expect(await rowForPage(page.id)).toBeUndefined();
    expect(await pathExists(path.join(getTrashRoot(), row!.trash_path))).toBe(false);

    const history = await gitSync.getPageHistory(page.id);
    expect(history.some((h) => h.message.includes(`docs: restore ${page.path}`))).toBe(true);
  });

  // -----------------------------------------------------------------------
  // board + table
  // -----------------------------------------------------------------------

  it('board: delete records kind board; restore keeps the folio-id and the svg file', async () => {
    const sp = await makeSpace('board');
    const board = await storage.createPage({ space: sp.slug, parentPath: '', title: 'Whiteboard', kind: 'board' });
    await storage.deletePage(board.id, admin.id, allowDelete);

    const row = await rowForPage(board.id);
    expect(row!.kind).toBe('board');

    const res = await restoreTrashItem(admin, row!.id, false);
    expect(res.renamed).toBe(false);
    const entry = await storage.getEntry(board.id);
    expect(entry?.kind).toBe('board');
    expect(entry?.relPath).toBe(board.path);
    const svg = await storage.readBoardSvg(board.id);
    expect(svg).toContain(`folio-id: ${board.id}`);
  });

  it('table: a .table.md restores with its schema intact (id in frontmatter, default view preserved)', async () => {
    const sp = await makeSpace('table');
    const table = await storage.createPage({
      space: sp.slug,
      parentPath: '',
      title: 'Tracker',
      kind: 'table',
      columns: [{ id: 'name', name: 'Name', type: 'text' }],
    });
    await storage.deletePage(table.id, admin.id, allowDelete);

    const row = await rowForPage(table.id);
    expect(row!.kind).toBe('table');

    const res = await restoreTrashItem(admin, row!.id, false);
    expect(res.restoredPath).toBe(table.path);

    const entry = await storage.getEntry(table.id);
    expect(entry?.kind).toBe('table');
    const doc = await storage.readFreshTableDoc(table.id);
    expect(doc.meta.id).toBe(table.id);
    expect(doc.columns.map((c) => c.id)).toEqual(['name']);
    expect(doc.views[0]?.name).toBe('All records');
  });

  // -----------------------------------------------------------------------
  // directory with children
  // -----------------------------------------------------------------------

  it('folder: deleting an index page trashes the whole directory (children_count) and restore brings the subtree back with the same ids', async () => {
    const sp = await makeSpace('folder');
    const spaceRoot = storage.getSpaceDir(sp.slug);
    await fs.mkdir(path.join(spaceRoot, 'notes'), { recursive: true });
    await fs.writeFile(path.join(spaceRoot, 'notes', 'index.md'), '# Notes\n', 'utf8');
    await storage.scanSpace(sp.slug);
    const child1 = await storage.createPage({ space: sp.slug, parentPath: 'notes', title: 'Child One', kind: 'doc' });
    const child2 = await storage.createPage({ space: sp.slug, parentPath: 'notes', title: 'Child Two', kind: 'doc' });
    const indexEntry = (await storage.listEntries(sp.slug)).find((e) => e.relPath === 'notes/index.md')!;

    await storage.deletePage(indexEntry.id, admin.id, allowDelete);
    const row = await rowForPage(indexEntry.id);
    expect(row!.kind).toBe('folder');
    expect(row!.orig_path).toBe('notes');
    expect(row!.title).toBe('Notes');
    expect(row!.children_count).toBe(2);
    expect(await storage.getEntry(child1.id)).toBeUndefined();

    const res = await restoreTrashItem(admin, row!.id, false);
    expect(res).toMatchObject({ restoredPath: 'notes', renamed: false, pageId: indexEntry.id });

    const after = await storage.listEntries(sp.slug);
    expect(after.find((e) => e.relPath === 'notes/index.md')?.id).toBe(indexEntry.id);
    expect(after.find((e) => e.relPath === child1.path)?.id).toBe(child1.id);
    expect(after.find((e) => e.relPath === child2.path)?.id).toBe(child2.id);
  });

  // -----------------------------------------------------------------------
  // whole space (snapshot -> memberships return)
  // -----------------------------------------------------------------------

  it('space: deletion snapshots members into payload; restore recreates the spaces row, memberships with roles, and the pages', async () => {
    const spaceAdmin = await authStore.createUser({ email: `${RUN}-sadm@t.local`, name: 'Space Admin', passwordHash: 'x', isAdmin: false });
    const editor = await authStore.createUser({ email: `${RUN}-sedit@t.local`, name: 'Space Editor', passwordHash: 'x', isAdmin: false });
    const sp = await makeSpace('gamma');
    await authStore.setMembership(sp.slug, spaceAdmin.id, 'admin');
    await authStore.setMembership(sp.slug, editor.id, 'editor');
    await storage.createPage({ space: sp.slug, parentPath: '', title: 'Deep Page', kind: 'doc' });
    const originalName = (await storage.getSpaceInfo(sp.slug))!.name;

    await storage.deleteSpace(sp.slug, admin.id);
    expect(await storage.spaceExists(sp.slug)).toBe(false);

    const row = await queryOne<TrashRow>('SELECT * FROM trash_items WHERE kind = $1 AND space_slug = $2', ['space', sp.slug]);
    expect(row).toBeDefined();
    expect(row!.page_id).toBe(sp.slug);
    expect(row!.orig_path).toBe('');
    expect(row!.children_count).toBe(2);
    expect(row!.payload?.members).toEqual(
      expect.arrayContaining([
        { userId: spaceAdmin.id, role: 'admin' },
        { userId: editor.id, role: 'editor' },
      ]),
    );

    // the deleted space stays visible to its (snapshot) admin, who can restore it themselves
    const visible = await listTrash(spaceAdmin, false);
    expect(visible.items.some((i) => i.id === row!.id)).toBe(true);

    const res = await restoreTrashItem(spaceAdmin, row!.id, false);
    expect(res).toEqual({ restoredPath: '', pageId: sp.slug, space: sp.slug, renamed: false });

    expect(await storage.spaceExists(sp.slug)).toBe(true);
    expect((await storage.getSpaceInfo(sp.slug))?.name).toBe(originalName);
    expect(await authStore.getMembershipRole(sp.slug, spaceAdmin.id)).toBe('admin');
    expect(await authStore.getMembershipRole(sp.slug, editor.id)).toBe('editor');
    const entries = await storage.listEntries(sp.slug);
    expect(entries.some((e) => e.relPath === 'index.md')).toBe(true);
    expect(entries.some((e) => e.title === 'Deep Page')).toBe(true);
    expect(await queryOne('SELECT id FROM trash_items WHERE id = $1', [row!.id])).toBeUndefined();
  });

  it('admin space deletion moves and restores a complete imported repo even without a root index page', async () => {
    const sp = await makeSpace('full-repo');
    await authStore.setMembership(sp.slug, admin.id, 'admin');
    const page = await storage.createPage({ space: sp.slug, parentPath: '', title: 'Only Page', kind: 'doc' });
    await fs.rm(path.join(storage.getSpaceDir(sp.slug), 'index.md'), { force: true });
    await storage.scanSpace(sp.slug);

    await storage.deleteSpace(sp.slug, admin.id);
    expect(await storage.spaceExists(sp.slug)).toBe(false);
    expect(await pathExists(storage.getRepoDir(sp.slug))).toBe(false);
    const row = await queryOne<TrashRow>('SELECT * FROM trash_items WHERE kind = $1 AND space_slug = $2', ['space', sp.slug]);
    expect(row?.payload?.fullRepo).toBe(true);

    await restoreTrashItem(admin, row!.id, false);
    expect(await storage.spaceExists(sp.slug)).toBe(true);
    expect((await storage.getEntry(page.id))?.title).toBe('Only Page');
    expect(await pathExists(path.join(storage.getRepoDir(sp.slug), '.git'))).toBe(true);
  });

  it('space: the journal setting (folder and template) comes back with the space; a space without one restores with the journal off', async () => {
    const spaceRow = async (slug: string) => (await queryOne<TrashRow>('SELECT * FROM trash_items WHERE kind = $1 AND space_slug = $2', ['space', slug]))!;
    const journalOf = async (slug: string) => (await queryOne<{ journal_folder: string | null; journal_template: string | null }>('SELECT journal_folder, journal_template FROM spaces WHERE slug = $1', [slug]))!;
    const on = await makeSpace('journal-on');
    await setJournal(on.slug, { folder: 'notes/daily' });
    await query('UPDATE spaces SET journal_template = $2 WHERE slug = $1', [on.slug, 'tpl-id-1']);
    await storage.deleteSpace(on.slug, admin.id);
    const row = await spaceRow(on.slug);
    expect(row.payload?.journal).toEqual({ folder: 'notes/daily', template: 'tpl-id-1' });
    await restoreTrashItem(admin, row.id, false);
    expect(await journalOf(on.slug)).toEqual({ journal_folder: 'notes/daily', journal_template: 'tpl-id-1' });

    const off = await makeSpace('journal-off');
    await storage.deleteSpace(off.slug, admin.id);
    const offRow = await spaceRow(off.slug);
    expect(offRow.payload?.journal).toEqual({ folder: null, template: null });
    await restoreTrashItem(admin, offRow.id, false);
    expect(await journalOf(off.slug)).toEqual({ journal_folder: null, journal_template: null });

    const older = await makeSpace('journal-older');
    await setJournal(older.slug, { folder: 'journal' });
    await storage.deleteSpace(older.slug, admin.id);
    const olderRow = await spaceRow(older.slug);
    await query(`UPDATE trash_items SET payload = payload - 'journal' WHERE id = $1`, [olderRow.id]);
    await restoreTrashItem(admin, olderRow.id, false);
    expect(await journalOf(older.slug)).toEqual({ journal_folder: null, journal_template: null });
  });

  it('space: the agent mode comes back with the space, under -restored too; a snapshot taken without it restores in direct mode', async () => {
    const spaceRow = async (slug: string) => (await queryOne<TrashRow>('SELECT * FROM trash_items WHERE kind = $1 AND space_slug = $2', ['space', slug]))!;
    const review = await makeSpace('review-mode');
    await setAgentWriteMode(review.slug, 'review');
    await storage.deleteSpace(review.slug, admin.id);
    const row = await spaceRow(review.slug);
    expect(row.payload?.agentWriteMode).toBe('review');
    await restoreTrashItem(admin, row.id, false);
    expect(await getAgentWriteMode(review.slug)).toBe('review');

    // Deleted again, its slug taken on disk: it comes back as -restored, still in review mode.
    await storage.deleteSpace(review.slug, admin.id);
    const again = await spaceRow(review.slug);
    await fs.mkdir(storage.getRepoDir(review.slug), { recursive: true });
    createdSlugs.add(`${review.slug}-restored`);
    expect(await restoreTrashItem(admin, again.id, false)).toMatchObject({ space: `${review.slug}-restored`, renamed: true });
    expect(await getAgentWriteMode(`${review.slug}-restored`)).toBe('review');

    const direct = await makeSpace('direct-mode');
    await storage.deleteSpace(direct.slug, admin.id);
    const directRow = await spaceRow(direct.slug);
    expect(directRow.payload?.agentWriteMode).toBe('direct');
    await restoreTrashItem(admin, directRow.id, false);
    expect(await getAgentWriteMode(direct.slug)).toBe('direct');

    const older = await makeSpace('older-snapshot');
    await setAgentWriteMode(older.slug, 'review');
    await storage.deleteSpace(older.slug, admin.id);
    const olderRow = await spaceRow(older.slug);
    await query(`UPDATE trash_items SET payload = payload - 'agentWriteMode' WHERE id = $1`, [olderRow.id]);
    await restoreTrashItem(admin, olderRow.id, false);
    expect(await getAgentWriteMode(older.slug)).toBe('direct');
  });

  it('restoring a page whose space is still deleted is refused with a truthful conflict; after the space returns, the page restores too', async () => {
    const sp = await makeSpace('delta');
    const page = await storage.createPage({ space: sp.slug, parentPath: '', title: 'Orphan', kind: 'doc' });
    await storage.deletePage(page.id, admin.id, allowDelete);
    await storage.deleteSpace(sp.slug, admin.id);

    const pageRow = await rowForPage(page.id);
    await expect(restoreTrashItem(admin, pageRow!.id, false)).rejects.toThrow(/no longer exists/);

    const spaceRow = await queryOne<TrashRow>('SELECT * FROM trash_items WHERE kind = $1 AND space_slug = $2', ['space', sp.slug]);
    await restoreTrashItem(admin, spaceRow!.id, false);
    const res = await restoreTrashItem(admin, pageRow!.id, false);
    expect(res.restoredPath).toBe(page.path);
    expect((await storage.getEntry(page.id))?.relPath).toBe(page.path);
  });

  it('legacy space row (deletePage on the root index of a rootPath space: content folder only, no fullRepo) still restores into its folder', async () => {
    const tag = `${RUN}-${Math.random().toString(36).slice(2, 7)}`;
    const bare = path.join(os.tmpdir(), `folio-${tag}.git`);
    const seed = `${bare}-seed`;
    tmpDirs.push(bare, seed);
    await run('git', ['init', '--bare', '-b', 'main', bare]);
    await fs.mkdir(path.join(seed, 'docs'), { recursive: true });
    await git.initWithCommit(seed, 'seed placeholder');
    await fs.writeFile(path.join(seed, 'README.md'), '# Product\n', 'utf8');
    await fs.writeFile(path.join(seed, 'docs', 'index.md'), '# Docs\n', 'utf8');
    await fs.writeFile(path.join(seed, 'docs', 'guide.md'), '# Guide\n', 'utf8');
    await git.commitAll(seed, 'seed', { name: 'Tester', email: 't@example.test' });
    await run('git', ['remote', 'add', 'origin', bare], { cwd: seed });
    await git.push(seed, 'main');
    const sp = await storage.createSpaceFromRepo({ name: `${RUN} legacy docs`, repoUrl: bare, branch: 'main', rootPath: 'docs', createdBy: null });
    createdSlugs.add(sp.slug);
    await authStore.setMembership(sp.slug, admin.id, 'admin');
    const guide = (await storage.listEntries(sp.slug)).find((e) => e.relPath === 'guide.md')!;
    const repo = storage.getRepoDir(sp.slug);

    // deletePage used to move only the content folder and leave the repo (.git included) in place, with no fullRepo flag.
    await storage.deleteSpace(sp.slug, admin.id);
    const row = await queryOne<TrashRow>('SELECT * FROM trash_items WHERE kind = $1 AND space_slug = $2', ['space', sp.slug]);
    const trashed = path.join(getTrashRoot(), row!.trash_path);
    const moved = `${trashed}-full`;
    await fs.rename(trashed, moved);
    await fs.rename(path.join(moved, 'docs'), trashed);
    await fs.rename(moved, repo);
    await query(`UPDATE trash_items SET payload = payload - 'fullRepo' WHERE id = $1`, [row!.id]);
    const legacy = await queryOne<TrashRow>('SELECT * FROM trash_items WHERE id = $1', [row!.id]);
    expect(legacy!.payload?.fullRepo).toBeUndefined();
    expect(legacy!.payload?.rootPath).toBe('docs');
    expect(await pathExists(path.join(trashed, '.git'))).toBe(false);
    expect(await pathExists(path.join(repo, '.git'))).toBe(true);

    const res = await restoreTrashItem(admin, row!.id, false);
    expect(res).toEqual({ restoredPath: '', pageId: sp.slug, space: sp.slug, renamed: false });
    expect(await storage.spaceExists(sp.slug)).toBe(true);
    expect(storage.getRootPath(sp.slug)).toBe('docs');
    expect(await pathExists(path.join(repo, 'docs', 'guide.md'))).toBe(true);
    expect(await pathExists(path.join(repo, 'README.md'))).toBe(true);
    expect((await storage.getEntry(guide.id))?.relPath).toBe('guide.md');
    expect(await queryOne('SELECT id FROM trash_items WHERE id = $1', [row!.id])).toBeUndefined();
  });

  // -----------------------------------------------------------------------
  // path conflict -> -restored suffix, truthful response
  // -----------------------------------------------------------------------

  it('path conflict: never overwrites — restores alongside as -restored / -restored-2 and reports the ACTUAL path', async () => {
    const sp = await makeSpace('conflict');
    const original = await storage.createPage({ space: sp.slug, parentPath: '', title: 'Alpha', kind: 'doc' });
    await storage.deletePage(original.id, admin.id, allowDelete);

    // a NEW page now occupies the original path, and another one squats on '-restored'
    const usurper = await storage.createPage({ space: sp.slug, parentPath: '', title: 'Alpha', kind: 'doc' });
    expect(usurper.path).toBe(original.path);
    const squatter = await storage.createPage({ space: sp.slug, parentPath: '', title: 'Alpha restored', kind: 'doc' });
    expect(squatter.path).toBe('alpha-restored.md');

    const row = await rowForPage(original.id);
    const res = await restoreTrashItem(admin, row!.id, false);
    expect(res.renamed).toBe(true);
    expect(res.restoredPath).toBe('alpha-restored-2.md');

    // all three coexist; nobody was overwritten
    const entries = await storage.listEntries(sp.slug);
    expect(entries.find((e) => e.id === original.id)?.relPath).toBe('alpha-restored-2.md');
    expect(entries.find((e) => e.id === usurper.id)?.relPath).toBe(original.path);
    expect(entries.find((e) => e.id === squatter.id)?.relPath).toBe('alpha-restored.md');
  });

  // -----------------------------------------------------------------------
  // permissions
  // -----------------------------------------------------------------------

  it('permissions: a space admin sees only their space; a foreign item is invisible and cannot be restored/purged; a plain user sees nothing', async () => {
    const spaceAdminA = await authStore.createUser({ email: `${RUN}-adm-a@t.local`, name: 'Admin A', passwordHash: 'x', isAdmin: false });
    const outsider = await authStore.createUser({ email: `${RUN}-outsider@t.local`, name: 'Outsider', passwordHash: 'x', isAdmin: false });
    const spA = await makeSpace('perm-a');
    const spB = await makeSpace('perm-b');
    await authStore.setMembership(spA.slug, spaceAdminA.id, 'admin');

    const pageA = await storage.createPage({ space: spA.slug, parentPath: '', title: 'Mine', kind: 'doc' });
    const pageB = await storage.createPage({ space: spB.slug, parentPath: '', title: 'Foreign', kind: 'doc' });
    await storage.deletePage(pageA.id, spaceAdminA.id, allowDelete);
    await storage.deletePage(pageB.id, admin.id, allowDelete);

    const forA = await listTrash(spaceAdminA, false);
    expect(forA.items.some((i) => i.pageId === pageA.id)).toBe(true);
    expect(forA.items.some((i) => i.pageId === pageB.id)).toBe(false);

    const rowB = await rowForPage(pageB.id);
    await expect(restoreTrashItem(spaceAdminA, rowB!.id, false)).rejects.toThrow(/admin/);
    await expect(purgeTrashItem(spaceAdminA, rowB!.id, false)).rejects.toThrow(/admin/);
    await expect(purgeTrashItem(outsider, rowB!.id, false)).rejects.toThrow(/admin/);
    expect((await listTrash(outsider, false)).items).toEqual([]);

    // the instance admin sees both — the deliberate administration-not-content exception
    const forInstance = await listTrash(admin, false);
    expect(forInstance.items.some((i) => i.pageId === pageA.id)).toBe(true);
    expect(forInstance.items.some((i) => i.pageId === pageB.id)).toBe(true);
  });

  // -----------------------------------------------------------------------
  // filters
  // -----------------------------------------------------------------------

  it('filters: space, kind and date range narrow the list', async () => {
    const sp = await makeSpace('filters');
    const doc = await storage.createPage({ space: sp.slug, parentPath: '', title: 'Doc F', kind: 'doc' });
    const board = await storage.createPage({ space: sp.slug, parentPath: '', title: 'Board F', kind: 'board' });
    await storage.deletePage(doc.id, admin.id, allowDelete);
    await storage.deletePage(board.id, admin.id, allowDelete);

    const onlyBoards = await listTrash(admin, false, { space: sp.slug, kind: 'board' });
    expect(onlyBoards.items.map((i) => i.pageId)).toEqual([board.id]);

    const today = new Date().toISOString().slice(0, 10);
    const todays = await listTrash(admin, false, { space: sp.slug, from: today, to: today });
    expect(todays.items).toHaveLength(2);
    const none = await listTrash(admin, false, { space: sp.slug, to: '2000-01-01' });
    expect(none.items).toEqual([]);
  });

  it('pagination: limit/offset slice the filtered set and total/spaces cover the whole (unpaged) result', async () => {
    const sp = await makeSpace('paging');
    const pages = [];
    for (let i = 0; i < 5; i++) pages.push(await storage.createPage({ space: sp.slug, parentPath: '', title: `P${i}`, kind: 'doc' }));
    for (const p of pages) await storage.deletePage(p.id, admin.id, allowDelete);

    const page1 = await listTrash(admin, false, { space: sp.slug, limit: 2, offset: 0 });
    expect(page1.items).toHaveLength(2);
    expect(page1.total).toBe(5);
    expect(page1.spaces).toContain(sp.slug);

    const page2 = await listTrash(admin, false, { space: sp.slug, limit: 2, offset: 2 });
    expect(page2.items).toHaveLength(2);
    expect(page2.total).toBe(5);
    expect(page1.items.map((i) => i.id)).not.toEqual(page2.items.map((i) => i.id));

    // invalid/out-of-range values fall back to the defaults (limit 100, offset 0)
    const defaulted = await listTrash(admin, false, { space: sp.slug, limit: -1, offset: -5 });
    expect(defaulted.items).toHaveLength(5);
    expect(defaulted.total).toBe(5);
  });

  // -----------------------------------------------------------------------
  // slug reservation: a slug stays taken while the trash holds rows for it
  // -----------------------------------------------------------------------

  it('a new space skips a slug the trash holds and gets it once the deleted space (and its earlier page rows) is purged', async () => {
    const sp = await makeSpace('reserved');
    const page = await storage.createPage({ space: sp.slug, parentPath: '', title: 'Kept', kind: 'doc' });
    await storage.deletePage(page.id, admin.id, allowDelete);
    await storage.deleteSpace(sp.slug, admin.id);
    const spaceRow = (await queryOne<TrashRow>('SELECT * FROM trash_items WHERE kind = $1 AND space_slug = $2', ['space', sp.slug]))!;
    const whileSpaceRow = await makeSpace('reserved');
    expect(whileSpaceRow.slug).toBe(`${sp.slug}-2`);
    await deleteTestSpace(whileSpaceRow.slug);

    // Purging the space row also purges the page rows trashed before it, so the slug does not stay reserved forever.
    await purgeTrashItem(admin, spaceRow.id, false);
    expect(await rowForPage(page.id)).toBeUndefined();
    expect((await makeSpace('reserved')).slug).toBe(sp.slug);
  });

  it('a slug the trash takes between its choice and the insert is refused (409), with no spaces row, directory or token', async () => {
    const name = `${RUN} late trash`;
    const slug = translitSlug(name);
    createdSlugs.add(slug);
    const realInit = git.initWithCommit;
    // The commit runs after the slug is chosen and before the row is inserted: a deletion landing there.
    const spy = vi.spyOn(git, 'initWithCommit').mockImplementationOnce(async (...args) => {
      await query(`INSERT INTO trash_items (space_slug, page_id, kind, orig_path, title, trash_path) VALUES ($1, 'p', 'doc', 'p.md', 'P', $2)`, [
        slug,
        `${RUN}-late/${slug}/p.md`,
      ]);
      return realInit(...args);
    });
    try {
      await expect(storage.createSpace(name, null)).rejects.toMatchObject({ status: 409 });
      expect(spy).toHaveBeenCalledTimes(1);
    } finally {
      spy.mockRestore();
    }
    expect(await queryOne('SELECT 1 FROM spaces WHERE slug = $1', [slug])).toBeUndefined();
    // Left behind, the next boot would adopt the directory once the trash is purged.
    expect(await pathExists(storage.getRepoDir(slug))).toBe(false);
    expect(await hasSpaceToken(slug)).toBe(false);
  });

  it('a cloned space the trash takes the slug of during the clone is refused (409), leaving no row, clone or token', async () => {
    const name = `${RUN} late trash clone`;
    const slug = translitSlug(name);
    createdSlugs.add(slug);
    const bare = path.join(os.tmpdir(), `folio-${RUN}-late-clone.git`);
    tmpDirs.push(bare);
    await run('git', ['init', '--bare', '-b', 'main', bare]);
    const realEmpty = git.isEmptyRemote;
    const spy = vi.spyOn(git, 'isEmptyRemote').mockImplementationOnce(async (...args) => {
      await query(`INSERT INTO trash_items (space_slug, page_id, kind, orig_path, title, trash_path) VALUES ($1, 'p', 'doc', 'p.md', 'P', $2)`, [
        slug,
        `${RUN}-late-clone/${slug}/p.md`,
      ]);
      return realEmpty(...args);
    });
    try {
      await expect(storage.createSpaceFromRepo({ name, repoUrl: bare, branch: 'main', rootPath: '', createdBy: null, token: 'clone-secret' })).rejects.toMatchObject({
        status: 409,
      });
      expect(spy).toHaveBeenCalledTimes(1);
    } finally {
      spy.mockRestore();
    }
    expect(await queryOne('SELECT 1 FROM spaces WHERE slug = $1', [slug])).toBeUndefined();
    expect(await pathExists(storage.getRepoDir(slug))).toBe(false);
    expect(await hasSpaceToken(slug)).toBe(false);
  });

  it('two concurrent creations of one name get two slugs and two complete spaces', async () => {
    const name = `${RUN} concurrent`;
    const slug = translitSlug(name);
    createdSlugs.add(slug).add(`${slug}-2`);
    // Both creations have read the slug free before either goes on: a check-then-create reservation would give both the same slug.
    let open!: () => void;
    const bothRead = new Promise<void>((resolve) => (open = resolve));
    let held = 0;
    const realQueryOne = pool.queryOne;
    const spy = vi.spyOn(pool, 'queryOne').mockImplementation(async (text, params) => {
      const row = await realQueryOne(text, params);
      if (text.includes('AS taken') && params?.[0] === slug && held < 2) {
        if (++held === 2) open();
        await bothRead;
      }
      return row;
    });
    let spaces: Awaited<ReturnType<typeof storage.createSpace>>[];
    try {
      spaces = await Promise.all([storage.createSpace(name, null), storage.createSpace(name, null)]);
    } finally {
      spy.mockRestore();
    }
    expect(held).toBe(2);
    expect(spaces.map((s) => s.slug).sort()).toEqual([slug, `${slug}-2`]);
    for (const sp of spaces) {
      expect(await storage.spaceExists(sp.slug)).toBe(true);
      expect(await pathExists(path.join(storage.getRepoDir(sp.slug), 'index.md'))).toBe(true);
      expect(await pathExists(path.join(storage.getRepoDir(sp.slug), `${sp.slug}.folio`))).toBe(true);
      expect(await git.isGitRepo(storage.getRepoDir(sp.slug))).toBe(true);
    }
  });

  it('a failed clone never removes the directory of a creation of the same name that started during it', async () => {
    const name = `${RUN} clone race`;
    const slug = translitSlug(name);
    createdSlugs.add(slug).add(`${slug}-2`);
    let entered!: () => void;
    const inClone = new Promise<void>((resolve) => (entered = resolve));
    let release!: () => void;
    const gate = new Promise<void>((resolve) => (release = resolve));
    const spy = vi.spyOn(git, 'isEmptyRemote').mockImplementationOnce(async () => {
      entered();
      await gate;
      throw new Error('remote unreachable');
    });
    try {
      const failing = storage.createSpaceFromRepo({ name, repoUrl: path.join(os.tmpdir(), `folio-${RUN}-nowhere.git`), branch: 'main', rootPath: '', createdBy: null });
      failing.catch(() => {}); // asserted below; never an unhandled rejection if an earlier step throws
      await inClone;
      const other = await storage.createSpace(name, null);
      release();
      await expect(failing).rejects.toMatchObject({ status: 400 });
      expect(await pathExists(path.join(storage.getRepoDir(other.slug), 'index.md'))).toBe(true);
      expect(await storage.spaceExists(other.slug)).toBe(true);
      expect(other.slug).toBe(`${slug}-2`);
      expect(await pathExists(storage.getRepoDir(slug))).toBe(false);
    } finally {
      release();
      spy.mockRestore();
    }
  });

  it('a failed creation drops its token before giving its directory back: a creation taking the slug right after keeps its own', async () => {
    const name = `${RUN} discard order`;
    const slug = translitSlug(name);
    createdSlugs.add(slug).add(`${slug}-2`);
    const bare = path.join(os.tmpdir(), `folio-${RUN}-discard-order.git`);
    tmpDirs.push(bare);
    await run('git', ['init', '--bare', '-b', 'main', bare]);
    let cloneFailed = false;
    const cloneSpy = vi.spyOn(git, 'isEmptyRemote').mockImplementationOnce(async () => {
      cloneFailed = true;
      throw new Error('remote unreachable');
    });
    // The failed creation's cleanup pauses on its token removal while the other creation runs whole.
    let paused!: () => void;
    const inCleanup = new Promise<void>((resolve) => (paused = resolve));
    let resume!: () => void;
    const gate = new Promise<void>((resolve) => (resume = resolve));
    const realRemove = gitCredentials.removeSpaceToken;
    const tokenSpy = vi.spyOn(gitCredentials, 'removeSpaceToken').mockImplementation(async (s) => {
      if (cloneFailed && s === slug) {
        cloneFailed = false;
        paused();
        await gate;
      }
      return realRemove(s);
    });
    try {
      const failing = storage.createSpaceFromRepo({ name, repoUrl: bare, branch: 'main', rootPath: '', createdBy: null, token: 'a-secret' });
      failing.catch(() => {}); // asserted below
      await inCleanup;
      const other = await storage.createSpaceFromRepo({ name, repoUrl: bare, branch: 'main', rootPath: '', createdBy: null, token: 'b-secret' });
      resume();
      await expect(failing).rejects.toMatchObject({ status: 400 });
      expect(await hasSpaceToken(other.slug)).toBe(true);
      expect(await storage.spaceExists(other.slug)).toBe(true);
    } finally {
      resume();
      cloneSpy.mockRestore();
      tokenSpy.mockRestore();
    }
  });

  describe('a failed creation never takes the directory or token of a live row', () => {
    async function bareRepo(tag: string): Promise<string> {
      const bare = path.join(os.tmpdir(), `folio-${RUN}-${tag}.git`);
      tmpDirs.push(bare);
      await run('git', ['init', '--bare', '-b', 'main', bare]);
      return bare;
    }
    const failScan = (p: { phase?: string }) => {
      if (p.phase === 'scanning') throw new Error('scan failed');
    };

    // Captured unspied: a hook calling the spied query would recurse into itself.
    const realQuery = pool.query;
    /** Runs `create` with pool.query wrapped by `wrap` for statements matching `match`. */
    async function withQueryHook<T>(match: (text: string) => boolean, wrap: (real: () => Promise<unknown[]>) => Promise<unknown[]>, create: () => Promise<T>): Promise<T> {
      const spy = vi.spyOn(pool, 'query').mockImplementation((async (text: string, params?: unknown[]) =>
        match(text) ? wrap(() => realQuery(text, params)) : realQuery(text, params)) as typeof pool.query);
      try {
        return await create();
      } finally {
        spy.mockRestore();
      }
    }
    const isCompensation = (text: string) => text.startsWith('DELETE FROM spaces WHERE slug');

    it('the compensating delete fails: the row, its directory and its token stay', async () => {
      const name = `${RUN} compensation fails`;
      const slug = translitSlug(name);
      createdSlugs.add(slug);
      const repoUrl = await bareRepo('compensation-fails');
      await withQueryHook(
        isCompensation,
        async () => {
          throw new Error('database unreachable');
        },
        () => expect(storage.createSpaceFromRepo({ name, repoUrl, branch: 'main', rootPath: '', createdBy: null, token: 'live-secret', onProgress: failScan })).rejects.toThrow('scan failed'),
      );
      expect(await storage.spaceExists(slug)).toBe(true);
      expect(await pathExists(path.join(storage.getRepoDir(slug), '.git'))).toBe(true);
      expect(await hasSpaceToken(slug)).toBe(true);
    });

    it('the compensating delete finds no row (the space went to the trash meanwhile): its directory and token stay', async () => {
      const name = `${RUN} compensation no row`;
      const slug = translitSlug(name);
      createdSlugs.add(slug);
      const repoUrl = await bareRepo('compensation-no-row');
      let compensationRows: unknown[] | undefined;
      await withQueryHook(
        isCompensation,
        async (real) => {
          await realQuery('DELETE FROM spaces WHERE slug = $1', [slug]);
          compensationRows = await real();
          return compensationRows;
        },
        () => expect(storage.createSpaceFromRepo({ name, repoUrl, branch: 'main', rootPath: '', createdBy: null, token: 'kept-secret', onProgress: failScan })).rejects.toThrow('scan failed'),
      );
      expect(compensationRows).toEqual([]);
      expect(await pathExists(path.join(storage.getRepoDir(slug), '.git'))).toBe(true);
      expect(await hasSpaceToken(slug)).toBe(true);
    });

    it.each(['createSpace', 'createSpaceFromRepo'] as const)('%s: an insert that commits and then throws keeps the live row, its directory and its token', async (fn) => {
      const name = `${RUN} insert committed ${fn}`;
      const slug = translitSlug(name);
      createdSlugs.add(slug);
      const repoUrl = await bareRepo(`insert-committed-${fn}`);
      await withQueryHook(
        (text) => text.includes('INSERT INTO spaces (slug, name, repo_url, branch, root_path, status, created_by, light_footprint)'),
        async (real) => {
          await real();
          throw new Error('connection lost');
        },
        () =>
          expect(
            fn === 'createSpace'
              ? storage.createSpace(name, null)
              : storage.createSpaceFromRepo({ name, repoUrl, branch: 'main', rootPath: '', createdBy: null, token: 'live-secret' }),
          ).rejects.toThrow('connection lost'),
      );
      expect(await storage.spaceExists(slug)).toBe(true);
      expect(await pathExists(path.join(storage.getRepoDir(slug), '.git'))).toBe(true);
      if (fn === 'createSpaceFromRepo') expect(await hasSpaceToken(slug)).toBe(true);
    });

    it.each(['createSpace', 'createSpaceFromRepo'] as const)('%s: an insert lost in transit that commits after the re-read keeps the directory and the token', async (fn) => {
      const name = `${RUN} insert late ${fn}`;
      const slug = translitSlug(name);
      createdSlugs.add(slug);
      const repoUrl = await bareRepo(`insert-late-${fn}`);
      let lateCommit: (() => Promise<unknown>) | undefined;
      const commitLate = async () => {
        const run = lateCommit;
        lateCommit = undefined;
        await run?.();
      };
      const realQueryOne = pool.queryOne;
      // The re-read sees no row; the insert commits right after it.
      const readSpy = vi.spyOn(pool, 'queryOne').mockImplementation((async (text: string, params?: unknown[]) => {
        const row = await realQueryOne(text, params);
        if (text.includes('FROM spaces WHERE slug = $1) AS exists') && params?.[0] === slug) await commitLate();
        return row;
      }) as typeof pool.queryOne);
      try {
        await withQueryHook(
          (text) => text.includes('INSERT INTO spaces (slug, name, repo_url, branch, root_path, status, created_by, light_footprint)'),
          async (real) => {
            lateCommit = real;
            throw new Error('connection lost');
          },
          () =>
            expect(
              fn === 'createSpace'
                ? storage.createSpace(name, null)
                : storage.createSpaceFromRepo({ name, repoUrl, branch: 'main', rootPath: '', createdBy: null, token: 'late-secret' }),
            ).rejects.toThrow('connection lost'),
        );
        await commitLate(); // no re-read ran: the commit lands after the rejection
      } finally {
        readSpy.mockRestore();
      }
      expect(await storage.spaceExists(slug)).toBe(true);
      expect(await pathExists(path.join(storage.getRepoDir(slug), '.git'))).toBe(true);
      if (fn === 'createSpaceFromRepo') expect(await hasSpaceToken(slug)).toBe(true);
    });

    it('a re-read that fails keeps the directory and the token', async () => {
      const name = `${RUN} reread fails`;
      const slug = translitSlug(name);
      createdSlugs.add(slug);
      const repoUrl = await bareRepo('reread-fails');
      const realQueryOne = pool.queryOne;
      const readSpy = vi.spyOn(pool, 'queryOne').mockImplementation((async (text: string, params?: unknown[]) => {
        if (text.includes('FROM spaces WHERE slug = $1) AS exists') && params?.[0] === slug) throw new Error('database unreachable');
        return realQueryOne(text, params);
      }) as typeof pool.queryOne);
      // The clone fails before any row: the cleanup then cannot tell whether a row exists.
      const cloneSpy = vi.spyOn(git, 'isEmptyRemote').mockImplementationOnce(async () => {
        throw new Error('remote unreachable');
      });
      try {
        await expect(storage.createSpaceFromRepo({ name, repoUrl, branch: 'main', rootPath: '', createdBy: null, token: 'kept-secret' })).rejects.toMatchObject({ status: 400 });
      } finally {
        readSpy.mockRestore();
        cloneSpy.mockRestore();
      }
      expect(await pathExists(storage.getRepoDir(slug))).toBe(true);
      expect(await hasSpaceToken(slug)).toBe(true);
    });

    it('the compensating delete removes the row: the clone and the token go too', async () => {
      const name = `${RUN} compensation nominal`;
      const slug = translitSlug(name);
      createdSlugs.add(slug);
      const repoUrl = await bareRepo('compensation-nominal');
      await expect(storage.createSpaceFromRepo({ name, repoUrl, branch: 'main', rootPath: '', createdBy: null, token: 'gone-secret', onProgress: failScan })).rejects.toThrow('scan failed');
      expect(await storage.spaceExists(slug)).toBe(false);
      expect(await pathExists(storage.getRepoDir(slug))).toBe(false);
      expect(await hasSpaceToken(slug)).toBe(false);
    });
  });

  it('a new space skips a slug whose repository directory is left over, and leaves that directory alone', async () => {
    const name = `${RUN} orphan dir`;
    const slug = translitSlug(name);
    createdSlugs.add(slug);
    const marker = path.join(storage.getRepoDir(slug), 'left.md');
    await fs.mkdir(path.dirname(marker), { recursive: true });
    await fs.writeFile(marker, '# left over\n', 'utf8');

    const created = await makeSpace('orphan dir');
    expect(created.slug).toBe(`${slug}-2`);
    expect(await fs.readFile(marker, 'utf8')).toBe('# left over\n');
    expect(await queryOne('SELECT 1 FROM spaces WHERE slug = $1', [slug])).toBeUndefined();
  });

  it('git tokens: a deleted space keeps its token until purged, a purge drops it, and a new space of the same slug never inherits one', async () => {
    const restoredSp = await makeSpace('token restore');
    const purgedSp = await makeSpace('token purge');
    const recreated = await makeSpace('token recreate');
    const slugs = [restoredSp.slug, purgedSp.slug, recreated.slug];
    try {
      for (const slug of slugs) {
        await setSpaceToken(slug, 'old-secret');
        await storage.deleteSpace(slug, admin.id);
        expect(await hasSpaceToken(slug)).toBe(true); // deletion keeps it for a restore
      }

      const restoreRow = (await queryOne<TrashRow>('SELECT * FROM trash_items WHERE kind = $1 AND space_slug = $2', ['space', restoredSp.slug]))!;
      expect((await restoreTrashItem(admin, restoreRow.id, false)).space).toBe(restoredSp.slug);
      expect(await hasSpaceToken(restoredSp.slug)).toBe(true);

      expect(await emptyTrash(admin, false, purgedSp.slug)).toEqual({ removed: 1 });
      expect(await hasSpaceToken(purgedSp.slug)).toBe(false);

      await emptyTrash(admin, false, recreated.slug);
      await setSpaceToken(recreated.slug, 'old-secret'); // what a purge before this rule left behind
      expect((await makeSpace('token recreate')).slug).toBe(recreated.slug);
      expect(await hasSpaceToken(recreated.slug)).toBe(false);
    } finally {
      for (const slug of slugs) await removeSpaceToken(slug);
    }
  });

  it('git tokens: purging one of two deleted-space rows under a slug keeps the token; purging the last removes it', async () => {
    const slug = `${RUN}-twice-gone`;
    createdSlugs.add(slug);
    const ids: string[] = [];
    for (const n of [1, 2]) {
      const row = await queryOne<{ id: string }>(
        `INSERT INTO trash_items (space_slug, page_id, kind, orig_path, title, trash_path) VALUES ($1, $1, 'space', '', 'Gone', $2) RETURNING id`,
        [slug, `${RUN}-twice-${n}/${slug}`],
      );
      ids.push(row!.id);
    }
    await setSpaceToken(slug, 'old-secret');

    await purgeTrashItem(admin, ids[0], false);
    expect(await hasSpaceToken(slug)).toBe(true);
    await purgeTrashItem(admin, ids[1], false);
    expect(await hasSpaceToken(slug)).toBe(false);
  });

  it('a space cloned without a token drops an orphan token left under its slug', async () => {
    const name = `${RUN} clone orphan token`;
    const slug = translitSlug(name);
    const bare = path.join(os.tmpdir(), `folio-${RUN}-orphan-token.git`);
    tmpDirs.push(bare);
    await run('git', ['init', '--bare', '-b', 'main', bare]);
    await setSpaceToken(slug, 'orphan-secret');

    const sp = await storage.createSpaceFromRepo({ name, repoUrl: bare, branch: 'main', rootPath: '', createdBy: null });
    createdSlugs.add(sp.slug);
    expect(sp.slug).toBe(slug);
    expect(await hasSpaceToken(slug)).toBe(false);
  });

  it('boot registration skips a leftover directory whose slug the trash holds, and leaves it out of the slugs to scan', async () => {
    const heldSlug = `${RUN}-boot-held`;
    const freeSlug = `${RUN}-boot-free`;
    for (const slug of [heldSlug, freeSlug]) {
      createdSlugs.add(slug);
      await fs.mkdir(storage.getRepoDir(slug), { recursive: true });
      await fs.writeFile(path.join(storage.getRepoDir(slug), 'index.md'), '# Boot\n', 'utf8');
    }
    await query(`INSERT INTO trash_items (space_slug, page_id, kind, orig_path, title, trash_path) VALUES ($1, 'p', 'doc', 'p.md', 'P', $2)`, [
      heldSlug,
      `${RUN}-boot/${heldSlug}/p.md`,
    ]);

    // What prepareSpacesRegistry hands to the boot scan, narrowed to these two dirs so the checkout's data/repos is not registered.
    const toScan = await storage.registerReposOnBoot([heldSlug, freeSlug]);
    expect(toScan).toEqual([freeSlug]);
    expect(await storage.spaceExists(heldSlug)).toBe(false);
    expect(await storage.spaceExists(freeSlug)).toBe(true);
  });

  it('boot registration drops an orphan token before adopting a directory, and skips the directory when it cannot', async () => {
    const slug = `${RUN}-boot-token`;
    createdSlugs.add(slug);
    await fs.mkdir(storage.getRepoDir(slug), { recursive: true });
    await fs.writeFile(path.join(storage.getRepoDir(slug), 'index.md'), '# Boot\n', 'utf8');
    await leaveTokenInFile(slug, 'orphan-secret');

    await fs.chmod(credsDir, 0o500); // the file can be read, not rewritten
    try {
      expect(await storage.registerReposOnBoot([slug])).toEqual([]);
    } finally {
      await fs.chmod(credsDir, 0o700);
    }
    expect(await storage.spaceExists(slug)).toBe(false);
    expect(await hasSpaceToken(slug)).toBe(true);

    expect(await storage.registerReposOnBoot([slug])).toEqual([slug]);
    expect(await storage.spaceExists(slug)).toBe(true);
    expect(await hasSpaceToken(slug)).toBe(false);
  });

  it('boot registration skips an empty directory and a dot-prefixed one, and registers a non-canonical name as before', async () => {
    const empty = `${RUN}-boot-empty-restored`;
    const vault = `My Vault ${RUN}`;
    const hidden = `.tmp-${RUN}`;
    const valid = `${RUN}-boot-valid`;
    for (const slug of [empty, vault, hidden, valid]) {
      createdSlugs.add(slug);
      await fs.mkdir(storage.getRepoDir(slug), { recursive: true });
      if (slug !== empty) await fs.writeFile(path.join(storage.getRepoDir(slug), 'index.md'), '# Boot\n', 'utf8');
    }
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    try {
      expect((await storage.registerReposOnBoot([empty, vault, hidden, valid])).sort()).toEqual([vault, valid].sort());
      expect(warn.mock.calls.some((c) => String(c[0]).includes(`"${empty}"`))).toBe(true);
    } finally {
      warn.mockRestore();
    }
    expect(await storage.spaceExists(vault)).toBe(true);
    for (const slug of [empty, hidden]) expect(await storage.spaceExists(slug)).toBe(false);
    expect(await pathExists(storage.getRepoDir(empty))).toBe(true);
    expect(await pathExists(storage.getRepoDir(hidden))).toBe(true);
  });

  it('git tokens: the self-heal of a deleted-space row whose files are gone drops the token, unless the slug is still held', async () => {
    const spaceRow = async (slug: string, n: number) =>
      (await queryOne<{ id: string }>(
        `INSERT INTO trash_items (space_slug, page_id, kind, orig_path, title, trash_path) VALUES ($1, $1, 'space', '', 'Gone', $2) RETURNING id`,
        [slug, `${RUN}-heal-${n}/${slug}`],
      ))!.id;
    const heal = async (id: string) => {
      await expect(restoreTrashItem(admin, id, false)).rejects.toMatchObject({ status: 404 });
      expect(await queryOne('SELECT 1 FROM trash_items WHERE id = $1', [id])).toBeUndefined();
    };

    // Alone under its slug: the token goes with the row.
    const lone = `${RUN}-heal-lone`;
    createdSlugs.add(lone);
    await setSpaceToken(lone, 'old-secret');
    await heal(await spaceRow(lone, 1));
    expect(await hasSpaceToken(lone)).toBe(false);

    // Another deleted-space row holds the slug: kept until the last one goes.
    const twice = `${RUN}-heal-twice`;
    createdSlugs.add(twice);
    const first = await spaceRow(twice, 2);
    const second = await spaceRow(twice, 3);
    await setSpaceToken(twice, 'old-secret');
    await heal(first);
    expect(await hasSpaceToken(twice)).toBe(true);
    await heal(second);
    expect(await hasSpaceToken(twice)).toBe(false);

    // A live space holds the slug (legacy collision): its token stays.
    const live = await makeSpace('heal live');
    await setSpaceToken(live.slug, 'live-secret');
    try {
      await heal(await spaceRow(live.slug, 4));
      expect(await hasSpaceToken(live.slug)).toBe(true);
    } finally {
      await removeSpaceToken(live.slug);
    }
  });

  it('a creation that cannot drop an orphan token under its slug fails before any row or directory', async () => {
    const name = `${RUN} token stuck`;
    const slug = translitSlug(name);
    createdSlugs.add(slug);
    await leaveTokenInFile(slug, 'orphan-secret');
    await fs.chmod(credsDir, 0o500); // the file can be read, not rewritten
    try {
      await expect(storage.createSpace(name, null)).rejects.toThrow();
    } finally {
      await fs.chmod(credsDir, 0o700);
    }
    expect(await queryOne('SELECT 1 FROM spaces WHERE slug = $1', [slug])).toBeUndefined();
    expect(await pathExists(storage.getRepoDir(slug))).toBe(false);
    expect(await hasSpaceToken(slug)).toBe(true);
  });

  it('a space restored as -restored skips a candidate slug the trash holds', async () => {
    const sp = await makeSpace('restored-skip');
    await storage.deleteSpace(sp.slug, admin.id);
    const row = (await queryOne<TrashRow>('SELECT * FROM trash_items WHERE kind = $1 AND space_slug = $2', ['space', sp.slug]))!;
    // The original slug is taken on disk, the first candidate by a trash row only.
    await fs.mkdir(storage.getRepoDir(sp.slug), { recursive: true });
    createdSlugs.add(`${sp.slug}-restored`).add(`${sp.slug}-restored-2`);
    await query(`INSERT INTO trash_items (space_slug, page_id, kind, orig_path, title, trash_path) VALUES ($1, 'p', 'doc', 'p.md', 'P', $2)`, [
      `${sp.slug}-restored`,
      `${RUN}-held/${sp.slug}-restored/p.md`,
    ]);

    const res = await restoreTrashItem(admin, row.id, false);
    expect(res).toMatchObject({ space: `${sp.slug}-restored-2`, renamed: true });
  });

  describe('a -restored candidate a creation has reserved', () => {
    /** A deleted space whose original slug is taken on disk, so the restore goes to a -restored candidate; rootPath turns the row into a content-folder one. */
    async function deletedWithSlugTaken(name: string, rootPath?: string): Promise<{ slug: string; row: TrashRow }> {
      const sp = await makeSpace(name);
      await storage.deleteSpace(sp.slug, admin.id);
      const row = (await queryOne<TrashRow>('SELECT * FROM trash_items WHERE kind = $1 AND space_slug = $2', ['space', sp.slug]))!;
      if (rootPath) {
        await fs.rm(path.join(getTrashRoot(), row.trash_path, '.git'), { recursive: true });
        await query(`UPDATE trash_items SET payload = (payload - 'fullRepo') || jsonb_build_object('rootPath', $2::text) WHERE id = $1`, [row.id, rootPath]);
      }
      await fs.mkdir(path.join(storage.getRepoDir(sp.slug), rootPath ?? ''), { recursive: true });
      createdSlugs.add(`${sp.slug}-restored`).add(`${sp.slug}-restored-2`);
      return { slug: sp.slug, row: (await queryOne<TrashRow>('SELECT * FROM trash_items WHERE id = $1', [row.id]))! };
    }

    it.each([['full repository', undefined], ['content folder', 'docs']])('%s: the restore takes the next candidate and leaves the reservation alone', async (_label, rootPath) => {
      const { slug, row } = await deletedWithSlugTaken(`reserved candidate ${rootPath ?? 'full'}`, rootPath);
      expect(row.payload?.fullRepo).toBe(rootPath ? undefined : true);
      const reserved = storage.getRepoDir(`${slug}-restored`);
      await fs.mkdir(reserved); // what uniqueSpaceSlug leaves while the creation clones

      const res = await restoreTrashItem(admin, row.id, false);
      expect(res).toMatchObject({ space: `${slug}-restored-2`, renamed: true });
      expect(await fs.readdir(reserved)).toEqual([]);
      expect(await pathExists(path.join(storage.getRepoDir(`${slug}-restored-2`), rootPath ?? '', 'index.md'))).toBe(true);
    });

    it('a creation reaching the candidate between its choice and the move finds it reserved', async () => {
      const { slug, row } = await deletedWithSlugTaken('reserved race');
      const target = `${slug}-restored`;
      let creationReserved: boolean | undefined;
      const realLock = redis.withSpaceLock;
      const spy = vi.spyOn(redis, 'withSpaceLock').mockImplementation(async (key, fn, options) => {
        // The first lock on the candidate is the restore's own, right before the move (later ones come from the commit after it).
        if (key === target && creationReserved === undefined) {
          creationReserved = await fs.mkdir(storage.getRepoDir(target)).then(
            () => true,
            () => false,
          );
        }
        return realLock(key, fn, options);
      });
      try {
        expect(await restoreTrashItem(admin, row.id, false)).toMatchObject({ space: target, renamed: true });
      } finally {
        spy.mockRestore();
      }
      expect(creationReserved).toBe(false);
      expect(await pathExists(path.join(storage.getRepoDir(target), 'index.md'))).toBe(true);
    });

    it('a restore failing before the move gives the reservation back and keeps its trash row and files', async () => {
      const { slug, row } = await deletedWithSlugTaken('reserved fail');
      const target = `${slug}-restored`;
      const realLock = redis.withSpaceLock;
      const spy = vi.spyOn(redis, 'withSpaceLock').mockImplementation(async (key, fn, options) => {
        if (key === target) throw new Error('lock unavailable');
        return realLock(key, fn, options);
      });
      try {
        await expect(restoreTrashItem(admin, row.id, false)).rejects.toThrow('lock unavailable');
      } finally {
        spy.mockRestore();
      }
      expect(await pathExists(storage.getRepoDir(target))).toBe(false);
      expect(await queryOne('SELECT 1 FROM trash_items WHERE id = $1', [row.id])).toBeDefined();
      expect(await pathExists(path.join(getTrashRoot(), row.trash_path, 'index.md'))).toBe(true);
    });

    it('a nested content folder whose move fails leaves no level of the reservation behind', async () => {
      const { slug, row } = await deletedWithSlugTaken('reserved nested', 'a/b');
      const target = `${slug}-restored`;
      const src = path.join(getTrashRoot(), row.trash_path);
      const realLock = redis.withSpaceLock;
      const spy = vi.spyOn(redis, 'withSpaceLock').mockImplementation(async (key, fn, options) => {
        if (key === target) await fs.rename(src, `${src}.away`); // the move finds no source
        return realLock(key, fn, options);
      });
      try {
        await expect(restoreTrashItem(admin, row.id, false)).rejects.toMatchObject({ code: 'ENOENT' });
      } finally {
        spy.mockRestore();
        await fs.rename(`${src}.away`, src);
      }
      expect(await pathExists(storage.getRepoDir(target))).toBe(false);
      expect(await queryOne('SELECT 1 FROM trash_items WHERE id = $1', [row.id])).toBeDefined();
    });

    it('git tokens: an orphan token under the -restored slug is dropped before the move; the original slug\'s is left alone', async () => {
      const { slug, row } = await deletedWithSlugTaken('reserved token');
      const target = `${slug}-restored`;
      await setSpaceToken(target, 'orphan-secret');
      await setSpaceToken(slug, 'own-secret');
      try {
        expect(await restoreTrashItem(admin, row.id, false)).toMatchObject({ space: target, renamed: true });
        expect(await hasSpaceToken(target)).toBe(false);
        expect(await hasSpaceToken(slug)).toBe(true);
      } finally {
        await removeSpaceToken(slug);
      }
    });

    it('git tokens: a restore that cannot drop the orphan token fails, gives the reservation back and keeps its row and files', async () => {
      const { slug, row } = await deletedWithSlugTaken('reserved token stuck');
      const target = `${slug}-restored`;
      await leaveTokenInFile(target, 'orphan-secret');
      await fs.chmod(credsDir, 0o500); // the file can be read, not rewritten
      try {
        await expect(restoreTrashItem(admin, row.id, false)).rejects.toThrow();
      } finally {
        await fs.chmod(credsDir, 0o700);
      }
      expect(await pathExists(storage.getRepoDir(target))).toBe(false);
      expect(await queryOne('SELECT 1 FROM trash_items WHERE id = $1', [row.id])).toBeDefined();
      expect(await pathExists(path.join(getTrashRoot(), row.trash_path, 'index.md'))).toBe(true);
      expect(await hasSpaceToken(target)).toBe(true);
      await removeSpaceToken(target);
    });
  });

  it('legacy collision: a deleted-space row under a live slug is hidden from the live admin, who can neither restore nor purge it', async () => {
    const liveAdmin = await authStore.createUser({ email: `${RUN}-live-adm@t.local`, name: 'Live Admin', passwordHash: 'x', isAdmin: false });
    const oldAdmin = await authStore.createUser({ email: `${RUN}-old-adm@t.local`, name: 'Old Admin', passwordHash: 'x', isAdmin: false });
    const sp = await makeSpace('collision');
    await authStore.setMembership(sp.slug, liveAdmin.id, 'admin');
    // What an instance from before the slug reservation can hold: the old space's row under the slug a new space took.
    const legacy = (await queryOne<TrashRow>(
      `INSERT INTO trash_items (space_slug, page_id, kind, orig_path, title, trash_path, payload)
       VALUES ($1, $1, 'space', '', 'Old space', $2, $3) RETURNING *`,
      [sp.slug, `${RUN}-legacy/${sp.slug}`, JSON.stringify({ members: [{ userId: oldAdmin.id, role: 'admin' }] })],
    ))!;

    expect((await listTrash(liveAdmin, false)).items.map((i) => i.id)).not.toContain(legacy.id);
    await expect(restoreTrashItem(liveAdmin, legacy.id, false)).rejects.toMatchObject({ status: 403 });
    await expect(purgeTrashItem(liveAdmin, legacy.id, false)).rejects.toMatchObject({ status: 403 });
    expect(await emptyTrash(liveAdmin, false, sp.slug)).toEqual({ removed: 0 });
    expect(await queryOne('SELECT 1 FROM trash_items WHERE id = $1', [legacy.id])).toBeDefined();
    // The snapshot's own admin still sees it.
    expect((await listTrash(oldAdmin, false)).items.map((i) => i.id)).toContain(legacy.id);

    // Purging the legacy row leaves the live space's git token alone.
    await setSpaceToken(sp.slug, 'live-secret');
    await purgeTrashItem(admin, legacy.id, false);
    expect(await hasSpaceToken(sp.slug)).toBe(true);
  });

  // -----------------------------------------------------------------------
  // permanent delete + empty the trash
  // -----------------------------------------------------------------------

  it('permanent delete removes the files and the row for good', async () => {
    const sp = await makeSpace('purge');
    const page = await storage.createPage({ space: sp.slug, parentPath: '', title: 'Doomed', kind: 'doc' });
    await storage.deletePage(page.id, admin.id, allowDelete);
    const row = await rowForPage(page.id);
    const abs = path.join(getTrashRoot(), row!.trash_path);
    expect(await pathExists(abs)).toBe(true);

    await purgeTrashItem(admin, row!.id, false);
    expect(await pathExists(abs)).toBe(false);
    expect(await rowForPage(page.id)).toBeUndefined();
  });

  it('empty the trash: empties everything visible in the given space', async () => {
    const sp = await makeSpace('empty');
    const p1 = await storage.createPage({ space: sp.slug, parentPath: '', title: 'One', kind: 'doc' });
    const p2 = await storage.createPage({ space: sp.slug, parentPath: '', title: 'Two', kind: 'doc' });
    await storage.deletePage(p1.id, admin.id, allowDelete);
    await storage.deletePage(p2.id, admin.id, allowDelete);

    const res = await emptyTrash(admin, false, sp.slug);
    expect(res.removed).toBe(2);
    expect((await listTrash(admin, false, { space: sp.slug })).items).toEqual([]);
  });

  // -----------------------------------------------------------------------
  // retention (kept last: it flips the schema-wide setting)
  // -----------------------------------------------------------------------

  it('retention: null by default (no auto-purge); instance-admin only; once set, opening the list lazily purges expired items', async () => {
    const nonAdmin = await authStore.createUser({ email: `${RUN}-ret-na@t.local`, name: 'NA', passwordHash: 'x', isAdmin: false });
    await expect(setTrashRetention(nonAdmin, 7)).rejects.toThrow(/instance admin/);
    expect(await getTrashSettings()).toEqual({ retentionDays: null });

    const sp = await makeSpace('retention');
    const fresh = await storage.createPage({ space: sp.slug, parentPath: '', title: 'Fresh', kind: 'doc' });
    const old = await storage.createPage({ space: sp.slug, parentPath: '', title: 'Old', kind: 'doc' });
    await storage.deletePage(fresh.id, admin.id, allowDelete);
    await storage.deletePage(old.id, admin.id, allowDelete);
    const oldRow = await rowForPage(old.id);
    await query(`UPDATE trash_items SET deleted_at = now() - interval '30 days' WHERE id = $1`, [oldRow!.id]);

    // no retention set -> nothing purged
    expect((await listTrash(admin, false, { space: sp.slug })).items).toHaveLength(2);

    expect(await setTrashRetention(admin, 7)).toEqual({ retentionDays: 7 });
    const after = await listTrash(admin, false, { space: sp.slug });
    expect(after.items.map((i) => i.pageId)).toEqual([fresh.id]);
    expect(await rowForPage(old.id)).toBeUndefined();
    expect(await pathExists(path.join(getTrashRoot(), oldRow!.trash_path))).toBe(false);

    await setTrashRetention(admin, null);
  });
});
