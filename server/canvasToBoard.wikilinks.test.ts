/**
 * Pins what flattenCardMarkdown does with wikilinks and embeds, input by input, so that
 * swapping its hand-written regexes for the shared OFM scanner shows every change.
 * Pure: no database.
 */
import fs from 'node:fs';
import { describe, expect, it } from 'vitest';
import { flattenCardMarkdown } from './canvasToBoard.js';

const run = (input: string): string => flattenCardMarkdown(input);

const CASES: Array<[string, string, string | null]> = [
  ["plain", "see [[Page]] now", "see Page now"],
  ["alias", "see [[Page|alias]] now", "see alias now"],
  ["heading", "see [[Page#H]] now", "see Page now"],
  ["heading and alias", "see [[Page#H|alias]] now", "see alias now"],
  ["embed image", "before ![[file.png]] after", "before [file.png] after"],
  ["embed with size", "before ![[file.png|300]] after", "before [file.png] after"],
  ["note embed", "before ![[Note#H]] after", "before [Note] after"],
  ["two links", "a [[One]] b [[Two|2]] c", "a One b 2 c"],
  ["inline code", "use `[[Page]]` here", "use Page here"],
  ["after code", "`x` then [[Page]]", "x then Page"],
  ["fenced code", "```\n[[Page]]\n```\n[[Other]]", "[[Page]]\nOther"],
  ["escaped", "\\[[Page]] x", "Page x"],
  ["escaped bang", "\\![[file.png]] x", "[file.png] x"],
  ["comment", "a %%[[Page]]%% b", "a b"],
  ["comment then link", "a %%hidden%% [[Page]] b", "a Page b"],
  // Fixed divergence (shared scanner): a link inside a $formula$; was "a $x Page y$ b".
  ["formula", "a $x [[Page]] y$ b", "a $x [[Page]] y$ b"],
  ["unclosed", "a [[Page and more", "a [[Page and more"],
  // Grammar divergence: the old regex was looser than the shared wikilink grammar (wikilinkRegExp); was "a  b".
  ["empty", "a [[]] b", "a [[]] b"],
  ["bracket inside", "a [[Pa]ge]] b", "a [[Pa]ge]] b"],
  ["pipe in alias", "a [[Page|a|b]] b", "a a|b b"],
  ["pipe then bracket", "a [[Page|a]b]] b", "a [[Page|a]b]] b"],
  ["hash only", "a [[#Heading]] b", "a #Heading b"],
  ["block ref", "a [[Page#^abc]] b", "a Page b"],
  ["folder path", "a [[folder/sub/Note.md]] b", "a Note b"],
  ["folder path heading", "a [[folder/Note#Part]] b", "a Note b"],
  ["spaces", "a [[ Page ]] b [[Page | alias ]] c", "a Page b alias c"],
  ["followed by url", "a [[Page]](http://x) b", "a [Page] b"],
  ["emoji", "a [[Emoji 🚀]] b [[Page|🚀]] c", "a Emoji 🚀 b 🚀 c"],
  ["multiline", "a [[One]]\nb [[Two|2]]\n\n![[img.png]] [[Three#T]]", "a One\nb 2\n[img.png] Three"],
  // Grammar divergence: the old regex was looser than the shared wikilink grammar (wikilinkRegExp); was "a One\nTwo b".
  ["newline inside", "a [[One\nTwo]] b", "a [[One\nTwo]] b"],
  ["alias with code", "a [[Page|`code`]] b", "a code b"],
  ["triple bracket", "a [[[Page]]] b", "a [Page] b"],
  ["markdown link", "a [x](y) [[Page]] b", "a x Page b"],
  ["empty alias", "a [[Page|]] b", "a Page b"],
  ["blank alias", "a [[Page| ]] b", "a Page b"],
  ["escaped pipe", "a [[Page\\|alias]] b", "a alias b"],
  ["nested hash", "a [[Page#H#H2]] b", "a Page b"],
  // Grammar divergence: the old regex was looser than the shared wikilink grammar (wikilinkRegExp); was "a a[b c".
  ["open bracket inside", "a [[a[b]] c", "a [[a[b]] c"],
  ["embed followed by url", "a ![[a.png]](x) b", "a [a.png] b"],
  // Grammar divergence: the old regex was looser than the shared wikilink grammar (wikilinkRegExp); was "a [a\nb.png] c".
  ["embed newline", "a ![[a\nb.png]] c", "a ![[a\nb.png]] c"],
  // Grammar divergence: the old regex was looser than the shared wikilink grammar (wikilinkRegExp); was "a [a[b.png] c".
  ["embed open bracket", "a ![[a[b.png]] c", "a ![[a[b.png]] c"],
  ["embed with pipe and hash", "a ![[Note#H|x]] b", "a [Note] b"],
  ["link then embed", "[[A]]![[b.png]][[C]]", "A[b.png]C"],
  ["adjacent", "[[A]][[B]]", "AB"],
  ["comment multiline", "a %%x\n[[Page]]\ny%% [[Other]] b", "a Other b"],
  ["slash in alias", "a [[Page|dir/x]] b", "a dir/x b"],
  ["hash with slash", "a [[dir/Page#H]] b", "a Page b"],
  ["hash only block", "a [[#^blk]] b", "a #^blk b"],
  ["image alt", "![alt]([[x]]) and ![[a.png]]", "alt and [a.png]"],
  // Grammar divergence: the old regex was looser than the shared wikilink grammar (wikilinkRegExp); was "a [] b".
  ["empty embed", "a ![[]] b", "a ![[]] b"],
  ["embed alias ignored", "a ![[Page|alias]] b", "a [Page] b"],
  ["embed in folder", "a ![[dir/pic.png|100]] b", "a [pic.png] b"],
  ["md extension", "a [[dir/Note.md#H]] b", "a Note b"],
  ["in heading", "# Title [[Page|x]]\n\ntext", "Title x\ntext"],
  ["in list", "- [[Page]]\n- ![[a.png]]", "• Page\n• [a.png]"],
  ["in table cell", "| [[Page|x]] | b |\n|---|---|\n| ![[a.png]] | [[Q]] |", "| x | b |\n|---|---|\n| [a.png] | Q |"],
  ["in blockquote", "> [[Page]] q", "│ Page q"],
];

describe('flattenCardMarkdown: wikilinks and embeds', () => {
  const got: Record<string, string> = {};
  for (const [name, input, expected] of CASES) {
    it(name, () => {
      got[name] = run(input);
      if (process.env.GEN_PIN) fs.writeFileSync(process.env.GEN_PIN, JSON.stringify(got));
      else expect(got[name]).toBe(expected);
    });
  }
});
