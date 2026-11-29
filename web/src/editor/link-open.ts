/**
 * Cmd+click or Ctrl+click (either, on any platform) on a link opens it: an e-mail in
 * the mail client, an external address in a new tab, a page link or wikilink as
 * the in-app page in a new tab. A plain click is untouched (it places the
 * caret); double-click selection (dblclick-select.ts) is never a modified click
 * so the two do not meet.
 */
import { EditorView } from '@codemirror/view';
import { pageContextFacet } from './live-preview';
import { pageUrl, resolveWikilinkPage } from './link-preview';
import { linkTargetAt, type LinkTarget } from './link-target';
import { fragmentHash } from '../markdown/wikilinks';

/**
 * True when Cmd or Ctrl is down and nothing else is. Either one on any platform:
 * a Mac user reaching for Ctrl+click (the habit from other systems) expects the
 * link to open as well, not the context menu.
 */
export function isOpenModifier(event: { metaKey: boolean; ctrlKey: boolean; shiftKey: boolean; altKey: boolean }): boolean {
  if (event.shiftKey || event.altKey) return false;
  return event.metaKey !== event.ctrlKey;
}

/** A new tab that survives an async lookup: opened at once, pointed at the page later. */
function openTabLater(url: Promise<string | null>): void {
  const tab = window.open('', '_blank');
  if (tab) tab.opener = null;
  void url.then((href) => {
    if (!tab) {
      if (href) window.open(href, '_blank', 'noopener');
      return;
    }
    if (href) tab.location.href = href;
    else tab.close();
  });
}

async function resolvePagePath(space: string, path: string): Promise<string | null> {
  const query = `space=${encodeURIComponent(space)}&path=${encodeURIComponent(path)}`;
  const res = await fetch(`/api/resolve?${query}`, { credentials: 'same-origin' });
  if (!res.ok) return null;
  const meta = (await res.json()) as { id?: string };
  return meta.id ? pageUrl(space, meta.id) : null;
}

export function openLinkTarget(view: EditorView, target: LinkTarget): void {
  const { space, pageId } = view.state.facet(pageContextFacet);
  switch (target.kind) {
    case 'mail':
      window.location.href = target.href;
      return;
    case 'web':
      window.open(target.href, '_blank', 'noopener,noreferrer');
      return;
    case 'page':
      if (space) openTabLater(resolvePagePath(space, target.path).catch(() => null));
      return;
    case 'wikilink':
      if (!space || !pageId) return;
      openTabLater(
        resolveWikilinkPage(pageId, target.path, target.fragment)
          .then((id) => (id ? pageUrl(space, id, fragmentHash(target.fragment)) : null))
          .catch(() => null),
      );
      return;
  }
}

export const modClickOpensLinks = [
  EditorView.domEventHandlers({
    mousedown(event, view) {
      if (event.button !== 0 || !isOpenModifier(event)) return false;
      const target = event.target as HTMLElement | null;
      if (target?.closest?.('.cm-md-table-widget, input, textarea, button')) return false;
      const pos = view.posAtCoords({ x: event.clientX, y: event.clientY });
      if (pos === null) return false;
      const link = linkTargetAt(view, pos);
      if (!link) return false;
      event.preventDefault();
      openLinkTarget(view, link);
      return true;
    },
    // macOS turns Ctrl+click into a context-menu click; over a link it opened the link above, so no menu.
    contextmenu(event, view) {
      if (!event.ctrlKey || event.metaKey || event.shiftKey || event.altKey) return false;
      const pos = view.posAtCoords({ x: event.clientX, y: event.clientY });
      if (pos === null || !linkTargetAt(view, pos)) return false;
      event.preventDefault();
      return true;
    },
  }),
];
