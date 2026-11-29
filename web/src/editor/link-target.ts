/**
 * What kind of link sits under a document position: the one question the hover
 * cards (link-preview.tsx) and Cmd/Ctrl+click (link-open.ts) both ask.
 *
 * Pure detection over the markdown tree and the OFM scan; nothing here touches
 * the network or the DOM.
 */
import { syntaxTree } from '@codemirror/language';
import type { EditorView } from '@codemirror/view';
import type { SyntaxNode } from '@lezer/common';
import { wikilinkParts } from '@shared/ofm/wikilink';
import { pageContextFacet } from './live-preview';
import { computeOfmSpecs } from './ofm-live';
import { linkTargetPath } from './link-preview';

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
