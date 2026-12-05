/**
 * Where an inline element of an open cell sits in the field's value. The cell
 * draws every inline construct with `data-source-from/to`, offsets into its
 * line's text AFTER the list/heading marker; the editors that write over the
 * construct (link, status) need them in the field's own offsets.
 */
import { parseCellLine } from '../model/gfm-table';

/** The raw `[from, to)` of `el` in `field.value`, or null when it carries no source range or its line is gone. */
export function rawRangeOf(field: HTMLTextAreaElement, el: HTMLElement): { from: number; to: number } | null {
  const lineEl = el.closest<HTMLElement>('.cm-md-cell-line');
  const from = Number(el.dataset.sourceFrom);
  const to = Number(el.dataset.sourceTo);
  if (!lineEl || el.dataset.sourceFrom === undefined || !Number.isFinite(from) || !Number.isFinite(to)) return null;
  const lines = field.value.split('\n');
  const index = Number(lineEl.dataset.line ?? 0);
  if (index >= lines.length) return null;
  let start = 0;
  for (let i = 0; i < index; i++) start += lines[i].length + 1;
  start += parseCellLine(lines[index]).marker.length;
  return { from: start + from, to: start + to };
}
