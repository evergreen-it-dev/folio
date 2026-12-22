import { describe, expect, it } from 'vitest';
import { PageOutline, readLines, readSection } from './pageOutline.js';

const section = async (text: string, heading: string) => readSection(await PageOutline.parse(text), heading);

const PAGE = `# Guide

Intro.

## Setup

Install it.

\`\`\`sh
# not a heading
\`\`\`

### Linux

Use the package.

## Notes

- first
- second

## Notes

Last words.
`;

describe('a section of a page', () => {
  it('runs to the next heading of its level, with its subsections, and ignores `#` in a code fence', async () => {
    const setup = await section(PAGE, 'setup');
    expect(setup.markdown).toBe('## Setup\n\nInstall it.\n\n```sh\n# not a heading\n```\n\n### Linux\n\nUse the package.');
    expect(setup.range).toEqual({ startLine: 5, endLine: 15, totalLines: 24, heading: { level: 2, text: 'Setup', slug: 'setup' } });
    expect((await section(PAGE, 'Linux')).markdown).toBe('### Linux\n\nUse the package.');
    expect((await section(PAGE, '#guide')).range).toMatchObject({ startLine: 1, endLine: 24 });
  });

  it('takes a duplicate heading by its anchor only, and the last section to the end of the page', async () => {
    await expect(section(PAGE, 'Notes')).rejects.toThrow(/2 headings match "Notes".*"#notes" \(line 17: Notes\), "#notes-2" \(line 22: Notes\)/);
    expect((await section(PAGE, 'notes-2')).markdown).toBe('## Notes\n\nLast words.');
    await expect(section(PAGE, 'Deployment')).rejects.toThrow(/no heading "Deployment".*"#setup" \(line 5: Setup\)/);
  });

  it('is not cut by a heading inside a quote, whose own section stays in the quote', async () => {
    const text = '## A\n\ntext\n\n> # Quoted\n> inside\n\nafter\n\n## B\n';
    expect((await section(text, 'a')).range).toMatchObject({ startLine: 1, endLine: 8 });
    expect((await section(text, 'quoted')).markdown).toBe('> # Quoted\n> inside');
  });

  it('ends a heading inside a list item or a quote with the item or the quote it stands in', async () => {
    const text = '- first\n  > ## Inside\n  > part\n\n  outside\n- # Second\n  its text\n- sibling\n';
    expect((await section(text, 'inside')).markdown).toBe('  > ## Inside\n  > part');
    expect((await section(text, 'second')).markdown).toBe('- # Second\n  its text');
  });

  it('is named by exactly one anchor or text: similar names are only listed, and `#anchor` and `## Text` say which is meant', async () => {
    const text = '## A B\n\none\n\n## a-b\n\ntwo\n\n## C++\n\nthree\n';
    await expect(section(text, 'a-b')).rejects.toThrow(/2 headings match "a-b".*"#a-b" \(line 1: A B\), "#a-b-2" \(line 5: a-b\)/);
    expect((await section(text, '#a-b')).range.startLine).toBe(1);
    expect((await section(text, '## a-b')).range.startLine).toBe(5);
    await expect(section(text, '### a-b')).rejects.toThrow('no heading "### a-b"');
    await expect(section(text, 'C#')).rejects.toThrow('no heading "C#" on this page. Similar: "#c" (line 9: C++)');
    await expect(section(text, '#C++')).rejects.toThrow('no heading');
    await expect(section('## notes\n\n## notes\n', 'notes')).rejects.toThrow('2 headings match "notes"');
  });

  it('reads lines, both ends included', async () => {
    expect(readLines(PAGE, 19, 20)).toEqual({ markdown: '- first\n- second', range: { startLine: 19, endLine: 20, totalLines: 24 } });
    expect(readLines(PAGE, 24, 900).range.endLine).toBe(24);
    expect(() => readLines(PAGE, 25)).toThrow('the page has 24 lines');
    expect(() => readLines(PAGE, 5, 4)).toThrow('is after endLine');
  });
});
