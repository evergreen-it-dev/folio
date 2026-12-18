# Contributors

Thank you to everyone who has helped make Folio better. Pull requests to this
repository are ported into the internal tree Folio is developed in and come back
here with their author kept on the commit.

- **sangwoo.kim** ([@adsd2004](https://github.com/adsd2004)) — Korean interface translations (#43); ordered lists in table cells keep their starting number (#21); the image editor closes when you leave the image (#22).
- **Christopher Tso** ([@christso](https://github.com/christso)) — edits from the API and agents no longer overwrite newer browser edits, and browser undo keeps working after them (#13, #14), plus a run of precise bug reports on sync and large spaces.
- **주진현** ([@HarryJhin](https://github.com/HarryJhin)) — installing Folio as an app and reopening saved Markdown documents offline (#27).
- **Damien Degois** ([@babs](https://github.com/babs)) — release images built on native runners and signed (#25); the design for running several replicas (#39); a security review of access control and the fixes in 0.4.9 ([GHSA-q7mj-rv5j-pw2m](https://github.com/evergreen-it-dev/folio/security/advisories/GHSA-q7mj-rv5j-pw2m)); replacing the access token of a connected space and git credential helpers kept away from Folio's tokens (#64), reading a form no longer writes to it (#62), a lost database connection in a transaction and empty folders at boot (#59), restoring a space keeps its agent mode (#58), the dark-theme TODO assignee list (#61) and the space root row actions (#60); zoom, pan and a full-screen viewer for Mermaid diagrams (#71); the MCP tools `delete_page`, `rename_page`, `create_space` and `resolve_comment` (#74, #73); and the benchmark in #39 that found the scan re-reading rewritten files.
- **Marek** ([@marekhanzlik](https://github.com/marekhanzlik)) — typing in the page title keeps what you typed and one H1 marker, and Ctrl+A on a title-only page replaces the title (#56).
- **Yuriy Stryzhak** ([@yuriy-stryzhak](https://github.com/yuriy-stryzhak)) — outline, sidebar and Folio AI settings work on a narrow screen (#53).
- **Dmytro Kupets** ([@Jurdio](https://github.com/Jurdio)) — every heading gets its own anchor when a numbered heading would collide with a duplicate's suffix (#47).
