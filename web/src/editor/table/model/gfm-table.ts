/**
 * GFM table model: parse pipe rows into a grid, mutate it, serialise it back to
 * markdown. Entirely pure — the editable grid widget owns no state of its own,
 * it just reads the document, applies one of these transforms and writes the
 * whole table back as a single text edit.
 *
 * Round 17 gives the model a second layer: cells merged across columns (tight
 * `||`) and rows (`^^`), plus the `[//]: # (folio-table: …)` metadata line that
 * carries cell backgrounds and column widths. The *syntax* of both lives in
 * markdown/tableSyntax.ts, which the reading renderer shares verbatim; this
 * file only knows how to edit it. Both extras are optional on `GfmTable`:
 * absent means "an ordinary table", which is what a table without a metadata
 * line and without merges parses back to — so nothing downstream has to care.
 */

import { HIGHLIGHT_ATTR_SOURCE } from '@shared/highlightAttr';
import { parseCellBlockLine, serializeCellBlock } from '@shared/cellBlocks';
import {
  EMPTY_ATTRS,
  ROW_SPAN,
  cellKey as attrCellKey,
  cloneAttrs,
  computeLayout,
  fitRow,
  formatCellLines,
  formatTableAttrLine,
  hasAttrs,
  isDelimiterRow as isDelimiterCells,
  isRowSpan,
  isTableAttrLine,
  parseCellKey,
  parseTableAttrLine,
  splitPipeRow,
  unescapeTableCell,
  type BgToken,
  type CellBox,
  type CellLine as ListLine,
  type TableAttrs,
  type TableDisplay,
  type TableLayout,
} from '../../../markdown/tableSyntax';
import { parseStatusAttrs, resolveStatusColor, unescapeStatusLabel } from '@shared/status';

export type { BgToken, CellBox, TableAttrs, TableDisplay, TableLayout };
export { BG_TOKENS, ROW_SPAN, isRowSpan } from '../../../markdown/tableSyntax';

export type ColumnAlign = 'left' | 'center' | 'right' | null;

export interface GfmTable {
  header: string[];
  align: ColumnAlign[];
  rows: string[][];
  /**
   * Round 17, colspan layer: `spanLeft[r][c]` is true when that cell continues
   * the one to its left. Row 0 is the header, `r + 1` matches `rows[r]`.
   * Undefined when the table has no merged columns at all.
   */
  spanLeft?: boolean[][];
  /** Round 17: the metadata line's contents. Undefined when there is none. */
  attrs?: TableAttrs;
}

/** Row index used to address the header row in cell operations. */
export const HEADER_ROW = -1;

/** Grid row (header = 0) for a cell row (header = HEADER_ROW). */
const gridRow = (row: number): number => row + 1;

const ESCAPABLE = /[\\`*_~[\]()|]/;

export { unescapeTableCell as unescapeCell };

/**
 * Cell text → its place in a pipe row. A pipe needs the `\|` escape unless a
 * backslash already escapes it: after an odd run of backslashes the pipe is
 * written as it is (`x \| y` stays `x \| y`; the old blanket escape wrote
 * `x \\| y`, whose `\\` pair left the pipe bare and split the cell in two).
 * After an even run (`\\|`, an escaped backslash then a real pipe) it gets one.
 */
export function escapeCell(text: string): string {
  return text
    .replace(/(\\*)\|/g, (_all, slashes: string) => (slashes.length % 2 === 1 ? `${slashes}|` : `${slashes}\\|`))
    .replace(/\r?\n/g, ' ');
}

/** Display-time unescaping: here `\*` really does mean a literal asterisk. */
function unescapeInline(text: string): string {
  let out = '';
  for (let i = 0; i < text.length; i++) {
    if (text[i] === '\\' && i + 1 < text.length && ESCAPABLE.test(text[i + 1])) {
      out += text[++i];
    } else {
      out += text[i];
    }
  }
  return out;
}

/**
 * Split one table line into trimmed, unescaped cells. Leading/trailing pipes are
 * optional in GFM; `\|` inside a cell is content, not a separator. The colspan
 * layer (which of those cells are tight continuations) comes from
 * `splitPipeRow` — see tableSyntax.ts.
 */
export function splitTableRow(line: string): string[] {
  return splitPipeRow(line).cells;
}

export function isDelimiterRow(cells: string[]): boolean {
  return isDelimiterCells(cells);
}

function alignOf(cell: string): ColumnAlign {
  const left = cell.startsWith(':');
  const right = cell.endsWith(':');
  if (left && right) return 'center';
  if (left) return 'left';
  if (right) return 'right';
  return null;
}

const fit = fitRow;

/* ------------------------------------------------------------- span layer -- */

/** The colspan layer as a full matrix, header first. Never shared. */
export function spanMatrix(table: GfmTable): boolean[][] {
  const width = table.header.length;
  const source = table.spanLeft ?? [];
  const out: boolean[][] = [];
  for (let r = 0; r < table.rows.length + 1; r++) out.push(fit(source[r] ?? [], width, false));
  return normalizeSpans(out);
}

/** A continuation can never be the first column — that is not a cell at all. */
function normalizeSpans(spans: boolean[][]): boolean[][] {
  for (const row of spans) if (row.length > 0) row[0] = false;
  return spans;
}

function anySpan(spans: readonly (readonly boolean[])[]): boolean {
  return spans.some((row) => row.some(Boolean));
}

/** Cell texts as one matrix, header first — the shape `computeLayout` wants. */
export function cellMatrix(table: GfmTable): string[][] {
  const width = table.header.length;
  return [fit(table.header, width, ''), ...table.rows.map((row) => fit(row, width, ''))];
}

/** The HTML-shaped grid: which cell is drawn where, and how far it reaches. */
export function tableLayout(table: GfmTable): TableLayout {
  return computeLayout(cellMatrix(table), spanMatrix(table));
}

/** The box covering a cell — the cell itself when nothing is merged. */
export function boxAt(layout: TableLayout, row: number, col: number): CellBox | null {
  return layout.grid[gridRow(row)]?.[col] ?? null;
}

export function attrsOf(table: GfmTable): TableAttrs {
  return table.attrs ?? EMPTY_ATTRS;
}

/** Background token of one cell, or null. */
export function cellBg(table: GfmTable, row: number, col: number): BgToken | null {
  return attrsOf(table).bg[attrCellKey(row, col)] ?? null;
}

/** Column widths keyed by 0-based column, only where one is set. */
export function columnWidths(table: GfmTable): Map<number, string> {
  const out = new Map<number, string>();
  for (const [key, value] of Object.entries(attrsOf(table).width)) {
    const col = Number(key) - 1;
    if (col >= 0 && col < table.header.length) out.set(col, value);
  }
  return out;
}

/* ----------------------------------------------------------------- parse -- */

/**
 * Parse a whole table block, metadata line included. Returns null when the text
 * isn't a GFM table.
 *
 * Two placements of the metadata line are accepted: our own (above the table,
 * usually with a blank line between) and the DEV-PLAN's original one (directly
 * under the header delimiter). The second is read but never written — inside
 * the table body that line is a *row* to every GFM parser, so keeping it there
 * would break the iron compatibility rule. The next edit rewrites it in place.
 */
export function parseGfmTable(source: string): GfmTable | null {
  const raw = source.split('\n');
  let attrs: TableAttrs | null = null;

  let head = 0;
  while (head < raw.length) {
    const line = raw[head];
    if (line.trim() === '') {
      head++;
      continue;
    }
    const parsed = parseTableAttrLine(line);
    if (!parsed) break;
    attrs = mergeAttrs(attrs, parsed);
    head++;
  }

  const lines = raw.slice(head).filter((line) => line.trim() !== '');
  if (lines.length < 2) return null;

  const header = splitPipeRow(lines[0]);
  const delimiter = splitPipeRow(lines[1]);
  if (!isDelimiterCells(delimiter.cells)) return null;

  const width = Math.max(header.cells.length, delimiter.cells.length);
  const body: string[][] = [];
  const spans: boolean[][] = [fit(header.spanLeft, width, false)];

  for (const line of lines.slice(2)) {
    // Legacy placement: a metadata line sitting in the body. Read it, drop the
    // row — it is metadata, not data.
    const inline = parseTableAttrLine(line);
    if (inline && isTableAttrLine(line)) {
      attrs = mergeAttrs(attrs, inline);
      continue;
    }
    const row = splitPipeRow(line);
    body.push(fit(row.cells, width, ''));
    spans.push(fit(row.spanLeft, width, false));
  }

  const table: GfmTable = {
    header: fit(header.cells, width, ''),
    align: fit(delimiter.cells.map(alignOf), width, null),
    rows: body,
  };
  return finish(table, spans, attrs ?? EMPTY_ATTRS);
}

function mergeAttrs(base: TableAttrs | null, next: TableAttrs): TableAttrs {
  if (!base) return next;
  return {
    bg: { ...base.bg, ...next.bg },
    width: { ...base.width, ...next.width },
    ...(next.layout ?? base.layout ? { layout: next.layout ?? base.layout } : {}),
    ...(next.display ?? base.display ? { display: next.display ?? base.display } : {}),
  };
}

/** Attach the two optional layers, dropping them when they say nothing. */
function finish(table: GfmTable, spans: boolean[][], attrs: TableAttrs): GfmTable {
  const normalised = normalizeSpans(spans);
  if (anySpan(normalised)) table.spanLeft = normalised;
  else delete table.spanLeft;
  if (hasAttrs(attrs)) table.attrs = attrs;
  else delete table.attrs;
  return table;
}

/* ------------------------------------------------------------- serialize -- */

function delimiterCell(align: ColumnAlign, width: number): string {
  const size = Math.max(3, width);
  switch (align) {
    case 'left':
      return `:${'-'.repeat(size - 1)}`;
    case 'right':
      return `${'-'.repeat(size - 1)}:`;
    case 'center':
      return `:${'-'.repeat(size - 2)}:`;
    default:
      return '-'.repeat(size);
  }
}

/**
 * Render the grid back to markdown, padded so the raw source stays readable.
 *
 * A merged cell is written the MultiMarkdown way — the continuation columns
 * become *tight* pipes (`| Header |||`), which is what distinguishes a span
 * from a genuinely empty cell. The metadata line, when there is one, goes above
 * the table with a blank line after it: the one placement every GFM parser
 * treats as an invisible link reference definition (see tableSyntax.ts).
 */
export function serializeGfmTable(table: GfmTable): string {
  const width = table.header.length;
  const spans = spanMatrix(table);
  const escapedHeader = table.header.map(escapeCell);
  const escapedRows = table.rows.map((row) => fit(row, width, '').map(escapeCell));

  const widths: number[] = [];
  for (let col = 0; col < width; col++) {
    // A cell that reaches across columns must not stretch the one it starts in.
    const spanning = (row: number) => col + 1 < width && spans[row][col + 1];
    let max = spanning(0) ? 3 : Math.max(3, escapedHeader[col]?.length ?? 0);
    escapedRows.forEach((row, index) => {
      if (spans[index + 1][col] || spanning(index + 1)) return;
      max = Math.max(max, row[col].length);
    });
    widths.push(max);
  }

  const line = (cells: string[], spanRow: boolean[]) => {
    let out = '|';
    for (let col = 0; col < width; col++) {
      if (spanRow[col]) {
        out += '|';
        continue;
      }
      out += ` ${cells[col].padEnd(widths[col])} |`;
    }
    return out;
  };

  const none = new Array<boolean>(width).fill(false);
  const body = [
    line(escapedHeader, spans[0]),
    line(
      table.align.map((align, col) => delimiterCell(align, widths[col])),
      none,
    ),
    ...escapedRows.map((row, index) => line(row, spans[index + 1])),
  ].join('\n');

  const attrLine = formatTableAttrLine(attrsOf(table));
  return attrLine ? `${attrLine}\n\n${body}` : body;
}

/* ------------------------------------------------------------------ edits -- */

const clone = (table: GfmTable): GfmTable => {
  const next: GfmTable = {
    header: [...table.header],
    align: [...table.align],
    rows: table.rows.map((row) => [...row]),
  };
  if (table.spanLeft) next.spanLeft = table.spanLeft.map((row) => [...row]);
  if (table.attrs) next.attrs = cloneAttrs(table.attrs);
  return next;
};

/** Rewrite the metadata line's row/column references after a structural edit. */
function remapAttrs(
  attrs: TableAttrs,
  mapRow: (row: number) => number | null,
  mapCol: (col: number) => number | null,
): TableAttrs {
  const next: TableAttrs = { bg: {}, width: {} };
  if (attrs.layout) next.layout = attrs.layout;
  if (attrs.display) next.display = attrs.display;
  for (const [key, token] of Object.entries(attrs.bg)) {
    const ref = parseCellKey(key);
    if (!ref) continue;
    const row = mapRow(ref.row);
    const col = mapCol(ref.col);
    if (row === null || col === null) continue;
    next.bg[attrCellKey(row, col)] = token;
  }
  for (const [key, value] of Object.entries(attrs.width)) {
    const col = mapCol(Number(key) - 1);
    if (col === null) continue;
    next.width[col + 1] = value;
  }
  return next;
}

const same = (n: number): number => n;

const PERCENT_WIDTH = /^(\d+(?:\.\d+)?)%$/;

/** A percentage the metadata line will accept back (`validWidth`: 1…100). */
const clampPercent = (value: number): number => Math.min(100, Math.max(1, Math.round(value)));

/**
 * Keep a column-width map covering EVERY column after an insert.
 *
 * The widths are percentages of the table's width, so a map that names every
 * column except the new one hands the newcomer whatever is left of 100% —
 * nothing. The column is in the file and in the grid, and invisible: from the
 * author's chair that is indistinguishable from the `+` having done nothing at
 * all. The fresh column takes an even share and the rest are rescaled, which
 * keeps their proportions to each other and the map complete (a half-specified
 * map is what round 17 set out to stop writing in the first place).
 *
 * `at` is the new column's 0-based index; `count` the width AFTER the insert.
 * A map that never covered the whole table is left alone — it was not a layout
 * and inventing one from it would be guessing.
 */
function widenWidths(attrs: TableAttrs, at: number, count: number): void {
  const others: number[] = [];
  for (let col = 1; col <= count; col++) {
    if (col === at + 1) continue;
    if (attrs.width[col] === undefined) return;
    others.push(col);
  }
  if (others.length === 0) return;

  const percents = others.map((col) => PERCENT_WIDTH.exec(attrs.width[col])?.[1]);
  if (percents.some((value) => value === undefined)) {
    // `px` (or a mix): nothing has to add up to anything, so the newcomer just
    // matches the column it was inserted beside.
    attrs.width[at + 1] = attrs.width[at === 0 ? 2 : at];
    return;
  }

  const share = 100 / count;
  const total = percents.reduce((sum, value) => sum + Number(value), 0) || 100;
  const scale = (100 - share) / total;
  others.forEach((col, index) => {
    attrs.width[col] = `${clampPercent(Number(percents[index]) * scale)}%`;
  });
  attrs.width[at + 1] = `${clampPercent(share)}%`;
}

function rewrite(
  table: GfmTable,
  build: (draft: {
    header: string[];
    align: ColumnAlign[];
    rows: string[][];
    spans: boolean[][];
    attrs: TableAttrs;
  }) => void,
): GfmTable {
  const next = clone(table);
  const draft = {
    header: next.header,
    align: next.align,
    rows: next.rows,
    spans: spanMatrix(table),
    attrs: cloneAttrs(attrsOf(table)),
  };
  build(draft);
  next.header = draft.header;
  next.align = draft.align;
  next.rows = draft.rows;
  return finish(next, draft.spans, draft.attrs);
}

/** `row === HEADER_ROW` addresses the header. Out-of-range writes are ignored. */
export function setCell(table: GfmTable, row: number, col: number, value: string): GfmTable {
  if (col < 0 || col >= table.header.length) return table;
  if (row !== HEADER_ROW && (row < 0 || row >= table.rows.length)) return table;
  return rewrite(table, (draft) => {
    if (row === HEADER_ROW) draft.header[col] = value;
    else draft.rows[row][col] = value;
    // Typing into a continuation cell makes it a cell again.
    if (value !== '') draft.spans[gridRow(row)][col] = false;
  });
}

export function insertRow(table: GfmTable, afterRow: number): GfmTable {
  const at = Math.min(Math.max(afterRow + 1, 0), table.rows.length);
  return rewrite(table, (draft) => {
    const cells = new Array<string>(draft.header.length).fill('');
    const spans = new Array<boolean>(draft.header.length).fill(false);
    // Inserting inside a merged cell extends it across its full width.
    if (at > 0 && table.rows[at]?.some(isRowSpan)) {
      const layout = tableLayout(table);
      for (const box of new Set(layout.grid[gridRow(at)])) {
        if (box.row >= gridRow(at)) continue;
        cells[box.col] = ROW_SPAN;
        for (let i = 1; i < box.colSpan; i++) spans[box.col + i] = true;
      }
    }
    draft.rows.splice(at, 0, cells);
    draft.spans.splice(gridRow(at), 0, spans);
    draft.attrs = remapAttrs(draft.attrs, (row) => (row >= at ? row + 1 : row), same);
  });
}

export function insertColumn(table: GfmTable, afterCol: number): GfmTable {
  const at = Math.min(Math.max(afterCol + 1, 0), table.header.length);
  return rewrite(table, (draft) => {
    draft.header.splice(at, 0, '');
    draft.align.splice(at, 0, null);
    for (const row of draft.rows) row.splice(at, 0, '');
    for (const row of draft.spans) {
      // Inserting inside a horizontal merge widens it instead of splitting it.
      row.splice(at, 0, at < row.length ? row[at] : false);
    }
    draft.attrs = remapAttrs(draft.attrs, same, (col) => (col >= at ? col + 1 : col));
    widenWidths(draft.attrs, at, draft.header.length);
  });
}

export function deleteRow(table: GfmTable, row: number): GfmTable {
  if (row < 0 || row >= table.rows.length) return table;
  return rewrite(table, (draft) => {
    const below = draft.rows[row + 1];
    // A `^^` under the row being removed would silently re-merge with whatever
    // ends up above it; hand it the departing row's text instead.
    if (below?.some(isRowSpan)) {
      const layout = tableLayout(table);
      below.forEach((cell, col) => {
        if (isRowSpan(cell) && boxAt(layout, row + 1, col)?.row === gridRow(row)) below[col] = draft.rows[row][col];
      });
    }
    draft.rows.splice(row, 1);
    draft.spans.splice(gridRow(row), 1);
    draft.attrs = remapAttrs(
      draft.attrs,
      (at) => (at === row ? null : at > row ? at - 1 : at),
      same,
    );
  });
}

/** The last column can't be removed — a table needs at least one. */
export function deleteColumn(table: GfmTable, col: number): GfmTable {
  if (col < 0 || col >= table.header.length || table.header.length <= 1) return table;
  return rewrite(table, (draft) => {
    const cells = [draft.header, ...draft.rows];
    draft.spans.forEach((row, i) => {
      // The first remaining cell in the merge inherits its contents.
      if (!row[col] && row[col + 1]) {
        row[col + 1] = false;
        cells[i][col + 1] = cells[i][col];
      }
      cells[i].splice(col, 1);
      row.splice(col, 1);
    });
    draft.align.splice(col, 1);
    draft.attrs = remapAttrs(draft.attrs, same, (at) =>
      at === col ? null : at > col ? at - 1 : at,
    );
  });
}

const ALIGN_CYCLE: ColumnAlign[] = [null, 'left', 'center', 'right'];

export function cycleAlign(table: GfmTable, col: number): GfmTable {
  if (col < 0 || col >= table.align.length) return table;
  const next = clone(table);
  const at = ALIGN_CYCLE.indexOf(next.align[col]);
  next.align[col] = ALIGN_CYCLE[(at + 1) % ALIGN_CYCLE.length];
  return next;
}

/** Set one column's alignment outright — what the column handle's menu does. */
export function setAlign(table: GfmTable, col: number, align: ColumnAlign): GfmTable {
  if (col < 0 || col >= table.align.length || table.align[col] === align) return table;
  const next = clone(table);
  next.align[col] = align;
  return next;
}

function permutation(width: number, from: number, to: number): number[] {
  const order = Array.from({ length: width }, (_, i) => i);
  order.splice(to, 0, ...order.splice(from, 1));
  // order[newIndex] = oldIndex — invert it into oldIndex -> newIndex.
  const map = new Array<number>(width);
  order.forEach((old, index) => (map[old] = index));
  return map;
}

/**
 * Move a whole column (header cell, alignment and every body cell) to another
 * index — the write behind dragging a column handle. `to` is the index the
 * column ends up at *after* it has been lifted out, which is what a drop
 * target between two columns means.
 */
export function moveColumn(table: GfmTable, from: number, to: number): GfmTable {
  const width = table.header.length;
  if (from < 0 || from >= width) return table;
  const target = Math.min(Math.max(to, 0), width - 1);
  if (target === from) return table;

  return rewrite(table, (draft) => {
    const move = <T,>(values: T[]) => values.splice(target, 0, ...values.splice(from, 1));
    move(draft.header);
    move(draft.align);
    for (const row of draft.rows) move(row);
    for (const row of draft.spans) move(row);
    const map = permutation(width, from, target);
    draft.attrs = remapAttrs(draft.attrs, same, (col) => map[col] ?? col);
  });
}

/**
 * Move a row the same way — used by the row handle's menu, where "move up" is
 * the one structural edit the pipe syntax cannot express by itself.
 */
export function moveRow(table: GfmTable, from: number, to: number): GfmTable {
  if (from < 0 || from >= table.rows.length) return table;
  const target = Math.min(Math.max(to, 0), table.rows.length - 1);
  if (target === from) return table;
  return rewrite(table, (draft) => {
    draft.rows.splice(target, 0, ...draft.rows.splice(from, 1));
    draft.spans.splice(gridRow(target), 0, ...draft.spans.splice(gridRow(from), 1));
    const map = permutation(table.rows.length, from, target);
    draft.attrs = remapAttrs(draft.attrs, (row) => (row === HEADER_ROW ? row : map[row] ?? row), same);
  });
}

/* ------------------------------------------------------------ merge layer -- */

/** A rectangle of cells, in the same coordinates the widget uses. */
export interface CellRange {
  top: number;
  left: number;
  bottom: number;
  right: number;
}

export function normalizeRange(a: { row: number; col: number }, b: { row: number; col: number }): CellRange {
  return {
    top: Math.min(a.row, b.row),
    bottom: Math.max(a.row, b.row),
    left: Math.min(a.col, b.col),
    right: Math.max(a.col, b.col),
  };
}

/**
 * Grow a range until it holds whole cells: a selection that clips a merged cell
 * in half has to swallow it, or the merge it writes could not be rectangular.
 */
export function expandRange(table: GfmTable, range: CellRange): CellRange {
  const layout = tableLayout(table);
  const out = { ...range };
  for (let pass = 0; pass < 4; pass++) {
    let grew = false;
    for (let row = out.top; row <= out.bottom; row++) {
      for (let col = out.left; col <= out.right; col++) {
        const box = boxAt(layout, row, col);
        if (!box) continue;
        const top = box.row - 1;
        const bottom = box.row + box.rowSpan - 2;
        if (top < out.top) (out.top = top), (grew = true);
        if (bottom > out.bottom) (out.bottom = bottom), (grew = true);
        if (box.col < out.left) (out.left = box.col), (grew = true);
        if (box.col + box.colSpan - 1 > out.right) (out.right = box.col + box.colSpan - 1), (grew = true);
      }
    }
    if (!grew) break;
  }
  return out;
}

type PasteResult =
  | { table: GfmTable; range: CellRange }
  | { error: 'pasteSize' | 'pasteMerged' | 'pasteLarge' };

/** Paste in one edit. Only a single selected cell allows the table to grow. */
export function pasteCellGrid(table: GfmTable, picked: CellRange, grid: string[][]): PasteResult {
  const height = grid.length;
  const width = grid[0]?.length ?? 0;
  if (!width || grid.some((line) => line.length !== width)) return { error: 'pasteSize' };
  const { top, left } = picked;
  const single = top === picked.bottom && left === picked.right;
  const fill = height === 1 && width === 1;
  const bottom = fill ? picked.bottom : top + height - 1;
  const right = fill ? picked.right : left + width - 1;
  if (!single && (bottom > picked.bottom || right > picked.right)) return { error: 'pasteSize' };

  const cols = Math.max(table.header.length, right + 1);
  const rows = Math.max(table.rows.length, bottom + 1);
  // A single wide row in a large table can create millions of empty cells.
  if ((rows + 1) * cols > 100_000 && (cols > table.header.length || rows > table.rows.length)) {
    return { error: 'pasteLarge' };
  }
  const layout = tableLayout(table);
  for (let row = top; row <= Math.min(bottom, table.rows.length - 1); row++) {
    for (let col = left; col <= Math.min(right, table.header.length - 1); col++) {
      const box = boxAt(layout, row, col);
      if (box && (box.rowSpan > 1 || box.colSpan > 1)) return { error: 'pasteMerged' };
    }
  }

  const values = grid.map((line) => line.map(cellTextToRaw));
  const next = rewrite(table, (draft) => {
    while (draft.header.length < cols) {
      draft.header.push('');
      draft.align.push(null);
      widenWidths(draft.attrs, draft.header.length - 1, draft.header.length);
    }
    for (const row of draft.rows) while (row.length < cols) row.push('');
    for (const row of draft.spans) while (row.length < cols) row.push(false);
    while (draft.rows.length < rows) {
      draft.rows.push(new Array<string>(cols).fill(''));
      draft.spans.push(new Array<boolean>(cols).fill(false));
    }
    for (let row = top; row <= bottom; row++) {
      const cells = row === HEADER_ROW ? draft.header : draft.rows[row];
      for (let col = left; col <= right; col++) cells[col] = fill ? values[0][0] : values[row - top][col - left];
    }
  });
  return { table: next, range: { top, left, bottom, right } };
}

/** Clear contents in one pass while preserving merges and formatting. */
export function clearCellRange(table: GfmTable, picked: CellRange): GfmTable {
  const range = expandRange(table, picked);
  return rewrite(table, (draft) => {
    for (let row = range.top; row <= range.bottom; row++) {
      const cells = row === HEADER_ROW ? draft.header : draft.rows[row];
      for (let col = range.left; col <= range.right; col++) {
        const raw = cells?.[col];
        if (raw !== undefined && !isRowSpan(raw) && !draft.spans[gridRow(row)]?.[col]) cells[col] = '';
      }
    }
  });
}

/**
 * The cells of `input` as a table of their own, for the clipboard. A range
 * without the header row borrows the table's header for its columns (GFM needs
 * one, and it names what was copied). Merges inside the range are kept; the
 * range first grows to whole merged cells. Widths and colours stay behind: a
 * copy carries the content.
 */
export function rangeAsTable(table: GfmTable, input: CellRange): GfmTable {
  const range = expandRange(table, input);
  const width = table.header.length;
  const left = Math.max(0, range.left);
  const right = Math.min(width - 1, range.right);
  const top = Math.max(HEADER_ROW, range.top);
  const bottom = Math.min(table.rows.length - 1, range.bottom);
  const cols = (cells: readonly string[]) => fit([...cells], width, '').slice(left, right + 1);
  const spans = spanMatrix(table);
  const spanCols = (row: readonly boolean[]) => {
    const out = row.slice(left, right + 1);
    if (out.length > 0) out[0] = false;
    return out;
  };
  const bodyFrom = top === HEADER_ROW ? 0 : top;
  const rows: string[][] = [];
  const spanRows: boolean[][] = [spanCols(spans[0])];
  for (let row = bodyFrom; row <= bottom; row++) {
    const cells = cols(table.rows[row] ?? []);
    // The first copied row cannot continue a merge from above: it would point at nothing.
    if (row === bodyFrom && top !== HEADER_ROW) {
      cells.forEach((cell, i) => {
        if (!isRowSpan(cell)) return;
        let up = row - 1;
        while (up >= 0 && isRowSpan(table.rows[up]?.[left + i] ?? '')) up--;
        cells[i] = up >= 0 ? (table.rows[up]?.[left + i] ?? '') : '';
      });
    }
    rows.push(cells);
    spanRows.push(spanCols(spans[row + 1]));
  }
  const out: GfmTable = { header: cols(table.header), align: table.align.slice(left, right + 1), rows };
  if (anySpan(spanRows)) out.spanLeft = spanRows;
  return out;
}

/**
 * What a copy of `input` puts on the clipboard as text: one cell is its text
 * (line breaks as lines), several cells are a Markdown table.
 */
export function rangeClipboardText(table: GfmTable, input: CellRange): string {
  const range = expandRange(table, input);
  if (range.top === range.bottom && range.left === range.right) {
    const raw = range.top === HEADER_ROW ? table.header[range.left] : table.rows[range.top]?.[range.left];
    return splitCellLines(raw ?? '').join('\n');
  }
  return serializeGfmTable(rangeAsTable(table, range));
}

/** A range worth merging: more than one cell, and inside the table. */
export function canMerge(table: GfmTable, range: CellRange): boolean {
  const clamped = clampRange(table, range);
  if (!clamped) return false;
  return clamped.bottom > clamped.top || clamped.right > clamped.left;
}

/** Trim a range to the table. Nothing else — the header is a cell like any other. */
function clampCells(table: GfmTable, range: CellRange): CellRange | null {
  const out = {
    top: Math.max(Math.min(range.top, range.bottom), HEADER_ROW),
    bottom: Math.min(Math.max(range.top, range.bottom), table.rows.length - 1),
    left: Math.max(Math.min(range.left, range.right), 0),
    right: Math.min(Math.max(range.left, range.right), table.header.length - 1),
  };
  if (out.bottom < out.top || out.right < out.left) return null;
  return out;
}

function clampRange(table: GfmTable, range: CellRange): CellRange | null {
  const out = clampCells(table, range);
  if (!out) return null;
  // A merge may never straddle the header: `<thead>`/`<tbody>` are separate
  // sections and a rowspan across them has no HTML form. A range covering both
  // keeps the body — which is what "merge this column" is asking for anyway.
  if (out.top === HEADER_ROW && out.bottom > HEADER_ROW) out.top = 0;
  return out;
}

/**
 * Merge a rectangle into one cell: the continuation columns become tight pipes,
 * the rows below the top one become `^^`. Text is never thrown away — every
 * non-empty cell in the rectangle is folded into the surviving one as its own
 * line (`<br>`, the same multi-line cell form round 21 introduced).
 */
export function mergeRange(table: GfmTable, range: CellRange): GfmTable {
  const clamped = clampRange(table, expandRange(table, range));
  if (!clamped || (clamped.top === clamped.bottom && clamped.left === clamped.right)) return table;

  const cells = cellMatrix(table);
  const spans = spanMatrix(table);
  const texts: string[] = [];
  for (let row = clamped.top; row <= clamped.bottom; row++) {
    for (let col = clamped.left; col <= clamped.right; col++) {
      const text = cells[gridRow(row)][col];
      if (spans[gridRow(row)][col] || isRowSpan(text) || text.trim() === '') continue;
      texts.push(text);
    }
  }

  return rewrite(table, (draft) => {
    const write = (row: number, col: number, value: string) => {
      if (row === HEADER_ROW) draft.header[col] = value;
      else draft.rows[row][col] = value;
    };
    for (let row = clamped.top; row <= clamped.bottom; row++) {
      for (let col = clamped.left; col <= clamped.right; col++) {
        const continuation = col > clamped.left;
        draft.spans[gridRow(row)][col] = continuation;
        if (continuation) write(row, col, '');
        else if (row > clamped.top) write(row, col, ROW_SPAN);
        else write(row, col, texts.join('<br>'));
        // A background on a cell that no longer exists would resurface the
        // moment the merge is undone somewhere else; drop all but the anchor's.
        if (row !== clamped.top || col !== clamped.left) {
          delete draft.attrs.bg[attrCellKey(row, col)];
        }
      }
    }
  });
}

/** Undo the merge covering a cell. Cells come back empty, the text stays put. */
export function unmergeAt(table: GfmTable, row: number, col: number): GfmTable {
  const layout = tableLayout(table);
  const box = boxAt(layout, row, col);
  if (!box || (box.rowSpan === 1 && box.colSpan === 1)) return table;

  return rewrite(table, (draft) => {
    for (let r = box.row; r < box.row + box.rowSpan; r++) {
      for (let c = box.col; c < box.col + box.colSpan; c++) {
        draft.spans[r][c] = false;
        const at = r - 1;
        const text = at === HEADER_ROW ? draft.header[c] : draft.rows[at][c];
        if (isRowSpan(text)) {
          if (at === HEADER_ROW) draft.header[c] = '';
          else draft.rows[at][c] = '';
        }
      }
    }
  });
}

/** True when any cell of the range sits inside a merged box. */
export function canUnmerge(table: GfmTable, range: CellRange): boolean {
  const clamped = clampRange(table, range);
  if (!clamped) return false;
  const layout = tableLayout(table);
  for (let row = clamped.top; row <= clamped.bottom; row++) {
    for (let col = clamped.left; col <= clamped.right; col++) {
      const box = boxAt(layout, row, col);
      if (box && (box.rowSpan > 1 || box.colSpan > 1)) return true;
    }
  }
  return false;
}

/** Unmerge every merged box the range touches. */
export function unmergeRange(table: GfmTable, range: CellRange): GfmTable {
  const clamped = clampRange(table, range);
  if (!clamped) return table;
  let next = table;
  for (let row = clamped.top; row <= clamped.bottom; row++) {
    for (let col = clamped.left; col <= clamped.right; col++) {
      next = unmergeAt(next, row, col);
    }
  }
  return next;
}

/* --------------------------------------------------------------- metadata -- */

/**
 * Paint (or clear, with `null`) the background of every cell in a range. Unlike
 * a merge this may cover the header — painting a whole column is exactly the
 * case the round exists for.
 */
export function setRangeBackground(table: GfmTable, range: CellRange, token: BgToken | null): GfmTable {
  const clamped = clampCells(table, range);
  if (!clamped) return table;
  const layout = tableLayout(table);
  return rewrite(table, (draft) => {
    for (let row = clamped.top; row <= clamped.bottom; row++) {
      for (let col = clamped.left; col <= clamped.right; col++) {
        // Only the drawn cell can carry a colour; a covered position has no
        // element of its own in either renderer.
        const box = boxAt(layout, row, col);
        if (box && (box.row !== gridRow(row) || box.col !== col)) continue;
        const key = attrCellKey(row, col);
        if (token) draft.attrs.bg[key] = token;
        else delete draft.attrs.bg[key];
      }
    }
  });
}

/** Replace the whole width map — what a border drag commits. */
export function setColumnWidths(table: GfmTable, widths: ReadonlyMap<number, string> | null): GfmTable {
  return rewrite(table, (draft) => {
    draft.attrs.width = {};
    if (!widths) return;
    for (const [col, value] of widths) {
      if (col >= 0 && col < draft.header.length) draft.attrs.width[col + 1] = value;
    }
  });
}

/** Set the table's page width; the default narrow mode needs no metadata. */
export function setTableDisplay(table: GfmTable, display: TableDisplay): GfmTable {
  return rewrite(table, (draft) => {
    if (display === 'narrow') delete draft.attrs.display;
    else draft.attrs.display = display;
  });
}

/* ------------------------------------------------------------ cell lines -- */

/*
 * A GFM cell is one line of markdown, full stop: a literal newline inside it
 * would end the row. Round 21 gives cells several visual lines anyway, the way
 * every wiki does it — with `<br>`, which GFM passes through as inline HTML and
 * GitHub/GitLab render as a break. So the file keeps holding one pipe row per
 * table row, while the grid shows (and edits) a small block of text.
 *
 * `raw` below always means the markdown form (`<br>`-joined); `text` means the
 * form the cell's textarea works with (`\n`-joined).
 */

const CELL_BREAK = /<br\s*\/?>/gi;

export function splitCellLines(raw: string): string[] {
  return raw.split(CELL_BREAK);
}

export function joinCellLines(lines: readonly string[]): string {
  return lines.join('<br>');
}

/** Markdown cell -> editable text. */
export function cellRawToText(raw: string): string {
  return splitCellLines(raw).map(cellLineToText).join('\n');
}

/**
 * A stored line as the editing surface shows it: `:h2[Title]` / `:quote[Text]`
 * (shared/cellBlocks.ts) become `## Title` / `> Text`, everything else is
 * untouched. `cellTextToRaw` is the way back.
 */
export function cellLineToText(line: string): string {
  const parsed = parseCellBlockLine(line);
  if (!parsed) return line;
  return `${parsed.kind === 'quote' ? QUOTE_MARKER : `${'#'.repeat(Number(parsed.kind.slice(1)))} `}${parsed.text}`;
}

/** Heading and quote lines: block lines that are not list items. */
export function isBlockKind(kind: CellLineKind): boolean {
  return kind.startsWith('heading') || kind === 'quote';
}

/**
 * Editable text -> markdown cell. Blank edge lines are dropped so a stray
 * trailing Enter doesn't leave a `<br>` hanging at the end of the cell.
 *
 * Leading whitespace survives on every line but the first, because that is
 * where a nested list item's indent lives (round 17). The first line cannot
 * carry one anyway: GFM trims the cell itself.
 *
 * Round 28: this is the ONE funnel from the cell editor back to the file (the
 * commit and the draft rescue both go through it), so it is also where a list
 * line is put into the normative shape — `formatCellLines`, straight out of
 * tableSyntax.ts, so the grid writes exactly what the reading renderer reads.
 * That means the ASCII markers a person types (`- `, `* `, `+ `) and a hand-made
 * three-space indent are stored as the round-28 form (`• `, two spaces a level).
 * A line that is not a list item is handed over untouched, which is what keeps
 * a cell of ordinary prose byte-identical after being opened and closed.
 */
export function cellTextToRaw(text: string): string {
  const lines = text.replace(/\r\n?/g, '\n').split('\n');
  while (lines.length > 1 && lines[0].trim() === '') lines.shift();
  while (lines.length > 1 && lines[lines.length - 1].trim() === '') lines.pop();
  return formatCellLines(
    lines.map((line, index) => toListLine(index === 0 ? line.trim() : line.trimEnd())),
  );
}

/**
 * One editable line as tableSyntax's normative `CellLine`. The three item kinds
 * line up one to one (round 28 took the checklist into the contract, so it is no
 * longer ours alone); anything else is a paragraph line and is handed over
 * verbatim — `formatCellLines` writes a marker-less line's text untouched, which
 * is what keeps a cell of prose byte-identical through an edit that never
 * touched it.
 */
function toListLine(line: string): ListLine {
  const parsed = parseCellLine(line);
  const shared = { depth: parsed.indent + 1, markerWidth: parsed.marker.length, text: parsed.text };
  if (parsed.kind === 'bullet') return { ...shared, marker: 'ul' };
  if (parsed.kind === 'task') return { ...shared, marker: 'task', checked: parsed.checked };
  if (parsed.kind === 'ordered') {
    return { ...shared, marker: 'ol', ordinal: Number.parseInt(parsed.marker, 10) };
  }
  if (isBlockKind(parsed.kind)) {
    const tag = parsed.kind === 'quote' ? 'quote' : (`h${parsed.kind.slice(-1)}` as 'h1' | 'h2' | 'h3');
    // Stored as the directive; an empty heading has nothing to say and stays bare text.
    if (parsed.text.trim()) return { depth: 0, marker: null, markerWidth: 0, text: serializeCellBlock(tag, parsed.text) };
  }
  return { depth: 0, marker: null, markerWidth: 0, text: line };
}

/** The little structures a cell line can carry — see `parseCellLine`. */
export type CellLineKind = 'text' | 'bullet' | 'task' | 'ordered' | 'heading1' | 'heading2' | 'heading3' | 'quote';

export interface CellLine {
  kind: CellLineKind;
  /** The line without its marker. */
  text: string;
  /** Literal marker, indent included: `  • `, `[x] `, `3. ` — empty for text. */
  marker: string;
  /** Nesting level of a list line, 0 for the outermost. */
  indent: number;
  /** Only meaningful for `task`. */
  checked: boolean;
}

/** The bullet the mini-slash writes. A real character, so the file reads well. */
export const BULLET = '• ';
export const TASK_OPEN = '[ ] ';
export const TASK_DONE = '[x] ';

/**
 * One nesting step inside a cell. Two spaces, which is what every markdown
 * list uses — and which github shows as a plain (collapsed) space, so a nested
 * cell list degrades to a flat one there rather than to noise.
 */
export const INDENT_UNIT = '  ';
/** Deepest nesting Tab may *create*: three levels in all. Reading is not capped — see `indentOf`. */
export const MAX_INDENT = 2;

/**
 * Round 28 widens the bullet vocabulary to the one tableSyntax.ts accepts on
 * reading (`- * + • ◦`, plus our own legacy `·`): a Confluence import and a
 * person typing `- ` into a cell now produce a list here, not a line of text
 * with a dash in front of it. Only the *written* marker stays single — `• `,
 * which `formatCellLines` puts back on commit.
 */
const BULLET_LINE = /^([ \t]*[-*+•·◦][ \t]+)(.*)$/;
const TASK_LINE = /^([ \t]*\[([ xX])\][ \t]+)(.*)$/;
const ORDERED_LINE = /^([ \t]*(\d+)[.)][ \t]+)(.*)$/;
/** The marker the cell editor shows for a quote line (stored as `:quote[…]`). */
export const QUOTE_MARKER = '> ';
const QUOTE_LINE = /^>[ \t]+(.*)$/;
const HEADING_LINE = /^(#{1,3})[ \t]+(.*)$/;
const LEADING = /^[ \t]*/;

/**
 * Indent level of a marker, counted in `INDENT_UNIT`s. NOT clamped: an imported
 * list may be deeper than the three levels Tab will build, and clamping here
 * would flatten it the moment its cell is opened and committed — `cellTextToRaw`
 * writes the level this returns.
 */
function indentOf(marker: string): number {
  const lead = (LEADING.exec(marker)?.[0] ?? '').replace(/\t/g, INDENT_UNIT);
  return Math.floor(lead.length / INDENT_UNIT.length);
}

/**
 * Read one cell line's structure. Nothing here is folio-specific syntax: a
 * bullet is a bullet character, a checklist item is GFM's own `[ ]`/`[x]` and a
 * numbered item is `1.` — all of which stay readable as plain text anywhere the
 * file is opened without this editor. Leading spaces nest the item (round 17).
 */
export function parseCellLine(line: string, editing = true): CellLine {
  // The stored forms: `:h2[Title]` / `:quote[Text]` (shared/cellBlocks.ts).
  const block = parseCellBlockLine(line);
  if (block) {
    const heading = block.kind === 'quote' ? null : Number(block.kind.slice(1));
    return {
      kind: heading ? (`heading${heading}` as 'heading1' | 'heading2' | 'heading3') : 'quote',
      marker: heading ? `${'#'.repeat(heading)} ` : QUOTE_MARKER,
      text: block.text,
      indent: 0,
      checked: false,
    };
  }
  // `> ` is the editing surface's quote marker only: in a stored line it is
  // just text (GFM shows a literal `>` there too).
  const quote = editing ? QUOTE_LINE.exec(line) : null;
  if (quote) return { kind: 'quote', marker: QUOTE_MARKER, text: quote[1], indent: 0, checked: false };
  const heading = HEADING_LINE.exec(line);
  if (heading) {
    return {
      kind: `heading${heading[1].length}` as 'heading1' | 'heading2' | 'heading3',
      marker: `${heading[1]} `,
      text: heading[2],
      indent: 0,
      checked: false,
    };
  }
  const task = TASK_LINE.exec(line);
  if (task) {
    return {
      kind: 'task',
      marker: task[1],
      text: task[3],
      indent: indentOf(task[1]),
      checked: task[2] !== ' ',
    };
  }
  const bullet = BULLET_LINE.exec(line);
  if (bullet) {
    return { kind: 'bullet', marker: bullet[1], text: bullet[2], indent: indentOf(bullet[1]), checked: false };
  }
  const ordered = ORDERED_LINE.exec(line);
  if (ordered) {
    return { kind: 'ordered', marker: ordered[1], text: ordered[3], indent: indentOf(ordered[1]), checked: false };
  }
  return { kind: 'text', marker: '', text: line, indent: 0, checked: false };
}

/**
 * Indent or outdent one list line, for Tab / Shift+Tab inside a cell. Returns
 * null when the line is not a list item — Tab then does what it always did and
 * moves to the next cell.
 *
 * The ceiling only binds what Tab *adds*: a line that already sits deeper (a
 * Confluence list can) is left where it is rather than yanked back to three,
 * because Tab pulling an item two levels *out* is the opposite of what it says.
 */
export function shiftCellIndent(line: string, delta: number): string | null {
  const parsed = parseCellLine(line);
  if (parsed.kind === 'text' || isBlockKind(parsed.kind)) return null;
  const ceiling = Math.max(MAX_INDENT, parsed.indent);
  const level = Math.max(0, Math.min(ceiling, parsed.indent + delta));
  if (level === parsed.indent) return line;
  return INDENT_UNIT.repeat(level) + parsed.marker.replace(LEADING, '') + parsed.text;
}

export function parseCellLines(raw: string): CellLine[] {
  return splitCellLines(raw).map((line) => parseCellLine(line));
}

/**
 * Flip the checkbox on one line of a cell, addressed by its line index. Returns
 * the cell unchanged when that line is not a checklist item, so the widget can
 * never write something the markdown doesn't already say.
 */
export function toggleCellTask(raw: string, index: number): string {
  const lines = splitCellLines(raw);
  const line = lines[index];
  if (line === undefined) return raw;
  const parsed = parseCellLine(line);
  if (parsed.kind !== 'task') return raw;
  const indent = LEADING.exec(parsed.marker)?.[0] ?? '';
  lines[index] = indent + (parsed.checked ? TASK_OPEN : TASK_DONE) + parsed.text;
  return joinCellLines(lines);
}

/**
 * What Enter should put at the start of the next line to continue the list the
 * caret is on. Null when the line carries no marker; the empty string when the
 * item is empty, which is the signal to clear the marker instead of adding one.
 */
export function listContinuation(line: string): string | null {
  const parsed = parseCellLine(line);
  if (parsed.kind === 'text' || isBlockKind(parsed.kind)) return null;
  if (parsed.text.trim() === '') return '';
  const indent = LEADING.exec(parsed.marker)?.[0] ?? '';
  if (parsed.kind === 'bullet') return indent + BULLET;
  if (parsed.kind === 'task') return indent + TASK_OPEN;
  const n = Number.parseInt(parsed.marker.trimStart(), 10);
  return `${indent}${Number.isFinite(n) ? n + 1 : 1}. `;
}

/**
 * The contiguous ordered run around cell line `index` (editing model: lines
 * joined by `\n`): siblings at the same indent, nested (deeper) lines skipped
 * over. Ends at a paragraph/heading line, a shallower line, or a bullet/task
 * at the same level.
 */
function orderedRunLines(lines: readonly string[], index: number): number[] {
  const self = parseCellLine(lines[index] ?? '');
  if (self.kind !== 'ordered') return [];
  const walk = (step: 1 | -1): number[] => {
    const out: number[] = [];
    for (let i = index + step; i >= 0 && i < lines.length; i += step) {
      const parsed = parseCellLine(lines[i]);
      if (parsed.kind === 'text' || isBlockKind(parsed.kind)) break;
      if (parsed.indent > self.indent) continue;
      if (parsed.indent < self.indent || parsed.kind !== 'ordered') break;
      out.push(i);
    }
    return out;
  };
  return [...walk(-1).reverse(), index, ...walk(1)];
}

/** The number the ordered run around cell line `index` starts at, or null when the line is not ordered. */
export function cellOrderedStart(value: string, index: number): number | null {
  const lines = value.split('\n');
  const run = orderedRunLines(lines, index);
  if (run.length === 0) return null;
  const n = Number.parseInt(parseCellLine(lines[run[0]]).marker, 10);
  return Number.isFinite(n) ? n : 1;
}

/** Renumber the ordered run around cell line `index` so it starts at `start` and counts on. */
export function cellStartEdit(value: string, index: number, start: number): string {
  const lines = value.split('\n');
  let num = start;
  for (const i of orderedRunLines(lines, index)) {
    const parsed = parseCellLine(lines[i]);
    const lead = /^[ \t]*/.exec(parsed.marker)?.[0] ?? '';
    const delimiter = /[.)]/.exec(parsed.marker)?.[0] ?? '.';
    lines[i] = `${lead}${num}${delimiter} ${parsed.text}`;
    num++;
  }
  return lines.join('\n');
}

export type CellListKind = 'bullet' | 'ordered' | 'task';

/**
 * The toolbar's list buttons, for the text of one cell (the editing model:
 * lines joined by `\n`, markers `• `, `[ ] `, `N. `). Every line the selection
 * touches is converted to `kind`; when they all already are that kind the
 * markers come off instead (same toggle as the main editor). Blank lines are
 * skipped on a multi-line selection but marked when the caret sits on one.
 * Ordered runs renumber 1..n. Nesting indent is kept.
 */
export function cellListEdit(
  value: string,
  from: number,
  to: number,
  kind: CellListKind,
): { value: string; from: number; to: number } {
  const start = Math.max(0, Math.min(from, value.length));
  const end = Math.max(start, Math.min(to, value.length));
  const firstFrom = value.lastIndexOf('\n', Math.max(0, start - 1)) + 1;
  const nextBreak = value.indexOf('\n', end);
  const lastTo = nextBreak === -1 ? value.length : nextBreak;
  const lines = value.slice(firstFrom, lastTo).split('\n');
  const single = lines.length === 1;
  const parsed = lines.map((line) => parseCellLine(line));
  const targets = parsed.map((p, i) => single || lines[i].trim() !== '');
  const active = parsed.filter((_, i) => targets[i]);
  const allSame = active.length > 0 && active.every((p) => p.kind === kind);
  let n = 0;
  const out = lines.map((line, i) => {
    if (!targets[i]) return line;
    const p = parsed[i];
    const indent = p.kind === 'text' ? LEADING.exec(line)![0] : (LEADING.exec(p.marker)?.[0] ?? '');
    const body = p.kind === 'text' ? line.slice(indent.length) : p.text;
    if (allSame) return indent + body;
    if (kind === 'bullet') return indent + BULLET + body;
    if (kind === 'task') return indent + (p.kind === 'task' && p.checked ? TASK_DONE : TASK_OPEN) + body;
    n += 1;
    return `${indent}${n}. ${body}`;
  });
  const next = out.join('\n');
  const result = value.slice(0, firstFrom) + next + value.slice(lastTo);
  if (start === end) {
    const delta = next.length - (lastTo - firstFrom);
    const caret = Math.max(firstFrom, start + delta);
    return { value: result, from: caret, to: caret };
  }
  return { value: result, from: firstFrom, to: firstFrom + next.length };
}

export type CellBlockCommand = 'heading1' | 'heading2' | 'heading3' | 'quote';

/**
 * The toolbar's H1/H2/H3/Quote buttons for one cell's text (editing model).
 * Every touched line takes the marker (`# `, `## `, `### `, `> `); when all of
 * them already carry exactly that one the marker comes off instead, so a second
 * press unwraps and a different level converts. A heading or quote REPLACES a
 * list marker on the same line (and loses its nesting): a line is either a list
 * item or a block line, never both. Stored as `:hN[…]` / `:quote[…]` on commit.
 */
export function cellBlockEdit(
  value: string,
  from: number,
  to: number,
  command: CellBlockCommand,
): { value: string; from: number; to: number } {
  const start = Math.max(0, Math.min(from, value.length));
  const end = Math.max(start, Math.min(to, value.length));
  const firstFrom = value.lastIndexOf('\n', Math.max(0, start - 1)) + 1;
  const nextBreak = value.indexOf('\n', end);
  const lastTo = nextBreak === -1 ? value.length : nextBreak;
  const lines = value.slice(firstFrom, lastTo).split('\n');
  const single = lines.length === 1;
  const parsed = lines.map((line) => parseCellLine(line));
  const marker = command === 'quote' ? QUOTE_MARKER : `${'#'.repeat(Number(command.slice(-1)))} `;
  const targets = lines.map((line) => single || line.trim() !== '');
  const active = parsed.filter((_, i) => targets[i]);
  const allSame = active.length > 0 && active.every((p) => p.kind === command);
  const out = lines.map((line, i) => {
    if (!targets[i]) return line;
    const p = parsed[i];
    const body = p.kind === 'text' ? line.trimStart() : p.text;
    return allSame ? body : marker + body;
  });
  const next = out.join('\n');
  const result = value.slice(0, firstFrom) + next + value.slice(lastTo);
  if (start === end) {
    const caret = Math.max(firstFrom, start + next.length - (lastTo - firstFrom));
    return { value: result, from: caret, to: caret };
  }
  return { value: result, from: firstFrom, to: firstFrom + next.length };
}

/* --------------------------------------------------------- inline render -- */

export type InlineTokenType =
  | 'text'
  | 'code'
  | 'strong'
  | 'em'
  | 'del'
  | 'link'
  /** `++text++` — underline (see format.ts); also read from the legacy `<ins>`/`<u>` pairs. */
  | 'ins'
  /** `<mark>` — highlight, likewise. */
  | 'mark'
  /** `:status[Text]{color=green}` — the status badge (shared/status.ts). */
  | 'status'
  /**
   * `![alt](src)` or `<img src alt width>` (what a sized image is written as).
   * Its `text` is the whole source, so offsets map one to one while the cell
   * is edited (it shows as source there); `target` is the src, `alt`/`width`
   * what the grid draws the <img> with.
   */
  | 'image';

export type InlineToken = {
  type: InlineTokenType;
  text: string;
  /** Link destination; present only for `link` tokens. */
  target?: string;
  /** Highlight palette token from `==text=={.token}` (`mark`), or the resolved status colour (`status`). */
  color?: string;
  /** `image` only: the alt text and the width attribute of an `<img>`. */
  alt?: string;
  width?: string;
};

/** An inline token plus the raw-text range it came from. */
export interface InlineSpan extends InlineToken {
  from: number;
  to: number;
}

/**
 * `++text++` with the parser's flanking rules (underline-syntax.ts): the
 * opener is not followed by a blank, and is not glued to a word on its left
 * when punctuation follows it (`i++;j++` is code-ish text, not an underline);
 * the closer is not preceded by a blank, and when punctuation precedes it a
 * blank, punctuation or the end must follow. Exactly two plus signs.
 */
const PLUS_UNDERLINE =
  /\+\+(?![\s+])(?:(?<![^\s\p{P}\p{S}]\+\+)|(?![\p{P}\p{S}]))([^+\n]*[^\s+])\+\+(?!\+)(?:(?<![\p{P}\p{S}]\+\+)|(?=[\s\p{P}\p{S}]|$))/uy;

/** Token types whose text is itself inline markdown (`**++x++**`) — drawn nested, see `parseInlineTree`. */
const CONTAINER_TYPES: ReadonlySet<InlineToken['type']> = new Set(['strong', 'em', 'del', 'ins', 'mark']);

const CROSSED_LEGACY = /<(ins|u)>(\*\*|~~|\*)([^<*~]+)<\/\1>\2/iy;
const CROSSED_EMPHASIS: Record<string, InlineToken['type']> = { '**': 'strong', '*': 'em', '~~': 'del' };

const INLINE_RULES: { re: RegExp; type: InlineToken['type'] }[] = [
  // An image first: read as a link, `![collage](/a/…/collage.png)` showed a
  // literal "!" and a link "collage" (owner, 29.11.2026).
  { re: /!\[((?:\\.|[^\]\\])*)\]\((<[^>]*>|[^)\s]*)(?:\s+"[^"]*")?\)/y, type: 'image' },
  { re: /<img\b([^>]*?)\/?>/iy, type: 'image' },
  { re: /`([^`]+)`/y, type: 'code' },
  // A bare address is a link too (the owner, 17.09: pasted a URL into a cell —
  // it was not highlighted). It stands BEFORE em/strong: otherwise a `*` or `_`
  // inside the address would be eaten by the italics rule. Trailing punctuation
  // is not part of the link — "see https://example.com." must not pull the
  // period into the href.
  { re: /(https?:\/\/[^\s<>()\[\]«»"']+[^\s<>()\[\]«»"'.,;:!?])/y, type: 'link' },
  { re: /\*\*([^*]+?)\*\*/y, type: 'strong' },
  { re: /__([^_]+?)__/y, type: 'strong' },
  { re: /~~([^~]+?)~~/y, type: 'del' },
  { re: /\*([^*]+?)\*/y, type: 'em' },
  { re: /_([^_]+?)_/y, type: 'em' },
  // The destination may be `<…>` (paths.ts `formatLinkTarget`), which is how an
  // address with a `)` in it is written; the target keeps its brackets so the
  // cell serializes back to exactly what it was read from.
  { re: /\[([^\]]*?)\]\((<[^>]*>|[^)]*)\)/y, type: 'link' },
  // `++text++` underline — what the toolbar writes (format.ts).
  { re: PLUS_UNDERLINE, type: 'ins' },
  // The old HTML underline: still on pages written before `++`, and in imported
  // files. Shown as the format rather than as tags. A tag pair around bold is
  // read through the nesting (`**` inside gets drawn, see `parseInlineTree`);
  // one that crosses a `**` pair has no `<ins>…</ins>` match here and stays text.
  { re: /<ins>([^<]*)<\/ins>/iy, type: 'ins' },
  { re: /<u>([^<]*)<\/u>/iy, type: 'ins' },
  // `==text==` / `==text=={.green}` — what the toolbar writes for highlight
  // now (format.ts); the `<mark>` form below is read for older pages only.
  { re: new RegExp(`==([^=\\n]+?)==(?:${HIGHLIGHT_ATTR_SOURCE})?`, 'y'), type: 'mark' },
  { re: /<mark>([^<]*)<\/mark>/iy, type: 'mark' },
  // `:status[Text]{color=green}` — shown as the badge it is in the document
  // (status-widget.ts) rather than as raw syntax. Same grammar as shared/status.ts.
  { re: /:status\[((?:\\.|[^\]\\\n])*)\](?:\{([^}\n]*)\})?/y, type: 'status' },
];

const IMG_ATTR = (attrs: string, name: string): string | undefined => {
  const m = new RegExp(`\\b${name}\\s*=\\s*(?:"([^"]*)"|'([^']*)'|([^\\s>]+))`, 'i').exec(attrs);
  return m ? (m[1] ?? m[2] ?? m[3]) : undefined;
};

/** The token for an image match: `![alt](src)` (m[1] alt, m[2] src) or `<img …>` (m[1] the attributes). */
function imageToken(m: RegExpExecArray): InlineToken {
  if (m[0].startsWith('!')) return { type: 'image', text: m[0], target: m[2] ?? '', alt: unescapeInline(m[1] ?? '') };
  const attrs = m[1] ?? '';
  const width = IMG_ATTR(attrs, 'width');
  return { type: 'image', text: m[0], target: IMG_ATTR(attrs, 'src') ?? '', alt: IMG_ATTR(attrs, 'alt') ?? '', ...(width ? { width } : {}) };
}

/** An inline token with its nesting: `children` is set only when the text holds more formatting (`**++x++**`). */
export interface InlineNode extends InlineSpan {
  /** Raw range of the text between the markers (what `children` are parsed from). */
  contentFrom: number;
  contentTo: number;
  children?: InlineNode[];
}

/**
 * One pass over `text` (whose first character sits at `base` in the cell
 * line). Flat unless `nested`: then a container token's text is parsed again,
 * and kept as `children` when it holds any formatting.
 */
function scanInline(text: string, base: number, nested: boolean, keepEscapes = false): InlineNode[] {
  const out: InlineNode[] = [];
  let buffer = '';
  let bufferFrom = 0;
  let i = 0;

  const flush = (end: number) => {
    if (buffer) out.push({ type: 'text', text: buffer, from: base + bufferFrom, to: base + end, contentFrom: base + bufferFrom, contentTo: base + end });
    buffer = '';
  };

  while (i < text.length) {
    if (!buffer) bufferFrom = i;
    if (text[i] === '\\' && i + 1 < text.length && ESCAPABLE.test(text[i + 1])) {
      buffer += keepEscapes ? text.slice(i, i + 2) : text[i + 1];
      i += 2;
      continue;
    }
    let matched = false;
    // `<ins>**x</ins>**` — a legacy underline whose tags cross an emphasis pair
    // (what the old toolbar wrote over bold text). Read as the emphasis with the
    // underline inside, so neither the tags nor the `**` show in the grid.
    CROSSED_LEGACY.lastIndex = i;
    const crossed = CROSSED_LEGACY.exec(text);
    if (crossed) {
      flush(i);
      const lead = `<${crossed[1]}>${crossed[2]}`.length;
      const node: InlineNode = {
        type: CROSSED_EMPHASIS[crossed[2]],
        text: crossed[3],
        from: base + i,
        to: base + i + crossed[0].length,
        contentFrom: base + i + lead,
        contentTo: base + i + lead + crossed[3].length,
      };
      if (nested) {
        node.children = [
          { type: 'ins', text: crossed[3], from: node.contentFrom, to: node.contentTo, contentFrom: node.contentFrom, contentTo: node.contentTo },
        ];
      }
      out.push(node);
      i += crossed[0].length;
      continue;
    }
    for (const rule of INLINE_RULES) {
      rule.re.lastIndex = i;
      const m = rule.re.exec(text);
      if (!m) continue;
      flush(i);
      if (rule.type === 'image') {
        out.push({ ...imageToken(m), from: base + i, to: base + i + m[0].length, contentFrom: base + i, contentTo: base + i + m[0].length });
        i += m[0].length;
        matched = true;
        break;
      }
      const contentAt = m[0].indexOf(m[1]);
      const node: InlineNode = {
        type: rule.type,
        text: rule.type === 'status' ? unescapeStatusLabel(m[1]) : keepEscapes ? m[1] : unescapeInline(m[1]),
        from: base + i,
        to: base + i + m[0].length,
        contentFrom: base + i + (contentAt < 0 ? 0 : contentAt),
        contentTo: base + i + (contentAt < 0 ? 0 : contentAt) + m[1].length,
        // For a markdown link the address is in m[2]; for a bare one — the text of the match itself.
        ...(rule.type === 'link' ? { target: m[2] ?? m[1] ?? '' } : {}),
        ...(rule.type === 'mark' && m[2] ? { color: m[2] } : {}),
        ...(rule.type === 'status' ? { color: resolveStatusColor(parseStatusAttrs(m[2])) } : {}),
      };
      if (nested && CONTAINER_TYPES.has(rule.type)) {
        const children = scanInline(m[1], node.contentFrom, true, keepEscapes);
        if (children.some((child) => child.type !== 'text')) node.children = children;
      }
      out.push(node);
      i += m[0].length;
      matched = true;
      break;
    }
    if (matched) continue;
    buffer += text[i];
    i++;
  }

  flush(i);
  return out;
}

/**
 * Very small inline-markdown tokenizer used to *display* table cells. Editing
 * always happens on the raw cell text, so this never has to round-trip.
 * Flat: `**++x++**` is one `strong` whose text is `++x++`. Cells are DRAWN from
 * `parseInlineTree`, which reads such text again.
 */
export function parseInlineSpans(text: string): InlineSpan[] {
  return scanInline(text, 0, false).map(({ contentFrom: _from, contentTo: _to, children: _children, ...span }) => span);
}

/** `parseInlineSpans` with the nesting resolved: `**++x++**`, `++**x**++`, `*~~x~~*`. */
export function parseInlineTree(text: string, keepEscapes = false): InlineNode[] {
  return scanInline(text, 0, true, keepEscapes);
}

/**
 * How many characters of the DISPLAYED text an image takes. The same source is
 * shown three ways, each with its own count: as its markdown (the default: the
 * source's length), as an atomic picture inside the open cell's field (one
 * character, `imageAsOne`), and as a plain <img> in the grid (none, or its alt
 * while it has no src yet: `imageInGrid`).
 */
export type ImageLength = (node: InlineNode) => number;
export const imageAsOne: ImageLength = () => 1;
export const imageInGrid: ImageLength = (node) => (node.target ? 0 : (node.alt ?? '').length);

/** Characters a node shows: its leaves' text, markers not counted. */
export function visibleLength(node: InlineNode, image?: ImageLength): number {
  if (node.type === 'image' && image) return image(node);
  return node.children ? node.children.reduce((sum, child) => sum + visibleLength(child, image), 0) : node.text.length;
}

export function parseInline(text: string): InlineToken[] {
  return parseInlineSpans(text).map(({ type, text: value, color, target, alt, width }) => ({
    type,
    text: value,
    ...(color ? { color } : {}),
    ...(type === 'image' ? { target, alt, ...(width ? { width } : {}) } : {}),
  }));
}

/**
 * Where a click in the *rendered* cell lands in the *raw* cell text. Markers
 * (`**`, backticks, link targets) are invisible in the grid but present in the
 * source, so a caret offset has to be translated across them.
 */
export function displayToRawOffset(raw: string, displayOffset: number, image?: ImageLength, keepEscapes = false): number {
  if (displayOffset <= 0) return 0;
  let seen = 0;
  const find = (nodes: readonly InlineNode[]): number | null => {
    for (const node of nodes) {
      const length = visibleLength(node, image);
      if (displayOffset <= seen + length) {
        if (node.children) return find(node.children);
        const inner = displayOffset - seen;
        // An image that is not shown as its source has no inside: before it or after it.
        if (node.type === 'image' && image && length !== node.text.length) return inner <= 0 ? node.from : node.to;
        const chunk = raw.slice(node.from, node.to);
        const start = chunk.indexOf(node.text);
        const base = node.from + (start < 0 ? 0 : start);
        return Math.min(base + inner, node.to);
      }
      seen += length;
    }
    return null;
  };
  return find(parseInlineTree(raw, keepEscapes)) ?? raw.length;
}

/* --------------------------------------------------------- link caret trap -- */
/*
 * A cell's markup is hidden the same way the top-level document's live mode
 * hides it (see `../../link-guard.ts`): `[label](url)` shows only
 * `label`, so a caret sitting right at the label's edge is a legal position
 * that LOOKS exactly like the end/start of the whole link. `insertBreak` and
 * the Backspace/Delete handling in table-widget.ts read raw caret offsets
 * straight off the DOM (`rawOffsetAtDom`) and used to split or delete right
 * there, tearing `[label](url)` apart. These three helpers are the raw-text
 * equivalent of link-guard.ts's guard — same shape, same trap, but no syntax
 * tree in common to hang one shared lookup off of, only the actual "which
 * edge is nearer" arithmetic (`nearestLinkEdge`), which both files import.
 */

/** The raw span of a link, and where its visible label sits inside it. */
interface LinkSpanBounds {
  outerFrom: number;
  outerTo: number;
  labelFrom: number;
  labelTo: number;
}

/**
 * The 'link' inline span covering or touching `pos`, if any — real
 * `[label](url)` markup only. A bare autolinked URL (the `INLINE_RULES` entry
 * above) has nothing hidden, raw and visible text are identical, so there is
 * no markup for it to corrupt and it is left out here.
 */
function linkSpanNear(text: string, pos: number): LinkSpanBounds | null {
  const leaves: InlineNode[] = [];
  const collect = (nodes: readonly InlineNode[]) => {
    for (const node of nodes) {
      if (node.children) collect(node.children);
      else leaves.push(node);
    }
  };
  collect(parseInlineTree(text));
  for (const span of leaves) {
    if (span.type !== 'link') continue;
    if (pos < span.from || pos > span.to) continue;
    if (span.to - span.from === span.text.length) continue; // bare URL
    const chunk = text.slice(span.from, span.to);
    const start = chunk.indexOf(span.text);
    const labelFrom = span.from + (start < 0 ? 0 : start);
    return { outerFrom: span.from, outerTo: span.to, labelFrom, labelTo: labelFrom + span.text.length };
  }
  return null;
}

/**
 * Where a split at `pos`, strictly inside `[outerFrom, outerTo)`, should
 * actually land: whichever end of the visible label (`[labelFrom, labelTo)`)
 * is nearer. Measured against the label rather than the outer span because
 * the destination is normally far longer than the label — a raw-span
 * tie-break would almost always (wrongly) push backward, before the link,
 * even for a caret sitting right at the label's own tail end.
 */
export function nearestLinkEdge(pos: number, labelFrom: number, labelTo: number, outerFrom: number, outerTo: number): number {
  return pos - labelFrom <= labelTo - pos ? outerFrom : outerTo;
}

/** `enterSafePos` (link-guard.ts) for a cell's raw line text instead of a syntax tree. */
export function enterSafeRawPos(text: string, pos: number): number {
  const span = linkSpanNear(text, pos);
  if (!span || pos <= span.outerFrom || pos >= span.outerTo) return pos;
  return nearestLinkEdge(pos, span.labelFrom, span.labelTo, span.outerFrom, span.outerTo);
}

export interface EnterSplit {
  /** Offset in the line text where the break goes (after any closing markers that directly follow the caret). */
  at: number;
  /** Closers written before the break so formatting stays balanced (innermost first). */
  close: string;
  /** The matching openers written right after it (outermost first). */
  open: string;
}

/**
 * Where Enter / Shift+Enter should split a cell line's text (marker-less, raw
 * markdown) at `pos`, so neither half carries a stray `**`. A caret that only
 * has closing markers after it (visually "after the bold word") splits after
 * them; one that only has opening markers before it splits before them; one
 * inside a formatted span closes the span before the break and reopens it after.
 */
export function enterSplit(text: string, pos: number): EnterSplit {
  let at = enterSafeRawPos(text, Math.max(0, Math.min(pos, text.length)));
  const tree = parseInlineTree(text);
  const isAtom = (node: InlineNode) => node.type === 'link' || node.type === 'status';
  const containers: InlineNode[] = [];
  // Re-descend after every snap: moving past one closing marker can land at the
  // end of the span that wraps it, which then has to be skipped as well.
  for (let guard = 0; guard < 64; guard++) {
    containers.length = 0;
    let level: readonly InlineNode[] = tree;
    let snapped = false;
    while (true) {
      const node = level.find((n) => n.type !== 'text' && at > n.from && at < n.to);
      if (!node) break;
      if (isAtom(node)) {
        at = at - node.from <= node.to - at ? node.from : node.to;
        snapped = true;
        break;
      }
      if (at <= node.contentFrom) {
        at = node.from;
        snapped = true;
        break;
      }
      if (at >= node.contentTo) {
        at = node.to;
        snapped = true;
        break;
      }
      containers.push(node);
      if (!node.children) break;
      level = node.children;
    }
    if (!snapped) break;
  }
  const close = [...containers].reverse().map((n) => text.slice(n.contentTo, n.to)).join('');
  const open = containers.map((n) => text.slice(n.from, n.contentFrom)).join('');
  return { at, close, open };
}

/**
 * The link span Backspace (`forward: false`) or Delete (`forward: true`)
 * would otherwise tear in half at `pos` — one of the four risky edges right
 * next to a folded marker — or null everywhere else, including mid-label,
 * which stays ordinary character-at-a-time editing.
 */
export function riskyLinkSpan(text: string, pos: number, forward: boolean): { from: number; to: number } | null {
  const span = linkSpanNear(text, pos);
  if (!span) return null;
  const risky = forward
    ? pos === span.outerFrom || pos === span.labelTo
    : pos === span.labelFrom || pos === span.outerTo;
  return risky ? { from: span.outerFrom, to: span.outerTo } : null;
}

/**
 * Clean pasted text for a cell's editor. Line structure is kept — the cell
 * editor is multi-line now and `cellTextToRaw` turns those lines into `<br>`s
 * on commit — while runs of spaces and tabs inside a line are collapsed, so a
 * copy out of a spreadsheet or a rendered page doesn't drag its layout in.
 *
 * The ONE piece of leading whitespace that survives is a list item's indent
 * (round 28): pasting a nested list — the single most likely thing to arrive
 * here from Confluence or another wiki — used to land every item at level one,
 * because collapsing runs of spaces ate exactly the two-per-level indent the
 * format encodes nesting with. The indent is snapped to the contract's grid so
 * a source that indents by four, or by tabs, still comes out as clean levels.
 *
 * Pipes are deliberately left alone because `serializeGfmTable` escapes them —
 * escaping here as well would write `\\|` and split the cell on the next parse.
 */
const PASTED_ITEM = /^([ \t]*)([-*+•·◦]|\d+[.)])([ \t]+)(.*)$/;

export function sanitizeCellPaste(text: string): string {
  const raw = text.replace(/\r\n?/g, '\n').split('\n');
  const items = raw.map((line) => PASTED_ITEM.exec(line));
  // The pasted source decides how wide ONE level is — 2 spaces, 4, or a tab —
  // and a single line can't tell us. So take the smallest non-zero indent in
  // the block as one level; relative nesting is what has to survive, and it
  // does for any consistent source.
  const indents = items
    .map((m) => (m ? m[1].replace(/\t/g, '  ').length : 0))
    .filter((n) => n > 0);
  const step = indents.length > 0 ? Math.min(...indents) : 2;
  const lines = raw.map((line, i) => {
    const m = items[i];
    if (!m) return line.replace(/[^\S\n]+/g, ' ').trim();
    const columns = m[1].replace(/\t/g, '  ').length;
    const depth = Math.round(columns / step);
    return `${'  '.repeat(depth)}${m[2]} ${m[4].replace(/[^\S\n]+/g, ' ').trim()}`;
  });
  while (lines.length > 0 && lines[0] === '') lines.shift();
  while (lines.length > 0 && lines[lines.length - 1] === '') lines.pop();
  return lines.join('\n');
}
