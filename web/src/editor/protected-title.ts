import { EditorState, type Extension, type Transaction } from '@codemirror/state';
import { EditorView } from '@codemirror/view';

const LEADING_H1 = /^#\s+\S/;
/** A heading marker with its text erased: `#`, `# ` (not `## Sub`). */
const EMPTY_H1 = /^#[ \t]*$/;

/**
 * Gives the document its structural H1 back without touching the rest of the
 * markdown. The H1 counts when it is the first NON-BLANK line — the server's
 * own title rule (storage.ts findH1LineIndex): front matter often leaves a
 * blank line above the heading, and putting another `# Title` on top of such a
 * page duplicated it (Docusaurus pages, docs-as-code test 14.10.2026).
 */
export function ensureProtectedPageTitle(markdown: string, title: string): string {
  const safe = title.trim() || 'Untitled';
  const lead = /^(?:[ \t]*\n)*/.exec(markdown)![0].length;
  const firstEnd = markdown.indexOf('\n', lead);
  const first = firstEnd === -1 ? markdown.slice(lead) : markdown.slice(lead, firstEnd);
  if (LEADING_H1.test(first)) return markdown;
  if (EMPTY_H1.test(first)) {
    return `${markdown.slice(0, lead)}# ${safe}${firstEnd === -1 ? '' : markdown.slice(firstEnd)}`;
  }
  return `# ${safe}\n\n${markdown}`;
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

  return [reject, repair];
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
