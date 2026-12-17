import { EditorState, type Extension, type Transaction } from '@codemirror/state';
import { EditorView } from '@codemirror/view';

const LEADING_H1 = /^#\s+\S/;
/** A heading marker with its text erased: `#`, `# ` (not `## Sub`). */
const EMPTY_H1 = /^#[ \t]*$/;

/** Text to insert to give a page its H1 back: never a deletion, see pageTitleRepair. */
export interface TitleRepair {
  from: number;
  insert: string;
}

/**
 * What gives the document its structural H1 back, as ONE insertion that
 * touches nothing already there. The H1 counts when it is the first NON-BLANK
 * line — the server's own title rule (storage.ts findH1LineIndex): front
 * matter often leaves a blank line above the heading, and putting another
 * `# Title` on top of such a page duplicated it (Docusaurus pages,
 * docs-as-code test 14.10.2026).
 *
 * - No H1 at all: `# <title>` and a blank line go in front of the page.
 * - An empty heading (`#`, `# `): the title text goes after the marker, but
 *   only with `fillEmpty`. An empty heading in an open page means somebody is
 *   typing a new title; the caller fills it only when the page is opened.
 *
 * Only inserting matters for collaboration and undo. The repair used to delete
 * the whole text and insert the repaired copy: typing that met it from another
 * tab merged into the deleted copy (`New# old-title`, the H1 lost), and Undo of
 * the person's own edit had nothing left to undo into (`Old title# Old title`).
 * An insertion leaves every existing character, and every position anchored to
 * one, where it was.
 */
export function pageTitleRepair(markdown: string, title: string, { fillEmpty = true }: { fillEmpty?: boolean } = {}): TitleRepair | null {
  const safe = title.trim() || 'Untitled';
  const lead = /^(?:[ \t]*\n)*/.exec(markdown)![0].length;
  const firstEnd = markdown.indexOf('\n', lead);
  const first = firstEnd === -1 ? markdown.slice(lead) : markdown.slice(lead, firstEnd);
  if (LEADING_H1.test(first)) return null;
  if (EMPTY_H1.test(first)) {
    if (!fillEmpty) return null;
    return { from: lead + first.length, insert: first === '#' ? ` ${safe}` : safe };
  }
  return { from: 0, insert: `# ${safe}\n\n` };
}

/** The document with pageTitleRepair applied (filling an empty heading too). */
export function ensureProtectedPageTitle(markdown: string, title: string): string {
  const repair = pageTitleRepair(markdown, title);
  return repair ? markdown.slice(0, repair.from) + repair.insert + markdown.slice(repair.from) : markdown;
}

/**
 * Whether the guard below looks after this document: only while its H1 stands
 * on line 1 (or its bare `# ` while it is being retyped). A page shaped
 * otherwise — a blank line above its heading, or no heading at all — is edited
 * freely; the guard would refuse almost every edit there.
 */
function guardsTitle(tr: Transaction): boolean {
  const first = tr.startState.doc.line(1).text;
  return LEADING_H1.test(first) || EMPTY_H1.test(first);
}

function userChangedDocument(tr: Transaction): boolean {
  return tr.docChanged && (
    tr.isUserEvent('input') ||
    tr.isUserEvent('delete') ||
    tr.isUserEvent('move') ||
    tr.isUserEvent('undo') ||
    tr.isUserEvent('redo')
  );
}

/** A single change that replaces the WHOLE old document (Ctrl+A → Delete / a paste over everything). */
function replacesWholeDocument(tr: Transaction): boolean {
  let whole = false;
  let count = 0;
  tr.changes.iterChanges((fromA, toA) => {
    count += 1;
    if (fromA === 0 && toA === tr.startState.doc.length) whole = true;
  });
  return whole && count === 1;
}

/** A page whose whole content is its own title: `# Title`, `# ` or an empty document. */
function isTitleOnlyDocument(doc: { lines: number; line(n: number): { text: string } }): boolean {
  const first = doc.line(1).text;
  if (!LEADING_H1.test(first) && !EMPTY_H1.test(first)) return false;
  for (let n = 2; n <= doc.lines; n++) if (doc.line(n).text.trim() !== '') return false;
  return true;
}

/** All changes lie inside the OLD first line (an edit/erase of the heading itself). */
function confinedToFirstLine(tr: Transaction): boolean {
  const firstTo = tr.startState.doc.line(1).to;
  let confined = true;
  let count = 0;
  tr.changes.iterChanges((fromA, toA, _fromB, _toB, inserted) => {
    count += 1;
    if (toA > firstTo || inserted.toString().includes('\n')) confined = false;
  });
  return confined && count > 0;
}

/**
 * The H1 of a page can be renamed, but cannot be erased or glued to the first
 * paragraph. This is a local UX guard; the repair below separately heals old documents.
 *
 * The exception (06.09.2026, "deleting everything is impossible"): a
 * replacement of the whole document — Ctrl+A → Delete or a paste over a
 * selection of everything — is NOT rejected but repaired: the heading goes
 * back to its place, the rest of the change is applied. Otherwise the user
 * can neither clear the page nor paste new text in place of the old.
 */
export function protectPageTitle(): Extension {
  const reject = EditorState.changeFilter.of((tr) => {
    if (!userChangedDocument(tr) || !guardsTitle(tr)) return true;
    const first = tr.newDoc.line(1).text;
    // "# " without text — the user erased the heading to type a new one; that
    // is allowed (06.09.2026, "it is impossible to overwrite it completely"). A
    // line without `#` at all is either a replacement of the whole document or
    // an edit within the first line only; both cases are repaired by the
    // transactionFilter below.
    if (/^#\s*$/.test(first)) return true;
    if (!LEADING_H1.test(first)) return replacesWholeDocument(tr) || confinedToFirstLine(tr);

    const oldFirst = tr.startState.doc.line(1);
    let erasedBoundary = false;
    tr.changes.iterChanges((fromA, toA, _fromB, _toB, inserted) => {
      if (fromA <= oldFirst.to && toA > oldFirst.to && !inserted.toString().includes('\n')) {
        erasedBoundary = true;
      }
    });
    return !erasedBoundary;
  });

  const repair = EditorState.transactionFilter.of((tr) => {
    if (!userChangedDocument(tr) || !guardsTitle(tr)) return tr;
    const first = tr.newDoc.line(1).text;
    if (LEADING_H1.test(first) || /^#\s*$/.test(first)) return tr;
    if (!replacesWholeDocument(tr)) {
      // The user selected the whole title INCLUDING the hidden `# ` marker and
      // typed over it: keep what they typed, put the marker back.
      if (!confinedToFirstLine(tr)) return tr;
      const marker = /^#[ \t]*/.exec(tr.startState.doc.line(1).text)![0];
      // Typing in FRONT of the marker only shifts it right (`X# Title`), it does
      // not erase it. Put the same marker back at the start and drop the shifted
      // one; prepending a second marker instead left the first in the title
      // ("# X# Title", owner in Source view, 13.12.2026).
      const shiftedFrom = tr.changes.mapPos(0, 1);
      const shiftedTo = tr.changes.mapPos(marker.length, -1);
      if (shiftedFrom > 0 && tr.newDoc.sliceString(shiftedFrom, shiftedTo) === marker) {
        return [
          tr,
          { changes: { from: shiftedFrom, to: shiftedTo }, sequential: true },
          { changes: { from: 0, insert: marker }, sequential: true },
        ];
      }
      return [
        tr,
        // Only the blank after `#` was erased (Backspace on `# Title`, or a
        // keystroke typed over it): keep the `#` and give it its blank back. A
        // line that no longer starts with `#` at all had the marker typed over.
        {
          changes: first.startsWith('#') ? { from: 1, insert: ' ' } : { from: 0, insert: '# ' },
          sequential: true,
        },
      ];
    }
    const oldFirst = tr.startState.doc.line(1).text;
    // A new page whose only content is its title: Ctrl+A then typing is a title
    // edit, not a replacement of the whole page. Keep the marker and use what
    // was typed as the title (owner, 13.12.2026: the title "could not be
    // changed at all" on a fresh page, because Ctrl+A made the old title stay
    // and the new one became the first paragraph).
    if (!tr.newDoc.line(1).text.startsWith('#') && isTitleOnlyDocument(tr.startState.doc) && tr.newDoc.lines === 1 && tr.newDoc.line(1).text.trim() !== '') {
      return [tr, { changes: { from: 0, insert: '# ' }, sequential: true }];
    }
    const title = LEADING_H1.test(oldFirst) ? oldFirst : '# Untitled';
    const prefix = `${title}\n\n`;
    const body = tr.newDoc.toString();
    const caret = body.length === 0 ? prefix.length : prefix.length + body.length;
    return [tr, { changes: { from: 0, insert: prefix }, selection: { anchor: caret }, sequential: true }];
  });

  // Typing over a selection of the WHOLE page (Ctrl/Cmd+A, then a key) is applied here instead of by the browser.
  // Chrome removes such a selection across the line blocks itself and leaves an empty line behind, which CodeMirror
  // then reads back as the typed character plus a line break: Cmd+A and "Hello" on `# New page\n\nBody` gave
  // `# New page\n\nH\nello`, with the properties panel under the title or without it. Taken from the event, the
  // keystroke is a plain replacement of the whole document, which `repair` above turns into the intended result:
  // the title stays and the typed text becomes the body, or, on a page that is only its title, the new title.
  // A composition (IME, dead keys) cannot be cancelled: see composeOverAll below.
  const typeOverAll = EditorView.domEventHandlers({
    beforeinput(event, view) {
      if (event.inputType !== 'insertText' || event.isComposing || !event.data) return false;
      const { state } = view;
      const { main } = state.selection;
      if (state.selection.ranges.length !== 1 || main.from !== 0 || main.to !== state.doc.length || main.empty) return false;
      const first = state.doc.line(1).text;
      if (!LEADING_H1.test(first) && !EMPTY_H1.test(first)) return false;
      event.preventDefault();
      view.dispatch({
        changes: { from: 0, to: state.doc.length, insert: event.data },
        selection: { anchor: event.data.length },
        userEvent: 'input.type',
        scrollIntoView: true,
      });
      return true;
    },
  });
  // A composition cannot be cancelled, and the guard rewriting the text around one that has started confuses
  // CodeMirror's composition tracking: the first composed character came out twice. So the selection is moved first,
  // before CodeMirror's own compositionstart observer (an extension's observers run before the built-in ones):
  // - over the whole page: left whole, CodeMirror deletes it itself and the guard puts the title back under the
  //   composition (`# New page\n\nにほんに`). Narrowed, the composition replaces the title text on a page that is
  //   only its title, otherwise the body, like a typed key does. A body of several lines is still a selection across
  //   lines that CodeMirror clears as the composition starts, and Chrome still doubles the first character there
  //   (as it did before; the guard lets that deletion through untouched, and deleting the body here instead did not help);
  // - a caret in front of the marker (Source view): the marker is moved back in front of the text
  //   (`# ににほんTitle`, a dead key `# ¨äTitle`). The caret goes after the marker, where the text ends up anyway.
  const composeOverAll = EditorView.domEventObservers({
    compositionstart(_event, view) {
      const { state } = view;
      const { main } = state.selection;
      if (view.composing || state.selection.ranges.length !== 1) return;
      const title = state.doc.line(1);
      if (!LEADING_H1.test(title.text) && !EMPTY_H1.test(title.text)) return;
      const markerEnd = title.from + /^#[ \t]*/.exec(title.text)![0].length;
      if (main.empty) {
        if (main.head < markerEnd) view.dispatch({ selection: { anchor: markerEnd } });
        return;
      }
      if (main.from !== 0 || main.to !== state.doc.length) return;
      if (isTitleOnlyDocument(state.doc)) {
        view.dispatch({ selection: { anchor: markerEnd, head: title.to } });
        return;
      }
      const blank = state.doc.lines > 2 && state.doc.line(2).text.trim() === '';
      view.dispatch({ selection: { anchor: state.doc.line(blank ? 3 : 2).from, head: state.doc.length } });
    },
  });

  return [reject, repair, typeOverAll, composeOverAll];
}

/**
 * What a multi-click on the H1 selects: two clicks the word under the pointer,
 * three (or more) the whole TITLE TEXT — after the hidden `# ` marker and
 * before the line break. CodeMirror's own word/line selection on this line
 * ended up spanning the line break — the caret landed on the next line and the
 * title could not be retyped (06.09.2026, owner). That is why the title has a
 * handler at all; it used to select the whole text on a double-click as well,
 * which made two clicks act like a line select and left no word selection.
 * Null when the line is not the title.
 */
export function titleClickSelection(
  state: EditorState,
  pos: number,
  detail: number,
): { anchor: number; head: number } | null {
  const line = state.doc.lineAt(pos);
  if (line.number !== 1) return null;
  const marker = /^#\s*/.exec(line.text);
  if (!marker) return null;
  const start = line.from + marker[0].length;
  if (detail === 2) {
    const word = state.wordAt(Math.max(start, Math.min(pos, line.to)));
    if (word && word.from >= start && word.to <= line.to) return { anchor: word.from, head: word.to };
  }
  return { anchor: start, head: line.to };
}

export function selectTitleOnDoubleClick(): Extension {
  return EditorView.domEventHandlers({
    mousedown(event, view) {
      if (event.detail < 2 || event.button !== 0) return false;
      const pos = view.posAtCoords({ x: event.clientX, y: event.clientY });
      if (pos == null) return false;
      const selection = titleClickSelection(view.state, pos, event.detail);
      if (!selection) return false;
      event.preventDefault();
      view.dispatch({ selection });
      view.focus();
      // While the button is down CodeMirror leaves the DOM selection alone, and on release its DOM
      // observer reads the stale one back (a triple click then collapsed to the first click's caret).
      // Re-apply ours once the press is over.
      const reapply = () => {
        requestAnimationFrame(() => {
          const now = view.state.selection.main;
          if (now.anchor !== selection.anchor || now.head !== selection.head) view.dispatch({ selection });
        });
      };
      window.addEventListener('mouseup', reapply, { once: true, capture: true });
      return true;
    },
  });
}

/**
 * The selection a freshly created page opens with: the title's TEXT (after `# `, never in front of the marker, so
 * Source view too keeps one marker). The title is the first non-empty line, as everywhere else. Null while that line
 * is not an H1 (the document has not arrived, or it has no title yet).
 */
export function newPageTitleSelection(state: EditorState): { anchor: number; head: number } | null {
  for (let n = 1; n <= state.doc.lines; n++) {
    const line = state.doc.line(n);
    if (line.text.trim() === '') continue;
    const marker = /^#(?!#)[ \t]*/.exec(line.text);
    return marker ? { anchor: line.from + marker[0].length, head: line.to } : null;
  }
  return null;
}

/** Selects the new page's title text and focuses the view (see newPageTitleSelection). False while there is no title to select. */
export function selectNewPageTitle(view: EditorView): boolean {
  const selection = newPageTitleSelection(view.state);
  if (!selection) return false;
  view.dispatch({ selection, scrollIntoView: true });
  view.focus();
  return true;
}
