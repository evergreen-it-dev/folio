import { describe, expect, it } from 'vitest';
import { cellSelectionInSource, tableCellSpans } from './table-cell-comment';

const TABLE = ['| Name | Notes |', '| --- | :---: |', '| Ann | first \\| x |', '| Bob | first line<br>first again |'].join('\n');

describe('tableCellSpans', () => {
  it('numbers the header -1 and finds each cell\'s trimmed segment', () => {
    const spans = tableCellSpans(TABLE);
    const text = (row: number, col: number) => {
      const s = spans.find((x) => x.row === row && x.col === col)!;
      return TABLE.slice(s.from, s.to);
    };
    expect(text(-1, 0)).toBe('Name');
    expect(text(-1, 1)).toBe('Notes');
    expect(text(0, 0)).toBe('Ann');
    expect(text(1, 1)).toBe('first line<br>first again');
    expect(spans).toHaveLength(6);
  });

  it('skips metadata lines before the table and a legacy one in the body', () => {
    const meta = '[//]: # (folio-table: width=1:120px)';
    const source = [meta, '| a | b |', '| --- | --- |', meta, '| 1 | 2 |'].join('\n');
    const spans = tableCellSpans(source);
    const s = spans.find((x) => x.row === 0 && x.col === 1)!;
    expect(source.slice(s.from, s.to)).toBe('2');
  });
});

describe('cellSelectionInSource', () => {
  it('maps a selection to its range, taking the n-th occurrence counted in the editor text', () => {
    const value = 'first line\nfirst again';
    // The second "first" sits on the second editor line.
    const at = cellSelectionInSource(TABLE, { row: 1, col: 1 }, value, 11, 16)!;
    expect(TABLE.slice(at.from, at.to)).toBe('first');
    expect(at.from).toBe(TABLE.lastIndexOf('first'));
  });

  it('refuses a multi-line selection, a blank one and text that is not in the document', () => {
    expect(cellSelectionInSource(TABLE, { row: 1, col: 1 }, 'first line\nfirst again', 0, 16)).toBeNull();
    expect(cellSelectionInSource(TABLE, { row: 0, col: 0 }, 'Ann ', 3, 4)).toBeNull();
    expect(cellSelectionInSource(TABLE, { row: 0, col: 0 }, 'Anne', 0, 4)).toBeNull();
  });
});
