-- Cluster hot-standby coordination (issue #39, stage 2).
-- None of the pod_id / holder_pod_id columns carry a foreign key to cluster_pods
-- so the sweeper can remove expired pod rows once their resources are cleaned up.

CREATE TABLE IF NOT EXISTS cluster_pods (
  id                text PRIMARY KEY,
  code_version      text NOT NULL,
  migration_count   integer NOT NULL,
  max_migration     text NOT NULL,
  started_at        timestamptz NOT NULL DEFAULT now(),
  lease_until       timestamptz NOT NULL,
  draining          boolean NOT NULL DEFAULT false,
  fenced_at         timestamptz
);
CREATE INDEX IF NOT EXISTS cluster_pods_lease_until_idx ON cluster_pods (lease_until);

CREATE TABLE IF NOT EXISTS cluster_meta (
  id                       integer PRIMARY KEY CHECK (id = 1),
  secret_fingerprint       text NOT NULL,
  updated_at               timestamptz NOT NULL DEFAULT now()
);
-- The applied schema floor is read from schema_migrations itself (COUNT(*), MAX(name)),
-- which every migration commit updates atomically: no extra column, no crash window.

CREATE TABLE IF NOT EXISTS cluster_instance_lease (
  id              integer PRIMARY KEY CHECK (id = 1),
  holder_pod_id   text,
  term            bigint NOT NULL DEFAULT 0,
  acquired_at     timestamptz,
  lease_until     timestamptz NOT NULL DEFAULT to_timestamp(0),
  released_at     timestamptz
);
INSERT INTO cluster_instance_lease (id, holder_pod_id, term, lease_until)
VALUES (1, NULL, 0, to_timestamp(0))
ON CONFLICT (id) DO NOTHING;

-- Bind running assistant runs to their owning pod so the sweeper cleans only
-- expired pods' runs in cluster mode without disturbing a live pod's runs.
ALTER TABLE ai_runs ADD COLUMN IF NOT EXISTS pod_id text;
CREATE INDEX IF NOT EXISTS ai_runs_running_pod_idx
  ON ai_runs (pod_id) WHERE status = 'running';

-- Authoritative latest completed raw bytes per repository file (cluster mode).
-- rel_path is repo-root-relative with POSIX '/' separators.
-- content IS NULL AND is_tombstone = true: a delete/move-away at lease_term;
-- content IS NULL AND is_tombstone = false: the file exceeded the 4 MiB cap (tracked by hash only).
CREATE TABLE IF NOT EXISTS page_file_generations (
  space_slug        text NOT NULL,
  rel_path          text NOT NULL,
  page_id           text,
  file_sha256       text NOT NULL,
  lease_term        bigint NOT NULL,
  last_inflight_id  bigint NOT NULL DEFAULT 0,
  is_tombstone      boolean NOT NULL DEFAULT false,
  content           bytea,
  updated_at        timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (space_slug, rel_path)
);
CREATE INDEX IF NOT EXISTS page_file_generations_page_id_idx
  ON page_file_generations (page_id) WHERE page_id IS NOT NULL;

-- Uncompleted / stalled repo-file mutations of a leader. Inserted under the live lease
-- term before the disk mutation and deleted with the page_file_generations upsert only
-- while the same term is still live. op: 'write', 'unlink' or 'rename_from'.
-- A mutation that stalls past lease loss keeps its row with no time limit.
CREATE TABLE IF NOT EXISTS page_inflight_writes (
  id             bigserial PRIMARY KEY,
  space_slug     text NOT NULL,
  rel_path       text NOT NULL,
  page_id        text,
  op             text NOT NULL DEFAULT 'write',
  file_sha256    text NOT NULL,
  pod_id         text NOT NULL,
  lease_term     bigint NOT NULL,
  repaired_at    timestamptz,
  created_at     timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS page_inflight_writes_active_path_idx
  ON page_inflight_writes (space_slug, rel_path, op, file_sha256)
  WHERE repaired_at IS NULL;
CREATE INDEX IF NOT EXISTS page_inflight_writes_space_term_idx
  ON page_inflight_writes (space_slug, lease_term);

-- Immutable provenance of hashes legitimately written at lease_term (a deliberate revert
-- to a stale hash is never mistaken for the stale write itself).
CREATE TABLE IF NOT EXISTS cluster_accepted_hashes (
  space_slug   text NOT NULL,
  rel_path     text NOT NULL,
  file_sha256  text NOT NULL,
  lease_term   bigint NOT NULL,
  PRIMARY KEY (space_slug, rel_path, file_sha256, lease_term)
);

-- Local commits already verified clean at commit time. Pruned once pushed.
CREATE TABLE IF NOT EXISTS cluster_verified_commits (
  space_slug   text NOT NULL,
  commit_sha   text NOT NULL,
  verified_at  timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (space_slug, commit_sha)
);
