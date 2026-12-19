/**
 * Where a caret goes when it lands inside a table's markdown (on the grid's
 * frame, left of it, on its edge handles): a caret touching a block reveals it,
 * so the grid used to flip to its source, and the next click flipped it back.
 * The caret is sent just outside the table instead (the end of the line above,
 * or the start of the line below, whichever side was nearer). `tablePointerGuard`
 * (block-nav.ts) is the filter; this file holds the syntax-tree rule it falls
 * back on for a pointer move, and `wholeTableEdits`. The Source button and the
 * keyboard still reach the markdown, and once it shows, a click inside it
 * places the caret like in any text.
 */
import { syntaxTree } from '@codemirror/language';
import { EditorSelection, EditorState, Transaction, type Extension } from '@codemirror/state';
import { revealsBlock, tableBlockStart } from '../live-decorations';
import { foldedTableAt, isLive } from '../live-preview';
import { singleSelectionEdit } from '../tr-helpers';

/**
 * The span [from, to] the grid stands for when `pos` is inside it, or null:
 * the table's lines plus the `[//]: # (folio-table: …)` line and the blank line
 * above it, which the widget draws over too. A table in a callout or toggle
 * starts its lines with `> `, before the Table node itself begins, so the
 * search runs over whole lines rather than resolving the node at `pos` alone.
 */
export function tableAt(state: EditorState, pos: number): { from: number; to: number } | null {
  const { doc } = state;
  const line = doc.lineAt(pos);
  // The metadata line sits up to two lines above the table's first row.
  const scanTo = doc.line(Math.min(doc.lines, line.number + 2)).to;
  let found: { from: number; to: number } | null = null;
  syntaxTree(state).iterate({
    from: line.from,
    to: scanTo,
    enter(node) {
      if (found) return false;
      if (node.name !== 'Table') return undefined;
      const quoted = node.node.parent?.name === 'Blockquote';
      const from = tableBlockStart(doc, node.from, quoted);
      const to = doc.lineAt(node.to).to;
      if (from <= pos && pos <= to) found = { from, to };
      return false;
    },
  });
  return found;
}

export function caretOutsideTable(state: EditorState, pos: number): number | null {
  const table = tableAt(state, pos);
  if (!table) return null;
  const before = table.from > 0 ? table.from - 1 : null;
  const after = table.to < state.doc.length ? table.to + 1 : null;
  const nearStart = pos - table.from <= table.to - pos;
  if (nearStart && before !== null) return before;
  if (after !== null) return after;
  return before;
}

/**
 * Where a pointer selection that touches a table's markdown goes instead: just
 * outside it (see `caretOutsideTable`), or null when it should stay. Works on
 * the table as the syntax tree sees it, folded or not, so it covers tables the
 * block specs do not list (one inside a folded `<details>`).
 */
export function pointerCaretTarget(tr: Transaction): number | null {
  const main = tr.newSelection.main;
  const table = tableAt(tr.state, main.head);
  if (!table) return null;
  // A double or triple click beside the grid selects a "word" of its markdown
  // (`[` of the metadata line): a range that stays inside the table is that,
  // not a drag across it, and goes outside like a caret.
  if (!main.empty && (main.from < table.from || main.to > table.to)) return null;
  // Source already showing (the Source button, the keyboard): a click edits it like any text.
  if (revealsBlock(tr.startState.selection.ranges, table.from, table.to)) return null;
  return caretOutsideTable(tr.state, main.head);
}

/**
 * Touching an edge does not select the table. Expand only partial overlaps
 * with the grid. After a cut, the clipboard already holds the exact selection.
 */
export const wholeTableEdits: Extension = EditorState.transactionFilter.of((tr) => {
  const start = tr.startState;
  if (!tr.docChanged || !isLive(start)) return tr;
  const change = singleSelectionEdit(tr, true);
  if (!change) return tr;
  const { sel, text } = change;
  const left = foldedTableAt(start, sel.from);
  const right = foldedTableAt(start, sel.to);
  if (!left && !right) return tr;
  // Replacing a single search match must leave the rest of the grid intact.
  if (left && sel.to <= left.to) return tr;
  const cut = tr.isUserEvent('delete.cut');
  const from = !cut && left && sel.from < left.to ? left.from : sel.from;
  const to = !cut && right && sel.to > right.from ? right.to : sel.to;

  // Keep the separator when the selection starts or ends at the boundary.
  // Count line breaks in the pasted text as well.
  const afterGrid = from === left?.to;
  const beforeGrid = to === right?.from;
  let prefix = '';
  let suffix = '';
  if (afterGrid) {
    const after = text + start.doc.sliceString(to, Math.min(to + 2, start.doc.length));
    if (after === '') prefix = '\n';
    else if (!after.startsWith('\n')) prefix = '\n\n';
    else if (after.length > 1 && after[1] !== '\n') prefix = '\n';
  }
  if (beforeGrid) {
    const before = start.doc.sliceString(Math.max(0, from - 2), from) + prefix + text;
    if (before === '') suffix = '\n';
    else if (!before.endsWith('\n')) suffix = '\n\n';
    else if (before.length > 1 && before.at(-2) !== '\n') suffix = '\n';
  }
  if (!afterGrid && !beforeGrid && from === sel.from && to === sel.to) return tr;

  const insert = prefix + text + suffix;
  let caret = from + prefix.length + text.length;
  if (afterGrid) caret = Math.max(caret, from + 1);
  if (beforeGrid) caret = Math.min(caret, from + insert.length - 1);
  if (start.doc.sliceString(from, to) === insert) return { selection: EditorSelection.cursor(caret) };
  return {
    changes: { from, to, insert },
    selection: EditorSelection.cursor(caret),
    scrollIntoView: true,
    userEvent: tr.annotation(Transaction.userEvent),
  };
});
