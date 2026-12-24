-- A trash restore moves files and writes database rows in separate steps. While it runs, the item keeps a marker with
-- everything a later process needs to finish it (where the content goes, which access rules and page ids belong to it),
-- so that an interrupted restore keeps the access rules. NULL = no restore in progress.
ALTER TABLE trash_items ADD COLUMN IF NOT EXISTS restoring jsonb;
CREATE INDEX IF NOT EXISTS trash_items_restoring_idx ON trash_items (id) WHERE restoring IS NOT NULL;
