import { describe, expect, it } from 'vitest';
import { bgClass, cellKey, columnLabel, formatTableAttrLine, isTableAttrLine, parseCellKey, parseTableAttrLine } from './markdownTable';

describe('markdownTable', () => {
  it('addresses the header as HA and the first body row as A1', () => {
    expect(cellKey(-1, 0)).toBe('HA');
    expect(cellKey(0, 0)).toBe('A1');
    expect(parseCellKey('HB')).toEqual({ row: -1, col: 1 });
    expect(columnLabel(26)).toBe('AA');
  });

  it('reads column names of up to three letters', () => {
    expect(parseCellKey('ZZZ1')).toEqual({ row: 0, col: 18_277 });
    expect(parseCellKey('HZZZ')).toEqual({ row: -1, col: 18_277 });
    expect(parseCellKey('AAAA1')).toBeNull();
    expect(parseCellKey('HAAAA')).toBeNull();
  });

  it('round-trips a metadata line', () => {
    const line = '[//]: # (folio-table: bg=A1:yellow,HB:gray; w=1:30%)';
    expect(isTableAttrLine(line)).toBe(true);
    const attrs = parseTableAttrLine(line)!;
    expect(attrs.bg).toEqual({ A1: 'yellow', HB: 'gray' });
    expect(formatTableAttrLine(attrs)).toBe('[//]: # (folio-table: bg=A1:yellow,HB:gray; w=1:30%)');
    expect(bgClass('teal')).toBe('folio-bg-teal');
  });
});
