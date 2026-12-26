-- Two page files with one id, in a space indexed before this version (GHSA-mcc3-3p62-q6wx): their one index row went from
-- file to file, and the restriction with it. From now on the file without the row is a page of its own. Which of the two
-- was the restricted page cannot be told any more, so the first full scan of such a space gives the other one the same
-- restriction, and then sets this. A space made later has nothing to settle.
ALTER TABLE spaces ADD COLUMN IF NOT EXISTS id_twins_settled boolean NOT NULL DEFAULT false;
ALTER TABLE spaces ALTER COLUMN id_twins_settled SET DEFAULT true;
