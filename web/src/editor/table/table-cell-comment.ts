/**
 * Inline comments on text inside a Markdown table cell (live edit).
 *
 * A comment anchors to the document's Y.Text like any other (comment-anchors.ts),
 * so what this file answers is only "where in the table's markdown source does
 * the selected cell text sit". The pure half lives here: the offsets of every
 * cell's raw segment in the table source, and the range of a selection inside
 * one. The glue (the cell editor, the view) is in table-widget.ts and
 * table-cell-highlights.ts.
 */
import { isTableAttrLine, parseTableAttrLine } from '../../markdown/tableSyntax';
import { countBefore, nthMatch } from '../comment-reading';

/** A cell's raw segment (trimmed of the padding around it) in the table source. `row` is -1 for the header. */
export interface CellSpan {
  row: number;
  col: number;
  from: number;
  to: number;
}

function endsWithUnescapedPipe(text: string): boolean {
  if (!text.endsWith('|')) return false;
  let backslashes = 0;
  for (let i = text.length - 2; i >= 0 && text[i] === '\\'; i--) backslashes++;
  return backslashes % 2 === 0;
}

/** The cells of one pipe row, as offsets into `line` — the same split as `splitPipeRow`. */
function cellsOfLine(line: string): { from: number; to: number }[] {
  const lead = line.length - line.trimStart().length;
  let text = line.trim();
  let base = lead;
  if (text.startsWith('|')) {
    text = text.slice(1);
    base++;
  }
  if (endsWithUnescapedPipe(text)) text = text.slice(0, -1);
  const out: { from: number; to: number }[] = [];
  let start = 0;
  const push = (end: number) => {
    const segment = text.slice(start, end);
    const left = segment.length - segment.trimStart().length;
    const from = base + start + left;
    out.push({ from, to: from + segment.trim().length });
  };
  for (let i = 0; i < text.length; i++) {
    if (text[i] === '\\' && i + 1 < text.length) {
      i++;
      continue;
    }
    if (text[i] === '|') {
      push(i);
      start = i + 1;
    }
  }
  push(text.length);
  return out;
}

/**
 * Every cell of the table in `source` (the table block as the widget holds it),
 * numbered the way the grid numbers them: the header is row -1, body rows 0….
 * Metadata lines (before the table, or the legacy ones in its body) are not rows.
 */
export function tableCellSpans(source: string): CellSpan[] {
  const lines: { text: string; at: number }[] = [];
  let at = 0;
  for (const text of source.split('\n')) {
    lines.push({ text, at });
    at += text.length + 1;
  }
  let head = 0;
  while (head < lines.length && (lines[head].text.trim() === '' || parseTableAttrLine(lines[head].text))) head++;
  const rows = lines.slice(head).filter((line) => line.text.trim() !== '');
  if (rows.length < 2) return [];
  const spans: CellSpan[] = [];
  let row = -1;
  rows.forEach((line, index) => {
    if (index === 1) return; // the delimiter row
    if (index > 1 && parseTableAttrLine(line.text) && isTableAttrLine(line.text)) return;
    cellsOfLine(line.text).forEach((cell, col) => spans.push({ row, col, from: line.at + cell.from, to: line.at + cell.to }));
    row++;
  });
  return spans;
}

/**
 * The selection [from, to) of a cell editor's text as a range of the table
 * source. The editor holds the cell's markdown with line breaks as "\n"; the
 * source holds it on one line with `<br>` and `\|`, so the selected text is
 * looked up in the cell's segment — the n-th occurrence, n counted in the
 * editor's text. Null when it cannot be told: a multi-line or blank selection,
 * or text typed into the cell that is not in the document yet.
 */
export function cellSelectionInSource(
  source: string,
  cell: { row: number; col: number },
  value: string,
  from: number,
  to: number,
): { from: number; to: number } | null {
  const span = tableCellSpans(source).find((s) => s.row === cell.row && s.col === cell.col);
  if (!span) return null;
  const quote = value.slice(from, to);
  if (!quote.trim() || quote.includes('\n')) return null;
  const segment = source.slice(span.from, span.to);
  const n = countBefore(value, quote, from);
  for (const candidate of [quote, quote.replace(/\|/g, '\\|')]) {
    const at = nthMatch(segment, candidate, n);
    if (at >= 0) return { from: span.from + at, to: span.from + at + candidate.length };
  }
  return null;
}
