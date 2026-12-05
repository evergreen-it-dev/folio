/**
 * Where the columns and rows of a grid are on screen (stage 4, step 6): the frame's
 * box, one box per column and per row, measured off the rendered table.
 */


/* ------------------------------------------------------ handles and edges -- */

interface Box {
  start: number;
  size: number;
}

export interface Geometry {
  cols: Box[];
  rows: Box[];
  /** Column borders, left to right: `cols.length + 1` of them. */
  colEdges: number[];
  /** Row borders under the header, top to bottom: `rows.length + 1` of them. */
  rowEdges: number[];
  top: number;
  bottom: number;
  left: number;
  right: number;
  /** Screen pixels per CSS pixel (see `screenScale`); every number above is in CSS pixels. */
  scale: number;
}

/**
 * How many screen pixels one CSS pixel of `el` takes: 1, unless an ancestor is scaled (the compare view's zoom is CSS
 * `zoom` on the column). `getBoundingClientRect` and pointer events speak screen pixels; `left` / `width` written into
 * the overlay speak CSS pixels of the zoomed box — so every measurement is divided by this, or the handles of a
 * table at 150% sit 1.5 times too far from where the grid is.
 */
function screenScale(el: HTMLElement): number {
  const css = el.offsetWidth;
  const screen = el.getBoundingClientRect().width;
  return css > 0 && screen > 0 ? screen / css : 1;
}

/**
 * Column boxes from the borders that were actually measured, interpolating the
 * rest. `edges[i]` is the border left of column `i`; `edges[count]` is the
 * table's right-hand side. Null when the outer two are unknown — that is a grid
 * nothing has laid out yet, and a guess would be worse than no geometry.
 */
function boxesFromEdges(edges: (number | null)[], count: number): Box[] | null {
  if (count === 0 || edges[0] === null || edges[count] === null) return null;
  for (let index = 1; index < count; index++) {
    if (edges[index] !== null) continue;
    // A column merged away in every single row has no border of its own; split
    // the span it lives inside evenly rather than collapsing it onto nothing.
    let next = index + 1;
    while (next < count && edges[next] === null) next++;
    const from = edges[index - 1] as number;
    const to = edges[next] as number;
    for (let at = index; at < next; at++) {
      edges[at] = from + ((to - from) * (at - index + 1)) / (next - index + 1);
    }
    index = next - 1;
  }
  const boxes: Box[] = [];
  for (let col = 0; col < count; col++) {
    const start = edges[col] as number;
    boxes.push({ start, size: (edges[col + 1] as number) - start });
  }
  return boxes;
}

/**
 * Where each column starts and how wide it is.
 *
 * Round 17 moved this onto the `<colgroup>`, because a merged header row has
 * fewer `<th>`s than the table has columns. That was the regression behind "the
 * column `+` does nothing": a `<col>` generates no box of its own, so several
 * engines measure it as zero — and the `<th>` fallback beside it deliberately
 * gave up the moment the header carried a merge, which is precisely when the
 * colgroup was reached for. Every column border then collapsed onto x=0, the
 * `+` buttons piled up on each other off to the left of the table, and the one
 * that happened to be on top inserted at the wrong index (or was unreachable,
 * because the hover test only ever lit up the border nearest x=0).
 *
 * So measure the CELLS — every row of them, not just the header. A cell says
 * which column it starts at and how far it reaches (`data-col`/`data-colspan`),
 * so one unmerged cell anywhere in the table pins that column exactly, and the
 * merged ones still pin the borders they do cover. The `<colgroup>` stays on as
 * the last resort for a grid with nothing measurable on screen (and for jsdom,
 * where everything is zero anyway).
 */
function columnBoxes(frame: HTMLElement, left: number, count: number, scale: number): Box[] {
  const edges = new Array<number | null>(count + 1).fill(null);

  for (const cell of frame.querySelectorAll<HTMLTableCellElement>('.cm-md-grid th, .cm-md-grid td')) {
    const col = Number(cell.dataset.col);
    const span = Math.max(1, Number(cell.dataset.colspan) || 1);
    if (!Number.isFinite(col) || col < 0 || col > count) continue;
    const rect = cell.getBoundingClientRect();
    if (rect.width <= 0) continue;
    if (edges[col] === null) edges[col] = (rect.left - left) / scale;
    const right = Math.min(col + span, count);
    if (edges[right] === null) edges[right] = (rect.right - left) / scale;
  }

  return (
    boxesFromEdges(edges, count) ??
    [...frame.querySelectorAll<HTMLTableColElement>('colgroup col')].map((col) => {
      const rect = col.getBoundingClientRect();
      return { start: (rect.left - left) / scale, size: rect.width / scale };
    })
  );
}

export function measure(frame: HTMLElement): Geometry | null {
  const grid = frame.querySelector<HTMLTableElement>('.cm-md-grid');
  if (!grid) return null;
  const base = frame.getBoundingClientRect();
  const box = grid.getBoundingClientRect();
  const scale = screenScale(frame);

  // The `<colgroup>` is the one place that always has exactly one entry per
  // column, merges or not — it counts them even when it cannot measure them.
  const cols = columnBoxes(frame, base.left, frame.querySelectorAll('colgroup col').length, scale);
  const rows = [...frame.querySelectorAll<HTMLTableRowElement>('tbody tr')].map((tr) => {
    const rect = tr.getBoundingClientRect();
    return { start: (rect.top - base.top) / scale, size: rect.height / scale };
  });
  if (cols.length === 0) return null;

  const head = frame.querySelector<HTMLTableSectionElement>('thead');
  const headRect = head?.getBoundingClientRect();
  const bodyTop = rows.length > 0 ? rows[0].start : ((headRect?.bottom ?? box.bottom) - base.top) / scale;

  return {
    cols,
    rows,
    colEdges: [cols[0].start, ...cols.map((col) => col.start + col.size)],
    rowEdges: [bodyTop, ...rows.map((row) => row.start + row.size)],
    top: (box.top - base.top) / scale,
    bottom: (box.bottom - base.top) / scale,
    left: (box.left - base.left) / scale,
    right: (box.right - base.left) / scale,
    scale,
  };
}
