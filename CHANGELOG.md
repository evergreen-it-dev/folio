# Changelog

Notable changes to Folio. Versions follow [Semantic Versioning](https://semver.org/).

## [Unreleased]

### Changed

- The install templates for CapRover, CasaOS, Dokploy and Umbrel install 0.4.21.

### Fixed

- **A git that is stopped takes its helpers with it.** A sync that ran out of time or a server that shut down stopped only `git` itself: a connection or a hook it had started could go on and hold locks of the repository. In hot standby, a server that lost its lease left a running `git` going until its timeout, and a fenced merge recovery could still touch held or quarantined files in a repository that was no longer its own. **If you use Git hooks:** on POSIX systems (not Windows), a background job that stays in git's process group is now stopped along with git. When Folio stops a git that is still running (it took too long, was cancelled, the server shuts down or lost its lease), those jobs go too, also ones with redirected output. When git has already finished, a job in its group that keeps its output open is stopped once the time limit of the call is up, and any job still in its group, with redirected output or not, at shutdown or when the lease is lost. Start work that has to outlive git in its own session (for example with `setsid`) or outside the hook as a service.

## [0.4.21] - 2026-12-30

It fixes two problems with restricted pages that we found ourselves, so please update. Search finds Thai words, an interrupted Git merge recovers by itself, and edits made while the database is down are kept.

Migrations 091 and 092 run on start. 091 rebuilds the search index of the pages that contain Thai text, about 17 seconds for 6,000 large Thai pages on a laptop. It does nothing for other pages.

### Security

- **A copy of a restricted page is closed from its first moment.** While somebody copied restricted pages, a scan of the space that ran at the same time could list the new copies without their restriction. Members of the space who may not open the original could then read the copies until the copying ended, or, if it stopped halfway, until the next full scan. A copy now gets its restriction in the same step in which it enters the index. All versions up to 0.4.20 are affected.
- **Another space can no longer take over a restricted page.** If the file of a restricted page had been renamed or removed on the disk and its space had not been scanned yet, a file with the same `id` in another space took the page over, with its restriction. When the page's own file turned up again, everyone in its space could read it. A page now changes its space only when its file is not found in the old one, and if it is not clear which of two files is the restricted page, both are restricted. Versions from 0.3.0 to 0.4.20 are affected.

### Added

- **Search finds Thai words inside unspaced text** (contributed by [@VocanicZ](https://github.com/VocanicZ), #129). Thai is written without spaces between words, so a word was found only when a whole run started with it. It is now found wherever it stands, tone marks included, also far down a long page. Migration 091 rebuilds the search index of the pages that contain Thai.
- **Change a saved Git token once, for all your spaces.** "Git access" in the user menu could only add and delete a token. A token can now be changed there, and Folio then offers to replace it in the spaces you administer on that host. It checks the new token with the repository of each space and keeps the current one where the check fails.

### Changed

- The install templates for CapRover, CasaOS, Dokploy and Umbrel install 0.4.20.

### Fixed

- **A space that is thousands of files behind its repository catches up.** The merge downloaded the changed files itself, with saving paused, was stopped after a minute and started over at every sync. The files are now downloaded before the merge, in parts that are kept, while people go on editing pages.
- **A Git sync that was interrupted in the middle of a merge recovers by itself** (#134, by [@babs](https://github.com/babs)). When the server or `git merge` was killed, ran out of time or out of disk before the merge was finished, the files it had already written stayed in the clone, and the next sync committed and pushed them as if somebody had made those changes. Now the next start, sync or hot-standby takeover takes back only the files that merge wrote and keeps every edit made since. If Folio cannot tell what the merge wrote, the space stops syncing and says so; "Take the version from Git" in the space menu then repairs it and keeps a backup branch.
- **Purging the trash no longer deletes an item whose restore is unfinished** (#131, by [@babs](https://github.com/babs)). A restore that was interrupted keeps its item while any of its content, the folder of its subpages included, is still in the trash or at its destination, or while Folio cannot tell. "Empty trash" and the retention period leave such an item alone. An item whose main file is lost, with only the subpages left in the trash, can still be purged by itself. Purging a kept item says, in every interface language, to restore it first.
- **A space operation and a Git operation on one space no longer wait for each other until they fail** (#132, by [@babs](https://github.com/babs)). With Redis on a single instance, the two locks share a key, so one taken inside the other waited for itself and answered `503`.
- **The last edits of a table or a whiteboard reach its file when the database is down** (#130, by [@babs](https://github.com/babs)). When the last person left, or the server shut down, while PostgreSQL refused connections, only documents were written to their file; a restart lost the last edits of a table or a whiteboard. They are now written too, on a single instance (`FOLIO_CLUSTER_MODE=off`), and search finds them once the database is back. A page in which a guest may be writing, and a table or a whiteboard whose file holds no id, still wait in memory for the database.
- **Text typed while the database was down is no longer doubled after a restart.** When the server stopped during the outage and a browser tab with the page stayed open, the tab brought its last edits a second time: a document or a table then held them twice. The editing state of such a save is now kept in the data volume (`data/room-spool`) until the database has it.
- A page whose text PostgreSQL cannot index is no longer reopened again and again to retry it, nor reported as lost at shutdown.

## [0.4.20] - 2026-12-29

It fixes two security problems reported privately by [@babs](https://github.com/babs), who also sent a fix and tests for each, and saving no longer fails while a space syncs with Git. There are no new migrations.

### Security

- **A visitor of a public site stops receiving a page once it is taken down.** Somebody without an account who had a published page open kept receiving what members typed on it after the page was moved to the trash, deleted or put on the scan-ignore list, until the tab was closed. The connection is now closed within seconds. The same holds for a guest whose share link included such a page as a child. All versions up to 0.4.19 are affected ([GHSA-8r94-rghj-gqjh](https://github.com/evergreen-it-dev/folio/security/advisories/GHSA-8r94-rghj-gqjh)).
- **Copies of restricted pages stay closed when a standby takes over.** With `FOLIO_CLUSTER_MODE=hot-standby`, when the active pod froze in the middle of copying restricted pages, the pod that took over showed the copies made so far to every member of the space. A single instance (`off`, the default) is not affected. Versions from 0.4.15 to 0.4.19 are affected ([GHSA-h2r7-4xh6-9hfx](https://github.com/evergreen-it-dev/folio/security/advisories/GHSA-h2r7-4xh6-9hfx)).

### Changed

- The install templates for CapRover, CasaOS, Dokploy and Umbrel now install 0.4.19 instead of 0.4.17, which misses the security fixes of 0.4.18 and 0.4.19. If you installed from one of them, update to 0.4.20. If your Git server is on a private address, read the note on `FOLIO_GIT_PRIVATE_HOSTS` under 0.4.19 first.
- The VPS kit passes `FOLIO_GIT_PRIVATE_HOSTS` from `.env` to the server. With an older copy of its `docker-compose.yml`, add the line under `environment:`.
- **A Git sync that brings nothing new no longer stops saving** (#122, by [@babs](https://github.com/babs)). Every sync, also the one every three minutes, paused all writes of the space and read the space again, for several seconds on slow storage. A background sync now does that only when the remote has new commits, when the last full read of the space is half an hour old, or when something went wrong while the space was read or written. "Sync now" always reads the whole space, files changed directly on the disk included.
- Updated 22 packages. `mermaid`, `js-yaml` and the Node.js types stay at their major versions.

### Fixed

- **Saving while Git merges into the space waits instead of failing** (#121, by [@babs](https://github.com/babs)). A write that met the pause of a merge was answered with `503` at once. It now waits for the merge, as a rule for up to 3 seconds, and applies to the merged page. A write that brings the whole content and does not say which revision it replaces (a page without `baseRevision`, a whiteboard, a form) still gets `503` at once, because after the wait it would replace what the merge brought.
- **Renaming or moving a page keeps what somebody types into a page that links to it.** The last words could get lost while the links were rewritten. One page whose links cannot be rewritten no longer stops the others.
- A renamed whiteboard is found by its new title at once, and no longer by the old one.
- A search by property sees a new icon, cover or position of a page at once.

## [0.4.19] - 2026-12-28

Migrations 089 and 090 run on start.

**If your Git server is on a private address, set `FOLIO_GIT_PRIVATE_HOSTS` before you update.** Until you do, its spaces do not sync, and their sync error names the setting.

### Security

- **A long table no longer holds up the server.** Showing one section of a page or exporting it as DOCX or PDF parsed the whole page in one go, and the time grew with the square of the length of a table: about 6 to 8 seconds for 4,000 rows, during which nobody was served. Visitors of a public site could ask for it without an account. Such pages are now parsed in linear time and in pieces.
- **Saving a page no longer holds up the server** when it has a long indented table or list, a heading of several thousand characters with much emphasis, or a long run of dots or other punctuation marks, also at the end of a web address. The same runs of dots no longer hold up the browser of the reader.
- **An account made under somebody else's address is not joined with its owner.** An account from an invite, or from a first sign-in at a provider that does not vouch for emails, could carry an address nobody had confirmed. When the owner of the address then signed in through another provider, both people used one account. Such an account is no longer linked by email, by single sign-on, `/mcp` or SCIM.
- **An address changed over SCIM no longer opens the account at another provider.** The holder of a SCIM token could give an account, an instance administrator's included, an address of their own and sign in to it elsewhere.
- **A provider signs in only the people linked through it.** With two providers, one could declare the other's issuer or entity ID and open its accounts. Two OpenID Connect providers set up with the same issuer still count as one.
- **Google: a personal account registered on an address of an allowed domain is refused.** Google marks the accounts an organization manages; the mark was checked only when it was there. The same holds for `/mcp` with tokens of Google and `FOLIO_MCP_JWT_EMAIL_MATCH`.
- **A space can no longer take the address of the instance for its public site** while `PUBLIC_URL` is empty or still `localhost`.
- **Restricted pages stay out of the commits a sync pushes, in three more cases.** A pushed `.gitignore` could bring a restricted page into a merge commit, which the check before a push did not read. A page that was committed while it was open, then restricted and moved, renamed or deleted before the next push, left under its former path; so did a page moved below a restricted one. What was pushed before the update stays in the history of the remote: `git log -m --all --name-only` in a clone lists the paths.
- **"Take the version from Git" no longer deletes a restricted page** when a `.gitignore` of the remote re-includes it.
- **Page history reads a file name as a name.** `*` and `?` in the name of a page matched other files of the repository, so its history could show versions of restricted pages and of `.agent`.
- **A tag or another branch of the remote no longer gets in the way of the connected branch.** A tag named `origin/main` was merged, and pushed to `main`, instead of the branch, or held the space at an old commit. A tag named like the branch stopped the sync. So did a tag, or in a connected space a branch, that could not be stored beside an earlier one (`draft/one` after `draft`).
- **A shape on a whiteboard no longer runs scripts in the browser of others.** Somebody with an edit link could place a frame with HTML of their own, which ran in a sandbox of its own but could reach other hosts, or an embedded post of Twitter/X or Reddit, which loaded the script of that site inside Folio with the session of the person looking at it. Such frames are not drawn any more, and an embedded post shows its address instead. So does an embed whose link was changed to a site that boards do not embed.
- **The "History" card of a shape names who really drew it.** The browser stated the author, so a guest or an editor could leave a shape in the name of a member. The server now checks it for everything that is written to a board from the browser, over the API or through MCP, also when the board is created, and the card marks guests as such. Shapes drawn before the update keep the author they have.
- **A reaction on a whiteboard is set and taken back only by its own person.** A guest or an editor could add or remove one in the name of a member.
- **One message no longer stops the saving of a whiteboard.** A guest with an edit link could send malformed content, or very many shapes at once, that made every later save of the board fail, and what was drawn meanwhile was lost when the board closed. Such content is refused, and a board whose file cannot be written keeps its drawing in the database. A malformed shape no longer makes the board unreadable over MCP either.
- **One message no longer stops the saving of a table.** A guest with an edit link could send a malformed column, view, row or cell, or change the marks Folio keeps in the shared session, and every later edit of the table stayed out of its file. A line of the table's own file format in the text above or below it made the file unreadable. Such content is now refused or repaired at once, also in a table stored before the update. Content nested thousands of levels deep, which could keep a page, a table or a whiteboard from ever opening again, is not let in. A `---` as the first line above a table no longer stops its saving either, nor does it add properties to the page.
- **A symbolic link that arrives with a sync no longer leads page reads and copies out of the space.** These are cases the fix in 0.4.15 ([GHSA-mvx7-xgx6-g6rq](https://github.com/evergreen-it-dev/folio/security/advisories/GHSA-mvx7-xgx6-g6rq)) left open. While a sync was running, copying a PDF, Office, canvas or base page could copy a page of another space, or a file of the server, into the copy. Reading a page could do the same when the link arrived between the check of its path and the read. A link to a restricted page of the same space, or to its folder, showed that page to people who may not open it. Recording a merge conflict, opening a page's history and the scan of a restricted page whose folder became a link could wait forever for what the link pointed to. Four such waits at once stopped the server for everybody.
- **An export of one page can no longer end the server or hold it up.** A page of 12 KB with a wide table over many short rows made the server run out of memory when somebody opened its print view or its PDF or DOCX version, an anonymous visitor included if the space is published and allows downloads. So did the PDF of an ordinary page with 40 photos of 5 MB, or several such PDFs at once, in a space that keeps its pictures in the repository, and the Markdown version of a whiteboard in which many shapes share one id, which a guest with an edit link could save. Many equal headings, long runs of spaces and many shapes without a text in a whiteboard, one large picture shown many times, and tags that are never closed in a PDF header or footer took a time that grew far faster than the page.
- **The same for the previews that Folio makes of a page.** The description and the picture of a shared or published page, and the preview in Slack or Teams, could take seconds for a table cell, a form description or a whiteboard with a long run of brackets, blank lines or tags. A title with `$` followed by a backtick made the answer of a share link many megabytes long.
- A share link that includes a deep tree of pages reads the index of the space once, not once for each page five levels down.
- A page with such a table no longer freezes the browser of its readers.
- **An API token no longer uses the saved git tokens of its owner.** With read scope it could list the private repositories, branches and folders those reach. With write scope it could make a space from such a repository, read it, and write to it in the owner's name.
- **A saved git token goes only to the host it was saved for.** The folder browser of the create-space dialog took the token by its id and sent it to whatever host the address named, so a prepared link could take it away.
- **The client secret of a sign-in provider does not follow a new issuer.** An administrator cannot read a saved secret, but could have it sent to an address of their choice by changing the issuer URL.
- **A password in a repository URL is found with every character git accepts there.** With a quote or a no-break space in it, or a third slash after `https:`, the URL was accepted, and shown with the password to every member of the space. Such URLs saved before are now shown without it.
- **A long repository address no longer holds the server up.** The check for a password in it took a time that grew with the square of its length.
- **One save of a whiteboard no longer ends the server or holds it up.** A visitor with an edit link of a board could send a small file that unpacks to gigabytes, a sort key that was copied into every shape, a text of millions of line breaks, or thousands of shapes that show one picture, and the server ran out of memory. With the sort key this happened again each time the board was opened. A packed scene may now unpack to 32 MiB, or to eight times its packed size for a board with pictures, with at most 100,000 elements. A save with a larger one is refused with `400`.
- **One call to `create_board` or `board_ops` no longer holds the server up.** A long label, many connections on one shape or a long list of operations could take far longer than the size of the request explains. Labels are wrapped, and connections bound, in linear time. `board_ops` refuses a call that would take more than a few seconds and asks for fewer operations or ids.
- **One Obsidian canvas from a Git repository no longer holds the server up or ends it.** Groups with the same box, repeated connection ids, a long text card, or many lines or connections in deep groups did that when the space was synced, or when the canvas was exported or converted into a board. A share link was enough to repeat the export.
- **A few hundred bytes of YAML no longer hold up the server.** An alias (`*name`) repeats a part of a YAML text, and aliases of aliases made ten times more data with every 45 bytes. Folio wrote all of it out when it saved, indexed or showed the text, and served nobody meanwhile. A repository with one such file could also make PostgreSQL run out of memory. The front matter of a page, form or table, `artifact.yaml`, the properties of a board or file, the YAML import of a table and a base are now refused when their aliases stand for much more data than the text holds.
- **Long runs of blank lines or spaces in front matter no longer hold up the server.** Saving such a page, or renaming a tag in it, took a time that grew with the square of the run.
- **A very long number in base 60 in front matter no longer holds up the server.** YAML reads `1:30:00` as a number, in a time that grew with the square of its length. A save that is refused was enough.
- **The server no longer keeps the text of every page with front matter in memory.** It kept each new version it read, refused saves included, until it was restarted.
- **A base or a table filter can no longer hold up or end the server.** Any signed-in reader of a space could send a base whose formulas or filters blocked the server for minutes, or filled its memory until the process ended, with less than a kilobyte in several cases. The evaluation budget counted steps, not the size of the lists and texts they made nor the comparisons inside one step, and the time limit covered only bases in which a regular expression was found, which a long formula could hide. YAML aliases could make a file of a few hundred characters billions of values large, before any limit applied. The budget now counts comparisons and the size of what is made and answered, every base is under a time limit, and a file that aliases make far larger than it is is refused. A data table ran each rule of a filter again in full for every row, and compared by every sort key it was given, without a limit on either, also for a reader over MCP. Saving a base with a long run of spaces in a top-level key no longer takes a time that grows with the square of its length.
- **The text of one page no longer holds up the server.** Saving, exporting or importing a page, renaming a page or a tag, and an `edit_page` call that finds nothing could take a time that grew with the square of the length of a text, or faster, and nobody was served meanwhile. A heading of less than 3 KB with a long run of spaces took seconds. So did many links, comments, formulas or status badges, or brackets, braces and HTML tags that never close, in a page of some hundred KB. Any account could store such a page in a space of its own, and a reader could then start the export again and again. HTML links that share one closing tag also filled the memory of the server. These steps now take a time in proportion to the text.
- **One import or one setting of a space can no longer hold up the server.** Any signed-in person can create a space, and could then block the server for everybody with one request. The preview of a pasted table never ended when two headers had the same first 32 characters, which ordinary long headers can have. An import whose header names one column many times, an ignore pattern with several `*`, a stylesheet or PDF template with parts that are not closed, and an artifact with tags that are not closed took a time that grew with the square of their size or faster. The ignore pattern ran again at each start, and a stylesheet of a public site also when a visitor asked for it. An archive was unpacked completely before its limits applied, and one of 0.6 MB could end the server with the names or extra fields in its list of files. A ZIP64 archive of about 200 bytes kept it in an endless loop. All of these now take a time in proportion to their size, and an archive is refused as soon as it passes a limit.
- An `@import` at the end of `export.css` without a `;` is removed like any other. So is an address of another site in a quoted `url()` with a bracket in it, in one with a backslash before a character that needs none (`\/`), in one that is not closed at the end of the file, and in a `url()` directly after another one inside `image-set()`. Characters written as a hexadecimal code (`\68`, `u\72l`) are still not decoded in `export.css`, so an address written that way stays.
- **Git connects to public addresses only.** Any signed-in person could make the server send requests to hosts on its own network, by creating a space from a repository, listing its branches or folders, or listing the repositories of a saved Git access, and could copy a repository there that needs no login. The address is now checked before each connection, also when an existing space syncs or an old version of a page is fetched. Hosts listed in `FOLIO_GIT_PRIVATE_HOSTS` are allowed; cloud metadata addresses never are.
- **Images in PDF headers and footers use the same address check as other downloads.** A space administrator could name a host in the shared, reserved or multicast ranges, or an IPv6 address that stands for a private IPv4 one.
- **An odd answer of an AI or Confluence server no longer stops Folio.** A status outside 200 to 599, or a control character in the reason phrase, ended the process. Any signed-in person could name such a server.
- **Answers of AI and Confluence servers have a size limit:** 64 MB for a streamed answer or an attachment, 8 MB for page data of Confluence, a list of models, a list of repositories or one line of a streamed answer. A long line without an end also kept the server busy, and an answer made of many small values or with a very long page title could use up the memory.
- **A Confluence import has limits:** 10,000 pages, 100 levels, 40 million characters of page data, one million characters of Markdown per page and 200 attachments per page. An import above one of the first four stops with an error that says so, so import a large space in parts. It may ask the Confluence server for an hour at most. A page that lists itself among its children, or a listing that repeats, no longer makes the import run for ever.
- **Converting imported pages no longer holds the server up.** A page of 64 KB could keep everybody waiting for many seconds. Pages are now converted in a worker thread with a limit on time and memory.
- **A page no longer gets what an earlier page with its id kept to its readers.** A page made with the id of a deleted one, or at the place of one where ids follow from the path, showed the comments of the deleted page, the texts agents had proposed for it and the shared state of an artifact, and joined its live document when somebody still had it open. Deleting the new page, or restoring the old one, opened the files of the old page. Such an id is now taken: a request that asks for it is answered with `409`, and an id made from the path is the next free one. A file that arrives with the id of a page that was deleted in another space, or together with a restricted page, gets another id if something is left of that page or somebody still has it open. The id of a restricted page in the trash, and of the pages below it, is never given to a file. This includes the pages below a deleted page and those of a deleted space, for what is deleted from now on.
- **Files stay closed where two folder names differ only in letter case.** Renaming a page in `HR/` took the owners of the files in `hr/` along, which opened those files to the space. Moving a page to `HR/` could open files of a restricted page in `hr/` and take them from their readers, and a copy could be opened by whoever had files at such a place. A symbolic link from one folder to the other had the same effect. Such a move, or a restore from the trash to such a place, is now refused with `409`, and the copy gets another name.
- **Files that only a restricted page shows stay closed when that page cannot be indexed or read.** A heading, a tag, a block id or a link of several thousand characters, or the text `\u0000` or half an emoji (a lone surrogate) in a property, kept the links of the page out of the index, and every member of the space could read the files it shows by name. One failed read of the page file did the same until the page was changed. Requests for files now fail as long as such a page cannot be read.
- **Nobody puts a page below a restricted page they may not edit.** Every way to add a page to a folder asked for the role in the space only: creating, uploading, moving, copying, duplicating, a template, a converted canvas, an artifact, a Confluence import, the undo of a move, and the MCP tools. So an editor the page is closed to could add pages below it, and the name the new page got (`-2`) told which names were taken there. A copy with child pages could even replace pages in the closed folder, and the restricted page itself if it was the index page of that folder. Now this needs the role `editor` under every restriction above the folder. It answers `404` to somebody who may not open the pages there, and `403` to a reader.
- **The editor of a form does not reach the columns of a table that is closed to them.** They could let the form fill any column of that table, read the options of its select columns, and get its column names, types and new address from `update_form`. Restoring an earlier version of the form did the same. Adding a field to a form, or changing the type of one, now requires editor access to its table.
- **A form does not fill whatever table is at the path it names, or in its folder.** A form copied from another space could write answers into a restricted table, or one in `.agent`, if the path matched. An editor could also bring a restricted table to the path another form names, by renaming an open page above it, or take the table of a form away so that the form used a restricted one in the folder of its name. The other way round, a table made at the path a form still named got the answers of that form.
- **A board made from a restricted canvas is restricted as well.** It was open to the whole space, and in a published space to everybody.
- **An edit link to a page in `.agent` only reads.** The link of a page that an administrator moved there went on accepting edits from whoever had it, also without an account, and the text became part of what the assistant is told in every run of the space. Guests who are connected are disconnected when the page moves. This also applies to edit links an administrator made for such a page.
- **Only administrators answer a form when the form or its table is in `.agent`.** Anybody with the share link of a public form that was moved there, and any member when only its table was there, could add rows that the assistant is told in every run. They now get `404`.
- **Undoing a move works only in the space it was recorded in.** With a page id used again in another space, an editor could move a page into the `.agent` folder of that space, and an API token could move a page of a space in review mode. It now answers `409`.
- **A form and its table do not follow a folder link into `.agent`.** When the repository had a link of the form's name that leads there, "+ Form", "Create a form" and `create_form` put the new file where only administrators may write. This is now refused.
- **Only administrators decide Git conflicts on files or folders whose name begins with a dot,** such as `.folio/`, `.agent/` and `.gitignore`. An editor of the space could choose which version of a logo or a font was kept. The properties file of a board, PDF, Office page, canvas or base (`.folio/<path>.props.yaml`) can be decided by whoever may edit that page.
- **Accepting a proposed journal day respects the restriction of that day's page.** An editor whom the page is closed to could add text to it, and change its icon and cover, by accepting a proposal for the same date. It now answers `404`, and the proposal stays open.
- **Pages proposed below a restricted page stay closed when that page is moved or gets another address.** Every editor of the space could then read the proposals, rejected ones included, and publish them in the open. They now move along with the restricted page. A proposal that is accepted while that happens answers `409` and stays open. Proposals whose restricted page was moved before the update stay at the old address: check the review queue.
- **A run on the connection of a space does not get at restricted pages.** The server behind it is chosen by an administrator, who may not be let into them, and it could read and change every such page that the person asking could open. Now they do not exist for such a run, whoever asks. For questions about a restricted page, use a personal connection or the one of the instance.
- **Space administrators do not see answers that hold content closed to them.** They write the rules in `.agent` that every run of the space is given, and could read the answers in the assistant analytics, also when a run had opened a page of another private space or a restricted page. The answer of such a run is now hidden from them, with the later answers of that conversation, and a report of an unanswered question shows the person's own words only. Instance administrators see everything, as before. Answers from before the update are not hidden.
- **Group sync by name no longer takes one directory group for another.** A group from the identity provider joined every Folio group whose slug could be made from its name, so `finance_admins` or `Finance.Admins` got the roles of `finance-admins`, and with "Create missing groups" on, a second group with such a name joined the first. Now the whole name has to be the same, except for case, and the slug counts only for groups made by hand in Folio. A new group whose slug is taken gets one of its own. When the table is changed to a group that does not exist yet, "Create missing groups" now makes that group; before, people went back to the group made for the same value earlier. People who were in a group only because of such a match leave it at their next sign-in, with two exceptions. A member of an archived group stays in it: the group gives no access, but if you restore it, its members keep that access until they next sign in, so take away its roles first or delete it. And nobody is removed whose removal would leave a space without an administrator: look for `auth.group_sync_warning` in the audit log and give that space another administrator, then the next sign-in removes them. If you relied on such a match, give the Folio group the name of the directory group, or use the table.
- **A new space of a member no longer becomes a default space of new accounts.** The spaces that a sign-in provider gives to new accounts are listed by slug. When such a space was deleted for good, or not made yet, any member could create a space with that name, and new accounts were put into it with the role from the list. Only an instance administrator can now create a space under a slug on such a list. Anybody else gets the next free one (`handbook-2`). Spaces made before the update are not changed: check that the lists of your providers name the spaces you mean.
- **A role that comes from an invitation or a first sign-in is in the access log of the space.** An instance administrator could join a private space through an invitation of their own, and the log that its administrators read showed nothing. It now shows `access.self_grant`, and `access.grant` for everybody else who joins by an invitation or as a new account with default spaces. The audit log also records the instance administrator right that an invitation gives to a new account (`user.admin_grant`). Roles taken before the update are not added.
- **The name of a file is no longer enough to open it from a shared page.** The guest of an edit link could write a link to a file of the space into the page they were given and then download it: a file from Git or from before 0.4.17, or an open PDF, Office or whiteboard page, in any folder. An answer to a public form did the same when the table of the answers was shared or published. Visitors of a published page and members whom a restriction shut out got the file as well. A link written by somebody without an account now opens nothing, also when the page has a file of the same name in another folder, or when a member later edits the text around the link. Links guests wrote before the update still do: look for them in pages that had an edit link. A copy of the page, or an older version that a member restores, brings the links of a guest back as the member's. Migration 090 runs on start.
- **A link no longer tells whether a closed page or file exists, nor where it is.** Whoever could write on a page could write a link with a guessed name and read the answer: exports (Markdown, YAML, PDF, DOCX, print) turned it into the address of the restricted page or the full path of the file, and page metadata, the graph and the link columns and covers of a base gave the folder of the file. A property such as `cover_image: plan.png`, or a cell of a table, was enough for a file that nothing on the page links to. The list of unresolved links and the graph left a link to a restricted page out, which told it from a link to nothing. A guest with an edit link, and a visitor where a published page has such a link, got some of these answers too. All of them now treat a link to a closed page or file like a link to nothing, over REST and MCP.
- **A file does not open to the guests of a share link because somebody moved their text.** The guest of an edit link could type the name of a file of another page. When an editor then cut and pasted or dragged that passage, the file opened to the guest without a question. Now Folio asks before a file of another page is shown on a page with a live share link, unless the guests of that link can open the page of the file.
- **Titles of closed pages stay out of notifications and the audit log.** A person whose access request was refused read the title of the page in the answer, and its new title after a rename. An instance administrator read the titles of pages in private spaces in the audit log and its CSV export. Both now see a title only if they may open the page.
- **A preview card in Teams or Slack does not name the folder of a restricted page.** It named the folder when the page was stored beside it, as Folio does, or as `index.mdx`, and also folders further below and in `.agent`. These levels now show as `…`.
- **The picture of a Teams card shows a cover from the repository only if the whole space may see the file.** The cover of an open page could be a file of a restricted page or of a page in `.agent`, and the card then showed it to the conversation when somebody who can open that file shared the page.
- **The page count of a space counts the pages you may open.** It went up when a page was added below a restricted one.
- **The file list of a space leaves out more files of closed pages.** It named files that an administrator had released from a restricted page, when that page is in the trash or names the file in a code block only, and files with certain letters in their path, such as `İ` or a final `Σ`.
- **Showing a file on a page, or taking it back, does not tell whether a closed file or page exists.** `POST` and `DELETE /api/pages/:id/files` answered differently for a closed file and for a missing one. Both are now `404`.
- **Public sites and share links no longer give out what a page does not show.** A visitor of a public site or a guest of a view link received the editors' working copy of a data table or a whiteboard. It held the values of deleted columns, deleted texts and images, and the account ids of the people who drew. They now get only what the page shows, over the live connection as well as in the SVG file of a whiteboard. What was deleted before the update is covered too.
- **The source link and the properties of an artifact stay with signed-in readers.** Its page withheld them from visitors and guests, but the file `artifact.yaml` could be opened at two addresses. The assistant of a public site could also be asked for them, for the properties of other pages and for the tags among those properties.
- **The address of an artifact's frame ends with the access it was made for.** It went on working for up to 12 hours after a person was removed from the space or deactivated, a share link was revoked, a site was taken offline or a page was restricted.
- **The preview picture of a whiteboard no longer shows image files of the server.** A guest with an edit link of one whiteboard could name such a file, also one of another space, by its path and see it in the preview. A whiteboard with such a reference now gets the preview with its title.
- **The token of a share link no longer leaves for others.** With such a token anybody opens the shared page, and edits it if the link allows that.
  - **Clipboard.** Images and files copied from a shared page, in the editor or while reading, carried the token in their address, and so did a copied "Sign in" link. A copied artifact carried the token of the artifact. All of them are now copied without a token. What was pasted elsewhere before still holds it: if you are not sure where that is, revoke the link and make a new one.
  - **Error reporting to your own Sentry project** (off by default). The token was in performance traces, in the file name of an error without a stack, and in recordings of recent actions, although the install guide says it is never sent. The token of an artifact was in traces too. Everything is now cleaned directly before it is sent, on the server and in the browser. Recordings are no longer compressed in the browser and are therefore several times larger on the way.
  - **Analytics with your own PostHog project** (off by default). The token was in page addresses, referrers and session recordings. Addresses now leave without their query string and without tokens. Feature flags are no longer requested, because that request carried the address as well: a recording rule in PostHog that depends on a flag has no effect any more.
  - If you use one of the two, whoever can read the project may have seen tokens of links that still work.
- **An answer of Folio AI no longer loads images from other hosts.** The browser fetched them without a click, so a text planted in a page could make the assistant send what it had read for you to an address of its author. Such an image is now shown as a link. Images stored in Folio are drawn as before. The assistant of a public site had the same gap, also through raw HTML and diagrams, and could send the visitor's question. How often a real model follows such a text was not tested.
- **The title of a page no longer speaks for the person who presses "Check against writing rules".** It was part of the request sent in their name, of "Fix with Agent", which can change pages, and of the conversation that later requests read back. The title of the open page is also gone from the instructions of every run: the assistant reads it with the page.
- **A card cover of a base no longer sends the names and properties of restricted pages to another host.** The author of a base could build the address of the cover with a formula, which is evaluated with the rights of whoever opens it. A web address that a formula makes is no longer loaded.
- **The CSV and TSV export of a data table no longer contains formulas.** An answer to a public form such as `=HYPERLINK(...)` became a live formula when a member opened the exported file in a spreadsheet, and can carry a neighbouring cell in a link the member has to click. Such cells and column names now start with `'`.
- **A sign-in link no longer leads to another site.** `/login?returnTo=` takes the path to come back to. A path such as `/.//evil.example` passed the check, and the person was sent to that host right after signing in. Such a path now leads to the start page.
- **Other sites cannot show the signed-in app in a frame at three more places.** Only Folio itself and the hosts of Microsoft Teams and Microsoft 365 may frame it. That rule was missing at `/share` without a token and at encoded spellings of `/index.html`. It was also lost when a page was opened from the editor of a share link that another site had framed. Share links and public sites can be framed as before.
- **A link in a page opens the address that it shows.** Raw HTML in a page could give a link a second, hidden address, which Ctrl+click and the middle button opened.
- **A page opened from a link cannot send the Folio tab elsewhere.** This was possible for links in raw HTML that were written with a backslash (`/\other.example`) and named a window or `rel="opener"`. Folio now recognizes every spelling that a browser takes for another site, and opens it in a new tab without a way back.
- **The text of a page cannot cover the interface.** Raw HTML could carry any class of the application, also the one that fills the whole window.
- **One page can no longer take a whole space away from its members.** A tag with some thousand levels (`#a/a/a/...`) stopped the sidebar, and with it every page of the space and its settings, for everybody who may read the page with the tag. The Tags section now shows 50 levels, and what is below them as one name.
- **A name that every JavaScript object has no longer closes a page.** A badge or highlight with the colour `constructor`, a callout of that type or colour, or a directive like `::valueOf` replaced the page with the error screen, for its readers, on a public site and on pages that embed it. The DOCX or PDF export of such a page could fail as well. Such a name is now an unknown colour, type or directive like any other.
- **A page that is nested too deeply to be drawn is shown as it was written.** Some thousand nested `<details>` or quotes gave the error screen, without a way to edit the page. Its text now stands there unformatted, with the mode switch and the history. Its outline may be missing, or its entries may lead nowhere or to another heading.
- A page with thousands of `<details>` no longer holds Live edit for seconds at each move of the caret.
- **The text of a page can no longer freeze the browser of its readers in four cases:** a table with a column name of some hundred letters in its metadata line or with thousands of such lines, a link text made of many `@` and `.`, a long word with many TODOs in it, and a page whose list of TODOs takes long to build (thousands of TODO lines, or an HTML block with thousands of `<` that never close). Whoever may edit a page could write such a text, a guest with an edit link too. Members, guests and visitors of a public site who opened the page had to close the tab, and for most of these texts the page could not be repaired in the interface.
- **The next person at the same browser no longer finds pages of the previous one.** After a sign-out or the end of a session, somebody who signed in with a password in the same tab was shown previews of pages they may not open, and for a moment embedded notes and titles. The page is now loaded again when the account changes, and nothing is drawn before that.
- **Signing out also removes the copies of pages that a closed tab left in the browser.** The text of a page stayed there when its tab was closed with the page open, also after access to it was withdrawn. The copies go when the session ends or somebody else signs in, as soon as no tab has the page open. A copy stays unless Folio knows that the server has everything in it. This also applies to copies left by 0.4.18 or earlier: open the page once and leave it, or clear the site data of the browser if nothing waits to be synced. On an address without https (other than localhost) and in Firefox before 126 the browser lacks what this needs, and the copies of closed tabs are kept.
- The lists of recent pages and of pages to compare, which hold titles, are kept for each account on its own. They are cleared when its session ends or somebody else signs in, and once with this update.
- **An old version of a PDF or Office page is no longer kept in the browser cache.** It could be opened from there for a year, also after signing out. Versions a browser has already stored stay in its cache: on a shared computer, clear the cache once after the update.
- **Saved Confluence access goes only to its own host.** An import with a saved Confluence access sent it to the host of the page address in the request, whatever host it was saved for, and an API token could start such an import.

### Changed

- A first heading of more than 1,000 characters gives the page a title with its Markdown as typed (`**bold**`), not as plain text.
- A web address with 100 or more punctuation marks in a row turns off automatic links for the page, or for that part of a page above 32,000 characters. Links written as `[text](address)` or `<address>` still work.
- An email address right after a slash (`ssh://git@example.com`) is now an automatic link.
- **Administration → Access → People** marks an account whose address is not confirmed, once a sign-in provider is set up. An instance administrator confirms it there with **Confirm address**, or creates an invite pinned to the address that the person accepts while signed in; after that, single sign-on links the account. Accounts from before the update are not marked and are linked as before.
- Sign in with Google needs Google Workspace (or Cloud Identity) for the domains in `GOOGLE_ALLOWED_DOMAINS`, `gmail.com` aside. People already linked keep signing in.
- People linked through a SAML provider that was set up again under another slug are refused at the new one (`already_linked`), and so are people of an OpenID Connect provider set up again with its issuer written differently. The old slug or issuer restores access. Deleting the old provider removes its links, and the usual linking rules then apply.
- A new custom domain or subdomain for a space needs `PUBLIC_URL` set to the address of the instance. Saved ones keep working.
- After a page becomes restricted, the next push sends the commits waiting in that space as one commit by Folio, as it already did when one of them held a restricted file. The versions it replaces stay on the server in `refs/folio/pre-squash/*`.
- A sync fetches only the connected branch, without the tags and other branches of the remote. If that branch is deleted on the remote, the sync of a space connected with "Connect git" now ends in an error, as it already did for a cloned space, instead of creating the branch again.
- A page or a file of a space is no longer read through a symbolic link in its repository, not even one that stays inside the repository. The scan already left such links out. A content root that is a link inside the repository keeps working.
- When the rows of the tables in a document are together more than 20,000 cells short, the tables past that number are not filled up: a short row ends after its last cell, and the columns lose their alignment. This applies to reading, print, PDF and DOCX. In Live, such a table is shown as its source.
- The pictures in one print, PDF or DOCX version may add up to 64 MiB, and each time a picture is shown counts. In print and PDF its size counts as text, which is a third larger. A picture that no longer fits leaves its alternative text in print and PDF, and a line with its name in DOCX.
- The description of a shared table, form, canvas or artifact, and the preview in Slack or Teams, are made from the first 6,000 characters of the text, as the description of a document already was.
- In the text version of a whiteboard, two frames with the same name each list their own shapes. Before, each listed the shapes of both.
- With an API token, `GET /api/git/repos` and `GET /api/git/tree` answer `403`. `POST /api/git/branches` and `POST /api/spaces` use the `token` in the request, or none. A script that relied on a saved git token has to send one.
- A new issuer URL for a sign-in provider that has a client secret needs the secret entered again.
- A board file that is too large to read is no longer opened as an empty board, and an open board that did not write that file does not replace it. A board that grew past the limit in Folio can still be opened, edited and made smaller.
- The picture of a board, which readers see and exports use, shows the first 100,000 lines of text, and at most 32 MiB of further copies of pictures it has already shown. The board itself keeps everything.
- "Convert to Folio board" keeps the Markdown signs of a text card longer than 4,000 characters. So do the cards that come after 100,000 characters of shorter ones.
- The text version of a canvas (Markdown export, `read_page`) indents groups no deeper than eight levels, and shortens the name of a card to 200 characters in its list of connections.
- A block is refused above 10,000 characters plus three times its own length, counted with every alias written out, or with more than 100 levels. Anchors and aliases that repeat a small part still work, and a block without aliases is refused only for its depth. Folio treats a refused block like YAML with an error: in a document it stays as it is in the source of the page and can be edited there, and a table, form or base says that it cannot be read.
- A value in front matter like `1:30:00` with more than 50 groups after the first is read as text, not as a number.
- A base that takes more than one second to evaluate answers "too expensive to evaluate", as one with a regular expression did before. Reading the file and turning its filters into a database query have a limit of one second each. A base file may use YAML aliases, but not so many that they make it larger than 10,000 characters plus three times its own length. The `Unique` summary and `unique()` are much faster on long columns.
- In formulas, a list may hold 100,000 items and a text made by `replace()` or `toString()` 100,000 characters, as `repeat()` and `join()` already had it. A duration is read up to 100 characters and a date format up to 1,000. The message for a value that is not a date, number or duration shows at most 100 characters of a text, and only the type of anything else.
- A filter of a data table may have 100 rules, 1,000 values in a rule and 100,000 characters, and a value is a text, a number, true, false or a list of those. A sort may have 100 keys, and a second key for the same column is ignored, which does not change the order. A larger filter or sort is refused with `400`. A table that was saved with a larger filter still opens: that view shows no rows, and reading or exporting it over the API is refused, until its filter is made smaller.
- The text of an HTML link, as backlinks show it, ends where the next link starts, also when its `</a>` is missing. Before, it went on to the next `</a>` of the page.
- A brace that opens inside the attributes of a status badge (`:status[Done]{a{b}`) ends the badge before its attributes, in search, exports and the live editor.
- An import from Confluence keeps at most 200 blanks or line breaks in a row, in code blocks and in attributes such as the text of an image too, and at most 1,000 where only images or other elements without text stand between them. The text of an image that holds only blanks is left out.
- A blank line inside a list imported from Confluence, also one of non-breaking spaces, is written with one space, no longer with the whole indentation of the list. A list item starts at its first line with text, so that what follows stays in the list, and a list whose `start` is not a number of up to nine digits starts at 1. Lists of more than 25 levels keep their text, but the levels past the 25th are not indented further.
- An escaped backslash or character reference right after a formula, wikilink, tag or comment (`$a$\\$b$`, `$a$\&amp;$b$`) no longer hides the ones that follow it. Before, they stayed in the page as they were written, a hidden comment included.
- Renaming a tag keeps the comment on a `tags:` line that contains a lone carriage return or a Unicode line separator.
- `edit_page` does not look for a similar passage when the page or `oldText` has more than 30 combining marks in a row. The error then says only that the text was not found.
- The preview of a pasted table over the API refuses more than 80 columns or 20,000 rows with `400`, the limits a table has anyway.
- An archive for an artifact may list at most 10,000 entries. Dot files and `__MACOSX/`, which are skipped, count too. Its extra fields may take 1 MB together, about 100 bytes for each of 10,000 entries. A ZIP64 archive with extra data in its end record is refused.
- Confluence imports run one after the other, so that several together do not use up the memory. An import that waits is shown as running and starts by itself. A person can have one import at a time, and a second one is refused with `409` until the first has finished.
- Git no longer follows a redirect of a public repository, as it already did not with a token. If an address without `.git` stops working, add it, or enter the new address of a repository that moved.
- Git needs to resolve the name of the repository host on the server itself. If it reaches the host only through a proxy, list the host in `FOLIO_GIT_PRIVATE_HOSTS`.
- The list of repositories is not requested when a saved Git access has a path after the host name.
- Deleting a page from the trash for good also deletes its comments, the proposals for it and the state of an artifact, and those of the pages that went with it. They stay as long as another item in the trash can bring the page back. A restore that finds the files of an item gone removes the item, as before, and now does the same.
- The first start indexes every page again, once, so that pages that could not be indexed before are repaired.
- Headings, tags, block ids and link targets are indexed up to 2,600 bytes. The page itself is not changed.
- An editor who may only read a section can no longer add pages to it, duplicate a page in it or convert a canvas there. For a board, choose another folder.
- A board made from a restricted canvas belongs to the person who converted it, and only they can open it at first, as with a copy. This does not apply where the restriction of the canvas covers the board too. Boards converted before the update stay open: check them.
- A copy of a form fills the copy of its table when the table is copied with it. This applies to templates too. When only the form is copied, it keeps the table of the original if you may edit that table and stay in the same space. Otherwise the copy has no table and takes no answers.
- **After the update, save each form whose table is restricted while the form is not.** A form made with an earlier version names its table by path only. If that table is closed to somebody who may open the form, the form takes no answers until somebody who may edit the table saves or renames the form. Opening it is not enough: the form page then shows them a link to the table it would use.
- A form now holds the id of its table (`tableId` in its front matter, written by Folio only). It finds the table after a rename or a move of either. When the table is deleted, the form takes no answers, also if a new table has the same path, until somebody who may edit the new one saves or renames the form. To give a form another table by hand in Git, change `table` and take `tableId` out.
- A copy with child pages, and a new form, get the next free name (`-2`) when a folder of their name exists. Before, the pages were put into that folder. A move or rename with child pages is refused with `409` when a restricted page has the new name.
- A link that a member adds while a guest has the page open is taken for the guest's: it does not show guests a file of the repository that was not uploaded to the page. The same goes for a link that was in code or in a comment when a guest wrote in the page, once a member makes it a link. Upload the file to the page, or take the link out and put it back once the guest has left.
- On a page that a guest ever wrote in, only links and the cover show guests a file without an owner. An address in code, in plain text or in the HTML tags `<video>`, `<audio>`, `<source>` and `<object>` no longer does, nor a path that goes into a folder and out again (`a/../b.png`). `<img>` and `<a>` still count. While the text of such a page cannot be parsed (a quote thousands of levels deep), it shows guests no such file, and the links it had by then only do again once a member takes them out and puts them back.
- With "Unresolved links" on, the graph shows a link to a page you cannot open as an unresolved one. The list of unresolved links has such links too.
- In the Markdown version of a shared page, a link to a page that is not part of the share is written like a link to a missing page. Before, it was the address of that page in the app, which only members could open.
- On a published space with files for AI agents, a Markdown link to a missing page stays as written in `llms-full.txt` and in the `.md` of a page, as a link to a page that is not public does.
- Pasting a picture of another page into a page with a share link asks first whether to show it there, also when that other page is open to the space. A picture that was only typed or synced there is offered in the same way.
- `POST /api/pages/:id/files` answers `404` for a file that is not there, instead of `200` with `granted: false`, or `400` for a name in double brackets.
- Whoever receives an access request for a page that they cannot open themselves sees "Untitled page" in it.
- The SVG file of a whiteboard, as a visitor or a guest downloads it, is a picture: opened in Excalidraw it has no shapes to edit. Members get the file as before.
- Artifacts that are open during the update may ask to reload the page, if they were opened through a share link.
- A cover that a formula takes from a web address is empty, also when the address does not depend on the page. Name the property that holds the address in `image:` instead. Covers from a property, colours and files of the space work as before.
- In CSV and TSV exports, a text such as `- item` or `+33 1 23` starts with `'`. Numbers and people (`@ann`) do not. An import into a data table reads every file as it is, so the `'` of such an export stays in the cell. A column whose name got one is still found. To move a table without a change, use YAML.
- The chat shows "Check against writing rules" without the title of the page.
- In answers of the assistant of a public site, a diagram or a base is shown as code and another page is not embedded, as in the assistant of the application.
- Raw HTML in a page keeps only the classes that Folio itself writes into pages: cell backgrounds, highlights, status badges, callouts, formulas and the like. Any other `class`, and `target`, `rel` and Folio's own `data-` attributes for links, are dropped when the page is shown. The file is not changed. A site stylesheet (`.folio/site.css`) that styles classes of your own in raw HTML no longer finds them.
- The TODO list beside a page draws the first 1,000 entries. The number in its header still counts all of them, and the filter by person looks through all of them.
- A TODO in a table row lists the people named in its own cell and the first 20 of the row. In a row with more people, the filter by person finds it only under those.
- Live edit no longer highlights a TODO in code or in struck-out text when only a part of its line is on the screen.
- The metadata line of a table knows columns up to `ZZZ` (18,278 columns). An entry for a column beyond that is ignored.
- `POST /api/import/confluence` with an API token answers `403` to `credentialId`. A script sends the access itself in `auth`.
- Print, PDF and DOCX versions are made in a thread of their own, with half the memory of the server (1 GB at most) and two minutes, or 30 seconds for a text under 50,000 characters. A text that needs more is answered with `413` and no longer ends or holds up the server. Export smaller parts then, or Markdown.

### Fixed

- A page whose front matter has an error opens at the first request, and saving it no longer answers `500`. Before, it opened only from the second request on.
- The DOCX version of a page with a formula right under a table, without a blank line, no longer fails.

## [0.4.18] - 2026-12-26

Security release, please update. It fixes seven problems reported privately by [@babs](https://github.com/babs), who also sent a fix and tests for each, and several of the same kind that we found while checking them. Migrations 086, 087 and 088 run on start. Read "Git tokens and rollback" below before you update if you may have to go back.

### Security

- **A client that drops its connection during a WebSocket handshake no longer stops the server.** A request for a protocol upgrade followed by a connection reset ended the process, without signing in, when the port of Folio could be reached directly. Upgrade requests for a path without a socket are now closed instead of being left open, and a page room name that cannot be decoded is answered with `400` ([GHSA-jg4m-9x9h-4h9f](https://github.com/evergreen-it-dev/folio/security/advisories/GHSA-jg4m-9x9h-4h9f), reported by [@babs](https://github.com/babs)).
- **A long answer to a form no longer holds the server up.** The check of an answer to a choice field, a person field or a link field took a time that grew with the square of its size, and the server answered nobody meanwhile. A guest with the share link of a public form could do that, and any signed-in reader of a form. Link cells with such a text also slowed sorting and the Markdown version of a table ([GHSA-5g45-v63f-wf96](https://github.com/evergreen-it-dev/folio/security/advisories/GHSA-5g45-v63f-wf96), reported by [@babs](https://github.com/babs)). The Markdown version of a page is now also built in linear time whatever a line holds, and one answer to a form is limited to 100,000 characters for each value.
- **A file that arrives with Git cannot take the id of another page.** A data table, form or whiteboard with the id of a restricted page took over its index row and its restriction, and the pages below it opened to the whole space. While the restricted page was on the scan-ignore list, a document or a page made over the API could do the same, and a document with front matter that cannot be parsed could at the path such a page was renamed from. Such a file is now a page of its own, with an id that is kept in the index only; the id in the file is left as it is. The update does not give back what was taken over before: check your restricted pages ([GHSA-mcc3-3p62-q6wx](https://github.com/evergreen-it-dev/folio/security/advisories/GHSA-mcc3-3p62-q6wx), reported and fixed by [@babs](https://github.com/babs)).
- **Pages below a restricted page stay closed.** They could be opened by moving or renaming another page of the same name, by a share link on such a page, by an `index.md` added beside a restricted `README.md`, by putting the restricted page on the scan-ignore list, or by copying a space with such a page ([GHSA-8847-97h8-4qvr](https://github.com/evergreen-it-dev/folio/security/advisories/GHSA-8847-97h8-4qvr), reported and fixed by [@babs](https://github.com/babs)).
- **A restricted page of any kind stays restricted when it leaves the scan-ignore list.** A PDF, Office page, canvas, base, artifact, a document in a space that keeps page ids out of the files, a document with front matter that cannot be parsed, or a page whose file carries the id of another page could come back under another id, and open. Where two files had one id before the update and one of them is restricted, the first scan after the update gives the other the same restriction, because it cannot tell which one was meant: lift it from the copy if you do not need it.
- **An import from Confluence stays inside its space.** A target path with `..` is refused with `400`, also when the import creates the space. Before, any signed-in person could use it to write pages into other spaces, or files outside the folder of the spaces ([GHSA-8jj9-m49h-4hr3](https://github.com/evergreen-it-dev/folio/security/advisories/GHSA-8jj9-m49h-4hr3), reported by [@babs](https://github.com/babs)).
- **An import from Confluence respects the importer's rights on pages.** It could replace pages that were already in the target folder, restricted ones included, a link on an imported whiteboard could tell the title and address of a restricted page, and a link on an imported page its address. An imported `index.md` beside a restricted `README.md` took over as the page of the folder and opened the pages below it. Now no `index.md` is written beside a README, and a page or whiteboard whose name is taken gets the next free one (`-2`, `-3`, ...). A page of an earlier import is updated in place if it is still the same page and the importer may edit it. For pages imported with 0.4.17 or earlier Folio does not know which page it was: whatever page is at that path now is replaced, if the importer may edit it.
- **A running import stops when the right to it is gone:** the importer lost the editor role in the space (for `.agent`, the right to administer it), or the API token was revoked. This is asked for the last time directly before the pages are written. An import that stops there writes no page ([GHSA-3jpq-rf47-w2r9](https://github.com/evergreen-it-dev/folio/security/advisories/GHSA-3jpq-rf47-w2r9), reported by [@babs](https://github.com/babs)).
- **A first single sign-on no longer opens a colleague's account by email in three cases.** Another person at the same identity provider, presenting the address of an account, could get a session of it: for an account provisioned over SCIM when the provider marked the address as unverified; for a SCIM account first linked through `/mcp`, whatever the provider said of the address; and when the email was read from another claim than `email`, where `email_verified` was taken to speak of that claim. To look for a link made this way, read the `auth.sso_link` entries of the audit log ([GHSA-v6qr-8f7m-h3rm](https://github.com/evergreen-it-dev/folio/security/advisories/GHSA-v6qr-8f7m-h3rm), reported by [@babs](https://github.com/babs)).
- **A text made of long runs of punctuation no longer keeps PostgreSQL busy.** Indexing or searching such a text could take a minute of a database core, and a guest could send one through a public form. Ordinary text is indexed as before, and no re-indexing is needed: a page stored earlier is indexed the new way when it is next saved.
- **A socket that cannot write is limited in what it may send.** A viewer, share links included, could send messages of 100 MiB and have large ones passed on to everyone on the page. The limit is now 16 MiB (more for a larger page), 1 MiB for names and cursors, 512 KiB for the list of changes it already has (more for a page with very many authors), and 64 KiB on the notification socket.
- **Git and its hooks no longer see Folio's secrets.** They inherited the server's whole environment, including `DATABASE_URL`, `FOLIO_SECRET` and the AI, storage and sign-in keys. Those are now taken out. Everything else stays: `TMPDIR`, `GNUPGHOME`, `LANG`, `SSH_*`, proxies, `GIT_*` and your own variables. A variable of yours named `FOLIO_...` that ends in `SECRET`, `TOKEN`, `PASSWORD`, `KEY`, `CREDENTIALS` or `ACCOUNTS` is taken for one of Folio's: rename it if a hook needs it. `FOLIO_GIT_SPACE` is no longer passed to git either.
- The helper that gives git a token answers only when it knows which host the repository is on. Before, it also answered when it could not tell.
- Browsing the folders of a repository in the create-space dialog, and "Take the version from Git", now use the token like every other git operation: without the credential helpers of the machine, and without following a redirect.
- A folder path with a backslash is refused with `400`, wherever a folder is named. Pages that are already in a folder with a backslash in its name can be read and moved out, but not duplicated there.

### Added

- CI runs the failure tests of cluster mode (hot standby): the integration tests with PostgreSQL and Redis, and `deploy/cluster-test` with two containers, a shared volume and a network cut.

### Changed

- An import without a target space makes the importer the administrator of the space it creates. Before, that space had no members.
- **Git tokens of spaces are stored in the database, encrypted with `FOLIO_SECRET`.** They were in `data/system/git-credentials.json` in plain text. The first start copies them.
- **`FOLIO_SECRET` is now needed for them.** With the Docker Compose file of this repository you have one already. If you start Folio another way without it, set it before you update: until you do, spaces with a token do not sync, and their sync error says so. No token is lost, and the next start with a secret moves them.
- If `FOLIO_SECRET` changes, a space whose token cannot be decrypted shows that as its sync error. Other spaces keep syncing.
- The helper that answers git (`askpass`) is part of the image. `data/system/askpass.mjs` is no longer used.
- A person provisioned over SCIM whose provider answers `email_verified: false` is no longer recognized by email at the first sign-in. Send their subject as the SCIM `externalId`.
- With an email claim other than `email` (`FOLIO_OIDC_<SLUG>_EMAIL_CLAIM`), an existing account is linked at the first sign-in only when that address equals a verified `email` claim. People already linked are not affected. A person provisioned over SCIM who has not signed in yet is still recognized by that claim when the provider sends no `email_verified`, but not when it verified a different `email` claim.
- An account provisioned over SCIM and linked through `/mcp` is no longer recognized by email in the browser. With `FOLIO_MCP_JWT_SUBJECT_CLAIM` other than `sub`, its owner's first browser sign-in is refused (`already_linked`, or `link_unverified` when the provider does not mark the email as verified), as for an account without SCIM.
- With a remapped email claim, no account is created at sign-in (JIT or invitation) when the provider verified a different `email` claim. A provider that sends no `email_verified` is not affected. `email_verified` sent as "False" or "FALSE" now refuses like `false`.
- When another page of the same name, or the folder's own index page, is restricted, a page moves or is renamed without the folder of child pages, which stays with the restricted page. This also holds when the restricted page is the newer one: its owner has to lift the restriction or move the child pages out. If both are restricted, the move or rename is refused.
- A restricted `README.md` in a folder closes the whole folder, also when the folder has an `index.md`. In a space with a Git remote the folder is then kept out of commits, as below any restricted page.
- A restricted `README.md` in a folder that also has an `index.md` can be moved, renamed or deleted only after its restriction is lifted (`409`), because the restriction closes the folder.
- **When the file of a restricted page is lost outside Folio, its restriction goes on closing the folder of the same name (of a folder's own index page: that folder).** After the update this also applies to files lost earlier: pages in such a folder that were open are closed to everybody the restriction did not let in. To lift it, put the file back, or create a page of the same kind with the same name in the same place. If the new page is restricted as well (this happens with bases, artifacts, PDF and Office pages, and documents in a space that keeps page ids out of the files), the owner of the restriction or somebody with the right to edit under it lifts it in the access dialog of the page.
- A page cannot be deleted by somebody whom a restriction shuts out of a section that would go to the trash with it, also when that section is on the scan-ignore list or its page file was lost (`403`).
- When a restricted page is on the scan-ignore list or its file was lost outside Folio, a copy leaves out that page and the files below it that are not indexed pages, pictures and other attachments included. Page files below a restricted page that are on the scan-ignore list themselves are left out too.

### Git tokens and rollback

- The old file stays in this release, so that 0.4.17 finds its tokens after a rollback. A token you replace is replaced in the file too, and a token you remove is removed from it.
- A token of a space that was not in the file is only in the database. After a rollback, enter it again.
- If 0.4.17 changes tokens while it runs, the next update takes those changes over.
- With `FOLIO_CLUSTER_MODE=off` (the default) 0.4.17 starts on the updated database. In `hot-standby` it refuses to serve; see [INSTALL.md](docs/INSTALL.md#going-back-to-0417).
- A later release will delete the file. If you are sure you will not go back, you can delete it yourself.

### Fixed

- The install kits for CapRover, CasaOS, Dokploy and Umbrel install 0.4.17 instead of 0.4.6, which lacks the security fixes since then ([#115](https://github.com/evergreen-it-dev/folio/pull/115), by [@babs](https://github.com/babs)).
- The VPS kit passes `TRUST_PROXY` on. Without it, ten failed sign-ins a minute by one visitor blocked the sign-in for everybody behind the bundled Caddy. The installer sets it when you give a domain. **If you installed with a domain before:** add `TRUST_PROXY=true` to `.env` and run `./install.sh` again without arguments ([#115](https://github.com/evergreen-it-dev/folio/pull/115), by [@babs](https://github.com/babs)).
- A "last N days" filter with a very large number or a word in it no longer breaks the table view ([#116](https://github.com/evergreen-it-dev/folio/pull/116), by [@babs](https://github.com/babs)).
- The editor and the page no longer freeze on some unusual texts: an unclosed link when formatting is cleared, a very deep list in a table cell, many backticks in one paragraph, and an `.mdx` page with thousands of components ([#117](https://github.com/evergreen-it-dev/folio/pull/117), [#118](https://github.com/evergreen-it-dev/folio/pull/118), by [@babs](https://github.com/babs)).
- The assistant's approval card no longer freezes the tab when an action has many list arguments ([#119](https://github.com/evergreen-it-dev/folio/pull/119), by [@babs](https://github.com/babs)).
- The documentation and `package.json` name the lowest Node.js version Folio starts on: 22.19. The Docker image is not affected.

## [0.4.17] - 2026-12-25

Security release, please update. It closes ways in which people who may edit a space could change what its assistant is told, or read pages and files they were not let into. Migration 084 runs on start.

### Security

- **Only space administrators can write into `.agent`.** The folder holds what the assistant is told in every run of the space. Uploading a PDF or Office page, converting a canvas and duplicating a page could put a page there for an editor who is not an administrator; so could an import from Confluence. Links inside the repository that lead into `.agent` count as well, and renaming or moving a page as an editor no longer changes the links in the `.agent` pages ([GHSA-p25m-gr5r-m8jx](https://github.com/evergreen-it-dev/folio/security/advisories/GHSA-p25m-gr5r-m8jx), reported by [@babs](https://github.com/babs)).
- **Pages restricted through a page above them stay closed while they are indexed.** During a restore from the trash, a copy, a move, a rename or a Git sync, pages below a restricted page could be read by other members of the space for a moment.
- **A copy of restricted pages that is cut short stays restricted.** It could leave copies open to the whole space (also reported by [@babs](https://github.com/babs)).
- **A file in a space's repository belongs to a page.** Before, naming a file of a restricted page on another page was enough to open it. Now a file uploaded to a page is readable by whoever can read that page, from the moment it is uploaded, and the text of another page changes nothing. This concerns spaces that store images in the repository and files that came with Git; files in Folio's own store are not affected.

### Added

- Pasting a picture of a restricted page into a page with more readers asks first whether to show it there, and can be undone. The access dialog of a page lists where its files are shown, with "Stop showing" for each.
- Space administrators can take a file from the repository back from a restricted page that took it over (`POST /api/spaces/:space/files/release`).

### Changed

- **Uploads into a space that stores images in the repository need the page.** `POST /api/spaces/:space/assets` answers `400 page_required` without the `pageId` field. A browser tab opened before the update has to be reloaded before it can upload there. Spaces that use Folio's own store are not affected.
- Such an upload also needs the right to edit that page, not only the space.
- A share link of one page shows a file uploaded to another page only if it was inserted there through the editor or allowed in its question; a link that was only typed shows no picture to guests.
- Converting a canvas to a board leaves out pictures that not every reader of the board may see.
- New uploads into a repository get a short suffix in their name (`plan-k3fx.png`).
- Deleting a page for good also deletes the files uploaded to it that are shown nowhere else. The dialog says how many.
- After the update each space's existing files are gone through once in the background. A space where this failed is marked in the administration, with a retry.
- Copying restricted pages takes a PostgreSQL session lock: a transaction-pooling proxy in front of the database is not supported.

### Fixed

- A page file with a NUL character that came from Git no longer stops the indexing of that page.

## [0.4.16] - 2026-12-24

Security release, please update. It fixes several ways in which files of restricted pages could reach people who are not let in, or a space's Git remote.

### Security

- **A push to a connected repository could expose a restricted file.** When the remote brought a file to the path where a restricted page, or a file of such a page, was kept, the local copy could be moved to a name that the page's rules did not cover. It could then be opened by other members of the space and sent to the remote. The restricted file now stays at its path.
- A directory, a symbolic link or a file in another letter case arriving from the remote could overwrite a restricted file. The local copy is now set aside first and, if it cannot go back, kept in `.git/folio-quarantine`.
- A sync that failed or was stopped half way could leave the index of a space without a restricted page. The index is now left as it was until the sync's work is finished.
- Files of a restricted page stay restricted while the page is in the trash, to the same people as before.
- Converting a canvas to a board now applies the access rules to the pictures it copies.

### Changed

- A restricted page is no longer renamed to `...-restricted` when a file from Git arrives at its path. The page stays where it is, and the incoming file leaves the remote with the next push. It remains in the Git history, and the space's access log names its commit and author.
- Restricting a page no longer removes from the Git remote attachments that the remote already has. The page text and its properties are removed as before.
- Moving, renaming, copying, deleting and restoring pages answer "the space is still recovering from a git sync" while a sync has unfinished work. Reading and editing keep working.
- Two new entries in the space access log: a restricted file that was kept, and one that was moved to quarantine.

### Fixed

- A link with a control character or an overly long name on a restricted page stopped every commit and sync of the space.
- Updated dependencies with published advisories (`parse5` 8, `glob`, `minimatch`, `ws`, `hono`, `semver`, `es-toolkit`, `react-router`). Raw HTML tables in a page now keep the whitespace inside them.

## [0.4.15] - 2026-12-24

Security release, please update. It fixes remote code execution through page front matter ([GHSA-944q-5pxg-f9q2](https://github.com/evergreen-it-dev/folio/security/advisories/GHSA-944q-5pxg-f9q2)) and eight more groups of security problems reported privately by [@nichtlegacy](https://github.com/nichtlegacy), one reported by [@Yusufbek10](https://github.com/Yusufbek10), and a restricted page that could come back open when its restore from the trash was interrupted. It also adds a German interface, reading and editing parts of a page over MCP, search by an ordinary question, hot standby, and manual card order in Kanban views. Migrations 078 to 083 run on start.

### Security

- **Front matter is read as YAML only.** Page text could choose another parser for its front matter block and run code on the server. Anyone who can edit a page, or push to a connected Git remote, could do this. Update as soon as you can ([GHSA-944q-5pxg-f9q2](https://github.com/evergreen-it-dev/folio/security/advisories/GHSA-944q-5pxg-f9q2), reported by [@nichtlegacy](https://github.com/nichtlegacy)).
- A page revision must be a commit id. Other values were passed to Git as options and could return the text of pages the reader may not open ([GHSA-2rjp-472q-cm4j](https://github.com/evergreen-it-dev/folio/security/advisories/GHSA-2rjp-472q-cm4j), reported by [@nichtlegacy](https://github.com/nichtlegacy)).
- Withdrawing access now ends open editing sessions. A collaboration socket kept the role it connected with until the tab was closed, so a removed or demoted member, the guest of a revoked share link or a visitor of an unpublished site could keep reading and editing. The server now judges open sockets again when access changes and every 60 seconds, and closes those that may no longer do what they could (migration 082). ([GHSA-6mwc-49fc-9wm6](https://github.com/evergreen-it-dev/folio/security/advisories/GHSA-6mwc-49fc-9wm6), reported by [@nichtlegacy](https://github.com/nichtlegacy))
- Changing a share link needs a current editor role on the page. Before, its creator could still widen it and read the page's other links after losing that role. Revoking your own link stays possible. ([GHSA-6mwc-49fc-9wm6](https://github.com/evergreen-it-dev/folio/security/advisories/GHSA-6mwc-49fc-9wm6), reported by [@nichtlegacy](https://github.com/nichtlegacy))
- An invite link works only while its creator could still issue it, and deactivating an account revokes its open invites. An invite no longer gives a role in a new space that reuses the short name of a deleted or restored one. ([GHSA-6mwc-49fc-9wm6](https://github.com/evergreen-it-dev/folio/security/advisories/GHSA-6mwc-49fc-9wm6), reported by [@nichtlegacy](https://github.com/nichtlegacy))
- Files that only a restricted page names by `[[wikilink]]`, `![[embed]]` or by file name alone are now restricted with it: they are not served, copied, exported or pushed to the Git remote for people who are not let in. ([GHSA-c2x9-3qp6-r6cv](https://github.com/evergreen-it-dev/folio/security/advisories/GHSA-c2x9-3qp6-r6cv), reported by [@nichtlegacy](https://github.com/nichtlegacy))
- Proposals keep the restriction of their page after it went to the trash, and a proposed new page follows the restriction of the pages above it; the notification about it goes only to administrators let in there. Once nothing records who was let in (the page was deleted for good, or left the index without a rule), its proposal is no longer shown to anyone. ([GHSA-c2x9-3qp6-r6cv](https://github.com/evergreen-it-dev/folio/security/advisories/GHSA-c2x9-3qp6-r6cv), reported by [@nichtlegacy](https://github.com/nichtlegacy))
- Proposals for a new page of the same name in two spaces no longer share one record, which let the second text replace the first. ([GHSA-c2x9-3qp6-r6cv](https://github.com/evergreen-it-dev/folio/security/advisories/GHSA-c2x9-3qp6-r6cv), reported by [@nichtlegacy](https://github.com/nichtlegacy))
- The template list leaves out restricted templates the caller cannot open. ([GHSA-c2x9-3qp6-r6cv](https://github.com/evergreen-it-dev/folio/security/advisories/GHSA-c2x9-3qp6-r6cv), reported by [@nichtlegacy](https://github.com/nichtlegacy))
- Page history ends where the page began: a new, copied or similar page no longer shows the commits and text of another page that used its path or that it resembles. ([GHSA-c2x9-3qp6-r6cv](https://github.com/evergreen-it-dev/folio/security/advisories/GHSA-c2x9-3qp6-r6cv), reported by [@nichtlegacy](https://github.com/nichtlegacy))
- `GET /api/admin/boot-scan` answered to an API token of an instance administrator, unlike the other admin endpoints; it now takes a browser session only. The other part of the same report, form submission with a read-scoped token, was closed in 0.4.9 and now has a regression test ([GHSA-p736-x5cv-r3vj](https://github.com/evergreen-it-dev/folio/security/advisories/GHSA-p736-x5cv-r3vj), reported by [@Yusufbek10](https://github.com/Yusufbek10)).
- A Folio AI run on a space's own OpenAI-compatible connection was sent the earlier turns of the whole conversation, including ones written while other spaces were open. It now gets only turns that ran confined to the same space (migration 083; turns from before the update are not sent). ([GHSA-3c47-ffch-8qj8](https://github.com/evergreen-it-dev/folio/security/advisories/GHSA-3c47-ffch-8qj8), reported by [@nichtlegacy](https://github.com/nichtlegacy))
- Assistant runs and Confluence imports went on after their account was deactivated. They now stop, and every assistant tool call checks the account again. ([GHSA-3c47-ffch-8qj8](https://github.com/evergreen-it-dev/folio/security/advisories/GHSA-3c47-ffch-8qj8), reported by [@nichtlegacy](https://github.com/nichtlegacy))
- Role changes of a single member, roles given to a new account, instance-administrator changes and passwords set by an administrator left no audit record. They are now recorded. ([GHSA-3c47-ffch-8qj8](https://github.com/evergreen-it-dev/folio/security/advisories/GHSA-3c47-ffch-8qj8), reported by [@nichtlegacy](https://github.com/nichtlegacy))
- A regular expression in a base could hold the whole server for as long as it backtracked. A query of a base with a regular expression is now stopped after one second and answers "This base is too expensive to evaluate"; the syntax and results of patterns are unchanged. ([GHSA-g6xq-qpf6-j4p6](https://github.com/evergreen-it-dev/folio/security/advisories/GHSA-g6xq-qpf6-j4p6), reported by [@nichtlegacy](https://github.com/nichtlegacy))
- The cached folder list of a remote repository (the create-space dialog) was shared by everyone who asked for the same address and branch, so it could be read without the token of the person who listed it. The cache is now per person and credential. ([GHSA-g6xq-qpf6-j4p6](https://github.com/evergreen-it-dev/folio/security/advisories/GHSA-g6xq-qpf6-j4p6), reported by [@nichtlegacy](https://github.com/nichtlegacy))
- A symbolic link committed to a space's repository could lead reading, indexing, writing, moving and uploading out of the space, into another space or into `.git`. Such a path is now refused; links that stay inside the repository keep working ([GHSA-mvx7-xgx6-g6rq](https://github.com/evergreen-it-dev/folio/security/advisories/GHSA-mvx7-xgx6-g6rq), reported by [@nichtlegacy](https://github.com/nichtlegacy)).
- Print, PDF and DOCX exports read the space's files without the rules of `/files`: they followed symbolic links to files of the server and put restricted boards and files into the document for readers who may not open them. They now follow the same rules as `/files`, and the print page is sent with a sandboxing Content-Security-Policy and `nosniff` ([GHSA-rp3q-g3j5-gqhw](https://github.com/evergreen-it-dev/folio/security/advisories/GHSA-rp3q-g3j5-gqhw), reported by [@nichtlegacy](https://github.com/nichtlegacy)).
- Confluence import connected to any address a person typed or a server named, private and loopback ones included, and sent the Confluence credential along to other hosts. It now checks every connection and redirect, sends the credential to the origin of the page link only, and always refuses link-local and cloud metadata addresses. **Changed behaviour:** an on-premises Confluence on a private address needs its host in the new `FOLIO_CONFLUENCE_PRIVATE_HOSTS` setting ([GHSA-wxjc-3m43-rcjr](https://github.com/evergreen-it-dev/folio/security/advisories/GHSA-wxjc-3m43-rcjr), reported by [@nichtlegacy](https://github.com/nichtlegacy)).
- **A restricted page keeps its access rules when its restore from the trash is interrupted.** If the server stopped in the middle of such a restore, the page could come back open to the whole space. The rules are now saved before the file moves, and the next start finishes the restore or takes it back before it serves requests (migration 081). The problem is in every release from 0.2.0 to 0.4.14.

### Added

- German (Deutsch) interface: the web interface, offline reader, server-generated text, emoji search and editor aliases, palette names, writing-rules feedback and the whiteboard toolbar. It can be selected and saved (migration 080) without changing existing language preferences or defaults. The translations are machine-made; fixes from native speakers are welcome. (#104 by nichtlegacy)
- The README in German (`README.de.md`): a shorter version of the English README, linked from the top of every README. (#105 by nichtlegacy)
- Choose one to five levels of child pages directly in a page tree block. The tree updates immediately, and Source still opens the Markdown.
- Type `@` in a page to search all available space members, including people without usernames. Picking someone without a username inserts their full name. The picker shows the number of matches.
- MCP `list_tree` takes `path`, `depth` and `compact`, so an agent can read a large page tree in parts (#111 by nichtlegacy).
- MCP `search_pages` and `search` also find pages for an ordinary question: when few pages match every word, pages that match some of them follow (`relaxed: true`), and document hits name the matching `sections`. `search_pages` now returns 10 hits by default, takes `limit` and says `hasMore` (#112 by nichtlegacy).
- MCP `read_page` reads a part of a document: one section by `heading`, or lines `startLine` to `endLine` (#113 by nichtlegacy).
- MCP tool `edit_page` changes a part of a document (replace a passage, insert at a section) without resending the page, keeping what others type meanwhile; in review mode the edits add up in the open proposal. `edit_page` and `update_page` answer with a diff of what they wrote. 59 tools (#114 by nichtlegacy).

- **Hot standby** (#39, stage 2). With `FOLIO_CLUSTER_MODE=hot-standby`, several Folio pods share one PostgreSQL database and one shared `data/` volume: one pod (the leader) owns every space and serves all traffic, the others answer `/readyz` with `503` and take over automatically when the leader crashes, receives `SIGTERM`, or is replaced by a newer version. The leader holds a lease in PostgreSQL on its own connection and stops serving by itself before the lease runs out, even if that connection hangs; a stopped leader flushes open pages, commits pending edits without pushing, and hands over. A newer version makes older pods step down before it migrates; if it dies before migrating, the older pods take over again. A write that a stopped leader leaves stalled on the volume is detected and repaired when it lands, before it can reach a reader, a scan, a commit or a push. Boot checks the volume's mount options (NFS needs `hard` and `actimeo=0`; SMB and object-store mounts are refused) and requires a `FOLIO_SECRET` of at least 32 bytes shared by all pods. Enabling it for the first time needs one full stop of the existing instance. New settings: `FOLIO_CLUSTER_LEASE_TTL_MS`, `FOLIO_CLUSTER_RENEW_INTERVAL_MS`, `FOLIO_CLUSTER_LEASE_MARGIN_MS`, `FOLIO_CLUSTER_HANDOVER_TIMEOUT_MS`, `FOLIO_CLUSTER_MOUNT_CHECK`, `FOLIO_CLUSTER_VERSION`. Kubernetes rollout notes are in `docs/HANDOFF.md`. Migrations 078 and 079 run on start; with the default `FOLIO_CLUSTER_MODE=off` nothing else changes.
- A failed handover leaves the lease to expire. If a late write overwrites a file larger than 4 MiB, recovery checks the Git copy against the last accepted hash and reports 503 if no matching copy is available.
- **`GET /healthz` and `GET /readyz`.** `/healthz` (like `/api/health`) always answers `200`. `/readyz` answers `200` when the server can serve and PostgreSQL responds within 2 s, `503` otherwise (and, in hot standby, on every pod but the leader).
- `deploy/cluster-test/`: a Docker Compose harness that runs the hot-standby failure scenarios (crash, graceful handover, network cut, stalled write, version upgrade and rollback) against two containers.

- **Manual card order in Kanban views** (#72). Cards are dragged up and down inside a column, or dropped between two cards of another column, with an insertion line and edge auto-scroll; the card menu has Move up, Move down, Move to top and Move to bottom for keyboard and touch, with focus kept on the card and a screen-reader announcement. The order is the table's own manual order, written as the line order of the `.table.md` file (no file format change). In the live room each row carries a fractional key (`$rank`), so a move changes one value: concurrent cell edits of the moved card survive, two people moving one card never duplicate it, and Undo reverts only your move. A view with a sort keeps moves between columns and turns reordering off with a hint. REST `PATCH /api/tables/:pageId/rows/:rowId` accepts `move` (`{ before }`, `{ after }`, `start`, `end`), alone or with `values`; MCP gets `folio_table_move_row` (58 tools). A browser tab opened before this update stays connected to a table read-only on the server (edits made in it are dropped; reload to edit).
- **Artifacts can work on live Folio data, with the reader's consent.** An artifact published with `capabilities: ["folio"]` gets `window.folio`. `page(docId)`, `table(tableId)` and `comments(pageId)` read a document, a table or a page's comments after the reader allows that source; the permission lasts until the reader leaves the page. `setCell`, `commentCell`, `reply` and `append` change data only after a confirmation that shows the change (text up to 500 characters). The reader's own access rights apply, and share links and public sites get no data. Any artifact can also call `window.folio.ask(message)` on a click to open a new Folio AI chat with that message (up to 900 characters) after the reader confirms it. Video: [Claude, Cursor and Codex artifacts in one shared Folio space](https://youtu.be/rcAbTJWn2Js).
- **Artifacts from Codex, Gemini and Google One are labelled as such**, next to Claude and Cursor. MCP `publish_artifact` takes the origins `codex`, `gemini` and `google-one`, and the import dialog has a **Source** field.
- The Codex plugin includes [folio-artifacts](skills/folio-artifacts/SKILL.md) for building and publishing interactive HTML pages through MCP.

### Changed

- The property name field now searches a scrollable list with the type and page count beside each name. You can still enter a new name.

- **Startup takes a boot lock** (#39). Processes starting on the same database and schema (a rolling update, a restart loop, replicas) now take turns for migrations, space registration, the SSO environment sync and the one-shot JSON import, through a PostgreSQL advisory lock. A process that waits more than 120 s stops with a `boot lock timed out` error. `tsx db/migrate.ts` takes the same lock. Page indexing still runs after the server starts listening, outside the lock.

### Fixed

- A git lock file left by a killed process (`.git/index.lock` and the like) no longer stops a space's commits and sync for good. Folio moves it to `.git/folio-stale-locks` at start and before a sync, once it is 15 minutes old and no git process is working there; the edits accumulated meanwhile go into the next commit. On shutdown Folio stops a still running git cleanly.
- The compare and review views show a few changes far apart in a very long page instead of "too large" (from #109).
- Accepting a proposed new page writes it with its text in one step: a failed write no longer leaves an empty page behind, and a journal day created at the same moment is not duplicated as `<date>-2` (from #108).
- "Report a problem" says that the report goes to the people who run this Folio, into their own Sentry project. It named the Folio team, which does not receive these reports (reported in #102).
- The confirmation before a space becomes private no longer lists people who keep access through a group among those who lose it, and its text says that access through a group counts (reported in #100).
- A table filter "is me" on a person column shows the rows of the signed-in person. In the browser the table was always empty, and Markdown and YAML exports compared the email address instead of the username (reported in #98).
- **Accepting a proposal no longer overwrites text typed at the same moment.** The write is refused with `409` and the proposal stays open, for a page and for a journal day that already exists (appending now also keeps text that had not reached the file yet). A proposal that its author replaces while you are reading it is not decided in its place: the web app sends the optional `proposalRevision` of the proposal's detail with its decision; API clients that omit it work as before (reported in #92).
- A page is no longer read as empty over REST and MCP, or written to, while its editing session is still loading (reported in #92).
- A NUL character in a title, a space name, page text, table or form content, properties or an icon is refused with `400` before anything is written. Before, a page could be left behind without a working index entry (reported in #92).
- **Check before you update: Folio now creates a Git repository and a first commit in every local folder of `data/repos` that has none.** Look for secrets and large files in such folders first, and list them in a `.gitignore`: they would stay in the history and go to a remote connected later. A folder without a Git repository placed in `data/repos` (an Obsidian vault, say) gets one at startup, with a first commit of its files, so edits are committed and page history works. Spaces registered this way earlier are repaired; spaces with a remote and existing repositories are left alone; repositories nested inside are skipped. The first commit holds every file Git does not ignore. In the new repository the usual secret files are excluded at any depth: `.env*` (except `.env.example`), `*.pem`, `*.key` (Keynote presentations too), `*.p12`, `*.pfx`, `.npmrc`, `.netrc`, `id_rsa`, `id_ed25519` and `.obsidian/plugins/*/data.json`. A first start that was interrupted is finished by the next one. A `.git` that leads nowhere and a nested repository that keeps new files out are named in the log. Review the folder and add a `.gitignore` before the start (reported in #92).
- CSV and TSV import through the API ticks a checkbox for `TRUE`, `Yes` and the same words in the interface languages. Before, only `[x]` counted, and every other value was imported as unchecked (reported in #96).
- Spanish, Brazilian Portuguese, French, Japanese and Korean no longer show English in the "Connect a git repository" confirmation, the ZIP export hint and three access and audit log entries added in 0.4.14 (reported in #94).
- Pinned table headers stay visible while the page scrolls in both Reading and Live edit. Hover over the pin or focus it with the keyboard for an explanation.
- Reading hides table settings immediately after a paragraph or list, including on existing pages.
- Selecting part of a TODO label keeps the label intact and the surrounding text in place.

- Changes that take the space lock (page moves, trash restores and purges, tag renames and others) are serialized in the server process even without Redis. Before, they ran unlocked when Redis was absent or unreachable; now a caller that waits too long gets `503` and its change is not applied.
- **Uploads and whiteboards are written atomically** (#39). The local asset store, repository-mode image uploads, Git `take-git` conflict resolution, and every whiteboard write (create, copy, subtree copy, Confluence import) go through a temporary file and a rename, so a full disk or a crash leaves the previous file or none, never a truncated one. A truncated file left in the asset store by an earlier crash is replaced on the next upload of the same bytes instead of being kept. Two uploads of the same image name at the same time now get two files (`name.png`, `name-2.png`) instead of one overwriting the other.

## [0.4.14] - 2026-12-20

Security release. Fixes the space export and page-restriction gaps reported privately in [GHSA-hpw7-245x-2g7p](https://github.com/evergreen-it-dev/folio/security/advisories/GHSA-hpw7-245x-2g7p) and [GHSA-f4q8-h67h-x5r2](https://github.com/evergreen-it-dev/folio/security/advisories/GHSA-f4q8-h67h-x5r2) by Damien Degois ([@babs](https://github.com/babs)), and adds a Kanban layout for table views (#85 by Damien Degois ([@babs](https://github.com/babs))). Two migrations (076 and 077) run on start.

### Added

- **Kanban layout for data table views** (#85 by Damien Degois ([@babs](https://github.com/babs))). A view can be switched from the grid to a Kanban board grouped by a `status` or a single `select` column: one board column per option, plus one for empty values and one for values no longer in the list. Cards can be dragged between columns (which sets the cell), moved with an accessible card action menu, created in a column with a quick-add, and every change has Undo. Each view keeps its own layout. The view is stored in the table's front matter as `layout: kanban` and `groupBy`, and is omitted when unused. MCP `folio_table_save_view` takes `layout` (`table` or `kanban`) and `groupBy`.

### Security

- **The space ZIP export is for space administrators only, filtered by page access, and audited** ([GHSA-hpw7-245x-2g7p](https://github.com/evergreen-it-dev/folio/security/advisories/GHSA-hpw7-245x-2g7p)). The admin export route used to check only the instance-administrator flag and packed the whole space: private spaces without membership, restricted pages and `.agent/**`. It now needs the administrator role in the space itself (an instance administrator without a role gets `404` and must first give themselves access to the space, which is audited). The archive leaves out pages the exporter cannot read, with their folders, property sidecars and the attachments only those pages use, including a restricted page the scan ignores. Each export is written to the audit log and the space access log as `space.export`, with the number of files and of omitted pages. The menu item is disabled, with a hint, for an instance administrator who is not a space administrator.
- **Page restrictions outlive the index row** ([GHSA-f4q8-h67h-x5r2](https://github.com/evergreen-it-dev/folio/security/advisories/GHSA-f4q8-h67h-x5r2)). Rules and grants of a page are keyed by its id and are no longer deleted when its index row goes away (a full scan that no longer sees the page, a file moved or renamed outside Folio, a git sync that removes and restores it). Before, such a page came back open to every member of the space. Rules are dropped only on a real deletion (the trash copy exists, or the trash is purged) or when the space is deleted (migration 076). While a restricted Markdown page is out of the index, `/files` serves it only to people its rule lets in, and never to share links or public sites.
- **Restricted pages never go to a space's git remote** ([GHSA-f4q8-h67h-x5r2](https://github.com/evergreen-it-dev/folio/security/advisories/GHSA-f4q8-h67h-x5r2)). They live only on the Folio server: restricted pages and everything below them, their sidecars and the attachments only they use are kept out of commits and pushes (migration 077). `POST /api/spaces/:space/connect-git` now needs an instance administrator, pushes one fresh root commit of the filtered tree (the local history is kept in `refs/folio/pre-connect`), and is audited as `space.git_connected`; the connect dialog shows how many restricted pages stay on the server. A push first checks the unpushed commits, and commits that ever held a restricted file are squashed onto the remote branch (the old tip stays local in `refs/folio/pre-squash/*`), otherwise the push is refused. What administrators will notice:
  - A page that becomes restricted stops being pushed and its git history ends there; versions already on the remote stay there. Changing a page's access triggers a commit.
  - An attachment shared with an open page stays in git.
  - If the remote has a file at the path of a restricted page, the remote file keeps the path and the restricted page is renamed with a `-restricted` suffix (audited as `git.restricted_renamed`).
  - Merge and "Take the version from Git" set local restricted files aside instead of letting git overwrite them.
- **Git conflict resolution and the conflict list respect page access** ([GHSA-f4q8-h67h-x5r2](https://github.com/evergreen-it-dev/folio/security/advisories/GHSA-f4q8-h67h-x5r2)). `resolve-conflict` (take-git, keep-mine, keep-page) needs the editor role on the page itself and answers `404` for a page the caller cannot read, checked again under the git lock; a file the index does not know (an attachment) follows the `/files` rule, and deleting such a file stays with a space administrator. The space conflict list leaves out conflicts on pages and attachments the viewer cannot read, path and title included.
- **Form submit refuses a Teams session from a foreign Origin** ([GHSA-f4q8-h67h-x5r2](https://github.com/evergreen-it-dev/folio/security/advisories/GHSA-f4q8-h67h-x5r2)). `POST /api/forms/:id/submit` runs outside the protected scope and now applies the same Teams cross-origin check as the rest of the API.

### Fixed

- Resolving a conflict with "delete page" on an indexed page no longer removes the path a second time after the page was moved to the trash.

## [0.4.13] - 2026-12-20

Opt-in external OIDC / RFC 9068 Bearer JWT authentication on `/mcp` (#81 by Damien Degois ([@babs](https://github.com/babs)), closes #80). Off by default, no migrations.

### Added

- **External OIDC / RFC 9068 Bearer JWT authentication on `/mcp`.** When `FOLIO_MCP_JWT_ISSUER` and `FOLIO_MCP_JWT_AUDIENCE` are set, `/mcp` accepts asymmetric JWT access tokens issued by an external identity provider (for deployments behind an external OAuth 2.1 proxy) alongside PATs and Folio's built-in OAuth tokens. They work on `/mcp` only, never on `/api/*`.
  - Verification: signature against the issuer's JWKS (auto-discovered or `FOLIO_MCP_JWT_JWKS_URI`; cached 10 minutes, a removed key stops verifying at the next fetch, keys fetched in the last 6 hours survive an IdP outage), exact `iss`, `aud` and `exp`, optional `FOLIO_MCP_JWT_ALLOWED_CLIENTS` pinning of `azp` / `client_id` (required for Google). ID tokens are refused (`typ` `at+jwt`, or a plain `JWT` without `nonce` / `at_hash`). Discovery and JWKS requests refuse cloud metadata and link-local addresses at connect time.
  - Users: mapped through `user_identities(issuer, subject)` of an enabled OIDC provider (`FOLIO_MCP_JWT_SUBJECT_CLAIM`, default `sub`; mutable claims such as `email` are refused at startup). Opt-in `FOLIO_MCP_JWT_EMAIL_MATCH=true` with `FOLIO_MCP_JWT_ALLOWED_DOMAINS` works like SSO account linking: verified email, an OIDC provider for the issuer in the SSO settings, the first match links the subject and writes an `auth.sso_link` audit entry, a different subject with the same email is refused afterwards, and instance admins are never matched by email. `FOLIO_MCP_JWT_ALLOWED_DOMAINS` also gates the identity path. Accounts are never created.
  - Scopes: a `scope` / `scp` claim must contain `read` or `write` (optionally `folio:` / `mcp:` prefixed) and a read-only token cannot write; a token with no scope claim keeps `read` and `write`. Folio RBAC and review mode apply either way.
  - Responses: `403` without `WWW-Authenticate` for a missing, disabled or scope-less account (no re-authentication loop), `401` with `Bearer error="invalid_token"` for an invalid token, `503` when the IdP is unreachable beyond the stale-key window. Boolean settings fail startup on typos.

## [0.4.12] - 2026-12-19

Personal settings under Account, spaces and pages no longer revealed to people without access, ordered page and table saves, and a safer form submit. Two migrations (074 and 075) run on start.

### Changed

- **The main read and write routes no longer reveal whether a space or page exists to someone who cannot read it** (#78 by Damien Degois ([@babs](https://github.com/babs)), following #57). A caller with no role in a space or on a page now gets `404` from the REST API and `/collab` instead of `403`, the same answer as for an unknown id; `403` stays for a caller who has a role that is too low for the action. This is not a complete hiding of existence: creating a space, a client-chosen page id and a scan of a pushed file still show some collisions (see "Existence of spaces and pages" in the limitations). This includes an instance administrator without a role in the space: they are told "not found" like everyone (as MCP already did), and the screen offers "Give myself access" on a page and no space-level "Request access". What integrators will notice:
  - `POST /api/access-requests` answers `202 { "ok": true }` without the request object (no `spaceName`, `pageTitle` or `id`) for an unknown, a private or an already pending target, and `409` only when the caller already has access. It is limited to 10 requests per user in 15 minutes (per server process).
  - `POST /api/access/bulk` takes at most 100 changes (`400` above that; the web app splits larger batches), and a row for a space that does not exist or that the caller cannot see gets one error text, `space not found or not administered`.
  - `GET /api/pages/:id/my-role` answers `200 { "role": null }` for an unknown and for a hidden page.
  - `POST /api/import/confluence` takes `targetSpaceMode: "existing" | "new"` (the web app sends it). **Deprecated:** a request without `targetSpaceMode` keeps working in this release, but when the target space exists and the caller cannot see it, the import silently creates `<name>-2` instead of refusing. Send `targetSpaceMode`; the legacy mode will be removed.
  - `GET /api/pages/:id/access-request` always answers `{ "pending": false }`. `POST /api/access-requests` with a `pageId` from a caller with no role in the space answers `202` and does nothing (it was `400`).
  - `WS /collab/:pageId` resolves access before looking at the page: an anonymous connection to an unknown page gets `401` (it was `404`), and `400` for a page that is not a Yjs document comes only after access is established.
  - `POST /api/pages` takes a client `id` only as a ULID created after 2026-09-01 and at most a week ahead of the server's clock; any other id is refused with `400 id must be a ULID`, the same as a malformed one, so ids derived from a space and a path can no longer be tried. For a well-formed id inside that window the route still answers `409` for a taken id and `201` for a free one, an id known from an old link included; knowing an id grants no read access. The web app's offline creation and the Teams composer mint such ids, so nothing changes for them; a device whose clock is far off leaves the page local, marked failed, and nothing is lost. `kind`, `fileStem`, title and folder problems are refused with `400` before the id is looked at.
  - A signed-in person with no access to a public form's page can submit it through a share link of that form (recorded as the link's guest).
  - `GET /files/:space/*` answers `{ "error": "file not found" }` for a hidden page or attachment, and `POST /api/forms/:id/submit` answers `404` instead of `403` for a caller with no role.
  - A page paused after a `404`/`410` during offline sync is no longer hidden from the sync panel: it is listed with Retry and Discard (Discard asks for confirmation), and the local edits are only dropped by that action.

- **Personal settings are grouped under Account in the user menu.** The menu now opens with an **Account** section holding **Personal settings…**, API tokens, Git access and the AI settings (the Tools heading is gone), and Import from Confluence is separated from it for members who do not see Administration (#77 by Damien Degois ([@babs](https://github.com/babs))). A one-time hint next to the user menu button tells everyone where their settings went; it goes away with "Got it", Esc or when the menu is opened, and is not shown in the Teams tab.

### Security

- Submitting a form now requires access to the form's page, not only to its space. Before, a space member could submit to a form on a page restricted from them, or under `.agent/`, and the answer was written to the form's table.

### Fixed

- Saving a page or a data table is now ordered, so a save cut by a database failure, before, during or after the file write, keeps its latest text on the next open instead of taking its own file for an outside edit. The file of a data table is also written atomically and a failed table save is retried, as for pages (migration 074). Two saves of one page no longer run at once, a page reopened while it is still closing waits for its last save, and taking the version from Git no longer lets a pending save write the old text back. This is #79 by Damien Degois ([@babs](https://github.com/babs)), stage 1 item 1 of #39, with these follow-ups:
  - Taking the version from Git, and the merge of a sync, are safe against a tab closing meanwhile: the closing page no longer writes its old text over the new file.
  - When the database is down as a page closes, its last text is kept in memory, resumed when the page is opened again, and saved as soon as the database is back. Before, it was lost, or the older file replaced it.
  - A page whose save was cut by its index update gets its title and search text fixed when it is opened again, and a data table whose file does not parse keeps its latest edits in the stored state.
  - Database queries now time out after 60 seconds (`DB_STATEMENT_TIMEOUT_MS`, 0 turns it off; migrations are exempt), and waiting for a page that is closing is bounded to 15 seconds, so one stuck query no longer leaves a page that cannot be opened or a sync that never ends.
  - The rooms of a page are now ordered in the database (migration 075): a save that reaches PostgreSQL late, from a closing page whose query hung, can no longer put older text over what a later session saved.
  - A page that failed to open no longer stays as an empty open page.
  - A page that is still saving as its editor closes answers "try again in a moment" (503 with Retry-After) instead of being retried by the app; the text is translated into the seven languages. On shutdown the server gives unsaved page text one more try, and whiteboards follow the same rule as pages while a reset or a sync merge runs.
  - A page whose text starts with `---` and has no front matter yet is no longer damaged when the first front matter is written, offline-created pages included.
- A sync whose merge could not be applied to a page that stays open (reading the merged file from Git failed) no longer lets that page write its old text over the merge: the file keeps the remote change, the local text is kept in a backup, the sync reports an error, and the next save or sync applies the merge so both changes are there. Pages, data tables and whiteboards alike.

## [0.4.11] - 2026-12-18

The journal (daily notes), zoom and full screen for Mermaid diagrams, four new MCP tools, a default mode for new pages, and one active assistant run per conversation. Three migrations (071 to 073) run on start.

### Added

- **Zoom, pan and full screen for Mermaid diagrams.** In Reading mode and in Live edit a diagram can be zoomed with Ctrl/⌘ + wheel, pinch or the toolbar buttons, dragged to pan, fitted back with the percentage button, copied as source and opened in a full-screen viewer (Escape closes it). The toolbar stays visible on touch screens and is left out of print. Based on #71 by Damien Degois ([@babs](https://github.com/babs)).
- **MCP tools `delete_page`, `rename_page`, `create_space` and `resolve_comment`** (57 tools now; #74 by Damien Degois (@babs), closes #73). `delete_page(id, includeChildren?)` moves a page to the trash (subpages need `includeChildren: true`; refused on the space root, when any page of the subtree is not editable by the caller, and in review mode; asks for approval in hardened Agent runs). `rename_page(id, title | slug)` changes either the title (refused on the space root and PDF/Office pages; updates an auto-derived document slug) or the slug (rewriting incoming links in one commit); the per-kind rename logic is now shared by `POST /api/pages/:id/rename`, personal undo (fixing artifact rename undo) and MCP. `create_space(name)` creates an empty space with starter templates in the caller's language and makes them admin (disabled in demo mode and in space-confined runs, and never offered to the built-in assistant). `resolve_comment(threadId, status)` resolves or reopens a comment thread for the thread starter or a page editor.
- **Default mode for new pages.** A page you have just made with "+" or from a template can open in **Live edit** or **Source** instead of read-only Reading, with the editor focused and the placeholder title selected, so typing replaces it (in Source the selection is the title text after `# `). The instance default is `FOLIO_NEW_PAGE_MODE` (`reading`, `live` or `source`; `reading` when unset, an invalid value logs a warning and uses `reading`); a space administrator can override it per space in the space menu, **Default mode for new pages…** (`PATCH /api/spaces/:space/new-page-mode`; the override and the effective mode are in `SpaceInfo`, the instance default in `/api/config`). A duplicate, a copy, the welcome wizard, the agent section, and pages made by agents, MCP or import are not affected, and a link, a bookmark or a reload always opens a page in Reading. The setting comes back with a space restored from the trash. Based on #55 by Marek ([@marekhanzlik](https://github.com/marekhanzlik)).
- **Journal (daily notes)**, per space and off by default (public issue #67). A space administrator turns it on in the space menu under **Journal…**, chooses the folder (default `journal`) and, if wanted, one of the space's page templates. The day page of a date is `<folder>/YYYY-MM-DD.md`, titled with the date. The sidebar then shows **Today**, which opens today's page and creates it when it is missing, and a month calendar beside it: days with a page are marked, today is ringed, a click opens a day (an editor creates it, a viewer only opens existing ones); the grid works with the arrow keys, Home, End, Page Up and Page Down. The date is the person's local date. A new page is made from the template with `{{date}}` (the day opened), `{{author}}` and `{{title}}` filled in, or starts as the date heading. `GET /api/spaces/:space/journal?from=&to=` lists the existing days (viewer); `POST /api/spaces/:space/journal/:date` gets or creates the day page (editor; the same page for everyone, also for simultaneous calls); both answer 400 while the journal is off. The new MCP tool `journal_day` gives an agent today's page, or the page of a given date, creating it; the agent then adds to it with `read_page` and `update_page`. In a space set to review mode the tool proposes a missing day page like `create_page`, and an API token cannot create it over REST. A day whose page is in the trash cannot be created again until it is restored (409). Deleting a space puts the setting in the trash and restoring it brings it back. A right click on the **Today** row, or its **⋯** button, opens a menu: Open today, Calendar and, for a space administrator, Journal settings… and Turn off journal (after a confirmation; the day pages stay as ordinary pages).

### Fixed

- A scan that writes an `id` into a document or a board without one now stores the file's mtime and size after the write, so the next start no longer reads every such file again (hundreds of seconds for 10 000 pages on a network filesystem), and the stamped ids are committed at once as Folio on start and when a space is created from a repository, instead of landing in the next commit under the name of whoever edited last. Reported by Damien Degois ([@babs](https://github.com/babs)) in #39.
- Two messages sent at once into one assistant conversation no longer start two assistant runs: there is one active run per conversation, enforced by the database, and the second message is refused as "already processing". A run whose server died is released once its heartbeat goes stale (about two minutes), and a stopping server stops its runs and keeps what they had written. A message and its run are saved together, and so are an answer and the end of its run, so a crash cannot leave one without the other (migration 073). This is stage 1, item 7 of the plan for running several replicas (#39).

## [0.4.10] - 2026-12-17

Mostly fixes: git tokens and the editor. Several of them come from outside contributors (see the entries).

### Added

- **Replace access token** in the space menu (space administrators): sets a new https token for a space that already has a repository, so an expired token can be rotated and a space restored as `<slug>-restored` can sync with a private remote again. `PUT /api/spaces/:space/git/token` (browser session only; an API token gets 403) checks with a dry-run push, which writes nothing, that the token can push to the repository before saving it: if that fails (token refused or repository unreachable), it answers 400 and the current token stays. An empty token removes it; a space without a repository or with an SSH repository answers 400. Contributed by Damien Degois ([@babs](https://github.com/babs), #64).
- **Anonymous answers on a form's share dialog.** The share dialog of a form has an **Accept answers without signing in** switch (the form's own public flag); creating the first link on a closed form turns it on. A guest who opens a form that cannot take anonymous answers sees a notice and a disabled Submit button up front, instead of a refusal after filling it in, and the refusals are translated. A signed-in member who opens the form's share link is no longer told the form is closed.
- **Table of contents, Notes and TODO on shared and public pages.** A page opened through a share link or on a public site has the same outline panel as in the app: a table of contents indented by heading level, and the Notes and TODO sections of the page.
- **A compact link card in Microsoft Teams** for every Folio link: title, where the page is and when it changed on a few lines, a short snippet of the text, in a small card instead of a large one. Share links and public-site links also show the page's preview image on top (the card of an internal page has none, because Teams could not load an image that needs a Folio sign-in). The Folio tab's picker opens on the last space used and lists its recent pages.

### Changed

- The "we updated the design" hints no longer appear.

### Fixed

- A git remote that answers a redirect to another host no longer receives the access token. Authenticated git operations (clone, fetch, push, the token check, branch probes with a token) do not follow redirects, and the credential helper answers only for the host of the repository's own URL. A repository that moved to another address on the same host now fails with git's redirect error until its URL is updated. Git's own credential helpers (the OS keychain, `credential.helper` from the host's git config) no longer see Folio's tokens either: authenticated operations run with the helper list reset (Damien Degois, #64).
- A repository URL with a username or password (`https://user:token@host/x.git`) is no longer shown to every member of the space or written into error messages: the sidebar menu, the space API and `last_error` show the URL without the credentials. Creating a space from such a URL, connecting one, and probing branches with it are refused with 400 (put the token in the token field). Spaces already stored with such a URL keep syncing as before.
- On a public site, a link to another page in the text carries the page's public address, so copying the link or opening it in a new window opens the page instead of a 404 (reported in #66).
- Below 1100px (a narrow screen) the show/hide panel button in the editor chrome is hidden. It only toggles the docked outline, which is not on screen at that width, so the click did nothing. The floating outline button opens the outline and is hidden while that drawer is open. Contributed by Yuriy Stryzhak ([@yuriy-stryzhak](https://github.com/yuriy-stryzhak), #53).
- On a phone the sidebar drawer has a close button beside its top row, the same size as a dialog's close button. The dimmed backdrop and Escape still close it.
- Dialogs, including Folio AI settings, open above the Folio AI chat, so the settings are no longer hidden behind it on a narrow screen.
- The tree no longer offers Move, Change slug or Duplicate on a space's home page, and no longer lets you drag it: the server refuses all three. A refused action is hidden on a space's root row (Damien Degois, #60).
- The TODO assignee filter in the outline is readable in the dark theme: its options take the colour of the select instead of near-black text on a dark background (Damien Degois, #61).
- A refused `connect-git` (space already connected, non-empty or unreachable repository) no longer removes the git token the space already had. The token sent with the request is saved only once the space is connected, and a `connect-git` without a token removes a token left under the space's slug instead of sending it to the new repository.
- Reading a form no longer writes to it. When its paired table has moved or changed slug, `read_page`, a submission and the form page shown to a viewer, a share-link guest or a public-site visitor leave the form file unchanged. An editor opening the form in the web app or `update_form` still fixes the stored `table:` path; `GET /api/forms/:id/table` with an API token no longer does (Damien Degois, #62). The etag `read_page` returns is accepted by the next `update_form` instead of failing once with a conflict. `read_page` returns `form.table.id: null` when the reader may not read the paired table.
- A database connection lost during a transaction fails that one request instead of stopping the server. A PostgreSQL restart or failover, `idle_in_transaction_session_timeout` or an administrator ending the session used to exit the process. The server discards the broken connection and the next query opens a new one (Damien Degois, #59).
- At startup, the server no longer registers an empty directory under `data/repos` as a space, nor a directory whose name starts with a dot. A crash during space creation can leave an empty directory. The server logs a warning and leaves it in place. A folder dropped into `data/repos` under any other name, such as an Obsidian vault with spaces or capital letters in its name, is still registered (Damien Degois, #59).
- A space restored from the trash comes back in the agent mode it had (**Send edits for review** or direct), also when it is restored as `<slug>-restored`. A space deleted before this version still comes back in direct mode (Damien Degois, #58).
- At startup, trash files left by older versions without a trash record are no longer filed under a newer space of the same name when their own space was deleted after them: the files stay on disk, a warning names them, and the new space's administrators neither see nor restore them. Entries are still recorded after a database loss or a re-registration of spaces, and a deleted whole space is still recorded (Damien Degois, #58).
- A page title typed directly in the editor stays as typed (Marek, [@marekhanzlik](https://github.com/marekhanzlik), #56). Before, a refetch while the title was cleared or retyped wrote the old title under the caret, in this tab or in a collaborator's, and broke the edit. The server's title now goes back into the text only when it has no H1 at all (and into an empty `# ` when the page is opened), as an insertion that leaves concurrent typing and Undo intact. A title that renames the file also no longer rebuilds the editor under the person typing it.
- On a page whose only content is its title, Ctrl+A and typing now replaces the title instead of keeping the old one and turning the typed text into the first paragraph. This made a freshly created page's title impossible to change that way.
- Clicking into the title and typing works again. The properties panel under the title sat on the H1's line break, so every keystroke in the title was read back from the DOM without that break, looked like a replacement of the rest of the page and was refused by the H1 guard. The panel is now anchored on the next line and still draws directly under the title.
- Typing in front of the title's `#` marker, as Source view shows it, keeps one marker: the text becomes the start of the title instead of adding a second `#` to the line. Backspace on the blank after `#` restores the blank instead of duplicating the marker.
- Ctrl+A and typing on a page with a body keeps the title and puts the typed text in place of the body on one line; a line break used to appear after the first character. Japanese and other IME input over such a selection (on a page that is only its title or whose body is one line), or in front of the `#` marker in Source view, no longer doubles the first character.
- On a form's page, `update_form` and `create_form` no longer reveal the id of the paired table to an editor who cannot read that table.
- A table's pickers open above dialogs, and the sidebar drawer keeps keyboard focus when the tree redraws.
- Backspace and Delete no longer glue text onto a table, and no longer put it above a horizontal rule.
- Bold, italic, strikethrough and code markers stay flush against the text when it is read back from pasted HTML or a table cell, so `** x **` is no longer written. Bold on a broken `**x **` pair removes it, bold next to bold extends it instead of writing four asterisks, and **Clear formatting** and the Bold and Italic buttons repair runs of four or more asterisks around text.
- **Clear formatting** turns a whole heading or quote back into a paragraph and removes links. In live mode, backslash escapes are folded away.
- Pasting from ChatGPT gives clean Markdown: tight lists, fenced code, one bold pair and as few escapes as possible.
- Pasting a block (a table, a list, a code fence) on an empty line keeps one blank line on each side.
- The outline indents the table of contents by the heading's real level.

## [0.4.9] - 2026-12-13

Security release. Fixes the authorization gaps reported privately in [GHSA-q7mj-rv5j-pw2m](https://github.com/evergreen-it-dev/folio/security/advisories/GHSA-q7mj-rv5j-pw2m) by Damien Degois ([@babs](https://github.com/babs)).

### Added

- Spanish (Español), Brazilian Portuguese (Português) and French (Français) interfaces: the web interface, offline reader, server-generated text, emoji search and editor aliases, palette names, writing-rules feedback and the whiteboard toolbar. All three can be selected and saved (migration 069) without changing existing language preferences or defaults. The translations are machine-made; fixes from native speakers are welcome.
- Japanese interface (日本語): the web interface, offline reader, server-generated text, emoji search and editor aliases, palette names, writing-rules feedback and the whiteboard toolbar. Japanese can be selected and saved (migration 068) without changing existing language preferences or defaults.
- The README in Ukrainian, Japanese, Korean, Spanish, Brazilian Portuguese and French (`README.uk.md`, `README.ja.md`, `README.ko.md`, `README.es.md`, `README.pt-BR.md`, `README.fr.md`): a shorter version of the English README, linked from the top of it.
- Whiteboards: right-click a shape to see who added it, who last edited it and who reacted to it.

### Changed

- **Review mode covers API-token writes over REST.** In a space set to **Send edits for review**, a token's REST write answers 403, except comments, an empty document from `POST /api/pages`, a page from a template, `make-template`, `POST /api/spaces/:space/sync`, page and space timers and an artifact's saved state. `PUT /api/pages/:id` with Markdown alone still becomes a proposal; with `icon`, `cover` or `order` it is refused. Copying a page into such a space, restoring, purging or emptying its trash, resolving a git conflict, submitting a form and importing from Confluence into it are refused to a token too. The review refusal is given only for a target the token can see. Browser sessions are unchanged.
- A space's agent mode, git connection, reset to the remote, scan settings and export settings change from a browser session only: `PATCH /api/spaces/:space/agent-settings`, `POST …/connect-git`, `POST …/git/reset-to-remote`, `PATCH …/scan-settings` and `PUT …/export-settings` answer 403 to an API token. `PUT …/asset-mode` still takes a token.
- The trash through an API token covers only the spaces the token's owner administers, for an instance administrator too. Deleted spaces are listed, restored and purged from a browser session only, and `DELETE /api/trash` with a token must name `?space=` (400 without).
- Submitting a form with an API token needs the `write` scope.
- Resolving a git conflict with an API token needs an editor role in the space; an instance administrator's token without one gets 403. Deleting a page through a conflict resolution needs the same rights as an ordinary deletion, so an instance administrator with no role on the page gets 403. Choosing "delete" for a conflicted file that is not an indexed page needs a space administrator (an API token: an administrator membership in the space, not just an instance administrator account); an editor gets 403 and the conflict stays unresolved.
- A page title is one line. `POST /api/pages`, `POST /api/pages/from-template`, `POST /api/pages/:id/make-template`, `POST /api/spaces/:space/templates` and `POST /api/pages/:id/rename` answer 400 for a title with a line break inside it; elsewhere (MCP, duplicate, the `{{title}}` and `{{author}}` template values) a line break is written as a space.

### Fixed

- The language picker in personal settings and on the login screen wraps onto a second row instead of breaking 日本語 and 한국어 into one letter per line, and no longer runs off narrow screens.
- Search finds Japanese, Korean and Chinese words inside a sentence: 検索 and ページ in 「日本語のページを検索する」, 위키 in 위키를, Latin words next to Japanese text, and a short word in a title. Text in these scripts is now indexed one character at a time and a query is matched as a run of neighbouring characters. Migration `070_cjk_search.sql` re-indexes the existing pages that contain such text at startup; Latin and Cyrillic search is unchanged.
- The server answers 400 to deleting a space's home page, and the tree offers neither Delete nor Make template on that page. A space is deleted from the Spaces tab of the administration, by an instance administrator.
- Deleting a page needs an editor role on every page it takes along: with a subpage the caller cannot edit or cannot see, it answers 403 and nothing moves, for space administrators too. Undoing a page creation follows the same rule.
- A new space whose name was used by a deleted space gets `<slug>-2` while the trash holds anything of the deleted one, and a space restored as `<slug>-restored` skips such slugs. A deleted space's trash entry is shown to an instance administrator and to the administrators it had. Git tokens stay with their space. Two spaces created at once under one name each get their own directory.
- Purging a deleted space from the trash (one entry, empty trash or the retention purge) also purges the page entries trashed before the space was deleted, so its name is not reserved forever and a new space of that name gets the plain slug again. An entry whose files cannot be removed is kept.
- A deletion records the trash entry before moving the files, and puts them back if the move fails. Emptying the trash and the retention purge remove a page's children folder with the page, and keep an entry listed while its files cannot be removed.
- Review mode over MCP: a space or page the caller cannot see answers "not found", as in direct mode. A database error while resolving the page fails the call.
- Renaming a form renames its paired table only when the caller is editor on that table; otherwise only the form changes. Undoing a form rename follows the same rule.
- Confluence import checks the URL and the credential before it creates a space, and saves the credential only once every check has passed.
- Folio AI: text before and after a tool call no longer runs together.
- Two headings no longer get the same anchor when one heading's text already ends in a number the duplicate counter would use (`Step`, `Step`, `Step 2` used to give `step`, `step-2`, `step-2`): links to `#step-2` and `[[page#Step 2]]` now reach the heading they name, in the reading view, the outline and the server's link index alike.
- MCP clients that check a tool's result against its output schema, such as the TypeScript SDK client, no longer reject `read_page`, `resolve_folio_url` and `update_page` on a page with `owner`, `verified` or `review_by`, or the results of `create_template`, `save_page_as_template` and `create_page_from_template` (reported in #49).
- Link preview pictures of documents and boards draw Korean, Chinese and Japanese text instead of empty boxes. In a document, a bold line with such text stays bold (reported in #50).

## [0.4.8] - 2026-12-05

### Added

- An **OpenAI-compatible provider** for Folio AI: connect any server that answers `POST /chat/completions` (OpenRouter, Ollama, vLLM, LM Studio, the OpenAI API) with a base URL, an optional key and a list of models. A connection can be personal, for one space or for the whole instance, or come from `OPENAI_COMPAT_BASE_URL`, `OPENAI_COMPAT_MODELS` and `OPENAI_COMPAT_API_KEY`; the settings can load the model list from the server. Instance administrators may use any http or https address, local ones included; space administrators and personal connections only public https addresses; cloud metadata addresses are refused for everyone, when the connection is saved and before every request. A run that goes through a space connection can only see that space, because the space administrator chose the address. The panel shows "model · via host" next to a reply. Run content (messages, page text, tool results) is sent to that address. Migration `067_assistant_openai_provider.sql` runs at startup.
- A **hardened agent mode** for models that do not bring their own safety harness (MiniMax and OpenAI-compatible models; Claude and Cursor are unchanged). Tool results reach the model as marked data, text that looks like an injected instruction is flagged, a run that repeats the same call or alternates between two calls gets a hint and then loses its tools, keys and tokens in tool results are masked, and Agent mode gets 25 turns instead of 40.
- **Approval before deleting.** In hardened mode, Agent mode asks before it runs a delete tool (deleting table rows, columns or views, for example): the panel shows what is about to happen and waits for Allow or Deny. No answer for 10 minutes, a stopped run or a finished run counts as a refusal.
- Table cells **write as you type**: the Markdown table is updated on every keystroke instead of when you leave the cell, and only the characters that changed are written. Two people in different cells of one table no longer disturb each other.
- Pictures, an emoji grid (from the cell's slash menu), a status badge popover, an image panel, and editing or removing a link now work inside table cells. An open cell shows its images, and the link card appears when you hover a link in a cell.
- Korean interface translations, including the offline reader, server-generated text, emoji search and editor aliases, contributed by @adsd2004 (#43). Korean can be selected and saved without changing existing language preferences or defaults; PDF export includes the required CJK fonts.
- Folio is in the official Dokploy template catalog: in Dokploy choose Create Service > Template > Folio ([`deploy/dokploy`](deploy/dokploy/)).
- A clear button on the side-by-side compare pill.
- Microsoft Teams: link previews show a page thumbnail and render document tables; a Folio tab can be added to a Teams team or chat, with single sign-on through Microsoft Entra; a person can insert a Folio card from the message box. Connecting a person's Folio account needs `FOLIO_TEAMS_APP_PASSWORD` (see [docs/CHAT-PREVIEWS.md](docs/CHAT-PREVIEWS.md)).

### Changed

- **MiniMax is on by default.** Set `FOLIO_MINIMAX_ENABLED=0` to switch it off. If a `MINIMAX_API_KEY` was left in the environment from the time MiniMax was off, it is now an active key: remove it or switch the provider off.
- A table in Markdown is rewritten only on the lines that differ, so a table edit leaves the rest of the table byte for byte as it was.

### Fixed

- The editor, after a random click-and-keystroke run: no empty bold, italic or highlight marker pairs are left behind after Backspace, a highlight over code or blank quote lines, or a Bold-then-Italic caret; a blank line that a callout, list or table needs survives a selection edit; Backspace can erase a callout title; block commands inside a code fence insert after it instead of nesting a fence; typing a construct key by key keeps the caret inside it; Tab in a table cell brings the next cell into view.
- Table cells: a collaborator's edit no longer closes an open cell or moves its draft to another cell; escaped pipes and backslashes survive typing; a cell that moved is followed only when the match is unambiguous; popovers in a cell find their text again after a remote edit.
- Moving a page that waits for the space lock no longer renames a stale path, and a write-back no longer re-creates a page file that was moved or deleted.
- The offline sync engine stops retrying a page that the server no longer has.
- The assistant: MiniMax M3.1 Flash works (a reply that only thinks is retried), provider errors are shown in the conversation with the reason, the panel shows the model and host of the open chat, and the approval card scrolls into view.
- Teams tab sign-in is stricter: the Microsoft client id and the instance origin are checked, framing of the app is limited to Teams and Microsoft 365 hosts, and linking a Teams user requires a Microsoft sign-in.

## [0.4.7] - 2026-11-29

### Added

- Comments on selected text inside a table cell: the cell's format bar has the comment button (⌘⌥M), and the commented words are highlighted in the cell.
- A Clear formatting button (⌘\) in the selection bar, the pinned toolbar and the table-cell bar removes bold, italic, underline, strike, code and highlight; links stay.
- The start number of a numbered list can be set: click a list number and choose where the list starts; the rest count on from it.
- ⌘D duplicates the selected lines.
- The find and replace panel (⌘F) matches the app: a match counter, case, regular-expression and whole-word toggles, a replace row, translated labels, and it no longer pushes the toolbar down.
- Pages restricted to named people have their own access flow. A member shut out by the restriction can request access to that page; the request goes to the owner of the restriction (the space admins only when no owner is active), who grants viewer or editor from the notification bell. A Folio admin can give themselves access from the share banner or the "no access" screen: a recorded grant (and a viewer membership if they have no role), shown as `access.self_grant` in the space access log.
- Install kits for home servers: Unraid (container template), Umbrel (app folder) and CasaOS (Compose with app-store metadata), in `deploy/`.
- A language switcher (English and Ukrainian) in the corner of the sign-in and first-run setup screens, so the interface language can be changed before signing in.
- Link cards in the editor: a page link or wiki-link card has an Open button, an e-mail address shows a card with Write, and an external link a card with Open (new tab). ⌘-click (Ctrl-click) opens any link while editing: e-mail in the mail app, everything else in a new tab.
- A collapsible block in Markdown: `> [!toggle]- Title`. It is closed for readers unless written with `+`; `/expand` inserts it; in the editor a click on its chevron or title folds it, in Reading it is a native disclosure. Tables, code, diagrams, images, dividers and the page tree can be inserted inside it (and inside any callout) and are drawn within the frame. Existing `<details>` blocks still render.
- Callouts: click the icon to change the type, click the label to write a title in place; a double click selects the title and a triple click the whole callout. A callout can carry its own emoji and colour (`> [!note|🚀|purple]`), picked right in the type menu.
- One 11-colour palette (grey, brown, orange, yellow, green, teal, blue, indigo, purple, pink, red) for highlights, status badges and callouts, with the same picker everywhere; existing colours keep their look.
- Table cells take headings and quotes (`:h1[…]`–`:h3[…]`, `:quote[…]`), the list start number, and the pinned toolbar's list, code, heading, quote and inline format buttons.
- Page link previews in Reading too, and an Open in new tab button on the card; ⌘/Ctrl-click or a middle click opens a page link in a new tab in Reading.
- The table bar is a + menu (row, column) and a width dropdown, and no longer wraps on narrow tables.

### Changed

- The four callout buttons on the toolbar are one Callout button with a menu (Note, Tip, Important, Warning), each with its own icon and colour; Important and Warning no longer share an icon, the page tree has a clearer icon, and every toolbar button has a tooltip with its shortcut or Markdown.
- The side-by-side compare pill appears large and high-contrast, then settles to its size, and pulses each time a page is added.
- The VPS installer (`deploy/vps/install.sh`) ends with a link to GitHub Discussions for questions and ideas, and a line asking for a star if Folio is useful.
- Dependencies updated: 58 minor and patch releases, jsdom 31, @fastify/multipart 10; CI and image workflows use current GitHub Actions releases.

### Fixed

- Enter at the start of a heading opens a line above it instead of turning the heading into plain text.
- Switching list type converts the whole list under the caret, and selected lines are numbered 1., 2., … instead of all 1.
- A block inserted from a list item (page tree, table, callout, code, divider and others) goes after the list and renders, instead of becoming text inside the item.
- The column resize line covers the table header row too.
- Tab in the last table cell adds a row without jumping the page.
- The pinned toolbar's list, code and inline format buttons act on the focused table cell instead of editing the page below the table; block buttons that cannot go in a cell are disabled there.
- A numbered list restarted at a number other than 1 right under a paragraph stays a list: the blank line Markdown requires is added and kept out of the way in the editor; numbering a selection skips blank lines, and numbered-looking text under a paragraph is numbered from 1.
- Enter at the end of bold or highlighted text in a table cell no longer breaks the markers; turning formatted text into a status badge takes the whole span.
- A selection over highlighted text is visible; link cards open below the link while text is selected, clear of the format bar; Ctrl-click opens links on macOS too.
- A click on a table's frame no longer flips the grid to its Markdown source.
- A selection that crosses or covers a table, diagram or image keeps it drawn and tints it as selected instead of flipping it to Markdown. Toolbar formats on a selection over several blocks change only each block's visible text, never nest or interleave with existing marks, and leave tables and code alone; typing or deleting over such a selection removes a table whole; Esc on a table menu returns focus to the editor.
- Copying selected table cells (shift-click a range, then ⌘C) puts them on the clipboard as a Markdown table under the table's header, or one cell as its text, with a rendered table for other apps; ⌘X also clears them. A Markdown table pasted into text goes in as a table of its own, split from the paragraph around it.
- An image's editor has a Delete button. A pasted image or table shows as an image or a grid at once: it goes on its own lines and the caret lands below it, not on its Markdown.
- Images in table cells: an image pasted or written into a cell shows as an image in the editor and in Reading instead of "!" and a link, and an image file pasted into an open cell is uploaded into it.
- The property type picker in Add property has room around its arrow instead of pressing it against the border.
- A round of editor hardening found by randomised clicking and typing: a triple-clicked heading, list item or callout keeps its marker under Bold, Strike, Highlight, Status, Link or typing; a callout's first line survives the caret, the toolbar and inserts; Backspace or Delete between two callouts or at the end of a quoted line no longer merges them or leaves a visible `>`; double and triple clicks beside a table or in the margin no longer open its Markdown; Cmd+Up no longer lands before a heading's hidden `#`; IME text is no longer doubled after an untitled callout; inserted columns and coloured tables no longer show their metadata line in Reading; and a cell left open in one table is no longer lost when another table adds a row.
- The page link preview opens on the first hover, stays open when the link is clicked, and shows the page at a readable size across the card's width.
- Double-click selects a whole email address, URL, link or wiki-link; in the page title double-click selects a word and triple-click the whole title.
- Folio AI on Cursor no longer fails with "Agent … already exists" when a message is sent while the panel's warm-up is still preparing the agent, for example right after switching between Ask and Agent.
- Ordered lists in table cells keep their starting number in Reading and after a cell edit (thanks @adsd2004, #21).
- The image editor closes on an outside press, on scroll, or when its image is removed, instead of staying open over the page (thanks @adsd2004, #22).
- Tool counts in the integration guides, `llms-install.md`, FEATURES and the demo handbook said 40, 45, 49 or 51; the MCP server has 52 tools.
- Folio works on a home server opened over plain `http://` without `PUBLIC_URL`. When `PUBLIC_URL` is unset, the sign-in cookie is HTTPS-only only for requests that arrive over HTTPS (directly or via `X-Forwarded-Proto` from a proxy `TRUST_PROXY` trusts), and invitation, share, sign-in and integration links use the address the request came to, port included (before, the port was dropped and such links led nowhere). With `PUBLIC_URL` set, nothing changes. Instances reachable from the internet, and any with single sign-on, should still set `PUBLIC_URL`.
- A share link to a page restricted to named people no longer offers a Folio admin "Add me to the space": a space role, an admin's included, does not open such a page, so the banner says only its owner can let them in.
- Data tables follow the dark theme. The grid stayed white with dark text and faint column headers inside a dark page, in the app and on public sites alike; rows, grid lines, headers and the selection now use the dark palette, and the light theme is unchanged.

## [0.4.6] - 2026-11-27

### Added

- Install Folio from a supported browser and save individual Markdown documents on a trusted device for read-only access after closing the app offline (thanks @HarryJhin, #27).
- A link popover: the link button and ⇧⌘K add a link or change an existing one, in documents and in table cells, with the address prefilled when the selection already is a link.
- Tall tables scroll inside their own frame with a sticky header; a pin button switches a table back to plain page scrolling, and the choice is remembered for each reader.
- A status tag button in a table cell's format bar turns the selected text into a coloured status tag.
- Pasting the address of a Folio page writes a link titled with that page instead of the bare URL.
- `move_page` MCP tool: moves a page with its subpages to another folder of the same space, rewriting the links to and from it, in one Git commit (not available while the space is in review mode).
- A stdio bridge for the MCP endpoint (`npm run mcp:stdio`, with `FOLIO_URL` and `FOLIO_TOKEN`) for clients that only speak stdio; without a reachable instance it still lists the tools.
- Published images carry an SBOM and build provenance, and are signed with cosign keyless; the verify command is in `.github/workflows/publish-image.yml` (thanks @babs, #25).
- A share link says who opened it: a Sign in button for a visitor, and for a signed-in person the avatar plus a banner explaining why they see the guest view — Request access without a role in the space, Add me to the space for a Folio admin who is not a member (recorded in the space's access log as a self-grant), and a note when someone with access previews the link with `?as=guest`. The header also names the space.

### Fixed

- Comments anchor to any selection in reading mode, formatted or not; a selection that ends at a block boundary stops at that line, and the collapse toggles and hidden-block notes are no longer counted as page text.
- ⇧⌘K in the editor reaches the link command instead of opening the quick switcher.
- The installed app's title bar follows the selected Folio theme, including system appearance changes and offline reading (thanks @HarryJhin, #27).
- The page tree, the template picker and the template list of a large space no longer load every page's indexed text and search vector into server memory, so a space with tens of thousands of pages stays responsive instead of exhausting the Node heap (reported in #19).
- Browser Undo keeps working after an agent edits several separate passages of a page through REST/MCP (reported in #18).
- The image is published again: each platform builds on a native runner, since the arm64 build under emulation crashed and no 0.4.5 image was published (reported in #24, fixed by @babs in #25).
- Expanding a folder with thousands of pages no longer freezes navigation: the sidebar renders only the rows in view, and keyboard navigation, drag and drop and revealing the current page still work (reported in #20).
- Creating or moving a page where a file already occupies the folder path answers 409 instead of a server error, and saving a page whose file was just moved or deleted answers 404.
- A long table fills the height of the screen instead of stopping at 400 px with empty space below, in the app and on share links.
- A table's sort panel fits its rows: the column and direction pickers and the reorder and remove buttons stay visible with longer labels, and the arrows of the table's dropdowns no longer sit on their border.

### Changed

- **The assistant gets ready when you open it**, so the first answer starts
  sooner. Opening the panel or switching conversation prepares the agent
  in the background without sending anything to the model, so it costs no
  tokens; unused, it is released after five minutes.

### Security

- Dependencies: hono 4.13.16, @hono/node-server 2.1.6 and glob 14, which clear the open GitHub security advisories. None of the affected code paths is used by Folio itself: hono comes in through the MCP SDK, and glob only through static-file and build tooling.

## [0.4.5] - 2026-11-09

Folio AI can run on Claude through an Anthropic API key, next to Cursor. Adds
migration 064.

### Added

- **Folio AI on Claude, next to Cursor.** Claude runs on an Anthropic API key
  billed by usage (`claude-opus-5-5`, `claude-sonnet-5-5`, `claude-haiku-5-5`);
  a Claude subscription cannot be used. The key can be personal, per space, per
  instance, or from `ANTHROPIC_API_KEY`, resolved in that order. The model
  picker groups models by provider. A public site uses Cursor when it
  resolves, else a shared Claude key, never a personal key. Cursor deployments
  behave as before. Between your messages Claude remembers only the text of
  earlier messages, not earlier tool results. A reply is produced by the
  selected provider, so the pages the assistant reads go to that provider.
  Other providers exist in the code but are switched off by default; the
  operator of a self-hosted server can turn them on with an environment
  variable, described in [docs/INSTALL.md](docs/INSTALL.md).

## [0.4.4] - 2026-11-09

Notifications and @mentions, comments on whiteboard elements and table cells,
a review mode for edits made by agents, a page owner with a review date, and
team skills served over MCP. Adds migrations 061, 062 and 063.

### Added

- **Notifications for comments.** The bell reports an @mention in a comment and
  a reply in a thread you took part in. Only a person who can see the page is
  notified. A comment written by an agent through MCP notifies in the same way.
  Typing `@` in the comment field offers people from the space. There
  is no email.

- **Comments on whiteboard elements and table cells.** Comment on a single
  element of a board or on a cell of a data table, in the browser and through
  `add_comment` (`elementId`; `rowId` and `columnId`). The link in a
  notification opens the thread and shows the element or the cell. The thread
  of a deleted element, row or column stays in the list with a note.

- **Review mode for edits by agents.** Set per space: space menu, **AI agents**,
  **Edit at once** or **Send edits for review**. The default is **Edit at
  once**; only a space admin can change it. In review mode `update_page`,
  `create_page` and `PUT /api/pages/:id` with an API token create a proposal
  and leave the page text as it is, until an editor or admin accepts the
  proposal in the **On review** list, which shows line-by-line differences. If
  the page has changed since, the proposal is marked and can be accepted only
  after the differences against the current text are shown. Only Markdown pages
  are covered: while the mode is on, the agent tools for boards, tables, forms,
  bases, properties, tags and artifacts are refused. Comments from agents are
  posted at once. People editing in the browser do not go through the queue,
  and `git push` is not intercepted.

- **Page owner and review date.** The properties `owner`, `verified` and
  `review_by` are stored in Git as ordinary page properties. In the properties
  section under the title (in edit mode): choose the owner, set the date of the
  next review and press **Mark as verified** (the term is 90 days, or the
  page's previous period). A badge under the title shows **Verified**,
  **Changed after verification** or **Review overdue**, and an overdue page is
  marked in the tree. `read_page` and `fetch` give an agent a `verification`
  block with the state. Once a day, overdue pages send a reminder to the
  owner's bell, or to the space admins when there is no owner, at most once a
  week per page.

- **Team skills over MCP.** A page with the tag `skill` and a `description`
  property is offered to agents through the tools `list_skills` and
  `get_skill` and as MCP prompts. Only pages the user can see are available,
  public sites refuse the calls, and a new page is visible to the agent at
  once. See [docs/TEAM-SKILLS.md](docs/TEAM-SKILLS.md).

### Fixed

- **`update_page` and `PUT /api/pages/:id` no longer silently replace newer
  edits.** `read_page` and `GET /api/pages/:id` now return `bodyRevision`; pass
  it back as `baseRevision` and a write based on a stale read is refused
  (`revision_conflict`, HTTP 409) instead of replacing what was typed in the
  page meanwhile. Without `baseRevision` the call replaces the whole page as
  before, and the tool description no longer claims it merges. (reported in #11)

## [0.4.3] - 2026-11-07

A lighter, more convenient interface, redesigned after user feedback: one icon
column and a visible expand arrow in the sidebar tree, search in the sidebar, a
header with fewer buttons, page properties under the title and a tidier right
panel. Also new: a TODO panel, comments on page text, MDX pages, and
`llms.txt` for public sites. Adds migration 060.

### Added

- **A TODO panel.** Every line that contains the word TODO, in any document, is
  collected in the **TODO** section of the right panel. Filter by assignee: the
  people @mentioned on the line (in a table, anywhere in the row). A click jumps
  to the line and briefly highlights it. The word TODO is highlighted in Live
  edit and in Reading.

- **Public sites are readable by AI agents.** Every published site now serves
  `llms.txt` (title, summary and a list of its pages grouped by section, each
  with a link to the page's Markdown and a one-line description taken from the
  page's first paragraph, under readable section titles, following llmstxt.org), `llms-full.txt` (the Markdown of all listed pages in one file,
  capped at 200 pages or 2 MB with a note when cut) and a Markdown copy of every
  page at the page address plus `.md` (`/p/<id>.md`; `/index.md` for the home
  page), in which `[[wikilinks]]` become links to the linked page's `.md`. Page heads carry `<link rel="alternate" type="text/markdown">` and a
  link to `llms.txt`. Pages with restricted access, `.agent` and templates are
  left out exactly as on the HTML site. A switch in **Site & PDF settings** (the
  `llms` key of `.folio/site.json`, on by default) turns it off; it is also off
  while search engines are not allowed to index the site.
- **Writing rules and "Check against writing rules".** A page named
  `writing-rules` in a space's `.agent` folder holds the team's style rules
  (administrators add a starter with "Create writing rules" in the `.agent`
  section). A page's header gets **Check against writing rules**: the assistant
  runs read-only and lists each finding with its rule, the quoted fragment and
  a suggested rewrite; **Fix with Agent** hands the findings to Agent mode. The
  button is missing without rules and disabled, with the reason, without a
  working Folio AI key. New MCP tool `check_page_writing_rules` gives an
  external agent the rules and a page before it writes (49 tools).

- **MDX pages.** A `.mdx` file (Nimbus, Starlight, Astro, Docusaurus docs) is a
  page like a `.md` one: it is scanned, titled from its front matter, edited,
  renamed, moved, copied and linked. Folio does not run MDX; it keeps it intact.
  `import`/`export` lines, JSX components (`<Aside>`, `<Tabs>`, `<Card />`),
  `{expressions}` and comments come back from a save byte for byte. In Live edit
  each import and component is folded into one compact block (a component shows
  its name, attributes and Markdown body, a click opens its source); Reading
  draws the same components as labelled boxes and hides the import lines. A new
  page is `.mdx` only in a folder of `.mdx` pages, and starts with a front matter
  `title:` there. Before, the scan skipped `.mdx` files and a Docusaurus or
  Nimbus docs folder connected as a space of no pages.
- **Comments on page text.** Select text in a document and press **Comment**
  (in Live edit or in Reading) to start a thread on that passage; the passage
  is highlighted, and the **Comments** panel lists the open threads next to
  the page, with resolved ones behind "Show resolved". Anyone who can see the
  page can comment and reply, editors included; the author edits or deletes
  their own comments, and the person who started a thread or an editor of the
  page resolves and reopens it. Deleting a thread's first comment deletes the
  thread. The thread follows its text as the page is edited and shows the
  quoted text if the passage is deleted. Comments live in the database, not
  in the Markdown file, so they stay out of Git, exports and published
  sites, and they stay with a page moved to the trash and restored. Changes
  appear for everyone who has the page open. Adds migration 060. MCP tools
  `list_comments`, `add_comment` (starts a thread on the first occurrence of
  a quoted passage) and `reply_comment` let an agent read and answer threads;
  they are not available on public sites.

### Changed

- **A redesigned app chrome, from user feedback.** Nothing was removed; things
  moved and got quieter.
  - *Sidebar tree.* Every page has an icon in one column (its emoji, its page
    kind, or a faint document glyph), so there are no empty gaps. The expand
    arrow sits at the right end of the row and is always visible. Titles in
    Search, Home, Starred and the tree start at one edge, and Starred shows each
    page's own icon. A "Pages" label sits above the tree.
  - *Search* moved into the sidebar as a "Search" row with the shortcut.
    Ctrl/Cmd+K still opens it from anywhere.
  - *Header.* Timer, history and notifications stay visible; Share is a
    labelled button. Export, page access, side-by-side compare and writing rules
    (and the file actions on PDF and Office pages) moved into a labelled "..."
    menu. On phones the same menu holds everything.
  - *Page properties* moved from the toolbar to under the page title; an empty
    page shows a faint "+ Property".
  - *Right panel.* A bordered column whose sections (Local graph, Outline,
    Notes, TODO) collapse by their headers. The local graph has no controls on
    top of it: it fits its nodes with room to spare, shortens long labels next
    to the node and marks the current page with a soft ring; a quiet "Showing:
    direct links" line under it opens the depth menu (direct links, + neighbours'
    links, + one more step) that replaces 1, 2, 3, and the header shows how many
    pages are on the graph. The outline runs along a thin rail with an accent
    mark on the heading you are reading, smaller sub-headings, long headings on
    two lines instead of cut with "…", and no repeat of the page title. Notes and
    TODO share one layout: an icon, two lines of text, the assignee at the end;
    the TODO assignee filter is a compact select next to the header. The button
    that hides the panel sits in the editor's toolbar, next to the mode switch.
  - The editor mode switch (Reading, Live edit, Source) is smaller.
  - Once after the update, small tags next to the moved controls show where
    things are now, with a short "We've refreshed the design" note and "Got it".
- **Pages without a stored id get a stable one.** A document or whiteboard
  found on disk without an `id` used to get a random identifier each time
  the instance was rebuilt, so links to it broke. It now gets an id derived
  from its space and path (an existing index row at that path keeps its id).
  Pages that already have an id are not touched.

### Security

- Dependency updates close 19 Dependabot advisories: DOMPurify 3.4.17 (used by
  Mermaid diagrams in the browser; GHSA-cg2g-xh64-v4q7, GHSA-mrv2-3pqr-j5jr,
  GHSA-c6gr-qvv4-5v3f), Zod 4.6.6 (GHSA-mrhx-c7xc-m3w5), undici 7.30.1
  (GHSA-f72v-6w45-q472, GHSA-xjj6-f33q-929c), body-parser 2.4.0
  (GHSA-27r3-jxmh-p828, with qs 6.16.1), fast-uri 3.1.9 and 4.2.3
  (GHSA-333x-w4r6-6crp, GHSA-w74x-v6f9-j3xg, GHSA-wjr9-j795-jxcr,
  GHSA-xhq7-xmqj-769h), ip-address 10.7.4 (GHSA-rxp7-6hxx-x8q5), Fastify 5.12.6
  (GHSA-389g-gv7q-r4x8) and, for development, Vitest 4.1.12
  (GHSA-qxg6-89mg-rqv8, GHSA-xp26-3454-mjgp). The Zod 3.25 copies inside the
  Cursor SDK and `chromium-bidi` stay: they load only the Zod 3 API, and there is
  no 3.x release with the fix.

### Fixed

- **A status tag can be copied, cut and pasted.** `:status[...]` now survives
  Ctrl/Cmd+C, X and V. The tag also sat about 6px above the text baseline and made
  its line taller; it is now aligned.
- **On phones, History and Page access stay open.** Opened from the "..." menu,
  they closed on the first click inside them.

- **An artifact on a share link fills the page and no longer shows its source.**
  The artifact view used a fixed height taller than the real header, which left
  an empty strip below the frame on a share link; the public site had the same
  height. Guests of a share link or a public site no longer receive the
  artifact's source origin and original URL, so the "From Claude" badge and the
  link to the original are gone for them (a signed-in reader still sees both).
  On a share link the artifact's actions (open in a new tab, fullscreen) now sit
  in the page header instead of a separate row, and return inside the view in
  fullscreen. Every share link's header also shows the Folio logo and a small
  "What is Folio?" badge (hidden on phones) that links to the Folio site.

- **Git sync no longer publishes an unresolved deletion or binary conflict.**
  When Folio deleted a page that Git edited (or the reverse), or both sides
  replaced the same PDF or other non-text file, the first Sync reported the
  conflict but a second Sync, the automatic retry or an app restart read the
  space as clean and pushed the merge, so one side silently won. Every
  conflicted path is now remembered until it is resolved, and nothing is pushed
  meanwhile. The conflict banner offers a choice per file: **Keep the page** or
  **Delete it** for a deletion, **Keep yours** or **Take the version from git**
  for a replaced file; the next Sync then publishes. Text conflicts still
  resolve by editing the markers, and both competing versions stay in the git
  history. Reported in #9.

- **A click or `End` under a block widget lands on the right line.** In Live
  edit, a click below or an `End` press next to a table, a Mermaid diagram, an
  HTML block or an MDX import or component put the cursor one line too low,
  because the widget's vertical margins were not counted in the editor's height
  map. Now they are.
- **Page links survive a rebuilt or re-seeded instance, and a dead link no
  longer ends in a blank page.** Before, a rebuilt instance or a demo that is
  re-created every day gave each page a new random id, and every shared link
  died. An id that no longer exists but is the path-derived id of a current
  page now leads to that page: a `301` on public sites (HTML and `.md`),
  `GET /api/spaces/:space/moved-page/:id` in the app. Set `FOLIO_STABLE_IDS=1`
  to give new pages, home pages, starter templates and a form's table the
  derived id too, so a re-seeded instance hands out the ids of the previous
  one (off by default). A link to a page that is really gone shows a "moved or
  removed" screen with search and a link to the space instead of a blank page,
  and a page that is open when it is removed switches to the same screen.
- **The access log of a space names the person.** "Granted access → editor"
  did not say to whom. Each grant, removal and self-grant now shows the person's
  current name (or "(deleted user)"), older entries included, since the log
  always kept the user id.

- **Single sign-on returns to the page you opened.** Signing in through an
  OpenID Connect or SAML provider (Google included) used to land on `/` and then
  on the last space, so a shared link had to be opened again. The login screen
  now sends the current address (path, query and hash) as `returnTo`; the server
  keeps it in the signed flow cookie, accepts only a same-site path (no
  `//`, backslashes, control characters, `/login` or `/api`, at most 1024
  characters) and lands there after sign-in. Accepting an invitation through a
  provider opens the invited space; an MCP OAuth consent step interrupted by
  sign-in resumes on the consent screen. A failed sign-in comes back to the
  same page with `?authError=`.
- **Double-click inside an empty shape types into that shape.** On a whiteboard,
  a double-click in the interior of a rectangle, ellipse or diamond with no fill
  and no text created a separate text element on top of it unless it landed
  near the centre or on the outline (Excalidraw's own rule), so people grouped a
  box and a text by hand. Now it opens the shape's own text wherever it lands,
  also inside a frame. Alt+double-click still makes free text, and a double-click
  on empty canvas, on existing text or into a selected group works as before.

## [0.4.2] - 2026-10-23

Groups and single sign-on. People can be put in groups that hold roles in
spaces and on restricted pages, sign in through your identity provider with
OpenID Connect or SAML 2.0, and be created, updated and deactivated by SCIM.
Instance administrators get an audit log screen and session management.
**Page restrictions are now inherited by child pages** (see Changed: read it
before upgrading). Adds migrations 053 to 057 and 059.

### Added

- **Groups.** A named set of people that holds a role (viewer, editor, admin) in a
  space and a grant on a restricted page. A person's role is the highest of
  their own, their active groups' and the implicit viewer role of an
  instance-visible space. Instance administrators create, rename, archive and
  delete groups; members marked as managers edit the membership; a space
  administrator grants or revokes a group's role in their own space. Groups show
  up in a new Groups tab of the Access page, in the access matrix, the space
  members dialog, the page access dialog and invitations, and their changes in
  the access log. A space keeps at least one administrator, counting admins
  through groups. No nested groups; "All members" stays the `instance`
  visibility (migration 053).
- **Single sign-on through OpenID Connect.** Keycloak, Authentik, Microsoft Entra
  ID, Okta, Google and any other provider; several at once. Providers are
  configured by an administrator at `/admin/auth` (with "Test connection", which
  shows what the provider sends) or with `FOLIO_OIDC_<SLUG>_*` environment
  variables. The login page asks for an email first and routes an address of
  your domain to its provider. Accounts can be created at first sign-in with
  preset spaces; an existing account is linked only when the provider has
  verified the email in an allowed domain. Invitations to such a domain are
  accepted through the provider (migration 054).
- **Enforced single sign-on.** Password sign-in can be switched off for your
  domains, with an audited emergency password sign-in for instance
  administrators at `/login?local`.
- **Single sign-on through SAML 2.0.** Microsoft Entra ID, Okta, Keycloak, Google
  Workspace, ADFS and others, configured at `/admin/auth` (from the IdP's
  metadata URL or XML) or with `FOLIO_SAML_<SLUG>_*` environment variables, with
  the same account rules, "Test connection" and login-page routing as OpenID
  Connect. Folio accepts only signed assertions that answer the sign-in the
  browser started, checks issuer, audience and validity (120 s clock skew),
  refuses replayed assertions and XML with a `DOCTYPE`, and publishes its SP
  metadata at `/api/auth/saml/<slug>/metadata` (migration 056).
- **Group sync from the identity provider** (OpenID Connect and SAML). Per
  provider, at every sign-in Folio adds people to the Folio groups the groups
  claim or attribute names and removes them from the ones the provider no longer
  reports. Matching by name or slug, or by an explicit table; optionally creates
  missing groups; an allowlist (prefixes or a regular expression) narrows the IdP
  groups considered. Memberships added by hand and manager flags are never
  touched, archived groups are skipped, and the last administrator of a space is
  never removed this way. Entra ID "overage" (too many groups for the token)
  changes nothing and is audited. Set in the provider dialog or with
  `FOLIO_OIDC_<SLUG>_GROUP_SYNC` / `FOLIO_SAML_<SLUG>_GROUP_SYNC`, `_GROUP_SYNC_MODE`,
  `_GROUP_MAP`, `_GROUP_CREATE`, `_GROUP_ALLOW`. The Groups tab marks groups and
  members that come from a provider (migration 057).
- **SCIM 2.0 provisioning** at `/scim/v2` (users and groups; Okta, Microsoft Entra
  ID, Keycloak plugins, OneLogin, JumpCloud). A bearer token per sign-in
  provider, generated, rotated and revoked at `/admin/auth` and stored hashed;
  filters on `userName`, `externalId`, emails, `displayName` and members;
  create, replace, patch (including Entra ID's forms) and delete. DELETE
  deactivates rather than deletes, and archives groups. A provisioned person is
  recognized at first sign-in by the `externalId` (SAML: also the `userName`)
  equal to the sign-in subject, otherwise by the SCIM email equal to the
  sign-in email in an allowed domain (so Entra ID over OpenID Connect works
  without `email_verified`), otherwise by the verified-email rule. While SCIM is
  on, accounts are not created at first sign-in (migration 059).
- **Audit log screen** for instance administrators (`/admin/audit`): filter by
  actor, action prefix, target and dates, load page by page, readable names for
  known actions, and a streamed CSV export of the current filter (up to 100,000
  rows). New audited actions: `auth.*` for sign-ins and group sync, `scim.*`,
  `group.*`, `user.disable`, `user.enable`, `session.revoke`, `session.revoke_all`
  and `audit.export`.
- **Sign-in sessions.** Everyone can see their sessions (device, address, last
  activity) in Settings and sign out their other devices; an administrator can
  end one or all sessions of a person. Sessions record when and from where they
  were last used (migration 055). New setting `FOLIO_SESSION_TTL_DAYS` (default
  30).

### Changed

- **Behaviour change: page restrictions are now inherited by child pages**
  (like Confluence view restrictions). A page is readable only by whoever
  passes its own restriction and those of all its restricted ancestors; the
  role on it is the lowest of the roles they give, so a child can narrow its
  parent's audience but never widen it. On upgrade, the children of restricted
  pages become restricted. Run `npm run access:inherit-report` (read-only, uses
  `DATABASE_URL`) before upgrading to see which pages lose which readers.
  Moves follow the new place of a page; copies, duplicates and templates of a
  page restricted through its parent stay restricted; a page restored from the
  trash never comes back more open than it was. Share links keep their
  meaning, and public sites no longer show anything below a restricted page.
  The page access dialog shows "Restricted by parent page …" and who can open
  the page, and the sidebar marks restricted pages with a lock.
- "Sign in with Google" is now an OpenID Connect provider and checks the ID
  token's signature. Existing Google accounts keep signing in; the redirect URL
  does not change.
- The compare feature is now called "side-by-side comparison" in the interface:
  "Compare side by side" in the sidebar menu and the page header, a "Side by side
  · N" chip at the bottom of the window, "Compare side by side with current" and
  "Add to side by side" in the history panel.
- Side-by-side columns are compact: they no longer use the full-page reading
  width, and tables and code scroll inside their own box instead of being
  clipped. A zoom control at the bottom (and Ctrl/Cmd with `-`, `=`, `0`) scales
  every column's content together, from 50 to 125%, and is remembered in the
  browser.

### Security

- Deactivating a person now also revokes their personal API tokens and MCP OAuth
  connections and closes their open editor and notification connections, not
  just their browser sessions.

### Fixed

- Board, canvas, artifact and PDF/Office columns no longer get the shared zoom: a
  board was clipped and pointer positions were off when the zoom was not 100%.

## [0.4.1] - 2026-10-22

Compare pages and versions side by side, custom page templates, artifacts for
Claude and Cursor, and a clearer Folio AI. Pages and versions open in up to five
columns, with the changes highlighted and a link to share. Any page can be a
template, the MCP server has 45 tools (four of them for templates), Claude
artifacts and Cursor canvases become interactive pages, and properties update
live for everyone on the page. Share links open in your own account, copying
pages is about ten times faster on large spaces, and page exports are no longer
served stale behind a CDN. Adds migrations 049 to 052.

### Added

- **Compare pages and versions side by side.** Up to five pages, or older
  versions of a page, in one view (`/compare?items=…`). "Add to comparison" is in
  the sidebar and right-click menu (people who can only read a space get it too),
  in the page header and in the history panel. A "Comparison · N" chip at the
  bottom of the window holds the list (any spaces you can open, kept in the
  browser). A column of a current page is the page itself, with the live editor and
  live collaboration. In the history panel, "Compare with current" opens the page
  with the chosen version beside it, read-only, and "Add to comparison" sets a
  version aside. "Highlight changes" marks every version column against the
  leftmost one (green: new or changed blocks; red, struck through: removed text,
  with a count), "Refresh base" rereads the leftmost column, and synchronized
  scrolling keeps the columns together. "Copy link" copies an address with only
  page ids and version numbers; whoever opens it sees each column with their own
  access. Highlighting is block by block and skips a very large page; see
  [LIMITATIONS.md](docs/LIMITATIONS.md).
- **Template tools for MCP and the assistant.** Four new tools, 45 in all (21
  read-only, 24 that write): `list_templates`, `create_page_from_template`,
  `save_page_as_template` and `create_template`. `create_page` refuses a
  `parentPath` inside `_templates/` and points to them. The assistant in Agent mode
  has the same tools, and its guide to them covers templates. See [MCP.md](docs/MCP.md).
- **Live status for Folio AI runs.** The status line shows the model's thinking
  with a token counter, an elapsed-time counter after about three seconds of
  silence (a long page being written reports nothing for minutes) and the real
  tool names instead of a generic "mcp". The live reply keeps its paragraph breaks
  and renders Markdown links. The server logs the timing of each step of a run and
  stores it with the run (`ai_runs.timing`, migration 052).
- **Artifacts: publish Claude artifacts and Cursor canvases.** A new page kind,
  "Artifact": an interactive page made by an agent (a Claude artifact, a Cursor
  canvas or any self-contained HTML page) that lives in the tree, search, trash and
  Git like any other page. On disk it is a folder `<name>.artifact/` with
  `index.html`, an `artifact.yaml` manifest (type, origin, the capabilities the page
  expects, properties), the original source and `assets/`. It runs in a sandboxed
  iframe without cookies or access to the Folio API (`/art/<signed token>/…`, a
  `sandbox` Content-Security-Policy, scripts and fonts only from cdnjs, jsDelivr,
  unpkg, Tailwind, jQuery, esm.sh and Google Fonts); filters, tabs and charts work,
  and state is kept through `window.storage` (the Claude artifact API) and
  `localStorage`: in the database for signed-in readers (migration 051), in the
  browser for guests. Import with "Artifact…" in the "+" menu: a link to an
  `.html`, `.zip`, `.svg` or `.md` file, a file, pasted HTML, or the embed code of a
  Claude artifact; claude.ai and Cursor share links are not downloaded (the dialog
  suggests publishing over MCP). On the page: "Show source", "Download .zip",
  "Replace…", and a "works partially" note when the page expects calls to Claude,
  network access or connectors. New MCP tool **`publish_artifact`** creates an artifact or replaces one by `id`; `read_page` returns an artifact's
  manifest, files and entry HTML; `kind:artifact` works in search. The MCP request
  body limit outside the demo is now 25 MB, so a page with its data inlined fits.
  Folio does not build JSX or TSX: agents send finished HTML. See
  [FEATURES.md](docs/FEATURES.md), [MCP.md](docs/MCP.md) and
  [LIMITATIONS.md](docs/LIMITATIONS.md).
- **Custom page templates.** Any page in the space's `_templates/` folder is a
  template: a document, board, data table, form, base, or a whole page with
  subpages (before, only plain documents directly in the folder worked, one menu
  item each). "From template…" in the "+" menu (space root and every tree row)
  opens a picker, with a filter when there are more than six; creating copies the
  template with its subpages, properties and icon to the chosen place
  (`POST /api/pages/from-template`). In documents `{{date}}`, `{{author}}` and
  `{{title}}` are filled in; other `{{…}}` are left as they are. "Make template"
  in a page's context menu or "…" menu opens a dialog: the template name
  (prefilled with the page title), an optional description, and an "Include
  subpages" checkbox when the page has children. While it works the button says
  "Creating…" and the dialog can't be dismissed; afterwards the Templates section
  expands and a toast offers "Open". It copies the page into `_templates/`
  (`POST /api/pages/:id/make-template` with `title`, `description` and
  `includeChildren`); not for the space root, and disabled offline. The
  description is stored as the template's property `template-description`: it
  shows as a second line in the picker and as a tooltip in the sidebar, and a
  page created from the template does not get it. Editors get a "Templates"
  section in the sidebar (collapsed, with a count, rename and delete in the tree)
  whose "+", like the picker's empty-state button, opens the same dialog and
  creates a blank document template (`POST /api/spaces/:space/templates` with
  `title` and optional `description`; the items of `GET` on it carry
  `description`); an open template is marked "Template" in the breadcrumbs. The
  folder stays hidden from the page tree, graph, tags, bases and public sites. A
  new empty space starts with three templates in the creator's language (English
  or Ukrainian): Meeting notes, How-to, Decision record. Spaces cloned from Git
  get none.
- Error reporting can attach a recording of recent actions to a report (Sentry
  Session Replay). Everything is masked: all text, form fields and images are
  replaced by placeholders, board drawings and embedded frames are not recorded,
  and no request bodies or headers are captured. The report dialog has a box
  "Attach a recording of recent actions (text hidden)", ticked by default and
  explained under "What is recorded?"; unticked, nothing is attached. `SENTRY_REPLAY=0`
  turns recording off, `SENTRY_REPLAY_ON_ERROR` (default 1) sets the share of
  visits with an error whose last minute is sent, and `SENTRY_REPLAY_SESSION_RATE`
  (default 0) the share of whole visits recorded. Click trails keep only an
  element's CSS path, never its text.

### Changed

- **Starter templates have descriptions.** The three templates a new space starts
  with (Meeting notes, How-to, Decision record) carry a `template-description` in
  the creator's language, shown as the second line in the "From template…" picker.
- **Copying pages is about ten times faster on large spaces.** Make template,
  From template, Duplicate, Copy and New page reindex only the pages they wrote
  instead of rescanning the whole space, and the "is this a folder" lookup walks
  new range indexes (migration 050) instead of every file of the space. On a
  6150-page space with 5 ms per database query, duplicating a page with 40
  subpages went from 12.7 s to 1.3 s.

- **A share link opens in your own account.** If you are signed in and can open
  the page yourself, `/share/<token>` takes you to the normal page
  (`/s/<space>/p/<id>`) with your sidebar and rights instead of the guest view.
  `GET /api/share/:token` adds `ownAccess` only for such a reader (never for a
  guest or a signed-in outsider) and answers with `Cache-Control: private,
  no-store`. Add `?as=guest` to the link to see what a guest sees.

- **Properties update live.** When someone else changes a page's properties (the
  panel, a base cell, MCP `set_page_properties`, a tag rename, the page icon, a Git
  sync), everyone who has the page open and may read it sees the change without a
  reload, and the bases of that space refresh. The server sends a small
  `page-properties` event over the existing `/events` socket only to sessions that
  may read that page. A field you are typing into is never overwritten: it says
  "Someone else changed this to …", Enter keeps yours, Esc takes theirs.
- **`status` is an ordinary property in a vault** (an Obsidian vault or a
  repository with files of its own): any value, editable in the panel and in base
  cells, typed like other keys. Folio's page status reads only `draft`,
  `published` and `archived` from it; anything else counts as `published`. Search:
  `status:todo` (any value other than those three) matches the front matter
  `status`; the public site never matches it. Native Folio spaces are unchanged.

- **"Sync now" for editors.** Anyone who can edit a space can sync it with Git from the space menu or the quick switcher; taking the Git version, connecting Git and the other space settings stay with space admins.

- A tab left open across an update no longer reloads in a loop when a lazily loaded
  part of the app (the graph, the space settings, the board editor) is gone from
  the server. The page reloads at most once per missing file per minute; if the
  file is still missing, an error screen says "Part of the app could not be loaded.
  Reload the page." with Retry and, with error reporting on, "Report a problem",
  and the error is reported once.
- An open tab that is behind the server now shows "A new version of Folio is
  available." with a Reload button, instead of failing later on a missing file.
- With error reporting on, "Found an issue?" in a board's help dialog opens
  Folio's own "Report a problem" dialog instead of Excalidraw's GitHub issues, and
  Excalidraw's blog and YouTube links are hidden. The error screens have a
  "Report a problem" button that attaches the crash to the report. With no
  `SENTRY_DSN` the issue link is hidden too.
- The page tree draws indent guides: a thin line drops from a parent's chevron
  through its children, so deep trees are easier to read.

### Fixed

- **Vite 8.2.4** (development dependency): fixes GHSA-698v-4r3x-3vcv in
  `launch-editor`, which did not escape `%` in arguments on Windows (Dependabot
  alert #16). Only the dev server opened files in an editor that way; builds and
  the running server are unaffected.
- **Page exports are no longer served stale behind a CDN.** Export routes sent no
  `Cache-Control`, so Cloudflare, which caches `.pdf` and `.docx` URLs by extension,
  returned the first file for every later export even after the page was edited.
  Every page export (Markdown, PDF, DOCX, YAML, the public-site routes and
  `/share/<token>.md`) now answers with `Cache-Control: no-store`
  ([#7](https://github.com/evergreen-it-dev/folio/issues/7)).

## [0.4.0] - 2026-10-16

A graph of how your pages link, Obsidian canvases and bases, and a few tools for
working together. The space opens as a graph (across spaces, with the page tree
as dashed lines) and every page has a local graph panel. Obsidian canvases open
as pages, Obsidian bases run as live tables, cards and lists whose cells you can
edit, and a canvas converts to a Folio board. A page gets a shared countdown
timer, the properties panel works on every page kind, Folio links are indexed as
page links, and a link pasted into Slack or Microsoft Teams unfurls into a card.
Folio AI and MCP now build forms, tables and bases (the MCP server has 40 tools,
and a `get_graph` tool reads the link graph). Optional error reporting with a
"Report a problem" dialog is off by default. Indexing no longer blocks the
server. The interface now speaks English and Ukrainian only (the Russian
interface is removed). Adds migrations 045 to 048.

### Added

- **A reload no longer loses a form you were building or filling in.** The form
  editor keeps a local draft of everything on screen (title, description, submit
  text, fields with help text and "required", order, fields not saved yet) and
  offers it back after a reload with "Restore" / "Discard"; closing the editor with
  unsaved changes asks whether to keep editing, close and keep the draft, or discard
  it, and closing the tab warns. A person filling in a form (signed in, through a
  share link, or an embedded form) gets their answers back after a reload with a
  "Clear" link, and they are removed once the response is sent. Drafts live in the
  browser only, per user and per form; file contents and sensitive field types are
  never stored.
- **Optional error reporting and a "Report a problem" dialog (off by default).**
  Set `SENTRY_DSN` to the DSN of a Sentry project of your own and the server and
  the browser report unhandled errors and 5xx answers (a sample of traces too:
  `SENTRY_TRACES_SAMPLE_RATE`, default 0.1), and the user menu gets "Report a
  problem": a message, an optional screenshot (picked or pasted), the page path
  without its query, the page id and kind, the release and the browser, tied to
  the last error the person ran into. Nothing goes to the Folio authors. No page
  content, search words, request bodies, cookies, `Authorization` headers or query
  strings are sent (a share token in a path becomes `[token]`); the user is the
  internal id only; there is no Session Replay; expected 4xx answers are not
  reported. With no DSN nothing is loaded and nothing is contacted. Builds given
  `SENTRY_AUTH_TOKEN`, `SENTRY_ORG`, `SENTRY_PROJECT` and `FOLIO_RELEASE` upload
  source maps and delete them from the output. Details:
  [docs/INSTALL.md](docs/INSTALL.md#optional-error-reporting-off-by-default).
- **Graph view across spaces and with the tree structure.** A page of another
  space that you may open appears in the graph, labelled "space / title" in its
  own colour, and opens in its own space. A "Tree structure" toggle (on by
  default) adds the page tree's parent → child lines, dashed, so a nested space
  is not a cloud of dots; in the local graph the parent, the children and the
  siblings (two steps away) are neighbours too. The graph API takes `tree=1`.
- **A clearer local graph panel.** A visible Depth label with a hint on each
  button (direct links, through one page, through two pages), a header that
  collapses the section (remembered for every page), and an empty state that
  says how to get links.
- **Canvases in an Obsidian vault follow renames, like notes.** In a
  light-footprint space (an Obsidian vault, a notes repository) the `.canvas`
  file used to be left alone, so a file card read "File not found" after a note
  was renamed or moved through Folio. The canvas is now rewritten in every space
  by the same rules as the wikilinks of notes: only the changed path strings are
  touched, every other byte stays, and the edit rides the rename's own commit.
- **Free names for canvases and bases.** As in Obsidian, the name of a canvas or
  a base is its file name. "Rename" in the page tree menu takes any valid file
  name, such as "My tasks" with a space or non-Latin letters (no `/ \ : * ? " < > |`,
  no leading or trailing dot, up to 200 bytes), keeps the `.canvas` / `.base`
  extension, moves the page's property sidecar along, rewrites links to the file
  (wikilinks, Markdown links, file cards of other canvases, vaults included) in
  one commit, and keeps the page id. A name already taken is refused with a clear
  error; a change of letter case is allowed. `POST /api/pages/:id/rename` now
  renames the file for these two kinds as well, and `POST /api/pages/:id/slug`
  takes a free name for them (other pages still take a lowercase slug).
- **The built-in assistant and MCP build every kind of page.** Folio AI in Agent
  mode, and any MCP client with a `write` token, can now create and change forms
  and the table their answers go to, change data table columns and views, and
  turn an Obsidian canvas into an editable board. Seven new tools (40 in all, 20
  of them read-only): `create_form`, `update_form` (the same steps as the form
  editor: a new field adds a column to the paired table, a removed field keeps
  its column and answers; a stale `etag` is refused), `folio_table_update_column`,
  `folio_table_delete_column`, `folio_table_save_view`, `folio_table_delete_view`
  and `convert_canvas_to_board`. `read_page` on a form returns its fields and
  etag. A `status` column created through MCP without options gets the status
  preset, as in the web app. The assistant has two new skills, for forms and for
  the syntax of bases, and its Ask mode hides exactly the tools that write.
- **MCP: tags, properties and bases.** Five new tools (the MCP server now has
  33 tools, 20 of them read-only). `list_tags(space, prefix?, limit?)` returns
  the space's tag tree with page counts, `list_properties(space)` the property
  keys in use with their type, page count and sample values; both count only
  pages the caller can open. `rename_tag(space, from, to)` renames a tag across
  the space like the web app (bodies, `tags:` / `labels:`, tables, boards and
  files; one commit authored by the token's owner), changes only pages the
  caller can edit and reports how many pages it changed and skipped.
  `set_page_properties(id, properties, etag?, merge?)` writes a page's
  properties for any page kind through the same code as the properties panel
  (a stale `etag` fails with the current etag, reserved table and form keys are
  refused, `merge: true` changes only the keys given). `save_base(space, yaml,
  path?, id?, etag?)` creates a `.base` or replaces one, refuses invalid YAML
  with the line number, and returns a preview of the first view.
- **Link previews in Slack and Microsoft Teams.** A Folio link pasted into a
  message unfurls into a card with the page's title, breadcrumb, opening text,
  headings, tags and last update (rows and columns for a data table), built with
  the Folio access of the person who shared it. People connect their own Folio
  account once from the chat app (Sign in with Slack or the Teams sign-in window,
  then Folio's own OAuth consent, read only); a page they cannot open gives a
  card with no title, and a restricted page shows its title only because the
  whole channel sees the card. Share links and public-site pages unfurl without
  connecting. New settings `FOLIO_SLACK_*` and `FOLIO_TEAMS_*`; a new
  Administration → Chat integrations page with the Slack manifest and the Teams
  app package; "Chat apps" in API tokens to disconnect. Database migration 045.
  See [docs/CHAT-PREVIEWS.md](docs/CHAT-PREVIEWS.md).
- **Obsidian Bases (`.base`).** A base from an Obsidian vault opens as a page:
  a saved query over the pages of its space that you may open, shown as a table,
  cards (cover from an `image:` property) or a list, with group by, sort,
  limit, column summaries (the built-in ones and your own formulas), display
  names, and the base's and the view's filters combined with `and` / `or` /
  `not`. Formulas and filters run in a safe evaluator of our own (no `eval`):
  arithmetic, comparisons, date arithmetic with durations, lists, objects,
  regular expressions, `this`, and the usual string, number, date, list, link,
  file and object functions; `html()`, `image()`, `icon()` and plugin functions
  are not supported (a formula column shows "formula not supported", a filter
  using one is ignored with a warning), and `kanban` and `map` views fall back to
  a table with a notice. Access is applied in SQL, as in search and the graph, so
  a page you cannot open is never a row; a query looks at up to 5,000 candidate
  pages and shows 200 rows at a time. An Edit toggle changes a cell in place: it
  edits that page's property (only pages you can edit, only note properties,
  never `file.*` or `formula.*`, never a Folio key holding a foreign value). A
  visual editor ("Configure") edits views, filters, formulas and display names
  and has a raw YAML tab; saving keeps unchanged blocks and views byte for byte,
  comments and unknown keys included, in one commit by you. Create one with
  "+ → New base" or the quick switcher's "New base", or turn a search into a base
  with "Save as base…". `base` code blocks in documents render the same view
  (read-only, with `this` meaning the document); share links and public sites
  show a note instead. A base exports to Markdown as its YAML in a `base` fence,
  and `kind:base` works in search. New REST routes
  `GET /api/pages/:id/base`, `GET /api/pages/:id/base/source`,
  `PUT /api/pages/:id/base` and `POST /api/spaces/:space/base/preview`, and a
  read-only MCP tool `query_base`; `read_page` on a base returns its YAML and `fetch` renders its rows
  as a table. Database migration 047. Not yet: `kanban` and `map` views, editing
  cells inside an embedded block, attachments as rows, `![[x.base]]` embeds, and
  a base across spaces.
- **Graph view.** A "Graph" row under Tags in the sidebar opens the space as a
  graph: pages are nodes, links are edges, and tags, attachments and unresolved
  links can be added. A "Local graph" section at the top of a document's
  right-hand panel shows the page and its neighbours 1 to 3 links away (out, in
  or both) and opens full size. Hover highlights neighbours, click opens the
  page, nodes drag, the canvas zooms and pans, and on a touch screen the first
  tap selects. A compact settings panel, remembered per space, has filters in the
  search grammar, colour groups (top folder, page kind, tag or your own query),
  display options and the four layout forces. The graph is built on the server
  from the page index in a few queries (5,000 pages in about 150 ms) with page
  access applied in SQL: a page you cannot open is never a node, a ghost or an
  edge. Above 10,000 readable pages the most recently changed 10,000 are shown.
  New REST routes `GET /api/spaces/:space/graph` and
  `GET /api/pages/:id/graph`, and a read-only MCP tool `get_graph` (the MCP
  server now has 27 tools); the built-in AI assistant can use it too. The
  renderer is a small canvas with `d3-force`, loaded only when a graph is opened.
- **Shared page timer.** A timer icon in the header of every page (and of a folder
  listing): 1, 3, 5, 10 minutes or a custom time up to 3 hours, a live `mm:ss`
  countdown, pause / resume / +1 min / reset. It belongs to the page: everyone who
  has it open sees the same countdown and reaches zero together, with a soft chime
  (generated in the browser) and a "Time is up" toast; a muted-speaker icon and a
  hint appear while the browser still blocks sound. Editors on the page control it,
  everyone else who can read the page watches. The state lives in server memory (not
  in the page, Git or the audit log) and travels over the existing `/events` socket,
  only to people who can read the page. `GET`/`POST /api/pages/:id/timer`. Single
  server process, like the live editing rooms. No migration.
- **Obsidian canvases (`.canvas`, JSON Canvas 1.0) open as pages.** A canvas is
  shown as it is, read-only — Folio never writes the file while showing or
  indexing it: an infinite canvas with pan, zoom and fit, text cards rendered as
  Markdown (Obsidian syntax included), note cards with the note's start or the
  `#heading` / `#^block` they are narrowed to, images, audio and video, web page
  cards with their URL, groups with labels and background images, Obsidian's
  colours in light and dark, and curved connections with arrows, labels and
  colours. A card pointing at a page you may not open shows only "No access".
  Text cards are searchable, their `#tags` tag the canvas, file cards and links
  in text cards appear in backlinks and unresolved links, and MCP `read_page`
  returns an `outline` of the canvas. **Convert to Folio board** makes a new,
  editable whiteboard from a canvas in one commit, showing first what the board
  cannot keep; the canvas stays. Renaming or moving a page a canvas points at
  updates the canvas in any space, an Obsidian vault included. Migration `046_page_kind_canvas.sql`.
- **Properties on data tables, forms, boards and files.** The properties panel
  now appears on every page kind except folders, as a thin row above the page
  ("Properties (N)" at the top left). A data table or a form keeps its properties
  in its own front matter, next to the keys that define it (schema, views,
  fields): those stay hidden and byte-for-byte untouched, and a table or form
  save keeps the properties. A board, a PDF or an Office file keeps them in a
  sidecar YAML file, `.folio/<path>.props.yaml`, created by the first property,
  deleted with the last, committed on its own with every save, and moved, trashed
  and restored together with its page; a sidecar changed in git is picked up on
  the next scan. Tags and properties of all of them work in search (`tag:`,
  `prop:`), in the tag tree and rename, and in MCP `get_page_metadata`.

### Fixed

- **Select, status, member and link questions in a form are real controls now.** They
  used to show up as plain text boxes. A form (its own page, an embedded `::form{id}`,
  a share link, a public site) now offers the options of the table column: a radio
  group up to 6 choices and a dropdown above that, checkboxes or a searchable list for
  multiple choice, status with its colours, a searchable member picker (only for
  signed-in members; anonymous respondents never see the member list, and the question
  is left out for them) and a URL with an optional label for links. The server
  rejects an answer that is not among the options, a list for a single-choice column,
  an unknown member and a link that is not http(s)/mailto. Saved drafts keep multiple
  answers and drop options that no longer exist. The Folio AI `folio-forms` skill
  describes it.
- **A collaborator's cursor name tag no longer loses its first letters inside a list
  item** (it inherited the list's hanging indent).
- **Graph, bases and the "New base" dialog, after a visual check.** The space graph
  no longer draws every label into an unreadable mass: labels fade in with the zoom
  like Obsidian's (the top hubs at the fitted overview, more as you zoom in, none
  over another; a hovered or selected node and its neighbours stay labelled), and
  "Text fade threshold" still sets when they all appear. Folders are named by the
  title of their page (`Tech / Prompts`) in the graph legend and in the `file.folder`
  column of a base, instead of their slugs; filters and sorting still compare the path.
  The base editor lists columns, sort, group and summaries by their plain names
  (Name, Folder, Tags, Modified, …, or the base's `displayName`) with the raw key as
  a muted hint. "New base" opens at once, and on a phone the graph's counts no longer
  sit under the zoom buttons.

- **Links Folio writes itself are page links.** The URL "Copy link" gives
  (`https://<host>/s/<space>/p/<id>`), a pasted page address, `/s/<space>/p/<id>`
  as the assistant and MCP write it, the space home `/s/<space>` and a folder
  route were indexed as external links, so a space linked this way showed its
  pages and no links in the graph, and backlinks, orphans, unresolved links,
  bases and `get_backlinks` missed them. They now resolve to the page by id, in
  any space, on the instance's own host (`PUBLIC_URL`) or root-relative; an
  unknown id is an unresolved link; other hosts, share links and public-site
  addresses stay external. Every document is indexed again on the next start.
- **Indexing no longer blocks the server.** Some Markdown constructs (a large
  table, a long list or quote, a paragraph with thousands of links, one large
  HTML block) took far more than linear time to index, and a single big
  document could hold the server for minutes, so health checks failed while it
  started. Big documents are now indexed in chunks with pauses between them; a
  space of 3,000 pages with 1–2 MB documents is indexed while the server keeps
  answering within a fraction of a second.

### Changed

- **A browser that asks for Russian gets Ukrainian.** Folio's interface languages
  are English and Ukrainian; a saved `ru` interface choice from an older database
  becomes `uk` (migration `048`), and any other unknown browser language still
  falls back to English.
- **Reading mode is read-only for properties.** In Reading mode the properties
  are shown as text and chips for everyone; adding, editing and removing them
  happens in Live and Source.

## [0.3.0] - 2026-10-15

Your Obsidian vault or `docs/` folder becomes a team wiki in the browser, and
the files stay untouched. A vault connects with a light footprint (no `id` is
written, `git status` stays clean) and Folio reads Obsidian markup: wikilinks
and embeds, callouts, `%%comments%%`, block ids, tags and formulas, with a
properties panel and types, a tag tree with rename, one search grammar with
operators and saved searches, an index of space files, and a page index with
metadata, unresolved links and orphans (the MCP server now has 26 tools).
Also in this release: a "Site & PDF" settings page backed by a `.folio/`
folder, SEO for public sites (per-page `<head>`, `robots.txt`, `sitemap.xml`),
six docs-as-code fixes found by testing real documentation repositories, and
fixes from a test on real Obsidian vaults. Obsidian markup is read, not
written; Dataview, Canvas and plugins are not supported.

### Added

- **A "Site & PDF" settings page and a `.folio/` folder in the repository.**
  A space administrator opens the space menu, chooses "Site & PDF settings…" and
  gets one page, `/s/<space>/settings`, with three tabs: Site (title, tagline,
  description, language, social image, favicon and logo, next to a summary of
  the publication), Site appearance (a stylesheet with a live preview) and PDF
  (header, footer and print stylesheet, with a "Test PDF" button). What a space
  looks like outside the app is kept in the repository, in a `.folio/` folder at
  the root of the space's content (`docs/.folio/` for a space with a root path):
  `site.json`, `site.css`, `export.css`, `pdf-header.html`, `pdf-footer.html`
  and `assets/` for the logo, favicon, social image and fonts. Git is an equal
  editor: each file shows its path and an "Open in repository" link, every save
  is one commit (`settings: update .folio/site.css`) that contains only the
  files you saved, never other people's unsaved page edits, and if a file was
  changed in the repository after the page was opened, the save is refused and
  the page shows the difference so you can take the repository's version or
  keep yours. Who can see the site and where (visibility, subdomain, domain,
  downloads, Folio AI) stays in the database and in the publishing dialog. The
  "Powered by Folio" footer of a public site is not configurable.
- **SEO for public sites.** Every public page now gets its own `<head>` from
  the server, so crawlers and link previews see it without running scripts:
  the title (page title, then site title), a description (the page's front
  matter `description`, else the site's, else an excerpt), Open Graph tags, a
  canonical link, the language, the site's favicon, and `noindex` for a page
  with `unlisted: true` in its front matter. A page that is not on the site
  answers with a real 404. Folio serves `robots.txt` and `sitemap.xml` for each
  host: a site's own host gets that site's sitemap, and the main host keeps
  crawlers out of `/s/`, `/share/` and `/api/` and lists the sitemaps of sites
  served at `/public/<space>` (`/public/<space>/sitemap.xml`). The publishing
  dialog has a switch, "Allow search engines to index this site" (on by default;
  off means `noindex` on every page, `Disallow: /` and no sitemap), and a
  "Primary address" choice (automatic, address on this Folio, subdomain or
  custom domain) that decides which address is canonical and goes into the
  sitemap. In the public demo every site is `noindex`. Adds migration 040.
- **A stylesheet for the public site.** `.folio/site.css` restyles a public site
  and never the app itself. Folio sanitizes it before serving it: comments and
  `@import` are removed, `url()` keeps only `data:` images and fonts and files
  from `.folio/assets/` (anything else becomes `none`), and a file over 256 KB
  is not applied at all. The settings page shows the same warnings while you
  type. `.folio-site` and `[data-folio-site-part="header"]` (also `sidebar`,
  `main`, `footer` and `page`) are stable selectors. The logo from `site.json`
  appears in the header of the site, and the site title replaces the space
  name. There is no JavaScript and no third-party snippet.
- **Obsidian vaults connect without a single change to your files.** A
  repository (or the chosen folder) that holds `.obsidian/` is detected when you
  create the space, and the space is created with a light footprint even when it
  is the whole repository: Folio adds no `id` to any file, keeps its metadata in
  a dotfile (`.<slug>.folio`), and `git status` stays clean after the scan. The
  "Light footprint" switch can also be turned on by hand. What the scan skips is
  now a per-space list: `.obsidian/`, `.trash/` and `.git/` are always skipped,
  and a space administrator adds more (a name, a `prefix*` pattern, a trailing
  `/` for folders only) in the space menu under "Indexing & files…", or with
  `PATCH /api/spaces/:space/scan-settings`; changing the list rescans the space
  and never touches the files on disk. Wikilinks (`[[Note]]`, `[[Note|alias]]`,
  `[[Note#Heading]]`, `[[Note#^block]]`, `![[Note]]` and `![[image.png]]`) are
  indexed with Obsidian's shortest-path rules, so they show up in backlinks and
  in the broken-link count, and renaming or moving a page rewrites them in their
  own form. Code blocks and inline code are never indexed or rewritten. Adds migration 041.
- **A richer page index.** Each page is parsed once, when the space is scanned
  and when the page is saved, and the index now holds its headings (with the
  same anchors as the outline), `^block-id`s, tags (`#tag` in the text outside
  code, and `tags:` in the front matter, with `labels:` read as a synonym), the
  whole front matter as properties, and every link of every kind: Markdown
  links, images, wikilinks, embeds, HTML `<a>` and `<img>`, and reference-style
  links, each with its heading or block fragment and whether that fragment
  exists. Links are resolved in a second step over the whole space, so a page
  that appears later brings the links that point to it back to life, and a
  deleted page leaves its links as unresolved instead of erasing them. New
  reads, all filtered by the reader's rights in the query itself (counts and
  lists never include a page the reader cannot open):
  `GET /api/pages/:id/meta` (outline, tags, properties, links);
  `GET /api/pages/:id/backlinks`, now one entry per link with its syntax,
  fragment, line and the line of text around it; `GET /api/spaces/:space/tags`;
  `GET /api/spaces/:space/unresolved-links`; and `GET /api/spaces/:space/orphans`
  (pages nothing links to). HTML and reference-style links are indexed but not
  rewritten when a page is renamed or moved. Adds migration 042.
- **Three more MCP tools, 26 in all.** `get_page_metadata` returns a page's
  outline, tags, properties and links, `list_unresolved_links` lists a space's
  links that point nowhere, and `list_orphans` lists the pages nothing links to.
  All three respect the token owner's access rights.
- **Obsidian markup is shown, never written.** Wikilinks (`[[Note]]`,
  `[[Note|alias]]`, `[[Note#Heading]]`, `[[Note#^block]]`) are links, a dashed one
  offers "Create page" when its target is missing; `![[image.png|300]]` is an
  image; `![[Note]]` and `![[Note#Heading]]` embed the note (the reader's access is
  checked on the server, depth up to 3, cycles cut) through
  `GET /api/pages/:id/embed`; callouts of any type with fold and title; `%%comments%%`
  are hidden; `^block-id` is an anchor; `#tag` is a chip; formulas are drawn with
  KaTeX. Reading and Live agree, PDF/DOCX and search get the same text, and the
  files are never rewritten. Dataview, Canvas, Bases and plugins are not supported.
- **Space files are indexed as files** (migration 043). Attachments and `assets/`
  stay out of the tree and search, but links to them resolve by Obsidian's rules
  (from the root, or by name with the nearest folder) and a missing file shows up
  among unresolved links. `GET /api/spaces/:space/files`.
- **A properties panel.** Property types (`text`, `number`, `checkbox`, `date`,
  `datetime`, `list`, `tags`, `aliases`) live in `.folio/properties.json`, with
  `.obsidian/types.json` as a read-only fallback. Saving rewrites only the front
  matter block. A Folio key with a foreign value is shown as such and never
  overwritten; `labels:` is read, `tags:` is written.
- **Tags and search.** A tag tree in the sidebar with bulk rename
  (`POST /api/spaces/:space/tags/rename`), and one search grammar everywhere (UI,
  REST, MCP): `"phrase"`, `-word`, `tag:`, `in:folder/`, `kind:`, `status:`,
  `prop:key=value`; saved searches (up to 50 per person, migration 044).

### Changed

- **The PDF header and footer moved from the dialog to the settings page.** The
  "PDF header & footer" dialog is gone; the PDF tab of the new page edits the
  header, the footer and the print stylesheet, which now live in `.folio/`
  (`pdf-header.html`, `pdf-footer.html`, `export.css`). Images in a template are
  files in `.folio/assets/` referred to by name (`<img src="logo.png">`) and
  are embedded when the PDF is made, so printing makes no network requests.
  Settings saved earlier (the `export` section of `<slug>.folio` and
  `<slug>.export.css`) are still read, and the first save of the PDF tab moves
  them into `.folio/` in one commit, with embedded pictures becoming files in
  `.folio/assets/`.

- **The public demo can publish.** In demo mode (`FOLIO_DEMO_MODE=1`) a demo
  account that administers a space can now change its visibility and publish
  settings, so visitors can try "Publish as website". A subdomain or a custom
  domain is refused (400) so that nobody can point a host at a shared demo, and
  Ask Folio AI on a public site stays off. The demo seed publishes the Folio
  Handbook at `/public/folio-handbook`.

- **The MCP server now offers 26 tools (it was 23).** The three new ones are
  `get_page_metadata`, `list_unresolved_links` and `list_orphans`, and the
  `instructions` the server sends to clients mention them. A client that lists
  tools shows 26, so a connection check that expects 23 needs updating.

- **The first start after upgrading re-reads every document.** The page index
  has a new version, so the scan re-parses all documents once even when their
  files have not changed. The server starts listening before that scan, but
  a very large space can keep it from answering for a few minutes, and
  until it has passed over a space the new page metadata, tags and unresolved
  links for it are incomplete. The `links` table is now a view over the new
  `page_links` table, with the same columns for anything that still reads it.

### Fixed

- **Obsidian vaults, fixes from a test on real vaults.** A `labels:` key is no
  longer removed or merged into `tags:` by the properties panel or a tag rename.
  A space created from a non-empty repository at its root now uses the light
  footprint by default, so connecting it writes no `id:` into the files.
  Images and files resolved by name now work through share links and for
  `![[file.pdf]]`. DOCX export embeds images next to text and JPEG, GIF, BMP and
  WebP, and PDF and DOCX honour `|200` widths; anything that cannot be embedded
  shows as `[image: name]`. Note embeds after text, wikilinks with a code alias,
  callouts with a non-breaking space and block embeds of a callout render
  correctly. Mixed line endings are kept per line after an edit.

- **"Page not found" and "no access" are different screens.** A page or space
  that does not exist shows 404 with no "Request access" button. A page or
  space that exists but you cannot open shows "No access": a "Request access"
  button when you have no role in the space, or a note to ask the page owner
  when the page itself is restricted to specific people. Anonymous visitors
  never see the button.
- **Public site layout.** Search and "Ask AI" moved into the header, like the
  main app; "Space home" is back above the page tree; "Sign in" and "Powered
  by Folio" (now linking to foliowiki.online) sit at the bottom of the left
  column, and the footer under the content is gone.
- **Another tool's `id:` no longer merges spaces.** Two connected documentation
  folders whose files carry the same front matter `id` (Docusaurus and Jest use
  `id: intro`) used to trade pages: the space scanned last took them over, and an
  edit in one landed in the other's file. A file's `id` now counts only when no
  live page already holds it; a duplicate gets an id of its own in the index and
  its file is left untouched. A file carried from one space to another outside
  Folio still takes its id along.
- **Front matter values Folio did not write are never removed.** Saving a page
  no longer drops a value under a key Folio also uses when Folio could not have
  written it, such as MkDocs' `status: deprecated`. Clearing a status, order,
  icon or cover that Folio set still works.
- **Opening a page writes nothing.** Merely viewing a page used to rewrite its
  file and commit it: the executable bit was lost, CRLF line endings became LF,
  a missing final newline was added, and a `# Title` line ending in CRLF was not
  recognised as the heading, which renamed the file. Nothing changes until
  someone edits the page, and an edit keeps the file mode, CRLF and a missing
  final newline.
- **No inserted or duplicate H1 in a docs folder.** In a space that is a
  sub-folder of a repository, the editor no longer adds `# <file name>` to a page
  that has no heading, and a page with a blank line above its `# Heading` no
  longer gets a second one. A page without an H1 is titled by its front matter
  `title:` (Hugo, Docusaurus, Jekyll) and only then by its file name.
- **Links with `%20` and links without an extension open.**
  `[x](guide/Getting%20Started.md)` and `[x](../getting-started)` open the page
  instead of "Page not found" or a file download, on public sites too, and
  backlinks and broken-link counts agree with what opens. A link without an
  extension that matches no page (`LICENSE`, `Makefile`) still opens the raw
  file.
- **The scan reports skipped `.mdx` and `.markdown` files.** MDX is still not
  supported, but a folder of `.mdx` files no longer connects as an empty space
  in silence: each scan logs how many such files it skipped.

## [0.2.0] - 2026-10-14

Folio can now publish a space as a public website, pay for Folio AI with a key
shared by an instance or a space, and let visitors of a public site ask Folio
AI about it. Spaces that live in a product repository stay tidy: front matter
from other tools is kept, ids stay out of the files, images can live in the
repository, and moving a page keeps its links working. Also in this release:
OAuth 2.1 so that claude.ai, Claude Desktop and ChatGPT connect to `/mcp`,
`search` and `fetch` tools, assistant analytics, replacing a file page with a
new version, "Connect with GitHub", install kits for ten platforms and a
public-demo mode.

Upgrading from 0.1.0: back up first (see `docs/INSTALL.md`). Migrations 031 to
039 are applied automatically at startup. They add tables, columns, indexes and
triggers, widen two check constraints (the source of a saved git credential and
the visibility of a space) and create one system user, "Public visitor", the
identity behind Ask Folio AI on public sites; it has no password, cannot sign
in and is hidden from lists of people. Nothing is removed. Every new setting is
optional, and an unset one keeps its default or leaves its feature off:
`PUBLIC_SITES_DOMAIN`, `PUBLIC_EXPORT_PER_MINUTE`,
`PUBLIC_ASSISTANT_RUNS_PER_HOUR`, `PUBLIC_ASSISTANT_SPACE_RUNS_PER_HOUR`,
`GITHUB_CLIENT_ID`, `GITHUB_CLIENT_SECRET`, `TRUST_PROXY`, `FOLIO_OG_*`,
`FOLIO_POSTHOG_KEY` and `FOLIO_DEMO_*`. A space that is not public behaves
exactly as before.

### Added

- **Publish a space as a public website.** A space or instance administrator
  opens the space menu, chooses "Publish as website" and sets who can read the
  space to "public": anyone on the internet then reads it without an account,
  as a read-only site with the page tree, search inside the space, documents,
  data tables (live, read-only), whiteboards as pictures, forms (view only) and
  PDF and Office files. The site is served at `<PUBLIC_URL>/public/<space>` as
  soon as the space is public; at `<label>.<PUBLIC_SITES_DOMAIN>` when the
  operator sets `PUBLIC_SITES_DOMAIN` (wildcard DNS and a wildcard certificate
  on the reverse proxy) and the administrator picks a label; and at a custom
  domain such as `docs.example.com` (a CNAME to the instance and a proxy route
  for that host). The administrator can also let visitors download a page as
  Markdown, PDF or DOCX (`PUBLIC_EXPORT_PER_MINUTE` caps PDF and DOCX per
  address, default 6). Pages with their own access restrictions, the `.agent`
  folder and templates are never published (a restriction is not inherited by
  child pages, so lock each page that must stay closed), and visitors are not
  sent the names or cursors of the people editing. People who are signed in
  read a public space exactly as they read a space open to the whole instance.
  The publishing settings live in the database, not in Git, and only a browser
  session can change them: not an API token, and not the public demo. The
  access matrix and the spaces list show the new visibility, and switching a
  space to public asks for confirmation. Folio does not generate `robots.txt`
  or a sitemap for these sites yet. Adds migration 038. See `docs/INSTALL.md`
  and `docs/LIMITATIONS.md`.
- **Shared Folio AI key.** Folio AI no longer needs a key per person. An
  instance administrator can set one Cursor key for the whole instance (the
  "Shared key" tab of the Assistant analytics page) and a space administrator
  can set one for a single space (space menu, "Folio AI key"); whoever owns the
  key pays. A run uses the first key that exists, in this order: the person's
  own key, the key of the space the question is asked in, the key of the
  instance, then `CURSOR_API_KEY` from the environment. An instance
  administrator can also turn personal keys off so that everyone uses the
  shared key: a stored personal key is then ignored and the form for adding one
  is hidden. The assistant settings show whose key is in use. Shared keys are
  stored encrypted with `FOLIO_SECRET` and are never sent back to the browser
  after they are saved (only the key's name, the Cursor account, who set it and
  when); every change is written to the audit log, and the public demo cannot
  change them. Adds migration 037. Cursor remains the only provider.
- **Ask Folio AI on a public site.** In the publishing settings a space
  administrator can switch on "Allow visitors to ask Folio AI about this space"
  (off by default). Visitors then get an "Ask AI about this space" button and
  need no account. The assistant runs in Ask mode only, answers from the public
  pages of that one space, cannot change anything, cannot read page history,
  and is told it is talking to an anonymous visitor. It uses the key of the
  space, else the key of the instance, else `CURSOR_API_KEY` (a visitor has no
  personal key), so the owner of the key pays; with no key the panel says Folio
  AI is not set up for the site. A conversation belongs to the browser that
  started it (a random token whose hash is stored), and nobody else can
  continue or read it. Questions are rate limited per address
  (`PUBLIC_ASSISTANT_RUNS_PER_HOUR`, default 20 an hour across all public
  sites) and per site (`PUBLIC_ASSISTANT_SPACE_RUNS_PER_HOUR`, default 200 an
  hour); the counters live in the memory of the server process. Public
  conversations appear in the assistant analytics as "Public visitor". The
  rules in the space's `.agent` folder still apply to these runs, so keep
  secrets out of them. Adds migration 039.
- **Front matter from other tools is kept.** Folio edits only its own keys
  (`id`, `order`, `status`, `icon`, `cover`) inside an existing front matter
  block. Keys written by Docusaurus, MkDocs, Hugo or Jekyll (`title`,
  `sidebar_position`, `slug`, `tags`, `description`, ...), comments, lists and
  quoting stay byte for byte through a scan, a save, a change of icon or order,
  a rename, a copy and a duplicate. A block that cannot be parsed is left
  exactly as it is.
- **A light footprint in a product repository.** A space bound to a folder of a
  repository (a root path such as `docs/`) no longer gets an `id` written into
  its files, neither on the first scan nor when a page is created or edited.
  Ids live in Folio's index and survive moves, renames, copies and restores
  from the trash, and the space's `.folio` metadata file goes into a dotfile
  inside that folder (`docs/.<slug>.folio`) instead of the repository root,
  where site generators ignore it. Spaces that already carry ids in their
  files, or a `<slug>.folio` in the root, keep working as they are, with no
  migration.
- **Images in the repository.** A space administrator can turn on "Store images
  in the repository" (space menu, "Image storage"). New pasted or dropped
  images are then saved in `assets/` of the space's folder (`docs/assets/` for
  a space with a root path), committed with the page and linked by a relative
  path (`../assets/diagram.png`), so they also show on GitHub. Off by default;
  images already in pages do not move.
- **Moving or renaming a page keeps its links working.** Relative links and
  images inside the moved page and its subtree are recalculated for the new
  location, and links to it from other pages are rewritten. The move and every
  rewrite are one commit (`docs: move <old> -> <new>`, `docs: rename ...` for a
  slug), and Undo restores the old place the same way. Only `[text](path)`
  links and images are rewritten, not HTML tags or reference-style links.
- **Make heading on a whiteboard.** Select a free text block that has a first
  line and a body, in Edit mode, and a "Make heading" button appears beside the
  selection: the first line becomes a larger heading of its own, grouped with
  the body, in one undo step. (Excalidraw has no bold inside a text element, so
  this is how a heading is made.) Text inside a shape or a sticky note is not
  offered it.
- **Connect with GitHub.** "Git access" can link a github.com account through
  a GitHub OAuth App instead of a pasted token: one click, GitHub's consent
  screen, and the token is saved for github.com (it replaces a token saved
  there earlier). It appears only when `GITHUB_CLIENT_ID` and
  `GITHUB_CLIENT_SECRET` are set, and is also offered in the "create space"
  and "connect git" dialogs. The token form now names the scopes it needs and
  links to the page where the token is created. See `docs/INSTALL.md`.
- **MCP tools declare their result shape.** All 23 tools now publish an
  `outputSchema` and return `structuredContent` next to the JSON text they
  always returned, so clients and catalogs that read structured output get
  typed results (lists are wrapped in an object: `{"spaces": [...]}`,
  `{"hits": [...]}`, ...; the text form is unchanged). Every tool parameter
  now has a description, including `limit`/`offset` of `folio_table_query`
  and the column fields of `folio_table_add_column`, `folio_table_create`
  and `create_page`. Tool names are unchanged. See `docs/MCP.md`.
- **Replace a file page with a new version.** A PDF, Word, Excel or PowerPoint
  page can now take a new file without becoming a new page: it keeps its
  link, its place in the tree, its icon, its access rules and its stars. Use
  "Replace with new version…" in the page's tree menu, the button in the
  page header (editors only), or drag a file from the desktop onto the open
  page and confirm. After a replace a toast offers "Undo". The new file may
  have a different type (a deck that is now a PDF): the file is renamed and
  every link to it from other pages is rewritten, the same way "Change slug"
  does. A file that is byte for byte the current one changes nothing. The
  usual checks apply (`.pdf`, `.docx`, `.xlsx`, `.pptx`, and the bytes must
  look like the claimed format), and share links cannot replace anything.
- **Version history for file pages, with restore.** Every replace is its own
  Git commit, and whatever was still waiting for the quiet-period commit is
  committed first, so the version you replaced is always in the history. The
  history panel of a file page lists the versions; each shows the file name
  and size it had then, a download of exactly that version and, for a PDF,
  a preview. "Restore this version" puts that file back (and its type) as one
  more commit, so nothing is rewritten and the version you restored over stays
  in the history. New endpoints: `POST /api/pages/:id/file` (replace) and
  `GET /api/pages/:id/history/:sha/file` (the file at a commit). The MCP
  tool for a page at a revision now answers for a file page with its path,
  extension and size; the bytes are not exposed over MCP. Search still finds
  file pages by title only.
- **Status tags.** A short coloured badge inside a sentence, like the status
  lozenge in Confluence: `:status[Done]{color=green}`. Six colours (grey, blue,
  green, yellow, red, purple); grey is the default and is also what a missing
  or unknown colour falls back to. The text is stored as typed and shown in
  capitals, so search, export and copy keep your own spelling. In Live edit the
  tag is one badge that the caret skips over; click it for a popover with a
  text field and the six colours, and insert one from the toolbar button, the
  selection bar or the `/` menu (with text selected it wraps the selection).
  Tags also work inside table cells. Outside Folio the source reads as plain
  `:status[Done]`. Search finds a tag by its text, never by its colour. The
  Confluence import turns status macros into these tags (both the rendered
  lozenge and the storage-format macro), PDF and DOCX export draw them as
  badges, and the assistant knows the syntax.
- **Underline is written `++text++`.** Underline used to be an HTML tag pair
  (`<ins>…</ins>`), and a pair like that could cross a `**` pair and produce
  text nothing could render. `++text++` is a delimiter pair like `~~` and
  `**`, so it nests with bold, italic, strike-through and highlight in any
  order and can never cross them. Exactly two plus signs: `C++` and `a + b`
  stay text. The toolbar button and the hotkey write it, paste and the
  Confluence import write it, and the assistant and MCP descriptions tell
  agents to use it. Existing `<ins>` and `<u>` on pages still render
  underlined, and the underline button reads them too (pressing it on such a
  span removes it). The conversion is also available as a function for anyone
  who wants to rewrite old pages in bulk: it is conservative, leaves any pair
  whose rewrite would not parse exactly as it was, and counts what it skipped.
- **Copy and cut in Live edit keep inline formatting.** Live edit folds the
  markers (`**`, `==`, `++`, link brackets) away, so copying the visible word
  used to put bare text on the clipboard. The selection is now mapped back to
  its Markdown source, and the clipboard gets two flavours: Markdown as plain
  text, and the rendered result as HTML, so Slack, Google Docs and mail keep
  the formatting. Pasting that HTML back into Folio (or HTML copied from
  Reading) converts highlights, status tags and strike-through to Folio's own
  Markdown.
- **Live edit lists look like Reading.** Bullets are drawn by depth (disc,
  circle, square), nested items indent one level at a time with a hanging
  indent, ordered numbers stay real text, and checklist items drop the dash in
  favour of the checkbox. Source mode is unchanged.
- **Emoji reactions on whiteboard shapes.** Select a shape in Edit mode and a
  small reaction button appears at the lower right corner of the selection
  frame; it opens a palette of eleven
  emoji (✅ ❌ 🔧 for yes, no and in progress, then 👍 ❤️ 😂 🎉 🤔 👀 🔥 👏), each
  with a name on hover. A reaction shows up as a chip with a count just below
  the shape; click the chip to add or remove yours, and point at it to see who
  reacted. Reactions are stored in their own shared map of the board's live
  document, one entry per shape, emoji and person, so two people reacting to the
  same shape at the same moment both keep their reaction, and they appear in
  every open tab at once. They do not touch the drawing: no scene edit, no undo
  step, nothing in the board's SVG file or in Git. People who may only view a
  board, and anyone in View mode, see the chips but cannot react.
- **Optional analytics hook for a demo you run (off by default).** Folio sends
  no telemetry: with no key set, the browser never loads an analytics library
  and the server never opens a connection to anyone. An operator who runs a
  public demo can set `FOLIO_POSTHOG_KEY` (and `FOLIO_POSTHOG_HOST`) to send
  anonymous events to a PostHog project of their own: the kind of page opened
  or edited, the space slug and the steps of connecting an AI app, never page
  text, titles, search words, names or e-mail addresses. Visitors are not
  identified and the visit id lives in the tab's session storage, not in a
  cookie; the browser's Do Not Track setting turns it off. See
  `docs/INSTALL.md`.
- **Link previews.** Links to the instance's front page now carry Open Graph
  and Twitter card tags, so LinkedIn, Slack, Telegram and the like show a title,
  a description and a 1200x630 picture. A plain installation gets neutral
  defaults and a Folio card; the public-demo mode has its own text and card.
  `FOLIO_OG_TITLE`, `FOLIO_OG_DESCRIPTION` and `FOLIO_OG_IMAGE` (a path under
  the site or an absolute address) override any of the three. Share links keep
  showing the shared page's own title and excerpt.
- **`search` and `fetch` MCP tools for ChatGPT deep research and company
  knowledge.** ChatGPT only accepts two read-only tools of exactly these
  names. `search(query)` returns `{results: [{id, title, url}]}` and
  `fetch(id)` returns `{id, title, text, url, metadata}` (the page as
  Markdown; a data table as a Markdown table, a board as its labels and
  connections, a PDF or Office file as a note). They apply the same access
  rules as `search_pages` and `read_page`: a page you may not see is "page not
  found", the same answer as for one that does not exist. The server now has
  23 tools.
- **`integrations/`: ready-made setups for AI tools.** Config files and
  instructions for connecting Folio over MCP: a Claude Code plugin (with a
  `folio-wiki` skill and a marketplace file, so `claude plugin marketplace add
  evergreen-it-dev/folio` works), Cursor (`mcp.json` and a rule), VS Code,
  Codex, Open WebUI, two importable n8n workflows (a new GitHub issue becomes a
  table row; a weekly summary page), steps for ChatGPT and Claude (OAuth), and a
  description of an onboarding setup. Placeholders only, no tokens.
- **OAuth 2.1 for MCP: connect Folio from claude.ai, Claude Desktop and
  ChatGPT.** `/mcp` now answers an unauthenticated request with `401` and a
  `WWW-Authenticate` header pointing at the protected-resource metadata, and
  Folio is its own authorization server: discovery documents
  (`/.well-known/oauth-protected-resource`, `/.well-known/oauth-authorization-server`),
  dynamic client registration and Client ID Metadata Documents, authorization
  code with PKCE (S256 only), a consent screen on top of the normal sign-in
  (read, or read and write), one-hour access tokens with rotating 30-day
  refresh tokens, audience binding to `/mcp` (RFC 8707) and revocation
  (`/oauth/revoke`, and "Connected apps" under "API tokens"). Tokens act with
  the rights of the person who approved them; a `read` connection cannot run
  write tools; everything is stored as hashes. Personal access tokens work
  unchanged. Adds migration 034 (five tables).
- **MCP tool annotations and server instructions.** All 21 tools now declare
  `title`, `readOnlyHint`, `destructiveHint`, `idempotentHint` and
  `openWorldHint` explicitly, so clients can skip confirmation for reads and
  ask for it on replacing or deleting tools. The server also sends a short
  `instructions` text on `initialize`.
- **Install kits and a ready-made image.** A workflow publishes the image
  (`ghcr.io/evergreen-it-dev/folio`, amd64 and arm64), and `deploy/` carries
  kits for a plain Linux server (`install.sh`), Coolify, Railway, Render,
  DigitalOcean, Dokploy, CapRover, Easypanel, Portainer and Fly.io, plus a
  smoke check for a fresh installation (`deploy/smoke.mjs`). See
  `docs/INSTALL.md`.
- **Public-demo mode (for running your own demo).** Off unless
  `FOLIO_DEMO_MODE=1`; an ordinary instance never serves any of it. When on,
  the sign-in screen offers one-click demo accounts and a thin banner shows in
  the app. For everyone in that mode the features that could be abused on a
  shared instance are refused with 403: API tokens, the assistant and AI keys,
  git and Confluence endpoints that connect to a host the caller chooses,
  creating spaces, share links, invitations, changing name or username,
  changing a space's visibility or publishing it, and setting shared AI keys;
  uploads are capped (`FOLIO_DEMO_MAX_UPLOAD_MB`, default 5), and a demo
  account cannot change passwords. See `.env.dev.example`.
  Demo accounts may be space administrators (to edit a space's `.agent`
  rules) without being able to break the demo for others: deleting or
  renaming a space, members and roles, git sync, page permissions, emptying
  the trash and removing the `.agent` folder itself answer 403. `/mcp` and the
  OAuth credential endpoints are rate limited per address and size capped
  (`FOLIO_DEMO_MCP_RPM`, `FOLIO_DEMO_MCP_WRITES_PER_HOUR`).
- **`TRUST_PROXY`.** Behind nginx, Traefik or Caddy every visitor used to
  share the proxy's address, so the sign-in rate limit was one bucket for
  everybody. `TRUST_PROXY=true` takes the client address from
  `X-Forwarded-For`, but only from a proxy on a loopback or private address
  and only the entry that proxy appended. Off by default; a bare hop count is
  refused.
- **Assistant feedback and analytics.** Every saved assistant answer can be
  rated 👍 or 👎, the panel asks "Did the assistant solve your question?" after
  every third answer, and the assistant records questions it could not answer
  or was unsure about. Instance administrators get an "Assistant analytics"
  page (`/admin/assistant`) with the conversations, ratings, survey results and
  a "Questions without an answer" list, filtered by space, user and date.
  Opening someone's conversation is recorded in the audit log. Adds migration
  032.
- **Assistant analytics for space administrators.** A person who administers a
  space now sees the "Assistant analytics" entry in the account menu, limited
  to their own spaces: only conversations that ran in those spaces, and inside
  them only the messages of those runs. Counts, first question and dates are
  computed over that visible part, a filter by someone else's space is
  refused, and the page says how many messages are hidden. Instance
  administrators still see everything; a personal access token is still
  refused.
- **"Who opened this conversation".** The page of a conversation in the
  assistant analytics lists who opened it and when (the latest 50, then "and N
  earlier openings"), read from the audit log. Adds migration 033, a partial
  index only.
- **Paste a link over selected text.** Select some words and paste a single
  address: the words become a link to it instead of being replaced. Works in
  the page text and inside table cells. A selection that is already a link or
  an address, a selection inside code, or a clipboard holding anything other
  than one address is replaced as before.
- **Search in the space switcher.** Long space lists scroll inside the menu,
  while the action for creating a new space stays visible.
- Markdown tables have three labelled width modes: narrow, medium and full
  viewport. In narrow and full-width mode the highlighted right edge can be
  dragged to set an exact width. A full-width table may grow past the viewport
  and scroll horizontally inside its own container.
- **A welcome wizard for a fresh installation.** Instead of an empty screen
  with one button, someone who has no space yet gets three steps: what to
  create first (a document, a whiteboard or a data table), what Folio can do,
  and what the assistant is. Then the first space is created with the chosen
  page in it, and a first document opens ready to type in. "Skip" goes
  straight to that result. The tour can be reopened from the account menu.
- **Duplicate** in the page menu of the sidebar. The copy appears next to
  the original together with all of its child pages, is named
  "Title (copy)" and opens at once. Works for documents, whiteboards, data
  tables, forms and file pages; "Copy to…" remains for a copy in another
  place or another space.

### Changed

- **The assistant links the pages behind an unanswered question.** The "what
  is missing" text of a question it could not answer now names the gap briefly
  and links the pages the assistant actually read for it, so an administrator
  can jump straight to the page that should have held the answer. Pages it did
  not open are never linked.
- **The space administrator's note shows space names.** The line saying which
  conversations a space administrator sees now lists the names of their
  spaces instead of their short addresses.
- In "Questions without an answer" the person's own question is now the main
  line, with the assistant's restatement below it as "Assistant's wording";
  older reports that were saved without a run show only the restatement. The
  space filter and the space columns of the assistant analytics show space
  names instead of slugs.
- Interface languages are picked up from the bundle files that exist, so
  adding a language means adding files, not editing code. English is the
  fallback when the browser asks for a language there is no bundle for.
- Texts the server writes into content — the name of the first view of a new
  table, the heading of the link list on an imported whiteboard — follow the
  language of the person who triggers them.
- The assistant's instructions are in English; it answers and writes pages in
  the language it is addressed in.
- Code comments, tests, test data and server error messages are in English.
- In the share menu the checkbox under an existing link is always labelled
  "Include child pages": the tick alone says whether it is on.
- Share links can be listed, created, changed and revoked only from the
  browser. A personal access token, whatever its scope, is refused: the link
  holds an access key. Agents still read a page through a link they already
  have.
- A share link "with child pages" leaves out every page that has its own
  access restrictions, and everything below such a page. The set is checked on
  every visit, so restricting a page later also takes it out of links that
  already exist. A restricted page shared by a link of its own is still shared
  together with its unrestricted children.
- Raw files (`/files/…`) follow page access. A page file is served under the
  rules of that page; any other file is served to a signed-in user unless
  every page that references it is hidden from them, and to a share guest
  only when a page of the share references it. A file no page references
  stays open to the members of the space.
- Uploaded attachments and repository files in an unusual format are
  downloaded instead of being opened in the browser; SVG still opens, but
  without scripts or network access. Common raster images and PDF open as
  before. In particular, a link from a page to a `.html`, `.txt`, `.md`,
  `.json` or `.csv` file, or to a video or audio file, now downloads it
  instead of opening it in the tab.
- URL paths that are not in canonical form (`//`, `/./`, backslashes, an
  encoded `..`) now answer 403.
- Running outside Docker needs Node.js 22 (the image already uses it).
- The assistant checks the `space` and `pageId` sent with a request. A space
  the user cannot read answers `404 space not found`, exactly as a space that
  does not exist; an unknown or inaccessible page answers `404 page not
  found`; a `pageId` without `space` is `400`. Earlier an unknown page id was
  silently ignored. An instance admin who is not a member of a space can no
  longer start an assistant run in it.

### Fixed

- **Repository lists from GitHub and GitLab are complete, and say why they
  fail.** The "create space" dialog follows the provider's pagination (up to
  1,000 repositories over 10 pages, never leaving the original host), and a
  provider failure (invalid token, rate limit, SAML single sign-on required,
  forbidden, unreachable) shows a specific message instead of an empty list.
  Creating a space from a repository without naming a branch asks the remote
  for its real default branch instead of assuming one.
- **A link to a page that sorts later is no longer stored as broken.** The
  first scan of a space classified each page's links while it walked, so a link
  to a page further down the alphabet was recorded as broken and never counted
  as a backlink. Links are now indexed after the whole walk, and a rescan
  re-indexes unchanged pages that held broken links.
- **Formatting keeps its blanks outside the markers.** Every inline formatting
  button leaves a selection made only of blanks alone and keeps leading and
  trailing blanks outside the markers. Pairs are read with the CommonMark
  flanking rules, so an asterisk after a space is not an italic, and pressing
  the button on a broken pair such as `*word *` moves the markers onto the text
  (`*word* `).
- **Headings show plain text in the outline, notes and page title.**
  Highlights, status tags, emphasis, links and escapes are resolved, so the
  outline, the notes panel and a page's title (the first `#` heading) no longer
  show raw markers such as `==text=={.green}`. Heading anchors are unchanged,
  so saved links keep working.
- **A new sticky note opens its text field after Escape.** On a whiteboard,
  after pressing Escape the next new sticky note used to open the previous
  note's text (or nothing). The new note is now the only selection and opens
  for typing.
- **The built-in assistant no longer gets the MCP tools `search` and `fetch`.**
  They exist only because ChatGPT deep research accepts tools with exactly
  those names, and they duplicate `search_pages` and `read_page` (same access
  checks), so the model saw both reading tools twice, and a bare `fetch` looks like a
  web fetch to a model that has no way to open a URL. The assistant now sees
  the other 21 MCP tools in Agent mode and the read-only ones in Ask mode. The
  external `/mcp` endpoint is unchanged and still offers all 23 tools. The
  `pageMeta` test no longer depends on the environment variables of the
  shell that runs it.
- **`docker-compose.yml` passes every documented setting to the app.**
  `TRUST_PROXY`, `FOLIO_DEMO_MODE` and the other `FOLIO_DEMO_*` settings,
  `FOLIO_DEFAULT_REPO_URL` and the assistant deadlines
  (`CURSOR_AGENT_TIMEOUT_MS`, `CURSOR_AGENT_TIMEOUT_MS_AGENT`,
  `CURSOR_AGENT_IDLE_TIMEOUT_MS`) were read from `.env` by nobody, so under
  Compose they silently did nothing. They now reach the container; left empty
  they keep their built-in defaults. `.env.example` and `docs/INSTALL.md`
  describe them.
- **Reading: a loose list keeps its number and its text on one line.** A list
  with blank lines between items wraps each item in a paragraph, and with the
  marker inside the item the number sat alone on the line above the text.
  Markers now hang in a gutter of their own at every level, which also gives
  wrapped lines a hanging indent. Checklists and lists inside table cells keep
  their layout.
- **Confluence import no longer overwrites the space's home page.** Importing
  into an existing space with the default target wrote the imported root page
  over the space's own `index.md`; the tree never lists that file (the space
  home has its own row), so the imported page vanished from the tree and the
  old home was gone. The same happened for a chosen folder that already had a
  page of its own. The root now takes `index.md` only where nothing would be
  replaced or hidden, and otherwise goes into its own folder; importing the
  same tree again updates that folder in place.
- **Formatting inside a table cell is no longer erased on the first
  keystroke.** Cells draw nested formatting (bold inside underline, highlight
  inside bold) instead of showing raw tags and markers, and typing into a
  formatted cell no longer drops its underline and highlight.
- **Someone else's selection no longer hides your text.** When a collaborator
  selected a range, everyone else saw the selected lines turn into a blank gap
  after a few seconds of the collaborator being idle. The text itself was
  intact in the editor, the shared document and on the server; only its
  drawing was hidden by the fade that dims idle collaborators. Folio now draws
  remote selections itself, as a coloured mark that never touches the text's
  visibility, and the fade dims only the colour and the caret. Mixed versions
  keep working, since the presence data is unchanged.
- **The reaction button on a whiteboard no longer follows the pointer.** The
  button used to pop up at whatever shape the pointer crossed, which got in the
  way of drawing and selecting. It now belongs to the selection: select exactly
  one shape in Edit mode and it appears at the lower right corner of the
  selection frame; it stays hidden while you drag, resize, rotate, type or draw,
  and the palette closes when the selection goes away. In View mode, and for
  people who may only view the board, the chips are still shown but cannot be
  clicked.
- **Typed text can no longer be lost between Live edit and Reading.** One
  error raised while the browser saved a local copy of the page used to switch
  the editor's connection to the shared document off for good: from then on
  the editor kept text on screen that the document never received, and it was
  gone when you moved to Reading or reloaded. The connection between the
  editor and the shared text now never switches itself off: after every change
  it checks that both sides agree and repairs any difference, and when the
  editor closes it hands over whatever only it had. The local copy is reopened
  if its storage connection breaks, and it is deleted only after the server has
  confirmed it holds your edits (checked against the server's own state, not
  the socket's "synced" flag). If the server does not take your edits the
  header shows "Not saved", and closing the tab with unconfirmed edits asks
  first. A page you may only view (page access) now opens read-only instead of
  an editor whose typing was silently dropped.
- **The server keeps what a live page holds when a file write fails.** A failed
  write of a page file is retried with growing pauses and the room's snapshot
  stays in the database; the next open continues from the newer snapshot instead
  of the older file. Page files are written atomically (a temporary file, then a
  rename), and the temporary files are excluded from Git commits and cleaned up
  if a crash leaves one behind. Carriage returns (Windows line ends) are
  normalized wherever text enters a live page, which also stops two clients from
  rewriting the same span and doubling it. When the server itself replaces all
  of a live page's text (a file changed outside while the page was closed, an
  API or MCP body write, "Take the version from Git"), the replaced text is
  first saved in a backup table that is pruned by age. Adds migration 035.
- **A single `-` under a paragraph stays a dash.** Typing `-` on the line right
  after a paragraph used to turn the whole paragraph into a heading in the
  editor, because Markdown treats a line of dashes under text as an
  underline-style heading. The editor no longer recognises that form while you
  type; `#` headings, lists, quotes, bold and rules work as before, and Reading
  mode still renders underline-style headings in existing or imported text.
- The "Ask" and "Agent" mode labels in the assistant panel and on the first-run
  screen are now translated into Ukrainian instead of staying in English.
- Asking the same unanswered question twice inside one assistant run no longer
  creates a second report; the text of the first one is kept (or completed, if
  it was empty). The limit of three reports per run is unchanged.
- The "what is missing" text of an unanswered question in the assistant
  analytics is now rendered as Markdown (links open in a new tab; raw HTML and
  `javascript:` links are dropped) instead of showing the markup as text.
- **The trash page scrolls.** A long list of deleted items no longer runs
  past the bottom of the window with no way to reach the rest.
- **The sidebar page tree now updates by itself when someone else changes it.**
  A page created, renamed, moved, deleted or restored by another user, an API or
  MCP client, the assistant, an import or a Git sync used to stay invisible in an
  already open sidebar until the page was reloaded. It now appears within about a
  second. Only people who can read the space are told, and only that something
  changed; the list itself is fetched through the usual access checks, so
  restricted pages stay hidden. During a long import the tree refreshes at a
  relaxed pace instead of after every page.
- The personal "Undo" history of a deleted space no longer shows up in a new space
  created with the same name.
- Choosing "New space" in the Confluence import dialog now starts with an empty
  name field instead of the address of the current space.
- Text typed on the line right under a table no longer joins the table. The
  first character there — a letter or an emoji — used to become one more table
  row and turn the grid back into raw Markdown; a blank line now stays between
  the table and the new text.
- Emoji from the system emoji panel, dead keys and phone keyboards (anything
  typed through an input method) no longer break tables: in an empty cell the
  text was entered twice, and on the line under a table it turned the grid
  into raw Markdown. Enter, Tab, Escape and the arrow keys pressed while an
  input method is composing stay with it instead of moving between cells.
- A whiteboard box no longer looks empty in the picture of a board. When a
  board was created or updated by the assistant, or imported, the label of a
  box could be drawn underneath the box in the preview used by a document that
  embeds the board, by the version history and by the `.excalidraw.svg` file
  in Git, while the canvas itself was fine. The label is now always drawn
  directly above its box, and the stacking order the board was built in is
  kept once the board has been opened and saved. A board that already has the
  problem is corrected by its next save; the server does not rewrite a board's
  file just because the board was opened.
- The AI assistant starts again in the Docker image. After the Cursor SDK
  update, its native parts (built for glibc) could not be loaded by the
  Alpine-based image, so the first question failed with "Error loading shared
  library" on both x86-64 and ARM (Apple Silicon). The image now carries the
  compatibility layer they need, and the build checks that these parts load,
  so an image in which the assistant cannot start fails the build instead of
  failing for the first user.
- Opening an invitation while already signed in now offers a primary
  **Continue** action that accepts the invitation with the current account.
  Signing out remains available as a secondary action.
- A space typed at the edge of formatted text no longer breaks the
  formatting. With the caret right before a bold, italic, struck-through,
  highlighted or underlined phrase, or before a link, the space now goes in
  front of the hidden marker instead of after it, where it used to turn
  `**bold**` into plain text with the asterisks showing.
- The MCP server now reports the product version when a client connects,
  instead of a fixed `1.0.0`. The MCP documentation now matches the code: the
  `create_page` tool takes the text of a new document (REST creation does
  not), and the data table tools are split into three that read and five that
  need the `write` scope.
- A change pushed to Git (for example from an IDE) now reaches a page that is
  open in the editor right after the sync. Before, the open page did not know
  about it: the next keystroke or closing the tab wrote the old version over
  the file, and the change was silently lost. This holds for documents, data
  tables and whiteboards. Text typed a moment before the sync is merged with
  the change from Git instead of being dropped.
- When the same passage was changed in Folio and in Git, the conflict markers
  now show up in the document text and the page stays in the conflict state
  until it is resolved. A data table or whiteboard with a conflict is not
  overwritten until "Take the version from Git" is chosen.
- "Take the version from Git" on a whiteboard now really restores the
  version from Git: the open canvas switches to it, and closing the tab no
  longer writes the discarded version back to the repository.
- Two small fixes in the MCP server found while an agent used it. A document
  made with `create_page` from text that does not start with a heading now
  keeps the title you asked for (it used to be named after the file, for
  example "release-notes"): the heading is added above the text, and a
  leading heading you write yourself is kept and becomes the title. And
  `folio_table_insert` now stores an unticked checkbox as `false` in a column
  you did not fill, as adding a row by hand does, instead of `null`.

### Security

- The request log no longer records the query string of the Google and GitHub
  sign-in callbacks (it carries a one-time code), nor the guest token of a
  public-site Ask Folio AI conversation.
- **The assistant no longer has file or shell tools.** The Cursor agent runs
  without an operating-system sandbox, and its built-in read, search and shell
  tools were not confined to the conversation workspace, so they could open
  the Git repositories of spaces the person cannot read. A run now offers the
  model only Folio's own tools (the MCP tool set, the built-in tool that
  records unanswered questions, and `read_skill`, which returns the shipped
  working instructions by name); access control is therefore the one the
  tools apply to the signed-in person, not the file system's.
- Asking for a space or a page the caller has no role in at all now gets the
  same "space not found" / "page not found" as for one that does not exist,
  in the assistant and over MCP, so private space slugs and page ids cannot
  be probed. A caller with too low a role (a viewer asking to write) is still
  told so.
- Page search over MCP and in the assistant returns nothing for a disabled
  user, as every other read already did.
- Dependency updates close four high-severity advisories. `puppeteer-core` is
  now 25.x (used only to render PDFs with the system Chromium); its browser
  downloader no longer pulls in `extract-zip` (symlink path traversal, no fixed
  version) or `basic-ftp`. The `nanoid` copy bundled through the Mermaid import
  of whiteboards is raised to 5.1.11 or later. `npm audit` reports no known
  vulnerabilities. Running outside Docker now needs Node.js 22.12 or newer.
- A second round of dependency updates closes the seven advisories that were
  still open. `@modelcontextprotocol/sdk` is 1.31 or later (the OAuth client now
  binds stored credentials to the authorization server that issued them; Folio
  itself only uses the SDK's server side and in-process client, so nothing
  changes for it). `@fastify/busboy`, behind multipart uploads, is 3.2.2 (CRLF
  injection through the filename in `Content-Disposition`), `source-map-js` is
  1.2.2, and the Express copy of `proxy-addr` that the SDK brings in is 2.0.8.
  The development-only `shell-quote` (via `concurrently`) is raised with an
  override, and so is `katex` (via Mermaid, 0.18.2 or later). `sprintf-js` has
  no fixed version; it was only reachable through the command-line tool of
  `js-yaml` 3 (inside `gray-matter`), which Folio never runs, so an override now
  gives that tool a dependency-free `argparse` and the package is gone from the
  lock file. `npm audit --omit=dev` reports no known vulnerabilities. A reminder
  for operators: `TRUST_PROXY` takes address lists as written, so write IPv4
  proxies in plain form (`10.0.0.0/8`), not as a short IPv4-mapped IPv6 prefix.
- "Copy to…" and "Duplicate" no longer carry over what the person copying
  cannot open. Before, an editor (or a viewer who could edit another space)
  could copy a page together with its children and read, in the copy, a child
  hidden from them by page access, with its files; copying the root page of a
  space into another space also took the `.agent` folder along. Now a page
  hidden from the person copying is left out together with everything below it
  and the files only such pages use, the `.agent` folder is not copied unless
  the person administers the space, and dot files and folders are never
  copied. The copy of a page that has its own access rules is private to the
  person who made it; sharing it again is a deliberate step.
- A page restricted by page access that was deleted and then restored from the
  trash used to come back open to everyone in the space, and so did restricted
  pages inside a restored folder or a restored space. The trash now keeps who
  could open each restricted page and puts that back together with the page, in
  the same step that makes it visible, narrowed to people who are still members
  of the space. An administrator who was never let into a restricted page no
  longer sees its title or path in the trash. Items that were already in the
  trash before the fix carry no record of their access and are restored as
  before.
- Raw files of a space can no longer be read around page access, and a share
  link to one page no longer opens other files of its space (other pages'
  Markdown and tables, repository internals). Hidden paths (anything starting
  with a dot, such as `.git`), metadata files and symbolic links are never
  served.
- A share link "with child pages" no longer publishes pages that the person
  who made the link cannot read themselves.
- Share-link management is closed to API tokens, so a read-only token can no
  longer obtain the address of an edit link.
- Uploaded attachments are served by their detected content type rather than
  the type the uploader claimed. Verified raster images and PDF are shown
  inline, SVG inline under a policy that blocks scripts and network access,
  other known file types as downloads, anything else as an opaque download;
  every response carries `X-Content-Type-Options: nosniff`. Responses a
  browser has already cached keep their earlier headers until the cache
  expires.
- Files served straight from a space's git repository (`/files/…`) get the
  same safe headers as uploaded attachments: the type comes from the content,
  SVG opens under a policy that blocks scripts and network access, and HTML,
  XML, scripts and unknown types are downloads. Anyone who could commit a file
  to a space used to be able to run a script in a visitor's session this way.
- The assistant no longer loads the `.agent` rules of a space the user cannot
  read. Rules restricted by page access are skipped for people they are hidden
  from. Rules of a space remain part of every member's run, as documented.
  Turns an earlier conversation already contains are not rewritten.
- PDF and DOCX export no longer lets page content or an SVG make the server's
  rendering browser request external or internal addresses. The page is
  rendered with scripts off, every request except inline data blocked, a
  content policy inside the document and a dead network proxy. Remote images
  in a PDF remain possible only where the operator explicitly allows them;
  that setting never applies to SVG rendering for DOCX.
- Updated dependencies with known advisories: Fastify, the Cursor SDK (which
  also drops an old `undici`), `undici`, `fast-uri`, `hono`, `qs`,
  `ip-address`, `brace-expansion` and `dompurify`.
- Upgraded `@fastify/static` to 10.x, which closes a route-guard bypass through
  encoded separators, a path traversal and a bypass through non-canonical URL
  paths.

## [0.1.0] - 2026-09-29

The first public release.

### Included

- Documents in Markdown with three editor modes, callouts, page links,
  mentions, image attachments, light and dark themes.
- Visual editor for Mermaid diagrams: build on a canvas, nine templates.
- Excalidraw whiteboards stored as editable SVG files.
- Data tables with typed columns, saved views, filters and sorting.
- Forms that write answers into a data table, optionally without an account.
- Real-time collaborative editing of documents, tables and whiteboards.
- Git in both directions: empty spaces, cloning a repository, connecting one
  later, conflict list, page history, "take the version from Git" with a
  backup branch.
- Access management: roles per space, private and open spaces, the access
  matrix, page-level access, audit log, invitations, access requests, public
  share links, optional sign-in with Google.
- Preview of PDF, Word, Excel and PowerPoint files as pages.
- MCP endpoint with 21 tools and personal access tokens.
- AI assistant with Ask and Agent modes, customized per space through the
  `.agent` folder. Bring your own subscription: Cursor today.
- Offline mode: write, edit and create pages and whiteboards without a
  connection.
- Import from Confluence, including whiteboards.
- Export to Markdown, PDF, DOCX and YAML, and a zip of a whole space.
- Full-text search, backlinks, trash with restore, notifications.
- Interface in English and Ukrainian.
- One-command installation with Docker Compose, with optional automatic HTTPS.
