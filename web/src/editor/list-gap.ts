/**
 * The blank line that keeps a numbered list starting at N (N ≠ 1) apart from
 * the paragraph right above it. CommonMark needs that line (only `1.` may
 * interrupt a paragraph — see `paragraphSeparator` in list-run.ts), but in the
 * editor it read as a stray empty row between a lead-in and its list, and a
 * click just under the paragraph landed in it. In live mode the line break
 * and the blank line are folded away (an atomic replace), so the list sits
 * right under its lead-in and the caret steps over the separator. Enter at the
 * end of the lead-in opens the separator itself as the new line (shown while
 * the caret is on it) instead of adding a second blank line beside it.
 *
 * A table's `[//]: # (folio-table: …)` line needs the same kind of blank line
 * above it: without it the line is just more text of the paragraph or list
 * item above (it is not a link definition there), and Reading showed it raw
 * as `[//]: # (folio-table: bg=…)` under the text. That separator stays
 * visible, but Backspace/Delete/typing keep it like the list's.
 *
 * And the blank line between a quote/callout and a callout right under it:
 * without it the two blocks are one quote, and the second one's marker turns
 * into text (`!NOTE Titled note` inside the first callout).
 */
import { syntaxTree } from '@codemirror/language';
import { ChangeSet, type ChangeDesc, EditorSelection, EditorState, Prec, RangeSetBuilder, StateField, type Extension, type Text } from '@codemirror/state';
import { Decoration, type DecorationSet, EditorView, keymap } from '@codemirror/view';
import type { SyntaxNode } from '@lezer/common';
import { isTableAttrLine } from '../markdown/tableSyntax';
import { isLive } from './live-preview';
import { isLocalEdit } from './tr-helpers';

const QUOTE = /^[ \t]*(?:>[ \t]?)*/;
const NOT_PARAGRAPH = /^[ \t]*(?:#{1,6}(?:[ \t]|$)|```|~~~|[-*+][ \t]|\d+[.)][ \t]|\||<)/;
const ORDERED = /^[ \t]*(\d+)[.)][ \t]/;
/** Lines a table's metadata line may follow directly without melting into them. */
const NOT_TEXT = /^[ \t]*(?:#{1,6}(?:[ \t]|$)|```|~~~|\||<|(?:[-*_][ \t]*){3,}$|\[\/\/\]: #)/;

const gap = Decoration.replace({});

function body(text: string): string {
  return text.replace(QUOTE, '');
}

/** Whether line `n` is the blank separator between paragraph text and a list starting at N ≠ 1. */
export function isListGap(doc: Text, n: number): boolean {
  if (n <= 1 || n >= doc.lines) return false;
  if (body(doc.line(n).text).trim() !== '') return false;
  const above = body(doc.line(n - 1).text);
  if (above.trim() === '' || NOT_PARAGRAPH.test(above)) return false;
  const below = ORDERED.exec(body(doc.line(n + 1).text));
  return below !== null && Number(below[1]) !== 1;
}

/** Whether line `n` is the blank line between text and a table's `[//]: # (folio-table: …)` line. */
export function isTableAttrGap(doc: Text, n: number): boolean {
  if (n <= 1 || n >= doc.lines) return false;
  if (body(doc.line(n).text).trim() !== '') return false;
  const above = body(doc.line(n - 1).text);
  if (above.trim() === '' || NOT_TEXT.test(above)) return false;
  return isTableAttrLine(body(doc.line(n + 1).text).trim());
}

const QUOTED = /^[ \t]*>/;
const CALLOUT_HEAD = /^[ \t]*>[ \t]*\[!/;

/** Whether line `n` is the blank line between a quoted line and a callout's marker line under it. */
export function isCalloutGap(doc: Text, n: number): boolean {
  if (n <= 1 || n >= doc.lines) return false;
  if (doc.line(n).text.trim() !== '') return false;
  return QUOTED.test(doc.line(n - 1).text) && CALLOUT_HEAD.test(doc.line(n + 1).text);
}

/** A blank line the block below needs (a list starting at N, a table's metadata line, a callout under a quote). */
function isNeededBlank(doc: Text, n: number): boolean {
  return isListGap(doc, n) || isTableAttrGap(doc, n) || isCalloutGap(doc, n);
}

/** Which kind of block starts on a line that wants a blank line above it (null: none). */
type Needs = 'callout' | 'meta' | 'list';

function blockKind(text: string): Needs | null {
  if (CALLOUT_HEAD.test(text)) return 'callout';
  const inner = body(text);
  if (isTableAttrLine(inner.trim())) return 'meta';
  const ordered = ORDERED.exec(inner);
  if (ordered && Number(ordered[1]) !== 1) return 'list';
  return null;
}

/** A blank line for this kind of block: a callout needs a truly empty line (a bare `>` still belongs to the quote). */
function isBlankFor(kind: Needs, text: string): boolean {
  return kind === 'callout' ? text.trim() === '' : body(text).trim() === '';
}

/** Indented text, or the first line of a list item: part of an item, not a lead-in before the list. */
const ITEM_CONTENT = /^(?:[ \t]*>[ \t]?)*(?:[ \t]{2,}\S|[ \t]*(?:[-*+]|\d+[.)])[ \t])/;

/** Whether the line above a block of this kind would swallow it without a blank line between. */
function swallowsBlock(doc: Text, n: number, kind: Needs): boolean {
  if (n < 1) return false;
  const above = doc.line(n).text;
  if (isBlankFor(kind, above)) return false;
  if (kind === 'meta') return !NOT_TEXT.test(body(above));
  if (kind === 'list') {
    // A loose list's item continues (indented, or lazily) above its next number: that is the same list, not a lead-in.
    for (let i = n; i >= 1 && i > n - 50 && !isBlankFor(kind, doc.line(i).text); i--) {
      if (ITEM_CONTENT.test(doc.line(i).text)) return false;
    }
    return !NOT_PARAGRAPH.test(body(above));
  }
  // A callout is cut off by a plain paragraph, but not from a quote: its lazy lines belong to it.
  for (let i = n; i >= 1 && i > n - 50; i--) {
    const text = doc.line(i).text;
    if (text.trim() === '') return false;
    if (QUOTED.test(text)) return true;
  }
  return false;
}

const CODE_NODES = new Set(['FencedCode', 'CodeBlock', 'HTMLBlock', 'CommentBlock']);

function insideCode(state: EditorState, pos: number): boolean {
  for (let node: SyntaxNode | null = syntaxTree(state).resolveInner(pos, 1); node; node = node.parent) {
    if (CODE_NODES.has(node.name)) return true;
  }
  return false;
}

/**
 * The inserts (position in the new document -> text) that give the blocks
 * their blank line back. `oldDoc` is the document before `changes`, `newDoc`
 * the one after; `inCode` says whether a line of the old document (and where
 * it is now) sits in code, which is left alone.
 */
function blankRepairs(
  oldDoc: Text,
  newDoc: Text,
  changes: ChangeDesc,
  inCode: (oldFrom: number, newFrom: number) => boolean,
): Map<number, string> {
  // Old lines that a change touches, and the lines just below them: the blocks whose separator could be hit.
  const candidates = new Set<number>();
  changes.iterChangedRanges((fromA, toA) => {
    const first = oldDoc.lineAt(fromA).number;
    const last = oldDoc.lineAt(toA).number;
    for (let n = first + 1; n <= Math.min(last + 2, oldDoc.lines); n++) candidates.add(n);
  });
  const inserts = new Map<number, string>();
  for (const n of candidates) {
    const line = oldDoc.line(n);
    const kind = blockKind(line.text);
    if (!kind || !isBlankFor(kind, oldDoc.line(n - 1).text)) continue;
    // Only a block that needed the separator: what a plain paragraph above would not have swallowed is left to the edit.
    let above = n - 1;
    while (above >= 1 && isBlankFor(kind, oldDoc.line(above).text)) above--;
    if (above < 1 || !swallowsBlock(oldDoc, above, kind)) continue;
    const at = changes.mapPos(line.from, 1);
    if (newDoc.sliceString(at, at + line.length) !== line.text) continue;
    if (inCode(line.from, at)) continue;
    const now = newDoc.lineAt(at);
    // The block's own line carries its quote prefix; the new line between it and the text above needs just the same.
    const quote = kind === 'callout' ? '' : (QUOTE.exec(line.text)?.[0].trimEnd() ?? '');
    if (at !== now.from && body(newDoc.sliceString(now.from, at)).trim() !== '') {
      // Text was glued right before the block's first character.
      inserts.set(at, `\n${quote}\n`);
      continue;
    }
    if (now.number > 1 && swallowsBlock(newDoc, now.number - 1, kind)) inserts.set(now.from, `${quote}\n`);
  }
  return inserts;
}

/**
 * Edits over a range (Backspace, Delete, Enter or typing with a selection, a
 * cut) that end on the blank line a block needs above it, or at the start of
 * the block itself, remove that line or glue text right above the block: a
 * callout then melts into the quote above, a table's metadata line shows raw,
 * a list starting at N stops being one. The same goes for text typed on the
 * lower of two blank lines above a metadata line. After a local edit, every
 * such block whose line survived untouched and now sits against the text above
 * gets its blank line back (or its own line, when text was glued to its start)
 * in the same transaction. A block deleted along with the range is let go; the
 * caret stays where the edit left it. Backspace at the start of such a block
 * never gets here (the keymap below moves the caret instead), and an IME
 * composition is repaired once it ends (`repairAfterCompose`).
 */
const keepBlankAboveBlocks = EditorState.transactionFilter.of((tr) => {
  if (!tr.docChanged || !isLive(tr.startState) || !isLocalEdit(tr)) return tr;
  if (!(tr.isUserEvent('input') || tr.isUserEvent('delete')) || tr.isUserEvent('undo') || tr.isUserEvent('redo')) return tr;
  if (tr.isUserEvent('input.type.compose')) return tr;
  const start = tr.startState;
  const inserts = blankRepairs(start.doc, tr.newDoc, tr.changes, (oldFrom) => insideCode(start, oldFrom));
  if (inserts.size === 0) return tr;
  return [tr, { changes: [...inserts].map(([from, insert]) => ({ from, insert })), sequential: true }];
});

/** Lines that start a block of their own: a table's trailing text is only glued to the table if it is none of these. */
const BLOCK_START = /^[ \t]*(?:#{1,6}(?:[ \t]|$)|```|~~~|[-*+][ \t]|\d+[.)][ \t]|\||<|>|(?:[-*_][ \t]*){3,}$|\[\/\/\]: #)/;
/** A line of dashes or equals under a paragraph makes it a setext heading (and `---` alone is a rule only under a blank line). */
const SETEXT_UNDERLINE = /^ {0,3}(?:-+|=+)[ \t]*$/;

function inTable(state: EditorState, pos: number): boolean {
  for (let node: SyntaxNode | null = syntaxTree(state).resolveInner(pos, 1); node; node = node.parent) {
    if (node.name === 'Table') return true;
  }
  return false;
}

/** Whether line `n` (a plain paragraph line) sits right under a table's last row. A table row has no blank line to end it: GFM then reads the line as one more row. */
function glueRow(doc: Text, n: number): boolean {
  if (n < 2) return false;
  const text = doc.line(n).text;
  if (text.trim() === '' || BLOCK_START.test(text)) return false;
  return doc.line(n - 1).text.trimStart().startsWith('|');
}

/** A plain paragraph line: not blank, not the start of another block, not an underline. */
function isPlainText(text: string): boolean {
  return text.trim() !== '' && !BLOCK_START.test(text) && !SETEXT_UNDERLINE.test(text);
}

/**
 * Whether line `n` is a blank line that keeps two blocks apart: a table and
 * the text under it (the text would become one more row), or text and a
 * `---` / `===` line under it (the text would become a setext heading).
 */
function isBlockGap(state: EditorState, n: number): boolean {
  const { doc } = state;
  if (n < 2 || n >= doc.lines || doc.line(n).text.trim() !== '') return false;
  const above = doc.line(n - 1);
  const below = doc.line(n + 1).text;
  if (SETEXT_UNDERLINE.test(below) && isPlainText(above.text) && !insideCode(state, above.from)) return true;
  if (!above.text.trimStart().startsWith('|') || !isPlainText(below) && !/^[ \t]*#{1,6}(?:[ \t]|$)/.test(below)) return false;
  return inTable(state, above.from);
}

/**
 * Backspace at the start of the block under a gap that keeps blocks apart, or
 * on the gap itself, would glue the text to the table's last row (GFM then
 * reads it as one more row and the table stops being a table), or put text
 * right above a `---` (a setext heading). Nothing is deleted: the caret steps
 * back onto the blank line, and Backspace there does nothing. Under a table,
 * a heading's own Backspace (which strips the `## ` once no blank is left)
 * would do the same, so it does nothing there either.
 */
function backspaceUnderTable(view: EditorView): boolean {
  const { state } = view;
  const sel = state.selection.main;
  if (!sel.empty || !isLive(state)) return false;
  const line = state.doc.lineAt(sel.head);
  if (isBlockGap(state, line.number)) return true;
  const heading = /^#{1,6}[ \t]+/.exec(line.text);
  const atStart = sel.head === line.from || (heading !== null && sel.head === line.from + heading[0].length);
  if (atStart && line.number >= 3 && isBlockGap(state, line.number - 1)) {
    view.dispatch({ selection: EditorSelection.cursor(line.from - 1), userEvent: 'select' });
    return true;
  }
  if (heading && atStart && line.number >= 2) {
    const above = state.doc.line(line.number - 1);
    return above.text.trimStart().startsWith('|') && inTable(state, above.from);
  }
  return false;
}

/** Delete on the blank line, or at the end of the text above it, pulls the blocks together: it does nothing. */
function deleteUnderTable(view: EditorView): boolean {
  const { state } = view;
  const sel = state.selection.main;
  if (!sel.empty || !isLive(state)) return false;
  const line = state.doc.lineAt(sel.head);
  if (isBlockGap(state, line.number)) return true;
  return sel.head === line.to && isBlockGap(state, line.number + 1);
}

/** A table row followed by a paragraph line the edit just glued to it gets its blank line back (range edits that end on the separator). */
const keepBlankUnderTable = EditorState.transactionFilter.of((tr) => {
  if (!tr.docChanged || !isLive(tr.startState) || !isLocalEdit(tr)) return tr;
  if (!tr.isUserEvent('delete') || tr.isUserEvent('undo') || tr.isUserEvent('redo')) return tr;
  const doc = tr.newDoc;
  const inserts: number[] = [];
  tr.changes.iterChangedRanges((_fa, _ta, fromB, toB) => {
    for (const pos of new Set([fromB, toB])) {
      const line = doc.lineAt(pos);
      if (line.from !== pos || !glueRow(doc, line.number)) continue;
      const row = doc.line(line.number - 1);
      const old = tr.changes.invertedDesc.mapPos(row.from, -1);
      if (insideCode(tr.startState, old) || !inTable(tr.startState, old)) continue;
      inserts.push(line.from);
    }
  });
  if (inserts.length === 0) return tr;
  return [tr, { changes: [...new Set(inserts)].map((from) => ({ from, insert: '\n' })), sequential: true }];
});

const composeStartDoc = new WeakMap<EditorView, Text>();

/**
 * A composition is left alone while it runs (changing lines under it doubled
 * the text). When it ends, the whole change it made is checked the same way.
 */
const repairAfterCompose = EditorView.domEventHandlers({
  compositionstart(_event, view) {
    composeStartDoc.set(view, view.state.doc);
    return false;
  },
  compositionend(_event, view) {
    setTimeout(() => {
      const before = composeStartDoc.get(view);
      if (!before || view.composing || !view.dom.isConnected) return;
      composeStartDoc.delete(view);
      const { state } = view;
      if (!isLive(state)) return;
      const a = before.toString();
      const b = state.doc.toString();
      if (a === b) return;
      let from = 0;
      while (from < a.length && from < b.length && a[from] === b[from]) from++;
      let tail = 0;
      while (tail < a.length - from && tail < b.length - from && a[a.length - 1 - tail] === b[b.length - 1 - tail]) tail++;
      const changes = ChangeSet.of({ from, to: a.length - tail, insert: b.slice(from, b.length - tail) }, a.length);
      const inserts = blankRepairs(before, state.doc, changes, (_oldFrom, newFrom) => insideCode(state, newFrom));
      if (inserts.size === 0) return;
      view.dispatch({ changes: [...inserts].map(([pos, insert]) => ({ from: pos, insert })), userEvent: 'input' });
    }, 80);
    return false;
  },
});

function build(state: EditorState): DecorationSet {
  const builder = new RangeSetBuilder<Decoration>();
  if (!isLive(state)) return builder.finish();
  const { doc, selection } = state;
  const caretLines = new Set(selection.ranges.map((r) => doc.lineAt(r.head).number));
  for (let n = 2; n < doc.lines; n++) {
    if (!caretLines.has(n) && isListGap(doc, n)) builder.add(doc.line(n - 1).to, doc.line(n).to, gap);
  }
  return builder.finish();
}

const gapField = StateField.define<DecorationSet>({
  create: build,
  update(value, tr) {
    if (tr.docChanged || tr.selection || tr.reconfigured || isLive(tr.startState) !== isLive(tr.state)) return build(tr.state);
    return value;
  },
  provide: (field) => [EditorView.decorations.from(field), EditorView.atomicRanges.of((view) => view.state.field(field))],
});

/** Enter at the end of the lead-in: the hidden separator becomes the new line. */
function enterIntoGap(view: EditorView): boolean {
  const { state } = view;
  const sel = state.selection.main;
  if (!sel.empty || !isLive(state)) return false;
  const line = state.doc.lineAt(sel.head);
  if (sel.head !== line.to || line.number >= state.doc.lines || !isListGap(state.doc, line.number + 1)) return false;
  view.dispatch({ selection: EditorSelection.cursor(state.doc.line(line.number + 1).to), scrollIntoView: true, userEvent: 'select' });
  return true;
}

/**
 * Typing on the separator: the text becomes a line of its own and a fresh
 * separator goes under it, or the list below would melt into it again.
 */
const typeOnGap = EditorView.inputHandler.of((view, from, to, text) => {
  if (from !== to || text === '' || text.includes('\n') || !isLive(view.state)) return false;
  const line = view.state.doc.lineAt(from);
  if (!isNeededBlank(view.state.doc, line.number)) return false;
  if (isCalloutGap(view.state.doc, line.number)) {
    // Right under a quote the text would be a lazy line of it: it gets a blank line on both sides.
    view.dispatch({ changes: { from, to, insert: `\n${text}\n` }, selection: EditorSelection.cursor(from + 1 + text.length), userEvent: 'input.type' });
    return true;
  }
  const quote = QUOTE.exec(line.text)?.[0].trimEnd() ?? '';
  view.dispatch({
    changes: { from, to, insert: `${text}\n${quote}` },
    selection: EditorSelection.cursor(from + text.length),
    userEvent: 'input.type',
  });
  return true;
});

/**
 * Text that lands on a separator any other way — a format button with
 * nothing selected (`**`), a status tag, an emoji, a paste — gets the same
 * fresh separator under it: an italic pressed on the opened separator above
 * `0. zero` wrote `**` there and the list stopped being one.
 */
const insertOnGap = EditorState.transactionFilter.of((tr) => {
  // Local edits only: a collaborator's text arrives without a user event, and adding to it would fork the documents.
  if (!tr.docChanged || !isLive(tr.startState) || !isLocalEdit(tr)) return tr;
  const doc = tr.startState.doc;
  const after: { at: number; quote: string }[] = [];
  tr.changes.iterChanges((fromA, toA, _fromB, toB, inserted) => {
    if (fromA !== toA || inserted.length === 0) return;
    const text = inserted.toString();
    if (text.includes('\n')) return;
    const line = doc.lineAt(fromA);
    if (!isNeededBlank(doc, line.number) || isCalloutGap(doc, line.number)) return;
    after.push({ at: toB, quote: QUOTE.exec(line.text)?.[0].trimEnd() ?? '' });
  });
  if (after.length === 0) return tr;
  return [tr, { changes: after.map(({ at, quote }) => ({ from: at, insert: `\n${quote}` })), sequential: true }];
});

/**
 * An IME composition (dead keys, the emoji panel, a phone keyboard) on a
 * separator: the handler above sees the text only while it is still being
 * composed, and changing lines under a live composition doubled it. So the
 * room is made when the composition starts: the caret gets a fresh blank line
 * of its own, with the separator(s) kept around it, and the composed text
 * lands there like on any empty line.
 */
const composeOnGap = EditorView.domEventHandlers({
  compositionstart(_event, view) {
    const { state } = view;
    const sel = state.selection.main;
    if (!sel.empty || !isLive(state)) return false;
    const line = state.doc.lineAt(sel.head);
    if (!isNeededBlank(state.doc, line.number)) return false;
    const quote = QUOTE.exec(line.text)?.[0].trimEnd() ?? '';
    if (isCalloutGap(state.doc, line.number)) {
      view.dispatch({ changes: { from: line.from, insert: '\n' }, selection: EditorSelection.cursor(line.from + 1), userEvent: 'input' });
      view.dispatch({ changes: { from: line.from + 1, insert: '\n' }, selection: EditorSelection.cursor(line.from + 1), userEvent: 'input' });
    } else {
      view.dispatch({ changes: { from: line.to, insert: `\n${quote}` }, selection: EditorSelection.cursor(line.to), userEvent: 'input' });
    }
    return false;
  },
});

/** Backspace on the (opened) separator steps back to the lead-in instead of deleting the line the list needs. */
function backspaceOnGap(view: EditorView): boolean {
  const { state } = view;
  const sel = state.selection.main;
  if (!sel.empty || !isLive(state)) return false;
  const line = state.doc.lineAt(sel.head);
  if (!isNeededBlank(state.doc, line.number)) return backspaceAtBlockStart(view, line);
  view.dispatch({ selection: EditorSelection.cursor(state.doc.line(line.number - 1).to), userEvent: 'select' });
  return true;
}

/**
 * Backspace at the start of the block that needs the separator (the item
 * `0. zero`, a metadata line, a callout) would pull it up onto the text above.
 * Nothing is deleted: the caret steps back instead, to the end of the lead-in
 * before a list (its separator is folded away) and onto the blank line before
 * the others.
 */
function backspaceAtBlockStart(view: EditorView, line: { number: number; from: number; text: string }): boolean {
  const { doc } = view.state;
  if (line.number < 3) return false;
  const kind = blockKind(line.text);
  const head = view.state.selection.main.head;
  const prefix = kind === 'callout' ? 0 : (QUOTE.exec(line.text)?.[0].length ?? 0);
  if (!kind || (head !== line.from && head !== line.from + prefix)) return false;
  let target: number | null = null;
  if (kind === 'list' && isListGap(doc, line.number - 1)) target = doc.line(line.number - 2).to;
  else if (kind === 'meta' && isTableAttrGap(doc, line.number - 1)) target = doc.line(line.number - 1).to;
  else if (kind === 'callout' && isCalloutGap(doc, line.number - 1)) target = doc.line(line.number - 1).to;
  if (target === null) return false;
  view.dispatch({ selection: EditorSelection.cursor(target), userEvent: 'select' });
  return true;
}

/**
 * Delete at the end of the lead-in would remove the hidden separator and melt
 * the list into the paragraph; Delete on the separator itself would pull the
 * block under it up just the same. Both do nothing.
 */
function deleteBeforeGap(view: EditorView): boolean {
  const { state } = view;
  const sel = state.selection.main;
  if (!sel.empty || !isLive(state)) return false;
  const line = state.doc.lineAt(sel.head);
  if (isNeededBlank(state.doc, line.number)) return true;
  return sel.head === line.to && line.number < state.doc.lines && isNeededBlank(state.doc, line.number + 1);
}

/**
 * A click at the end of the lead-in resolves to the far edge of the folded
 * separator, which is ON the separator line and opened it. A pointer caret
 * there goes back to the end of the lead-in; only Enter opens the separator.
 * The same goes for the moving end of a pointer selection (a drag or a
 * shift-click that ends at the lead-in): its head on the separator opened it
 * too, and the list jumped down under the mouse mid-drag.
 */
const pointerOffGap = EditorState.transactionFilter.of((tr) => {
  if (!tr.selection || !tr.isUserEvent('select.pointer') || !isLive(tr.state)) return tr;
  const { doc } = tr.state;
  let moved = false;
  const ranges = tr.selection.ranges.map((range) => {
    const line = doc.lineAt(range.head);
    if (!isListGap(doc, line.number)) return range;
    moved = true;
    const head = doc.line(line.number - 1).to;
    return range.empty ? EditorSelection.cursor(head) : EditorSelection.range(range.anchor, head);
  });
  if (!moved) return tr;
  return [tr, { selection: EditorSelection.create(ranges, tr.selection.mainIndex), sequential: true }];
});

export const listGap: Extension = [
  pointerOffGap,
  gapField,
  typeOnGap,
  keepBlankAboveBlocks,
  keepBlankUnderTable,
  insertOnGap,
  composeOnGap,
  repairAfterCompose,
  // Above the heading guard's own Backspace (Prec.highest in link-guard.ts), which would strip `## ` under a table.
  Prec.highest(
    keymap.of([
      { key: 'Backspace', run: backspaceUnderTable },
      { key: 'Delete', run: deleteUnderTable },
    ]),
  ),
  Prec.high(
    keymap.of([
      { key: 'Enter', run: enterIntoGap },
      { key: 'Backspace', run: backspaceOnGap },
      { key: 'Delete', run: deleteBeforeGap },
    ]),
  ),
];
