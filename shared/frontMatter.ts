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
import { loadYaml } from './yamlLimits.js';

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

const yamlEngine = (grayMatter as unknown as { engines: { yaml: { parse: Parameters<typeof loadYaml>[0] } } }).engines.yaml;

// js-yaml 3 reads `1:30:00` as a number in base 60, in a time that grows with the square of its groups. With more than 50
// it is no number here. Set on the types, which only its parser state hands out: a check of the text misses `!!int "1\x3a1"`.
yamlEngine.parse('x', {
  listener(event, state) {
    if (event !== 'open') return;
    const { scalar } = (state as unknown as { typeMap: { scalar: Record<string, { resolve(data: unknown): boolean }> } }).typeMap;
    for (const type of [scalar['tag:yaml.org,2002:int'], scalar['tag:yaml.org,2002:float']]) {
      const { resolve } = type;
      type.resolve = (data) => (typeof data !== 'string' || data.split(':', 52).length <= 51) && resolve(data);
    }
  },
});

/**
 * Throws on YAML it cannot parse; without `options`, such a text has no front matter and is all content.
 *
 * The block is cut out here and not by gray-matter(): that keeps every text it is given in memory for good, and its
 * pattern for comments takes a time that grows with the square of a run of blank lines.
 */
function parse(raw: string, options?: Record<string, never>): FrontMatterFile {
  const text = raw.replace(/^\uFEFF/, '');
  if (!OPENING_LINE.test(raw)) return { data: {}, content: text };
  const end = text.indexOf('\n---', 3);
  const block = end === -1 ? text.slice(3) : text.slice(3, end);
  try {
    const data = block.trim() === '' ? {} : (loadYaml(yamlEngine.parse, block) ?? {});
    return { data, content: end === -1 ? '' : text.slice(end + 4).replace(/^\r?\n?/, '') };
  } catch (err) {
    if (options) throw err;
    return { data: {}, content: text };
  }
}

/** `body` below a block made of `data`; a block that `body` itself starts with is merged into it. */
function stringify(body: string, data: object, options?: Parameters<typeof grayMatter.stringify>[2]): string {
  const { data: own, content } = parse(body, {});
  return grayMatter.stringify({ content }, { ...own, ...data }, options);
}

export const matter = Object.assign(parse, { stringify });
