-- One active assistant run per conversation, enforced by the database (multi-replica readiness, issue #39 item 7).
-- The in-memory gate in server/assistant/runs.ts only covers one process; two requests (or two pods) starting a run
-- in the same conversation at once must not both succeed. The only active status is 'running'.
--
-- Existing violations are cleaned first, deterministically: the newest `running` run of a conversation is kept
-- (latest started_at, id as the tie-break), older ones become `error`, the terminal state the code already uses.
--
-- `heartbeat_at` is refreshed by the process that owns a live run (runs.ts); a `running` row whose heartbeat is
-- stale belongs to a process that died, and a new start in that conversation may release it.
-- Migrations run in one transaction per file, so the index is a plain (non-CONCURRENT) CREATE.
ALTER TABLE ai_runs ADD COLUMN IF NOT EXISTS heartbeat_at timestamptz NOT NULL DEFAULT now();

UPDATE ai_runs r
   SET status = 'error',
       error = 'superseded by a newer run in the same conversation (one active run per conversation)',
       finished_at = now(),
       updated_at = now()
 WHERE r.status = 'running'
   AND EXISTS (
     SELECT 1 FROM ai_runs n
      WHERE n.conversation_id = r.conversation_id
        AND n.status = 'running'
        AND (n.started_at, n.id) > (r.started_at, r.id)
   );

CREATE UNIQUE INDEX IF NOT EXISTS ai_runs_one_active_per_conversation
  ON ai_runs (conversation_id)
  WHERE status = 'running';
