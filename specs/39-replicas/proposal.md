# Run several replicas behind one address (active/active, one owner per space)

> Proposal by Damien Degois ([babs](https://github.com/babs)), opened as
> [issue #39](https://github.com/evergreen-it-dev/folio/issues/39) on 2 December 2026.
> The text below is copied from the issue as it stood on 4 December 2026, unchanged.
> The issue stays the place for discussion; see [the response](response.md).

## The scenario

Running Folio on Kubernetes with more than one replica, every replica serving clients. A rolling
update, a node drain or a pod crash should not cut editing for everyone, and load should spread
across pods. `data/` sits on a shared `ReadWriteMany` volume; PostgreSQL stays the single database.

## How you do it today

One replica. `docs/HANDOFF.md` says it: "Folio runs as one server process. Real-time rooms and
sockets live in that process, so several processes behind one address need a deliberate design."
Every update or node drain is a full outage for editors.

What breaks with a second replica today:

| Area | Problem |
|---|---|
| Collaborative editing | Yjs rooms live in process memory. Two pods opening the same page seed it independently and both write its file: content gets duplicated. REST, MCP and the assistant also read and write live rooms (more than 60 call sites), so routing only the WebSocket is not enough. |
| Git | Each space is one repository with one writer assumed. Quiet-period commits and periodic fetches run in every process. |
| Locking | The per-space lock runs unlocked when Redis is down or after a 5 s wait. |
| Boot | Every process marks all running assistant runs as failed; migrations take no lock. |
| In-memory state | Assistant runs, page timers, rate limits, print tickets, import jobs, Codex logins. Notifications and session revocation reach only the sockets of the local process. |
| Shared files in `data/` | One `git-credentials.json` for all spaces, rewritten without a lock; the Codex run directory is wiped at every boot. |

## What would help

A design where one pod owns each space and the others relay to it:

- **One owner per space.** The owner holds the space's repository and live rooms. Other pods relay
  HTTP, the collaboration WebSocket and MCP tool calls to it, so the code that touches live rooms
  stays unchanged. The relay uses an internal port not exposed publicly, requests are signed with
  a key derived from `FOLIO_SECRET`, and the owner loads the user itself and re-checks access.
- **Coordination in PostgreSQL.** A lease per pod and an ownership row per space. A pod that loses
  its lease stops writing (fencing), enforced at three points: one module for disk access, one
  helper for git processes, one transaction helper for index rows derived from the disk. Redis
  stays optional (rate limits only).
- **Persist order snapshot, then file, then marker** for docs and tables. It closes a duplication
  path that exists even with a single process when a database write fails.
- **Graceful handover** on SIGTERM: drain the pod's spaces, commit, release.
- **Safe space creation and restore**: reserved in PostgreSQL. Crash cleanup never deletes
  anything under `data/repos`; a failing call only undoes what it created itself, and an
  interrupted space restore resumes with its settings.
- **User-scoped signals** (notifications, revocation, timers) over the existing `LISTEN/NOTIFY`
  connection.
- **Single instance is the degenerate case**: same code path, compose kits unchanged.

**Requirements**: PostgreSQL; a POSIX `ReadWriteMany` filesystem on one mount (atomic `rename`,
cross-pod visibility; not SMB/CIFS or object-store FUSE); `FOLIO_SECRET` set and identical on every
pod.

**Trade-offs**:
- During a PostgreSQL outage, doc and table edits stay in the room and are not written to files.
- Analytics lose the correlation of a visitor across pods.
- Every new route and MCP tool must declare which space it acts on; tests enforce it.

**Out of scope**: replicated Yjs rooms, database sharding or HA, multi-region, load rebalancing,
SMB/CIFS and object-store volumes.

**Delivery**, starting with an uncommitted spike, then independent pull requests:

0. Spike on a real RWX volume (not a pull request): scan and git sync time on a large space, rename atomicity, relay
   latency.
1. Prerequisites that help a single instance too: persist order and markers, git tokens encrypted
   in PostgreSQL, atomic asset writes, boot lock, assistant run transaction, trash ordering.
2. Pod lease, space ownership, fencing, drain, sweeper, health probes (`/healthz`, `/readyz`).
3. Routing: per-route and per-tool space declarations with completeness tests, relay, internal RPC.
4. Cross-pod signals, shared ephemeral state, assistant relay.
5. Documentation and an example Kubernetes manifest.
6. Failure tests: owner killed during edits, owner cut from the database, kill during git merge,
   rolling update under live editing.

**Questions**:

1. Is this direction acceptable, including the lasting rule for new code (declare the space,
   go through the disk and transaction helpers)?
2. Should phase 1 land first as standalone pull requests?
3. The Cursor agent store is one global directory, `data/assistant/state`. With several pods,
   should it stay on the shared volume or become local to each pod?
4. This is a series of pull requests. What cadence suits the upstream synchronization?

<details>
<summary>Draft design (as of commit 9fc3887)</summary>

Draft design as of commit `9fc3887`, to be refined in the implementation spec; file and line references point to that commit.

## Goal and constraints

- Several Kubernetes pods, **all accepting clients** (active/active).
- `data/` on a shared RWX volume (`ReadWriteMany`), mounted on every pod: one POSIX filesystem
  (atomic `rename` within it, a file written on one pod visible to `stat` on another), so not
  SMB/CIFS or object-store FUSE mounts, and no mount option that caches negative lookups.
- Assets: local backend on the RWX volume (`data/assets`) or S3 (`ASSET_BACKEND=s3`), both supported.
- Coordination: **PostgreSQL for everything that guards correctness**. Redis stays optional and
  ephemeral (rate limits only); losing it degrades, never corrupts.
- Single-instance installs keep working: one pod is the degenerate cluster (it owns every space,
  relays nothing). Same code path, no cluster flag. Behaviour change owned: during a PG outage,
  doc and table room edits are not written to files (section 2); PG is already required.

Non-goals: replicated Yjs rooms, sharding the database, moving content out of Git, proactive load
rebalancing.

## Why one owner per space

A space is one Git repo plus the Yjs rooms of its pages; both need a single writer. More than 60
`collab.*` call sites in ~20 files read or write a live room outside the WebSocket. Running every space-scoped
operation on the space's owner leaves them unchanged.

Rejected: ingress stickiness per page (REST/MCP on another pod writes the file under a live room,
which duplicates content); replicated rooms (still needs a single persister per space).

**Core rule: a non-owner never reads or writes `data/repos/<space>` and never touches a room or a
disk-derived index row of that space.** Every code path that would is relayed to the owner or reads
PostgreSQL. Enforced in section 1.

## 1. Ownership, lease, fencing

- Lease is per pod: `pods(id, addr, lease_until)`, renewed every 3 s, TTL 10 s,
  `statement_timeout` 2 s. Pod id is new per registration. Fencing uses `pod_id` only. `pod_id`
  columns elsewhere (`space_owners`, `ai_runs`, `codex_*`, `trash_items.restoring_by_pod`) carry
  no foreign key to `pods`, so the sweeper can delete a `pods` row after cleaning up.
- `space_owners(space PRIMARY KEY, pod_id NULL)`. Claim when the space is needed and has no valid
  owner, never while the local pod drains: `INSERT ... ON CONFLICT (space) DO UPDATE SET pod_id =
  $me WHERE space_owners.pod_id IS NULL OR NOT EXISTS (SELECT 1 FROM pods WHERE id =
  space_owners.pod_id AND lease_until > now())`, with `lock_timeout`. Release sets
  `pod_id = NULL`.
- Local deadline from the **send** time of the last successful renew (`sent_at + TTL - margin`,
  monotonic clock). Past it the pod runs `fencePod()`, then re-registers under a new pod id when
  PG answers again (no process exit).
- `fencePod()` and SIGTERM walk **one registry of everything bound to the pod id**: owned spaces
  (rooms closed without persisting, writers and their retry timers cancelled, git timers stopped,
  per-space caches dropped), git process groups (killed), assistant runs, Codex runs and logins,
  warm slots, pinned jobs, `creating` reservations (aborted, marked failed). Test: the registry is
  empty after a fence. A run aborted by `fencePod()` is flagged `fenced` and writes nothing more;
  every final write of a run (`finishDone`, `finishCancelled`, `finishError`) starts with
  `UPDATE ai_runs ... WHERE id = $1 AND pod_id = $me AND status = 'running' RETURNING id` in the
  same transaction as its `insertMessage`, and stops on zero rows (today the message is inserted
  before `dbFinishRun`, `runs.ts:536-557`). Progress flushes (`dbPersistProgress`, `runs.ts:181`)
  carry the same `AND pod_id = $me AND status = 'running'` guard.
- Enforcement, three choke points:
  1. **Disk access**: every `fs` call on `data/repos` goes through one `spaceFs` module. It maps the
     path to its space and throws when the space is not in the local owned set, or when the call
     runs in an `AsyncLocalStorage` context that does not allow that space: a handler declared
     `none` allows no space (a wrong `none` declaration fails the existing single-process route
     tests); a handler declared `creating` allows only the slug it reserved, once the reservation
     transaction committed. Detached work (`void runImportJob(...)`, timers) starts under
     `als.run` with its own space, never the inherited store. Path computation stays pure:
     `absPath` is joined from `root_path` read with the index row, no cache, no assertion.
     Static test, positive allowlist: no `fs` import anywhere under `server/` except `spaceFs`
     and a named list of modules that never touch `data/repos` (`env.ts`, `serverText.ts`, local
     `assets.ts`, `codexHome.ts`, `workspace.ts`, ...); adding to the list goes through review.
     Exemptions that read `data/repos` directly, all under the boot lock:
     `migrateLegacySpaces`, `registerReposOnBoot`, `prepareSpacesRegistry`.
     `@fastify/static` on `REPOS_DIR` (`fileAccess.ts:402`) serves only after an explicit
     `spaceFs.assertOwned(space)` in its route. `codexHome.ts`/`workspace.ts` take a separate
     `DATA_DIR` constant. `adoptAcrossSpaces` loses its cross-space disk probe.
  2. **Git**: one spawn helper (`spawn` with `detached: true`) for every git call, including the
     ones on `execFile` today (`git.ts:291` clone, `:660` show, `:737` grep, `:967` cat-file,
     `gitTree.ts:72`); it checks ownership of the space it runs in (explicit no-space mode for
     `ls-remote` and clone targets reserved by `creating`), and tracks process groups per space.
     Static test: no other `execFile`/`spawn` of git.
  3. **Disk-derived PG rows** (`pages_index`, `ydoc_state`, `space_files`, link and tag tables):
     written only through `spaceTx(space, fn)`: a short transaction that takes `FOR SHARE` on the
     space's owner row and runs a batch of DB writes, never disk reads. `query`/`queryOne` route to
     the transaction's client through `AsyncLocalStorage` (`withTransaction` nested becomes a
     savepoint); the store is marked closed at `COMMIT`/`ROLLBACK`, and a `query` from a closed
     store throws in tests and goes to the pool in production (`void query(...)` exists, e.g.
     `audit.ts:11`). `scanSpace` reads the disk first, then writes in `spaceTx` batches.
     `DELETE FROM spaces` (space deletion) also runs in `spaceTx`. Connections used by
     `spaceTx` set `idle_in_transaction_session_timeout` below `TTL - margin`, so a partitioned
     owner's transaction cannot hold the row past its lease. `page_access` and `share_links` are
     not disk-derived; they only cascade from the guarded `pages_index` deletes. Static test: no
     mutation of those tables outside `spaceTx`; two-connection test: a claim waits for an open
     `spaceTx`, and succeeds within `TTL + timeout` after a packet-drop partition.
  - Residual risk owned: a pause between the `spaceFs` check and the syscall longer than the
    margin. Bounded by TTL sizing; chaos tests cover it.
- `data/.trash` is not space-owned (trash routes are `none` for the trash dir).
- Acquisition recovery, before serving: `git init` with a first commit when the directory is not
  a Git repository (as `migrateLegacySpaces` does; an interrupted create leaves one), remove stale
  `*.lock` under `.git`, `git merge --abort` / `reset --merge` when `MERGE_HEAD` exists, scan,
  start git timers. No auto-commit until the tree is in a known state.

## 2. Persist order (docs and tables)

Today docs and tables write the file, then the snapshot (`collab.ts:370-398`, `:1513-1515`). A
failed snapshot write leaves the file ahead; the next owner applies the file as an edit (doc:
whole-body replace; table: `setYText`/`upsertByKey` reinsert under new CRDT ids) and a
reconnecting client duplicates content. Boards are unchanged: `reconcileBoardYDoc` keeps the
higher element version per id (`collab.ts:1951-1961`), so a file ahead cannot duplicate.

New order for docs and tables:

1. snapshot with the marker unchanged (through `spaceTx`);
2. file;
3. marker update.

- A failed step 1 writes nothing; the writer retries with backoff. `persistTableDoc` returns its
  outcome instead of being swallowed by `persistDoc` (`collab.ts:333-350`).
- A failed step 2 is the "snapshot ahead of file" path. Docs have it (`collab.ts:2455`); tables
  get the same in `bindTableState`: when the file hash equals the marker but the room
  serialization differs, schedule the writer.
- Markers hash only the CRDT content (doc body; table schema, views and rows as
  `tableDocFromYDoc` serializes them), not order, icon or properties, so those Folio writes do not
  invalidate it. Reconcile is skipped when the file's content hash equals the marker.
- One helper computes the doc marker everywhere: `docContentMarker(body) =
  fileBodyHash(docFileBody(normalizeEol(body)))`, used by `docFileWins`, `bindState` and
  `storeClientSnapshot` (`docFileBody('')` is `'\n'`, `storage.ts:389`, so a raw
  `fileBodyHash('')` would never match). The marker is always written, including the first
  snapshot of an empty doc and offline-created pages: today a missing marker makes the file win
  (`collab.ts:458-461`).
- Writer (`createDebouncedWriter`, `collab.ts:162-204`): single-flight, owns its retry timer,
  `cancel()` clears it and returns the in-flight promise; a room marked `closing` ignores updates.
- Tests per kind: cut PG between steps, reopen with a client holding queued ops, assert no
  duplicate; empty-doc and offline-page cases; a board regression test on `appState` only.

## 3. Handover order (drain on SIGTERM)

1. Mark the space `draining` (new calls answer `421`; `noteActivity` becomes a no-op) and stop its
   git timers.
2. Wait for in-flight requests and jobs of the space (per-space counter), an in-flight
   `performSync`, and `seedingPromises`. The space mutex is not held yet.
3. Mark rooms `closing`, cancel writers and await their in-flight persist, close sockets
   (`writeState` does nothing on a `closing` room), then persist each room once without
   triggering `maybeAutoRenameSlug`; await the renames already started.
4. Take the space mutex once; call `git.commitAll` directly (not `commitNow`, which takes the
   mutex); author = last editor; no push (the next owner pushes).
5. Evict the space from `docs`, `writers`, `seededDocs`, `seedingPromises`, the owned set.
6. `UPDATE space_owners SET pod_id = NULL`; publish `owner(space)` on the bus.

The SIGTERM drain loops until the owned set is empty (claims are refused while draining).
`gitSync.ts:324` and `:431` call the global `collab.flushAll()`: replaced by a per-space flush.

**Space deletion** (`deleteSpace`, and `deletePage` on a space root, `storage.ts:5754`, routed to
the same flow): steps 1-4 (step 2 excludes the deleting request's own slot; step 4 skips the
commit when the directory is not a valid Git repository, so a broken orphan can still be
deleted), then `fs.rename` to
trash and `DELETE FROM spaces` in `spaceTx`, and only then steps 5-6. The space stays owned and
`draining` until its directory has moved.

## 4. Routing

- **Declarative space resolver per route**: `param(:space)`, `page(:id)` via `pages_index`,
  `body(space)`, `body(toSpace)`, `share(:token)`, `trash(:id)` (pages: `space_slug`; `kind =
  'space'`: `creating`), `creating` (`POST /api/spaces`, Confluence import into a new space,
  space restore: runs locally; the slug is computed by the creation primitive and `spaceFs`
  allows only that slug once reserved), `proposal(:id)`,
  `form(:id)`,
  `table(:pageId)`, `art(:token)`, `site` (public sites: `Host`, then the `/public/:slug` prefix
  on the main host; also for the SPA fallback and `/` that read site head data), `run(:runId)` and
  `conversationRun(:conversationId)` (`ai_runs.pod_id`), or `none` (PG only; enforced by
  `spaceFs`). Test: every Fastify route (~300) has a declaration.
- **Owner lookup**: local cache of `space_owners`, invalidated by `owner(space)`. A non-owner target
  answers `421`. On `421` the relay waits for `owner(space)` (bounded by the drain budget) or
  retries with short backoff, claims if the space is free, then replays.
- **Two internal channels**, both on a separate port, not in the public Service, restricted to
  Folio pods by a `NetworkPolicy`, HMAC-signed (key derived from `FOLIO_SECRET`; method, full URL
  with query, the signed headers, `content-length`, timestamp with a short window; body not
  hashed, so uploads stream). The internal port ignores `X-Forwarded-*` and never relays again.
  1. **Client relay** (HTTP and the `/collab/<pageId>` WS upgrade): forwards cookie or bearer and
     `x-folio-client-*` (IP, proto, host computed by the front pod's `TRUST_PROXY`). The owner
     re-authenticates through the normal resolver.
  2. **Internal RPC** `/internal/rpc/*` for calls with no client credential: MCP tool calls from
     the assistant and Codex runs, cross-space copy payloads, chat card building. Carries a signed
     actor (`userId`, `scopes`, `tokenId`, `publicSpace`); the owner reloads the user from PG,
     refuses a disabled user, and runs the full RBAC as for a local call.
- **MCP**: dispatch per tool call in a wrapper inside `buildFolioMcpServer` (around
  `guardReviewMode`, `mcp.ts:595`), the builder shared by `/mcp`, `buildAssistantTools` and
  `codexRunMcp`. Explicit declaration per `registerTool` (`space`, `id`, `page`, `threadId`,
  `skill` resolved in DB, `none`); `prompts/get` included. Test over the 52 tools plus
  `prompts/get`.
- Cases:
  - **Space creation** (`createSpace`, `createSpaceFromRepo`, `restoreSpaceItem`): the
    reservation lives in these primitives, not in the HTTP handlers, so a Confluence import that
    learns its slug after crawling uses it too; detached jobs then enter `als.run` for the new
    space. Order: (1) one short transaction inserts the `spaces` row with a new
    `creating boolean NOT NULL DEFAULT false` column set, plus its `origin`, and `space_owners`
    for the creating pod. This closes the race between pods. `status` and its check constraint
    (`002_git_native.sql:7-9`) are untouched. `listSpaces`, `getSpaceInfo` and `spaceExists`
    filter `NOT creating`; scans skip and routing refuses such spaces. (2) `mkdir` of
    `data/repos/<slug>` **without** `recursive`: `EEXIST` means content Folio does not know
    about, so the reservation is released and the next suffix is tried. (3) Clone or restore
    into it. (4) `creating = false`, with memberships, in one transaction.
  - **The sweeper never deletes anything under `data/repos`.** Only a live, unfenced pod whose
    space is still `creating` undoes its own call on error: it moves a restored target back to
    `trash_path` when that path is free, removes with a non-recursive `rmdir` the now empty
    directories it created in step 2, removes for a `new` origin the directory it created and
    filled (and the git token), all through `spaceFs`/`spaceTx`; then it deletes the `creating`
    row, releases `space_owners` and its owned-set entry. A fenced pod, or one whose space is
    already ready, does nothing. A directory left behind by a crash is registered at the next
    boot by `registerReposOnBoot` (`storage.ts:881`) as a private memberless space, listed only
    in `/admin/spaces`: visible, never lost.
  - **Trash restore** (page or space) claims its row durably in step 1:
    `UPDATE trash_items SET restoring_by_pod = $me WHERE id = $1 AND restoring_by_pod IS NULL
    RETURNING *`. A space restore also records `restoring_target_slug` before its `rename`; the
    sweeper keeps it. While it is set, `requireTrashContent` never deletes the row,
    `registerReposOnBoot` skips that directory, and a retry resumes from
    `data/repos/<restoring_target_slug>` with the row's payload (members, groups, access,
    publishing settings, remote, `rootPath`, light footprint), so a crash after the `rename`
    loses nothing. The purge helper filters claimed rows. On success, deleting the trash row and
    `creating = false` commit in one transaction. A page restore that fails after its `rename`
    (`trash/service.ts:387-403`: sidecars, `scanSpace`, row delete) moves the files back before
    clearing `restoring_by_pod`, so a retry finds them. Tests: a restore that throws on a live
    pod, page and space, can be retried at once; a pod killed after the `rename` of a space
    restore, full repository and `rootPath`, is resumed with its settings.
  - Confluence import: relayed to the owner when `targetSpace` resolves to an existing space;
    otherwise runs locally and creates its space through the primitive above. Job status in PG,
    read directly (`none`).
  - Cross-space copy: runs on the `toSpace` owner; the source owner builds the full payload over
    the internal RPC (files, live overrides, sidecars, artifacts, hidden pages excluded).
  - Trash: one helper for `purgeTrashItem`, `emptyTrash` and `purgeExpiredLazily`
    (`trash/service.ts:174-186`): `DELETE ... RETURNING` first, then the files.
  - Chat link previews: the whole `buildCard` runs on the owner through the internal RPC.
  - `GET /api/spaces`, `/api/admin/spaces`: conflicts read from a PG column written by
    `performSync`/`resolveConflict`; `setSpaceStatus` writes through `spaceTx`.

## 5. User-scoped signals

- Bus `folio_bus` on the existing `LISTEN` connection of `treeSignal.ts`. Compact messages, never
  session tokens, bounded batches under 8000 bytes: `notify(userId, notificationId)`,
  `refresh(userIds[])`, `timer(space, pageId?, state, rev)`, `disconnect(userId | tokenHash)`,
  `invalidate(kind, key)`, `owner(space)`, `properties(space, pageId, etag)`.
- Each pod computes the audience for its own `/events` sockets.
- `propertiesSignal`: only the owner reacts to the DB notification, computes the etag and publishes
  `properties(...)`; other pods fan out from the bus.
- Page timer routes are relayed to the owner; the fan-out goes through the bus.
- Safety net for lost messages: every session-authenticated socket rechecks its session every 60 s.
- `hostCache`: 10 s TTL plus `invalidate` on visibility change, `public-settings` and `deleteSpace`.

## 6. Ephemeral state

| State | Target |
|---|---|
| Rate limits (login, `rateLimit.ts`, `demoLimits.ts`, `oauth/routes.ts`, `forms/rateLimit.ts`, `chat/connect.ts`) | Redis sorted sets (existing helper), memory fallback |
| Print tickets, `spaceImportProgress`, Slack `seenEvents` | PG `UNLOGGED` tables with expiry |
| Confluence job status | PG row, read directly |
| Codex device login | `codex_logins(user_id PRIMARY KEY, pod_id)`, insert `ON CONFLICT DO NOTHING`, calls relayed to that pod, swept when the pod lease expired |
| `analytics.visitors` | unchanged; cross-pod correlation loss accepted (opt-in, best effort) |

## 7. Assistant

- One transport: relay. `ai_runs.pod_id`; events and stop (private, public, by run or by
  conversation) relayed to it; `loadTerminalFromDb` when the run ended or its pod is dead.
- `POST /api/assistant/runs`, `/chat/stream`, public `.../assistant/runs` and `/warm` relayed to the
  owner of the run's space. Tool calls on other spaces go through the MCP dispatch and the internal
  RPC (section 4).
- `insertMessage` and `dbInsertRun` in one transaction; `UNIQUE (conversation_id) WHERE status =
  'running'`; `23505` answers 409.
- `/runs/active`, `/chat`, `/conversations` read active runs from PG.
- The sweeper marks `running` runs of pods with an expired lease as `error`; replaces
  `recoverAfterRestart`. A fenced pod's own runs are aborted first by `fencePod()`.
- `CODEX_RUN_ROOT` and `CURSOR_AGENT_WORKSPACE_ROOT` on a local `emptyDir`.
- Codex per-user lock: `codex_user_locks(user_id PRIMARY KEY, pod_id, lease_until)` renewed during
  the run; no PG connection held for the run.
- Cursor JSONL store on the RWX volume: open question.

## 8. Secrets and shared files

- Registration in `pods` runs under the boot advisory lock. PG stores
  `sha256('folio-keyid:' + FOLIO_SECRET)`; a pod refuses to register when another pod is live and
  its secret is missing, or when its fingerprint differs from the stored one.
- Git tokens: when `FOLIO_SECRET` is set, imported from `data/system/git-credentials.json` into PG
  (encrypted like shared AI keys), file removed only after a verified import. `git.ts` decrypts and
  passes `FOLIO_ONEOFF_TOKEN` to an `askpass.mjs` shipped read-only in the image. Without
  `FOLIO_SECRET` (single pod only, guarded above) the file path stays as today.
- Compose kits keep generating `.folio-secret` (single instance, unchanged).
- Local assets: temp file in the same directory, then `rename`.

## 9. Boot and periodic jobs

- Boot advisory lock (session, dedicated client) around: migrations, `prepareSpacesRegistry`,
  `importJsonIfNeeded`, `backfillTrashFromDisk`, `syncEnvProviders`, pod registration.
- No scan at boot; scan at acquisition. The admin boot-scan report becomes the pod's acquisition
  scan report.
- Single-runner jobs (review reminders, `pruneTextBackups`, sweeper): session `pg_try_advisory_lock`
  on a dedicated `PoolClient`, released in `finally`.
- Sweeper, per pod id with no live lease (`NOT EXISTS (SELECT 1 FROM pods WHERE id = pod_id AND
  lease_until > now())`, so a deregistered pod is swept too; deregistration only expires
  `lease_until`, the sweeper deletes `pods` rows once their resources are clean; test: SIGTERM
  with an active run and Codex lock): `running` runs -> `error`; `codex_logins`, `codex_user_locks`
  removed; `space_owners.pod_id` set to `NULL`; `creating` rows deleted, except those of a space
  restore with `restoring_target_slug` set, which the retry resumes; `restoring_by_pod` cleared.
  **PG only, never the disk**: a half-created directory stays and is registered at the next boot
  (section 4). Test: kill a pod mid-create and mid-restore, nothing under `data/repos`
  disappears.
- `createSpaceFromRepo` today deletes the row before the directory (`storage.ts:3569-3572`); it
  follows the live-pod undo of section 4 (directory it created, token, then row).
- Space mutex on the owner replaces `withSpaceLock`: re-entrance asserted through
  `AsyncLocalStorage` (throws in tests), wait timeout throws instead of running unlocked.

## 10. Health and lifecycle

- `/healthz` (liveness, process) with `/api/health` kept as an alias for the compose kits.
- `/readyz`: PG reachable, lease valid, not draining.
- SIGTERM: `/readyz` 503, drain until the owned set is empty (section 3), then the pod registry
  walk of `fencePod()` for what remains (runs, Codex, warm slots), stop the renew timer and await
  its in-flight request, deregister (expire `lease_until`), exit.
  `terminationGracePeriodSeconds` sized for the drain.

## Phases

0. Spike (not committed): on the target RWX volume, `scanSpace` and git sync on the largest real
   space, cross-pod visibility of a new file, atomic `rename` of a file and of a directory between
   `data/repos` and `data/.trash`; WS proxy latency.
1. Prerequisites, valid in single-process too: persist order and content markers for docs and
   tables, writer single-flight, boot lock, local run roots, git tokens in PG when a secret exists
   + askpass, git spawn helper, atomic asset write, run transaction + unique index, trash delete
   helper, page-restore undo after `rename`, space mutex with re-entrance assertion, `spaceFs`
   module and `query` routing through `AsyncLocalStorage`.
2. Pod lease, space ownership, the three choke points with their tests, `fencePod()` registry,
   acquisition recovery, drain and space deletion flow, sweeper, probes.
3. Routing: route and tool declarations with completeness tests, client relay and internal RPC,
   `NetworkPolicy`, `creating` reservation, special cases.
4. Bus, ephemeral state, assistant relay.
5. Docs (HANDOFF, LIMITATIONS), Kubernetes manifest.
6. Chaos tests: `kill -9` of an owner during edits, packet-drop partition of an owner (claim within
   `TTL + timeout`, no duplicate doc or table content), kill during git merge, kill mid-create and
   mid-restore (nothing under `data/repos` lost), rolling update under live editing, simultaneous
   boots.

## Open questions

- Expected pod and space counts.
- Cursor agent store: one global `JsonlLocalAgentStore` in `data/assistant/state`
  (`cursorRuntime.ts:100`, `workspace.ts:39`). Shared on the RWX volume, or local per pod?

</details>
