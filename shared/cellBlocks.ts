/**
 * `:h1[Title]` `:h2[…]` `:h3[…]` `:quote[…]` — block-looking lines inside a
 * table cell, written with Folio's own text directives (the family
 * `:status[…]` belongs to, see status.ts) instead of HTML.
 *
 * A GFM pipe row cannot hold a heading or a quote, and the cell's `<br>`
 * separated lines are the only structure it has. So a line that is EXACTLY one
 * of these directives is a block line; the same text anywhere else (mid-line,
 * outside a table cell) is not special. Fallback outside Folio — and in the
 * `portable` flatten — is the bare text: `:h1[Plan]` reads `Plan`.
 *
 * The label is inline markdown (a link or `**bold**` works). The only thing the
 * writer escapes is a bracket that would end the label early: a label whose
 * brackets balance is stored untouched, otherwise every `[`/`]` in it becomes
 * `\[`/`\]` (which remark-directive and the cell editor both read back).
 *
 * Plain TS, no DOM: shared by the reading pipeline, the editable grid, the
 * exports and the search index.
 */

export const CELL_BLOCK_KINDS = ['h1', 'h2', 'h3', 'quote'] as const;
export type CellBlockKind = (typeof CELL_BLOCK_KINDS)[number];

const OPEN_RE = /:(h[1-3]|quote)\[/g;

/** Index of the `]` closing a label that starts at `from` (just after `[`), or -1. Honours `\` escapes and nested pairs. */
function closeOfLabel(text: string, from: number): number {
  let depth = 1;
  for (let i = from; i < text.length; i++) {
    const ch = text[i];
    if (ch === '\\') i++;
    else if (ch === '[') depth++;
    else if (ch === ']' && --depth === 0) return i;
    else if (ch === '\n') return -1;
  }
  return -1;
}

/** Label text -> what goes between the brackets. */
export function escapeBlockLabel(text: string): string {
  const label = text.trim();
  if (closeOfLabel(`${label}]`, 0) === label.length) return label;
  return label.replace(/(?<!\\)[[\]]/g, '\\$&');
}

/** The reverse of the bracket escaping above (nothing else is touched: the rest is inline markdown). */
export function unescapeBlockLabel(raw: string): string {
  return raw.replace(/\\([[\]])/g, '$1');
}

export function serializeCellBlock(kind: CellBlockKind, text: string): string {
  return `:${kind}[${escapeBlockLabel(text)}]`;
}

export interface ParsedCellBlock {
  kind: CellBlockKind;
  /** The label with bracket escapes resolved — inline markdown, as the editor shows it. */
  text: string;
}

/** A WHOLE cell line (surrounding spaces allowed) that is one block directive, or null. */
export function parseCellBlockLine(line: string): ParsedCellBlock | null {
  const trimmed = line.trim();
  const open = /^:(h[1-3]|quote)\[/.exec(trimmed);
  if (!open) return null;
  const close = closeOfLabel(trimmed, open[0].length);
  if (close !== trimmed.length - 1) return null;
  const text = unescapeBlockLabel(trimmed.slice(open[0].length, close));
  return text.trim() === '' ? null : { kind: open[1] as CellBlockKind, text };
}

/**
 * The `portable` flatten for these directives: every one (anywhere in the
 * source, like `stripStatusDirectives`) becomes its label, bracket escapes
 * resolved. A flat pass over raw markdown — right for an index or a mirror.
 */
export function flattenCellBlocks(markdown: string): string {
  if (!markdown.includes(':h') && !markdown.includes(':quote[')) return markdown;
  let out = '';
  let last = 0;
  for (const open of markdown.matchAll(OPEN_RE)) {
    const start = open.index!;
    if (start < last) continue;
    const close = closeOfLabel(markdown, start + open[0].length);
    if (close < 0) continue;
    out += markdown.slice(last, start) + unescapeBlockLabel(markdown.slice(start + open[0].length, close));
    last = close + 1;
  }
  return out + markdown.slice(last);
}
