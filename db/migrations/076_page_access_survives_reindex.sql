-- Page restrictions live by page id, not by the index row (GHSA-f4q8 A).
-- page_access.page_id used to REFERENCE pages_index(id) ON DELETE CASCADE, so the
-- full-space scan, which drops the index row of every path it no longer sees,
-- also dropped the restriction: a page put on the scan-ignore list, a file a git
-- sync removed and brought back, an edit on disk plus a rescan - and the page was
-- open to every member again. Now the rule outlives the row: when a file with that
-- id is indexed again, the restriction applies by itself. A REAL deletion removes the
-- rule explicitly in code (deletePage -> the trash item keeps a copy, purge of the
-- trash item, deleteSpace via space_slug below).
ALTER TABLE page_access DROP CONSTRAINT IF EXISTS page_access_page_id_fkey;

-- Without the cascade through pages_index, deleting a space must still take its rules
-- (including those of pages that are out of the index at that moment) along.
ALTER TABLE page_access ADD COLUMN IF NOT EXISTS space_slug text REFERENCES spaces(slug) ON DELETE CASCADE;
UPDATE page_access a SET space_slug = p.space_slug FROM pages_index p WHERE p.id = a.page_id AND a.space_slug IS NULL;
CREATE INDEX IF NOT EXISTS page_access_space_idx ON page_access(space_slug);

-- space_slug is kept by the database: filled from the index row on insert (every writer
-- inserts while the page is indexed), and followed when a page's row moves to another space.
CREATE OR REPLACE FUNCTION folio_page_access_fill_space() RETURNS trigger
LANGUAGE plpgsql AS $$
BEGIN
  IF NEW.space_slug IS NULL THEN
    SELECT p.space_slug INTO NEW.space_slug FROM pages_index p WHERE p.id = NEW.page_id;
  END IF;
  RETURN NEW;
END;
$$;

DROP TRIGGER IF EXISTS page_access_fill_space ON page_access;
CREATE TRIGGER page_access_fill_space
  BEFORE INSERT ON page_access
  FOR EACH ROW EXECUTE PROCEDURE folio_page_access_fill_space();

CREATE OR REPLACE FUNCTION folio_page_access_follow_space() RETURNS trigger
LANGUAGE plpgsql AS $$
BEGIN
  UPDATE page_access SET space_slug = NEW.space_slug WHERE page_id = NEW.id;
  RETURN NULL;
END;
$$;

DROP TRIGGER IF EXISTS pages_index_page_access_space ON pages_index;
CREATE TRIGGER pages_index_page_access_space
  AFTER UPDATE OF space_slug ON pages_index
  FOR EACH ROW WHEN (OLD.space_slug IS DISTINCT FROM NEW.space_slug)
  EXECUTE PROCEDURE folio_page_access_follow_space();
