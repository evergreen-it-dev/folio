/**
 * Hover preview for internal page links in the Reading view: the same card the
 * editor shows (pagePreview.tsx), floated over the page.
 *
 * One delegated listener pair on the reading container. A card opens after a
 * short rest on a link, stays while the pointer moves onto it (a small grace
 * delay on leaving), and closes on leave, scroll, Escape, a click on the link
 * or when the view goes away.
 */
import { useEffect, useRef, type ReactNode, type RefObject } from 'react';
import {
  createPreviewCard,
  hoverPreviewsSupported,
  pageUrl,
  preview,
  previewById,
  type LinkPreview,
} from './pagePreview';

export const READING_PREVIEW_DELAY_MS = 400;
export const READING_PREVIEW_GRACE_MS = 150;
const GAP = 6;
const MARGIN = 8;
const NAV_PAGE = /^\/s\/([^/]+)\/p\/([^/#?]+)(#.*)?$/;

interface Target {
  space: string;
  hash: string;
  load: () => Promise<LinkPreview | null>;
  key: string;
}

/** What an anchor points at, or null for anything that is not an internal page (external, e-mail, tag, file, unresolved). */
export function previewTargetOf(anchor: HTMLAnchorElement, space: string): Target | null {
  const nav = anchor.getAttribute('data-folio-nav');
  if (nav) {
    const m = NAV_PAGE.exec(nav);
    if (!m) return null;
    try {
      const id = decodeURIComponent(m[2]);
      return { space: decodeURIComponent(m[1]), hash: m[3] ?? '', load: () => previewById(id), key: `nav:${nav}` };
    } catch {
      return null;
    }
  }
  const path = anchor.getAttribute('data-folio-link');
  if (path && (!anchor.hasAttribute('data-folio-file') || /\.mdx?$/i.test(path))) {
    return { space, hash: '', load: () => preview(space, path), key: `path:${path}` };
  }
  return null;
}

export interface ReadingPreviewOptions {
  /** False for a share guest, the public site, an embedded note, or a card's own body. */
  enabled: boolean;
  space: string;
  navigate: (url: string) => void;
  /** The page's first lines, rendered (with a router of its own: the card lives in <body>). */
  renderBody: (data: LinkPreview, space: string) => ReactNode;
  /** Changes when the view navigates: the card closes. */
  locationKey: string;
}

export function useReadingPreview(containerRef: RefObject<HTMLElement | null>, options: ReadingPreviewOptions): void {
  const { enabled, space, locationKey } = options;
  // Latest callbacks without re-attaching listeners on every render.
  const optionsRef = useRef({ navigate: options.navigate, renderBody: options.renderBody });
  useEffect(() => {
    optionsRef.current = { navigate: options.navigate, renderBody: options.renderBody };
  });
  useEffect(() => {
    const root = containerRef.current;
    if (!enabled || !root) return;
    if (root.closest('.cm-folio-preview')) return; // the editor's card renders a Markdown of its own

    let anchor: HTMLAnchorElement | null = null;
    let key = '';
    let cardEl: HTMLElement | null = null;
    let destroy: (() => void) | null = null;
    let showTimer: ReturnType<typeof setTimeout> | undefined;
    let hideTimer: ReturnType<typeof setTimeout> | undefined;

    const place = () => {
      if (!cardEl || !anchor) return;
      const rect = anchor.getBoundingClientRect();
      const w = cardEl.offsetWidth;
      const h = cardEl.offsetHeight;
      let top = rect.top - h - GAP;
      if (top < MARGIN) top = rect.bottom + GAP; // no room above
      top = Math.max(MARGIN, Math.min(top, window.innerHeight - h - MARGIN));
      const left = Math.max(MARGIN, Math.min(rect.left, window.innerWidth - w - MARGIN));
      cardEl.style.top = `${top}px`;
      cardEl.style.left = `${left}px`;
    };

    const close = () => {
      clearTimeout(showTimer);
      clearTimeout(hideTimer);
      destroy?.();
      cardEl?.remove();
      cardEl = null;
      destroy = null;
      anchor = null;
      key = '';
    };

    const scheduleClose = () => {
      clearTimeout(showTimer);
      clearTimeout(hideTimer);
      hideTimer = setTimeout(close, READING_PREVIEW_GRACE_MS);
    };

    const show = (target: Target, el: HTMLAnchorElement) => {
      close();
      anchor = el;
      key = target.key;
      const created = createPreviewCard({
        space: target.space,
        hash: target.hash,
        load: target.load,
        body: (data) => optionsRef.current.renderBody(data, target.space),
        onOpen: (data) => {
          close();
          optionsRef.current.navigate(pageUrl(target.space, data.id, target.hash));
        },
        onSettled: place,
      });
      cardEl = created.dom;
      // The body renders after the data settles (React), so the card keeps growing past `onSettled`:
      // re-place on every size change, or a card placed above while "Loading…" grew down over its link.
      const resize = typeof ResizeObserver === 'undefined' ? null : new ResizeObserver(() => place());
      resize?.observe(cardEl);
      destroy = () => {
        resize?.disconnect();
        created.destroy();
      };
      cardEl.classList.add('cm-folio-preview--floating');
      cardEl.addEventListener('mouseenter', () => clearTimeout(hideTimer));
      cardEl.addEventListener('mouseleave', scheduleClose);
      document.body.appendChild(cardEl);
      place();
    };

    const onOver = (event: MouseEvent) => {
      const el = (event.target as Element | null)?.closest?.('a');
      if (!el || !root.contains(el)) return;
      // A link inside a note embedded further down belongs to that view.
      if (el.closest('.folio-markdown') !== root) return;
      const target = previewTargetOf(el as HTMLAnchorElement, space);
      if (!target) return;
      clearTimeout(hideTimer);
      if (cardEl && key === target.key && anchor === el) return;
      if (!hoverPreviewsSupported()) return;
      clearTimeout(showTimer);
      showTimer = setTimeout(() => show(target, el as HTMLAnchorElement), READING_PREVIEW_DELAY_MS);
    };

    const onOut = (event: MouseEvent) => {
      const el = (event.target as Element | null)?.closest?.('a');
      if (!el || !root.contains(el)) return;
      const to = event.relatedTarget as Node | null;
      if (to && el.contains(to)) return;
      if (to && cardEl?.contains(to)) return;
      scheduleClose();
    };

    const onScroll = (event: Event) => {
      if (cardEl && event.target instanceof Node && cardEl.contains(event.target)) return;
      if (cardEl || showTimer) close();
    };
    const onKey = (event: KeyboardEvent) => {
      if (event.key === 'Escape') close();
    };

    root.addEventListener('mouseover', onOver);
    root.addEventListener('mouseout', onOut);
    root.addEventListener('mousedown', close);
    window.addEventListener('scroll', onScroll, true);
    window.addEventListener('keydown', onKey);
    return () => {
      root.removeEventListener('mouseover', onOver);
      root.removeEventListener('mouseout', onOut);
      root.removeEventListener('mousedown', close);
      window.removeEventListener('scroll', onScroll, true);
      window.removeEventListener('keydown', onKey);
      close();
    };
  }, [containerRef, enabled, space, locationKey]);
}
