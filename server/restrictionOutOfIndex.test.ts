/**
 * What a restriction closes while its page has no index row or shares its folder with another page: people it admits
 * keep their way in, copies stay closed, and a leftover rule closes nothing that is not its own. The routes are in
 * restrictionFollowsPages.test.ts; these are the functions below them. Real PG and files.
 */
import * as fs from 'node:fs/promises';
import * as path from 'node:path';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { childPrefixOf } from './access/pageTree.js';
import { childPrefixSql, restrictedPlacesSql } from './access/roleSql.js';
import * as roles from './access/roles.js';
import { boardAudienceMayRead } from './canvasAudience.js';
import { resolveCopyScope } from './copyScope.js';
import { query } from './db/pool.js';
import { setUpTestSchema } from './db/testSchema.js';
import { fileKit } from './fileTestKit.js';
import * as pageAccess from './pageAccess.js';
import * as proposals from './proposals.js';
import * as storage from './storage.js';

vi.setConfig({ testTimeout: 60_000, hookTimeout: 60_000 });

describe('a restriction whose page is out of the index, or shares its folder', () => {
  let teardown: () => Promise<void>;
  let k: Awaited<ReturnType<typeof fileKit>>;

  beforeAll(async () => {
    teardown = await setUpTestSchema();
    k = await fileKit();
  });
  afterAll(async () => {
    await k?.cleanup();
    await teardown();
  });

  /** plans.md, restricted to its owner, and plans/alpha.md below it. */
  async function section() {
    const space = await k.newSpace();
    const plans = await k.page(space, 'Plans', 'Text of plans.');
    const alpha = await k.page(space, 'Alpha', 'Text of alpha.', 'plans');
    await k.restrict(plans);
    return { space, plans, alpha };
  }
  const ignore = (space: string, ...scanIgnore: string[]) => storage.setSpaceScanSettings(space, { scanIgnore });
  /** The paths of the pages of `space` that mallory, an editor no rule admits, can open. */
  async function open(space: string): Promise<string[]> {
    const ids = await pageAccess.readablePageIds(k.mallory.id, space, false);
    return (await storage.listEntryMetadata(space)).filter((entry) => ids.has(entry.id)).map((entry) => entry.relPath);
  }
  const paths = async (space: string) => (await storage.listEntryMetadata(space)).map((entry) => entry.relPath);
  async function copy(source: storage.PageIndexEntry, toSpace: string) {
    await storage.copyPage(source.id, toSpace, 'copied', undefined, true, await resolveCopyScope(k.owner, source, true));
  }
  const at = async (space: string, rel: string) => storage.requireEntry((await storage.getEntryIdByExactPath(space, rel))!);

  it('the owner’s copy of a child page, and of the whole space, stays closed', async () => {
    const { space, alpha } = await section();
    await k.legacy(space, 'plans/scan.png', 'PICTURE');
    await k.page(space, 'Below', 'Text.', 'plans/alpha');
    await k.legacy(space, 'plans/alpha/scan.png', 'PICTURE');
    await ignore(space, 'plans.md');
    const whole = await k.newSpace();

    await copy(alpha, space);
    expect(await paths(space)).toEqual(expect.arrayContaining(['copied/alpha.md', 'copied/alpha/below.md']));
    expect((await open(space)).filter((rel) => rel.startsWith('copied/'))).toEqual([]);
    // Its files are under the restriction the copy took along, so they travel.
    expect(await k.exists(space, 'copied/alpha/scan.png')).toBe(true);

    await copy(await at(space, 'index.md'), whole);
    const copied = (await paths(whole)).filter((rel) => rel.endsWith('/plans/alpha.md'));
    expect(copied).toHaveLength(1);
    expect((await open(whole)).filter((rel) => rel.includes('/plans/'))).toEqual([]);
    // Nothing without an index row can be given a rule: left behind for everybody, attachments included.
    const folder = path.posix.dirname(copied[0]);
    expect(await k.exists(whole, `${folder}.md`)).toBe(false);
    expect(await k.exists(whole, `${folder}/scan.png`)).toBe(false);

    // A file no scan has seen has no record to keep it home: only the rule's path speaks for it.
    await ignore(space, 'plans.md', 'plans/');
    await fs.writeFile(path.join(storage.getSpaceDir(space), 'plans/late.png'), 'PICTURE');
    const later = await k.newSpace();
    await copy(await at(space, 'index.md'), later);
    const files = (await fs.readdir(storage.getSpaceDir(later), { recursive: true, withFileTypes: true })).filter((entry) => entry.isFile());
    const copiedFiles = files.map((file) => path.relative(storage.getSpaceDir(later), path.join(file.parentPath, file.name)));
    expect(copiedFiles.some((file) => file.endsWith('/index.md'))).toBe(true);
    expect(copiedFiles.filter((file) => /\/plans[/.]/.test(file))).toEqual([]);
  });

  it.each([false, true])('a copy of the space loses no indexed page or artifact below a restricted page (page ignored: %s)', async (ignored) => {
    const { space } = await section();
    await k.page(space, 'Below', 'Text.', 'plans/alpha');
    await k.legacy(space, 'plans/demo.artifact/artifact.yaml', 'title: Demo\nentry: index.html\n');
    await k.legacy(space, 'plans/demo.artifact/index.html', '<h1>Demo</h1>');
    await storage.scanSpace(space);
    expect(await paths(space)).toEqual(expect.arrayContaining(['plans/alpha/below.md', 'plans/demo.artifact']));
    if (ignored) await ignore(space, 'plans.md');
    const other = await k.newSpace();
    await copy(await at(space, 'index.md'), other);
    const root = (await paths(other)).find((rel) => rel.endsWith('/plans/alpha.md'))!.slice(0, -'alpha.md'.length);
    expect.soft(await paths(other)).toEqual(expect.arrayContaining([`${root}alpha/below.md`, `${root}demo.artifact`]));
    expect.soft(await k.exists(other, `${root}demo.artifact/index.html`)).toBe(true);
    expect((await open(other)).filter((rel) => rel.startsWith(root))).toEqual([]);
  });

  it('a copy of an open page leaves the pages closed by its restricted namesake closed', async () => {
    const { space } = await section();
    const twin = await storage.createPage({ space, parentPath: '', title: 'Plans', kind: 'board' });
    const other = await k.newSpace();
    await copy(await storage.requireEntry(twin.id), other);
    expect(await paths(other)).toContain('copied/plans/alpha.md');
    expect((await open(other)).filter((rel) => rel.endsWith('alpha.md'))).toEqual([]);
  });

  it('people admitted through a group keep the pages below, in the lists and one by one', async () => {
    const { space, plans, alpha } = await section();
    const [group] = await query<{ id: string }>("INSERT INTO groups (slug, name) VALUES ($1, 'Readers') RETURNING id", [`readers-${Date.now()}`]);
    await query('INSERT INTO group_members (group_id, user_id) VALUES ($1, $2)', [group.id, k.mallory.id]);
    await query("INSERT INTO space_group_roles (space_slug, group_id, role) VALUES ($1, $2, 'viewer')", [space, group.id]);
    await query("INSERT INTO page_access_grants (page_id, group_id, role) VALUES ($1, $2, 'viewer')", [plans.id, group.id]);
    await ignore(space, 'plans.md');
    expect(await open(space)).toContain('plans/alpha.md');
    expect(await pageAccess.effectivePageRole(k.mallory, alpha, 'editor')).toBe('viewer');
    expect(await pageAccess.effectivePageRole(k.friend, alpha, 'viewer')).toBeUndefined();
    const members = [k.mallory, k.friend].map((user) => ({ userId: user.id, spaceRole: 'viewer' as const }));
    expect([...(await roles.pageRolesFor(alpha.id, members)).keys()]).toEqual([k.mallory.id]);
    expect(await roles.restrictionChain(alpha.id)).toMatchObject([{ pageId: plans.id, path: 'plans.md', title: 'plans.md' }]);
  });

  it('a rule whose last path another page holds now closes neither that page nor what is below it', async () => {
    const { space, plans } = await section();
    const dir = storage.getSpaceDir(space);
    await fs.rm(path.join(dir, 'plans.md'));
    await storage.scanSpace(space);
    expect(await open(space)).not.toContain('plans/alpha.md');
    await fs.writeFile(path.join(dir, 'plans.md'), '---\nid: 01NEWPAGE0000000000000000A\n---\n# Plans\n');
    await storage.scanSpace(space);
    expect(await storage.getEntry(plans.id)).toBeUndefined();
    expect(await open(space)).toEqual(expect.arrayContaining(['plans.md', 'plans/alpha.md']));
  });

  it('the restriction of the space root covers that page only, indexed or not', async () => {
    const space = await k.newSpace();
    await k.page(space, 'Note', 'Text.');
    await k.page(space, 'Inside', 'Text.', 'index');
    await k.restrict(await at(space, 'index.md'));
    const rest = ['index/inside.md', 'note.md'];
    expect((await open(space)).sort()).toEqual(expect.arrayContaining(rest));
    expect(await open(space)).not.toContain('index.md');
    await ignore(space, 'index.md');
    expect((await open(space)).sort()).toEqual(expect.arrayContaining(rest));
    for (const rel of rest) expect(await pageAccess.effectivePageRole(k.mallory, await at(space, rel), 'editor'), rel).toBe('editor');
  });

  it('two restricted pages that share a folder are neither moved nor renamed without it', async () => {
    const { space, plans } = await section();
    const twin = await storage.createPage({ space, parentPath: '', title: 'Plans', kind: 'board' });
    await k.restrict(await storage.requireEntry(twin.id));
    for (const id of [plans.id, twin.id]) {
      await expect(storage.movePage(id, 'archive')).rejects.toMatchObject({ status: 409 });
      await expect(storage.renamePageSlug(id, 'roadmap')).rejects.toMatchObject({ status: 409 });
    }
    expect(await paths(space)).toEqual(expect.arrayContaining(['plans.md', 'plans.excalidraw.svg', 'plans/alpha.md']));
  });

  it('a folder closed by an ignored page stays behind as well', async () => {
    const { space } = await section();
    const twin = await storage.createPage({ space, parentPath: '', title: 'Plans', kind: 'board' });
    await ignore(space, 'plans.md');
    await storage.movePage(twin.id, 'archive');
    expect(await paths(space)).toEqual(expect.arrayContaining(['archive/plans.excalidraw.svg', 'plans/alpha.md']));
  });

  it('a folder closed by its own index.md stays behind as well, with and without the file of that page', async () => {
    const space = await k.newSpace();
    const index = await k.page(space, 'Index', 'Text of plans.', 'plans');
    expect(index.relPath).toBe('plans/index.md');
    await k.page(space, 'Alpha', 'Text of alpha.', 'plans');
    await k.restrict(index);
    const twin = await storage.createPage({ space, parentPath: '', title: 'Plans', kind: 'table' });
    await storage.renamePageSlug(twin.id, 'roadmap');
    expect(await paths(space)).toEqual(expect.arrayContaining(['roadmap.table.md', 'plans/index.md', 'plans/alpha.md']));

    await storage.renamePageSlug(twin.id, 'plans');
    await fs.rm(path.join(storage.getSpaceDir(space), 'plans/index.md'));
    await storage.scanSpace(space);
    await storage.movePage(twin.id, 'archive');
    expect(await paths(space)).toEqual(expect.arrayContaining(['archive/plans.table.md', 'plans/alpha.md']));
    expect((await open(space)).filter((rel) => rel.endsWith('alpha.md'))).toEqual([]);
  });

  it('a share link on an index.md leaves out a restricted README.md beside it', async () => {
    const space = await k.newSpace();
    for (const name of ['README.md', 'index.md', 'alpha.md']) await k.legacy(space, `plans/${name}`, `# ${name}\n`);
    const [readme, index] = [await at(space, 'plans/README.md'), await at(space, 'plans/index.md')];
    await k.restrict(readme);
    const cut = await pageAccess.shareCutPageIds(space, index.id);
    expect(cut.has(readme.id)).toBe(true);
    // Under the same restriction as the root of the link: chosen with it.
    expect(cut.has((await at(space, 'plans/alpha.md')).id)).toBe(false);
  });

  it('a board made below an ignored page, and a page proposed there, are judged by its restriction', async () => {
    const { space } = await section();
    await k.legacy(space, 'plans/salary.png', 'SECRET');
    const secret = await k.page(space, 'Payroll', k.link(space, 'plans/salary.png'));
    await k.restrict(secret);
    await proposals.setAgentWriteMode(space, 'review');
    await proposals.submitProposal({ space, parentPath: 'plans', title: 'Gamma', markdown: 'Text.', author: k.owner, tokenId: 't', source: 'mcp' });
    await ignore(space, 'plans.md');
    // Every reader of the board (the owner) reads the picture; at the root of the space others would.
    expect(await (await boardAudienceMayRead(space, 'plans', 'canvas'))('plans/salary.png')).toBe(true);
    expect(await (await boardAudienceMayRead(space, '', 'canvas'))('plans/salary.png')).toBe(false);
    expect(await proposals.listProposals(k.owner, space)).toHaveLength(1);
    expect(await proposals.listProposals(k.mallory, space)).toEqual([]);
  });

  it('the folder a rule closes is the same with and without an index row', async () => {
    const space = await k.newSpace();
    const cases = [
      ['a/README.md', 'doc'], ['a/index.mdx', 'doc'], ['a/x.y.md', 'doc'], ['Plan.MDX', 'doc'], ['a/b.excalidraw.svg', 'board'], ['a/b.table.md', 'table'],
      ['b.form.md', 'form'], ['b.pdf', 'pdf'], ['b.canvas', 'canvas'], ['b.base', 'base'], ['b.artifact', 'artifact'], ['b.docx', 'office'],
    ] as const;
    for (const [n, [rel, kind]] of cases.entries()) {
      const id = `rule-${n}-${space}`;
      await query('INSERT INTO page_access (page_id, owner_id, space_slug, last_path) VALUES ($1, $2, $3, $4)', [id, k.owner.id, space, rel]);
      const [row] = await query<{ prefix: string; indexed: string }>(
        `SELECT r.prefix, (SELECT ${childPrefixSql('t')} FROM (SELECT $2::text AS path, $3::text AS kind, $4::boolean AS is_index) t) AS indexed
           FROM (${restrictedPlacesSql()}) r WHERE r.page_id = $1`,
        [id, rel, kind, rel.includes('index')],
      );
      expect([row.prefix, row.indexed], rel).toEqual(Array(2).fill(childPrefixOf({ path: rel, kind, isIndex: rel.includes('index') })));
    }
  });
});
