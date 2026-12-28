import { describe, expect, it } from 'vitest';
import { buildTurndownService, convertPageHtml } from './confluenceImport.js';
import { parseMarkdownAst } from './markdownAst.js';

describe('confluence import: bold/italic stay flush', () => {
  it('moves spaces and line breaks at the edge outside the markers', () => {
    const td = buildTurndownService();
    expect(td.turndown('<p><strong>Review </strong>x</p>')).toBe('**Review** x');
    expect(td.turndown('<p><em>it </em>x</p>')).toBe('_it_ x');
    expect(td.turndown('<p><strong>Text<br></strong>after</p>')).toMatch(/^\*\*Text\*\*\s+after$/);
  });
});

const convert = (html: string) => convertPageHtml(buildTurndownService(), html, { resolveLink: () => undefined, resolveImage: () => undefined });

describe('confluence import: lists', () => {
  it('are indented below their number or bullet, and a blank line keeps one space', () => {
    expect(convert('<ol start="9"><li>a<ul><li>b<br>c</li></ul></li><li><p>d</p><p>e</p></li></ol>')).toBe('9.  a\n    -   b  \n        c\n10.  d\n \n     e');
    expect(convert('<ul><li>a<ul><li>b<br></li></ul>c</li></ul>')).toBe('-   a\n    -   b  \n        c');
    expect(convert('<ul><li><pre><code>a\n\n\n  \n  b</code></pre></li></ul>')).toBe('-   ```\n    a\n \n \n  \n      b\n    ```');
  });

  it.each([
    '<ol><li><pre><code>if a:\n\n&nbsp;\n    b()</code></pre></li><li>next</li></ol>',
    '<ul><li><p>a</p><p><br>&nbsp;</p><p>b</p></li><li>c</li></ul>',
  ])('stay one list with a line that holds only a non-breaking space: %s', (html) => {
    const { children } = parseMarkdownAst(convert(html));
    expect(children.map((node) => [node.type, 'children' in node ? node.children.length : 0])).toEqual([['list', 2]]);
  });

  it('start an item at its first line with text', () => {
    expect(convert('<ol><li><p><br>&nbsp;</p><p>a</p></li><li><br><h3>b</h3></li><li>&nbsp;<br></li></ol>')).toBe('1.  a\n    \n2.  ### b\n    \n3.');
  });

  it('are numbered from 1 when `start` is not a number a list can have', () => {
    expect(convert('<ol start="-1.2345678901234567e-300"><li>a</li><li>b</li></ol>')).toBe('1.  a\n2.  b');
    expect(convert('<ol start="7"><li>a</li><li>b</li></ol>')).toBe('7.  a\n8.  b');
  });

  it('past the 25th level keep their text and are not indented further', () => {
    const lines = convert(`${'<ul><li>x'.repeat(40)}${'</li></ul>'.repeat(40)}`).split('\n');
    expect(lines.map((line) => line.indexOf('-'))).toEqual(Array.from({ length: 40 }, (_, i) => Math.min(i, 25) * 4));
  });
});

describe('confluence import: long runs of blanks', () => {
  const nbsp = (n: number) => '\u00a0'.repeat(n);

  it('are cut to 200, also when they go on across elements; shorter ones stay', () => {
    expect(convert(`<p>a${nbsp(200)}b</p>`)).toBe(`a${nbsp(200)}b`);
    expect(convert(`<p>a${nbsp(500)}b${nbsp(150)}c${nbsp(150)}d</p>`)).toBe(`a${nbsp(200)}b${nbsp(150)}c${nbsp(150)}d`);
    expect(convert(`<p>a<i>${nbsp(150)}</i><i>${nbsp(150)}</i>b</p>`)).toBe(`a${nbsp(200)}b`);
  });

  it('are cut in attributes, which keep the rest of their text', () => {
    expect(convert(`<p><img src="x" alt=" A  b ${nbsp(500)}c [d]"></p>`)).toBe(`A  b ${nbsp(199)}c d`);
    expect(convert(`<p><iframe src="https://example.com/v" title="A ${nbsp(500)}b"></iframe></p>`)).toBe(`[A ${nbsp(199)}b](https://example.com/v)`);
    expect(convert('<p>a <img class="emoticon" data-emoji-id="1f468-200d-1f4bb"> b</p>')).toBe('a \u{1f468}\u200d\u{1f4bb} b');
  });

  it('do not reach into code or past an image', () => {
    expect(convert(`<div>${nbsp(500)}<pre><code>    code</code></pre></div>`)).toContain('\n    code\n');
    const ctx = { resolveLink: () => undefined, resolveImage: () => 'i.png' };
    expect(convertPageHtml(buildTurndownService(), `<p>${nbsp(500)}<img src="x"> b</p>`, ctx)).toBe('![](i.png) b');
    expect(convert(`<p>a${nbsp(500)}<iframe src="https://example.com/v">x</iframe> b</p>`)).toContain('[https://example.com/v](https://example.com/v)');
  });

  it('go on past what leaves nothing behind, up to 1,000 of them', () => {
    const longest = (html: string) => Math.max(...convert(`<p>a</p>${html}<p>b</p>`).match(/\s+/g)!.map((blanks) => blanks.length));
    const elements = [
      '<img src="x">', `<img src="x" alt="${nbsp(199)}">`, `<img src="x" alt="[${nbsp(199)}]">`, `<img class="emoticon" alt="${nbsp(199)}">`, '<img class="emoticon" data-emoji-id="00a0-2003">', '<pre></pre>', '<pre><style>x</style ></pre>', '<style>x</style >', '<script>x</script >', '<iframe>x</iframe>', '<svg><style>x</style></svg>',
      // Their text goes with one of the passes before.
      '<button class="expand-control">x<span class="expand-control-text"></span></button>',
      '<ac:structured-macro ac:name="status"><ac:parameter ac:name="other">x</ac:parameter></ac:structured-macro>',
    ];
    for (const element of elements) expect(longest(`${element}${nbsp(199)}`.repeat(10)), element).toBeLessThan(1_100);
  });
});
