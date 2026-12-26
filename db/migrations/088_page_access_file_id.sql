-- A page keeps its id when its file gets the id of another page (content copied outside Folio). When such a page goes on the
-- scan-ignore list, only this tells its file from another page put at the same place: the id in the file at that moment.
ALTER TABLE page_access ADD COLUMN IF NOT EXISTS file_id text;
