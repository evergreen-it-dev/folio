-- Marks the sessions opened by the Microsoft Teams tab (SSO), so that removing a person's Teams
-- link can end exactly those (the token itself is stored only as a hash). Existing rows are not
-- Teams sessions.
ALTER TABLE sessions
  ADD COLUMN IF NOT EXISTS is_teams boolean NOT NULL DEFAULT false;
