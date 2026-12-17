-- Default editor mode for a page a person has just created with "+" or from a template, per space.
--
--   spaces.new_page_mode   NULL (use the instance default, env FOLIO_NEW_PAGE_MODE, itself 'reading' when unset)
--                          or 'reading' | 'live' | 'source'. Forward-only, safe to re-run.
ALTER TABLE spaces ADD COLUMN IF NOT EXISTS new_page_mode text;
ALTER TABLE spaces DROP CONSTRAINT IF EXISTS spaces_new_page_mode_check;
ALTER TABLE spaces ADD CONSTRAINT spaces_new_page_mode_check CHECK (new_page_mode IS NULL OR new_page_mode IN ('reading', 'live', 'source'));
