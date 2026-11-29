/**
 * Clicks on a callout's header line (the label and the title after it), and
 * on a `[!toggle]` block's title:
 *
 *  - one click puts the caret there, as anywhere; on a toggle's title it also
 *    folds or unfolds the block (the chevron does the same);
 *  - a double click selects just the title (the label itself while there is
 *    no title) — and undoes the fold the first click of it made;
 *  - a triple click anywhere in a callout selects the whole block, from the
 *    start of its `> [!NOTE]` line to the end of its last line.
 *
 * Live mode only; Source mode keeps CodeMirror's defaults. Callouts are
 * recognised by `readCallout`, which covers top-level callouts only.
 *
 * Outside callouts a triple click selects the line's visible text: from after
 * its hidden `## ` / `- ` / `> ` to the end of the line, without the line
 * break. CodeMirror's own line selection took both, so typing over a
 * triple-clicked heading made a paragraph of it, and over a list item glued
 * the next item to the text (`New- item two`). The page title has its own
 * handler (protected-title.ts).
 */
import { syntaxTree } from '@codemirror/language';
import { EditorView, ViewPlugin } from '@codemirror/view';
import { readCallout, type Callout } from './live-decorations';
import { lineTextStart } from './visible-text';
import { liveModeFacet } from './live-preview';
import { foldToggleAt } from './toggle-registry';
import type { EditorState } from '@codemirror/state';

const TOGGLE_TYPE = 'toggle';

/** The callout containing `pos`, or null. */
function calloutAt(state: EditorState, pos: number): Callout | null {
  for (let node = syntaxTree(state).resolveInner(pos, 1); node; node = node.parent!) {
    if (node.name === 'Blockquote') {
      const callout = readCallout(state.doc, node);
      if (callout) return callout;
    }
    if (!node.parent) break;
  }
  return null;
}

/** The callout block containing `pos`, or null. */
export function calloutRangeAt(state: EditorState, pos: number): { from: number; to: number } | null {
  const callout = calloutAt(state, pos);
  return callout ? { from: callout.from, to: callout.to } : null;
}

/** What a double click on the header selects: the title, or the marker (drawn as the label) when there is none. */
export function calloutTitleRange(callout: Callout): { from: number; to: number } {
  return callout.titleFrom >= 0 ? { from: callout.titleFrom, to: callout.titleTo } : { from: callout.markerFrom, to: callout.markerTo };
}

function select(view: EditorView, from: number, to: number): void {
  view.dispatch({ selection: { anchor: from, head: to }, userEvent: 'select.pointer' });
  // What the pointer filters made of it (a caret off a hidden separator, out of a table), not the raw ask.
  const { anchor, head } = view.state.selection.main;
  const selection = { anchor, head };
  view.focus();
  // CodeMirror's DOM observer can read the stale browser selection back on release; re-assert ours.
  window.addEventListener(
    'mouseup',
    () => {
      requestAnimationFrame(() => {
        const now = view.state.selection.main;
        if (now.anchor !== selection.anchor || now.head !== selection.head) view.dispatch({ selection });
      });
    },
    { once: true, capture: true },
  );
}

export const tripleClickSelectsCallout = EditorView.domEventHandlers({
  mousedown(event, view) {
    if (event.button !== 0 || event.shiftKey || event.altKey || event.metaKey || event.ctrlKey) return false;
    if (!view.state.facet(liveModeFacet)) return false;
    const target = event.target as HTMLElement | null;
    if (target?.closest?.('.cm-md-table-widget, input, textarea, [contenteditable="true"]:not(.cm-content)')) return false;
    // The icon (type menu) and the chevron handle their own clicks.
    if (target?.closest?.('.cm-md-callout__icon, .cm-md-toggle__chevron')) return false;
    const label = target?.closest?.<HTMLElement>('.cm-md-callout__label');
    const pos = label ? view.posAtDOM(label) : view.posAtCoords({ x: event.clientX, y: event.clientY });
    if (pos === null) return false;
    const callout = calloutAt(view.state, pos);
    if (!callout) return false;
    const onHeader = view.state.doc.lineAt(pos).from === view.state.doc.lineAt(callout.from).from;
    const toggle = callout.rawType === TOGGLE_TYPE;

    if (event.detail >= 3) {
      event.preventDefault();
      select(view, callout.from, callout.to);
      return true;
    }
    if (!onHeader) return false;
    if (event.detail === 2) {
      event.preventDefault();
      if (toggle) foldToggleAt(view, callout.from); // the first click of the pair flipped it
      const range = calloutTitleRange(callout);
      select(view, range.from, range.to);
      return true;
    }
    // A single click: the caret goes where it was pressed (callout-title.ts moves it off a label);
    // on a toggle's title it also flips the fold.
    if (toggle && event.detail === 1 && view.state.facet(EditorView.editable)) foldToggleAt(view, callout.from);
    return false;
  },
});

/** Blocks whose lines are not prose: a triple click there keeps CodeMirror's own line selection. */
const NOT_PROSE = new Set(['FencedCode', 'CodeBlock', 'HTMLBlock', 'CommentBlock', 'Table']);

/** What a triple click on line `pos` selects in live mode, or null for CodeMirror's default. */
export function lineTextSelection(state: EditorState, pos: number): { anchor: number; head: number } | null {
  const line = state.doc.lineAt(pos);
  const start = line.from + lineTextStart(line.text);
  if (start >= line.to) return null;
  for (let node: ReturnType<typeof syntaxTree>['topNode'] | null = syntaxTree(state).resolveInner(start, 1); node; node = node.parent) {
    if (NOT_PROSE.has(node.name)) return null;
  }
  return { anchor: start, head: line.to };
}

export const tripleClickSelectsLineText = EditorView.domEventHandlers({
  mousedown(event, view) {
    if (event.detail < 3 || event.button !== 0 || event.shiftKey || event.altKey || event.metaKey || event.ctrlKey) return false;
    if (!view.state.facet(liveModeFacet)) return false;
    const target = event.target as HTMLElement | null;
    if (target?.closest?.('.cm-md-block, input, textarea, [contenteditable="true"]:not(.cm-content)')) return false;
    const pos = view.posAtCoords({ x: event.clientX, y: event.clientY });
    if (pos === null || view.state.doc.lineAt(pos).number === 1) return false;
    const selection = lineTextSelection(view.state, pos);
    if (!selection) return false;
    event.preventDefault();
    select(view, selection.anchor, selection.head);
    return true;
  },
});

/**
 * A double or triple click in the editor's margin (left or right of the text
 * column, outside the content) never reached CodeMirror's mouse handling: the
 * browser made the selection itself and CodeMirror only read it back, as a
 * plain selection, past every pointer rule (table-pointer.ts, list-gap.ts,
 * callout-title.ts). A triple click beside a lead-in took the hidden
 * separator, one beside a table its markdown. Those presses now select here,
 * as pointer selections: the word at the line's end for two clicks, the
 * line's text (or the callout, through the handlers above) for three.
 * A single press is left to the browser, so a drag from the margin still works.
 */
export const marginMultiClick = ViewPlugin.define((view) => {
  const onDown = (event: MouseEvent) => {
    if (event.target !== view.scrollDOM || event.detail < 2 || event.button !== 0) return;
    if (event.shiftKey || event.altKey || event.metaKey || event.ctrlKey || !view.state.facet(liveModeFacet)) return;
    const pos = view.posAtCoords({ x: event.clientX, y: event.clientY });
    if (pos === null) return;
    const { state } = view;
    const line = state.doc.lineAt(pos);
    let range: { from: number; to: number };
    if (event.detail >= 3) {
      const callout = calloutAt(state, pos);
      const text = callout ? null : lineTextSelection(state, pos);
      range = callout ? { from: callout.from, to: callout.to } : text ? { from: text.anchor, to: text.head } : { from: line.from, to: line.to };
    } else {
      const word = state.wordAt(pos);
      range = word ?? { from: pos, to: pos };
    }
    event.preventDefault();
    select(view, range.from, range.to);
  };
  view.scrollDOM.addEventListener('mousedown', onDown);
  return { destroy: () => view.scrollDOM.removeEventListener('mousedown', onDown) };
});
