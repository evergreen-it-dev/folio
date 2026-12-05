/**
 * Keeps an open table cell open while a popover that was opened from it has the
 * focus (link, list start, image/status panels, the system file dialog).
 *
 * The cell commits on `blur`, and a popover's input takes the focus, so without
 * a hold the cell would commit (and the grid rebuild) under the popover. One
 * hold per popover: `holdCell(field)` returns the release to call once the
 * popover is gone. The cell's blur handler asks `cellHeld(field)`.
 *
 * Releasing either gives the focus back with the caret where the popover left
 * it (`'restore'`: applied, cancelled, picked), or, when the author clicked
 * away (`'leave'`), serves the blur that was held back, unless that click
 * landed back in the cell. With live-write nothing else is needed: an applied
 * edit already went through `setRangeText` into the cell, which writes itself.
 */
const holds = new WeakMap<HTMLElement, number>();

/** Whether a popover opened from this cell field is still up. */
export function cellHeld(field: HTMLElement): boolean {
  return (holds.get(field) ?? 0) > 0;
}

/**
 * A popover could not write because what it meant to change is gone from the
 * cell (a collaborator's edit): the field gets this event with the text it
 * dropped, and the cell's session offers it back (toast with Copy).
 */
export const CELL_WRITE_LOST = 'folio-cell-write-lost';

export function reportLostWrite(field: HTMLElement, text: string): void {
  if (text) field.dispatchEvent(new CustomEvent<string>(CELL_WRITE_LOST, { bubbles: true, detail: text }));
}

export type CellRelease = 'restore' | 'leave';

/** Marks the field as held; the returned function releases it (once). */
export function holdCell(field: HTMLTextAreaElement): (how?: CellRelease) => void {
  holds.set(field, (holds.get(field) ?? 0) + 1);
  // Where the focus goes if the cell is closed remotely meanwhile.
  const content = field.closest<HTMLElement>('.cm-content');
  let released = false;
  return (how = 'restore') => {
    if (released) return;
    released = true;
    const left = (holds.get(field) ?? 1) - 1;
    if (left > 0) holds.set(field, left);
    else holds.delete(field);
    if (!field.isConnected) {
      if (how === 'restore' && content?.isConnected) content.focus({ preventScroll: true });
      return;
    }
    if (how === 'restore') {
      // The field's own offsets survive the focus moving away; the browser's
      // caret does not (a contenteditable puts it at the start on focus()).
      const from = field.selectionStart;
      const to = field.selectionEnd;
      field.focus();
      field.setSelectionRange(from, to);
      return;
    }
    // A press elsewhere: the blur the popover held back goes through now,
    // unless the press landed back in the cell.
    setTimeout(() => {
      if (field.isConnected && !cellHeld(field) && !field.contains(document.activeElement) && document.activeElement !== field) {
        field.dispatchEvent(new FocusEvent('blur'));
      }
    }, 0);
  };
}
