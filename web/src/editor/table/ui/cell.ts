/**
 * One cell of the grid (stage 4, step 6): its element, the dataset the widget
 * reads back, and the press and click handlers that select it or open it.
 */
import {
  displayToRawOffset,
  imageInGrid,
  cellLineToText,
  normalizeRange,
  parseCellLine,
  setCell,
  splitCellLines,
  toggleCellTask,
  type BgToken,
  type ColumnAlign,
} from '../model/gfm-table';
import { bgClass } from '../../../markdown/tableSyntax';
import { resolveAssetSrc } from '../../paths';
import type { TableHost } from '../host';
import { readRange, writeRange, readAnchor, writeAnchor, paintSelection } from './selection';
import { applyEdit } from './edit';
import { beginEdit, type FocusMode } from './hooks';
import { openCellStartPopover } from './start-popover';
import { renderCell } from './inline';

/* ------------------------------------------------------------ cell chrome -- */

interface CellChrome {
  bg: BgToken | null;
  rowSpan: number;
  colSpan: number;
  selected: boolean;
}

export function prepareCell(
  cell: HTMLTableCellElement,
  host: TableHost,
  wrap: HTMLElement,
  row: number,
  col: number,
  raw: string,
  align: ColumnAlign,
  chrome: CellChrome = { bg: null, rowSpan: 1, colSpan: 1, selected: false },
): void {
  cell.dataset.row = String(row);
  cell.dataset.col = String(col);
  cell.dataset.raw = raw;
  cell.dataset.rowspan = String(chrome.rowSpan);
  cell.dataset.colspan = String(chrome.colSpan);
  if (align) cell.style.textAlign = align;
  // The same class vocabulary the reading view uses, so one palette is defined
  // in two stylesheets rather than two palettes drifting apart.
  if (chrome.bg) cell.classList.add(bgClass(chrome.bg));
  if (chrome.selected) cell.dataset.selected = 'true';

  const content = document.createElement('div');
  content.className = 'cm-md-cell';
  const ctx = host.pageContext();
  renderCell(
    content,
    raw,
    row,
    col,
    (line) => applyEdit(host, wrap, (table) => setCell(table, row, col, toggleCellTask(raw, line))),
    false,
    { resolveSrc: (src) => resolveAssetSrc(src, ctx.space, ctx.pagePath, ctx.shareToken, ctx.attachment) },
  );
  cell.appendChild(content);

  cell.addEventListener('mousedown', (event) => {
    // The address and text are read now: an open cell survives a collaborator's
    // edit with this element, which may have moved to another row or column.
    const row = Number(cell.dataset.row);
    const col = Number(cell.dataset.col);
    const raw = cell.dataset.raw ?? '';
    const target = event.target as HTMLElement;
    // The open rich editor owns its native caret and selection. Preventing a
    // nested press here would pin the caret to the point where the cell first
    // opened.
    if (target.closest('.cm-md-cellinput')) return;
    if (target.closest('button') || target.closest('input')) return;
    // Still prevented for the secondary button: without it the browser drops a
    // caret into the widget's position and CodeMirror unfolds the whole grid
    // back to markdown source, out from under the menu that is about to open.
    event.preventDefault();
    // Everything past here is the primary button's. A right-click belongs to
    // the context menu (`onContextMenu` in mountControls) and must neither open
    // the cell for editing nor throw away the selection the menu will act on.
    if (event.button !== 0) return;
    // Shift extends a selection instead of opening the cell — the only way to
    // say "these cells" without inventing a new control for it.
    if (event.shiftKey) {
      // `preventDefault` above means the open cell editor would never lose
      // focus by itself; commit it before the selection replaces it.
      wrap.querySelector<HTMLTextAreaElement>('.cm-md-cellinput')?.blur();
      const anchor = readAnchor(wrap) ?? { row, col };
      writeRange(host, wrap, normalizeRange(anchor, { row, col }));
      paintSelection(wrap);
      // The press was prevented, so focus fell to the page; the editor takes
      // it back, so Cmd/Ctrl+C reaches `tableRangeClipboard`.
      host.focus();
      return;
    }
    writeAnchor(wrap, { row, col });
    if (readRange(wrap)) {
      writeRange(host, wrap, null);
      paintSelection(wrap);
    }
    // Caret where the pointer landed, so clicking into a word behaves like text.
    const focus = caretFromPoint(raw, event);
    // A click on another cell while one is open: `beginEdit` focuses the new
    // field, which blurs and commits the old one — and a real commit rebuilds
    // the grid, taking the new field with it, so the clicked cell never opened
    // after an edit (the owner, 24.09.2026: "I wrote into a cell and clicked
    // the neighboring one with the mouse"). Leaving it as the pending focus makes the rebuild reopen it
    // at the same caret; `commit` reads the same marks when nothing was typed.
    const open = wrap.querySelector<HTMLElement>('.cm-md-cellinput');
    if (open && !cell.contains(open)) {
      wrap.dataset.focusRow = String(row);
      wrap.dataset.focusCol = String(col);
      wrap.dataset.focusMode = String(focus);
    }
    const markerLine = orderedMarkerLine(event);
    const markerBox = (event.target as HTMLElement).getBoundingClientRect();
    beginEdit(host, wrap, cell, focus);
    // The number of an ordered line on the rendered cell: the editor opens and
    // asks where the numbering starts.
    const opened = cell.querySelector<HTMLTextAreaElement>('.cm-md-cellinput');
    if (markerLine !== null && opened && !open) {
      openCellStartPopover(opened, markerLine, { x: markerBox.left, y: markerBox.bottom + 4 });
    }
  });

  cell.addEventListener('dblclick', (event) => {
    const target = event.target as HTMLElement;
    if (target.closest('button') || target.closest('input')) return;
    // An open cell keeps the browser's own double-click — a WORD, the way any
    // text field does. It used to select the whole cell instead (the owner,
    // 24.09.2026: "the whole line gets selected, selecting one word is impossible"),
    // which also made the formatting bar useless for anything but the lot.
    if (cell.querySelector('.cm-md-cellinput')) return;
    event.preventDefault();
    beginEdit(host, wrap, cell, 'all');
  });
}

/**
 * Translate a click in the *rendered* cell into an offset in the cell's
 * editable text: which rendered line was hit, how far into its visible text the
 * pointer landed, and where that is once markers (`**`, backticks, the list
 * prefix) are counted back in.
 */
function caretFromPoint(raw: string, event: MouseEvent): FocusMode {
  // Offsets address the editing text, where block directives read as `## Title` / `> Text`.
  const lines = splitCellLines(raw).map(cellLineToText);
  const hit = (event.target as HTMLElement).closest<HTMLElement>('.cm-md-cell-line');
  const index = hit ? Number(hit.dataset.line) : lines.length - 1;
  if (!Number.isFinite(index) || index < 0 || index >= lines.length) return 'all';

  let base = 0;
  for (let i = 0; i < index; i++) base += lines[i].length + 1;

  const parsed = parseCellLine(lines[index]);
  const text = hit?.querySelector<HTMLElement>('.cm-md-cell-text');
  const point = text ? displayOffsetAt(text, event.clientX, event.clientY) : null;
  if (point === null) return base + lines[index].length;
  // A press right after a picture sits at the box's edge in the DOM, which has no text length of its own.
  if (point.afterImageTo !== null) return base + parsed.marker.length + point.afterImageTo;
  // The grid's <img> takes no text (a placeholder only its alt): the source's own length must not be counted.
  return base + parsed.marker.length + displayToRawOffset(parsed.text, point.display, imageInGrid);
}

/** Character offset in the rendered text under the given viewport point. */
function displayOffsetAt(
  content: HTMLElement,
  x: number,
  y: number,
): { display: number; afterImageTo: number | null } | null {
  const doc = content.ownerDocument;
  let range: Range | null = null;

  const legacy = doc as Document & { caretRangeFromPoint?: (x: number, y: number) => Range | null };
  const modern = doc as Document & {
    caretPositionFromPoint?: (x: number, y: number) => { offsetNode: Node; offset: number } | null;
  };

  if (typeof legacy.caretRangeFromPoint === 'function') {
    range = legacy.caretRangeFromPoint(x, y);
  } else if (typeof modern.caretPositionFromPoint === 'function') {
    const position = modern.caretPositionFromPoint(x, y);
    if (position) {
      range = doc.createRange();
      range.setStart(position.offsetNode, position.offset);
    }
  }

  if (!range || !content.contains(range.startContainer)) return null;
  const measureRange = doc.createRange();
  measureRange.selectNodeContents(content);
  measureRange.setEnd(range.startContainer, range.startOffset);
  // The caret landed between children of an element, right after a picture.
  // Chrome reports it either between the children of the element, or at the very start of the text after the picture.
  const start = range.startContainer;
  const before =
    start.nodeType === Node.ELEMENT_NODE
      ? start.childNodes[range.startOffset - 1]
      : range.startOffset === 0
        ? start.previousSibling
        : null;
  const afterTo = before instanceof HTMLElement && before.classList.contains('cm-md-cell-img') ? Number(before.dataset.sourceTo) : NaN;
  return { display: measureRange.toString().length, afterImageTo: Number.isFinite(afterTo) ? afterTo : null };
}

/**
 * The index of the ordered cell line whose NUMBER the press landed on: the list
 * marker is the browser's own `::marker`, so it shows as a press on the `<li>`
 * itself, to the left of the line's text.
 */
export function orderedMarkerLine(event: MouseEvent): number | null {
  const target = event.target as HTMLElement | null;
  const item = target?.closest<HTMLElement>('li.cm-md-cell-line');
  if (!item || target !== item || item.dataset.kind !== 'ordered') return null;
  if (event.button !== 0 || event.shiftKey || event.metaKey || event.ctrlKey || event.altKey) return null;
  const text = item.querySelector<HTMLElement>('.cm-md-cell-text');
  if (text && event.clientX > text.getBoundingClientRect().left) return null;
  const index = Number(item.dataset.line);
  return Number.isFinite(index) ? index : null;
}
