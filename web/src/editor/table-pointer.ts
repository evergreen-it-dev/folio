/**
 * A click that lands the caret inside a table's markdown (on the grid's frame,
 * left of it, on its edge handles) used to flip the whole grid to its source,
 * because a caret touching a block reveals it — and the next click flipped it
 * back. A pointer caret inside a table is moved just outside it instead (the
 * end of the line above, or the start of the line below, whichever side was
 * nearer). The Source button and the keyboard still reach the markdown, and
 * once it shows, a click inside it places the caret like in any text.
 */
import { syntaxTree } from '@codemirror/language';
import { EditorSelection, EditorState, Transaction, type Extension } from '@codemirror/state';
import { revealsBlock, tableBlockStart } from './live-decorations';
import { liveModeFacet } from './live-preview';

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

export const pointerCaretOutsideTables: Extension = EditorState.transactionFilter.of((tr) => {
  if (!tr.selection || !tr.isUserEvent('select.pointer') || !tr.state.facet(liveModeFacet)) return tr;
  const main = tr.selection.main;
  const table = tableAt(tr.state, main.head);
  if (!table) return tr;
  // A double or triple click beside the grid selects a "word" of its markdown
  // (`[` of the metadata line): a range that stays inside the table is that,
  // not a drag across it, and goes outside like a caret.
  if (!main.empty && (main.from < table.from || main.to > table.to)) return tr;
  // Source already showing (the Source button, the keyboard): a click edits it like any text.
  if (revealsBlock(tr.startState.selection.ranges, table.from, table.to)) return tr;
  const target = caretOutsideTable(tr.state, main.head);
  if (target === null) return tr;
  return [tr, { selection: EditorSelection.cursor(target), sequential: true }];
});

/** The folded spans of the tables (metadata line included) that overlap `[from, to]`. */
function tableBlocksIn(state: EditorState, from: number, to: number): { from: number; to: number }[] {
  const out: { from: number; to: number }[] = [];
  syntaxTree(state).iterate({
    from,
    to,
    enter(node) {
      if (node.name !== 'Table') return undefined;
      const quoted = node.node.parent?.name === 'Blockquote';
      out.push({ from: tableBlockStart(state.doc, node.from, quoted), to: state.doc.lineAt(node.to).to });
      return false;
    },
  });
  return out;
}

/**
 * Typing, Backspace/Delete or a paste over a selection that crosses a table
 * takes the whole table, never part of it: what was left of a half-deleted
 * grid lost its header row and showed as loose `| … |` lines. A selection
 * entirely inside the table's (revealed) markdown edits it as text, as before.
 * An IME composition is left alone (rewriting it mid-composition doubles it),
 * and so is a cut or a drag-move, which put exactly the selection on the
 * clipboard or in its new place.
 */
export const wholeTableEdits: Extension = EditorState.transactionFilter.of((tr) => {
  if (!tr.docChanged || !tr.startState.facet(liveModeFacet)) return tr;
  if (!(tr.isUserEvent('input') || tr.isUserEvent('delete')) || tr.isUserEvent('input.type.compose')) return tr;
  // A cut put exactly the selection on the clipboard: deleting more would lose the rest of the table.
  if (tr.isUserEvent('delete.cut') || tr.isUserEvent('input.drop') || tr.isUserEvent('delete.dragged')) return tr;
  const start = tr.startState;
  const sel = start.selection.main;
  if (sel.empty || start.selection.ranges.length > 1) return tr;
  let replaced: { fromA: number; toA: number; text: string } | null = null;
  let count = 0;
  tr.changes.iterChanges((fromA, toA, _fromB, _toB, inserted) => {
    count++;
    replaced = { fromA, toA, text: inserted.toString() };
  });
  const change = replaced as { fromA: number; toA: number; text: string } | null;
  if (count !== 1 || !change || change.fromA !== sel.from || change.toA !== sel.to) return tr;
  let from = sel.from;
  let to = sel.to;
  for (const block of tableBlocksIn(start, sel.from, sel.to)) {
    if (revealsBlock([sel], block.from, block.to)) continue;
    if (from <= block.from && to >= block.to) continue; // taken whole already
    from = Math.min(from, block.from);
    to = Math.max(to, block.to);
  }
  if (from === sel.from && to === sel.to) return tr;
  const userEvent = tr.annotation(Transaction.userEvent);
  return {
    changes: { from, to, insert: change.text },
    selection: EditorSelection.cursor(from + change.text.length),
    scrollIntoView: true,
    ...(userEvent ? { userEvent } : {}),
  };
});
