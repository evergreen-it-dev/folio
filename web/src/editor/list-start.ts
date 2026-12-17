/**
 * Click the number of an ordered list item in live edit and a small popover
 * asks where the numbering starts. Apply rewrites the whole run at that level
 * (nested lists untouched) so the first item has the chosen number and the
 * rest count on — the source carries the numbers, live preview shows them
 * verbatim.
 */
import type { Extension } from '@codemirror/state';
import { EditorView } from '@codemirror/view';
import { openStartPopover } from './list-start-popover';
import { orderedRunStart, startNumberEdit } from './list-run';

// The popover moved to `list-start-popover.ts`; still importable from here.
export { MAX_START, parseStart, openStartPopover, type StartPopoverOptions } from './list-start-popover';

export function openListStartPopover(view: EditorView, pos: number, anchor: { x: number; y: number }): void {
  const lineNo = view.state.doc.lineAt(pos).number;
  const current = orderedRunStart(view.state.doc, lineNo);
  if (current === null) return;
  openStartPopover({
    anchor,
    current,
    onApply: (start) => {
      const changes = startNumberEdit(view.state.doc, lineNo, start);
      if (changes.length > 0) view.dispatch({ changes });
    },
    onClose: () => view.focus(),
  });
}

/** Opens the popover when the number of an ordered list item is clicked. */
export const listStartPopover: Extension = EditorView.domEventHandlers({
  click(event, view) {
    const target = event.target as HTMLElement | null;
    const mark = target?.closest?.('.cm-md-list-num');
    if (!mark || event.button !== 0 || event.shiftKey || event.metaKey || event.ctrlKey) return false;
    const pos = view.posAtDOM(mark);
    const rect = mark.getBoundingClientRect();
    openListStartPopover(view, pos, { x: rect.left, y: rect.bottom + 4 });
    return false;
  },
});
