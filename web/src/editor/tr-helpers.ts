/** Small helpers shared by the editor's transaction filters. */
import { Transaction, type SelectionRange } from '@codemirror/state';

/**
 * Local edits only. A collaborator's text arrives without a user event, and
 * adding to it would fork the documents.
 */
export function isLocalEdit(tr: Transaction): boolean {
  return tr.annotation(Transaction.userEvent) !== undefined;
}

export interface SingleSelectionEdit {
  /** The one selection range (not empty) that the edit replaced. */
  sel: SelectionRange;
  /** The inserted text (empty for a deletion). */
  text: string;
}

/**
 * Typing, Backspace/Delete or a paste over ONE non-empty selection, replacing
 * exactly that selection with a single change; null for anything else. A cut (unless requested),
 * a drag-move and an IME composition are not such an edit: a cut put exactly
 * the selection on the clipboard, and rewriting a composition doubles it.
 */
export function singleSelectionEdit(tr: Transaction, includeCut = false): SingleSelectionEdit | null {
  if (!(tr.isUserEvent('input') || tr.isUserEvent('delete')) || tr.isUserEvent('input.type.compose')) return null;
  if ((!includeCut && tr.isUserEvent('delete.cut')) || tr.isUserEvent('input.drop') || tr.isUserEvent('delete.dragged')) return null;
  const start = tr.startState;
  const sel = start.selection.main;
  if (sel.empty || start.selection.ranges.length > 1) return null;
  let count = 0;
  let change: { fromA: number; toA: number; text: string } | null = null;
  tr.changes.iterChanges((fromA, toA, _fromB, _toB, inserted) => {
    count++;
    change = { fromA, toA, text: inserted.toString() };
  });
  const only = change as { fromA: number; toA: number; text: string } | null;
  if (count !== 1 || !only || only.fromA !== sel.from || only.toA !== sel.to) return null;
  return { sel, text: only.text };
}
