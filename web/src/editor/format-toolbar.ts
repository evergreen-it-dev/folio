/**
 * The floating formatting toolbar (round 21) and the hotkeys behind it.
 *
 * One bar, two hosts: over a selection in the CodeMirror document it rides a
 * CodeMirror tooltip (positioned by CodeMirror, rendered into `<body>` like
 * every other popup here so the editor's scroll container cannot clip it), and
 * over a selection inside a table cell's `<textarea>` it is the same DOM,
 * mounted next to the field by hand. The edits themselves are pure — see
 * format.ts, which also explains why underline is `++text++` (it used to be an
 * `<ins>` tag pair that could cross a `**` pair) and highlight is `==text==`.
 */
import { looksLikeAddress, openLinkPopover } from './link-popover';
import { linkAround } from './link-span';
import { isCalloutMarkerLine } from './live-decorations';
import { caretInProse, isVerbatimLine, lineTextStart, visiblePieces } from './visible-text';
import { pageContextFacet } from './live-preview';
import { undoFacet } from './collab/undo';
import { ySyncAnnotation } from 'y-codemirror.next';
import type * as Y from 'yjs';
import { EditorSelection, EditorState, Prec, StateEffect, StateField, Transaction, type Extension } from '@codemirror/state';
import { EditorView, keymap, showTooltip, type Command, type KeyBinding, type Tooltip } from '@codemirror/view';
import { type PaletteSpelling } from '@shared/palette';
import {
  applyFormatEdit,
  nextEmptyPair,
  type EmptyPair,
  formatActiveIn,
  highlightColorAt,
  highlightColorEdit,
  clearFormatEdit,
  inlineFormatEdit,
  linkEdit,
  quoteEdit,
  type FormatEdit,
  type InlineFormat,
} from './format';
import { commentOnSelection, commentsBridge } from './comment-highlights';
import { languageChangedEffect } from './i18n-reload';
import { insertStatus } from './status-widget';
import { unescapeStatusLabel } from '@shared/status';
import { buildFormatBar, type HighlightPick } from './format-bar';

// The bar and the text-field host moved to `format-bar.ts`; everything is still importable from here.
export * from './format-bar';

/* ------------------------------------------------- CodeMirror integration -- */

/**
 * The lines the selection touches, plus the offset they start at. Whole lines
 * rather than a few characters of padding: format.ts finds the RUN the
 * selection sits in (`runsOf`), and a run's opening marker can be a whole
 * sentence away. Inline runs never cross a line, so this is still O(line).
 */
function sliceAround(state: EditorState, from: number, to: number) {
  const start = state.doc.lineAt(from).from;
  const end = state.doc.lineAt(to).to;
  return { start, text: state.doc.sliceString(start, end) };
}

function dispatchEdit(view: EditorView, offset: number, edit: FormatEdit): boolean {
  if (edit.changes.length === 0) {
    // A caret stepping out of a run is a selection move and nothing else.
    const main = view.state.selection.main;
    if (edit.selection.from + offset === main.from && edit.selection.to + offset === main.to) return false;
    view.dispatch({ selection: EditorSelection.single(edit.selection.from + offset, edit.selection.to + offset) });
    view.focus();
    return true;
  }
  // Nested too: Bold then Italic at a caret leaves `***|***`, taken out as one.
  const pending = view.state.field(emptyPairField, false) ?? null;
  const local = pending && { ...pending, from: pending.from - offset, to: pending.to - offset };
  const next = view.state.selection.main.empty ? nextEmptyPair(local, edit, view.state.sliceDoc(offset, view.state.doc.lineAt(offset).to)) : null;
  const empty = next && { ...next, from: next.from + offset, to: next.to + offset };
  // The first pair of a run starts an undo step of its own, so that taking the
  // pair out again can take that step with it (`reapUndo`).
  if (empty && !pending) armUndo(view.state);
  view.dispatch({
    changes: edit.changes.map((change) => ({
      from: change.from + offset,
      to: change.to + offset,
      insert: change.insert,
    })),
    selection: EditorSelection.single(edit.selection.from + offset, edit.selection.to + offset),
    effects: empty || pending ? pairInserted.of(empty) : [],
    scrollIntoView: true,
    userEvent: 'input.format',
  });
  view.focus();
  return true;
}

/* ------------------------------------------------ an empty pair left behind -- */

/**
 * A format button pressed with a caret and nothing selected writes an empty
 * pair (`****`) and puts the caret between, so the next keystrokes are
 * bold. If nothing is typed, the pair stays in the page and Reading prints it
 * as it is. The pair is remembered here, and taken out again the moment the
 * caret leaves it, the editor loses focus or Escape is pressed — as long as
 * it is still empty and its markers are still there. Typing into it keeps it.
 */
/** The pair now pending at the caret (`null`: none). */
/**
 * Undo is the Yjs UndoManager's, not CodeMirror's history: an abandoned pair
 * that was written and taken out again must leave no step behind, or Undo
 * would bring back a `****` nothing tracks. The stack as it was before the
 * pair, and the item below the first new one, are remembered; once the pair is
 * out again everything above that is dropped — the insertion and the removal,
 * which were each given an item of their own with `stopCapturing`.
 */
const undoTrails = new WeakMap<Y.UndoManager, { base: number; below: unknown }>();

function armUndo(state: EditorState): void {
  const manager = state.facet(undoFacet)?.undoManager;
  if (!manager) return;
  manager.stopCapturing();
  const stack = manager.undoStack;
  undoTrails.set(manager, { base: stack.length, below: stack[stack.length - 1] });
}

/** Before the removal is written: it must not merge into an earlier item. */
function splitUndo(state: EditorState): Y.UndoManager | null {
  const manager = state.facet(undoFacet)?.undoManager ?? null;
  manager?.stopCapturing();
  return manager;
}

/** After the removal is written: drop the steps the pair made, if the stack is exactly as it was above them. */
function reapUndo(manager: Y.UndoManager | null): void {
  if (!manager) return;
  const trail = undoTrails.get(manager);
  undoTrails.delete(manager);
  if (!trail) return;
  const stack = manager.undoStack;
  if (stack.length > trail.base && (trail.base === 0 || stack[trail.base - 1] === trail.below)) stack.splice(trail.base);
}

const pairInserted = StateEffect.define<EmptyPair | null>();

function pairIntact(state: EditorState, pair: EmptyPair): boolean {
  return (
    pair.to - pair.from >= pair.open.length + pair.close.length &&
    state.sliceDoc(pair.from, pair.from + pair.open.length) === pair.open &&
    state.sliceDoc(pair.to - pair.close.length, pair.to) === pair.close
  );
}

const emptyPairField = StateField.define<EmptyPair | null>({
  create: () => null,
  update(value, tr) {
    for (const effect of tr.effects) if (effect.is(pairInserted)) return effect.value;
    if (!value || !tr.docChanged) return value;
    const next = { ...value, from: tr.changes.mapPos(value.from, 1), to: tr.changes.mapPos(value.to, -1) };
    return pairIntact(tr.state, next) ? next : null;
  },
});

/** The change that takes the pair out, when it is still empty and `caret` is not between its markers. */
function pairCleanup(state: EditorState, pair: EmptyPair | null, caret: number | null): { from: number; to: number; insert: string } | null {
  if (!pair || !pairIntact(state, pair)) return null;
  if (pair.to - pair.from !== pair.open.length + pair.close.length) return null; // something was typed in it
  if (caret === pair.from + pair.open.length) return null;
  return { from: pair.from, to: pair.to, insert: '' };
}

function dropEmptyPair(view: EditorView): boolean {
  const change = pairCleanup(view.state, view.state.field(emptyPairField), null);
  if (!change) return false;
  const manager = splitUndo(view.state);
  view.dispatch({ changes: change, annotations: Transaction.addToHistory.of(false), userEvent: 'delete.format' });
  reapUndo(manager);
  return true;
}

const emptyPairCleanup: Extension = [
  emptyPairField,
  EditorState.transactionFilter.of((tr) => {
    if (!tr.selection && !tr.docChanged) return tr;
    if (tr.effects.some((effect) => effect.is(pairInserted))) return tr;
    // Only the author's own moves: a collaborator's change or an undo is never ours to act on.
    if (tr.annotation(ySyncAnnotation) || tr.isUserEvent('undo') || tr.isUserEvent('redo')) return tr;
    const pair = tr.startState.field(emptyPairField, false);
    if (!pair) return tr;
    const moved = { ...pair, from: tr.changes.mapPos(pair.from, 1), to: tr.changes.mapPos(pair.to, -1) };
    const sel = tr.newSelection.main;
    const change = pairCleanup(tr.state, moved, sel.empty ? sel.from : null);
    if (!change) return tr;
    // A pure selection move: the pair's undo steps go with it. (Not when the same transaction edits the text.)
    const manager = splitUndo(tr.startState);
    if (!tr.docChanged) queueMicrotask(() => reapUndo(manager));
    else if (manager) undoTrails.delete(manager);
    return [tr, { changes: change, sequential: true, annotations: Transaction.addToHistory.of(false) }];
  }),
  EditorView.domEventHandlers({
    blur: (_event, view) => {
      dropEmptyPair(view);
      return false;
    },
  }),
  Prec.high(keymap.of([{ key: 'Escape', run: dropEmptyPair }])),
];

/** Run a per-line format edit over every visible piece of the selection, as one change. */
function formatPieces(
  view: EditorView,
  edit: (text: string, from: number, to: number) => FormatEdit,
  active: (text: string, from: number, to: number) => boolean,
): boolean | null {
  const range = view.state.selection.main;
  if (range.empty) return null;
  const pieces = visiblePieces(view.state, range.from, range.to);
  if (pieces.length === 0) return true; // nothing visible to format: the key is ours, nothing happens
  if (pieces.length === 1 && pieces[0].from === range.from && pieces[0].to === range.to) return null;
  const sliced = pieces.map((piece) => {
    const line = view.state.doc.lineAt(piece.from);
    return { ...piece, start: line.from, text: line.text };
  });
  // All on already: take it off everywhere. Otherwise add it where it is missing.
  const allOn = sliced.every((p) => active(p.text, p.from - p.start, p.to - p.start));
  const changes: { from: number; to: number; insert: string }[] = [];
  for (const p of sliced) {
    if (!allOn && active(p.text, p.from - p.start, p.to - p.start)) continue;
    for (const c of edit(p.text, p.from - p.start, p.to - p.start).changes) changes.push({ from: c.from + p.start, to: c.to + p.start, insert: c.insert });
  }
  if (changes.length === 0) return true;
  const set = view.state.changes(changes);
  view.dispatch({
    changes: set,
    selection: EditorSelection.single(set.mapPos(pieces[0].from, 1), set.mapPos(pieces[pieces.length - 1].to, -1)),
    scrollIntoView: true,
    userEvent: 'input.format',
  });
  view.focus();
  return true;
}

/**
 * Inline code over text that carries other marks: inside backticks every
 * `**`, `==` and `:status[…]` is literal, and Reading printed them as such. The
 * marks come off first (clear-format), then the backticks go on.
 */
const STATUS_TAG = /:status\[((?:\\.|[^\]\\\n])*)\](?:\{[^}\n]*\})?/g;

function codeEdit(text: string, from: number, to: number): FormatEdit {
  if (from === to || formatActiveIn(text, from, to, 'code')) return inlineFormatEdit(text, from, to, 'code');
  const cleared = clearFormatEdit(text, from, to);
  let mid = applyFormatEdit(text, cleared);
  let { from: a, to: b } = cleared.changes.length ? cleared.selection : { from, to };
  // A status badge gives its label: `:status[Done]` is no badge between backticks.
  const plain = mid.slice(a, b).replace(STATUS_TAG, (_whole, label: string) => unescapeStatusLabel(label));
  mid = mid.slice(0, a) + plain + mid.slice(b);
  b = a + plain.length;
  if (mid === text) return inlineFormatEdit(text, from, to, 'code');
  const wrap = inlineFormatEdit(mid, a, b, 'code');
  return { changes: [{ from: 0, to: text.length, insert: applyFormatEdit(mid, wrap) }], selection: wrap.selection };
}

export function formatCommand(kind: InlineFormat): Command {
  const edit = (text: string, from: number, to: number) => (kind === 'code' ? codeEdit(text, from, to) : inlineFormatEdit(text, from, to, kind));
  return (view) => {
    const pieced = formatPieces(view, edit, (text, from, to) => formatActiveIn(text, from, to, kind));
    if (pieced !== null) return pieced;
    const range = view.state.selection.main;
    // A caret in raw HTML or in the hidden lead of a heading, item or quote has no text to format: no empty pair there.
    if (range.empty && !caretInProse(view.state, range.from)) return true;
    const { start, text } = sliceAround(view.state, range.from, range.to);
    return dispatchEdit(view, start, edit(text, range.from - start, range.to - start));
  };
}

const HEADING_LEAD = /^([ \t]*(?:>[ \t]?)*[ \t]*)#{1,6}[ \t]+/;
const QUOTE_LEAD = /^[ \t]*(?:>[ \t]?)+/;
const LIST_AFTER_QUOTE = /^[ \t]*(?:[-*+]|\d{1,9}[.)])[ \t]/;

/**
 * What turns a heading or a quote line into a plain paragraph line: the
 * heading's `## ` or the quote's `> `. Lists and callouts stay what they are.
 */
function blockResetChange(state: EditorState, lineNumber: number): { from: number; to: number; insert: string } | null {
  const line = state.doc.line(lineNumber);
  const heading = HEADING_LEAD.exec(line.text);
  if (heading) return { from: line.from + heading[1].length, to: line.from + heading[0].length, insert: '' };
  const quote = QUOTE_LEAD.exec(line.text);
  if (!quote || LIST_AFTER_QUOTE.test(line.text.slice(quote[0].length))) return null;
  // Every line of a callout starts with `>`: the marker line above makes it a callout, not a quote.
  for (let n = lineNumber; n >= 1; n--) {
    const text = state.doc.line(n).text;
    if (!QUOTE_LEAD.test(text)) break;
    if (isCalloutMarkerLine(text)) return null;
  }
  return { from: line.from, to: line.from + quote[0].length, insert: '' };
}

/**
 * Clear formatting: every inline mark (bold, italic, underline, strike, code,
 * highlight, link) comes off the selection, or the word at the caret. A line
 * whose whole visible text is selected also goes back to a plain paragraph
 * (heading, quote), as in Word; a partial selection touches inline marks only.
 * One transaction, so Undo restores it in one step.
 */
export const clearFormatCommand: Command = (view) => {
  if (view.state.readOnly) return false;
  const range = view.state.selection.main;
  if (!range.empty) {
    // Each line's visible text on its own, a table's or a fence's markdown left alone.
    const pieces = visiblePieces(view.state, range.from, range.to);
    if (pieces.length === 0) return true;
    const changes: { from: number; to: number; insert: string }[] = [];
    for (const piece of pieces) {
      const line = view.state.doc.lineAt(piece.from);
      for (const c of clearFormatEdit(line.text, piece.from - line.from, piece.to - line.from).changes) {
        changes.push({ from: c.from + line.from, to: c.to + line.from, insert: c.insert });
      }
      const whole = piece.from === line.from + lineTextStart(line.text) && piece.to >= line.from + line.text.trimEnd().length;
      const reset = whole ? blockResetChange(view.state, line.number) : null;
      if (reset) changes.push(reset);
    }
    if (changes.length === 0) return true;
    const set = view.state.changes(changes);
    view.dispatch({
      changes: set,
      selection: EditorSelection.single(set.mapPos(pieces[0].from, 1), set.mapPos(pieces[pieces.length - 1].to, -1)),
      scrollIntoView: true,
      userEvent: 'input.format',
    });
    view.focus();
    return true;
  }
  const { start, text } = sliceAround(view.state, range.from, range.to);
  const edit = clearFormatEdit(text, range.from - start, range.to - start);
  if (edit.changes.length === 0) return true; // the key is ours either way: never fall through to a browser default
  return dispatchEdit(view, start, edit);
};

/** The old behaviour, kept for the cases the popover cannot serve (a selection over several lines). */
function placeholderLink(view: EditorView): boolean {
  const range = view.state.selection.main;
  const { start, text } = sliceAround(view.state, range.from, range.to);
  return dispatchEdit(view, start, linkEdit(text, range.from - start, range.to - start));
}

/**
 * "Make this a link": opens the link popover at the selection (link-popover.ts)
 * — an address or a page to pick — and writes `[selection](target)` only when
 * one is chosen. Esc leaves the document exactly as it was. A selection over
 * several lines cannot be one link and keeps the placeholder behaviour.
 */
export const linkCommand: Command = (view) => {
  if (view.state.readOnly) return false;
  // A whole line (a triple click) holds its hidden `## ` / `- ` / `> [!NOTE] `:
  // the link goes on the visible text, `[## Heading](url)` is no heading.
  const picked = view.state.selection.main;
  const doc0 = view.state.doc;
  if (!picked.empty) {
    const pieces = visiblePieces(view.state, picked.from, picked.to);
    if (pieces.length === 0) return true;
    // Lines that are blocks of their own (heading, items, a callout's title and
    // body) cannot share one link: it goes on the first.
    const own = pieces.length > 1 && pieces.some((p) => doc0.lineAt(p.from).from !== p.from);
    const target = own ? pieces[0] : { from: pieces[0].from, to: pieces[pieces.length - 1].to };
    if (target.from !== picked.from || target.to !== picked.to) {
      view.dispatch({ selection: EditorSelection.single(target.from, target.to) });
    }
  }
  const range = view.state.selection.main;
  const doc = view.state.doc;
  if (range.to > doc.lineAt(range.from).to) return placeholderLink(view);

  // Over (or inside) an existing link the popover retargets that link; across
  // the edge of one, any new link would nest or break, so nothing happens.
  const line = doc.lineAt(range.from);
  const lineFrom = line.from;
  const around = linkAround(line.text, range.from - lineFrom, range.to - lineFrom);
  if (around?.kind === 'partial') return false;
  const existing = around?.kind === 'inside' ? around.span : null;

  const raw = doc.sliceString(range.from, range.to);
  if (!existing && range.from !== range.to && !/\S/.test(raw)) return placeholderLink(view);
  const lead = range.empty ? 0 : /^\s*/.exec(raw)![0].length;
  const trail = range.empty ? 0 : /\s*$/.exec(raw)![0].length;
  const from = existing ? lineFrom + existing.from : range.from + lead;
  const to = existing ? lineFrom + existing.to : range.to - trail;
  const selected = doc.sliceString(from, to);

  let x = 0;
  let y = 0;
  try {
    const coords = view.coordsAtPos(from);
    if (coords) {
      x = coords.left;
      y = coords.bottom + 4;
    }
  } catch {
    // no layout (tests, hidden editor): the editor's own corner will do
  }
  if (!x && !y) {
    const rect = view.dom.getBoundingClientRect();
    x = rect.left;
    y = rect.top + 24;
  }

  const context = view.state.facet(pageContextFacet);
  const asAddress = !existing && selected !== '' && looksLikeAddress(selected);
  openLinkPopover({
    x,
    y,
    space: context.space,
    pagePath: context.pagePath,
    label: existing ? existing.label : asAddress ? '' : selected,
    initial: existing ? existing.target : asAddress ? selected : undefined,
    onApply: (markdown) => {
      let at = from;
      if (doc !== view.state.doc && selected !== '' && view.state.sliceDoc(from, to) !== selected) {
        // The text moved (or went) while the popover was open: find it again.
        at = view.state.doc.toString().indexOf(selected);
        if (at < 0) return;
      }
      at = Math.min(at, view.state.doc.length);
      view.dispatch({
        changes: { from: at, to: Math.min(at + selected.length, view.state.doc.length), insert: markdown },
        selection: EditorSelection.cursor(at + markdown.length),
        scrollIntoView: true,
        userEvent: 'input.format',
      });
    },
    onClose: () => view.focus(),
  });
  return true;
};

export const quoteCommand: Command = (view) => {
  const range = view.state.selection.main;
  // Whole lines: `quoteEdit` counts line starts from position 0 of what it gets.
  const first = view.state.doc.lineAt(range.from);
  const last = view.state.doc.lineAt(range.to);
  // Quoting or unquoting a callout's marker line would leave `[!NOTE]` as text: a callout stays as it is.
  for (let n = first.number; n <= last.number; n++) if (isCalloutMarkerLine(view.state.doc.line(n).text)) return true;
  const text = view.state.doc.sliceString(first.from, last.to);
  const edit = quoteEdit(text, range.from - first.from, range.to - first.from);
  // A table row, a fence or the folio-table line quoted on its own cut its
  // block in two (`> | 1 | 2 |` under a bare header): those lines are skipped.
  const verbatim = (offset: number) => {
    const line = view.state.doc.lineAt(first.from + offset);
    if (isVerbatimLine(view.state, line.number)) return true;
    // The blank line before such a block stays a real one: the quote ends there.
    return line.text.trim() === '' && line.number < view.state.doc.lines && isVerbatimLine(view.state, line.number + 1);
  };
  if (!edit.changes.some((c) => verbatim(c.from))) return dispatchEdit(view, first.from, edit);
  const changes = edit.changes.filter((c) => !verbatim(c.from)).map((c) => ({ from: c.from + first.from, to: c.to + first.from, insert: c.insert }));
  if (changes.length === 0) return true;
  const set = view.state.changes(changes);
  view.dispatch({ changes: set, selection: EditorSelection.single(set.mapPos(range.from, 1), set.mapPos(range.to, 1)), userEvent: 'input.format' });
  view.focus();
  return true;
};

/**
 * Whether the caret (or selection) already sits inside this format — the
 * pressed state of a button. Exported because the pinned toolbar (round 25)
 * shows the same buttons permanently and has to answer the same question.
 */
export function isFormatActive(state: EditorState, kind: InlineFormat): boolean {
  const range = state.selection.main;
  const { start, text } = sliceAround(state, range.from, range.to);
  return formatActiveIn(text, range.from - start, range.to - start, kind);
}

/** The highlight colour under the selection — see `FormatBarOptions.highlightColor`. */
export function highlightColorOf(state: EditorState): PaletteSpelling | null | undefined {
  const range = state.selection.main;
  const { start, text } = sliceAround(state, range.from, range.to);
  return highlightColorAt(text, range.from - start, range.to - start);
}

/** Paint the selection with a palette colour, or take the highlight off (`none`). */
export function highlightColorCommand(pick: HighlightPick): Command {
  return (view) => {
    const color = pick === 'yellow' || pick === 'none' ? null : pick;
    const pieced =
      pick === 'none'
        ? formatPieces(
            view,
            (text, from, to) =>
              formatActiveIn(text, from, to, 'highlight') ? inlineFormatEdit(text, from, to, 'highlight') : { changes: [], selection: { from, to } },
            () => true,
          )
        : formatPieces(view, (text, from, to) => highlightColorEdit(text, from, to, color), (text, from, to) => highlightColorAt(text, from, to) === color);
    if (pieced !== null) return pieced;
    const range = view.state.selection.main;
    if (range.empty && !caretInProse(view.state, range.from)) return true;
    const { start, text } = sliceAround(view.state, range.from, range.to);
    const from = range.from - start;
    const to = range.to - start;
    if (pick === 'none') {
      if (!formatActiveIn(text, from, to, 'highlight')) return false;
      return dispatchEdit(view, start, inlineFormatEdit(text, from, to, 'highlight'));
    }
    return dispatchEdit(view, start, highlightColorEdit(text, from, to, pick === 'yellow' ? null : pick));
  };
}

/**
 * The link hotkey, and why it is not ⌘K.
 *
 * ⌘K belongs to the app's quick switcher and taking it here would break the
 * one shortcut every reader already knows. ⌘⌥K was the other candidate and is
 * unbound everywhere, but CodeMirror can only resolve an Alt combination
 * through the *physical* key, and on Windows it refuses to do that for
 * Ctrl+Alt at all (AltGr) — which would leave the binding dead for anyone
 * typing on a Cyrillic layout there, i.e. most of this app's authors.
 * `Mod-Shift-k` resolves everywhere. It costs `deleteLine`, which
 * `defaultKeymap` binds to Shift-Mod-k and which this (Prec.high) keymap now
 * shadows — a deliberate trade: a prose editor needs "make this a link" more
 * than it needs a second way to delete a line.
 */
export const LINK_KEY = 'Mod-Shift-k';

export const FORMAT_KEYMAP: readonly KeyBinding[] = [
  { key: 'Mod-b', run: formatCommand('bold'), preventDefault: true },
  { key: 'Mod-i', run: formatCommand('italic'), preventDefault: true },
  { key: 'Mod-u', run: formatCommand('underline'), preventDefault: true },
  { key: 'Mod-Shift-x', run: formatCommand('strike'), preventDefault: true },
  { key: 'Mod-e', run: formatCommand('code'), preventDefault: true },
  { key: LINK_KEY, run: linkCommand, preventDefault: true },
  { key: 'Mod-\\', run: clearFormatCommand, preventDefault: true },
];

/**
 * The bar over a selection in the document. It was taken out once in favour
 * of the pinned top toolbar alone («covering the document»); the owner asked
 * for it back on 24.09.2026 ("I selected — and the mini editor did not appear"): a
 * selection is where the formatting decision is being made, and the strip at
 * the top is a long way from it on a tall page. It rides a CodeMirror tooltip
 * above the selection (rendered into <body> like every other popup here, so
 * the scroller cannot clip it) and disappears the moment the selection
 * collapses. Table cells keep their own copy (`attachFieldFormatting`): they
 * are outside CodeMirror's selection model.
 */
function tooltipsFor(state: EditorState): readonly Tooltip[] {
  const range = state.selection.main;
  if (range.empty || state.selection.ranges.length > 1) return [];
  if (state.readOnly) return [];
  const canComment = state.facet(commentsBridge)?.canComment === true;
  return [
    {
      pos: range.from,
      end: range.to,
      above: true,
      arrow: false,
      create: (view) => ({
        dom: buildFormatBar({
          quote: true,
          isActive: (kind) => isFormatActive(view.state, kind),
          onFormat: (kind) => formatCommand(kind)(view),
          onClear: () => clearFormatCommand(view),
          onQuote: () => quoteCommand(view),
          onLink: () => linkCommand(view),
          onStatus: () => void insertStatus(view),
          onComment: canComment ? () => void commentOnSelection(view) : undefined,
          onHighlightColor: (pick) => highlightColorCommand(pick)(view),
          highlightColor: () => highlightColorOf(view.state),
        }),
      }),
    },
  ];
}

const formatTooltip = StateField.define<readonly Tooltip[]>({
  create: tooltipsFor,
  update(value, tr) {
    if (
      !tr.docChanged &&
      !tr.selection &&
      !tr.reconfigured &&
      !tr.effects.some((effect) => effect.is(languageChangedEffect))
    ) {
      return value;
    }
    // A match picked by find/replace is a selection too, but the bar would sit on top of the find panel.
    if (tr.isUserEvent('select.search')) return [];
    return tooltipsFor(tr.state);
  },
  provide: (field) => showTooltip.computeN([field], (state) => state.field(field)),
});

/** The selection bar plus the hotkeys behind it; the pinned toolbar shows the same buttons permanently. */
export const formatting: Extension = [formatTooltip, emptyPairCleanup, Prec.high(keymap.of([...FORMAT_KEYMAP]))];
