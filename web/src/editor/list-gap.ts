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
import { EditorSelection, EditorState, Prec, RangeSetBuilder, StateField, Transaction, type Extension, type Text } from '@codemirror/state';
import { Decoration, type DecorationSet, EditorView, keymap } from '@codemirror/view';
import { isTableAttrLine } from '../markdown/tableSyntax';
import { liveModeFacet } from './live-preview';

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

function build(state: EditorState): DecorationSet {
  const builder = new RangeSetBuilder<Decoration>();
  if (!state.facet(liveModeFacet)) return builder.finish();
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
    if (tr.docChanged || tr.selection || tr.reconfigured || tr.startState.facet(liveModeFacet) !== tr.state.facet(liveModeFacet)) return build(tr.state);
    return value;
  },
  provide: (field) => [EditorView.decorations.from(field), EditorView.atomicRanges.of((view) => view.state.field(field))],
});

/** Enter at the end of the lead-in: the hidden separator becomes the new line. */
function enterIntoGap(view: EditorView): boolean {
  const { state } = view;
  const sel = state.selection.main;
  if (!sel.empty || !state.facet(liveModeFacet)) return false;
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
  if (from !== to || text === '' || text.includes('\n') || !view.state.facet(liveModeFacet)) return false;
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
  if (!tr.docChanged || !tr.startState.facet(liveModeFacet) || tr.annotation(Transaction.userEvent) === undefined) return tr;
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
    if (!sel.empty || !state.facet(liveModeFacet)) return false;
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
  if (!sel.empty || !state.facet(liveModeFacet)) return false;
  const line = state.doc.lineAt(sel.head);
  if (!isNeededBlank(state.doc, line.number)) return false;
  view.dispatch({ selection: EditorSelection.cursor(state.doc.line(line.number - 1).to), userEvent: 'select' });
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
  if (!sel.empty || !state.facet(liveModeFacet)) return false;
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
  if (!tr.selection || !tr.isUserEvent('select.pointer') || !tr.state.facet(liveModeFacet)) return tr;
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
  insertOnGap,
  composeOnGap,
  Prec.high(
    keymap.of([
      { key: 'Enter', run: enterIntoGap },
      { key: 'Backspace', run: backspaceOnGap },
      { key: 'Delete', run: deleteBeforeGap },
    ]),
  ),
];
