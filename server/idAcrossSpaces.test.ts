/**
 * A page id between two spaces (storage.ts mayTakeId): it follows a file that was carried over, and stays with its
 * space, with the rule, the comments and the history, as long as the page may still be there under another path. A page
 * that was restricted is open at no moment, whatever id it ends up with. Real PG and files.
 */
import * as fs from 'node:fs/promises';
import * as path from 'node:path';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import type { User } from '../shared/contracts.js';
import { notClosedSql } from './access/roleSql.js';
import * as authStore from './auth/store.js';
import { query } from './db/pool.js';
import { deleteTestSpace, setUpTestSchema } from './db/testSchema.js';
import * as storage from './storage.js';

describe('a page id between two spaces', { timeout: 60_000 }, () => {
  let teardown: () => Promise<void>;
  let owner: User;
  let member: User;
  let seq = 0;
  const spaces: string[] = [];

  beforeAll(async () => {
    teardown = await setUpTestSchema();
    const mk = (name: string) => authStore.createUser({ email: `across-${name}-${Date.now()}@acme.example`, name, passwordHash: 'x', isAdmin: false });
    owner = await mk('owner');
    member = await mk('member');
  }, 60_000);
  afterAll(async () => {
    for (const space of spaces) await deleteTestSpace(space).catch(() => undefined);
    await teardown();
  });

  async function newSpace(): Promise<string> {
    const { slug } = await storage.createSpace(`Across ${Date.now()} ${++seq}`, owner.id);
    spaces.push(slug);
    await authStore.setMembership(slug, member.id, 'editor');
    return slug;
  }
  const abs = (space: string, rel: string) => path.join(storage.getSpaceDir(space), rel);
  async function put(space: string, rel: string, content: string): Promise<void> {
    await fs.mkdir(path.dirname(abs(space, rel)), { recursive: true });
    await fs.writeFile(abs(space, rel), content);
  }
  async function mv(from: [string, string], to: [string, string]): Promise<void> {
    await fs.mkdir(path.dirname(abs(...to)), { recursive: true });
    await fs.rename(abs(...from), abs(...to));
  }
  const idAt = async (space: string, rel: string) => (await query<{ id: string }>('SELECT id FROM pages_index WHERE space_slug = $1 AND path = $2', [space, rel]))[0]?.id;
  const restrict = (id: string) => query('INSERT INTO page_access (page_id, owner_id) VALUES ($1, $2)', [id, owner.id]);
  /** What the member can read of the space. */
  const open = async (space: string) =>
    (await query<{ path: string }>(`SELECT p.path FROM pages_index p WHERE p.space_slug = $2 AND ${notClosedSql('p.id', { user: '$1', space: '$2' })} ORDER BY p.path`, [member.id, space])).map((r) => r.path);
  const claiming = (id: string) => `---\nid: ${id}\n---\n# Incoming\n`;

  /** `docs/plans.md` in a space of its own, and another, empty space. */
  async function plans(restricted = true) {
    const space = await newSpace();
    const other = await newSpace();
    const { id } = await storage.createPage({ space, parentPath: 'docs', title: 'Plans', kind: 'doc' });
    if (restricted) await restrict(id);
    return { space, other, id };
  }

  it.each(['the other space', 'its own space'])('stays with a restricted page that was renamed on disk (scanned first: %s)', async (first) => {
    const { space, other, id } = await plans();
    await mv([space, 'docs/plans.md'], [space, 'archive/budget.md']);
    await put(other, 'incoming.md', claiming(id));
    const order = first === 'its own space' ? [space, other] : [other, space];
    for (const slug of [...order, ...order]) await storage.scanSpace(slug);
    expect(await idAt(space, 'archive/budget.md')).toBe(id);
    expect(await open(space)).toEqual(['index.md']);
    expect(await idAt(other, 'incoming.md')).not.toBe(id);
    expect(await query('SELECT space_slug FROM page_access WHERE page_id = $1', [id])).toEqual([{ space_slug: space }]);
  });

  it('stays with an open page that was renamed on disk, and its comments with it', async () => {
    const { space, other, id } = await plans(false);
    await mv([space, 'docs/plans.md'], [space, '.aside/budget.md']);
    await put(other, 'incoming.md', claiming(id));
    await storage.scanSpace(other);
    expect(await idAt(other, 'incoming.md')).toMatch(/^doc-/);
    await mv([space, '.aside/budget.md'], [space, 'budget.md']);
    await storage.scanSpace(space);
    expect(await idAt(space, 'budget.md')).toBe(id);
    expect(await open(other)).toContain('incoming.md');
  });

  it('a restricted page whose file was away for a while comes back closed', async () => {
    for (const scanned of [false, true]) {
      const { space, other, id } = await plans();
      const file = await fs.readFile(abs(space, 'docs/plans.md'), 'utf8');
      await fs.rm(abs(space, 'docs/plans.md'));
      if (scanned) await storage.scanSpace(space);
      await put(other, 'incoming.md', claiming(id));
      await storage.scanSpace(other);
      expect(await open(other)).toEqual(['index.md']);
      await put(space, 'back.md', file);
      await storage.scanSpace(space);
      expect(await idAt(space, 'back.md')).toBeDefined();
      expect(await open(space)).toEqual(['index.md']);
    }
  });

  it.each(['the folder of the page', 'another folder'])('waits while %s cannot be read', async (which) => {
    const { space, other, id } = await plans();
    const folder = which === 'another folder' ? 'archive' : 'docs';
    if (folder === 'archive') await mv([space, 'docs/plans.md'], [space, 'archive/plans.md']);
    await put(other, 'incoming/index.md', claiming(id));
    await put(other, 'incoming/child.md', '# Child\n');
    await fs.chmod(abs(space, folder), 0o000);
    try {
      await storage.scanSpace(other);
      expect(await storage.getEntry(id)).toMatchObject({ space });
      expect(await open(other)).toEqual(['index.md']);
      expect(storage.isSpaceFullyScanned(other)).toBe(false);
    } finally {
      await fs.chmod(abs(space, folder), 0o755);
    }
    await storage.scanSpace(space);
    await storage.scanSpace(other);
    expect(await idAt(space, `${folder}/plans.md`)).toBe(id);
    expect(await open(space)).toEqual(['index.md']);
    expect(await idAt(other, 'incoming/index.md')).toMatch(/^doc-/);
    expect(await idAt(other, 'incoming/child.md')).toBeDefined();
  });

  it('within one space, waits while the folder of the page cannot be read', async () => {
    const { space, id } = await plans();
    await put(space, 'incoming.md', claiming(id));
    await fs.chmod(abs(space, 'docs'), 0o000);
    try {
      await storage.scanSpace(space);
    } finally {
      await fs.chmod(abs(space, 'docs'), 0o755);
    }
    expect(await idAt(space, 'incoming.md')).toBeUndefined();
    await storage.scanSpace(space);
    expect(await idAt(space, 'docs/plans.md')).toBe(id);
    expect(await open(space)).not.toContain('docs/plans.md');
  });

  it('waits while git is at work in the space of the page', async () => {
    const { space, other, id } = await plans();
    await fs.rm(abs(space, 'docs/plans.md'));
    await put(other, 'incoming.md', claiming(id));
    const lock = path.join(storage.getRepoDir(space), '.git', 'index.lock');
    await fs.writeFile(lock, '');
    await storage.scanSpace(other);
    expect(await idAt(other, 'incoming.md')).toBeUndefined();
    await fs.rm(lock);
    await storage.scanSpace(other);
    expect(await idAt(other, 'incoming.md')).toBe(id);
  });

  it.each([
    ['the new space', true],
    ['the old space', true],
    ['the new space', false],
  ])('follows a file carried to another space, with its rule (scanned first: %s, restricted: %s)', async (first, restricted) => {
    const { space, other, id } = await plans(restricted);
    await mv([space, 'docs/plans.md'], [other, 'plans.md']);
    for (const slug of first === 'the new space' ? [other, space] : [space, other]) await storage.scanSpace(slug);
    expect(await idAt(other, 'plans.md')).toBe(id);
    expect(await open(other)).toEqual(restricted ? ['index.md'] : ['index.md', 'plans.md']);
    // The rule belongs to the new space: it does not go away with the old one.
    await deleteTestSpace(space);
    expect(await open(other)).toEqual(restricted ? ['index.md'] : ['index.md', 'plans.md']);
  });

  it('follows many files carried at once', async () => {
    const space = await newSpace();
    const other = await newSpace();
    const names = Array.from({ length: 30 }, (_, n) => `p${n}.md`);
    for (const name of names) await put(space, `box/${name}`, `---\nid: ${name}-${space}\n---\n# ${name}\n`);
    await storage.scanSpace(space);
    await mv([space, 'box'], [other, 'box']);
    await storage.scanSpace(other);
    for (const name of names) expect(await idAt(other, `box/${name}`)).toBe(`${name}-${space}`);
  });

  it('is not taken from a page whose file never had it', async () => {
    const space = await newSpace();
    const other = await newSpace();
    await storage.setSpaceScanSettings(space, { lightFootprint: true });
    await put(space, 'deck.pdf', '%PDF-1.4');
    await storage.scanSpace(space);
    const note = await storage.createPage({ space, parentPath: '', title: 'Note', kind: 'doc' });
    expect(await fs.readFile(abs(space, 'note.md'), 'utf8')).not.toContain(note.id);
    const deck = (await idAt(space, 'deck.pdf'))!;
    for (const id of [deck, note.id]) await restrict(id);
    await mv([space, 'deck.pdf'], [space, 'a/deck.pdf']);
    await mv([space, 'note.md'], [space, 'a/note.md']);
    await put(other, 'one.md', claiming(deck));
    await put(other, 'two.md', claiming(note.id));
    await storage.scanSpace(other);
    await storage.scanSpace(space);
    expect(await idAt(space, 'a/deck.pdf')).toBe(deck);
    expect(await idAt(space, 'a/note.md')).toBe(note.id);
    expect(await open(space)).toEqual(['index.md']);
  });

  it('a restricted page renamed on disk beside a copy with its id: neither is open', async () => {
    const { space, id } = await plans();
    await fs.copyFile(abs(space, 'docs/plans.md'), abs(space, 'copy.md'));
    await mv([space, 'docs/plans.md'], [space, 'zz.md']);
    await storage.scanSpace(space);
    expect([await idAt(space, 'copy.md'), await idAt(space, 'zz.md')]).toContain(id);
    expect(await open(space)).toEqual(['index.md']);
  });

  it('is not taken from a light-footprint page, and the file that claims the id of a restricted one is restricted too', async () => {
    const space = await newSpace();
    const other = await newSpace();
    await storage.setSpaceScanSettings(space, { lightFootprint: true });
    const source = await storage.createPage({ space, parentPath: '', title: 'Source', kind: 'doc' });
    const notes: string[] = [];
    // The id of a copy looks like one a file could have.
    for (const [n, name] of ['open.md', 'closed.md'].entries()) {
      const copy = await storage.copyPage(source.id, space, '');
      expect(copy.id).not.toMatch(/^doc-/);
      await storage.renamePageSlug(copy.id, name.slice(0, -3));
      expect(await fs.readFile(abs(space, name), 'utf8')).not.toContain(copy.id);
      notes[n] = copy.id;
    }
    await restrict(notes[1]);
    for (const name of ['open.md', 'closed.md']) await mv([space, name], [space, `a/${name}`]);
    await put(other, 'open.md', claiming(notes[0]));
    await put(other, 'closed.md', claiming(notes[1]));
    await storage.scanSpace(other);
    // Neither file can be that page: a light-footprint page has its id in the index only.
    for (const name of ['open.md', 'closed.md']) expect(await idAt(other, name)).toMatch(/^doc-/);
    expect(await open(other)).toEqual(['index.md', 'open.md']);
  });

  it('within one space, a file does not get an id made from the path of another page', async () => {
    const space = await newSpace();
    await storage.setSpaceScanSettings(space, { lightFootprint: true });
    await put(space, 'zz.md', '# Plans\n');
    await storage.scanSpace(space);
    const id = (await idAt(space, 'zz.md'))!;
    expect(id).toMatch(/^doc-/);
    await restrict(id);
    await mv([space, 'zz.md'], [space, 'zzz.md']);
    await put(space, 'incoming.md', claiming(id));
    await storage.scanSpace(space);
    expect(await idAt(space, 'zzz.md')).toBe(id);
    expect(await idAt(space, 'incoming.md')).not.toBe(id);
  });

  it('a file without an id waits while it may be a restricted one from a folder that cannot be read', async () => {
    const space = await newSpace();
    await put(space, 'docs/deck.pdf', '%PDF-1.4 one');
    await storage.scanSpace(space);
    await restrict((await idAt(space, 'docs/deck.pdf'))!);
    await put(space, 'incoming.pdf', '%PDF-1.4 two');
    await fs.chmod(abs(space, 'docs'), 0o000);
    try {
      await storage.scanPaths(space, { files: ['incoming.pdf'] });
      expect(await idAt(space, 'incoming.pdf')).toBeUndefined();
    } finally {
      await fs.chmod(abs(space, 'docs'), 0o755);
    }
    await storage.scanSpace(space);
    expect(await open(space)).toEqual(['incoming.pdf', 'index.md']);
  });

  it('is not taken when its own space finds the page again right before the write', async () => {
    const { space, other, id } = await plans();
    // Out of the space for now: nowhere to be found.
    const aside = path.join(storage.getRepoDir(space), '.git', 'aside.md');
    await fs.rename(abs(space, 'docs/plans.md'), aside);
    const git = await import('./git.js');
    const real = git.hasHeldFiles;
    let looks = 0;
    await put(other, 'incoming.md', claiming(id));
    vi.spyOn(git, 'hasHeldFiles').mockImplementation(async (...args) => {
      const held = await real(...args);
      // Asked about the page's own place once to choose the id, and once more by the write.
      if (args[0] === storage.getRepoDir(space) && args[1] === 'docs/plans.md' && ++looks === 2) {
        vi.restoreAllMocks();
        await fs.rename(aside, abs(space, 'budget.md'));
        await storage.scanSpace(space);
      }
      return held;
    });
    await storage.scanSpace(other);
    expect(looks).toBe(2);
    expect(await idAt(space, 'budget.md')).toBe(id);
    await storage.scanSpace(space);
    await storage.scanSpace(other);
    expect(await idAt(space, 'budget.md')).toBe(id);
    expect(await open(space)).toEqual(['index.md']);
  });
});
