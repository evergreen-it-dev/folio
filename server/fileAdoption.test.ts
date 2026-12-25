/**
 * Files older than the records (docs/spec-file-owners.md §5, §8): they become a restricted page's when it is what shows
 * them, and held-out-of-git follows the records. Real PG, real git.
 */
import { execFile } from 'node:child_process';
import * as fs from 'node:fs/promises';
import * as os from 'node:os';
import * as path from 'node:path';
import { promisify } from 'node:util';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { User } from '../shared/contracts.js';
import * as authStore from './auth/store.js';
import { query } from './db/pool.js';
import { setUpTestSchema, deleteTestSpace } from './db/testSchema.js';
import { userMayReadFile } from './fileAccess.js';
import { adoptFiles, adoptSpaces } from './fileAdoption.js';
import * as fileOwners from './fileOwners.js';
import { restrictedPlanFor } from './gitRestricted.js';
import * as pageAccess from './pageAccess.js';
import * as storage from './storage.js';

const run = promisify(execFile);

describe('adoption of files nobody uploaded to a page', { timeout: 60_000 }, () => {
  let teardown: () => Promise<void>;
  let owner: User;
  let mallory: User;
  let bob: User;
  const spaces: string[] = [];
  const temps: string[] = [];

  beforeAll(async () => {
    teardown = await setUpTestSchema();
    const user = async (name: string) => authStore.createUser({ email: `${name}-${Date.now()}@example.com`, name, passwordHash: 'x', isAdmin: false });
    [owner, mallory, bob] = [await user('owner'), await user('mallory'), await user('bob')];
  });
  afterAll(async () => {
    for (const space of spaces) await deleteTestSpace(space).catch(() => {});
    for (const dir of temps) await fs.rm(dir, { recursive: true, force: true });
    await teardown();
  });

  async function newSpace(): Promise<string> {
    const space = (await storage.createSpace(`Adopt ${spaces.length} ${Date.now()}`, owner.id)).slug;
    spaces.push(space);
    await authStore.setMembership(space, owner.id, 'admin');
    await authStore.setMembership(space, mallory.id, 'editor');
    await authStore.setMembership(space, bob.id, 'editor');
    return space;
  }
  async function page(space: string, title: string, body = ''): Promise<storage.PageIndexEntry> {
    const meta = await storage.createPage({ space, parentPath: '', title, kind: 'doc' });
    if (body) await storage.writeDocBody(meta.id, `# ${title}\n\n${body}\n`);
    return storage.requireEntry(meta.id);
  }
  const write = (entry: storage.PageIndexEntry, body: string) => storage.writeDocBody(entry.id, `# ${entry.title}\n\n${body}\n`);
  async function putFile(space: string, relPath: string, content = `bytes of ${relPath}`): Promise<void> {
    const abs = path.join(storage.getSpaceDir(space), relPath);
    await fs.mkdir(path.dirname(abs), { recursive: true });
    await fs.writeFile(abs, content);
    await storage.scanSpace(space);
  }
  const restrict = (entry: storage.PageIndexEntry, grants: Parameters<typeof pageAccess.setAccess>[3] = [], by: User = owner) =>
    pageAccess.setAccess(by, entry, 'restricted', grants);
  const link = (space: string, relPath: string) => `![x](/files/${space}/${relPath})`;
  const reads = (user: User, space: string, relPath: string) => userMayReadFile(user, space)(relPath);
  const records = (space: string) => query<{ path: string; owner_page_id: string; origin: string }>('SELECT path, owner_page_id, origin FROM page_files WHERE space_slug = $1 ORDER BY path', [space]);
  const held = async (space: string) => (await restrictedPlanFor(space)).set.files;

  it('adopt_repo_file: restricting adopts it, and removing the link changes nothing', async () => {
    const space = await newSpace();
    await putFile(space, 'img/s.png');
    const h = await page(space, 'Payroll', link(space, 'img/s.png'));
    await restrict(h);
    expect(await records(space)).toEqual([{ path: 'img/s.png', owner_page_id: h.id, origin: 'adopted' }]);
    await write(h, 'nothing here');
    expect(await reads(mallory, space, 'img/s.png')).toBe(false);
    expect(await reads(owner, space, 'img/s.png')).toBe(true);
    expect(await held(space)).toContain('img/s.png');
  });

  it('adopt_unused_file: a restricted page starts to name it, and keeps it', async () => {
    const space = await newSpace();
    const h = await page(space, 'Payroll');
    await restrict(h);
    await putFile(space, 'img/s.png');
    await write(h, link(space, 'img/s.png'));
    await write(h, 'gone');
    expect(await reads(mallory, space, 'img/s.png')).toBe(false);
  });

  it('logo_stays_then_adopts: unowned while an open page shows it, adopted when none does', async () => {
    const space = await newSpace();
    await putFile(space, 'img/logo.png');
    const front = await page(space, 'Front', link(space, 'img/logo.png'));
    const h = await page(space, 'Payroll', link(space, 'img/logo.png'));
    await restrict(h);
    expect(await records(space)).toEqual([]);
    expect(await reads(mallory, space, 'img/logo.png')).toBe(true);
    expect(await held(space)).not.toContain('img/logo.png');
    await write(front, 'no logo any more');
    // An open page letting go gives the file to nobody (review 4); the reference rule still closes it, and git holds it.
    expect(await records(space)).toEqual([]);
    expect(await reads(mallory, space, 'img/logo.png')).toBe(false);
    expect(await held(space)).toContain('img/logo.png');
    // A change of rules does adopt it.
    await restrict(h);
    expect(await records(space)).toEqual([{ path: 'img/logo.png', owner_page_id: h.id, origin: 'adopted' }]);
    await write(h, 'neither');
    expect(await reads(mallory, space, 'img/logo.png')).toBe(false);
  });

  it('two restricted audiences: the older owns, the other keeps reading', async () => {
    const space = await newSpace();
    await putFile(space, 'img/s.png');
    const a = await page(space, 'A', link(space, 'img/s.png'));
    const b = await page(space, 'B', link(space, 'img/s.png'));
    // Both rules before any adoption: as at the upgrade.
    await restrict(a, [{ userId: mallory.id, role: 'viewer' }]);
    await query('DELETE FROM page_files WHERE space_slug = $1', [space]);
    await restrict(b, [{ userId: bob.id, role: 'viewer' }]);
    expect((await records(space))[0]?.owner_page_id).toBe(a.id);
    expect(await reads(mallory, space, 'img/s.png')).toBe(true);
    expect(await reads(bob, space, 'img/s.png')).toBe(true);
  });

  it('folder: a file in the folder of a restricted page that nothing shows is that page’s', async () => {
    const space = await newSpace();
    const h = await page(space, 'Payroll');
    await putFile(space, `${h.relPath.replace(/\.md$/, '')}/scan.png`);
    await restrict(h);
    expect(await reads(mallory, space, `${h.relPath.replace(/\.md$/, '')}/scan.png`)).toBe(false);
  });

  it('held_out_of_git follows the record: an upload nobody has embedded, then a grant to an open page', async () => {
    const space = await newSpace();
    const h = await page(space, 'Payroll');
    await restrict(h);
    const data = Buffer.from('SECRET');
    const saved = await storage.saveAssetIntoRepo(space, 'p.png', data, fileOwners.uploadClaim(space, h.id, owner.id, data));
    expect(await held(space)).toContain(saved.path);
    const q = await page(space, 'Handbook');
    await fileOwners.grant(owner, space, q.id, saved.path, true);
    expect(await held(space)).not.toContain(saved.path);
  });

  it('a purged owner: the file stays out of git though no rule is left', async () => {
    const space = await newSpace();
    const h = await page(space, 'Payroll');
    const data = Buffer.from('SECRET');
    const saved = await storage.saveAssetIntoRepo(space, 'p.png', data, fileOwners.uploadClaim(space, h.id, owner.id, data));
    await query('UPDATE page_files SET owner_page_id = NULL WHERE space_slug = $1', [space]);
    expect(await held(space)).toContain(saved.path);
  });

  it('arrival_of_published_bytes: not adopted on arrival, adopted by a restriction', async () => {
    const space = await newSpace();
    const h = await page(space, 'Payroll');
    await restrict(h);
    await putFile(space, 'img/pushed.png');
    const repo = storage.getRepoDir(space);
    const remote = await fs.mkdtemp(path.join(os.tmpdir(), 'folio-adopt-remote-'));
    temps.push(remote);
    const git = (...args: string[]) => run('git', ['-C', repo, ...args]);
    await run('git', ['init', '--bare', '-b', 'main', remote]);
    await git('add', '-f', 'img/pushed.png');
    await git('-c', 'user.name=t', '-c', 'user.email=t@t', 'commit', '-q', '-m', 'pushed');
    await git('remote', 'add', 'origin', remote);
    await git('push', '-q', 'origin', 'HEAD:main');
    await write(h, link(space, 'img/pushed.png'));
    expect(await records(space)).toEqual([]);
    // Today's rule still withholds it while only the restricted page names it.
    expect(await reads(mallory, space, 'img/pushed.png')).toBe(false);
    await adoptFiles(space);
    expect((await records(space))[0]?.owner_page_id).toBe(h.id);
  });

  it('migration_preserves and migration_idempotent: each space once, again without harm', async () => {
    const space = await newSpace();
    await putFile(space, 'img/s.png');
    await putFile(space, 'img/open.png');
    await page(space, 'Front', link(space, 'img/open.png'));
    const h = await page(space, 'Payroll', `${link(space, 'img/s.png')} ${link(space, 'img/open.png')}`);
    await restrict(h);
    await query('DELETE FROM page_files WHERE space_slug = $1', [space]);
    const first = await adoptSpaces();
    expect(first.failed).toEqual([]);
    expect(await records(space)).toEqual([{ path: 'img/s.png', owner_page_id: h.id, origin: 'adopted' }]);
    expect((await adoptSpaces()).spaces).toBe(0);
    // Killed before the marker: run again, same records.
    await query('DELETE FROM page_files_adopted WHERE space_slug = $1', [space]);
    expect(await adoptSpaces()).toMatchObject({ spaces: 1, files: 0, failed: [] });
  });
});
