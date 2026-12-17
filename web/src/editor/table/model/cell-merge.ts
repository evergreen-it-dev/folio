/**
 * A collaborator's change (or an undo) to the text of a cell that is open for
 * editing and written on every keystroke (`tableLiveWrite`): the change is put
 * into the field's text and the caret is carried through it. Pure.
 *
 * `base` is the cell text the document had before, `next` the text it has now,
 * `current` what the field holds (the same as `base`, bar blanks the document
 * trims off a cell). The change is the one differing run between `base` and
 * `next`, found by trimming their common start and end; it is applied to
 * `current`, shifted by whatever the field changed before it. When the field
 * changed the same stretch (an IME composition under a collaborator's edit of
 * the same word) the remote text wins as a whole, with the caret carried
 * through the difference between `current` and `next`.
 */

export interface MergedCell {
  value: string;
  /** The selection in `value`. */
  from: number;
  to: number;
}

const isHigh = (code: number) => code >= 0xd800 && code <= 0xdbff;
const isLow = (code: number) => code >= 0xdc00 && code <= 0xdfff;

/** The run of `a` that is not in `b`: [from, to) in `a` and what stands in its place in `b`. Never splits a surrogate pair. */
function differingRun(a: string, b: string): { from: number; to: number; insert: string } {
  const max = Math.min(a.length, b.length);
  let head = 0;
  while (head < max && a.charCodeAt(head) === b.charCodeAt(head)) head++;
  if (head > 0 && isHigh(a.charCodeAt(head - 1))) head--;
  let tail = 0;
  while (tail < max - head && a.charCodeAt(a.length - 1 - tail) === b.charCodeAt(b.length - 1 - tail)) tail++;
  if (tail > 0 && isLow(a.charCodeAt(a.length - tail))) tail--;
  return { from: head, to: a.length - tail, insert: b.slice(head, b.length - tail) };
}

export function mergeCellText(current: string, base: string, next: string, selection: { from: number; to: number }): MergedCell {
  const remote = differingRun(base, next);
  const local = differingRun(base, current);
  let run = remote;
  if (remote.to <= local.from) {
    // the collaborator's change lies before everything the field changed: same place in `current`
  } else if (local.to <= remote.from) {
    // after it: shifted by what the field added or removed
    const shift = local.insert.length - (local.to - local.from);
    run = { from: remote.from + shift, to: remote.to + shift, insert: remote.insert };
  } else {
    // both touched the same stretch: the remote text wins, with the caret carried through the difference
    run = differingRun(current, next);
  }
  const length = run.to - run.from;
  const value = current.slice(0, run.from) + run.insert + current.slice(run.from + length);
  const delta = run.insert.length - length;
  const map = (at: number) => (at <= run.from ? at : at >= run.from + length ? at + delta : run.from + run.insert.length);
  return { value, from: map(selection.from), to: map(selection.to) };
}
