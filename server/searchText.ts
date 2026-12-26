/**
 * The one guard between stored or typed text and PostgreSQL's text search parser (to_tsvector, the *_tsquery
 * functions, ts_headline). The default parser backtracks: inside a long run without whitespace it reads to the end of
 * the run from many of its punctuation marks, and after an unclosed `<!--` it reads to the end of the text. A guest
 * can send such text through a public form; `a@1` repeated to the size of one cell took more than a minute of a
 * database core, `_a` repeated 15 seconds.
 *
 * So, before the parser sees a text: a separator after every 40th character of a run that is neither a letter, a digit
 * nor whitespace, and one inside every `<!--` that nothing closes. Ordinary text has no such run and comes out as it
 * was; only an address or a minified line with that much punctuation is cut into more words. The separator is the thin
 * space folio_cjk_split uses (migration 070), so search.ts removes it from a snippet again.
 *
 * Every parser call on such text goes through here: the four writers of pages_index.tsv (storage.ts) and search.ts.
 * Rows already stored keep their vector until the page is written again.
 */

/** `sql` is a text expression of the caller's query (a column, a parameter, a function of them); it is read once. */
export function parserSafe(sql: string): string {
  return `(SELECT regexp_replace(
      CASE WHEN strpos(s.t, '<!--') = 0 THEN s.t ELSE left(s.t, s.closed) || replace(substr(s.t, s.closed + 1), '<!--', E'<\\u2009!--') END,
      '((?:[[:alnum:]]*[^[:alnum:][:space:]]){40})', E'\\\\1\\u2009', 'g')
    FROM (SELECT v.t, CASE WHEN strpos(v.t, '-->') = 0 THEN 0 ELSE length(v.t) - strpos(reverse(v.t), '>--') + 1 END AS closed
            FROM (SELECT (${sql})::text AS t) v) s)`;
}
