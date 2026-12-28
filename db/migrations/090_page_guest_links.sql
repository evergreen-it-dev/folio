-- The links somebody without an account wrote in a page: a guest with an edit link, or an answer to a public form
-- (server/guestLinks.ts). They open no file. `link` is the sha256 of the link as written, with its syntax; the empty one
-- says that a guest may be writing now, or wrote text that is not in the file yet; `*` that a guest ever did;
-- `!` that the parser failed on the text, so that no link of the page counts.
-- page_id is deliberately not a reference to pages_index: a page leaves the index for the trash and comes back.
CREATE TABLE IF NOT EXISTS page_guest_links (
  page_id text NOT NULL,
  link    text NOT NULL,
  PRIMARY KEY (page_id, link)
);
