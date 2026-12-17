/**
 * Pins what rewriteLinks does with wikilinks and image embeds, input by input,
 * so that swapping the hand-written regexes for the shared OFM scanner shows
 * every behaviour change. Pure: no database.
 */
import { describe, expect, it } from 'vitest';
import { rewriteLinks } from './markdown.js';
import { buildPagePathIndex } from '../wikilinks.js';

const pages = ['guides/Page.md', 'guides/Emoji 🚀.md'];
const idByPath = new Map<string, string>([
  ['guides/Page.md', 'p1'],
  ['guides/Emoji 🚀.md', 'p2'],
]);
const base = {
  baseUrl: 'https://folio.example.com',
  space: 'eng',
  dirPath: 'guides',
  idByPath,
  included: new Map(),
  ownAnchors: new Map<string, string>(),
  pagePaths: buildPagePathIndex(pages),
  pageUrl: (id: string, frag: string) => `https://folio.example.com/p/${id}${frag}`,
};
const wiki = { ...base, wikilinks: true };

describe('rewriteLinks: wikilinks (wikilinks on)', () => {
  const cases: Array<[string, string, string]> = [
    ['plain', '[[Page]]', "[Page](https://folio.example.com/p/p1)"],
    ['alias', '[[Page|alias]]', "[alias](https://folio.example.com/p/p1)"],
    ['heading', '[[Page#H]]', "[Page > H](https://folio.example.com/p/p1)"],
    ['heading and alias', '[[Page#H|alias]]', "[alias](https://folio.example.com/p/p1)"],
    ['embed stays', '![[Page]]', "![[Page]]"],
    ['image embed stays (not a markdown image here)', '![[file.png]]', "![file.png](https://folio.example.com/files/eng/guides/file.png)"],
    ['two on a line', 'a [[Page]] b [[Page|x]] c', "a [Page](https://folio.example.com/p/p1) b [x](https://folio.example.com/p/p1) c"],
    ['in inline code', 'a `[[Page]]` b', "a `[[Page]]` b"],
    ['after a closed code span', '`x` [[Page]]', "`x` [Page](https://folio.example.com/p/p1)"],
    ['inside an unclosed backtick', '` [[Page]]', "` [[Page]]"],
    ['in a fence', '```\n[[Page]]\n```\n[[Page]]', "```\n[[Page]]\n```\n[Page](https://folio.example.com/p/p1)"],
    // Fixed divergence (shared scanner): an escaped \\[[x]] is not a link.
    ['escaped', '\\[[Page]]', '\\[[Page]]'],
    // Fixed divergence (shared scanner): an escaped bang no longer protects the link behind it; the scanner reads it as a wikilink.
    ['escaped bang', '\\![[Page]]', "\\![Page](https://folio.example.com/p/p1)"],
    // Fixed divergence (shared scanner): a link inside a %%comment%% is left as written.
    ['in a comment', '%%[[Page]]%%', '%%[[Page]]%%'],
    ['comment around, link after', '%%x%% [[Page]]', "%%x%% [Page](https://folio.example.com/p/p1)"],
    // Fixed divergence (shared scanner): a link inside a $formula$ is left as written.
    ['in a formula', '$a [[Page]] b$', '$a [[Page]] b$'],
    ['unclosed', '[[Page', "[[Page"],
    ['empty', '[[]]', "[[]]"],
    ['bracket inside', '[[Pa]ge]]', "[[Pa]ge]]"],
    ['pipe in alias', '[[Page|a|b]]', "[a|b](https://folio.example.com/p/p1)"],
    ['emoji', '[[Emoji 🚀]] [[Page|🚀]]', "[Emoji 🚀](https://folio.example.com/p/p2) [🚀](https://folio.example.com/p/p1)"],
    ['this page', '[[#Heading]] [[#Heading|here]]', "Heading here"],
    ['unknown page', '[[Nope]] [[Nope|nah]]', "Nope nah"],
    ['followed by a url part', '[[Page]](x)', "[[Page]](https://folio.example.com/files/eng/guides/x)"],
    ['multiline', 'a [[Page]]\nb [[Page|two]]\n\n[[Nope#X]]', "a [Page](https://folio.example.com/p/p1)\nb [two](https://folio.example.com/p/p1)\n\nNope > X"],
    ['alias with code', '[[Page|`code`]]', "[`code`](https://folio.example.com/p/p1)"],
    // Fixed divergence (shared scanner): a backtick in the path opens a code span (an unpaired one runs to the end of the line), so this is no link.
    ['code in the path', '[[Pa`ge]]', '[[Pa`ge]]'],
    ['code spans a link', '`a [[Page]] b` [[Page]]', "`a [[Page]] b` [Page](https://folio.example.com/p/p1)"],
  ];
  for (const [name, input, expected] of cases) {
    it(name, () => {
      expect(rewriteLinks(input, wiki)).toBe(expected);
    });
  }
});

describe('rewriteLinks: image embeds (wikilinks off)', () => {
  const cases: Array<[string, string, string]> = [
    ['plain', '![[file.png]]', "![file.png](https://folio.example.com/files/eng/guides/file.png)"],
    ['size', '![[file.png|300]]', "![file.png|300](https://folio.example.com/files/eng/guides/file.png)"],
    ['alt and size', '![[file.png|cat|300x200]]', "![cat|300x200](https://folio.example.com/files/eng/guides/file.png)"],
    ['heading part', '![[file.png#H]]', "![file.png](https://folio.example.com/files/eng/guides/file.png)"],
    ['plain link to image untouched', '[[file.png]]', "[[file.png]]"],
    ['note embed untouched', '![[Page]]', "![[Page]]"],
    ['two on a line', '![[a.png]] and ![[b.jpg|10]]', "![a.png](https://folio.example.com/files/eng/guides/a.png) and ![b.jpg|10](https://folio.example.com/files/eng/guides/b.jpg)"],
    ['in inline code', 'x `![[a.png]]` y', "x `![[a.png]]` y"],
    ['after closed code', '`x` ![[a.png]]', "`x` ![a.png](https://folio.example.com/files/eng/guides/a.png)"],
    ['inside unclosed backtick', '` ![[a.png]]', "` ![[a.png]]"],
    ['in a fence', '```\n![[a.png]]\n```\n![[a.png]]', "```\n![[a.png]]\n```\n![a.png](https://folio.example.com/files/eng/guides/a.png)"],
    ['escaped bracket', '!\\[[a.png]]', "!\\[[a.png]]"],
    // Fixed divergence (shared scanner): an escaped bang makes it a plain wikilink, not an embed.
    ['escaped bang', '\\![[a.png]]', '\\![[a.png]]'],
    // Fixed divergence (shared scanner): an embed inside a %%comment%% is left as written.
    ['in a comment', '%%![[a.png]]%%', '%%![[a.png]]%%'],
    // Fixed divergence (shared scanner): an embed inside a $formula$ is left as written.
    ['in a formula', '$![[a.png]]$', '$![[a.png]]$'],
    ['unclosed', '![[a.png', "![[a.png"],
    ['empty', '![[]]', "![[]]"],
    ['bracket inside', '![[a].png]]', "![[a].png]]"],
    ['pipe in alias', '![[a.png|x|y]]', "![x  y](https://folio.example.com/files/eng/guides/a.png)"],
    ['emoji in the file name', '![[photo 🚀.png|cat]]', "![cat](<https://folio.example.com/files/eng/guides/photo 🚀.png>)"],
    ['followed by url part', '![[a.png]](x)', "![[a.png]](https://folio.example.com/files/eng/guides/x)"],
    ['multiline', '![[a.png]]\n\ntext ![[b.png|5]]', "![a.png](https://folio.example.com/files/eng/guides/a.png)\n\ntext ![b.png|5](https://folio.example.com/files/eng/guides/b.png)"],
    ['code spans embed', '`a ![[a.png]] b` ![[b.png]]', "`a ![[a.png]] b` ![b.png](https://folio.example.com/files/eng/guides/b.png)"],
  ];
  for (const [name, input, expected] of cases) {
    it(name, () => {
      expect(rewriteLinks(input, base)).toBe(expected);
    });
  }
});
