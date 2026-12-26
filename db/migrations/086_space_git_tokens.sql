-- Git tokens of spaces, until now in data/system/git-credentials.json (server/gitCredentials.ts copies them over at start).
-- space_slug is deliberately not a reference to spaces: a token is stored before the row of a new space exists, and a
-- space in the trash keeps its token for a restore.
-- (085 is reserved for a branch in review; the runner applies files by name, in whatever order they arrive.)
CREATE TABLE IF NOT EXISTS space_git_tokens (
  space_slug     text PRIMARY KEY,
  -- AES-256-GCM with FOLIO_SECRET (server/secretCrypto.ts). NULL = removed; the row stays for `retired`.
  token_enc      bytea,
  -- Keyed hashes of tokens replaced or removed here: a copy of one that turns up in the old file is not taken back.
  retired        text[] NOT NULL DEFAULT '{}',
  -- The old file has an entry for this space, kept the same as token_enc for a rollback.
  in_legacy_file boolean NOT NULL DEFAULT false,
  updated_at     timestamptz NOT NULL DEFAULT now()
);
