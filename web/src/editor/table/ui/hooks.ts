/**
 * What the table's UI code asks of the rest of the widget (stage 4, step 6).
 *
 * The cell session (`beginEdit` and its neighbours) lives in `session.ts` and
 * calls back into the rest of `ui/`, so those modules cannot import it without
 * a cycle. The session hands the implementations over once, when it loads
 * (`table-widget.ts` imports it, which is before any widget renders); the
 * forwarders below keep every call site in `ui/` an ordinary call.
 */
import type { GfmTable } from '../model/gfm-table';
import type { CellRef } from '../model/table-nav';
import type { TableHost } from '../host';

/** Where the caret goes when a cell opens for editing. */
export type FocusMode = 'all' | number;

export interface TableUiHooks {
  /** Opens the cell for editing. */
  beginEdit(host: TableHost, wrap: HTMLElement, cell: HTMLTableCellElement, focus?: FocusMode): void;
  /** Settles and parks the draft of the cell open on this grid, if any, before the grid is thrown away. */
  rescueCellDraft(wrap: HTMLElement): void;
  /** Opens the cell the last edit or insert asked for. */
  applyPendingFocus(host: TableHost, wrap: HTMLElement): void;
  /**
   * The grid is being redrawn after a change that is not this editor's own write:
   * decides what becomes of the cell open on it. Returns the cell's new address
   * when its field stays open, null when nothing is open or the cell was closed.
   */
  keepOpenCell(host: TableHost, wrap: HTMLElement, before: GfmTable | null, after: GfmTable): CellRef | null;
}

let hooks: TableUiHooks | null = null;

export function provideTableUiHooks(provided: TableUiHooks): void {
  hooks = provided;
}

function provided(): TableUiHooks {
  if (!hooks) throw new Error('table ui hooks were not provided');
  return hooks;
}

export function beginEdit(
  host: TableHost,
  wrap: HTMLElement,
  cell: HTMLTableCellElement,
  focus: FocusMode = 'all',
): void {
  provided().beginEdit(host, wrap, cell, focus);
}

export function rescueCellDraft(wrap: HTMLElement): void {
  provided().rescueCellDraft(wrap);
}

export function applyPendingFocus(host: TableHost, wrap: HTMLElement): void {
  provided().applyPendingFocus(host, wrap);
}

export function keepOpenCell(host: TableHost, wrap: HTMLElement, before: GfmTable | null, after: GfmTable): CellRef | null {
  return provided().keepOpenCell(host, wrap, before, after);
}
