/**
 * The only way Folio reads and writes a front matter block with gray-matter.
 *
 * gray-matter picks the parser by what follows the opening `---`, and its
 * parser for `---js` runs the block as code. Page text comes from people,
 * agents and Git remotes, so a block here is YAML and nothing else: only a bare
 * `---` line opens one, and text that starts with `---js` (or `---json`,
 * `---toml`) is ordinary text. frontmatter.ts locates blocks by the same rule.
 *
 * Never import gray-matter anywhere else (frontMatter.test.ts checks it).
 */
import * as matterNS from 'gray-matter';

// gray-matter is CJS (`export =`). `import * as matterNS` typechecks and runs fine
// under tsx/Node, but under Vite/Vitest's esbuild-based CJS interop the callable
// lands on `.default` instead of on the namespace object itself — fall back to
// whichever one is actually a function so this module behaves the same in both.
const grayMatter = (typeof matterNS === 'function' ? matterNS : (matterNS as unknown as { default: typeof matterNS }).default) as typeof matterNS;

// Second line of defence: without the engine, a block that got past the check below fails to parse instead of running.
delete (grayMatter as unknown as { engines: Record<string, unknown> }).engines.javascript;

export interface FrontMatterFile {
  data: matterNS.GrayMatterFile<string>['data'];
  content: string;
}

const OPENING_LINE = /^\uFEFF?---[ \t]*(?:\r?\n|$)/;

/** Throws on YAML it cannot parse. Without `options` the result is cached by input; do not change it then. */
function parse(raw: string, options?: Record<string, never>): FrontMatterFile {
  if (!OPENING_LINE.test(raw)) return { data: {}, content: raw.replace(/^\uFEFF/, '') };
  return grayMatter(raw, options);
}

/** `body` below a block made of `data`; a block that `body` itself starts with is merged into it. */
function stringify(body: string, data: object, options?: Parameters<typeof grayMatter.stringify>[2]): string {
  const { data: own, content } = parse(body, {});
  return grayMatter.stringify({ content }, { ...own, ...data }, options);
}

export const matter = Object.assign(parse, { stringify });
