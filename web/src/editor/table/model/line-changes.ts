/**
 * Line-level difference between two texts, as changes against the old one.
 *
 * A table is written back as a whole, but the serializer pads every column to
 * its widest cell, so one edit can change the width of a column and touch every
 * row. Trimming a common prefix and suffix of the text would then still
 * replace nearly the whole table. Comparing line by line leaves the untouched
 * rows alone, which is what keeps comment anchors, remote carets and undo
 * history of those rows in place. Changes cover whole lines only, so a UTF-16
 * surrogate pair is never split.
 */

export interface LineChange {
  from: number;
  to: number;
  insert: string;
}

/** Above this many cell comparisons the middle of the table is replaced as one run. */
const MAX_CELLS = 250_000;

export function lineChanges(oldText: string, newText: string): LineChange[] {
  if (oldText === newText) return [];
  const a = oldText.split('\n');
  const b = newText.split('\n');

  // Offset of each old line's start; a trailing sentinel is the end of the text.
  const starts: number[] = [];
  let pos = 0;
  for (const line of a) {
    starts.push(pos);
    pos += line.length + 1;
  }
  starts.push(oldText.length + 1);

  let head = 0;
  while (head < a.length && head < b.length && a[head] === b[head]) head++;
  let tail = 0;
  while (tail < a.length - head && tail < b.length - head && a[a.length - 1 - tail] === b[b.length - 1 - tail]) tail++;

  const n = a.length - head - tail;
  const m = b.length - head - tail;
  // Pairs of matching lines (old index, new index) inside the middle, ascending.
  const matches: Array<[number, number]> = [];
  if (n > 0 && m > 0 && n * m <= MAX_CELLS) {
    const w = m + 1;
    const dp = new Uint32Array((n + 1) * w);
    for (let i = n - 1; i >= 0; i--) {
      for (let j = m - 1; j >= 0; j--) {
        dp[i * w + j] =
          a[head + i] === b[head + j]
            ? dp[(i + 1) * w + j + 1] + 1
            : Math.max(dp[(i + 1) * w + j], dp[i * w + j + 1]);
      }
    }
    let i = 0;
    let j = 0;
    while (i < n && j < m) {
      if (a[head + i] === b[head + j]) {
        matches.push([head + i, head + j]);
        i++;
        j++;
      } else if (dp[(i + 1) * w + j] >= dp[i * w + j + 1]) i++;
      else j++;
    }
  }
  matches.push([a.length - tail, b.length - tail]); // the shared suffix starts here

  const out: LineChange[] = [];
  let oi = head;
  let nj = head;
  for (const [mi, mj] of matches) {
    if (mi > oi || mj > nj) {
      const removed = mi - oi;
      const added = b.slice(nj, mj);
      if (removed > 0 && removed === added.length) {
        // Equal-length run: pair the lines in order and change only the characters that differ.
        for (let k = 0; k < removed; k++) pairChange(out, a[oi + k], added[k], starts[oi + k]);
      } else if (removed > 0 && added.length > 0) {
        out.push({ from: starts[oi], to: starts[mi] - 1, insert: added.join('\n') });
      } else if (added.length > 0) {
        // Pure insertion before old line `oi`; at the very end it goes after a new line break.
        if (oi < a.length) out.push({ from: starts[oi], to: starts[oi], insert: added.join('\n') + '\n' });
        else out.push({ from: oldText.length, to: oldText.length, insert: '\n' + added.join('\n') });
      } else if (mi < a.length) {
        out.push({ from: starts[oi], to: starts[mi], insert: '' });
      } else {
        // Pure deletion of the last lines: take the line break before them.
        out.push({ from: starts[oi] - 1, to: oldText.length, insert: '' });
      }
    }
    oi = mi + 1;
    nj = mj + 1;
  }
  return out;
}

const isHigh = (code: number) => code >= 0xd800 && code <= 0xdbff;
const isLow = (code: number) => code >= 0xdc00 && code <= 0xdfff;

/**
 * Changes for a line pair. With the same number of `|` on both sides the lines
 * are compared segment by segment (one change per differing segment, trimmed
 * inside it), so a change never spans two cells: a concurrent edit of another
 * cell cannot end up inside the wrong one after an undo. With a different
 * count (a column was added, removed or moved) the whole line is replaced:
 * trimming across cells would reuse equal characters of neighbouring cells and
 * silently mix text under concurrent edits.
 */
function pairChange(out: LineChange[], oldLine: string, newLine: string, at: number): void {
  if (oldLine === newLine) return;
  const oldParts = oldLine.split('|');
  const newParts = newLine.split('|');
  if (oldParts.length !== newParts.length) {
    out.push({ from: at, to: at + oldLine.length, insert: newLine });
    return;
  }
  let pos = at;
  for (let i = 0; i < oldParts.length; i++) {
    segmentChange(out, oldParts[i], newParts[i], pos);
    pos += oldParts[i].length + 1;
  }
}

/** One change for a segment pair: the differing middle, trimmed on UTF-16 units but never inside a surrogate pair. */
function segmentChange(out: LineChange[], oldLine: string, newLine: string, at: number): void {
  if (oldLine === newLine) return;
  const max = Math.min(oldLine.length, newLine.length);
  let head = 0;
  while (head < max && oldLine.charCodeAt(head) === newLine.charCodeAt(head)) head++;
  // The prefix must not end between a high and a low surrogate.
  if (head > 0 && isHigh(oldLine.charCodeAt(head - 1))) head--;
  let tail = 0;
  while (tail < max - head && oldLine.charCodeAt(oldLine.length - 1 - tail) === newLine.charCodeAt(newLine.length - 1 - tail)) tail++;
  // The suffix must not start on a low surrogate whose high half is trimmed away.
  if (tail > 0 && isLow(oldLine.charCodeAt(oldLine.length - tail))) tail--;
  out.push({ from: at + head, to: at + oldLine.length - tail, insert: newLine.slice(head, newLine.length - tail) });
}

const DELIMITER_LINE = /^\s*\|(?:\s*:?-+:?\s*\|)+\s*$/;

/**
 * The changes for a one-cell edit that leave every column's padding alone
 * (live writing, one write per keystroke). `newText` is the serializer's
 * output, aligned to the widest cell; written as it is, the longest cell of a
 * column growing by one character would touch every row of the table. Here a
 * line that differs only in padding is left as it is, and the one cell whose
 * text changed keeps its old width where the text still fits and grows by what
 * it needs where it does not. The table is aligned again when the cell closes.
 *
 * Applies only when both texts have the same lines, and each line the same
 * cells; anything else (a structural edit, a row with an escaped `\|` or a
 * code span in it, where a pipe may not be a cell border) is `lineChanges`
 * as before.
 */
export function unpaddedLineChanges(oldText: string, newText: string): LineChange[] {
  const a = oldText.split('\n');
  const b = newText.split('\n');
  if (a.length !== b.length) return lineChanges(oldText, newText);
  const out: LineChange[] = [];
  let at = 0;
  for (let i = 0; i < a.length; i++) {
    const oldLine = a[i];
    const newLine = b[i];
    const start = at;
    at += oldLine.length + 1;
    if (oldLine === newLine) continue;
    if (DELIMITER_LINE.test(oldLine)) {
      if (DELIMITER_LINE.test(newLine)) continue; // only its dashes are wider
      return lineChanges(oldText, newText);
    }
    // A `\|` or a code span may hold a pipe that is not a cell border: splitting there would tear the row. Not worth being clever about.
    if (/\\\||`/.test(oldLine) || /\\\||`/.test(newLine)) return lineChanges(oldText, newText);
    const oldParts = oldLine.split('|');
    const newParts = newLine.split('|');
    if (oldParts.length !== newParts.length || !oldLine.startsWith('|')) return lineChanges(oldText, newText);
    let pos = start;
    for (let k = 0; k < oldParts.length; k++) {
      const part = oldParts[k];
      if (part.trim() !== newParts[k].trim()) {
        const body = (/^\s*/.exec(part)?.[0] || ' ') + newParts[k].trim();
        segmentChange(out, part, body.padEnd(Math.max(part.length - 1, body.length)) + ' ', pos);
      }
      pos += part.length + 1;
    }
  }
  return out;
}
