/**
 * Hover preview for internal `.md` links, in both live and source mode.
 *
 * Resolution takes two hops (`/api/resolve` then `/api/pages/:id`), so results
 * are cached for the session — a hovered link is very often hovered again.
 * Nothing here may throw into CodeMirror: every failure becomes a "not found"
 * card instead.
 */
import { MemoryRouter } from 'react-router';
import type { Extension } from '@codemirror/state';
import { closeHoverTooltips, EditorView, hoverTooltip, type Tooltip } from '@codemirror/view';
import { Markdown } from '../markdown';
import {
  card,
  cardButton,
  cardHeader,
  clearPreviewCache,
  clearWikilinkPreviewCache,
  createPreviewCard,
  hoverPreviewsSupported,
  pageUrl,
  preview,
  resolveWikilinkPage,
  wikilinkPreview,
  type LinkPreview,
} from '../markdown/pagePreview';
import { fragmentHash } from '../markdown/wikilinks';
import { editorServicesFacet } from './editor-services';
import { t } from './i18n';
import { linkCommand } from './format-toolbar';
import { linksOnLine } from './link-span';
import { findNear } from './refind';
import { linkTargetAt, type LinkActions, type LinkTarget } from './link-target';
import { pageContextFacet } from './live-preview';
import { dirname, normalizeRelative } from './paths';
import { tableCellCards } from './table/table-cell-link-card';

const HOVER_DELAY_MS = 400;

/** The loading, cache and card live in markdown/pagePreview.tsx (Reading shares them); re-exported for this zone's callers. */
export { clearPreviewCache, clearWikilinkPreviewCache, hoverPreviewsSupported, pageUrl, resolveWikilinkPage };
export { firstLines, LruCache, stripLeadingHeading } from '../markdown/pagePreview';
export type { LinkPreview };

/* ------------------------------------------------------------------ pure -- */

const EXTERNAL = /^(?:[a-zA-Z][a-zA-Z0-9+.-]*:|\/\/|\/)/;

/**
 * Space-relative path of an internal markdown link, or null when the link is
 * external, absolute, a bare anchor, or simply not a page.
 */
export function linkTargetPath(url: string, pagePath: string): string | null {
  const raw = url.trim().replace(/^<(.*)>$/, '$1');
  if (!raw || raw.startsWith('#')) return null;
  if (EXTERNAL.test(raw)) return null;

  const withoutHash = raw.split('#')[0].split('?')[0];
  if (!/\.mdx?$/i.test(withoutHash)) return null;

  const dir = dirname(pagePath);
  const joined = normalizeRelative(dir ? `${dir}/${withoutHash}` : withoutHash);
  return joined || null;
}

/* --------------------------------------------------------------- tooltip -- */

function shorten(text: string, max = 60): string {
  return text.length > max ? `${text.slice(0, max - 1)}\u2026` : text;
}

/** Open an in-app URL through the host's router, or by a plain navigation without one. */
export function openInApp(view: EditorView, url: string): void {
  const services = view.state.facet(editorServicesFacet);
  if (services.openPage) services.openPage(url);
  else window.location.assign(url);
}

function closeCards(view: EditorView): void {
  view.dispatch({ effects: closeHoverTooltips });
}

/**
 * Above the link, unless text is selected: the selection's format bar then sits
 * right above the line, and the pointer could not reach a card beyond it
 * without crossing the bar and closing the card.
 */
function cardAbove(view: EditorView): boolean {
  return view.state.selection.ranges.every((range) => range.empty);
}

/** Edit and Remove for a card of a markdown link: the buttons after the open buttons. */
function actionButtons(view: EditorView, actions: LinkActions | undefined): HTMLButtonElement[] {
  if (!actions) return [];
  return [
    cardButton(t('preview.editLink'), () => {
      closeCards(view);
      actions.edit();
    }, 'pencil'),
    cardButton(t('preview.removeLink'), () => {
      closeCards(view);
      actions.remove();
    }, 'close'),
  ];
}

/**
 * Edit / Remove for a `[label](address)` in the text: Edit is ⇧⌘K with the
 * caret inside the link (it retargets that link), Remove keeps the label.
 * None for an address on its own, a wikilink or a read-only editor.
 */
export function textLinkActions(view: EditorView, link: LinkTarget): LinkActions | null {
  if (link.kind === 'wikilink' || !view.state.facet(EditorView.editable) || view.state.readOnly) return null;
  const source = view.state.doc.sliceString(link.from, link.to);
  const span = linksOnLine(source)[0];
  if (!span || span.from !== 0 || span.to !== source.length) return null;
  // Where the link is when a button is pressed: a collaborator's edit may have moved it since the card opened.
  const where = (): number | null => findNear(view.state.doc.toString(), source, link.from);
  return {
    edit() {
      const from = where();
      if (from === null) return;
      view.focus();
      view.dispatch({ selection: { anchor: from + 1 } });
      linkCommand(view);
    },
    remove() {
      const from = where();
      if (from === null) return;
      // A delete, not typing: the history keeps it apart from what was typed before.
      view.dispatch({
        changes: { from, to: from + source.length, insert: span.label },
        selection: { anchor: from + span.label.length },
        userEvent: 'delete',
      });
      view.focus();
    },
  };
}

/** The compact card of an e-mail or external address: the address and its buttons. */
function addressTooltip(view: EditorView, target: LinkTarget & { kind: 'mail' | 'web' }, actions?: LinkActions): Tooltip {
  return {
    pos: target.from,
    end: target.to,
    above: cardAbove(view),
    create() {
      const dom = card('cm-folio-preview--address');
      const mail = target.kind === 'mail';
      const label = mail ? target.address : target.href;
      const button = cardButton(t(mail ? 'preview.write' : 'preview.open'), () => {
        if (mail) window.location.href = target.href;
        else window.open(target.href, '_blank', 'noopener,noreferrer');
        closeCards(view);
      });
      // An external address gets the same new-tab icon as a page card, beside "Open".
      const buttons = mail
        ? [button]
        : [
            button,
            cardButton(
              t('preview.openNewTab'),
              () => {
                window.open(target.href, '_blank', 'noopener,noreferrer');
                closeCards(view);
              },
              'externalLink',
            ),
          ];
      dom.appendChild(cardHeader(shorten(label), [...buttons, ...actionButtons(view, actions)], 'cm-folio-preview__addr'));
      return { dom };
    },
  };
}

function previewTooltip(
  view: EditorView,
  space: string,
  load: () => Promise<LinkPreview | null>,
  from: number,
  to: number,
  hash = '',
  actions?: LinkActions,
): Tooltip {
  return {
    pos: from,
    end: to,
    above: cardAbove(view),
    create() {
      return createPreviewCard({
        load,
        space,
        hash,
        extraButtons: () => actionButtons(view, actions),
        // Markdown uses react-router hooks and the tooltip lives outside the
        // app's router, so give it a throwaway one.
        body: (data) => (
          <MemoryRouter>
            <Markdown markdown={data.markdown} space={space} pagePath={data.path} />
          </MemoryRouter>
        ),
        onOpen: (data) => {
          openInApp(view, pageUrl(space, data.id, hash));
          closeCards(view);
        },
      });
    },
  };
}

/** The card for a link, or null when it has none (no space, no page context). Shared by the text hover and the table-cell hover. */
export function tooltipForLink(view: EditorView, link: LinkTarget, actions?: LinkActions): Tooltip | null {
  if (link.kind === 'mail' || link.kind === 'web') return addressTooltip(view, link, actions);
  const { space, pageId } = view.state.facet(pageContextFacet);
  if (!space) return null;
  // Anchored to the link itself, so the card follows the link and not the
  // whole line when the pointer moves on.
  if (link.kind === 'wikilink') {
    if (!pageId) return null;
    return previewTooltip(
      view,
      space,
      () => wikilinkPreview(space, pageId, link.path, link.fragment),
      link.from,
      link.to,
      fragmentHash(link.fragment),
    );
  }
  return previewTooltip(view, space, () => preview(space, link.path), link.from, link.to, '', actions);
}

/**
 * Hover cards over links: internal `.md` links and wikilinks (page preview), e-mail and external addresses (compact card).
 *
 * `hideOnChange` is deliberately off: it also closes the card on any selection
 * change, and a click on the link moves the caret — so the card that the
 * pointer resting on the link had just opened (still on "Loading…") vanished
 * under the click. Only a real edit closes it here; leaving the link does so
 * through the hover logic itself.
 */
export function linkPreview(): Extension {
  const closeOnEdit = EditorView.updateListener.of((update) => {
    if (!update.docChanged) return;
    const view = update.view;
    // Effects cannot be dispatched from inside an update.
    queueMicrotask(() => view.dom.isConnected && view.dispatch({ effects: closeHoverTooltips }));
  });
  const hover = hoverTooltip(
    (view, pos) => {
      try {
        if (!hoverPreviewsSupported()) return null;
        const link = linkTargetAt(view, pos);
        if (!link) return null;
        return tooltipForLink(view, link, textLinkActions(view, link) ?? undefined);
      } catch {
        return null; // a preview is never worth breaking the editor over
      }
    },
    { hoverTime: HOVER_DELAY_MS },
  );
  return [closeOnEdit, hover, tableCellCards(tooltipForLink, HOVER_DELAY_MS)];
}
