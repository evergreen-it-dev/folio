/**
 * Targeted edits of a document's text (MCP edit_page).
 *
 * Working them out can take seconds on a long page (an `insert` needs its parsed outline), and the write itself must
 * not wait for anything: so they are worked out on a copy of the text first, giving the event loop its turns, and
 * writePageEdits then only puts the finished splices into the text that is current at the moment of writing. The
 * splices let an open page change only where an edit touches it, so typing elsewhere in the page is left alone.
 *
 * Edits apply in order, each to the text the previous one left. Any edit that cannot be applied throws, and nothing is
 * written.
 */
import type { List, Nodes } from 'mdast';
import { z } from 'zod';
import type { PageMeta } from '../shared/contracts.js';
import { bodyRevision, changeDocBody, normalizeEol, requireStorableText, RevisionConflictError, type BodyChange, type BodyEdit, type BodySplice } from './collab.js';
import { isDemoMode } from './demo.js';
import { DEMO_MCP_MAX_WRITE_ARGS_BYTES } from './demoLimits.js';
import { badRequest, conflict, HttpError } from './errors.js';
import { PARSE_CHUNK_CHARS, parseMarkdownAstAsync, timeSlicer } from './markdownAst.js';
import { commonEnds, findHeading, lastFilledLine, linesOf, PageOutline, type OutlineHeading, type PlacedBlock } from './pageOutline.js';
import { nearMiss, occurrences, visibleJson } from './textMatch.js';

export const EDITS_MAX = 20;
/** Most characters in one text of an edit. */
export const EDIT_TEXT_MAX = 200_000;
/** A page that edits may not grow past, and the most text one call takes out and puts in (one `replaceAll` could otherwise multiply a long text). */
const PAGE_MAX = 5_000_000;
/** Places one call changes: about 40 ms of work in an open page, during which nothing else runs, and 400 KB more for its history. */
const PLACES_MAX = 10_000;
/** Characters one call parses besides the page itself (about 2 s per million, in slices): inserted texts, and the sections changed before an `insert`. */
const PARSED_CHARS_MAX = 2_000_000;
/** Line numbers named in an error. */
const LINES_LISTED_MAX = 10;
const OCCURRENCES_COUNTED_MAX = 1_000;
/** Longest passage an error quotes. */
const QUOTED_MAX = 1_000;
/** Times the edits are worked out again because the page changed right where they apply. */
const WRITE_ATTEMPTS = 5;

export const pageEditSchema = z.discriminatedUnion('op', [
  z.strictObject({
    op: z.literal('replace'),
    oldText: z.string().min(1).max(EDIT_TEXT_MAX).describe('Text to replace, exactly as read_page returns it. Must occur once in the page, unless replaceAll is set. Over several lines take whole lines; to delete a line, take its line break too'),
    newText: z.string().max(EDIT_TEXT_MAX).describe('The text that takes its place; "" deletes it. To add something between two lines, replace both with both plus the addition'),
    replaceAll: z.boolean().optional().describe('Replace every occurrence'),
  }),
  z.strictObject({
    op: z.literal('insert'),
    text: z.string().min(1).max(EDIT_TEXT_MAX).describe('Markdown to add. Blank lines around it are handled; a list item continues the list it lands next to'),
    position: z.enum(['start', 'end']).describe("Of the heading's own text, or of the page. end = before its first subheading; text that starts with a heading goes after the subsections"),
    heading: z.string().optional().describe('Exact text or anchor of the heading; "#anchor" when several match. Omit for the page itself (start = below its title)'),
  }),
]);
export type PageEdit = z.infer<typeof pageEditSchema>;
type ReplaceEdit = Extract<PageEdit, { op: 'replace' }>;
type InsertEdit = Extract<PageEdit, { op: 'insert' }>;

/**
 * Applies `edits` to `text` ("\n" line endings), yielding to the event loop. Throws a 400 naming the edit that does not
 * apply. `outline`: that of `text`, if it is known.
 */
export async function applyPageEdits(text: string, edits: PageEdit[], outline?: PageOutline): Promise<Required<BodyEdit>> {
  const tick = timeSlicer();
  const splices: BodySplice[] = [];
  let changedChars = 0;
  let parsedChars = 0;
  for (const [index, edit] of edits.entries()) {
    await tick();
    try {
      let made: BodySplice[];
      if (edit.op === 'replace') made = await replaceSplices(text, edit, tick);
      else {
        // Of the text as the edits so far left it.
        const known: PageOutline | undefined = outline;
        outline = known ? await known.updated(text) : await PageOutline.parse(text);
        if (known && outline !== known) parsedChars += outline.parsedChars;
        parsedChars += edit.text.length;
        if (parsedChars > PARSED_CHARS_MAX && index > 0) throw badRequest('too many inserts in sections this long; send them in several calls');
        await tick();
        made = [await insertSplice(text, edit, outline)];
      }
      if (made.length === 0) continue;
      if (splices.length + made.length > PLACES_MAX) throw badRequest(`one call changes at most ${PLACES_MAX} places`);
      const [out, put] = made.reduce(([o, p], s) => [o + s.remove.length, p + s.insert.length], [0, 0]);
      const grown = text.length - out + put;
      if (grown > PAGE_MAX && put > out) throw badRequest(`the page would grow to ${grown} characters (at most ${PAGE_MAX})`);
      changedChars += out + put;
      if (changedChars > PAGE_MAX && splices.length > 0) throw badRequest('the edits change too much text for one call; send them in several calls');
      const next = spliced(text, made);
      // The demo caps what one write call sends (demoLimits.ts); replaceAll would grow a page past that from small arguments.
      if (put > out && isDemoMode() && Buffer.byteLength(next) > DEMO_MCP_MAX_WRITE_ARGS_BYTES) {
        throw badRequest(`this is a public demo: an edit may not grow a page past ${DEMO_MCP_MAX_WRITE_ARGS_BYTES / 1024} KiB`);
      }
      if (edit.op === 'insert') await requireHeadingsBelow(outline!, made[0], next);
      text = next;
      splices.push(...made);
    } catch (err) {
      if (!(err instanceof HttpError)) throw err;
      const which = edits.length > 1 ? `edit ${index + 1} of ${edits.length}` : 'the edit';
      const lines = index > 0 ? ' Line numbers are those after the edits before it.' : '';
      throw badRequest(`${which} does not apply, nothing was written: ${err.message}.${lines}`);
    }
  }
  return { text, splices };
}

/** The edits of one call. Keeps the outline of the page between texts, so that only what changed in it is parsed again. */
export class PageEditor {
  private constructor(private readonly edits: PageEdit[], private outline: PageOutline | undefined) {}

  static async open(text: string, edits: PageEdit[]): Promise<PageEditor> {
    return new PageEditor(edits, edits.some((edit) => edit.op === 'insert') ? await PageOutline.parse(text) : undefined);
  }

  async apply(text: string): Promise<Required<BodyEdit>> {
    this.outline = await this.outline?.updated(text);
    return applyPageEdits(text, this.edits, this.outline);
  }
}

/** The page changed since the edits were worked out, where they apply. */
class TextMoved extends Error {
  constructor(readonly current: string) {
    super('the page changed meanwhile');
  }
}

/** Writes the edits into the page, whose text was `text` a moment ago. */
export async function writePageEdits(id: string, text: string, editor: PageEditor, baseRevision?: string): Promise<BodyChange & { meta: PageMeta }> {
  for (let attempt = 1; ; attempt++) {
    if (baseRevision !== undefined && bodyRevision(text) !== baseRevision) throw new RevisionConflictError(bodyRevision(text));
    const edited = await editor.apply(text);
    try {
      return await changeDocBody(
        id,
        (current) => {
          const now = onCurrentText(text, edited, current);
          if (!now) throw new TextMoved(current);
          return now;
        },
        undefined,
        undefined,
        baseRevision,
      );
    } catch (err) {
      if (!(err instanceof TextMoved)) throw err;
      if (attempt === WRITE_ATTEMPTS) throw conflict('somebody is changing the page right where these edits apply; nothing was written. Try again in a moment');
      text = err.current;
    }
  }
}

/**
 * `edited`, worked out on `before`, for the text the page has now: the same splices, moved along, as long as what changed
 * meanwhile is at least a line away from all of them (how a text joins the page depends on the lines next to it). The
 * result is the same as if the edits had come just before that change, also where they would not be made on the text it
 * left (it repeats an `oldText`, say). Else undefined.
 */
export function onCurrentText(before: string, edited: Required<BodyEdit>, current: string): Required<BodyEdit> | undefined {
  if (current === before) return edited;
  const { same, sameEnd } = commonEnds(before, current);
  const sameFrom = before.length - sameEnd;
  const from = lineAway(before, same - 1, -1);
  const to = lineAway(before, sameFrom, 1) + 1;
  const splices: BodySplice[] = [];
  /** How far the splices so far push what stands after them. */
  let pushed = 0;
  for (const splice of edited.splices) {
    if (splice.at + splice.remove.length <= from + pushed) {
      splices.push(splice);
      pushed += splice.insert.length - splice.remove.length;
    } else if (splice.at >= to + pushed) splices.push({ ...splice, at: splice.at + current.length - before.length });
    else return undefined;
  }
  return { text: edited.text.slice(0, same + pushed) + current.slice(same, current.length - sameEnd) + edited.text.slice(sameFrom + pushed), splices };
}

/** From `at` on in the direction `step`: the first offset by which both a line break and other text were passed; outside of `text` when there is none. */
function lineAway(text: string, at: number, step: 1 | -1): number {
  let brk = false;
  let filled = false;
  for (; at >= 0 && at < text.length; at += step) {
    if (text[at] === '\n') brk = true;
    else if (text[at].trim() !== '') filled = true;
    if (brk && filled) return at;
  }
  return at;
}

/** `text` with splices applied that stand from its end to its start. */
function spliced(text: string, splices: BodySplice[]): string {
  const parts: string[] = [];
  let end = text.length;
  for (const { at, remove, insert } of splices) {
    parts.push(text.slice(at + remove.length, end), insert);
    end = at;
  }
  parts.push(text.slice(0, end));
  return parts.reverse().join('');
}

/** A text of an edit, with "\n" line endings; refused when a file or the database could not hold it. */
function givenText(text: string): string {
  if (/\p{Surrogate}/u.test(text)) throw badRequest('the text holds half of a character (a lone surrogate)');
  requireStorableText(text);
  return normalizeEol(text);
}

// ---------------------------------------------------------------------------
// replace
// ---------------------------------------------------------------------------

/** From the end of the text to its start, so that each offset holds while they are applied one by one. */
async function replaceSplices(text: string, edit: ReplaceEdit, tick: () => Promise<void>): Promise<BodySplice[]> {
  const oldText = givenText(edit.oldText);
  const newText = givenText(edit.newText);
  const found = occurrences(text, oldText, edit.replaceAll ? { max: PLACES_MAX + 1 } : { max: OCCURRENCES_COUNTED_MAX, overlapping: true });
  if (found.length === 0) throw badRequest(await notFoundMessage(text, oldText, tick));
  if (found.length > 1 && !edit.replaceAll) {
    const count = found.length === OCCURRENCES_COUNTED_MAX ? `at least ${found.length}` : String(found.length);
    throw badRequest(`oldText occurs ${count} times (${listLines(text, found)}); add surrounding text to make it unique, or set replaceAll`);
  }
  if (oldText === newText) return [];
  return found.reverse().map((at) => ({ at, remove: oldText, insert: newText }));
}

/** "line 3", "lines 3, 9, 12 and 4 more", for ascending offsets. */
function listLines(text: string, offsets: number[]): string {
  const lines: number[] = [];
  let line = 1;
  let from = 0;
  for (const offset of offsets.slice(0, LINES_LISTED_MAX)) {
    for (let nl = text.indexOf('\n', from); nl !== -1 && nl < offset; nl = text.indexOf('\n', from)) {
      line++;
      from = nl + 1;
    }
    if (lines[lines.length - 1] !== line) lines.push(line);
  }
  const more = offsets.length - LINES_LISTED_MAX;
  return `${lines.length === 1 ? 'line' : 'lines'} ${lines.join(', ')}${more > 0 ? ` and ${more} more` : ''}`;
}

/** Points at the place the caller probably meant: the text often differs only in a later line, or in what one does not see. */
async function notFoundMessage(text: string, oldText: string, tick: () => Promise<void>): Promise<string> {
  const near = await nearMiss(text, oldText, tick);
  if (near) {
    const passage = text.slice(near.start, near.end);
    const first = linesOf(text.slice(0, near.start + 1)).length;
    const last = first + linesOf(passage).length - 1;
    const where = first === last ? `line ${first} differs` : `lines ${first} to ${last} differ`;
    const how = passage.length > QUOTED_MAX ? 'read them again and copy them exactly' : `the exact text there, as a JSON string: ${visibleJson(passage)}`;
    return `oldText was not found in the page, but ${where} from it only in blanks, line breaks, quotes, dashes or the form of accented characters; ${how}`;
  }
  const oldLines = linesOf(oldText);
  const start = oldLines.find((line) => line.trim() !== '')?.trim();
  const starts = oldLines.length > 1 && start ? occurrences(text, start, { max: LINES_LISTED_MAX }) : [];
  const hint = starts.length > 0 ? `; its first line is on ${listLines(text, starts)}, so the text differs after it` : '';
  return `oldText was not found in the page${hint}. Copy it exactly from read_page (front matter is not part of the text)`;
}

// ---------------------------------------------------------------------------
// insert
// ---------------------------------------------------------------------------

const topHeadings = (outline: PageOutline): OutlineHeading[] => outline.headings.filter((h) => !h.container);

/**
 * One pure insertion. `end` goes after the last line with text, `start` before the first one, so the blank lines
 * that are there stay as they are; the new text gets one blank line of distance, unless it continues a list or a table.
 */
async function insertSplice(text: string, edit: InsertEdit, outline: PageOutline): Promise<BodySplice> {
  // Inside a page a byte-order mark would be text, and hide the code fence or heading it stands before.
  const given = givenText(edit.text).replace(/^\uFEFF+/, '').trimEnd();
  const block = given.slice(leadingBlankLines(given));
  if (block === '') throw badRequest('the text to insert is blank');
  const { lines } = outline;
  const heading = edit.heading === undefined ? undefined : findHeading(outline, edit.heading);
  if (heading?.container) throw badRequest(`the heading on line ${heading.line} is inside a quote or a list; use replace there`);
  const added = await PageOutline.parse(block, PARSE_CHUNK_CHARS);

  // The lines the text goes to the start or the end of.
  let from = 1;
  let to = lines.length;
  if (heading) {
    from = heading.lastLine + 1;
    to = edit.position === 'end' && isNextSubsection(added, outline, heading) ? heading.sectionEnd : heading.ownEnd;
  } else if (edit.position === 'start') {
    const title = outline.headings[0];
    if (title?.level === 1 && !title.container && lastFilledLine(lines, 1, title.line - 1) === 0) from = title.lastLine + 1;
  }

  const last = lastFilledLine(lines, from, to);
  let first = from;
  while (first <= last && lines[first - 1].trim() === '') first++;
  await requireOwnStructure(added, outline, edit.position === 'end' ? Math.max(last, from - 1) : first - 1, from === 1);

  if (last < from) {
    // Nothing there yet: below the heading, or an empty page.
    if (from === 1) return { at: 0, remove: '', insert: text.startsWith('\n') ? block : `${block}\n` };
    return { at: lineEnd(text, from - 1), remove: '', insert: `\n\n${block}${nextLineFilled(lines, from) ? '\n' : ''}` };
  }
  if (edit.position === 'end') {
    const open = await openedAt(outline, last, block);
    if (open) throw badRequest(`line ${open.line} opens ${open.what} that is never closed, so the text would become part of it; close it first, or use replace`);
    const joined = continuation(outline, text, last, added, 'end');
    // A heading underlined with `===` would take a paragraph right above it into itself.
    const underlined = outline.headings.some((h) => h.line === last + 1 && h.lastLine > h.line);
    return { at: lineEnd(text, last), remove: '', insert: `${joined?.gap ?? '\n\n'}${joined?.block ?? block}${underlined ? '\n' : ''}` };
  }
  const joined = continuation(outline, text, first, added, 'start');
  return { at: lineStart(text, first), remove: '', insert: `${joined?.block ?? block}${joined?.gap ?? '\n\n'}` };
}

/** Whether `added` starts with a heading that can stand after the subsections of `heading` without ending up inside the last one. */
function isNextSubsection(added: PageOutline, outline: PageOutline, heading: OutlineHeading): boolean {
  const [own] = topHeadings(added);
  return own?.line === 1 && topHeadings(outline).every((h) => h.line <= heading.line || h.line > heading.sectionEnd || h.level >= own.level);
}

/** Refuses a text that would take what follows line `after` over: under one of its headings, or into a code fence it leaves open. */
async function requireOwnStructure(added: PageOutline, outline: PageOutline, after: number, atTop: boolean): Promise<void> {
  let next = after + 1;
  while (next <= outline.lines.length && outline.lines[next - 1].trim() === '') next++;
  if (next > outline.lines.length) return;
  const open = await openedAt(added, added.lines.length, outline.lines[next - 1]);
  if (open) throw badRequest(`line ${open.line} of the text opens ${open.what} that is never closed, so line ${next} of the page and what follows would become part of it`);

  const own = topHeadings(added);
  const page = topHeadings(outline);
  if (own.length === 0) return;
  // A title for a page that has none.
  if (atTop && own.length === 1 && own[0].line === 1 && own[0].level === 1 && page.every((h) => h.level > 1)) return;
  const following = page.find((h) => h.line >= next);
  if (following?.line !== next) {
    throw badRequest(`the text on line ${next} of the page would end up under the heading "${own[own.length - 1].text}" of the inserted text; insert it at the end, or use replace`);
  }
  const taker = own.find((h) => h.level < following.level);
  if (!taker) return;
  const way = own[0].line === 1 ? `use headings of level ${following.level} or deeper` : 'insert the part that starts with that heading on its own';
  throw badRequest(`the heading "${taker.text}" (level ${taker.level}) of the inserted text would take over the section "${following.text}" on line ${next} of the page; ${way}`);
}

/**
 * Refuses an insertion that would take the heading below it into a list or an HTML block it ends with. Only one that is
 * indented, or has no blank line above it, can be: any other closes all of those (and a text that leaves a fence or raw
 * HTML open is refused before this).
 */
async function requireHeadingsBelow(outline: PageOutline, { at, insert }: BodySplice, next: string): Promise<void> {
  const breaks = (s: string): number => s.split('\n').length - 1;
  const before = breaks(outline.text.slice(0, at)) + (at === 0 || outline.text[at - 1] === '\n' ? 0 : 1);
  const below = topHeadings(outline).find((h) => h.line > before);
  if (!below) return;
  const line = below.line + breaks(insert);
  if (linesOf(next)[line - 2]?.trim() === '' && !/^[ \t]/.test(outline.lines[below.line - 1])) return;
  if (topHeadings(await outline.updated(next)).some((h) => h.line === line)) return;
  throw badRequest(`the heading "${below.text}" on line ${below.line} of the page would become part of the inserted text; use replace`);
}

/**
 * The code fence or raw HTML that is still open after line `last`, the last one with text, and takes in what is put
 * after it. The parser decides: is a line indented like `text` part of the same block?
 */
async function openedAt(outline: PageOutline, last: number, text: string): Promise<{ line: number; what: string } | undefined> {
  const placed = outline.blockAt(last);
  const node = placed && lastLeaf(placed.node);
  if (!placed || !node?.position || (node.type !== 'code' && node.type !== 'html')) return undefined;
  const line = placed.line + node.position.start.line;
  const opening = outline.lines[line - 1].slice(node.position.start.column - 1);
  // An indented code block goes on after a blank line too, but only with more code.
  if (node.type === 'code' && !/^(```|~~~)/.test(opening)) return undefined;
  const head = outline.lines.slice(placed.line + placed.node.position!.start.line - 1, line);
  const probe = [...head, ...(last > line ? [outline.lines[last - 1]] : []), '', `${/^[ \t]*/.exec(text)![0]}x`];
  const end = lastLeaf(await parseMarkdownAstAsync(probe.join('\n')));
  if (end.position?.start.line !== head.length) return undefined;
  return { line, what: node.type === 'code' ? 'a code fence' : opening.startsWith('<!--') ? 'a comment' : 'raw HTML' };
}

function lastLeaf(node: Nodes): Nodes {
  while ('children' in node && node.children.length > 0) node = node.children[node.children.length - 1];
  return node;
}

function leadingBlankLines(text: string): number {
  let at = 0;
  for (let nl = text.indexOf('\n'); nl !== -1 && text.slice(at, nl).trim() === ''; nl = text.indexOf('\n', at)) at = nl + 1;
  return at;
}

const nextLineFilled = (lines: string[], line: number): boolean => line <= lines.length && lines[line - 1].trim() !== '';

/** Offset where a 1-based line starts. */
function lineStart(text: string, line: number): number {
  let at = 0;
  for (let n = 1; n < line; n++) at = text.indexOf('\n', at) + 1;
  return at;
}

function lineEnd(text: string, line: number): number {
  const nl = text.indexOf('\n', lineStart(text, line));
  return nl === -1 ? text.length : nl;
}

const LIST_MARKER = /^[ \t]*([-*+]|\d{1,9}[.)])(?=[ \t]|$)/;
const TABLE_DELIMITER_ROW = /^[ \t]*\|[ \t|:-]+$/;

/**
 * How the inserted text joins the list or table on `line`, or null when it stands on its own. A list item next to a list
 * of its kind continues it: no blank line between them (one when the list's own items are apart), and the list's own
 * marker, since `* new` below `- old` would start a second list. A table row below a table becomes its next row.
 */
function continuation(outline: PageOutline, text: string, line: number, added: PageOutline, position: 'start' | 'end'): { gap: string; block: string } | null {
  const block = added.text;
  const isRow = (s: string | undefined): boolean => s !== undefined && s.trimStart().startsWith('|');
  if (position === 'end' && isRow(outline.lines[line - 1]) && isRow(block)) {
    const second = added.lines[1];
    return second !== undefined && TABLE_DELIMITER_ROW.test(second) ? null : { gap: '\n', block };
  }

  const placed = outline.blockAt(line);
  if (!placed || !isList(placed)) return null;
  const items = placed.node.children;
  // The two items the new one would stand next to, else (one item) no blank line.
  const apart = position === 'end' ? items[items.length - 1] : items[1];
  const gap = items.length > 1 && outline.lines[placed.line + (apart.position?.start.line ?? 0) - 2]?.trim() === '' ? '\n\n' : '\n';

  // An indented item belongs to a nested list: it goes under the last item as it is.
  if (position === 'end' && /^[ \t]/.test(block)) return LIST_MARKER.test(block) ? { gap: '\n', block } : null;

  // A long list is parsed in pieces: all of those next to the page's list.
  const own: PlacedList[] = [];
  for (const piece of position === 'end' ? added.blocks : added.blocks.reverse()) {
    if (!isList(piece) || Boolean(piece.node.ordered) !== Boolean(placed.node.ordered) || (own[0] && markerSign(block, piece) !== markerSign(block, own[0]))) break;
    own.push(piece);
  }
  if (own.length === 0) return null;
  return { gap, block: withMarker(position === 'end' ? own : own.reverse(), block, markerSign(text, placed)) };
}

type PlacedList = PlacedBlock & { node: List };
const isList = (block: PlacedBlock): block is PlacedList => block.node.type === 'list';

/** `-`, `*` or `+` of a bullet list; `.` or `)` of a numbered one. */
function markerSign(text: string, { node, offset }: PlacedList): string {
  const at = offset + (node.children[0].position?.start.offset ?? 0);
  return LIST_MARKER.exec(text.slice(at, at + 20))?.[1].slice(-1) ?? '';
}

function withMarker(lists: PlacedList[], block: string, sign: string): string {
  const own = markerSign(block, lists[0]);
  if (!sign || !own || own === sign) return block;
  let out = '';
  let done = 0;
  for (const { node, offset } of lists) {
    for (const item of node.children) {
      const start = offset + (item.position?.start.offset ?? 0);
      const marker = LIST_MARKER.exec(block.slice(start, start + 20));
      if (!marker) continue;
      const at = start + marker[0].length - 1;
      out += block.slice(done, at) + sign;
      done = at + 1;
    }
  }
  return out + block.slice(done);
}
