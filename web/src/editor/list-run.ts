/**
 * List-type switches and the start number of a numbered list, as pure edits
 * over the document text.
 *
 * A "run" is the contiguous set of sibling items at one nesting level: the
 * items that share the same leading indent, with any deeper (nested) lines in
 * between skipped over and left alone. Switching the list type with only a
 * caret in an item converts the whole run, not the one line; the children keep
 * their own type. Numbered output is written with real consecutive numbers,
 * because live preview shows the source numbers verbatim.
 */
import type { Text } from '@codemirror/state';
import { lineLead } from './block-commands';

export type ListKind = 'bullet' | 'task' | 'ordered';

interface Info {
  carry: string;
  marker: string;
  kind: ListKind;
  /** The number of an ordered marker. */
  num: number;
}

const BULLET = /^[-*+][ \t]+$/;
const TASK = /^[-*+][ \t]+\[[ xX]\][ \t]+$/;
const ORDERED = /^(\d+)[.)][ \t]+$/;

function infoAt(doc: Text, n: number): Info | null {
  if (n < 1 || n > doc.lines) return null;
  const { carry, marker } = lineLead(doc.line(n).text);
  if (TASK.test(marker)) return { carry, marker, kind: 'task', num: 0 };
  if (BULLET.test(marker)) return { carry, marker, kind: 'bullet', num: 0 };
  const ordered = ORDERED.exec(marker);
  if (ordered) return { carry, marker, kind: 'ordered', num: Number(ordered[1]) };
  return null;
}

/** Walk from `start` in `step` direction, collecting sibling list lines of `carry`. */
function scan(doc: Text, start: number, step: 1 | -1, carry: string): number[] {
  const out: number[] = [];
  for (let n = start; n >= 1 && n <= doc.lines; n += step) {
    const text = doc.line(n).text;
    if (text.trim() === '') break;
    const info = infoAt(doc, n);
    if (info && info.carry === carry) {
      out.push(n);
      continue;
    }
    const lead = /^[ \t]*(?:>[ \t]?)*/.exec(text)?.[0] ?? '';
    // Deeper lines (nested items and continuation text) belong to the item.
    if (lead.length > carry.length && lead.startsWith(carry)) continue;
    break;
  }
  return out;
}

/** The sibling items around (and including) list line `lineNo`, in document order. */
export function listRun(doc: Text, lineNo: number): number[] {
  const self = infoAt(doc, lineNo);
  if (!self) return [];
  return [...scan(doc, lineNo - 1, -1, self.carry).reverse(), lineNo, ...scan(doc, lineNo + 1, 1, self.carry)];
}

/** The first ordered item's number of an ordered run, or null when the line is not in one. */
export function orderedRunStart(doc: Text, lineNo: number): number | null {
  const run = listRun(doc, lineNo).filter((n) => infoAt(doc, n)?.kind === 'ordered');
  return run.length > 0 ? (infoAt(doc, run[0])?.num ?? null) : null;
}

export interface ListChange {
  from: number;
  to: number;
  insert: string;
}

/** Marker text for a list kind. */
function markerFor(kind: ListKind, num: number): string {
  return kind === 'bullet' ? '- ' : kind === 'task' ? '- [ ] ' : `${num}. `;
}

/** What the target kind needs before the first target line: continue an ordered run just above it. */
function startFor(doc: Text, first: number, carry: string): number {
  const own = infoAt(doc, first);
  // `3. a` right under paragraph text is not a list at all (CommonMark lets only
  // `1.` interrupt a paragraph), so making it one starts it at 1.
  if (own?.kind === 'ordered') return underParagraph(doc, first) ? 1 : own.num;
  const above = scan(doc, first - 1, -1, carry)[0];
  const prev = above === undefined ? null : infoAt(doc, above);
  return prev?.kind === 'ordered' ? prev.num + 1 : 1;
}

/**
 * Convert lines `[from, to]` (document offsets) to `kind`.
 *
 * A caret, or a selection inside one list item, widens to the whole run the
 * item is in. A selection over several lines converts exactly those lines.
 * Numbered lines count on from the run they join (or from 1), per nesting
 * level, so two selected lines become `1.` and `2.`.
 */
export function restyleListEdit(doc: Text, from: number, to: number, kind: ListKind): ListChange[] {
  const firstLine = doc.lineAt(from).number;
  const lastLine = doc.lineAt(to).number;
  let lines: number[] = [];
  if (firstLine === lastLine && infoAt(doc, firstLine)) lines = listRun(doc, firstLine);
  // A blank line inside a selection stays blank: numbering it made an empty
  // item, which cannot start a list under a paragraph and broke the count.
  else for (let n = firstLine; n <= lastLine; n++) if (firstLine === lastLine || doc.line(n).text.trim() !== '') lines.push(n);

  const changes: ListChange[] = [];
  const counters = new Map<string, number>();
  for (const n of lines) {
    const line = doc.line(n);
    const { carry, marker } = lineLead(line.text);
    const info = infoAt(doc, n);
    const at = line.from + carry.length;
    // Drop counters of deeper levels: a shallower item starts them afresh.
    for (const key of [...counters.keys()]) if (key.length > carry.length) counters.delete(key);
    if (kind === 'ordered') {
      let num = counters.get(carry);
      if (num === undefined) num = startFor(doc, n, carry);
      counters.set(carry, num + 1);
      const next = markerFor('ordered', num);
      if (marker !== next) changes.push({ from: at, to: at + marker.length, insert: next });
    } else {
      // An item that already has the target type keeps its own marker (and a
      // task its checked state); a heading marker is replaced like any other.
      if (info?.kind === kind) continue;
      const next = markerFor(kind, 0);
      if (marker !== next) changes.push({ from: at, to: at + marker.length, insert: next });
    }
  }
  return changes;
}

/** Renumber the ordered run around `lineNo` so its first item is `start` and the rest count on. */
export function startNumberEdit(doc: Text, lineNo: number, start: number): ListChange[] {
  const changes: ListChange[] = [];
  const run = listRun(doc, lineNo);
  const separator = run.length > 0 && start !== 1 ? paragraphSeparator(doc, run[0]) : null;
  if (separator) changes.push(separator);
  let num = start;
  for (const n of run) {
    const info = infoAt(doc, n);
    if (info?.kind !== 'ordered') continue;
    const line = doc.line(n);
    const at = line.from + info.carry.length;
    const delimiter = /[.)]/.exec(info.marker)?.[0] ?? '.';
    const spacing = /[ \t]+$/.exec(info.marker)?.[0] ?? ' ';
    const next = `${num}${delimiter}${spacing}`;
    if (next !== info.marker) changes.push({ from: at, to: at + info.marker.length, insert: next });
    num++;
  }
  return changes;
}

/** Whether line `n` directly follows paragraph text (not a blank, heading, fence or list line). */
function underParagraph(doc: Text, n: number): boolean {
  if (n <= 1) return false;
  const rest = doc.line(n - 1).text.replace(/^[ \t]*(?:>[ \t]?)*/, '');
  if (rest.trim() === '') return false;
  return !/^[ \t]*(?:#{1,6}(?:[ \t]|$)|```|~~~|[-*+][ \t]|\d+[.)][ \t])/.test(rest);
}

/**
 * CommonMark lets an ordered list interrupt a paragraph only when it starts at
 * 1, so `Text:\n3. a` is one paragraph, not a list. A run that starts at any
 * other number right under paragraph text needs a blank line (kept inside the
 * same blockquote) to stay a list.
 */
function paragraphSeparator(doc: Text, first: number): ListChange | null {
  if (first <= 1) return null;
  const own = infoAt(doc, first);
  if (!own) return null;
  const prev = doc.line(first - 1);
  const quote = /^[ \t]*(?:>[ \t]?)*/.exec(prev.text)?.[0] ?? '';
  const rest = prev.text.slice(quote.length);
  if (rest.trim() === '') return null;
  // A heading, fence or another list item is not paragraph text.
  if (/^[ \t]*(?:#{1,6}(?:[ \t]|$)|```|~~~|[-*+][ \t]|\d+[.)][ \t])/.test(rest)) return null;
  // Only when the paragraph sits at the list's own level (top level or the same quote).
  if (quote.replace(/[ \t]/g, '') !== own.carry.replace(/[ \t]/g, '')) return null;
  const at = doc.line(first).from;
  return { from: at, to: at, insert: `${quote.trimEnd()}\n` };
}
