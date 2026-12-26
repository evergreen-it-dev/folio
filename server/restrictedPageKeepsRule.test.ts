/**
 * A restricted page of any kind gets its own id back when it leaves the scan-ignore list, and no other way of taking a
 * restriction from the page it was given to works (storage.ts pageIdAt, fileIdIsOwn, refusedTwin). Real PG and files;
 * the routes are in server/restrictionFollowsPages.test.ts, the ways in through git in server/gitFileIdClaim.test.ts.
 */
import * as fs from 'node:fs/promises';
import * as path from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { TableDoc, User } from '../shared/contracts.js';
import { serializeTableFile } from '../shared/tables/codec.js';
import * as authStore from './auth/store.js';
import { query } from './db/pool.js';
import { deleteTestSpace, setUpTestSchema } from './db/testSchema.js';
import * as pageAccess from './pageAccess.js';
import * as storage from './storage.js';
import * as trash from './trash/service.js';

const table = (id: string, title = 'Plans'): string =>
  serializeTableFile({ meta: { id, version: 1, rowIds: 'none' }, columns: [{ id: 'name', name: 'Name', type: 'text' }], views: [], rows: [], head: `# ${title}\n\n`, tail: '' } as unknown as TableDoc);

describe('a restriction stays with its page', () => {
  let teardown: () => Promise<void>;
  let owner: User;
  let reader: User;
  let seq = 0;
  const spaces: string[] = [];

  beforeAll(async () => {
    teardown = await setUpTestSchema();
    owner = await authStore.createUser({ email: `keeps-${Date.now()}@acme.example`, name: 'Owner', passwordHash: 'x', isAdmin: false });
    reader = await authStore.createUser({ email: `keeps-r-${Date.now()}@acme.example`, name: 'Reader', passwordHash: 'x', isAdmin: false });
  }, 60_000);
  afterAll(async () => {
    for (const space of spaces) await deleteTestSpace(space).catch(() => undefined);
    await teardown();
  });

  async function newSpace(): Promise<string> {
    const { slug } = await storage.createSpace(`Keeps ${Date.now()} ${++seq}`, owner.id);
    spaces.push(slug);
    await authStore.setMembership(slug, reader.id, 'editor');
    return slug;
  }
  const abs = (space: string, rel: string) => path.join(storage.getSpaceDir(space), rel);
  async function put(space: string, rel: string, content: string): Promise<void> {
    await fs.mkdir(path.dirname(abs(space, rel)), { recursive: true });
    await fs.writeFile(abs(space, rel), content);
  }
  const idAt = async (space: string, rel: string) => (await query<{ id: string }>('SELECT id FROM pages_index WHERE space_slug = $1 AND path = $2', [space, rel]))[0]?.id;
  const restrict = (id: string) => query('INSERT INTO page_access (page_id, owner_id) VALUES ($1, $2)', [id, owner.id]);
  async function ignore(space: string, list: string[]): Promise<void> {
    await query('UPDATE spaces SET scan_ignore = $2 WHERE slug = $1', [space, list]);
    await storage.scanSpace(space);
  }
  /** The paths of the space the reader may open. */
  async function open(space: string): Promise<string[]> {
    const ids = await pageAccess.readablePageIds(reader.id, space, false);
    return (await storage.listEntryMetadata(space)).filter((e) => ids.has(e.id)).map((e) => e.relPath).sort();
  }

  it.each([
    ['a PDF', 'first.pdf', '%PDF-1.4\n', false],
    ['an Office page', 'first.docx', 'PK', false],
    ['a canvas', 'first.canvas', '{"nodes":[],"edges":[]}', false],
    ['a base', 'first.base', 'views:\n  - type: table\n    name: All\n', false],
    ['an artifact', 'first.artifact/index.html', '<p>Plans</p>', false],
    ['a light-footprint document', 'first.md', '# Plans\n', true],
    ['a document that does not parse', 'first.md', '---\ntitle: Fix: keeps rule\n---\n# Plans\n', false],
  ])('%s that was renamed, restricted and ignored comes back closed, with what is below it', async (_name, file, content, light) => {
    const space = await newSpace();
    if (light) await storage.setSpaceScanSettings(space, { lightFootprint: true });
    await put(space, file, content);
    await storage.scanSpace(space);
    const first = file.split('/')[0];
    const id = (await idAt(space, first))!;
    await storage.renamePageSlug(id, 'plans');
    const rel = first.replace('first', 'plans');
    expect(await idAt(space, rel)).toBe(id);
    await put(space, 'plans/alpha.md', '# Alpha\n');
    await storage.scanSpace(space);
    await restrict(id);
    expect(await open(space)).toEqual(['index.md']);

    await ignore(space, [rel]);
    expect(await idAt(space, rel)).toBeUndefined();
    expect(await open(space), 'ignored').toEqual(['index.md']);
    await ignore(space, []);
    expect(await idAt(space, rel)).toBe(id);
    expect(await open(space), 'put back').toEqual(['index.md']);
  }, 60_000);

  it.each(
    (['doc', 'table', 'form', 'board'] as const).flatMap((kind) => [[kind, 'stays'], [kind, 'is ignored too'], [kind, 'is gone']] as const),
  )('a %s whose file got the id of another page (which %s) comes back from the scan-ignore list closed, with what is below it', async (kind, holder) => {
    const space = await newSpace();
    const other = await storage.createPage({ space, parentPath: '', title: 'Zother', kind });
    const plans = await storage.createPage({ space, parentPath: '', title: 'Plans', kind });
    await storage.createPage({ space, parentPath: 'plans', title: 'Alpha', kind: 'doc' });
    // Content copied outside Folio, the id with it.
    const raw = await fs.readFile(abs(space, plans.path), 'utf8');
    expect(raw).toContain(plans.id);
    await put(space, plans.path, `${raw.replace(plans.id, other.id)}\n`);
    await storage.scanSpace(space);
    expect(await idAt(space, plans.path)).toBe(plans.id);
    await restrict(plans.id);
    const before = await open(space);
    expect(before).toContain(other.path);
    expect(before.filter((p) => p.startsWith('plans'))).toEqual([]);

    await ignore(space, holder === 'is ignored too' ? [plans.path, other.path] : [plans.path]);
    if (holder === 'is gone') await fs.rm(abs(space, other.path));
    await storage.scanSpace(space);
    expect(await idAt(space, plans.path)).toBeUndefined();
    await ignore(space, []);
    expect(await idAt(space, plans.path)).toBe(plans.id);
    expect(await idAt(space, other.path)).toBe(holder === 'is gone' ? undefined : other.id);
    expect(await open(space)).toEqual(holder === 'is gone' ? before.filter((p) => p !== other.path) : before);
  }, 60_000);

  it.each([
    ['a document', 'doc', 'drafts.md', false],
    ['a table', 'table', 'drafts.table.md', false],
    ['a base', 'base', 'Drafts.base', false],
    ['a light-footprint document', 'doc', 'drafts.md', true],
  ] as const)('a new page at the place of a lost one (%s) lets the restriction of the folder be lifted', async (_name, kind, rel, light) => {
    const space = await newSpace();
    if (light) await storage.setSpaceScanSettings(space, { lightFootprint: true });
    const lost = await storage.createPage({ space, parentPath: '', title: 'Drafts', kind });
    expect(lost.path).toBe(rel);
    await restrict(lost.id);
    await fs.rm(abs(space, rel));
    await put(space, `${rel.split('.')[0]}/a.md`, '# A\n');
    await storage.scanSpace(space);
    expect(await open(space)).toEqual(['index.md']);
    expect((await storage.createPage({ space, parentPath: '', title: 'Drafts', kind })).path).toBe(rel);
    // Where the id of a page is made from its path, the new page is that page again, and its restriction is lifted as any other.
    const again = (await idAt(space, rel))!;
    expect(again === lost.id).toBe(kind === 'base' || light);
    if (again === lost.id) {
      expect(await open(space)).toEqual(['index.md']);
      await pageAccess.setAccess(owner, await storage.requireEntry(again), 'space', []);
    }
    expect(await open(space)).toEqual([rel, `${rel.split('.')[0]}/a.md`, 'index.md'].sort());
  }, 60_000);

  it('a page whose id a file claims while it is in the trash comes back closed', async () => {
    const space = await newSpace();
    const { id } = await storage.createPage({ space, parentPath: '', title: 'Plans', kind: 'table' });
    await storage.createPage({ space, parentPath: 'plans', title: 'Alpha', kind: 'doc' });
    await restrict(id);
    await storage.deletePage(id, owner.id, async () => {});
    await put(space, 'incoming.table.md', table(id, 'Incoming'));
    await storage.scanSpace(space);
    const [item] = await query<{ id: string }>('SELECT id FROM trash_items WHERE space_slug = $1', [space]);
    await authStore.setMembership(space, owner.id, 'admin');
    await trash.restoreTrashItem(owner, item.id, false);
    expect(await open(space)).toEqual(['incoming.table.md', 'index.md']);
    await fs.appendFile(abs(space, 'plans.table.md'), '\n');
    await storage.scanSpace(space);
    expect(await open(space), 'read again').toEqual(['incoming.table.md', 'index.md']);
  }, 60_000);

  it('a file cannot claim the id of a temporary rule', async () => {
    const space = await newSpace();
    await query("INSERT INTO page_access (page_id, owner_id, space_slug, last_path) VALUES ('restoring-1', $1, $2, 'gone.md')", [owner.id, space]);
    await put(space, 'x.md', '---\nid: restoring-1\n---\n# X\n');
    await storage.scanSpace(space);
    expect(await idAt(space, 'x.md')).not.toBe('restoring-1');
  }, 60_000);

  it('the rule of a lost page goes along when a folder above it is moved or renamed', async () => {
    const space = await newSpace();
    await put(space, 'section/index.md', '# Section\n');
    await put(space, 'section/plans.md', '# Plans\n');
    await put(space, 'section/plans/alpha.md', '# Alpha\n');
    await storage.scanSpace(space);
    await restrict((await idAt(space, 'section/plans.md'))!);
    await fs.rm(abs(space, 'section/plans.md'));
    await storage.scanSpace(space);
    expect(await open(space)).toEqual(['index.md', 'section/index.md']);
    const section = (await idAt(space, 'section/index.md'))!;
    await storage.movePage(section, 'archive');
    expect(await open(space), 'moved').toEqual(['archive/section/index.md', 'index.md']);
    await storage.renamePageSlug(section, 'old');
    expect(await open(space), 'renamed').toEqual(['archive/old/index.md', 'index.md']);
  }, 60_000);

  it('a restricted README.md beside an index.md is not moved, renamed or deleted away from the folder it closes', async () => {
    const space = await newSpace();
    for (const [rel, text] of [['plans/README.md', '# Plans\n'], ['plans/index.md', '# Index\n'], ['plans/alpha.md', '# Alpha\n']]) await put(space, rel, text);
    await storage.scanSpace(space);
    const readme = (await idAt(space, 'plans/README.md'))!;
    await restrict(readme);
    expect(await open(space)).toEqual(['index.md']);
    await expect(storage.movePage(readme, 'archive')).rejects.toMatchObject({ status: 409 });
    await expect(storage.renamePageSlug(readme, 'notes')).rejects.toMatchObject({ status: 409 });
    await expect(storage.deletePage(readme, owner.id, async () => {})).rejects.toMatchObject({ status: 409 });
    expect(await open(space)).toEqual(['index.md']);
    await query('DELETE FROM page_access WHERE page_id = $1', [readme]);
    await storage.movePage(readme, 'archive');
    expect(await open(space)).toContain('archive/README.md');
  }, 60_000);

  describe('after the update', () => {
    /** As 0.4.17 left it: two tables with one id, the row (and the rule) with the copy at the moment. */
    async function twins(): Promise<{ space: string; id: string }> {
      const space = await newSpace();
      const { id } = await storage.createPage({ space, parentPath: '', title: 'Plans', kind: 'table' });
      await storage.createPage({ space, parentPath: 'plans', title: 'Alpha', kind: 'doc' });
      await restrict(id);
      await query("INSERT INTO page_access_grants (page_id, user_id, role) VALUES ($1, $2, 'viewer')", [id, owner.id]);
      await put(space, 'copy.table.md', table(id));
      await query("UPDATE pages_index SET path = 'copy.table.md', file_mtime = NULL WHERE id = $1", [id]);
      await query('UPDATE spaces SET id_twins_settled = false WHERE slug = $1', [space]);
      return { space, id };
    }

    it('the file that loses a shared id to its twin keeps the restriction', async () => {
      const { space, id } = await twins();
      await storage.scanSpace(space);
      expect(await idAt(space, 'copy.table.md')).toBe(id);
      const other = await idAt(space, 'plans.table.md');
      expect(other).toMatch(/^table-[0-9a-f]{24}$/);
      expect(await open(space)).toEqual(['index.md']);
      expect(await query('SELECT role FROM page_access_grants WHERE page_id = $1', [other])).toHaveLength(1);
      // The ids do not change any more.
      await fs.appendFile(abs(space, 'plans.table.md'), '\n');
      await storage.scanSpace(space);
      expect([await idAt(space, 'copy.table.md'), await idAt(space, 'plans.table.md')]).toEqual([id, other]);
    }, 60_000);

    it('a copy that arrives later closes nothing', async () => {
      const { space, id } = await twins();
      await storage.scanSpace(space);
      await put(space, 'handbook.table.md', table(id));
      await put(space, 'handbook/a.md', '# A\n');
      await storage.scanSpace(space);
      expect(await open(space)).toEqual(['handbook.table.md', 'handbook/a.md', 'index.md']);
    }, 60_000);
  });
});
