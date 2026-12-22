/**
 * Writing a table edit back to the document, and finding cells in the grid
 * (stage 4, step 6).
 *
 * `rendering` is the one flag shared by `render` and the writer: an edit asked
 * for while a grid renders waits until the editor's update is over.
 */
import { parseGfmTable, serializeGfmTable, type GfmTable } from '../model/gfm-table';
import { t } from '../../i18n';
import { lineChanges, unpaddedLineChanges } from '../model/line-changes';
import { quoteLines, unquoteLines } from '../../live-decorations';
import type { CellRef } from '../model/table-nav';
import type { TableHost } from '../host';

type Mutation = (table: GfmTable) => GfmTable | null;

/* --------------------------------------------------------------- writing -- */

interface EditOptions {
  /**
   * Cell to open once the grid has been rebuilt — the same handover Tab uses,
   * see `applyPendingFocus`. Also what keeps the viewport still: a structural
   * edit that leaves focus nowhere is the one that jumps (below).
   */
  focus?: CellRef;
  /**
   * Let CodeMirror move the viewport. Only the cell editor's own commit wants
   * that: it re-opens the next cell, and walking off the end of a long table
   * with Tab is supposed to follow the caret down.
   */
  hold?: boolean;
  /**
   * Where the table starts, when the caller already knows. Only the draft
   * rescue passes it: by the time that runs its `wrap` may be out of the
   * document, and `posAtDOM` has nothing to answer with.
   */
  at?: number;
  /**
   * One keystroke's write of the open cell (the `tableLiveWrite` flag): the cell's
   * line only, the columns' padding left as it is (it is set right when the cell
   * closes, see `unpaddedLineChanges`), and the redraw it causes keeps the open
   * cell's field in place (`isLiveWrite`).
   */
  live?: boolean;
  /** The write joins the document's last undo step (`TableHost.joinUndo`): the alignment a live cell does when it closes. */
  joinUndo?: boolean;
}

/**
 * Scroll a cell into view only when it is outside the viewport. Runs after
 * `holdViewport`'s own restore frame (it queues its frame first), so the held
 * position wins unless the cell really is off screen.
 */
export function revealCell(wrap: HTMLElement, ref: CellRef): void {
  if (typeof requestAnimationFrame !== 'function') return;
  requestAnimationFrame(() => {
    const cell = findCell(wrap, ref);
    cell?.scrollIntoView?.({ block: 'nearest', inline: 'nearest' });
  });
}

/**
 * Re-resolve the table at commit time — remote peers may have moved it — then
 * write the regenerated markdown. Returns whether a document change was made.
 */
export function applyEdit(
  host: TableHost,
  wrap: HTMLElement,
  mutate: Mutation,
  options: EditOptions = {},
): boolean {
  // Called while a grid renders: opening the cell a `+` asked for focuses it,
  // which blurs a cell still open in ANOTHER table, and that cell's commit
  // landed here inside CodeMirror's update ("Calls to EditorView.update are
  // not allowed while an update is in progress" — the draft was lost). The
  // edit waits until the update is over.
  if (rendering) {
    queueMicrotask(() => {
      if (wrap.isConnected) applyEdit(host, wrap, mutate, options);
    });
    return true;
  }
  const at = options.at ?? host.positionOf(wrap);
  const range = host.readTable(at);
  if (!range) {
    host.toast(t('table.errorMoved'));
    return false;
  }
  // A table inside a callout is written as `> …` lines: parse without the
  // prefix, put it back on every line (blank ones included) when writing.
  const written = range.text;
  const source = range.prefix ? unquoteLines(written) : written;
  const table = parseGfmTable(source);
  if (!table) {
    host.toast(t('table.errorParse'));
    return false;
  }
  const edited = mutate(table);
  if (!edited) return false;
  const next = serializeGfmTable(edited);
  if (next === source) return false;
  let insert = quoteLines(next, range.prefix);
  // The first formatting change adds a [//] definition. A blank line keeps
  // Markdown from treating it as part of the preceding paragraph.
  if (!range.prefix && !table.attrs && edited.attrs && range.from > 0) {
    const doc = host.docText();
    const previous = doc.slice(doc.lastIndexOf('\n', range.from - 2) + 1, range.from - 1);
    if (previous.trim()) insert = '\n' + insert;
  }

  if (options.focus) {
    wrap.dataset.focusRow = String(options.focus.row);
    wrap.dataset.focusCol = String(options.focus.col);
  }
  const release = options.hold === false ? null : host.holdViewport();
  try {
    // Only the lines that differ: the serializer pads columns, so a plain
    // common-prefix trim would still rewrite every row after a width change.
    const changes = (options.live ? unpaddedLineChanges : lineChanges)(written, insert).map((c) => ({
      from: range.from + c.from,
      to: range.from + c.to,
      insert: c.insert,
    }));
    if (options.live && changes.length === 0) return false; // only padding would change
    writingHere.add(host);
    if (options.live) liveWrites.add(host);
    if (options.joinUndo) host.joinUndo(() => host.write(changes));
    else host.write(changes);
  } finally {
    writingHere.delete(host);
    liveWrites.delete(host);
    release?.();
    // The request belongs to the render this edit causes; a widget CodeMirror
    // chose not to re-render must not pick it up three edits later.
    if (options.focus) {
      delete wrap.dataset.focusRow;
      delete wrap.dataset.focusCol;
    }
  }
  return true;
}

/**
 * True while `render` is running. `render` reaches `beginEdit` through
 * `applyPendingFocus` (that is how Tab lands in the next cell), and on the
 * `updateDOM` path that whole chain runs inside CodeMirror's update — so the
 * position such a session starts with is not one `posAtDOM` can be trusted
 * for. It is left null and the update listener fills it in a moment later.
 */
let rendering = false;

/**
 * True while `applyEdit` has this host's document write in hand: the redraw that
 * follows is this editor's own doing, not a collaborator's (step 9). An open
 * cell survives the second kind only.
 */
const writingHere = new WeakSet<TableHost>();

export function isOwnWrite(host: TableHost): boolean {
  return writingHere.has(host);
}

/** True while the write in hand is one keystroke of an open cell (`EditOptions.live`): the cell stays open through its redraw. */
const liveWrites = new WeakSet<TableHost>();

export function isLiveWrite(host: TableHost): boolean {
  return liveWrites.has(host);
}

/** `render` brackets its run with this; everything else only reads `isRendering`. */
export function setRendering(value: boolean): void {
  rendering = value;
}

export function isRendering(): boolean {
  return rendering;
}

/* --------------------------------------------------------------- editing -- */

/**
 * The cell drawn at a position — the anchor itself when that position is inside
 * a merged one, so navigation that walks into a covered cell lands on the cell
 * the author can actually see.
 */
export function findCell(wrap: HTMLElement, ref: CellRef): HTMLTableCellElement | null {
  const exact = wrap.querySelector<HTMLTableCellElement>(
    `[data-row="${ref.row}"][data-col="${ref.col}"]`,
  );
  if (exact) return exact;

  for (const cell of wrap.querySelectorAll<HTMLTableCellElement>('.cm-md-grid th, .cm-md-grid td')) {
    const row = Number(cell.dataset.row);
    const col = Number(cell.dataset.col);
    const rows = Number(cell.dataset.rowspan ?? 1);
    const cols = Number(cell.dataset.colspan ?? 1);
    if (ref.row >= row && ref.row < row + rows && ref.col >= col && ref.col < col + cols) return cell;
  }
  return null;
}

/**
 * The table's real shape. Counted off the widget's own dataset rather than the
 * DOM: a merged header row has fewer `<th>`s than the table has columns.
 */
export function gridSize(wrap: HTMLElement): { cols: number; rows: number } {
  const cols = Number(wrap.dataset.cols);
  const rows = Number(wrap.dataset.rows);
  return {
    cols: Number.isFinite(cols) && cols > 0 ? cols : wrap.querySelectorAll('thead th').length,
    rows: Number.isFinite(rows) ? rows : wrap.querySelectorAll('tbody tr').length,
  };
}
