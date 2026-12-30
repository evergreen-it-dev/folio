-- Full-text search for Thai (public issue #129, patch by VocanicZ).
--
-- Thai is written without spaces between words, so the 'simple' parser stored a
-- whole run as one lexeme and search found a word only at the start of a run.
-- folio_cjk_split (migration 070; the name stays, the writers of pages_index call
-- it) now also puts a thin space (U+2009) around every Thai letter together with
-- the marks written above or below it:
--   letters  U+0E01-0E2E consonants (RU U+0E24 and LU U+0E26 are among them),
--            U+0E30, U+0E32, U+0E33, U+0E40-0E45 vowels written on the line
--   marks    U+0E31, U+0E34-0E3A, U+0E47-0E4E stay with their letter
-- Not split: digits U+0E50-0E59 (a number is one word, as Latin digits are), and
-- MAIYAMOK, PAIYANNOI, the baht sign and U+0E4F/5A/5B, which the parser already
-- treats as punctuation.
--
-- Two spellings that look the same are made one first: a tone mark typed before
-- a vowel below (canonical order is vowel, tone), and SARA AM typed as
-- NIKHAHIT + SARA AA.
--
-- The function runs on every write and on the text of a snippet, so it is built
-- to stay linear: replace() and translate() for the two normalisations, and
-- regular expressions without captured groups for the splitting (070's is kept
-- as it was). A reordered pair is held in the noncharacters U+FDD0-FDD6 until
-- all pairs are done, so that one replacement cannot feed the next.
--
-- The CJK replacement is the one of 070, unchanged. The UPDATE rewrites only rows
-- with Thai letters, with the formula of upsertPagesIndexRow: the parser guard
-- of server/searchText.ts included, and the same cap of 600 000 bytes on the
-- text (capForTsvector). It goes row by row: a text whose vector would exceed
-- PostgreSQL's limit is indexed shortened (100 000 bytes, as the server does),
-- and if that fails too the row keeps its old vector.

CREATE OR REPLACE FUNCTION folio_cjk_split(t text) RETURNS text
LANGUAGE sql IMMUTABLE PARALLEL SAFE AS $f$
  SELECT regexp_replace(
    replace(replace(replace(replace(replace(translate(replace(replace(replace(replace(replace(replace(replace(replace(replace(replace(replace(replace(regexp_replace(t,
      '([ᄀ-ᇿ぀-ヿ㄰-㆏ㇰ-ㇿ㐀-䶿一-鿿가-힯豈-﫿ｦ-ﾟ])', E' \\1 ', 'g'),
      E'\u0E48\u0E38', E'\uFDD0\uFDD3'),
      E'\u0E48\u0E39', E'\uFDD1\uFDD3'),
      E'\u0E48\u0E3A', E'\uFDD2\uFDD3'),
      E'\u0E49\u0E38', E'\uFDD0\uFDD4'),
      E'\u0E49\u0E39', E'\uFDD1\uFDD4'),
      E'\u0E49\u0E3A', E'\uFDD2\uFDD4'),
      E'\u0E4A\u0E38', E'\uFDD0\uFDD5'),
      E'\u0E4A\u0E39', E'\uFDD1\uFDD5'),
      E'\u0E4A\u0E3A', E'\uFDD2\uFDD5'),
      E'\u0E4B\u0E38', E'\uFDD0\uFDD6'),
      E'\u0E4B\u0E39', E'\uFDD1\uFDD6'),
      E'\u0E4B\u0E3A', E'\uFDD2\uFDD6'),
      E'\uFDD0\uFDD1\uFDD2\uFDD3\uFDD4\uFDD5\uFDD6', E'\u0E38\u0E39\u0E3A\u0E48\u0E49\u0E4A\u0E4B'),
      E'\u0E4D\u0E32', E'\u0E33'),
      E'\u0E4D\u0E48\u0E32', E'\u0E48\u0E33'),
      E'\u0E4D\u0E49\u0E32', E'\u0E49\u0E33'),
      E'\u0E4D\u0E4A\u0E32', E'\u0E4A\u0E33'),
      E'\u0E4D\u0E4B\u0E32', E'\u0E4B\u0E33'),
    E'[\u0E01-\u0E2E\u0E30\u0E32\u0E33\u0E40-\u0E45][\u0E31\u0E34-\u0E3A\u0E47-\u0E4E]*', E'\u2009\\&\u2009', 'g')
$f$;

DO $do$
DECLARE
  page record;
  budget int;
  bytes bytea;
  ending int;
  cut text;
BEGIN
  FOR page IN SELECT id, coalesce(plain_text, '') AS body FROM pages_index
     WHERE title ~ E'[\u0E01-\u0E2E\u0E30\u0E32\u0E33\u0E40-\u0E45]' OR plain_text ~ E'[\u0E01-\u0E2E\u0E30\u0E32\u0E33\u0E40-\u0E45]'
  LOOP
    FOREACH budget IN ARRAY ARRAY[600000, 100000] LOOP
      cut := page.body;
      IF octet_length(cut) > budget THEN
        bytes := convert_to(cut, 'UTF8');
        ending := budget;
        WHILE get_byte(bytes, ending) BETWEEN 128 AND 191 LOOP
          ending := ending - 1;
        END LOOP;
        cut := convert_from(substring(bytes FROM 1 FOR ending), 'UTF8');
      END IF;
      BEGIN
        UPDATE pages_index
           SET tsv = setweight(to_tsvector('simple', (SELECT regexp_replace(
      CASE WHEN strpos(s.t, '<!--') = 0 THEN s.t ELSE left(s.t, s.closed) || replace(substr(s.t, s.closed + 1), '<!--', E'<\u2009!--') END,
      '((?:[[:alnum:]]*[^[:alnum:][:space:]]){40})', E'\\1\u2009', 'g')
    FROM (SELECT v.t, CASE WHEN strpos(v.t, '-->') = 0 THEN 0 ELSE length(v.t) - strpos(reverse(v.t), '>--') + 1 END AS closed
            FROM (SELECT (unaccent(folio_cjk_split(title)))::text AS t) v) s)), 'A') ||
                     setweight(to_tsvector('simple', (SELECT regexp_replace(
      CASE WHEN strpos(s.t, '<!--') = 0 THEN s.t ELSE left(s.t, s.closed) || replace(substr(s.t, s.closed + 1), '<!--', E'<\u2009!--') END,
      '((?:[[:alnum:]]*[^[:alnum:][:space:]]){40})', E'\\1\u2009', 'g')
    FROM (SELECT v.t, CASE WHEN strpos(v.t, '-->') = 0 THEN 0 ELSE length(v.t) - strpos(reverse(v.t), '>--') + 1 END AS closed
            FROM (SELECT (unaccent(folio_cjk_split(cut)))::text AS t) v) s)), 'B')
         WHERE id = page.id;
        EXIT;
      EXCEPTION WHEN program_limit_exceeded THEN
        NULL;
      END;
    END LOOP;
  END LOOP;
END
$do$;
