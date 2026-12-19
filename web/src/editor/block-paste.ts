import type { Text } from '@codemirror/state';
import { parseGfmTable } from './table/model/gfm-table';

/** A pasted Markdown table, or null: the rows, with an optional folio-table line on top. */
export function pastedTable(text: string): string | null {
  const trimmed = text.replace(/^\s*\n/, '').replace(/\s+$/, '');
  const lines = trimmed.split('\n');
  const body = /^\[\/\/\]: # \(folio-table:/.test(lines[0] ?? '') ? lines.slice(1) : lines;
  if (body.length < 2 || !body.every((line) => line.trim().startsWith('|'))) return null;
  return parseGfmTable(body.join('\n')) ? trimmed : null;
}

const IMAGE_LINE = /^(?:!\[(?:[^\]\\\n]|\\.)*\]\([^)\n]*\)|!\[\[[^\]\n]+\]\]|<img\b[^>\n]*>)$/i;

/**
 * Pasted image lines (one or more, nothing else), or null. Drawn as a block
 * like a table, they take the same paste: their own lines, caret below.
 */
export function pastedImages(text: string): string | null {
  const lines = text.split('\n').map((line) => line.trim()).filter((line) => line !== '');
  if (lines.length === 0 || !lines.every((line) => IMAGE_LINE.test(line))) return null;
  return lines.join('\n\n');
}

/**
 * The edit that puts a pasted table at [from, to] as a block: blank lines
 * where text would otherwise run into its rows, and the quote prefix of the
 * line it lands on (a callout or a quote) on every line.
 */
export function tablePasteEdit(
  doc: Text,
  from: number,
  to: number,
  table: string,
  separateBefore = true,
): { from: number; to: number; insert: string; caret: number } {
  const startLine = doc.lineAt(from);
  const endLine = doc.lineAt(to);
  const prefix = /^(?:\s*>\s?)+/.exec(startLine.text)?.[0] ?? '';
  const blank = prefix.trimEnd();
  const before = doc.sliceString(startLine.from + prefix.length, from);
  const after = doc.sliceString(to, endLine.to);
  const prevText = startLine.number > 1 ? doc.line(startLine.number - 1).text.slice(prefix.length).trim() : '';
  const nextText = endLine.number < doc.lines ? doc.line(endLine.number + 1).text.slice(prefix.length).trim() : '';
  // The caret's line already carries the prefix; every further line needs it.
  const rows = table.split('\n').join(`\n${prefix}`);
  let insert = rows;
  if (before.trim() && !separateBefore) insert = '\n' + prefix + rows;
  else if (before.trim()) insert = `\n${blank}\n${prefix}${rows}`;
  else if (prevText) insert = `\n${prefix}${rows}`;
  // The caret ends below the table, never on its last row: a caret in the
  // rows shows them as Markdown source (the owner, 29.11: "after Ctrl+V,
  // this — took the focus away, fine").
  let caret: number;
  if (after.trim()) {
    insert += `\n${blank}\n${prefix}`;
    caret = from + insert.length;
  } else if (endLine.number < doc.lines) {
    if (nextText) {
      // The blank line just added under the rows.
      insert += `\n${blank}`;
      caret = from + insert.length;
    } else {
      // The blank line already there under the rows.
      caret = from + insert.length + 1;
    }
  } else {
    insert += `\n${prefix}`;
    caret = from + insert.length;
  }
  return { from, to, insert, caret };
}
