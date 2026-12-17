/**
 * The nodes the editor's Lezer parser has for constructs `@lezer/markdown` does not know: `Wikilink` and `WikiEmbed`
 * (wikilink-syntax.ts), `Mention` (mention-syntax.ts) and `PagetreeDirective` (pagetree-syntax.ts). What is pinned here is
 * which nodes a text gets and the exact range of each; that the tree agrees with the scanners the editor still uses is
 * tests/inlineTree.test.ts.
 */
import { markdown, markdownLanguage } from '@codemirror/lang-markdown';
import { describe, expect, it } from 'vitest';
import { FOLIO_MARKDOWN_EXTENSIONS } from './markdown-setup';
import { FolioMention } from './mention-syntax';
import { FolioPagetree } from './pagetree-syntax';
import { FolioWikilink } from './wikilink-syntax';

const language = markdown({ base: markdownLanguage, extensions: FOLIO_MARKDOWN_EXTENSIONS }).language;
const OWN = new Set(['Wikilink', 'WikiEmbed', 'Mention', 'PagetreeDirective']);

/** `Name"text"` for each of the new nodes, in document order. */
function nodes(src: string): string[] {
  const out: string[] = [];
  language.parser.parse(src).iterate({
    enter: (n) => {
      if (OWN.has(n.name)) out.push(`${n.name}${JSON.stringify(src.slice(n.from, n.to))}`);
    },
  });
  return out;
}

const W = (text: string) => `Wikilink${JSON.stringify(text)}`;
const E = (text: string) => `WikiEmbed${JSON.stringify(text)}`;
const M = (text: string) => `Mention${JSON.stringify(text)}`;
const P = (text: string) => `PagetreeDirective${JSON.stringify(text)}`;

const CASES: [string, string[]][] = [
  // wikilinks and embeds
  ['[[Page]]', [W('[[Page]]')]],
  ['[[Page|alias]]', [W('[[Page|alias]]')]],
  ['[[Page#Heading]]', [W('[[Page#Heading]]')]],
  ['[[Page#^block]]', [W('[[Page#^block]]')]],
  ['![[img.png]]', [E('![[img.png]]')]],
  ['![[img.png|300]]', [E('![[img.png|300]]')]],
  ['![[Note#Heading]]', [E('![[Note#Heading]]')]],
  ['a [[b]] c [[d]]', [W('[[b]]'), W('[[d]]')]],
  ['[[a]][[b]]', [W('[[a]]'), W('[[b]]')]],
  ['[[a]] ![[b.png]]', [W('[[a]]'), E('![[b.png]]')]],
  ['[[a**b**c]]', [W('[[a**b**c]]')]],
  ['[[a_b_c]] and _x [[y]] z_', [W('[[a_b_c]]'), W('[[y]]')]],
  ['[[https://x.com]]', [W('[[https://x.com]]')]],
  ['[a [[b]] c](u)', [W('[[b]]')]],
  ['> [[a]]', [W('[[a]]')]],
  ['- [[a]] item', [W('[[a]]')]],
  ['| [[a\\|b]] |', [W('[[a\\|b]]')]],
  // not wikilinks
  ['[[]]', []],
  ['[[a', []],
  ['[[a]', []],
  ['[[a\nb]]', []],
  ['[[Page]](https://x.com)', []],
  ['[a][b]', []],
  // escapes
  ['\\[[x]]', []],
  ['\\\\[[x]]', [W('[[x]]')],],
  ['\\![[x]]', [W('[[x]]')]],
  // code
  ['`[[a]]`', []],
  ['```\n[[a]]\n```', []],
  ['    [[a]]', []],
  ['[[a`b`]]', []],
  ['[[a|`b`]]', [W('[[a|`b`]]')]],
  // mentions
  ['@ann', [M('@ann')]],
  ['hi @ann and @bob', [M('@ann'), M('@bob')]],
  ['(@ann)', [M('@ann')]],
  ['@ann.', [M('@ann')]],
  ['@ann,', [M('@ann')]],
  ['**@ann**', [M('@ann')]],
  // inside a wikilink the text belongs to the link: no Mention (computeMentionSpecs, which scans text, still draws one there)
  ['[[a @ann]]', [W('[[a @ann]]')]],
  ['[[a|@ann]]', [W('[[a|@ann]]')]],
  ['%%@ann%%', [M('@ann')]],
  ['[@ann](https://x.com)', [M('@ann')]],
  ['> @ann', [M('@ann')]],
  ['@ann\n@bob', [M('@ann'), M('@bob')]],
  ['me@host.com', []],
  ['team.lead@folio.dev', []],
  ['a.@ann', []],
  ['@a', []],
  ['@', []],
  ['@' + 'a'.repeat(33), []],
  ['@unknown', [M('@unknown')]],
  ['`@ann`', []],
  ['[x](https://e.com/@ann)', []],
  ['https://e.com/@ann', []],
  // ::pagetree
  ['::pagetree', [P('::pagetree')]],
  ['::pagetree{}', [P('::pagetree{}')]],
  ['::pagetree{depth=3}', [P('::pagetree{depth=3}')]],
  ['::pagetree{depth=3}  ', [P('::pagetree{depth=3}')]],
  ['text\n\n::pagetree\n\nmore', [P('::pagetree')]],
  ['> [!NOTE]\n>\n> ::pagetree', [P('::pagetree')]],
  ['> quote\n>\n> ::pagetree{depth=1}', [P('::pagetree{depth=1}')]],
  ['  ::pagetree', []],
  ['> [!NOTE]\n>\n>   ::pagetree', []],
  ['- ::pagetree', []],
  ['text\n::pagetree', []],
  ['::pagetree\ntext', []],
  ['::pagetree text', []],
  ['::pagetreex', []],
  ['`::pagetree`', []],
  ['```\n::pagetree\n```', []],
  [':::pagetree', []],
];

describe('the new Lezer nodes', () => {
  it.each(CASES)('%j', (src, expected) => {
    expect(nodes(src)).toEqual(expected);
  });

  it('has the ranges of the construct itself: `!` and brackets in, surrounding text out', () => {
    const src = 'see ![[a.png|2]], [[b]] and @ann.';
    const found: [string, number, number][] = [];
    language.parser.parse(src).iterate({
      enter: (n) => {
        if (OWN.has(n.name)) found.push([n.name, n.from, n.to]);
      },
    });
    expect(found).toEqual([
      ['WikiEmbed', 4, 16],
      ['Wikilink', 18, 23],
      ['Mention', 28, 32],
    ]);
  });

  it('keeps wikilinks, embeds and mentions leaves: no Link, Emphasis, URL or code node inside them', () => {
    for (const [src] of CASES) {
      const tree = language.parser.parse(src);
      tree.iterate({
        enter: (n) => {
          if (n.name !== 'Wikilink' && n.name !== 'WikiEmbed' && n.name !== 'Mention') return;
          expect(n.node.firstChild, `${n.name} in ${JSON.stringify(src)}`).toBeNull();
        },
      });
    }
  });

  it('leaves no Link node over `[[Page]]` and no Image over `![[a.png]]`', () => {
    for (const src of ['[[Page]]', '![[a.png]]', '[[Page|alias]]']) {
      const names: string[] = [];
      language.parser.parse(src).iterate({ enter: (n) => void names.push(n.name) });
      expect(names, src).not.toContain('Link');
      expect(names, src).not.toContain('Image');
    }
  });

  it('lets a paragraph that holds the directive stay a Paragraph (the widget walk starts there)', () => {
    const src = '::pagetree{depth=2}';
    const tree = language.parser.parse(src);
    const paragraph = tree.topNode.firstChild!;
    expect(paragraph.name).toBe('Paragraph');
    expect(paragraph.firstChild?.name).toBe('PagetreeDirective');
  });

  it('keeps what the paragraph held inside the directive node', () => {
    const names: string[] = [];
    language.parser.parse('::pagetree{depth=2 *a*}').iterate({ enter: (n) => void names.push(n.name) });
    expect(names).toContain('Emphasis');
  });
});

describe('the new parsers stay cheap on hostile text', () => {
  // The same parser without the three new extensions: what a keystroke cost before.
  const NEW = new Set<unknown>([FolioWikilink, FolioMention, FolioPagetree]);
  const base = markdown({ base: markdownLanguage, extensions: FOLIO_MARKDOWN_EXTENSIONS.filter((e) => !NEW.has(e)) }).language;

  /** Best of a few runs, in milliseconds: one slow run under load must not decide. */
  function best(parse: (src: string) => unknown, src: string): number {
    let min = Infinity;
    for (let i = 0; i < 3; i++) {
      const t0 = performance.now();
      parse(src);
      min = Math.min(min, performance.now() - t0);
    }
    return min;
  }

  it.each([
    ['20000 at signs', '@'.repeat(20000)],
    ['5000 x "a@b,"', 'a@b,'.repeat(5000)],
    ['20000 open brackets', '['.repeat(20000)],
    ['5000 x "[[`a"', '[[`a'.repeat(5000)],
  ])('parses %s', (_name, src) => {
    const without = best((s) => base.parser.parse(s), src);
    const withNodes = best((s) => language.parser.parse(s), src);
    expect(withNodes, `${withNodes.toFixed(1)} ms with, ${without.toFixed(1)} ms without`).toBeLessThan(100);
    expect(withNodes, `${withNodes.toFixed(1)} ms with, ${without.toFixed(1)} ms without`).toBeLessThan(20 * Math.max(without, 2));
  });
});

describe('wikilinks and code over a line break', () => {
  it('lets a code span that runs over the line break swallow the first ]]', () => {
    expect(nodes('[[a|`x]]\ny`')).toEqual([]);
  });
});

describe('::pagetree over a line break', () => {
  it('is not a directive: the line break sits inside the braces', () => {
    expect(nodes('::pagetree{depth=2\n}')).toEqual([]);
  });
});

describe('raw HTML in a wikilink', () => {
  const legacy = markdown({ base: markdownLanguage, extensions: FOLIO_MARKDOWN_EXTENSIONS.filter((e) => !new Set<unknown>([FolioWikilink, FolioMention, FolioPagetree]).has(e)) }).language;
  /** Every node with its range, in document order. */
  const shape = (lang: typeof language, src: string) => {
    const out: string[] = [];
    lang.parser.parse(src).iterate({ enter: (n) => void out.push(`${n.name}:${n.from}-${n.to}`) });
    return out;
  };

  it.each(['[[a <b> c]]', '[[a <ins>]] b </ins>', '[[a#<b>]]', '[[<!-- x -->a]]', '![[a </b>.png]]'])('%j: an HTML tag in the path or fragment is no wikilink, the tree is the old one', (src) => {
    expect(nodes(src)).toEqual([]);
    expect(shape(language, src)).toEqual(shape(legacy, src));
  });

  it('pairs the tags around a wikilink-shaped text, as before', () => {
    const names: string[] = [];
    language.parser.parse('[[a <ins>]] b </ins>').iterate({ enter: (n) => void names.push(n.name) });
    expect(names.filter((n) => n === 'HTMLTag')).toHaveLength(2);
  });

  it('keeps HTML in the alias: it is still a wikilink', () => {
    expect(nodes('[[a|<b>x</b>]]')).toEqual([W('[[a|<b>x</b>]]')]);
  });

  it('does not take a lone `<` for a tag', () => {
    expect(nodes('[[a < b]]')).toEqual([W('[[a < b]]')]);
  });
});
