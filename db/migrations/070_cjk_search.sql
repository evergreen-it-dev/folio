-- Full-text search for Japanese, Korean and Chinese.
--
-- The 'simple' text search parser makes ONE token of every unspaced run of
-- letters, and CJK text has no spaces between words: 「日本語のページを検索する」
-- was a single token, so 検索 found nothing; a Korean particle or ending stuck to
-- its word (위키를, 검색합니다), so 위키 found nothing.
--
-- folio_cjk_split(text) puts a thin space (U+2009, a separator for the parser)
-- around every Hiragana, Katakana (incl. half-width and the prolonged mark ー),
-- CJK ideograph (+ Extension A, compatibility ideographs), Hangul syllable and
-- Jamo character, so each one becomes its own lexeme and Latin letters and digits
-- next to them are separate words. Text without such characters comes back
-- unchanged. The server applies it to the text going into to_tsvector and to
-- every CJK query word (which is then searched as a phrase, char after char);
-- ts_headline gets the split text too and the server removes the U+2009 again,
-- so a snippet reads as the original.
--
-- The catch-up UPDATE below touches only the rows that contain such characters
-- (a regex scan of the table once; rows of other languages are not rewritten).
-- The input is capped at 200 000 characters, as storage.ts's capForTsvector does
-- for the bytes. The formula is the one of upsertPagesIndexRow.

CREATE OR REPLACE FUNCTION folio_cjk_split(t text) RETURNS text
LANGUAGE sql IMMUTABLE PARALLEL SAFE AS $f$
  SELECT regexp_replace(t,
    '([ᄀ-ᇿ぀-ヿ㄰-㆏ㇰ-ㇿ㐀-䶿一-鿿가-힯豈-﫿ｦ-ﾟ])',
    E' \\1 ', 'g')
$f$;

UPDATE pages_index
   SET tsv = setweight(to_tsvector('simple', unaccent(folio_cjk_split(title))), 'A')
          || setweight(to_tsvector('simple', unaccent(folio_cjk_split(left(coalesce(plain_text, ''), 200000)))), 'B')
 WHERE title ~ '[ᄀ-ᇿ぀-ヿ㄰-㆏ㇰ-ㇿ㐀-䶿一-鿿가-힯豈-﫿ｦ-ﾟ]'
    OR plain_text ~ '[ᄀ-ᇿ぀-ヿ㄰-㆏ㇰ-ㇿ㐀-䶿一-鿿가-힯豈-﫿ｦ-ﾟ]';
