# Stage 3 review of 00fcf9e

Damien, please keep the PR on hold. I reproduced five failures in separate regression tests on PostgreSQL 17. Keep the Stage 2 soak pinned to 86dd5f0.

I reviewed [11 commits](https://github.com/babs/evergreen-it-dev-folio/compare/673d5ad...00fcf9e) against [Spec 010](https://github.com/babs/evergreen-it-dev-folio/blob/c159cb975eac48972fc290719faf26ccdd74d780/specs/39-replicas/spec-010-active-active.md). I checked ownership and migrations, storage and recovery, and application routing. Code links below point to the exact revision reviewed.

## Five failing regression cases

### 1. A fenced transaction can still commit

[spaceTx.ts:39–73](https://github.com/babs/evergreen-it-dev-folio/blob/00fcf9eda3df35d0bb5bb059d8cb629061cd21df/server/cluster/spaceTx.ts#L39-L73) checks the local lease before waiting for a connection and the owner row. The subsequent lock checks the owner ID and term alone.

I held the owner row in another transaction, waited for the share lock to block, cleared the test runtime lease and expired and fenced the pod in PostgreSQL. With the original owner row still present, releasing the lock let the callback run and commit.

Recheck the generation, monotonic deadline and live pod lease after acquiring the lock. Refuse commit if ownership was lost during the callback. Test both waits and a fence inside the callback. A stale transaction must leave no changes.

### 2. Cancelling a restore can move an unrelated directory to trash

[service.ts:596–606](https://github.com/babs/evergreen-it-dev-folio/blob/00fcf9eda3df35d0bb5bb059d8cb629061cd21df/server/trash/service.ts#L596-L606) checks the sibling directory only if it exists in the trash. [service.ts:1378–1410](https://github.com/babs/evergreen-it-dev-folio/blob/00fcf9eda3df35d0bb5bb059d8cb629061cd21df/server/trash/service.ts#L1378-L1410) infers ownership from the name during cancellation.

In off mode I deleted a document without children, created a separate same-stem directory with a sentinel file and seeded the persisted restore target before the first move. Cancellation returned `reverted`. The sentinel disappeared from the live space and was present in the trash.

Record which paths the restore actually owns before moving anything. Test a document alone, a document with a sibling directory and a whole folder. Only a document with a sibling directory should require two renames. Check the sentinel after cancellation and purge.

### 3. Interrupted restore needs an access-control fix

A boot scan test failed the access-preservation check. Require the same access decisions before deletion and after recovery in all three modes. Please coordinate privately on the reproduction and affected versions before publishing a fix.

### 4. A failed rename can leave a moved file without its recovery marker

[lateWrite.ts:646–660](https://github.com/babs/evergreen-it-dev-folio/blob/00fcf9eda3df35d0bb5bb059d8cb629061cd21df/server/cluster/lateWrite.ts#L646-L660) can report failure after the physical move. [service.ts:673–727](https://github.com/babs/evergreen-it-dev-folio/blob/00fcf9eda3df35d0bb5bb059d8cb629061cd21df/server/trash/service.ts#L673-L727) sets the move flag only after the wrapper returns.

In active-active mode I injected an exception just after a successful rename. The restore rejected, the file remained at the destination and `restoring_target_rel` was null. This isolates the error path without simulating a real network partition.

Retain the target until the source and destination confirm rollback or recovery completes. Check the corresponding delete path in [storage.ts:6647–6670](https://github.com/babs/evergreen-it-dev-folio/blob/00fcf9eda3df35d0bb5bb059d8cb629061cd21df/server/storage.ts#L6647-L6670). Test failure after each move and restart before the retry.

### 5. A version notification can fence a pod before registration

With a fresh database in Docker Compose, one pod exited during its second `registerPod` call. I reproduced the race separately on PostgreSQL 17 by letting `registerPod` return false with the mode column absent, making the column visible, then sending the version notification before registration resumed. The pod fenced itself.

The [listener](https://github.com/babs/evergreen-it-dev-folio/blob/00fcf9eda3df35d0bb5bb059d8cb629061cd21df/server/cluster/spaceOwners.ts#L303-L317) calls [kick](https://github.com/babs/evergreen-it-dev-folio/blob/00fcf9eda3df35d0bb5bb059d8cb629061cd21df/server/cluster/spaceOwners.ts#L530-L548) before the first lease exists, so [renewOnce](https://github.com/babs/evergreen-it-dev-folio/blob/00fcf9eda3df35d0bb5bb059d8cb629061cd21df/server/cluster/spaceOwners.ts#L553-L573) interprets zero updated rows as an expired lease. Enable renewal only after registration succeeds for the current pod generation. Keep the expiry check for registered pods. Test a simultaneous cold start against an empty database.

## Additional findings from code inspection

These cases still need runtime tests.

- **Room persistence.** [collab.ts:984–1003](https://github.com/babs/evergreen-it-dev-folio/blob/00fcf9eda3df35d0bb5bb059d8cb629061cd21df/server/collab.ts#L984-L1003) can retain the only pending snapshot in memory. [collab.ts:4053–4097](https://github.com/babs/evergreen-it-dev-folio/blob/00fcf9eda3df35d0bb5bb059d8cb629061cd21df/server/collab.ts#L4053-L4097) ignores a false result or timeout and removes that state. Require a durable save before reporting a clean handover. Test a table or board with a transient snapshot failure and verify the last edit on the next owner.
- **Upgrade barrier.** [spaceOwners.ts:485–510](https://github.com/babs/evergreen-it-dev-folio/blob/00fcf9eda3df35d0bb5bb059d8cb629061cd21df/server/cluster/spaceOwners.ts#L485-L510) waits for older pods on first boot. [spaceOwners.ts:590–608](https://github.com/babs/evergreen-it-dev-folio/blob/00fcf9eda3df35d0bb5bb059d8cb629061cd21df/server/cluster/spaceOwners.ts#L590-L608) can retry migrations after a newer candidate dies, but [coordinator.ts:843–864](https://github.com/babs/evergreen-it-dev-folio/blob/00fcf9eda3df35d0bb5bb059d8cb629061cd21df/server/cluster/coordinator.ts#L843-L864) does not repeat the older active-active pod check under the boot lock. Test three versions with the oldest still draining. Also keep an admitted non-space request in flight. Migrations should wait for both the older pod to drain and the request to finish.
- **Drain budget.** [spaceOwners.ts:1288–1304](https://github.com/babs/evergreen-it-dev-folio/blob/00fcf9eda3df35d0bb5bb059d8cb629061cd21df/server/cluster/spaceOwners.ts#L1288-L1304) can leave queued spaces behind when four slow drains consume the deadline. [spaceOwners.ts:583–587](https://github.com/babs/evergreen-it-dev-folio/blob/00fcf9eda3df35d0bb5bb059d8cb629061cd21df/server/cluster/spaceOwners.ts#L583-L587) skips further work once the pod is outdated. Test five spaces. Retry the remaining drains or fence before renewing indefinitely.
- **Local MCP requests.** [mcp.ts:843–857](https://github.com/babs/evergreen-it-dev-folio/blob/00fcf9eda3df35d0bb5bb059d8cb629061cd21df/server/mcp.ts#L843-L857) and [mcp.ts:3096–3115](https://github.com/babs/evergreen-it-dev-folio/blob/00fcf9eda3df35d0bb5bb059d8cb629061cd21df/server/mcp.ts#L3096-L3115) install the space context without the in-flight accounting used by [internalRpc.ts:1205–1212](https://github.com/babs/evergreen-it-dev-folio/blob/00fcf9eda3df35d0bb5bb059d8cb629061cd21df/server/cluster/internalRpc.ts#L1205-L1212). Pause a local edit during SIGTERM. The drain should wait for it just as it waits for a remote call.
- **Streaming responses.** [relay.ts:617–622](https://github.com/babs/evergreen-it-dev-folio/blob/00fcf9eda3df35d0bb5bb059d8cb629061cd21df/server/cluster/relay.ts#L617-L622) misses the NDJSON response requested by [stream.ts:109](https://github.com/babs/evergreen-it-dev-folio/blob/00fcf9eda3df35d0bb5bb059d8cb629061cd21df/web/src/app/assistant/stream.ts#L109). Long subscriptions can occupy all 64 short-pool sockets to an owner. Route these streams to the long pool and verify that a stop request still completes under load.

## Integration with Stage 1

Please keep the existing filesystem, Git process and route work. We should review the remaining call sites together before doing another mechanical pass.

- Items 3 and 4. [gitCredentials.ts:1–12](https://github.com/babs/evergreen-it-dev-folio/blob/00fcf9eda3df35d0bb5bb059d8cb629061cd21df/server/gitCredentials.ts#L1-L12) still stores one file per space and generates askpass at boot. Preserve host binding and the shared Git launcher. Agree on a single migration to PostgreSQL that accounts for both credential formats and ship the helper in the image. Keep 080 provisional.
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

All six trash suites passed on the base commit (152/152). On the review branch, [writeOrder.test.ts](https://github.com/babs/evergreen-it-dev-folio/blob/00fcf9eda3df35d0bb5bb059d8cb629061cd21df/server/trash/writeOrder.test.ts#L120-L129) failed 15 of 27 tests in both the targeted run and a smaller run with Redis. Several tests still inject faults where the old deletion code called the database. Update the fixtures for [chunked deletion](https://github.com/babs/evergreen-it-dev-folio/blob/00fcf9eda3df35d0bb5bb059d8cb629061cd21df/server/storage.ts#L6735-L6773) and verify the original recovery guarantees before treating the failures as obsolete. The five additional regression cases above are separate from the branch test count.

**Docker Compose.** All five active-active scenarios passed after I manually restarted the pod that exited during cold start (case 5 above). The surviving pod took over in 5.3 seconds after SIGKILL and 5.2 seconds after the network cut. The interrupted Git merge, partial clone, interrupted restore, version gate and rollback checks passed. Please rerun from an empty database without intervention after fixing registration.

This review covers the branch and a local shared volume. The EFS soak, Gate 2 performance checks and dedicated internal-port security review remain separate.
