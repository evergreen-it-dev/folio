/**
 * Search — PostgreSQL FTS + pg_trgm (round 4; replaces round 2's in-memory
 * substring index, which is now deleted). Config 'simple' + unaccent (no
 * stemming — DEV-PLAN's explicit, fixed uk/en compromise). Title carries
 * tsvector weight 'A', body 'B' (set at write time in storage.ts), so
 * ts_rank_cd alone already ranks title matches first; pg_trgm's `%`
 * similarity operator on title additionally catches a typo that wouldn't
 * tokenize-match at all. Permission filtering is a JOIN inside the query
 * (EXISTS against space_members, OR the space's own `visibility`), not a
 * post-filter, so an invisible space's rows are never even ranked, let alone
 * returned.
 *
 * The ACL itself is accessSql.ts's visiblePagesSql (14.10.2026), shared with
 * backlinks and the page index reads; the rules below are what it encodes.
 *
 * Round 27 (access and rights): removed the old instance-admin bypass (this
 * used to be `$2::boolean OR EXISTS(...)`, with an `isInstanceAdmin` flag
 * short-circuiting the membership check entirely). Search now applies the
 * SAME visibility rule as effectiveRole/membershipsFor in auth/session.ts:
 * an explicit `space_members` row, OR the space being `visibility:
 * 'instance'` (or `'public'`, which includes it). `isAdmin` grants nothing extra here — see docs/spec-access.md
 * §1/§2 ("not 'an admin cannot read a private space', but 'an admin cannot
 * read it silently'"). Callers (server/routes.ts, server/mcp.ts) no
 * longer pass an admin flag at all.
 */
import { parserSafe } from './searchText.js';
import type { Nodes } from 'mdast';
import type { PageKind, SearchHit, SearchQueryAst } from '../shared/contracts.js';
import { emptySearchQuery, isEmptySearchQuery, parseSearchQuery, SEARCH_QUERY_MAX_CHARS } from '../shared/searchQuery.js';
import { query, withTransaction } from './db/pool.js';
import { headingEntry } from './indexV2/parse.js';
import { parseMarkdownAstAsync } from './markdownAst.js';
import { sqlParam, visiblePagesSql } from './accessSql.js';

/**
 * Wave 3 (search v2, Obsidian brief): `q` is parsed by shared/searchQuery.ts
 * into words, "phrases", -exclusions and the filters tag:/kind:/status:/in:/prop:
 * (grammar on SearchQueryAst in contracts.ts). All of it is one SQL statement:
 *
 *   words        plainto_tsquery('simple', unaccent(words)) — all words ANDed, exactly as before —
 *                OR a trigram-similar title (the typo net), so a plain-word query behaves as it always did
 *   "phrase"     phraseto_tsquery, ANDed with the words (the title net then only stands in for the words)
 *   -word        NOT (tsv @@ the word / the phrase)
 *   tag:a/b      EXISTS page_tags (tag = 'a/b' OR tag LIKE 'a/b/%'), one per tag, so tags AND
 *   kind:/status: equality against a list (OR inside one operator); a page without `status` is 'published'
 *   status:todo  a value outside draft|published|archived (16.10.2026): the front matter `status` as text,
 *                case-insensitive — a vault's own workflow values. Folio's page status of such a page is 'published'
 *                (storage.ts validStatus), so `status:published` finds it as well. Same rule in every space; the
 *                public site does not publish front matter, so there it matches nothing
 *   in:folder/   path LIKE 'folder/%' (several: OR)
 *   prop:k=v     front matter: scalar text equality (case-insensitive), a list holding v, a number equal to v, a date
 *                ('2026-10-14') on that day; prop:k — the key exists
 *
 * Operators AND together; a query with no words and no phrases is a filter listing, newest change first.
 * The ACL fragment is the same one as before and is ANDed on top of everything.
 */

interface SearchRow {
  id: string;
  space: string;
  path: string;
  title: string;
  kind: PageKind;
  snippet: string;
  sections?: SearchHit['sections'];
  /** Relaxed hits only: PostgreSQL tsqueries (including spelling corrections) and their rarity. */
  matched?: Record<string, number>;
}

/** The grammar in one paragraph, for the MCP tool descriptions (docs/AGENT-API.md has the table). */
export const SEARCH_GRAMMAR_NOTE =
  'The query takes words, "an exact phrase", -excluded words and these filters, ANDed together: tag:name (tag:a also matches a/b), kind:doc|table|board|form|pdf|office|canvas|base|artifact, status:draft|published|archived (any other value, e.g. status:todo, matches the front matter status), in:folder/ (path prefix), prop:key=value or prop:key (front matter). If nothing matches, ordinary words may match independently, including similar spellings. Phrases, exclusions and filters stay required. For queries made up of two or more distinct words only, one or two strict hits may be followed by relaxed hits. A query of filters alone lists the matching pages, most recently changed first.';

export const SEARCH_DEFAULT_LIMIT = 50;
export const SEARCH_MAX_LIMIT = 100;

/** `?limit=` -> 1..100, default 50. */
export function clampSearchLimit(raw: unknown): number {
  const n = typeof raw === 'number' ? raw : typeof raw === 'string' && raw.trim() !== '' ? Number(raw) : NaN;
  if (!Number.isFinite(n)) return SEARCH_DEFAULT_LIMIT;
  return Math.min(SEARCH_MAX_LIMIT, Math.max(1, Math.floor(n)));
}

/** `?offset=` -> a non-negative integer, default 0. */
export function clampSearchOffset(raw: unknown): number {
  const n = typeof raw === 'number' ? raw : typeof raw === 'string' && raw.trim() !== '' ? Number(raw) : NaN;
  return Number.isFinite(n) && n > 0 ? Math.min(Math.floor(n), 1_000_000) : 0;
}

export interface SearchWindow {
  limit?: number;
  offset?: number;
  /** Agent callers only. Allow relaxed hits after a short or empty strict result. */
  relax?: boolean;
  /** Include matching document headings in search_pages. */
  sections?: boolean;
  /** Mark the last hit if another visible hit follows it. */
  lookAhead?: boolean;
}

const escapeLike = (s: string): string => s.replace(/[\\%_]/g, '\\$&');

/**
 * Text written without spaces between words: Japanese, Korean, Chinese (migration 070) and Thai (091). The 'simple'
 * parser makes one token of an unspaced run, so such text is indexed one unit per lexeme (folio_cjk_split): a CJK
 * character, or a Thai letter with the marks above and below it. A query word that has such a unit is searched as a
 * phrase of its units (検索 = 検 followed by 索) and, in a title, as a substring. Thai terms are matched against the
 * text itself instead (thaiTest below). Same ranges as the SQL.
 */
const CJK_CHAR = /[\u0E01-\u0E2E\u0E30\u0E32\u0E33\u0E40-\u0E45\u1100-\u11FF\u3040-\u30FF\u3130-\u318F\u31F0-\u31FF\u3400-\u4DBF\u4E00-\u9FFF\uAC00-\uD7AF\uF900-\uFAFF\uFF66-\uFF9F]/;
export const hasCjk = (s: string): boolean => CJK_CHAR.test(s);

const THAI_LETTER = /[\u0E01-\u0E2E\u0E30\u0E32\u0E33\u0E40-\u0E45]/;
/** In order: spaces, MAIYAMOK, a consonant with its marks and SARA AM, any other letter with its marks, anything else. */
const THAI_UNITS = /\s+|\u0E46|[\u0E01-\u0E2E][\u0E31\u0E34-\u0E3A\u0E47-\u0E4E]*\u0E33|[\u0E01-\u0E2E\u0E30\u0E32\u0E33\u0E40-\u0E45][\u0E31\u0E34-\u0E3A\u0E47-\u0E4E]*|[\s\S]/gu;

/**
 * The regular expression (PostgreSQL, matched with ~*) that finds a Thai term as written in a title or a text. The
 * index alone cannot: it keeps at most 256 positions of a lexeme, and a letter of Thai is that frequent after a few
 * thousand characters, so a phrase further down a page would not be found. It accepts the two spellings
 * folio_cjk_split makes one, zero-width spaces between letters, and a space before MAIYAMOK; it does not end on a
 * letter that carries one more mark than typed.
 */
function thaiPattern(term: string): string {
  const units = term
    .replace(/\u200B/g, '')
    .replace(/([\u0E48-\u0E4B])([\u0E38-\u0E3A])/g, '$2$1')
    .replace(/([\u0E48-\u0E4B]?)\u0E4D([\u0E48-\u0E4B]?)\u0E32/g, '$1$2\u0E33')
    .match(THAI_UNITS) ?? [];
  const source = units.map((unit) => {
    if (/^\s/.test(unit)) return '\\s*';
    if (unit === '\u0E46') return '\\s*\u0E46';
    if (unit.length > 1 && unit.endsWith('\u0E33')) {
      const marks = unit.slice(1, -1);
      return `${unit[0]}(?:${marks}\u0E33|${marks}\u0E4D\u0E32|\u0E4D${marks}\u0E32)`;
    }
    if (!/^[\p{L}\p{M}\p{N}]/u.test(unit)) return `\\${unit}`;
    return unit.replace(/([\u0E38-\u0E3A])([\u0E48-\u0E4B])/g, '(?:$1$2|$2$1)');
  });
  return `${source.join('\u200B*')}(?![\u0E31\u0E34-\u0E3A\u0E47-\u0E4C\u0E4E]|\u0E4D(?![\u0E48-\u0E4B]?\u0E32))`;
}
/** One lexeme of a term: a CJK character or a Thai letter with its marks, or a word of other letters and digits. */
const UNIT = new RegExp(`${CJK_CHAR.source}\\p{M}*|(?:(?!${CJK_CHAR.source})[\\p{L}\\p{N}])(?:(?!${CJK_CHAR.source})[\\p{L}\\p{M}\\p{N}])*`, 'gu');
const unitsOf = (text: string): number => text.match(UNIT)?.length ?? 0;
/** `text` up to the end of its unit number `limit`. */
function cutUnits(text: string, limit: number): string {
  let seen = 0;
  for (const match of text.matchAll(UNIT)) if (++seen === limit) return text.slice(0, match.index + match[0].length);
  return text;
}
/**
 * Ranking and snippets do not read all of a long query: their cost grows faster than the number of units, matching
 * reads every one. CJK and Thai terms of up to RANKED_UNITS units together, as a few words are, rank whole; a longer
 * query is ranked by its first LONG_RANKED_UNITS.
 */
const RANKED_UNITS = 24;
const LONG_RANKED_UNITS = 12;
const SNIPPET_UNITS_PER_TERM = 8;
/** The terms in order, each cut to `perTerm` units, the CJK and Thai ones to `budget` units together ('' once spent). */
function boundedTerms(terms: string[], budget: number, perTerm = Infinity): string[] {
  let left = budget;
  return terms.map((term) => {
    if (!hasCjk(term)) return perTerm < Infinity ? cutUnits(term, perTerm) : term;
    if (left <= 0) return '';
    const cut = cutUnits(term, Math.min(perTerm, left));
    left -= unitsOf(cut);
    return cut;
  });
}

/** What of the CJK and Thai terms of a query ranks it ('' for one that does not); the other terms are '' and rank whole. */
export function rankedTerms(texts: string[]): string[] {
  const long = texts.reduce((n, text) => n + unitsOf(text), 0) > RANKED_UNITS;
  return boundedTerms(texts, long ? LONG_RANKED_UNITS : RANKED_UNITS);
}

/** The separator folio_cjk_split inserts (thin space); removed again from a snippet. */
const CJK_SEPARATOR = /\u2009/g;

const HEADLINE_OPTIONS = `'MaxWords=30, MinWords=10, ShortWord=3, HighlightAll=false'`;
// A CJK character or a Thai letter is a word of its own: more of them make a readable line, and none is "short".
const HEADLINE_OPTIONS_CJK = `'MaxWords=80, MinWords=40, ShortWord=0, HighlightAll=false'`;

interface BuiltSearch {
  /** AND-ed conditions on `p` (everything but the ACL and the space). */
  conditions: string[];
  /** Adds its parameters to those of the query that orders by it. */
  orderBy: (params: unknown[]) => string;
}

/** `lower(...)` comparison helpers for `prop:` — `k` and `v` are `$n::text` placeholders. */
function propCondition(prop: { key: string; value?: string }, params: unknown[]): string {
  const k = `${sqlParam(params, prop.key)}::text`;
  if (prop.value === undefined) return `p.frontmatter ? ${k}`;
  const value = prop.value;
  const v = `${sqlParam(params, value)}::text`;
  const field = `(p.frontmatter -> ${k})`;
  const alternatives = [
    `lower(p.frontmatter ->> ${k}) = lower(${v})`,
    `EXISTS (SELECT 1 FROM jsonb_array_elements_text(CASE WHEN jsonb_typeof(${field}) = 'array' THEN ${field} ELSE '[]'::jsonb END) pe(val) WHERE lower(pe.val) = lower(${v}))`,
  ];
  if (/^-?\d{1,30}(?:\.\d{1,30})?$/.test(value)) alternatives.push(`(jsonb_typeof(${field}) = 'number' AND (p.frontmatter ->> ${k})::numeric = ${v}::numeric)`);
  // The index stores a YAML date as an ISO timestamp.
  if (/^\d{4}-\d{2}-\d{2}$/.test(value)) alternatives.push(`(jsonb_typeof(${field}) = 'string' AND (p.frontmatter ->> ${k}) LIKE ${v} || 'T%')`);
  return `(${alternatives.join(' OR ')})`;
}

/**
 * `publicReader`: the anonymous reader of a published site. It gets the text grammar and the filters that rest on
 * what the site shows (`kind:`, `status:`, `in:`), and `tag:` over the tags written in the BODY only — the front
 * matter is not published, so `prop:` is ignored and front matter tags are neither matched nor returned.
 */
function buildSearch(ast: SearchQueryAst, params: unknown[], publicReader: boolean): BuiltSearch {
  const conditions: string[] = [];

  // Words with a CJK or Thai letter are phrases of units and a substring of the title; the others keep the plain logic.
  const cjkWords = ast.words.filter(hasCjk);
  const plainWords = ast.words.filter((w) => !hasCjk(w));
  const wordsParam = plainWords.length > 0 ? sqlParam(params, plainWords.join(' ')) : null;
  const split = (param: string): string => parserSafe(`unaccent(folio_cjk_split(${param}))`);
  // A Thai term: its units narrow the pages down through the index, the pattern then reads title and text.
  const thaiTest = (param: string, pattern: string): string =>
    `(p.tsv @@ plainto_tsquery('simple', ${split(param)}) AND (p.title ~* ${pattern} OR coalesce(p.plain_text, '') ~* ${pattern}))`;
  /** `tsq` ranks and marks a term; `thai` is the condition that replaces it for a Thai one. */
  type Term = { tsq: string; thai?: string; pattern?: string; text?: string };
  const unitTerm = (text: string): Term => {
    const param = sqlParam(params, text);
    const tsq = `phraseto_tsquery('simple', ${split(param)})`;
    if (!THAI_LETTER.test(text)) return { tsq, text };
    const pattern = sqlParam(params, thaiPattern(text));
    return { tsq, text, thai: thaiTest(param, pattern), pattern };
  };
  const cjkTerms = cjkWords.map(unitTerm);
  const wordTerms: Term[] = [...(wordsParam ? [{ tsq: `plainto_tsquery('simple', ${parserSafe(`unaccent(${wordsParam})`)})` }] : []), ...cjkTerms];
  const phraseTerms: Term[] = ast.phrases.map((ph) => (hasCjk(ph) ? unitTerm(ph) : { tsq: `phraseto_tsquery('simple', ${parserSafe(`unaccent(${sqlParam(params, ph)})`)})` }));
  const tsWords = wordTerms.length > 0 ? wordTerms.map((t) => t.tsq).join(' && ') : null;
  const tsPhrases = phraseTerms.length > 0 ? phraseTerms.map((t) => t.tsq).join(' && ') : null;
  const positive = tsWords && tsPhrases ? `(${tsWords} && ${tsPhrases})` : tsWords ? (wordTerms.length > 1 ? `(${tsWords})` : tsWords) : tsPhrases ? `(${tsPhrases})` : null;

  const matches = (terms: Term[]): string => {
    const indexed = terms.filter((t) => !t.thai).map((t) => t.tsq);
    return [...(indexed.length > 0 ? [`p.tsv @@ (${indexed.join(' && ')})`] : []), ...terms.flatMap((t) => t.thai ?? [])].join(' AND ');
  };

  // The title net: trigram similarity for the plain words (the typo net), a substring for each CJK or Thai word.
  const titleNet =
    ast.words.length > 0
      ? [
          ...(wordsParam ? [`p.title % ${wordsParam}`] : []),
          ...cjkWords.map((w, i) => (cjkTerms[i].pattern ? `p.title ~* ${cjkTerms[i].pattern}` : `p.title ILIKE ${sqlParam(params, `%${escapeLike(w)}%`)}`)),
        ].join(' AND ')
      : null;

  if (positive) {
    const all = matches([...wordTerms, ...phraseTerms]);
    if (titleNet && !tsPhrases) conditions.push(`((${all}) OR (${titleNet}))`);
    else if (titleNet) conditions.push(`((${all}) OR ((${titleNet}) AND ${matches(phraseTerms)}))`);
    else conditions.push(all);
  }

  if (ast.excluded.length > 0) {
    const thai = ast.excluded.filter((e) => THAI_LETTER.test(e));
    const indexed = ast.excluded
      .filter((e) => !THAI_LETTER.test(e))
      .map((e) => `${/\s/.test(e) || hasCjk(e) ? 'phraseto_tsquery' : 'plainto_tsquery'}('simple', ${split(sqlParam(params, e))})`);
    if (indexed.length > 0) conditions.push(`NOT coalesce(p.tsv @@ (${indexed.join(' || ')}), false)`);
    for (const e of thai) conditions.push(`NOT coalesce(${thaiTest(sqlParam(params, e), sqlParam(params, thaiPattern(e)))}, false)`);
  }

  for (const tag of ast.tags) {
    const exact = sqlParam(params, tag);
    const children = sqlParam(params, `${escapeLike(tag)}/%`);
    conditions.push(
      `EXISTS (SELECT 1 FROM page_tags pt WHERE pt.page_id = p.id AND (pt.tag = ${exact} OR pt.tag LIKE ${children})${publicReader ? " AND pt.source = 'body'" : ''})`,
    );
  }

  if (ast.kinds.length > 0) conditions.push(`p.kind = ANY(${sqlParam(params, ast.kinds)}::text[])`);
  const statusValues = ast.statusValues ?? [];
  if (ast.statuses.length > 0 || statusValues.length > 0) {
    const alternatives: string[] = [];
    if (ast.statuses.length > 0) alternatives.push(`COALESCE(p.status, 'published') = ANY(${sqlParam(params, ast.statuses)}::text[])`);
    // The front matter is not published: an anonymous reader's `status:todo` matches nothing (never every page).
    if (statusValues.length > 0) {
      alternatives.push(publicReader ? 'false' : `lower(p.frontmatter ->> 'status') = ANY(${sqlParam(params, statusValues.map((v) => v.toLowerCase()))}::text[])`);
    }
    conditions.push(`(${alternatives.join(' OR ')})`);
  }
  if (ast.pathPrefixes.length > 0) conditions.push(`p.path LIKE ANY(${sqlParam(params, ast.pathPrefixes.map((prefix) => `${escapeLike(prefix)}%`))}::text[])`);
  if (!publicReader) for (const prop of ast.props) conditions.push(propCondition(prop, params));

  const orderBy = (own: unknown[]): string => {
    if (!positive) return 'ORDER BY p.updated_at DESC, p.title, p.id';
    const terms = [...wordTerms, ...phraseTerms];
    const cut = rankedTerms(terms.map((t) => t.text ?? ''));
    const ranked = terms.flatMap((t, i) => {
      if (t.text === undefined || cut[i] === t.text) return [t.tsq];
      return cut[i] ? [`phraseto_tsquery('simple', ${split(sqlParam(own, cut[i]))})`] : [];
    });
    const rank = [`ts_rank_cd(p.tsv, (${ranked.join(' && ')}))`, wordsParam ? `similarity(p.title, ${wordsParam})` : null].filter(Boolean).join(' + ');
    return `ORDER BY (${rank}) DESC, p.title, p.id`;
  };
  return { conditions, orderBy };
}

/** The tsquery that marks a snippet, from the words and phrases cut to a few units. */
function headlineQuery(ast: SearchQueryAst, params: unknown[]): string {
  const plain = ast.words.filter((w) => !hasCjk(w));
  const terms = boundedTerms([...ast.words.filter(hasCjk), ...ast.phrases], RANKED_UNITS, SNIPPET_UNITS_PER_TERM).filter(Boolean);
  const parts = [
    ...(plain.length > 0 ? [`plainto_tsquery('simple', ${parserSafe(`unaccent(${sqlParam(params, plain.join(' '))})`)})`] : []),
    ...terms.map((t) => `phraseto_tsquery('simple', ${parserSafe(`unaccent(folio_cjk_split(${sqlParam(params, t)}))`)})`),
  ];
  return parts.length > 0 ? `(${parts.join(' && ')})` : `''::tsquery`;
}

/** Characters of a text that ts_headline reads: split CJK and Thai text is far dearer than the rest. */
const SNIPPET_CHARS_SPLIT = 4_000;
const SNIPPET_CHARS = 32_000;
/** Longest the snippets of one answer may take. Past it, or on an error, they are plain excerpts. */
export const SNIPPET_TIMEOUT_MS = 3_000;

/**
 * The part of the text `t` to make a snippet of: around the first of the two needles that is in it, else its start
 * (`fallback` characters). `n1` and `n2` are lowercased SQL strings, empty when there is none.
 */
function excerptOf(t: string, n1: string, n2: string, size: number, fallback: number): string {
  return `(SELECT CASE WHEN length(x.t) <= ${size} THEN x.t WHEN x.at > 0 THEN substr(x.t, greatest(1, x.at - ${size / 8}), ${size}) ELSE left(x.t, ${fallback}) END
    FROM (SELECT v.t, coalesce(nullif(strpos(lower(v.t), nullif(${n1}, '')), 0), nullif(strpos(lower(v.t), nullif(${n2}, '')), 0), 0) AS at FROM (SELECT ${t} AS t) v) x)`;
}

/** Runs a snippet query under its own time limit; `undefined` when it fails for any reason the database gives. */
async function tryHeadlines<T extends object>(sql: string, params: unknown[]): Promise<T[] | undefined> {
  try {
    return await withTransaction(async (client) => {
      await client.query(
        `SELECT set_config('statement_timeout', least($1::int, coalesce(nullif((SELECT setting::int FROM pg_settings WHERE name = 'statement_timeout'), 0), $1::int))::text, true)`,
        [SNIPPET_TIMEOUT_MS],
      );
      return (await client.query(sql, params)).rows as T[];
    });
  } catch (err) {
    if (typeof (err as { code?: unknown }).code !== 'string') throw err;
    return undefined;
  }
}

/** The lexemes of a tsquery as text, joined: what a matched term of the relaxed search looks like in a page. */
const needleOf = (term: string): string => [...term.matchAll(/'((?:[^']|'')*)'/g)].map((m) => m[1].replaceAll("''", "'")).join('');
/** A tsquery's text (terms joined by ` | `), each phrase cut to a few lexemes. */
const cutQuery = (terms: string[]): string => terms.map((t) => t.split(' <-> ').slice(0, SNIPPET_UNITS_PER_TERM).join(' <-> ')).join(' | ');

/** Sets the snippet of each row, strict or relaxed. A query of their own, so that no snippet can fail a search. */
async function addSnippets(rows: SearchRow[], ast: SearchQueryAst, access: SearchAccess): Promise<void> {
  const dense = [...ast.words, ...ast.phrases].some(hasCjk);
  const strict = [...ast.phrases, ...ast.words].map((w) => w.toLowerCase());
  // The rarest of a relaxed row's matched terms first.
  const needles = rows.map((r) => (r.matched ? Object.entries(r.matched).sort((a, b) => Number(b[1]) - Number(a[1])).map(([term]) => needleOf(term)) : strict));
  const params: unknown[] = [
    rows.map((r) => r.id),
    rows.map((r) => (r.matched ? cutQuery(Object.keys(r.matched)) : null)),
    needles.map((n) => n[0] ?? ''),
    needles.map((n) => n[1] ?? ''),
  ];
  const size = dense ? SNIPPET_CHARS_SPLIT : SNIPPET_CHARS;
  const text = "coalesce(NULLIF(p.plain_text, ''), p.title)";
  const from = (own: unknown[]): string => `FROM unnest($1::text[], $2::text[], $3::text[], $4::text[]) AS h(id, terms, n1, n2)
       JOIN pages_index p ON p.id = h.id WHERE ${access(own)}`;
  const own = [...params];
  const query$ = headlineQuery(ast, own);
  const options = dense ? HEADLINE_OPTIONS_CJK : HEADLINE_OPTIONS;
  let found = await tryHeadlines<{ id: string; snippet: string }>(
    `SELECT p.id, ts_headline('simple', ${parserSafe(`folio_cjk_split(${excerptOf(text, 'h.n1', 'h.n2', size, dense ? SNIPPET_CHARS_SPLIT : SECTION_TEXT_CHARS)})`)},
              coalesce(h.terms::tsquery, ${query$}), ${options}) AS snippet
       ${from(own)}`,
    own,
  );
  if (!found) {
    const plain = [...params];
    found = await query<{ id: string; snippet: string }>(
      `SELECT p.id, ${excerptOf(text, 'h.n1', 'h.n2', 200, 200)} || left(coalesce(h.terms, ''), 0) AS snippet ${from(plain)}`,
      plain,
    );
  }
  const byId = new Map(found.map((f) => [f.id, f.snippet]));
  for (const row of rows) row.snippet = byId.get(row.id) ?? '';
}

// Relaxed search costs a probe per word, so it is bounded more tightly than the shared parser: an
// agent query over the parser's length, or with a very long run of lexemes inside its terms (a long
// hyphenated word or CJK sentence), is searched strictly only - the same answer it got before.
function searchInput(q: string, window: SearchWindow): { ast: SearchQueryAst; window: SearchWindow } {
  const ast = parseSearchQuery(q);
  if (!window.relax) return { ast, window };
  // A NUL cannot be sent to the database at all.
  if (q.includes('\0')) return { ast: emptySearchQuery(), window };
  const text = [...ast.words, ...ast.phrases, ...ast.excluded].join(' ');
  const parts = text.match(/[\p{L}\p{N}]+/gu) ?? [];
  // Marks are not \p{L}: a Thai run falls apart at them and counts about one unit per letter.
  const units = parts.reduce((n, part) => n + (hasCjk(part) ? part.length : 1), 0);
  return { ast, window: q.length > SEARCH_QUERY_MAX_CHARS || units > 96 ? { ...window, relax: false } : window };
}

const segmenter = new Intl.Segmenter(undefined, { granularity: 'word' });

function distinctWords(words: string[]): string[] {
  const tokens = words.flatMap((raw) => {
    const word = raw.toLowerCase().replace(/^[^\p{L}\p{N}._/]+|[^\p{L}\p{N}\p{M}_/]+$/gu, '');
    // Keep identifiers intact. Prefer multi-character words over isolated characters, but
    // preserve a single character or an unrecognized run as an adjacent-character query.
    if (!hasCjk(word) && !/^[\p{L}\p{M}]+$/u.test(word)) return [word];
    const parts = [...segmenter.segment(word)].filter((part) => part.isWordLike && [...part.segment].length > 1);
    if (parts.length < 2 && !hasCjk(word)) return [word];
    const segments = parts.map((part) => part.segment);
    // Outside the character index a run may still be a single PostgreSQL lexeme.
    return hasCjk(word) && segments.length ? segments : [word, ...segments];
  });
  return [...new Set(tokens)].slice(0, 16);
}

// Only letters get prefix and spelling variants. Never parse caller text as tsquery syntax.
function relaxedTerms(words: string[], params: unknown[]): string {
  // A Thai word stays a phrase of the index here: agent supplements can miss one far down a long page.
  return words.map((word) => {
    // The index splits Hangul syllables into individual lexemes. Shorten the adjacent
    // run instead of applying a prefix operator to its last character.
    const letters = [...word];
    const stemmed = /^\p{Script=Hangul}{3,}$/u.test(word) ? letters.slice(0, Math.max(2, Math.floor(letters.length * 2 / 3))).join('') : word;
    const w = sqlParam(params, stemmed);
    const exact = hasCjk(word) ? `phraseto_tsquery('simple', ${parserSafe(`unaccent(folio_cjk_split(${w}))`)})` : `plainto_tsquery('simple', ${parserSafe(`unaccent(${w})`)})`;
    if (hasCjk(word) || !/^\p{L}{5,48}$/u.test(word)) return `(${w}::text, ${exact}, ${exact})`;
    const prefix = (n: number) => `(NULLIF(plainto_tsquery('simple', ${parserSafe(`left(unaccent(${w}), ${sqlParam(params, n)})`)})::text, '') || ':*')::tsquery`;
    const stem = Math.max(4, letters.length - Math.min(3, Math.floor(letters.length / 3)));
    return `(lower(unaccent(${w})), ${prefix(stem)}, ${prefix(3)})`;
  }).join(',\n          ');
}

type SearchAccess = (params: unknown[]) => string;

async function relaxedSearch(ast: SearchQueryAst, window: { limit: number; offset: number; strictIds: string[] }, publicReader: boolean, access: SearchAccess): Promise<SearchRow[]> {
  const params: unknown[] = [];
  // Reuse the strict builder for everything except ordinary words, including public-site policy.
  const built = buildSearch({ ...ast, words: [] }, params, publicReader);
  const visible = access(params);
  const terms = relaxedTerms(ast.words, params);
  // The parser indexes a file path as one lexeme. On an identifier miss, look for it literally
  // in up to 8 MiB of visible text, shortest pages first, then reuse the enclosing lexeme for
  // sections and snippets.
  const identifiers = ast.words.filter((w) => w.length >= 5 && w.length <= 128 && /[-._/]/.test(w)).slice(0, 3);
  const fragments = identifiers.length ? `
      missing AS MATERIALIZED (
        SELECT word FROM terms t WHERE word = ANY(${sqlParam(params, identifiers)}::text[])
          AND NOT EXISTS (SELECT 1 FROM filtered p WHERE p.tsv @@ t.q)
      ), sample AS MATERIALIZED (
        SELECT id, lower(left(plain_text, 262144)) AS body
          FROM (SELECT id, plain_text, sum(octet_length(plain_text)) OVER (ORDER BY octet_length(plain_text), id) AS total FROM filtered) p
         WHERE total <= 8388608 AND EXISTS (SELECT 1 FROM missing)
      ), fragments AS MATERIALIZED (
        SELECT p.id, m.word, (
                 SELECT plainto_tsquery('simple', lexeme)
                   FROM unnest(tsvector_to_array(to_tsvector('simple', ${parserSafe('unaccent(substr(p.body, greatest(1, strpos(p.body, m.word) - 256), 640))')}))) lexeme
                  WHERE strpos(lexeme, unaccent(m.word)) > 0 LIMIT 1
               ) AS q
          FROM sample p JOIN missing m ON strpos(p.body, m.word) > 0
      ),` : '';
  // One expression for each word there can be; `listed` has fewer when a word holds nothing to search for.
  const slots = (of: (slot: number) => string): string[] => ast.words.map((_, i) => of(i + 1));
  const skip = sqlParam(params, window.strictIds);
  const limit = sqlParam(params, window.limit);
  const offset = sqlParam(params, window.offset);
  // One row per visible page and distinct word. The wider three-letter GIN probe is for typos:
  // compare trigrams only on a prefix miss, and only on lexemes with that start and a similar length.
  // Budget the worst case across all probes. Never unpack more than 32,768 lexemes for spelling
  // across a query. Over budget, direct and prefix matches still count, and only a shortlist is scored.
  // Score each distinct word by log inverse frequency among eligible pages. Give short pages
  // more body credit (half length normalization around the visible mean), plus a title or heading bonus.
  const sql = `WITH terms(word, q, probe) AS MATERIALIZED (
        SELECT DISTINCT * FROM (VALUES ${terms}) AS words(word, q, probe)
         WHERE numnode(q) > 0 AND numnode(probe) > 0
      ), filtered AS NOT MATERIALIZED (
        SELECT p.* FROM pages_index p WHERE ${[...built.conditions, visible].join('\n          AND ')}
      ),${fragments}
      eligible AS MATERIALIZED (
        -- The concatenation unpacks a large vector once, instead of at every one of the matches below.
        SELECT id, tsv, title, greatest(1, length(tsv))::float8 AS size
          FROM (SELECT p.id, p.tsv || ''::tsvector AS tsv, p.title
                  FROM filtered p
                 WHERE p.tsv @@ (SELECT string_agg(probe::text, ' | ')::tsquery FROM terms)
                       ${fragments ? 'OR p.id IN (SELECT id FROM fragments)' : ''}
                OFFSET 0) x
      ), listed AS MATERIALIZED (
        SELECT array_agg(word ORDER BY word) AS words, array_agg(q ORDER BY word) AS queries FROM terms
      ), totals AS MATERIALIZED (
        -- Spelling variants unpack whole vocabularies: only while all of them together stay within the budget.
        SELECT count(*)::float8 AS pages, avg(size) AS mean, coalesce(sum(size) * (SELECT count(*) FROM terms) <= 32768, false) AS spelling
          FROM eligible
      ), direct AS MATERIALIZED (
        -- One row per page with a flag per word, not one per page and word: ten times fewer rows in a large space.
        SELECT id, size, title, ARRAY[${slots((i) => `(tsv @@ (SELECT queries[${i}] FROM listed)) IS TRUE`).join(', ')}] AS hit
          FROM eligible
      ), frequency AS MATERIALIZED (
        SELECT f.word, f.pages
          FROM listed, unnest(listed.words, (SELECT ARRAY[${slots((i) => `count(*) FILTER (WHERE hit[${i}])`).join(', ')}] FROM direct)) AS f(word, pages)
         WHERE f.word IS NOT NULL
      ), rarity AS MATERIALIZED (
        SELECT ARRAY[${slots((i) => `ln(((SELECT pages FROM totals) + 1) / (count(*) FILTER (WHERE hit[${i}]) + 0.5::float8))`).join(', ')}] AS of
          FROM direct
      ), shortlist AS MATERIALIZED (
        -- What follows parses titles and headings, far too slow for every page of a large space. Over the spelling
        -- budget, keep the pages whose direct matches (rarity, length, the word in the title) score best; a literal
        -- match inside a path comes first.
        SELECT id
          FROM direct
         WHERE (SELECT spelling FROM totals) OR true = ANY(hit)
               ${fragments ? 'OR id IN (SELECT id FROM fragments)' : ''}
         ORDER BY ${fragments ? 'id IN (SELECT id FROM fragments) DESC, ' : ''}${slots((i) => `CASE WHEN hit[${i}] THEN (SELECT of[${i}] FROM rarity) * (1 / (0.5 + 0.5 * size / (SELECT mean FROM totals)) + CASE WHEN strpos(lower(title), (SELECT words[${i}] FROM listed)) > 0 THEN 2 ELSE 0 END) ELSE 0 END`).join(' + ')} DESC, id
         LIMIT (SELECT CASE WHEN spelling THEN NULL ELSE greatest(${sqlParam(params, RELAXED_SHORTLIST)}::int, ${limit}::int + ${offset}::int) END FROM totals)
      ), top AS MATERIALIZED (
        SELECT p.id, p.tsv, p.size, to_tsvector('simple', ${parserSafe('unaccent(folio_cjk_split(p.title))')}) AS title,
               to_tsvector('simple', ${parserSafe(`unaccent(folio_cjk_split(coalesce((SELECT string_agg(left(h.text, 256), E'\\n')
                       FROM page_headings h WHERE h.page_id = p.id AND h.position < 64), '')))`)}) AS headings
          FROM eligible p WHERE p.id IN (SELECT id FROM shortlist)
      ), candidates AS MATERIALIZED (
        SELECT p.id, p.size, p.title, p.headings, t.word,
               CASE WHEN p.tsv @@ t.q THEN t.q
                    ${fragments ? 'WHEN f.id IS NOT NULL THEN coalesce(f.q, t.q)' : ''}
                    WHEN (SELECT spelling FROM totals) AND p.tsv @@ t.probe THEN (
                 SELECT plainto_tsquery('simple', lexeme)
                   FROM unnest(tsvector_to_array(p.tsv)) lexeme
                  WHERE starts_with(lexeme, left(t.word, 3))
                    AND abs(length(lexeme) - length(t.word)) <= 1
                    AND similarity(lexeme, t.word) >= 0.35
                  ORDER BY similarity(lexeme, t.word) DESC, lexeme LIMIT 1
               ) END AS matched
          FROM top p CROSS JOIN terms t
          ${fragments ? 'LEFT JOIN fragments f ON f.id = p.id AND f.word = t.word' : ''}
      ), weighted AS (
        SELECT c.id, c.word, c.matched,
               ln(((SELECT pages FROM totals) + 1.0) / (greatest(f.pages, count(*) OVER (PARTITION BY c.word)) + 0.5)) AS rarity,
               1 / (0.5 + 0.5 * c.size / (SELECT mean FROM totals))
                 + CASE WHEN c.title @@ c.matched THEN 2 WHEN c.headings @@ c.matched THEN 0.7 ELSE 0 END AS boost
          FROM candidates c LEFT JOIN frequency f ON f.word = c.word WHERE c.matched IS NOT NULL
      ), ranked AS (
        SELECT id, sum(boost * rarity ORDER BY word) AS score, jsonb_object_agg(matched::text, rarity ORDER BY rarity) AS matched
          FROM weighted WHERE id <> ALL(${skip}::text[]) GROUP BY id
         ORDER BY score DESC, id LIMIT ${limit} OFFSET ${offset}
      )
      SELECT p.id, p.space_slug AS space, p.path, p.title, p.kind, ranked.matched
        FROM ranked JOIN pages_index p ON p.id = ranked.id ORDER BY ranked.score DESC, ranked.id`;
  return withinRelaxedBudget(sql, params);
}

/** How many pages a large space's relaxed search reads titles and headings of. */
const RELAXED_SHORTLIST = 300;
/** Longest the relaxed query may run. Past it the answer is the strict one: relaxed hits are only a supplement. */
export const RELAXED_TIMEOUT_MS = 1_500;

/** Runs the relaxed query under its own statement timeout (never a longer one than the pool's); no rows when it runs out. */
export async function withinRelaxedBudget<T extends object>(sql: string, params: unknown[], timeoutMs = RELAXED_TIMEOUT_MS): Promise<T[]> {
  try {
    return await withTransaction(async (client) => {
      await client.query(
        `SELECT set_config('statement_timeout', least($1::int, coalesce(nullif((SELECT setting::int FROM pg_settings WHERE name = 'statement_timeout'), 0), $1::int))::text, true)`,
        [timeoutMs],
      );
      return (await client.query(sql, params)).rows as T[];
    });
  } catch (err) {
    // 57014 query_canceled: the statement timeout.
    if ((err as { code?: string }).code === '57014') return [];
    throw err;
  }
}

type Section = NonNullable<SearchHit['sections']>[number];

/** Characters of a page's indexed text that sections are looked for in. */
const SECTION_TEXT_CHARS = 262_144;

/** Whether line `at` (1-based) of `lines` looks like this heading. */
function headingAt(lines: string[], at: number, heading: { level: number; text: string }): boolean {
  const line = lines[at - 1] ?? '';
  const word = /[\p{L}\p{N}]+/u.exec(heading.text)?.[0] ?? '';
  if (!line.includes(word)) return false;
  if (new RegExp(`^[\\s>*+\\-\\d.)]*#{${heading.level}}(\\s|$)`).test(line)) return true;
  return heading.level < 3 && (heading.level === 1 ? /^ {0,3}=+\s*$/ : /^ {0,3}-+\s*$/).test(lines[at] ?? '');
}

/**
 * page_headings counts lines of the body, the indexed text is the body without its `%%comments%%`: one over several
 * lines moves everything below it up. For each document where that shows, the line of every heading in the indexed
 * text, by position (0: the heading is not in it, it was commented out). Parsed with the index's own rules, so no
 * page has to be indexed again.
 */
async function indexedHeadingLines(ids: string[], access: SearchAccess): Promise<Record<string, Record<string, number>>> {
  const params: unknown[] = [ids, SECTION_TEXT_CHARS];
  const headings = await query<{ id: string; position: number; level: number; text: string; line: number; body: string }>(
    `SELECT p.id, h.position, h.level, h.text, h.line, CASE WHEN h.position = 0 THEN left(p.plain_text, $2) END AS body
       FROM pages_index p JOIN page_headings h ON h.page_id = p.id
      WHERE p.id = ANY($1::text[]) AND h.position < 256 AND ${access(params)}
      ORDER BY p.id, h.position`,
    params,
  );
  const moved: Record<string, Record<string, number>> = {};
  for (const id of ids) {
    const own = headings.filter((h) => h.id === id);
    const body = own[0]?.body;
    if (!body) continue;
    const lines = body.split('\n');
    const cut = body.length >= SECTION_TEXT_CHARS;
    if (own.every((h) => (cut && h.line > lines.length) || headingAt(lines, h.line, h))) continue;
    const found = (await parseMarkdownAstAsync(body).then(headingsOf)).map((h) => ({ ...h, taken: false }));
    let from = 0;
    moved[id] = Object.fromEntries(
      own.map((h) => {
        const i = found.findIndex((f, n) => n >= from && f.level === h.level && f.text === h.text);
        if (i !== -1) from = i + 1;
        return [h.position, i === -1 ? 0 : found[i].line];
      }),
    );
  }
  return moved;
}

function headingsOf(node: Nodes): Array<{ level: number; text: string; line: number }> {
  if (node.type === 'heading') return [headingEntry(node)];
  return 'children' in node ? (node.children as Nodes[]).flatMap(headingsOf) : [];
}

// Only inspect the first ten returned documents. Use the same one-based lines and deduplicated
// anchors as get_page_metadata. Each passage ends at the next heading, even a deeper one, so
// a single match does not return all its ancestors. Read one extra heading for the last boundary.
async function addMatchingSections(rows: SearchRow[], ast: SearchQueryAst, access: SearchAccess): Promise<void> {
  const docs = rows.filter((r) => r.kind === 'doc').slice(0, 10);
  if (!docs.length || (!ast.words.length && !ast.phrases.length)) return;
  // Reuse visible-page rarity for relaxed hits. For both kinds of hit split each term's
  // weight across its matching passages without another search of the whole space.
  const matched = Object.fromEntries(docs.map((r) => [r.id, r.matched]));
  const ids = docs.map((r) => r.id);
  const params: unknown[] = [ids, matched, [...ast.words, ...ast.phrases], ast.phrases, await indexedHeadingLines(ids, access)];
  // Generate a new snippet only for the winning passage, keeping the page snippet for large sections.
  const dense = [...ast.words, ...ast.phrases].some(hasCjk);
  const size = dense ? SNIPPET_CHARS_SPLIT : SNIPPET_CHARS;
  const needles = [...ast.phrases, ...ast.words].slice(0, 2).map((w) => sqlParam(params, w.toLowerCase()));
  // Every needle's parameter is used below; a query has at least one.
  const [n1, n2 = n1] = needles.map((n) => `${n}::text`);
  const found = await query<Section & { id: string; passage: string | null; terms: string | null }>(
    `WITH docs AS MATERIALIZED (
       SELECT p.id, string_to_array(left(p.plain_text, ${SECTION_TEXT_CHARS}), E'\\n') AS lines, $2::jsonb -> p.id AS matched, $5::jsonb -> p.id AS moved
         FROM pages_index p
        WHERE p.id = ANY($1::text[]) AND ${access(params)}
     )
     SELECT d.id, best.text, best.slug, best.line,
            CASE WHEN best.place = 1 AND length(best.passage) <= 32768 THEN ${excerptOf('best.passage', n1, n2, size, size)} END AS passage,
            CASE WHEN best.place = 1 THEN best.terms::text END AS terms
       FROM docs d CROSS JOIN LATERAL (
         WITH terms AS MATERIALIZED (
           SELECT key::tsquery AS term, value::float AS rarity FROM jsonb_each_text(d.matched)
           UNION ALL
           SELECT phraseto_tsquery('simple', ${parserSafe('unaccent(folio_cjk_split(t))')}), 1
             FROM unnest(CASE WHEN d.matched IS NULL THEN $3::text[] ELSE $4::text[] END) t
         ), placed AS (
           SELECT position, level, text, slug, line, coalesce((d.moved ->> position::text)::int, line) AS at
             FROM page_headings WHERE page_id = d.id AND position <= 256
         ), boundaries AS (
           SELECT position, level, text, slug, line, at, lead(at, 1, cardinality(d.lines) + 1) OVER (ORDER BY position) AS next_line
             FROM placed WHERE at > 0
         ), passages AS MATERIALIZED (
           SELECT level, text, slug, line, at, next_line, to_tsvector('simple', ${parserSafe('unaccent(folio_cjk_split(text))')}) AS heading,
                  to_tsvector('simple', ${parserSafe("unaccent(folio_cjk_split(array_to_string(d.lines[at:next_line-1], ' ')))")}) AS body
             FROM boundaries
            WHERE position < 256 AND at <= cardinality(d.lines) AND length(text) <= 256 AND length(slug) <= 256
         ), matches AS (
           SELECT level, text, slug, line, at, next_line, term, rarity * (CASE WHEN heading @@ term THEN 2 ELSE 1 END)
                    / count(*) OVER (PARTITION BY term) AS weight
             FROM passages CROSS JOIN terms
            WHERE body @@ term
         )
         SELECT text, slug, line, array_to_string(d.lines[at:next_line-1], E'\\n') AS passage,
                string_agg(term::text, ' | ')::tsquery AS terms,
                row_number() OVER (ORDER BY sum(weight) DESC, level DESC, line) AS place
           FROM matches GROUP BY level, text, slug, line, at, next_line ORDER BY place LIMIT 3
       ) best
      ORDER BY d.id, best.place`,
    params,
  );
  const winners = found.filter((f) => f.passage);
  const marked = winners.length
    ? await tryHeadlines<{ snippet: string }>(
        `SELECT ts_headline('simple', ${parserSafe('folio_cjk_split(h.passage)')}, h.terms::tsquery, ${dense ? HEADLINE_OPTIONS_CJK : HEADLINE_OPTIONS}) AS snippet
           FROM unnest($1::text[], $2::text[]) WITH ORDINALITY AS h(passage, terms, n) ORDER BY h.n`,
        [winners.map((f) => f.passage), winners.map((f) => cutQuery(f.terms!.split(' | ')))],
      )
    : [];
  winners.forEach((f, i) => {
    if (marked?.[i]) docs.find((row) => row.id === f.id)!.snippet = marked[i].snippet;
  });
  for (const { id, passage: _passage, terms: _terms, ...heading } of found) (docs.find((row) => row.id === id)!.sections ??= []).push(heading);
}

// ts_headline's default StartSel/StopSel are <b>/</b> (its options string doesn't
// accept an empty override in this PG version) — SearchHit.snippet is plain text.
async function runSearch(ast: SearchQueryAst, window: SearchWindow, publicReader: boolean, access: SearchAccess): Promise<SearchHit[]> {
  if (isEmptySearchQuery(ast)) return [];
  const params: unknown[] = [];
  const built = buildSearch(ast, params, publicReader);
  const visible = access(params);
  const limit = clampSearchLimit(window.limit) + (window.lookAhead ? 1 : 0);
  const offset = clampSearchOffset(window.offset);
  const pageParams = [...params];
  const where = [...built.conditions, visible].join('\n        AND ');
  const rows = await query<SearchRow>(
    `SELECT p.id, p.space_slug AS space, p.path, p.title, p.kind
       FROM pages_index p
      WHERE ${where}
      ${built.orderBy(pageParams)}
      LIMIT ${sqlParam(pageParams, limit)} OFFSET ${sqlParam(pageParams, offset)}`,
    pageParams,
  );
  if (window.relax && ast.words.length && rows.length < limit) {
    // Only a plain multi-word question can supplement a nonempty result. Keep the first three
    // positions strict whenever possible. A later window may have skipped some or all strict hits.
    const words = distinctWords(ast.words);
    const threshold = words.length >= 2 && isEmptySearchQuery({ ...ast, words: [] }) ? 3 : 1;
    const strict = offset && rows.length < threshold
      ? await query<{ id: string }>(`SELECT p.id FROM pages_index p WHERE ${where} LIMIT ${sqlParam(params, threshold)}`, params)
      : rows;
    if (strict.length < threshold) {
      const rest = { limit: limit - rows.length, offset: Math.max(0, offset - strict.length), strictIds: strict.map((r) => r.id) };
      rows.push(...await relaxedSearch({ ...ast, words }, rest, publicReader, access));
    }
  }
  if (rows.length === 0) return [];
  const hasMore = window.lookAhead && rows.length === limit;
  if (hasMore) rows.pop();

  // The hits' tags in one more query (only for the page of results, not for every match).
  const tagRows = await query<{ page_id: string; tags: string[] }>(
    `SELECT page_id, array_agg(DISTINCT tag ORDER BY tag) AS tags
       FROM page_tags
      WHERE page_id = ANY($1::text[])${publicReader ? " AND source = 'body'" : ''}
      GROUP BY page_id`,
    [rows.map((r) => r.id)],
  );
  await addSnippets(rows, ast, access);
  // Section hints are a supplement: a passage the database cannot read leaves the hits without them.
  if (window.sections) {
    await addMatchingSections(rows, ast, access).catch((err: { code?: string }) => {
      if (err.code !== '54000' && err.code !== 'XX000') throw err;
    });
  }
  const tagsById = new Map(tagRows.map((r) => [r.page_id, r.tags]));
  return rows.map((r) => ({
    id: r.id,
    space: r.space,
    path: r.path,
    title: r.title,
    snippet: r.snippet.replace(/<\/?b>/g, '').replace(CJK_SEPARATOR, '').trim(),
    kind: r.kind,
    tags: tagsById.get(r.id) ?? [],
    ...(hasMore && r === rows.at(-1) ? { hasMore: true } : {}),
    ...(r.matched ? { relaxed: true } : {}),
    ...(r.sections ? { sections: r.sections } : {}),
  }));
}

export interface SearchOptions extends SearchWindow {
  userId: string;
  /** Restrict to one space; omit to search every space the caller can see. */
  space?: string;
  /**
   * Round `.agent` (owner spec, 21.09.2026): instance admins see `.agent/**`
   * hits everywhere, same as canAdministerSpace's rule elsewhere — a space
   * admin without that flag still sees them via the per-row space_members
   * EXISTS below. Default false (every caller must say explicitly).
   */
  isInstanceAdmin?: boolean;
  /** As PageViewer.openPagesOnly (accessSql.ts). */
  openPagesOnly?: boolean;
}

export async function searchPages(q: string, options: SearchOptions): Promise<SearchHit[]> {
  const input = searchInput(q, options);
  return runSearch(input.ast, input.window, false, (p) => {
    // Templates stay searchable for members (unchanged); only the index reads hide them.
    const visible = visiblePagesSql('p', { kind: 'user', userId: options.userId, isInstanceAdmin: options.isInstanceAdmin ?? false, openPagesOnly: options.openPagesOnly }, p);
    if (options.space === undefined) return visible;
    return `${visible}\n        AND p.space_slug = ${sqlParam(p, options.space)}`;
  });
}

/**
 * Search for the PUBLIC SITE of one space (anonymous visitors). Same matching
 * and ranking as `searchPages`, but the only access rule is the site's own:
 * the space is published, and the page is not restricted (no `page_access`
 * row of its own or of an ancestor), not `.agent/**` and not in `_templates/` — accessSql.ts's public
 * reader, the same set as publicSites.publicReadablePageIds. No user is involved.
 */
export async function searchPublicSpace(q: string, space: string, window: SearchWindow = {}): Promise<SearchHit[]> {
  const input = searchInput(q, window);
  return runSearch(input.ast, input.window, true, (p) => visiblePagesSql('p', { kind: 'public', space }, p));
}
