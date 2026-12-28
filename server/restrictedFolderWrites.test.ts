/**
 * A page restriction covers everything below the page. Whoever it does not let edit there must not add pages to it
 * either, by any route that takes a destination folder; and a board made from a restricted canvas is as closed as the
 * canvas was.
 */
import * as fs from 'node:fs/promises';
import * as path from 'node:path';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import * as authStore from './auth/store.js';
import { roleKit, type Person, type RoleKit } from './roleTestKit.js';
import * as storage from './storage.js';

vi.setConfig({ testTimeout: 60_000, hookTimeout: 60_000 });

const PDF = Buffer.from('%PDF-1.4\n1 0 obj\n<<>>\nendobj\ntrailer\n<<>>\n%%EOF\n');
const card = (id: string, text: string) => ({ id, type: 'text', text, x: 0, y: 0, width: 200, height: 80 });

describe('writing below a page that is restricted', () => {
  let kit: RoleKit;
  let owner: Person;
  let outsider: Person; // an editor of the space the restriction does not name
  let reader: Person; // an editor of the space the restriction lets read only
  let space: string;
  let closed: string;
  let before: string[];

  const page = async (title: string, parentPath = '', by = owner) => ((await kit.request(by, 'POST', '/api/pages', { space, parentPath, title, kind: 'doc' })).json() as { id: string }).id;
  const below = async () => (await kit.paths(space)).filter((p) => p.startsWith('closed/'));

  beforeAll(async () => {
    kit = await roleKit();
    [owner, outsider, reader] = [await kit.person('Owner'), await kit.person('Outsider'), await kit.person('Reader')];
    space = await kit.space('Closed folder', [[owner, 'admin'], [outsider, 'editor'], [reader, 'editor']]);
    closed = await page('Closed');
    await page('Kept', 'closed');
    await kit.restrict(owner, closed, [[reader, 'viewer']]);
  });

  beforeEach(async () => {
    before = await below();
  });

  afterAll(() => kit?.close());

  it('control: neither of them may edit there', async () => {
    const kept = (await storage.getEntryIdByExactPath(space, 'closed/kept.md'))!;
    expect((await kit.request(outsider, 'GET', `/api/pages/${closed}`)).statusCode).toBe(404);
    expect((await kit.request(outsider, 'PUT', `/api/pages/${kept}`, { markdown: 'x' })).statusCode).toBe(404);
    expect((await kit.request(reader, 'PUT', `/api/pages/${kept}`, { markdown: 'x' })).statusCode).toBe(403);
  });

  for (const who of ['outsider', 'reader'] as const) {
    const actor = () => (who === 'outsider' ? outsider : reader);

    it(`create: ${who}`, async () => {
      await kit.request(actor(), 'POST', '/api/pages', { space, parentPath: 'closed', title: `Planted ${who}`, kind: 'doc' });
      expect(await below()).toEqual(before);
    });

    it(`upload: ${who}`, async () => {
      await kit.upload(actor(), space, 'closed', `planted-${who}.pdf`, PDF);
      expect(await below()).toEqual(before);
    });

    it(`move: ${who}`, async () => {
      const id = await page(`Moved ${who}`, '', actor());
      await kit.request(actor(), 'POST', `/api/pages/${id}/move`, { toParentPath: 'closed' });
      expect(await below()).toEqual(before);
    });

    it(`copy: ${who}`, async () => {
      const id = await page(`Copied ${who}`, '', actor());
      await kit.request(actor(), 'POST', `/api/pages/${id}/copy`, { toSpace: space, toParentPath: 'closed' });
      expect(await below()).toEqual(before);
    });

    it(`from a template: ${who}`, async () => {
      const made = await kit.request(owner, 'POST', `/api/spaces/${space}/templates`, { title: `Template ${who}` });
      expect(made.statusCode, made.body).toBe(201);
      await kit.request(actor(), 'POST', '/api/pages/from-template', { templateId: (made.json() as { id: string }).id, space, parentPath: 'closed', title: `From template ${who}` });
      expect(await below()).toEqual(before);
    });

    it(`MCP create_page and move_page: ${who}`, async () => {
      await kit.tool(actor(), 'create_page', { space, parentPath: 'closed', title: `Agent ${who}`, markdown: 'x' });
      const created = await below();
      expect.soft(created).toEqual(before);
      const id = await page(`Agent moved ${who}`, '', actor());
      await kit.tool(actor(), 'move_page', { id, parentPath: 'closed' });
      expect.soft(await below()).toEqual(created);
    });
  }

  it('converting an open canvas into the folder', async () => {
    await fs.writeFile(path.join(storage.getSpaceDir(space), 'Open.canvas'), JSON.stringify({ nodes: [card('a', 'Hello')], edges: [] }));
    await storage.scanSpace(space);
    const canvas = (await storage.getEntryIdByExactPath(space, 'Open.canvas'))!;
    await kit.request(outsider, 'POST', `/api/pages/${canvas}/canvas/convert`, { parentPath: 'closed' });
    expect(await below()).toEqual(before);
  });

  it('duplicating a page of the folder as somebody who may only read it', async () => {
    const kept = (await storage.getEntryIdByExactPath(space, 'closed/kept.md'))!;
    await kit.request(reader, 'POST', `/api/pages/${kept}/duplicate`, {});
    expect(await below()).toEqual(before);
  });

  it('uploading an artifact, making a table over MCP and a base there', async () => {
    await kit.request(outsider, 'POST', `/api/spaces/${space}/artifacts`, { title: 'Planted artifact', parentPath: 'closed', html: '<p>x</p>' });
    await kit.tool(outsider, 'folio_table_create', { space, parentPath: 'closed', title: 'Planted table' });
    await kit.tool(outsider, 'save_base', { space, path: 'closed/planted.base', yaml: 'views:\n  - type: table\n    name: T\n' });
    await kit.tool(outsider, 'create_board', { space, parentPath: 'closed', title: 'Planted board' });
    await kit.tool(outsider, 'create_form', { space, parentPath: 'closed', title: 'Planted form' });
    expect(await below()).toEqual(before);
  });

  it('through a folder link that leads there', async () => {
    await fs.symlink('closed', path.join(storage.getSpaceDir(space), 'alias'));
    await kit.request(outsider, 'POST', '/api/pages', { space, parentPath: 'alias', title: 'Through a link', kind: 'doc' });
    await storage.scanSpace(space);
    expect(await below()).toEqual(before);
  });

  it('undoing a move out of a folder that was closed since', async () => {
    const section = await page('Section');
    const id = await page('Undone', 'section', outsider);
    expect((await kit.request(outsider, 'POST', `/api/pages/${id}/move`, { toParentPath: '' })).statusCode).toBe(200);
    await kit.restrict(owner, section);
    const { changes } = (await kit.request(outsider, 'GET', `/api/spaces/${space}/changes?limit=20`)).json() as { changes: Array<{ id: string; action: string }> };
    await kit.request(outsider, 'POST', `/api/spaces/${space}/changes/${changes.find((c) => c.action === 'page.move')!.id}/undo`);
    expect(await kit.paths(space)).not.toContain('section/undone.md');
  });

  // A page X.md, X.table.md, X.form.md ... owns the folder X/. Beside a closed page of the same name that folder is the closed one.
  describe('with a page of another kind that has the name of the closed page', () => {
    const kept = async () => fs.readFile(path.join(storage.getSpaceDir(space), 'closed/kept.md'), 'utf8');

    it('copying it with its child pages does not put them there, nor over the pages that are there', async () => {
      await kit.request(outsider, 'POST', '/api/pages', { space, parentPath: 'stock', title: 'Closed', kind: 'table' });
      const table = (await storage.getEntryIdByExactPath(space, 'stock/closed.table.md'))!;
      await page('Kept', 'stock/closed', outsider);
      await page('Extra', 'stock/closed', outsider);
      const was = await kept();
      const copy = await kit.request(outsider, 'POST', `/api/pages/${table}/copy`, { toSpace: space, toParentPath: '' });
      expect(copy.statusCode, copy.body).toBe(201);
      expect.soft(await kept()).toBe(was);
      expect(await below()).toEqual(before);
      // The copy is whole, under a free name.
      const stem = (copy.json() as { path: string }).path.replace('.table.md', '');
      expect(await kit.paths(space)).toEqual(expect.arrayContaining([`${stem}/extra.md`, `${stem}/kept.md`]));
    });

    it('nor over the closed page itself, when that is the index page of the folder', async () => {
      const home = path.join(storage.getSpaceDir(space), 'vaulted/index.md');
      await fs.mkdir(path.dirname(home));
      await fs.writeFile(home, '# Vaulted\n\nORIGINAL\n');
      await storage.scanSpace(space);
      await kit.restrict(owner, (await storage.getEntryIdByExactPath(space, 'vaulted/index.md'))!);
      const table = ((await kit.request(outsider, 'POST', '/api/pages', { space, parentPath: 'stock', title: 'Vaulted', kind: 'table' })).json() as { id: string }).id;
      await kit.request(outsider, 'POST', '/api/pages', { space, parentPath: 'stock/vaulted', title: 'Mine', kind: 'doc', fileStem: 'index' });
      expect((await kit.request(outsider, 'POST', `/api/pages/${table}/copy`, { toSpace: space, toParentPath: '' })).statusCode).toBe(201);
      expect(await fs.readFile(home, 'utf8')).toContain('ORIGINAL');
    });

    it('a new form does not put its table there', async () => {
      const made = await kit.request(outsider, 'POST', '/api/pages', { space, parentPath: '', title: 'Closed', kind: 'form' });
      expect(made.statusCode, made.body).toBe(201);
      expect(await below()).toEqual(before);
      const viaMcp = await kit.tool(outsider, 'create_form', { space, title: 'Closed' });
      expect(viaMcp.isError, viaMcp.text).toBe(false);
      expect(await below()).toEqual(before);
      // The folder of its name may also be a link that leads there.
      await fs.symlink('closed', path.join(storage.getSpaceDir(space), 'poll'));
      expect((await kit.request(outsider, 'POST', '/api/pages', { space, parentPath: '', title: 'Poll', kind: 'form' })).statusCode).toBe(201);
      await storage.scanSpace(space);
      expect(await below()).toEqual(before);
    });

    it('a form for a table does not go there', async () => {
      await kit.restrict(owner, await page('Vault'));
      const table = (await kit.request(outsider, 'POST', '/api/pages', { space, parentPath: '', title: 'Vault', kind: 'table' })).json() as { id: string; path: string };
      expect(table.path).toBe('vault.table.md');
      const under = async () => (await kit.paths(space)).filter((p) => p.startsWith('vault/'));
      expect.soft((await kit.request(outsider, 'POST', `/api/pages/${table.id}/create-form`)).statusCode).toBe(404);
      expect.soft(await under()).toEqual([]);
      expect.soft((await kit.tool(outsider, 'create_form', { space, title: 'Answers', table: table.id })).isError).toBe(true);
      expect(await under()).toEqual([]);
    });

    it('moving or renaming it does not take its child pages there while the folder does not exist yet', async () => {
      const alone = await page('Alone');
      await kit.restrict(owner, alone);
      const under = async () => (await kit.paths(space)).filter((p) => p.startsWith('alone/'));
      const table = ((await kit.request(outsider, 'POST', '/api/pages', { space, parentPath: 'stock', title: 'Alone', kind: 'table' })).json() as { id: string }).id;
      await page('Planted', 'stock/alone', outsider);
      expect.soft((await kit.request(outsider, 'POST', `/api/pages/${table}/move`, { toParentPath: '' })).statusCode).toBe(409);
      expect.soft(await under()).toEqual([]);
      const other = ((await kit.request(outsider, 'POST', '/api/pages', { space, parentPath: '', title: 'Other', kind: 'table' })).json() as { id: string }).id;
      await page('Planted', 'other', outsider);
      expect.soft((await kit.request(outsider, 'POST', `/api/pages/${other}/slug`, { slug: 'alone' })).statusCode).toBe(409);
      expect(await under()).toEqual([]);
    });

    it('nor does moving, renaming or copying a folder page of that name', async () => {
      await kit.restrict(owner, await page('Lonely'));
      const under = async () => (await kit.paths(space)).filter((p) => p.startsWith('lonely/'));
      const root = storage.getSpaceDir(space);
      for (const dir of ['box/lonely', 'other-box']) {
        await fs.mkdir(path.join(root, dir), { recursive: true });
        await fs.writeFile(path.join(root, dir, 'index.md'), '# Lonely\n');
      }
      await storage.scanSpace(space);
      const boxed = (await storage.getEntryIdByExactPath(space, 'box/lonely/index.md'))!;
      const other = (await storage.getEntryIdByExactPath(space, 'other-box/index.md'))!;
      expect.soft((await kit.request(outsider, 'POST', `/api/pages/${boxed}/copy`, { toSpace: space, toParentPath: '' })).statusCode).toBe(201);
      expect.soft(await under()).toEqual([]);
      expect.soft((await kit.request(outsider, 'POST', `/api/pages/${boxed}/move`, { toParentPath: '' })).statusCode).toBe(409);
      expect.soft((await kit.request(outsider, 'POST', `/api/pages/${other}/slug`, { slug: 'lonely' })).statusCode).toBe(409);
      expect(await under()).toEqual([]);
    });

    it('control: a form made again at the place of a restricted one whose file was lost gets that place', async () => {
      const lost = (await kit.request(owner, 'POST', '/api/pages', { space, parentPath: '', title: 'Lost', kind: 'form' })).json() as { id: string; path: string };
      await kit.restrict(owner, lost.id);
      await fs.rm(path.join(storage.getSpaceDir(space), lost.path));
      await storage.scanSpace(space);
      expect(((await kit.request(owner, 'POST', '/api/pages', { space, parentPath: '', title: 'Lost', kind: 'form' })).json() as { path: string }).path).toBe(lost.path);
    });

    it('but not while another restricted page closes the folder as well', async () => {
      await kit.restrict(owner, await page('Double'));
      // As it can arrive from Git: Folio itself gives such a form another name.
      const file = path.join(storage.getSpaceDir(space), 'double.form.md');
      await fs.writeFile(file, '---\nfolio: form\nversion: 1\nid: 01J0000000000000000000D0BL\ntable: double/double.table.md\ntitle: Double\nfields: []\n---\n');
      await storage.scanSpace(space);
      await kit.restrict(owner, (await storage.getEntryIdByExactPath(space, 'double.form.md'))!);
      await fs.rm(file);
      await storage.scanSpace(space);
      expect((await kit.request(outsider, 'POST', '/api/pages', { space, parentPath: '', title: 'Double', kind: 'form' })).statusCode).toBe(201);
      expect((await kit.paths(space)).filter((p) => p.startsWith('double/'))).toEqual([]);
    });
  });

  it('control: the owner of the restriction, and an editor it names, write there', async () => {
    const helper = await kit.person('Helper');
    await authStore.setMembership(space, helper.user.id, 'editor');
    await kit.restrict(owner, closed, [[reader, 'viewer'], [helper, 'editor']]);
    for (const who of [owner, helper]) {
      const made = await kit.request(who, 'POST', '/api/pages', { space, parentPath: 'closed', title: `By ${who.user.name}`, kind: 'doc' });
      expect(made.statusCode, made.body).toBe(201);
    }
  });

  it('the answer to a taken name does not tell somebody the page is hidden from which names exist there', async () => {
    const answer = async (title: string) => (await kit.request(outsider, 'POST', '/api/pages', { space, parentPath: 'closed', title, kind: 'doc' })).json() as { path?: string };
    const suffixed = async (title: string) => /-\d+\.md$/.test((await answer(title)).path ?? '');
    expect([await suffixed('Kept'), await suffixed('Never there')]).toEqual([false, false]);
  });
});

describe('a board made from a restricted canvas', () => {
  let kit: RoleKit;
  let owner: Person;
  let granted: Person;
  let outsider: Person;
  let space: string;

  const text = async (id: string) => (await kit.request(outsider, 'GET', `/api/pages/${id}`)).body;

  beforeAll(async () => {
    kit = await roleKit();
    [owner, granted, outsider] = [await kit.person('Owner'), await kit.person('Granted'), await kit.person('Outsider')];
    space = await kit.space('Closed canvas', [[owner, 'admin'], [granted, 'editor'], [outsider, 'viewer']]);
    const dir = storage.getSpaceDir(space);
    await fs.mkdir(path.join(dir, 'area'), { recursive: true });
    await fs.writeFile(path.join(dir, 'secret.md'), '# Merger with Acme\n\nx\n');
    await fs.writeFile(path.join(dir, 'area.md'), '# Area\n');
    const canvas = (mark: string) => JSON.stringify({ nodes: [card('a', mark), { id: 'f', type: 'file', file: 'secret.md', x: 0, y: 200, width: 200, height: 80 }], edges: [] });
    await fs.writeFile(path.join(dir, 'Plan.canvas'), canvas('CLOSED-OWN-RULE'));
    await fs.writeFile(path.join(dir, 'area/Deep.canvas'), canvas('CLOSED-BY-PARENT'));
    await storage.scanSpace(space);
    const at = async (p: string) => (await storage.getEntryIdByExactPath(space, p))!;
    for (const p of ['Plan.canvas', 'area.md', 'secret.md']) await kit.restrict(owner, await at(p), [[granted, 'viewer']]);
  });

  afterAll(() => kit?.close());

  for (const [name, file, body] of [
    ['next to a canvas with its own rule', 'Plan.canvas', {}],
    ['outside the restricted page the canvas is under', 'area/Deep.canvas', { parentPath: '' }],
  ] as const) {
    it(`${name}: closed to whoever the canvas is closed to`, async () => {
      const canvas = (await storage.getEntryIdByExactPath(space, file))!;
      expect((await kit.request(outsider, 'GET', `/api/pages/${canvas}`)).statusCode).toBe(404);
      const made = await kit.request(granted, 'POST', `/api/pages/${canvas}/canvas/convert`, body);
      expect(made.statusCode, made.body).toBe(201);
      const board = (made.json() as { board: { id: string } }).board.id;
      expect((await kit.request(granted, 'GET', `/api/pages/${board}`)).statusCode).toBe(200);
      const seen = await text(board);
      expect.soft(seen).not.toContain('CLOSED-');
      expect.soft(seen).not.toContain('Merger with Acme');
    });
  }

  it('made by an agent, or in a published space: not open to the members, nor to a visitor without an account', async () => {
    const canvas = (await storage.getEntryIdByExactPath(space, 'Plan.canvas'))!;
    const made = await kit.tool(granted, 'convert_canvas_to_board', { id: canvas, title: 'By an agent' });
    expect(made.isError, made.text).toBe(false);
    const board = made.data.board.id as string;
    expect.soft(await text(board)).not.toContain('CLOSED-');
    expect((await kit.request(owner, 'PATCH', `/api/spaces/${space}`, { visibility: 'public' })).statusCode).toBe(200);
    // Control: the canvas itself is not published.
    expect((await kit.request(null, 'GET', `/api/public/spaces/${space}/pages/${canvas}`)).statusCode).toBe(404);
    const seen = await kit.request(null, 'GET', `/api/public/spaces/${space}/pages/${board}`);
    await kit.request(owner, 'PATCH', `/api/spaces/${space}`, { visibility: 'private' });
    expect.soft([seen.statusCode, seen.body.includes('CLOSED-')]).toEqual([404, false]);
  });

  it('control: below the restricted page the board inherits the rule, and a copy of the canvas stays closed', async () => {
    const deep = (await storage.getEntryIdByExactPath(space, 'area/Deep.canvas'))!;
    const board = ((await kit.request(owner, 'POST', `/api/pages/${deep}/canvas/convert`, {})).json() as { board: { id: string } }).board.id;
    expect((await kit.request(outsider, 'GET', `/api/pages/${board}`)).statusCode).toBe(404);
    const plan = (await storage.getEntryIdByExactPath(space, 'Plan.canvas'))!;
    const copy = ((await kit.request(granted, 'POST', `/api/pages/${plan}/copy`, { toSpace: space, toParentPath: '' })).json() as { id: string }).id;
    expect((await kit.request(outsider, 'GET', `/api/pages/${copy}`)).statusCode).toBe(404);
  });
});
