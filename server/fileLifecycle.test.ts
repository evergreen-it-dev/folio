/**
 * Records follow the bytes through moves, the trash, purge, copies, a deleted space and a converted canvas
 * (docs/spec-file-owners.md §4). Real PG, real git.
 */
import * as fs from 'node:fs/promises';
import * as path from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { User } from '../shared/contracts.js';
import * as authStore from './auth/store.js';
import { boardAudienceMayRead } from './canvasAudience.js';
import { resolveCopyScope } from './copyScope.js';
import { query } from './db/pool.js';
import { setUpTestSchema, deleteTestSpace } from './db/testSchema.js';
import { userMayReadFile } from './fileAccess.js';
import { adoptFiles } from './fileAdoption.js';
import * as fileOwners from './fileOwners.js';
import * as pageAccess from './pageAccess.js';
import * as storage from './storage.js';
import * as trash from './trash/service.js';

describe('file owners through the life of a page', { timeout: 90_000 }, () => {
  let teardown: () => Promise<void>;
  let owner: User;
  let mallory: User;
  let friend: User;
  const spaces: string[] = [];

  beforeAll(async () => {
    teardown = await setUpTestSchema();
    const user = async (name: string, isAdmin = false) => authStore.createUser({ email: `${name}-${Date.now()}@example.com`, name, passwordHash: 'x', isAdmin });
    [owner, mallory, friend] = [await user('owner', true), await user('mallory'), await user('friend')];
  });
  afterAll(async () => {
    for (const space of spaces) await deleteTestSpace(space).catch(() => {});
    await teardown();
  });

  async function newSpace(name = `Life ${spaces.length} ${Date.now()}`): Promise<string> {
    const space = (await storage.createSpace(name, owner.id)).slug;
    spaces.push(space);
    await members(space);
    return space;
  }
  async function members(space: string): Promise<void> {
    await authStore.setMembership(space, owner.id, 'admin');
    await authStore.setMembership(space, mallory.id, 'editor');
    await authStore.setMembership(space, friend.id, 'viewer');
  }
  async function page(space: string, title: string, body = '', parentPath = ''): Promise<storage.PageIndexEntry> {
    const meta = await storage.createPage({ space, parentPath, title, kind: 'doc' });
    if (body) await storage.writeDocBody(meta.id, `# ${title}\n\n${body}\n`);
    return storage.requireEntry(meta.id);
  }
  const restrict = (entry: storage.PageIndexEntry, grants: Parameters<typeof pageAccess.setAccess>[3] = []) =>
    pageAccess.setAccess(owner, entry, 'restricted', grants);
  async function upload(space: string, pageId: string, name = 'p.png', content = `SECRET ${Math.random()}`): Promise<string> {
    const data = Buffer.from(content);
    return (await storage.saveAssetIntoRepo(space, name, data, fileOwners.uploadClaim(space, pageId, owner.id, data))).path;
  }
  const reads = (user: User, space: string, relPath: string) => userMayReadFile(user, space)(relPath);
  const exists = (space: string, relPath: string) => fs.access(path.join(storage.getSpaceDir(space), relPath)).then(() => true, () => false);
  const record = async (space: string, relPath: string) => fileOwners.recordAt(space, relPath);
  const trashItem = async (space: string, kind?: string) =>
    (await query<{ id: string }>(`SELECT id FROM trash_items WHERE space_slug = $1 AND kind ${kind ? '=' : '<>'} $2 ORDER BY deleted_at DESC`, [space, kind ?? 'space']))[0].id;

  it('records_follow_rename: a folder file moves with its page', async () => {
    const space = await newSpace();
    const h = await page(space, 'Payroll');
    const folder = h.relPath.replace(/\.md$/, '');
    await fs.mkdir(path.join(storage.getSpaceDir(space), folder), { recursive: true });
    await fs.writeFile(path.join(storage.getSpaceDir(space), folder, 's.png'), 'SECRET');
    await storage.scanSpace(space);
    await restrict(h);
    await storage.renamePageSlug(h.id, 'salaries');
    expect(await record(space, 'salaries/s.png')).toBeTruthy();
    expect(await record(space, `${folder}/s.png`)).toBeUndefined();
    expect(await reads(mallory, space, 'salaries/s.png')).toBe(false);
    expect(await reads(owner, space, 'salaries/s.png')).toBe(true);
  });

  it('trash_rules_apply to a child of a trashed restricted folder, and after the restore', async () => {
    const space = await newSpace();
    const h = await page(space, 'Payroll');
    const child = await page(space, 'Child', '', h.relPath.replace(/\.md$/, ''));
    await restrict(h, [{ userId: friend.id, role: 'viewer' }]);
    const file = await upload(space, child.id);
    await storage.deletePage(h.id, owner.id, async () => {});
    expect(await reads(mallory, space, file)).toBe(false);
    expect(await reads(friend, space, file)).toBe(true);
    await trash.restoreTrashItem(owner, await trashItem(space), false);
    expect(await reads(mallory, space, file)).toBe(false);
    expect(await reads(friend, space, file)).toBe(true);
  });

  it('adoption never lets an outer page’s readers past an inner restriction, live or in the trash', async () => {
    const space = await newSpace();
    const outer = await page(space, 'Outer');
    const folder = outer.relPath.replace(/\.md$/, '');
    const inner = await page(space, 'Inner', '', folder);
    await fs.mkdir(path.join(storage.getSpaceDir(space), folder), { recursive: true });
    await fs.writeFile(path.join(storage.getSpaceDir(space), folder, 'in.png'), 'INNER');
    await storage.scanSpace(space);
    await storage.writeDocBody(inner.id, `# Inner\n\n![x](in.png)\n`);
    await restrict(await storage.requireEntry(inner.id), [{ userId: friend.id, role: 'viewer' }]);
    await query('DELETE FROM page_files WHERE space_slug = $1', [space]);
    await restrict(outer, [
      { userId: friend.id, role: 'viewer' },
      { userId: mallory.id, role: 'viewer' },
    ]);
    const file = `${folder}/in.png`;
    expect(await reads(mallory, space, file)).toBe(false);
    expect(await reads(friend, space, file)).toBe(true);

    // The same, adopted only from the trash.
    const gone = await newSpace();
    const top = await page(gone, 'Top');
    const sub = await page(gone, 'Sub', '', top.relPath.replace(/\.md$/, ''));
    await fs.mkdir(path.join(storage.getSpaceDir(gone), 'img'), { recursive: true });
    await fs.writeFile(path.join(storage.getSpaceDir(gone), 'img', 'g.png'), 'G');
    await storage.scanSpace(gone);
    await storage.writeDocBody(sub.id, `# Sub\n\n![x](/files/${gone}/img/g.png)\n`);
    await restrict(await storage.requireEntry(sub.id), [{ userId: friend.id, role: 'viewer' }]);
    await restrict(top, [
      { userId: friend.id, role: 'viewer' },
      { userId: mallory.id, role: 'viewer' },
    ]);
    await query('DELETE FROM page_files WHERE space_slug = $1', [gone]);
    await storage.deletePage(top.id, owner.id, async () => {});
    await query('DELETE FROM page_files WHERE space_slug = $1', [gone]);
    await adoptFiles(gone);
    expect(await reads(mallory, gone, 'img/g.png')).toBe(false);
  });

  it('purge: deletes what nothing else shows, seals what something does', async () => {
    const space = await newSpace();
    const h = await page(space, 'Payroll');
    await restrict(h);
    const alone = await upload(space, h.id, 'alone.png');
    const shared = await upload(space, h.id, 'shared.png');
    const q = await page(space, 'Handbook', `![x](/files/${space}/${shared})`);
    await fileOwners.grant(owner, space, q.id, shared, true);
    await storage.deletePage(h.id, owner.id, async () => {});
    const item = await trashItem(space);
    expect(await trash.previewPurge(owner, item, false)).toEqual({ files: 1 });
    await trash.purgeTrashItem(owner, item, false);
    expect(await exists(space, alone)).toBe(false);
    expect(await record(space, alone)).toBeUndefined();
    expect(await exists(space, shared)).toBe(true);
    expect((await record(space, shared))?.owner_page_id).toBeNull();
    expect(await reads(mallory, space, shared)).toBe(true);
  });

  it('purge: a file the page only adopted is sealed, not deleted', async () => {
    const space = await newSpace();
    const h = await page(space, 'Payroll');
    await fs.mkdir(path.join(storage.getSpaceDir(space), 'img'), { recursive: true });
    await fs.writeFile(path.join(storage.getSpaceDir(space), 'img', 'old.png'), 'OLDER THAN THE PAGE');
    await storage.scanSpace(space);
    await storage.writeDocBody(h.id, `# Payroll\n\n![x](/files/${space}/img/old.png)\n`);
    await restrict(await storage.requireEntry(h.id));
    await storage.deletePage(h.id, owner.id, async () => {});
    const item = await trashItem(space);
    expect(await trash.previewPurge(owner, item, false)).toEqual({ files: 0 });
    await trash.purgeTrashItem(owner, item, false);
    expect(await exists(space, 'img/old.png')).toBe(true);
    expect((await record(space, 'img/old.png'))?.owner_page_id).toBeNull();
    expect(await reads(mallory, space, 'img/old.png')).toBe(false);
  });

  it('purge of an open page leaves what another page names to everybody', async () => {
    const space = await newSpace();
    const p = await page(space, 'Draft');
    const file = await upload(space, p.id);
    await page(space, 'Other', `![x](/files/${space}/${file})`);
    await storage.deletePage(p.id, owner.id, async () => {});
    await trash.purgeTrashItem(owner, await trashItem(space), false);
    expect(await record(space, file)).toBeUndefined();
    expect(await reads(mallory, space, file)).toBe(true);
  });

  it('duplicate: a person’s copy is granted what its source showed, a tool’s copy is not', async () => {
    const space = await newSpace();
    const p = await page(space, 'Open');
    const file = await upload(space, p.id);
    await storage.writeDocBody(p.id, `# Open\n\n![x](/files/${space}/${file})\n`);
    const source = await storage.requireEntry(p.id);
    const byHand = await storage.duplicatePage(p.id, undefined, 'By hand', await resolveCopyScope(owner, source, true, true));
    const byTool = await storage.duplicatePage(p.id, undefined, 'By tool', await resolveCopyScope(owner, source, true));
    const grants = (await query<{ page_id: string }>('SELECT g.page_id FROM page_file_grants g JOIN page_files f ON f.id = g.file_id WHERE f.space_slug = $1', [space])).map((g) => g.page_id);
    expect(grants).toEqual([byHand.id]);
    expect(byTool.id).not.toBe(byHand.id);
  });

  it('copy of a restricted folder: its files are the copy’s; another restricted file stays home across spaces', async () => {
    const space = await newSpace();
    const other = await newSpace();
    const h = await page(space, 'Payroll');
    const folder = h.relPath.replace(/\.md$/, '');
    await fs.mkdir(path.join(storage.getSpaceDir(space), folder), { recursive: true });
    await fs.writeFile(path.join(storage.getSpaceDir(space), folder, 's.png'), 'FOLDER SECRET');
    await storage.scanSpace(space);
    await restrict(h);
    const source = await storage.requireEntry(h.id);
    const copy = await storage.copyPage(h.id, other, '', undefined, true, await resolveCopyScope(owner, source, true, true));
    const copyFolder = copy.path.replace(/\.md$/, '');
    expect((await record(other, `${copyFolder}/s.png`))?.owner_page_id).toBe(copy.id);
    expect(await reads(mallory, other, `${copyFolder}/s.png`)).toBe(false);
  });

  it('space_lifecycle: a deleted and restored space keeps its records, under another name too', async () => {
    const name = `Gone ${Date.now()}`;
    const space = await newSpace(name);
    const h = await page(space, 'Payroll');
    await restrict(h);
    const file = await upload(space, h.id);
    // A page deleted before its space: its rules have to follow the space to the new name.
    await storage.writeDocBody(h.id, `# Payroll\n\n![x](/files/${space}/${file})\n`);
    const doomed = await page(space, 'Doomed');
    await restrict(doomed);
    const early = await upload(space, doomed.id, 'early.png');
    await storage.writeDocBody(doomed.id, `# Doomed\n\n![x](../${early})\n`);
    await storage.deletePage(doomed.id, owner.id, async () => {});
    await storage.deleteSpace(space, owner.id);
    // Something else holds the directory of that name now: the space comes back under another one.
    await fs.mkdir(storage.getRepoDir(space), { recursive: true });
    await fs.writeFile(path.join(storage.getRepoDir(space), 'other.txt'), 'other');
    const restored = await trash.restoreTrashItem(owner, await trashItem(space, 'space'), false);
    spaces.push(restored.space);
    expect(restored.space).not.toBe(space);
    await fs.rm(storage.getRepoDir(space), { recursive: true, force: true });
    expect(await reads(mallory, restored.space, file)).toBe(false);
    expect(await reads(owner, restored.space, file)).toBe(true);
    expect(await reads(mallory, restored.space, early)).toBe(false);
    expect(await record(space, file)).toBeUndefined();
    expect((await query('SELECT 1 FROM trash_items WHERE space_slug = $1', [restored.space])).length).toBe(1);
  });

  it('canvas_board_checks_files: only what the board’s readers may see goes into it', async () => {
    const space = await newSpace();
    const h = await page(space, 'Payroll');
    await restrict(h, [{ userId: friend.id, role: 'viewer' }]);
    const secret = await upload(space, h.id);
    const openPage = await page(space, 'Open');
    const free = await upload(space, openPage.id, 'free.png');
    const open = await boardAudienceMayRead(space, '', 'canvas');
    expect(await open(secret)).toBe(false);
    expect(await open(free)).toBe(true);
    // A board under a restriction whose readers all read the file carries it.
    const closed = await page(space, 'Closed');
    await restrict(closed);
    const under = await boardAudienceMayRead(space, closed.relPath.replace(/\.md$/, ''), 'canvas');
    expect(await under(secret)).toBe(true);
  });
});
