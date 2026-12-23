# Several replicas: response to issue #39

Sergii Kravtsov, 4 December 2026. A response to [the proposal](proposal.md) by Damien Degois.

## Summary

I accept the direction of [issue #39](https://github.com/evergreen-it-dev/folio/issues/39): one owner per space, coordination in PostgreSQL. I propose to get there in three steps instead of one series: the prerequisites now, a hot standby as a milestone of its own, and the relay between pods only after that.

- **The design holds up against the code.** I checked the claims of the issue against upstream `main`. Nearly all are confirmed, five are imprecise, and none of those breaks the design.
- **Phase 1 is welcome, with two items moved later.** It fixes eight real single-process defects, and I want those fixes whether or not replicas follow.
- **Two gaps need a decision before phase 2.** A rolling update runs two code versions on one schema, and a 10 s lease with no cluster flag makes a single pod more fragile than it is today.
- **The relay needs a stricter security contract.** The access checks stay sound because the owner runs the normal handler. The internal port and the signed actor add attack surface, and I list ten requirements for them.
- **I cannot test this myself.** I run Folio as a single container. Failure tests that run in CI are a condition for the relay, not a later phase.
- **The assistant code is about to move.** An OpenAI-compatible runtime for the assistant is planned upstream ([discussion #40](https://github.com/evergreen-it-dev/folio/discussions/40)). It touches the same files as your assistant changes, so those need sequencing.

The sections below give the evidence, the alternatives I weighed, the staged plan, answers to your four questions and a few questions back to you.

## What I verified in the code

Nearly every claim in the issue is confirmed on upstream `main` as of 4 December 2026. File references below are to that tree; the public tree can differ by a few lines.

| Claim in the issue | Verdict | What the code says |
| --- | --- | --- |
| Yjs rooms live in process memory; a second process duplicates content | Confirmed | `writers`, `seededDocs`, `seedingPromises` in `collab.ts` are per process |
| More than 60 `collab.*` call sites outside the WebSocket | Confirmed | 78 call sites in 23 files |
| Docs and tables write the file before the snapshot | Confirmed | `persistDoc`: `writeDocBodyIfChanged`, then `storeSnapshot`; tables the same |
| The duplication path exists with a single process | Confirmed, narrow | It needs a failed database write plus a room close or a crash before one of up to 8 retries succeeds |
| A failed table persist is swallowed | Confirmed | `persistDoc` logs it and returns success; no retry, no marker for tables |
| The space lock runs unlocked | Confirmed | `withSpaceLock`: without Redis or after a 5 s wait; 26 call sites |
| Git timers run in every process | Confirmed | Commit after 90 s of quiet, fetch every 3 minutes |
| One `git-credentials.json`, rewritten without a lock | Confirmed | Read, modify, write; concurrent writes lose updates |
| Migrations take no lock; boot fails every running assistant run | Confirmed | `runMigrations`; `recoverAfterRestart` has no owner filter |
| Space creation: slug race, row deleted before the directory | Confirmed | `uniqueSpaceSlug` is check-then-act; cleanup order in `createSpaceFromRepo` |
| Trash: files removed before the row; restore has no undo | Confirmed | `purgeExpiredLazily`, `requireTrashContent` |
| Local asset writes are not atomic | Confirmed | `localPut` writes in place; page files already use `writeFileAtomic` |
| 52 MCP tools | Exact | `mcp.test.ts` asserts the number |
| About 300 routes | Low | 337 routes in 40 files, plus what sits outside the route declarations (see "Routes outside the route declarations" below) |
| An existing Redis sorted-set helper for rate limits | Imprecise | `db/redis.ts` only has the login limiter; a generic one has to be written |
| Assistant runs go to the owner of the run's space | Imprecise | A conversation is not bound to a space, and the space of a run can be null |
| `page_access` only cascades from `pages_index` | Imprecise | The scan inserts `page_access` rows when it restores access rules |
| The list of disk-derived tables | Incomplete | `page_headings`, `page_blocks`, `artifact_state` and `page_text_backups` are missing |

One point I traced by hand. The new order of snapshot, file, marker does close the duplication path. After a crash between the file and the marker, the file text equals the snapshot text, so `bindState` sees no difference and skips the whole-body replace.

## Where I agree

The base model is right: a Git repository and a Yjs room both need one writer, and the space is the boundary of both.

- **The rejected options are rejected for the right reason.** Ingress stickiness per page cannot work while REST, MCP and the assistant write into live rooms outside the WebSocket.
- **Coordination belongs in PostgreSQL.** Redis is optional here and degrades silently. The page-tree signals already run over `LISTEN/NOTIFY` and already work with several processes.
- **The single-process defects are real.** Persist order, the swallowed table persist, the lock that runs unlocked, the credentials file, trash restore, space creation, asset writes and the writer that is not single-flight.
- **A single instance stays the degenerate case.** One code path is the right goal. I differ only on the lease behaviour of a lone pod, described below.
- **The sweeper never deletes from disk.** An orphan space in the admin list is a better failure than a lost repository.
- **The trade-offs are stated.** No file writes during a PostgreSQL outage, no visitor correlation across pods, and a residual window between the ownership check and the syscall.
- **Measure first.** A spike on the real volume before any pull request is the right order.

## What I would change

Five correctness concerns are either absent from the draft or acknowledged without a remedy. The first two I would want settled before phase 2.

### Mixed versions during a rolling update

A rolling update leaves old pods serving on a schema that the new pod has just migrated. The boot lock serializes the migrations but does not stop old code from running against the new schema. Upstream migrations are not written to be backward compatible, and old and new pods would also exchange relay and RPC calls.

I would add a version gate. Each pod registers its code version. When a newer version registers, older pods stop claiming, release their spaces and go not ready, and the new pod migrates after that. The alternative is expand-and-contract discipline for every future migration, which I do not want to take on.

A consequence: with the gate, an upgrade is a short handover, not zero downtime. That is the same result a hot standby gives.

### A database blip on a single pod

The lease lasts 10 s and there is no cluster flag. A managed PostgreSQL failover takes longer than that. Every pod then fences itself: rooms close without persisting, assistant runs abort, sockets drop.

Today a single process rides out the same blip with retries. With the same code path and no flag, every single-container install gets worse behaviour than it has now, mine included. I would make cluster mode an explicit opt-in. Without it, a lone pod does not fence itself, because no other pod can take over.

### Late writes from a fenced owner

Fencing is cooperative and the volume does not know about it. A write stalled on a network filesystem can complete after the lease is lost. A kill signal does not reach a process blocked in I/O on a hard mount.

The late file then differs from the marker. On the next open it looks like an external edit, the file wins, and the newer text is replaced. `page_text_backups` keeps a copy, but someone has to restore it by hand. I would like the failure tests to include a stalled volume on the old owner, and the spec to say what the new owner does when it finds such a file.

### Attribute caching on the shared volume

`scanSpace` decides what to re-index from the modification time and the size. A pod that re-registers after a fence without a process exit keeps the same mount, and may see stale attributes for a space it owned a moment ago. The issue only excludes negative lookup caching. I would like the documentation to name the mount options and the filesystems that were tested.

### The cost and the role of the acquisition scan

Moving the scan from boot to acquisition means the first request to a cold space waits for the scan and the Git recovery. A rolling update of N pods hands every space over at least once.

The boot scan also does two things the draft does not replace. It repairs the index after changes made outside Folio, and it writes to disk: it mints ids into files and removes orphan temporary files.

## Security requirements for the relay and the internal port

The relay adds a second listener that accepts requests on behalf of any user. Today no such surface exists: every request passes the public authentication path. I would treat the ten points below as acceptance criteria for the relay pull requests, and I would ask for a separate security review of that stage.

| # | Requirement | Why |
| --- | --- | --- |
| 1 | The RPC signature covers the method, the path, a hash of the body, a nonce, the sender pod id and the target pod id. The accepted time window is 30 s or less. | A signature over the path and a timestamp alone lets a captured request be replayed with another body or against another pod. |
| 2 | Git runs with a clean environment, and every use of `FOLIO_SECRET` gets its own derived key with a label (HKDF). | Git and its hooks inherit the whole server environment today, including `FOLIO_SECRET` and `DATABASE_URL`. A hook in an imported repository could read the secret and then sign internal calls. |
| 3 | The public listener strips every `x-folio-client-*` and actor header. `/internal/*` exists only on the internal listener. | Otherwise a client can forge the identity that the relay is supposed to carry. |
| 4 | The front pod authenticates and authorizes before it resolves or claims a space. Anonymous routes can claim only public spaces. Responses do not reveal whether a space exists or who owns it. | Unauthenticated requests could otherwise force acquisition scans and ownership moves, which is a cheap denial of service and an enumeration channel. |
| 5 | A pod relays only to pods with a live lease. The address cache lives no longer than the lease. The addressee proves it holds the key before the session cookie is sent, or the hop uses TLS. | A stale address can belong to another workload after a reschedule, and the relay forwards user cookies. |
| 6 | The signature is sufficient on its own. No route on the internal port is unsigned, and the design does not depend on a NetworkPolicy. | Many clusters run without enforced network policies. |
| 7 | Server-side fetchers get a private-address guard with an allowlist that the administrator sets. | The Confluence import and the Git provider calls fetch URLs supplied by users. With an internal port inside the cluster, that becomes a way to reach it. The allowlist matters because private addresses are a legitimate target: a self-hosted Git server today, and a self-hosted model endpoint once the OpenAI-compatible runtime lands. |
| 8 | `TRUST_PROXY` takes an explicit ingress CIDR in cluster mode, and `PUBLIC_URL` is mandatory. | `TRUST_PROXY=true` trusts every private range today. In a cluster that includes every other pod. |
| 9 | Bus messages are hints. The receiver reads the truth from the tables again. The 60 s fallback for access revocation is documented. | `NOTIFY` is available to anything that can reach the database, and a message can be lost. |
| 10 | Cluster mode requires a secret of at least 32 random bytes. Secret rotation is documented as a full stop, not a rolling update. | The secret now also signs calls between pods, and pods with different secrets cannot talk to each other. |

Four smaller notes, none of them blocking:

- **`askpass.mjs` has no host binding.** It answers any host that asks. Moving it into the image, as you propose, is the right moment to bind the answer to the host of the remote.
- **The container runs as root, and Chromium runs with `--no-sandbox`.** I would like the reference manifest to set `runAsNonRoot` and `fsGroup`. That needs a check on the shared volume in the spike.
- **Rate limits are kept per process when Redis is absent.** With N pods, every limit is N times looser. Cluster mode should either require Redis for limits or move the counters to PostgreSQL.
- **The audit log records neither the client address nor the pod id.** Both become necessary once a request can cross pods.

This section names weaknesses that exist in the current code. Requirement 2 and the host binding are on my list regardless of replicas.

## What the draft does not cover yet

These came up while I traced the code. None of them changes the design. Each needs a line in the spec.

- **Assistant runs without a space.** A conversation is not bound to a space, and a run can touch several spaces or none. The draft routes runs by space. It needs a rule for which pod owns such a run.
- **`pageIdClaims`.** This in-process map guards page id allocation. With several pods it needs an owner or a database constraint.
- **`rootPathCache` and `lightFootprintCache`.** Both are per-process caches of facts that another pod can change.
- **Tables that the scan writes.** `page_headings`, `page_blocks`, `artifact_state`, `page_text_backups` and `page_access` are derived from disk and need the same fencing as `pages`.
- **The scan repairs and mutates.** It mints ids into files and removes orphan temporary files, so it is a writer and has to run under ownership.
- **`backfillTrashFromDisk`.** It runs at boot on every pod and can race with a delete on the owner.
- **Delete of a page or a space.** The rename on disk happens before the `trash_items` insert. A crash in between leaves a trashed directory that no table knows about.
- **`askpass.mjs` is rewritten at every boot.** On a shared volume one pod rewrites the file while another executes it. Moving it into the image solves this, and I would do it in the first stage.
- **More per-process limits.** The Teams SSO routes and the assistant warm-up each keep their own in-memory limiter.
- **The PDF export queue.** Each pod starts its own Chromium with its own queue. The total memory use scales with the pod count.
- **Routes outside the route declarations.** `/art/*` and `/a/*` are ordinary Fastify routes (`app.get('/art/*')` in `server/artifact/serve.ts`, `app.get('/a/:sha/:filename')` in `server/assetRoute.ts`), so they take a declaration like any other. What is not declared per route is the two WebSocket upgrades wired on the HTTP server (`collab.ts` and `notifications/socket.ts`), the `onRequest` hook that answers `/` and `/index.html`, `@fastify/static`, and the SPA `setNotFoundHandler`, which reads public site and share data (all in `server/index.ts`). A relay built on route declarations has to cover those four separately, and so does the completeness test. (Corrected on 17 December, see the follow-up below.)

## Alternatives

A hot standby gives most of the availability your design is after, for roughly a third of the work. It is also a step inside your design, not a different road.

| Option | What it gives | What it does not give | What it needs from your design |
| --- | --- | --- | --- |
| **A. One pod, fast restart** | An upgrade costs seconds of downtime. No edit is lost, because the client keeps edits offline. | Survival of a node failure. Spreading the load. | Phase 1 only, plus the `/healthz` and `/readyz` probes. |
| **B. Hot standby: one lease for the whole instance** | Upgrades and pod failures need no manual action. The switch takes about the lease time plus the recovery. | Spreading the load. | Phase 1, and phase 2 without ownership per space. |
| **C. Active/active, one owner per space (your design)** | Everything in B. The load is shared between pods, and a pod failure touches only its own spaces. | Replicated rooms and rebalancing, which you already exclude. | All phases, 0 to 6. |
| **D. Routing by space at the ingress** | Spreading the load without a relay inside Folio. | It does not work: most routes address a page by id, with no space in the address. | Rejected, as in your draft. |

Three observations decide the choice for me.

- **In C, an owner failure still interrupts editing.** The clients of its spaces wait for the lease to expire, then for the claim and the scan. The gain of C over B is not continuity. It is that the other spaces are untouched and the load is shared.
- **B is a subset of C.** One lease for the instance equals the case where one pod owns every space. The lease, the fencing, the handover on SIGTERM and the recovery on acquisition are written once and reused. `/readyz` gives the load balancer what it needs: only the lease holder receives traffic.
- **B needs no lasting rule for new code.** Space declarations on routes and MCP tools, the internal port and the signature appear only in C. That is the part of the design that costs the most to maintain.

I do not have a workload today that one process cannot carry, so for my own deployment the value is availability, and B delivers it. Your needs may differ, which is why I ask about them at the end.

My proposal is to ship B as a milestone of its own and let it run in your cluster before the relay work starts.

## Proposed plan

I accept the direction in stages: the prerequisites now, a hot standby as a milestone of its own, and the relay between pods only after that milestone has passed its gate.

```mermaid
flowchart LR
  S0["Stage 0<br/>Spike in your cluster"] --> S1["Stage 1<br/>Prerequisites,<br/>nine pull requests"]
  S1 --> G1{"Gate 1<br/>about two weeks<br/>on my production"}
  G1 --> S2["Stage 2<br/>Hot standby"]
  S2 --> G2{"Gate 2<br/>failure tests in CI,<br/>spike numbers in bounds,<br/>security review,<br/>two-week soak"}
  G2 --> S3["Stage 3<br/>Ownership per space<br/>and the relay"]
  S3 --> S4["Stage 4<br/>Finishing"]
```

The diamonds are the conditions for moving on. Gate 2 was reworded on 17 December from a fixed month in your cluster to measurable conditions; see the follow-up at the end.

### Stage 0. The spike in your cluster

Not a pull request. To your list (scan and Git sync time on the largest space, rename atomicity, file visibility between pods, WebSocket relay latency) I would add three measurements:

- what happens when a write of the old owner stalls on the volume and completes after the lease is lost;
- whether a pod sees stale file attributes after it re-registers within the same process, and which mount options remove that;
- how long a full acquisition of a cold space takes: the scan plus the Git recovery.

Two smaller checks would also help: whether the volume works with `runAsNonRoot` and `fsGroup`, and whether the Cursor agent keeps anything between turns in its working directory under `data/assistant/workspaces`.

### Stage 1. Prerequisites

Separate pull requests, each useful to a single process. You write them, I review and port them upstream with your authorship. The order follows the benefit to a single process:

1. The persist order snapshot, file, marker for documents and tables. A marker and a retry for tables, a single-flight room writer, and tests that cut the database between the steps.
2. An in-process mutex per space in place of the Redis lock. It fails on timeout and never runs unlocked. (Today `withSpaceLock` proceeds without the lock when Redis is absent or the wait runs out; see the follow-up.)
3. Git tokens of spaces in PostgreSQL, `askpass` in the image with a host binding, and a clean environment for git.
4. One spawn helper for git in place of the direct calls.
5. Atomic writes for assets and whiteboard files.
6. The boot lock around the migrations and the space registration.
7. Assistant runs: the message and the run in one transaction, and a unique index on the active run of a conversation.
8. Trash: the row before the files on purge, a rollback of restore after the rename, and the `trash_items` insert before the rename on delete.
9. Address reservation when a space is created.

I would move two items out of your phase 1: the `spaceFs` module and the routing of `query` through `AsyncLocalStorage`. They do not help a single process and they touch almost all of the server code. Their place is stage 3.

One refinement to item 1. Store the hash of the file that is about to be written together with the snapshot. On open, a file with that hash is recognized as Folio's own write even when the marker was never updated. That removes the last ambiguity between "the snapshot is newer than the file" and "the file was edited outside".

One sequencing note on item 7. An OpenAI-compatible runtime for the assistant is coming upstream ([discussion #40](https://github.com/evergreen-it-dev/folio/discussions/40)). It changes the same files: the run lifecycle and the runtime selection. Please leave item 7 for last. (Superseded on 17 December: I take item 7 myself, in parallel with your item 1; see the follow-up.) I will either land the runtime first or take item 7 myself together with it, so that you do not rebase against a moving target. I will build the new runtime the way the Claude API runtime works: the history is replayed from PostgreSQL and nothing is kept on the pod's disk or in its memory between turns.

### Stage 2. Hot standby

One lease for the whole instance. The pod that holds it owns every space. The other pod waits and receives no traffic. This stage contains the pod lease, the fencing, the handover on SIGTERM, the recovery on acquisition, the `/healthz` and `/readyz` probes and the sweeper.

My two conditions for this stage:

- **Explicit opt-in.** Without a cluster setting, a single process behaves as it does today and does not fence itself when PostgreSQL pauses.
- **A version gate.** A pod registers its code version. When a newer one appears, the older pods give up the lease and stop serving until the migrations finish.

### Stage 3. Ownership per space and the relay

This starts only after the second gate. The acceptance conditions:

- the ten security requirements are met, and the internal port has had a separate security review;
- the failure tests run in CI on docker compose: two application containers, a shared volume, PostgreSQL and a network cut between them;
- the completeness tests cover all 337 routes, both WebSocket upgrades, the static files and the 52 MCP tools;
- the gaps from "What the draft does not cover yet" are settled in the spec;
- the feature ships with an "experimental" label.

I would do the wide mechanical changes upstream myself, following your spec: moving the 43 files to `spaceFs` and adding the declarations to the routes. That keeps the series from conflicting with the other work in progress. The lease, the fencing and the relay logic stay yours.

### Stage 4. Finishing

The signal bus between pods, the shared ephemeral state, the assistant relay, the documentation and a reference Kubernetes manifest with `runAsNonRoot`.

## Answers to your four questions

| Question | Answer | Conditions |
| --- | --- | --- |
| 1. Is the direction acceptable, including the lasting rule for new code? | Yes to the model: one owner per space, coordination in PostgreSQL. I accept the lasting rule from stage 3 on, and only together with the completeness tests that enforce it. | Hot standby first. Explicit opt-in in place of "no flag". A version gate. The security requirements for the internal port. |
| 2. Should phase 1 ship first, as separate pull requests? | Yes, starting with the persist order. | Without `spaceFs` and without the routing of `query` through `AsyncLocalStorage`. Both move to stage 3. The assistant item goes last. |
| 3. The Cursor agent store: shared volume or local to the pod? | The shared volume. With a local store, `resumeOrCreateAgent` on another pod creates an empty agent under the same id, and the model silently loses its context. | The unique index on the active run of a conversation excludes concurrent writes. Cursor is the only runtime where this matters: the Claude API runtime keeps nothing on disk, and the OpenAI-compatible runtime will not either. |
| 4. Which cadence works for syncing with upstream? | One pull request at a time against the public `main`. I port each accepted one upstream with your authorship and publish the next snapshot before you start the following one. | I do the wide mechanical changes upstream. Tell me which review turnaround you need and I will say whether I can hold it. |

One check remains open for question 3, and it belongs in the spike: whether the Cursor agent keeps anything between turns in its working directory. If it does, that directory stays on the shared volume too.

## Questions back to you

Your answers decide how far past stage 2 this needs to go, and how fast.

1. **What drives the need?** Availability during upgrades and node failures, or load that one process cannot carry? How many pods and how many spaces do you expect?
2. **Which shared storage will you run on?** NFS, CephFS or a cloud file service, and with which mount options?
3. **Is a hot standby useful to you on its own?** Would you run stage 2 in your cluster for about a month before the relay work starts?
4. **Is a short handover on upgrade acceptable?** With the version gate, an upgrade is a switch of a few seconds, not a rolling update with zero downtime. If you need the latter, the cost is backward-compatible migrations from now on, and I would want to discuss that separately.
5. **Is an explicit cluster setting acceptable?** It means a lone pod and a clustered pod differ in one behaviour: the lone pod does not fence itself.
6. **Who owns the failure tests?** I would prefer that they arrive with stage 2 and run in CI on docker compose. If you write the scenarios, I can help wire them into CI.
7. **Can the spike include the added measurements** from stage 0?

Comments in [issue #39](https://github.com/evergreen-it-dev/folio/issues/39) work for me. Once we agree on the staging, I will post a short summary there.

## Follow-up, 17 December 2026

This answers your comment of 14 December. Most of it is agreement, so I only record where something changes in the plan above.

### Gate between stage 2 and stage 3

You are right that capacity matters as much as availability, and that "about a month in your cluster" measures the wrong thing. Gate 2 becomes four conditions, all of which must hold:

1. **The failure scenarios of stage 2 are green in CI on docker compose.** Two application containers, a shared volume, PostgreSQL, and a network cut between them. This includes the stalled write on the old owner.
2. **The spike numbers are inside bounds we agree on before stage 2 starts.** The numbers that count: the handover time from lease expiry to the first request served by the new owner; the cold acquisition time of the largest space (the scan plus the Git recovery); how late a stalled write on the old owner can land, and that the new owner detects it instead of overwriting; stale file attributes after re-registration, none with the documented mount options. The bounds go into the stage 2 spec, taken from the stage 0 spike on your cluster.
3. **The ten security requirements are met, and the internal port has had a separate review.** As you already agreed.
4. **A short soak.** Stage 2 runs in your cluster under real load for at least two weeks with no data-loss and no split-brain incident logged. This is the one condition that is about time, and it is a soak, not a fixed month: a week with no incident on a quiet cluster tells us less than a week on a busy one, so we can look at the load, not only at the calendar.

The stage 3 spec, including the table of route and tool declarations you offered to apply upstream, can be prepared while stage 2 runs and merged only after the gate.

### Requirement 1: the body hash and large uploads

You are right that a signed body hash forces the front pod to buffer a 50 MB multipart upload or a 72 MB artifact (`bodyLimit` in `server/artifact/routes.ts`) before it can sign. I prefer your first option: mutual TLS between pods on the internal port, with the certificate identity checked as in requirement 5. The signature then covers the method, the path, the query, the relevant headers, the timestamp and the nonce, but not the body.

Reasons: one code path for every request, no buffering, and streaming stays streaming. I would not take the hybrid, a signed body hash below a size threshold and TLS above it. It means two security models, a threshold that someone has to defend, and a downgrade question at the boundary.

If mutual TLS is not available in a cluster, cluster mode refuses to start. It does not fall back to unsigned bodies or to plain HTTP. Requirement 1 changes to match: the signature covers the method, the path, the query, the headers that matter to the handler, the nonce, the sender pod id, the target pod id and the timestamp, and the hop requires mutual TLS.

### Your correction about routes outside Fastify

You are right, and thank you. I checked it on upstream `main` today: `/art/*` is `app.get('/art/*')` in `server/artifact/serve.ts`, and `/a/*` is `app.get('/a/:sha/:filename')` in `server/assetRoute.ts`. Both are Fastify routes. What sits outside the route declarations is the WebSocket upgrade in `collab.ts`, the one in `notifications/socket.ts`, the `onRequest` hook on `/` and `/index.html`, `@fastify/static`, and the SPA `setNotFoundHandler` in `server/index.ts`. The passage above is corrected, and the completeness test covers those four separately from the route declarations.

### Item 7: I take it

I take item 7 (the message and the run in one transaction, a unique index on the active run of a conversation), in parallel with your item 1. The assistant runtimes change often on my side: the OpenAI-compatible runtime landed in 0.4.8, and this week a `localDate` went through every runtime. It is cheaper for me to do the change where the files move than for you to rebase against them. You start with item 1 as you proposed: the persist order snapshot, file, marker; the file hash stored with the snapshot; the single-flight room writer; and tests that cut the database between the steps. One pull request at a time against the public `main`.

### What 0.4.10 and this week's `main` change in the plan

- **`withTransaction` survives a lost connection** (your #59, in 0.4.10). That is part of the stage 1 robustness already done, and a useful base for the persist and trash items.
- **The space lock needs an explicit item.** In `db/redis.ts`, `withSpaceLock` holds a lock for 10 s and others wait up to 5 s (15 s for one caller in `tags.ts`). When Redis is not ready, when Redis fails during the wait, or when the wait runs out, it runs the function without the lock. The lock is not renewed, so a function that runs longer than 10 s loses it, and there is no fencing token. For one process that is a pragmatic timeout. With several pods it is a correctness hole: the structural mutations of a space (create, move, rename, delete, restore) can then run in two places at once. Stage 1 item 2 (an in-process mutex that fails on timeout) closes it for one process, and I now write it as an explicit requirement there: the lock never runs the function unlocked. For stage 3, ownership by the lease replaces the lock; if a lock stays anywhere, it carries a fencing token and fails or retries instead of proceeding.
- **New code with per-process assumptions.** The journal's get-or-create (`server/journal.ts`) uses an in-process mutex, and creates the day page with an exact name (in `main` this week, coming in 0.4.11): on a name clash it answers 409, reads the day again and never makes a `-2` page. That is the pattern to use for a get-or-create that must be safe across pods. It is not yet enough on its own: the clash check in `storage.createPage` is a check of the path followed by the write, and it relies on the space lock. The last step should be an exclusive create, as the slug reservation in 0.4.9 does with a non-recursive `mkdir`. I add it to the list of places to harden, with the journal as the first example.
- **Item 8, the remainder.** You are right that 0.4.9 covers item 9 and the delete part of item 8, and I agree with how you read the purge order. What remains is the undo of a page restore after its `rename`: in `restoreTrashItem`, the second rename is rolled back, but a failure in the sidecars, the scan or the row delete leaves the files out of the trash. It stays in stage 1.

### Agreed, no change

Hot standby as its own milestone, cluster mode as an explicit opt-in, the version gate, `spaceFs` and the routing of `query` in stage 3, the file hash stored with the snapshot, and the ten security requirements as acceptance criteria for stage 3 with a separate review. Your answers to the seven questions settle the questions back to you above. The next step is the stage 0 spike on your side, and your item 1 after it.

## Stage 3 review of Spec 010

Damien, please update these six points before implementation. I checked [§§0–4](https://github.com/evergreen-it-dev/folio/issues/39#issuecomment-7961131651) and [§§5–9](https://github.com/evergreen-it-dev/folio/issues/39#issuecomment-7961132697) against [86dd5f0](https://github.com/evergreen-it-dev/folio/tree/86dd5f0). Gate 2 remains open while the EFS soak runs through 5 January 2027.

1. **§3.1, AC1. Check both the instance lease and the pod heartbeat.** Under the boot lock, refuse active-active startup and claims while a Stage 2 instance lease is live, even when its pod heartbeat has expired. Test the mode switch with an expired heartbeat and a live lease, as in the [Stage 2 regression test](https://github.com/evergreen-it-dev/folio/blob/86dd5f0/server/cluster/coordinator.test.ts#L214-L228).

2. **§3.3, step 4. Keep the verified handover commit.** Call [commitVerified](https://github.com/evergreen-it-dev/folio/blob/86dd5f0/server/gitSync.ts#L115-L126) under the local space mutex without pushing. A direct call to `git.commitAll` bypasses the late-write check. Inject a late rename during staging and verify the next owner cannot push stale bytes.

3. **§3.4, step 4 and §7, item 12. Keep failed creation reservations until an owner reconciles the directory.** The PostgreSQL-only sweeper must leave a durable marker that [registerReposOnBoot](https://github.com/evergreen-it-dev/folio/blob/86dd5f0/server/storage.ts#L873-L912) honors. Otherwise a partial clone can look like a newly dropped folder. Kill a clone after the first file lands, run the sweeper and restart. The partial repo must stay hidden.

4. **§4.1. Return the bytes that passed validation.** Preserve the [Stage 2 read guarantee](https://github.com/evergreen-it-dev/folio/blob/86dd5f0/server/cluster/lateWrite.ts#L800-L812). For streams, validate and serve the same open file. Replace the path between validation and the first streamed read and assert that stale bytes never reach the client.

5. **§§5.2 and 6.2. Preserve anonymous public table viewing.** Apply [isPublicPage](https://github.com/evergreen-it-dev/folio/blob/86dd5f0/server/collab.ts#L4856-L4866) before owner lookup and again on the owner. Keep `makeSilentViewer`. Test a visitor without a cookie or share token on a published page and a restricted child. Only the published page may stream, read-only.

6. **§§5.3 and 6.3, AC7. Preserve the authentication context through RPC.** Carry `authKind` through [McpAuth](https://github.com/evergreen-it-dev/folio/blob/86dd5f0/server/mcpRoutes.ts#L32-L66) to the RPC serializer. For OAuth include the access token hash alongside the grant ID. For external JWTs include the verified expiry. Test from `/mcp` through the owner. Revoke the grant or expire the JWT after admission and require rejection before the tool runs.
