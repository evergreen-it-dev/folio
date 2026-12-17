/**
 * What a trash row owns on disk, and what the purges, the self-heal and the
 * boot backfill do with it: a leaf page's sibling children directory is
 * purged with it, a row is never dropped while its files stay, and the
 * backfill never re-records (or misreads) a directory a row already owns.
 *
 * Real fs + real PG, on a trash root of its own next to data/repos (a rename
 * from data/repos into /tmp may cross filesystems).
 */
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import * as fs from 'node:fs/promises';
import * as path from 'node:path';
import { allowDelete, deleteTestSpace, setUpTestSchema } from '../db/testSchema.js';
import * as storage from '../storage.js';
import * as authStore from '../auth/store.js';
import { query, queryOne } from '../db/pool.js';
import type { User } from '../../shared/contracts.js';
import { backfillTrashFromDisk } from './backfill.js';
import { emptyTrash, listTrash, purgeTrashItem, restoreTrashItem, setTrashRetention, type TrashRow } from './service.js';
import { __setTrashRootForTests, getTrashRoot, TRASH_DIR } from './paths.js';

vi.mock('node:fs/promises', async (importOriginal) => {
  const actual = await importOriginal<typeof import('node:fs/promises')>();
  return { ...actual, rm: vi.fn(actual.rm), lstat: vi.fn(actual.lstat) };
});

const RUN = `trash-purge-${Date.now().toString(36)}`;

const exists = (p: string) =>
  fs.lstat(p).then(
    () => true,
    () => false,
  );
const rowById = (id: string) => queryOne<TrashRow>('SELECT * FROM trash_items WHERE id = $1', [id]);
const rowCount = async () => Number((await queryOne<{ n: string }>('SELECT count(*)::text AS n FROM trash_items'))!.n);

const realFs = await vi.importActual<typeof import('node:fs/promises')>('node:fs/promises');

/** Makes fs.rm fail for one exact path, real everywhere else. */
function failRmFor(target: string): void {
  vi.mocked(fs.rm).mockImplementation(async (p, opts) => {
    if (String(p) === target) throw Object.assign(new Error(`EIO: forced, rm '${target}'`), { code: 'EIO' });
    return realFs.rm(p, opts);
  });
}
const restoreRm = () => vi.mocked(fs.rm).mockImplementation(realFs.rm);

/** Makes fs.lstat fail with EACCES for one exact path (holds under uid 0, unlike a chmod). */
function failLstatFor(target: string): void {
  vi.mocked(fs.lstat).mockImplementation((async (p: Parameters<typeof realFs.lstat>[0]) => {
    if (String(p) === target) throw Object.assign(new Error(`EACCES: forced, lstat '${target}'`), { code: 'EACCES' });
    return realFs.lstat(p);
  }) as typeof realFs.lstat);
}
const restoreLstat = () => vi.mocked(fs.lstat).mockImplementation(realFs.lstat);

async function write(rel: string, content = '# x\n'): Promise<string> {
  const abs = path.join(getTrashRoot(), rel);
  await fs.mkdir(path.dirname(abs), { recursive: true });
  await fs.writeFile(abs, content, 'utf8');
  return abs;
}

describe('trash: owned paths, strict purges, backfill skip', () => {
  let teardownSchema: () => Promise<void>;
  let admin: User;
  let root: string;
  /** Outside the trash: what a symlinked children directory points at. */
  let outside: string;
  const WITNESS = '# Witness\n';
  const slugs = new Set<string>();

  async function makeSpace(name: string): Promise<string> {
    const info = await storage.createSpace(`${RUN} ${name}`, null);
    slugs.add(info.slug);
    return info.slug;
  }

  /** A leaf `<parent>/plan.md` plus its children directory `<parent>/plan/`, deleted together. */
  async function trashedLeafWithChildren(parentPath: string): Promise<{ slug: string; row: TrashRow; main: string; sibling: string }> {
    const slug = await makeSpace(`leaf ${parentPath || 'root'}`);
    const page = await storage.createPage({ space: slug, parentPath, title: 'Plan', kind: 'doc' });
    const childDir = path.join(storage.getSpaceDir(slug), parentPath, 'plan');
    await fs.mkdir(childDir, { recursive: true });
    await fs.writeFile(path.join(childDir, 'child.md'), '# Child\n', 'utf8');
    await storage.scanSpace(slug);
    await storage.deletePage(page.id, admin.id, allowDelete);
    const row = (await queryOne<TrashRow>('SELECT * FROM trash_items WHERE page_id = $1', [page.id]))!;
    const main = path.join(root, row.trash_path);
    return { slug, row, main, sibling: path.join(path.dirname(main), 'plan') };
  }

  /** A leaf `plan.md` whose children directory `plan` is a symlink to `target`, deleted together (deletePage moves the link). */
  async function trashedLeafWithLink(target: string): Promise<{ slug: string; row: TrashRow; main: string; sibling: string }> {
    const slug = await makeSpace('link');
    const page = await storage.createPage({ space: slug, parentPath: '', title: 'Plan', kind: 'doc' });
    await fs.symlink(target, path.join(storage.getSpaceDir(slug), 'plan'));
    await storage.deletePage(page.id, admin.id, allowDelete);
    const row = (await queryOne<TrashRow>('SELECT * FROM trash_items WHERE page_id = $1', [page.id]))!;
    const main = path.join(root, row.trash_path);
    const sibling = path.join(path.dirname(main), 'plan');
    expect((await fs.lstat(sibling)).isSymbolicLink()).toBe(true);
    return { slug, row, main, sibling };
  }

  const witnessIntact = async () => expect(await fs.readFile(path.join(outside, 'witness.md'), 'utf8')).toBe(WITNESS);

  beforeAll(async () => {
    teardownSchema = await setUpTestSchema();
    admin = await authStore.createUser({ email: `${RUN}-admin@t.local`, name: 'Admin', passwordHash: 'x', isAdmin: true });
    await fs.mkdir(path.dirname(storage.REPOS_DIR), { recursive: true });
    root = await fs.mkdtemp(path.join(path.dirname(storage.REPOS_DIR), '.trash-test-'));
    __setTrashRootForTests(root);
    outside = await fs.mkdtemp(path.join(path.dirname(storage.REPOS_DIR), '.trash-outside-'));
    await fs.writeFile(path.join(outside, 'witness.md'), WITNESS, 'utf8');
  });

  afterEach(() => {
    restoreRm();
    restoreLstat();
  });

  afterAll(async () => {
    await setTrashRetention(admin, null).catch(() => {});
    for (const slug of slugs) await deleteTestSpace(slug);
    await teardownSchema();
    __setTrashRootForTests(null);
    await fs.rm(root, { recursive: true, force: true });
    await fs.rm(outside, { recursive: true, force: true });
  });

  it('TRASH_DIR is data/.trash, next to data/repos', () => {
    expect(TRASH_DIR).toBe(path.join(path.dirname(storage.REPOS_DIR), '.trash'));
    expect(storage.TRASH_DIR).toBe(TRASH_DIR);
  });

  it('deletePage and deleteSpace write under the trash root in use, not data/.trash', async () => {
    const slug = await makeSpace('writers');
    const page = await storage.createPage({ space: slug, parentPath: '', title: 'Doc', kind: 'doc' });
    await storage.deletePage(page.id, admin.id, allowDelete);
    const pageRow = (await queryOne<TrashRow>('SELECT * FROM trash_items WHERE page_id = $1', [page.id]))!;
    expect(await exists(path.join(root, pageRow.trash_path))).toBe(true);
    expect(await exists(path.join(TRASH_DIR, pageRow.trash_path))).toBe(false);

    await storage.deleteSpace(slug, admin.id);
    const spaceRow = (await queryOne<TrashRow>(`SELECT * FROM trash_items WHERE kind = 'space' AND space_slug = $1`, [slug]))!;
    expect(await exists(path.join(root, spaceRow.trash_path, '.git'))).toBe(true);
    expect(await exists(path.join(TRASH_DIR, spaceRow.trash_path))).toBe(false);
  });

  it.each(['', 'notes'])('a leaf with its children directory (parent %j): the backfill never re-records it, reads it as one leaf without a row, and a purge removes both', async (parentPath) => {
    const { row, main, sibling } = await trashedLeafWithChildren(parentPath);
    expect(await exists(main)).toBe(true);
    expect(await exists(path.join(sibling, 'child.md'))).toBe(true);

    // Row present, pair on disk: nothing new, and no false space/folder row.
    const before = await rowCount();
    expect((await backfillTrashFromDisk(root)).recorded).toBe(0);
    expect(await rowCount()).toBe(before);

    // Without its row, the pair is still one leaf item, never a space or a folder.
    await query('DELETE FROM trash_items WHERE id = $1', [row.id]);
    expect((await backfillTrashFromDisk(root)).recorded).toBe(1);
    const stampSpace = row.trash_path.split('/').slice(0, 2).join('/');
    const rebuilt = await query<TrashRow>('SELECT * FROM trash_items WHERE starts_with(trash_path, $1)', [`${stampSpace}/`]);
    expect(rebuilt.map((r) => [r.kind, r.trash_path, r.orig_path, r.children_count])).toEqual([['doc', row.trash_path, row.orig_path, 1]]);

    await purgeTrashItem(admin, rebuilt[0].id, false);
    expect(await exists(main)).toBe(false);
    expect(await exists(sibling)).toBe(false);
    expect(await exists(path.join(root, stampSpace.split('/')[0]))).toBe(false);
    expect((await backfillTrashFromDisk(root)).recorded).toBe(0);
  });

  it.each(['main', 'sibling'] as const)('a %s path that cannot be removed keeps its row through all three purges; a healthy row still goes', async (which) => {
    const item = await trashedLeafWithChildren('notes');
    const healthyPage = await storage.createPage({ space: item.slug, parentPath: '', title: 'Healthy', kind: 'doc' });
    await storage.deletePage(healthyPage.id, admin.id, allowDelete);
    const healthy = (await queryOne<TrashRow>('SELECT * FROM trash_items WHERE page_id = $1', [healthyPage.id]))!;
    failRmFor(item[which]);
    // The sibling goes first: a failure on the main path finds it already removed.
    const siblingLeft = which === 'sibling';
    const kept = async () => {
      expect(await rowById(item.row.id)).toBeDefined();
      expect(await exists(item.main)).toBe(true);
      expect(await exists(item.sibling)).toBe(siblingLeft);
    };

    await expect(purgeTrashItem(admin, item.row.id, false)).rejects.toThrow(/forced/);
    await kept();

    expect(await emptyTrash(admin, false, item.slug)).toEqual({ removed: 1 });
    expect(await rowById(healthy.id)).toBeUndefined();
    await kept();

    await query(`UPDATE trash_items SET deleted_at = now() - interval '2 days' WHERE id = $1`, [item.row.id]);
    await setTrashRetention(admin, 1);
    try {
      await listTrash(admin, false);
    } finally {
      await setTrashRetention(admin, null);
    }
    await kept();
    expect((await backfillTrashFromDisk(root)).recorded).toBe(0);

    restoreRm();
    expect(await emptyTrash(admin, false, item.slug)).toEqual({ removed: 1 });
    expect(await exists(item.main)).toBe(false);
    expect(await exists(item.sibling)).toBe(false);
  });

  it.each([
    ['an empty stem', 'x/.md', 'x'],
    ['a ".." stem', 'x/y/...md', 'x/y'],
  ])('%s never reaches beyond the item itself', async (_label, origPath, keepDir) => {
    const stamp = `2026-09-02T10-00-00-${String(origPath.length).padStart(3, '0')}Z`;
    const slug = `${RUN}-stem`;
    const trashPath = `${stamp}/${slug}/${origPath}`;
    const main = await write(trashPath);
    const keep = await write(`${stamp}/${slug}/${keepDir}/keep.md`);
    const [{ id }] = await query<{ id: string }>(
      `INSERT INTO trash_items (space_slug, page_id, kind, orig_path, title, trash_path) VALUES ($1, $2, 'doc', $3, 't', $4) RETURNING id`,
      [slug, `${RUN}-${stamp}`, origPath, trashPath],
    );
    await purgeTrashItem(admin, id, false);
    expect(await exists(main)).toBe(false);
    expect(await exists(keep)).toBe(true);
    await fs.rm(path.join(root, stamp), { recursive: true, force: true });
  });

  it('self-heal drops a row only when every owned path is confirmed gone', async () => {
    // Main path gone, sibling still there: not found, row kept.
    const a = await trashedLeafWithChildren('notes');
    await fs.rm(a.main);
    await expect(restoreTrashItem(admin, a.row.id, false)).rejects.toThrow(/not found/);
    expect(await rowById(a.row.id)).toBeDefined();
    expect(await exists(a.sibling)).toBe(true);
    expect((await backfillTrashFromDisk(root)).recorded).toBe(0); // the lone children directory stays owned by the row

    // Both gone: the row goes.
    await fs.rm(a.sibling, { recursive: true });
    await expect(restoreTrashItem(admin, a.row.id, false)).rejects.toThrow(/not found/);
    expect(await rowById(a.row.id)).toBeUndefined();
    // Its now-empty <stamp>/<space>/notes/ goes too, or the next backfill would record it as a folder.
    expect(await exists(path.join(root, a.row.trash_path.split('/')[0]))).toBe(false);
    expect((await backfillTrashFromDisk(root)).recorded).toBe(0);

    // An unreadable path is not an absent one: the error surfaces, the row stays.
    const b = await trashedLeafWithChildren('notes');
    for (const unreadable of [b.main, b.sibling]) {
      failLstatFor(unreadable);
      await expect(restoreTrashItem(admin, b.row.id, false)).rejects.toMatchObject({ code: 'EACCES' });
      restoreLstat();
      expect(await rowById(b.row.id)).toBeDefined();
    }
    expect(await exists(b.main)).toBe(true);
  });

  it('emptyTrash and the retention purge keep a row (and its slug) whose files cannot be removed', async () => {
    const slug = await makeSpace('strict');
    await storage.deleteSpace(slug, admin.id);
    const row = (await queryOne<TrashRow>(`SELECT * FROM trash_items WHERE kind = 'space' AND space_slug = $1`, [slug]))!;
    const main = path.join(root, row.trash_path);
    failRmFor(main);

    expect(await emptyTrash(admin, false, slug)).toEqual({ removed: 0 });
    expect(await rowById(row.id)).toBeDefined();
    expect(await storage.isSpaceSlugTaken(slug)).toBe(true);
    expect((await backfillTrashFromDisk(root)).recorded).toBe(0);

    await query(`UPDATE trash_items SET deleted_at = now() - interval '2 days' WHERE id = $1`, [row.id]);
    await setTrashRetention(admin, 1);
    try {
      await listTrash(admin, false);
    } finally {
      await setTrashRetention(admin, null);
    }
    expect(await rowById(row.id)).toBeDefined();
    expect(await storage.isSpaceSlugTaken(slug)).toBe(true);
    expect(await exists(main)).toBe(true);
    expect((await backfillTrashFromDisk(root)).recorded).toBe(0);

    restoreRm();
    expect(await emptyTrash(admin, false, slug)).toEqual({ removed: 1 });
    expect(await rowById(row.id)).toBeUndefined();
    expect(await exists(main)).toBe(false);
  });

  describe('purging a deleted space releases its slug', () => {
    const spaceRowOf = (slug: string) => queryOne<TrashRow>(`SELECT * FROM trash_items WHERE kind = 'space' AND space_slug = $1`, [slug]);

    async function trashedPageThenDeletedSpace(name: string): Promise<{ slug: string; pageRow: TrashRow; spaceRow: TrashRow }> {
      const slug = await makeSpace(name);
      const page = await storage.createPage({ space: slug, parentPath: '', title: 'Old', kind: 'doc' });
      await storage.deletePage(page.id, admin.id, allowDelete);
      await storage.deleteSpace(slug, admin.id);
      const pageRow = (await queryOne<TrashRow>('SELECT * FROM trash_items WHERE page_id = $1', [page.id]))!;
      return { slug, pageRow, spaceRow: (await spaceRowOf(slug))! };
    }

    it('a page trashed before the space went is purged with the space row, so the slug is free again', async () => {
      const { slug, pageRow, spaceRow } = await trashedPageThenDeletedSpace('Leftover');
      const pageMain = path.join(root, pageRow.trash_path);
      expect(await storage.isSpaceSlugTaken(slug)).toBe(true);

      await purgeTrashItem(admin, spaceRow.id, false);

      expect(await rowById(pageRow.id)).toBeUndefined();
      expect(await exists(pageMain)).toBe(false);
      expect(await storage.isSpaceSlugTaken(slug)).toBe(false);
      const again = await storage.createSpace(`${RUN} Leftover`, null);
      slugs.add(again.slug);
      expect(again.slug).toBe(slug);
    });

    it('emptyTrash does the same and counts the leftover rows', async () => {
      const { slug, pageRow } = await trashedPageThenDeletedSpace('Leftover empty');
      expect(await emptyTrash(admin, false, slug)).toEqual({ removed: 2 });
      expect(await rowById(pageRow.id)).toBeUndefined();
      expect(await storage.isSpaceSlugTaken(slug)).toBe(false);
    });

    it('a leftover whose files cannot be removed keeps its row (and the slug)', async () => {
      const { slug, pageRow, spaceRow } = await trashedPageThenDeletedSpace('Leftover stuck');
      failRmFor(path.join(root, pageRow.trash_path));
      await purgeTrashItem(admin, spaceRow.id, false);
      expect(await rowById(spaceRow.id)).toBeUndefined();
      expect(await rowById(pageRow.id)).toBeDefined();
      expect(await storage.isSpaceSlugTaken(slug)).toBe(true);
    });

    it('rows of a live space with the same slug are not touched', async () => {
      const live = await makeSpace('Live holder');
      const page = await storage.createPage({ space: live, parentPath: '', title: 'Mine', kind: 'doc' });
      await storage.deletePage(page.id, admin.id, allowDelete);
      const pageRow = (await queryOne<TrashRow>('SELECT * FROM trash_items WHERE page_id = $1', [page.id]))!;

      // A stale deleted-space row that carries the live space's slug (legacy collision).
      const other = await makeSpace('Stale twin');
      await storage.deleteSpace(other, admin.id);
      const stale = (await spaceRowOf(other))!;
      await query('UPDATE trash_items SET space_slug = $1 WHERE id = $2', [live, stale.id]);

      await purgeTrashItem(admin, stale.id, false);

      expect(await rowById(stale.id)).toBeUndefined();
      expect(await rowById(pageRow.id)).toBeDefined();
      expect(await exists(path.join(root, pageRow.trash_path))).toBe(true);
    });
  });

  it('emptyTrash counts only the rows it deleted itself', async () => {
    const { row, main } = await trashedLeafWithChildren('');
    // Another purge deletes the row while this one removes the files.
    vi.mocked(fs.rm).mockImplementation(async (p, opts) => {
      if (String(p) === main) await query('DELETE FROM trash_items WHERE id = $1', [row.id]);
      return realFs.rm(p, opts);
    });
    expect(await emptyTrash(admin, false, row.space_slug)).toEqual({ removed: 0 });
    expect(await exists(main)).toBe(false);
  });

  describe('a children directory that is a symlink', () => {
    it('restore brings the link back, still pointing where it did', async () => {
      const { slug } = await trashedLeafWithLink(outside);
      const [{ id }] = await query<{ id: string }>('SELECT id FROM trash_items WHERE space_slug = $1', [slug]);
      await restoreTrashItem(admin, id, false);
      const link = path.join(storage.getSpaceDir(slug), 'plan');
      expect((await fs.lstat(link)).isSymbolicLink()).toBe(true);
      expect(await fs.readlink(link)).toBe(outside);
      await witnessIntact();
    });

    it.each(['valid', 'dangling'])('a %s link keeps its row through the self-heal, and a purge removes the link, never its target', async (state) => {
      const target = state === 'valid' ? outside : await fs.mkdtemp(path.join(path.dirname(storage.REPOS_DIR), '.trash-outside-gone-'));
      const { row, main, sibling } = await trashedLeafWithLink(target);
      if (state === 'dangling') await fs.rm(target, { recursive: true });

      await fs.rm(main);
      await expect(restoreTrashItem(admin, row.id, false)).rejects.toThrow(/not found/);
      expect(await rowById(row.id)).toBeDefined();
      expect((await backfillTrashFromDisk(root)).recorded).toBe(0);

      await purgeTrashItem(admin, row.id, false);
      expect(await rowById(row.id)).toBeUndefined();
      expect(await exists(sibling)).toBe(false);
      await witnessIntact();
    });

    it.each([
      ['alone at the top level', '', 'only'],
      ['alone in a folder', 'notes/', 'notes/only'],
    ])('the backfill never follows it (%s)', async (_label, prefix, linkRel) => {
      const stampSpace = `2026-09-07T10-00-00-00${prefix.length}Z/${RUN}-symlink`;
      await fs.mkdir(path.join(root, stampSpace, prefix), { recursive: true });
      await fs.symlink(outside, path.join(root, stampSpace, linkRel));
      await backfillTrashFromDisk(root);
      const rows = await query<TrashRow>('SELECT * FROM trash_items WHERE starts_with(trash_path, $1)', [`${stampSpace}`]);
      expect(rows.map((r) => [r.kind, r.orig_path, r.children_count])).toEqual(prefix ? [['folder', 'notes', 0]] : []);
      await witnessIntact();
    });

    it('the backfill pairs a leaf with its symlinked children directory, without counting what it points at', async () => {
      const stampSpace = `2026-09-08T10-00-00-000Z/${RUN}-symlink-pair`;
      await write(`${stampSpace}/p.md`);
      await fs.symlink(outside, path.join(root, stampSpace, 'p'));
      await backfillTrashFromDisk(root);
      const rows = await query<TrashRow>('SELECT * FROM trash_items WHERE starts_with(trash_path, $1)', [`${stampSpace}/`]);
      expect(rows.map((r) => [r.kind, r.orig_path, r.children_count])).toEqual([['doc', 'p.md', 0]]);
    });
  });

  describe('backfill of a directory with no row', () => {
    const recordedUnder = (stampSpace: string) =>
      query<TrashRow>('SELECT * FROM trash_items WHERE trash_path = $1 OR starts_with(trash_path, $2) ORDER BY trash_path', [stampSpace, `${stampSpace}/`]);

    it.each([
      ['one file', ['only.md']],
      ['a leaf pair', ['p.md', 'p/child.md']],
    ])('a .git directory makes it a space whatever the rest (%s)', async (_label, files) => {
      const stampSpace = `2026-09-03T10-00-00-00${files.length}Z/${RUN}-repo`;
      for (const f of files) await write(`${stampSpace}/${f}`);
      await write(`${stampSpace}/.git/HEAD`, 'ref: refs/heads/main\n');
      await backfillTrashFromDisk(root);
      expect((await recordedUnder(stampSpace)).map((r) => [r.kind, r.trash_path])).toEqual([['space', stampSpace]]);
    });

    it.each([
      ['at the top level', '', 'space', ''],
      ['nested', 'notes/', 'folder', 'notes'],
    ])('an unrecognized file next to a directory of its stem is not a leaf (%s)', async (_label, prefix, kind, relInside) => {
      const stampSpace = `2026-09-04T10-00-00-00${prefix.length}Z/${RUN}-bin`;
      await write(`${stampSpace}/${prefix}photo.bin`, 'bytes');
      await write(`${stampSpace}/${prefix}photo/child.md`);
      await backfillTrashFromDisk(root);
      const rows = await recordedUnder(stampSpace);
      expect(rows.map((r) => [r.kind, r.orig_path])).toEqual([[kind, relInside]]);
    });

    it.each(['', 'notes/'])('an artifact bundle with its children directory is one artifact item (prefix %j)', async (prefix) => {
      const stampSpace = `2026-09-06T10-00-00-00${prefix.length}Z/${RUN}-art`;
      await write(`${stampSpace}/${prefix}q3.artifact/index.html`, '<p>q3</p>');
      await write(`${stampSpace}/${prefix}q3/child.md`);
      await backfillTrashFromDisk(root);
      expect((await recordedUnder(stampSpace)).map((r) => [r.kind, r.orig_path, r.children_count])).toEqual([['artifact', `${prefix}q3.artifact`, 1]]);
    });

    it.each([
      ['at the top level', ''],
      ['nested', 'notes/'],
    ])('a pair beside a dotfile directory is not a leaf: a light-footprint vault stays a space (%s)', async (_label, prefix) => {
      const stampSpace = `2026-09-09T10-00-00-00${prefix.length}Z/${RUN}-vault`;
      await write(`${stampSpace}/${prefix}.obsidian/app.json`, '{}');
      await write(`${stampSpace}/${prefix}Note.md`);
      await write(`${stampSpace}/${prefix}Note/child.md`);
      await backfillTrashFromDisk(root);
      const expected = prefix ? [['folder', `${stampSpace}/notes`]] : [['space', stampSpace]];
      expect((await recordedUnder(stampSpace)).map((r) => [r.kind, r.trash_path])).toEqual(expected);
    });

    it('a symlinked index is never read for the title', async () => {
      const secret = path.join(outside, 'secret.md');
      await fs.writeFile(secret, '# SECRET-H1\n', 'utf8');
      const stampSpace = `2026-09-10T10-00-00-000Z/${RUN}-index-link`;
      await write(`${stampSpace}/notes/a.md`);
      await write(`${stampSpace}/notes/b.md`);
      await fs.symlink(secret, path.join(root, stampSpace, 'notes', 'index.md'));
      await backfillTrashFromDisk(root);
      const rows = await recordedUnder(stampSpace);
      expect(rows.map((r) => [r.kind, r.orig_path])).toEqual([['folder', 'notes']]);
      expect(rows[0].title).not.toBe('SECRET-H1');
      expect(await fs.readFile(secret, 'utf8')).toBe('# SECRET-H1\n');
      await witnessIntact();
    });

    it('a stamp holding "_" is not hidden by a row under a neighbour it would match as a LIKE pattern', async () => {
      const space = `${RUN}-like`;
      await write(`2026-09-05T10x00/${space}/a.md`);
      await query(`INSERT INTO trash_items (space_slug, page_id, kind, orig_path, title, trash_path) VALUES ($1, $2, 'doc', 'a.md', 'a', $3)`, [
        space,
        `${RUN}-like-row`,
        `2026-09-05T10x00/${space}/a.md`,
      ]);
      await write(`2026-09-05T10_00/${space}/a.md`);
      await backfillTrashFromDisk(root);
      expect((await recordedUnder(`2026-09-05T10_00/${space}`)).map((r) => r.trash_path)).toEqual([`2026-09-05T10_00/${space}/a.md`]);
    });
  });
});
