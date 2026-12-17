/**
 * Paints the inline comments that sit inside table cells in live edit.
 *
 * A table is one replaced block: CodeMirror's mark decorations (comment-highlights.ts)
 * have nothing to attach to inside it. So the ranges the view already holds are
 * looked up in each table's source, found in the cell they fall in, and painted
 * with the CSS Custom Highlight API — no DOM changes, so the grid and an open
 * cell editor are left alone. The cell's rendered text is matched to its
 * markdown by letters and digits, as Reading mode does (comment-reading.ts).
 */
import { syntaxTree } from '@codemirror/language';
import { EditorView, ViewPlugin, type ViewUpdate } from '@codemirror/view';
import { commentMarksOf, setCommentMarks } from '../comment-highlights';
import { paintReadingHighlights, rangesInRendered } from '../comment-reading';
import { tableRangeAt } from '../live-decorations';
import { tableCellSpans } from './table-cell-comment';

export function cellCommentRanges(view: EditorView): { ranges: Map<string, Range>; activeId: string | null } {
  const { marks, activeId } = commentMarksOf(view.state);
  const ranges = new Map<string, Range>();
  if (marks.length === 0) return { ranges, activeId };
  for (const wrap of view.dom.querySelectorAll<HTMLElement>('.cm-md-table-widget')) {
    let table: { from: number; to: number; prefix: string } | null = null;
    try {
      table = tableRangeAt(view.state.doc, syntaxTree(view.state), view.posAtDOM(wrap));
    } catch {
      table = null;
    }
    // Comment offsets into a quoted table's source would be off by its prefixes.
    if (!table || table.prefix) continue;
    const inside = marks.filter((mark) => mark.from < table.to && mark.to > table.from);
    if (inside.length === 0) continue;
    const source = view.state.doc.sliceString(table.from, table.to);
    for (const span of tableCellSpans(source)) {
      const content = wrap.querySelector<HTMLElement>(`[data-row="${span.row}"][data-col="${span.col}"] .cm-md-cell`);
      if (!content) continue;
      const segment = source.slice(span.from, span.to);
      const items = inside
        .filter((mark) => !ranges.has(mark.id) && mark.from < table.from + span.to && mark.to > table.from + span.from)
        .map((mark) => ({
          id: mark.id,
          from: Math.max(0, mark.from - table.from - span.from),
          to: Math.min(segment.length, mark.to - table.from - span.from),
        }));
      for (const [id, range] of rangesInRendered(content, segment, items)) ranges.set(id, range);
    }
  }
  return { ranges, activeId };
}

export const tableCellHighlights = ViewPlugin.fromClass(
  class {
    private clear: (() => void) | null = null;
    private frame = 0;

    constructor(private readonly view: EditorView) {
      this.schedule();
    }

    update(update: ViewUpdate): void {
      const marksChanged = update.transactions.some((tr) => tr.effects.some((effect) => effect.is(setCommentMarks)));
      if (update.docChanged || update.viewportChanged || marksChanged) this.schedule();
    }

    // After the update: the grid is re-rendered in place during it, and ranges on its old nodes would paint nothing.
    private schedule(): void {
      if (this.frame || typeof requestAnimationFrame !== 'function') return;
      this.frame = requestAnimationFrame(() => {
        this.frame = 0;
        if (!this.view.dom.isConnected) return;
        const { ranges, activeId } = cellCommentRanges(this.view);
        this.clear?.();
        this.clear = ranges.size > 0 ? paintReadingHighlights(ranges, activeId) : null;
      });
    }

    destroy(): void {
      if (this.frame) cancelAnimationFrame(this.frame);
      this.clear?.();
    }
  },
);
