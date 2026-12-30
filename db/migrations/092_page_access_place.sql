-- Page restrictions while files travel (storage.ts upsertPagesIndexRow, refusedTwin).

-- The page a temporary rule (`copying-...`) was given to, set in the statement that gives it: a rule is given to a page
-- once, so a restriction its owner removes stays removed however long the temporary rule lives.
ALTER TABLE page_access ADD COLUMN IF NOT EXISTS given_to text;

-- The restricted page's file as it was when the page left the index: a file that arrives with the same time and size is
-- that file, moved. Any other one with its id may be a different file.
ALTER TABLE page_access ADD COLUMN IF NOT EXISTS file_mtime timestamptz;
ALTER TABLE page_access ADD COLUMN IF NOT EXISTS file_size bigint;

-- Set on the rule of a page that has it only because its file carries the id of a restricted page (that id): an
-- administrator may lift it. `page_only`: it closes the page and not its folder, where other pages were already.
ALTER TABLE page_access ADD COLUMN IF NOT EXISTS claimed_id text;
ALTER TABLE page_access ADD COLUMN IF NOT EXISTS page_only boolean NOT NULL DEFAULT false;

-- Where a restricted page was before another file, or another space, got its id. The file that was there may still come
-- back, and is restricted then, also when the rule itself is gone with the space that took the page over.
CREATE TABLE IF NOT EXISTS page_access_left (
  space_slug text NOT NULL REFERENCES spaces(slug) ON DELETE CASCADE,
  page_id    text NOT NULL,
  owner_id   uuid NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  last_path  text NOT NULL,
  file_mtime timestamptz,
  file_size  bigint,
  left_at    timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (space_slug, page_id)
);
CREATE INDEX IF NOT EXISTS page_access_left_page_idx ON page_access_left (page_id);

-- The place of a rule follows the index row of its page: path AND space, also when the row is new. Until now a row that
-- was inserted (its old one already gone) left the rule with the old space, and deleting that space took the rule along.
CREATE OR REPLACE FUNCTION folio_page_access_follow_place() RETURNS trigger
LANGUAGE plpgsql AS $$
BEGIN
  UPDATE page_access SET last_path = NEW.path, space_slug = NEW.space_slug
   WHERE page_id = NEW.id AND (last_path IS DISTINCT FROM NEW.path OR space_slug IS DISTINCT FROM NEW.space_slug);
  RETURN NULL;
END;
$$;

DROP TRIGGER IF EXISTS pages_index_page_access_space ON pages_index;
DROP TRIGGER IF EXISTS pages_index_page_access_path ON pages_index;
CREATE TRIGGER pages_index_page_access_path
  AFTER INSERT OR UPDATE OF path, space_slug ON pages_index
  FOR EACH ROW EXECUTE PROCEDURE folio_page_access_follow_place();

-- Rules left behind that way.
INSERT INTO page_access_left (space_slug, page_id, owner_id, last_path)
  SELECT a.space_slug, a.page_id, a.owner_id, a.last_path FROM page_access a JOIN pages_index p ON p.id = a.page_id
   WHERE a.space_slug <> p.space_slug AND a.last_path IS NOT NULL
  ON CONFLICT DO NOTHING;
UPDATE page_access a SET space_slug = p.space_slug, last_path = p.path
  FROM pages_index p WHERE p.id = a.page_id AND a.space_slug <> p.space_slug;
