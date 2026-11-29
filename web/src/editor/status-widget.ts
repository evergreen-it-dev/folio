/**
 * The status tag in the live editor: `:status[Selected]{color=green}` drawn as a
 * badge, a popover to edit it, and the commands that insert one.
 *
 * Same contract as every widget here (widgets.tsx): the widget owns no state.
 * The document text is the only truth, the badge stands in for it, and every
 * edit — a typed letter, a swatch — is a plain `view.dispatch` that the Yjs
 * binding turns into a CRDT update, so the popover, source mode and remote
 * peers can never disagree.
 *
 * The syntax and its escaping rules are shared/status.ts; the parser that
 * finds the tag in the editor is status-syntax.ts; the stylesheet that paints
 * the badge (reading mode uses it too) is markdown/status.css.
 */
import { EditorView, WidgetType } from '@codemirror/view';
import {
  STATUS_COLORS,
  cleanStatusLabel,
  parseStatusAt,
  serializeStatus,
  statusClassNames,
  type StatusColor,
} from '@shared/status';
import { clipboardHtml } from './copy-html';
import { statusTarget } from './format';
import { visibleBlocks } from './visible-text';
import { t } from './i18n';
import { buildPaletteSwatches } from './palette-swatches';
import { pageContextFacet } from './live-preview';

/* ----------------------------------------------------------------- widget -- */

/** True when the user can change the document (not a viewer, not a read-only share). */
function isEditable(view: EditorView): boolean {
  return !view.state.readOnly && view.state.facet(EditorView.editable);
}

/** The tag that starts at `pos`, as `{ from, to, raw }`, or null when none does. */
function tagAt(view: EditorView, pos: number): { from: number; to: number; raw: string } | null {
  const doc = view.state.doc;
  const text = doc.sliceString(pos, Math.min(doc.length, pos + 400));
  const parsed = parseStatusAt(text);
  return parsed ? { from: pos, to: pos + parsed.length, raw: text.slice(0, parsed.length) } : null;
}

/**
 * The badge. `lang` is not used to build the DOM (the label is the author's
 * own text) — it is here so `eq()` sees a language switch and the aria-label
 * is rebuilt in the new language.
 */
export class StatusWidget extends WidgetType {
  constructor(
    readonly label: string,
    readonly color: StatusColor,
    readonly lang: string,
  ) {
    super();
  }

  eq(other: StatusWidget): boolean {
    return other.label === this.label && other.color === this.color && other.lang === this.lang;
  }

  toDOM(view: EditorView): HTMLElement {
    const dom = document.createElement('span');
    dom.className = `cm-md-status ${statusClassNames(this.color).join(' ')}`;
    dom.textContent = this.label;
    dom.setAttribute('role', 'button');
    dom.setAttribute('aria-haspopup', 'dialog');
    dom.setAttribute('aria-label', `${t('statusTag.edit')}: ${this.label}`);
    dom.addEventListener('mousedown', (event) => {
      if (event.button !== 0) return;
      // Whether or not it can be edited, the press is the badge's own: leaving
      // it to the editor would drop the caret beside it and scroll the page.
      event.preventDefault();
      if (!isEditable(view)) return;
      const tag = tagAt(view, view.posAtDOM(dom));
      if (tag) openStatusPopover(view, tag.from);
    });
    return dom;
  }

  /** The badge handles its own press (above); the editor must not also act on it. */
  ignoreEvent(): boolean {
    return true;
  }
}

/* ---------------------------------------------------------------- popover -- */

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

/**
 * Opens the edit popover for the tag that starts at `from`: a text field and
 * six colour dots. Edits are written to the document as they are made (the
 * badge behind the popover follows), except while an IME composition is in
 * flight — half a syllable is not text yet. Enter / Escape / a click outside
 * close it; emptying the field and closing removes the tag.
 */
export function openStatusPopover(view: EditorView, from: number): void {
  openPopover?.dispose();
  const initial = tagAt(view, from);
  if (!initial) return;
  const parsed = parseStatusAt(initial.raw)!;

  /** Where the tag is NOW: remote edits may have shifted it since the last write. */
  let raw = initial.raw;
  let at = initial.from;
  let label = parsed.label;
  let color: StatusColor = parsed.color;
  let composing = false;

  const locate = (): { from: number; to: number } | null => {
    const doc = view.state.doc;
    if (doc.sliceString(at, at + raw.length) === raw) return { from: at, to: at + raw.length };
    // Shifted by someone else's edit: look for the same text on its line, then anywhere.
    const line = doc.lineAt(Math.min(at, doc.length));
    const inLine = line.text.indexOf(raw);
    if (inLine >= 0) return { from: line.from + inLine, to: line.from + inLine + raw.length };
    const anywhere = doc.toString().indexOf(raw);
    return anywhere >= 0 ? { from: anywhere, to: anywhere + raw.length } : null;
  };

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
    if (next !== raw) {
      view.dispatch({
        changes: { from: range.from, to: range.to, insert: next },
        userEvent: 'input.status',
      });
    }
    at = range.from;
    raw = next;
  };

  /** Closing with nothing typed takes the tag out — an empty badge is nothing to look at. */
  const removeIfEmpty = () => {
    if (cleanStatusLabel(label) !== '') return;
    const range = locate();
    if (range) view.dispatch({ changes: { from: range.from, to: range.to }, userEvent: 'delete.status' });
  };

  const reposition = () => {
    const rect = anchorRect();
    if (rect) place(dom, rect);
  };

  /** The badge on screen, else the text position — whichever the editor can tell us. */
  const anchorRect = (): { left: number; top: number; bottom: number } | null => {
    for (const badge of view.contentDOM.querySelectorAll<HTMLElement>('.cm-md-status')) {
      try {
        if (view.posAtDOM(badge) === at) return badge.getBoundingClientRect();
      } catch {
        /* a badge being torn down */
      }
    }
    const coords = view.coordsAtPos(at);
    return coords ? { left: coords.left, top: coords.top, bottom: coords.bottom } : null;
  };

  let disposed = false;
  function dispose(refocus = false): void {
    if (disposed) return;
    disposed = true;
    if (openPopover === handle) openPopover = null;
    document.removeEventListener('mousedown', onOutside, true);
    window.removeEventListener('resize', reposition);
    window.removeEventListener('scroll', reposition, true);
    removeIfEmpty();
    dom.remove();
    if (refocus) {
      const range = locate();
      view.focus();
      if (range) view.dispatch({ selection: { anchor: range.to } });
    }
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
      data.setData('text/html', clipboardHtml(raw, view.state.facet(pageContextFacet)));
    } catch {
      // The HTML twin is an enhancement; the markdown alone is still a correct copy.
    }
    return true;
  };
  input.addEventListener('copy', (event) => {
    if (wholeTagSelected()) putTagOnClipboard(event);
  });
  input.addEventListener('cut', (event) => {
    if (!wholeTagSelected() || !isEditable(view) || !putTagOnClipboard(event)) return;
    const range = locate();
    label = '';
    input.value = '';
    dispose(true);
    if (range && range.from <= view.state.doc.length) view.dispatch({ selection: { anchor: range.from } });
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

/* ------------------------------------------------------------ insertion -- */

/**
 * Wraps the selection in a status tag, or drops a `STATUS` tag at the caret,
 * and opens the popover on it. `from`/`to` default to the main selection; the
 * slash menu passes the range of its trigger text instead.
 *
 * Selected text becomes the label (line breaks collapsed — a badge is one
 * line). The caret ends up just after the tag, so closing the popover leaves
 * the author typing where they were.
 */
export function insertStatus(view: EditorView, from?: number, to?: number): boolean {
  if (!isEditable(view)) return false;
  const range = view.state.selection.main;
  // Padding stays outside the tag, like every other inline format; a selection
  // of nothing but blanks has nothing to tag.
  const rawFrom = from ?? range.from;
  const rawTo = to ?? range.to;
  // The badge never takes a line's hidden marker (`## `, `- `, `> [!NOTE] `)
  // with it — a triple-clicked heading became `:status[## Heading]`, a
  // paragraph showing its `##` — nor a block that cannot hold one: across a
  // paragraph and a table, one badge swallowed the table's markdown. One badge
  // per prose block, on its visible text.
  const spans = rawFrom < rawTo ? visibleBlocks(view.state, rawFrom, rawTo) : [{ from: rawFrom, to: rawTo }];
  if (spans.length === 0) return false;
  const changes: { from: number; to: number; insert: string }[] = [];
  for (const span of spans) {
    const picked = view.state.doc.sliceString(span.from, span.to);
    if (picked !== '' && !/\S/.test(picked)) continue;
    // The span the selection covers or crosses (`==word==`, `**x**`, a badge)
    // is taken whole, markers and all — see `statusTarget` in format.ts. Offsets
    // are worked out on the touched lines only, so a long page costs nothing.
    const first = view.state.doc.lineAt(span.from);
    const last = view.state.doc.lineAt(span.to);
    const window = view.state.doc.sliceString(first.from, last.to);
    let start = span.from;
    let end = span.to;
    let selected = '';
    if (picked !== '') {
      const target = statusTarget(window, span.from - first.from, span.to - first.from);
      start = first.from + target.from;
      end = first.from + target.to;
      selected = cleanStatusLabel(target.label);
    }
    const label = selected || t('statusTag.defaultText');
    // `::status[…]` (right after a colon, «Owner:») is no badge to Reading at all.
    const glue = start > 0 && view.state.doc.sliceString(start - 1, start) === ':' ? ' ' : '';
    changes.push({ from: start, to: end, insert: glue + serializeStatus(label, 'grey') });
  }
  if (changes.length === 0) return false;
  const set = view.state.changes(changes);
  const firstChange = changes[0];
  const start = set.mapPos(firstChange.from, -1);
  const glue = firstChange.insert.startsWith(' ') ? ' ' : '';
  view.dispatch({
    changes: set,
    selection: { anchor: start + firstChange.insert.length },
    scrollIntoView: true,
    userEvent: 'input.status',
  });
  view.focus();
  openStatusPopover(view, start + glue.length);
  return true;
}
