/**
 * A document's text cut into sections, for the MCP tools that read or change a
 * part of a page (read_page `heading` / `startLine`, edit_page's `insert`).
 *
 * Headings come from the page index's own parser (indexV2/parse.ts), so the
 * anchors, labels and line numbers are those get_page_metadata returns: 1-based
 * lines of the BODY (front matter is not counted), and a `#` line inside a code
 * fence is not a heading. The outline is always made from the text at hand, never
 * from the index, which follows an open page with a delay.
 *
 * A section runs from its heading to the next heading of the same or a higher
 * level, subsections included. A heading inside a block quote or a list item has
 * an anchor like any other but starts no section of the page: its section ends
 * with the quote or list item it stands in.
 *
 * Every text here has "\n" line endings (collab.normalizeEol).
 */
import type { Nodes, Parents, Root, RootContent } from 'mdast';
import { createSlugDeduper, slugifyHeading } from '../shared/headingSlug.js';
import { badRequest } from './errors.js';
import { headingEntry, type ParsedHeading } from './indexV2/parse.js';
import { PARSE_CHUNK_CHARS, parseMarkdownAstAsync } from './markdownAst.js';

export interface OutlineHeading extends Omit<ParsedHeading, 'position'> {
  /** Last line of the heading itself: past `line` for one that is underlined with `===` or `---`. */
  lastLine: number;
  /** Last line of its section. */
  sectionEnd: number;
  /** Last line of its own text, before the first subheading. */
  ownEnd: number;
  /** The block quote or list item it stands in, if any. */
  container: Parents | undefined;
}

/** The page from one top-level heading to the next (the first part: up to the first heading). Its lines and offsets count from its start. */
interface Part {
  text: string;
  /** Line breaks in `text`. */
  breaks: number;
  headings: Array<ReturnType<typeof headingEntry> & { lastLine: number; container: Parents | undefined; containerEnd: number }>;
  blocks: Array<{ node: RootContent; line: number; lastLine: number }>;
  /** What to subtract from the positions inside `blocks`' nodes: the parse they come from may have started earlier. */
  nodeLine: number;
  nodeOffset: number;
}

/** A top-level block, with what to add to the positions inside its node. */
export interface PlacedBlock {
  node: RootContent;
  line: number;
  offset: number;
}

const countBreaks = (text: string): number => {
  let n = 0;
  for (let i = text.indexOf('\n'); i !== -1; i = text.indexOf('\n', i + 1)) n++;
  return n;
};

/** Cuts `text`, parsed as `tree`, at its top-level headings. */
function partsOf(text: string, tree: Root): Part[] {
  const cuts: Array<{ start: number; line: number; blocks: RootContent[] }> = [{ start: 0, line: 0, blocks: [] }];
  for (const block of tree.children) {
    const at = block.position!.start;
    if (block.type === 'heading') cuts.push({ start: at.offset! - (at.column - 1), line: at.line - 1, blocks: [] });
    cuts[cuts.length - 1].blocks.push(block);
  }
  return cuts.map(({ start, line, blocks }, i): Part => {
    const partText = text.slice(start, cuts[i + 1]?.start ?? text.length);
    const part: Part = { text: partText, breaks: countBreaks(partText), headings: [], blocks: [], nodeLine: line, nodeOffset: start };
    for (const block of blocks) {
      const lastLine = block.position!.end.line - line;
      part.blocks.push({ node: block, line: block.position!.start.line - line, lastLine });
      const collect = (node: Nodes, container?: Parents): void => {
        if (node.type === 'heading') {
          const entry = headingEntry(node);
          part.headings.push({ ...entry, line: entry.line - line, lastLine: node.position!.end.line - line, container, containerEnd: (container ?? node).position!.end.line - line });
        } else if ('children' in node) for (const child of node.children as Nodes[]) collect(child, node);
      };
      collect(block);
    }
    return part;
  });
}

export class PageOutline {
  readonly lines: string[];
  private cachedHeadings: OutlineHeading[] | undefined;

  private constructor(
    readonly text: string,
    private readonly parts: Part[],
    /** Characters parsed to get here from the outline this one was made from. */
    readonly parsedChars: number,
  ) {
    this.lines = linesOf(text);
  }

  /** Yields to the event loop while it parses a long text; `whole` as in parseMarkdownAstAsync. */
  static async parse(text: string, whole?: number): Promise<PageOutline> {
    return new PageOutline(text, partsOf(text, await parseMarkdownAstAsync(text, whole)), text.length);
  }

  /**
   * The outline of `next`, a changed version of this text: only the parts the change touches are parsed again. A
   * top-level heading closes every block before it, so what follows is as it was as long as the next heading is still
   * read as one — it is not when the change opens a code fence, say; then the rest of the page is parsed too. (A
   * reference link in a changed heading may be labelled with its brackets when its definition is elsewhere; the anchor
   * is the same.)
   */
  async updated(next: string): Promise<PageOutline> {
    const { text, parts } = this;
    if (next === text) return this;
    const { same, sameEnd } = commonEnds(text, next);

    const starts: number[] = [];
    let at = 0;
    for (const part of parts) {
      starts.push(at);
      at += part.text.length;
    }
    const partAt = (offset: number): number => {
      let i = starts.length - 1;
      while (i > 0 && starts[i] > offset) i--;
      return i;
    };
    // One part more at the start: a heading that goes away leaves its text to the part before it.
    const first = Math.max(0, partAt(same) - 1);
    const last = partAt(text.length - sameEnd);
    const after = parts[last + 1];
    if (after) {
      const heading = after.headings[0];
      const probe = after.text.split('\n', heading.lastLine).join('\n');
      const changed = next.slice(starts[first], next.length - (text.length - starts[last + 1]));
      const tree = await parseMarkdownAstAsync(changed + probe, PARSE_CHUNK_CHARS);
      const end = tree.children.pop();
      if (end?.type === 'heading' && end.depth === heading.level && end.position!.start.line === countBreaks(changed) + 1) {
        return new PageOutline(next, [...parts.slice(0, first), ...withoutEmptyHead(partsOf(changed, tree), first), ...parts.slice(last + 1)], changed.length);
      }
    }
    const rest = next.slice(starts[first]);
    return new PageOutline(next, [...parts.slice(0, first), ...withoutEmptyHead(partsOf(rest, await parseMarkdownAstAsync(rest, PARSE_CHUNK_CHARS)), first)], rest.length);
  }

  get headings(): OutlineHeading[] {
    if (this.cachedHeadings) return this.cachedHeadings;
    const slugOf = createSlugDeduper();
    const end = this.lines.length;
    const headings: OutlineHeading[] = [];
    let before = 0;
    for (const part of this.parts) {
      for (const { anchor, containerEnd, ...h } of part.headings) {
        const sectionEnd = h.container ? before + containerEnd : end;
        headings.push({ ...h, slug: slugOf(anchor), line: before + h.line, lastLine: before + h.lastLine, sectionEnd, ownEnd: sectionEnd });
      }
      before += part.breaks;
    }

    // From the last heading up: the line of the next top-level heading of every level.
    const next: number[] = new Array<number>(7).fill(Infinity);
    for (let i = headings.length - 1; i >= 0; i--) {
      const h = headings[i];
      if (h.container) {
        let j = i + 1;
        while (headings[j]?.line <= h.sectionEnd && (headings[j].container !== h.container || headings[j].level > h.level)) j++;
        if (headings[j]?.line <= h.sectionEnd) h.sectionEnd = headings[j].line - 1;
        continue;
      }
      h.sectionEnd = Math.min(end, ...next.slice(1, h.level + 1).map((line) => line - 1));
      h.ownEnd = Math.min(end, ...next.map((line) => line - 1));
      next[h.level] = h.line;
    }
    return (this.cachedHeadings = headings);
  }

  /** The top-level blocks, first to last. */
  get blocks(): PlacedBlock[] {
    const blocks: PlacedBlock[] = [];
    let line = 0;
    let offset = 0;
    for (const part of this.parts) {
      for (const { node } of part.blocks) blocks.push({ node, line: line - part.nodeLine, offset: offset - part.nodeOffset });
      line += part.breaks;
      offset += part.text.length;
    }
    return blocks;
  }

  /** The top-level block that holds a line. */
  blockAt(line: number): PlacedBlock | undefined {
    let lineBefore = 0;
    let offsetBefore = 0;
    for (const part of this.parts) {
      const own = line - lineBefore;
      // The last one that starts there or before: an open fence in a quote ends at the start of the line after it, where the next block may start.
      const block = part.blocks.filter((b) => b.line <= own).pop();
      if (block && own <= block.lastLine && (own <= part.breaks || part === this.parts[this.parts.length - 1])) return { node: block.node, line: lineBefore - part.nodeLine, offset: offsetBefore - part.nodeOffset };
      lineBefore += part.breaks;
      offsetBefore += part.text.length;
    }
    return undefined;
  }
}

/** Every text is cut into a part before its first heading and the rest; in the middle of a page that first part is empty. */
function withoutEmptyHead(parts: Part[], index: number): Part[] {
  return index > 0 && parts[0].text === '' ? parts.slice(1) : parts;
}

/** How many characters two texts share at the start and, after those, at the end. */
export function commonEnds(a: string, b: string): { same: number; sameEnd: number } {
  const max = Math.min(a.length, b.length);
  let same = 0;
  while (same < max && a.charCodeAt(same) === b.charCodeAt(same)) same++;
  let sameEnd = 0;
  while (sameEnd < max - same && a.charCodeAt(a.length - 1 - sameEnd) === b.charCodeAt(b.length - 1 - sameEnd)) sameEnd++;
  return { same, sameEnd };
}

/** The lines of a text; the end of a final newline is not a line of its own. */
export function linesOf(text: string): string[] {
  const lines = text.split('\n');
  if (lines[lines.length - 1] === '') lines.pop();
  return lines;
}

/** Last line in `from`..`to` that is not blank; `from - 1` when all are. */
export function lastFilledLine(lines: string[], from: number, to: number): number {
  let line = to;
  while (line >= from && lines[line - 1].trim() === '') line--;
  return line;
}

const CANDIDATES_MAX = 20;
const LABEL_MAX = 80;

const shortened = (text: string): string => (text.length > LABEL_MAX ? `${Array.from(text).slice(0, LABEL_MAX).join('')}…` : text);

const labelled = (h: OutlineHeading): string => `"#${h.slug}" (line ${h.line}: ${shortened(h.text)})`;

function candidateList(headings: OutlineHeading[]): string {
  const more = headings.length - CANDIDATES_MAX;
  return `${headings.slice(0, CANDIDATES_MAX).map(labelled).join(', ')}${more > 0 ? `, and ${more} more (get_page_metadata lists all)` : ''}`;
}

/**
 * The heading a caller names: `#anchor` (as in a link), `## Heading` (as in the page: level and text), or a bare name,
 * which must be the anchor or the text of exactly one heading. Never a merely similar one ("C#" and "C++" have the same
 * anchor text): those are only listed in the error.
 */
export function findHeading(outline: PageOutline, wanted: string): OutlineHeading {
  const { headings } = outline;
  if (headings.length === 0) throw badRequest('this page has no headings');
  const input = wanted.trim();
  const marker = /^(#{1,6})[ \t]+(?=\S)/.exec(input);
  const isAnchor = /^#[^#\s]/.test(input);
  const name = input.slice(marker ? marker[0].length : isAnchor ? 1 : 0);
  if (name === '') throw badRequest('the heading is blank');
  const matches = headings.filter((h) => (marker ? h.level === marker[1].length && h.text === name : h.slug === name || (!isAnchor && h.text === name)));
  if (matches.length === 1) return matches[0];
  if (matches.length > 1) throw badRequest(`${matches.length} headings match "${shortened(name)}"; pass the anchor of one, with its #: ${candidateList(matches)}`);
  const slug = slugifyHeading(name);
  const similar = headings.filter((h) => slug !== '' && h.slug.includes(slug));
  throw badRequest(`no heading "${shortened(input)}" on this page. ${similar.length > 0 ? 'Similar' : 'Its headings'}: ${candidateList(similar.length > 0 ? similar : headings)}`);
}

export interface PagePart {
  markdown: string;
  range: { startLine: number; endLine: number; totalLines: number; heading?: { level: number; text: string; slug: string } };
}

/** The section of `heading`, subsections included, without the blank lines that end it. */
export function readSection(outline: PageOutline, heading: string): PagePart {
  const h = findHeading(outline, heading);
  const endLine = lastFilledLine(outline.lines, h.line, h.sectionEnd);
  return {
    markdown: outline.lines.slice(h.line - 1, endLine).join('\n'),
    range: { startLine: h.line, endLine, totalLines: outline.lines.length, heading: { level: h.level, text: h.text, slug: h.slug } },
  };
}

/** Lines `startLine`..`endLine`, both included; an end past the page is the end of the page. */
export function readLines(text: string, startLine = 1, endLine = Infinity): PagePart {
  const lines = linesOf(text);
  if (startLine > endLine) throw badRequest(`startLine (${startLine}) is after endLine (${endLine})`);
  if (startLine > lines.length) throw badRequest(`the page has ${lines.length} lines; startLine ${startLine} is past its end`);
  const end = Math.min(endLine, lines.length);
  return { markdown: lines.slice(startLine - 1, end).join('\n'), range: { startLine, endLine: end, totalLines: lines.length } };
}
