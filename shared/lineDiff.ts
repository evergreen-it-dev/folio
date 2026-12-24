/**
 * A small line diff: the "Changed in the repository" panel (the repository's version against the
 * editor's draft), the review queue, the compare view, and what the MCP write tools report as changed
 * (server/changeSummary.ts). Common head and tail are cut off first, the
 * middle goes through an LCS. A middle too large for that is searched for a FEW changes (two edits far
 * apart in a long page); when there are many, it is shown as "all removed, all added" rather than
 * freezing the page.
 */
export type DiffLine = { kind: 'same' | 'del' | 'add'; text: string };
export type DiffRow = DiffLine | { kind: 'skip'; count: number };

const LCS_CELL_LIMIT = 4_000_000;
/** Most lines removed plus added that `sparseDiff` looks for in a middle past LCS_CELL_LIMIT. */
const SPARSE_CHANGE_LIMIT = 1_000;

/** The lines of a text; the empty text has none. */
function toLines(text: string): string[] {
  return text === '' ? [] : text.split('\n');
}

/** How many lines the two texts share at the start and at the end. */
function commonEdges(a: string[], b: string[]): { head: number; tail: number } {
  let head = 0;
  while (head < a.length && head < b.length && a[head] === b[head]) head++;
  let tail = 0;
  while (tail < a.length - head && tail < b.length - head && a[a.length - 1 - tail] === b[b.length - 1 - tail]) tail++;
  return { head, tail };
}

/**
 * True when the changed middle of the two texts is too big for the LCS and holds too many changes for `sparseDiff` —
 * `diffLines` then degrades to "all removed, all added", which says nothing. A caller that wants to HIGHLIGHT changes
 * (the compare view) asks first and says so.
 */
export function exceedsDiffLimit(theirs: string, mine: string): boolean {
  const a = toLines(theirs);
  const b = toLines(mine);
  const { head, tail } = commonEdges(a, b);
  if ((a.length - head - tail) * (b.length - head - tail) <= LCS_CELL_LIMIT) return false;
  return sparseDiff(a.slice(head, a.length - tail), b.slice(head, b.length - tail)) === null;
}

export function diffLines(theirs: string, mine: string): DiffLine[] {
  return compareLines(theirs, mine).lines;
}

/** diffLines, telling whether it degraded: `exceeded` is exceedsDiffLimit without doing the work twice. */
export function compareLines(theirs: string, mine: string): { lines: DiffLine[]; exceeded: boolean } {
  const a = toLines(theirs);
  const b = toLines(mine);
  const { head, tail } = commonEdges(a, b);
  const midA = a.slice(head, a.length - tail);
  const midB = b.slice(head, b.length - tail);

  const found = midA.length * midB.length > LCS_CELL_LIMIT ? sparseDiff(midA, midB) : lcsDiff(midA, midB);
  const middle = found ?? [...asLines('del', midA), ...asLines('add', midB)];
  return { lines: [...asLines('same', a.slice(0, head)), ...middle, ...asLines('same', a.slice(a.length - tail))], exceeded: found === null };
}

function asLines(kind: DiffLine['kind'], lines: string[]): DiffLine[] {
  return lines.map((text) => ({ kind, text }));
}

/**
 * The shortest edit script (Myers) between two long line lists that differ in at most SPARSE_CHANGE_LIMIT lines, else
 * null: the work grows with the number of changes, not with the product of the lengths. Within a changed stretch the
 * removed lines come before the added ones, as in `lcsDiff`.
 */
function sparseDiff(a: string[], b: string[]): DiffLine[] | null {
  if (Math.abs(a.length - b.length) > SPARSE_CHANGE_LIMIT) return null;
  // Lines as numbers, so that a comparison costs the same however long the line is.
  const ids = new Map<string, number>();
  const intern = (lines: string[]): Int32Array =>
    Int32Array.from(lines, (line) => {
      let id = ids.get(line);
      if (id === undefined) ids.set(line, (id = ids.size));
      return id;
    });
  const idA = intern(a);
  const idB = intern(b);

  const offset = SPARSE_CHANGE_LIMIT + 1;
  /** Per diagonal (i - j), how far into `a` the paths of the current length reach. */
  const reach = new Int32Array(2 * offset + 1);
  /** `reach` as each length found it, only the diagonals that length can step from. */
  const trace: Int32Array[] = [];
  /** Whether the best path of length `d` onto diagonal `k` ends with an added line (else with a removed one). */
  const comesDown = (from: Int32Array, middle: number, k: number, d: number): boolean => k === -d || (k !== d && from[middle + k - 1] < from[middle + k + 1]);
  let length = -1;
  for (let d = 0; d <= SPARSE_CHANGE_LIMIT && length < 0; d++) {
    trace.push(reach.slice(offset - d - 1, offset + d + 2));
    for (let k = -d; k <= d; k += 2) {
      let i = d === 0 ? 0 : comesDown(reach, offset, k, d) ? reach[offset + k + 1] : reach[offset + k - 1] + 1;
      while (i < idA.length && i - k < idB.length && idA[i] === idB[i - k]) i++;
      reach[offset + k] = i;
      if (i >= idA.length && i - k >= idB.length) {
        length = d;
        break;
      }
    }
  }
  if (length < 0) return null;

  // Walk the path back; `removed` and `added` gather one changed stretch.
  const reversed: DiffLine[] = [];
  let removed: DiffLine[] = [];
  let added: DiffLine[] = [];
  const flush = () => {
    reversed.push(...added, ...removed);
    removed = [];
    added = [];
  };
  let i = a.length;
  let j = b.length;
  for (let d = length; d >= 0; d--) {
    const k = i - j;
    const down = d > 0 && comesDown(trace[d], d + 1, k, d);
    // Where the step onto this diagonal ended; everything after it is unchanged.
    const start = d === 0 ? 0 : down ? trace[d][d + 1 + k + 1] : trace[d][d + 1 + k - 1] + 1;
    if (i > start) flush();
    for (; i > start; i--, j--) reversed.push({ kind: 'same', text: a[i - 1] });
    if (d === 0) break;
    if (down) added.push({ kind: 'add', text: b[--j] });
    else removed.push({ kind: 'del', text: a[--i] });
  }
  flush();
  return reversed.reverse();
}

function lcsDiff(a: string[], b: string[]): DiffLine[] {
  const rows = a.length + 1;
  const cols = b.length + 1;
  const table = new Uint32Array(rows * cols);
  for (let i = a.length - 1; i >= 0; i--) {
    for (let j = b.length - 1; j >= 0; j--) {
      table[i * cols + j] = a[i] === b[j] ? table[(i + 1) * cols + j + 1] + 1 : Math.max(table[(i + 1) * cols + j], table[i * cols + j + 1]);
    }
  }
  const out: DiffLine[] = [];
  let i = 0;
  let j = 0;
  while (i < a.length && j < b.length) {
    if (a[i] === b[j]) {
      out.push({ kind: 'same', text: a[i] });
      i++;
      j++;
    } else if (table[(i + 1) * cols + j] >= table[i * cols + j + 1]) {
      out.push({ kind: 'del', text: a[i++] });
    } else {
      out.push({ kind: 'add', text: b[j++] });
    }
  }
  while (i < a.length) out.push({ kind: 'del', text: a[i++] });
  while (j < b.length) out.push({ kind: 'add', text: b[j++] });
  return out;
}

/** Long runs of unchanged lines collapse into one "skip" row, keeping `context` lines around every change. */
export function collapseUnchanged(lines: DiffLine[], context = 2): DiffRow[] {
  const keep = new Array<boolean>(lines.length).fill(false);
  lines.forEach((line, index) => {
    if (line.kind === 'same') return;
    for (let k = Math.max(0, index - context); k <= Math.min(lines.length - 1, index + context); k++) keep[k] = true;
  });
  const rows: DiffRow[] = [];
  let skipped = 0;
  lines.forEach((line, index) => {
    if (keep[index]) {
      if (skipped) rows.push({ kind: 'skip', count: skipped });
      skipped = 0;
      rows.push(line);
    } else {
      skipped++;
    }
  });
  if (skipped) rows.push({ kind: 'skip', count: skipped });
  return rows;
}
