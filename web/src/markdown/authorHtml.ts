import { visit } from 'unist-util-visit';
import type { Element, Root } from 'hast';

/** What the plugins after this one put on an element, for the click handlers of <Markdown> and for new tabs. */
const RENDERER_ONLY = [
  'target',
  'rel',
  'dataFolioNav',
  'dataFolioLink',
  'dataFolioFile',
  'dataFolioEmbed',
  'dataEmbedFragment',
  'dataEmbedLabel',
  'dataWikilinkState',
  'dataWikilinkSelf',
];

/** The classes page HTML may carry: those the plugins before this one write, and those Folio itself saves in pages. */
const PAGE_CLASS =
  /^(?:md-alert(?:-\w+)?|folio-(?:bg-\w+|hl(?:-\w+)?|status(?:--\w+)?|cell-block(?:--\w+)?|directive-fallback(?:-block)?|embed|glossary-term|math(?:-display)?|mdx(?:__\w+)?|tag|wikilink)|language-\S+|contains-task-list|task-list-item|footnotes|sr-only|data-footnote-backref)$/;

/**
 * Rehype plugin, directly after rehype-raw: takes out of the author's HTML what only the application may say. Otherwise
 * a link opens another address than the one it shows, or a box borrows a class that covers the whole window.
 */
export function rehypeAuthorHtml() {
  return (tree: Root) => {
    visit(tree, 'element', (node: Element) => {
      for (const name of RENDERER_ONLY) delete node.properties[name];
      const { className } = node.properties;
      if (!Array.isArray(className)) return;
      const kept = className.filter((name) => PAGE_CLASS.test(String(name)));
      if (kept.length > 0) node.properties.className = kept;
      else delete node.properties.className;
    });
  };
}
