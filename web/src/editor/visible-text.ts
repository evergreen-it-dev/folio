/**
 * The visible text of a selection, line by line: what inline formats and a
 * status badge may wrap. Shared by the format buttons (format-toolbar.ts) and
 * the status tag (status-widget.ts).
 */
import { syntaxTree } from '@codemirror/language';
import type { EditorState } from '@codemirror/state';
import { isCalloutMarkerLine } from './live-decorations';

/**
 * Where a line's own text starts, behind what live mode hides or draws in its
 * place: a quote's `> `, a list or task marker, a heading's `## `, and a
 * callout's whole marker (`> [!NOTE] `).
 */
const LINE_LEAD = /^[ \t]*(?:>[ \t]?)*[ \t]*(?:(?:[-*+]|\d{1,9}[.)])[ \t]+(?:\[[ xX]\][ \t]+)?|#{1,6}[ \t]+)?/;
const CALLOUT_LEAD = /^[ \t]*>[ \t]*\[![^\]\n]*\][+-]?[ \t]*/;
/**
 * Lines inline marks never go on: blank, a table row, a link definition (the
 * folio-table metadata line is one), a fence, a rule, a `::pagetree`-style
 * directive, a line that is nothing but an image (it is drawn as a block).
 */
const NOT_INLINE = /^[ \t]*(?:>[ \t]?)*(?:$|\||\[[^\]\n]*\]:|```|~~~|::[a-z]|!\[[^\]\n]*\]\([^)\n]*\)[ \t]*$|(?:[-*_][ \t]*){3,}$)/i;
/** Blocks whose lines are no prose to mark: code, raw HTML, a table. */
const VERBATIM = new Set(['FencedCode', 'CodeBlock', 'HTMLBlock', 'CommentBlock', 'Table']);
/** The prose blocks a line of visible text belongs to. */
const PROSE = /^(?:Paragraph|ATXHeading\d|SetextHeading\d)$/;

function insideVerbatim(state: EditorState, pos: number): boolean {
  for (let node: ReturnType<typeof syntaxTree>['topNode'] | null = syntaxTree(state).resolveInner(pos, 1); node; node = node.parent) {
    if (VERBATIM.has(node.name)) return true;
  }
  return false;
}

/** Where the prose block holding `pos` starts: pieces with the same start are one block. */
export function proseBlockAt(state: EditorState, pos: number): number {
  for (let node: ReturnType<typeof syntaxTree>['topNode'] | null = syntaxTree(state).resolveInner(pos, 1); node; node = node.parent) {
    if (PROSE.test(node.name)) return node.from;
  }
  return state.doc.lineAt(pos).from;
}

export function lineTextStart(text: string): number {
  if (isCalloutMarkerLine(text)) return CALLOUT_LEAD.exec(text)?.[0].length ?? 0;
  return LINE_LEAD.exec(text)?.[0].length ?? 0;
}

/**
 * The selection cut into one piece of visible text per line. A triple click
 * selects a whole line, hidden `## ` / `- ` / `> [!NOTE]` included, and the
 * marks went around those (`**## Heading**`, `**- item**`), turning a heading
 * or a list item into a paragraph showing its marker. Inline marks never span
 * lines (each line of a heading, list or callout is a block of its own), so
 * each piece is formatted on its own.
 */
export function visiblePieces(state: EditorState, from: number, to: number): { from: number; to: number }[] {
  const pieces: { from: number; to: number }[] = [];
  const first = state.doc.lineAt(from).number;
  const last = state.doc.lineAt(to).number;
  for (let n = first; n <= last; n++) {
    const line = state.doc.line(n);
    if (NOT_INLINE.test(line.text)) continue;
    const textFrom = line.from + lineTextStart(line.text);
    if (insideVerbatim(state, Math.min(textFrom, line.to))) continue;
    const a = Math.max(from, textFrom);
    const b = Math.min(to, line.to);
    if (a < b) pieces.push({ from: a, to: b });
  }
  return pieces;
}

/**
 * Whether a caret at `pos` is where typing makes prose: not in raw HTML, a
 * fence, a table row or a directive, and not in the hidden lead of a heading,
 * list item or quote (`# |h`, `>| `). An empty line, a blank `>` line included,
 * is fine: the author may press a format button and then type.
 */
export function caretInProse(state: EditorState, pos: number): boolean {
  const line = state.doc.lineAt(pos);
  const bare = line.text.replace(/^[ \t]*(?:>[ \t]?)*/, '');
  if (bare.trim() !== '') {
    if (NOT_INLINE.test(line.text)) return false;
    if (insideVerbatim(state, Math.min(line.from + lineTextStart(line.text), line.to))) return false;
  } else if (insideVerbatim(state, line.to)) {
    // A blank line inside a fence or an HTML block is code or markup too.
    return false;
  }
  return pos >= line.from + lineTextStart(line.text);
}

/**
 * The pieces joined back per prose block: one span from the first visible
 * character to the last, never across two blocks (a status badge is one
 * inline span — across a paragraph and a table it swallowed the table).
 */
export function visibleBlocks(state: EditorState, from: number, to: number): { from: number; to: number }[] {
  const blocks: { from: number; to: number; key: number }[] = [];
  for (const piece of visiblePieces(state, from, to)) {
    const key = proseBlockAt(state, piece.from);
    const last = blocks[blocks.length - 1];
    if (last && last.key === key) last.to = piece.to;
    else blocks.push({ ...piece, key });
  }
  return blocks.map(({ from, to }) => ({ from, to }));
}

const VERBATIM_LINE = /^[ \t]*(?:>[ \t]?)*(?:\||\[[^\]\n]*\]:|```|~~~|::[a-z])/i;

/**
 * A line that is markup rather than prose — a table row, a link definition
 * (the folio-table line), a fence, a `::pagetree` directive, a line of code
 * or raw HTML. A line style (`# `, `- `, `1. `) put in front of one breaks
 * the block it belongs to (`- | a | b |`), so those leave it alone.
 */
export function isVerbatimLine(state: EditorState, lineNumber: number): boolean {
  const line = state.doc.line(lineNumber);
  if (VERBATIM_LINE.test(line.text)) return true;
  return line.text.trim() !== '' && insideVerbatim(state, line.from + (line.text.length - line.text.trimStart().length));
}
