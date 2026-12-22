-- A stalled rename can move different bytes from those observed at dispatch.
-- A directory swap can stop after parking its old tree but before publishing the new one.
ALTER TABLE page_inflight_writes
  ADD COLUMN source_space text,
  ADD COLUMN source_path text;
