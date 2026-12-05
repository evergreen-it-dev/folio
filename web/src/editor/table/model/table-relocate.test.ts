import { describe, expect, it } from 'vitest';
import {
  HEADER_ROW,
  deleteColumn,
  deleteRow,
  insertColumn,
  insertRow,
  mergeRange,
  moveColumn,
  parseGfmTable,
  setCell,
  type GfmTable,
} from './gfm-table';
import { alignKeys, relocateCell } from './table-relocate';

const table = (rows: string[]): GfmTable => parseGfmTable(rows.join('\n'))!;
const T = table([
  '| h0 | h1 | h2 |',
  '| --- | --- | --- |',
  '| a0 | a1 | a2 |',
  '| b0 | b1 | b2 |',
  '| c0 | c1 | c2 |',
]);
const at = (row: number, col: number) => ({ row, col });
const to = (next: GfmTable, row = 1, col = 1) => relocateCell(T, next, at(row, col));

describe('alignKeys', () => {
  it('maps equal items and drops the missing one', () => {
    expect(alignKeys(['a', 'b', 'c'], ['a', 'c'])).toEqual([0, null, 1]);
    expect(alignKeys(['a', 'c'], ['a', 'b', 'c'])).toEqual([0, 2]);
  });
  it('pairs a changed item with its replacement when the gap has equal sizes', () => {
    expect(alignKeys(['a', 'b', 'c'], ['a', 'X', 'c'])).toEqual([0, 1, 2]);
  });
  it('does not guess when the gap sizes differ', () => {
    expect(alignKeys(['a', 'b', 'c'], ['a', 'X', 'Y', 'c'])).toEqual([0, null, 3]);
  });
});

describe('relocateCell', () => {
  it('an unchanged table keeps the cell where it was', () => {
    expect(to(T)).toEqual({ row: 1, col: 1, textChanged: false });
  });
  it('another cell edited: the cell stays', () => {
    expect(to(setCell(T, 0, 0, 'X'))).toEqual({ row: 1, col: 1, textChanged: false });
    expect(to(setCell(T, 1, 2, 'X'))).toEqual({ row: 1, col: 1, textChanged: false });
    expect(to(setCell(T, HEADER_ROW, 1, 'X'))).toEqual({ row: 1, col: 1, textChanged: false });
  });
  it('the cell itself edited: it stays and is reported as changed', () => {
    expect(to(setCell(T, 1, 1, 'X'))).toEqual({ row: 1, col: 1, textChanged: true });
  });
  it('a row inserted above moves it down, below leaves it', () => {
    expect(to(insertRow(T, -1))).toMatchObject({ row: 2, col: 1 });
    expect(to(insertRow(T, 0))).toMatchObject({ row: 2, col: 1 });
    expect(to(insertRow(T, 1))).toMatchObject({ row: 1, col: 1 });
  });
  it('a column inserted left moves it right, right of it leaves it', () => {
    expect(to(insertColumn(T, -1))).toMatchObject({ row: 1, col: 2 });
    expect(to(insertColumn(T, 0))).toMatchObject({ row: 1, col: 2 });
    expect(to(insertColumn(T, 1))).toMatchObject({ row: 1, col: 1 });
  });
  it('a row deleted above moves it up, its own row is gone', () => {
    expect(to(deleteRow(T, 0))).toMatchObject({ row: 0, col: 1 });
    expect(to(deleteRow(T, 1))).toBeNull();
    expect(to(deleteRow(T, 2))).toMatchObject({ row: 1, col: 1 });
  });
  it('a column deleted left moves it left, its own column is gone', () => {
    expect(to(deleteColumn(T, 0))).toMatchObject({ row: 1, col: 0 });
    expect(to(deleteColumn(T, 1))).toBeNull();
    expect(to(deleteColumn(T, 2))).toMatchObject({ row: 1, col: 1 });
  });
  it('the header stays the header', () => {
    expect(relocateCell(T, insertRow(T, -1), at(HEADER_ROW, 2))).toEqual({ row: HEADER_ROW, col: 2, textChanged: false });
    expect(relocateCell(T, insertColumn(T, -1), at(HEADER_ROW, 0))).toMatchObject({ row: HEADER_ROW, col: 1 });
  });
  it('a row edit plus an untouched neighbour row still lines up', () => {
    expect(to(setCell(insertRow(T, -1), 1, 0, 'X'))).toMatchObject({ row: 2, col: 1 });
  });
  it('another table of the same shape is not followed into', () => {
    const other = table(['| p | q | r |', '| --- | --- | --- |', '| p0 | p1 | p2 |', '| q0 | q1 | q2 |', '| r0 | r1 | r2 |']);
    expect(to(other)).toBeNull();
  });
  it('a row edited together with a deletion elsewhere is still found', () => {
    expect(to(deleteRow(setCell(T, 1, 2, 'X'), 2))).toMatchObject({ row: 1, col: 1 });
  });
  it('a moved row is found by its content', () => {
    const moved = { ...T, rows: [T.rows[0], T.rows[2], T.rows[1]] };
    expect(to(moved)).toMatchObject({ row: 2, col: 1 });
  });
  it('identical rows plus a changed row count: gone', () => {
    const blanks = table(['| h0 | h1 | h2 |', '| --- | --- | --- |', '| a | b | c |', '|  |  |  |', '|  |  |  |']);
    expect(relocateCell(blanks, deleteRow(blanks, 1), at(1, 0))).toBeNull();
    expect(relocateCell(blanks, setCell(blanks, 0, 0, 'X'), at(1, 0))).toMatchObject({ row: 1, col: 0 });
  });
  it('a similar neighbour row is not mistaken for the open one', () => {
    const tasks = table(['| who | task | state |', '| --- | --- | --- |', '| Alice | task1 | Open |', '| Alice | task2 | Open |', '| Bob | task3 | Open |']);
    const next = setCell(deleteRow(tasks, 0), 0, 2, 'Done');
    expect(relocateCell(tasks, next, at(0, 1))).toBeNull();
    expect(relocateCell(tasks, next, at(1, 0))).toMatchObject({ row: 0, col: 0 });
  });
  it('a column insert and a row delete in one write still find the row', () => {
    expect(to(deleteRow(insertColumn(T, -1), 2))).toMatchObject({ row: 1, col: 2 });
  });
  it('a cell that became part of a merge is gone', () => {
    expect(to(mergeRange(T, { top: 0, left: 1, bottom: 1, right: 1 }))).toBeNull();
    expect(to(mergeRange(T, { top: 1, left: 0, bottom: 1, right: 1 }))).toBeNull();
  });
  it('a moved column is found', () => {
    expect(to(moveColumn(T, 1, 0))).toMatchObject({ row: 1, col: 0 });
  });
  it('twins: appended or inserted among identical rows cannot be told, so gone; a count that did not change is fine', () => {
    const blanks = table(['| h0 | h1 | h2 |', '| --- | --- | --- |', '| a | b | c |', '|  |  |  |', '|  |  |  |', '|  |  |  |']);
    expect(relocateCell(blanks, insertRow(blanks, 2), at(1, 0))).toBeNull();
    expect(relocateCell(blanks, setCell(blanks, 0, 0, 'X'), at(2, 0))).toMatchObject({ row: 2, col: 0 });
  });
});
