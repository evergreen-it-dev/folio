/**
 * What a write really changed in a page's text, for the MCP tools' answers: the
 * number of lines and a compact unified diff, so that an agent sees a line it
 * lost by accident without reading the page again. Bounded in size; the counts
 * are always those of the whole change.
 */
import { collapseUnchanged, compareLines, type DiffLine } from '../shared/lineDiff.js';

export interface ChangeSummary {
  added: number;
  removed: number;
  /** Unified diff ('' when nothing changed); a last line in parentheses says when it was cut. */
  diff: string;
}

const CONTEXT_LINES = 2;
/** Most characters of a diff, before the note that it was cut. */
export const DIFF_MAX_CHARS = 6_000;
const LINE_MAX_CHARS = 240;
/** Characters shown before the changed part of a line too long to show whole. */
const LEAD_CHARS = 60;

/** `before` and `after` with "\n" line endings. */
export function summarizeChange(before: string, after: string): ChangeSummary {
  if (before === after) return { added: 0, removed: 0, diff: '' };
  // The line break that ends the last line does not start one more, empty line.
  [before, after] = [before, after].map((text) => (text.endsWith('\n') ? text.slice(0, -1) : text));
  if (before === after) return { added: 0, removed: 0, diff: '(only the line break at the end of the page changed)' };
  const { lines, exceeded } = compareLines(before, after);
  const added = lines.filter((l) => l.kind === 'add').length;
  const removed = lines.filter((l) => l.kind === 'del').length;

  const out: string[] = [];
  let size = 0;
  let shown = 0;
  let cut = false;
  const push = (text: string): boolean => {
    if (size + text.length > DIFF_MAX_CHARS) return !(cut = true);
    out.push(text);
    size += text.length + 1;
    return true;
  };

  let oldLine = 1;
  let newLine = 1;
  let hunk: DiffLine[] = [];
  const flush = (): void => {
    const olds = hunk.filter((l) => l.kind !== 'add').length;
    const news = hunk.filter((l) => l.kind !== 'del').length;
    if (hunk.length > 0 && !cut && push(`@@ -${hunkRange(oldLine, olds)} +${hunkRange(newLine, news)} @@`)) {
      for (const [i, text] of clipped(hunk).entries()) {
        if (!push(`${hunk[i].kind === 'add' ? '+' : hunk[i].kind === 'del' ? '-' : ' '}${text}`)) break;
        if (hunk[i].kind !== 'same') shown++;
      }
    }
    oldLine += olds;
    newLine += news;
    hunk = [];
  };
  for (const row of collapseUnchanged(lines, CONTEXT_LINES)) {
    if (row.kind !== 'skip') {
      hunk.push(row);
      continue;
    }
    flush();
    oldLine += row.count;
    newLine += row.count;
  }
  flush();

  if (exceeded) out.push('(too much changed to compare line by line: every line between the first and the last change counts as removed and added)');
  if (cut) out.push(`(diff cut: ${added + removed - shown} more changed lines are not shown)`);
  return { added, removed, diff: out.join('\n') };
}

/** `12,5`; an empty side names the line before it, as `diff -u` does. */
const hunkRange = (start: number, count: number): string => `${count === 0 ? start - 1 : start},${count}`;

/** The lines of a hunk, long ones cut around what differs: a removed line and the added one that took its place are cut alike. */
function clipped(hunk: DiffLine[]): string[] {
  const out = hunk.map((l) => l.text);
  for (let i = 0; i < hunk.length; ) {
    if (hunk[i].kind === 'same') {
      out[i] = clip(out[i], 0);
      i++;
      continue;
    }
    let adds = i;
    while (hunk[adds]?.kind === 'del') adds++;
    let end = adds;
    while (hunk[end]?.kind === 'add') end++;
    for (let n = i; n < end; n++) {
      const partner = hunk[n < adds ? adds + (n - i) : i + (n - adds)];
      const paired = partner !== undefined && partner.kind !== 'same' && partner.kind !== hunk[n].kind;
      out[n] = clip(hunk[n].text, paired ? commonPrefix(hunk[n].text, partner.text) : 0);
    }
    i = end;
  }
  return out;
}

function commonPrefix(a: string, b: string): number {
  let n = 0;
  while (n < a.length && n < b.length && a[n] === b[n]) n++;
  return n;
}

function clip(line: string, focus: number): string {
  if (line.length <= LINE_MAX_CHARS) return line;
  let start = focus <= LINE_MAX_CHARS - LEAD_CHARS ? 0 : focus - LEAD_CHARS;
  let end = Math.min(start + LINE_MAX_CHARS, line.length);
  // Never half of a surrogate pair at either edge.
  if (isLowSurrogate(line.charCodeAt(start))) start++;
  if (isLowSurrogate(line.charCodeAt(end))) end--;
  return `${start > 0 ? '…' : ''}${line.slice(start, end)}${end < line.length ? '…' : ''}`;
}

const isLowSurrogate = (c: number): boolean => c >= 0xdc00 && c <= 0xdfff;
