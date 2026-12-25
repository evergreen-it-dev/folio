-- A file belongs to a page (docs/spec-file-owners.md). No record = the file follows the older reference rule.
-- owner_page_id is deliberately not a reference to pages_index: the rule of a page outlives its index row
-- (076), and a trashed page keeps its files through its trash item. NULL = sealed (the owner was purged).
CREATE TABLE IF NOT EXISTS page_files (
  id             bigserial PRIMARY KEY,
  space_slug     text NOT NULL REFERENCES spaces(slug) ON DELETE CASCADE,
  path           text NOT NULL,
  path_key       text NOT NULL,
  owner_page_id  text,
  owner_trash_id uuid,
  origin         text NOT NULL,
  uploader_id    uuid REFERENCES users(id) ON DELETE SET NULL,
  sha256         text NOT NULL,
  size           bigint NOT NULL,
  was_restricted boolean NOT NULL DEFAULT false,
  created_at     timestamptz NOT NULL DEFAULT now(),
  UNIQUE (space_slug, path_key)
);
CREATE INDEX IF NOT EXISTS page_files_size_idx ON page_files (space_slug, size);
CREATE INDEX IF NOT EXISTS page_files_owner_idx ON page_files (owner_page_id);

-- "Page Q may show file F".
CREATE TABLE IF NOT EXISTS page_file_grants (
  file_id    bigint NOT NULL REFERENCES page_files(id) ON DELETE CASCADE,
  page_id    text NOT NULL,
  source     text NOT NULL,
  -- Set while the granted page is in the trash: the grant says nothing as long as that item exists, and dies with it.
  trash_id   uuid,
  granted_by uuid REFERENCES users(id) ON DELETE SET NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (file_id, page_id)
);

-- 'dropped': an open page stopped showing the file, which alone gives it to nobody; 'released': an administrator took
-- it back from the page that had adopted it.
CREATE TABLE IF NOT EXISTS page_file_marks (
  space_slug  text NOT NULL REFERENCES spaces(slug) ON DELETE CASCADE,
  path_key    text NOT NULL,
  kind        text NOT NULL,
  PRIMARY KEY (space_slug, path_key)
);

-- Spaces whose older files have been through adoption (adopted_at), and those where it failed (failed_at, error:
-- shown to administrators, who can retry).
CREATE TABLE IF NOT EXISTS page_files_adopted (
  space_slug  text PRIMARY KEY REFERENCES spaces(slug) ON DELETE CASCADE,
  adopted_at  timestamptz,
  failed_at   timestamptz,
  error       text
);
