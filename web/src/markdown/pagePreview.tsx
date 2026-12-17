/**
 * The page preview card shared by the editor (a CodeMirror hover tooltip) and
 * the Reading view (a floating card): loading (`/api/resolve` + `/api/pages/:id`,
 * wikilinks through the page's link index), the session-long cache, and the
 * card DOM (`cm-folio-preview*`, styled by pagePreview.css).
 *
 * Nothing here may throw into its host: every failure becomes a "not found"
 * card instead.
 */
import type { ReactNode } from 'react';
import type { PageDoc, PageMeta } from '@shared/contracts';
import { t } from '../editor/i18n';
import { createIcon } from '../editor/icons';
import { mountReact, unmountReact } from '../editor/react-host';
import { fetchPageLinks, wikilinkContextFromLinks } from './wikilinks';
import './pagePreview.css';

const PREVIEW_LINES = 15;
const CACHE_LIMIT = 50;

export interface LinkPreview {
  /** The page's id: what the card's "Open" button navigates to. */
  id: string;
  title: string;
  markdown: string;
  path: string;
}

/* ------------------------------------------------------------------ pure -- */

/** Drop the leading H1: the card shows the title itself, right above the body. */
export function stripLeadingHeading(markdown: string): string {
  return markdown.replace(/^\s*#[ \t]+[^\n]*\n?/, '');
}

export function firstLines(markdown: string, count = PREVIEW_LINES): string {
  const lines = markdown.split('\n');
  if (lines.length <= count) return markdown;
  return `${lines.slice(0, count).join('\n')}\n`;
}

/**
 * Whether this device can hover at all. A touch screen synthesises a hover on
 * tap, so the card would open over the very link the reader just tapped and sit
 * there until the next tap elsewhere — `(hover: none)` is the standard signal
 * for that pointer. Checked per hover rather than once at setup, so plugging a
 * mouse into a tablet brings previews back without reloading.
 */
export function hoverPreviewsSupported(): boolean {
  if (typeof window === 'undefined' || typeof window.matchMedia !== 'function') return true;
  return !window.matchMedia('(hover: none)').matches;
}

/** Insertion-ordered cache that drops its oldest entry past `limit`. */
export class LruCache<V> {
  private readonly entries = new Map<string, V>();

  constructor(private readonly limit: number) {}

  get size(): number {
    return this.entries.size;
  }

  has(key: string): boolean {
    return this.entries.has(key);
  }

  get(key: string): V | undefined {
    const value = this.entries.get(key);
    // Re-insert so recently used keys move to the young end.
    if (value !== undefined) {
      this.entries.delete(key);
      this.entries.set(key, value);
    }
    return value;
  }

  set(key: string, value: V): void {
    this.entries.delete(key);
    this.entries.set(key, value);
    while (this.entries.size > this.limit) {
      const oldest = this.entries.keys().next();
      if (oldest.done) break;
      this.entries.delete(oldest.value);
    }
  }

  delete(key: string): void {
    this.entries.delete(key);
  }

  keys(): string[] {
    return [...this.entries.keys()];
  }

  clear(): void {
    this.entries.clear();
  }
}

/** In-app URL of a page (the router's `/s/<space>/p/<id>`). */
export function pageUrl(space: string, id: string, hash = ''): string {
  return `/s/${encodeURIComponent(space)}/p/${encodeURIComponent(id)}${hash}`;
}

/* --------------------------------------------------------------- loading -- */

const previews = new LruCache<Promise<LinkPreview | null>>(CACHE_LIMIT);

export function clearPreviewCache(): void {
  previews.clear();
  idPreviews.clear();
}

async function load(space: string, path: string): Promise<LinkPreview | null> {
  const query = `space=${encodeURIComponent(space)}&path=${encodeURIComponent(path)}`;
  const resolved = await fetch(`/api/resolve?${query}`, { credentials: 'same-origin' });
  if (!resolved.ok) return null;
  const meta = (await resolved.json()) as PageMeta;
  if (!meta?.id) return null;

  const page = await fetch(`/api/pages/${encodeURIComponent(meta.id)}`, {
    credentials: 'same-origin',
  });
  if (!page.ok) return null;
  const doc = (await page.json()) as PageDoc;

  return {
    id: meta.id,
    title: meta.title || path,
    path: meta.path ?? path,
    markdown: firstLines(stripLeadingHeading(doc.markdown ?? '')),
  };
}

/** The preview of the page at a space-relative path (cached). */
export function preview(space: string, path: string): Promise<LinkPreview | null> {
  const key = `${space}\u0000${path}`;
  const cached = previews.get(key);
  if (cached) return cached;
  // A rejected request must not poison the entry forever, so failures memoise
  // as null and are retried after eviction.
  const pending = load(space, path).catch(() => null);
  previews.set(key, pending);
  return pending;
}

/** The page a wikilink resolves to (the server's index answers), or null. */
export async function resolveWikilinkPage(pageId: string, path: string, fragment: string | null): Promise<string | null> {
  const links = await fetchPageLinks(pageId);
  const hit = wikilinkContextFromLinks(links);
  if (hit.status !== 'ready') return null;
  const resolved = hit.resolve({ path, fragment, embed: false });
  return resolved?.state === 'page' ? resolved.pageId : null;
}

async function loadById(id: string): Promise<LinkPreview | null> {
  const page = await fetch(`/api/pages/${encodeURIComponent(id)}`, { credentials: 'same-origin' });
  if (!page.ok) return null;
  const doc = (await page.json()) as PageDoc & { title?: string; path?: string };
  return {
    id,
    title: doc.title || id,
    path: doc.path ?? '',
    markdown: firstLines(stripLeadingHeading(doc.markdown ?? '')),
  };
}

const idPreviews = new LruCache<Promise<LinkPreview | null>>(CACHE_LIMIT);

/** The preview of a page by id (cached); a miss is not remembered. */
export function previewById(id: string): Promise<LinkPreview | null> {
  const cached = idPreviews.get(id);
  if (cached) return cached;
  const pending = loadById(id).catch(() => null);
  idPreviews.set(id, pending);
  void pending.then((data) => {
    if (!data) idPreviews.delete(id);
  });
  return pending;
}

const wikilinkPreviews = new LruCache<Promise<LinkPreview | null>>(CACHE_LIMIT);

/** The preview of the page a wikilink in page `pageId` points at. */
export function wikilinkPreview(space: string, pageId: string, path: string, fragment: string | null): Promise<LinkPreview | null> {
  const key = `${space}\u0000${pageId}\u0000${path}\u0000${fragment ?? ''}`;
  const cached = wikilinkPreviews.get(key);
  if (cached) return cached;
  const pending = resolveWikilinkPage(pageId, path, fragment)
    .then((id) => (id ? previewById(id) : null))
    .catch(() => null);
  wikilinkPreviews.set(key, pending);
  // A link not indexed yet must not stay "not found" for the whole session.
  void pending.then((data) => {
    if (!data) wikilinkPreviews.delete(key);
  });
  return pending;
}

export function clearWikilinkPreviewCache(): void {
  wikilinkPreviews.clear();
  idPreviews.clear();
}

/* ------------------------------------------------------------------ card -- */

export function card(modifier: string): HTMLElement {
  const dom = document.createElement('div');
  dom.className = `cm-folio-preview ${modifier}`;
  return dom;
}

/** A small button for a card. It never takes focus, so the host keeps its caret. */
export function cardButton(label: string, onClick: () => void, icon?: 'externalLink' | 'pencil' | 'close'): HTMLButtonElement {
  const button = document.createElement('button');
  button.type = 'button';
  button.className = 'cm-folio-preview__btn';
  if (icon) {
    button.classList.add('cm-folio-preview__btn--icon');
    button.title = label;
    button.setAttribute('aria-label', label);
    button.appendChild(createIcon(icon));
  } else {
    button.textContent = label;
  }
  button.addEventListener('mousedown', (event) => event.preventDefault());
  button.addEventListener('click', (event) => {
    event.preventDefault();
    onClick();
  });
  return button;
}

export function cardHeader(text: string, buttons: Array<HTMLButtonElement> | HTMLButtonElement | null, textClass = 'cm-folio-preview__title'): HTMLElement {
  const row = document.createElement('div');
  row.className = 'cm-folio-preview__head';
  const title = document.createElement('div');
  title.className = textClass;
  title.textContent = text;
  title.title = text;
  row.appendChild(title);
  for (const button of Array.isArray(buttons) ? buttons : buttons ? [buttons] : []) row.appendChild(button);
  return row;
}

export interface PreviewCardOptions {
  load: () => Promise<LinkPreview | null>;
  /** The page's first lines, rendered; the host supplies its own router context. */
  body: (data: LinkPreview) => ReactNode;
  space: string;
  /** `#fragment` of a wikilink, carried to the page's URL. */
  hash?: string;
  /** "Open" was pressed. */
  onOpen: (data: LinkPreview) => void;
  /** The card's content changed size (loaded, or not found). */
  onSettled?: () => void;
  /** More buttons after the open buttons (edit / remove the link). */
  extraButtons?: () => HTMLButtonElement[];
}

/**
 * A card that shows "Loading…" and then the page: title, "Open" and "Open in
 * new tab" buttons, the rendered first lines.
 */
export function createPreviewCard(options: PreviewCardOptions): { dom: HTMLElement; destroy(): void } {
  const dom = card('cm-folio-preview--loading');
  dom.textContent = t('preview.loading');

  // Not `dom.isConnected`: a cached preview settles in a microtask, before the
  // host has attached the card, and that check dropped it for good.
  let destroyed = false;
  void options.load().then((data) => {
    if (destroyed) return;
    if (data) {
      dom.classList.remove('cm-folio-preview--loading');
      dom.replaceChildren();
      const open = cardButton(t('preview.open'), () => options.onOpen(data));
      const newTab = cardButton(
        t('preview.openNewTab'),
        () => window.open(pageUrl(options.space, data.id, options.hash ?? ''), '_blank', 'noopener'),
        'externalLink',
      );
      dom.appendChild(cardHeader(data.title, [open, newTab, ...(options.extraButtons?.() ?? [])]));
      const body = document.createElement('div');
      body.className = 'cm-folio-preview__body';
      dom.appendChild(body);
      mountReact(body, options.body(data));
    } else {
      dom.className = 'cm-folio-preview cm-folio-preview--missing';
      dom.textContent = t('preview.missing');
      // A link to a page that is not there is the one most in need of Edit and Remove.
      const extra = options.extraButtons?.() ?? [];
      if (extra.length > 0) dom.replaceChildren(cardHeader(t('preview.missing'), extra));
    }
    options.onSettled?.();
  });

  return {
    dom,
    destroy() {
      destroyed = true;
      const body = dom.querySelector<HTMLElement>('.cm-folio-preview__body');
      if (body) unmountReact(body);
    },
  };
}
