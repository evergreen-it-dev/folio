import { describe, expect, it } from 'vitest';
import { markdownToHtml } from './export/print.js';
import { sliceEmbedFragment } from './embed.js';
import { parsePageMeta } from './indexV2/parse.js';
import { codeRanges, maskCode, parseChunks, parseMarkdownAst, parseMarkdownAstAsync } from './markdownAst.js';

describe('a text that is costly to parse', () => {
  it('is parsed once: whoever parses it again gets the same tree at once', async () => {
    const emphasis = '*a_ '.repeat(3_000);
    const brackets = '[[a]]'.repeat(8_000);
    for (const text of [`# Report\n\n${emphasis}\n`, brackets]) {
      const timed = async () => {
        const started = performance.now();
        const tree = await parseMarkdownAstAsync(text);
        return { tree, ms: performance.now() - started };
      };
      const first = await timed();
      const expected = JSON.stringify(first.tree);
      // Each caller gets a tree of its own.
      first.tree.children.length = 0;
      const second = await timed();
      expect(JSON.stringify(second.tree)).toBe(expected);
      expect(second.ms).toBeLessThan(first.ms / 3);
    }
  });

  it('keeps its place in a page that is parsed in pieces', async () => {
    const block = `  | A | B | C |\n  |---|---|---|\n${'  | cell | cell | cell |\n'.repeat(2_000)}`;
    const headingLines = async (before: string) => (await parseMarkdownAstAsync(`${before}${block}\n# End\n`)).children.flatMap((c) => (c.type === 'heading' ? [c.position!.start.line] : []));
    expect(await headingLines('')).toEqual([2_004]);
    expect(await headingLines('Text.\n\n')).toEqual([2_006]);
    expect(await headingLines(`${'Text.\n\n'.repeat(3_000)}`)).toEqual([8_004]);
  });

  it('fails again when it could not be parsed', async () => {
    const deep = '>'.repeat(9_000);
    await expect(parseMarkdownAstAsync(deep)).rejects.toThrow(RangeError);
    const started = performance.now();
    await expect(parseMarkdownAstAsync(deep)).rejects.toThrow(RangeError);
    expect(performance.now() - started).toBeLessThan(50);
    expect(() => parseMarkdownAst('Text.')).not.toThrow();
  });
});

describe('a body without a safe cut', () => {
  it.each([
    ['a table', ' | one | two |\n'],
    ['a list', ' - [one](two.md) three\n'],
    ['deeper items of one list item', '    - one two\n'],
  ])('is cut all the same: %s that is indented', (_name, line) => {
    const body = `- first\n${line.repeat(12_000)}`;
    const chunks = parseChunks(body);
    expect(Math.max(...chunks.map(([start, end]) => end - start))).toBeLessThan(70_000);
    expect(chunks.map(([start, end]) => body.slice(start, end)).join('')).toBe(body);
  });

  it.each([
    'text <!--',
    '<!-->',
    '<!--->',
    '<pre>\n</style>',
    '<PRE>\n</Script>',
    '> ```',
    '``` a`b',
    '1. ```',
    '- <!--',
    '- <pre>',
    '- a\n  ```',
    '- > ```',
  ])('is cut below %j', (first) => {
    for (const line of ['*a_ *a_ *a_ *a_ *a_ *a_ *a_ *a_\n', '- one two\n', ' - one two\n']) {
      const chunks = parseChunks(`${first}\n${line.repeat(Math.ceil(45_000 / line.length))}`);
      expect(chunks.length).toBeGreaterThan(1);
      expect(Math.max(...chunks.map(([start, end]) => end - start))).toBeLessThan(33_000);
    }
  }, 30_000);

  it('is not cut inside a code fence, raw HTML or a comment', async () => {
    for (const [open, close] of [['```', '```'], ['<!--', '-->'], ['<pre>', '</pre>'], ['- ```', '  ```'], ['- a\n\n  <!--', '  -->']]) {
      const indent = open.startsWith('-') ? '  ' : '';
      const body = `# Log\n\n${open}\n${`${indent}# install\n\n`.repeat(8_000)}${close}\n\n# End\n`;
      const headings = (await parseMarkdownAstAsync(body)).children.filter((c) => c.type === 'heading');
      expect(headings.map((c) => c.position!.start.line), open).toEqual([1, body.split('\n').length - 1]);
    }
  });
});

describe('a block in a quote or a list that is longer than a chunk', () => {
  const inner = '# install\n[old](guide.md) #tag\n';
  /** `lines` behind `first`, then `rest`. */
  const wrap = (lines: string, first: string, rest = first) => lines.trimEnd().split('\n').map((line, i) => `${i ? rest : first}${line}`).join('\n');

  it.each([
    ['a fence in a quote', '> ', '> ', '```', '```'],
    ['a fence in a callout', '> [!note]\n> ', '> ', '```sh', '```'],
    ['a comment in a quote', '> ', '> ', '<!--', '-->'],
    ['raw HTML in a quote', '>', '>', '<pre>', '</pre>'],
    ['a fence in a quote in a quote', '> > ', '> > ', '~~~', '~~~'],
    ['a fence in a list in a quote', '> - ', '>   ', '```', '```'],
    ['a fence in a quote in a list', '- > ', '  > ', '```', '```'],
    ['a fence in a list', '1. ', '   ', '```', '```'],
  ])('keeps its text out of the index: %s', async (_name, first, rest, open, close) => {
    // Five blanks before the marks: they do not close a fence.
    const block = wrap(`${open}\n${inner.repeat(700)}     \`\`\`\n${inner.repeat(700)}${close}\n[after](guide.md)\n`, first, rest);
    for (const eol of ['\n', '\r\n']) {
      const body = `# Top\n\n${block}\n\n# End\n`.replaceAll('\n', eol);
      expect(parseChunks(body).length).toBeGreaterThan(1);
      const meta = parsePageMeta(body);
      expect(meta.headings.map((h) => h.text)).toEqual(['Top', 'End']);
      expect(meta.links.map((l) => l.displayText)).toEqual(['after']);
      expect(meta.tags).toEqual([]);
      if (/^[`~]/.test(open)) expect(maskCode(body).match(/\[.*?\]\(guide\.md\)/g)).toEqual(['[after](guide.md)']);
      await expect(sliceEmbedFragment(body, 'install')).rejects.toThrow('fragment not found');
    }
  });

  it.each(['> - ```', '- > ```', '> > ```', '> 1. <!--', '> - <pre>', '> <?>', '> <!-->', '> <!a>'])('is over where its list or quote is: %j right before a cut', (first) => {
    const line = '> word word words\n';
    const before = line.repeat(888);
    const body = `${before}> ${'x'.repeat(15_998 - before.length - 3)}\n${first}\n${line.repeat(3_000)}`;
    expect(Math.max(...parseChunks(body).map(([start, end]) => end - start))).toBeLessThan(17_000);
  });

  it('is over with the quote, not open in the next one', async () => {
    const body = `${'> text\n'.repeat(1_200)}> ~~~\n\n> <!--\n> ~~~\n> # comment\n> -->\n\n${'Text.\n\n'.repeat(4_000)}`;
    expect(parsePageMeta(body).headings).toEqual([]);
    expect(codeRanges(await parseMarkdownAstAsync(body))).toEqual(codeRanges(parseMarkdownAst(body)));
  });
});

describe('a parse that cuts at headings only', () => {
  it('gives the tree of the whole body', async () => {
    const part = (n: number) =>
      [`# Part ${n}`, `See [a][r${n}], [^n${n}] and ++this++ at www.example.com.`, '- one\n\n  ```\n  # code\n  ```\n- two', '```\n\n# code\n\n```', '<details>', `## Table ${n}`, `| a | b |\n|---|---|\n${'| 1 | 2 |\n'.repeat(n === 40 ? 3_000 : 3)}`, '</details>', '> quote\nlazy', '<!--\n\n# comment\n\n-->', 'Title\n===', `[r${n}]: https://example.com/${n}\n[^n${n}]: note ${n}\n\n    more`].join('\n\n');
    const body = Array.from({ length: 200 }, (_, n) => part(n)).join('\n\n');
    expect(parseChunks(body, true).length).toBeGreaterThan(5);
    expect(await parseMarkdownAstAsync(body, undefined, true)).toEqual(parseMarkdownAst(body));
  });

  it.each([
    ['a fence behind a list marker', '1. ```\n   npm ci\n   ```\n'],
    ['a fence in a list that its text ends', '- step\n\n  ```\nnot indented\n  ```\n```\n'],
    ['raw HTML with a fence in it', '<div>\n```\n</div>\n'],
  ])('leaves a code block after %s as it is', async (_name, first) => {
    const body = `${first}\n${'Some text.\n\n```\nnpm ci\n\n# install\n```\n\n'.repeat(1_000)}# End\n`;
    expect(await parseMarkdownAstAsync(body, undefined, true)).toEqual(parseMarkdownAst(body));
    expect((await markdownToHtml(body)).match(/<h1>.*?<\/h1>/g)).toEqual(['<h1>End</h1>']);
  });
});
