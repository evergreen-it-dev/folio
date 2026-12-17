/**
 * Pins what plainExcerpt does with wikilinks and embeds, input by input, so that
 * swapping its hand-written regexes for the shared OFM scanner shows every change.
 * Pure: no database.
 */
import fs from 'node:fs';
import { describe, expect, it } from 'vitest';
import { plainExcerpt } from './card.js';

const run = (input: string): string => plainExcerpt(input, 'Title', 5000);

const CASES: Array<[string, string, string | null]> = [
  ["plain", "see [[Page]] now", "see Page now"],
  ["alias", "see [[Page|alias]] now", "see alias now"],
  ["heading", "see [[Page#H]] now", "see Page now"],
  ["heading and alias", "see [[Page#H|alias]] now", "see alias now"],
  ["embed image", "before ![[file.png]] after", "before after"],
  ["embed with size", "before ![[file.png|300]] after", "before after"],
  ["note embed", "before ![[Note#H]] after", "before after"],
  ["two links", "a [[One]] b [[Two|2]] c", "a One b 2 c"],
  ["inline code", "use `[[Page]]` here", "use Page here"],
  ["after code", "`x` then [[Page]]", "x then Page"],
  ["fenced code", "```\n[[Page]]\n```\n[[Other]]", "Other"],
  // Fixed divergence (shared scanner): escaped \\[[x]]; was "\\Page x".
  ["escaped", "\\[[Page]] x", "\\[[Page]] x"],
  // Fixed divergence (shared scanner): escaped bang; was "\\ x".
  ["escaped bang", "\\![[file.png]] x", "\\!file.png x"],
  // Fixed divergence (shared scanner): a link inside a %%comment%%; was "a %%Page%% b".
  ["comment", "a %%[[Page]]%% b", "a %%[[Page]]%% b"],
  ["comment then link", "a %%hidden%% [[Page]] b", "a %%hidden%% Page b"],
  // Fixed divergence (shared scanner): a link inside a $formula$; was "a $x Page y$ b".
  ["formula", "a $x [[Page]] y$ b", "a $x [[Page]] y$ b"],
  ["unclosed", "a [[Page and more", "a [[Page and more"],
  // Grammar divergence: the old regex was looser than the shared wikilink grammar (wikilinkRegExp); was "a b".
  ["empty", "a [[]] b", "a [[]] b"],
  ["bracket inside", "a [[Pa]ge]] b", "a [[Pa]ge]] b"],
  ["pipe in alias", "a [[Page|a|b]] b", "a a b b"],
  ["pipe then bracket", "a [[Page|a]b]] b", "a [[Page a]b]] b"],
  ["hash only", "a [[#Heading]] b", "a b"],
  ["block ref", "a [[Page#^abc]] b", "a Page b"],
  ["folder path", "a [[folder/sub/Note.md]] b", "a folder/sub/Note.md b"],
  ["folder path heading", "a [[folder/Note#Part]] b", "a folder/Note b"],
  ["spaces", "a [[ Page ]] b [[Page | alias ]] c", "a Page b alias c"],
  // Grammar divergence: the old regex was looser than the shared wikilink grammar (wikilinkRegExp); was "a Page(http://x) b".
  ["followed by url", "a [[Page]](http://x) b", "a [[Page]](http://x) b"],
  ["emoji", "a [[Emoji 🚀]] b [[Page|🚀]] c", "a Emoji 🚀 b 🚀 c"],
  ["multiline", "a [[One]]\nb [[Two|2]]\n\n![[img.png]] [[Three#T]]", "a One b 2 Three"],
  // Grammar divergence: the old regex was looser than the shared wikilink grammar (wikilinkRegExp); was "a One Two b".
  ["newline inside", "a [[One\nTwo]] b", "a [[One Two]] b"],
  ["alias with code", "a [[Page|`code`]] b", "a code b"],
  ["triple bracket", "a [[[Page]]] b", "a [Page] b"],
  ["markdown link", "a [x](y) [[Page]] b", "a x Page b"],
  ["empty alias", "a [[Page|]] b", "a b"],
  ["blank alias", "a [[Page| ]] b", "a b"],
  ["escaped pipe", "a [[Page\\|alias]] b", "a alias b"],
  ["nested hash", "a [[Page#H#H2]] b", "a Page b"],
  // Grammar divergence: the old regex was looser than the shared wikilink grammar (wikilinkRegExp); was "a a[b c".
  ["open bracket inside", "a [[a[b]] c", "a [[a[b]] c"],
  // Grammar divergence: the old regex was looser than the shared wikilink grammar (wikilinkRegExp); was "a (x) b".
  ["embed followed by url", "a ![[a.png]](x) b", "a ![[a.png]](x) b"],
  // Grammar divergence: the old regex was looser than the shared wikilink grammar (wikilinkRegExp); was "a c".
  ["embed newline", "a ![[a\nb.png]] c", "a ![[a b.png]] c"],
  // Grammar divergence: the old regex was looser than the shared wikilink grammar (wikilinkRegExp); was "a c".
  ["embed open bracket", "a ![[a[b.png]] c", "a ![[a[b.png]] c"],
  ["embed with pipe and hash", "a ![[Note#H|x]] b", "a b"],
  ["link then embed", "[[A]]![[b.png]][[C]]", "A C"],
  ["adjacent", "[[A]][[B]]", "AB"],
];

describe('plainExcerpt: wikilinks and embeds', () => {
  const got: Record<string, string> = {};
  for (const [name, input, expected] of CASES) {
    it(name, () => {
      got[name] = run(input);
      if (process.env.GEN_PIN) fs.writeFileSync(process.env.GEN_PIN, JSON.stringify(got));
      else expect(got[name]).toBe(expected);
    });
  }
});
