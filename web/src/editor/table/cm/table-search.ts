import { syntaxTree } from '@codemirror/language';
import { searchPanelOpen } from '@codemirror/search';
import { EditorState, StateField } from '@codemirror/state';
import { EditorView } from '@codemirror/view';
import { tableRangeAt, unquoteLine } from '../../live-decorations';
import { foldedTableAt, isLive } from '../../live-preview';
import { tableCellSpans, type CellSpan } from '../table-cell-comment';
import { findCell } from '../ui/edit';
import { recordedTablePosition } from './table-position';

interface TableMatch {
  from: number;
  to: number;
  cell: CellSpan | null;
}

// Search needs exact Markdown offsets for navigation and replacement.
// Rendering the grid must preserve those offsets.
export const tableMatch = StateField.define<TableMatch | null>({
  create: () => null,
  update(previous, tr) {
    if (!tr.selection && !tr.docChanged && !tr.reconfigured) return previous;
    const search = tr.isUserEvent('select.search') || tr.isUserEvent('input.replace');
    if (!search && (tr.selection || !previous)) return null;
    const state = tr.state;
    const sel = state.selection.main;
    if (sel.empty || !isLive(state) || !searchPanelOpen(state)) return null;
    const table = tableRangeAt(state.doc, syntaxTree(state), sel.from);
    if (!table || sel.to > table.to) return null;
    // Search the open source as ordinary text.
    const old = tr.changes.invertedDesc.mapPos(table.from);
    if (previous?.from !== old && !foldedTableAt(tr.startState, old)) return null;
    let source = state.doc.sliceString(table.from, table.to);
    if (table.prefix) {
      // Spaces in place of quote markers preserve document offsets.
      source = source.split('\n').map((line) => {
        const { lead, text } = unquoteLine(line);
        return ' '.repeat(lead.length) + text;
      }).join('\n');
    }
    const cell = tableCellSpans(source).find((s) => table.from + s.from <= sel.from && table.from + s.to >= sel.to);
    return { from: table.from, to: table.to, cell: cell ?? null };
  },
});

export const tableSearch = [
  tableMatch,
  // Typing after closing the panel must not replace a hidden selection.
  EditorState.transactionFilter.of((tr) => {
    const match = tr.startState.field(tableMatch);
    if (!match || tr.selection || tr.docChanged || !tr.effects.length || searchPanelOpen(tr.state)) return tr;
    const anchor = match.to < tr.startState.doc.length ? match.to + 1 : Math.max(0, match.from - 1);
    return [tr, { selection: { anchor }, sequential: true }];
  }),
  EditorView.updateListener.of(({ view, state, startState, viewportChanged }) => {
    const match = state.field(tableMatch);
    const previous = startState.field(tableMatch, false);
    if (!match && !previous) return;
    if (!viewportChanged && match === previous) return;
    view.contentDOM.querySelector('[data-search-match]')?.removeAttribute('data-search-match');
    if (!match?.cell) return;
    const wrap = [...view.contentDOM.querySelectorAll<HTMLElement>('.cm-md-table-widget')]
      .find((el) => recordedTablePosition(el) === match.from);
    const cell = wrap && findCell(wrap, match.cell);
    if (!cell) return;
    cell.dataset.searchMatch = '';
    if (match !== previous) cell.scrollIntoView?.({ block: 'nearest', inline: 'nearest' });
  }),
];
