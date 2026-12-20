-- GHSA-f4q8 B: restricted pages never go to git. A rule outlives its pages_index row (076), so the
-- file of a restricted page that is out of the index (scan-ignored, taken away by a sync) must still
-- be kept out of every commit: remember the content-relative path the page last had.
ALTER TABLE page_access ADD COLUMN IF NOT EXISTS last_path text;
UPDATE page_access a SET last_path = p.path FROM pages_index p WHERE p.id = a.page_id AND a.last_path IS NULL;

CREATE OR REPLACE FUNCTION folio_page_access_fill_space() RETURNS trigger
LANGUAGE plpgsql AS $$
DECLARE
  idx_space text;
  idx_path text;
BEGIN
  IF NEW.space_slug IS NULL OR NEW.last_path IS NULL THEN
    SELECT p.space_slug, p.path INTO idx_space, idx_path FROM pages_index p WHERE p.id = NEW.page_id;
    IF FOUND THEN
      NEW.space_slug := COALESCE(NEW.space_slug, idx_space);
      NEW.last_path := COALESCE(NEW.last_path, idx_path);
    END IF;
  END IF;
  RETURN NEW;
END;
$$;

-- Followed whenever the index learns the page's path (insert, move, rename, rescan).
CREATE OR REPLACE FUNCTION folio_page_access_follow_path() RETURNS trigger
LANGUAGE plpgsql AS $$
BEGIN
  UPDATE page_access SET last_path = NEW.path WHERE page_id = NEW.id AND last_path IS DISTINCT FROM NEW.path;
  RETURN NULL;
END;
$$;

DROP TRIGGER IF EXISTS pages_index_page_access_path ON pages_index;
CREATE TRIGGER pages_index_page_access_path
  AFTER INSERT OR UPDATE OF path ON pages_index
  FOR EACH ROW EXECUTE PROCEDURE folio_page_access_follow_path();
