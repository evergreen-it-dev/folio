/**
 * Who holds a page id when a file claims it (storage.ts idHolder, carriedPageId): a restricted page out of the index still
 * does, a page whose file is gone does not, and a table, form or board that is refused its id lives with one of the index.
 * Real PG and files; server/gitFileIdClaim.test.ts has the way in through git.
 */
import * as fs from 'node:fs/promises';
import * as path from 'node:path';
import { ulid } from 'ulidx';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { TableDoc, User } from '../shared/contracts.js';
import { serializeFormFile } from '../shared/forms/codec.js';
import { serializeTableFile } from '../shared/tables/codec.js';
import * as authStore from './auth/store.js';
import { query } from './db/pool.js';
import { deleteTestSpace, setUpTestSchema } from './db/testSchema.js';
import * as storage from './storage.js';

type Kind = 'table' | 'form' | 'board';
const SUFFIX: Record<Kind, string> = { table: '.table.md', form: '.form.md', board: '.excalidraw.svg' };
const FILE: Record<Kind, (id: string) => string> = {
  table: (id) => serializeTableFile({ meta: { id, version: 1, rowIds: 'none' }, columns: [{ id: 'name', name: 'Name', type: 'text' }], views: [], rows: [], head: '# Incoming\n\n', tail: '' } as unknown as TableDoc),
  form: (id) => serializeFormFile({ meta: { id, version: 1 }, table: 'answers.table.md', title: 'Incoming', public: false, fields: [], body: '' }),
  board: (id) => storage.withBoardId('<svg xmlns="http://www.w3.org/2000/svg"></svg>\n', id),
};

describe('the page id a file carries', () => {
  let teardown: () => Promise<void>;
  let owner: User;
  let seq = 0;
  const spaces: string[] = [];

  beforeAll(async () => {
    teardown = await setUpTestSchema();
    owner = await authStore.createUser({ email: `holder-${Date.now()}@acme.example`, name: 'Owner', passwordHash: 'x', isAdmin: false });
  }, 60_000);
  afterAll(async () => {
    for (const space of spaces) await deleteTestSpace(space).catch(() => undefined);
    await teardown();
  });

  async function newSpace(): Promise<string> {
    const { slug } = await storage.createSpace(`Holder ${Date.now()} ${++seq}`, owner.id);
    spaces.push(slug);
    return slug;
  }
  const abs = (space: string, rel: string) => path.join(storage.getSpaceDir(space), rel);
  async function put(space: string, rel: string, content: string): Promise<void> {
    await fs.mkdir(path.dirname(abs(space, rel)), { recursive: true });
    await fs.writeFile(abs(space, rel), content);
  }
  async function mv(space: string, from: string, to: string): Promise<void> {
    await fs.mkdir(path.dirname(abs(space, to)), { recursive: true });
    await fs.rename(abs(space, from), abs(space, to));
  }
  const idAt = async (space: string, rel: string) => (await query<{ id: string }>('SELECT id FROM pages_index WHERE space_slug = $1 AND path = $2', [space, rel]))[0]?.id;
  const restrict = (id: string) => query('INSERT INTO page_access (page_id, owner_id) VALUES ($1, $2)', [id, owner.id]);
  async function ignore(space: string, list: string[]): Promise<void> {
    await query('UPDATE spaces SET scan_ignore = $2 WHERE slug = $1', [space, list]);
    await storage.scanSpace(space);
  }
  const create = (space: string, title: string, kind: 'doc' | Kind = 'doc') => storage.createPage({ space, parentPath: '', title, kind });

  it.each(['table', 'form', 'board'] as const)('a %s refused its id gets one in the index, which moves with it and never enters the file', async (kind) => {
    const space = await newSpace();
    const { id } = await create(space, 'Plans');
    const rel = `incoming${SUFFIX[kind]}`;
    await put(space, rel, FILE[kind](id));
    await storage.scanSpace(space);
    const given = (await idAt(space, rel))!;
    expect(given).toMatch(new RegExp(`^${kind}-[0-9a-f]{24}$`));
    expect(await idAt(space, 'plans.md')).toBe(id);

    // Every writer of the file.
    if (kind === 'table') {
      await storage.setTableOrder(await storage.requireEntry(given), 3);
      await storage.renameTableFile(given, 'Renamed');
    } else if (kind === 'form') {
      await storage.setFormOrder(await storage.requireEntry(given), 3);
      await storage.renameFormDirect(given, 'Renamed');
    } else {
      for (const write of [
        () => storage.setBoardTitle(given, 'Renamed'),
        async () => storage.setPageDecoration(await storage.requireEntry(given), 'board', { order: 3 }),
        () => storage.writeBoardSvg(given, '<svg xmlns="http://www.w3.org/2000/svg"><g/></svg>\n'),
      ]) {
        await write();
        expect(storage.extractBoardId(await fs.readFile(abs(space, rel), 'utf8'))).toBe(id);
      }
    }
    const text = await fs.readFile(abs(space, rel), 'utf8');
    expect(text).toContain(id);
    expect(text).not.toContain(given);

    await storage.movePage(given, 'archive');
    expect(await idAt(space, `archive/${rel}`)).toBe(given);
    // Outside Folio too, and it stays that page when the holder of the id in its file goes away.
    await mv(space, `archive/${rel}`, rel);
    await storage.scanSpace(space);
    expect(await idAt(space, rel)).toBe(given);
    await fs.rm(abs(space, 'plans.md'));
    await storage.scanSpace(space);
    await fs.appendFile(abs(space, rel), '\n');
    await storage.scanSpace(space);
    expect(await idAt(space, rel)).toBe(given);
  }, 60_000);

  it.each([
    ['incoming.table.md', (id: string) => `---\nid: ${id}\nfolio: table\nversion: 1\ncolumns: 7\n---\n# Broken\n`],
    ['incoming.form.md', (id: string) => `---\nid: ${id}\nfolio: form\n---\n`],
  ])('%s that does not parse takes no id over either', async (rel, broken) => {
    const space = await newSpace();
    const { id } = await create(space, 'Plans');
    await put(space, rel, broken(id));
    await storage.scanSpace(space);
    expect(await idAt(space, 'plans.md')).toBe(id);
    expect(await idAt(space, rel)).toMatch(/^(table|form)-[0-9a-f]{24}$/);
    expect((await storage.requireEntry((await idAt(space, rel))!)).body ?? '').toBe('');
  }, 60_000);

  it('a table moved outside Folio keeps its id, whatever arrives with it', async () => {
    const space = await newSpace();
    const { id: plans } = await create(space, 'Plans', 'table');
    const { id: costs } = await create(space, 'Costs', 'table');
    await restrict(costs);
    // Read before the moved file, as long as it was, and with an id it is refused.
    await put(space, 'a.table.md', (await fs.readFile(abs(space, 'costs.table.md'), 'utf8')).replace(costs, plans));
    await mv(space, 'costs.table.md', 'z/costs.table.md');
    await storage.scanSpace(space);
    expect(await idAt(space, 'z/costs.table.md')).toBe(costs);
    expect(await idAt(space, 'plans.table.md')).toBe(plans);
  }, 60_000);

  it('a move inside Folio tells apart refused files of one size, and leaves no claim behind', async () => {
    const space = await newSpace();
    const { id: plans } = await create(space, 'Plans', 'table');
    await create(space, 'Section');
    await put(space, 'section/index.md', '# Section\n');
    await fs.rm(abs(space, 'section.md'));
    for (const name of ['a', 'b', 'c']) await put(space, `section/${name}.table.md`, FILE.table(plans));
    await storage.scanSpace(space);
    const ids = async (dir: string) => Promise.all(['a', 'b', 'c'].map((name) => idAt(space, `${dir}/${name}.table.md`)));
    const before = await ids('section');
    // The row of the file the scan reads first is now the last one of that size.
    const first = (await fs.readdir(abs(space, 'section'))).find((name) => name.endsWith('.table.md'))!;
    await storage.renameTableFile((await idAt(space, `section/${first}`))!, 'Incominx');
    await storage.movePage((await idAt(space, 'section/index.md'))!, 'archive');
    expect(await ids('archive/section')).toEqual(before);

    await storage.movePage(plans, 'archive');
    await storage.movePage(plans, '');
    await put(space, 'archive/plans.table.md', FILE.table(plans));
    await storage.scanSpace(space);
    expect(await idAt(space, 'plans.table.md')).toBe(plans);
  }, 60_000);

  it('a board that lost its header while its id is one of the index keeps the title it is given', async () => {
    const space = await newSpace();
    const { id } = await create(space, 'Plans');
    const rel = 'incoming.excalidraw.svg';
    await put(space, rel, FILE.board(id));
    await storage.scanSpace(space);
    const given = (await idAt(space, rel))!;
    await put(space, rel, '<svg xmlns="http://www.w3.org/2000/svg"></svg>\n');
    await storage.setBoardTitle(given, 'Renamed');
    await storage.scanSpace(space);
    expect(await storage.requireEntry(given)).toMatchObject({ relPath: rel, title: 'Renamed' });
    // One header, not a second one above the first.
    await storage.setBoardTitle(given, 'Again');
    expect((await fs.readFile(abs(space, rel), 'utf8')).match(/folio-id/g)).toHaveLength(1);
  }, 60_000);

  /** Another text each time: gray-matter does not throw for one it has seen before. */
  const unparseable = () => `---\ntitle: Fix: login ${++seq}\n---\n# First\n`;

  it('a document whose front matter does not parse keeps its id, whatever page its path had before', async () => {
    const space = await newSpace();
    await put(space, 'first.md', unparseable());
    await storage.scanSpace(space);
    const renamed = (await idAt(space, 'first.md'))!;
    await storage.renamePageSlug(renamed, 'handbook');
    await put(space, 'first.md', unparseable());
    await storage.scanSpace(space);
    const arrived = (await idAt(space, 'first.md'))!;
    expect(arrived).not.toBe(renamed);
    expect(await idAt(space, 'handbook.md')).toBe(renamed);
    // Both are read again under the ids they have, also when the first id of the path is free.
    await put(space, 'handbook.md', `${unparseable()}more\n`);
    await storage.scanSpace(space);
    expect((await storage.requireEntry(renamed)).body).toContain('more');
    await fs.rm(abs(space, 'handbook.md'));
    await storage.scanSpace(space);
    await put(space, 'first.md', `${unparseable()}more\n`);
    await storage.scanSpace(space);
    expect((await storage.requireEntry(arrived)).body).toContain('more');
  }, 60_000);

  it.each([
    ['a document without an id', 'plans.md', '# Another page\n'],
    ['a document that does not parse', 'plans.md', unparseable()],
    ['a table refused its id', 'plans.table.md', null],
  ])('a move that failed leaves no id for a later file: %s', async (_name, rel, content) => {
    const space = await newSpace();
    const { id: other } = await create(space, 'Other');
    let id: string;
    if (content === null) {
      await put(space, rel, FILE.table(other));
      await storage.scanSpace(space);
      id = (await idAt(space, rel))!;
    } else ({ id } = await create(space, 'Plans'));
    // Its file is away at the moment of the move only.
    await mv(space, rel, '.aside');
    await expect(storage.movePage(id, 'archive')).rejects.toMatchObject({ status: 409 });
    await expect(storage.renamePageSlug(id, 'renamed')).rejects.toMatchObject({ status: 409 });
    await mv(space, '.aside', rel);
    for (const [n, later] of [`archive/${rel}`, rel.replace('plans', 'renamed')].entries()) await put(space, later, content ? content + n : FILE.table(other));
    await storage.scanSpace(space);
    expect(await idAt(space, rel)).toBe(id);
  }, 60_000);

  it.each([false, true])('of a restricted page is refused to another space while a git sync has its file set aside (scan-ignored: %s)', async (ignored) => {
    const space = await newSpace();
    const { id } = await create(space, 'Plans');
    await restrict(id);
    if (ignored) await ignore(space, ['plans.md']);
    const held = path.join(storage.getRepoDir(space), '.git', 'folio-held');
    await fs.mkdir(held);
    await fs.rename(abs(space, 'plans.md'), path.join(held, 'plans.md'));
    const other = await newSpace();
    await put(other, 'incoming.table.md', FILE.table(id));
    await storage.scanSpace(other);
    await fs.rename(path.join(held, 'plans.md'), abs(space, 'plans.md'));
    await ignore(space, []);
    expect(await idAt(space, 'plans.md')).toBe(id);
  }, 60_000);

  it('follows a table moved outside Folio while the copy of another page is set aside', async () => {
    const space = await newSpace();
    const { id } = await create(space, 'Costs', 'table');
    const held = path.join(storage.getRepoDir(space), '.git', 'folio-held');
    await fs.mkdir(held);
    await fs.writeFile(path.join(held, 'plans.md'), 'an old copy');
    // It stays aside while its path holds something git has never seen.
    await put(space, 'plans.md', '# Newer\n');
    await fs.rename(abs(space, 'costs.table.md'), abs(space, 'budget.table.md'));
    await storage.scanSpace(space);
    expect(await idAt(space, 'budget.table.md')).toBe(id);
    expect(await fs.readdir(held)).toEqual(['plans.md']);
  }, 60_000);

  it.each(['table', 'form', 'board'] as const)('a %s that lost the id in its file leaves none behind for the next file at the place it was moved to', async (kind) => {
    const space = await newSpace();
    const page = await create(space, 'Costs', kind);
    await put(space, page.path, kind === 'board' ? '<svg xmlns="http://www.w3.org/2000/svg"></svg>\n' : '# Costs\n');
    await storage.movePage(page.id, 'archive');
    await fs.rm(abs(space, `archive/${page.path}`));
    await storage.scanSpace(space);
    const next = ulid();
    await put(space, `archive/${page.path}`, FILE[kind](next));
    await storage.scanSpace(space);
    expect(await idAt(space, `archive/${page.path}`)).toBe(next);
  }, 60_000);

  describe('of a restricted page on the scan-ignore list', () => {
    /** `Plans`, restricted, its file at `rel`, out of the index. */
    async function ignoredPlans(rel = 'plans.md') {
      const space = await newSpace();
      const { id } = await create(space, 'Plans');
      await restrict(id);
      await ignore(space, [rel]);
      expect(await idAt(space, rel)).toBeUndefined();
      return { space, id };
    }

    it.each(['table', 'form', 'board'] as const)('comes back to a %s that was refused the id in its file, wherever it was moved', async (kind) => {
      const space = await newSpace();
      const { id: other } = await create(space, 'Other');
      const rel = `incoming${SUFFIX[kind]}`;
      await put(space, rel, FILE[kind](other));
      await storage.scanSpace(space);
      const given = (await idAt(space, rel))!;
      await storage.movePage(given, 'archive');
      await restrict(given);
      await ignore(space, ['archive']);
      expect(await idAt(space, `archive/${rel}`)).toBeUndefined();
      await ignore(space, []);
      expect(await idAt(space, `archive/${rel}`)).toBe(given);
      // Also when nobody has the id in its file any more.
      await ignore(space, ['archive']);
      await fs.rm(abs(space, 'other.md'));
      await ignore(space, []);
      expect(await idAt(space, `archive/${rel}`)).toBe(given);
      await storage.movePage(given, '');
      expect(await idAt(space, rel)).toBe(given);
    }, 60_000);

    it('comes back to a light-footprint document that was renamed', async () => {
      const space = await newSpace();
      await storage.setSpaceScanSettings(space, { lightFootprint: true });
      await put(space, 'first.md', '# Plans\n');
      await storage.scanSpace(space);
      const id = (await idAt(space, 'first.md'))!;
      await storage.renamePageSlug(id, 'plans');
      await restrict(id);
      await ignore(space, ['plans.md']);
      await ignore(space, []);
      expect(await idAt(space, 'plans.md')).toBe(id);
    }, 60_000);

    it('is not taken from the temporary rule of a copy that stopped', async () => {
      const space = await newSpace();
      await storage.setSpaceScanSettings(space, { lightFootprint: true });
      await query("INSERT INTO page_access (page_id, owner_id, space_slug, last_path) VALUES ($1, $2, $3, 'copy.md')", [`copying-${space}-0`, owner.id, space]);
      await put(space, 'copy.md', '# Copy\n');
      await storage.scanSpace(space);
      expect(await idAt(space, 'copy.md')).toMatch(/^doc-[0-9a-f]{24}$/);
    }, 60_000);

    it('is refused to a file of another space', async () => {
      const { space, id } = await ignoredPlans();
      const other = await newSpace();
      await put(other, 'incoming.table.md', FILE.table(id));
      await put(other, 'incoming.md', `---\nid: ${id}\n---\n# Incoming\n`);
      await storage.scanSpace(other);
      expect(await storage.getEntry(id)).toBeUndefined();
      await ignore(space, []);
      expect(await idAt(space, 'plans.md')).toBe(id);
    }, 60_000);

    it('follows its file to another place, also when another page has the old one', async () => {
      const { space, id } = await ignoredPlans();
      await mv(space, 'plans.md', 'archive/plans.md');
      await storage.scanSpace(space);
      expect(await idAt(space, 'archive/plans.md')).toBe(id);

      await mv(space, 'archive/plans.md', '.aside.md');
      await storage.scanSpace(space);
      await put(space, 'archive/plans.md', '# Another page\n');
      await storage.scanSpace(space);
      await mv(space, '.aside.md', 'back.md');
      await storage.scanSpace(space);
      expect(await idAt(space, 'back.md')).toBe(id);
    }, 60_000);

    it.each([
      ['a document', false, '# Plans\n'],
      ['a light-footprint document', true, '# Plans\n'],
      ['a document that does not parse', false, unparseable()],
    ])('is not derived again for a new file at the path it came from: %s', async (_name, light, content) => {
      const space = await newSpace();
      if (light) await storage.setSpaceScanSettings(space, { lightFootprint: true });
      await put(space, 'first.md', content);
      await storage.scanSpace(space);
      const id = (await idAt(space, 'first.md'))!;
      await storage.renamePageSlug(id, 'plans');
      await restrict(id);
      await ignore(space, ['plans.md']);
      await put(space, 'first.md', `${content}incoming\n`);
      await storage.scanSpace(space);
      expect(await idAt(space, 'first.md')).toBeDefined();
      expect(await idAt(space, 'first.md')).not.toBe(id);
      // Its own file, brought back there, is that page again.
      await fs.rm(abs(space, 'first.md'));
      await storage.scanSpace(space);
      await fs.appendFile(abs(space, 'plans.md'), 'back\n');
      await mv(space, 'plans.md', 'first.md');
      await storage.scanSpace(space);
      expect(await idAt(space, 'first.md')).toBe(id);
    }, 60_000);
  });
});
