/**
 * Building a table widget's DOM from its markdown (stage 4, step 6): the frame,
 * the grid, the bar and the overlay.
 */
import {
  HEADER_ROW,
  boxAt,
  cellBg,
  columnWidths,
  parseGfmTable,
  tableLayout,
  type GfmTable,
} from '../model/gfm-table';
import type { TableHost } from '../host';
import { readRange, writeRange, inRange } from './selection';
import { findCell, isLiveWrite, isOwnWrite, setRendering } from './edit';
import { buildBar, syncPinned } from './panel';
import { mountControls } from './controls';
import { prepareCell } from './cell';
import { rescueCellDraft, applyPendingFocus, keepOpenCell } from './hooks';
import { graftAroundField } from './graft';

/**
 * A press anywhere on the widget that no control claims — the frame's
 * padding, the gap right of a narrow grid, the bar's empty stretch — must not
 * move the browser's selection: CodeMirror reads that as a caret at the
 * widget's position and unfolds the whole grid back to markdown source (the
 * owner, 24.09.2026: "I clicked somewhere on the table — it went into source").
 * Cells and buttons already prevent their own presses; this catches the
 * rest. Attached once — the element survives re-renders (see `updateDOM`).
 */
function guardWidgetPress(wrap: HTMLElement): void {
  if (wrap.dataset.pressGuard) return;
  wrap.dataset.pressGuard = 'true';
  wrap.addEventListener('mousedown', (event) => {
    const target = event.target as HTMLElement | null;
    if (!target || target.closest('.cm-md-cellinput, button, input, [contenteditable="true"]')) return;
    event.preventDefault();
  });
}

/** The table each widget last drew: what a collaborator's change is compared against. */
const drawn = new WeakMap<HTMLElement, GfmTable>();

export function render(wrap: HTMLElement, host: TableHost, source: string): void {
  guardWidgetPress(wrap);
  const table = parseGfmTable(source);
  const previous = drawn.get(wrap);
  // Insertions and deletions can change which cells occupy these coordinates.
  if (previous && (previous.rows.length !== table?.rows.length || previous.header.length !== table.header.length)) {
    writeRange(host, wrap, null);
    delete wrap.dataset.anchorRow;
    delete wrap.dataset.anchorCol;
  }
  if (table) drawn.set(wrap, table);
  else drawn.delete(wrap);

  // A change that is not this editor's own table write leaves an open cell open
  // (step 9, see `keepOpenCell`). A write of its own (a toolbar edit) goes
  // through the draft rescue below, as does a redraw with nothing to follow
  // (parse failure) or a failed graft; a widget being destroyed has its own
  // rescue in `TableWidget.destroy`.
  const kept = table && previous && (!isOwnWrite(host) || isLiveWrite(host)) ? keepOpenCell(host, wrap, host.wasReplaced(wrap) ? null : previous, table) : null;
  const field = kept ? wrap.querySelector<HTMLElement>('.cm-md-cellinput') : null;
  const oldCell = field?.closest('td, th') ?? null;
  const oldScroll = oldCell?.closest('.cm-md-table-scroll') ?? null;

  if (!table) {
    rescueCellDraft(wrap);
    wrap.replaceChildren();
    const fallback = document.createElement('pre');
    fallback.className = 'cm-md-table-fallback';
    fallback.textContent = source;
    wrap.appendChild(fallback);
    return;
  }

  // Grid size is stamped here rather than counted off the DOM: a merged header
  // row has fewer `<th>`s than the table has columns, and cell navigation must
  // still know the real shape.
  wrap.dataset.cols = String(table.header.length);
  wrap.dataset.rows = String(table.rows.length);
  wrap.dataset.display = table.attrs?.display ?? 'narrow';

  const scroll = document.createElement('div');
  scroll.className = 'cm-md-table-scroll';

  const frame = document.createElement('div');
  frame.className = 'cm-md-table-frame';
  frame.appendChild(buildGrid(host, wrap, table));

  const overlay = document.createElement('div');
  overlay.className = 'cm-md-table-overlay';
  frame.appendChild(overlay);

  scroll.appendChild(frame);
  const freshCell = kept && field ? findCell(scroll, kept) : null;
  const bar = buildBar(host, wrap, table);
  let grafted = false;
  if (field && oldCell && oldScroll && freshCell && oldScroll.parentElement === wrap) {
    grafted = graftAroundField(oldScroll, scroll, oldCell, freshCell, field);
  }
  if (grafted) {
    for (const child of [...wrap.children]) if (child !== oldScroll) child.remove();
    wrap.appendChild(bar);
  } else {
    // Before `replaceChildren` throws an open cell editor away with the rest of
    // the grid — see the draft-rescue section.
    rescueCellDraft(wrap);
    wrap.replaceChildren(scroll, bar);
  }
  syncPinned(host, wrap);

  const shown = grafted ? (oldScroll as HTMLElement) : scroll;
  const shownFrame = shown.querySelector<HTMLElement>('.cm-md-table-frame') ?? frame;
  const shownOverlay = shownFrame.querySelector<HTMLElement>('.cm-md-table-overlay') ?? overlay;
  mountControls(host, wrap, shownFrame, shownOverlay, table);
  setRendering(true);
  try {
    applyPendingFocus(host, wrap);
  } finally {
    setRendering(false);
  }
}

function buildGrid(host: TableHost, wrap: HTMLElement, table: GfmTable): HTMLTableElement {
  const grid = document.createElement('table');
  grid.className = 'cm-md-grid';
  if (table.attrs?.layout === 'columns') grid.classList.add('cm-md-grid--columns');

  const layout = tableLayout(table);
  const widths = columnWidths(table);
  const selection = readRange(wrap);

  // A `<colgroup>` is always emitted, widths or not: it is also what the
  // overlay measures columns off, and a merged header row no longer has one
  // `<th>` per column to measure instead.
  const group = document.createElement('colgroup');
  for (let col = 0; col < table.header.length; col++) {
    const element = document.createElement('col');
    const width = widths.get(col);
    if (width) element.style.width = width;
    group.appendChild(element);
  }
  grid.appendChild(group);
  if (widths.size > 0) grid.dataset.sized = 'true';
  if (
    widths.size === table.header.length &&
    [...widths.values()].every((width) => /^\d{1,4}px$/.test(width))
  ) {
    grid.dataset.pixelSized = 'true';
  }

  const emit = (parent: HTMLElement, row: number, cells: readonly string[], tag: 'th' | 'td') => {
    cells.forEach((text, col) => {
      const box = boxAt(layout, row, col);
      if (!box || box.row !== row + 1 || box.col !== col) return; // covered
      const cell = document.createElement(tag);
      if (box.colSpan > 1) cell.colSpan = box.colSpan;
      if (box.rowSpan > 1) cell.rowSpan = box.rowSpan;
      prepareCell(cell, host, wrap, row, col, text, table.align[col], {
        bg: cellBg(table, row, col),
        rowSpan: box.rowSpan,
        colSpan: box.colSpan,
        selected: selection ? inRange(selection, row, col) : false,
      });
      parent.appendChild(cell);
    });
  };

  const head = document.createElement('tr');
  emit(head, HEADER_ROW, table.header, 'th');
  const thead = document.createElement('thead');
  thead.appendChild(head);
  grid.appendChild(thead);

  const tbody = document.createElement('tbody');
  table.rows.forEach((cells, row) => {
    const tr = document.createElement('tr');
    emit(tr, row, cells, 'td');
    tbody.appendChild(tr);
  });
  grid.appendChild(tbody);

  return grid;
}
