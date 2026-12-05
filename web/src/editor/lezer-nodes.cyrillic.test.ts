/**
 * The Cyrillic cases of lezer-nodes.test.ts: a wikilink with a non-ASCII page name and alias
 * is one Wikilink node, and a Cyrillic letter in front of `@` keeps it from being a Mention.
 */
import { markdown, markdownLanguage } from '@codemirror/lang-markdown';
import { describe, expect, it } from 'vitest';
import { FOLIO_MARKDOWN_EXTENSIONS } from './markdown-setup';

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

const CASES: [string, string[]][] = [
  ['[[Сторінка|псевдонім]]', [W('[[Сторінка|псевдонім]]')]],
  ['привіт@ann', []],
];

describe('the new Lezer nodes: Cyrillic text', () => {
  it.each(CASES)('%j', (src, expected) => {
    expect(nodes(src)).toEqual(expected);
  });
});
