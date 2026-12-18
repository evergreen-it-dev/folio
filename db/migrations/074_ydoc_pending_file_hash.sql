-- Persist order (snapshot, file, marker). A live room stores its snapshot
-- with the hash of the file it is about to write (pending_file_sha256), writes
-- the file, then promotes that hash to file_body_sha256. On open, a file
-- matching either hash is the room's own write, so a save cut between the
-- steps no longer looks like an outside edit. NULL keeps the marker-only rule.
ALTER TABLE ydoc_state ADD COLUMN IF NOT EXISTS pending_file_sha256 text;
