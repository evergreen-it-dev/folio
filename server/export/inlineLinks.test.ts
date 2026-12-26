/**
 * The linear scanner must find what the pattern it replaced found, and its time must not grow with the square of the
 * line: a line can be a table cell a guest stored through a public form.
 */
import { describe, expect, it } from 'vitest';
import { replaceInlineLinks, type InlineLinkReplacer } from './inlineLinks.js';
import { rewriteLinks, type RewriteCtx } from './markdown.js';

const PATTERN = /(!?)\[((?:[^\][\\]|\\.|\[[^\]]*\])*)\]\(\s*(<[^>]*>|[^()\s]*(?:\([^()]*\)[^()\s]*)*)((?:\s+(?:"[^"]*"|'[^']*'|\([^)]*\)))?)\s*\)/g;

const mark: InlineLinkReplacer = (whole, bang, text, href, title) => `{${[whole, bang, text, href, title].join('|')}}`;
const same = (line: string): void => expect([line, replaceInlineLinks(line, mark)]).toEqual([line, line.replace(PATTERN, mark)]);

/** A small deterministic generator, so that a failure can be run again. */
function random(seed: number): (below: number) => number {
  let state = seed;
  return (below) => {
    state = (state * 48271) % 2147483647;
    return state % below;
  };
}

describe('replaceInlineLinks', () => {
  it.each([
    'see [a](b.md) and ![c](d.png "t") here',
    '[a [b] c](d(e)f.md \'t\') [x](<with space.md> (t))',
    '[a](  "only a title") [b]( ) [c](<no end) [d](x "t" y) [e\\]](f) \\[g](h)',
    '[[[[x](y)]]] [![img](a.png)](b.md) !![z](w)',
  ])('finds what the pattern found: %s', (line) => same(line));

  it('finds what the pattern found in every short line over the characters that matter', () => {
    const alphabet = ['[', ']', '(', ')', '!', 'a', ' '];
    const walk = (line: string, left: number): void => {
      if (line.includes('](')) expect(replaceInlineLinks(line, mark)).toBe(line.replace(PATTERN, mark));
      if (left > 0) for (const c of alphabet) walk(line + c, left - 1);
    };
    walk('', 7);
  }, 120_000);

  it('finds what the pattern found in random lines', () => {
    const pieces = ['[', ']', '](', '(', ')', '!', '\\', '<', '>', '"', "'", ' ', ' ', '\r', '\t', '\u00a0', '\u2028', 'a', 'b'];
    const next = random(20261226);
    for (let i = 0; i < 100_000; i++) {
      const line = Array.from({ length: next(24) }, () => pieces[next(pieces.length)]).join('');
      same(line);
    }
  }, 120_000);

  it.each(['[', '![[', '[[', '![', '[a[', '[^', '[](<', '[](a (', '[](a "', '[](', '[](a)'])('takes linear time on a long run of %j', (unit) => {
    for (const end of ['', ' x', ')', '>)']) {
      const line = unit.repeat(Math.ceil(100_000 / unit.length)) + end;
      const start = performance.now();
      replaceInlineLinks(line, (whole) => whole);
      expect(performance.now() - start).toBeLessThan(500);
    }
    const spaces = `[](${' '.repeat(100_000)}x`;
    const start = performance.now();
    replaceInlineLinks(spaces, (whole) => whole);
    expect(performance.now() - start).toBeLessThan(500);
  });
});

describe('rewriteLinks', () => {
  // The way a Markdown export reads a table row: the cell a guest stored is part of one long line.
  it('reads a stored cell full of brackets in linear time', () => {
    const line = `| ${'['.repeat(49_000)}](x |`;
    const ctx = { idByPath: new Map(), included: new Map(), dirPath: '', space: 's', baseUrl: 'http://x' } as unknown as RewriteCtx;
    const start = performance.now();
    expect(rewriteLinks(line, ctx)).toBe(line);
    expect(performance.now() - start).toBeLessThan(500);
  });
});
