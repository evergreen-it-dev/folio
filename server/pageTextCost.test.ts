/**
 * Reading the text of a page must take time that grows about linearly with its size: it runs on the event loop, and
 * while it lasts nobody else is served. Each case has a control, a text of the same size that is cheap to read.
 */
import type { Nodes, Paragraph, Root } from 'mdast';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { flattenCellBlocks } from '../shared/cellBlocks.js';
import { wrapFlush } from '../shared/flushMarkers.js';
import { remarkOfm } from '../shared/ofm/remark.js';
import { scanOfm } from '../shared/ofm/scan.js';
import { DECODED_STATUS_RE, stripStatusDirectives } from '../shared/status.js';
import { SESSION_COOKIE_NAME } from './auth/session.js';
import * as authStore from './auth/store.js';
import { buildTurndownService, convertPageHtml } from './confluenceImport.js';
import { setUpTestSchema } from './db/testSchema.js';
import { parsePageMeta } from './indexV2/parse.js';
import { rewriteRelativeLinks } from './links.js';
import { parseMarkdownAst } from './markdownAst.js';
import { serverProcess } from './serverProcessKit.js';
import { ensureLeadingTitle, extractH1 } from './storage.js';
import { renameTagInBody, renameTagInFrontmatter } from './tags.js';
import { nearMiss } from './textMatch.js';

/** The slow texts below take 2 s or more on 0.4.18, the cheap ones some milliseconds. */
const MAX_MS = 1_000;
/** On a busy machine even a cheap text can take long. */
const limit = (controlMs: number) => Math.max(MAX_MS, controlMs * 4);

const fill = (unit: string, chars: number) => unit.repeat(Math.ceil(chars / unit.length));
/** The Markdown parser takes a raw HTML block as it is, so only the pass under test costs. */
const inHtml = (text: string) => `<div>\n${text}\n</div>\n`;
const inPre = (text: string) => `<pre>\n${text}\n</pre>\n`;

describe('one function, one text', () => {
  /** Without the time of the parser. */
  const ofm = (mode: 'reading' | 'export') => (text: string) => {
    const tree = parseMarkdownAst(text);
    const start = performance.now();
    remarkOfm({ mode })(tree, { value: text });
    return performance.now() - start;
  };
  /** The same for `unit` many times over, as so many blocks or in one paragraph. The parser reads it once: it takes longer than all else on such a page. */
  const ofmRepeated = (times: number, inOneParagraph: boolean) => (unit: string) => {
    const moved = <T extends Nodes>(node: T, by: number): T => {
      const { start, end } = node.position!;
      const position = { start: { ...start, offset: start.offset! + by }, end: { ...end, offset: end.offset! + by } };
      return { ...node, position, ...('children' in node ? { children: node.children.map((child) => moved(child, by)) } : {}) };
    };
    const blocks = parseMarkdownAst(unit).children;
    const once: Nodes[] = inOneParagraph ? (blocks[0] as Paragraph).children : blocks;
    const children = Array.from({ length: times }, (_, i) => once.map((node) => moved(node, i * unit.length))).flat();
    const position = { start: { line: 1, column: 1, offset: 0 }, end: { line: 1, column: 1, offset: times * unit.length } };
    const tree = { type: 'root', children: inOneParagraph ? [{ type: 'paragraph', children, position }] : children } as Root;
    const start = performance.now();
    remarkOfm({ mode: 'export' })(tree, { value: unit.repeat(times) });
    return performance.now() - start;
  };
  /** A paragraph with a text node for each character, as the texts between comments are left. */
  const ofmTexts = (text: string) => {
    const children = Array.from(text, (value) => ({ type: 'text', value }));
    const start = performance.now();
    remarkOfm({ mode: 'export' })({ type: 'root', children: [{ type: 'paragraph', children }] } as Root, { value: text });
    return performance.now() - start;
  };
  const rename = (text: string) => rewriteRelativeLinks(text, '', 'a.md', 'b.md');
  const imported = (html: string) => convertPageHtml(buildTurndownService(), html, { resolveLink: () => undefined, resolveImage: () => undefined });
  const noTick = async () => {};
  const inList = (levels: number, html: string) => '<ul><li>'.repeat(levels) + html + '</li></ul>'.repeat(levels);

  it.each<[string, (text: string) => unknown, string, string]>([
    ['title: blanks', extractH1, `# a${' '.repeat(2_600)}b`, `# a${'x'.repeat(2_600)}b`],
    ['title: number signs', extractH1, `# a${'#'.repeat(50_000)}b`, `# a${'x'.repeat(50_000)}b`],
    ['title of a new page: blanks', (s) => ensureLeadingTitle(s, 'T'), `# a${' '.repeat(2_600)}b`, `# a${'x'.repeat(2_600)}b`],
    ['marker pair: blanks', (s) => wrapFlush('**', s), `a${'\u00a0'.repeat(80_000)}b`, 'x'.repeat(80_000)],
    ['rename: labels that never close', rename, `${fill('[', 150_000)}(a)`, `${fill(']', 150_000)}(a)`],
    ['rename: addresses that never close', rename, fill('[](a', 250_000), fill('[](a)', 250_000)],
    ['cell blocks that never close', flattenCellBlocks, fill(':h1[', 120_000), fill(':h1[]', 120_000)],
    ['badges that never close', stripStatusDirectives, fill(':status[', 200_000), fill(':status[]', 200_000)],
    ['badges that never close, with escaped brackets', stripStatusDirectives, fill(':status[\\]', 200_000), fill(':status[]', 200_000)],
    ['badges with an open brace, in the source', stripStatusDirectives, fill(':status[a]{', 300_000), fill(':status[a]{}', 300_000)],
    ['badges with an open brace, decoded', (s) => s.replace(DECODED_STATUS_RE, ''), fill(':status[a]{', 350_000), fill(':status[a]{}', 350_000)],
    ['formulas: one line of dollar signs', scanOfm, `\u2713 ${fill('$1', 1_000_000)}`, `\u2713 ${fill('$1\n', 1_000_000)}`],
    ['index: HTML tags that never close', parsePageMeta, inPre(fill('<a\n', 200_000)), inPre(fill('<a>\n', 200_000))],
    ['index: attributes of a tag that never closes', parsePageMeta, `<pre>\n<a${fill(' href=x', 180_000)}`, `<pre>\n<a${fill(' name=x', 180_000)}`],
    ['index: HTML links that share a closing tag', parsePageMeta, inPre(`${fill('<a href=b>word\n', 150_000)}</a>`), inPre(fill('<a href=b>word</a>\n', 150_000))],
    ['index: open angle brackets in the text of a link', parsePageMeta, inPre(`<a href=b>${fill('<', 120_000)}</a>`), inPre(`<a href=b>${fill('>', 120_000)}</a>`)],
    ['index: wikilinks on one line', parsePageMeta, inHtml(fill('[[a]]', 50_000)), inHtml(fill('[[a]]\n', 50_000))],
    ['index: HTML links on one line', parsePageMeta, inHtml(fill('<a href=b>w</a>', 70_000)), inHtml(fill('<a href=b>w</a>\n', 70_000))],
    ['index: HTML links on a line of 2 MB', parsePageMeta, inHtml(`\u2713${fill('<a href=b>w</a>', 2_000_000)}`), inHtml(`\u2713${fill('<i href=b>w</i>', 2_000_000)}`)],
    ['index: a line of links that starts with blanks', parsePageMeta, inHtml(' '.repeat(80_000) + fill('[[a]]', 80_000)), inHtml(' '.repeat(80_000) + fill('[[a]]\n', 80_000))],
    ['export: blanks in a paragraph', ofm('export'), `a${' '.repeat(120_000)}b\n`, `a${'x'.repeat(120_000)}b\n`],
    ['export: blanks before a block id', ofm('export'), `a${' '.repeat(80_000)}b ^id\n`, `a${'x'.repeat(80_000)}b ^id\n`],
    ['export: blanks in the title of a callout', ofm('export'), `> [!note] a${' '.repeat(80_000)}b\n`, `> [!note] a${'x'.repeat(80_000)}b\n`],
    ['reading: blanks beside an embed', ofm('reading'), `a${' '.repeat(120_000)}b ![[n]] c\n`, `a${'x'.repeat(120_000)}b ![[n]] c\n`],
    ['export: comments in one paragraph', ofm('export'), fill('a%%%%', 60_000), fill('abcd ', 60_000)],
    ['export: formulas in one paragraph', ofm('export'), fill('$a$ ', 60_000), fill('abc ', 60_000)],
    ['export: formulas in many paragraphs', ofm('export'), fill('$a$\n\n', 150_000), fill('abc\n\n', 150_000)],
    ['export: formulas between bold words', ofmRepeated(80_000, true), '$a$ **b** ', 'abc **b** '],
    ['export: a paragraph of comments between blanks', ofm('export'), ' %%x%%'.repeat(110_000), ' %-x-%'.repeat(110_000)],
    ['export: a paragraph of blank texts', ofmTexts, ' '.repeat(100_000), 'x'.repeat(100_000)],
    ['export: paragraphs that hold only a comment', ofmRepeated(120_000, false), '%%%%\n\n', 'abcd\n\n'],
    ['export: paragraphs that hold only a block id', ofmRepeated(120_000, false), '^i\n\n', 'ab\n\n'],
    ['rename of a tag used many times', (s) => renameTagInBody(s, 'd', 'dx'), fill('#d ', 180_000), fill('#c ', 180_000)],
    ['rename of a tag with a run of slashes', (s) => renameTagInBody(s, 'd', 'dx'), `#d${'/'.repeat(100_000)}b`, `#d/${'b'.repeat(100_000)}`],
    ['rename of a tag in front matter with blanks', (s) => renameTagInFrontmatter(s, 'd', 'dx'), `---\ntags: "d${' '.repeat(100_000)}b"\n---\n`, `---\ntags: "d ${'b'.repeat(100_000)}"\n---\n`],
    // An acute accent above, a grave accent below: not in the canonical order.
    ['near miss: combining marks in the text to find', (s) => nearMiss('page', s, noTick), `a${fill('\u0301\u0316', 100_000)}`, 'a'.repeat(100_000)],
    ['near miss: combining marks in the page', (s) => nearMiss(s, 'zz', noTick), `a${fill('\u0301\u0316', 100_000)}`, 'a'.repeat(100_000)],
    ['import: blanks', imported, `<p><b>a${'\u2003'.repeat(80_000)}b</b></p>`, `<p><b>a${'x'.repeat(80_000)}b</b></p>`],
    ['import: blanks in many elements', imported, `<p>a${`<i>${'&nbsp;'.repeat(20)}</i>`.repeat(5_000)}b</p>`, `<p>a${`<i>${'x'.repeat(20)}</i>`.repeat(5_000)}b</p>`],
    ['import: blanks between images that leave nothing', imported, `<p>a${`<img src="/placeholder/error">${'&nbsp;'.repeat(199)}`.repeat(500)}b</p>`, `<p>a${`<img src="/placeholder/error">${'x'.repeat(199)}`.repeat(500)}b</p>`],
    ['import: blanks between empty blocks of code', imported, `<p>a</p>${`<pre></pre>${'&nbsp;'.repeat(199)}`.repeat(500)}<p>b</p>`, `<p>a</p>${`<pre></pre>${'x'.repeat(199)}`.repeat(500)}<p>b</p>`],
    ['import: blanks between style sheets', imported, `<p>a${`<style>x</style >${'&nbsp;'.repeat(199)}`.repeat(500)}b</p>`, `<p>a${`<style>x</style >${'x'.repeat(199)}`.repeat(500)}b</p>`],
    ['import: blanks in the text of an image', imported, `<p>a<img src="x" alt="a${'&nbsp;'.repeat(100_000)}b">b</p>`, `<p>a<img src="x" alt="a${'x'.repeat(100_000)}b">b</p>`],
    ['import: images whose text is blank', imported, `<p>a${`<img src="x" alt="${'&nbsp;'.repeat(199)}">`.repeat(500)}b</p>`, `<p>a${`<img src="x" alt="${'x'.repeat(199)}">`.repeat(500)}b</p>`],
    ['import: blanks between brackets in the text of an image', imported, `<p>a<img src="x" alt="a${`${'&nbsp;'.repeat(199)}[`.repeat(500)}b">b</p>`, `<p>a<img src="x" alt="a${`${'x'.repeat(199)}[`.repeat(500)}b">b</p>`],
    ['import: blanks between brackets in the title of a frame', imported, `<p>a<iframe src="https://example.com/v" title="a${`${'&nbsp;'.repeat(199)}[`.repeat(500)}b"></iframe>b</p>`, `<p>a<iframe src="https://example.com/v" title="a${`${'x'.repeat(199)}[`.repeat(500)}b"></iframe>b</p>`],
    ['import: blanks written as an emoji', imported, `<p>a<img class="emoticon" data-emoji-id="${fill('00a0-', 400_000)}00a0">b</p>`, `<p>a<img class="emoticon" data-emoji-id="${fill('1f600-', 400_000)}1f600">b</p>`],
    ['import: blanks in a list in a table', imported, `<table><tr><th>h</th></tr><tr><td><ul><li>a${'&nbsp;'.repeat(80_000)}b</li></ul></td></tr></table>`, `<table><tr><th>h</th></tr><tr><td><ul><li>a${'x'.repeat(80_000)}b</li></ul></td></tr></table>`],
    ['import: line breaks in a deep list', imported, inList(100, `a${'<br>'.repeat(200)}b`), inList(100, `a${'<br>x'.repeat(20)}b`)],
    ['import: blank lines of code in a deep list', imported, inList(100, `<pre>a${'\n'.repeat(200)}b</pre>`), inList(100, `<pre>a${'\nx'.repeat(20)}b</pre>`)],
    ['import: many lines in a deep list', imported, inList(400, 'x<br>'.repeat(2_000)), inList(400, 'x <b></b>'.repeat(2_000))],
    ['import: line breaks', imported, `<p>a${'<br>'.repeat(30_000)}b</p>`, `<p>a${'<br>x'.repeat(30_000)}b</p>`],
  ])(
    '%s',
    async (_name, run, slow, cheap) => {
      const time = async (text: string) => {
        const start = performance.now();
        const measured = await run(text);
        return typeof measured === 'number' ? measured : performance.now() - start;
      };
      const control = await time(cheap);
      expect(await time(slow), `the control took ${control.toFixed(0)} ms`).toBeLessThan(limit(control));
    },
    120_000,
  );

  it('comments are looked up once for each tag, not one by one', async () => {
    const body = (comment: string) => `${fill(`${comment}\n`, 450_000)}\n${fill('#zz\n', 200_000)}`;
    const time = (text: string) => {
      const start = performance.now();
      expect(parsePageMeta(text).tags.length).toBe(50_000);
      return performance.now() - start;
    };
    const control = time(`%%%%\n${body('abcd')}`);
    expect(time(body('%%%%')), `the control took ${control.toFixed(0)} ms`).toBeLessThan(control * 2 + MAX_MS);
  }, 120_000);

  it('links that share one closing tag do not each keep the text up to it', () => {
    const body = inPre(`${fill('<a href=b>word\n', 25_000)}</a>`);
    const kept = parsePageMeta(body).links.reduce((sum, link) => sum + (link.displayText?.length ?? 0), 0);
    expect(kept).toBeLessThan(body.length);
  });
});

describe('one page does not hold up the server', () => {
  let teardownSchema: (() => Promise<void>) | undefined;
  let server: Awaited<ReturnType<typeof serverProcess>> | undefined;
  let space: string;
  let editor: Record<string, string>;
  let viewer: Record<string, string>;
  let token: string;

  beforeAll(async () => {
    teardownSchema = await setUpTestSchema();
    const stamp = `${process.pid}-${Date.now()}`;
    const person = async (name: string) => {
      const { id } = await authStore.createUser({ email: `${name}-${stamp}@example.com`, name, passwordHash: 'x', isAdmin: false });
      return { id, headers: { cookie: `${SESSION_COOKIE_NAME}=${(await authStore.createSession(id)).token}` } };
    };
    const [owner, reader] = [await person('owner'), await person('viewer')];
    editor = owner.headers;
    viewer = reader.headers;
    token = (await authStore.createApiToken(owner.id, 'writes', ['read', 'write'])).token;
    server = await serverProcess({ heapMb: 1024 });
    await server.ensure();
    // Any account may create a space, and may then write in it.
    space = (JSON.parse((await ok('POST', '/api/spaces', { name: `Page text ${stamp}` })).text) as { slug: string }).slug;
    await authStore.setMembership(space, reader.id, 'viewer');
  }, 120_000);

  beforeEach(() => server!.ensure(), 90_000);

  afterAll(async () => {
    await server?.close();
    await teardownSchema?.();
  }, 60_000);

  async function ok(method: string, url: string, body?: unknown, headers = editor) {
    const answer = await server!.request(method, url, headers, body, 60_000);
    expect(answer.status, `${method} ${url}: ${answer.text.slice(0, 300)}`).toBeLessThan(300);
    return answer;
  }

  async function page(title: string, markdown?: string): Promise<{ id: string; path: string }> {
    const created = JSON.parse((await ok('POST', '/api/pages', { space, parentPath: '', title, kind: 'doc' })).text) as { id: string; path: string };
    if (markdown !== undefined) await ok('PUT', `/api/pages/${created.id}`, { markdown });
    return created;
  }

  /** The longest wait of a health probe while `work` runs. */
  async function longestWait(work: () => Promise<unknown>): Promise<number> {
    let running = true;
    let longest = 0;
    const prober = (async () => {
      while (running) {
        const start = performance.now();
        await (await fetch(`${server!.baseUrl()}/healthz`)).text();
        longest = Math.max(longest, performance.now() - start);
        await new Promise((r) => setTimeout(r, 10));
      }
    })();
    try {
      await work();
    } finally {
      running = false;
      await prober;
    }
    return longest;
  }

  const save = async (markdown: string) => {
    const { id } = await page('Saved');
    return longestWait(() => ok('PUT', `/api/pages/${id}`, { markdown }));
  };
  const exportDocx = async (markdown: string) => {
    const { id } = await page('Exported', markdown);
    return longestWait(() => ok('GET', `/api/pages/${id}/export.docx`, undefined, viewer));
  };
  const renamePage = async (markdown: string) => {
    const target = await page(`Handbook ${Math.random().toString(36).slice(2)}`);
    await page('Source', `${target.path}\n\n${markdown}`);
    return longestWait(() => ok('POST', `/api/pages/${target.id}/slug`, { slug: `${target.path.replace(/\.md$/, '')}-new` }));
  };
  const renameTag = async (markdown: string) => {
    await page('Tagged', markdown);
    return longestWait(() => ok('POST', `/api/spaces/${space}/tags/rename`, { from: 'd', to: 'e' }));
  };
  const editPage = async (oldText: string) => {
    const { id } = await page('Edited', 'Text.\n');
    const call = { jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'edit_page', arguments: { id, edits: [{ op: 'replace', oldText, newText: 'b' }] } } };
    return longestWait(async () => {
      const answer = await ok('POST', '/mcp', call, { authorization: `Bearer ${token}`, accept: 'application/json, text/event-stream' });
      expect(answer.text).toContain('oldText was not found in the page');
    });
  };
  const badges = (badge: string) => badge.repeat(4_500) + 'x'.repeat(900_000);

  it.each<[string, (text: string) => Promise<number>, string, string]>([
    ['saving a heading with a run of blanks', save, `# a${' '.repeat(2_600)}b\n`, `# a${'x'.repeat(2_600)}b\n`],
    ['saving cell blocks that never close', save, inHtml(fill(':h1[', 120_000)), inHtml(fill(':h1[\n', 120_000))],
    ['saving badges that never close', save, inHtml(fill(':status[', 200_000)), inHtml(fill(':status[\n', 200_000))],
    ['saving badges with an open brace', save, badges(':status[a]{'), badges(':status[a]x')],
    ['saving a line of dollar signs', save, `\u2713 %%%%\n\n${fill('$1', 900_000)}`, `\u2713 %%%%\n\n${fill(`${'$1'.repeat(50)}\n`, 900_000)}`],
    ['saving HTML tags that never close', save, inPre(fill('<a\n', 200_000)), inPre(fill('<a>\n', 200_000))],
    ['saving HTML links that share a closing tag', save, inPre(`${fill('<a href=#>word\n', 200_000)}</a>`), inPre(fill('<a href=#>word</a>\n', 200_000))],
    ['saving a line of wikilinks', save, inHtml(fill('[[a]]', 50_000)), inHtml(fill('[[a]]\n', 50_000))],
    ['saving many comments and tags', save, `${fill('%%%%\n', 600_000)}\n${fill('#zz\n', 200_000)}`, `%%%%\n${fill('abcd\n', 600_000)}\n${fill('#zz\n', 200_000)}`],
    ['renaming a page that a page of open brackets mentions', renamePage, inHtml(fill('[', 120_000)), inHtml(fill(']', 120_000))],
    ['renaming a tag used many times', renameTag, fill('#d ', 180_000), `#d ${fill('#c ', 180_000)}`],
    ['editing with a text of combining marks', editPage, `a${fill('\u0301\u0316', 100_000)}`, `a${fill('\u0301\u0301', 100_000)}`],
    ['a viewer exporting a paragraph with a run of blanks', exportDocx, `a${' '.repeat(120_000)}b\n`, `a${'x'.repeat(120_000)}b\n`],
    ['a viewer exporting many formulas', exportDocx, fill('$a$ ', 60_000), fill('abc ', 60_000)],
    ['a viewer exporting badges with an open brace', exportDocx, badges(':status[a]{'), badges(':status[a]x')],
  ])(
    '%s',
    async (_name, run, slow, cheap) => {
      const control = await run(cheap);
      const wait = await run(slow);
      expect(wait, `nobody was served for ${wait.toFixed(0)} ms (control: ${control.toFixed(0)} ms)`).toBeLessThan(limit(control));
    },
    120_000,
  );
});
