/**
 * The ONE markdown parse the server's link handling agrees on (index v2,
 * Obsidian brief wave 1b): remark-parse + GFM + `++underline++`, positions on —
 * the same processor the web's outline uses. The page index
 * (server/indexV2/parse.ts) reads headings, blocks, tags and links from this
 * tree, and the rename/move rewriters (links.ts, wikilinks.ts) take their
 * "what is code" answer from it too (codeRanges/maskCode), so a link that the
 * index does not see — inside a fenced, indented or inline code span — is also
 * never rewritten.
 */
import { createHash } from 'node:crypto';
import type { Nodes, Root } from 'mdast';
import remarkParse from 'remark-parse';
import { unified } from 'unified';
import remarkGfm from '../shared/remarkGfm.js';
import { remarkUnderline } from '../shared/underline.js';

const processor = unified().use(remarkParse).use(remarkGfm).use(remarkUnderline);

/** The mdast of a page body (front matter already removed). */
export function parseMarkdownAst(body: string): Root {
  return processor.parse(body) as Root;
}

// ---------------------------------------------------------------------------
// Big documents: a linear, chunked parse (16.10.2026)
// ---------------------------------------------------------------------------
//
// micromark is not linear on every construct: a GFM table of 200 KB took ~15 s
// to parse (micromark-extension-gfm-table before 2.1.2); a long list, a long
// block quote and a paragraph with thousands of links grow faster than their
// size too. The boot scan parses every document again after an
// INDEX_META_VERSION bump, and on
// 15.10.2026 one such document blocked the event loop for 339 s — the health
// check timed out and the proxy answered 503 for minutes.
//
// So the readers that need only what the index needs (headings, tags, links,
// block ids, code ranges) parse a big body in CHUNKS of about PARSE_CHUNK_CHARS,
// cut at the start of a line that begins at column 0 (never before a setext
// underline), preferring a line after a blank one; a body without such a line is
// cut at an indented one once a chunk is much too long. The tree of a chunk tells
// whether the cut fell into a fenced code block or raw HTML: it is moved then. Each
// chunk is parsed on its own and its positions shifted back to the body's, so
// offsets and lines are the body's. What changes is only structure the index
// does not read: a table cut in two continues as a paragraph (its cells' links
// and tags are found the same), one long paragraph may become two. Reference
// definitions (`[label]: url`) are given to every chunk, so `[text][label]` still
// resolves across a cut. parseMarkdownAstAsync yields to the event loop between
// chunks, so a request is never stuck behind one big document.

/** Target chunk size (characters): ~100 ms of parsing in the worst construct measured (a GFM table). */
export const PARSE_CHUNK_CHARS = 16_000;
/** Bodies up to this size are parsed in one piece, exactly as before. */
export const PARSE_CHUNK_THRESHOLD = 32_000;

const SETEXT_RE = /^(?:=+|-+)[ \t]*$/;
const ATX_RE = /^#{1,6}[ \t]/;
const DEFINITION_RE = /^ {0,3}\[(?:[^\]\\\n]|\\.)+\]:/;
const DEFINITIONS_MAX_CHARS = 64_000;

/**
 * The first line start from `from` on where the piece that begins at `start` may end; the end of the body when there is
 * none. `atHeadings`: only before a `#` heading at column 0 below a blank line, which ends every list, quote and table.
 */
function nextCut(body: string, start: number, from: number, atHeadings: boolean): number {
  const max = PARSE_CHUNK_CHARS;
  let pos = body.indexOf('\n', Math.max(from, start + max / 2) - 1) + 1;
  let prevBlank = pos > 0 && body.slice(body.lastIndexOf('\n', pos - 2) + 1, pos).trim() === '';
  while (pos > 0 && pos < body.length) {
    const nl = body.indexOf('\n', pos);
    const line = body.slice(pos, nl === -1 ? body.length : nl).replace(/\r$/, '');
    const blank = line.trim() === '';
    if (atHeadings ? prevBlank && ATX_RE.test(line) : !blank) {
      const size = pos - start;
      const safe = /^[^ \t]/.test(line) && !SETEXT_RE.test(line) && (prevBlank || size >= max);
      // A body whose lines are all indented has no safe cut. Four blanks would open a code block: only when nothing else came.
      if (atHeadings || safe || size >= max * (/^ {0,3}[^ \t]/.test(line) ? 2 : 4)) return pos;
    }
    prevBlank = blank;
    pos = nl + 1;
  }
  return body.length;
}

/** What ends the code fence or raw HTML that `source` begins with; undefined for a block that a blank line ends. */
function closingOf(source: string): RegExp | undefined {
  const fence = /^(`{3,}|~{3,})/.exec(source)?.[1];
  if (fence) return new RegExp(`^ {0,3}${fence[0]}{${fence.length},}[ \\t\\r]*$`);
  if (/^<(?:pre|script|style|textarea)(?:\s|>|$)/i.test(source)) return /<\/(?:pre|script|style|textarea)>/i;
  if (source.startsWith('<!--')) return /-->/;
  if (source.startsWith('<?')) return /\?>/;
  if (source.startsWith('<![CDATA[')) return /\]\]>/;
  return /^<![a-z]/i.test(source) ? />/ : undefined;
}

/** The quotes ('>') around a block and the width of the lists between them, from the outside in. */
type Containers = Array<'>' | number>;

/** `line` with its tabs as the blanks they stand for. */
const detab = (line: string): string => line.split('\t').reduce((out, part) => out.padEnd(out.length + 4 - (out.length % 4)) + part);

/** What `line` holds inside `containers`; undefined when it is outside one of them. */
function insideOf(containers: Containers, line: string): string | undefined {
  let rest = detab(line);
  for (const container of containers) {
    const prefix = (container === '>' ? /^ {0,3}> ?/ : new RegExp(`^ {${container}}`)).exec(rest);
    if (prefix) rest = rest.slice(prefix[0].length);
    else if (container === '>' || rest.trim() !== '') return undefined;
  }
  return rest;
}

/** How far the text of the list item at `at` is from the quote around it, or from the start of the line. */
function itemWidth(text: string, at: number): number {
  const lineStart = text.lastIndexOf('\n', at - 1) + 1;
  const before = detab(text.slice(lineStart, at));
  const [, marker, gap] = /^([-*+]|\d+[.)])( {1,4}(?=\S))?/.exec(detab(text.slice(lineStart).split('\n', 1)[0]).slice(before.length))!;
  return before.replace(/^.*> ?/, '').length + marker.length + (gap?.length ?? 1);
}

interface OpenLeaf {
  at: number;
  /** At the top level, in no list, quote or footnote. */
  top: boolean;
  containers: Containers;
  closing: RegExp;
}

/**
 * The fence or raw HTML still open at the end of `text`, by its `tree`, in which something follows the text: at the top
 * level it swallowed that; in a list or a quote it is the last leaf and lacks its end.
 */
function openLeaf(tree: Root, text: string): OpenLeaf | undefined {
  let node: Nodes | undefined = tree.children.filter((c) => (c.position?.start.offset ?? 0) < text.length).at(-1);
  const containers: Containers = [];
  while (node && 'children' in node) {
    if (node.type === 'blockquote') containers.push('>');
    const width = node.type === 'listItem' ? itemWidth(text, node.position!.start.offset!) : node.type === 'footnoteDefinition' ? 4 : 0;
    if (width) containers.splice(typeof containers.at(-1) === 'number' ? -1 : containers.length, 1, width);
    node = node.children.at(-1);
  }
  if (!node?.position || (node.type !== 'code' && node.type !== 'html')) return undefined;
  const { start, end } = node.position;
  const top = containers.length === 0;
  const source = text.slice(start.offset, end.offset);
  const closing = closingOf(source);
  // On its first line, from the second character: `<?>` and `<!-->` are whole blocks, and a fence does not end itself.
  const last = source.includes('\n') ? insideOf(containers, source.slice(source.lastIndexOf('\n') + 1)) : source.slice(1);
  // Only blank lines inside the same list or quote may follow: a line without `>` ends a quote.
  const goesOn = text.slice(end.offset).split('\n').slice(1, -1).every((line) => insideOf(containers, line)?.trim() === '');
  if (!closing || (top ? end.offset! <= text.length : closing.test(last ?? '') || !goesOn)) return undefined;
  return { at: start.offset!, top, containers, closing };
}

/** Where a leaf that is open at `from` ends: below its closing line, or at the first line outside its list or quote. */
function leafEnd(body: string, from: number, leaf: OpenLeaf): number {
  for (let pos = from; pos < body.length; ) {
    const nl = body.indexOf('\n', pos);
    const end = nl === -1 ? body.length : nl;
    const line = insideOf(leaf.containers, body.slice(pos, end));
    if (line === undefined) return pos;
    if (leaf.closing.test(line)) return Math.min(end + 1, body.length);
    pos = end + 1;
  }
  return body.length;
}

/** The reference definitions of `body` (lines `[label]: url`), joined — given to every chunk; '' when none or too many. */
function definitionLines(body: string): string {
  if (!body.includes(']:')) return '';
  const lines: string[] = [];
  let size = 0;
  for (const line of body.split('\n')) {
    if (!DEFINITION_RE.test(line)) continue;
    size += line.length + 1;
    if (size > DEFINITIONS_MAX_CHARS) return '';
    lines.push(line.replace(/\r$/, ''));
  }
  // A blank line between them: a definition right below a footnote's would be read as the footnote's text.
  return lines.join('\n\n');
}

/** Shifts every position under `node` by `offset` characters and `lines` lines (a chunk starts at a line start). */
function shiftPositions(node: Nodes, offset: number, lines: number): void {
  const p = node.position;
  if (p) {
    p.start = { line: p.start.line + lines, column: p.start.column, offset: (p.start.offset ?? 0) + offset };
    p.end = { line: p.end.line + lines, column: p.end.column, offset: (p.end.offset ?? 0) + offset };
  }
  if ('children' in node) for (const child of node.children as Nodes[]) shiftPositions(child, offset, lines);
}

function countLines(body: string, from: number, to: number): number {
  let n = 0;
  for (let i = body.indexOf('\n', from); i !== -1 && i < to; i = body.indexOf('\n', i + 1)) n++;
  return n;
}

/** A parse that took this long is remembered. */
const COSTLY_MS = 100;
/** What is remembered in all: about 60 MB, or one tree larger than that. The text a tree holds counts as nodes of the same size. */
const COSTLY_NODES_MAX = 200_000;
const COSTLY_TEXTS_MAX = 1_000;
/** By the hash of the text, the least recently used first: its tree, or why there is none. */
const costly = new Map<string, { tree?: Root; nodes: number; error?: unknown }>();
let costlyNodes = 0;

function countNodes(node: Nodes): number {
  let n = 1;
  if ('children' in node) for (const child of node.children) n += countNodes(child);
  return n;
}

function copyNode<T extends Nodes>(node: T): T {
  const copy = { ...node };
  if (node.position) copy.position = { start: { ...node.position.start }, end: { ...node.position.end } };
  if ('children' in node) {
    const children: Nodes[] = [];
    for (const child of node.children) children.push(copyNode(child));
    (copy as { children: Nodes[] }).children = children;
  }
  return copy;
}

/**
 * parseMarkdownAst, but a text that is costly to parse is parsed once, whoever asks for it and however often. Some
 * constructs take seconds in one piece (40,000 characters of `*a_ `, a wide table, deep nesting); the save, each read of
 * a section and each refused edit of such a page would hold up everything else for that long again.
 */
function parsePiece(text: string): Root {
  const bytes = Buffer.from(text, 'utf16le');
  const key = createHash('sha256').update(bytes).digest('base64');
  let known = costly.get(key);
  if (!known) {
    const started = performance.now();
    known = { nodes: 0 };
    try {
      // From the bytes: a part of a string keeps all of it, here the whole page, in memory.
      known.tree = parseMarkdownAst(bytes.toString('utf16le'));
    } catch (error) {
      known.error = error; // Nested deeper than the parser's recursion goes.
    }
    if (known.tree && performance.now() - started < COSTLY_MS) return known.tree;
    if (known.tree) known.nodes = countNodes(known.tree) + Math.ceil(text.length / 150);
    costlyNodes += known.nodes;
  }
  costly.delete(key);
  costly.set(key, known);
  for (const [oldest, { nodes }] of costly) {
    if (oldest === key || (costlyNodes <= COSTLY_NODES_MAX && costly.size <= COSTLY_TEXTS_MAX)) break;
    costly.delete(oldest);
    costlyNodes -= nodes;
  }
  if (!known.tree) throw known.error;
  return copyNode(known.tree);
}

/** The pieces a big body is cut into, in order, with their trees: [start, end) offsets that cover it. */
function* chunkTrees(body: string, atHeadings = false): Generator<{ start: number; end: number; tree: Root }, void, unknown> {
  const defs = definitionLines(body);
  let line = 0;
  // A blank line and the heading end every block but an open fence or raw HTML, which would go on in the next piece.
  const parse = (text: string, gap = /\n[ \t]*\r?\n$/.test(text) ? '' : '\n\n'): Root => parsePiece(`${text}${gap}# .\n\n${defs}\n`);
  for (let start = 0; start < body.length; ) {
    let end = nextCut(body, start, start, atHeadings);
    let text = '';
    let tree: Root;
    const take = (cut: number, gap?: string): void => {
      end = cut;
      text = body.slice(start, end);
      tree = end === body.length && !defs ? parsePiece(text) : parse(text, gap);
    };
    take(end);
    for (let leaf = openLeaf(tree!, text); leaf; leaf = openLeaf(tree!, text)) {
      const leafLine = body.lastIndexOf('\n', start + leaf.at - 1) + 1;
      if (leaf.top && leafLine > start) {
        take(leafLine, ''); // The next piece begins with the leaf.
        break;
      }
      if (leaf.top && end === body.length) {
        tree = parsePiece(text); // It is open to the end of the page.
        break;
      }
      const after = leafEnd(body, end, leaf);
      if (!leaf.top) {
        if (after > end) take(after);
        break;
      }
      take(nextCut(body, start, Math.max(after, 2 * end - start), atHeadings));
    }
    // What was added for the piece is not the piece's: drop it (it starts past its end).
    tree!.children = tree!.children.filter((c) => (c.position?.start.offset ?? 0) < text.length);
    for (const child of tree!.children) shiftPositions(child, start, line);
    yield { start, end, tree: tree! };
    line += countLines(body, start, end);
    start = end;
  }
}

/** Where a big body is cut (see chunkTrees); one piece when it is small. */
export function parseChunks(body: string, atHeadings = false): Array<[number, number]> {
  if (body.length <= PARSE_CHUNK_THRESHOLD) return [[0, body.length]];
  return [...chunkTrees(body, atHeadings)].map(({ start, end }) => [start, end]);
}

function mergeTrees(body: string, trees: Root[]): Root {
  const children = trees.flatMap((t) => t.children);
  const lastLine = countLines(body, 0, body.length) + 1;
  const lastCol = body.length - (body.lastIndexOf('\n') + 1) + 1;
  return { type: 'root', children, position: { start: { line: 1, column: 1, offset: 0 }, end: { line: lastLine, column: lastCol, offset: body.length } } };
}

/** parseMarkdownAst for what the index reads, linear in the size of the body (see above); small bodies are parsed whole. */
export function parseMarkdownAstChunked(body: string): Root {
  if (body.length <= PARSE_CHUNK_THRESHOLD) return parsePiece(body);
  return mergeTrees(body, [...chunkTrees(body)].map((piece) => piece.tree));
}

/** A macrotask turn: lets timers, I/O and pending requests run. */
export function yieldToEventLoop(): Promise<void> {
  return new Promise((resolve) => setImmediate(resolve));
}

/**
 * A cooperative loop's checkpoint: `await tick()` yields to the event loop once `budgetMs` of synchronous work has
 * passed since the last yield (and is free otherwise) — for loops over thousands of rows or documents.
 */
export function timeSlicer(budgetMs = 25): () => Promise<void> {
  let since = performance.now();
  return async () => {
    if (performance.now() - since < budgetMs) return;
    await yieldToEventLoop();
    since = performance.now();
  };
}

/**
 * parseMarkdownAstChunked that yields to the event loop between chunks — for the scan and the save path. `whole`: up to
 * this size the body is parsed in one piece. `atHeadings` as in nextCut, for a reader that needs whole blocks.
 */
export async function parseMarkdownAstAsync(body: string, whole = PARSE_CHUNK_THRESHOLD, atHeadings = false): Promise<Root> {
  if (body.length <= whole) return parsePiece(body);
  const trees: Root[] = [];
  for (const { tree } of chunkTrees(body, atHeadings)) {
    trees.push(tree);
    await yieldToEventLoop();
  }
  return mergeTrees(body, trees);
}

/** [start, end) source offsets of every code node of `tree`: fenced and indented blocks, inline code spans. */
export function codeRanges(tree: Root): Array<[number, number]> {
  const out: Array<[number, number]> = [];
  const walk = (node: Nodes): void => {
    if (node.type === 'code' || node.type === 'inlineCode') {
      const start = node.position?.start.offset;
      const end = node.position?.end.offset;
      if (start !== undefined && end !== undefined) out.push([start, end]);
      return;
    }
    if ('children' in node) for (const child of node.children as Nodes[]) walk(child);
  };
  walk(tree);
  return out;
}

export const CODE_MASK_CHAR = '\u0001';

/** A copy of `body` of the same length with every character in `ranges` blanked (newlines kept), so offsets found in the copy splice into the original. */
export function maskRanges(body: string, ranges: ReadonlyArray<readonly [number, number]>): string {
  if (ranges.length === 0) return body;
  const chars = body.split('');
  for (const [from, to] of ranges) {
    for (let i = from; i < to && i < chars.length; i++) if (chars[i] !== '\n' && chars[i] !== '\r') chars[i] = CODE_MASK_CHAR;
  }
  return chars.join('');
}

/** Could `body` hold a code node at all? A fence or span needs a backtick or `~~~`, an indented block a line that starts with a tab or four spaces. */
function mayHoldCode(body: string): boolean {
  return body.includes('`') || body.includes('~~~') || /^(?: {4}|\t)/m.test(body);
}

/** The last bodies masked: a rename of a directory runs both rewriters once per moved page over the same source text. */
const maskCache = new Map<string, string>();
const MASK_CACHE_SIZE = 32;

/**
 * `body` with its code blanked (see maskRanges): what the link regexes of the
 * rewriters run on. The same length as `body`; the SAME string when there is no
 * code.
 */
export function maskCode(body: string): string {
  if (!mayHoldCode(body)) return body;
  const cached = maskCache.get(body);
  if (cached !== undefined) return cached;
  const masked = maskRanges(body, codeRanges(parseMarkdownAstChunked(body)));
  if (maskCache.size >= MASK_CACHE_SIZE) maskCache.delete(maskCache.keys().next().value as string);
  maskCache.set(body, masked);
  return masked;
}
