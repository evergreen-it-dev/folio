# Stage 3 review of 00fcf9e

Damien, please keep the PR on hold. Keep the Stage 2 soak pinned to 86dd5f0.

**Updated 24 December.** I ran a second, independent review of the same commit and rechecked the first one. Cases 1–5 keep their numbers. Case 1 is no longer a blocker, and cases 4 and 5 are wider than I first wrote. Cases 6–16 are new. Cases 6–10 matter most because they also affect `off`, the default mode of every existing installation.

Suggested order:

1. Cases 3 and 4 together, then 6 and 7. These can lose data or access rules.
2. Cases 8, 9 and 10. These are regressions in `off`.
3. Cases 11–16, then 2, 5 and the upgrade barrier. These are needed before active-active can merge.
4. Case 1 and the remaining findings.

I reviewed [11 commits](https://github.com/babs/evergreen-it-dev-folio/compare/673d5ad...00fcf9e) against [Spec 010](https://github.com/babs/evergreen-it-dev-folio/blob/c159cb975eac48972fc290719faf26ccdd74d780/specs/39-replicas/spec-010-active-active.md). I checked ownership and migrations, storage and recovery, and application routing. Code links below point to the exact revision reviewed.

## First five regression cases

### 1. A fenced transaction can still commit (hardening)

[spaceTx.ts:39–73](https://github.com/babs/evergreen-it-dev-folio/blob/00fcf9eda3df35d0bb5bb059d8cb629061cd21df/server/cluster/spaceTx.ts#L39-L73) checks the local lease before waiting for a connection and the owner row. The subsequent lock checks the owner ID and term alone.

I held the owner row in another transaction, waited for the share lock to block, cleared the test runtime lease and expired and fenced the pod in PostgreSQL. With the original owner row still present, releasing the lock let the callback run and commit.

**Correction.** I first treated this as a blocker. It is not one. The transaction holds `FOR SHARE` on the owner row, and a claim takes `FOR UPDATE` on the same row ([spaceOwners.ts:855](https://github.com/babs/evergreen-it-dev-folio/blob/00fcf9eda3df35d0bb5bb059d8cb629061cd21df/server/cluster/spaceOwners.ts#L855)). A new owner can only claim after the old transaction ends, and then it sees the committed rows. I found no split-brain or lost write here, and the behavior matches §4.3 of the spec.

A cheap recheck of the deadline after the lock is still worth adding. My earlier requirement that a stale transaction must leave no changes was too strict.

### 2. Cancelling a restore can move an unrelated directory to trash

[service.ts:596–606](https://github.com/babs/evergreen-it-dev-folio/blob/00fcf9eda3df35d0bb5bb059d8cb629061cd21df/server/trash/service.ts#L596-L606) checks the sibling directory only if it exists in the trash. [service.ts:1378–1410](https://github.com/babs/evergreen-it-dev-folio/blob/00fcf9eda3df35d0bb5bb059d8cb629061cd21df/server/trash/service.ts#L1378-L1410) infers ownership from the name during cancellation.

In off mode I deleted a document without children, created a separate same-stem directory with a sentinel file and seeded the persisted restore target before the first move. Cancellation returned `reverted`. The sentinel disappeared from the live space and was present in the trash. Purging that trash item then deletes it for good. Reaching this needs an interrupted restore and an instance admin calling `abandon-restore`. Retrying the restore leaves the directory alone.

Record which paths the restore actually owns before moving anything. Test a document alone, a document with a sibling directory and a whole folder. Only a document with a sibling directory should require two renames. Check the sentinel after cancellation and purge.

### 3. Interrupted restore needs an access-control fix

A boot scan test failed the access-preservation check. Require the same access decisions before deletion and after recovery in all three modes. Please coordinate privately on the reproduction and affected versions before publishing a fix.

### 4. A failed rename can leave a moved file without its recovery marker

[lateWrite.ts:646–660](https://github.com/babs/evergreen-it-dev-folio/blob/00fcf9eda3df35d0bb5bb059d8cb629061cd21df/server/cluster/lateWrite.ts#L646-L660) can report failure after the physical move. [service.ts:673–727](https://github.com/babs/evergreen-it-dev-folio/blob/00fcf9eda3df35d0bb5bb059d8cb629061cd21df/server/trash/service.ts#L673-L727) sets the move flag only after the wrapper returns.

In active-active mode I injected an exception just after a successful rename. The restore rejected, the file remained at the destination and `restoring_target_rel` was null. This isolates the error path without simulating a real network partition.

**Update.** The same failure occurs without injection when the lease is lost right after the physical rename. It affects active-active and hot-standby. On the delete path the page ends up in the trash without a trash row, so it disappears from the interface. `off` uses a plain rename and is not affected.

Decide from what is on disk, not from the flag. Retain the target until the source and destination confirm rollback or recovery completes. Fix and test this together with case 3. Check the corresponding delete path in [storage.ts:6647–6670](https://github.com/babs/evergreen-it-dev-folio/blob/00fcf9eda3df35d0bb5bb059d8cb629061cd21df/server/storage.ts#L6647-L6670). Test failure after each move and restart before the retry.

### 5. A version notification can fence a pod before registration

With a fresh database in Docker Compose, one pod exited during its second `registerPod` call. I reproduced the race separately on PostgreSQL 17 by letting `registerPod` return false with the mode column absent, making the column visible, then sending the version notification before registration resumed. The pod fenced itself.

**Update.** This is not limited to an empty database. On a migrated schema, 2 of 60 pairs of pods started within 25 ms of each other hit it, and `registerPod` threw. The pod recovers if the orchestrator restarts it.

The [listener](https://github.com/babs/evergreen-it-dev-folio/blob/00fcf9eda3df35d0bb5bb059d8cb629061cd21df/server/cluster/spaceOwners.ts#L303-L317) calls [kick](https://github.com/babs/evergreen-it-dev-folio/blob/00fcf9eda3df35d0bb5bb059d8cb629061cd21df/server/cluster/spaceOwners.ts#L530-L548) before the first lease exists, so [renewOnce](https://github.com/babs/evergreen-it-dev-folio/blob/00fcf9eda3df35d0bb5bb059d8cb629061cd21df/server/cluster/spaceOwners.ts#L553-L573) interprets zero updated rows as an expired lease. Enable renewal only after registration succeeds for the current pod generation. Keep the expiry check for registered pods. Test a simultaneous cold start against an empty database and against a migrated one.

## Regressions that also affect `off`

I compared these cases with 673d5ad. All of them are new in this branch.

### 6. Deleting and restoring a space loses artifact state

[sweeper.ts:53–61](https://github.com/babs/evergreen-it-dev-folio/blob/00fcf9eda3df35d0bb5bb059d8cb629061cd21df/server/cluster/sweeper.ts#L53-L61) and [sweeper.ts:80](https://github.com/babs/evergreen-it-dev-folio/blob/00fcf9eda3df35d0bb5bb059d8cb629061cd21df/server/cluster/sweeper.ts#L80) delete `artifact_state`, `page_text_backups` and `page_change_history` along with the space. These tables have no foreign key to the page on purpose. Migration 035 says a backup must outlive its page, and migration 051 says artifact state must survive trash and restore. The trash snapshot does not contain them either.

I deleted a space with one row in each table and restored it. On the base commit all three rows survive. On the branch all three are gone, although the page comes back. Everything an artifact saved through `window.storage` is lost.

Remove the three tables from the chunk list, and from §3.3 step 4 of the spec, which asks for this deletion.

### 7. A failed space deletion no longer puts the repository back

[storage.ts:6736–6757](https://github.com/babs/evergreen-it-dev-folio/blob/00fcf9eda3df35d0bb5bb059d8cb629061cd21df/server/storage.ts#L6736-L6757) moves the repository to the trash and then sets `deleting = true`. If that short transaction fails, nothing undoes the move. The base commit took its connection before the move and moved the repository back after an error reported by the server.

In `off` I made the update fail once. The space stayed listed with no files. A second delete failed with `ENOENT`, and the next boot scan emptied its page index. Restoring from the trash creates a separate `-restored` space. In active-active the trash row stays claimed by a live pod, so acquisition is refused and restore, purge and `abandon-restore` all return 409.

Mark the space as deleting before the move, or move the repository back on failure. This is the guarantee that most of the failing `writeOrder` tests were written to protect.

### 8. A Git timeout leaves `index.lock` behind

[gitExec.ts:332–363](https://github.com/babs/evergreen-it-dev-folio/blob/00fcf9eda3df35d0bb5bb059d8cb629061cd21df/server/cluster/gitExec.ts#L332-L363) sends SIGKILL on timeout, cancellation and output overflow. The base commit used the `execFile` default, SIGTERM, which lets Git remove its lock files. `recoverSpaceGit` clears stale locks, but only during cluster acquisition. `off` never calls it, even after a restart.

I stalled an HTTP remote during a merge in a partial clone. After the 60-second timeout `index.lock` remained, and the next commit and the next merge both failed with `File exists`. The same test passes on the base commit. The space cannot commit until someone deletes the file by hand.

Send SIGTERM first and SIGKILL after a grace period. Keep immediate SIGKILL for fencing.

### 9. Files are served without `Cache-Control`

[fileAccess.ts:611](https://github.com/babs/evergreen-it-dev-folio/blob/00fcf9eda3df35d0bb5bb059d8cb629061cd21df/server/fileAccess.ts#L611) replaces `reply.sendFile`, which sent `public, max-age=0`. The new responses have no `Cache-Control`. I compared 1,239 GET and HEAD responses between the two commits in `off`. This was the only behavioral difference.

`docs/HANDOFF.md` already warns that a CDN such as Cloudflare caches by file extension and ignores authentication. A private PDF could be kept at the edge and served to anyone with the URL. I confirmed the missing header but did not test a real CDN. Browsers may also show stale images.

Send `private, no-cache` on 200, 206 and 304, and pin it with a test.

### 10. An interrupted space creation stays hidden forever in `off`

[storage.ts:1250](https://github.com/babs/evergreen-it-dev-folio/blob/00fcf9eda3df35d0bb5bb059d8cb629061cd21df/server/storage.ts#L1250) uses a random creator ID for each process. The boot cleanup in [recovery.ts:237–248](https://github.com/babs/evergreen-it-dev-folio/blob/00fcf9eda3df35d0bb5bb059d8cb629061cd21df/server/cluster/recovery.ts#L237-L248) only logs rows that still have a creator, and nothing in `off` clears a dead one.

A crash during a long import leaves a hidden space, a reserved slug, the clone and possibly its stored Git token. The interface cannot show or delete them. A database error during publishing, such as a foreign key violation, has the same result without a crash.

In `off`, treat every row from another process as abandoned while holding the boot lock. Exclude rows that belong to a restore.

## Further active-active cases

### 11. Aborted page loads use up the relay pool

[relay.ts:507–548](https://github.com/babs/evergreen-it-dev-folio/blob/00fcf9eda3df35d0bb5bb059d8cb629061cd21df/server/cluster/relay.ts#L507-L548) starts listening for the client's `close` event only after the owner's response headers arrive. If the browser has already gone, the event has already fired. The relay then pipes into a destroyed response and never finishes.

Five aborted GETs leaked five sockets at each size from 100 KB to 1 MB. After 64 aborted requests for an 8 MB file, the next ordinary GET got no answer in 20 seconds. From the code, only a peer lease loss, a certificate rotation or a restart frees the sockets.

Listen for `close` before sending the upstream request, and check `reply.raw.destroyed` before piping.

### 12. One late write fences the whole pod

[lateWrite.ts:113–116](https://github.com/babs/evergreen-it-dev-folio/blob/00fcf9eda3df35d0bb5bb059d8cb629061cd21df/server/cluster/lateWrite.ts#L113-L116) fences the pod whenever a write finds that its lease is gone. That was right for a single instance lease. In active-active a space can be released while the pod is healthy.

I stalled one write in space A while A was drained. The pod fenced itself and dropped space B, which had nothing to do with it. Throw `SpaceOwnershipLostError` for that space, and fence only if the pod's own lease is gone.

### 13. MCP calls run before a space is ready

[internalRpc.ts:156–161](https://github.com/babs/evergreen-it-dev-folio/blob/00fcf9eda3df35d0bb5bb059d8cb629061cd21df/server/cluster/internalRpc.ts#L156-L161) treats any held lease as local. That includes spaces that are still `acquiring` and spaces that are already `draining`. HTTP requests wait for `owned`. An agent can therefore write before late-write reconciliation and Git recovery finish. This is a second problem in addition to the missing in-flight accounting described below.

Run locally only in the `owned` state, and otherwise wait for acquisition.

### 14. Git can start after the pod was fenced

[gitExec.ts:456–470](https://github.com/babs/evergreen-it-dev-folio/blob/00fcf9eda3df35d0bb5bb059d8cb629061cd21df/server/cluster/gitExec.ts#L456-L470) checks ownership once, then waits for the origin lookup, DNS or the proxy, and spawns the real command without checking again. The registry has already been drained, so nothing kills the new process.

With the real `spawnGit`, a `reset --hard` started and succeeded after the fence. A control call made after the fence was refused. Check ownership again right before `spawn`, and kill the process at once if the lease is gone.

### 15. A failed release leaves a space without a usable owner

[spaceOwners.ts:1013–1037](https://github.com/babs/evergreen-it-dev-folio/blob/00fcf9eda3df35d0bb5bb059d8cb629061cd21df/server/cluster/spaceOwners.ts#L1013-L1037) removes local ownership before the PostgreSQL update. If the update fails, the row still names a live pod that no longer owns the space. The sweeper skips it because the pod is alive, and later drains skip it because they only walk local state.

After a short database failure, a second pod's claim was refused with `owned`. A new version also refused to boot, although the old pod owned nothing. On each renewal, release rows that name this pod but have no local entry.

### 16. Internal authentication errors reach the browser as 401

[internalServer.ts:233–267](https://github.com/babs/evergreen-it-dev-folio/blob/00fcf9eda3df35d0bb5bb059d8cb629061cd21df/server/cluster/internalServer.ts#L233-L267) answers 401 for a target mismatch, clock skew, a certificate mismatch or a replayed nonce. The relay special-cases only 421 and passes the 401 on. It neither retries nor clears the owner cache.

A pod that restarts on the same address within the lease reproduced this as `target_mismatch`. From the code, the web client treats a 401 as the end of the session and clears its offline copy. Mark these rejections explicitly, handle them like 421 and return 503 at worst.

## Additional findings

I first found these by reading the code. The second pass tested all five.

- **Room persistence (narrower than first described).** [collab.ts:984–1003](https://github.com/babs/evergreen-it-dev-folio/blob/00fcf9eda3df35d0bb5bb059d8cb629061cd21df/server/collab.ts#L984-L1003) can retain the only pending snapshot in memory. [collab.ts:4053–4097](https://github.com/babs/evergreen-it-dev-folio/blob/00fcf9eda3df35d0bb5bb059d8cb629061cd21df/server/collab.ts#L4053-L4097) ignores a false result or timeout and removes that state. Require a durable save before reporting a clean handover. A snapshot failure alone loses nothing, because the closing room still writes its file. The edit is lost when the page lookup fails as well. Test a table with both failures and verify the last edit on the next owner. My earlier suggestion to fail only the snapshot would pass and miss the bug.
- **Upgrade barrier (confirmed).** [spaceOwners.ts:485–510](https://github.com/babs/evergreen-it-dev-folio/blob/00fcf9eda3df35d0bb5bb059d8cb629061cd21df/server/cluster/spaceOwners.ts#L485-L510) waits for older pods on first boot. [spaceOwners.ts:590–608](https://github.com/babs/evergreen-it-dev-folio/blob/00fcf9eda3df35d0bb5bb059d8cb629061cd21df/server/cluster/spaceOwners.ts#L590-L608) can retry migrations after a newer candidate dies, but [coordinator.ts:843–864](https://github.com/babs/evergreen-it-dev-folio/blob/00fcf9eda3df35d0bb5bb059d8cb629061cd21df/server/cluster/coordinator.ts#L843-L864) does not repeat the older active-active pod check under the boot lock. Test three versions with the oldest still draining. Also keep an admitted non-space request in flight. Migrations should wait for the older pod to drain. In my test the second version applied migrations while the first was live and still owned a space. Repeating the older-pod check under the boot lock is the essential fix. Waiting for every non-space request would be stricter than hot-standby.
- **Drain budget (confirmed).** [spaceOwners.ts:1288–1304](https://github.com/babs/evergreen-it-dev-folio/blob/00fcf9eda3df35d0bb5bb059d8cb629061cd21df/server/cluster/spaceOwners.ts#L1288-L1304) can leave queued spaces behind when four slow drains consume the deadline. [spaceOwners.ts:583–587](https://github.com/babs/evergreen-it-dev-folio/blob/00fcf9eda3df35d0bb5bb059d8cb629061cd21df/server/cluster/spaceOwners.ts#L583-L587) skips further work once the pod is outdated. With 30 spaces and a 2-second budget, 18 were left at 4 seconds and still 18 at 10 seconds, and the new pod refused to boot. The old pod returns to `ready` once the new one gives up. Restart the drain on each tick while the pod is outdated and still owns spaces.
- **Local MCP requests (confirmed).** [mcp.ts:843–857](https://github.com/babs/evergreen-it-dev-folio/blob/00fcf9eda3df35d0bb5bb059d8cb629061cd21df/server/mcp.ts#L843-L857) and [mcp.ts:3096–3115](https://github.com/babs/evergreen-it-dev-folio/blob/00fcf9eda3df35d0bb5bb059d8cb629061cd21df/server/mcp.ts#L3096-L3115) install the space context without the in-flight accounting used by [internalRpc.ts:1205–1212](https://github.com/babs/evergreen-it-dev-folio/blob/00fcf9eda3df35d0bb5bb059d8cb629061cd21df/server/cluster/internalRpc.ts#L1205-L1212). Pause a local edit during SIGTERM. The drain should wait for it just as it waits for a remote call. `create_page` is still covered by the space lock, but `update_page` is not. Shutdown reported a clean result at 0.7 seconds and the file landed at 3 seconds, after the release.
- **Streaming responses (confirmed).** [relay.ts:617–622](https://github.com/babs/evergreen-it-dev-folio/blob/00fcf9eda3df35d0bb5bb059d8cb629061cd21df/server/cluster/relay.ts#L617-L622) misses the NDJSON response requested by [stream.ts:109](https://github.com/babs/evergreen-it-dev-folio/blob/00fcf9eda3df35d0bb5bb059d8cb629061cd21df/web/src/app/assistant/stream.ts#L109). Long subscriptions can occupy all 64 short-pool sockets to an owner. With 63 open streams a stop request answered in 29 ms. With 64 it got no answer in 5 seconds, and every other short request to that owner was blocked too. Slow downloads have the same effect. The connect timeout in [relay.ts:396–399](https://github.com/babs/evergreen-it-dev-folio/blob/00fcf9eda3df35d0bb5bb059d8cb629061cd21df/server/cluster/relay.ts#L396-L399) does not end a request that is still waiting for a socket. Route these streams and GET bodies to the long pool, keep a separate pool for RPC, and verify that a stop request still completes under load.

The second pass also found these smaller problems.

- **Schema check after a fence.** [spaceOwners.ts:1369–1402](https://github.com/babs/evergreen-it-dev-folio/blob/00fcf9eda3df35d0bb5bb059d8cb629061cd21df/server/cluster/spaceOwners.ts#L1369-L1402) can return a pod to `ready` while its own migrations are not applied. The claim gate at [spaceOwners.ts:882](https://github.com/babs/evergreen-it-dev-folio/blob/00fcf9eda3df35d0bb5bb059d8cb629061cd21df/server/cluster/spaceOwners.ts#L882) rejects only older builds. I reproduced a claim in that state. The migration hook also runs inside the renewal tick, so a long migration can cause the fence itself.
- **SSH remotes in both cluster modes.** [gitExec.ts:46](https://github.com/babs/evergreen-it-dev-folio/blob/00fcf9eda3df35d0bb5bb059d8cb629061cd21df/server/cluster/gitExec.ts#L46) treats `log`, `show`, `merge` and `reset` as remote commands. With an SSH origin and the default settings they fail even when every object is local, and so does `merge --abort`. From the code, one such space stops hot-standby takeover for the whole instance at [recovery.ts:892](https://github.com/babs/evergreen-it-dev-folio/blob/00fcf9eda3df35d0bb5bb059d8cb629061cd21df/server/cluster/recovery.ts#L892).
- **Git trust settings in both cluster modes.** [gitExec.ts:138–152](https://github.com/babs/evergreen-it-dev-folio/blob/00fcf9eda3df35d0bb5bb059d8cb629061cd21df/server/cluster/gitExec.ts#L138-L152) drops `safe.directory` and `GIT_SSL_CAINFO` from the operator's environment. A shared volume with another owner, or a Git server with a private CA, can stop working after the upgrade.
- **DOCX export in both cluster modes.** [pdf.ts:153](https://github.com/babs/evergreen-it-dev-folio/blob/00fcf9eda3df35d0bb5bb059d8cb629061cd21df/server/export/pdf.ts#L153) returns 503 when another render is running. The export swallows the error and returns 200 with placeholders in place of boards. Queue locally, or let the error through.
- **Anonymous rate limit.** [routeConfig.ts:81](https://github.com/babs/evergreen-it-dev-folio/blob/00fcf9eda3df35d0bb5bb059d8cb629061cd21df/server/cluster/routeConfig.ts#L81) puts files, artifacts, shares and forms into one bucket of 120 requests per minute per IP. After 140 file requests, a valid share link from the same address returned 429. An office behind one address can reach this limit.
- **Git sync for unowned spaces.** Periodic fetch starts only on acquisition ([recovery.ts:836–838](https://github.com/babs/evergreen-it-dev-folio/blob/00fcf9eda3df35d0bb5bb059d8cb629061cd21df/server/cluster/recovery.ts#L836-L838)). From the code, after a restart a connected space is neither pulled nor pushed until someone opens it. The handover commits but does not push.
- **Copying a space home page.** The collector includes `.agent` for a space admin, but [internalRpc.ts:949](https://github.com/babs/evergreen-it-dev-folio/blob/00fcf9eda3df35d0bb5bb059d8cb629061cd21df/server/cluster/internalRpc.ts#L949) rejects it during writing. The copy fails halfway and leaves an empty directory.
- **Shutdown.** `app.close()` was still waiting after 12 seconds with one open relayed stream.
- **Git hooks in every mode.** The branch disables repository hooks. A `pre-push` hook ran on the base commit and no longer runs. Git LFS relies on that hook, so please keep hooks in `off` or document the change.
- **Outbound proxy in every mode.** Git provider requests no longer honor `NODE_USE_ENV_PROXY`. OIDC and Confluence use the same helper.
- **Teams cards in every mode.** From the code, image links in cards posted before the upgrade return 404, because the signing key changed and the links live for 30 days. Accept the old key for that period.

## Integration with Stage 1

Please keep the existing filesystem, Git process and route work. We should review the remaining call sites together before doing another mechanical pass.

- Items 3 and 4. [gitCredentials.ts:1–12](https://github.com/babs/evergreen-it-dev-folio/blob/00fcf9eda3df35d0bb5bb059d8cb629061cd21df/server/gitCredentials.ts#L1-L12) stores one file per space, which is new in this branch (the base commit has a single JSON file), and still generates askpass at boot. Preserve host binding and the shared Git launcher. Agree on a single migration to PostgreSQL that accounts for both credential formats and ship the helper in the image. Keep 080 provisional.
- Item 8. The branch already implements restore rollback. Extend that implementation with the recovery cases above.
- AC8. [recovery.ts:218–225](https://github.com/babs/evergreen-it-dev-folio/blob/00fcf9eda3df35d0bb5bb059d8cb629061cd21df/server/cluster/recovery.ts#L218-L225) uses non-recursive removal. It preserves non-empty directories but cannot distinguish a pre-existing empty directory from one created just before a crash. Please document whether empty directories are disposable and cover that decision in a test. Update the contradictory comment at line 207.

## Verification

Typecheck and production build passed on Node.js 24.20.0. I used PostgreSQL 17, Redis 7 and OpenSSL 4.1.1 with separate test databases. Build the web client first. The two-pod SEO test uses `web/dist/index.html`. The system LibreSSL 3.3.6 produced test certificates that the harness rejected, so I put OpenSSL first on PATH.

```sh
npm run typecheck
npm run build
npm test -- server/cluster/ server/trash/ server/gitCredentials.test.ts server/gitProviders.test.ts server/spaceLock.test.ts server/bootLock.test.ts server/mcp.test.ts server/oauth/oauth.test.ts
node deploy/cluster-test/run.mjs --mode active-active
```

**Branch tests.** 489 of 504 tests passed across 39 files. All 15 failures came from the trash write-order suite. Vitest also reported one unhandled `page_saving` rejection from the space lock timeout during that suite. The two-pod integration and route and MCP completeness suites passed.

All six trash suites passed on the base commit (152/152). On the review branch, [writeOrder.test.ts](https://github.com/babs/evergreen-it-dev-folio/blob/00fcf9eda3df35d0bb5bb059d8cb629061cd21df/server/trash/writeOrder.test.ts#L120-L129) failed 15 of 27 tests in both the targeted run and a smaller run with Redis. Two of the 15 are outdated fixtures. The other 13 cover undoing a failed `deleteSpace`. Their mocks no longer reach the new code, but the guarantee they protect is lost in case 7. Update the fixtures for [chunked deletion](https://github.com/babs/evergreen-it-dev-folio/blob/00fcf9eda3df35d0bb5bb059d8cb629061cd21df/server/storage.ts#L6735-L6773) and verify the original recovery guarantees before treating the failures as obsolete. The regression cases above are separate from the branch test count. The second pass reproduced the same 489 of 504 result and the same 15 failures.

**Docker Compose.** All five active-active scenarios passed after I manually restarted the pod that exited during cold start (case 5 above). The surviving pod took over in 5.3 seconds after SIGKILL and 5.2 seconds after the network cut. The interrupted Git merge, partial clone, interrupted restore, version gate and rollback checks passed. Please rerun from an empty database without intervention after fixing registration.

**Second pass.** I also checked these areas and found no defects.

- Four coordinators ran 40 seconds of random claims, drains, fences and frozen renewals over five spaces. There were no dual owners, term regressions or stuck spaces. This ran in one process with stubbed acquisition work.
- I compared authorization for most space and page routes on the owner, a non-owner and an `off` server. I found no bypass and no way to learn that a private space exists.
- Internal requests need a valid client certificate and signature on both HTTP and WebSocket. Stored secrets from the previous version still decrypt.

I did not repeat Docker Compose in the second pass. The relay cases ran in one process with a stubbed coordinator, so please repeat cases 11 and 16 with two real pods. I can share all regression tests.

This review covers the branch and a local shared volume. The EFS soak, Gate 2 performance checks and dedicated internal-port security review remain separate.
