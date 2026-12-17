/**
 * The image panel — description, size, delete — independent of where the image
 * lives. The page text (widgets.tsx, a picture alone on its line) and an open
 * table cell (table/ui/cell-image.ts, a picture in the middle of a cell's text)
 * pass what the image says now and what to do with the answer; the panel, its
 * keys and how it goes away are shared.
 *
 * Two entry points: `openImagePanel` hands over the new description and size,
 * `openImageSourcePanel` works on the image's Markdown (`![alt](src)` or
 * `<img … width>`) and hands back the Markdown to write, or null for "delete".
 */
import { t } from './i18n';
import { createIcon } from './icons';
import { formatLinkTarget } from './paths';

function escapeMarkdownAlt(value: string): string {
  return value.replace(/\\/g, '\\\\').replace(/]/g, '\\]');
}

function escapeHtmlAttribute(value: string): string {
  return value
    .replace(/&/g, '&amp;')
    .replace(/"/g, '&quot;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;');
}

/** Sizes the editor knows how to draw: whole pixels, or a share of the width as the panel offers. */
const SAFE_WIDTH = /^(?:\d{1,4}(?:px)?|(?:[1-9]|[1-9]\d|100)%)$/;

/** A destination Markdown can read: raw spaces and brackets need the angle form, an already wrapped one stays. */
function markdownTarget(src: string): string {
  return /^<[^>]*>$/.test(src) ? src : formatLinkTarget(src);
}

/**
 * `![alt](src)`, or `<img …>` when a size is set. `title` is the Markdown title as written (`"Name"`),
 * kept when given. A width outside the safe forms is dropped rather than written into an attribute.
 */
export function imageSource(alt: string, src: string, width?: string, title?: string): string {
  const safe = width && SAFE_WIDTH.test(width) ? width : undefined;
  if (!safe) return `![${escapeMarkdownAlt(alt)}](${markdownTarget(src)}${title ? ` ${title}` : ''})`;
  const plain = src.replace(/^<([^>]*)>$/, '$1');
  const titleAttr = title ? ` title="${escapeHtmlAttribute(title.slice(1, -1))}"` : '';
  return `<img src="${escapeHtmlAttribute(plain)}" alt="${escapeHtmlAttribute(alt)}"${titleAttr} width="${safe}">`;
}

const MARKDOWN_IMAGE = /^!\[((?:\\.|[^\]\\])*)\]\((<[^>]*>|[^)\s]*)(?:\s+("[^"]*"|'[^']*'))?\)$/;
const HTML_IMAGE = /^<img\b([^>]*?)\/?>$/i;

function decodeHtmlAttribute(value: string): string {
  return value.replace(/&quot;/g, '"').replace(/&#39;|&apos;/g, "'").replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&amp;/g, '&');
}

function htmlAttribute(attrs: string, name: string): string | undefined {
  const match = new RegExp(`\\b${name}\\s*=\\s*(?:"([^"]*)"|'([^']*)'|([^\\s>]+))`, 'i').exec(attrs);
  return match ? decodeHtmlAttribute(match[1] ?? match[2] ?? match[3]) : undefined;
}

/** What an image's Markdown says, undone from `imageSource`'s escapes; null when it is no image. */
export function parseImageSource(source: string): { alt: string; src: string; width?: string; title?: string } | null {
  const markdown = MARKDOWN_IMAGE.exec(source);
  if (markdown) return { alt: markdown[1].replace(/\\(.)/g, '$1'), src: markdown[2], ...(markdown[3] ? { title: markdown[3] } : {}) };
  const html = HTML_IMAGE.exec(source);
  if (!html) return null;
  const src = htmlAttribute(html[1], 'src');
  if (src === undefined) return null;
  const width = htmlAttribute(html[1], 'width');
  const title = htmlAttribute(html[1], 'title');
  return {
    alt: htmlAttribute(html[1], 'alt') ?? '',
    src,
    ...(width ? { width } : {}),
    ...(title ? { title: `"${title.replace(/"/g, '')}"` } : {}),
  };
}

export type ImagePanelClose = 'save' | 'remove' | 'cancel' | 'escape' | 'outside' | 'scroll' | 'detached';

export interface ImagePanelOptions {
  /** The picture the panel hangs below; its scrolling or removal closes the panel. */
  anchor: HTMLElement;
  alt: string;
  /** Kept as is; only shown through the alt and the size. */
  src: string;
  width?: string;
  onSave(next: { alt: string; width?: string }): void;
  onRemove(): void;
  /** Always once, after the panel is gone (and after `onSave` / `onRemove`). */
  onClose?(reason: ImagePanelClose): void;
  /** One more button next to Delete (the cell's «Markdown»): it closes the panel first. */
  extraAction?: { label: string; title?: string; onClick(): void };
}

export interface ImagePanelHandle {
  close(): void;
}

let activeImagePanel: { anchor: HTMLElement; close: (reason: ImagePanelClose) => void } | null = null;

/** Closes the panel hanging below `anchor`, if that is the open one (the widget is being torn down). */
export function closeImagePanelFor(anchor: HTMLElement): void {
  if (activeImagePanel?.anchor === anchor) activeImagePanel.close('detached');
}

export function openImagePanel({ anchor, alt, src: _src, width, onSave, onRemove, onClose, extraAction }: ImagePanelOptions): ImagePanelHandle {
  activeImagePanel?.close('cancel');
  const panel = document.createElement('div');
  panel.className = 'folio-image-editor';
  panel.setAttribute('role', 'dialog');
  panel.setAttribute('aria-label', t('image.edit'));

  const descriptionLabel = document.createElement('label');
  descriptionLabel.textContent = t('image.description');
  const description = document.createElement('input');
  description.type = 'text';
  description.value = alt;
  description.placeholder = t('image.descriptionPlaceholder');
  descriptionLabel.appendChild(description);

  const sizeLabel = document.createElement('label');
  sizeLabel.textContent = t('image.size');
  const size = document.createElement('select');
  const sizes: Array<[string, string]> = [
    ['', t('image.sizeAuto')],
    ['25%', '25%'],
    ['50%', '50%'],
    ['75%', '75%'],
    ['100%', '100%'],
  ];
  // A size written by hand (`width="240"` in a cell) is kept, not silently reset by saving the description.
  if (width && !sizes.some(([value]) => value === width)) sizes.push([width, /^\d+$/.test(width) ? `${width} px` : width]);
  for (const [value, label] of sizes) {
    const option = document.createElement('option');
    option.value = value;
    option.textContent = label;
    option.selected = value === (width ?? '');
    size.appendChild(option);
  }
  sizeLabel.appendChild(size);

  const actions = document.createElement('div');
  actions.className = 'folio-image-editor__actions';
  const cancel = document.createElement('button');
  cancel.type = 'button';
  cancel.textContent = t('image.cancel');
  const save = document.createElement('button');
  save.type = 'button';
  save.className = 'folio-image-editor__save';
  save.textContent = t('image.save');
  const remove = document.createElement('button');
  remove.type = 'button';
  remove.className = 'folio-image-editor__delete';
  remove.title = t('image.deleteTitle');
  remove.append(createIcon('trash'), document.createTextNode(t('image.delete')));
  actions.append(remove);
  let extra: HTMLButtonElement | null = null;
  if (extraAction) {
    extra = document.createElement('button');
    extra.type = 'button';
    extra.className = 'folio-image-editor__extra';
    extra.textContent = extraAction.label;
    if (extraAction.title) extra.title = extraAction.title;
    actions.append(extra);
  }
  actions.append(cancel, save);
  panel.append(descriptionLabel, sizeLabel, actions);

  const dismiss = new AbortController();
  let closed = false;
  const close = (reason: ImagePanelClose) => {
    if (closed) return;
    closed = true;
    dismiss.abort();
    panel.remove();
    if (activeImagePanel?.close === close) activeImagePanel = null;
    onClose?.(reason);
  };
  activeImagePanel = { anchor, close };
  cancel.addEventListener('click', () => close('cancel'));
  panel.addEventListener('keydown', (event) => {
    if (event.key === 'Escape') close('escape');
  });
  extra?.addEventListener('click', () => {
    close('cancel');
    extraAction?.onClick();
  });
  remove.addEventListener('click', () => {
    try {
      onRemove();
    } finally {
      close('remove');
    }
  });
  save.addEventListener('click', () => {
    try {
      onSave({ alt: description.value, width: size.value || undefined });
    } finally {
      close('save');
    }
  });

  document.body.appendChild(panel);
  const rect = anchor.getBoundingClientRect();
  const panelRect = panel.getBoundingClientRect();
  panel.style.left = `${Math.max(12, Math.min(rect.left, window.innerWidth - panelRect.width - 12))}px`;
  panel.style.top = `${Math.max(12, Math.min(rect.bottom + 8, window.innerHeight - panelRect.height - 12))}px`;

  // Close before an outside press reaches its target, without consuming the press.
  const dismissOptions = { capture: true, signal: dismiss.signal };
  document.addEventListener('pointerdown', (event) => {
    if (event.target instanceof Node && !panel.contains(event.target)) close('outside');
  }, dismissOptions);
  // The panel is fixed to the viewport, so an ancestor's scroll can move its anchor away.
  document.addEventListener('scroll', (event) => {
    if (event.target instanceof Node && event.target.contains(anchor)) close('scroll');
  }, dismissOptions);

  description.focus({ preventScroll: true });
  description.select();
  return { close: () => close('cancel') };
}

export interface ImageSourcePanelOptions {
  anchor: HTMLElement;
  /** The image's Markdown as written (`![alt](src)` or `<img …>`). */
  source: string;
  /** The Markdown to write over `source`, or null to delete the image. */
  onApply(next: string | null): void;
  onClose?(reason: ImagePanelClose): void;
  extraAction?: ImagePanelOptions['extraAction'];
}

/** The panel over an image's Markdown; null when `source` is no image this panel can read. */
export function openImageSourcePanel({ anchor, source, onApply, onClose, extraAction }: ImageSourcePanelOptions): ImagePanelHandle | null {
  const parsed = parseImageSource(source);
  if (!parsed) return null;
  return openImagePanel({
    anchor,
    alt: parsed.alt,
    src: parsed.src,
    width: parsed.width,
    onSave: (next) => onApply(imageSource(next.alt, parsed.src, next.width, parsed.title)),
    onRemove: () => onApply(null),
    onClose,
    extraAction,
  });
}
