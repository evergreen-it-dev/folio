/**
 * A page shows its readers the files it links to (fileAccess.ts). The guest of an edit link, or of a public form, may
 * write in a page but was given nothing else of the space, so a link THEY wrote opens no file: not to them, and not to a
 * member a restriction keeps the file from. Files with an owner record (fileOwners.ts) need none of this.
 *
 * Who wrote a text is not kept, so it is noted when the page is saved: while a guest may be writing (guestArrives until
 * guestLeaves), every link the saved text has and the file did not is taken for the guest's, before the file is written.
 * A link a member adds in that time is taken for one too. The note goes when the link leaves the text.
 *
 * A link is noted as it is written, never by the name of the file: a page may name one `image.png` for a member and another
 * for a guest, and what a name leads to can change without the page.
 *
 * The next edit of a member can also make a link of what a guest left: by taking away a fence, or by typing the quote an
 * attribute lacks. So every place where the address of a link begins is noted, link or not, and on a page a guest ever
 * wrote in only the links of the parser count, not what looks like one in the raw text. Nor does a path that goes into a
 * folder and out again: it can hold words of others, and leads elsewhere when they change.
 */
import { createHash } from 'node:crypto';
import { decodeString } from 'micromark-util-decode-string';
import { matter } from '../shared/frontMatter.js';
import { wikilinkParts } from '../shared/ofm/wikilink.js';
import { isTableParseError, parseTableFile } from '../shared/tables/index.js';
import { query } from './db/pool.js';
import { parsePageMetaAsync } from './indexV2/parse.js';
import { timeSlicer } from './markdownAst.js';

/** The row that says a guest may be writing. */
const WRITING = '';
/** The row that says a guest ever wrote in the page. It stays. */
const TOUCHED = '*';
/** The row that says the parser failed on the text: which links are a guest's is not known, and none counts. */
const UNREAD = '!';

/** Page id -> the links guests wrote there (keysOf), with the three rows above. */
export type GuestLinks = ReadonlyMap<string, ReadonlySet<string>>;

/** A link as the text has it. Wikilinks and Markdown links look a file up in different ways; an address is what front matter has. */
interface Written {
  kind: 'wiki' | 'markdown' | 'address';
  target: string;
}
const kindOf = (syntax: string): Written['kind'] => (syntax === 'wikilink' || syntax === 'embed' ? 'wiki' : 'markdown');

// `..` after the name of a folder, percent-encoded or not: patterns that JavaScript and PostgreSQL read alike.
const DOTS = '([.]|%(25)*2e)';
const SLASH = '(/|%(25)*2f)';
const UPWARD = `^(${DOTS}{1,2}${SLASH}+)+`;
const DETOUR = `${SLASH}${DOTS}{2}(${SLASH}|$)`;
const [upward, detour] = [new RegExp(UPWARD, 'i'), new RegExp(DETOUR, 'i')];
// What does not change where a link leads: all after `?` or `#`, and the space in the address of a page.
const [REST, PAGE_ADDRESS] = ['[?#].*$', '^(https?://[^/]*)?/s/[^/]*/p/'];
const [rest, pageAddress] = [new RegExp(REST, 's'), new RegExp(PAGE_ADDRESS, 'i')];
const leading = (target: string): string => target.replace(rest, '').replace(pageAddress, '/p/');

/** How a link is noted: as written, and by the part that matters for where it leads. The database holds no NUL. */
function keysOf({ kind, target }: Written): string[] {
  return [target, leading(target)].map((text) => createHash('sha256').update(`${kind}:${text.replaceAll('\0', '')}`).digest('hex'));
}

/** A longer path is none anybody wrote for a file, and addressesBegunIn does not read that far. */
const TARGET_MAX = 512;

/** Does a link not count, on a page with these `links` of guests? */
function writtenByGuest(links: ReadonlySet<string>, link: Written): boolean {
  return links.has(UNREAD) || link.target.length > TARGET_MAX || detour.test(link.target.replace(upward, '')) || keysOf(link).some((key) => links.has(key));
}

/** The same for a row `l` of page_links, in SQL. Two lookups by key: an OR inside one would read every note of the page for each link. */
export const WRITTEN_BY_GUEST = `(EXISTS (SELECT 1 FROM page_guest_links gl WHERE gl.page_id = l.source_page_id AND gl.link = ANY (ARRAY['${UNREAD}',
        encode(sha256(convert_to(CASE WHEN l.syntax IN ('wikilink', 'embed') THEN 'wiki:' ELSE 'markdown:' END || l.link_path, 'UTF8')), 'hex'),
        encode(sha256(convert_to(CASE WHEN l.syntax IN ('wikilink', 'embed') THEN 'wiki:' ELSE 'markdown:' END
          || regexp_replace(regexp_replace(l.link_path, '${REST}', ''), '${PAGE_ADDRESS}', '/p/', 'i'), 'UTF8')), 'hex')]))
      OR ((length(l.link_path) > ${TARGET_MAX} OR regexp_replace(l.link_path, '${UPWARD}', '', 'i') ~* '${DETOUR}')
          AND EXISTS (SELECT 1 FROM page_guest_links gl WHERE gl.page_id = l.source_page_id AND gl.link = '${TOUCHED}')))`;

type NotedPage = { id: string; kind: string };

function bodyOf(text: string): string {
  try {
    return matter(text, {}).content;
  } catch {
    return text;
  }
}

/** Cell text -> its links. A table is read again at each save, and few of its cells have changed. */
const cellLinks = new Map<string, Written[]>();
const CELL_CACHE_MAX = 5000;

/** The Markdown links in the cells and the prose of a table, each text read on its own. One the parser fails on has none, here and for every reader. */
async function linksOfTable(text: string): Promise<Written[]> {
  const table = parseTableFile(text);
  if (isTableParseError(table)) return [];
  const out: Written[] = [];
  const tick = timeSlicer();
  for (const value of [table.head, table.tail, ...table.rows.flatMap((row) => Object.values(row.values))]) {
    if (typeof value !== 'string' || !/\]\(|\]:|<(?:a|img)\s|https?:/i.test(value)) continue;
    await tick();
    let links = cellLinks.get(value);
    if (!links) {
      links = await parsePageMetaAsync(value).then(
        (meta) => meta.links.filter((link) => kindOf(link.syntax) === 'markdown').map((link) => ({ kind: 'markdown', target: link.linkPath })),
        () => [],
      );
      if (cellLinks.size >= CELL_CACHE_MAX) cellLinks.clear();
      cellLinks.set(value, links);
    }
    out.push(...links);
  }
  return out;
}

const ADDRESS_RE = /\/files\/[^\s"'()<>[\]]+/g;

/** The addresses in the front matter of `text`: the cover of a page is one. */
function addressesOf(text: string): Written[] {
  if (!text.startsWith('---')) return [];
  const front = text.slice(0, text.length - bodyOf(text).length);
  return [...front.matchAll(ADDRESS_RE)].map((match) => ({ kind: 'address', target: match[0] }));
}

/** Every link by which the text of a page may open a file, in order. `body`: what the index parses of it. Undefined when the parser fails. */
async function linksIn(page: NotedPage, text: string, body = bodyOf(text)): Promise<Written[] | undefined> {
  if (page.kind === 'table') return [...addressesOf(text), ...(await linksOfTable(text))];
  try {
    const { links } = await parsePageMetaAsync(body);
    return [...addressesOf(text), ...links.map((link): Written => ({ kind: kindOf(link.syntax), target: link.linkPath }))];
  } catch {
    return undefined;
  }
}

/**
 * The links the file of a page had. Where files have no front matter of their own, a block that looks like it is text to
 * the index, and may hide what is below it: only what both readings see was there.
 */
async function linksOfFile(page: NotedPage, text: string): Promise<Set<string> | undefined> {
  const links = (await linksIn(page, text))?.flatMap(keysOf);
  if (!links || page.kind === 'table' || !text.startsWith('---')) return links && new Set(links);
  const whole = await linksIn(page, text, text);
  if (!whole) return undefined;
  const both = new Set(whole.flatMap(keysOf));
  return new Set(links.filter((link) => both.has(link)));
}

/** Where an address without angle brackets ends: `plan (1).csv` needs none for its parentheses. */
function bareAddress(line: string): string {
  let depth = 0;
  for (let i = 0; i < line.length; i++) {
    if (line[i] === '\\') i++;
    else if (/\s/.test(line[i]) || (line[i] === ')' && depth-- === 0)) return line.slice(0, i);
    else if (line[i] === '(') depth++;
  }
  return line;
}

/** Every place of `text` where the address of a link begins, also in code, in a comment, or where the end is missing. */
const beginsIn = (text: string): Array<{ wiki: boolean; angle: boolean; from: number; at: number }> =>
  // Between the parts of a link a line may end, and the next one of a quote begins with `>`.
  [...text.matchAll(/\[\\?\[|\]\([\s>]*<?|\]:[\s>]*<?|\b(?:href|src)[\s>]*=[\s>]*["']?|https?:\/\//gi)].map((begin) => ({
    wiki: /^\[\\?\[$/.test(begin[0]),
    angle: begin[0].endsWith('<'),
    from: begin.index + (begin[0].endsWith('//') ? 0 : begin[0].length),
    at: begin.index,
  }));

const upTo = (line: string, end: RegExp): string => {
  const at = line.search(end);
  return at === -1 ? line : line.slice(0, at);
};

/** What a link whose address begins `line` would lead to. Where that address ends is not known, so each likely end is taken, always in this order. */
function targetsAt(wiki: boolean, line: string): string[] {
  if (wiki) {
    const inner = upTo(line, /[[\]]/);
    return [wikilinkParts(inner).path, upTo(inner.trim(), /\s/)];
  }
  return [bareAddress(line), ...[/>/, /[)]/, /\s/, /"/, /'/, /[`|]/, /$/].map((end) => upTo(line, end).trim())].flatMap((target) => [leading(target), leading(decodeString(target))]);
}

/** What the links that begin in `text` would lead to, and its addresses. One pass, without the parser: the text can be made of nothing but such places. */
async function addressesBegunIn(text: string): Promise<Set<string>> {
  const begins = beginsIn(text);
  const lines = { wiki: new Set<string>(), markdown: new Set<string>() };
  for (const [i, { wiki, from }] of begins.entries()) {
    // Up to the next place at most: a line of them would otherwise be read once for each.
    lines[wiki ? 'wiki' : 'markdown'].add(upTo(text.slice(from, Math.min(from + 2 * TARGET_MAX, begins[i + 1]?.at ?? Infinity)), /[\r\n]/));
  }
  // An address needs nothing around it once the lines above it are gone and it is in front matter.
  const targets = { wiki: new Set<string>(), markdown: new Set<string>(), address: new Set([...text.matchAll(ADDRESS_RE)].map((match) => match[0])) };
  const tick = timeSlicer();
  for (const kind of ['wiki', 'markdown'] as const) {
    for (const line of lines[kind]) {
      await tick();
      for (const target of targetsAt(kind === 'wiki', line)) targets[kind].add(target);
    }
  }
  const keys = new Set<string>();
  for (const kind of ['wiki', 'markdown', 'address'] as const) for (const target of targets[kind]) for (const key of keysOf({ kind, target })) keys.add(key);
  return keys;
}

/** The links guests wrote in the pages of `space`, and in those out of the index, whose text is read too; WRITING among them where one may be writing now. */
export async function guestLinksOf(space: string): Promise<GuestLinks> {
  const rows = await query<{ page_id: string; link: string }>('SELECT g.page_id, g.link FROM page_guest_links g LEFT JOIN pages_index p ON p.id = g.page_id WHERE p.space_slug = $1 OR p.id IS NULL', [space]);
  const out = new Map<string, Set<string>>();
  for (const row of rows) out.set(row.page_id, (out.get(row.page_id) ?? new Set()).add(row.link));
  return out;
}

/** What is typed in the page now may be a guest's, and is not judged before it is saved. */
export const guestWriting = (links: ReadonlySet<string> | undefined): boolean => !!links?.has(WRITING);

/** Has a guest written in one of these pages? */
export async function guestsWroteIn(pageIds: readonly string[]): Promise<boolean> {
  return (await query('SELECT 1 FROM page_guest_links WHERE page_id = ANY($1::text[]) LIMIT 1', [pageIds])).length > 0;
}

/** The notes of a page, without TOUCHED. */
const linksOf = async (pageId: string): Promise<Set<string>> =>
  new Set((await query<{ link: string }>('SELECT link FROM page_guest_links WHERE page_id = $1 AND link <> $2', [pageId, TOUCHED])).map((row) => row.link));

const addLinks = (pageId: string, links: Iterable<string>): Promise<unknown> =>
  query('INSERT INTO page_guest_links (page_id, link) SELECT $1, unnest($2::text[]) ON CONFLICT DO NOTHING', [pageId, [...new Set(links)]]);

/** Links of the file that Folio is rewriting now, in their new form: not a guest's. */
const rewritten = new Map<string, ReadonlySet<string>>();

/**
 * Called under the lock of the page's file with what it holds and what it is about to hold. Returns what to call once it
 * is written: the links that left the text are free again. `body`: that of `after` as the index gets it.
 */
export async function noteGuestLinks(page: NotedPage, before: string, after: string, body?: string): Promise<() => Promise<void>> {
  const known = await linksOf(page.id);
  if (known.size === 0) return async () => {};
  bumpGuestActivity(page.id);
  // The links of a text the parser failed on are not known, so none of them is a member's.
  const had = known.has(UNREAD) ? undefined : await linksOfFile(page, before);
  const read = await linksIn(page, after, body);
  // A block at the top that is text to this save is front matter to the next scan and in an open page: they see other
  // links. The two differ where the file keeps an older block above the text.
  const others = body === undefined ? [] : [after, body].filter((text) => bodyOf(text).trim() !== body.trim());
  const scanned = await Promise.all(others.map((text) => linksIn(page, text)));
  const [hadBegun, begun] = [await addressesBegunIn(before), await addressesBegunIn(after)];
  const now = new Set([read, ...scanned].flatMap((links) => links ?? []).flatMap(keysOf));
  if (known.has(WRITING)) flagged.add(page.id);
  if (known.has(WRITING) || !had) {
    const own = rewritten.get(page.id);
    // Also what was hidden before the guest came: they may have moved the fence around it.
    await addLinks(page.id, [...now, ...begun].filter((link) => !had?.has(link) && !own?.has(link) && !known.has(link)));
  }
  if (!read || scanned.includes(undefined)) {
    await addLinks(page.id, [UNREAD]);
    return async () => {};
  }
  // Only what this save takes out: a note may be here before its link is (rewritingLinks).
  const gone = [...known].filter((link) => link === UNREAD || ((had?.has(link) || hadBegun.has(link)) && !now.has(link) && !begun.has(link)));
  return async () => {
    if (gone.length > 0) await query('DELETE FROM page_guest_links WHERE page_id = $1 AND link = ANY($2::text[])', [page.id, gone]);
  };
}

/**
 * Folio rewrites the links of a page that follow a rename or a move: `from` becomes `to`. What a guest wrote stays theirs,
 * and what was in the file (`saved`) does not become a guest's who is there. Returns what to call once the page is saved.
 */
export async function rewritingLinks(page: NotedPage, saved: string, from: string, to: string): Promise<() => void> {
  const known = await linksOf(page.id);
  if (known.size === 0) return () => {};
  bumpGuestActivity(page.id);
  const inFile = (known.has(UNREAD) ? undefined : await linksOfFile(page, saved)) ?? new Set<string>();
  // Place by place, seen or hidden: what can be seen is not the same before and after when a rewrite breaks a link or mends one.
  const [old, now] = [beginsIn(from), beginsIn(to)];
  if (old.length !== now.length || old.some((place, i) => place.wiki !== now[i].wiki)) {
    const next = (await linksIn(page, to, to)) ?? [];
    await addLinks(page.id, [...next.flatMap(keysOf), ...(await addressesBegunIn(to))].filter((link) => !inFile.has(link)));
    return () => {};
  }
  const [own, theirs] = [new Set<string>(), new Set<string>()];
  const tick = timeSlicer();
  for (const [i, place] of old.entries()) {
    const [before, after] = [from.slice(place.from, place.from + 2 * TARGET_MAX), to.slice(now[i].from, now[i].from + 2 * TARGET_MAX)].map((line) => upTo(line, /[\r\n]/));
    if (before === after) continue;
    await tick();
    const kind = place.wiki ? 'wiki' : 'markdown';
    const targets = targetsAt(place.wiki, after);
    // Where the address ends if this is a link: another end may cut a guest's so that it looks like one of a member.
    const whole = place.wiki ? 0 : place.angle ? 3 : 1;
    for (const [k, target] of targetsAt(place.wiki, before).entries()) {
      if (target === targets[k]) continue;
      const [was, is] = [keysOf({ kind, target }), keysOf({ kind, target: targets[k] })];
      if (was.some((link) => known.has(link))) for (const link of is) theirs.add(link);
      else if (k === whole && was.some((link) => inFile.has(link))) for (const link of is) own.add(link);
    }
  }
  await addLinks(page.id, [...theirs].filter((link) => !own.has(link)));
  rewritten.set(page.id, own);
  return () => void rewritten.delete(page.id);
}

/**
 * What the text of a page counts for, once a guest wrote in it: of a document the addresses of its front matter and, for
 * a text the index does not have (`all`), its links; of a table the links in its cells.
 */
export async function countedLinks(page: NotedPage, text: string, links: ReadonlySet<string>, all: boolean): Promise<Written[]> {
  const written = page.kind === 'table' || all ? ((await linksIn(page, text)) ?? []) : addressesOf(text);
  return written.filter((link) => !writtenByGuest(links, link));
}

/** The pages this process knows to have the mark of a guest, for the moment the database cannot be asked. */
const flagged = new Set<string>();
export const mayHaveGuest = (pageId: string): boolean => flagged.has(pageId);

/** Monotonic per-page counter bumped on any guest arrival, departure, or observed guest-link mark. */
const guestTouchGen = new Map<string, number>();
let nextGuestTouchGen = 0;
function bumpGuestActivity(pageId: string): void {
  guestTouchGen.set(pageId, ++nextGuestTouchGen);
}
export function guestActivityGen(pageId: string): number {
  return guestTouchGen.get(pageId) ?? 0;
}

/** Asked when a room opens: a process that was killed may have left the mark, and text of the guest in the snapshot. */
export async function rememberGuest(pageId: string): Promise<void> {
  if ((await linksOf(pageId)).has(WRITING)) {
    flagged.add(pageId);
    bumpGuestActivity(pageId);
  }
}

/** How many guests may be writing in a page of this process. */
const writing = new Map<string, number>();
/** Arrivals and departures one after the other: a departure must not take away the row of the next arrival. */
let turn: Promise<unknown> = Promise.resolve();

function inTurn(step: () => Promise<unknown>): Promise<unknown> {
  const done = turn.then(step);
  turn = done.catch(() => undefined);
  return done;
}

/** Awaited before a guest can write in page `pageId`. Every call is followed by one of guestLeaves, also when it fails. */
export async function guestArrives(pageId: string): Promise<void> {
  writing.set(pageId, (writing.get(pageId) ?? 0) + 1);
  flagged.add(pageId);
  bumpGuestActivity(pageId);
  await inTurn(() => addLinks(pageId, [WRITING, TOUCHED]));
}

/** The guest is gone. `saved`: whether the file has everything they wrote; if not, the next save is still taken for theirs. */
export async function guestLeaves(pageId: string, saved: () => Promise<boolean>): Promise<void> {
  const left = (writing.get(pageId) ?? 1) - 1;
  if (left > 0) writing.set(pageId, left);
  else writing.delete(pageId);
  bumpGuestActivity(pageId);
  if (!(await saved())) return;
  await inTurn(async () => {
    if (writing.has(pageId)) return;
    await query('DELETE FROM page_guest_links WHERE page_id = $1 AND link = $2', [pageId, WRITING]);
    if (!writing.has(pageId)) flagged.delete(pageId);
    bumpGuestActivity(pageId);
  });
}
