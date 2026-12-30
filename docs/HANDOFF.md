# Hand-off

The current state of Folio, for whoever picks the work up next — a person or
an agent. It describes what exists now. It is rewritten with every public
update rather than appended to, so there is no history to dig through.

Version: **0.4.21**.

## What Folio is

A team wiki whose content lives in Git. People write in the browser, together
and in real time; AI agents read and write the same pages through MCP; a space
can be published as a read-only website. One server process, PostgreSQL, Redis,
and a directory of Git repositories; optionally a hot standby, several processes
of which one serves at a time (see "Hot standby").

The Codex plugin bundles folio-wiki and folio-artifacts. Edit the canonical skills under skills/ and sync plugin copies before publishing.

## How it is put together

| Part | What it does |
|---|---|
| `server/` | Fastify: REST API, authentication and access, Git synchronization, real-time collaboration, MCP, the assistant runtime, import and export |
| `web/` | React 19 interface: CodeMirror 6 editor, data tables, Excalidraw whiteboards, administration |
| `shared/` | Contracts between server and client (`contracts.ts`), the data-table codec, form codec |
| `db/migrations/` | Forward-only SQL migrations, applied at startup |

| Storage | Holds | Can it be rebuilt? |
|---|---|---|
| Git repositories (`data/repos/<space>/`) | All page content | It is the source |
| PostgreSQL | Accounts, access rights, sessions, tokens, the search index, page order for file pages, collaborative-editing snapshots (and with them whiteboard reactions), backups of live text the server replaced, trash records, notifications, the publishing settings of public sites, shared AI keys (encrypted), assistant conversations and analytics, the per-reader state of artifacts (`artifact_state`) | The index — yes, by scanning the files. The rest — no |
| Redis | The sign-in rate limit, locks, presence | Transient by design |
| Room states of a database outage (`data/room-spool`) | The collaborative-editing state of a page whose last save reached its file but not PostgreSQL, until it is stored there | Not needed for the content: the file has it |
| Asset store (local disk or S3) | Uploaded images and attachments, addressed by content hash | No |

Some limits are only in the memory of the server process, not in Redis: the
limits on public-site downloads and on questions to Folio AI, the cache that
maps hosts to public sites, and the demo-mode limits on `/mcp` and the OAuth
endpoints. A restart resets them, and a second process would count on its own.

### Pages and files

| Kind | File | Notes |
|---|---|---|
| Document | `*.md` | Title is the first `#` heading. Front matter holds Folio's own keys (`id`, `order`, `status`, `icon`, `cover`); keys written by other tools are kept as they are. A space bound to a folder of a repository writes no `id` at all (see "Spaces inside a product repository") |
| Whiteboard | `*.excalidraw.svg` | An SVG with the editable scene embedded |
| Data table | `*.table.md` | Schema and views in front matter (table or optional `kanban` layout grouped by a `status` or single `select` column, omitted when unused), rows as a GFM table |
| Form | `*.form.md` | Paired one to one with a data table |
| PDF | `*.pdf` | View only. Never written to by Folio |
| Office | `*.docx`, `*.xlsx`, `*.pptx` | View only, rendered in the browser |
| Artifact | `<name>.artifact/` (a folder) | Replaced as a whole, never edited in Folio. One page, however many files are inside |

A page with children takes one of two shapes: `X/index.md`, or `X.md` with a
folder `X/` next to it. Every operation that moves, renames, deletes or
restores a page has to handle both.

**Replacing a file page.** A PDF or Office page can be given a new file
(`server/filePages.ts`). The page id never changes, so everything keyed by it
(access rules, shares, stars, the URL) carries over; only the bytes and, if the
extension differs, the last part of the path change.

- `POST /api/pages/:id/file` takes one multipart `file`, runs the same name and
  magic-byte checks as the upload that creates a file page, needs the editor
  role and a write scope, and is not reachable through share links. Any of the
  four types may replace any other (pdf to pptx and back). It answers with the
  page plus `previousSha`.
- Every replace is **its own Git commit**, and before it the pending changes of
  the space are committed with `commitNow` (the author is whoever the space
  would have credited, not the person replacing). Without that flush the
  version being replaced could still be uncommitted and "restore" would have
  nothing to restore.
- A **changed extension is two commits**: first a pure rename, with the links
  in other documents rewritten into the same commit (the machinery of "Change
  slug", `rewriteLinksAfterMove`), then a commit with the new content. The
  rename stays a pure rename so `git log --follow` keeps one history across
  it. Only a change of case (`.PDF` to `.pdf`) is not a change.
- `previousSha` is the newest commit touching the file after that flush, i.e.
  the version just replaced. It is what the Undo toast restores. It is `null`
  when the new file was byte for byte identical (nothing was committed), and
  the interface then says nothing changed instead of offering Undo.
- The index row is updated directly (size, mtime, `updated_at`). A rescan
  would skip a file whose mtime and size look unchanged, and two same-sized
  versions written in one clock tick would go unnoticed. File pages have no
  extracted text, so there is nothing to reindex; search stays by title.
- `GET /api/pages/:id/history/:sha/file` serves the bytes at a commit (viewer
  role; `?download=1` for a download). It follows renames, so an older
  revision is found under the name it had then. The browser must not store
  the answer (`no-store`), because the reader can change. `GET /api/pages/:id/history/:sha` for a file page returns only the
  path, extension and size at that revision, never the bytes. MCP has no way to
  read the bytes either.
- Restore of a file page goes through the same replace path (message
  `files: restore <path> to <sha7>`), so it is one more commit and also puts
  the old extension back.

### Artifacts

An artifact (`kind: "artifact"`) is an interactive page made by an agent: a
Claude artifact, a Cursor canvas, any self-contained HTML. Code: `server/artifact/`
(routes, serving, import, manifest, state, signed tokens) and `web/src/artifact/`
(view, import dialog, host bridge); migration 051 adds the kind and the
`artifact_state` table.

- **One folder is one page.** `<slug>.artifact/` holds `index.html`, an optional
  `artifact.yaml` (type, entry, source, capabilities; every other top-level key is
  a page property, read and written by the Properties panel straight in the
  manifest), the original source and `assets/`. The scan indexes the folder as a
  single page and never walks into it: nothing inside is a page or a space file,
  and a `.md` inside is not a page. The id is pinned to the path in the index.
  Rename, move, copy and trash are operations on the whole folder. A folder with an
  `index.html` and no manifest is still an artifact (no files are added to someone
  else's repository).
- **The frame is the security boundary.** The page is an iframe with `sandbox`
  and without `allow-same-origin`, so its origin is opaque: no cookies, no Folio
  API. `GET /art/<token>/<path>` is registered outside the session scope; the
  HMAC token (page, reader or share link, 12 hours) is the whole credential and is
  minted into the page payload only for people who may read the page (session, share
  link, public site). Whether they still may is asked again at every request. Every response carries a `sandbox` Content-Security-Policy and
  the CDN allowlist; `connect-src` is `'self'` plus those CDNs, so an artifact
  cannot call other hosts. `ARTIFACTS_ORIGIN` (optional, not wired into the
  Compose files) moves the frames to a separate origin. Never add
  `allow-same-origin`, and never serve bundle files from a route that reads the
  session.
- **The host bridge** is inlined into the entry page: `window.storage` in the
  Claude artifact shape, a synchronous `localStorage` polyfill backed by memory
  (the browser forbids the real one in an opaque origin), and a `window.claude`
  stub that rejects. All traffic is `postMessage` to the parent, which checks
  `event.source`. The parent keeps the state: in the database for a signed-in
  reader (personal and shared), in the browser's `localStorage` for a guest
  (shared is read only).
- **Import** (`server/artifact/import.ts`): link, file or pasted HTML in the web
  app; `publish_artifact` over MCP. A link is downloaded only if it is a direct
  `https` file: http(s) only, private, loopback and link-local addresses refused
  after resolving, three redirects with the same check, 15 s, 20 MB. Share links
  of claude.ai, claude.site and Cursor are never fetched. ZIPs refuse `..`,
  absolute paths and symlinks and are capped at 500 files and 50 MB unpacked.
  Replacing keeps the id, properties, title and icon.
- Folio does not compile JSX or TSX. That is deliberate for now: agents build the
  page, Folio shows it.

### Page templates

- A template is any page under `_templates/` of a space (routes in
  `server/routes.ts`, placeholders in `server/templateVars.ts`, starters in
  `server/starterTemplates.ts`). There is no separate
  storage: creating from a template reuses the page copy machinery (the one
  behind duplicate and import), so subpages, properties, icon and asset links
  follow, and new page ids are minted for every copy.
- `POST /api/pages/from-template` takes `{templateId, space, parentPath, title?}`;
  `POST /api/pages/:id/make-template` takes `{title?, description?,
  includeChildren}` (`includeChildren` defaults to true) and is refused for the
  space root; `POST /api/spaces/:space/templates` takes `{title, description?}`
  and creates a blank document template. `GET /api/spaces/:space/templates`
  items carry `description`. The description is the template's property
  `template-description`: the picker shows it as a second line, the sidebar as a
  tooltip, and from-template drops it from the new page. In the web app both
  "Make template" and the Templates "+" (and the picker's empty-state button)
  open one dialog; it stays open and undismissable while the request runs. In documents `{{date}}`, `{{author}}` and
  `{{title}}` are substituted; unknown `{{…}}` are left alone.
- `_templates/` is excluded in one place per consumer: the page tree, graph,
  tags, bases, search of the tree and `publicReadablePageIds`. The sidebar
  "Templates" section is the only place that lists them.
- A new empty space gets three starter templates written from the server i18n
  bundles in the creator's language; a space cloned from Git gets none.

### Journal (daily notes)

- Per-space setting, off by default: `spaces.journal_folder` (NULL = off) and
  `spaces.journal_template` (id of a page under `_templates/`, NULL = built-in
  content `# YYYY-MM-DD`), migration 072. Changed by `PATCH
  /api/spaces/:space/journal-settings` (space admin, cookie session only,
  audited as `space.journal_settings`); `SpaceInfo.journal` carries it to every
  member (the sidebar needs it). The folder is validated in
  `server/journal.ts` (`normalizeJournalFolder`): relative, no `..`, no dot
  folder (so not `.agent`), not under `_templates/`. The template must belong
  to the space; a template that was deleted later is ignored (built-in
  content). The trash snapshot of a space carries both columns and restore
  writes them back (`restoreJournal`, a separate `UPDATE` after the space row
  is inserted).
- The day page is `<folder>/YYYY-MM-DD.md`, H1 = the date. Both the built-in
  content and a template go through `storage.createPage` with `fileStem` = the
  date and `exactName`: the file has exactly that name or the call fails with
  409, never `-2` (`.mdx` in a folder of `.mdx` pages; the lookup accepts
  both). A template contributes only its own document body (placeholders
  filled, its H1 replaced by the date; a folder template's index page counts,
  its subpages and properties are not copied), so a day is always one file; a
  template the caller cannot read, or one deleted since, gives the built-in
  content. The template must be a `doc` page of the space.
- The folder must be one the scan indexes: no `assets` segment (the scan keeps
  it for attachments), not under the space's `scan_ignore` entries, no dot
  folder, at most 240 bytes per segment; `ensureDay` re-checks it (the ignore
  list can change later) and removes a file the scan did not pick up.
- A day whose page is in the trash answers 409 "restore it from the trash"
  (translated by `errors.journalDayInTrash` on the client): a new page would
  make the later restore land as `…-restored.md`, out of the journal.
- Review mode: a proposal for a day that got a page meanwhile is accepted by
  appending its text to that page (`proposals.applyAccepted` via
  `journalDayAt`), never as `<date>-2.md`.
- The built-in assistant's run body carries the user's local date
  (`localDate`); it is written into the runtime context so the model passes
  it as `date` to `journal_day`, whose own default stays the UTC day.
- `ensureDay` (`server/journal.ts`) is get-or-create, serialized per
  (space, date) inside the process; the two storage creators take the space
  lock themselves and that lock is not re-entrant, so it cannot also wrap the
  lookup. Two clients opening the same day get the same page and exactly one
  `created: true`. The date comes from the client (its local day) and is only
  checked to be a real calendar date; the MCP tool defaults to the UTC day.
- REST: `GET /api/spaces/:space/journal?from=&to=` (viewer, at most 400 days,
  only pages the caller may read), `POST /api/spaces/:space/journal/:date`
  (editor, write scope). Both answer 400 while the journal is off. In a review
  space an API token cannot POST (the review guard refuses every token write
  that is not exempt); MCP `journal_day` proposes the page through
  `proposals.submitProposal`, the same as `create_page`
  (`REVIEW_QUEUED_TOOL_NAMES`).
- Web: `web/src/app/journal/` (`JournalButton` = Today + calendar popover,
  `JournalCalendar`, `dates.ts`), `JournalSettingsDialog` in the sidebar folder.
  A viewer's Today opens an existing page and never creates one.

### Side-by-side comparison view

- `/compare?items=<id>,<id>@<sha>,…` (`web/src/app/compare/`): up to five
  columns, each a page as it is now (a live column) or one of its commits (a
  version column). The list a reader collects lives in the browser
  (`localStorage`), the address carries only page ids and commits: no titles, no
  text. Whoever opens a link fetches every column with their own rights, so a
  column they cannot open shows a notice and the rest still work; a link never
  grants access. `parseCompareParam` drops garbage and duplicates and cuts
  extras, so a hand-edited or stale link still opens.
- A live column is the ordinary page content, with the same editor and the same
  collaboration connection as the page route, not a second implementation. A
  version column is read-only (`VersionBody`): a document is rendered, a table or
  base shows its file text, a board or a file is a preview.
- "Highlight changes" diffs each version column against the leftmost column,
  block by block (`compareDiff.ts` over `shared/lineDiff.ts`); text that is new
  or changed is green, text that is gone is red and struck through, placed where
  it used to be. It is capped for very large pages and only marks version
  columns. "Compare side by side" is offered to viewers too, and not for a page that
  exists only on the device (offline).

### Real-time collaboration

One Yjs document per open page, in a room named by the page id, over
`/collab`. Documents, data tables and whiteboards all use it. The server
loads the file into the document when the room opens, writes it back to the
file about 800 ms after a change, and stores a snapshot in PostgreSQL.

Viewers get a connection whose updates the server discards, and a page the
person may only view (page access) opens read-only instead of in an editor
whose typing would be dropped. A write made by an agent goes through the live
document when the room is open, so it appears in every open tab at once.

**Data-table row order is `$rank`.** Each row's `Y.Map` in a table room
carries a fractional key under `$rank` (`shared/tables/rank.ts`, used by both
`server/collab.ts` and `web/src/tables/collab/ydoc.ts`); every reader sorts by
`canonicalRowOrder` (ranked rows by key, then id, then array position;
unranked rows last, in array order). The file keeps only the resulting line
order, so `.table.md` is unchanged. A move (`rows:move` with a `before`/`after`
anchor or `start`/`end`, REST `move`, MCP `folio_table_move_row`) writes the
moved row's `$rank` and nothing else; a key made by a move or an insert ends in
a suffix from the doc's `clientID` and a per-doc sequence, so concurrent drops
into one gap never tie. Backfill of unranked rows, a tie in the target gap and
a gap past 256 characters are handled first, in a separate transaction under
`TABLE_RANK_INIT_ORIGIN` (browser) or at the start of `editTableDoc` (server),
so Undo reverts only the user's move. An outside edit of the file is applied
with `reconcileRowRanks` (longest run of rows already in order keeps its keys;
keys over 64 characters are not kept), never by deleting and reinserting rows.
A room opened from a snapshot older than `$rank` ranks its rows in their
current order and stores the snapshot once (same file, no rewrite). Valid keys
are never rewritten on open: an open tab's Undo still points at them. Table
sockets carry `tableOrder=rank`; one without it (a tab from before this) is
admitted read-only on the server, with no editor recorded, so any edits made in
it are dropped until it reloads.

**Typed text must reach the server, and the browser must know it did.**

- *Editor to document.* `web/src/editor/collab-sync.ts` replaces
  y-codemirror's sync plugin. It never throws, compares the editor with the
  `Y.Text` after every change and repairs any difference, and hands the
  `Y.Text` whatever only the editor had when the view goes away. CodeMirror
  switches a plugin off for good when it throws once; an earlier plugin did
  exactly that and left text on screen that the document never saw.
- *Local copy.* The page's IndexedDB copy is reopened and rewritten in full
  when its connection breaks (another tab may delete it). It is deleted only
  after the server has acknowledged the edits: `web/src/app/collabAck.ts` reads
  the server's state vector from its sync replies and counts a doc as saved when
  that vector covers it, never on y-websocket's `synced` flag. Only this tab's
  own updates count, including what the doc already held when tracking began;
  pure deletes are invisible in state vectors, so a fresh sync step 1 after them
  confirms them. Unconfirmed edits turn the header badge into "Not saved" and
  `beforeunload` asks before the tab closes.
- *Server.* A room saves a document or a data table in three steps
  (`persistInOrder` in `collab.ts`): the snapshot with the hash of the file it
  is about to write (`ydoc_state.pending_file_sha256`, migration 074), the file,
  then the marker (`file_body_sha256` takes the pending hash). On open, a file
  whose hash equals the marker or the pending hash is the room's own write, so a
  differing snapshot is newer and wins; any other file is an outside edit and
  wins (a document by a whole-body replace with a backup, a table reconciled by
  key; with neither hash, the file wins). The hash of a document excludes its
  frontmatter; the hash of a table is that of `serializeTableFile` after a
  parse, so order, icon and properties written outside the room do not count,
  and a table whose canonical form does not parse back gets no hash. A failed
  snapshot step writes no file and the save is retried with backoff (up to 8
  times, then on the next edit or the close) while the room is open; only the
  final save of a closing room and the shutdown flush write the file anyway.
  A final save that could not store its snapshot, or could not even look the
  page up (the database is down), keeps the room state in memory (`unstoredStates`)
  together with the hashes of the file as the room knew it (`roomFileHashes`:
  read on open, or written by its last save). A reopen in the same process
  resumes it when the file still hashes to one of them (the kept state is
  newer, and the file is rewritten); any other file is an outside edit and wins,
  with the room text in the backup. A timer (`retryKeptStates`, growing pause,
  10 rounds) opens such a page the way a connection would and closes it again,
  which saves the state once the database is back; after the last round the
  state stays in memory for the next open. A database failure after the file's
  rename is a `FileWrittenError`: the next save, or the next open, promotes the
  written hash and redoes the index update (title, search text). A snapshot
  that cannot be loaded fails the open instead of seeding from the file, and a
  room whose open failed is dropped from the registry, its connections closed
  (`dropUnboundRoom`). A table whose file does not parse is not written over,
  but its room state is stored (no pending hash, marker untouched).
  A reopen, a direct edit (`editDocBody`, table patches, internal readers via
  `roomSettled`) and a git sync wait for the closing room's final save, at most
  15 s (`closingRoomSaved`): after that the room is marked superseded (its
  save skips the file and the kept state after any await), the kept state is
  replaced by the room's (a superset), a reopen
  resumes it, a direct edit answers 503 `page_saving` with `Retry-After` (the
  web client does not retry it), and `settleRoomsForSync` fails the sync (status
  error, retried later). Shutdown waits for closing rooms and retries kept
  states once (10 s). A room's last save (document, table or board) writes its
  file from the entry cached at open (`roomEntries`) when the page lookup fails;
  order and icon of a table, and the order of a board, then come from the file.
  In `hot-standby` a guarded write still needs PostgreSQL (`page_inflight_writes`),
  so while the database stays down the last save is not written and its state is
  kept only until the pod fences itself (`TTL - margin`, 8.5 s by default), when
  it is dropped. The file also waits for the database when a guest may be writing
  in the document or table (`mayHaveGuest`), and for a table or board whose id is
  in the index only (its file cannot prove whose it is).
  A last save that wrote the file but could not store the snapshot puts the
  state on disk too (`server/roomSpool.ts`, `data/room-spool`, one file per page,
  0600, named by a hash of the page id). Without it the next process would open
  the older snapshot plus the file, re-create what was typed as new operations,
  and a tab that comes back with its own operations would double it. An entry
  holds the hash of the file it was saved with and the room's number. The next
  open takes it as a kept state (`resumeSpooled`) only when the file still has
  that hash, the entry's own content gives that hash too (a board: the same
  elements) and the row's `room_epoch` is not higher; otherwise it is deleted and
  the file wins. So an entry never changes a page: a file edited by hand or by git,
  a page restored with another text or a late write of another process cannot
  bring anything back. It is deleted once the snapshot is stored, when the page is
  purged (`notePurged`) or is not in the index, when it is damaged, and after 30
  days; at most 64 MB each and 512 MB together. `settleRoomSpool` goes through
  the entries at start, before the first sync and request, and daily; one over
  4 MB waits for the opening of its page, because loading it blocks the event
  loop (0.23 s per MB on a laptop) and a new leader could lose its lease. An
  entry taken three times without reaching the database is given up (`.tries`
  beside it counts, also when the try ended the process). A room that was only
  read (`hasUnstoredChanges`) writes no entry. A state whose file was not written stays in memory only. If the file is changed before
  the entry is used and a tab from before the restart returns, the text of the
  outage can still be doubled. In `hot-standby` only the holder of the lease
  touches the directory. On a shared volume the next leader takes the entries
  over; when only `data/repos` is shared they wait for the pod that wrote them.
  A kept state whose file was written without its index update carries
  `indexBehind`, and the room that resumes it redoes the update. An update that
  fails again stays owed: the open room retries it, and its close keeps the
  state again; for a document or a table the pending hash also stays in the row,
  which outlives a restart. An update PostgreSQL refuses for its content
  (`isTransientDbError` in `lateWrite.ts`: classes 22, 23, 42 and 54, such as a
  text over the 1 MB of a tsvector) is logged and not owed. Boards obey the pause like pages. The pool
  has a statement timeout (60 s, `DB_STATEMENT_TIMEOUT_MS`, 0 turns it off); the
  migration runner lifts it for its own connection, and deleting a space raises
  it for its one cascading statement. Taking the version from Git
  (`resetSpaceToRemote`) flushes every room, closing ones included, then pauses
  the saves of the space (`withSpaceSavesPaused`), and so does the merge of a
  sync (`performSync`) when the fetch brings new remote commits or the space
  has not yet completed a clean full scan in this process (`isSpaceFullyScanned`
  in `storage.ts`, cleared on boot, cluster fence, at the start of every full
  or scoped scan, before a merge, reset or conflict resolution, and after a
  page write, move, rename, delete, copy, upload or import that failed
  (a direct write refused with a 4xx keeps it), and set only when a scan finishes with zero failed, withheld,
  unread-directory or skipped files and without overlapping another scan or a
  concurrent repo mutation; overlapping or failed work also marks affected
  pages and link resolution stale so the next scan refreshes them even if file
  stats match). When `isSpaceFullyScanned(space)` is true (the last full scan
  is under 30 minutes old), `origin/<branch>` is already an ancestor of `HEAD`
  and no merge is in progress, a background `performSync` skips the pause and
  rescan while still retrying held-back rooms and settling, committing and
  pushing edits made during the fetch. "Sync now" never skips them, which is
  how files changed directly in `data/repos` get into the index at once; a
  background sync reads them within half an hour. The scan is skipped, never
  run without the pause: a full scan ends by deleting the rows of files it did
  not see, a page created meanwhile included. Before a merge,
  `git.fetchMergeBlobs` downloads the files it will check out, in batches and for
  up to 45 s; when that is not enough the sync ends as `behind` and the next one
  goes on. During the pause a live room's
  save is refused and retried after; a
  room that closes during the pause stores only its snapshot (no pending hash,
  no file), so its next open finds the reset or merged file matching none of its
  hashes, takes it as an outside edit, and keeps the room text in the backup.
  A room opening on a page whose room closed during the pause resumes that
  room's state (`takeKeptState`) and takes the file as not yet adopted, so the
  merge reaches it by the ordinary reconcile (applied once per room, in two
  passes); `saveClosedRooms` registers its saves as closing rooms. A closed room
  is a destroyed `Y.Doc` that still takes updates and encodes its state: true of
  yjs 13.6.x, pinned by a sentinel test in `persistOrderReview.test.ts`; check it
  on a yjs upgrade. A sync commits local edits before it fetches, so a failed
  fetch leaves them in the history. A room's last save by the entry remembered
  from its last successful save verifies the file's id first (front matter, or the
  `folio-id` comment of a board): tables and boards whose id is in the index only
  are refused, while documents without an id in their file (light-footprint spaces
  or index-only ids) are written unchecked.
  An open room a sync merge could not be applied to (a failing `git show`) is held
  back (`markRoomUnmerged`): its text goes to `page_text_backups`, its saves
  store the snapshot only, never the file or the marker, until the merge is
  applied from the file on disk (`reapplyUnmerged`, at its next save and at the
  start of the next sync), and the sync ends with status error meanwhile.
  A room never runs two saves at once
  (`createDebouncedWriter`). A kept state whose page is gone goes to
  `page_text_backups` with a log line; a board whose save is refused drops its
  kept state (logged). Kept states (but for those on disk), the registry of rooms and the bounded waits
  are per process: with several replicas (#39) two processes can hold different
  states of one page, which this layer does not reconcile. Boards keep their own path and store no hash. Files
  are written atomically (temporary file, then rename; `server/atomicWrite.ts`,
  also used for boards and the local asset store); the temporary files are
  excluded from every `git add -A` and orphans are removed by a scan. A live
  room never holds `\r`: CRLF and CR become LF wherever text enters a `Y.Text`.
  `collab.changeDocBody` is the only write path for a body from REST or MCP. It
  takes the new text or a synchronous transform of the current one. `edit_page`
  works its edits out on a snapshot (`PageEditor`), and `writePageEdits` only moves
  the finished splices onto the current text: never parse inside a `BodyTransform`,
  it blocks the server. `getLiveText` is undefined while a room loads; fall back to
  the file, never to an empty text.
  Before the server replaces all of a live room's text (a file changed while
  closed, a REST or MCP body write, "Take the version from Git") the old text
  goes to `page_text_backups` (migration 035, no foreign key on purpose, so a
  backup outlives its page; pruned by age at boot and daily).

**Whiteboard reactions** (`web/src/diagrams/reactionsModel.ts`,
`BoardReactions.tsx`) live in a dedicated root of the board's `Y.Doc`,
`reactions: Y.Map`, one key per reaction: `<elementId>|<emoji>|<userId>`.
Adding is a `set`, removing a `delete`; because each triple owns its key, two
people reacting to one shape at once both survive the merge. The scene is never
touched, so a reaction is neither a scene edit nor an undo step. The map
travels over the same socket as the scene, is cached offline with the doc and
is persisted by the room snapshot, which encodes every root of the doc. It is
not written to the SVG file. The add button is not a hover affordance: it shows
only for exactly one selected reactable element (`reactionTarget` in
`reactionsModel.ts`; a bound label stands for its container), in Edit mode, with
the selection tool and no gesture in progress (drag, resize, rotate, text
editing, drawing), at the lower right corner of the selection frame, and the
palette closes when the selection goes. `BoardCanvas` passes
`canReact = canWrite && isEditingNow`: in View mode and for a read-only viewer
the chips are shown but inert, and there is no add or remove.

**Double-click into a shape** (`web/src/diagrams/boardDblclickText.ts`).
Excalidraw binds a double-click's text to an empty, unfilled shape only near
its centre or outline. A capture-phase `dblclick` listener on the board host
asks `containerForDblclickText` for the topmost empty rectangle, ellipse or
diamond under the point (arrows, lines and frames skipped) and opens that
shape's text through the same sole-selection + Enter path as a new sticky note
(`boardStickyEdit.ts`); anything else, and Alt, Ctrl or Cmd, goes to Excalidraw.

Other people's carets and selections are drawn by Folio's own plugin,
`web/src/editor/remote-selections.ts`, swapped in for the one that ships with
`y-codemirror.next` (same awareness `cursor` field and relative positions, so
old and new clients see each other). It emits one mark per selection, with the
colour in a CSS variable, and no line decorations. The presence fade in
`editor.css` dims the selection background and the caret after a peer has been
idle for a few seconds; it must only ever touch those. Building the
decorations never throws: positions are mapped from the `\r\n` text of the
`Y.Text`, clamped and sorted, a failure keeps the previous set, and a caret that
would fall inside an atomic range (a replaced list marker, a widget) is moved
to its edge. It is presentation only and writes nothing to the document.

The sidebar tree has its own signal. Database triggers on the page tables
publish through PostgreSQL `LISTEN`/`NOTIFY`; the server listens on a
dedicated connection and sends `{type:'tree', space, v}` over the per-user
`/events` socket, only to sessions that can read that space. The client
answers by invalidating its tree query, with a little jitter. Signals are
coalesced, so a burst of changes costs a few refreshes, but the last change
of a burst always shows within a second or two.

### Inline syntax and the editor

The editor has three parsers for the same text, and an inline construct has to
exist in each: the Lezer grammar of the editor (`web/src/editor/*-syntax.ts`),
the remark/micromark pipeline of Reading (`web/src/markdown/pipeline.ts`), and
the server's export and import code (`server/export/`, `server/confluenceImport.ts`).
Plain TypeScript with no DOM lives in `shared/` so both sides import it.

- **The H1 title is edited, not refreshed.** The repair that gives a legacy
  page its H1 back (`pageTitleRepair` in `editor/protected-title.ts`, run from
  `editor/index.tsx`) fills an empty `# ` only when the page is opened; a later
  `title` (a refetch) only gives back an H1 that is missing altogether. An empty
  `# ` in an open page is somebody retyping the title, in this tab or another,
  and the refetched title must never be written under that caret — not on
  blur either: a tab switch mid-retype did exactly that. The repair is one
  insertion, never delete-and-reinsert, so concurrent typing and the Yjs undo
  stack keep their positions; it is not tracked by the UndoManager. A title that auto-renames the file
  changes the page path, so the editor's services facet is reconfigured in a
  compartment; the CodeMirror view, caret and focus are not rebuilt. Replacing
  the whole document on a page that held only its title (`# Title`) is a title
  edit: the marker comes back and the typed line becomes the title, not a
  paragraph under the old one (`protected-title.ts`, `isTitleOnlyDocument`).
  Typing in front of the marker only shifts it right; the guard moves that same
  marker back to the start and deletes the shifted one, so the typed text joins
  the title instead of the line gaining a second `#`. Erasing the blank after
  `#` restores the blank (`protectPageTitle`'s repair). A key typed over a
  selection of the whole page is applied from `beforeinput` rather than by the
  browser (Chrome left an empty line behind: `# New page\n\nH\nello`), and a
  composition (IME) over the whole page, or in front of the marker, first has
  its selection moved by a `compositionstart` observer, because the guard
  rewriting text around a running composition doubled its first character.
  The properties block sits on the next line, before it, never on the H1's
  line break: there CodeMirror read a keystroke in the title back without the
  break, the H1 guard took it for a replacement of the rest of the page and
  dropped it, and the title could not be typed into (`title-slot.ts`).
- **Backspace and Delete next to a table or a rule** never glue text onto the
  table's last row or put it above a `---`; Clear formatting turns a whole
  heading or quote into a paragraph and unlinks links; marker runs of four or
  more asterisks are repaired by Bold, Italic and Clear formatting. Pasted
  ChatGPT HTML is converted to tight lists, fenced code, one bold pair and
  minimal escapes; a block paste on an empty line keeps one blank line on each
  side.
- **How a page opens.** Every ordinary entry — the tree, a link, a bookmark,
  a reload, a duplicate, a copy — opens in Reading. A document the person
  created with «+» (sidebar, tree row) or from a template opens in the mode
  their space asks for: `spaces.new_page_mode` (migration 071; NULL follows the
  instance default, env `FOLIO_NEW_PAGE_MODE`, `reading` when unset or
  invalid), reported as `SpaceInfo.newPageModeOverride` and the effective
  `SpaceInfo.newPageMode` (`server/newPageMode.ts`; instance value also in
  `/api/config`). With `live` or `source` the call site passes router state
  `{startEditing, mode, selectTitle}` (`web/src/app/routes/newPage.ts`,
  `useNewPageOpenState`, read once by `PageContent`, wiped from the history
  entry — never the address, so a reload opens Reading), and `PageEditor`
  focuses the view and selects the title text after `# ` once the document has
  synced (`selectNewPageTitle` in `protected-title.ts`; never in front of the
  marker). Must not widen: the agent section, the new-template dialog, the
  welcome wizard (always Live edit, no selection), duplicate and copy-to pass
  no mode (`newPage.callSites.test.ts`); pages made by agents, MCP and import
  never go through the web client. The setting is part of a space's trash
  snapshot and restored with it.
- **Status tag**, `:status[Done]{color=green}`: a remark text directive.
  `shared/status.ts` holds the palette (grey, blue, green, yellow, red,
  purple; anything else is grey), the label escaping and the parser of the
  attributes. Reading renders `span.folio-status.folio-status--<colour>`; Live
  edit shows an atomic badge widget with a popover (`status-widget.ts`). The
  label is stored as typed; capitals come from CSS, so search, export and copy
  keep the original characters. Search indexes the label and strips the syntax
  (`stripStatusDirectives`), so the colour is never a search hit. PDF and DOCX
  take the colours from `STATUS_PALETTE`, which is kept equal to
  `web/src/markdown/status.css` by hand. A Confluence status macro (rendered
  lozenge or storage-format macro) becomes the tag; inside a table that has to
  stay raw HTML, the styled span is kept, and Reading renders it identically.
- **Underline**, `++text++`: a delimiter pair resolved like `~~`. The Lezer
  rule is `web/src/editor/underline-syntax.ts`, the Reading/export rule is a
  micromark extension in `shared/underline.ts`; the two copies must stay in
  step. Exactly two plus signs, with the same left/right flanking rules as GFM
  strike-through, so `C++`, `a + b` and `+++` stay text. It renders as `<ins>`.
  `<ins>` and `<u>` written as raw HTML on old pages are still read and shown
  underlined. `underline-migrate.ts` is a pure function that rewrites such
  pairs as `++` (un-crossing `<ins>**x</ins>**` into `**++x++**`), converting
  a pair only if the result really parses and counting the ones it left;
  nothing in the application calls it, and nothing runs it by itself.
- **Copy and cut** in Live edit (`copy-markdown.ts`, `copy-html.ts`): the
  selection is mapped back to source through the syntax tree. Every inline
  construct the selection cuts into contributes whatever part of its opening
  and closing marker the selection does not already contain; block prefixes
  (`## `, `- `, `> `) come along only when the selection covers the start of a
  line. The clipboard gets `text/plain` (that Markdown) and `text/html` (the
  rendered result). Adding an inline form to the grammar means adding a line
  to the table of layers in `copy-markdown.ts` and a test. Pasting HTML from
  Folio or from Reading goes through `html-paste.ts`, which turns highlight,
  status tags and strike-through back into their Markdown.
- **Lists** in Live edit are drawn like Reading: a bullet widget replaces the
  marker (disc, circle, square by depth), nested items indent per level with a
  hanging indent, numbers stay real text, task items show the checkbox. In
  Reading, markers hang in a gutter outside the item.
- **Table cells** have a flat inline tokenizer of their own
  (`gfm-table.ts`); it now builds a nested tree, so a cell draws bold inside
  underline, highlight inside bold and a status tag, and reading a rich cell
  back keeps underline and highlight.
  In Reading and Live edit, each ordered list in a cell starts at its first
  written number. Saving a cell edit keeps that start and numbers subsequent
  items consecutively at the same nesting depth.

### Git synchronization

Edits reach the file immediately. The commit is made after about 90 seconds of
quiet in the space, with the last editor as its author. Spaces with a remote
fetch every three minutes and before each push; divergence is merged, and a
conflict leaves the markers in the text and marks the space until they are
gone. "Take the version from Git" resets a space to the remote branch after
saving the current state into a backup branch.

A merge can be killed halfway. Git writes the files first, then the index, then
`MERGE_HEAD` or the commit, so the files of the remote look like new local
pages. `mergeFetchedRemote` therefore writes
`.git/folio-merge-in-progress.json` (HEAD, the merged commit, branch, time, the
Folio that runs it, the conflict ledger as it was; fsync, then rename) before
git starts. It goes when
the merge is done: after `commitConflictState` for a conflict, after the undo
for a failure. While it is there, no scan reads the space, and `commitAll` and
`commitPaths` refuse. `git.settleInterruptedMerge` decides by HEAD:

| HEAD | What happens |
|---|---|
| the merged commit, or a merge commit of the two | the merge was completed and stays |
| as before, and it contains the merged commit | nothing to undo |
| as before, no `MERGE_HEAD`, no file missing or newer than the marker | git refused the merge, or died before it wrote: the marker goes |
| as before otherwise, with or without `MERGE_HEAD` | undone |
| anything else, or `MERGE_HEAD` names another commit | a warning and no undo: the marker goes, and the next sync commits what is there |

The undo goes path by path over what `git merge-tree` says the merge writes. It
takes back only files written since the marker with the merge's bytes, so later
edits and ignored files stay. A non-empty file that holds just the beginning of
its merged version was cut off by the kill or shortened by somebody: it is moved
to `.git/folio-quarantine` before the old version comes back (or, for a file the
merge added, nothing does), and so is one too large to compare (256 MiB). An
empty one is taken back without a copy. Never put `reset --hard` or `clean`
there. The conflict ledger (`.git/folio-conflicts.json`) goes back to what the
marker holds, so records of the undone merge do not block later pushes; a
completed merge keeps its records.

The remote chooses the names, so one path that cannot be read or put back must
never fail the undo: a push would block the space for good. Only `ENOENT` and
`ENOTDIR` mean "no file". Names are kept as bytes (latin1 strings), because they
need not be UTF-8. A path longer than `PATH_MAX` from the root, which git still
reaches relative to the clone, is undone by git itself (`undoThroughGit`). A
batch git fails on is halved down to the paths it cannot handle
(`eachBatch`); those stay as they are and are listed in the log, and the next
merge finds the same change on both sides or records a conflict. A full disk or
a time limit is not about a path and fails the attempt. On a volume that ignores
case, a tracked file that an added namesake replaced comes back too. A path that
does not fit under `.git/folio-merge-undo/` is sorted out by its length and
written straight to its place, because halving costs a process per path.

Submodules (mode 160000): the empty folder of a new one is removed, that of one
that went is made again, and a file that made way for one is restored. While a
file of HEAD that the merge took away is still missing (somebody's file is in
its place, say), the answer is `left`, never `undone`: the next commit would
record a deletion.

When `merge-tree` fails, what the merge wrote cannot be told. The undo then
returns `left`: marker, files and held files stay, and the space is neither
scanned nor committed until a later sync can undo it, or somebody uses "Take the
version from Git". An attempt that fails for another reason counts as `left`
too, also at a hot-standby takeover: one space never stops the others, only a
lost lease or an abort does. Never compare with the
tree of the remote instead: merged and conflicted files would pass for local
edits. Git 2.39 is the oldest
with `merge-tree --stdin`.

Files in `.git/folio-held` go back next, and the marker is removed last, so a
recovery that is killed starts over. An unreadable marker undoes nothing;
only a merge that `MERGE_HEAD` shows is aborted.
`gitLocks.recoverInterruptedMerge` runs this under `collab.withSpaceSavesPaused`
(without `resumeClosed`, so in-flight writes drain before comparison, new saves
wait until replacement finishes, and a room closing meanwhile stores only its
snapshot instead of overwriting a rolled-back file) at start-up, before every
sync and before a scan. It waits for a git that outlived its Folio, and moves
the locks of the dead one aside at once. Hot standby does it at acquisition.
Git commands that only read (`isReader`) do not count, so that somebody who
reads the history does not hold it up. After an attempt that failed, scans,
deletes and background syncs wait a minute before the next one, because each one
stops the saves of the space; a start and "Sync now" do not wait. Every git
process of the undo has the time limit of the merge. A start and a takeover give
the undo of one space 60 s and that of all spaces together 120 s
(`recoveryBudget`), a scan 60 s; what is not done by then is `left`, and a later
sync, which has no such limit, goes on from there.

People go on working in a `left` space. The whole space is not scanned, but a
scan of named paths is: it is asked only for files Folio has just written.
Creating, uploading, moving, renaming and copying check first
(`requireIndexable`, `requireNoMergeLeftovers` in `server/storage.ts`) and then
index just their own files (`scanMoved`). A file counts as Folio's when it is
older than the marker, when the index knows its time and size, or when the merge
had nothing to write at its path (`git.mayBeWrittenByMerge`; with the marker of
an older version the remote branch stands for the merged commit). Anything else,
deletions, restores from the trash and paths only a whole scan indexes (`.agent`)
are refused before a write with 409 `space_merge_left`. Old places of moved pages
are noted in `.git/folio-merge-moved`, or an undo that works after all would put
the files back there next to the moved ones. `commitNow` returns false in such a
space: the change is committed once the merge is settled.

In `off` mode without Redis nothing keeps a second Folio (a rolling update) from
finding the marker of a merge that still runs in the first one, whose processes
it cannot see. The marker names the host: one of another host is left alone
until it is 15 minutes old. Two containers with the same host name are not told
apart.

"Take the version from Git" works in every state, except while a git may still
be running. Held files go back before the snapshot, because what only a
restricted page shows is known from its text; a copy whose path has a newer
version goes to quarantine. The snapshot for the backup branch is made with
`commit-tree`, not on the branch of the space, so that a reset that fails or is
killed leaves nothing to push. The marker goes once the files are the remote's.

Builds of `main` between 0.4.20 and this change had a marker of their own,
`.git/folio-merge-started`, and stopped the space instead of undoing. Such a
marker is dropped when nothing is uncommitted or nothing has changed since it
was written; otherwise the space is `left`. The same file, with a note in it, is
written next to ours: such a build, installed again after a kill, then stops the
space until the version is taken from Git. 0.4.20 and older know neither marker:
let the space sync once before a downgrade to them.

Running git: `spawnGit` (`server/cluster/gitExec.ts`) starts every git process
of the server (timeout, output limit, `AbortSignal`, errors without credentials,
the list shutdown waits for). `gitExecGuard.test.ts` fails on a direct call
anywhere else. Each git leads a process group of its own (not on Windows). A
timeout, an abort, a lost lease and shutdown send `SIGTERM` to the whole group,
so that `ssh`, `git-remote-https` and hooks end with it, and `SIGKILL` to what
is left after two seconds (one at shutdown). The environment is this process's
own minus Folio's secrets (`server/gitEnv.ts`): secrets are named, not what may
stay, because hooks rely on variables Folio cannot know. `gitEnv.test.ts` fails
when the code, `.env.example` or a compose file has a variable that looks like a
secret and `isFolioSecretEnv` does not know it.

Space tokens are in `space_git_tokens` (migration 086), encrypted with
`FOLIO_SECRET`. A row has no foreign key to `spaces`: the token is stored before
the space's row exists and outlives it in the trash. `prepareGitCredentials`
copies them at start from `data/system/git-credentials.json` of 0.4.17, one
transaction under an advisory lock. The file is kept for a rollback: it follows
replacements and removals of the entries it has and never gets new ones. A
difference found at start was therefore made by an older version and wins,
except a token this version retired (`retired`, keyed hashes), which is dropped
from the file. A token that cannot be used (no `FOLIO_SECRET`, another one)
reaches git as `FOLIO_ASKPASS_ERROR`; askpass prints it when the remote asks for
credentials, so it ends up in the space's `last_error`.

Git reaches a remote only with an environment from `server/git.ts`
`remoteAuthEnv`. Every other call runs with `GIT_NO_LAZY_FETCH=1` (`spawnGit`),
so a local command fails on a blob a partial clone left out instead of fetching
it; git older than 2.45 may not know that variable. The reads behind page
history (`readClone`) are then repeated with the remote. `remoteAuthEnv` refuses
a remote on a private address unless the operator listed the host in
`FOLIO_GIT_PRIVATE_HOSTS`, keeps git on the checked addresses
(`http.curloptResolve`, `server/gitRemoteAddress.ts`) and sets
`http.followRedirects=false`.

Git credentials (`server/git.ts` `remoteAuthEnv`, `server/gitCredentials.ts`):
authenticated operations (clone, fetch, push, the push-token check, probes with
a token) run with `credential.helper` reset; like the settings above it is set
through `GIT_CONFIG_COUNT/KEY_n/VALUE_n` entries appended after any the
environment already has. The askpass helper (`server/askpass.mjs`, a file of the
image, mode 755) answers only for the host
of the repository: `FOLIO_ASKPASS_HOST` when the URL is known up front (clone,
probes), otherwise the host of the clone's `remote.origin.url`; a prompt naming
another host, or an expected host nobody knows, gets an empty answer. The token
travels in `FOLIO_ONEOFF_TOKEN` on the environment of that one git process. So a remote that answers 302 to another host
never receives the token, and a repository that moved on the same host fails
with git's redirect error until its URL is updated. Repository URLs never carry
credentials in what Folio shows: `redactUrlUserinfo` (`shared/redactUrl.ts`)
strips the userinfo of http(s) URLs from `SpaceInfo.git.repoUrl` and from
`GitError` messages (so also from `last_error` and logs). A NEW URL with a
username or password is refused with 400 in create-from-repo, `connect-git`
and the branch/tree probes (the token goes in the token field). A stored
`repo_url` that already has userinfo is left as it is and keeps syncing, since
git reads the URL from the stored value and the clone's `origin`. A person's
saved git token (`server/userGitCredentials.ts`) goes only to the host it was
saved for and only for their own session: a request with an API token never uses
it. A space keeps a copy of the token. `PUT /api/spaces/:space/git/token` takes
`credentialId` instead of `token`, and "Git access" uses it to give a changed
token to every space on the host that the person administers, one request per
space (`ApplyGitTokenToSpaces.tsx`).

### Spaces inside a product repository

A space can be bound to a folder of a repository (a root path such as
`docs/`), so documentation lives next to the code and other tools keep reading
the same files.

- **Foreign front matter survives.** `server/frontmatter.ts` merges only
  Folio's keys (`id`, `order`, `status`, `icon`, `cover`) into an existing
  block, line by line. Keys from Docusaurus, MkDocs, Hugo or Jekyll, comments,
  lists, quoting and line endings stay byte for byte. After the merge the block
  is parsed again and only Folio's keys may differ; if anything else moved,
  the block is rewritten from the parsed data without losing a key. A block
  that cannot be parsed is not touched.
- **A file the scan rewrites** (an id stamped into a document or a board that
  had none) is indexed with its post-write mtime and size, so the next boot
  skips it; `updatedAt` still comes from the mtime before the stamp, because
  stamping an id is not an edit. The scan reports `idsStamped`; at boot and
  when a space is created from a repository, Folio commits those stamps at
  once as `Folio <folio@instance>` (`folio: stamp page ids (N pages)`, under
  the space lock, not pushed) instead of leaving them for the next quiet
  commit to credit to whoever edited last.
- **Light footprint.** A space with a root path (`isLightFootprintSpace`)
  never gets an `id` written into its files, neither on a scan nor on create
  or save. The id lives in the index, found again through the mechanism that
  file pages already use (a claim, the same path, an orphan of the same size,
  else a deterministic id from the path), and move, rename, copy, duplicate and
  restore from the trash all pass their claims on. The space's `.folio` file is
  a dotfile inside the folder, `<rootPath>/.<slug>.folio`. A space that already
  has ids in its files or a `<slug>.folio` in the repository root keeps
  working as it did, without a migration. A space without a root path writes
  its `id` as before.
- **Images in the repository.** A per-space setting (space menu, "Image
  storage"; `PUT /api/spaces/:space/asset-mode`, audited as `space.asset_mode`)
  sends new pasted images to `assets/` under the content root and links them
  with a relative path (`assetLinkTarget` in `uploads.ts`), so GitHub shows
  them. The bytes go to a temporary file that is hard-linked under the first
  free name (`writeFileAtomicExclusive`), so two uploads of one name, even from
  two processes, get two files and never a half-written one.
- **Moving a page keeps links working.** `collab.movePage` (and its undo)
  recalculates the relative links of the moved pages and rewrites the links to
  them from other pages, all in one commit (`docs: move <old> -> <new>`).
  Only `[text](path)` links and images are rewritten. A scan indexes links
  after the whole walk, so a link to a page that sorts later is not stored as
  broken.

### Git providers

- **Connect with GitHub** (`server/auth/githubConnect.ts`). A signed-in person
  links a github.com account in "Git access" through a GitHub OAuth App instead
  of pasting a token. It is not a sign-in method: `GET
  /api/auth/github-connect/start|callback` need the cookie session. State,
  PKCE (S256), the user id and the return path travel in a cookie sealed with
  `FOLIO_SECRET` (AES-GCM); the scope is `repo`; the token is saved as the
  person's git credential for github.com (migration 036 adds `source`, `pat` or
  `oauth`, and `account_login`), replacing a token saved earlier. `GET
  /api/config` reports `githubOAuth` only when both keys and `FOLIO_SECRET`
  are set and demo mode is off. GitHub Enterprise still uses tokens.
- **Repository lists** in the "create space" dialog follow the provider's
  pagination (never leaving the original host), failures come back typed
  (invalid token, rate limit, SAML single sign-on, forbidden, unreachable), and
  a space created without a branch asks the remote for its real default branch.
- The request log drops the query string of the Google and GitHub callbacks
  (a one-time code) and the guest token of a public-site conversation
  (`server/logRedaction.ts`).

### Hot standby (cluster mode)

Off by default (`FOLIO_CLUSTER_MODE=off`): single-instance behaviour is exactly
what it was, apart from the two probes `/healthz` and `/readyz`. With
`FOLIO_CLUSTER_MODE=hot-standby` (#39, stage 2) several pods share one
PostgreSQL and one POSIX `ReadWriteMany` volume holding `data/`; one of them,
the leader, owns every space and serves all traffic, the others wait and take
over on a crash, a `SIGTERM` or a rolling upgrade. Code: `server/cluster/`.

| Setting | Default | Notes |
|---|---|---|
| `FOLIO_CLUSTER_MODE` | `off` | `off` or `hot-standby`; anything else stops the boot |
| `FOLIO_CLUSTER_LEASE_TTL_MS` | `10000` | 3000..120000 |
| `FOLIO_CLUSTER_RENEW_INTERVAL_MS` | `3000` | 500..TTL/2 |
| `FOLIO_CLUSTER_LEASE_MARGIN_MS` | `1500` | 250..TTL - renew - 250; the pod fences itself this long before the lease ends |
| `FOLIO_CLUSTER_HANDOVER_TIMEOUT_MS` | `25000` | bound of the graceful drain |
| `FOLIO_CLUSTER_MOUNT_CHECK` | `enforce` | `enforce`, `warn`, `off` |
| `FOLIO_CLUSTER_VERSION` | `package.json` version | override for upgrade tests |
| `FOLIO_SECRET` | required | at least 32 bytes in cluster mode; all pods must share it (HKDF fingerprint in `cluster_meta`) |

- **Lease.** One row, `cluster_instance_lease` (migration 078), names the
  leader and a monotonic `term`. It is claimed and renewed on a dedicated
  connection outside the pool (`newClusterLeaseClient`, 2 s timeouts), so a
  saturated pool never starves it. A local deadline on `performance.now()`
  (`sentAt + TTL - margin`) fences the pod even when that connection hangs.
  States: `starting`, `standby`, `acquiring`, `active`, `draining`, `outdated`,
  `fenced`. `isServing()` (HTTP and WebSocket gate) is true only when `active`;
  `getHeldLease()` (internal writes) also in `acquiring` and `draining`.
- **Fence** (`fencePod`): drops rooms (sockets detached first, so no save runs;
  `ydoc_state` is never written or deleted), `/events` sockets, assistant runs
  (their rows are guarded by `pod_id`), warm slots, Codex runs (the shutdown
  signal is re-armable), timers and caches, then re-registers under a new pod
  id once PostgreSQL answers. It never exits the process. A collab room's saves
  are bound to the lease generation it opened under, so a save stuck across a
  fence and a later re-election cannot write under the new term.
- **Acquisition** (`server/cluster/recovery.ts`), before `/readyz` turns 200
  and while the lease keeps renewing: sweeper (dead pods' runs and rows), the
  startup steps that touch `data/` (Codex run root, git tokens, space registry,
  JSON import, trash backfill), reconciliation of the in-flight writes of
  earlier terms, then per space: stale `.git` locks moved to
  `<gitDir>/folio-stale-locks/`, an interrupted merge undone or finished
  (see Git synchronization; without a marker, `MERGE_HEAD` is aborted),
  `.git/folio-held` put back (`git.recoverHeld`), then the scan.
- **Version gate.** Each pod registers its migration count, highest migration
  and code version in `cluster_pods`. A live newer pod makes older ones step
  down (`draining`, then `outdated`, `/readyz` 503) so migrations never run
  under an older writer; the lease claim and `withBootLock` share the advisory
  key `folio:boot`. If the newer pod dies before committing a migration, the
  older ones go back to `standby` once its row expires. A migration this build
  does not know in `schema_migrations` keeps it outdated for good; a pod that
  boots in that state serves only the probes.
- **Handover drain** (`SIGTERM` or step-down), bounded by the handover
  timeout: stop timers, wait for admitted requests, interrupt assistant runs,
  flush and close rooms, commit dirty spaces without pushing, release the
  lease with `NOTIFY folio_cluster`. If acquisition cannot be interrupted in
  time or the drain fails, the process exits without releasing and the lease
  expires. Each lease transaction stays on one connection through commit.
  HTTP requests keep their admission generation even if the pod is elected again.
- **Late writes** (`server/cluster/lateWrite.ts`). A fenced leader stalled on a
  hard NFS mount can finish a write long after it lost the lease. Every
  mutation under `data/repos` (the `writeFileAtomic` hook and the
  `renameRepoPath`, `copyRepoPath`, `removeRepoPath`, `replaceRepoDir`
  wrappers) is recorded in `page_inflight_writes` under the live term before it
  touches the disk, and cleared with the file's lossless generation
  (`page_file_generations`, bytes up to 4 MiB) only while that term is live. A
  row of an older term is a write that may still land: readers, closed-page
  edits, room opens, the scan, every commit and every push repair the file from
  its generation when they meet those bytes. `cluster_accepted_hashes` keeps a
  deliberate revert to the same bytes from being taken for the stale write;
  contaminated local commits are rebuilt (never amended) before a push.
  Migration 079 records the source of each tracked rename and the parked
  directory of a bundle swap. Recovery restores interrupted swaps before
  interpreting missing files as deletions. Only the instance lease determines
  who can take over, even if a pod heartbeat expires first.
- **Probes.** `/healthz` (and `/api/health`) is always 200. `/readyz` is 200
  only for the active leader with PostgreSQL reachable; everything else gets
  `503` with `Retry-After: 2`, probes excepted.
- **Mount options** are checked at boot: NFS/EFS needs `hard` and `actimeo=0`
  (or `noac`, or the four `ac*=0`); `cifs`, `smb3`, `s3fs`, `gcsfuse`, `rclone`
  are refused; CephFS and local filesystems pass.
- **First activation** (from a build without migration 078) needs one full
  stop: scale the old Deployment to 0 (or use `Recreate`), then start the
  hot-standby pods. Older builds have no lease and no version gate.
- **Kubernetes rollouts.** Standbys answer `/readyz` 503, so the Service routes
  to the leader only. A 2-replica Deployment with `maxUnavailable: 1,
  maxSurge: 1` completes **version upgrades** (the gate steps the old leader
  down). A **same-version** restart (`rollout restart`, a ConfigMap or Secret
  change) or a **rollback** stalls with `maxUnavailable: 1`: the one ready pod
  is the leader and the new standbys never become ready. Use `strategy:
  Recreate` or `maxUnavailable: 100%, maxSurge: 1`, with
  `terminationGracePeriodSeconds >= ceil(handover timeout / 1000) + 15` (45 s
  by default), or send `SIGTERM` to the leader.
- **PostgreSQL failover.** A database failover longer than `TTL - margin`
  fences the leader and runs a full handover, by design.
- Failure tests: `server/cluster/failover.integration.test.ts` (two real
  server processes, one PostgreSQL schema, a TCP proxy per pod for network
  cuts) and `deploy/cluster-test/` (Docker Compose, real network disconnects,
  usable against an NFS or CephFS volume for a soak).
  `FOLIO_CLUSTER_TEST_STALL_WRITE=<marker>=<ms>` holds a write carrying the
  marker between its record and its disk write; test use only.

### Offline

The app shell and cold-start reader use the same saved theme and title bar colors. In system mode the browser selects a theme color with its media query.

A page created offline gets its final id on the client and keeps its Yjs
document in IndexedDB. On reconnect the client sends the id and the document
state; the server writes the file from that state, so the open editor simply
reconnects to the same document. Repeating the request is safe.

Offline cold starts use the production service worker and a separate read-only
viewer. Only the viewer’s build assets are precached. A failed root or document
navigation can serve the viewer. Online navigation, authentication and API
responses still go to the server. Explicitly saved Markdown snapshots live in
a separate, account-scoped IndexedDB store. Logging out or switching accounts
clears saved copies without touching Yjs edits waiting to sync.

When the account a document was loaded for is no longer signed in, the document
is loaded again (`useOfflineReaderSession`), which empties every cache in
memory. A document learns of it when it reads the session: at a sign-out, a
refused request or a reconnect. The lists of recent pages and of pages to compare
have one key for each account (`folio:recents:<account>`,
`folio:compare:<account>`), and reading the session deletes those of all others.

A tab that is closed with a page open leaves the Yjs copy of the page behind.
The copies of other accounts are deleted when the session is read, but only if
they are known to be on the server: `folio:clean:<owner>:<page>` in localStorage
is set, no `folio:dirty-tabs:<owner>:<page>:<tab>:<edit>` exists, and the page is
neither queued nor created offline. An edit removes the first key and adds one of
the second kind; the confirmation of the server undoes that for its tab only. A
key of an edit is never written twice, so removing one that was read before a
wait cannot hit a later edit. In doubt, a copy stays.

An open page holds the shared Web Lock `folio-y-open:<owner>:<page>`, which the
browser gives back when a tab dies, and opens its copy only once it has the lock.
A copy is deleted only under the exclusive lock, so never while a tab has its page
open. Browsers offer locks only over https and on localhost. Elsewhere the copies
of closed tabs are kept, as in browsers that cannot list databases.

### Access

Roles per space (admin, editor, viewer) given to a person or to a **group**;
space visibility (`private`, `instance` for reading by every active user, or
`public` for reading by anyone, see "Public sites"); page-level access that can
only narrow what the space allows and is inherited by child pages (the lowest
role on the chain of restrictions wins). The instance administrator manages
people and access but has no automatic access to private spaces.
An invitation opened by someone who is already signed in can be accepted with
that account; signing out is a separate secondary action.

Every path that returns content filters by these rules: the tree, search,
quick switcher, subtree, backlinks, collaboration, MCP, export. The public
site applies its own, narrower policy (see below).

The page index resolves links for the whole space, so its targets are not for
every reader. An answer that carries link targets asks `server/closedLinks.ts`
first, and an export passes its `reader`: a link to a closed page or file then
looks like a link to nothing. What a guest of an edit link or an answer to a
public form links to in a page opens no file (`server/guestLinks.ts`, table
`page_guest_links`): links that are new while a guest may be writing are noted
under the lock of the file, before it is written, exactly as they are written.
Never compare them by the name of the file. The next edit of a member can also
make a link of what a guest left, by taking a fence away or typing a missing
quote: so every place where the address of a link begins is noted, and on a page
a guest ever wrote in only the links of the parser count, not the patterns that
`referencedFiles` looks for in the raw text. A save fails when the notes cannot
be stored, never because the text cannot be parsed.

**No role -> 404, role too low -> 403.** A caller who cannot read a space or a
page (no space role, a page restriction they do not pass, `.agent/**` below
space admin, an instance administrator without a content role included) gets
the same `404` as for an unknown id, so the answer is no existence probe; `403`
is only for a caller who has a role that is too low for the action. Use the
helpers in `server/auth/session.ts` (`requireSpaceRole`,
`requireSpaceAdministrator`, `requirePageRole`) instead of hand-rolled
`spaceExists` + role checks, and keep the order: resolve access first, then
look at anything about the target (kind, payload, existence of an id) that
could differ between "exists" and "does not". Where a probe cannot be closed,
list it in LIMITATIONS ("Existence of spaces and pages"). The one deliberate
exception is a form's anonymous submit: a guest with a VALID share token for
that form keeps a localized `403` when the form takes no anonymous answers;
an absent or invalid token is `404`.

**Public-demo mode** (`server/demo.ts`, `FOLIO_DEMO_MODE=1`) is inert unless
switched on (the project's own demo runs it at <https://demo.foliowiki.online>,
shared login, data reset every 24 hours): `GET /api/auth/state` then carries the demo accounts (to
signed-out visitors only) and the reset interval, the sign-in screen shows
account cards and the app a banner. For everyone in that mode, tokens, the
assistant and AI keys, endpoints that reach a host the caller picks (git,
Confluence import), space creation, share links, invitations, name changes,
changing a space's visibility or publishing settings and setting shared AI keys
answer 403, and uploads are capped. Demo accounts may be space administrators for editing `.agent`, but delete/rename space, members and roles, git sync, page permissions, trash purge and removing `.agent` itself answer 403 (`server/demo.ts`); `/mcp` and the OAuth credential endpoints are rate and size limited (`server/demoLimits.ts`, `FOLIO_DEMO_MCP_RPM`, `FOLIO_DEMO_MCP_WRITES_PER_HOUR`). **`TRUST_PROXY`** (`server/trustProxy.ts`,
off by default) lets `request.ip` come from `X-Forwarded-For`, but only from a
proxy on a loopback or private address; without it the sign-in rate limit is
one bucket for all visitors behind a proxy.

**Trash and space slugs** (`server/storage.ts`, `server/trash/service.ts`): a space slug stays
reserved while `trash_items` holds any row for it, the deleted space's own row
or only page rows. A new space (`POST /api/spaces`, Confluence import) gets
`<slug>-2` until every such row is purged, and skips a slug whose
`data/repos/<slug>` directory is left over; a slug the trash takes while a clone
runs makes the creation fail with 409. A space restored as
`<slug>-restored` skips slugs the trash holds too. Page rows left after the space row is
purged keep the slug reserved until an instance administrator, signed in with
a browser session, purges them or the retention period expires them. A deleted space (`kind='space'`) is shown only
with a browser session, to an instance administrator and to the administrators
recorded in its snapshot, never to the administrators of a live space with the
same slug. It keeps its git token until it is purged; the purge removes the
token, unless a live space or another deleted space still holds the slug, and
a new space never inherits one left under its slug. At boot, a leftover
`data/repos/<slug>` directory whose slug the trash holds is skipped: neither
registered as a space nor scanned. A creation that cannot remove a token left
under its new slug fails instead of keeping it.
Instances older than this rule may already hold such collisions; they stay in
place. After upgrading, an instance administrator runs the first query below
and purges, with a browser session, the `kind <> 'space'` rows that belong to
the old space. That query also returns the page rows of a space
deleted and then restored (false positive), so check each row before purging
it. Operator queries:

```sql
-- Trash rows older than the live space of the same slug. False positive: a
-- space deleted and then restored has a fresh created_at.
SELECT t.id, t.space_slug FROM trash_items t JOIN spaces s ON s.slug = t.space_slug WHERE t.deleted_at < s.created_at;

-- Page rows of a deleted space whose own row is purged: they keep the slug reserved.
SELECT t.id, t.space_slug FROM trash_items t WHERE t.kind <> 'space' AND NOT EXISTS (SELECT 1 FROM spaces s WHERE s.slug = t.space_slug) AND NOT EXISTS (SELECT 1 FROM trash_items k WHERE k.space_slug = t.space_slug AND k.kind = 'space');
```

A space restored as `<slug>-restored` keeps its remote URL but has no git
token: the token stays under the original slug, because when that slug is held
again the token cannot be told apart from the live space's.

**Trash rows and files** (`deletePage` and `deleteSpace` in
`server/storage.ts`, `server/trash/service.ts`). Files never sit in the trash
without a `trash_items` row, and a row is never deleted while one of its files
is still on disk. Otherwise the backfill (`backfillTrashFromDisk`, started
when the trash routes register at boot) files the leftovers under their slug,
without their access rules.

- Order: a deletion inserts the row, then moves the files; a failed move puts
  back what moved, then drops the row. A purge (`purgeTrashItem`,
  `emptyTrash`, the retention purge) removes every path the row owns
  (`ownedTrashPaths`: the main path and a leaf page's same-named children
  directory, the directory first), then deletes the row; a failed removal is
  logged and the row stays. A purge leaves an item with an unfinished restore
  (`trash_items.restoring`) alone while its main path or its children directory
  is still in the trash or at the destination, while another process holds its
  restore lock, when it is a space whose restore already registered it again,
  and when the marker or the disk cannot be read (`restoreBlocksPurge`).
  Such an item is purged only once it is confirmed gone from all of these
  places, together with the access rules its restore had inserted for pages
  that are not indexed. One exception: `purgeTrashItem`, which purges a single
  item on request, also takes an item whose main file is at neither end and
  whose children directory is only in the trash. No restore can finish it, so
  it would keep its slug reserved for good. `emptyTrash`, the retention purge
  and the cleanup after a purged space keep refusing it.
  A marker with an unknown version blocks purge and restore of the item and
  every scan of the space it names, so creating or deleting pages there and
  deleting the space fail too; only a downgrade or a manual edit of the row
  can leave one.
  The self-heal in `requireTrashContent` drops a row only when every owned path
  is confirmed gone (`ENOENT`).
- Locks: a restore or a purge takes `withSpaceLock` on the row's space once
  and re-reads the row under it; `emptyTrash` and the retention purge lock row
  by row, so a long purge never outlives the lock's 10 s TTL.
  `withSpaceLock` is not reentrant: a nested acquire on the same space waits
  out `waitMs` and fails with `503`. It always takes an in-process FIFO mutex
  per space (`server/spaceLock.ts`), then the Redis lock when Redis is ready,
  within the same `waitMs` budget; a wait timeout or a Redis error answers
  `503` and never runs the change unlocked. While a Git merge or reset pauses
  a space (`server/spaceWrites.ts`), `withSpaceWrite`, `withSpaceLock` (before
  taking the local mutex, honoring an explicit `waitMs` or defaulting to 3 s),
  `withDirectPageWrite` and `setDocMetadata` (before taking `withDocFileLock`,
  re-reading the index entry inside the lock afterwards) wait up to
  `DEFAULT_PAUSE_WAIT_MS` (3 s) for the pause to end before throwing `503`
  `page_saving`; writes already queued on `withDocFileLock` or the space mutex
  when a pause starts still fail immediately with `503` rather than holding the
  lock across the merge, nested work of an admitted write never waits, and a
  cluster fence or lease release wakes all paused waiters immediately
  (`abortPausedSpaceWaits`). Link rewrites after a rename or move
  (`rewriteDocLinks`) wait before reading, unless the page is open (its room
  takes the change during a pause), and pass `baseRevision` on the first
  two attempts, then fall back to an atomic `changeDocBody` transform so
  neither a merge nor continuous live typing is lost or fails the rewrite with
  `409` on normal pages. On a page with guest link notes or a guest present,
  the fallback never rewrites text that changed since `rewritingLinks` ran: it
  retries, and gives up after five conflicting attempts rather than rewriting
  un-tracked text. A page whose links could not be rewritten is logged; the
  other pages and the commit of the move go on. A write of the whole
  content that does not check what it replaces (a body without `baseRevision`,
  `writeBoardSvg`, `writeFormDoc`) does not wait: it would replace what the
  merge brought, so it answers `503` at once. Whatever runs under `withSpaceLock` reads its index entry inside
  the lock: the wait may have spanned a merge that moved the file.
  `withGitSpaceLock` keeps its own
  queue, so a merge can drain a writer that holds the mutex. Both use the same
  Redis key, and only that key is reentrant (`heldAdvisoryLocks`,
  `server/db/redis.ts`): a git lock taken below a space lock of the same space,
  or the reverse, borrows the key its async chain holds, after asking Redis
  whether the token is still there. A lock that is gone or cannot be confirmed
  in time is `lost` for good: new nested work gets `503`, while the timer goes
  on renewing the key for the work already running. The call that took the lock
  sets `closing` when it ends and never waits for nested work it did not await;
  the last holder (`releaseHolder`) stops the renewals and deletes the key.
  After `closing` nothing borrows: later work of that chain takes a lock of its
  own, and gets `503` after `waitMs` if the key is still held. The wait for the
  release is bounded to 1 s, or less with a shorter positive `waitMs` or TTL; a
  release Redis has not answered may still run later; otherwise the key ends
  with its TTL. `readyToScan`
  (`server/gitRestricted.ts`) takes the git lock only when `pendingHeld` lists a
  file.
- Backfill: a `<stamp>/<space>` directory that any row covers is skipped
  whole; a leaf file next to a directory of its stem is one item; a directory
  holding `.git` is a space; links are never followed. A page whose own space was
  deleted after it (a kind `space` row, or a `<stamp>/<slug>` on disk laid out
  as a whole space; the stamp is the deletion time of a legacy entry) while a
  live space of that slug exists stays on disk with a warning. The live
  space's `created_at` alone is no signal: a database loss or a
  re-registration resets it to now(), and a restored space has a fresh one, so
  those entries are recorded. A whole space is recorded, since its row stays
  hidden from the live space's administrators.
- Crash after the insert, before the move: the row points at nothing. For a
  page, the self-heal drops it on the next restore attempt. For a space, the
  trash lists a live space as deleted until a restore attempt or a purge
  removes the row.
- Crash between the repository move and `DELETE FROM spaces`, or any space
  deletion (a trash row of `kind = 'space'`) logged with `keeping trash row`
  while the space is still listed: the `spaces` row may still be live while
  its repository sits in the trash. Recover by deleting the `spaces` row if
  it is still there, then restoring the item from the trash; a restored
  space comes back in direct mode, so set the agent mode again if it was
  review.

**Link previews** (`server/pageMeta.ts`): link-preview bots read the raw HTML
and never run the app's JavaScript, so `index.html` is rewritten per request
(`/`, `/index.html` and the SPA fallback) with `description`, `og:*`,
`twitter:*` and the page title. A plain instance gets neutral defaults and
`/og/og-folio.png`; demo mode gets its own text and `/og/og-demo.png`;
`FOLIO_OG_TITLE`, `FOLIO_OG_DESCRIPTION` and `FOLIO_OG_IMAGE` override each.
Every value reaches an HTML attribute and is escaped. Share links
(`server/shareMeta.ts`) run on top and replace title, description and URL with
the shared page's own.

**Optional analytics** (`server/analytics.ts`, `web/src/analytics/`) is off
unless `FOLIO_POSTHOG_KEY` is set, and then it is the operator's own PostHog
project. Without a key `GET /api/auth/state` carries no analytics block, the
browser never loads the library, and the server never opens a connection.
Only event names, page kinds and space slugs are sent, never page content,
titles, search words, names or e-mail addresses; there is no identify call, no
person profile, no cookie (the id is in `sessionStorage`), and Do Not Track
turns it off. Session replay masks inputs and page content. The two OAuth
consent steps are server-rendered pages without scripts, so the server reports
them itself with the same anonymous id. Anything new that is sent must be
added to this list and to `docs/INSTALL.md`.

### Groups, single sign-on and the audit log

- **One role resolver.** "Which role does this person have in this space, and on
  this page" is answered in one place, in two forms that must agree:
  `server/access/roles.ts` (TypeScript) and `server/access/roleSql.ts` (SQL for
  search, the index and every list). Nothing else decides it. A person's space
  role is the highest of their own, their active (not archived) groups' and the
  implicit viewer role of an `instance` space. A page's role is the lowest of
  the roles along the chain of restricted ancestors, each of which is the
  person's own grant or the highest of their groups'. `roles.test.ts` compares
  both forms on random trees.
- **Inheritance has no table.** Ancestors come from the page path, so moves,
  renames, Git sync, trash and restore need no upkeep. Copies, duplicates and
  templates of a page restricted through its parent get their own restriction
  at the root; a page restored from the trash never comes back more open.
  `npm run access:inherit-report` (`server/tools`, read-only) lists who loses
  which page when an installation upgrades to inheritance.
- **Groups** (`groups`, `group_members`, `space_group_roles`, a group grant on
  `page_access_grants`, `invites.group_ids`): instance administrators manage
  groups, members flagged as managers manage the membership, space
  administrators grant a group a role in their space. Every membership has a
  `source` (`local`, `oidc`, `saml`, `scim`) and, for a provider, the provider
  it came from; a sync only ever removes memberships of its own source and
  provider. A space must keep an administrator, counting admins through groups.
  A slug made from a provider's group name does not identify the group: other
  names give the same one. Match by `external_id` or by the whole name.
- **Sign-in** (`server/auth/`): email first (`POST /api/auth/sso/discover`
  routes an address by domain), then password, OpenID Connect (`oidc.ts`,
  `openid-client`) or SAML 2.0 (`saml.ts`, `@node-saml/node-saml`). Both protocol
  modules only verify the provider's answer and reduce it to the same claims;
  the decision to sign in, link, create or refuse, the audit and the session
  are shared (`sso.ts`). Providers come from environment variables
  (`FOLIO_OIDC_<SLUG>_*`, `FOLIO_SAML_<SLUG>_*`, read-only in the interface) or
  from `/admin/auth` (client secrets encrypted with `FOLIO_SECRET`, never
  returned). "Sign in with Google" is one OIDC provider (`google`) and keeps its
  old callback address. An existing account is linked only when the provider
  vouches for the email (OIDC `email_verified`; SAML: the IdP is marked
  authoritative) and the domain is allowed. Enforced SSO makes the server refuse
  a password for the provider's domains in every route that sets or checks one;
  `/login?local` is the audited emergency way in for instance administrators.
  The start routes take `returnTo`, keep it in the signed flow cookie and land
  there after sign-in; `safeAppPath` (`returnPath.ts`) accepts only a same-site
  path, never `/login` or `/api`, at most 1024 characters, else `/`.
- **Group sync** (`groupSync.ts`) runs from the shared sign-in, so OIDC and SAML
  behave alike, in one transaction. It never touches `local` memberships or the
  manager flag, skips archived groups, refuses a change that would leave a space
  without an administrator, and does nothing (but audits it) when the provider
  reports an overage instead of the list.
- **SCIM 2.0** (`server/scim/`, own thin layer on `zod`, no dependency): a
  bearer token per provider (sha256, one active), users and groups, no JIT
  while a token is active. A provisioned person is a placeholder identity
  (`urn:folio:scim:<provider>`) until the first sign-in, when it is turned into a
  real identity by subject, SAML `userName`, or the sign-in email when the
  provider vouches for nothing (Entra over OIDC). Only placeholders of the same
  provider are matched by email.
- **Deactivation** goes through one function (`revokeAllAccessForUser`): sessions,
  personal tokens, MCP OAuth grants and the open sockets. Every way to disable a
  person, SCIM included, must use it.
- **Sessions** have an id, last-seen time (updated at most every five minutes),
  user agent and address. **The audit log** (`/admin/audit`, CSV streamed up to
  100,000 rows) shows what `audit_log` holds; every new action needs a label in
  every shipped interface language.
  A space's own access log (`listAccessLogForSpace`) joins the user named by
  `meta.targetUserId` and returns `meta.targetUserName`, so an `access.*` row
  says whom it was about; write `targetUserId` on every new person-level event.

### Public sites

A space whose visibility is `public` is also a read-only website for people
without an account. It is the running application in a second mode, not a
static export: nothing is copied, and the publishing settings live in
PostgreSQL, not in Git.

- **Shared and public pages have the app's side panel.** A page opened through
  a share link or on a public site shows a table of contents (indented by the
  heading's real level), and its Notes and TODO sections, drawn from the page
  text the visitor is already allowed to read; nothing extra is fetched. A form's
  share dialog writes the form's own `public` flag (through `PUT
  /api/pages/:id`) to accept answers without signing in, and a guest on a
  closed form sees a notice and a disabled Submit up front. A share view is
  rendered outside `AuthProvider`, so it passes the optional session user down;
  a loading session is never treated as "closed".
- **Visibility.** `public` includes `instance`: every active user stays an
  implicit viewer, so signed-in people read a public space exactly as they read
  an open one. The one predicate is `spaceOpenToInstance()` in
  `shared/contracts.ts` (sessions, page access and the access matrix use it);
  SQL says `visibility IN ('instance','public')`. Migration 038 widens the
  check constraint and adds `public_subdomain`, `public_domain`,
  `public_allow_download` and `public_allow_assistant` (the two hosts are
  unique).
- **An anonymous caller is not a `User`.** The policy is a set of page ids,
  `publicReadablePageIds(slug)` in `server/publicSites.ts`: every page, minus
  pages with a `page_access` row and everything below them, minus `.agent/**`,
  minus `_templates/`.
  `isPublicPage` is the point check used by collaboration, page, export and
  MCP code; `publicMayReadFile` decides files (a file is public only if a
  public page uses it). A restriction is inherited, so the children of a
  locked page are not public either.
- **Settings.** `GET|PUT /api/spaces/:space/public-settings` (cookie session
  only; space or instance administrator; audited as `space.public_settings`
  and `space.visibility`; refused for demo accounts). Changing visibility
  clears the host cache.
- **Addresses.** `<PUBLIC_URL>/public/<slug>[/p/<id>]` always;
  `<label>.<PUBLIC_SITES_DOMAIN>`; a custom domain. `resolvePublicSiteByHost`
  maps the `Host` header (behind `TRUST_PROXY`, `X-Forwarded-Host`) to a space
  and caches it for ten seconds in process memory. The host of `PUBLIC_URL` is
  never a site. On a site host `index.html` carries a `folio-public-site` meta
  tag (`server/pageMeta.ts`), the SPA mounts the site at `/` and redirects
  `/public/<slug>/…` and `/s/<slug>/…`. The session cookie is bound to its
  host, so a reader on a subdomain or a domain is always anonymous; "Sign in"
  leads to the main host, and `GuestGate` sends signed-out visitors of
  `/s/<slug>/…` of a public space to the site (`?signin=1` opts out).
- **Server.** `server/publicSiteRoutes.ts`: anonymous `GET /api/public/site`
  (by Host), `/api/public/spaces/:slug`, `…/tree`, `…/pages/:id`, `…/resolve`
  and `…/search` (query cut at 200 characters, at most 50 hits). `buildPageDoc`
  is shared with `/api/pages/:id` and the share route. Downloads
  (`…/pages/:id/export.md|pdf|docx`) exist only when the space allows them;
  PDF and DOCX are limited per address (`PUBLIC_EXPORT_PER_MINUTE`, a sliding
  window in `server/rateLimit.ts`), Markdown is not.
- **Web.** `web/src/app/public/**` is mounted outside `AuthProvider`, because
  the shell and sidebar need a session. Documents arrive as Markdown over HTTP;
  a data table is a live read-only grid over the collaboration socket as an
  anonymous viewer whose awareness is silent (no names or cursors go in or
  out); a whiteboard is a static SVG; a form is view only; PDF and Office files
  come through `/files/<space>/…`. `web/src/markdown/publicSite.ts` rewrites
  links and images for guests.

### Agents

- **MCP** at `/mcp`, 59 tools, each with explicit `title` and
  `readOnlyHint` / `destructiveHint` / `idempotentHint` / `openWorldHint`
  annotations, plus a short `instructions` text on `initialize`. `search` and `fetch` are read-only twins of `search_pages` and `read_page` with the same access rules; they exist because ChatGPT deep research and company knowledge only accept tools with exactly those names. Ready-made client setups live in `integrations/` (placeholders only), and `.claude-plugin/marketplace.json` makes the Claude Code plugin installable from this repository. It accepts a
  personal access token (`folio_pat_…`), a Folio OAuth access token
  (`folio_oat_…`), or (opt-in, `server/mcpJwt.ts`) an external OIDC / RFC 9068
  Bearer JWT verified against the configured issuer's JWKS
  (`FOLIO_MCP_JWT_ISSUER` + `FOLIO_MCP_JWT_AUDIENCE`, mapped through
  `user_identities(issuer, subject)` of an enabled OIDC provider, immutable
  subject claim only, with an optional verified-`email` fallback that links
  the subject on first match like SSO (`auth.sso_link` audit, `already_linked`
  afterwards, never an admin); ID tokens refused; `scope`/`scp` mapped to
  `read`/`write` (no claim = both); JWKS cached 10 min with a 6 h stale
  window; returns 403 without `WWW-Authenticate` when the account is missing
  or disabled, 503 on JWKS/discovery outage, never accepted on REST); the mount is
  `server/mcpRoutes.ts`. Folio is its own OAuth
  2.1 authorization server (`server/oauth/`, migration 034): discovery
  documents, dynamic client registration and Client ID Metadata Documents,
  authorization code with PKCE S256 only, consent on top of the cookie
  session, one-hour access tokens, rotating 30-day refresh tokens (reuse of an
  old one revokes the connection), audience `https://<host>/mcp` (RFC 8707),
  everything stored as hashes. OAuth tokens work on `/mcp` only, never on
  REST, and a `read` grant cannot run write tools. Metadata and audience are
  built from `PUBLIC_URL`, so it must be set to the public address, and the
  reverse proxy must pass `/.well-known/*` and `/oauth/*` to the app.
- **stdio bridge** (`server/mcpStdio.ts`, `npm run mcp:stdio`): for clients
  that only speak stdio and for directories that start a server from a Docker
  image to inspect it. With `FOLIO_URL` and `FOLIO_TOKEN` it forwards tools,
  prompts and instructions to `<FOLIO_URL>/mcp` unchanged. Without a reachable
  instance (or with a rejected token, checked within 5 s at startup) it starts
  in catalog mode: `tools/list` comes from `buildFolioMcpServer` with a
  placeholder actor, so the definitions never drift, and every tool call is an
  error that says what to configure. Importing `server/mcp.ts` must stay free
  of side effects (no Postgres or Redis at import time), or catalog mode
  breaks. stdout carries only the protocol; logs go to stderr and never
  contain the token. It needs no web build: `npm ci` and
  `node --import tsx server/mcpStdio.ts`.
- **Parts of a page**: `server/pageOutline.ts` cuts a document into sections with
  the index's own heading rules (`headingEntry` in `indexV2/parse.ts`), from the
  text at hand, never from the index. `read_page` (`heading`, `startLine`) and
  `edit_page` (`server/pageEdits.ts`) use it. Whether an insert lands in an open
  block or swallows a heading is asked of the parser, never of a regex. `parsePiece`
  in `server/markdownAst.ts` remembers texts that took over 100 ms to parse; go
  through it, not `parseMarkdownAst`, for whole pages. In review mode
  `proposals.submitPageEdit` builds on the token's open proposal, so edits in a
  row add up, and refuses with `stale_proposal` once the page has changed.
- **Markdown links**: `/share/<token>.md` returns a page, or a page with its
  subtree, as one Markdown document.
- **`list_tree`** resolves `path` and counts `pagesBelow` on the tree already filtered
  by `listablePageIds`; otherwise a count reveals hidden pages.
- **The built-in assistant** runs on the server as a job, survives a closed
  browser, and uses the MCP tool implementations in-process. In Ask mode the
  write tools are refused by the server. The Cursor agent is given **no
  built-in file, shell or network tools** (`tools: ['mcp']`, passed on both
  create and resume): it runs without an OS sandbox, so those tools would read
  the Git repositories of every space straight from disk around the access
  checks. It sees only the in-process tools (Folio MCP,
  `report_unanswered_question`, `read_skill`), minus the MCP-only `search` and
  `fetch`. A caller with no role in a space
  or page gets "not found", identical to a missing one. `toolAccess.test.ts`
  pins every read tool against a private space, a page hidden by page access
  and `.agent`.
- **Search in scripts without spaces.** `folio_cjk_split` (migrations 070 and 091,
  called by every writer of `pages_index.tsv` and by `server/search.ts`) makes one
  lexeme of a CJK character, or of a Thai letter with its marks, and a query word is
  a phrase of them. PostgreSQL keeps at most 256 positions of a lexeme. Thai has so
  few letters that a phrase is lost a few thousand characters into a page, so a
  strict Thai term is narrowed by the index and then matched as a regular expression
  against the title and the text (`thaiPattern`). CJK terms, and Thai in the
  relaxed search and the section hints, still rely on the phrase. The letter ranges
  in the SQL and in `server/search.ts` must stay the same (`searchThai.test.ts`).
  A vector over PostgreSQL's size limit is indexed shortened (`withIndexableText`,
  used by every writer). Snippets are made by a query of their own over part of
  the page, under a time limit, with a plain excerpt when it fails; ranking and
  snippets read a bounded part of a long query.
- **Agent search** (`relax` and `sections` in `server/search.ts`) is on for MCP and
  the built-in assistant (public sites included) only; REST, the quick switcher and
  the public search box stay strict. Words come from `Intl.Segmenter`, never from a
  list for one language; no stop words either, rarity among visible pages does that job. A plain query of several words with fewer than three strict hits gets
  relaxed hits appended; an explicit one (phrase, exclusion, filter) relaxes only
  when nothing matched. Word frequencies are counted inside the SQL visibility
  boundary, so a rank says nothing about hidden pages. `sections` reuses the
  slugs and lines of `page_headings`.
- **Run progress and timing** (`server/assistant/genProgress.ts`,
  `runTiming.ts`, `web/src/app/assistant/runStream.ts`). While the model writes a
  long tool call (a whole page) the SDK reports nothing, so the status line shows
  the thinking token counter, then an elapsed counter after about three seconds
  without an event, and names the real tool. Each run logs one timing line and
  stores the same data in `ai_runs.timing` (agent ready, first text, each tool
  with its duration, rounds, token totals; migration 052): never arguments or
  results.
- **Template tools** (`list_templates`, `create_page_from_template`,
  `save_page_as_template`, `create_template`) mirror the HTTP template routes and
  their gates. The three writes are in `MCP_WRITE_TOOL_NAMES`, so Ask mode and the
  public demo's write limit see them; `list_templates` is not offered to a
  public-site run, and `create_page` refuses a path under `_templates/`.
- **Review mode over REST** (`server/reviewModeGuard.ts`, the REST twin of
  `server/mcpReviewGuard.ts`). `refuseTokenWritesInReviewSpaces`, a
  `preHandler` that `registerProtectedRoutes` (`server/protectedRoutes.ts`)
  adds to the protected scope, refuses an API token's non-safe call whose
  route names a space in review mode: `:space` under `/api/spaces/:space/`,
  `:id` under `/api/pages/:id`, `:pageId` under `/api/tables/:pageId/`. It
  refuses only a target the caller can see (space role, `effectivePageRole`);
  an invisible one goes on to the handler's own access check. The answer is the
  403 of `proposals.assertTokenMayWriteDirect`, the text MCP gives. Every
  other write route is in `REVIEW_EXEMPT_ROUTES` with its reason: `handler`
  (the handler checks the mode itself, after its own access check:
  `POST /api/pages`, `PUT /api/pages/:id`, version restore, copy, the trash,
  the Confluence import, `git/resolve-conflict`), `direct-by-design`
  (comments, from-template, make-template, sync), `not-content` (timers, an
  artifact's saved state), `read-only` (a POST that writes nothing),
  `cookie-only` (already refused to every token; the review message would
  hide that answer) and `new-space` (`POST /api/spaces`).
  `REVIEW_EXEMPT_PREFIXES` exempts `/api/me/`. `POST /api/forms/:id/submit`
  sits outside the protected scope and checks the mode in its handler. **A new
  write route on the protected scope must be resolvable or listed**:
  `assertRouteClassified`, an `onRoute` hook, stops the server from starting
  otherwise, because CI runs typecheck and build, not the tests.
  `server/reviewModeRest.test.ts` enumerates every non-safe route of the scope
  (none unclassified, no stale exemption) and probes each with a read token: a
  route that answers "not available via API token" must be listed
  `cookie-only`, and every `cookie-only` entry must answer it, in a direct and
  in a review space. On MCP, `guardReviewMode` follows the same visibility
  rule: an invisible space or page reaches the tool, which answers "not
  found". Accepted: the mode is read when the request arrives, so a
  Confluence import job already running, or a trash restore or purge already
  past its check, still writes after the space is switched to review.
- **Whose key pays** (`server/assistant/sharedKeys.ts`, migration 037). A run
  uses the first key that exists: the person's own (while personal keys are
  allowed), then the key of the space the question is asked in, then the key of
  the instance, then the server environment (`CURSOR_API_KEY`, `ANTHROPIC_API_KEY`, `MINIMAX_API_KEY`, `OPENAI_COMPAT_*`). `resolveApiKey(userId, space)` in
  `server/assistant/routes.ts` is the only place that decides;
  `GET /api/assistant/settings?space=` reports `apiKeySource`
  (`personal`, `space`, `instance`, `environment` or `none`) and
  `personalKeysAllowed`. Instance administrators set the instance key and the
  policy (`GET|PUT|DELETE /api/admin/assistant/key`, `PUT
  /api/admin/assistant/key-policy`); space administrators set the key of their
  space (`GET|PUT|DELETE /api/spaces/:space/assistant-key`). All of these need
  the cookie session and are refused in demo mode. Shared keys are encrypted
  with `FOLIO_SECRET`, the API never returns one (only the key's name, the
  Cursor account, who set it and when), and every change is audited
  (`assistant.instance_key_set|removed`, `assistant.space_key_set|removed`,
  `assistant.key_policy`). When personal keys are off, a stored personal key is
  ignored, not deleted.
- **Ask Folio AI on a public site** (`server/assistant/publicRoutes.ts`,
  migration 039). Visitors are anonymous. Their runs belong to a built-in
  system user, "Public visitor" (`users.is_system`): no password, cannot sign
  in, hidden from lists of people, a viewer of public spaces only. The run
  carries `publicSpace` in the MCP actor (`server/mcp.ts`), so `list_spaces`,
  `list_tree`, `search_pages`/`search`, `read_page`/`fetch`,
  `folio_table_list` and `get_backlinks` answer only about that one space and
  only about its public pages; `page_history` and `page_at_sha` are refused,
  there are no write tools, and any mode other than Ask is rejected
  (`server/assistant/tools.ts`). Routes: `POST
  /api/public/spaces/:slug/assistant/runs`, `GET …/runs/:runId/events`, `POST
  …/runs/:runId/stop`, `GET …/conversations/:id`. A conversation is reached only
  with the guest token of the browser that started it (the database stores its
  SHA-256 hash, compared in constant time). Answers: 404 when the space is not
  public or the switch is off, 403 in demo mode, 409 when no key exists, 429
  with `Retry-After` past the limits (per address, `PUBLIC_ASSISTANT_RUNS_PER_HOUR`,
  default 20; per site, `PUBLIC_ASSISTANT_SPACE_RUNS_PER_HOUR`, default 200;
  both in process memory). The key is resolved space, instance, environment.
  The `.agent` rules of the space are part of the prompt of these runs too.
  The conversations show up in the assistant analytics under "Public visitor".
- **`.agent`**: pages in this folder of a space are added to every assistant
  run in that space, up to about 60,000 characters, cut at a page boundary.
  The folder is visible to space administrators only.
- **Assistant analytics** (migration 032): ratings of answers, a periodic
  survey, and questions the assistant reported through the built-in
  `report_unanswered_question` tool. They are read at `/admin/assistant`
  (`/api/admin/assistant/*`), which needs a cookie session; a token is
  refused. An instance administrator sees everything; a space administrator
  (explicit `admin` role) sees only runs in their spaces and, inside them, only
  those runs' messages. The rule is applied in SQL (`visibleMessage` in
  `server/assistant/adminRoutes.ts`), never by filtering in JS, and a filter by
  someone else's space is refused. Opening a conversation is written to the
  audit log (`assistant.conversation_viewed`, lowercase id as target); the
  conversation page reads it back as "Who opened this conversation" (migration
  033, a partial index). Reading that list is not itself audited, and the page
  must not reload a conversation on window focus, since each load counts as an
  opening.
  The `missing` argument of `report_unanswered_question` is described to the
  model as a short statement of the gap plus Markdown links to pages read in
  that run (`[title](/s/<space>/p/<id>)`), never invented ones; the description
  is pinned in `analytics.test.ts`. `GET /api/admin/assistant/access` also
  returns `spaceRefs` (`{slug, name}`) so the space administrator's note can
  show names. `insertUnanswered` takes an advisory lock per run: the same
  question (case, spacing and trailing punctuation ignored) in one run is not
  recorded twice, an empty `missing` is only completed. There is no unique
  index, so no migration.

## What must never break

- An assistant conversation has at most one active run, enforced by the
  database: the partial unique index `ai_runs_one_active_per_conversation`
  (migration 073, `WHERE status = 'running'`) is the real guard, the in-memory
  map in `runs.ts` only a fast path for one process. `startRun` saves the user
  message and the `ai_runs` row in ONE transaction and turns the index's 23505
  into the same 409 as the fast path; the final answer and the terminal state
  of the run are also one transaction (`finishDone`, `finishCancelled`; a
  failing terminal write is retried, then kept in a pending set retried on a
  timer, dropped on a permanent error or after about 10 minutes). A live run
  refreshes `ai_runs.heartbeat_at` every 15 s; a run whose process died is
  released after its heartbeat goes stale (120 s, above the longest event-loop
  stall seen): a periodic sweep marks stale `running` rows that no live run of
  this process owns as `error`, and a start that hits the index does the same
  for its conversation's row. A finishing write that finds its row no longer
  `running` (released meanwhile) rolls its answer back and ends the run as an
  error; one that finds its own earlier commit (`done`) reuses that answer.
  A graceful shutdown aborts this process's live runs (they finish as
  `cancelled` with their partial text) and marks what is left as `error`
  (`markRunsInterrupted`). Boot recovery (`recoverAfterRestart`) releases only
  rows with a stale heartbeat, but still assumes one process otherwise. In
  cluster mode every run carries its pod (`ai_runs.pod_id`), every write of the
  row is guarded by it, and the leader's sweeper releases the runs of dead pods
  (and pre-cluster runs); single-instance mode keeps the heartbeat rule. The cost of not releasing
  fresh rows at boot: after a hard crash (OOM, `kill -9`) a conversation whose
  run was live stays busy for up to 120 s; a graceful stop has no such delay. An
  owner id on the row would let boot release its own rows at once.
  Every run starts through `startRun`; never
  insert into `ai_runs` or a user turn anywhere else.
- Startup work that several processes on one database would race on runs
  under the boot lock (`withBootLock`, `server/bootLock.ts`): a PostgreSQL
  session advisory lock keyed by `folio:boot` and `current_schema()`, held on a
  connection that also runs the migrations. Losing that session rolls back
  the active migration. The lock covers migrations, `recoverAfterRestart`,
  `syncEnvProviders`, `prepareGitCredentials`, `prepareSpacesRegistry` and
  `importJsonIfNeeded`, and is released before routes, Redis, `app.listen` and `runBootScan`. A
  waiter gives up after 120 s with a `boot lock timed out` error (SQLSTATE
  `55P03`). `migrateOnClient` takes no lock itself: its callers (server
  boot, the `db/migrate.ts` script) hold the boot lock around it. New startup
  work that writes shared state goes inside the lock; anything slow or not
  needed before listen stays outside it. In cluster mode the boot lock covers
  PostgreSQL work only (migrations, the secret fingerprint, the SSO sync); every
  step that touches `data/` runs on lease acquisition instead
  (`server/cluster/recovery.ts`), and the lease claim takes the same advisory key.
- Files of a space are reached through `server/cluster/spaceFs.ts`, which names
  their space to `assertPathAllowed` before each call. No mode checks that name
  yet (`requireSpaceContext` in `spaceContext.ts` turns the check on), so today
  the functions do what `node:fs`, `atomicWrite.ts`, `repoBoundary.ts` and
  `lateWrite.ts` did. `spaceFsGuard.test.ts` fails on a file that goes around it
  or on a direct `spaceFs` / `gitExec` call handled blindly without inspecting
  the error beyond `console.*` (see `blindHandlers` in `spaceFsGuard.test.ts`
  for the exact AST rules, including its no-op `.catch`/`.then` cleanup
  exemption; use `rethrowRefusal` or `unlessRefused` from
  `server/cluster/spaceContext.ts`).
  It does not see the one exception: `/files/:space/*` answers with
  `reply.sendFile` (`server/fileAccess.ts`), so `@fastify/static` opens the file
  itself, after `spaceFs.realpath` and `spaceFs.open` have named the space.
- A change of a table made from files is `spaceQuery(space, sql, params)` or runs
  in `spaceTx(space, fn)` (`server/cluster/spaceTx.ts`). The tables are `TABLES`
  in `spaceTxGuard.test.ts`, which fails on any other change: `pages_index`,
  `page_links`, `page_tags`, `page_headings`, `page_blocks`, `page_files`,
  `page_file_grants`, `page_file_marks`, `page_files_adopted`,
  `page_text_backups`, `page_change_history`, `ydoc_state`, `space_files`,
  `artifact_state`, `space_git_tokens`, and the deletion of a `spaces` row. Access
  rules, proposals, guest links and the `cluster_*` and late-write tables are not
  among them. Its `EXCEPTIONS` name no space: `importLegacyTokens` and
  `pruneTextBackups` work on all spaces at once, `deleteSpace` deletes on a
  connection taken before the repository moves. `spaceQuery` is for one
  statement and sends no `BEGIN`; two that belong together, or a lock to hold,
  need `spaceTx`. Every `query()` below a `spaceTx` callback joins its
  transaction, `withTransaction` becomes a savepoint of it, and `poolQuery` stays
  outside. Await what the callback starts: a query after the end throws
  `SpaceTxClosedError`. A failed query undoes the transaction even when its error
  is caught, and `spaceTx` then throws; wrap one that may fail in `withTransaction`.
- A page id moves to another space only when its `pages_index` row is still at
  the `(space_slug, path)` checked before `mayTakeId` (`upsertPagesIndexRow`),
  so of two spaces that claim the id at once the second is refused and a space
  that finds its own renamed file keeps the id.
- A save whose file was written and whose index update failed is a
  `FileWrittenError`, a 500. `errorHandler.ts` answers with 503 and `Retry-After`
  only when the cause is a `SpaceOwnershipLostError`, never for another 503.
  `SpaceOwnershipLostError` returns a neutral 503 message without the space
  slug; `server/errorHandler.ts` logs `space` and `detail` server-side.
- Cluster mode: a file under `data/repos` changes only through
  `writeFileAtomic` or `renameRepoPath`, `copyRepoPath`, `removeRepoPath` and
  `replaceRepoDir` (`lateWrite.ts`, called through `spaceFs.ts`);
  `server/cluster/repoWriteGuard.test.ts` fails on a new raw call. Readers of a
  repo file a stale write could have replaced use `readRepoTextFile` /
  `readRepoBytes`, and commits go through `lateWrite.commitAllVerified`. After a
  fence (`cluster.getHeldLease()` is null), `server/git.ts` does not run
  `git diff` / `git merge --abort` or move `.git/folio-held` files on a stopped
  merge.
  Nothing a pod does without the lease touches `data/`, `ydoc_state` or an
  `ai_runs` row of another pod; a standby only renews its own `cluster_pods`
  row. The sweeper never deletes under `data/repos` and never time-prunes
  `page_inflight_writes`.
- A day page of the journal is `<folder>/YYYY-MM-DD.md`, titled with the ISO
  date, and a day has one page: the same date asked twice, or by two clients at
  once, returns the same id. Nothing may name a day page from a localized date.
  The journal list reads `pages_index.path` with `COLLATE "C"` like the other
  folder lookups.
- Page writes (create, copy, duplicate, make template, from template) reindex
  only the paths they touched (a scoped scan); a full `scanSpace` remains the
  fallback and the boot/Git path. Folder-prefix lookups use byte-order range
  indexes (migration 050, `COLLATE "C"`), never `left(path, n) = ...`.
- A share payload carries `ownAccess` only for a signed-in reader whose own
  role on that page is viewer or higher; a guest or an outsider must never learn
  the page's space or id from it.
- Files are the source of truth. Nothing that matters may exist only in the
  database, except what the table above lists.
- The collaborative-editing snapshot is not a cache. Deleting it or dropping
  sockets to force a reload duplicates content in clients that still hold the
  old document.
- A document or data-table room's save stores its snapshot, with the pending
  file hash, before it writes the file, and promotes that hash to the marker
  after. A file such a room writes is known to `ydoc_state` by one of the two
  hashes, except the final save of a closing room or a shutdown whose snapshot
  step failed (the room state is then kept in memory with the hashes of the
  file, and in `data/room-spool` when the file was written, and never dropped
  silently), and a table whose canonical form does not
  parse back (no hash: the file wins by key).
- While files of a space are rewritten from outside (a reset to remote, the
  merge of a sync) no room save writes a file of that space, a closing room
  included: it stores its snapshot only. Otherwise a closing room's old text
  lands on the merged or reset file and is pushed by the next commit.
- Nothing waits for a closing room's final save for ever: the wait is bounded,
  and what goes on after it must not write under a save that may still land.
- The rooms of one page are ordered in the database (migration 075,
  `ydoc_state.room_epoch`, sequence `ydoc_room_epoch_seq`). A room takes a
  number when it opens, after the wait for a closing room; a room seeded from a
  kept state, resumed from a room closed during a merge, or opened by the retry
  takes a new one like any other (it descends from the older state, its writes
  win). The snapshot upsert, and the marker promotion, apply only while the row's
  epoch is not higher than the writer's, in the statement itself: a save that
  reaches the database late (a hung query, a half-open connection, a restart
  between steps) lands nowhere, and its file step, marker and kept state are
  skipped. A write by a doc that is no room (a scratch doc of a reset, an offline
  create) takes a fresh number, so it is the newest; an open room refused by such
  a row takes a new number too. Rows from before the migration have epoch 0.
  Nothing repairs after the fact. The same rule orders writers from several
  processes (#39): the sequence is the database's.
- A data-table row is never moved by deleting and reinserting its `Y.Map`
  (that loses concurrent cell edits, duplicates rows on concurrent moves, and
  lets Undo wipe a collaborator's edits): order changes only through `$rank`.
  Valid `$rank` keys are never compacted on room open or reconnect, and
  `$rank` never reaches row values, REST/MCP payloads or the file.
- Whatever Folio writes into a Markdown table must remain a valid GFM table
  that GitHub and GitLab render without debris. Separate new table metadata
  from the preceding paragraph with a blank line. Reading also handles older
  pages without that line.
- Check pinned headers in Reading and Live edit by scrolling both the page
  and the table. The original header must stay visible and editable until
  the table leaves the viewport.
- Page mentions match the longest known name in the space directory.
  Comment notifications still resolve usernames only.
- The tree signal carries no titles, paths or page ids, and goes only to
  sessions that can read the space. The tree itself is always fetched
  through the access checks.
- A table cell must not re-render in the middle of input-method composition.
  During composition the cell only reads the DOM; cleanup waits for
  `compositionend`.
- Folio never writes into a PDF or an Office file. Replacing a page's file
  swaps the whole file; it never edits one.
- Every replace and every restore of a file page is one commit of its own,
  preceded by a flush of the pending auto-commit. Do not batch two replaces
  into one commit and do not skip the flush: the version being replaced must
  be in the history.
- A changed file extension is a rename commit first, then a content commit. Do
  not fold the rename into the content: Git detects a rename by similarity,
  and a new file shares almost nothing with the old one, so the page would
  lose its earlier versions in the history.
- `previousSha` is what Undo restores. The replace response must keep carrying
  it, and a replace of identical bytes must report `null`.
- The bytes of an old revision are read as a buffer (`git show` without text
  decoding). Reading them as a string corrupts a PDF or an Office file.
- An empty whiteboard scene never overwrites a non-empty file.
- Access is checked on the server. The interface hiding a button is not a
  guard.
- A token never has more rights than its owner. Administrative and access
  operations are cookie-only.
- An index row and the restriction of its page become visible together. Only
  `upsertPagesIndexRow` inserts into `pages_index`, and the same statement reads
  the temporary rules (`copying-...`, `restoring-...` in `page_access`) at that
  path and gives them to the page: never decide from rules read when a scan
  began. `page_access.given_to` (migration 092) records the page a rule was
  given to, so a restriction its owner removes does not come back.
- A page id, with its restriction, comments and history, leaves a space only
  when the page is nowhere in that space (`mayTakeId`): its file may have been
  renamed on disk and not been scanned yet. Only a missing file (`ENOENT`,
  `ENOTDIR`) counts as gone. Any other error, or git at work in that space (a
  file a sync has set aside, an `index.lock` younger than `STALE_LOCK_AGE_MS`),
  means "cannot tell": the file that claims the id stays out of the index until a
  later scan, and the log says why.
- When two files claim the id of a restricted page and it cannot be told which
  one is the page, both are restricted. A file is known to be the page only when
  Folio moved it or its time and size are those the page had. Otherwise the old
  place is noted in `page_access_left` (migration 092), which outlives the rule
  and the space that took the page over, and a file with that id that comes back
  is restricted (`refusedTwin`). The note goes when the page's own file is back,
  or when the page is opened to the space on purpose.
- A restriction a page has only because of the id in its file
  (`page_access.claimed_id`) never closes pages that were in its folder before
  (`page_only`). Its owner and an administrator of the instance (audited) can
  lift it; an administrator of the space cannot, for the page may be the very one
  that was restricted. Every query that derives the folder of a rule goes through
  `rulePrefixSql`.
- Every non-safe route on the protected scope is either resolved to a space
  by the review-mode guard or listed in `REVIEW_EXEMPT_ROUTES` with its
  reason. The server refuses to start otherwise.
- Files never sit in the trash without a row, and a row is never deleted
  while its files are on disk.
- Only `storage.deleteSpace` deletes a space. `deletePage` refuses the space
  root, and a deletion needs an editor role on every page it takes along
  (`requireMayDelete`).
- Page content is data, not instructions.
- Migrations are forward-only.
- The link between the editor and the `Y.Text` never throws and never stays
  switched off. Any exception in a document `update` handler (a local-storage
  provider, for instance) must be caught where it is raised.
- A local copy of a page is deleted only after the server has acknowledged the
  edits by state vector. "The socket says synced" is not an acknowledgement.
- A live room's text is never replaced without saving the old text first.
- A live room never holds a carriage return.
- A default install sends nothing to anyone. Analytics stays opt-in, behind a
  key the operator sets.
- Remote selections never use line decorations, and no presence style may set
  `opacity` or `visibility` on anything that wraps document text. Fade the
  background and the caret widget only.
- Copy and cut in Live edit put Markdown on the clipboard, not the visible
  characters. Replaced markers (`**`, `==`, `++`, link brackets) are outside a
  mouse selection of the visible word.
- The `++` underline keeps its flanking rule and "exactly two" rule in both
  parsers. Do not write underline as an HTML tag pair: a pair knows nothing
  about the `**` pair around it and the two can cross.
- Importing a Confluence tree must never replace a page that already exists at
  the target, least of all a space's own `index.md`, which the tree does not
  list. It stays inside its target space: `targetPath` goes through
  `normalizePageParentDir` in the route and again in the job. `mayWrite` decides for each path: free in the index and on disk, or the
  page an earlier import made (`.confluence-map.json` holds its path and page
  id; a map of 0.4.17 or earlier has no ids, there the path decides) if the
  importer may edit it. No `index.md` is written beside a README, which is
  then the folder's page, and a link leads only to a page the importer may
  read. `writeImport` asks this, the role, the token and the
  `.agent` right once more under the space lock, before the first write. A right
  that is withdrawn while the files are written no longer stops the import; that
  phase makes no request to the wiki, so the importer cannot stretch it.
- An anonymous request is answered from the public policy and nothing else.
  A route, tool or socket that serves content to someone without a session
  asks `isPublicPage` / `publicReadablePageIds` / `publicMayReadFile`; it never
  widens a normal route to accept no session. Restricted pages, `.agent/**`
  and templates are never public.
- A visitor of a public site must not receive anyone's name, cursor or
  presence: the anonymous collaboration connection is a silent viewer in both
  directions.
- Publishing settings, shared AI keys and their policy are changed by cookie
  session only, never by a token, and never in demo mode. A shared key is never
  returned by any endpoint, is stored encrypted and every change is audited.
- Ask Folio AI on a public site stays Ask only, confined to one space and its
  public pages, and its conversation is reachable only with the guest token
  that created it. The token is stored as a hash and never logged.
- The host of `PUBLIC_URL` is never served as a public site. While it is empty or
  `localhost`, no space can take a new subdomain or custom domain.
- MCP-only tools (`search`/`fetch`) are not offered to the in-app assistant;
  the assistant tool set must not contain URL/path/command-looking tools. The
  external `/mcp` endpoint keeps all 45. The skip list is
  `MCP_ONLY_TOOL_NAMES` in `server/assistant/tools.ts`, pinned in
  `toolAccess.test.ts`.
- What a reader sees must not make their browser call an address that somebody
  else built from it. The replies of both assistants draw only images stored in
  Folio (`markdown/replyImages.ts`), those of a public site are rendered with
  `reply` (no diagram, base or embedded note), and a card cover is never a URL made by a formula. The
  title of a page is an editor's text: it does not go into the prompts Folio
  writes for the reader, nor into the label stored as the reader's message.
- `_templates/` never leaks: not into the page tree, graph, tags, bases, public
  sites, and not into the public page set. A new place that lists pages has to
  skip it, and the sidebar "Templates" section stays the one exception.
- A person's role comes from the one resolver (`access/roles.ts` and
  `roleSql.ts`), never from a query or a check written next to it. Do not add a
  third place that decides "may this person open this page". A restricted
  ancestor can only narrow what a child allows, never widen it.
- Whatever puts a page into a folder asks `session.requireAgentWriteAllowed`
  first, also for a folder it derives itself. It covers `.agent` and folders
  below a restricted page. A page that brings child pages along never takes a
  folder that a restricted page of the same name closes (`folderTaken` in
  `storage.ts`).
- The role on a form says nothing about its table. Which columns a form fills is
  up to who may edit the table (`forms/service.ts`, `editablePairedTable`).
  Which table it is, the `tableId` in the form file says. Never take it from a
  request. Path and place are a guess, because an editor of an open page moves
  the closed pages below it: they never lead to a table that is closed apart
  from the form (`resolvePairedTableEntry` in `storage.ts`).
- A single sign-on assertion is accepted only when it is signed, answers the
  sign-in this browser started (state, nonce, `InResponseTo`), is within its
  validity and has not been seen before. SAML XML with a `DOCTYPE` is refused.
  Never log a token, an assertion or a client secret, and never return a secret
  from an endpoint.
- An existing account is linked to a provider only when the provider vouches
  for the email and the domain is allowed, and never while
  `users.email_unconfirmed` is set (migration 089: nobody confirmed the address
  of that account). A new way to link or adopt an account by email must check
  it. An identity signs in only through its own provider, or an OpenID Connect
  one configured with the same issuer. A SCIM placeholder is matched only within
  its own provider and only while it has not signed in.
- Group sync removes only what it added (same source, same provider), never
  hand-made memberships and never the last administrator of a space.
- A role in a space is given through `changeMembership` (`server/auth/store.ts`),
  which writes the access log. `setMembership` alone is for the creator of a new
  space. Two places write `space_members` themselves: `selfGrantPageAccess`,
  which adds its own record, and a restore from the trash, which puts back the
  members the space had. So does the one-time import of the old JSON files.
- A slug listed as a default space of a sign-in provider goes only to a space an
  instance administrator creates (`uniqueSpaceSlug`).
- Deactivating a person revokes sessions, tokens, OAuth grants and sockets
  together; a new way to disable an account must call the same function.
- Provider settings and SCIM tokens are changed by an instance administrator's
  cookie session only, never by a token, and every change is audited. A SCIM
  token sees and changes only the people and groups of its own provider.

- A compare link must carry only page ids and commits, and every column must be
  fetched with the rights of whoever opens it. Putting a title, a text or a
  resolved permission into the address, or fetching a column with the sender's
  rights, would turn the link into a way around page access.

- An artifact's frame must stay an opaque origin and `/art/…` must stay
  independent of the session: a bundle is code written by a stranger or an agent.
  A change that lets it read a cookie, call `/api/…` or load an arbitrary host
  breaks the model.

- The room of a data table or a whiteboard must never be sent to a reader without an
  account who only reads (public site, view link): it keeps the values of deleted
  columns, deleted shapes and images, and account ids. They get a document built from
  what the page shows (`server/shownRoom.ts`), and a board's SVG without its scene
  (`boardPicture`). A new exit for either needs the same.

- An artifact's source origin and original URL (`payload.source`, set in
  `server/artifact/service.ts`) must never reach an anonymous reader: share-link
  and public-site guests get none, only a signed-in reader does. The same goes for
  the manifest file itself and for the properties of a page in the answers of the
  public assistant. On a share link
  the artifact's toolbar is portalled into the page header (`toolbarHost`); in
  fullscreen it must fall back inside the view, because the header is outside the
  fullscreen element and the exit button would be unreachable, and switching
  between the two must not remount the iframe.

- Heading anchors come from one function, `createSlugDeduper` in
  `shared/headingSlug.ts`, used by the reading view, the outline, embeds and the
  server's link index (`server/indexV2`). It must never hand out the same id
  twice on a page (`Step`, `Step`, `Step 2` give `step`, `step-2`, `step-2-2`),
  and pages without a collision must keep their anchors, or existing links break.

## Lessons that cost something

Each of these was a real defect. They are here so that nobody pays twice.

**Collaboration**

- Put only detached copies into a Yjs map or array. Storing the live object
  that the editor mutates makes "has it changed?" always answer no.
- After subscribing to awareness or document changes, recompute at once: the
  state may have arrived before the subscription was committed.
- Compare a file with the document body through one normalizing function. A
  trailing newline once made every reopened page look changed.
- A reaction, a cursor, anything a person adds to a shared object, gets its own
  key in a shared map. A field on the shared object is last-writer-wins and
  loses one of two simultaneous writers.
- `Y.Text` positions and the editor's can differ when the text contains `\r`;
  two clients then rewrite the same span and double it. Normalize on entry.
- A write that fails must leave the next attempt something to work from: keep
  the state, retry with backoff, and let the newer state win on the next open.
- An exception inside a `Y.Doc` `update` handler (a local-storage provider
  writing to a closed connection, for example) escapes into the editor binding
  and, in CodeMirror, switches that plugin off for good. A test for this layer
  makes the persistence provider fail and then checks that the text still
  arrives.

**Editor**

- A third-party plugin that decorates whole lines will fight your own styles.
  `y-codemirror.next` marked the middle lines of a selection with a line
  decoration and wrapped the rest in marks; a fade that set `opacity: 0` on
  those classes made other people's selected text vanish for everyone watching
  (the text was intact; only its drawing was hidden). When a style is
  conditional on someone else's state, make it affect a colour, never the
  text's visibility.
- An HTML tag pair is a bad inline format for Markdown: it ignores the
  delimiter pairs around it and can cross them. A delimiter pair resolved by
  the parser nests and cannot cross.
- A flat tokenizer for table cells shows raw markers for any nested format.
  Anything a cell can contain needs the nested tree, and the read-back of a
  rich cell has to keep every format, or the first keystroke strips them.
- A line of dashes under a paragraph is a Markdown underline-style heading, so
  typing a single `-` re-parsed the whole paragraph as a heading. The editor's
  parser drops that heading form; Reading mode still renders it.
- jsdom does not reproduce `contenteditable`, focus, selection or layout. A
  green unit test proves little here; look in a real browser.
- A test that types instantly passes on code that fails at human speed. Tests
  for input handling need a pause between keystrokes.
- Hidden markup needs atomic ranges, or the caret ends up inside it and Enter
  splits a link in half.
- Third-party editor styles are often more specific than yours. Check the
  computed value, not the rule you wrote.
- Input methods (emoji panel, dead keys, phone keyboards) compose text in
  steps that a plain key handler never sees. Keys pressed during composition
  belong to the composition; test with real composition events, not inserted
  text.

**Markdown**

- A directive parser claims every colon in prose. Times, ratios and ports go
  through it; undeclared inline directives must be returned as the original
  text.
- Do not rewrite absolute asset paths as if they were relative.
- A CSS list marker inside a block-level item (a loose list wraps item text in
  a paragraph) becomes a line of its own. Hang the marker outside the item.
- `:status[...]` is the one inline directive Folio declares; the rule above
  still applies to every other `:name` in prose.

**Server**

- A tree importer that writes to the "root" of a space writes onto the space's
  home page. Choose the destination so that it cannot clobber or hide a page
  that exists; when in doubt, make a folder of its own and update that in
  place on re-import.
- An anonymous caller is a different kind of caller, not a user with fewer
  rights. Model it as a policy that has to be asked explicitly (a set of
  readable ids) instead of a role, so that a new route cannot be public by
  forgetting a check.
- A session cookie belongs to one host. A site on another host or domain is
  anonymous by construction; do not try to share the cookie across hosts.
- Anything that spends someone's money (a shared AI key) must show whose key is
  in use, and the order in which keys are tried has to live in one function.
- Foreign front matter belongs to other tools. Merge only your own keys, parse
  the result again and check that nothing else moved; a rewrite from parsed
  data is the fallback, never the first move.
- Do heavy work after the port is open, never before. A scan that throws
  during startup takes the whole instance down with no way to see why.
- Do not turn "every file I read failed" into "system failure": with one
  pathological file left to read, it fires every time.
- When production misbehaves, first make the cause visible over HTTP.
- PostgreSQL limits a text-search vector to 1 MB. Cap what goes into it.
- Partial clones fetch blobs during merge and history too, so those need the
  same credentials as fetch and push.
- A health endpoint that checks the process only is green while the database
  is down.
- Every download or export response needs an explicit `Cache-Control`, and
  `no-store` for anything built from live data. A CDN such as Cloudflare caches
  by file extension (`.pdf`, `.docx`) and ignores that the route is
  authenticated, so without the header every export after the first is stale.
- Do not pace every refresh. Throttling all of them delayed the last change
  of a burst; only intermediate progress refreshes may be spaced out. Measure
  the interval from the start of an API call, not from when it returns.

**Front end and deployment**

- Keep long popover lists internally scrollable and keep their persistent
  actions outside the scroll area. Scroll events from inside a menu must not
  be mistaken for page scroll and close it.
- A missing chunk after a deployment must be a real 404, not `index.html`
  with status 200, and the client should reload once when it sees it.
- A browser remembers a failed dynamic import for the life of the document.
  Retrying means reloading the page.
- Content-hashed assets should be cached as immutable; without that an
  offline tab has nothing to work with.
- A query library may pause requests when the browser reports offline.
  Offline creation needs requests that run regardless.
- The development proxy may break WebSockets. Check collaboration against the
  server port directly.
- Panels inside a container with hidden overflow get clipped whatever their
  z-index. Render them in a portal with fixed positioning.
- Dependency advisories: first try a lock-file update (`npm update <pkg>`), then
  a direct bump, and only then `overrides` in `package.json`. The overrides in
  place (`nanoid`, `katex`, `shell-quote`, and `argparse` inside `gray-matter`'s
  `js-yaml` 3) exist because a parent pins an old range or no fix exists; drop
  each one when its parent catches up and check `npm ls <pkg>` shows no
  `invalid`. `gray-matter` needs `js-yaml` 3 (`safeLoad`), so it cannot simply
  be pointed at 4. Fastify's own `@fastify/proxy-addr` accepts a mis-written
  IPv4-mapped trust subnet the same way as the `proxy-addr` advisory describes;
  keep `TRUST_PROXY` values in plain IPv4 or full IPv6 form.

**Configuration**

- `docker-compose.yml` lists the app's environment variables one by one, so a
  setting that is read in `server/` and documented but not listed there never
  reaches the container: it works from source and silently does nothing under
  Compose (`TRUST_PROXY` and `FOLIO_DEMO_*` were like that). A new setting goes
  into the compose `environment:` block as `${NAME:-}`, into `.env.example` and
  into the table in `docs/INSTALL.md`. Compose then passes an empty string, so
  the server must read an empty value as unset (`||`, or `?? ''` plus a check
  for empty), never `Number(process.env.X ?? 2)`, which turns an empty string
  into 0. A setting whose empty string means something else (`EXPORT_PDF_*`)
  is left out of the compose file on purpose.
- `server/deployKits.test.ts` checks that pinned install kits under `deploy/`
  (image tags and kit metadata) stay at or above the previous security release
  in `CHANGELOG.md`, and that `deploy/vps/docker-compose.yml` forwards
  `TRUST_PROXY` (`deploy/vps/install.sh` sets `TRUST_PROXY=true` only when a
  domain enables the bundled Caddy proxy).

**Process**

- Two agents in one working tree share one branch. One of them will commit on
  top of the other's work.
- An import that requests only the rendered view of a page cannot see what
  the source system failed to render.
- When a source has many kinds of content, fix the importer in order of how
  many pages each kind affects.

## Known gaps

**Hot standby (#39 stage 2)**

- A leader that is fenced but alive does not stop a `git merge` it is running
  (5 minutes at most): files it writes after the new leader's recovery are not undone.
- Trash restores (`server/trash/service.ts`) still move files with raw
  renames, pending Stage 1 item 8: a restored file is adopted by the next scan
  rather than fenced by the lease.
- One leader serves everything: no per-space ownership, no relay between pods
  (stage 3), and the in-process limits (public-site downloads, Folio AI
  questions, demo limits) stay per pod (stage 4).
- For files larger than 4 MiB, recovery uses Git `HEAD` only when its bytes
  match the recorded generation hash. If the accepted bytes are unavailable,
  the guarded read fails with 503 and the repair stays pending. Restore the
  matching bytes from backup before retrying.

**Page restrictions**

- The child pages of a restricted section are closed through the section's page.
  While the section's own file is away and another file has its id, the
  restriction follows that id, and child pages left at the old place are not
  closed by it.

**Product**

- GitHub and GitLab show `++underline++` and `:status[...]{color=…}` as written;
  only Folio renders them. Status tags degrade to readable text, underline to
  the text between plus signs.
- The conversion of old `<ins>`/`<u>` underline to `++` exists as a function
  (`web/src/editor/underline-migrate.ts`) with no runner in the application:
  old pages keep rendering underlined without it.
- `{{title}}` is substituted only in documents, not in the text of data tables
  or forms. The subpages of a template appear only in the Templates section
  tree, nowhere else.
- A child page cannot be opened wider than its restricted parent; a page moved
  out from under a restricted page is open to its space again.
- Group sync runs at sign-in only: a change at the provider reaches Folio at
  the person's next sign-in (SCIM is immediate). Entra ID's overage (too many
  groups for the token) is not resolved through Graph. Groups do not nest.
- SAML: no encrypted assertions, no signed requests, no single logout. SCIM is
  the subset providers use (no bulk, sort, ETag). No LDAP.
- Audit entries are written without waiting and never pruned; actions such as
  ordinary page edits are not audited.
- The assistant supports one provider. One agent per space.
- Forms do not follow later changes to the table's columns.
- Data tables have one manual row order, shared by every view: there is no
  per-view card order, and the grid has no row drag handle (Kanban only). A
  server rolled back to 0.4.14 or older reads a reordered room in its physical
  array order and rewrites the file in that order (the order is in Git history).
  REST/MCP cannot move rows of a table without an id column (`rowIds: none`).
- File pages have no share links and no search by content. Their version
  history lists, downloads and restores versions; the compare view shows a
  version as a preview without change marks, and an Office version has no in-browser preview in the history
  panel (only a download; a PDF is previewed).
- Moving or renaming a page rewrites `[text](path)` links and images, but not
  HTML tags or reference-style links.
- Offline mode does not cover data tables, forms, uploads or templates.
- Reactions exist on whiteboard shapes only, not on documents, tables or
  comments, and live in the database, not in the board's file or in Git.
- The "Not saved" badge reports that the server has not confirmed the latest
  edits; it cannot tell a dropped connection from a role that does not allow
  editing, so its hint mentions both.
- Assets are not carried along when a space's repository is moved.
- Compare: five columns at most; highlighting is block by block, so a moved
  paragraph shows as changed, a very large page is skipped, and only version
  columns are marked. The collected list is per browser; the link is how it is
  shared.
- Artifacts: no JSX or TSX runtime, no comments, no version list in the interface
  (Git has them); the Claude API inside a page is a stub and network calls are
  blocked; search sees the visible text of the entry page, not what scripts draw;
  claude.ai and Cursor share links are not fetched (publish over MCP instead).
- OAuth: a consent address longer than 1024 characters is not kept through
  single sign-on, so the person repeats "Connect"; its rate limits live in
  process memory, not Redis;
  a client's metadata document is cached for an hour; no connector has been
  tried live from claude.ai or ChatGPT.
- Public sites: Folio generates no `robots.txt` or sitemap and does not mark
  the pages `noindex`. Only downloads and Ask Folio AI are rate limited; public
  search and the other read routes have no per-address limit. The limits and the
  host cache are in process memory, so several processes behind one address
  need a shared (Redis-backed) limiter and a way to invalidate the cache.
  "Sign in" on a site leads to the main host. The `.agent` rules of a space
  reach the prompt of public Ask runs, so a visitor may get them paraphrased.
- Spaces inside a product repository: a rename made outside Folio in Git is
  matched to its page by file size (as for PDF and Office files), and a
  Confluence import into such a space still writes `id`s.
- Folio runs as one server process. Real-time rooms and sockets live in that
  process, so several processes behind one address need a deliberate design.
- A space deleted before its trash snapshot recorded the agent mode comes
  back in direct mode.
- A space restored as `<slug>-restored` keeps the remote URL without a token
  and cannot sync with a private remote until a space administrator sets one
  ("Replace access token", `PUT /api/spaces/:space/git/token`). Once it has
  one, it and a recreated original space can both push to the same branch.
- After upgrading, the boot backfill records trash leftovers of older versions
  under their slug (`deleted_by` and `payload` NULL), except pages whose space
  was deleted after them while a newer space of that slug is alive, which stay
  on disk and are logged at each boot.
  Rows recorded by earlier versions stay: the first operator query under
  "Trash and space slugs" lists those older than the live space.
- At startup, a directory under `data/repos` without a space row becomes a
  space unless it is empty or its name starts with a dot: a non-empty
  directory left by an interrupted clone, or a dropped-in folder or vault
  with a non-canonical name, is still registered.

**Defects**

- Many server test suites still delete into the checkout's `data/.trash`. A
  vitest `setupFiles` pointing `__setTrashRootForTests` at a temporary
  directory under `data/` would fix them all at once (a root on another
  filesystem fails the move with `EXDEV`).

- Dark theme: the data-table grid stays white and column headers are hard to
  read.
- Export to PDF and DOCX does not render callouts or Mermaid diagrams.
- The default view of a new data table is named in Ukrainian whatever the
  user's language is.
- Nested collapsible sections may not collapse in Live edit.
- On Android the keyboard uses `EditContext`, and composition events may not
  reach the editor, so text typed right under a table can still stick to it.
- `/api/health` reports the process only, not the database.
- A temporary file left in `data/assets` by a crash mid-upload is never swept
  (only space scans remove orphans); the next upload of the same bytes still
  writes the full file. Without hard links, repo uploads reserve each name
  with an empty directory before renaming. A crash can leave a reservation
  behind, so the next upload skips that name.

**Not verified**

- Whiteboard editing and the quick switcher with an open keyboard on a real
  phone.
- Automatic HTTPS with a real domain (checked with a local certificate).
- The install kits on their platforms (only plain Docker Compose and Coolify have been run end to end; Folio's own production runs on Coolify).

**Languages**

- The interface ships in English, Ukrainian, Korean, Japanese, Spanish, Brazilian Portuguese, French and German. Which languages a build has
  is decided by the bundle files that exist (`web/src/*/i18n/<code>.json`,
  `server/i18n/<code>.json`, `web/src/emoji/keywords/<code>.ts`,
  `web/src/editor/emoji-aliases/<code>.ts`). New locales also need to be accepted
  by the shared language schema and the users.lang database constraint, and
  mapped to an Excalidraw locale when its code differs. Migration 066 adds
  Korean without rewriting existing preferences, and migration 068 does the same
  for Japanese, and migration 069 (`069_user_lang_es_pt_fr.sql`) for Spanish (`es`), Brazilian Portuguese (`pt`; the
  file code is `pt` because `toUiLanguage()` maps browser tags by their first two letters), and migration 080 (`080_user_lang_de.sql`) for German; the Docker image includes Noto CJK fonts for Korean, Chinese and
  Japanese PDF export. Existing language defaults and browser
  detection remain in place.
- Spanish, Portuguese and French bundles carry a `_many` twin of every `_other` plural key
  (i18next does not fall back from the CLDR `many` category, so 1,000,000 would show
  the raw key); the bundle test allows these extra keys.
- Korean, Japanese, Spanish, Portuguese, French and German are also wired into starter templates, palette labels, writing-rules
  feedback and Excalidraw's offline locale cache.
- Code, comments, tests and the assistant's prompts are in English. Tests run
  in English; a test that needs language-specific text lives in a file of its own.

## Before a release

```bash
npm run typecheck
npm run build
npx vitest run <the files you touched>
```

Then start the whole stack from a clean checkout with `docker compose up -d`,
create the first account, a space and a page, and open the page in two tabs.
If the change touched publishing, make a space public and open
`<PUBLIC_URL>/public/<space>` in a private window: the tree, a page, search and
a data table must work, and a locked page must answer "not found".
If the change touched the Dockerfile, migrations or environment variables,
check it in the built container, not only on the development machine.
