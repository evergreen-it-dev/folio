/**
 * "Edit" and "Remove" for a link in an OPEN table cell, the two actions the
 * hover card offers (link-preview.tsx). The link is found by the source range
 * its `.cm-md-link` element carries (`data-source-from/to`, relative to the
 * line's text after its list/heading marker) and re-read from the field's value
 * when the button is pressed, so an edit made meanwhile cannot misplace it.
 * A closed cell has no field to write into: it gets no actions.
 */
import { openFieldLinkPopover } from '../link-popover';
import { linksOnLine } from '../link-span';
import type { LinkActions } from '../link-target';
import { pageContextFacet } from '../live-preview';
import { rawRangeOf } from './ui/cell-range';
import type { EditorView } from '@codemirror/view';

/** The raw span of the link element in the field's value, or null when the value no longer has it there. */
function locate(field: HTMLTextAreaElement, anchor: HTMLElement) {
  const at = rawRangeOf(field, anchor);
  if (!at) return null;
  const slice = field.value.slice(at.from, at.to);
  const span = linksOnLine(slice)[0];
  if (!span || span.from !== 0 || span.to !== slice.length) return null;
  return { ...at, span };
}

export function cellLinkActions(view: EditorView, anchor: HTMLElement): LinkActions | null {
  const field = anchor.closest<HTMLTextAreaElement>('.cm-md-cellinput');
  if (!field || !field.isConnected) return null;
  const changed = () => field.dispatchEvent(new InputEvent('input', { bubbles: true }));
  return {
    edit() {
      const at = locate(field, anchor);
      if (!at) return;
      const { space, pagePath } = view.state.facet(pageContextFacet);
      openFieldLinkPopover(field, { from: at.from, to: at.to }, { space, pagePath }, { label: at.span.label, initial: at.span.target, onDone: changed });
    },
    remove() {
      const at = locate(field, anchor);
      if (!at) return;
      field.setRangeText(at.span.label, at.from, at.to, 'end');
      changed();
    },
  };
}
