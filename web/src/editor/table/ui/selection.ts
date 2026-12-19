/**
 * Which cells of a table are selected (stage 4, step 6).
 *
 * The range and the anchor live on the widget's own dataset, not in a module
 * variable: the grid is rebuilt after every document change and the dataset
 * survives it.
 */
import type { TableHost } from '../host';
import type { CellRange } from '../model/gfm-table';

/* ------------------------------------------------------- cell selection -- */

/*
 * Round 17 needs a *range* of cells to merge or paint, and it must not cost a
 * new piece of chrome. So: shift-click a second cell to select the rectangle
 * between it and the last cell touched (spreadsheet behaviour), or press a row
 * or column `…` handle, which selects that whole row/column before opening its
 * menu. A plain click anywhere clears it again.
 *
 * The range lives on the widget's own dataset rather than in a module variable
 * because the grid is rebuilt from scratch after every document change: the
 * dataset survives `updateDOM`, so a selection outlives the edit it triggered
 * (paint a colour, paint another) exactly the way the pending cell focus does.
 */

export function readRange(wrap: HTMLElement): CellRange | null {
  const raw = wrap.dataset.range;
  if (!raw) return null;
  const parts = raw.split(',').map(Number);
  if (parts.length !== 4 || parts.some((n) => !Number.isFinite(n))) return null;
  return { top: parts[0], left: parts[1], bottom: parts[2], right: parts[3] };
}

// Each editor has one active grid. Keep the range on its widget so it
// survives redraws and we avoid scanning the DOM on every keystroke.
const active = new WeakMap<TableHost, HTMLElement>();

export function selectedTable(host: TableHost): HTMLElement | undefined {
  const wrap = active.get(host);
  if (wrap && !wrap.isConnected) {
    active.delete(host);
    return undefined;
  }
  return wrap;
}

export function writeRange(host: TableHost, wrap: HTMLElement, range: CellRange | null): void {
  const previous = active.get(host);
  if (range) {
    if (previous && previous !== wrap) {
      delete previous.dataset.range;
      paintSelection(previous);
    }
    active.set(host, wrap);
    wrap.dataset.range = `${range.top},${range.left},${range.bottom},${range.right}`;
  } else {
    if (previous === wrap) active.delete(host);
    delete wrap.dataset.range;
  }
}

/** The range a command should act on: the selection, or the cell in hand. */
export function rangeFor(wrap: HTMLElement, fallback: CellRange): CellRange {
  return readRange(wrap) ?? fallback;
}

export const cellRange = (row: number, col: number): CellRange => ({
  top: row,
  bottom: row,
  left: col,
  right: col,
});

export function inRange(range: CellRange, row: number, col: number): boolean {
  return row >= range.top && row <= range.bottom && col >= range.left && col <= range.right;
}

export function readAnchor(wrap: HTMLElement): { row: number; col: number } | null {
  const row = Number(wrap.dataset.anchorRow);
  const col = Number(wrap.dataset.anchorCol);
  return Number.isFinite(row) && Number.isFinite(col) && wrap.dataset.anchorRow !== undefined
    ? { row, col }
    : null;
}

export function writeAnchor(wrap: HTMLElement, at: { row: number; col: number }): void {
  wrap.dataset.anchorRow = String(at.row);
  wrap.dataset.anchorCol = String(at.col);
}

/** Re-mark the selected cells in place — no re-render, so no lost focus. */
export function paintSelection(wrap: HTMLElement): void {
  const range = readRange(wrap);
  for (const cell of wrap.querySelectorAll<HTMLTableCellElement>('.cm-md-grid th, .cm-md-grid td')) {
    const row = Number(cell.dataset.row);
    const col = Number(cell.dataset.col);
    const rows = Number(cell.dataset.rowspan ?? 1);
    const cols = Number(cell.dataset.colspan ?? 1);
    // A merged cell counts as selected when any position it covers is.
    let hit = false;
    if (range) {
      for (let r = row; r < row + rows && !hit; r++) {
        for (let c = col; c < col + cols && !hit; c++) hit = inRange(range, r, c);
      }
    }
    if (hit) cell.dataset.selected = 'true';
    else delete cell.dataset.selected;
  }
}
