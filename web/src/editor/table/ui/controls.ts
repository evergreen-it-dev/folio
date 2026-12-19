/**
 * The controls laid over a grid (stage 4, step 6): the `+` edge zones, the `...`
 * handles above columns and beside rows, their menus, column drag and column
 * resize.
 */
import {
  BG_TOKENS,
  HEADER_ROW,
  canMerge,
  canUnmerge,
  cellBg,
  columnWidths,
  deleteColumn,
  deleteRow,
  insertColumn,
  insertRow,
  isRowSpan,
  tableLayout,
  mergeRange,
  moveColumn,
  setAlign,
  setColumnWidths,
  setRangeBackground,
  unmergeRange,
  type CellRange,
  type ColumnAlign,
  type GfmTable,
} from '../model/gfm-table';
import { bgClass } from '../../../markdown/tableSyntax';
import { t } from '../../i18n';
import { createIcon, type IconName } from '../../icons';
import { openMenu, type MenuEntry, type MenuOptions } from '../../popup-menu';
import type { TableHost } from '../host';
import {
  readRange,
  writeRange,
  rangeFor,
  cellRange,
  inRange,
  writeAnchor,
  paintSelection,
} from './selection';
import { applyEdit } from './edit';
import { type Geometry, measure } from './geometry';
import { beginEdit } from './hooks';
import { openEmojiPicker } from '../../emoji-popover';

/** How close to a border the pointer has to get for its `+` to appear. */
const EDGE_REACH = 14;

/** Height of the column-handle strip / width of the row-handle gutter. */
const HANDLE = 16;

/** Pointer travel that turns a press on a column handle into a drag. */
const DRAG_SLOP = 4;

/* --------------------------------------------------------------- drawing -- */

/** One ResizeObserver per mounted widget, disconnected when CodeMirror drops it. */
export const observers = new WeakMap<HTMLElement, ResizeObserver>();
const frameListeners = new WeakMap<HTMLElement, AbortController>();

/**
 * Build the hover/handle overlay and wire the pointer tracking that decides
 * which affordance is live. Re-run from scratch on every render and on every
 * resize — it is pure geometry over the grid that is already on screen.
 */
export function mountControls(
  host: TableHost,
  wrap: HTMLElement,
  frame: HTMLElement,
  overlay: HTMLElement,
  table: GfmTable,
): void {
  let geometry: Geometry | null = null;
  let colZones: HTMLElement[] = [];
  let rowZones: HTMLElement[] = [];
  let dropline: HTMLElement | null = null;
  /** Where the pointer last was over the frame, in client coordinates. */
  let pointer: { x: number; y: number } | null = null;

  const clearActive = () => {
    for (const zone of [...colZones, ...rowZones]) delete zone.dataset.active;
  };

  const layout = () => {
    geometry = measure(frame);
    overlay.replaceChildren();
    colZones = [];
    rowZones = [];
    dropline = null;
    if (!geometry) return;
    const geo = geometry;

    const strip = geo.top - HANDLE + 2;

    geo.cols.forEach((col, index) => {
      const handle = document.createElement('div');
      handle.className = 'cm-md-handle cm-md-handle--col';
      handle.style.left = `${col.start}px`;
      handle.style.width = `${col.size}px`;
      handle.style.top = `${strip}px`;
      handle.appendChild(
        handleButton(t('table.columnMenu', { n: index + 1 }), (event) =>
          startColumnPress(event, index),
        ),
      );
      overlay.appendChild(handle);
    });

    geo.rows.forEach((row, index) => {
      const handle = document.createElement('div');
      handle.className = 'cm-md-handle cm-md-handle--row';
      handle.style.top = `${row.start}px`;
      // A row every cell of which is swallowed by a rowspan from above has no
      // box of its own; keep its handle reachable so it can still be deleted.
      handle.style.height = `${Math.max(row.size, HANDLE)}px`;
      handle.style.left = `${geo.left - HANDLE - 1}px`;
      handle.appendChild(
        handleButton(t('table.rowMenu', { n: index + 1 }), (event) => {
          // Pressing a handle selects that row — unless a range that already
          // includes it is up, which is the shift-click flow and must survive.
          if (!covers(index)) selectRow(index);
          openRowMenu(event, index);
        }),
      );
      overlay.appendChild(handle);
    });

    geo.colEdges.forEach((x, index) => {
      const zone = edgeZone('col', t('table.insertColumnHere'), () => addColumn(index - 1));
      zone.style.left = `${x - EDGE_REACH}px`;
      zone.style.width = `${EDGE_REACH * 2}px`;
      zone.style.top = `${strip}px`;
      zone.style.height = `${geo.bottom - strip}px`;
      // Inner borders resize a pair of columns. Narrow and full-width tables
      // also expose the same outer right handle: narrow is capped at the prose
      // column, while full width may grow past its viewport and scroll.
      const display = table.attrs?.display ?? 'narrow';
      const outer =
        index === geo.cols.length && (display === 'narrow' || display === 'full')
          ? 'right'
          : null;
      if (outer || (index > 0 && index < geo.cols.length)) {
        const line = zone.querySelector<HTMLElement>('.cm-md-edge__line');
        if (line) {
          line.dataset.resize = 'true';
          // A merged cell has no internal column boundary. Cut this section out
          // of the handle so a click selects the cell beneath it.
          if (table.spanLeft && !outer) {
            const points = ['0 0', '100% 0'];
            table.spanLeft.forEach((row, r) => {
              if (!row[index]) return;
              const top = (r === 0 ? geo.top : geo.rowEdges[r - 1]) - strip;
              const bottom = geo.rowEdges[r] - strip;
              points.push(`100% ${top}px`, `0 ${top}px`, `0 ${bottom}px`, `100% ${bottom}px`);
            });
            if (points.length > 2) line.style.clipPath = `polygon(${points.join(', ')}, 100% 100%, 0 100%)`;
          }
          line.title = outer ? t('table.tableWidth') : t('table.columnWidth', { n: index });
          line.addEventListener('mousedown', (event) => startResize(event, index - 1, outer));
        }
      }
      colZones.push(zone);
      overlay.appendChild(zone);
    });

    geo.rowEdges.forEach((y, index) => {
      const zone = edgeZone('row', t('table.insertRowHere'), () => addRow(index - 1));
      zone.style.top = `${y - EDGE_REACH}px`;
      zone.style.height = `${EDGE_REACH * 2}px`;
      zone.style.left = `${geo.left - HANDLE - 1}px`;
      zone.style.width = `${geo.right - geo.left + HANDLE + 1}px`;
      rowZones.push(zone);
      overlay.appendChild(zone);
    });

    dropline = document.createElement('div');
    dropline.className = 'cm-md-dropline';
    dropline.style.top = `${strip}px`;
    dropline.style.height = `${geo.bottom - strip}px`;
    overlay.appendChild(dropline);

    // The zones were just rebuilt under a pointer that did not move: light the
    // border it is resting on again, at its new place.
    if (pointer) activate(pointer.x, pointer.y);
  };

  /** Nearest border to the pointer wins, columns first on a tie. */
  const activate = (clientX: number, clientY: number) => {
    if (!geometry) return;
    const base = frame.getBoundingClientRect();
    const x = (clientX - base.left) / geometry.scale;
    const y = (clientY - base.top) / geometry.scale;
    clearActive();

    // A border is only a candidate while the pointer is beside the grid on the
    // other axis — otherwise every stray move over the page would light one up.
    const besideRows = x >= geometry.left - HANDLE - 2 && x <= geometry.right + EDGE_REACH;
    const besideCols = y >= geometry.top - HANDLE && y <= geometry.bottom + EDGE_REACH;

    const nearest = (edges: number[], at: number) => {
      let best = -1;
      let distance = EDGE_REACH + 1;
      edges.forEach((edge, index) => {
        const gap = Math.abs(edge - at);
        if (gap < distance) {
          distance = gap;
          best = index;
        }
      });
      return { index: best, distance };
    };

    const col = besideCols ? nearest(geometry.colEdges, x) : { index: -1, distance: Infinity };
    const row = besideRows ? nearest(geometry.rowEdges, y) : { index: -1, distance: Infinity };

    if (col.index >= 0 && col.distance <= row.distance) {
      colZones[col.index]?.setAttribute('data-active', 'true');
    } else if (row.index >= 0) {
      rowZones[row.index]?.setAttribute('data-active', 'true');
    }
  };

  const onMove = (event: MouseEvent) => {
    pointer = { x: event.clientX, y: event.clientY };
    activate(event.clientX, event.clientY);
  };

  const onLeave = () => {
    pointer = null;
    clearActive();
  };

  /* ---------------------------------------------------- structural edits -- */

  /*
   * Both inserts name the cell the caret should land in afterwards. That is not
   * only a courtesy — an edit that leaves focus nowhere is exactly the one whose
   * viewport jumps (see `holdViewport`), and Tab-into-a-new-row has always
   * behaved this way. Both indices are the ones `insertRow`/`insertColumn`
   * clamp to, so the target is the new row/column even at the table's edges.
   */

  // Moving focus to the menu commits the open cell and can redraw the grid.
  // Remember the grid afterwards so we can detect a subsequent change.
  let menuGrid: Element | null = null;
  const openTableMenu = (options: MenuOptions) => {
    openMenu(options);
    menuGrid = wrap.querySelector('.cm-md-grid');
  };
  const currentGrid = () => {
    if (wrap.isConnected && (!menuGrid || wrap.contains(menuGrid))) return true;
    host.toast(t('table.errorMoved'));
    return false;
  };

  const remove = (mutate: (current: GfmTable) => GfmTable) => {
    if (!currentGrid() || !applyEdit(host, wrap, mutate)) return;
    if (wrap.isConnected) host.placeCaretBelow(wrap);
    host.focus();
  };

  const addRow = (afterRow: number): boolean => {
    if (!currentGrid()) return false;
    const row = Math.min(Math.max(afterRow + 1, 0), table.rows.length);
    // Typing should fill the new row and preserve the merged cell above it.
    const col = table.rows[row]?.some(isRowSpan)
      ? tableLayout(table).grid[row + 1].findIndex((box) => box.row === row + 1)
      : 0;
    const changed = applyEdit(host, wrap, (current) => insertRow(current, afterRow), {
      focus: col < 0 ? undefined : { row, col },
    });
    if (changed && col < 0) host.focus();
    return changed;
  };

  const addColumn = (afterCol: number): boolean =>
    currentGrid() &&
    applyEdit(host, wrap, (current) => insertColumn(current, afterCol), {
      focus: {
        row: HEADER_ROW,
        col: Math.min(Math.max(afterCol + 1, 0), table.header.length),
      },
    });

  /* -------------------------------------------------------- selection -- */

  /** True when the current selection already includes this row / column. */
  const covers = (row?: number, col?: number): boolean => {
    const range = readRange(wrap);
    if (!range) return false;
    if (row !== undefined) return row >= range.top && row <= range.bottom;
    return col !== undefined && col >= range.left && col <= range.right;
  };

  const selectColumn = (col: number) => {
    writeRange(host, wrap, { top: HEADER_ROW, bottom: table.rows.length - 1, left: col, right: col });
    writeAnchor(wrap, { row: HEADER_ROW, col });
    paintSelection(wrap);
  };

  const selectRow = (row: number) => {
    writeRange(host, wrap, { top: row, bottom: row, left: 0, right: table.header.length - 1 });
    writeAnchor(wrap, { row, col: 0 });
    paintSelection(wrap);
  };

  /* ------------------------------------------------------------- menus -- */

  const alignItem = (label: string, align: ColumnAlign, col: number): MenuEntry => ({
    label,
    selected: table.align[col] === align,
    onSelect: () => applyEdit(host, wrap, (current) => setAlign(current, col, align)),
  });

  /**
   * Merge / unmerge, offered only when they would do something. Both act on
   * the selection — which, after pressing a handle, is that whole row or
   * column, so "merge this row into one banner cell" is two clicks.
   */
  const mergeItems = (fallback: CellRange): MenuEntry[] => {
    const range = rangeFor(wrap, fallback);
    const items: MenuEntry[] = [];
    if (canMerge(table, range)) {
      items.push({
        label: t('table.merge'),
        icon: 'merge',
        onSelect: () => {
          applyEdit(host, wrap, (current) => mergeRange(current, range));
        },
      });
    }
    if (canUnmerge(table, range)) {
      items.push({
        label: t('table.unmerge'),
        icon: 'split',
        onSelect: () => {
          applyEdit(host, wrap, (current) => unmergeRange(current, range));
        },
      });
    }
    return items.length > 0 ? [...items, 'separator'] : items;
  };

  /** The fixed background palette as one swatch strip. */
  const backgroundRow = (fallback: CellRange): MenuEntry => {
    const range = rangeFor(wrap, fallback);
    const current = cellBg(table, range.top, range.left);
    return {
      kind: 'swatches',
      label: t('table.background'),
      items: [
        ...BG_TOKENS.map((token) => ({
          label: t(`table.bg.${token}`),
          className: `cm-md-swatch ${bgClass(token)}`,
          selected: current === token,
          onSelect: () =>
            applyEdit(host, wrap, (currentTable) => setRangeBackground(currentTable, range, token)),
        })),
        {
          label: t('table.bg.none'),
          className: 'cm-md-swatch cm-md-swatch--none',
          selected: current === null,
          onSelect: () =>
            applyEdit(host, wrap, (currentTable) => setRangeBackground(currentTable, range, null)),
        },
      ],
    };
  };

  const widthItems = (): MenuEntry[] =>
    columnWidths(table).size === 0
      ? []
      : [
          {
            label: t('table.resetWidth'),
            onSelect: () => applyEdit(host, wrap, (current) => setColumnWidths(current, null)),
          },
        ];

  const openColumnMenu = (event: MouseEvent, col: number) => {
    openTableMenu({
      returnFocusTo: host.returnFocusTo,
      x: event.clientX,
      y: event.clientY + 6,
      ariaLabel: t('table.columnMenu', { n: col + 1 }),
      items: [
        alignItem(t('table.alignLeft'), 'left', col),
        alignItem(t('table.alignCenter'), 'center', col),
        alignItem(t('table.alignRight'), 'right', col),
        alignItem(t('table.alignNone'), null, col),
        'separator',
        ...mergeItems({ top: HEADER_ROW, bottom: table.rows.length - 1, left: col, right: col }),
        backgroundRow({ top: HEADER_ROW, bottom: table.rows.length - 1, left: col, right: col }),
        'separator',
        {
          label: t('table.insertColumnBefore'),
          icon: 'plus',
          onSelect: () => addColumn(col - 1),
        },
        {
          label: t('table.insertColumnAfter'),
          icon: 'plus',
          onSelect: () => addColumn(col),
        },
        ...widthItems(),
        ...(table.header.length > 1 ? ['separator' as const, removeColumn(col)] : []),
      ],
    });
  };

  const openRowMenu = (event: MouseEvent, row: number) => {
    const whole: CellRange = { top: row, bottom: row, left: 0, right: table.header.length - 1 };
    openTableMenu({
      returnFocusTo: host.returnFocusTo,
      x: event.clientX,
      y: event.clientY + 6,
      ariaLabel: t('table.rowMenu', { n: row + 1 }),
      items: [
        ...mergeItems(whole),
        backgroundRow(whole),
        'separator',
        {
          label: t('table.insertRowAbove'),
          icon: 'plus',
          onSelect: () => addRow(row - 1),
        },
        {
          label: t('table.insertRowBelow'),
          icon: 'plus',
          onSelect: () => addRow(row),
        },
        'separator',
        removeRow(row),
      ],
    });
  };

  /* ------------------------------------------------------- context menu -- */

  const removeRow = (row: number): MenuEntry => ({
    label: t('table.deleteRow'),
    icon: 'close',
    danger: true,
    onSelect: () => remove((current) => deleteRow(current, row)),
  });

  const removeColumn = (col: number): MenuEntry => ({
    label: t('table.deleteColumn'),
    icon: 'close',
    danger: true,
    onSelect: () => remove((current) => deleteColumn(current, col)),
  });

  /**
   * The right-click menu on a cell: everything the two handle menus carry,
   * delivered at the pointer. Aiming at an 11px `…` handle to reach any of it
   * was the owner's complaint, and a right-click has nothing else to do inside
   * a grid that is not editable text.
   *
   * What it acts on is the SELECTION when the click landed inside one — so
   * shift-click a rectangle, right-click it, merge or paint it — and the cell
   * under the pointer otherwise, which then becomes the selection so the menu
   * and the highlight can never disagree about what is about to change.
   */
  /**
   * The "Emoji…" entry (owner, 24.09.2026: "add inserting an emoji through the
   * right click too"): the same grid picker the `((` trigger and the toolbar use,
   * anchored at the pointer. The menu has already committed and closed the
   * cell by the time a glyph is picked, so the cell is reopened and the
   * emoji typed into it at the caret the author had (or at the end when the
   * cell was not open) — and it stays open for whatever comes next.
   */
  const insertEmojiAt = (row: number, col: number, caret: number | null, emoji: string) => {
    const cell = wrap.querySelector<HTMLTableCellElement>(`[data-row="${row}"][data-col="${col}"]`);
    if (!cell) return;
    beginEdit(host, wrap, cell, caret ?? 0);
    const field = cell.querySelector<HTMLTextAreaElement>('.cm-md-cellinput');
    if (!field) return;
    const at = Math.min(caret ?? field.value.length, field.value.length);
    field.setRangeText(emoji, at, at, 'end');
    field.dispatchEvent(new InputEvent('input', { bubbles: true, data: emoji }));
    field.focus();
  };

  const openCellMenu = (event: MouseEvent, row: number, col: number) => {
    const here = cellRange(row, col);
    const selection = readRange(wrap);
    // Where the author's caret was, if the menu was opened from inside this
    // very cell's editor — `insertEmojiAt` puts the glyph back there.
    const openField = wrap.querySelector<HTMLTextAreaElement>('.cm-md-cellinput');
    const openCell = openField?.closest<HTMLTableCellElement>('th, td');
    const caret =
      openField && openCell && Number(openCell.dataset.row) === row && Number(openCell.dataset.col) === col
        ? openField.selectionStart
        : null;
    if (!selection || !inRange(selection, row, col)) {
      // `preventDefault` on the press means an open editor never loses focus by
      // itself; commit it before the menu acts on a different cell.
      wrap.querySelector<HTMLTextAreaElement>('.cm-md-cellinput')?.blur();
      writeRange(host, wrap, here);
      writeAnchor(wrap, { row, col });
      paintSelection(wrap);
    }

    // `mergeItems`/`backgroundRow` resolve the selection themselves; the insert
    // and delete entries need its edges, which is what a right-click on a
    // three-row selection means by "insert a row below".
    const range = rangeFor(wrap, here);

    openTableMenu({
      returnFocusTo: host.returnFocusTo,
      x: event.clientX,
      y: event.clientY + 4,
      ariaLabel: t('table.cellMenu'),
      items: [
        ...mergeItems(here),
        backgroundRow(here),
        'separator',
        // Nothing goes above the header — that is where the column handles are.
        ...(range.top > HEADER_ROW
          ? [
              {
                label: t('table.insertRowAbove'),
                icon: 'plus' as IconName,
                onSelect: () => addRow(range.top - 1),
              },
            ]
          : []),
        {
          label: t('table.insertRowBelow'),
          icon: 'plus',
          onSelect: () => addRow(range.bottom),
        },
        {
          label: t('table.insertColumnBefore'),
          icon: 'plus',
          onSelect: () => addColumn(range.left - 1),
        },
        {
          label: t('table.insertColumnAfter'),
          icon: 'plus',
          onSelect: () => addColumn(range.right),
        },
        'separator',
        alignItem(t('table.alignLeft'), 'left', col),
        alignItem(t('table.alignCenter'), 'center', col),
        alignItem(t('table.alignRight'), 'right', col),
        alignItem(t('table.alignNone'), null, col),
        'separator',
        {
          label: t('table.emoji'),
          icon: 'smile',
          onSelect: () =>
            openEmojiPicker({
              x: event.clientX,
              y: event.clientY,
              favourites: host.emojiFavourites(),
              onPick: (emoji) => insertEmojiAt(row, col, caret, emoji),
              onClose: () => undefined,
            }),
        },
        'separator',
        // Both are left out where they could only be a no-op: the header is not
        // a row that can go, and the last column cannot either.
        ...(row > HEADER_ROW ? [removeRow(row)] : []),
        ...(table.header.length > 1 ? [removeColumn(col)] : []),
      ],
    });
  };

  const onContextMenu = (event: MouseEvent) => {
    const target = event.target as HTMLElement | null;
    // The open cell editor gets the same menu (the owner, 24.09.2026: "a right
    // click on a table — an analog of the column menu"): a cell opens on its very first click,
    // so "right-click the cell I am in" was the common case — and it used to
    // get the browser's own menu instead. `openCellMenu` commits the draft
    // before the menu acts on the cell.
    if (!target) return;
    const cell = target.closest<HTMLTableCellElement>('.cm-md-grid th, .cm-md-grid td');
    if (!cell || !frame.contains(cell)) return;
    const row = Number(cell.dataset.row);
    const col = Number(cell.dataset.col);
    if (!Number.isFinite(row) || !Number.isFinite(col)) return;
    event.preventDefault();
    event.stopPropagation();
    openCellMenu(event, row, col);
  };

  /* -------------------------------------------------------- column drag -- */

  /** Which column the pointer is over, clamped to the grid. */
  const columnAt = (clientX: number): number => {
    if (!geometry) return 0;
    const x = (clientX - frame.getBoundingClientRect().left) / geometry.scale;
    for (let index = 0; index < geometry.cols.length; index++) {
      const col = geometry.cols[index];
      if (x < col.start + col.size) return index;
    }
    return geometry.cols.length - 1;
  };

  const startColumnPress = (event: MouseEvent, col: number) => {
    if (!geometry) return;
    const startX = event.clientX;
    let dragging = false;
    let target = col;

    const markDragged = (on: boolean) => {
      frame
        .querySelectorAll<HTMLElement>(`[data-col="${col}"]`)
        .forEach((cell) => (on ? cell.setAttribute('data-dragging', 'true') : cell.removeAttribute('data-dragging')));
    };

    const move = (moveEvent: MouseEvent) => {
      if (!dragging && Math.abs(moveEvent.clientX - startX) < DRAG_SLOP) return;
      if (!dragging) {
        dragging = true;
        frame.dataset.dragging = 'true';
        markDragged(true);
      }
      target = columnAt(moveEvent.clientX);
      if (dropline && geometry) {
        const edge = geometry.colEdges[target <= col ? target : target + 1];
        dropline.style.left = `${edge - 1}px`;
        dropline.dataset.active = 'true';
      }
    };

    const up = () => {
      document.removeEventListener('mousemove', move, true);
      document.removeEventListener('mouseup', up, true);
      delete frame.dataset.dragging;
      markDragged(false);
      if (dropline) delete dropline.dataset.active;
      if (dragging) {
        if (target !== col) applyEdit(host, wrap, (current) => moveColumn(current, col, target));
      } else {
        if (!covers(undefined, col)) selectColumn(col);
        openColumnMenu(event, col);
      }
    };

    document.addEventListener('mousemove', move, true);
    document.addEventListener('mouseup', up, true);
  };

  /* ------------------------------------------------------ column width -- */

  /**
   * An inner border redistributes a fixed-width pair. An outer border scales
   * the whole table, preserving the proportions the author already chose, and
   * writes every column in pixels so reading mode can reproduce a table that
   * is either narrower than the prose column or wider than the viewport.
   *
   * Only the preview is live; one edit lands on mouse-up.
   */
  const startResize = (
    event: MouseEvent,
    leftCol: number,
    outer: 'right' | null = null,
  ) => {
    if (!geometry) return;
    const sizes = geometry.cols.map((col) => col.size);
    const total = sizes.reduce((sum, size) => sum + size, 0);
    if (
      total <= 0 ||
      leftCol < 0 ||
      leftCol >= sizes.length ||
      (!outer && leftCol + 1 >= sizes.length)
    ) return;

    event.preventDefault();
    event.stopPropagation();

    const columns = [...frame.querySelectorAll<HTMLElement>('colgroup col')];
    const grid = frame.querySelector<HTMLElement>('.cm-md-grid');
    const startX = event.clientX;
    const { scale } = geometry;
    const pair = outer ? 0 : sizes[leftCol] + sizes[leftCol + 1];
    const MIN = 40;
    const display = table.attrs?.display ?? 'narrow';
    const outerMax =
      outer && display === 'narrow'
        ? Math.max(MIN * sizes.length, frame.getBoundingClientRect().width / scale - geometry.left - 2)
        : Number.POSITIVE_INFINITY;
    let next = sizes.slice();
    let moved = false;

    const move = (moveEvent: MouseEvent) => {
      const delta = (moveEvent.clientX - startX) / scale;
      if (!moved && Math.abs(delta) < 2) return;
      moved = true;
      frame.dataset.resizing = 'true';
      if (outer) {
        const requested = total + delta;
        const nextTotal = Math.min(outerMax, Math.max(MIN * sizes.length, requested));
        const scale = nextTotal / total;
        next = sizes.map((size) => size * scale);
        if (grid) {
          grid.dataset.sized = 'true';
          grid.dataset.pixelSized = 'true';
          grid.style.width = `${Math.round(nextTotal)}px`;
        }
        columns.forEach((col, index) => {
          col.style.width = `${Math.round(next[index])}px`;
        });
        return;
      }
      const left = Math.min(Math.max(sizes[leftCol] + delta, MIN), Math.max(MIN, pair - MIN));
      next = sizes.slice();
      next[leftCol] = left;
      next[leftCol + 1] = pair - left;
      if (grid) grid.dataset.sized = 'true';
      columns.forEach((col, index) => {
        col.style.width = `${((next[index] / total) * 100).toFixed(2)}%`;
      });
    };

    const up = () => {
      document.removeEventListener('mousemove', move, true);
      document.removeEventListener('mouseup', up, true);
      delete frame.dataset.resizing;
      if (!moved) return;
      const widths = new Map<number, string>();
      next.forEach((size, index) => {
        widths.set(
          index,
          outer
            ? `${Math.min(9999, Math.max(1, Math.round(size)))}px`
            : `${Math.min(100, Math.max(1, Math.round((size / total) * 100)))}%`,
        );
      });
      applyEdit(host, wrap, (current) => setColumnWidths(current, widths));
    };

    document.addEventListener('mousemove', move, true);
    document.addEventListener('mouseup', up, true);
  };

  // The frame can outlive a redraw (it carries an open cell's field through
  // one, see `graft.ts`): the listeners of the previous mount go first.
  frameListeners.get(frame)?.abort();
  const listeners = new AbortController();
  frameListeners.set(frame, listeners);
  frame.addEventListener('mousemove', onMove, { signal: listeners.signal });
  frame.addEventListener('mouseleave', onLeave, { signal: listeners.signal });
  frame.addEventListener('contextmenu', onContextMenu, { signal: listeners.signal });

  layout();
  // `toDOM` runs before the element is in the document, so the first real
  // measurement has to wait for a frame; the observer keeps it honest after
  // that (a wrapping cell, a font load, the window resizing).
  requestAnimationFrame(() => {
    if (frame.isConnected) layout();
  });
  if (typeof ResizeObserver !== 'undefined') {
    observers.get(wrap)?.disconnect();
    const observer = new ResizeObserver(() => layout());
    observer.observe(frame);
    // The frame alone is not enough: borders move inside a frame that keeps
    // its size. The owner, 29.09.2026: going from one open cell to another
    // made one row shorter and another taller by the same amount, the frame
    // never resized, and the handles and the insert line stayed on the old
    // borders. Typing does the same to columns — they trade width inside a
    // grid that is always 100% wide. So every row and every cell is watched;
    // one callback covers however many of them changed.
    for (const part of frame.querySelectorAll('.cm-md-grid tr, .cm-md-grid th, .cm-md-grid td')) {
      observer.observe(part);
    }
    observers.set(wrap, observer);
  }
}

function handleButton(label: string, onPress: (event: MouseEvent) => void): HTMLButtonElement {
  const button = document.createElement('button');
  button.type = 'button';
  button.className = 'cm-md-handle__btn';
  button.title = label;
  button.setAttribute('aria-label', label);
  button.appendChild(createIcon('more'));
  button.addEventListener('mousedown', (event) => {
    event.preventDefault();
    event.stopPropagation();
    onPress(event);
  });
  return button;
}

/**
 * A wide hover band around one border. The band itself never takes pointer
 * events — only the `+` does — so clicking text next to a cell edge still puts
 * the caret in that cell.
 */
function edgeZone(kind: 'col' | 'row', label: string, onInsert: () => void): HTMLElement {
  const zone = document.createElement('div');
  zone.className = `cm-md-edge cm-md-edge--${kind}`;

  const line = document.createElement('span');
  line.className = 'cm-md-edge__line';
  zone.appendChild(line);

  const button = document.createElement('button');
  button.type = 'button';
  button.className = 'cm-md-edge__btn';
  button.title = label;
  button.setAttribute('aria-label', label);
  button.appendChild(createIcon('plus'));
  button.addEventListener('mousedown', (event) => event.preventDefault());
  button.addEventListener('click', (event) => {
    event.preventDefault();
    event.stopPropagation();
    onInsert();
  });
  zone.appendChild(button);
  return zone;
}
