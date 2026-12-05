/**
 * The ordered-list start number of an open cell (stage 4, step 7; it sat in
 * the widget and reached `ui/` through a hook).
 */
import { cellOrderedStart, cellStartEdit } from '../model/gfm-table';
import { holdCell } from '../../cell-hold';
import { openStartPopover } from '../../list-start-popover';

/**
 * "Start at" for the ordered run around line `index` of an open cell. The
 * numbers are rewritten through the field, so they commit, undo and sync like
 * any other edit of the cell; the cell keeps focus.
 */
export function openCellStartPopover(field: HTMLTextAreaElement, index: number, anchor: { x: number; y: number }): void {
  const current = cellOrderedStart(field.value, index);
  if (current === null) return;
  const release = holdCell(field);
  openStartPopover({
    anchor,
    current,
    onApply: (start) => {
      const next = cellStartEdit(field.value, index, start);
      if (next === field.value) return;
      field.setRangeText(next, 0, field.value.length, 'end');
      const line = next.split('\n').slice(0, index + 1).join('\n');
      field.setSelectionRange(line.length, line.length);
      field.dispatchEvent(new InputEvent('input', { bubbles: true }));
    },
    onClose: (reason) => release(reason === 'outside' ? 'leave' : 'restore'),
  });
}
