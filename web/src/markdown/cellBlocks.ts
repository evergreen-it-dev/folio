import type { Root } from 'mdast';
import { visit } from 'unist-util-visit';

/**
 * `:h1[Title]` / `:h2[…]` / `:h3[…]` / `:quote[…]` on a table cell's own line
 * (see shared/cellBlocks.ts for the syntax and the reasoning) -> a block-styled
 * `<span class="folio-cell-block folio-cell-block--h2" role="heading"
 * aria-level="2">`. A span, not a real `<h2>`: a cell line must stay valid
 * inside the cell's inline flow, and a real heading would be picked up by the
 * heading-id pass, the outline and the collapsible sections as a PAGE heading.
 *
 * Runs right after remarkStatus, before remarkDirectiveFallback (which would
 * otherwise hand the directive back as raw source). A directive anywhere else
 * — outside a cell, mid-line — is not touched here and degrades to its source.
 */
const NAMES = new Set(['h1', 'h2', 'h3', 'quote']);

const isBreak = (node: { type: string; value?: string } | undefined): boolean =>
  node === undefined ||
  (node.type === 'html' && /^<br\s*\/?>$/i.test((node.value ?? '').trim())) ||
  (node.type === 'text' && (node.value ?? '').trim() === '');

export function remarkCellBlocks() {
  return (tree: Root) => {
    visit(tree, 'textDirective', (node, index, parent) => {
      if (!NAMES.has(node.name) || !parent || parent.type !== 'tableCell' || typeof index !== 'number') return;
      if (node.children.length === 0) return;
      const siblings = parent.children as { type: string; value?: string }[];
      if (!isBreak(siblings[index - 1]) || !isBreak(siblings[index + 1])) return;
      const level = node.name === 'quote' ? null : Number(node.name.slice(1));
      const properties: Record<string, unknown> =
        level === null
          ? { className: ['folio-cell-block', 'folio-cell-block--quote'] }
          : { className: ['folio-cell-block', `folio-cell-block--h${level}`], role: 'heading', ariaLevel: level };
      (parent.children as unknown[])[index] = {
        type: 'folioCellBlock',
        children: node.children,
        position: node.position,
        data: { hName: 'span', hProperties: properties },
      };
    });
  };
}
