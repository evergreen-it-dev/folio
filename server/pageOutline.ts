/**
 * A document's text cut into sections, for reading a part of a page over MCP
 * (read_page `heading` / `startLine`).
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
import type { Nodes, Parents, Root } from 'mdast';
import { createSlugDeduper, slugifyHeading } from '../shared/headingSlug.js';
import { badRequest } from './errors.js';
import { headingEntry, type ParsedHeading } from './indexV2/parse.js';
import { parseMarkdownAstAsync } from './markdownAst.js';

export interface OutlineHeading extends Omit<ParsedHeading, 'position'> {
  /** Last line of its section. */
  sectionEnd: number;
  /** The block quote or list item it stands in, if any. */
  container: Parents | undefined;
}

export class PageOutline {
  readonly lines: string[];

  private constructor(
    readonly text: string,
    readonly headings: OutlineHeading[],
  ) {
    this.lines = linesOf(text);
  }

  /** Yields to the event loop while it parses a long text. */
  static async parse(text: string): Promise<PageOutline> {
    return new PageOutline(text, outlineOf(await parseMarkdownAstAsync(text), linesOf(text).length));
  }
}

function outlineOf(tree: Root, end: number): OutlineHeading[] {
  const slugOf = createSlugDeduper();
  const headings: OutlineHeading[] = [];
  const collect = (node: Nodes, container?: Parents): void => {
    if (node.type === 'heading') {
      const { anchor, ...h } = headingEntry(node);
      headings.push({ ...h, slug: slugOf(anchor), sectionEnd: container ? container.position!.end.line : end, container });
    } else if ('children' in node) for (const child of node.children as Nodes[]) collect(child, node.type === 'root' ? undefined : node);
  };
  collect(tree);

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
    next[h.level] = h.line;
  }
  return headings;
}

/** The lines of a text; the end of a final newline is not a line of its own. */
function linesOf(text: string): string[] {
  const lines = text.split('\n');
  if (lines[lines.length - 1] === '') lines.pop();
  return lines;
}

/** Last line in `from`..`to` that is not blank; `from - 1` when all are. */
function lastFilledLine(lines: string[], from: number, to: number): number {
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
function findHeading(outline: PageOutline, wanted: string): OutlineHeading {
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
