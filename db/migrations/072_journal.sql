-- Journal / daily notes per space (public issue #67). Forward-only, safe to re-run.
--
--   spaces.journal_folder    NULL = the journal is off (the default). Otherwise the folder, relative to the
--                            space root, whose pages <folder>/YYYY-MM-DD.md are the day pages.
--   spaces.journal_template  NULL = a new day page is "# YYYY-MM-DD" and a blank line. Otherwise the id of one
--                            of the space's page templates (`_templates/`), copied with {{date}} / {{author}}
--                            / {{title}} filled in. A template that has since been deleted is ignored (the
--                            built-in content is used); no foreign key: a trashed template returns with its id.
ALTER TABLE spaces ADD COLUMN IF NOT EXISTS journal_folder text;
ALTER TABLE spaces ADD COLUMN IF NOT EXISTS journal_template text;
