// @vitest-environment jsdom
import { describe, expect, it } from 'vitest';
import { clipboardGrid, clipboardText } from './ui/clipboard-grid';
import { cellRange } from './ui/selection';
import { parseGfmTable, pasteCellGrid, serializeGfmTable } from './model/gfm-table';

const data = (plain: string, html = '', tsv = '') => ({
  getData: (type: string) => ({ 'text/plain': plain, 'text/html': html, 'text/tab-separated-values': tsv })[type] ?? '',
}) as DataTransfer;

describe('Excel clipboard', () => {
  it('preserves empty rows and a trailing empty column', () => {
    expect(clipboardGrid(data('1\t\r\n\t\r\n003\t12,34\r\n'), true)).toEqual([['1', ''], ['', ''], ['003', '12,34']]);
    expect(clipboardGrid(data('a\r\n\r\n'), true)).toEqual([['a'], ['']]);
    expect(clipboardGrid(data('a\r\n""'), true)).toEqual([['a'], ['']]);
  });

  it('handles quotes, embedded tabs and line breaks inside a cell', () => {
    expect(clipboardGrid(data('"a\tb"\t"first\n""second"""\n'), true)).toEqual([['a\tb', 'first\n"second"']]);
  });

  it('distinguishes a single column from multiline text in an open cell', () => {
    expect(clipboardGrid(data('a\nb'), false)).toBeNull();
    expect(clipboardGrid(data('a\nb'), true)).toEqual([['a'], ['b']]);
    expect(clipboardGrid(data('', '', 'a\nb'), false)).toEqual([['a'], ['b']]);
    expect(clipboardGrid(data(''), true)).toBeNull();
  });

  it('reads visible HTML text including headers, empty values and line breaks', () => {
    const html = '<table><tr><th>A</th><th>B</th></tr><tr><td><b>0</b><br>002<script>x</script></td><td></td></tr></table>';
    expect(clipboardGrid(data('', html), false)).toEqual([['A', 'B'], ['0\n002', '']]);
  });
});

describe('Pasting into a grid', () => {
  const table = parseGfmTable('[//]: # (folio-table: bg=A1:blue; w=1:60%,2:40%)\n\n| A | B |\n| :--- | ---: |\n| 1 | 2 |\n| 3 | 4 |')!;
  const all = { top: 0, left: 0, bottom: 1, right: 1 };

  it('fills the range with one value and preserves headers and formatting', () => {
    const result = pasteCellGrid(table, all, [['0007']]);
    expect(result).toEqual({ table: { ...table, rows: [['0007', '0007'], ['0007', '0007']] }, range: all });
    expect(table.rows).toEqual([['1', '2'], ['3', '4']]);
  });

  it('updates only the cells covered by a smaller block starting at the top left', () => {
    const result = pasteCellGrid(table, all, [['', 'A|B']]);
    expect(result).toEqual({ table: { ...table, rows: [['', 'A|B'], ['3', '4']] }, range: { ...all, bottom: 0 } });
  });

  it('expands from a single cell and preserves the text through a Markdown round trip', () => {
    const result = pasteCellGrid(table, cellRange(1, 1), [['a | b', 'x\ny'], ['', '007']]);
    if ('error' in result) throw new Error(result.error);
    const written = parseGfmTable(serializeGfmTable(result.table))!;
    expect(written.header).toEqual(['A', 'B', '']);
    expect(written.align).toEqual(['left', 'right', null]);
    expect(written.rows).toEqual([['1', '2', ''], ['3', 'a | b', 'x<br>y'], ['', '', '007']]);
    expect(written.attrs?.bg).toEqual(table.attrs?.bg);
    expect(Object.keys(written.attrs!.width)).toHaveLength(3);
  });

  it('pastes into the header when the selection starts there', () => {
    const result = pasteCellGrid(table, cellRange(-1, 0), [['Name', 'Code'], ['Tea', '07']]);
    expect(result).toMatchObject({ table: { header: ['Name', 'Code'], rows: [['Tea', '07'], ['3', '4']] } });
  });

  it('rejects the entire block if too large or uneven', () => {
    expect(pasteCellGrid(table, all, [['1', '2', '3']])).toEqual({ error: 'pasteSize' });
    expect(pasteCellGrid(table, all, [['1'], ['2', '3']])).toEqual({ error: 'pasteSize' });
  });

  it('preserves a merged cell and allows pasting next to it', () => {
    const merged = parseGfmTable('| A | B | C |\n| --- | --- | --- |\n| a || b |\n| ^^ || c |')!;
    expect(pasteCellGrid(merged, all, [['x']])).toEqual({ error: 'pasteMerged' });
    expect(pasteCellGrid(merged, cellRange(0, 2), [['y'], ['z']])).toMatchObject({ table: { rows: [['a', '', 'y'], ['^^', '', 'z']] } });
  });
});

describe('Chat messages on the clipboard', () => {
  it('distinguishes line breaks in a message from an Excel column', () => {
    const message = data('one\ntwo', '<div>one<br>two</div>');
    expect(clipboardGrid(message, true)).toEqual([['one\ntwo']]);
    expect(clipboardGrid(message, false)).toBeNull();
    expect(clipboardGrid(data('', '<span>list</span>', 'one\ntwo'), true)).toEqual([['one'], ['two']]);
  });

  it('reads HTML without a plain text copy and skips hidden elements', () => {
    const message = data('', '<div>Plan<br><b>for tomorrow</b></div><div>Done <img alt="👍"></div><script>1</script>');
    expect(clipboardText(message)).toBe('Plan\nfor tomorrow\nDone 👍');
    expect(clipboardGrid(message, true)).toEqual([['Plan\nfor tomorrow\nDone 👍']]);
  });
});
