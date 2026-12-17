/**
 * Finding again what a popover meant to write over. A popover saves the range
 * it will replace when it opens; with live-write a collaborator's edit to the
 * same cell merges into the field while it is up and moves (or changes) that
 * range. So the popover writes only where the original text still is: at the
 * saved place, else at the nearest other occurrence, and never when two are
 * equally near (a guess could edit the wrong one).
 *
 * No editor library in here: the open cell's field and the document both ask.
 */

/** Start of `needle` in `value`: at `from` if it is there, else the nearest occurrence; null when none or a tie. */
export function findNear(value: string, needle: string, from: number): number | null {
  if (needle === '') return Math.min(Math.max(from, 0), value.length);
  if (value.slice(from, from + needle.length) === needle) return from;
  let best: number | null = null;
  let bestDistance = Infinity;
  let tie = false;
  for (let at = value.indexOf(needle); at >= 0; at = value.indexOf(needle, at + 1)) {
    const distance = Math.abs(at - from);
    if (distance < bestDistance) {
      best = at;
      bestDistance = distance;
      tie = false;
    } else if (distance === bestDistance) tie = true;
  }
  return tie ? null : best;
}

const CONTEXT = 8;

/**
 * Remembers what `[from, to)` of `value` holds and returns a function that says
 * where it is in a later `value`. An empty range (a caret) is told by the
 * characters around it instead.
 */
export function trackRange(value: string, range: { from: number; to: number }): (now: string) => { from: number; to: number } | null {
  const text = value.slice(range.from, range.to);
  const before = text === '' ? value.slice(Math.max(0, range.from - CONTEXT), range.from) : '';
  const after = text === '' ? value.slice(range.to, range.to + CONTEXT) : '';
  const needle = before + text + after;
  return (now) => {
    const at = findNear(now, needle, range.from - before.length);
    if (at === null) return null;
    const from = at + before.length;
    return { from, to: from + text.length };
  };
}
