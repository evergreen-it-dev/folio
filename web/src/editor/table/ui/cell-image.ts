/**
 * The image panel of an open table cell. A click on a picture in the open cell
 * (cell-field.ts dispatches `CELL_IMAGE_EVENT`) opens the same panel the page
 * text has — description, size, delete (image-panel.ts) — writing the image's
 * Markdown back over its range in the cell. The panel also carries a «Markdown»
 * button, and Alt+click on the picture does the same: both show the image's
 * source in the cell, to edit it by hand.
 *
 * While the panel is up the cell is held open (cell-hold.ts); with live-write
 * the cell writes the change on its own, like any other edit of it.
 */
import { holdCell, reportLostWrite } from '../../cell-hold';
import { findNear } from '../../refind';
import { t } from '../../i18n';
import { openImageSourcePanel } from '../../image-panel';

export const CELL_IMAGE_EVENT = 'folio-cell-image';

export interface CellImageDetail {
  /** The picture. */
  box: HTMLElement;
  /** Its Markdown and where that sits in the field's value. */
  source: string;
  from: number;
  to: number;
  /** Shows the Markdown in place of the picture (the cell's own «reveal»). */
  reveal(): void;
}

/** Opens the panel for the picture; false (nothing opened) when its Markdown is not one the panel reads. */
export function openCellImagePanel(field: HTMLTextAreaElement, detail: CellImageDetail): boolean {
  const release = holdCell(field);
  const handle = openImageSourcePanel({
    anchor: detail.box,
    source: detail.source,
    onApply: (next) => {
      // Where the image is NOW: an edit made while the panel was up may have moved it.
      const found = findNear(field.value, detail.source, detail.from);
      if (found === null) {
        // Gone, or two identical pictures equally near: nothing is guessed; the new Markdown is offered back.
        if (next !== null) reportLostWrite(field, next);
        return;
      }
      const from = found;
      const to = from + detail.source.length;
      if (next === null) field.setRangeText('', from, to, 'start');
      else if (next !== detail.source) field.setRangeText(next, from, to, 'end');
      else return;
      field.dispatchEvent(new InputEvent('input', { bubbles: true }));
    },
    onClose: (reason) => release(reason === 'outside' ? 'leave' : 'restore'),
    extraAction: { label: t('image.revealMarkdown'), title: t('image.revealMarkdownTitle'), onClick: detail.reveal },
  });
  if (!handle) release('restore');
  return handle !== null;
}
