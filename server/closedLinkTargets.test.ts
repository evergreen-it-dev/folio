/**
 * A link to a page or file its reader may not open looks like a link to nothing, in every answer that carries link
 * targets: exports, link lists, graph, bases. Each test asks for the closed thing and for one that was never there, and
 * wants the same answer. Real PG, real git, the real routes and MCP.
 */
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { closedPageKit, type Person } from './closedPageTestKit.js';
import * as db from './db/pool.js';
import { pageMarkdown } from './publicLlms.js';
import { getPublicSpace } from './publicSites.js';

vi.setConfig({ testTimeout: 60_000, hookTimeout: 60_000 });

const FOLDER = 'merger-2027';
const FILE = `${FOLDER}/plan.png`;

describe('links to a closed page or file', () => {
  let kit: Awaited<ReturnType<typeof closedPageKit>>;
  let owner: Person;
  let editor: Person;

  beforeAll(async () => {
    kit = await closedPageKit();
    [owner, editor] = [await kit.person('owner'), await kit.person('editor')];
  });
  afterAll(async () => kit?.close());

  const newSpace = () => kit.space(owner, [[editor, 'editor']]);

  /** `payroll.md`, restricted to the owner, with a file that came with the repository. */
  async function closedPage(space: string) {
    await kit.arrive(space, { [FILE]: 'SECRET-PLAN' });
    const page = await kit.page(owner, space, 'Payroll', `![plan](${FILE})`);
    await kit.restrict(owner, page.id);
    // The ordinary paths keep both from the editor.
    expect((await kit.call(editor, 'GET', `/api/pages/${page.id}`)).status).toBe(404);
    expect((await kit.file(editor, space, FILE)).status).toBe(404);
    return page;
  }

  /** The target the export gave the link `label`. */
  const target = (markdown: string, label: string) => new RegExp(`\\[${label}\\]\\(([^)]*)\\)`).exec(markdown)?.[1];

  describe('in an export', () => {
    const links = '[a](payroll.md)\n\n[b](nowhere.md)\n\n[c](plan.png)\n\n[d](nowhere.png)';

    function expectAlike(text: string, closedId: string): void {
      expect(target(text, 'b')).toContain('nowhere.md');
      expect.soft(text).not.toContain(closedId);
      expect.soft(text).not.toContain(FOLDER);
      expect.soft(target(text, 'a')).toBe(target(text, 'b')!.replace('nowhere.md', 'payroll.md'));
      expect.soft(target(text, 'c')).toBe(target(text, 'd')!.replace('nowhere.png', 'plan.png'));
    }

    it.each(['export.md', 'export.yaml', 'print'])('of a member (%s)', async (format) => {
      const space = await newSpace();
      const closed = await closedPage(space);
      const notes = await kit.page(editor, space, 'Notes', links);
      const { status, text } = await kit.call(editor, 'GET', `/api/pages/${notes.id}/${format}`);
      expect(status).toBe(200);
      if (format !== 'print') return expectAlike(text, closed.id);
      expect(text).toContain('nowhere.md');
      expect(text).not.toContain(closed.id);
      expect(text).not.toContain(FOLDER);
    });

    it('of a share link, for the guest who wrote the links; a page that is not shared is closed to them as well', async () => {
      const space = await newSpace();
      const closed = await closedPage(space);
      const open = await kit.page(owner, space, 'Roadmap');
      const draft = await kit.page(owner, space, 'Draft', 'Text.');
      const token = await kit.share(owner, draft.id, 'edit');
      await kit.typeAsGuest(draft.id, token, `${links}\n\n[e](roadmap.md)`);
      const { status, text } = await kit.call(undefined, 'GET', `/share/${token}.md`);
      expect(status).toBe(200);
      expectAlike(text, closed.id);
      expect(text).not.toContain(open.id);
    });

    it('of a published space, for a visitor', async () => {
      const space = await newSpace();
      const closed = await closedPage(space);
      const notes = await kit.page(editor, space, 'Notes', links);
      await kit.publish(space);
      await kit.ok(owner, 'PUT', `/api/spaces/${space}/public-settings`, { subdomain: null, domain: null, allowDownload: true, allowAssistant: false });
      const { status, text } = await kit.call(undefined, 'GET', `/api/public/spaces/${space}/pages/${notes.id}/export.md`);
      expect(status).toBe(200);
      expectAlike(text, closed.id);
    });

    it('of a published space, for an AI agent', async () => {
      const space = await newSpace();
      const closed = await closedPage(space);
      const notes = await kit.page(editor, space, 'Notes', `${links}\n\n![[plan.png]]`);
      await kit.publish(space);
      const text = await pageMarkdown((await getPublicSpace(space))!, notes.id, 'https://docs.example.com');
      expectAlike(text!, closed.id);
    });

    it('leads whoever may open them to the page and the file, as before', async () => {
      const space = await newSpace();
      const closed = await closedPage(space);
      const notes = await kit.page(editor, space, 'Notes', links);
      const { text } = await kit.call(owner, 'GET', `/api/pages/${notes.id}/export.md`);
      expect(target(text, 'a')).toContain(`/s/${space}/p/${closed.id}`);
      expect(target(text, 'c')).toContain(`/files/${space}/${FILE}`);
    });
  });

  describe('in the metadata of a page, over REST and MCP', () => {
    const shape = (links: any[], from: string, to: string) =>
      JSON.parse(JSON.stringify(links.filter((l) => l.linkPath.toLowerCase().includes(from))).replace(new RegExp(from, 'gi'), to)).map(({ line: _l, context: _c, ...rest }: any) => rest);

    it.each([
      ['a file by its name', '![[plan.png]] [x](plan.png)', 'plan', 'nowhere'],
      ['a file by its path', `[x](${FILE})`, 'merger-2027', 'nowhere-2027'],
      ['a page by its name', '[[Payroll]] [x](payroll.md)', 'payroll', 'nowhere'],
      ['the folder of a closed file', `[x](${FOLDER})`, 'merger-2027', 'nowhere-2027'],
    ])('%s', async (_what, markdown, closed, missing) => {
      const space = await newSpace();
      await closedPage(space);
      const notes = await kit.page(editor, space, 'Notes', `${markdown}\n\n${markdown.replace(new RegExp(closed, 'gi'), missing)}`);
      for (const { links } of [await kit.ok(editor, 'GET', `/api/pages/${notes.id}/meta`), await kit.mcp(editor, 'get_page_metadata', { id: notes.id })]) {
        expect(links.length).toBeGreaterThan(1);
        expect(links.every((l: any) => l.kind === 'unresolved')).toBe(true);
        expect(shape(links, closed, missing)).toEqual(shape(links, missing, missing));
      }
      // Whoever may open it is told where it is.
      expect((await kit.ok(owner, 'GET', `/api/pages/${notes.id}/meta`)).links[0].kind).not.toBe('unresolved');
    });

    it('a restricted PDF page', async () => {
      const space = await newSpace();
      const pdf = await kit.upload(owner, space, 'file', 'contract.pdf', '%PDF-1.7 CONTRACT');
      await kit.restrict(owner, pdf.id);
      const notes = await kit.page(editor, space, 'Notes', '[[contract.pdf]] [[nowhere.pdf]]');
      const { links } = await kit.ok(editor, 'GET', `/api/pages/${notes.id}/meta`);
      expect(links.map((l: any) => [l.kind, l.targetPath])).toEqual([['unresolved', 'contract.pdf'], ['unresolved', 'nowhere.pdf']]);
    });

    it('a file below a restricted page that is on the scan-ignore list', async () => {
      const space = await newSpace();
      const closed = await kit.page(owner, space, 'Payroll');
      await kit.restrict(owner, closed.id);
      await kit.ok(owner, 'PATCH', `/api/spaces/${space}/scan-settings`, { scanIgnore: ['payroll.md'] });
      await kit.arrive(space, { 'payroll/bonus.csv': 'BONUS' });
      expect((await kit.file(editor, space, 'payroll/bonus.csv')).status).toBe(404);
      const notes = await kit.page(editor, space, 'Notes', '![[bonus.csv]] [x](payroll)');
      expect((await kit.ok(editor, 'GET', `/api/pages/${notes.id}/meta`)).links.map((l: any) => `${l.kind} ${l.targetPath}`).sort()).toEqual(['unresolved bonus.csv', 'unresolved payroll']);
    });

    it('for a visitor of the published space, who does not get the file either', async () => {
      const space = await newSpace();
      await closedPage(space);
      const notes = await kit.page(editor, space, 'Notes', '![[plan.png]]\n\n![[nowhere.png]]');
      await kit.publish(space);
      const answer = await kit.ok(undefined, 'GET', `/api/public/spaces/${space}/pages/${notes.id}/links`);
      expect(answer.links.map((l: any) => [l.kind, l.targetPath])).toEqual([['unresolved', 'plan.png'], ['unresolved', 'nowhere.png']]);
      const refused = await kit.file(undefined, space, FILE);
      expect(refused.status).toBe(403);
      expect(refused).toEqual(await kit.file(undefined, space, `${FOLDER}/nowhere.png`));
    });

    it('a file that was shown on an open page, once its bytes changed outside Folio', async () => {
      const space = await newSpace();
      const closed = await kit.page(owner, space, 'Payroll');
      const notes = await kit.page(owner, space, 'Notes');
      await kit.restrict(owner, closed.id);
      const { path } = await kit.upload(owner, space, 'assets', 'plan.png', 'FIRST', closed.id);
      const name = path.split('/').pop()!;
      await kit.ok(owner, 'POST', `/api/pages/${notes.id}/files`, { href: `/files/${space}/${path}`, confirmWiden: true });
      await kit.write(owner, notes, `![[${name}]] [x](${path.split('/')[0]})`);
      const kinds = async () => (await kit.ok(editor, 'GET', `/api/pages/${notes.id}/meta`)).links.map((l: any) => `${l.kind} ${l.targetPath}`).sort();
      const folder = path.split('/')[0];
      expect((await kit.file(editor, space, path)).status).toBe(200);
      expect(await kinds()).toEqual([`asset ${folder}`, `asset ${path}`]);
      await kit.arrive(space, { [path]: 'SECOND, SECRET' });
      expect((await kit.file(editor, space, path)).status).toBe(404);
      expect(await kinds()).toEqual([`unresolved ${folder}`, `unresolved ${name}`]);
      expect((await kit.ok(editor, 'GET', `/api/spaces/${space}/graph?files=1`)).nodes.filter((n: any) => n.kind === 'file')).toEqual([]);
    });

    it('a file whose page is in the trash without a restriction is still found', async () => {
      const space = await newSpace();
      const first = await kit.page(owner, space, 'First');
      const { path } = await kit.upload(owner, space, 'assets', 'logo.png', 'LOGO', first.id);
      const notes = await kit.page(editor, space, 'Notes', `![[${path.split('/').pop()}]]`);
      await kit.ok(owner, 'DELETE', `/api/pages/${first.id}`);
      expect((await kit.file(editor, space, path)).status).toBe(200);
      expect((await kit.ok(editor, 'GET', `/api/pages/${notes.id}/meta`)).links).toMatchObject([{ kind: 'asset', targetPath: path }]);
    });
  });

  it('in the list of unresolved links, over REST and MCP, at the place of its written name', async () => {
    const space = await newSpace();
    await closedPage(space);
    const notes = await kit.page(editor, space, 'Notes', '[a](payroll.md) [b](nowhere.md) ![[plan.png]] ![[nowhere.png]] ![[zero.png]]\n\n[[Payroll]] [[Nowhere]]');
    const { links: meta } = await kit.ok(editor, 'GET', `/api/pages/${notes.id}/meta`);
    const expected = meta.map((l: any) => l.targetPath).sort();
    expect(expected).toHaveLength(7);
    for (const answer of [await kit.mcp(editor, 'list_unresolved_links', { space }), await kit.ok(editor, 'GET', `/api/spaces/${space}/unresolved-links`)]) {
      expect(answer.total).toBe(7);
      expect(answer.links.map((l: any) => l.targetPath).sort()).toEqual(expected);
      expect(answer.links.map((l: any) => l.targetPath).filter((p: string) => p.endsWith('.png'))).toEqual(['nowhere.png', 'plan.png', 'zero.png']);
    }
    // The owner's list has the missing ones only.
    expect((await kit.ok(owner, 'GET', `/api/spaces/${space}/unresolved-links`)).total).toBe(4);
  });

  it('in the graph, over REST and MCP: a ghost like that of a missing one, or nothing', async () => {
    const space = await newSpace();
    await closedPage(space);
    const notes = await kit.page(editor, space, 'Notes', '![[plan.png]] ![[nowhere.png]] [[Payroll]] [[Nowhere]]');
    const extra = (graph: any) => graph.nodes.filter((n: any) => ['file', 'unresolved'].includes(n.kind)).map((n: any) => `${n.id} ${n.degree}`).sort();
    const ghosts = ['ghost:Nowhere.md 1', 'ghost:Payroll.md 1', 'ghost:nowhere.png 1', 'ghost:plan.png 1'];
    expect(extra(await kit.ok(editor, 'GET', `/api/pages/${notes.id}/graph?files=1`))).toEqual([]);
    expect(extra(await kit.ok(editor, 'GET', `/api/spaces/${space}/graph?files=1`))).toEqual([]);
    expect(extra(await kit.mcp(editor, 'get_graph', { space, files: true }))).toEqual([]);
    expect(extra(await kit.ok(editor, 'GET', `/api/spaces/${space}/graph?files=1&unresolved=1`))).toEqual(ghosts);
    expect(extra(await kit.ok(editor, 'GET', `/api/pages/${notes.id}/graph?files=1&unresolved=1`))).toEqual(ghosts);
    expect(extra(await kit.ok(owner, 'GET', `/api/spaces/${space}/graph?files=1`))).toEqual([`file:${FILE} 2`]);
  });

  describe('a file without a record that only a restricted page shows', () => {
    async function unrecorded(space: string): Promise<string> {
      const rel = 'finance/q3/plan.png';
      await kit.arrive(space, { [rel]: 'SECRET-PLAN' });
      const payroll = await kit.page(owner, space, 'Payroll', `![plan](${rel})`);
      await kit.restrict(owner, payroll.id);
      // As a file that came with Git; released, no page adopts it again.
      await kit.ok(owner, 'POST', `/api/spaces/${space}/files/release`, { path: rel });
      expect((await kit.file(editor, space, rel)).status).toBe(404);
      return rel;
    }

    it('is no cover in a base', async () => {
      const space = await newSpace();
      const rel = await unrecorded(space);
      await kit.arrive(space, { 'notes.md': '---\ncover_image: plan.png\n---\n# Notes\n' });
      const base = await kit.ok(editor, 'POST', '/api/pages', { space, parentPath: '', title: 'Cards', kind: 'base', base: 'views:\n  - type: cards\n    name: Cards\n    image: note.cover_image\n    order:\n      - file.name\n' });
      expect((await kit.file(editor, space, rel)).status).toBe(404);
      expect((await kit.ok(editor, 'GET', `/api/pages/${base.id}/base`)).rows.map((r: any) => r.cover)).not.toContain(`/files/${space}/${rel}`);
      expect((await kit.ok(owner, 'GET', `/api/pages/${base.id}/base`)).rows.map((r: any) => r.cover)).toContain(`/files/${space}/${rel}`);
    });

    it('is asked for once, however many cards there are', async () => {
      const space = await newSpace();
      const rel = await unrecorded(space);
      const notes = (from: number, to: number) => Object.fromEntries(Array.from({ length: to - from }, (_, i) => [
        [`notes/n${from + i}.md`, `---\ncover_image: c${from + i}.png\n---\n# Note\n`],
        [`covers/c${from + i}.png`, 'OPEN'],
      ]).flat());
      await kit.arrive(space, { 'notes.md': '---\ncover_image: plan.png\n---\n# Notes\n', ...notes(0, 5) });
      const base = await kit.ok(editor, 'POST', '/api/pages', { space, parentPath: '', title: 'Cards', kind: 'base', base: 'views:\n  - type: cards\n    name: Cards\n    image: note.cover_image\n    order:\n      - file.name\n' });
      const queries = async () => {
        const spy = vi.spyOn(db, 'query');
        try {
          const covers = (await kit.ok(editor, 'GET', `/api/pages/${base.id}/base`)).rows.map((r: any) => r.cover).filter(Boolean);
          expect(covers).not.toContain(`/files/${space}/${rel}`);
          return { covers: covers.length, queries: spy.mock.calls.length };
        } finally {
          spy.mockRestore();
        }
      };
      const few = await queries();
      expect(few.covers).toBe(5);
      await kit.arrive(space, notes(5, 40));
      const many = await queries();
      expect(many.covers).toBe(40);
      expect(many.queries).toBe(few.queries);
    });

    it('is not told by the export of a table', async () => {
      const space = await newSpace();
      const rel = await unrecorded(space);
      const table = await kit.ok(editor, 'POST', '/api/pages', { space, parentPath: '', title: 'Parts', kind: 'table', columns: [{ id: 'note', name: 'Note', type: 'text' }] });
      await kit.ok(editor, 'POST', `/api/tables/${table.id}/rows`, { rows: [{ note: '![x](plan.png)' }] });
      expect((await kit.file(editor, space, rel)).status).toBe(404);
      const { text } = await kit.call(editor, 'GET', `/api/pages/${table.id}/export.md`);
      expect(text).toContain('plan.png');
      expect(text).not.toContain('q3');
      expect((await kit.call(owner, 'GET', `/api/pages/${table.id}/export.md`)).text).toContain('q3');
    });
  });

  it('in a base: as written in the link columns, and no cover', async () => {
    const space = await newSpace();
    await closedPage(space);
    await kit.arrive(space, { 'notes.md': '---\ncover_image: plan.png\n---\n# Notes\n\n![[plan.png]]\n\n![[nowhere.png]]\n' });
    const view = 'views:\n  - type: cards\n    name: Cards\n    image: note.cover_image\n    order:\n      - file.name\n      - file.links\n      - file.embeds\n';
    const base = await kit.ok(editor, 'POST', '/api/pages', { space, parentPath: '', title: 'Links', kind: 'base', base: view });
    const answer = async (who: Person) => JSON.stringify(await kit.ok(who, 'GET', `/api/pages/${base.id}/base`));
    expect(await answer(editor)).toContain('nowhere.png');
    expect(await answer(editor)).not.toContain(FOLDER);
    expect(await answer(owner)).toContain(`"cover":"/files/${space}/${FILE}"`);
  });
});
