/**
 * The editable field of a cell (stage 4, step 6): the contenteditable that opens
 * in place of a cell's content, and the maps between its DOM and the cell's
 * markdown (caret offsets, stray nodes, the text the field holds). Not the
 * session that edits through it; that stays in `session.ts`.
 */
import {
  BULLET,
  TASK_OPEN,
  cellRawToText,
  displayToRawOffset,
  imageAsOne,
  parseCellLine,
  parseInlineTree,
  visibleLength,
  type ImageLength,
  type InlineNode,
} from '../model/gfm-table';
import { serializeStatus } from '@shared/status';
import { wrapFlush } from '@shared/flushMarkers';
import { renderCell, type CellImages } from './inline';
import { CELL_IMAGE_EVENT, type CellImageDetail } from './cell-image';

/**
 * Fired on the field each time its text changed by any route: typing (once a
 * composition is over, never in the middle of one), `setRangeText`, assigning
 * `value`. What writing a cell on every keystroke listens to (`session.ts`).
 */
export const CELL_VALUE_CHANGED = 'cell-value-changed';

const composing = new WeakSet<HTMLElement>();

/** True while an IME composition is open in the field. */
export function isFieldComposing(field: HTMLElement): boolean {
  return composing.has(field);
}

/** The line the caret sits on, as offsets into `value`. */
export function lineAround(value: string, caret: number): { from: number; to: number; text: string } {
  const from = value.lastIndexOf('\n', Math.max(0, caret - 1)) + 1;
  const next = value.indexOf('\n', caret);
  const to = next === -1 ? value.length : next;
  return { from, to, text: value.slice(from, to) };
}

/** Visible-character offset inside an inline-markdown source string. */
function rawToDisplayOffset(raw: string, rawOffset: number, image?: ImageLength): number {
  const wanted = Math.max(0, Math.min(rawOffset, raw.length));
  let visible = 0;
  const find = (nodes: readonly InlineNode[]): number | null => {
    for (const span of nodes) {
      if (wanted >= span.to) {
        visible += visibleLength(span, image);
        continue;
      }
      if (wanted <= span.from) return visible;
      if (span.children) {
        // On the opening marker: before the text; on the closing one: after it.
        if (wanted <= span.contentFrom) return visible;
        if (wanted >= span.contentTo) return visible + visibleLength(span, image);
        return find(span.children);
      }
      // A picture has no inside: a point within its source is before it or after it.
      if (span.type === 'image' && image && image(span) !== span.text.length) return visible + image(span);
      const source = raw.slice(span.from, span.to);
      const contentAt = source.indexOf(span.text);
      const inside = Math.max(0, wanted - span.from - Math.max(0, contentAt));
      return visible + Math.min(inside, span.text.length);
    }
    return null;
  };
  return find(parseInlineTree(raw, true)) ?? visible;
}

/** A picture of the open cell: one character of the field's text, with no text node of its own. */
const isPicture = (node: Node): boolean => node instanceof HTMLElement && node.dataset.imageSource !== undefined;

/** Boundary at a visible offset, for restoring a rich-cell caret: in a text node, or beside a picture. */
function domPointAt(host: HTMLElement, offset: number): { node: Node; offset: number } {
  const walker = host.ownerDocument.createTreeWalker(host, NodeFilter.SHOW_TEXT | NodeFilter.SHOW_ELEMENT);
  let left = Math.max(0, offset);
  let node = walker.nextNode();
  while (node) {
    if (isPicture(node)) {
      const parent = node.parentNode!;
      if (left <= 1) return { node: parent, offset: Array.prototype.indexOf.call(parent.childNodes, node) + left };
      left -= 1;
    } else if (node.nodeType === Node.TEXT_NODE) {
      const length = node.textContent?.length ?? 0;
      if (left <= length) return { node, offset: left };
      left -= length;
    }
    node = walker.nextNode();
  }
  return { node: host, offset: host.childNodes.length };
}

/** How many characters of the field's text lie before a DOM boundary inside `host`: text, and one for each picture. */
function displayOffsetIn(host: HTMLElement, node: Node, offset: number): number {
  const doc = host.ownerDocument;
  const boundary = doc.createRange();
  boundary.setStart(node, offset);
  boundary.collapse(true);
  const walker = doc.createTreeWalker(host, NodeFilter.SHOW_TEXT | NodeFilter.SHOW_ELEMENT);
  let seen = 0;
  for (let current = walker.nextNode(); current; current = walker.nextNode()) {
    if (isPicture(current)) {
      const parent = current.parentNode!;
      // Before the boundary when the point right after the picture is not past it.
      if (boundary.comparePoint(parent, Array.prototype.indexOf.call(parent.childNodes, current) + 1) <= 0) seen += 1;
      else break;
    } else if (current.nodeType === Node.TEXT_NODE) {
      const length = current.textContent?.length ?? 0;
      if (current === node) return seen + Math.min(offset, length);
      if (boundary.comparePoint(current, length) <= 0) seen += length;
      else break;
    }
  }
  return seen;
}

/** Markdown produced by the semantic inline DOM used inside an edited cell. */
export function inlineSource(node: Node): string {
  if (node.nodeType === Node.TEXT_NODE) return node.textContent ?? '';
  if (!(node instanceof HTMLElement)) return '';
  if (node.dataset.imageSource !== undefined) return node.dataset.imageSource;
  // A picture whose data was dropped on the way (a drag and drop copies the element only): written as plain markdown.
  if (node instanceof HTMLImageElement) return `![${node.alt}](${node.dataset.imageTarget ?? node.getAttribute('src') ?? ''})`;
  const inner = Array.from(node.childNodes, inlineSource).join('');
  if (node.classList.contains('cm-md-link')) return `[${inner}](${node.dataset.target ?? 'url'})`;
  // Underline and highlight are drawn as classed spans (`INLINE_CLASSES`), not
  // as `<ins>`/`<mark>` elements, so they are read back by class — without
  // this the first keystroke in a cell silently dropped them. A blank at the
  // edge of the text stays outside the markers (`++ x++` is not an underline).
  if (node.classList.contains('cm-md-ins') || node.classList.contains('cm-md-mark')) {
    const [, lead, body, trail] = /^(\s*)([\s\S]*?)(\s*)$/.exec(inner) ?? ['', '', inner, ''];
    if (!body) return inner;
    if (node.classList.contains('cm-md-ins')) return `${lead}++${body}++${trail}`;
    return node.dataset.color ? `${lead}==${body}=={.${node.dataset.color}}${trail}` : `${lead}==${body}==${trail}`;
  }
  if (node.classList.contains('folio-status')) {
    const color = [...node.classList].find((c) => c.startsWith('folio-status--'))?.slice('folio-status--'.length);
    return inner.trim() === '' ? '' : serializeStatus(inner, color);
  }
  switch (node.tagName) {
    case 'STRONG':
    case 'B':
      return wrapFlush('**', inner);
    case 'EM':
    case 'I':
      return wrapFlush('*', inner);
    case 'DEL':
    case 'S':
      return wrapFlush('~~', inner);
    case 'CODE':
      return wrapFlush('`', inner);
    case 'INS':
    case 'U':
      // Written as `++…++` (format.ts) — a legacy `<ins>` cell comes out in
      // the markdown form the first time it is edited.
      return `++${inner}++`;
    case 'MARK':
      // Written back as `==…==` (format.ts) — a legacy `<mark>` cell comes out
      // in the markdown form the first time it is edited.
      return node.dataset.color ? `==${inner}=={.${node.dataset.color}}` : `==${inner}==`;
    default:
      return inner;
  }
}

/** A line's own structural children: the task box, the text span, a nested list. Anything else in there was put by the browser. */
const LINE_PARTS = new Set(['cm-md-cell-text', 'cm-md-cell-check', 'cm-md-cell-list', 'cm-md-cell-line']);

function isStrayNode(node: Node): boolean {
  if (!(node instanceof HTMLElement)) return node.nodeType === Node.TEXT_NODE;
  for (const cls of LINE_PARTS) if (node.classList.contains(cls)) return false;
  return true;
}

/**
 * Chrome drops an inline element the moment its last character is deleted:
 * backspace a cell's text down to nothing and the `.cm-md-cell-text` span is
 * GONE, so everything typed next lands straight in the line element — where
 * `editableCellText` never looked. The model kept saying "" while the line
 * plainly showed the text; the owner, 24.09.2026: "I typed text, pressed Enter —
 * everything was gone from the cell", and "(( in a table sometimes does not fire" was the
 * same thing seen from the emoji dropdown (it reads the same `value`).
 *
 * Called before every read-back: rebuilds the span where the browser removed
 * it and moves stray nodes — of a line, or of the root between lines — into
 * the span they belong to, keeping the caret on the very node it was in.
 */
function adoptStrayNodes(rich: HTMLElement): void {
  const doc = rich.ownerDocument;
  const selection = doc.getSelection();
  const saved =
    selection && selection.rangeCount > 0 && rich.contains(selection.anchorNode) && rich.contains(selection.focusNode)
      ? {
          anchor: selection.anchorNode!,
          anchorOffset: selection.anchorOffset,
          focus: selection.focusNode!,
          focusOffset: selection.focusOffset,
        }
      : null;
  let touched: HTMLElement | null = null;

  const textOf = (line: HTMLElement): HTMLElement => {
    let text = Array.from(line.children).find((child) => child.classList.contains('cm-md-cell-text')) as
      | HTMLElement
      | undefined;
    if (!text) {
      text = doc.createElement('span');
      text.className = 'cm-md-cell-text';
      const check = Array.from(line.children).find((child) => child.classList.contains('cm-md-cell-check'));
      if (check) check.after(text);
      else line.prepend(text);
    }
    return text;
  };

  const adopt = (line: HTMLElement, strays: Node[]) => {
    if (strays.length === 0) return;
    const text = textOf(line);
    const before = strays.filter((node) => text.compareDocumentPosition(node) & Node.DOCUMENT_POSITION_PRECEDING);
    const after = strays.filter((node) => !before.includes(node));
    text.prepend(...before);
    text.append(...after);
    touched = text;
  };

  for (const line of Array.from(rich.querySelectorAll<HTMLElement>('.cm-md-cell-line'))) {
    adopt(line, Array.from(line.childNodes).filter(isStrayNode));
  }
  // Root-level leftovers go to the line they sit next to — after the line
  // above them, or into the first line when nothing precedes them.
  const rootStrays = Array.from(rich.childNodes).filter(isStrayNode);
  if (rootStrays.length > 0) {
    const lines = Array.from(rich.querySelectorAll<HTMLElement>('.cm-md-cell-line'));
    if (lines.length > 0) {
      for (const node of rootStrays) {
        const above = lines.filter((line) => line.compareDocumentPosition(node) & Node.DOCUMENT_POSITION_FOLLOWING).pop();
        adopt(above ?? lines[0], [node]);
      }
    }
  }

  if (!touched || !saved || !selection) return;
  try {
    if (saved.anchor.nodeType === Node.TEXT_NODE && saved.focus.nodeType === Node.TEXT_NODE) {
      selection.setBaseAndExtent(saved.anchor, saved.anchorOffset, saved.focus, saved.focusOffset);
    } else {
      const range = doc.createRange();
      range.selectNodeContents(touched);
      range.collapse(false);
      selection.removeAllRanges();
      selection.addRange(range);
    }
  } catch {
    /* a node the browser has since discarded — the next keystroke re-reads the caret anyway */
  }
}

/** Turn the rich cell DOM back into the same plain text the old textarea held. */
function editableCellText(field: HTMLElement): string {
  const lines = Array.from(field.querySelectorAll<HTMLElement>('.cm-md-cell-line'));
  if (lines.length === 0) return field.textContent ?? '';
  return lines
    .map((line) => {
      const text = line.querySelector<HTMLElement>('.cm-md-cell-text');
      // No span at all (see `adoptStrayNodes`): the line's own text nodes are
      // the next best thing — never silently "".
      const rendered = text
        ? Array.from(text.childNodes, inlineSource).join('')
        : Array.from(line.childNodes)
            .filter((node) => node.nodeType === Node.TEXT_NODE)
            .map((node) => node.textContent ?? '')
            .join('');
      const body = text?.dataset.empty === 'true' && rendered === ' ' ? '' : rendered;
      const indent = '  '.repeat(Number(line.dataset.indent ?? 0));
      switch (line.dataset.kind) {
        case 'bullet':
          return `${indent}${BULLET}${body}`;
        case 'ordered':
          return `${indent}${line.dataset.marker || '1. '}${body}`;
        case 'task': {
          const checked = line.querySelector<HTMLInputElement>('.cm-md-cell-check')?.checked;
          return `${indent}${checked ? '[x] ' : TASK_OPEN}${body}`;
        }
        case 'heading1':
        case 'heading2':
        case 'heading3':
        case 'quote':
          // `renderCell` draws these as real `<h1>`-`<h3>` elements with no
          // visible `#` — without the marker, a keystroke on any other line
          // (which reruns this whole read-back) silently downgrades the
          // heading to a plain paragraph the next time the cell commits.
          return `${line.dataset.marker ?? ''}${body}`;
        default:
          return body;
      }
    })
    .join('\n');
}

/** The image length a line of the field was drawn with (see `CellImages`); undefined: images are their markdown. */
type LineImageLength = (line: number) => ImageLength | undefined;

/** Raw-text offset represented by one DOM selection endpoint. */
function rawOffsetAtDom(field: HTMLElement, value: string, node: Node, offset: number, imageLen: LineImageLength): number {
  const element = node.nodeType === Node.ELEMENT_NODE ? (node as Element) : node.parentElement;
  const line = element?.closest<HTMLElement>('.cm-md-cell-line');
  const sourceLines = value.split('\n');
  if (!line || !field.contains(line)) return offset <= 0 ? 0 : value.length;
  const index = Number(line.dataset.line ?? 0);
  const source = sourceLines[index] ?? '';
  const parsed = parseCellLine(source);
  let base = 0;
  for (let i = 0; i < index; i++) base += (sourceLines[i]?.length ?? 0) + 1;
  const text = line.querySelector<HTMLElement>('.cm-md-cell-text');
  if (!text || !text.contains(node)) return base + parsed.marker.length;
  const sourceElement = element?.closest<HTMLElement>('[data-source-from]');
  // An element that holds other formatted elements (`**++x++**`) has no single
  // "text starts here" offset: those go through the whole-text mapping below.
  if (
    sourceElement &&
    text.contains(sourceElement) &&
    !sourceElement.querySelector('[data-source-from], [data-image-source]')
  ) {
    const spanFrom = Number(sourceElement.dataset.sourceFrom ?? 0);
    const spanTo = Number(sourceElement.dataset.sourceTo ?? spanFrom);
    const chunk = parsed.text.slice(spanFrom, spanTo);
    const visible = sourceElement.textContent ?? '';
    const contentStart = Math.max(0, chunk.indexOf(visible));
    const range = field.ownerDocument.createRange();
    range.selectNodeContents(sourceElement);
    try {
      range.setEnd(node, offset);
      return base + parsed.marker.length + spanFrom + contentStart + range.toString().length;
    } catch {
      return base + parsed.marker.length + spanFrom + contentStart;
    }
  }
  let shown: number;
  try {
    shown = displayOffsetIn(text, node, offset);
  } catch {
    return base + source.length;
  }
  return base + parsed.marker.length + displayToRawOffset(parsed.text, shown, imageLen(index), true);
}

/** DOM selection endpoint represented by a raw-text offset. */
function domPointAtRaw(
  field: HTMLElement,
  value: string,
  rawOffset: number,
  imageLen: LineImageLength,
): { node: Node; offset: number } {
  const lines = value.split('\n');
  const wanted = Math.max(0, Math.min(rawOffset, value.length));
  let base = 0;
  let index = 0;
  for (; index < lines.length - 1; index++) {
    const end = base + lines[index].length;
    if (wanted <= end) break;
    base = end + 1;
  }
  const source = lines[index] ?? '';
  const parsed = parseCellLine(source);
  const inside = Math.max(0, wanted - base - parsed.marker.length);
  const text = field.querySelector<HTMLElement>(`.cm-md-cell-line[data-line="${index}"] .cm-md-cell-text`);
  return text ? domPointAt(text, rawToDisplayOffset(parsed.text, inside, imageLen(index))) : { node: field, offset: 0 };
}

/**
 * A contenteditable cell with the value/selection API the former textarea
 * exposed. The table code and its keyboard/emoji/formatting helpers keep one
 * markdown model, while the author sees semantic bold, highlight, links and
 * lists instead of their storage markers.
 */
export function createCellInput(
  raw: string,
  row: number,
  col: number,
  /** Given, the cell's images show as pictures (one character each); absent, as their markdown. */
  resolveSrc?: (src: string) => string,
): HTMLTextAreaElement {
  const rich = document.createElement('div');
  rich.className = 'cm-md-cellinput';
  rich.contentEditable = 'true';
  rich.tabIndex = 0;
  rich.spellcheck = true;
  rich.setAttribute('role', 'textbox');
  rich.setAttribute('aria-multiline', 'true');

  const field = rich as unknown as HTMLTextAreaElement;
  let value = cellRawToText(raw);
  let storedFrom = 0;
  let storedTo = 0;
  let ignoreSyntheticInput = false;
  /**
   * The picture whose markdown is shown instead (clicked on, to edit its alt or
   * width): the line and the image's start in that line's text. Everything else
   * is a picture. Dropped as soon as the selection leaves the markdown.
   */
  let revealed: { line: number; from: number } | null = null;
  const unreveal = () => {
    revealed = null;
    rich.ownerDocument.removeEventListener('selectionchange', concealImage);
  };
  const imageLen: LineImageLength = (line) =>
    resolveSrc
      ? (node) => (revealed && revealed.line === line && revealed.from === node.from ? node.text.length : imageAsOne(node))
      : undefined;
  const images: CellImages | undefined = resolveSrc
    ? { resolveSrc, atomic: true, revealed: (line, from) => revealed?.line === line && revealed.from === from }
    : undefined;

  const render = () => {
    rich.replaceChildren();
    const isBlank = value === '';
    // Unlike the commit serializer, the editing surface must preserve a blank
    // first/last line: that is where the caret lives immediately after Enter.
    renderCell(rich, isBlank ? ' ' : value.split('\n').join('<br>'), row, col, () => undefined, true, images);
    if (isBlank) {
      // `renderCell` takes this substitute space as real text (it is not the
      // empty string), so it never gets `renderInline`'s own `data-empty`
      // placeholder tag the way a blank line made by Enter does. Tag it here
      // too — `reclaimPlaceholder` (below) is what a real keystroke needs to
      // find it and strip it back out instead of stranding it as a trailing
      // space in the caret's own line.
      const text = rich.querySelector<HTMLElement>('.cm-md-cell-text');
      if (text) text.dataset.empty = 'true';
    }
    rich.querySelectorAll<HTMLInputElement>('input').forEach((input) => {
      input.contentEditable = 'false';
      input.tabIndex = -1;
    });
  };

  /**
   * A line that opened blank carries one placeholder space so the browser has
   * somewhere to put the caret (`render`, `renderInline`) — marked
   * `data-empty="true"` either way. The caret lands *before* that space
   * (`domPointAtRaw` on an empty line resolves to offset 0), so the browser's
   * own native contenteditable typing inserts new characters ahead of it,
   * stranding the placeholder as a trailing space nobody typed. Harmless once
   * committed (`cellTextToRaw` trims every line), but it corrupts the raw
   * `value` this shim hands back for every keystroke in between — including
   * the very next Enter, which reads the line's text to decide whether it is
   * a list item to continue. Called once per real keystroke, before that text
   * is read back off the DOM: on the placeholder's first real content, it
   * removes exactly the one leftover space and un-tags the line so a
   * genuinely typed trailing space is never touched again after that.
   *
   * Rewriting a text node's content also collapses the browser's own
   * selection to its start, which would otherwise throw the caret from right
   * after what the author just typed back to the front of the line — so a
   * selection anchored in the node being trimmed is put back where it was
   * (clamped to the shorter length) rather than left to that default.
   */
  const reclaimPlaceholders = (): void => {
    const selection = rich.ownerDocument.getSelection();
    rich.querySelectorAll<HTMLElement>('.cm-md-cell-text[data-empty="true"]').forEach((span) => {
      if (span.textContent === ' ') return; // still genuinely empty
      let node: Node | null = span.lastChild;
      while (node && node.nodeType !== Node.TEXT_NODE) node = node.lastChild;
      delete span.dataset.empty;
      if (!node || !node.textContent?.endsWith(' ')) return;
      const restoreAt =
        selection && selection.isCollapsed && selection.anchorNode === node ? selection.anchorOffset : null;
      node.textContent = node.textContent.slice(0, -1);
      if (restoreAt === null || !selection) return;
      const range = rich.ownerDocument.createRange();
      range.setStart(node, Math.min(restoreAt, node.textContent.length));
      range.collapse(true);
      selection.removeAllRanges();
      selection.addRange(range);
    });
  };

  const readSelection = (): { from: number; to: number } => {
    const selection = rich.ownerDocument.getSelection();
    if (!selection || selection.rangeCount === 0 || !rich.contains(selection.anchorNode) || !rich.contains(selection.focusNode)) {
      return { from: storedFrom, to: storedTo };
    }
    const anchor = rawOffsetAtDom(rich, value, selection.anchorNode!, selection.anchorOffset, imageLen);
    const focus = rawOffsetAtDom(rich, value, selection.focusNode!, selection.focusOffset, imageLen);
    storedFrom = Math.min(anchor, focus);
    storedTo = Math.max(anchor, focus);
    return { from: storedFrom, to: storedTo };
  };

  const setSelection = (from: number, to: number) => {
    storedFrom = Math.max(0, Math.min(from, value.length));
    storedTo = Math.max(storedFrom, Math.min(to, value.length));
    const selection = rich.ownerDocument.getSelection();
    if (!selection || !rich.isConnected) return;
    const start = domPointAtRaw(rich, value, storedFrom, imageLen);
    const end = domPointAtRaw(rich, value, storedTo, imageLen);
    const range = rich.ownerDocument.createRange();
    try {
      range.setStart(start.node, start.offset);
      range.setEnd(end.node, end.offset);
      selection.removeAllRanges();
      selection.addRange(range);
    } catch {
      /* A concurrent render removed a boundary; the stored offsets still survive. */
    }
  };

  // Never in the middle of a composition: a listener that wrote the text away would end it.
  const notify = () => {
    if (!composing.has(rich)) rich.dispatchEvent(new Event(CELL_VALUE_CHANGED));
  };

  Object.defineProperty(field, 'value', {
    configurable: true,
    get: () => value,
    set: (next: string) => {
      unreveal();
      value = String(next);
      render();
      notify();
    },
  });
  Object.defineProperty(field, 'selectionStart', {
    configurable: true,
    get: () => readSelection().from,
    set: (next: number) => setSelection(next, readSelection().to),
  });
  Object.defineProperty(field, 'selectionEnd', {
    configurable: true,
    get: () => readSelection().to,
    set: (next: number) => setSelection(readSelection().from, next),
  });
  field.setSelectionRange = (from: number, to: number) => setSelection(from, to);
  field.select = () => setSelection(0, value.length);
  field.setRangeText = ((
    replacement: string,
    start?: number,
    end?: number,
    mode: SelectionMode = 'preserve',
  ) => {
    const before = readSelection();
    const from = start ?? before.from;
    const to = end ?? before.to;
    unreveal();
    value = value.slice(0, from) + replacement + value.slice(to);
    render();
    ignoreSyntheticInput = true;
    const insertedEnd = from + replacement.length;
    if (mode === 'select') setSelection(from, insertedEnd);
    else if (mode === 'start') setSelection(from, from);
    else if (mode === 'end') setSelection(insertedEnd, insertedEnd);
    else {
      const delta = replacement.length - (to - from);
      const map = (at: number) => (at <= from ? at : at >= to ? at + delta : insertedEnd);
      setSelection(map(before.from), map(before.to));
    }
    notify();
  }) as HTMLTextAreaElement['setRangeText'];

  // Native contenteditable input has already changed the semantic DOM. Read it
  // back without re-rendering, so the browser's caret remains exactly where it
  // landed; every programmatic edit above still goes through `render()`.
  /** Markdown of the text in `host` before a DOM boundary, read from the DOM alone. */
  const sourceBefore = (host: Node, node: Node, offset: number): string => {
    if (host === node) return Array.from(host.childNodes).slice(0, offset).map(inlineSource).join('');
    let out = '';
    for (const child of Array.from(host.childNodes)) {
      if (child === node) return out + (child.textContent ?? '').slice(0, offset);
      if (child.contains(node)) {
        const full = inlineSource(child);
        const inner = Array.from(child.childNodes, inlineSource).join('');
        return out + full.slice(0, inner ? Math.max(0, full.indexOf(inner)) : 0) + sourceBefore(child, node, offset);
      }
      out += inlineSource(child);
    }
    return out;
  };
  /** The raw offset of a DOM boundary, counted from what the DOM holds (`readSelection` counts by the parsed text instead). */
  const faithfulOffset = (node: Node, offset: number): number => {
    const element = node.nodeType === Node.ELEMENT_NODE ? (node as Element) : node.parentElement;
    const lineElement = element?.closest<HTMLElement>('.cm-md-cell-line');
    const text = lineElement?.querySelector<HTMLElement>('.cm-md-cell-text');
    if (!lineElement || !text || !text.contains(node)) return rawOffsetAtDom(rich, value, node, offset, imageLen);
    return lineStart(Number(lineElement.dataset.line ?? 0)) + sourceBefore(text, node, offset).length;
  };

  const readBack = () => {
    adoptStrayNodes(rich);
    reclaimPlaceholders();
    value = editableCellText(rich);
    if (picturesOutOfSync()) {
      // The caret is read from the DOM as it is (the maps would count the typed markdown as a picture), then the line is redrawn.
      const selection = rich.ownerDocument.getSelection();
      const at = (node: Node | null, offset: number, fallback: number) => (node ? faithfulOffset(node, offset) : fallback);
      if (selection && selection.rangeCount > 0 && rich.contains(selection.anchorNode) && rich.contains(selection.focusNode)) {
        const a = at(selection.anchorNode, selection.anchorOffset, storedFrom);
        const b = at(selection.focusNode, selection.focusOffset, storedTo);
        render();
        setSelection(Math.min(a, b), Math.max(a, b));
      } else render();
    } else readSelection();
    notify();
  };
  rich.addEventListener('input', (event) => {
    if (!event.isTrusted && ignoreSyntheticInput) {
      ignoreSyntheticInput = false;
      return;
    }
    ignoreSyntheticInput = false;
    // An input that is not part of a composition ends one a browser left open (no `compositionend` came).
    if (!(event as InputEvent).isComposing) composing.delete(rich);
    // An IME composition (the OS emoji panel, a dead key, a phone keyboard's
    // word under construction) owns the text node it is writing into: the
    // read-back above rewrites nodes (`reclaimPlaceholders` strips the
    // placeholder space out of the very node being composed), which cancels the
    // composition — the next update then starts a new one and the text lands
    // twice, an emoji in an empty cell as `😀😀`, "ab" as "aab". Until the
    // composition ends the model only READS the DOM; `compositionend` does the tidy-up.
    if ((event as InputEvent).isComposing) {
      value = editableCellText(rich);
      readSelection();
      return;
    }
    readBack();
  });
  /* ------------------------------------------------- pictures: reveal, copy -- */
  const lineStart = (line: number): number => {
    const lines = value.split('\n');
    let at = 0;
    for (let i = 0; i < line; i++) at += (lines[i]?.length ?? 0) + 1;
    return at + parseCellLine(lines[line] ?? '').marker.length;
  };
  const findImage = (nodes: readonly InlineNode[], from: number): InlineNode | null => {
    for (const node of nodes) {
      if (node.type === 'image' && node.from === from) return node;
      const inner = node.children ? findImage(node.children, from) : null;
      if (inner) return inner;
    }
    return null;
  };
  /** The images of a line of the current text, in order. */
  const imagesIn = (line: number): InlineNode[] => {
    const out: InlineNode[] = [];
    const walk = (nodes: readonly InlineNode[]) => {
      for (const node of nodes) {
        if (node.type === 'image') out.push(node);
        if (node.children) walk(node.children);
      }
    };
    walk(parseInlineTree(parseCellLine(value.split('\n')[line] ?? '').text, true));
    return out;
  };
  /**
   * Text typed by hand can complete (or break) an image: the DOM then holds the
   * markdown as plain text where the offset maps count a picture. True when a
   * line's images in the text and its pictures in the DOM disagree.
   */
  const picturesOutOfSync = (): boolean => {
    if (!resolveSrc) return false;
    if (!/!\[|<img/i.test(value) && !rich.querySelector('[data-image-source]')) return false;
    return value.split('\n').some((_, line) => {
      const lineElement = rich.querySelector<HTMLElement>(`.cm-md-cell-line[data-line="${line}"]`);
      const parsed = imagesIn(line).filter((node) => !(revealed && revealed.line === line && revealed.from === node.from));
      return parsed.length !== (lineElement?.querySelectorAll('[data-image-source]').length ?? 0);
    });
  };
  /** Puts the picture back once the selection has left its markdown (or the markdown is no longer an image). */
  function concealImage(): void {
    if (!revealed || composing.has(rich)) return;
    if (!rich.isConnected) {
      rich.ownerDocument.removeEventListener('selectionchange', concealImage);
      return;
    }
    const { from, to } = readSelection();
    const line = value.split('\n')[revealed.line] ?? '';
    const node = findImage(parseInlineTree(parseCellLine(line).text, true), revealed.from);
    const start = lineStart(revealed.line);
    const inside = node && from >= start + node.from && to <= start + node.to;
    if (inside) return;
    unreveal();
    // The markdown is plain text now when the image was broken by typing: nothing to redraw.
    if (node) {
      render();
      setSelection(from, to);
    }
  }
  rich.addEventListener('click', (event) => {
    const box = resolveSrc && event.target instanceof Element ? event.target.closest<HTMLElement>('.cm-md-cell-imgbox') : null;
    const lineElement = box?.closest<HTMLElement>('.cm-md-cell-line');
    if (!box || !lineElement || !rich.contains(box)) return;
    // Shift, Cmd and Ctrl belong to selecting and to the browser: only a plain click (panel) or Alt+click (Markdown) acts.
    if (event.shiftKey || event.metaKey || event.ctrlKey) return;
    const line = Number(lineElement.dataset.line ?? 0);
    // The picture's place among its line's pictures, looked up in the CURRENT text: after native typing its stored start is stale.
    const pictures = Array.from(lineElement.querySelectorAll('[data-image-source]'));
    const images = imagesIn(line).filter((node) => !(revealed && revealed.line === line && revealed.from === node.from));
    const image = images[pictures.indexOf(box)];
    if (!image) return;
    const from = image.from;
    const reveal = () => {
      revealed = { line, from };
      render();
      const end = lineStart(line) + from + image.text.length;
      setSelection(end, end);
      rich.ownerDocument.addEventListener('selectionchange', concealImage);
    };
    // A plain click asks the host for the image panel (`CELL_IMAGE_EVENT`); Alt+click, an upload still pending
    // and a host that does not answer show the Markdown instead.
    if (!event.altKey && !box.classList.contains('cm-md-cell-imgpending')) {
      const source = lineStart(line) + from;
      const ask = new CustomEvent<CellImageDetail>(CELL_IMAGE_EVENT, {
        cancelable: true,
        detail: { box, source: image.text, from: source, to: source + image.text.length, reveal },
      });
      if (!rich.dispatchEvent(ask)) return;
    }
    reveal();
  });
  // A range that holds a picture goes to the clipboard as its markdown; the browser would copy the <img> alone.
  const clip = (event: ClipboardEvent, cut: boolean) => {
    const selection = rich.ownerDocument.getSelection();
    if (!resolveSrc || !selection || selection.rangeCount === 0 || !event.clipboardData) return;
    const range = selection.getRangeAt(0);
    if (!Array.from(rich.querySelectorAll('.cm-md-cell-imgbox')).some((box) => range.intersectsNode(box))) return;
    const { from, to } = readSelection();
    if (from === to) return;
    event.clipboardData.setData('text/plain', value.slice(from, to));
    event.preventDefault();
    if (cut) field.setRangeText('', from, to, 'start');
  };
  // Dragging a range that holds a picture would carry the <img> alone (its markdown is lost on the way): not started.
  rich.addEventListener('dragstart', (event) => {
    const selection = rich.ownerDocument.getSelection();
    if (!resolveSrc || !selection || selection.rangeCount === 0) return;
    const range = selection.getRangeAt(0);
    const dragged = event.target instanceof Element && event.target.closest('[data-image-source]');
    if (dragged || Array.from(rich.querySelectorAll('[data-image-source]')).some((box) => range.intersectsNode(box))) event.preventDefault();
  });
  rich.addEventListener('copy', (event) => clip(event, false));
  rich.addEventListener('cut', (event) => clip(event, true));
  rich.addEventListener('compositionstart', () => composing.add(rich));
  rich.addEventListener('compositionend', () => {
    composing.delete(rich);
    readBack();
  });
  render();
  return field;
}
