/**
 * Click the number of an ordered list item in live edit and a small popover
 * asks where the numbering starts. Apply rewrites the whole run at that level
 * (nested lists untouched) so the first item has the chosen number and the
 * rest count on — the source carries the numbers, live preview shows them
 * verbatim.
 */
import type { Extension } from '@codemirror/state';
import { EditorView } from '@codemirror/view';
import { panel, place } from './emoji-popover';
import { t } from './i18n';
import { orderedRunStart, startNumberEdit } from './list-run';

export const MAX_START = 9999;

let close: (() => void) | null = null;

/** Clamp what was typed into a valid start number, or null when it is not a number. */
export function parseStart(value: string): number | null {
  if (!/^\d+$/.test(value.trim())) return null;
  return Math.min(MAX_START, Number(value.trim()));
}

export interface StartPopoverOptions {
  anchor: { x: number; y: number };
  /** The number the run starts at now. */
  current: number;
  /** A valid start was confirmed (Apply / Enter). The popover is already closed. */
  onApply: (start: number) => void;
  /** The popover went away: after an apply, Escape, or a press outside it. */
  onClose?: (reason: 'apply' | 'escape' | 'outside') => void;
}

/** The "Start at" popover UI, shared by the document and by table cells. */
export function openStartPopover(options: StartPopoverOptions): void {
  close?.();
  const dom = panel('folio-link-pop folio-list-start');
  dom.setAttribute('role', 'dialog');
  dom.setAttribute('aria-label', t('listStart.label'));
  const label = document.createElement('label');
  label.className = 'folio-list-start__label';
  label.textContent = t('listStart.label');
  const input = document.createElement('input');
  input.type = 'number';
  input.min = '0';
  input.max = String(MAX_START);
  input.className = 'folio-link-pop__input folio-list-start__input';
  input.value = String(options.current);
  label.appendChild(input);
  const apply = document.createElement('button');
  apply.type = 'button';
  apply.className = 'folio-list-start__apply';
  apply.textContent = t('listStart.apply');
  dom.append(label, apply);

  let done = false;
  const finish = (reason: 'apply' | 'escape' | 'outside' | null) => {
    if (done) return;
    done = true;
    close = null;
    document.removeEventListener('mousedown', outside, true);
    dom.remove();
    if (reason) options.onClose?.(reason);
  };
  const outside = (event: MouseEvent) => {
    if (!dom.contains(event.target as Node)) finish('outside');
  };
  const commit = () => {
    const start = parseStart(input.value);
    if (start === null) return;
    finish(null);
    options.onApply(start);
    options.onClose?.('apply');
  };

  apply.addEventListener('click', commit);
  input.addEventListener('keydown', (event) => {
    if (event.key === 'Enter') {
      event.preventDefault();
      commit();
    } else if (event.key === 'Escape') {
      event.preventDefault();
      finish('escape');
    }
  });

  document.body.appendChild(dom);
  place(dom, options.anchor.x, options.anchor.y);
  document.addEventListener('mousedown', outside, true);
  // A newer popover closes this one without telling its owner it was dismissed.
  close = () => finish('outside');
  input.focus();
  input.select();
}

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
