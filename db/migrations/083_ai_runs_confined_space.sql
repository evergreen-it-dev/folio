-- The space a run was CONFINED to (server/assistant/runtime/confinement.ts): a
-- run on a space-level OpenAI-compatible connection sees that one space only,
-- because the space's administrator chose the server behind it.
--
-- `space` does not say this: it is where a run was started, and an unconfined
-- run started there may quote the person's other spaces. The history sent along
-- with a confined run is therefore made only of turns of runs that were
-- themselves confined to the same space. NULL = not confined, or a run from
-- before this column: never replayed to such a connection.
ALTER TABLE ai_runs ADD COLUMN IF NOT EXISTS confined_space text;
