/**
 * Typing, Backspace or Delete over a selection that takes ONE marker of an
 * inline run (the hidden `==` after "marked", the `**` before "bold") left the
 * other one behind, and Reading printed it as text. Such an edit now takes the
 * unmatched marker too, and a `:status[…]` badge it cuts into is taken whole.
 * A cut, a drag-move and an IME composition are left exactly as selected.
 */
import { EditorSelection, EditorState, Transaction, type Extension } from '@codemirror/state';
import { parseStatusAt } from '@shared/status';
import { runsOf, type InlineFormat } from './format';
import { isLive } from './live-preview';
import { singleSelectionEdit } from './tr-helpers';

const FORMATS: readonly InlineFormat[] = ['bold', 'italic', 'strike', 'highlight', 'code', 'underline'];

export const keepRunMarkersPaired: Extension = EditorState.transactionFilter.of((tr) => {
  if (!tr.docChanged || !isLive(tr.startState)) return tr;
  const only = singleSelectionEdit(tr);
  if (!only) return tr;
  const { sel } = only;
  const start = tr.startState;

  let from = sel.from;
  let to = sel.to;
  const extra: { from: number; to: number }[] = [];
  const first = start.doc.lineAt(from).number;
  const last = start.doc.lineAt(to).number;
  for (let n = first; n <= last; n++) {
    const line = start.doc.line(n);
    // Badges first: cut into, a badge is taken whole.
    for (let i = line.text.indexOf(':status['); i >= 0; i = line.text.indexOf(':status[', i + 1)) {
      const badge = parseStatusAt(line.text.slice(i));
      if (!badge) continue;
      const bFrom = line.from + i;
      const bTo = bFrom + badge.length;
      const partial = from < bTo && to > bFrom && (from > bFrom || to < bTo);
      if (partial) {
        from = Math.min(from, bFrom);
        to = Math.max(to, bTo);
      }
    }
    for (const format of FORMATS) {
      for (const run of runsOf(line.text, format)) {
        const oF = line.from + run.outerFrom;
        const iF = line.from + run.innerFrom;
        const iT = line.from + run.innerTo;
        const oT = line.from + run.outerTo;
        const opener = from < iF && to > oF;
        const closer = from < oT && to > iT;
        if (opener === closer) continue;
        if (opener) {
          from = Math.min(from, oF);
          to = Math.max(to, iF);
          extra.push({ from: iT, to: oT });
        } else {
          from = Math.min(from, iT);
          to = Math.max(to, oT);
          extra.push({ from: oF, to: iF });
        }
      }
    }
  }
  const outside = extra.filter((e) => e.to <= from || e.from >= to);
  if (from === sel.from && to === sel.to && outside.length === 0) return tr;
  const changes = [{ from, to, insert: only.text }, ...outside.map((e) => ({ from: e.from, to: e.to, insert: '' }))].sort((a, b) => a.from - b.from);
  // Overlapping extras (two runs sharing a marker span) are merged away.
  const merged: typeof changes = [];
  for (const c of changes) {
    const prev = merged[merged.length - 1];
    if (prev && c.from < prev.to) {
      prev.to = Math.max(prev.to, c.to);
      prev.insert += c.insert;
    } else merged.push({ ...c });
  }
  const set = start.changes(merged);
  const userEvent = tr.annotation(Transaction.userEvent);
  return {
    changes: set,
    selection: EditorSelection.cursor(set.mapPos(from, -1) + only.text.length),
    scrollIntoView: true,
    ...(userEvent ? { userEvent } : {}),
  };
});
