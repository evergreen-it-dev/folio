/** The pure half of edit_page: replacements, insertions, the outline that follows them, the change summary. */
import { describe, expect, it } from 'vitest';
import { summarizeChange } from './changeSummary.js';
import { applyPageEdits, onCurrentText, type PageEdit } from './pageEdits.js';
import { PageOutline } from './pageOutline.js';

const edit = async (text: string, ...edits: PageEdit[]) => (await applyPageEdits(text, edits)).text;
const insert = (text: string, added: string, position: 'start' | 'end', heading?: string) => edit(text, { op: 'insert', text: added, position, heading });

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

describe('the outline of a changed page', () => {
  it('is the one a fresh parse gives, whatever the change does to the structure', async () => {
    const base = PAGE + PAGE.replace('## Setup', 'Setup\n-----');
    const changes: Array<(text: string) => string> = [
      (t) => t.replace('Install it.', 'Install it.\n\n### New\n\n- a'),
      (t) => t.replace('Install it.', '```\nopen fence'),
      (t) => t.replace('```sh', 'sh'),
      (t) => t.replace('## Notes\n', ''),
      (t) => t.replace('Intro.', '<!-- open'),
      (t) => t.replace('# Guide', 'Guide'),
      (t) => t.slice(t.indexOf('### Linux')),
      (t) => `${t}\n> # Quoted`,
      (t) => t.replaceAll('Notes', 'Setup'),
      () => '',
    ];
    const view = (o: PageOutline) => ({ headings: o.headings.map((h) => ({ ...h, container: h.container?.type })), blocks: o.lines.map((_, i) => o.blockAt(i + 1)).map((b) => b && [b.node.type, b.line + b.node.position!.start.line, b.offset + b.node.position!.start.offset!]) });
    let text = base;
    let outline = await PageOutline.parse(text);
    for (const change of changes) {
      expect(view(await (await PageOutline.parse(base)).updated(change(base)))).toEqual(view(await PageOutline.parse(change(base))));
      // One after the other as well: each outline comes from an updated one.
      text = change(text);
      outline = await outline.updated(text);
      expect(view(outline)).toEqual(view(await PageOutline.parse(text)));
    }
  });

  it('parses only the sections that changed', async () => {
    const page = Array.from({ length: 1_000 }, (_, i) => `## Section ${i}\n\nSome text.\n\n- item\n`).join('\n');
    expect((await (await PageOutline.parse(page)).updated(page.replace('## Section 500\n\nSome', '## Section 500\n\nOther'))).parsedChars).toBeLessThan(200);
  });
});

describe('replace', () => {
  it('wants a unique text, and says where the others are', async () => {
    expect(await edit(PAGE, { op: 'replace', oldText: 'Install it.', newText: 'Run it.' })).toBe(PAGE.replace('Install it.', 'Run it.'));
    expect(await edit(PAGE, { op: 'replace', oldText: '- second\n', newText: '' })).toBe(PAGE.replace('- second\n', ''));
    await expect(edit(PAGE, { op: 'replace', oldText: '## Notes', newText: 'x' })).rejects.toThrow('oldText occurs 2 times (lines 17, 22)');
    await expect(edit('aaa\n', { op: 'replace', oldText: 'aa', newText: 'b' })).rejects.toThrow('occurs 2 times');
    await expect(edit(PAGE, { op: 'replace', oldText: '- first\n- third', newText: 'x' })).rejects.toThrow('its first line is on line 19');
  });

  it('replaceAll takes every occurrence literally', async () => {
    expect(await edit('a.b a.b axb\n', { op: 'replace', oldText: 'a.b', newText: '$& a.b', replaceAll: true })).toBe('$& a.b $& a.b axb\n');
  });

  it('applies edits in order; one that fails names itself', async () => {
    const chain: PageEdit[] = [{ op: 'replace', oldText: 'Intro.', newText: 'Opening.' }, { op: 'replace', oldText: 'Opening.', newText: 'Start.' }];
    expect(await edit(PAGE, ...chain)).toBe(PAGE.replace('Intro.', 'Start.'));
    await expect(edit(PAGE, chain[0], { op: 'replace', oldText: 'Intro.', newText: 'x' })).rejects.toThrow('edit 2 of 2 does not apply, nothing was written');
  });

  it('names the one place that differs only in what one does not see, as JSON, and never edits it', async () => {
    const miss = (text: string, oldText: string) => edit(text, { op: 'replace', oldText, newText: 'x' });
    await expect(miss('Weight: 10\u00a0kg\n', '10 kg')).rejects.toThrow('line 1 differs from it only in blanks, line breaks, quotes, dashes or the form of accented characters; the exact text there, as a JSON string: "10\\u00a0kg"');
    await expect(miss('Intro.\n\n- “one” – two\n\n- three\n', '- "one" - two\n- three\n')).rejects.toThrow('lines 3 to 5 differ from it only in blanks, line breaks, quotes, dashes or the form of accented characters; the exact text there, as a JSON string: "- “one” – two\\n\\n- three\\n"');
    await expect(miss('## Plan\n\n  - step one  \n  - step two\n', '\n\n\n - step one\n')).rejects.toThrow('"\\n  - step one  \\n"');
    // Two such places, or a real difference: no suggestion.
    await expect(miss('10\u00a0kg, 10\u00a0kg\n', '10 kg')).rejects.toThrow(/was not found in the page\. Copy/);
    await expect(miss('10\u00a0kg\n', '11 kg')).rejects.toThrow(/was not found in the page\. Copy/);
  });

  it('refuses a NUL character', async () => {
    await expect(edit(PAGE, { op: 'replace', oldText: 'Intro.', newText: 'a\0b' })).rejects.toThrow('NUL character');
  });

  it('stays fast on repetitive text', async () => {
    const started = performance.now();
    await expect(edit('a'.repeat(1_000_000), { op: 'replace', oldText: `${'a'.repeat(50_000)}b${'a'.repeat(50_000)}`, newText: '' })).rejects.toThrow('was not found');
    await expect(edit('a b\n', { op: 'replace', oldText: `a${' '.repeat(100_000)}b`, newText: '' })).rejects.toThrow('line 1 differs');
    expect(performance.now() - started).toBeLessThan(1_000);
  });
});

describe('insert', () => {
  it('appends to a section before its first subsection, one blank line apart', async () => {
    expect(await insert(PAGE, 'Then start it.\n', 'end', 'setup')).toBe(PAGE.replace('```\n\n### Linux', '```\n\nThen start it.\n\n### Linux'));
    expect(await insert(PAGE, '\nRead this first.', 'start', 'setup')).toBe(PAGE.replace('Install it.', 'Read this first.\n\nInstall it.'));
    expect(await insert('## A\n## B\n', 'text', 'end', 'a')).toBe('## A\n\ntext\n\n## B\n');
  });

  it('puts the start of the page below its title', async () => {
    expect(await insert(PAGE, '> [!NOTE]\n> Draft', 'start')).toBe(PAGE.replace('Intro.', '> [!NOTE]\n> Draft\n\nIntro.'));
    expect(await insert('No title.\n', 'First.', 'start')).toBe('First.\n\nNo title.\n');
    expect(await insert(PAGE, 'The end.', 'end')).toBe(`${PAGE}\nThe end.\n`);
    expect(await insert('', 'Hello', 'end')).toBe('Hello\n');
  });

  it('continues a list: tight or loose, with its own marker, nested items included', async () => {
    expect(await insert(PAGE, '- third', 'end', 'notes')).toBe(PAGE.replace('- second', '- second\n- third'));
    expect(await insert(PAGE, '- zeroth', 'start', 'notes')).toBe(PAGE.replace('- first', '- zeroth\n- first'));
    expect(await insert('- a\n- b\n', '* c\n  * d\n* e', 'end')).toBe('- a\n- b\n- c\n  * d\n- e\n');
    expect(await insert('- a\n\n- b\n', '- c', 'end')).toBe('- a\n\n- b\n\n- c\n');
    expect(await insert('- a\n  - b\n', '  - c', 'end')).toBe('- a\n  - b\n  - c\n');
    expect(await insert('1) a\n2) b\n', '3. c', 'end')).toBe('1) a\n2) b\n3) c\n');
    expect(await insert('- a\n', '1. b', 'end')).toBe('- a\n\n1. b\n');
    expect(await insert('- a\n', 'A paragraph.', 'end')).toBe('- a\n\nA paragraph.\n');
  });

  it('adds a row to the table above, but not another table', async () => {
    const table = '| a | b |\n|---|---|\n| 1 | 2 |\n';
    expect(await insert(table, '| 3 | 4 |', 'end')).toBe(`${table}| 3 | 4 |\n`);
    expect(await insert(table, table, 'end')).toBe(`${table}\n${table}`);
  });
});

describe('an insert keeps the structure around it', () => {
  const BACKUP = '# Ops\n\nOverview.\n\n## Backup\n\nNightly.\n\n### Restore\n\nBy hand.\n\n## Contacts\n\nAsk.\n';

  it('puts a text that starts with a heading after the subsections it would take over', async () => {
    for (const added of ['## Monitoring\n\nWatch it.', '### Verify\n\nWatch it.']) {
      expect(await insert(BACKUP, added, 'end', 'Backup')).toBe(BACKUP.replace('By hand.\n', `By hand.\n\n${added}\n`));
    }
    // Deeper than the subsections: after them it would belong to the last one.
    expect(await insert(BACKUP, '#### Detail', 'end', 'Backup')).toBe(BACKUP.replace('Nightly.', 'Nightly.\n\n#### Detail'));
    expect(await insert(BACKUP, 'Weekly too.\n\n### Verify', 'end', 'Backup')).toBe(BACKUP.replace('Nightly.', 'Nightly.\n\nWeekly too.\n\n### Verify'));
  });

  it('refuses headings that would take over a section or the text below them, wherever they go', async () => {
    await expect(insert(BACKUP, 'Weekly too.\n\n## Monitoring', 'end', 'Backup')).rejects.toThrow('the heading "Monitoring" (level 2) of the inserted text would take over the section "Restore" on line 9 of the page; insert the part that starts with that heading on its own');
    await expect(insert(BACKUP, '# Other', 'end', 'Restore')).rejects.toThrow('would take over the section "Contacts" on line 13 of the page; use headings of level 2 or deeper');
    await expect(insert(BACKUP, '### First', 'start', 'Backup')).rejects.toThrow('the text on line 7 of the page would end up under the heading "First"');
    await expect(insert(BACKUP, '## Summary', 'start')).rejects.toThrow('the text on line 3 of the page');
    expect(await insert(BACKUP, '# Appendix', 'end')).toBe(`${BACKUP}\n# Appendix\n`);
    expect(await insert('## A\n\n### B\n', '### First', 'start', 'A')).toBe('## A\n\n### First\n\n### B\n');
    expect(await insert('Text.\n\n## A\n', '# Title', 'start')).toBe('# Title\n\nText.\n\n## A\n');
  });

  it('refuses a text that would land in an open code fence, or open one over the text below', async () => {
    const open = '# Ops\n\nRun:\n\n~~~~sh\nrestart\n~~~\n';
    await expect(insert(open, 'See also.', 'end')).rejects.toThrow('line 5 opens a code fence that is never closed');
    await expect(insert('- a\n  ```\n  code\n', '  - b', 'end')).rejects.toThrow('line 2 opens a code fence');
    await expect(insert('> ```\n- ```\n', '  b', 'end')).rejects.toThrow('line 2 opens a code fence');
    expect(await insert('- a\n  ```\n  code\n', '- b', 'end')).toBe('- a\n  ```\n  code\n- b\n');
    expect(await insert(`${open}~~~~~\n`, 'See also.', 'end')).toBe(`${open}~~~~~\n\nSee also.\n`);
    await expect(insert(BACKUP, 'Run:\n\n```sh\nbackup', 'end', 'Backup')).rejects.toThrow('line 3 of the text opens a code fence that is never closed, so line 9 of the page');
    await expect(insert(BACKUP, '<!-- draft', 'start')).rejects.toThrow('line 1 of the text opens a comment');
  });

  it('leaves it to the parser what closes a fence or a raw HTML block', async () => {
    for (const added of ['```\nx\n    ```', '```\nx\n> ```', '<script>\nx', '<pre>\nx', '<style>\nx', '<textarea>\nx', '<?php\nx', '<!DOCTYPE', '<![CDATA[\nx']) {
      await expect(insert(BACKUP, added, 'end', 'Backup'), added).rejects.toThrow(/line 1 of the text opens (a code fence|raw HTML) that is never closed/);
      await expect(insert(`# Ops\n\n${added}\n`, 'See also.', 'end'), added).rejects.toThrow('line 3 opens');
    }
    for (const added of ['```\nx\n   ```', '> ```\n> x', '- a\n  ```\n  x', '<script>\nx\n</script>', '<!-- a\n\nb -->', '<div>\nx', '    ```\n    x']) {
      expect(await insert(BACKUP, added, 'end', 'Backup'), added).toBe(BACKUP.replace('Nightly.', `Nightly.\n\n${added}`));
      expect(await insert(`# Ops\n\n${added}\n`, 'See also.', 'end'), added).toBe(`# Ops\n\n${added}\n\nSee also.\n`);
    }
  });

  it('drops a byte-order mark before the text, which would hide the fence it stands before', async () => {
    const code = '```js\nrun();\n```';
    expect(await insert(BACKUP, `\uFEFF${code}`, 'end', 'Backup')).toBe(BACKUP.replace('Nightly.', `Nightly.\n\n${code}`));
  });

  it('refuses a text that would take the heading below it into its own list or HTML block', async () => {
    await expect(insert('# Ops\n\nRun.\n## Next\n', '<div>\nx', 'end', 'Ops')).rejects.toThrow('the heading "Next" on line 4 of the page would become part');
    await expect(insert('# Ops\n\nRun.\n\n  ## Next\n', '- a', 'end', 'Ops')).rejects.toThrow('the heading "Next" on line 5 of the page would become part of the inserted text');
    expect(await insert('# Ops\n\nRun.\n\n## Next\n', '- a', 'end', 'Ops')).toBe('# Ops\n\nRun.\n\n- a\n\n## Next\n');
  });
});

describe('edits worked out on a text the page no longer has', () => {
  const edits: PageEdit[] = [{ op: 'replace', oldText: 'second', newText: 'the second one' }, { op: 'insert', heading: 'setup', position: 'end', text: 'Then start it.' }, { op: 'replace', oldText: 'Last', newText: 'Final' }];

  it('move along with a change elsewhere: the result holds both', async () => {
    const edited = await applyPageEdits(PAGE, edits);
    const replay = (text: string, splices: typeof edited.splices) =>
      splices.reduce((t, { at, remove, insert: put }) => {
        expect(t.slice(at, at + remove.length)).toBe(remove);
        return t.slice(0, at) + put + t.slice(at + remove.length);
      }, text);
    for (const change of [(t: string) => t.replace('Intro.', 'A longer introduction.'), (t: string) => t.replace('Use the package.', ''), (t: string) => `${t}\nThe end.\n`, (t: string) => t]) {
      const now = onCurrentText(PAGE, edited, change(PAGE))!;
      expect(now.text).toBe(change(edited.text));
      expect(replay(change(PAGE), now.splices)).toBe(now.text);
    }
  });

  it('are worked out again when the change touches one of their places', async () => {
    const edited = await applyPageEdits(PAGE, edits);
    for (const text of [PAGE.replace('- second', '- seconds'), PAGE.replace('```\n\n### Linux', '```\ntyped\n\n### Linux'), `x${PAGE}`.slice(0, -3), '']) expect(onCurrentText(PAGE, edited, text)).toBeUndefined();
  });
});

describe('the work of one call', () => {
  it('never holds up the event loop for long, however long the page and the inserted text', async () => {
    let page = '# Page\n\n';
    for (let i = 0; page.length < 1_000_000; i++) page += `Paragraph ${i} of a page without any section.\n\n- one\n- two\n\n`;
    const table = `| A | B |\n|---|---|\n${'| test | value |\n'.repeat(3_600)}`;
    let longest = 0;
    let since = performance.now();
    const timer = setInterval(() => {
      longest = Math.max(longest, performance.now() - since);
      since = performance.now();
    }, 1);
    await edit(page, { op: 'replace', oldText: 'Paragraph 500 ', newText: 'Item 500 ' }, { op: 'insert', position: 'end', text: table });
    await new Promise((resolve) => setTimeout(resolve, 5));
    clearInterval(timer);
    // About 100 ms on a developer's machine; the parse alone used to take seconds.
    expect(longest).toBeLessThan(500);
  }, 60_000);

  it('has a limit for the places it changes, all edits together', async () => {
    const all = (oldText: string, newText: string): PageEdit => ({ op: 'replace', oldText, newText, replaceAll: true });
    await expect(edit('a '.repeat(6_000), all('a', 'b'), all('b', 'c'))).rejects.toThrow('one call changes at most 10000 places');
  });
});

describe('the change summary', () => {
  it('does not count the line break at the end as a line', async () => {
    expect(summarizeChange('', 'Intro.\n')).toMatchObject({ added: 1, removed: 0 });
    expect(summarizeChange('a\nb', 'a\nb\nc\n')).toMatchObject({ added: 1, removed: 0 });
    expect(summarizeChange('a', 'a\n')).toMatchObject({ added: 0, removed: 0, diff: '(only the line break at the end of the page changed)' });
  });

  it('counts lines and shows each change with its place, far apart ones too', async () => {
    const lines = Array.from({ length: 5_500 }, (_, i) => `line ${i + 1}`);
    const next = [...lines];
    next[9] = 'changed';
    next.push('added');
    const { added, removed, diff } = summarizeChange(`${lines.join('\n')}\n`, `${next.join('\n')}\n`);
    expect({ added, removed }).toEqual({ added: 2, removed: 1 });
    expect(diff).toBe('@@ -8,5 +8,5 @@\n line 8\n line 9\n-line 10\n+changed\n line 11\n line 12\n@@ -5499,2 +5499,3 @@\n line 5499\n line 5500\n+added');
  });

  it('shows what differs in a long line, and says when it was cut', async () => {
    const row = (cell: string) => `| ${'x'.repeat(2_000)} | web${cell} |`;
    const long = summarizeChange(row(' (static)'), row('')).diff;
    expect(long).toContain('web (static) |');
    expect(long.length).toBeLessThan(700);

    const all = (word: string) => Array.from({ length: 6_000 }, (_, i) => `${word} ${i}`).join('\n');
    const started = performance.now();
    const rewritten = summarizeChange(all('old'), all('new'));
    expect(performance.now() - started).toBeLessThan(2_000);
    expect(rewritten).toMatchObject({ added: 6_000, removed: 6_000 });
    expect(rewritten.diff.length).toBeLessThan(6_500);
    expect(rewritten.diff).toMatch(/\(diff cut: \d+ more changed lines are not shown\)$/);
  });
});
