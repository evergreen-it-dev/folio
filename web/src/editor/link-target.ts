/**
 * What kind of link sits under a document position: the one question the hover
 * cards (link-preview.tsx) and Cmd/Ctrl+click (link-open.ts) both ask.
 *
 * Pure detection over the markdown tree and the OFM scan; nothing here touches
 * the network or the DOM.
 */
import { markdownLanguage } from '@codemirror/lang-markdown';
import { syntaxTree } from '@codemirror/language';
import type { EditorView } from '@codemirror/view';
import type { SyntaxNode } from '@lezer/common';
import { wikilinkParts } from '@shared/ofm/wikilink';
import { pageContextFacet } from './live-preview';
import { computeOfmSpecs } from './ofm-live';
import { linkTargetPath } from './link-preview';
import { cellLinkActions } from './table/table-cell-link-actions';

export type LinkTarget =
  | { kind: 'page'; path: string; from: number; to: number }
  | { kind: 'wikilink'; path: string; fragment: string | null; from: number; to: number }
  | { kind: 'mail'; address: string; href: string; from: number; to: number }
  | { kind: 'web'; href: string; from: number; to: number };

const EMAIL = /^[^\s@<>()[\]]+@[^\s@<>()[\]]+\.[^\s@<>()[\]]+$/;

type Classified = { kind: 'mail'; address: string; href: string } | { kind: 'web'; href: string } | { kind: 'page'; path: string };

/** Classify a link destination as written. Null for anchors, other schemes and non-page paths. */
export function classifyDestination(url: string, pagePath: string): Classified | null {
  const raw = url.trim().replace(/^<(.*)>$/, '$1').trim();
  if (!raw) return null;
  if (/^mailto:/i.test(raw)) {
    const address = raw.slice('mailto:'.length).split('?')[0];
    return address ? { kind: 'mail', address: decodeSafe(address), href: raw } : null;
  }
  if (EMAIL.test(raw)) return { kind: 'mail', address: raw, href: `mailto:${raw}` };
  if (/^https?:\/\/\S+$/i.test(raw)) return { kind: 'web', href: raw };
  if (/^www\.\S+$/i.test(raw)) return { kind: 'web', href: `https://${raw}` };
  const path = linkTargetPath(raw, pagePath);
  return path ? { kind: 'page', path } : null;
}

function decodeSafe(text: string): string {
  try {
    return decodeURIComponent(text);
  } catch {
    return text;
  }
}

/** The link (markdown, autolink, email or wikilink) covering `pos`, or null. */
export function linkTargetAt(view: EditorView, pos: number): LinkTarget | null {
  const { pagePath } = view.state.facet(pageContextFacet);
  const doc = view.state.doc;
  const tree = syntaxTree(view.state);

  const line = doc.lineAt(pos);
  const ofm = computeOfmSpecs({ doc, tree, ranges: [{ from: line.from, to: line.to }] });
  for (const span of ofm.wikilinks) {
    if (span.from > pos || pos > span.to) continue;
    const source = doc.sliceString(span.from, span.to);
    if (!source.startsWith('[[')) return null; // an embed is not a link to follow
    const parts = wikilinkParts(source.slice(2, -2));
    if (!parts.path) return null;
    return { kind: 'wikilink', path: parts.path, fragment: parts.fragment, from: span.from, to: span.to };
  }

  for (const side of [1, -1] as const) {
    for (let node: SyntaxNode | null = tree.resolveInner(pos, side); node; node = node.parent) {
      if (node.name === 'Image') return null;
      if (node.name === 'Link') {
        const url = node.getChild('URL');
        if (!url) return null;
        const hit = classifyDestination(doc.sliceString(url.from, url.to), pagePath);
        return hit ? { ...hit, from: node.from, to: node.to } : null;
      }
      if (node.name === 'URL' && node.parent?.name !== 'Link') {
        const hit = classifyDestination(doc.sliceString(node.from, node.to), pagePath);
        // A bare address must not be mistaken for a relative page path.
        if (hit && hit.kind !== 'page') return { ...hit, from: node.from, to: node.to };
        return null;
      }
    }
  }
  return null;
}

/** What a link's hover card can do to the link itself (a markdown link only). */
export interface LinkActions {
  edit(): void;
  remove(): void;
}

/** A link inside a table cell: its target, its current screen box and, in an open cell, the edit actions. */
export interface CellLink {
  link: LinkTarget;
  rect: () => DOMRect;
  actions?: LinkActions;
}

/**
 * A cell keeps everything between the parentheses as the target, title
 * included (`https://x.com "Title"`). The address alone is what the markdown
 * parser takes as the link's URL in text, so the parser is asked the same way.
 */
function destinationOnly(target: string): string {
  if (!/\s/.test(target)) return target;
  const source = `[x](${target})`;
  let url = target;
  markdownLanguage.parser.parse(source).iterate({
    enter(node) {
      if (node.name !== 'URL') return;
      url = source.slice(node.from, node.to);
      return false;
    },
  });
  return url;
}

const CELL_WIKILINK = /\[\[[^\]\n]+\]\]/g;

function caretAt(x: number, y: number): { node: Node; offset: number } | null {
  const doc = document as Document & { caretPositionFromPoint?: (x: number, y: number) => { offsetNode: Node; offset: number } | null };
  const pos = doc.caretPositionFromPoint?.(x, y);
  if (pos) return { node: pos.offsetNode, offset: pos.offset };
  const range = document.caretRangeFromPoint?.(x, y);
  return range ? { node: range.startContainer, offset: range.startOffset } : null;
}

/**
 * The link under a pointer inside a table cell, closed or open. The grid has no
 * document positions, so this reads the cell's own DOM: a markdown link is a
 * `.cm-md-link` carrying its destination, a wikilink is plain text matched
 * under the pointer.
 */
export function cellLinkAt(view: EditorView, target: EventTarget | null, x: number, y: number): CellLink | null {
  const el = target instanceof Element ? target : (target as Node | null)?.parentElement;
  if (!el?.closest('.cm-md-table-widget')) return null;
  const { pagePath } = view.state.facet(pageContextFacet);
  const anchor = el.closest<HTMLElement>('.cm-md-link[data-target]');
  if (anchor) {
    const hit = classifyDestination(destinationOnly(anchor.dataset.target ?? ''), pagePath);
    if (!hit) return null;
    const actions = cellLinkActions(view, anchor);
    return { link: { ...hit, from: 0, to: 0 }, rect: () => anchor.getBoundingClientRect(), ...(actions ? { actions } : {}) };
  }
  const cellText = el.closest('.cm-md-cell-text');
  if (!cellText?.textContent?.includes('[[') || el.closest('code')) return null;
  const caret = caretAt(x, y);
  if (!caret || caret.node.nodeType !== Node.TEXT_NODE || !cellText.contains(caret.node)) return null;
  const text = caret.node.textContent ?? '';
  for (const m of text.matchAll(CELL_WIKILINK)) {
    const start = m.index ?? 0;
    const end = start + m[0].length;
    if (caret.offset < start || caret.offset > end || text[start - 1] === '!') continue;
    const range = document.createRange();
    range.setStart(caret.node, start);
    range.setEnd(caret.node, end);
    // The caret snaps to the nearest letter: the pointer must really be over the link.
    const over = Array.from(range.getClientRects()).some((b) => x >= b.left && x <= b.right && y >= b.top && y <= b.bottom);
    if (!over) continue; // the next link may start right here: `[[a]][[b]]`
    const parts = wikilinkParts(m[0].slice(2, -2));
    if (!parts.path) return null;
    return { link: { kind: 'wikilink', path: parts.path, fragment: parts.fragment, from: 0, to: 0 }, rect: () => range.getBoundingClientRect() };
  }
  return null;
}
