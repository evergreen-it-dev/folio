/**
 * A page restricted only by inheritance stays closed at EVERY moment while its subtree enters or changes place in the
 * index, which is written page by page: trash restore (also interrupted), copy (also interrupted), move, rename, a sync.
 * The deterministic cases look through the member's eyes after each index write; the probe cases do it concurrently.
 */
import * as fs from 'node:fs/promises';
import * as path from 'node:path';
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import type { User } from '../shared/contracts.js';
import { notClosedSql } from './access/roleSql.js';
import * as authStore from './auth/store.js';
import * as lateWrite from './cluster/lateWrite.js';
import { resolveCopyScope } from './copyScope.js';
import { query, queryOne } from './db/pool.js';
import { setUpTestSchema, deleteTestSpace } from './db/testSchema.js';
import * as gitSync from './gitSync.js';
import * as pageAccess from './pageAccess.js';
import * as propsSidecar from './propsSidecar.js';
import * as storage from './storage.js';
import { parserSafe } from './searchText.js';
import * as service from './trash/service.js';
import { __setTrashRootForTests } from './trash/paths.js';

let teardownSchema: () => Promise<void>;
let trashRoot: string;
let owner: User;
let member: User;
let count = 0;
const slugs: string[] = [];

beforeAll(async () => {
  teardownSchema = await setUpTestSchema();
  await fs.mkdir(path.dirname(storage.REPOS_DIR), { recursive: true });
  trashRoot = await fs.mkdtemp(path.join(path.dirname(storage.REPOS_DIR), '.trash-test-'));
  __setTrashRootForTests(trashRoot);
  const mk = (name: string) => authStore.createUser({ email: `window-${name}-${Date.now()}@example.com`, name, passwordHash: 'x', isAdmin: false });
  owner = await mk('owner');
  member = await mk('member');
}, 60_000);

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
});

afterAll(async () => {
  await gitSync.flushAllPendingSyncs();
  for (const slug of slugs) await deleteTestSpace(slug).catch(() => {});
  await teardownSchema();
  __setTrashRootForTests(null);
  await fs.rm(trashRoot, { recursive: true, force: true }).catch(() => {});
});

async function makeSpace(): Promise<string> {
  const slug = (await storage.createSpace(`Window ${Date.now()} ${count++}`, owner.id)).slug;
  slugs.push(slug);
  await authStore.setMembership(slug, owner.id, 'admin');
  await authStore.setMembership(slug, member.id, 'editor');
  return slug;
}

async function doc(space: string, parentPath: string, title: string): Promise<storage.PageIndexEntry> {
  const meta = await storage.createPage({ space, parentPath, title, kind: 'doc' });
  await storage.writeDocBody(meta.id, `# ${title}\n\nTOPSECRET words of ${title}\n`);
  return storage.requireEntry(meta.id);
}

const restrict = (pageId: string) => query('INSERT INTO page_access (page_id, owner_id) VALUES ($1, $2)', [pageId, owner.id]);

/** `vault.md` (restricted) with `vault/inner.md` and `vault/inner/deep.md`, restricted by inheritance only. */
async function subtree(space: string, under = '') {
  const root = await doc(space, under, 'Vault');
  const dir = `${under ? `${under}/` : ''}vault`;
  const inner = await doc(space, dir, 'Inner');
  const deep = await doc(space, `${dir}/inner`, 'Deep');
  await restrict(root.id);
  return { root, inner, deep };
}

/**
 * Every indexed page holding the secret that the member can read, in ONE statement (the condition of the tree, search
 * and the page API), so that a concurrent writer cannot come between the row and its rules.
 */
async function leaks(space: string): Promise<string[]> {
  const rows = await query<{ path: string }>(
    `SELECT p.path FROM pages_index p WHERE p.space_slug = $2 AND p.plain_text LIKE '%TOPSECRET%' AND ${notClosedSql('p.id', { user: '$1', space: '$2' })}`,
    [member.id, space],
  );
  return rows.map((row) => row.path);
}

/** Looks after every page file the scan has indexed. */
function watch(space: string): Set<string> {
  const seen = new Set<string>();
  const real = lateWrite.recordExternalFileGeneration;
  vi.spyOn(lateWrite, 'recordExternalFileGeneration').mockImplementation(async (abs) => {
    for (const p of await leaks(space)) seen.add(p);
    return real(abs);
  });
  return seen;
}

/** Runs `op` with a member reading the space all the time. */
async function probe(space: string, ms: number, op: (round: number) => Promise<void>): Promise<string[]> {
  const seen = new Set<string>();
  let running = true;
  const reader = (async () => {
    while (running) for (const p of await leaks(space)) seen.add(p);
  })();
  const until = Date.now() + ms;
  try {
    for (let round = 0; Date.now() < until; round++) await op(round);
  } finally {
    running = false;
    await reader;
  }
  return [...seen];
}

async function trash(pageId: string): Promise<string> {
  await storage.deletePage(pageId, owner.id, async () => {});
  return (await queryOne<{ id: string }>('SELECT id FROM trash_items WHERE page_id = $1 ORDER BY deleted_at DESC', [pageId]))!.id;
}

const scopeFor = async (id: string) => resolveCopyScope(owner, await storage.requireEntry(id), true);

/** The member sees no secret anywhere and the owner has all `n` pages. */
async function expectClosed(space: string, n: number): Promise<void> {
  expect(await leaks(space)).toEqual([]);
  const rows = await query(`SELECT 1 FROM pages_index WHERE space_slug = $1 AND plain_text LIKE '%TOPSECRET%'`, [space]);
  expect(rows).toHaveLength(n);
  expect((await pageAccess.readablePageIds(owner.id, space, true)).size).toBeGreaterThanOrEqual(n);
}

describe('nothing below a restricted page is open between index writes', { timeout: 40_000 }, () => {
  it('trash restore', async () => {
    const space = await makeSpace();
    const { root } = await subtree(space);
    const item = await trash(root.id);
    const seen = watch(space);
    await service.restoreTrashItem(owner, item, false);
    expect([...seen]).toEqual([]);
    await expectClosed(space, 3);
  });

  it('trash restore of a directory index page', async () => {
    const space = await makeSpace();
    await fs.mkdir(path.join(storage.getSpaceDir(space), 'box/aaa'), { recursive: true });
    const put = (rel: string, id: string) => fs.writeFile(path.join(storage.getSpaceDir(space), rel), `---\nid: ${id}-${space}\n---\n# ${id}\n\nTOPSECRET\n`);
    await put('box/index.md', 'box');
    await put('box/aaa/index.md', 'sub');
    await put('box/aaa/x.md', 'x');
    await put('box/b.md', 'b');
    await storage.scanSpace(space);
    await restrict(`box-${space}`);
    const item = await trash(`box-${space}`);
    const seen = watch(space);
    await service.restoreTrashItem(owner, item, false);
    expect([...seen]).toEqual([]);
    await expectClosed(space, 4);
  });

  it('space restore', async () => {
    const space = await makeSpace();
    await subtree(space);
    await storage.deleteSpace(space, owner.id);
    const item = (await queryOne<{ id: string }>(`SELECT id FROM trash_items WHERE space_slug = $1 AND kind = 'space'`, [space]))!.id;
    const seen = watch(space);
    await service.restoreTrashItem(owner, item, false);
    expect([...seen]).toEqual([]);
    await expectClosed(space, 3);
  });

  it('an interrupted restore finished at the next start', async () => {
    const space = await makeSpace();
    const { root } = await subtree(space);
    const item = await trash(root.id);
    const spy = vi.spyOn(storage, 'scanSpace').mockRejectedValueOnce(new Error('stopped'));
    await expect(service.restoreTrashItem(owner, item, false)).rejects.toThrow('stopped');
    spy.mockRestore();
    const seen = watch(space);
    await service.settlePendingRestores();
    await storage.scanSpaceForBoot(space);
    expect([...seen]).toEqual([]);
    await expectClosed(space, 3);
  });

  it('a restricted page that cannot be indexed keeps its new children out of the index', async () => {
    const space = await makeSpace();
    const { root } = await subtree(space);
    const item = await trash(root.id);
    // The restricted page's row cannot be written.
    await query(`CREATE OR REPLACE FUNCTION window_refuse() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN IF NEW.id = '${root.id}' THEN RAISE EXCEPTION 'refused'; END IF; RETURN NEW; END; $$`);
    await query('CREATE TRIGGER window_refuse BEFORE INSERT ON pages_index FOR EACH ROW EXECUTE PROCEDURE window_refuse()');
    try {
      await service.restoreTrashItem(owner, item, false);
      expect(await leaks(space)).toEqual([]);
    } finally {
      await query('DROP TRIGGER window_refuse ON pages_index');
    }
    await storage.scanSpace(space);
    await expectClosed(space, 3);
  });

  it('an index page is indexed before a README that sorts ahead of it', async () => {
    const space = await makeSpace();
    await fs.mkdir(path.join(storage.getSpaceDir(space), 'box'), { recursive: true });
    for (const name of ['README', 'index']) {
      await fs.writeFile(path.join(storage.getSpaceDir(space), `box/${name}.md`), `---\nid: ${name}-${space}\n---\n# ${name}\n\nTOPSECRET\n`);
    }
    await restrict(`index-${space}`);
    const seen = watch(space);
    await storage.scanSpace(space);
    expect([...seen]).toEqual([]);
    await expectClosed(space, 2);
  });

  /** Refuses the index row of `id` while its path matches `like`: a page that fails to index where it arrived. */
  async function refusing<T>(id: string, like: string, run: () => Promise<T>): Promise<T> {
    await query(`CREATE OR REPLACE FUNCTION window_refuse() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN IF NEW.id = '${id}' AND NEW.path LIKE '${like}' THEN RAISE EXCEPTION 'refused'; END IF; RETURN NEW; END; $$`);
    await query('CREATE TRIGGER window_refuse BEFORE INSERT ON pages_index FOR EACH ROW EXECUTE PROCEDURE window_refuse()');
    try {
      return await run();
    } finally {
      await query('DROP TRIGGER window_refuse ON pages_index');
    }
  }

  it('a moved restricted page that fails to index keeps its folder out, and no page data is dropped', async () => {
    const space = await makeSpace();
    const { root, inner, deep } = await subtree(space);
    const at = (rel: string) => path.join(storage.getSpaceDir(space), rel);
    await fs.rename(at('vault.md'), at('zz.md'));
    await fs.rename(at('vault'), at('zz'));
    await refusing(root.id, 'zz.md', async () => {
      const seen = watch(space);
      await storage.scanSpace(space);
      vi.restoreAllMocks();
      expect([...seen]).toEqual([]);
      expect(await leaks(space)).toEqual([]);
      // The rows (and whatever hangs off them) wait for a scan that can move them.
      expect(await query('SELECT 1 FROM pages_index WHERE id = ANY($1::text[])', [[root.id, inner.id, deep.id]])).toHaveLength(3);
    });
    await storage.scanSpace(space);
    expect((await storage.requireEntry(deep.id)).relPath).toBe('zz/inner/deep.md');
    await expectClosed(space, 3);
  });

  it('a page deleted from disk leaves the index while another page fails', async () => {
    const space = await makeSpace();
    const gone = await doc(space, '', 'Gone');
    const bad = await doc(space, '', 'Bad');
    await fs.rm(path.join(storage.getSpaceDir(space), 'gone.md'));
    await fs.appendFile(path.join(storage.getSpaceDir(space), 'bad.md'), '\nmore\n');
    await refusing(bad.id, '%', () => storage.scanSpace(space));
    expect(await storage.getEntry(gone.id)).toBeUndefined();
  });

  const hold = (space: string, rel: string, token: string) =>
    query(`INSERT INTO page_access (page_id, owner_id, space_slug, last_path) VALUES ($1, $2::uuid, $3, $4)`, [`copying-${token}-1`, member.id, space, rel]);
  const holdsIn = async (space: string) => (await query<{ last_path: string }>(`SELECT last_path FROM page_access WHERE space_slug = $1 AND starts_with(page_id, 'copying-')`, [space])).map((r) => r.last_path).sort();

  it('a rule a dead copy left where no file is does not reach a page created there', async () => {
    const space = await makeSpace();
    await hold(space, 'plans.md', `dead${count}`);
    const page = await doc(space, '', 'Plans');
    await storage.scanSpace(space);
    expect(await query('SELECT 1 FROM page_access WHERE space_slug = $1', [space])).toEqual([]);
    expect((await pageAccess.readablePageIds(owner.id, space, true)).has(page.id)).toBe(true);
    expect((await pageAccess.readablePageIds(member.id, space, false)).has(page.id)).toBe(true);
  });

  it('a full scan drops the rules of a dead copy that have no file, and leaves those of a running one', async () => {
    const space = await makeSpace();
    await hold(space, 'never/written.md', `dead${count}`);
    await hold(space, 'still/coming.md', `alive${count}`);
    // The running copy of another pod: its lock is held on a connection of its own.
    const release = await storage.lockCopy(`alive${count}`);
    try {
      await storage.scanSpace(space);
      expect(await holdsIn(space)).toEqual(['still/coming.md']);
    } finally {
      await release();
    }
    await storage.scanSpace(space);
    expect(await holdsIn(space)).toEqual([]);
  });

  it('a scan during a copy leaves its temporary rules alone', async () => {
    const space = await makeSpace();
    const { root } = await subtree(space);
    const other = await makeSpace();
    const real = lateWrite.copyRepoPath;
    let during: string[] = [];
    vi.spyOn(lateWrite, 'copyRepoPath').mockImplementation(async (from, to, opts) => {
      await storage.scanSpace(other);
      during = await holdsIn(other);
      return real(from, to, opts);
    });
    await storage.copyPage(root.id, other, '', undefined, true, await scopeFor(root.id));
    expect(during).toHaveLength(3);
    expect(await holdsIn(other)).toEqual([]);
    expect(await leaks(other)).toEqual([]);
  });

  it('files of a copy that is frozen while it still holds its lock are indexed closed by another pod', async () => {
    const space = await makeSpace();
    await subtree(space);
    const other = await makeSpace();
    // What the frozen pod left: rules and files, nothing indexed, its lock held on a connection that stays open.
    const token = `frozen${count}`;
    const files = ['vault.md', 'vault/inner.md', 'vault/inner/deep.md'];
    for (const [n, rel] of files.entries()) {
      await query(`INSERT INTO page_access (page_id, owner_id, space_slug, last_path) VALUES ($1, $2, $3, $4)`, [`copying-${token}-${n}`, owner.id, other, rel]);
      const to = path.join(storage.getSpaceDir(other), rel);
      await fs.mkdir(path.dirname(to), { recursive: true });
      await fs.copyFile(path.join(storage.getSpaceDir(space), rel), to);
    }
    const release = await storage.lockCopy(token);
    try {
      const seen = watch(other);
      await storage.scanSpaceForBoot(other);
      expect([...seen]).toEqual([]);
      await expectClosed(other, 3);
      // Only the owner of the lock, or its end, retires the temporary rules.
      expect(await holdsIn(other)).toEqual([...files].sort());
    } finally {
      await release();
    }
    await storage.scanSpace(other);
    expect(await holdsIn(other)).toEqual([]);
    await expectClosed(other, 3);
  });

  /**
   * `run` while the copy of a frozen pod keeps the rules of `places` in a new space, and its lock. `put` writes a file as that
   * copy does, `release` ends its session.
   */
  async function frozenCopy(places: string[], run: (space: string, put: (rel: string, text: string) => Promise<void>, release: () => Promise<void>) => Promise<void>): Promise<void> {
    const space = await makeSpace();
    const token = `frozen${count}`;
    const release = await storage.lockCopy(token);
    try {
      for (const [n, rel] of places.entries()) {
        await query(`INSERT INTO page_access (page_id, owner_id, space_slug, last_path) VALUES ($1, $2, $3, $4)`, [`copying-${token}-${n}`, owner.id, space, rel]);
      }
      const put = async (rel: string, text: string): Promise<void> => {
        const to = path.join(storage.getSpaceDir(space), rel);
        await fs.mkdir(path.dirname(to), { recursive: true });
        await fs.writeFile(to, text);
      };
      await run(space, put, release);
    } finally {
      await release();
    }
  }
  const idAt = async (space: string, rel: string) => (await storage.getEntryIdByExactPath(space, rel))!;
  const memberReads = async (space: string, id: string) => (await pageAccess.readablePageIds(member.id, space, false)).has(id);
  const ownerReads = async (space: string, id: string) => (await pageAccess.readablePageIds(owner.id, space, true)).has(id);

  it('a form made from a table waits for a copy to the same folder, and does not take its rule', async () => {
    const space = await makeSpace();
    await fs.mkdir(path.join(storage.getSpaceDir(space), 'box'));
    await fs.writeFile(path.join(storage.getSpaceDir(space), 'box/index.md'), `---\nid: box-${space}\n---\n# Box\n`);
    await storage.scanSpace(space);
    const secret = await storage.createPage({ space, parentPath: '', title: 'Box', kind: 'table' });
    const form = await storage.createFormFromTable(secret.id);
    expect((await storage.requireEntry(form.id)).relPath).toBe('box/box.form.md');
    await storage.renameFormDirect(form.id, 'TOPSECRET');
    await restrict(`box-${space}`);
    const other = await makeSpace();
    const table = await storage.createPage({ space: other, parentPath: '', title: 'Box', kind: 'table' });
    let made: Promise<Array<{ id: string }>> | undefined;
    let early: unknown;
    vi.spyOn(lateWrite, 'copyRepoPath').mockImplementation(async (from, to) => {
      made = Promise.all([storage.createFormFromTable(table.id), storage.createFormFromTable(table.id)]);
      early = await Promise.race([made, new Promise((resolve) => setTimeout(resolve, 500, 'waits'))]);
      // Stops with a child there, without its parent.
      await fs.mkdir(to, { recursive: true });
      await fs.copyFile(path.join(from, 'box.form.md'), path.join(to, 'box.form.md'));
      throw new Error('stopped');
    });
    await expect(storage.copyPage(`box-${space}`, other, '', undefined, true, await scopeFor(`box-${space}`))).rejects.toThrow('stopped');
    vi.restoreAllMocks();
    const own = await made!;
    await storage.scanSpace(other);
    expect(await leaks(other)).toEqual([]);
    expect(await query(`SELECT 1 FROM pages_index WHERE space_slug = $1 AND plain_text LIKE '%TOPSECRET%'`, [other])).toHaveLength(1);
    expect(early).toBe('waits');
    const entries = await Promise.all(own.map(({ id }) => storage.requireEntry(id)));
    expect(entries.map((e) => e.relPath).sort()).toEqual(['box/box-2.form.md', 'box/box-3.form.md']);
    for (const { id } of own) expect(await memberReads(other, id)).toBe(true);
  });

  /** The places of a copy, one for each way to make a page, and what the copy writes there. `plain.md` carries no id. */
  const COPIED: Record<string, string> = {
    'vault.md': '---\nid: copied-vault\n---\n# Vault\n\nTOPSECRET\n',
    'plain.md': '# Plain\n\nTOPSECRET\n',
    'sketch.excalidraw.svg': '<svg xmlns="http://www.w3.org/2000/svg"><!-- TOPSECRET --></svg>\n',
    'sheet.table.md': '# Sheet\n\nTOPSECRET\n',
    'grid/grid.form.md': '# Grid\n\nTOPSECRET\n',
    'poll/poll.table.md': '# Poll\n\nTOPSECRET\n',
    'List.base': 'views: []\n',
    'deck.pdf': '%PDF-1.4 TOPSECRET',
    'demo.artifact/index.html': '<title>TOPSECRET</title>',
    'open.md': '# Open\n\nTOPSECRET\n',
  };
  const PLACES = Object.keys(COPIED).map((rel) => rel.replace('/index.html', ''));
  const putAll = async (put: (rel: string, text: string) => Promise<void>) => {
    for (const [rel, text] of Object.entries(COPIED)) await put(rel, text.replace('copied-vault', `copied-vault-${count}`));
  };

  /** Makes a page of every kind whose own name is one of PLACES; returns where each one went. */
  async function makeEveryKind(space: string): Promise<storage.PageIndexEntry[]> {
    const make = (title: string, kind: 'doc' | 'board' | 'table' | 'form' | 'base', parentPath = '') => storage.createPage({ space, parentPath, title, kind });
    const elsewhere = await make('Open', 'doc', 'shelf');
    const grid = await make('Grid', 'table');
    const made = [
      await make('Vault', 'doc'),
      await make('Plain', 'doc'),
      await make('Sketch', 'board'),
      await make('Sheet', 'table'),
      await storage.createFormFromTable(grid.id),
      await make('Poll', 'form'),
      await make('List', 'base'),
      await storage.uploadFilePage(space, '', 'deck.pdf', '.pdf', Buffer.from('%PDF-1.4')),
      await storage.createArtifactPage(space, '', 'demo', async (dir) => {
        await fs.mkdir(dir);
        await fs.writeFile(path.join(dir, 'index.html'), '<title>Demo</title>');
      }),
      await storage.copyPage(elsewhere.id, space, '', undefined, true, await scopeFor(elsewhere.id)),
    ];
    return Promise.all(made.map(({ id }) => storage.requireEntry(id)));
  }

  it.each([
    ['has not written yet', false, false],
    ['has not written yet (light footprint, stable ids)', false, true],
    ['wrote, and somebody deleted', true, false],
    ['wrote, and somebody deleted (light footprint, stable ids)', true, true],
  ])('a page made or copied to where a frozen copy %s gets another name and stays open, and the file of the copy is closed', async (_, wrote, light) => {
    if (light) vi.stubEnv('FOLIO_STABLE_IDS', '1');
    await frozenCopy(PLACES, async (space, put) => {
      if (light) await storage.setSpaceScanSettings(space, { lightFootprint: true });
      if (wrote) {
        await putAll(put);
        await storage.scanSpace(space);
        for (const rel of PLACES) {
          expect(await memberReads(space, await idAt(space, rel)), rel).toBe(false);
          await trash(await idAt(space, rel));
        }
      }
      const made = await makeEveryKind(space);
      expect(made.map((page) => page.relPath)).toEqual([
        'vault-2.md', 'plain-2.md', 'sketch-2.excalidraw.svg', 'sheet-2.table.md', 'grid/grid-2.form.md', 'poll-2.form.md', 'List-2.base', 'deck-2.pdf', 'demo-2.artifact', 'open-2.md',
      ]);
      expect(await pathsOf(space)).toContain('poll-2/poll.table.md');
      await storage.scanSpace(space);
      for (const page of made) expect(await memberReads(space, page.id), page.relPath).toBe(true);
      // The pod goes on.
      await putAll(put);
      await storage.scanSpace(space);
      expect(await leaks(space)).toEqual([]);
      for (const rel of PLACES) {
        expect(await memberReads(space, await idAt(space, rel)), rel).toBe(false);
        expect(await ownerReads(space, await idAt(space, rel)), rel).toBe(true);
      }
      for (const page of made) {
        expect((await storage.requireEntry(page.id)).relPath).toBe(page.relPath);
        expect(await memberReads(space, page.id), page.relPath).toBe(true);
      }
    });
  });

  it('a name asked for exactly is refused where a frozen copy may still write, in either extension', async () => {
    await frozenCopy(['2026-01-02.mdx'], async (space, _put, release) => {
      const make = () => storage.createPage({ space, parentPath: '', title: '2026-01-02', kind: 'doc', fileStem: '2026-01-02' }, { exactName: true });
      await expect(make()).rejects.toMatchObject({ status: 409 });
      await release();
      expect((await storage.requireEntry((await make()).id)).relPath).toBe('2026-01-02.md');
    });
  });

  it('a page does not move, and is not renamed, to where a frozen copy may still write, until the copy is over', async () => {
    const places = ['plans.md', 'tree/inner.md', 'box/deep/inner.md', 'notes.md', 'twig/inner.md', 'crate/inner.md', 'deck.docx'];
    await frozenCopy(places, async (space, _put, release) => {
      const put = async (rel: string) => {
        await fs.mkdir(path.join(storage.getSpaceDir(space), path.dirname(rel)), { recursive: true });
        await fs.writeFile(path.join(storage.getSpaceDir(space), rel), `# ${rel}\n`);
      };
      // `tree` and `leaf` have their pages beside them, `box` and `chest` are folders with an index page.
      for (const rel of ['shelf/plans.md', 'shelf/tree.md', 'shelf/tree/own.md', 'shelf/box/index.md', 'draft.md', 'leaf.md', 'leaf/own.md', 'chest/index.md']) await put(rel);
      await storage.scanSpace(space);
      const deck = await storage.uploadFilePage(space, '', 'deck.pdf', '.pdf', Buffer.from('%PDF-1.4'));
      const at = (rel: string) => idAt(space, rel);
      const ids = { plans: await at('shelf/plans.md'), tree: await at('shelf/tree.md'), box: await at('shelf/box/index.md'), draft: await at('draft.md'), leaf: await at('leaf.md'), chest: await at('chest/index.md') };
      const steps: Array<[to: string, id: string, run: () => Promise<unknown>]> = [
        ['plans.md', ids.plans, () => storage.movePage(ids.plans, '')],
        ['tree.md', ids.tree, () => storage.movePage(ids.tree, '')],
        ['box/index.md', ids.box, () => storage.movePage(ids.box, '')],
        ['notes.md', ids.draft, () => storage.renamePageSlug(ids.draft, 'notes')],
        ['twig.md', ids.leaf, () => storage.renamePageSlug(ids.leaf, 'twig')],
        ['crate/index.md', ids.chest, () => storage.renamePageSlug(ids.chest, 'crate')],
        ['deck.docx', deck.id, () => storage.changeFilePageExtension(deck.id, '.docx')],
      ];
      const before = (await pathsOf(space)).sort();
      for (const [to, , run] of steps) await expect(run(), to).rejects.toMatchObject({ status: 409, message: 'a copy is in progress at this location' });
      await storage.scanSpace(space);
      expect((await pathsOf(space)).sort()).toEqual(before);
      await release();
      for (const [to, id, run] of steps) {
        await run();
        expect((await storage.requireEntry(id)).relPath).toBe(to);
        expect(await memberReads(space, id), to).toBe(true);
      }
      expect(await holdsIn(space)).toEqual([]);
    });
  });

  it('a folder does not move, and is not renamed, while a frozen copy may still write into it, until the copy is over', async () => {
    const places = ['box/vault.md', 'leaf/vault.md'];
    await frozenCopy(places, async (space, put, release) => {
      // `box` is a folder with an index page, `leaf` has its pages beside it.
      for (const rel of ['box/index.md', 'leaf.md', 'leaf/own.md']) await put(rel, `# ${rel}\n`);
      await storage.scanSpace(space);
      const ids = { box: await idAt(space, 'box/index.md'), leaf: await idAt(space, 'leaf.md') };
      const steps: Array<[to: string, id: string, run: () => Promise<unknown>]> = [
        ['shelf/box/index.md', ids.box, () => storage.movePage(ids.box, 'shelf')],
        ['shelf/leaf.md', ids.leaf, () => storage.movePage(ids.leaf, 'shelf')],
        ['shelf/crate/index.md', ids.box, () => storage.renamePageSlug(ids.box, 'crate')],
        ['shelf/twig.md', ids.leaf, () => storage.renamePageSlug(ids.leaf, 'twig')],
      ];
      const before = (await pathsOf(space)).sort();
      for (const [to, , run] of steps) await expect.soft(run(), to).rejects.toMatchObject({ status: 409, message: 'a copy is in progress at this location' });
      expect(await holdsIn(space)).toEqual(places);
      expect((await pathsOf(space)).sort()).toEqual(before);
      // The pod goes on.
      for (const rel of places) await put(rel, '# Vault\n\nTOPSECRET\n');
      await storage.scanSpace(space);
      expect(await leaks(space)).toEqual([]);
      for (const rel of places) {
        expect(await memberReads(space, await idAt(space, rel)), rel).toBe(false);
        expect(await ownerReads(space, await idAt(space, rel)), rel).toBe(true);
        await trash(await idAt(space, rel));
      }
      expect(await holdsIn(space)).toEqual(places);
      await release();
      for (const [to, id, run] of steps) {
        await run();
        expect((await storage.requireEntry(id)).relPath).toBe(to);
        expect(await memberReads(space, id), to).toBe(true);
      }
      expect(await holdsIn(space)).toEqual([]);
    });
  });

  it('a place is free again as soon as the frozen copy is over', async () => {
    await frozenCopy(['vault.md'], async (space, _put, release) => {
      expect((await doc(space, '', 'Vault')).relPath).toBe('vault-2.md');
      await release();
      const page = await doc(space, '', 'Vault');
      expect(page.relPath).toBe('vault.md');
      expect(await memberReads(space, page.id)).toBe(true);
    });
  });

  it('a full scan while a copy has its files on disk shows none of them, and the copy completes', async () => {
    const space = await makeSpace();
    const { root } = await subtree(space);
    const other = await makeSpace();
    const real = lateWrite.copyRepoPath;
    let during: string[] | undefined;
    vi.spyOn(lateWrite, 'copyRepoPath').mockImplementation(async (from, to, opts) => {
      await real(from, to, opts);
      await storage.scanSpace(other);
      during = await leaks(other);
    });
    const copy = await storage.copyPage(root.id, other, '', undefined, true, await scopeFor(root.id));
    expect(during).toEqual([]);
    expect(await holdsIn(other)).toEqual([]);
    await expectClosed(other, 3);
    expect((await storage.requireEntry(copy.id)).relPath).toBe('vault.md');
  });

  /** A page that never indexes, with a child that arrives on disk; returns the child's path. */
  async function brokenWithNewChild(space: string) {
    const broken = await doc(space, '', 'Broken');
    const at = (rel: string) => path.join(storage.getSpaceDir(space), rel);
    await fs.appendFile(at('broken.md'), '\nmore\n');
    await fs.mkdir(at('broken'), { recursive: true });
    await fs.writeFile(at('broken/arrived.md'), '# Arrived\n');
    return broken;
  }
  const pathsOf = async (space: string) => (await query<{ path: string }>('SELECT path FROM pages_index WHERE space_slug = $1', [space])).map((r) => r.path);

  it('a failing page holds nothing back where no restriction is involved', async () => {
    for (const restricted of [false, true]) {
      const space = await makeSpace();
      if (restricted) await subtree(space);
      const broken = await brokenWithNewChild(space);
      await refusing(broken.id, '%', () => storage.scanSpace(space));
      expect(await pathsOf(space)).toContain('broken/arrived.md');
    }
  });

  it('a moved restricted page that cannot even be read keeps its folder out', async () => {
    const space = await makeSpace();
    await subtree(space);
    const at = (rel: string) => path.join(storage.getSpaceDir(space), rel);
    await fs.rename(at('vault.md'), at('zz.md'));
    await fs.rename(at('vault'), at('zz'));
    await fs.chmod(at('zz.md'), 0o000);
    try {
      await storage.scanSpace(space);
      expect(await leaks(space)).toEqual([]);
    } finally {
      await fs.chmod(at('zz.md'), 0o644);
    }
    await storage.scanSpace(space);
    await expectClosed(space, 3);
  });

  it('a restricted page deleted while files are withheld leaves the index with its children', async () => {
    const space = await makeSpace();
    const { root, inner, deep } = await subtree(space);
    const broken = await brokenWithNewChild(space);
    await restrict(broken.id);
    await refusing(broken.id, '%', async () => {
      await storage.deletePage(root.id, owner.id, async () => {});
      expect(await pathsOf(space)).not.toContain('broken/arrived.md');
      expect(await query('SELECT 1 FROM pages_index WHERE id = ANY($1::text[])', [[root.id, inner.id, deep.id]])).toEqual([]);
    });
  });

  it('a NUL that arrived on disk is left out of the index, not of the file', async () => {
    const space = await makeSpace();
    const page = await doc(space, '', 'Broken');
    await fs.writeFile(page.absPath, `---\nid: ${page.id}\ntitle: a\nnote: "x\\0y"\n---\n# Bro\0ken\n\nnul \0 here\n`);
    await storage.scanSpace(space);
    const row = await queryOne<{ title: string; plain_text: string }>('SELECT title, plain_text FROM pages_index WHERE id = $1', [page.id]);
    expect(row).toMatchObject({ title: 'Broken' });
    expect(row!.plain_text).toContain('nul  here');
    expect((await fs.readFile(page.absPath)).includes(0)).toBe(true);
  });

  it('copy and duplicate', async () => {
    const space = await makeSpace();
    const { root } = await subtree(space);
    await doc(space, '', 'Elsewhere');
    const other = await makeSpace();
    for (const [target, run] of [
      [space, async () => storage.duplicatePage(root.id, undefined, undefined, await scopeFor(root.id))],
      [other, async () => storage.copyPage(root.id, other, '', undefined, true, await scopeFor(root.id))],
    ] as const) {
      const seen = watch(target);
      // Elsewhere is open to the member by right.
      await run();
      expect([...seen].filter((p) => !p.startsWith('elsewhere'))).toEqual([]);
      vi.restoreAllMocks();
    }
    expect((await leaks(space)).filter((p) => !p.startsWith('elsewhere'))).toEqual([]);
    expect(await leaks(other)).toEqual([]);
    expect(await query(`SELECT 1 FROM page_access WHERE page_id LIKE 'copying-%' AND space_slug = ANY($1::text[])`, [[space, other]])).toEqual([]);
    // Only the copies' roots carry a rule of their own.
    expect(await query('SELECT 1 FROM page_access WHERE space_slug = ANY($1::text[])', [[space, other]])).toHaveLength(3);
  });

  /** Stops a copy after `files` (relative to the copied folder) are on disk, then indexes what was left, as a next start does. */
  async function interruptedCopy(files: string[] | 'all'): Promise<void> {
    const space = await makeSpace();
    const { root } = await subtree(space);
    const other = await makeSpace();
    const real = lateWrite.copyRepoPath;
    vi.spyOn(lateWrite, 'copyRepoPath').mockImplementation(async (from, to, opts) => {
      if (files === 'all') await real(from, to, opts);
      else {
        for (const rel of files) {
          await fs.mkdir(path.dirname(path.join(to, rel)), { recursive: true });
          await fs.copyFile(path.join(from, rel), path.join(to, rel));
        }
      }
      throw new Error('stopped');
    });
    await expect(storage.copyPage(root.id, other, '', undefined, true, await scopeFor(root.id))).rejects.toThrow('stopped');
    vi.restoreAllMocks();
    const seen = watch(other);
    await storage.scanSpace(other);
    expect([...seen]).toEqual([]);
    expect(await leaks(other)).toEqual([]);
    expect(await query(`SELECT 1 FROM page_access WHERE page_id LIKE 'copying-%' AND space_slug = $1 AND last_path IN (SELECT path FROM pages_index WHERE space_slug = $1)`, [other])).toEqual([]);
  }

  it('an interrupted copy: every file there, none indexed', () => interruptedCopy('all'));
  it('an interrupted copy: only a grandchild under the children folder', () => interruptedCopy(['inner/deep.md']));

  it('an interrupted copy of a restricted pdf, whose id is in no file', async () => {
    const space = await makeSpace();
    await fs.writeFile(path.join(storage.getSpaceDir(space), 'deck.pdf'), '%PDF-1.4 secret');
    await storage.scanSpace(space);
    const id = (await storage.getEntryIdByExactPath(space, 'deck.pdf'))!;
    await restrict(id);
    const other = await makeSpace();
    const real = lateWrite.copyRepoPath;
    vi.spyOn(lateWrite, 'copyRepoPath').mockImplementation(async (from, to, opts) => {
      await real(from, to, opts);
      throw new Error('stopped');
    });
    await expect(storage.copyPage(id, other, '', undefined, true, await scopeFor(id))).rejects.toThrow('stopped');
    vi.restoreAllMocks();
    storage.clearSpaceCaches(); // the claim of the pdf's id was in memory only
    await storage.scanSpace(other);
    const copies = (await query<{ id: string }>(`SELECT id FROM pages_index WHERE space_slug = $1 AND kind = 'pdf'`, [other])).map((r) => r.id);
    expect(copies).toHaveLength(1);
    const open = await pageAccess.readablePageIds(member.id, other, false);
    expect(open.has(copies[0])).toBe(false);
    expect((await pageAccess.readablePageIds(owner.id, other, true)).has(copies[0])).toBe(true);
  });

  it('an interrupted copy of an index page: a child there without its parent', async () => {
    const space = await makeSpace();
    await fs.mkdir(path.join(storage.getSpaceDir(space), 'box/sub'), { recursive: true });
    for (const [rel, name] of [['box/index.md', 'box'], ['box/sub/x.md', 'x']]) {
      await fs.writeFile(path.join(storage.getSpaceDir(space), rel), `---\nid: ${name}-${space}\n---\n# ${name}\n\nTOPSECRET\n`);
    }
    await storage.scanSpace(space);
    await restrict(`box-${space}`);
    const other = await makeSpace();
    vi.spyOn(lateWrite, 'copyRepoPath').mockImplementation(async (from, to) => {
      await fs.mkdir(path.join(to, 'sub'), { recursive: true });
      await fs.copyFile(path.join(from, 'sub/x.md'), path.join(to, 'sub/x.md'));
      throw new Error('stopped');
    });
    await expect(storage.copyPage(`box-${space}`, other, '', undefined, true, await scopeFor(`box-${space}`))).rejects.toThrow('stopped');
    vi.restoreAllMocks();
    await storage.scanSpace(other);
    expect(await leaks(other)).toEqual([]);
    expect(await query(`SELECT 1 FROM pages_index WHERE space_slug = $1 AND plain_text LIKE '%TOPSECRET%'`, [other])).toHaveLength(1);
  });

  it('move of a restricted page', async () => {
    const space = await makeSpace();
    const { root } = await subtree(space);
    await storage.createPage({ space, parentPath: '', title: 'Shelf', kind: 'doc' });
    const seen = watch(space);
    await storage.movePage(root.id, 'shelf');
    expect([...seen]).toEqual([]);
    await expectClosed(space, 3);
  });

  it('slug rename of a restricted page', async () => {
    const space = await makeSpace();
    const { root } = await subtree(space);
    const seen = watch(space);
    await storage.renamePageSlug(root.id, 'zz-safe');
    expect([...seen]).toEqual([]);
    await expectClosed(space, 3);
  });

  it('a sync that renames the restricted page and its folder, and one that brings them back', async () => {
    const space = await makeSpace();
    const { root } = await subtree(space);
    const at = (rel: string) => path.join(storage.getSpaceDir(space), rel);
    await fs.rename(at('vault.md'), at('zz.md'));
    await fs.rename(at('vault'), at('zz'));
    let seen = watch(space);
    await storage.scanSpace(space);
    expect([...seen]).toEqual([]);
    await expectClosed(space, 3);
    vi.restoreAllMocks();

    const hold = await fs.mkdtemp(path.join(trashRoot, 'hold-'));
    await fs.rename(at('zz.md'), path.join(hold, 'zz.md'));
    await fs.rename(at('zz'), path.join(hold, 'zz'));
    await storage.scanSpace(space);
    await fs.rename(path.join(hold, 'zz.md'), at('zz.md'));
    await fs.rename(path.join(hold, 'zz'), at('zz'));
    seen = watch(space);
    await storage.scanSpace(space);
    expect([...seen]).toEqual([]);
    expect((await storage.requireEntry(root.id)).relPath).toBe('zz.md');
    await expectClosed(space, 3);
  });

  /**
   * A full scan of `other` that has passed its start and has not listed a folder yet. `finish` lets it go on and says
   * what the member could read after any of its writes.
   */
  async function startedScan(other: string): Promise<() => Promise<string[]>> {
    const real = propsSidecar.listSidecars;
    let go!: () => void;
    const gate = new Promise<void>((resolve) => { go = resolve; });
    let scan!: Promise<unknown>;
    await new Promise<void>((started) => {
      vi.spyOn(propsSidecar, 'listSidecars').mockImplementationOnce(async (...args) => {
        started();
        await gate;
        return real(...args);
      });
      scan = storage.scanSpace(other);
    });
    return async () => {
      const seen = watch(other);
      go();
      await scan;
      return [...seen, ...(await leaks(other))];
    };
  }

  /** The restricted page to copy, and how many pages with the secret the copy has. */
  const SOURCES: Record<string, (space: string) => Promise<{ id: string; pages: number }>> = {
    'a page with its children': async (space) => ({ id: (await subtree(space)).root.id, pages: 3 }),
    'a folder page': async (space) => {
      const put = async (rel: string, id: string) => {
        await fs.mkdir(path.dirname(path.join(storage.getSpaceDir(space), rel)), { recursive: true });
        await fs.writeFile(path.join(storage.getSpaceDir(space), rel), `---\nid: ${id}-${space}\n---\n# ${id}\n\nTOPSECRET\n`);
      };
      await put('box/index.md', 'box');
      await put('box/a.md', 'a');
      await put('box/sub/x.md', 'x');
      await storage.scanSpace(space);
      await restrict(`box-${space}`);
      return { id: `box-${space}`, pages: 3 };
    },
    'a page closed only by the one above': async (space) => {
      const { inner } = await subtree(space);
      return { id: inner.id, pages: 2 };
    },
  };

  it.each(Object.keys(SOURCES).flatMap((what) => [[what, 'runs', false], [what, 'stopped', false], [what, 'runs', true], [what, 'stopped', true]] as const))(
    'a full scan that began before a copy finds its files closed: %s, the copy %s, light footprint %s',
    async (what, state, light) => {
      const space = await makeSpace();
      const { id, pages } = await SOURCES[what](space);
      const other = await makeSpace();
      if (light) await storage.setSpaceScanSettings(other, { lightFootprint: true });
      const finish = await startedScan(other);
      const real = lateWrite.copyRepoPath;
      let seen: string[] | undefined;
      vi.spyOn(lateWrite, 'copyRepoPath').mockImplementation(async (from, to, opts) => {
        await real(from, to, opts);
        // The files are there, under the ids of the source.
        if (!seen) seen = await finish();
        if (state === 'stopped') throw new Error('stopped');
      });
      const copy = storage.copyPage(id, other, '', undefined, true, await scopeFor(id));
      if (state === 'stopped') await expect(copy).rejects.toThrow('stopped');
      else await copy.catch(() => undefined);
      expect(seen).toEqual([]);
      await expectClosed(other, pages);
      vi.restoreAllMocks();
      await storage.scanSpace(other);
      await expectClosed(other, pages);
      expect(await holdsIn(other)).toEqual([]);
    },
  );

  /** A text whose search vector PostgreSQL refuses at the usual length: distinct addresses, then distinct Thai letters with marks. */
  function tooLongForTheIndex(): string {
    const letter = (n: number) => String.fromCharCode(97 + (n % 26));
    const lines = Array.from({ length: 20_000 }, (_, i) => `${letter(i)}${letter(i / 26)}.${letter(i / 676)}b/${letter(i / 26)}${letter(i)}${letter(i / 676)}\n`).join('');
    const marks = [0x0e31, 0x0e34, 0x0e35, 0x0e36, 0x0e37, 0x0e38, 0x0e39, 0x0e47, 0x0e48, 0x0e49, 0x0e4a, 0x0e4b, 0x0e4c, 0x0e4e].map((c) => String.fromCharCode(c));
    let tails = [''];
    const units: string[] = [];
    for (let n = 0; n < 3; n++) {
      tails = tails.flatMap((tail) => marks.map((mark) => tail + mark));
      for (const tail of tails) for (let c = 0; c < 46; c++) units.push(String.fromCharCode(0x0e01 + c) + tail);
    }
    return `# Heavy\n\nTOPSECRET beginning\n\n${lines}${units.join('')}`;
  }

  it.each(['meets a full scan and stops', 'completes', 'is deleted and restored'] as const)('a restricted page too long for the index is indexed shortened, and closed from the first moment: the copy %s', async (what) => {
    const space = await makeSpace();
    const { id } = await storage.createPage({ space, parentPath: '', title: 'Heavy', kind: 'doc' });
    await storage.writeDocBody(id, tooLongForTheIndex());
    const { body } = await storage.requireEntry(id);
    await expect(query(`SELECT to_tsvector('simple', ${parserSafe('unaccent(folio_cjk_split($1))')})`, [storage.capForTsvector(body!)])).rejects.toMatchObject({ code: '54000' });
    await restrict(id);
    const other = await makeSpace();
    let seen: string[] = [];
    if (what === 'meets a full scan and stops') {
      const finish = await startedScan(other);
      const real = propsSidecar.usesSidecar;
      // The first thing a copy does after its file is written.
      let stopped = false;
      vi.spyOn(propsSidecar, 'usesSidecar').mockImplementation((kind) => {
        if (stopped) return real(kind);
        stopped = true;
        throw new Error('stopped');
      });
      await expect(storage.copyPage(id, other, '', undefined, true, await scopeFor(id))).rejects.toThrow('stopped');
      seen = await finish();
    } else {
      const watched = watch(other);
      const copy = await storage.copyPage(id, other, '', undefined, true, await scopeFor(id));
      if (what === 'is deleted and restored') await service.restoreTrashItem(owner, await trash(copy.id), false);
      seen = [...watched];
    }
    expect(seen).toEqual([]);
    await expectClosed(other, 1);
    const rows = await query<{ id: string; start: boolean; whole: boolean; rules: number }>(
      `SELECT p.id, p.tsv @@ to_tsquery('simple', 'beginning') AS start, btrim(p.plain_text, E' \\n') = btrim(s.plain_text, E' \\n') AS whole,
              (SELECT count(*)::int FROM page_access a WHERE a.page_id = p.id AND a.owner_id = $3) AS rules
         FROM pages_index p, pages_index s WHERE p.space_slug = $1 AND p.path = 'heavy.md' AND s.id = $2`,
      [other, id, owner.id],
    );
    expect(rows).toMatchObject([{ start: true, whole: true, rules: 1 }]);
    await storage.scanSpace(other);
    expect(await holdsIn(other)).toEqual([]);
    await expectClosed(other, 1);
  });

  it('a scan of the copied folder alone finds the files closed too', async () => {
    const space = await makeSpace();
    const { root } = await subtree(space);
    const other = await makeSpace();
    const real = lateWrite.copyRepoPath;
    vi.spyOn(lateWrite, 'copyRepoPath').mockImplementation(async (from, to, opts) => {
      await real(from, to, opts);
      await storage.scanPaths(other, { files: ['vault.md'], dirs: ['vault'] });
      throw new Error('stopped');
    });
    const seen = watch(other);
    await expect(storage.copyPage(root.id, other, '', undefined, true, await scopeFor(root.id))).rejects.toThrow('stopped');
    expect([...seen]).toEqual([]);
    await expectClosed(other, 3);
  });

  it('a copy lands where the index still has a page that is gone from the disk: closed', async () => {
    const space = await makeSpace();
    const { inner } = await subtree(space);
    const other = await makeSpace();
    await doc(other, '', 'Inner');
    await fs.rm(path.join(storage.getSpaceDir(other), 'inner.md'));
    await storage.copyPage(inner.id, other, '', undefined, true, await scopeFor(inner.id)).catch(() => undefined);
    expect(await leaks(other)).toEqual([]);
    await storage.scanSpace(other);
    expect(await leaks(other)).toEqual([]);
  });

  it('a page that is in the index already, open, at a place a stopped copy closed is closed by the next full scan', async () => {
    const other = await makeSpace();
    await fs.writeFile(path.join(storage.getSpaceDir(other), 'vault.md'), '# Vault\n\nTOPSECRET\n');
    await storage.scanSpace(other);
    expect(await leaks(other)).toEqual(['vault.md']);
    // As an earlier version left it: the row came before the rule was looked at, and the file has not changed since.
    await hold(other, 'vault.md', `earlier${count}`);
    await storage.scanSpace(other);
    const id = await storage.getEntryIdByExactPath(other, 'vault.md');
    expect(await query('SELECT owner_id FROM page_access WHERE page_id = $1', [id])).toEqual([{ owner_id: member.id }]);
    expect(await holdsIn(other)).toEqual([]);
  });

  it('the rule of a stopped copy is dropped when the page it was given to has been opened', async () => {
    const other = await makeSpace();
    const token = `opened${count}`;
    await hold(other, 'vault.md', token);
    await fs.writeFile(path.join(storage.getSpaceDir(other), 'vault.md'), '# Vault\n\nTOPSECRET\n');
    const release = await storage.lockCopy(token);
    await storage.scanSpace(other).finally(release);
    await query('DELETE FROM page_access WHERE page_id = $1', [await storage.getEntryIdByExactPath(other, 'vault.md')]);
    await storage.scanSpace(other);
    expect(await holdsIn(other)).toEqual([]);
    expect(await leaks(other)).toEqual(['vault.md']);
  });

  it('a restriction the owner removed from such a page does not come back while the copy seems to run', async () => {
    const other = await makeSpace();
    const token = `lifted${count}`;
    await hold(other, 'vault.md', token);
    await fs.writeFile(path.join(storage.getSpaceDir(other), 'vault.md'), '# Vault\n\nTOPSECRET\n');
    const release = await storage.lockCopy(token);
    try {
      await storage.scanSpace(other);
      const id = (await storage.getEntryIdByExactPath(other, 'vault.md'))!;
      expect(await query('SELECT 1 FROM page_access WHERE page_id = $1', [id])).toHaveLength(1);
      await query('DELETE FROM page_access WHERE page_id = $1', [id]);
      await fs.appendFile(path.join(storage.getSpaceDir(other), 'vault.md'), 'more\n');
      await storage.scanPaths(other, { files: ['vault.md'] });
      await storage.scanSpace(other);
      expect(await query('SELECT 1 FROM page_access WHERE page_id = $1', [id])).toEqual([]);
      // Another page at that place is not the one that was opened.
      await fs.writeFile(path.join(storage.getSpaceDir(other), 'vault.md'), `---\nid: next-${other}\n---\n# Next\n\nTOPSECRET\n`);
      await query('DELETE FROM pages_index WHERE id = $1', [id]);
      await storage.scanSpace(other);
      expect(await query('SELECT 1 FROM page_access WHERE page_id = $1', [`next-${other}`])).toHaveLength(1);
    } finally {
      await release();
    }
    await storage.scanSpace(other);
    expect(await holdsIn(other)).toEqual([]);
  });
});

describe('a member reading all the time', { timeout: 60_000 }, () => {
  it('sees nothing over repeated restores', async () => {
    const space = await makeSpace();
    const { root } = await subtree(space);
    const seen = await probe(space, 2_500, async () => {
      await service.restoreTrashItem(owner, await trash(root.id), false);
    });
    expect(seen).toEqual([]);
  });

  it('sees nothing over repeated interrupted restores', async () => {
    const space = await makeSpace();
    const { root } = await subtree(space);
    const seen = await probe(space, 2_500, async () => {
      const item = await trash(root.id);
      const spy = vi.spyOn(storage, 'scanSpace').mockRejectedValueOnce(new Error('stopped'));
      await service.restoreTrashItem(owner, item, false).catch(() => undefined);
      spy.mockRestore();
      await service.settlePendingRestores();
      await storage.scanSpace(space);
    });
    expect(seen).toEqual([]);
  });

  it('sees nothing over repeated copies', async () => {
    const space = await makeSpace();
    const { root } = await subtree(space);
    const other = await makeSpace();
    const seen = await probe(other, 2_500, async () => {
      await storage.copyPage(root.id, other, '', undefined, true, await scopeFor(root.id));
    });
    expect(seen).toEqual([]);
  });

  it('sees nothing over repeated moves', async () => {
    const space = await makeSpace();
    const { root } = await subtree(space);
    await storage.createPage({ space, parentPath: '', title: 'Shelf', kind: 'doc' });
    const seen = await probe(space, 2_500, async (round) => {
      await storage.movePage(root.id, round % 2 ? '' : 'shelf');
    });
    expect(seen).toEqual([]);
  });
});
