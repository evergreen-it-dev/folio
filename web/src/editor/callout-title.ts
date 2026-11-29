/**
 * Editing a callout's title in place (every callout, and the `[!toggle]` block,
 * whose title is its summary).
 *
 * Live mode replaces `[!NOTE]` / `[!toggle]+` with a label widget; the title is
 * the plain text after it. Three things make that editable:
 *
 *  - a click on the label (not the icon, which opens the type menu, and not a
 *    toggle's chevron) puts the caret where the title goes: at its start, or at
 *    the end of the marker line when there is no title yet;
 *  - the first character typed right after the marker brings the separating
 *    space with it (`[!NOTE]X` would stop being a callout);
 *  - Backspace in the blank between the marker and the title does nothing,
 *    instead of gluing the title to the marker.
 *
 * The caret never rests in front of the label or in a body line's hidden `> `
 * (nor in a heading's hidden `## `, the page title's included): those
 * positions look exactly like the start of the text, but what was typed there
 * went before the marker (`x> body`, `> x[!NOTE]`, `x## Heading`, `# x# Title`)
 * and broke the block.
 * Arrow keys, Up/Down and clicks that land there are moved to the start of the
 * text; Left from the start of the text goes on to the line above.
 *
 * Plus one rule for every quoted line (callout, toggle, plain quote): Delete at
 * the end of a line joins the next line of the same quote WITHOUT its `> `.
 * The marker is hidden in live mode, so the plain join left a visible `>` in
 * the text (`Titled note> Body`).
 */
import { syntaxTree } from '@codemirror/language';
import { EditorSelection, EditorState, Prec, Transaction } from '@codemirror/state';
import { EditorView, keymap } from '@codemirror/view';
import { readCallout, type Callout } from './live-decorations';
import { liveModeFacet } from './live-preview';

/** The callout whose marker line contains `pos`, or null. */
export function calloutOnLine(state: EditorState, pos: number): Callout | null {
  const line = state.doc.lineAt(pos);
  for (let node: ReturnType<typeof syntaxTree>['topNode'] | null = syntaxTree(state).resolveInner(line.from, 1); node; node = node.parent) {
    if (node.name !== 'Blockquote') continue;
    const callout = readCallout(state.doc, node);
    if (callout && state.doc.lineAt(callout.from).number === line.number) return callout;
  }
  return null;
}

/** Where a caret goes to edit the title: the title's start, or the end of the line while there is none. */
export function titlePosition(state: EditorState, callout: Callout): number {
  return callout.titleFrom >= 0 ? callout.titleFrom : state.doc.lineAt(callout.from).to;
}

const clickLabel = EditorView.domEventHandlers({
  mousedown(event, view) {
    if (event.button !== 0 || event.detail !== 1 || event.shiftKey || event.altKey || event.metaKey || event.ctrlKey) return false;
    if (!view.state.facet(liveModeFacet) || !view.state.facet(EditorView.editable)) return false;
    const target = event.target as HTMLElement | null;
    const label = target?.closest?.<HTMLElement>('.cm-md-callout__label');
    if (!label || target?.closest?.('.cm-md-callout__icon, .cm-md-toggle__chevron')) return false;
    const callout = calloutOnLine(view.state, view.posAtDOM(label));
    if (!callout) return false;
    event.preventDefault();
    view.focus();
    view.dispatch({ selection: EditorSelection.cursor(titlePosition(view.state, callout)), userEvent: 'select.pointer' });
    return true;
  },
});

/** The first character after the marker takes its separating space along. */
const spaceAfterMarker = EditorView.inputHandler.of((view, from, to, text) => {
  if (from !== to || text === '' || /^\s/.test(text) || !view.state.facet(liveModeFacet)) return false;
  const callout = calloutOnLine(view.state, from);
  if (!callout || from !== callout.markerTo) return false;
  view.dispatch({
    changes: { from, insert: ` ${text}` },
    selection: EditorSelection.cursor(from + 1 + text.length),
    userEvent: 'input.type',
  });
  return true;
});

/**
 * An IME composition right after the marker: the handler above saw the text
 * mid-composition and the space it put in front doubled it (a composed syllable came out twice).
 * The space goes in as the composition starts instead.
 */
const spaceBeforeComposition = EditorView.domEventHandlers({
  compositionstart(_event, view) {
    const sel = view.state.selection.main;
    if (!sel.empty || !view.state.facet(liveModeFacet)) return false;
    const callout = calloutOnLine(view.state, sel.head);
    if (!callout || callout.titleFrom >= 0 || sel.head !== callout.markerTo) return false;
    view.dispatch({ changes: { from: sel.head, insert: ' ' }, selection: EditorSelection.cursor(sel.head + 1), userEvent: 'input' });
    return false;
  },
});

/**
 * The same space for text that arrives any other way — a format button
 * (`****` with nothing selected), a status tag, a paste, an emoji: inserted
 * right after an untitled marker it glued onto it (`[!NOTE]****`).
 */
const spaceForInsertAfterMarker = EditorState.transactionFilter.of((tr) => {
  // Local edits only: a collaborator's text arrives without a user event, and adding to it would fork the documents.
  if (!tr.docChanged || !tr.startState.facet(liveModeFacet) || tr.annotation(Transaction.userEvent) === undefined) return tr;
  const start = tr.startState;
  const spaces: number[] = [];
  tr.changes.iterChanges((fromA, toA, fromB, _toB, inserted) => {
    if (inserted.length === 0 || /^\s/.test(inserted.sliceString(0, 1))) return;
    const line = start.doc.lineAt(fromA);
    if (toA !== line.to || fromA !== toA) return;
    const callout = calloutOnLine(start, fromA);
    if (callout && callout.titleFrom < 0 && callout.markerTo === fromA) spaces.push(fromB);
  });
  if (spaces.length === 0) return tr;
  return [tr, { changes: spaces.map((at) => ({ from: at, insert: ' ' })), sequential: true }];
});

/** Backspace in the blank run between the marker and the title (or the end of an untitled line). */
function backspaceGuard(view: EditorView): boolean {
  const { state } = view;
  const sel = state.selection.main;
  if (!sel.empty || !state.facet(liveModeFacet)) return false;
  const callout = calloutOnLine(state, sel.head);
  if (!callout || sel.head <= callout.markerTo) return false;
  const line = state.doc.lineAt(callout.from);
  const limit = callout.titleFrom >= 0 ? callout.titleFrom : line.to;
  return sel.head <= limit && state.sliceDoc(callout.markerTo, sel.head).trim() === '';
}

const QUOTE_LEAD = /^[ \t]*(?:>[ \t]?)+/;
const BODY_LEAD = /^>[ \t]?/;

/** The top-level callout whose block contains `pos`, or null. */
function calloutAround(state: EditorState, pos: number): Callout | null {
  for (let node: ReturnType<typeof syntaxTree>['topNode'] | null = syntaxTree(state).resolveInner(state.doc.lineAt(pos).from, 1); node; node = node.parent) {
    if (node.name === 'Blockquote') return readCallout(state.doc, node);
  }
  return null;
}

/** Where the text of a heading line starts behind its hidden `## `, or null when the line is no ATX heading. */
function headingTextStart(state: EditorState, line: { from: number; to: number }, from: number): number | null {
  const node = syntaxTree(state).resolveInner(Math.min(line.to, from + 1), 1);
  for (let cur: typeof node | null = node; cur; cur = cur.parent) {
    if (!cur.name.startsWith('ATXHeading')) continue;
    const mark = cur.firstChild;
    if (!mark || mark.name !== 'HeaderMark' || mark.from !== from) return null;
    let end = mark.to;
    while (end < line.to && state.doc.sliceString(end, end + 1) === ' ') end++;
    return end;
  }
  return null;
}

/**
 * Where the editable text of the line holding `pos` starts when `pos` sits in
 * front of it, in a prefix live mode hides: a callout's `> ` and its label, a
 * heading's `## ` (also inside a callout). Null anywhere else.
 */
function textStartFor(state: EditorState, pos: number): number | null {
  const line = state.doc.lineAt(pos);
  let start = line.from;
  const callout = calloutAround(state, pos);
  if (callout) {
    if (state.doc.lineAt(callout.from).number === line.number) {
      const title = titlePosition(state, callout);
      return pos < title ? title : null;
    }
    start += BODY_LEAD.exec(line.text)?.[0].length ?? 0;
  }
  start = headingTextStart(state, line, start) ?? start;
  return pos < start ? start : null;
}

const caretOffHiddenPrefix = EditorState.transactionFilter.of((tr) => {
  if (!tr.selection || tr.docChanged || !tr.state.facet(liveModeFacet)) return tr;
  const { state } = tr;
  const pointer = tr.isUserEvent('select.pointer');
  const startHead = tr.startState.selection.main.head;
  let moved = false;
  const ranges = tr.selection.ranges.map((range) => {
    if (!range.empty) return range;
    const start = textStartFor(state, range.head);
    if (start === null) return range;
    moved = true;
    const line = state.doc.lineAt(range.head);
    // Left from the start of this line's text keeps going: to the end of the line above.
    const leftward = !pointer && startHead >= start && startHead <= line.to && startHead > range.head;
    return EditorSelection.cursor(leftward && line.number > 1 ? line.from - 1 : start);
  });
  if (!moved) return tr;
  return [tr, { selection: EditorSelection.create(ranges, tr.selection.mainIndex), sequential: true }];
});

function quoteDepth(lead: string): number {
  return (lead.match(/>/g) ?? []).length;
}

/** Delete at the end of a quoted line: the next line of the same quote comes up without its marker. */
function deleteJoinsQuotedLine(view: EditorView): boolean {
  const { state } = view;
  const sel = state.selection.main;
  if (!sel.empty || !state.facet(liveModeFacet)) return false;
  const line = state.doc.lineAt(sel.head);
  if (sel.head !== line.to || line.number >= state.doc.lines) return false;
  const lead = QUOTE_LEAD.exec(line.text)?.[0];
  if (!lead) return false;
  const next = state.doc.line(line.number + 1);
  const nextLead = QUOTE_LEAD.exec(next.text)?.[0];
  if (!nextLead || quoteDepth(nextLead) !== quoteDepth(lead)) return false;
  // An untitled marker line takes the joined text as its title, so it brings the separating space (`[!NOTE]X` is no callout).
  const callout = calloutOnLine(state, line.from);
  const insert = callout && callout.titleFrom < 0 && sel.head === callout.markerTo && next.to > next.from + nextLead.length ? ' ' : '';
  view.dispatch({
    changes: { from: line.to, to: next.from + nextLead.length, insert },
    selection: EditorSelection.cursor(line.to),
    userEvent: 'delete.forward',
    scrollIntoView: true,
  });
  return true;
}

/** Backspace at the start of a line right under an untitled marker joins it as the title, with the separating space. */
function backspaceUnderMarker(view: EditorView): boolean {
  const { state } = view;
  const sel = state.selection.main;
  if (!sel.empty || !state.facet(liveModeFacet)) return false;
  const line = state.doc.lineAt(sel.head);
  if (sel.head !== line.from || line.number === 1 || line.text.trim() === '') return false;
  const above = state.doc.line(line.number - 1);
  const callout = calloutOnLine(state, above.from);
  if (!callout || callout.titleFrom >= 0 || callout.markerTo !== above.to) return false;
  view.dispatch({ changes: { from: above.to, to: line.from, insert: ' ' }, selection: EditorSelection.cursor(above.to + 1), userEvent: 'delete.backward', scrollIntoView: true });
  return true;
}

export const calloutTitleEditing = [
  clickLabel,
  caretOffHiddenPrefix,
  spaceForInsertAfterMarker,
  spaceBeforeComposition,
  spaceAfterMarker,
  Prec.high(keymap.of([{ key: 'Backspace', run: backspaceGuard }, { key: 'Backspace', run: backspaceUnderMarker }, { key: 'Delete', run: deleteJoinsQuotedLine }])),
];
