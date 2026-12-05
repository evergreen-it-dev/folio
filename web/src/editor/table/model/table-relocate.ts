/**
 * Where a cell went when someone else changed the table (stage 4, step 9).
 *
 * The author has a cell open; a collaborator's edit arrives and the grid is
 * rebuilt. The cell's address `(row, col)` is only a position in the old table,
 * so it cannot be trusted after rows or columns were inserted or deleted before
 * it. This works out the cell's new address by comparing the table as it was
 * drawn with the table as it is now: pure, no editor.
 *
 * Rows are lined up first, then columns (over the rows that lined up). Lining up
 * is a longest common subsequence over exact content, so a row or column that
 * came or went does not shift the ones around it. What did not match is paired
 * with its counterpart in the same gap when both sides have the same number of
 * items (one cell of the row was edited: the row is not equal any more, but it is
 * the same row). The open cell's own row (column) gets two more chances when it
 * is left over in a gap of unequal sizes: it is found again by identical
 * content when that is unique (a moved row), or by the one new row that shares
 * at least half of its other cells with it AND is no better a match for any
 * other left-over old row (a row edited together with a change elsewhere; if a
 * neighbour fits that row better, it is the neighbour's). Rows are compared
 * after the columns were lined up, so a column that came or went in the same
 * write does not hide them.
 *
 * Never guessed, always gone (the draft must not land in another cell):
 *  - the table does not look like the same table: no body row keeps its
 *    written cells, in any order (a shared header proves nothing);
 *  - the open row (column) has identical twins, the count changed and the twins
 *    cannot be told apart: aligning the run of identical rows from the top and
 *    from the bottom of the table gives two different answers;
 *  - the cell is now covered by a merge: a merge marker is never overwritten.
 */
import { HEADER_ROW, isRowSpan } from './gfm-table';
import type { GfmTable } from './gfm-table';
import type { CellRef } from './table-nav';

export interface RelocatedCell extends CellRef {
  /** The cell's own markdown differs from what it held in the old table. */
  textChanged: boolean;
}

const SEP = '\u0000';

/**
 * For each old item, the index of the new item it is, or null when it is gone.
 * Items match by equal key; unmatched items between two matches are paired in
 * order when both sides have the same count.
 */
export function alignKeys(oldKeys: readonly string[], newKeys: readonly string[]): (number | null)[] {
  const n = oldKeys.length;
  const m = newKeys.length;
  const w = m + 1;
  const dp = new Uint32Array((n + 1) * w);
  for (let i = n - 1; i >= 0; i--) {
    for (let j = m - 1; j >= 0; j--) {
      dp[i * w + j] =
        oldKeys[i] === newKeys[j]
          ? dp[(i + 1) * w + j + 1] + 1
          : Math.max(dp[(i + 1) * w + j], dp[i * w + j + 1]);
    }
  }
  const out: (number | null)[] = new Array(n).fill(null);
  const gap = (fromOld: number, toOld: number, fromNew: number, toNew: number) => {
    if (toOld - fromOld !== toNew - fromNew) return;
    for (let k = 0; k < toOld - fromOld; k++) out[fromOld + k] = fromNew + k;
  };
  let i = 0;
  let j = 0;
  let lastOld = 0;
  let lastNew = 0;
  while (i < n && j < m) {
    if (oldKeys[i] === newKeys[j]) {
      gap(lastOld, i, lastNew, j);
      out[i] = j;
      i++;
      j++;
      lastOld = i;
      lastNew = j;
    } else if (dp[(i + 1) * w + j] >= dp[i * w + j + 1]) i++;
    else j++;
  }
  gap(lastOld, n, lastNew, m);
  return out;
}

/** Every row of a table with the header first: index 0 is the header, `r + 1` is body row `r`. */
const gridRows = (table: GfmTable): string[][] => [table.header, ...table.rows];

const key = (cells: readonly string[]): string => cells.join(SEP);

/**
 * Two rows of one table at different times: more than half of the written cells
 * of the shorter are, as a multiset, written cells of the longer (a column came,
 * went or moved; a cell was edited; the row is identical). A row with nothing
 * written says nothing.
 */
function related(a: readonly string[], b: readonly string[]): boolean {
  const [short, long] = a.length <= b.length ? [a, b] : [b, a];
  const pool = new Map<string, number>();
  for (const cell of long) pool.set(cell, (pool.get(cell) ?? 0) + 1);
  let written = 0;
  let shared = 0;
  for (const cell of short) {
    if (cell === '') continue;
    written++;
    const left = pool.get(cell) ?? 0;
    if (left === 0) continue;
    pool.set(cell, left - 1);
    shared++;
  }
  return shared > 0 && shared * 2 > written;
}

/** How many written cells two items have in common, place by place. */
function score(a: readonly string[], b: readonly string[]): number {
  return a.reduce((n, cell, i) => (cell !== '' && b[i] === cell ? n + 1 : n), 0);
}

/**
 * Twins: item `open` has identical items next to it and the number of items
 * changed. Lines the run of identical items up from the top and from the
 * bottom; the item is followed only when both ways give the same place.
 * Returns undefined when this is not a twin case at all.
 */
function followTwin(before: string[][], after: string[][], open: number): number | null | undefined {
  const openKey = key(before[open]);
  const twins = before.filter((item) => key(item) === openKey).length;
  if (twins < 2 || before.length === after.length) return undefined;
  let start = open;
  while (start > 0 && key(before[start - 1]) === openKey) start--;
  let end = open;
  while (end < before.length - 1 && key(before[end + 1]) === openKey) end++;
  if (end - start + 1 !== twins) return null; // twins apart from each other
  const same = (a: number, b: number) => key(before[a]) === key(after[b] ?? []);
  const above = Array.from({ length: start }, (_, i) => i).every((i) => same(i, i));
  const below = Array.from({ length: before.length - 1 - end }, (_, i) => i).every((i) =>
    same(before.length - 1 - i, after.length - 1 - i),
  );
  const fromTop = above ? open : null;
  const fromBottom = below ? after.length - 1 - (before.length - 1 - open) : null;
  const pick = fromTop !== null && fromBottom !== null ? (fromTop === fromBottom ? fromTop : null) : (fromTop ?? fromBottom);
  return pick !== null && pick >= 0 && key(after[pick] ?? []) === openKey ? pick : null;
}

/**
 * Where item `open` of `before` went in `after` (items are rows or columns as
 * lists of cells), or null. `skip` is the index inside an item that is the open
 * cell itself, which an edit may have changed and which tells nothing.
 */
function followItem(before: string[][], after: string[][], open: number, skip: number): number | null {
  const twin = followTwin(before, after, open);
  if (twin !== undefined) return twin;

  const map = alignKeys(before.map(key), after.map(key));
  const mapped = map[open];
  if (mapped !== null) return mapped;

  const taken = new Set(map.filter((to): to is number => to !== null));
  const free = after.map((_, i) => i).filter((i) => !taken.has(i));
  const openKey = key(before[open]);

  // The same content, once on each side: the item was moved.
  const twinsBefore = before.filter((item, i) => map[i] === null && key(item) === openKey).length;
  const same = free.filter((i) => key(after[i]) === openKey);
  if (twinsBefore === 1 && same.length === 1) return same[0];

  // One new item that keeps at least half of what the open one held, and that
  // no other left-over old item resembles at least as much.
  const near = free.filter((i) => {
    let shared = 0;
    let of = 0;
    before[open].forEach((cell, c) => {
      if (c === skip || cell === '') return;
      of++;
      // A value repeated in its column (Alice, Open) says nothing about which row this is.
      const repeated = before.filter((item) => item[c] === cell).length > 1;
      if (!repeated && after[i][c] === cell) shared++;
    });
    return shared > 0 && shared * 2 >= of;
  });
  if (near.length !== 1) return null;
  const mine = score(before[open], after[near[0]]);
  const rival = before.some((item, i) => i !== open && map[i] === null && score(item, after[near[0]]) >= mine);
  return rival ? null : near[0];
}

/**
 * The new address of the cell `ref` of `before` in `after`, or null when its
 * row or column was removed or cannot be told (see the top of this file). The
 * header stays the header.
 */
export function relocateCell(before: GfmTable, after: GfmTable, ref: CellRef): RelocatedCell | null {
  const oldRows = gridRows(before);
  const newRows = gridRows(after);

  // The same table? Some body row still holds what it held (the header alone
  // does not say: another table may share it); 
  // A fresh table, every body cell blank, has no row to go by: the same header
  // and column count are the table.
  const blankBody = before.rows.every((cells) => cells.every((cell) => cell === ''));
  const sameTable = blankBody
    ? key(before.header) === key(after.header)
    : before.rows.some((a) => after.rows.some((b) => related(a, b)));
  if (!sameTable) return null;

  const across = (rows: string[][], count: number, pairs: Array<[number, number]>, index: 0 | 1) =>
    Array.from({ length: count }, (_, col) => pairs.map((pair) => rows[pair[index]]?.[col] ?? ''));

  // Columns first, over the rows that line up as they are: the header and the
  // rows that are identical or edited in place.
  const rough = alignKeys(before.rows.map(key), after.rows.map(key));
  const roughPairs: Array<[number, number]> = [[0, 0]];
  rough.forEach((to, from) => to !== null && roughPairs.push([from + 1, to + 1]));
  const colOf = alignKeys(
    across(oldRows, before.header.length, roughPairs, 0).map(key),
    across(newRows, after.header.length, roughPairs, 1).map(key),
  );
  const openPairs = roughPairs.findIndex(([from]) => from === (ref.row === HEADER_ROW ? 0 : ref.row + 1));
  const newCol = followItem(
    across(oldRows, before.header.length, roughPairs, 0),
    across(newRows, after.header.length, roughPairs, 1),
    ref.col,
    openPairs,
  );
  if (newCol === null) return null;
  colOf[ref.col] = newCol;

  // Rows next, on the columns that exist on both sides, in the old order.
  const kept = colOf.map((to, from) => ({ from, to })).filter((c): c is { from: number; to: number } => c.to !== null);
  const oldSeen = oldRows.map((cells) => kept.map((c) => cells[c.from] ?? ''));
  const newSeen = newRows.map((cells) => kept.map((c) => cells[c.to] ?? ''));
  const seenCol = kept.findIndex((c) => c.from === ref.col);

  const oldRow = ref.row === HEADER_ROW ? 0 : ref.row + 1;
  let newRow: number;
  if (ref.row === HEADER_ROW) newRow = 0;
  else {
    const found = followItem(oldSeen.slice(1), newSeen.slice(1), ref.row, seenCol);
    if (found === null) return null;
    newRow = found + 1;
  }

  const was = oldRows[oldRow]?.[ref.col] ?? '';
  const is = newRows[newRow]?.[newCol] ?? '';
  // A cell covered by a merge holds a marker, not text: never written over.
  if (isRowSpan(is) || after.spanLeft?.[newRow]?.[newCol]) return null;
  return { row: newRow === 0 ? HEADER_ROW : newRow - 1, col: newCol, textChanged: was !== is };
}
