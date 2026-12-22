/**
 * The editable GFM table grid — the one and only table editor (round 21; the
 * crepe/milkdown dialog the previous round added was cut).
 *
 * The widget holds no state. Every commit re-reads the table from the document,
 * applies a pure transform from gfm-table.ts and writes the whole table back as
 * one text edit — so Yjs, undo and remote peers all see a normal text change.
 *
 * What round 21 added on top of that, all of it inside this one widget:
 *
 * - **Edge affordances.** Hovering anywhere near a border between two columns
 *   or two rows lights up a `+` that inserts there. The *hover* target is a
 *   14px band on each side of the border (the owner's complaint about the old
 *   controls was that they were impossible to hit), but only the little `+`
 *   button itself takes pointer events — the band is click-through, so text
 *   near a cell edge is still text.
 * - **`…` handles** above every column and left of every row, opening a menu
 *   with alignment, insert-before/after and delete. The old per-cell align and
 *   delete buttons are gone; those actions live here now.
 * - **Column drag.** Press a column's handle and drag it across the grid to
 *   move the whole column, cells and alignment with it.
 * - **Multi-line cells.** A cell edits as a small text block; Enter is a line
 *   break inside it, not a jump to the next row. The file still holds one pipe
 *   row per table row because the break is written as `<br>` — see gfm-table.ts.
 *   `/` inside a cell opens a mini-slash for headings and list blocks, which
 *   render semantically inside the grid without turning the table into HTML.
 *
 * Round 28 finishes that last point: a cell's list is drawn as an actual
 * `<ul>`/`<ol>` tree (`renderCell`), Enter continues it and Tab / Shift+Tab
 * change an item's level without taking the focus out of the cell, and what
 * lands in the file is the shape `markdown/tableSyntax.ts` defines — the same
 * one the reading renderer and the Confluence importer speak.
 */
import { syntaxTree } from '@codemirror/language';
import { EditorView, ViewPlugin, WidgetType } from '@codemirror/view';
import type { Extension } from '@codemirror/state';
import { undoFacet } from '../../collab/undo';
import { t } from '../../i18n';
import { pastedImages, pastedTable, tablePasteEdit } from '../../block-paste';
export { pastedImages, pastedTable, tablePasteEdit } from '../../block-paste';
import { clipboardHtml } from '../../copy-html';
import {
  clearCellRange,
  pasteCellGrid,
  parseGfmTable,
  rangeClipboardText,
  type CellRange,
  type GfmTable,
} from '../model/gfm-table';
import { isLive } from '../../live-preview';
import { tableRangeAt, unquoteLines } from '../../live-decorations';
import { type CellRef } from '../model/table-nav';
import type { TableHost } from '../host';
import { cmTableHost } from './cm-host';
import { forgetReplacedTables, recordTablePosition } from './table-position';
import { clipboardGrid } from '../ui/clipboard-grid';
import { isFieldComposing } from '../ui/cell-field';
import { cellRange, readRange, selectedTable, writeAnchor, writeRange, paintSelection } from '../ui/selection';
import { applyEdit, findCell, isOwnWrite } from '../ui/edit';
import { trackTableHeaders } from '../../../markdown/stickyTableHeaders';
import { observers } from '../ui/controls';
import { render } from '../ui/render';
import { beginEdit, rescueCellDraft, settleAfterUpdate } from '../ui/session';

// Set by the slash command that inserts a table; the session holds the request.
export { requestTableFocus } from '../ui/session';

export class TableWidget extends WidgetType {
  constructor(
    readonly source: string,
    readonly lang: string,
    /** Where the table starts in the document: the decoration's `from`. Not part of identity. */
    readonly from?: number,
    /** Where it ends: the decoration's `to`. Not part of identity either. */
    readonly to?: number,
  ) {
    super();
  }

  eq(other: TableWidget): boolean {
    // The grid renders translated button labels, so language is part of identity.
    return other.source === this.source && other.lang === this.lang;
  }

  get estimatedHeight(): number {
    return 120;
  }

  toDOM(view: EditorView): HTMLElement {
    const wrap = document.createElement('div');
    wrap.className = 'cm-md-block cm-md-table-widget';
    wrap.contentEditable = 'false';
    recordTablePosition(wrap, this.from, this.to);
    render(wrap, cmTableHost(view), this.source);
    return wrap;
  }

  /**
   * Reusing the DOM (rather than letting CodeMirror rebuild the widget) is what
   * lets Tab move to the next cell across a commit: the element survives the
   * document change and picks the pending focus back up without a flicker.
   */
  updateDOM(dom: HTMLElement, view: EditorView): boolean {
    recordTablePosition(dom, this.from, this.to);
    render(dom, cmTableHost(view), this.source);
    return true;
  }

  destroy(dom: HTMLElement): void {
    // Last moment at which the draft in an open cell still exists: CodeMirror
    // calls this before it detaches the node (`destroyDropped` runs ahead of
    // `sync` in DocView.updateInner). See `rescueCellDraft`.
    rescueCellDraft(dom);
    observers.get(dom)?.disconnect();
    observers.delete(dom);
  }
}

/* ------------------------------------------------------ range clipboard -- */

/*
 * A shift-click range of cells lives on the widget's dataset, out of
 * CodeMirror's sight: its copy found an empty editor selection and put nothing
 * on the clipboard (the owner, 29.11: "selected a few rows, Ctrl+C, Ctrl+V in
 * the text below, and nothing"). Copy now takes the cells as a Markdown table
 * (one cell as its text), with the rendered table as the HTML twin, and a
 * table pasted into text goes in as a block of its own (`tablePasteAsBlock`).
 */

function clearRange(host: TableHost): void {
  const wrap = selectedTable(host);
  if (!wrap) return;
  writeRange(host, wrap, null);
  paintSelection(wrap);
}

/** The table a widget draws, read from the document the way `applyEdit` reads it. */
function tableOf(host: TableHost, wrap: HTMLElement): GfmTable | null {
  let at: number;
  try {
    at = host.positionOf(wrap);
  } catch {
    return null;
  }
  const range = host.readTable(at);
  if (!range) return null;
  const written = range.text;
  return parseGfmTable(range.prefix ? unquoteLines(written) : written);
}

function copyCellRange(event: ClipboardEvent, host: TableHost, cut: boolean): boolean {
  const data = event.clipboardData;
  if (!data) return false;
  // An open cell editor copies its own text.
  const active = document.activeElement;
  if (active instanceof HTMLTextAreaElement || active instanceof HTMLInputElement) return false;
  const wrap = selectedTable(host);
  const picked = wrap && readRange(wrap);
  if (!wrap) return false;
  if (!picked) return true;
  const table = tableOf(host, wrap);
  if (!table) return true;
  const text = rangeClipboardText(table, picked);
  event.preventDefault();
  data.clearData();
  data.setData('text/plain', text);
  try {
    data.setData('text/html', clipboardHtml(text, host.pageContext()));
  } catch {
    // The HTML twin is an enhancement; the Markdown alone is a correct copy.
  }
  if (cut && !host.readOnly) applyEdit(host, wrap, (current) => clearCellRange(current, picked));
  return true;
}

/** Paste a clipboard block into a single table in one undo step. */
function pasteCellRange(view: EditorView, host: TableHost, event: ClipboardEvent): void {
  const target = event.target as HTMLElement;
  const field = target.closest<HTMLElement>('.cm-md-cellinput');
  const wrap = field ? field.closest<HTMLElement>('.cm-md-table-widget') : selectedTable(host);
  if (!wrap || (!field && target !== view.contentDOM)) return;
  const cell = field?.closest<HTMLTableCellElement>('td, th');
  const picked = cell ? cellRange(Number(cell.dataset.row), Number(cell.dataset.col)) : readRange(wrap);
  const grid = event.clipboardData && clipboardGrid(event.clipboardData, !field);
  if (field && !grid) return;

  // Run before the URL, image and page text paste handlers.
  event.preventDefault();
  event.stopPropagation();
  if (!picked || !grid || host.readOnly || !host.isLive() || (field && isFieldComposing(field))) return;
  field?.blur();
  if (!wrap.isConnected) return;
  let pasted: CellRange | undefined;
  const manager = view.state.facet(undoFacet)?.undoManager;
  manager?.stopCapturing();
  try {
    applyEdit(host, wrap, (current) => {
      const result = pasteCellGrid(current, picked, grid);
      if ('error' in result) {
        host.toast(t('table.' + result.error));
        return null;
      }
      pasted = result.range;
      return result.table;
    });
  } finally {
    manager?.stopCapturing();
  }
  if (!pasted || !wrap.isConnected) return;
  writeAnchor(wrap, { row: pasted.top, col: pasted.left });
  writeRange(host, wrap, pasted);
  paintSelection(wrap);
  host.focus();
}

/**
 * CodeMirror skips events inside widgets. Capture clicks before a cell
 * or menu button stops propagation. After a Shift-click the document
 * has focus but the command still belongs to the grid.
 */
const cellRangeEvents = ViewPlugin.define((view) => {
  const dom = view.contentDOM;
  const host = cmTableHost(view);
  const press = (event: MouseEvent) => {
    const target = event.target as HTMLElement;
    const wrap = target.closest<HTMLElement>('.cm-md-table-widget');
    if (selectedTable(host) !== wrap) clearRange(host);
    // A table at the end of the document leaves no room for a cursor below it.
    // Clear the previous paragraph selection even in that case.
    const { main } = view.state.selection;
    if (wrap && !main.empty) {
      const table = host.readTable(host.positionOf(wrap));
      if (table) {
        const anchor = table.to < view.state.doc.length ? table.to + 1 : Math.max(0, table.from - 1);
        view.dispatch({ selection: { anchor } });
      }
    }
  };
  const key = (event: KeyboardEvent) => {
    if (event.target !== dom) return;
    const wrap = selectedTable(host);
    if (!wrap) return;
    const remove = event.key === 'Backspace' || event.key === 'Delete';
    if (!remove && event.key !== 'Escape' && event.key !== 'Enter' &&
        (event.ctrlKey || event.metaKey || event.key.length !== 1)) return;
    event.preventDefault();
    event.stopPropagation();
    if (event.key === 'Escape') clearRange(host);
    if (remove && !host.readOnly) {
      const range = readRange(wrap);
      if (range) applyEdit(host, wrap, (table) => clearCellRange(table, range));
    }
  };
  const paste = (event: ClipboardEvent) => pasteCellRange(view, host, event);
  // Typing must leave the paragraph below the table intact.
  const preventInput = (event: Event) => {
    if (event.target === dom && selectedTable(host)) event.preventDefault();
  };
  dom.addEventListener('mousedown', press, true);
  dom.addEventListener('keydown', key, true);
  dom.addEventListener('beforeinput', preventInput, true);
  dom.addEventListener('paste', paste, true);
  return {
    destroy() {
      dom.removeEventListener('mousedown', press, true);
      dom.removeEventListener('keydown', key, true);
      dom.removeEventListener('beforeinput', preventInput, true);
      dom.removeEventListener('paste', paste, true);
    },
  };
});

export const tableRangeClipboard: Extension = [
  ViewPlugin.define((view) => {
    const tracker = trackTableHeaders(view.contentDOM, '.cm-md-table-widget[data-pinned="true"] > .cm-md-table-scroll');
    return { docViewUpdate: tracker.schedule, destroy: tracker.destroy };
  }),
  cellRangeEvents,
  EditorView.domEventHandlers({
    copy: (event, view) => copyCellRange(event, cmTableHost(view), false),
    cut: (event, view) => copyCellRange(event, cmTableHost(view), true),
    paste: (event, view) => {
      // Source mode pastes exactly what was copied.
      if (view.state.readOnly || !isLive(view.state)) return false;
      // Files are uploads (uploads.ts), whatever text rides along.
      if ((event.clipboardData?.files.length ?? 0) > 0) return false;
      const plain = event.clipboardData?.getData('text/plain') ?? '';
      const table = pastedTable(plain) ?? pastedImages(plain);
      if (!table) return false;
      const main = view.state.selection.main;
      // Inside revealed table source the rows are text like any other.
      if (tableRangeAt(view.state.doc, syntaxTree(view.state), main.from)) return false;
      event.preventDefault();
      const edit = tablePasteEdit(view.state.doc, main.from, main.to, table);
      view.dispatch({
        changes: { from: edit.from, to: edit.to, insert: edit.insert },
        selection: { anchor: edit.caret },
        scrollIntoView: true,
        userEvent: 'input.paste'
      });
      return true;
    }
  }),
  EditorView.updateListener.of((update) => {
    const host = cmTableHost(update.view);
    // External edits can change the data at the saved coordinates.
    if ((update.docChanged && !isOwnWrite(host)) || update.selectionSet) clearRange(host);
  }),
];

/* ---------------------------------------------------------- draft rescue -- */

/**
 * Keeps cell positions current and writes rescued drafts, both once the view
 * is idle again (the session does the work, see `ui/session.ts`). Part of
 * `livePreview`, so every editor that can show a table grid has it.
 */
export const tableCellRescue = EditorView.updateListener.of((update) => {
  settleAfterUpdate(cmTableHost(update.view), (pos) => update.changes.mapPos(pos, 1));
  forgetReplacedTables(update.view);
});

/**
 * Open a specific cell of the table widget mounted at `tableFrom` — the entry
 * point block-nav.ts uses when Up/Down arrows straight into a table (see its
 * module doc). Unlike `requestTableFocus`, this widget is already mounted:
 * there is no fresh render to pick a pending focus up on, so the DOM has to be
 * found and opened directly, the same way a mouse click does. `wrap.dataset`
 * carries no id of its own, so every candidate is checked by `posAtDOM`
 * against the table's own document position — cheap, since a page rarely has
 * more than a handful of tables.
 *
 * Returns false when no mounted widget matches (should not normally happen:
 * the caller only gets here once `computeBlockSpecs` has already confirmed a
 * table sits at `tableFrom` in the current, live-mode document), so the
 * caller can fall back to a plain skip-over instead of doing nothing.
 */
export function openTableCellAt(view: EditorView, tableFrom: number, ref: CellRef): boolean {
  const host = cmTableHost(view);
  for (const wrap of host.widgets()) {
    let at: number;
    try {
      at = host.positionOf(wrap);
    } catch {
      continue;
    }
    if (at !== tableFrom) continue;
    const cell = findCell(wrap, ref);
    if (!cell) return false;
    beginEdit(host, wrap, cell, 'all');
    return true;
  }
  return false;
}
