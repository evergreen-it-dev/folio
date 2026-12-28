/**
 * server/frontmatter.ts — Folio edits only its own front matter keys (id,
 * order, status, icon, cover) and keeps every other key byte for byte: the
 * keys of Docusaurus/MkDocs/Hugo/Jekyll, their quoting, comments and lists.
 * Pure: no PG, no fs (see frontmatterPreserve.test.ts for the storage paths).
 */
import { describe, expect, it } from 'vitest';
import matter from 'gray-matter';
import { keepLineEndings, mergeFrontmatter, writeFrontmatterKeys } from './frontmatter.js';

const FOREIGN = [
  '# Docusaurus page settings',
  'title: "Getting started: the basics"',
  "description: 'It''s quick'",
  'sidebar_position: 2',
  'slug: /getting-started',
  'tags:',
  '  - intro',
  '  - setup',
  'keywords: [docs, folio, "a, b"]',
  'authors:',
  '- name: Ann',
  '  url: https://example.com/ann # her site',
  'summary: |',
  '  First line.',
  '',
  '  Second paragraph.',
  'folded: >-',
  '  one',
  '  two',
  'nested:',
  '  deep:',
  '    value: 1',
  'date: 2024-01-02',
  'draft: false',
];

function file(lines: string[], body = '# Hello\n\nText.\n'): string {
  return `---\n${lines.join('\n')}\n---\n${body}`;
}

describe('mergeFrontmatter', () => {
  it('adds Folio keys at the end of a foreign block and leaves every foreign line untouched', () => {
    const raw = file(FOREIGN);
    const out = mergeFrontmatter(raw, { id: 'ID1', icon: 'rocket' }, '# Hello\n\nText.\n');
    expect(out).toBe(file([...FOREIGN, 'id: ID1', 'icon: rocket']));
  });

  it('updates and removes a Folio key in place, keeping its position and everything around it', () => {
    const raw = file(['title: Hi', 'icon: cat', 'order: 3', 'tags: [a, b] # inline list', 'id: X']);
    const out = mergeFrontmatter(raw, { id: 'X', icon: 'dog' }, '# Hello\n\nText.\n');
    // order removed (undefined), icon replaced where it was, id unchanged (same value -> same spelling)
    expect(out).toBe(file(['title: Hi', 'icon: dog', 'tags: [a, b] # inline list', 'id: X']));
  });

  it('a save that changes nothing keeps the file byte-identical, the user’s own quoting of Folio keys included', () => {
    const raw = file(["id: '01ABC'", 'status: "draft"', ...FOREIGN]);
    expect(mergeFrontmatter(raw, { id: '01ABC', status: 'draft' }, '# Hello\n\nText.\n')).toBe(raw);
  });

  it('id: undefined leaves the file’s id alone; null removes it', () => {
    const raw = file(['title: T', 'id: KEEP']);
    expect(mergeFrontmatter(raw, {}, '# Hello\n\nText.\n')).toBe(raw);
    expect(mergeFrontmatter(raw, { id: null }, '# Hello\n\nText.\n')).toBe(file(['title: T']));
  });

  it('a save never clears a Folio-named key whose value Folio does not write — it is another tool’s data', () => {
    const raw = file(['title: Old API', 'status: deprecated', "order: '2'", 'icon: 42', 'cover: ""']);
    expect(mergeFrontmatter(raw, {}, '# Hello\n\nText.\n')).toBe(raw);
    // A value Folio did write is still cleared.
    expect(mergeFrontmatter(file(['title: T', 'status: draft', 'order: 3', 'icon: cat']), {}, '# Hello\n\nText.\n')).toBe(file(['title: T']));
    // And an explicit new value still replaces the foreign one.
    expect(mergeFrontmatter(raw, { status: 'archived' }, '# Hello\n\nText.\n')).toBe(raw.replace('status: deprecated', 'status: archived'));
  });

  it('no block and nothing to write -> no block at all; Folio keys only -> a fresh block, id first', () => {
    expect(mergeFrontmatter('# Plain\n', {}, '# Plain\n')).toBe('# Plain\n');
    expect(mergeFrontmatter(undefined, {}, '# New')).toBe('# New\n');
    expect(mergeFrontmatter('# Plain\n', { id: 'N1', order: 2 }, '# Plain\n')).toBe('---\nid: N1\norder: 2\n---\n# Plain\n');
  });

  it('a block left empty by removing Folio’s only key disappears', () => {
    expect(mergeFrontmatter(file(['icon: 🚀']), {}, '# Hello\n')).toBe('# Hello\n');
  });

  it('a Folio key spelled as a block list (column-0 dashes) is replaced whole', () => {
    const raw = file(['title: T', 'status:', '- draft', 'tags:', '- a', '- b']);
    const out = mergeFrontmatter(raw, { status: 'published' }, '# Hello\n\nText.\n');
    expect(out).toBe(file(['title: T', 'status: published', 'tags:', '- a', '- b']));
  });

  it('keeps CRLF line endings of the block', () => {
    const raw = '---\r\ntitle: T\r\n---\r\n# Hello\r\n';
    expect(mergeFrontmatter(raw, { icon: 'x' }, '# Hello\r\n')).toBe('---\r\ntitle: T\r\nicon: x\r\n---\r\n# Hello\r\n');
  });

  it('a CRLF file stays CRLF when the body arrives with LF only; a missing final newline stays missing', () => {
    expect(mergeFrontmatter('---\r\ntitle: T\r\n---\r\n# Hello\r\n\r\nText.\r\n', {}, '# Hello\n\nEdited.\n')).toBe('---\r\ntitle: T\r\n---\r\n# Hello\r\n\r\nEdited.\r\n');
    expect(mergeFrontmatter('# CRLF\r\nno front matter\r\n', {}, '# CRLF\nedited')).toBe('# CRLF\r\nedited\r\n');
    expect(mergeFrontmatter('---\ntitle: T\n---\n# Hello\n\nNo newline', {}, '# Hello\n\nStill none')).toBe('---\ntitle: T\n---\n# Hello\n\nStill none');
    expect(mergeFrontmatter('# Plain, no newline', {}, '# Plain, edited')).toBe('# Plain, edited');
    // A block with no body under it gets no blank line added.
    expect(mergeFrontmatter('---\ntitle: T\n---\n', {}, '')).toBe('---\ntitle: T\n---\n');
  });

  it('a file with mixed line endings keeps every untouched line\'s own ending: a one-line edit is a one-line diff', () => {
    // LF front matter over a CRLF body (the Obsidian test's Crlf.md)
    const raw = '---\ntitle: T\ntags: [a]\n---\r\n# Hello\r\n\r\nLine one\r\nLine two\r\nLine three\r\n';
    const out = mergeFrontmatter(raw, {}, '# Hello\n\nLine one\nLine 2, edited\nLine three\n');
    expect(out).toBe('---\ntitle: T\ntags: [a]\n---\r\n# Hello\r\n\r\nLine one\r\nLine 2, edited\r\nLine three\r\n');
    // an inserted line takes the ending of its neighbourhood; a deleted one takes nothing else with it
    expect(mergeFrontmatter(raw, {}, '# Hello\n\nLine one\nNew line\nLine two\nLine three\n')).toBe(
      '---\ntitle: T\ntags: [a]\n---\r\n# Hello\r\n\r\nLine one\r\nNew line\r\nLine two\r\nLine three\r\n',
    );
    expect(mergeFrontmatter(raw, {}, '# Hello\n\nLine one\nLine three\n')).toBe('---\ntitle: T\ntags: [a]\n---\r\n# Hello\r\n\r\nLine one\r\nLine three\r\n');
    // mixed inside the body too, and no final newline: each line as it was
    const body = '# H\r\nlf line\ncrlf line\r\nlast';
    expect(mergeFrontmatter(body, {}, '# H\nlf line\ncrlf line\nlast, edited')).toBe('# H\r\nlf line\ncrlf line\r\nlast, edited');
    // a Folio key added to an LF block over a CRLF body: the new line is LF like the block
    expect(mergeFrontmatter(raw, { icon: 'x' }, '# Hello\n\nLine one\nLine two\nLine three\n')).toBe(
      '---\ntitle: T\ntags: [a]\nicon: x\n---\r\n# Hello\r\n\r\nLine one\r\nLine two\r\nLine three\r\n',
    );
    // the properties writer: the body stays byte for byte, the changed key line keeps its block's ending
    expect(writeFrontmatterKeys(raw, new Map([['title', { set: 'U' }]]))).toBe(raw.replace('title: T', 'title: U'));
  });

  it('keepLineEndings: unchanged lines keep their break, a changed one takes the break of the line it replaces', () => {
    expect(keepLineEndings('a\r\nb\nc\r\n', 'a\nB\nc\n')).toBe('a\r\nB\nc\r\n');
    expect(keepLineEndings('a\r\nb\nc', 'a\nb\nc\nd')).toBe('a\r\nb\nc\nd');
    expect(keepLineEndings('a\r\nb\n', '')).toBe('');
  });

  it('an unparseable foreign block is kept verbatim; only the body changes', () => {
    const raw = '---\ntitle: Fix: login\n---\n# Old\n';
    expect(mergeFrontmatter(raw, { id: 'ID', icon: 'x' }, '# New\n')).toBe('---\ntitle: Fix: login\n---\n# New\n');
    // An unparseable file is edited as its raw text: the body already holds the block.
    expect(mergeFrontmatter(raw, { id: 'ID' }, '---\ntitle: Fix: login\n---\n# Edited\n')).toBe('---\ntitle: Fix: login\n---\n# Edited\n');
  });

  it('finds keys with blanks in them, before the colon or in a long run', () => {
    const raw = '---\nmy key : 1\nicon \t: old\n-dash key: 2\n---\n# Body\n';
    expect(mergeFrontmatter(raw, { icon: 'new' }, '# Body\n')).toBe('---\nmy key : 1\nicon: new\n-dash key: 2\n---\n# Body\n');
    for (const line of [`a${' '.repeat(40_000)}b: 1`, `a${' \t'.repeat(20_000)}b: 1: 2`]) {
      const start = performance.now();
      expect(mergeFrontmatter(`---\n${line}\n---\n# Body\n`, {}, '# New\n')).toBe(`---\n${line}\n---\n# New\n`);
      expect(performance.now() - start, 'ms').toBeLessThan(250);
    }
  });

  it("an unparseable block made only of Folio's keys is Folio's own and is rewritten", () => {
    const raw = '---\nid: A\nicon: : x\n---\n# Body\n';
    expect(mergeFrontmatter(raw, { id: 'A' }, '# Body\n')).toBe('---\nid: A\n---\n# Body\n');
  });

  it('never drops data even when the block cannot be edited line by line (falls back to a re-serialization)', () => {
    // A Folio key nested in a flow mapping on one line cannot be located as a top-level line.
    const raw = '---\n{title: T, icon: old}\n---\n# Body\n';
    const out = mergeFrontmatter(raw, { icon: 'new' }, '# Body\n');
    expect(out).toContain('title: T');
    expect(out).toContain('icon: new');
    expect(out).not.toContain('old');
  });
});

describe('a body that starts with a thematic break, in a file without front matter', () => {
  const BODIES = ['---\n\ntext\n', '---\ntext\n', '---\n# Title\n\nbody\n---\nmore\n', '---\n'];

  it.each(BODIES)('keeps %j whole behind a fresh block', (body) => {
    const out = mergeFrontmatter(undefined, { id: 'X1', icon: 'rocket' }, body);
    expect(out.startsWith('---\nid: X1\nicon: rocket\n---\n')).toBe(true);
    const parsed = matter(out);
    expect(parsed.data).toEqual({ id: 'X1', icon: 'rocket' });
    expect(parsed.content).toBe(body);
  });

  it('keeps a body that starts with a thematic break when the base file has no block at all', () => {
    const out = mergeFrontmatter('plain text\n', { id: 'X2' }, '---\n\ntext\n');
    expect(matter(out).content).toBe('---\n\ntext\n');
    expect(matter(out).data).toEqual({ id: 'X2' });
  });

  it('still ends a body that lacks the final newline with one, as before', () => {
    expect(mergeFrontmatter(undefined, { id: 'X3' }, 'text')).toBe('---\nid: X3\n---\ntext\n');
    expect(mergeFrontmatter(undefined, { id: 'X3' }, '')).toBe('---\nid: X3\n---\n\n');
  });
});
