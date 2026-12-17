/**
 * The status badge of an open table cell: a click on it opens the same popover
 * the page text has (status-editor.ts: text and six colours), writing back over
 * the tag's range in the cell's value. While it is up the cell is held open
 * (cell-hold.ts); with live-write the cell writes the change on its own, as it
 * does for any other edit.
 */
import { parseStatusAt } from '@shared/status';
import { holdCell } from '../../cell-hold';
import { findNear } from '../../refind';
import { openStatusEditor } from '../../status-editor';
import { rawRangeOf } from './cell-range';

export function openCellStatusPopover(field: HTMLTextAreaElement, badge: HTMLElement): void {
  const range = rawRangeOf(field, badge);
  if (!range) return;
  const raw = field.value.slice(range.from, range.to);
  const parsed = parseStatusAt(raw);
  if (!parsed || parsed.length !== raw.length) return;
  // The grid redraws on every write: the badge is found again by its place among the cell's badges.
  const badges = () => Array.from(field.querySelectorAll<HTMLElement>('.folio-status'));
  const index = badges().indexOf(badge);
  const release = holdCell(field);
  // The write is an edit like typing: the cell's own input path (undo steps, size) hears of it.
  const changed = () => field.dispatchEvent(new InputEvent('input', { bubbles: true }));

  /**
   * A write puts the field's caret back in (the browser moves the focus with a
   * selection set inside an editable): the popover's text field, which is
   * being typed in, takes it right back with its own caret.
   */
  const keepFocus = (write: () => void) => {
    const active = document.activeElement;
    const input = active instanceof HTMLInputElement ? active : null;
    const caret = input ? [input.selectionStart ?? 0, input.selectionEnd ?? 0] : null;
    write();
    if (active instanceof HTMLElement && active !== document.activeElement && active.isConnected) {
      active.focus({ preventScroll: true });
      if (input && caret) input.setSelectionRange(caret[0], caret[1]);
    }
  };

  openStatusEditor(
    {
      locate(tag, at) {
        // The nearest copy to where this one was: two identical tags must not swap places.
        const found = findNear(field.value, tag, at);
        return found === null ? null : { from: found, to: found + tag.length };
      },
      replace(at, next) {
        keepFocus(() => {
          field.setRangeText(next, at.from, at.to, 'end');
          changed();
        });
      },
      remove(at) {
        keepFocus(() => {
          field.setRangeText('', at.from, at.to, 'start');
          changed();
        });
      },
      anchorRect() {
        const el = (index >= 0 ? badges()[index] : null) ?? badge;
        return el.isConnected ? el.getBoundingClientRect() : field.getBoundingClientRect();
      },
      editable: () => field.isConnected,
      copyHtml: () => null,
      closed({ refocus, range: now, cutAt }) {
        if (!refocus) return release('leave');
        const caret = cutAt ?? now?.to;
        if (caret !== undefined && caret !== null && field.isConnected) field.setSelectionRange(caret, caret);
        release('restore');
      },
    },
    raw,
    range.from,
  );
}
