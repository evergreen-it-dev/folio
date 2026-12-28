/**
 * Pure path helpers for resolving relative links/images found inside a page's
 * markdown body against that page's own location in the space.
 *
 * All paths use forward slashes and are relative to the space root (no
 * leading slash in the result, no "./" or ".." segments left over).
 */

/** Directory part of a space-relative page path ("" for a root-level file). */
export function dirOf(pagePath: string): string {
  const idx = pagePath.lastIndexOf('/');
  return idx === -1 ? '' : pagePath.slice(0, idx);
}

/**
 * Resolves `relPath` (as found in a markdown link/image) against the
 * directory of `pagePath`. Handles "./", "../" and repeated slashes; a
 * leading "/" is treated as already-relative-to-the-space-root. `..` past
 * the space root clamps at the root instead of throwing.
 *
 * Examples:
 *   resolveRelativePath("architecture/data-flow.md", "../onboarding.md") -> "onboarding.md"
 *   resolveRelativePath("architecture/index.md", "./data-flow.md")        -> "architecture/data-flow.md"
 *   resolveRelativePath("index.md", "assets/logo.png")                   -> "assets/logo.png"
 */
export function resolveRelativePath(pagePath: string, relPath: string): string {
  const isAbsolute = relPath.startsWith('/');
  const baseParts = isAbsolute ? [] : dirOf(pagePath).split('/').filter(Boolean);
  const inputParts = (isAbsolute ? relPath.slice(1) : relPath).split('/');

  const stack = [...baseParts];
  for (const part of inputParts) {
    if (part === '' || part === '.') continue;
    if (part === '..') {
      if (stack.length) stack.pop();
      continue;
    }
    stack.push(part);
  }
  return stack.join('/');
}

/**
 * True for URLs with an explicit scheme (http:, mailto:, ...) or protocol-relative ("//host/..."), as a browser reads
 * them: it takes a backslash for a slash, drops tabs and newlines, and skips blanks and control characters in front.
 */
export function isExternalUrl(href: string): boolean {
  // eslint-disable-next-line no-control-regex
  return /^[\0- ]*(?:[a-z][a-z0-9+.-]*:|[\\/]{2})/i.test(href.replace(/[\t\n\r]/g, ''));
}

/** Splits a query/fragment off a relative URL, e.g. "./x.md#sec?y=1" -> { path: "./x.md", hash: "#sec?y=1" }. */
export function splitFragment(href: string): { path: string; hash: string } {
  const hashIndex = href.indexOf('#');
  const withoutHash = hashIndex === -1 ? href : href.slice(0, hashIndex);
  const hash = hashIndex === -1 ? '' : href.slice(hashIndex);
  const queryIndex = withoutHash.indexOf('?');
  const path = queryIndex === -1 ? withoutHash : withoutHash.slice(0, queryIndex);
  return { path, hash };
}

/** True if the (fragment/query-stripped) path looks like a link to another markdown page. */
export function isMarkdownPath(path: string): boolean {
  return /\.mdx?$/i.test(path);
}

/**
 * True if a relative link (fragment/query stripped) may name another page: a
 * `.md` path, or one whose last segment has no extension at all
 * (`guide/getting-started`, `guide/` — links written for a site generator or a
 * git host). The page is found by /api/resolve, which also tries `<path>.md`,
 * a folder's index.md/README.md and the percent-decoded path
 * (`Getting%20Started.md`); a path that names no page shows "page not found".
 */
export function isPageLinkPath(path: string): boolean {
  if (isMarkdownPath(path)) return true;
  const last = path.split('/').filter((s) => s && s !== '.' && s !== '..').pop() ?? '';
  return last !== '' && !last.includes('.');
}
