import { visit } from 'unist-util-visit';
import type { Element, Root } from 'hast';

/**
 * Rehype plugin for the answers of both assistants, after the sanitizer. A browser fetches an image without a click, so
 * its address would carry what a page made the model write there to another host. Only files stored in Folio are drawn:
 * other paths of this server may redirect (`/oauth/authorize`), and a proxy may decode `..%2f` on the way to them.
 */
export function rehypeReplyImages() {
  return (tree: Root) => {
    visit(tree, 'element', (node: Element) => {
      if (node.tagName === 'source') node.properties = {}; // <picture>: its srcset wins over the <img>
      if (node.tagName !== 'img') return;
      const src = String(node.properties.src ?? '');
      const url = src && URL.canParse(src, window.location.origin) ? new URL(src, window.location.origin) : null;
      if (url?.origin === window.location.origin && /^\/(files|a)\//.test(url.pathname) && !/%2f|%5c/i.test(url.pathname)) return;
      node.children = [{ type: 'text', value: String(node.properties.alt || src) }];
      node.tagName = url ? 'a' : 'span';
      node.properties = url ? { href: url.href, target: '_blank', rel: ['noopener'] } : {};
    });
  };
}
