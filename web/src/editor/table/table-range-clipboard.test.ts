import { EditorState } from '@codemirror/state';
import { describe, expect, it } from 'vitest';
import { HEADER_ROW, parseGfmTable, rangeClipboardText } from './model/gfm-table';
import { pastedImages, pastedTable, tablePasteEdit } from './cm/table-widget';

const TABLE = [
  '| Key | Project | Why |',
  '| --- | ------- | --- |',
  '| 1   | KBOT    | Features |',
  '| 2   | KWFS    | Support<br>bugs |',
  '| 3   | ^^      | Implementation |',
  '| 4   | ESTIN   | ==Estimates== |',
].join('\n');

describe('copying a range of cells', () => {
  const table = parseGfmTable(TABLE)!;

  it('takes body rows as a table of their own under the original header', () => {
    const text = rangeClipboardText(table, { top: 0, bottom: 0, left: 1, right: 2 });
    const copied = parseGfmTable(text)!;
    expect(copied.header).toEqual(['Project', 'Why']);
    expect(copied.rows).toEqual([['KBOT', 'Features']]);
    expect(parseGfmTable(rangeClipboardText(table, { top: 3, bottom: 3, left: 2, right: 2 }))).toBeNull();
  });

  it('keeps the header when the range starts on it', () => {
    const copied = parseGfmTable(rangeClipboardText(table, { top: HEADER_ROW, bottom: 0, left: 0, right: 1 }))!;
    expect(copied.header).toEqual(['Key', 'Project']);
    expect(copied.rows).toEqual([['1', 'KBOT']]);
  });

  it('gives a merge that starts above the range its text', () => {
    const copied = parseGfmTable(rangeClipboardText(table, { top: 2, bottom: 3, left: 1, right: 2 }))!;
    expect(copied.rows[0][0]).toBe('KWFS');
  });

  it('grows to whole merged cells', () => {
    const copied = parseGfmTable(rangeClipboardText(table, { top: 2, bottom: 2, left: 0, right: 1 }))!;
    expect(copied.rows.map((row) => row[1])).toEqual(['KWFS', '^^']);
  });

  it('copies one cell as its text, line breaks as lines', () => {
    expect(rangeClipboardText(table, { top: 1, bottom: 1, left: 2, right: 2 })).toBe('Support\nbugs');
  });
});

describe('pasting a Markdown table into text', () => {
  const doc = (text: string) => EditorState.create({ doc: text }).doc;
  const apply = (text: string, at: number, table: string) => {
    const edit = tablePasteEdit(doc(text), at, at, table);
    return text.slice(0, edit.from) + edit.insert + text.slice(edit.to);
  };
  const T = '| a | b |\n| --- | --- |\n| 1 | 2 |';

  it('recognises a table, with or without its folio-table line', () => {
    expect(pastedTable(T)).toBe(T);
    expect(pastedTable(`[//]: # (folio-table: w=1:100px)\n${T}\n`)).toContain('folio-table');
    expect(pastedTable('| just one line |')).toBeNull();
    expect(pastedTable('a | b\nc | d')).toBeNull();
  });

  it('goes on an empty line between paragraphs as a block', () => {
    expect(apply('Above\n\nBelow', 6, T)).toBe(`Above\n\n${T}\n\nBelow`);
  });

  it('splits a paragraph it lands in', () => {
    expect(apply('Before after', 7, T)).toBe(`Before \n\n${T}\n\nafter`);
  });

  it('keeps a blank line under the paragraph above', () => {
    expect(apply('Above\nx', 6, T)).toBe(`Above\n\n${T}\n\nx`);
  });

  it('carries a quote prefix onto every line', () => {
    expect(apply('> [!note]\n> ', 12, T)).toBe(`> [!note]\n> \n> ${T.split('\n').join('\n> ')}\n> `);
  });

  it('leaves the caret below the table, outside its rows', () => {
    for (const [text, at] of [['Above\n\nBelow', 6], ['Before after', 7], ['Above\nx', 6], ['End', 3], ['', 0]] as const) {
      const edit = tablePasteEdit(doc(text), at, at, T);
      const result = doc(text.slice(0, edit.from) + edit.insert + text.slice(edit.to));
      const line = result.lineAt(edit.caret);
      const label = `${JSON.stringify(text)} → ${JSON.stringify(line.text)}`;
      // Text the table landed in front of comes back on its own line, caret at its start.
      const rest = { 'Before after': 'after', 'Above\nx': 'x' }[text as string];
      if (rest) {
        expect(line.text, label).toBe(rest);
        expect(edit.caret, label).toBe(line.from);
      } else {
        // Right under the last row, on the blank line that ends the table.
        expect(line.text.trim(), label).toBe('');
        expect(result.line(line.number - 1).text.startsWith('|'), label).toBe(true);
      }
    }
  });
});

describe('pasting images into text', () => {
  const doc = (text: string) => EditorState.create({ doc: text }).doc;
  const IMG = '![collage](/a/x/collage.png)';

  it('recognises image-only pastes and nothing else', () => {
    expect(pastedImages(`\n${IMG}\n`)).toBe(IMG);
    expect(pastedImages(`${IMG}\n\n![[b.png]]`)).toBe(`${IMG}\n\n![[b.png]]`);
    expect(pastedImages('<img src="/a/x.png" alt="x" width="50%">')).not.toBeNull();
    expect(pastedImages(`See ${IMG}`)).toBeNull();
    expect(pastedImages('plain text')).toBeNull();
  });

  it('leaves the caret under the image, off its line', () => {
    const text = 'Above\nBelow';
    const edit = tablePasteEdit(doc(text), 5, 5, IMG);
    const result = doc(text.slice(0, edit.from) + edit.insert + text.slice(edit.to));
    expect(result.toString()).toBe(`Above\n\n${IMG}\n\nBelow`);
    expect(result.lineAt(edit.caret).text).toBe('');
    expect(result.line(result.lineAt(edit.caret).number - 1).text).toBe(IMG);
  });
});
