/**
 * The status tag's edit popover, independent of where the tag lives: a text
 * field and six colour dots. The editor (status-widget.ts) and an open table
 * cell (table/ui/cell-status.ts) each pass a small host that finds the tag in
 * their own text and writes over it; everything the author sees and types here
 * is shared, so the two can never drift apart.
 *
 * Edits are written as they are made (the badge behind the popover follows),
 * except while an IME composition is in flight: half a syllable is not text
 * yet. Enter / Escape / a click outside close it; emptying the field and
 * closing removes the tag.
 */
import { cleanStatusLabel, parseStatusAt, serializeStatus, type StatusColor } from '@shared/status';
import { t } from './i18n';
import { buildPaletteSwatches } from './palette-swatches';

export interface StatusRange {
  from: number;
  to: number;
}

export interface StatusEditorHost {
  /** Where the tag `raw` is NOW; `at` is where it was last seen (someone else's edit may have shifted it). Null when it is gone. */
  locate(raw: string, at: number): StatusRange | null;
  /** Writes `next` over the tag. */
  replace(range: StatusRange, next: string): void;
  /** Takes the tag out. */
  remove(range: StatusRange): void;
  /** The badge on screen (or the text position), for placing the popover. */
  anchorRect(at: number): { left: number; top: number; bottom: number } | null;
  /** Whether the tag can still be changed (a cut must not run in a read-only editor). */
  editable(): boolean;
  /** The HTML twin of a copied tag, or null for plain text only. */
  copyHtml(raw: string): string | null;
  /**
   * The popover is gone. `range` is where the tag is now (null when removed);
   * `refocus` asks for the focus back (Enter, Escape, cut); `cutAt` is where a
   * cut tag stood.
   */
  closed(info: { refocus: boolean; range: StatusRange | null; cutAt: number | null }): void;
}

let openPopover: { dispose(): void } | null = null;

/** Keep a fixed-position panel inside the viewport, below the anchor when it fits. */
function place(dom: HTMLElement, rect: { left: number; top: number; bottom: number }): void {
  dom.style.left = '0px';
  dom.style.top = '0px';
  const size = dom.getBoundingClientRect();
  const left = Math.max(8, Math.min(rect.left, window.innerWidth - size.width - 8));
  const below = rect.bottom + 6 + size.height + 8 <= window.innerHeight;
  dom.style.left = `${Math.round(left)}px`;
  dom.style.top = `${Math.round(below ? rect.bottom + 6 : Math.max(8, rect.top - size.height - 6))}px`;
}

/** Closes the popover that is open, whichever host opened it. */
export function closeStatusEditor(): void {
  openPopover?.dispose();
}

/** Opens the editor for the tag `initialRaw` that starts at `initialAt`. */
export function openStatusEditor(host: StatusEditorHost, initialRaw: string, initialAt: number): void {
  openPopover?.dispose();
  const parsed = parseStatusAt(initialRaw);
  if (!parsed) return;

  /** Where the tag is NOW: remote edits may have shifted it since the last write. */
  let raw = initialRaw;
  let at = initialAt;
  let label = parsed.label;
  let color: StatusColor = parsed.color;
  let composing = false;
  const locate = () => host.locate(raw, at);

  const dom = document.createElement('div');
  dom.className = 'folio-status-pop';
  dom.setAttribute('role', 'dialog');
  dom.setAttribute('aria-label', t('statusTag.edit'));
  dom.style.position = 'fixed';
  dom.style.zIndex = '1200';

  const input = document.createElement('input');
  input.type = 'text';
  input.className = 'folio-status-pop__input';
  input.value = label;
  input.maxLength = 60;
  input.spellcheck = false;
  input.setAttribute('aria-label', t('statusTag.text'));
  input.autocomplete = 'off';

  const swatches = buildPaletteSwatches({
    use: 'status',
    label: t('statusTag.color'),
    current: color,
    onPick: (choice) => {
      if (choice === 'none') return;
      color = choice;
      markSelected();
      write();
    },
  });
  const markSelected = () => swatches.setCurrent(color);

  dom.append(input, swatches.el);

  /** Writes label + colour to the document; a transiently empty label waits. */
  const write = () => {
    const clean = cleanStatusLabel(label);
    if (clean === '') return;
    const range = locate();
    if (!range) return dispose();
    const next = serializeStatus(clean, color);
    if (next !== raw) host.replace(range, next);
    at = range.from;
    raw = next;
  };

  /** Closing with nothing typed takes the tag out — an empty badge is nothing to look at. */
  const removeIfEmpty = () => {
    if (cleanStatusLabel(label) !== '') return;
    const range = locate();
    if (range) host.remove(range);
  };

  const reposition = () => {
    const rect = anchorRect();
    if (rect) place(dom, rect);
  };

  const anchorRect = () => host.anchorRect(at);

  let disposed = false;
  let cutAt: number | null = null;
  function dispose(refocus = false): void {
    if (disposed) return;
    disposed = true;
    if (openPopover === handle) openPopover = null;
    document.removeEventListener('mousedown', onOutside, true);
    window.removeEventListener('resize', reposition);
    window.removeEventListener('scroll', reposition, true);
    removeIfEmpty();
    dom.remove();
    host.closed({ refocus, range: locate(), cutAt });
  }
  const handle = { dispose: () => dispose() };

  function onOutside(event: MouseEvent): void {
    if (!dom.contains(event.target as Node)) dispose();
  }

  input.addEventListener('compositionstart', () => {
    composing = true;
  });
  input.addEventListener('compositionend', () => {
    composing = false;
    label = input.value;
    write();
  });
  input.addEventListener('input', () => {
    label = input.value;
    if (!composing) write();
  });
  /**
   * Copy / cut with the whole label (or nothing) selected is a copy of the TAG:
   * the plain label alone would paste as loose text. A partial selection stays
   * native so a single word can still be copied.
   */
  const wholeTagSelected = (): boolean => {
    if (composing || cleanStatusLabel(label) === '') return false;
    const start = input.selectionStart ?? 0;
    const end = input.selectionEnd ?? 0;
    return start === end || (start === 0 && end === input.value.length);
  };
  const putTagOnClipboard = (event: Event): boolean => {
    const data = (event as ClipboardEvent).clipboardData;
    if (!data) return false;
    event.preventDefault();
    data.setData('text/plain', raw);
    try {
      const html = host.copyHtml(raw);
      if (html) data.setData('text/html', html);
    } catch {
      // The HTML twin is an enhancement; the markdown alone is still a correct copy.
    }
    return true;
  };
  input.addEventListener('copy', (event) => {
    if (wholeTagSelected()) putTagOnClipboard(event);
  });
  input.addEventListener('cut', (event) => {
    if (!wholeTagSelected() || !host.editable() || !putTagOnClipboard(event)) return;
    const range = locate();
    label = '';
    input.value = '';
    cutAt = range ? range.from : null;
    dispose(true);
  });
  input.addEventListener('paste', (event) => {
    if (composing) return;
    const text = ((event as ClipboardEvent).clipboardData?.getData('text/plain') ?? '').trim();
    const pasted = text ? parseStatusAt(text) : null;
    if (!pasted || pasted.length !== text.length || cleanStatusLabel(pasted.label) === '') return;
    event.preventDefault();
    label = pasted.label;
    color = pasted.color;
    input.value = label;
    markSelected();
    write();
  });
  dom.addEventListener('keydown', (event) => {
    // 229 / isComposing: the Enter that confirms an IME candidate is not ours.
    if (event.isComposing || event.keyCode === 229) return;
    if (event.key === 'Escape') {
      event.preventDefault();
      event.stopPropagation();
      dispose(true);
    } else if (event.key === 'Enter') {
      event.preventDefault();
      event.stopPropagation();
      label = input.value;
      write();
      dispose(true);
    } else if ((event.key === 'ArrowLeft' || event.key === 'ArrowRight') && event.target !== input) {
      event.preventDefault();
      const order = [...swatches.el.querySelectorAll<HTMLButtonElement>('.folio-swatch')];
      const index = order.indexOf(event.target as HTMLButtonElement);
      const step = event.key === 'ArrowRight' ? 1 : -1;
      order[(index + step + order.length) % order.length]?.focus();
    }
  });

  document.addEventListener('mousedown', onOutside, true);
  window.addEventListener('resize', reposition);
  window.addEventListener('scroll', reposition, true);

  document.body.appendChild(dom);
  openPopover = handle;
  reposition();
  input.focus();
  input.select();
}
