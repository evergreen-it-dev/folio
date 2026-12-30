/**
 * Yjs / y-websocket bridge.
 *
 * One Y.Doc per open page, keyed by page id (the room name). We use the
 * reference y-websocket server implementation (setupWSConnection/docs/
 * setPersistence from its bin/utils.cjs) wired manually onto Fastify's
 * underlying http.Server, since this project doesn't depend on
 * @fastify/websocket. That module ships no types, so it's loaded via
 * createRequire and cast to a small local interface describing only the
 * surface we use.
 *
 * The Y.Text named "content" holds the markdown BODY (frontmatter is never
 * part of the CRDT). Persistence:
 *  - bindState: on first open, if the doc is empty, seed it from the file.
 *  - on every update (from any client, or from our own applyMarkdownUpdate/
 *    applyH1Rename below), debounce ~800ms and write the body back to disk
 *    via storage.writeDocBody (which also patches the in-memory index so
 *    title changes show up immediately).
 *  - writeState: flush immediately when the last connection to a doc closes.
 */
import { createRequire } from 'node:module';
import { createHash } from 'node:crypto';
import type { IncomingMessage, Server as HttpServer } from 'node:http';
import * as Y from 'yjs';
import * as WS from 'ws';
import * as decoding from 'lib0/decoding';
import * as encoding from 'lib0/encoding';
import * as syncProtocol from 'y-protocols/sync';
import { readRepoTextFile } from './cluster/spaceFs.js';
import { assertSpaceContextAllowed, rethrowRefusal, unlessRefused } from './cluster/spaceContext.js';
import { spaceQuery } from './cluster/spaceTx.js';
import * as storage from './storage.js';
import * as session from './auth/session.js';
import * as gitSync from './gitSync.js';
import { guestActivityGen, guestArrives, guestLeaves, mayHaveGuest, rememberGuest, rewritingLinks } from './guestLinks.js';
import { translitSlug } from './translit.js';
import * as links from './links.js';
import * as pageIndex from './indexV2/store.js';
import { dirOf as wikiDirOf } from './wikilinks.js';
import { movedCanvasPath, rewriteCanvasStrings } from '../shared/canvas/index.js';
import { resolveRelative } from './indexV2/resolve.js';
import { accessMark, resolveCollabAccess, trackCollabSocket, type CollabCredentials } from './collabAccess.js';
import { query, queryOne } from './db/pool.js';
import type { GitIdentity } from './git.js';
import { abortPausedSpaceWaits, isSpacePaused, pauseSpaceWrites, resumeSpaceWrites, waitForWritableSpace, withSpaceWrite } from './spaceWrites.js';
import { badRequest, HttpError, pageSaving } from './errors.js';
import { captureServerException } from './sentry.js';
import { tableColumnSchema, tableViewSchema } from '../shared/contracts.js';
import type { PageKind, PageMeta, RowMoveTarget, TableCellValue, TableColumn, TableDoc, TableRow, TableView, User } from '../shared/contracts.js';
import { isAgentPath } from './agentPath.js';
import {
  RANK_RECONCILE_ANCHOR_LIMIT,
  ROW_RANK_KEY,
  allocateInsertRanks,
  applyRankWrites,
  encodeOpSuffix,
  generateNKeysBetween,
  isOverHardRowLimit,
  isTableParseError,
  isValidRank,
  moveRowRank,
  nextRankSeq,
  orderedRowMaps,
  parseTableFile,
  planRankPreparation,
  serializeTableFile,
  type RankRequest,
} from '../shared/tables/index.js';
import { decodeScenePayload, encodeScenePayload, extractScenePayload, renderSceneSvg, SceneTooLargeError } from './confluenceWhiteboard.js';
import { orderBoardElements, placeBoundTexts, withBoardIndexes } from './boardOrder.js';
import type { ExcalidrawElement, ExcalidrawScene } from './confluenceWhiteboard.js';
import { trackConnection } from './liveConnections.js';
import { serveShownRoom } from './shownRoom.js';
import * as cluster from './cluster/index.js';
import { frameNestsTooDeep, nestsTooDeep, withoutDeepTypes } from './updateDepth.js';
import { isTransientDbError } from './cluster/lateWrite.js';
import { dropSpool, isSpooled, readSpool, spooledPages, spoolSettled, writeSpool } from './roomSpool.js';

interface PersistenceHooks {
  bindState: (docName: string, doc: Y.Doc) => Promise<void> | void;
  writeState: (docName: string, doc: Y.Doc) => Promise<void>;
  provider?: unknown;
}
interface YWebsocketUtilsModule {
  // `conn` is really a ws.WebSocket, but `import * as WS from 'ws'` (needed for CJS
  // interop without esModuleInterop) can't be used as a type — see attachToServer,
  // where the real ws.WebSocket instance from wss.handleUpgrade flows in here.
  setupWSConnection: (conn: unknown, req: IncomingMessage, opts?: { docName?: string; gc?: boolean }) => void;
  setPersistence: (hooks: PersistenceHooks) => void;
  docs: Map<string, Y.Doc>;
  /** The exact class y-websocket's own (fire-and-forget) getYDoc() constructs internally.
   *  Round-8 P0 fix (ensureDocSeeded below) needs to pre-create + fully AWAIT a doc's
   *  seeding itself, before any connection can reach it — which means constructing it
   *  ourselves via this same class rather than going through getYDoc. */
  WSSharedDoc: new (name: string) => Y.Doc;
}

const require = createRequire(import.meta.url);
// The package's exports map only defines the extensionless "./bin/utils" subpath
// (it resolves to bin/utils.cjs internally) — requiring the ".cjs" path directly
// is rejected under strict exports-map resolution (e.g. Vitest/Vite).
// eslint-disable-next-line @typescript-eslint/no-var-requires
const ywsUtils = require('y-websocket/bin/utils') as YWebsocketUtilsModule;
const { setupWSConnection, setPersistence, docs, WSSharedDoc } = ywsUtils;

/**
 * P0 FIX (round 8 postmortem, second bug): `yjs` ships as a genuine dual
 * ESM/CJS package — its package.json "exports" map points "import" at
 * dist/yjs.mjs and "require" at dist/yjs.cjs, two SEPARATE build artifacts
 * with two SEPARATE module-level class hierarchies (hence the "Yjs was
 * already imported. This breaks constructor checks" warning this test suite
 * has always printed). `y-websocket/bin/utils.cjs` — required above, CJS —
 * does its own internal `require('yjs')`, and every LIVE (production) doc in
 * this file is constructed via ITS `WSSharedDoc` class (whether by
 * y-websocket's own getYDoc, or by ensureDocSeeded below). Meanwhile this
 * file's `import * as Y from 'yjs'` further down resolves the OTHER (ESM)
 * build — and gitNative.test.ts's "THE DOUBLING fix" suite deliberately
 * calls bindState directly with a plain `new Y.Doc()` (that SAME ESM build)
 * to test its content logic cheaply, without a real WS server.
 *
 * Y.Text/Y.Doc INSTANCE methods (ytext.insert/.delete/.toString, doc.getText,
 * doc.transact, …) are fine regardless of which copy's `Y` you got the
 * object from — they dispatch on the object's own prototype. But STATIC
 * functions that take a doc/update as a plain argument and decode it
 * internally — Y.applyUpdate, Y.encodeStateAsUpdate — are NOT fine: calling
 * one copy's version on a doc the OTHER copy constructed silently corrupts
 * it. Confirmed empirically while building the tests below: after
 * Y.applyUpdate(cjsDoc, snapshot) using the ESM Y, `ytext.length` reported
 * the correct restored length while `ytext.toString()` came back empty for
 * that exact Text — the update's byte-level length bookkeeping applied, but
 * the actual content items weren't recognized as readable content. bindState's
 * own "file differs from restored doc" reconcile then "fixed" the (falsely)
 * apparent mismatch by inserting the real body a second time on top of the
 * still-counted-but-unreadable original — silently doubling `.length`
 * without doubling anything a client's toString() could ever see, and
 * corrupting what got sent over the wire.
 *
 * This mismatch is NOT new to round 8 — bindState has always used the ESM
 * `Y` for these two calls — but it had never been exercised END-TO-END
 * against a REAL, WSSharedDoc-constructed doc with an actual pre-existing
 * snapshot before: gitNative.test.ts's suite always used matching ESM docs
 * on both sides (test doc AND bindState's internal calls happened to be the
 * same instance, so the mismatch never manifested there), and no earlier
 * live-WS test opened a share/collab connection to a page that already had a
 * stored snapshot. The round-8 P0 tests below are the first to do both at
 * once, which is what surfaced it.
 *
 * Fix: `yEngineFor` (right below) picks whichever loaded instance actually
 * constructed a given doc and dispatches through THAT one — correct for
 * production (always WSSharedDoc/CJS) and for gitNative.test.ts's direct
 * plain-`Y.Doc`/ESM unit tests alike, rather than hardcoding either side.
 * This `require('yjs')` call itself resolves to the SAME module-cache entry
 * (keyed by resolved file path) that y-websocket/bin/utils.cjs's own
 * internal require('yjs') already loaded — i.e. genuinely the CJS side of
 * the split, not a third copy.
 */
// eslint-disable-next-line @typescript-eslint/no-var-requires
const YCjs = require('yjs') as typeof Y;

/**
 * Picks whichever of the two loaded Yjs module instances actually
 * constructed `ydoc`, so a static Y.* call on it always dispatches through
 * matching classes — needed because bindState/storeSnapshot are legitimately
 * called with either "flavor" of doc depending on the caller: production
 * docs are always WSSharedDoc (CJS, via ensureDocSeeded → getYDoc), but
 * tests that exercise bindState's content logic directly and cheaply —
 * without spinning up a real WS server — construct a plain `new Y.Doc()`
 * from this file's own ESM import instead (see gitNative.test.ts's "THE
 * DOUBLING fix" suite). Both are legitimate callers; this dispatches
 * correctly for either rather than assuming one.
 */
function yEngineFor(ydoc: Y.Doc): typeof Y {
  return ydoc instanceof YCjs.Doc ? YCjs : Y;
}

const WRITE_DEBOUNCE_MS = 800;

interface DebouncedWriter {
  schedule(): void;
  /** Runs `fn` now, or once more after the run in flight; resolves when that run has finished. */
  flush(): Promise<void>;
  /** Cancels any pending timer and any follow-up queued behind the run in flight, WITHOUT running `fn`. Used by reconcileLiveRoomsAfterReset below: a reset-to-remote just rewrote the file, and flushing a stale in-memory write over it would silently reintroduce whatever the reset just threw away. */
  cancel(): void;
  /** Runs a scheduled write now, or waits for one already running, until neither is left — and unlike flush(), never writes when nothing is pending. Used by settleRoomsForSync below. */
  settle(): Promise<void>;
}

/** Debounces `fn` and never runs it twice at once: a request during a run queues exactly one more run after it. `cancel()` drops the timer and the queued run. Exported for tests. */
export function createDebouncedWriter(fn: () => void | Promise<void>, ms: number): DebouncedWriter {
  let timer: ReturnType<typeof setTimeout> | undefined;
  let inFlight: Promise<void> | undefined;
  // Two overlapping saves of one room could land on disk in either order.
  let dirty = false;
  let followUp: { promise: Promise<void>; resolve: () => void; reject: (err: unknown) => void } | undefined;
  const run = (): Promise<void> => {
    if (inFlight) {
      dirty = true;
      if (!followUp) {
        let resolve!: () => void;
        let reject!: (err: unknown) => void;
        const promise = new Promise<void>((res, rej) => {
          resolve = res;
          reject = rej;
        });
        followUp = { promise, resolve, reject };
      }
      return followUp.promise;
    }
    // A synchronous throw must still reach finally, or a queued follow-up would never settle.
    const p = new Promise<void>((resolve) => resolve(fn())).finally(() => {
      inFlight = undefined;
      const waiting = followUp;
      followUp = undefined;
      if (dirty) {
        dirty = false;
        run().then(waiting?.resolve, waiting?.reject);
      } else {
        waiting?.resolve(); // cancel() dropped the follow-up
      }
    });
    inFlight = p;
    return p;
  };
  const flush = async (): Promise<void> => {
    if (timer) {
      clearTimeout(timer);
      timer = undefined;
    }
    await run();
  };
  return {
    schedule() {
      if (timer) clearTimeout(timer);
      timer = setTimeout(() => {
        timer = undefined;
        run().catch((err) => {
          // eslint-disable-next-line no-console
          console.error('[collab] debounced write failed:', err);
        });
      }, ms);
    },
    flush,
    async settle() {
      // Bounded: someone typing during the write re-arms the timer each time.
      for (let i = 0; i < 5 && (timer || inFlight); i++) {
        if (timer) await flush();
        else await inFlight;
      }
    },
    cancel() {
      if (timer) {
        clearTimeout(timer);
        timer = undefined;
      }
      dirty = false;
    },
  };
}

const writers = new Map<string, DebouncedWriter>();

/**
 * Round 8 P0 fix: tracks which docs have been FULLY seeded from persisted
 * state (snapshot or file) via a completed bindState call — read by
 * persistDoc's seatbelt below, written only by ensureDocSeeded once its own
 * bindState call has actually resolved. A docName absent here has either
 * never been opened, or is CURRENTLY being seeded (see seedingPromises) —
 * either way, its content isn't yet trustworthy as "the real thing".
 */
const seededDocs = new Map<string, Y.Doc>();

/** Rooms that went through a completed seed. A closed room is out of `seededDocs` (by name) but is still the seeded room it was. */
const seededRooms = new WeakSet<Y.Doc>();

/** True once `ydoc` (the room of `docName`) has been through a completed seed (see ensureDocSeeded). */
function isRoomSeeded(docName: string, ydoc: Y.Doc): boolean {
  return seededRooms.has(ydoc) || seededDocs.get(docName) === ydoc;
}

/** True once `docName`'s doc has been through a completed seed (see ensureDocSeeded). */
export function isDocSeeded(docName: string): boolean {
  return seededDocs.has(docName);
}

/**
 * In-flight seed promises, keyed by docName — lets a SECOND connection that
 * arrives while the first one's seed is still running await that SAME
 * promise, instead of either (a) racing ahead into setupWSConnection before
 * seeding finishes (the original P0 bug), or (b) independently constructing
 * a second WSSharedDoc and running bindState a second time (which would
 * reintroduce "THE DOUBLING": two independently-seeded copies of the same
 * content with different, non-merging CRDT op identity).
 */
const seedingPromises = new Map<string, Promise<void>>();

/**
 * Round 8 P0 FIX (root cause). Confirmed via live repro: a share-link guest
 * connecting as the first opener of a page with a real ~650-char body synced
 * an EMPTY doc, typed one sentence, and the debounced write-back replaced
 * the file with just that sentence — real content permanently lost.
 *
 * Root cause: y-websocket's own getYDoc() — called from INSIDE
 * setupWSConnection, i.e. as part of a connection's sync handshake already
 * starting — creates a doc and fires persistence.bindState() WITHOUT
 * awaiting it, then immediately proceeds to speak sync protocol using
 * whatever state the doc happens to have at that exact synchronous instant.
 * For an already-live doc (already in y-websocket's `docs` map) this is
 * harmless — there's nothing left to seed. But for a doc's FIRST open since
 * server boot (or since its last connection closed and evicted it), a
 * client whose own edit reaches the doc before that fire-and-forget
 * bindState promise resolves lands it on a doc bindState hasn't seeded yet.
 * bindState's own "did a concurrent update already land" guard (added for
 * THE DOUBLING fix, above) then sees non-empty text and — reasonably, from
 * its own local point of view — skips seeding entirely, assuming someone
 * else already handled it. In reality no one did: the real persisted
 * content is never restored, and the next debounced write-back overwrites
 * the FILE with just the new client's tiny edit.
 *
 * This was never really a "share vs cookie" divergence — both funnel
 * through the exact same setupWSConnection call in attachToServer below —
 * just a race that a share visit reliably exercises (very often literally
 * the first live open of a rarely-touched page, and a genuine guest's
 * client starts truly empty with nothing to coincidentally mask the race)
 * while routine cookie usage on an already-warm page rarely does.
 *
 * Fix: call this and AWAIT it before ever handing a connection to
 * setupWSConnection. It pre-creates the doc and its `docs` map entry (so
 * setupWSConnection's OWN getYDoc() call later is a pure map hit —
 * map.setIfUndefined never calls its factory when the key is already
 * present, so bindState is not invoked a second time) and waits for
 * bindState to fully complete before returning — so by the time any
 * client's sync handshake can possibly begin, the doc is guaranteed fully
 * seeded. Applies identically to cookie and share-token connections.
 */
export async function ensureDocSeeded(docName: string): Promise<void> {
  if (docs.has(docName)) {
    const inFlight = seedingPromises.get(docName);
    if (inFlight) await inFlight;
    return;
  }
  const doc = new WSSharedDoc(docName);
  docs.set(docName, doc);
  const pendingWrite = storage.pendingBodyWrite(docName);
  const seed = (pendingWrite
    ? pendingWrite.catch(() => undefined).then(() => {
        if (docs.get(docName) !== doc) throw pageSaving();
        return bindState(docName, doc);
      })
    : bindState(docName, doc))
    .then(
      () => {
        if (docs.get(docName) !== doc) throw pageSaving();
        seededDocs.set(docName, doc);
        seededRooms.add(doc);
      },
      (err: unknown) => {
        // An unseeded room must not stay: the next connection would get it as it is, empty.
        if (docs.get(docName) === doc) docs.delete(docName);
        doc.destroy();
        throw err;
      },
    )
    .finally(() => {
      if (seedingPromises.get(docName) === seed) seedingPromises.delete(docName);
    });
  seedingPromises.set(docName, seed);
  await seed;
}

/** The final save of each closing room, by page (writeState). Never rejects. */
const closingRooms = new Map<string, Promise<void>>();
/** The closing room itself, by page, for as long as its final save runs. */
const closingRoomDocs = new Map<string, Y.Doc>();

/** How long a waiter gives a closing room's final save before it stops waiting (closingRoomSaved). A hung database query must not turn into a page nobody can open. */
let closingWaitMs = 15_000;
/** Tests only. */
export function setClosingWaitMsForTests(ms: number): void {
  closingWaitMs = ms;
}

/**
 * Waits for the final save of closing rooms of `docName`, at most closingWaitMs;
 * an entry still there after its own promise settled is not waited on again.
 * `false`: the save is still running after that. The room's state is then kept
 * in memory (a reopen resumes it, like after a failed save) and reported, and
 * each caller decides what is safe: a reopen goes on, a direct write or a git
 * sync refuses, because the late save would land on top of it.
 */
async function closingRoomSaved(docName: string): Promise<boolean> {
  if (!closingRooms.has(docName)) return true;
  let timer: ReturnType<typeof setTimeout> | undefined;
  const timedOut = new Promise<false>((resolve) => {
    timer = setTimeout(() => resolve(false), closingWaitMs);
    timer.unref?.();
  });
  const settled = (async (): Promise<true> => {
    for (let p = closingRooms.get(docName); p; ) {
      await p;
      const next = closingRooms.get(docName);
      if (next === p) break;
      p = next;
    }
    return true;
  })();
  const ok = await Promise.race([settled, timedOut]);
  clearTimeout(timer);
  if (!ok) {
    const room = closingRoomDocs.get(docName);
    if (room) {
      keepState(docName, room);
      supersededRooms.add(room);
    }
    // eslint-disable-next-line no-console
    console.warn(`[collab] the final save of page ${docName} has not finished after ${closingWaitMs} ms; not waiting for it any longer`);
    captureServerException(new Error(`collab: the final save of a closing room did not finish within ${closingWaitMs} ms (page ${docName})`));
  }
  return ok;
}

/**
 * Rooms whose final save outlasted a wait (closingRoomSaved): the page has gone on without them (a reopened room,
 * a kept state). When such a save finally lands, it must not touch the file, the marker or the kept state, which belong
 * to the newer room now; only its snapshot write, already in flight, can still land, and the new room rewrites it at once.
 */
const supersededRooms = new WeakSet<Y.Doc>();
/** The page entry each room was opened with, or last saved by: what its last save writes by when the database cannot be asked. */
const roomEntries = new WeakMap<Y.Doc, storage.PageIndexEntry>();
/**
 * Open rooms a sync merge could not be applied to (a failing `git show`, say), by page, with the base the merge is applied
 * from. Such a room holds its pre-merge state while the file holds the merge: its saves store the snapshot only, never the
 * file or the marker, until the merge is applied (reapplyUnmerged, on its next save and at the start of the next sync).
 * Its text at the time went to page_text_backups.
 */
const unmergedRooms = new Map<string, { room: Y.Doc; base: Uint8Array | undefined; fileHash?: string; syncing: boolean }>();

/**
 * Holds an open room back at once (synchronously, with nothing awaited before it): a save of the room that fires while the
 * merge is still being applied must find it held. False: no open room.
 */
export function holdRoomBack(docName: string, base: Uint8Array | undefined, space: string): boolean {
  const room = docs.get(docName);
  if (!room) return false;
  roomSpaces.set(room, space);
  const held = unmergedRooms.get(docName);
  unmergedRooms.set(docName, { room, base, syncing: true, ...(held?.room === room && held.fileHash !== undefined ? { fileHash: held.fileHash } : {}) });
  return true;
}

/**
 * The sync that held rooms back is past the point where it applies the merge: from now on a save of such a room (or the next
 * sync) may apply it from the file on disk. Before that it must not, the sync is still applying it itself.
 */
export function endHoldWindow(space: string): void {
  for (const held of unmergedRooms.values()) if (roomSpaces.get(held.room) === space) held.syncing = false;
}

/** The space of each open room (set by holdRoomBack), so a sync ends the hold window of its own space only. */
const roomSpaces = new WeakMap<Y.Doc, string>();

/** The space to name when something is written for the page. Asked of the index for a doc that is no room; '' once the page is gone. */
async function spaceOfPage(pageId: string, ydoc?: Y.Doc): Promise<string> {
  return (ydoc && roomSpaces.get(ydoc)) ?? (await storage.getEntry(pageId))?.space ?? '';
}

export function isRoomHeldBack(docName: string): boolean {
  return unmergedRooms.has(docName);
}

/** The hash of the merged file as it was read inside the pause (reapplyUnmerged only forks the merge in while the file is still it). */
export function noteHeldFileHash(docName: string, fileHash: string): void {
  const held = unmergedRooms.get(docName);
  if (held) held.fileHash = fileHash;
}

/** The text of a held room goes to page_text_backups. */
export async function backupHeldRoom(docName: string): Promise<void> {
  const room = unmergedRooms.get(docName)?.room;
  if (!room) return;
  const text = isTableYDocSeeded(room) ? serializeTableFile(withSerializableProse(tableDocFromYDoc(room))) : room.getText('content').toString();
  // eslint-disable-next-line no-console
  console.error(`[collab] the merge could not be applied to the open page ${docName}; its file is held back until it is, and its text is in the backup`);
  await backupRoomText(docName, 'git merge could not be applied to the open page', text, room);
}

/**
 * The file of an unmerged room changed after the merge result was read (an outside edit): the forked merge would no longer
 * match it. The file wins by a full replace, as on open (bindState), and the room's text goes to the backup first.
 */
async function replaceRoomWithFile(entry: storage.PageIndexEntry, raw: string, ydoc: Y.Doc): Promise<boolean> {
  const text = isTableYDocSeeded(ydoc) ? serializeTableFile(withSerializableProse(tableDocFromYDoc(ydoc))) : ydoc.getText('content').toString();
  await backupRoomText(entry.id, 'file changed outside while a git merge was held back', text, ydoc);
  if (isTableEntry(entry)) {
    const parsed = parseTableFile(raw);
    if (isTableParseError(parsed)) return false;
    ydoc.transact(() => reconcileTableYDoc(ydoc, parsed), TABLE_SEED_ORIGIN);
  } else if (isBoardEntry(entry)) {
    const payload = extractScenePayload(raw);
    if (!payload) return false;
    ydoc.transact(() => reconcileBoardYDoc(boardRoots(ydoc), decodeScenePayload(payload)), BOARD_SEED_ORIGIN);
  } else if (entry.kind === 'doc') {
    const body = normalizeEol(storage.splitLeadingFrontmatter(raw).body);
    const ytext = ydoc.getText('content');
    ydoc.transact(() => setYText(ytext, body));
  } else return false;
  return true;
}

/** Applies the merge to an unmerged room from the file as it is on disk (the merge result). `true`: done, or nothing to hold back. */
export async function reapplyUnmerged(docName: string, ydoc: Y.Doc): Promise<boolean> {
  const held = unmergedRooms.get(docName);
  if (!held || held.room !== ydoc) return true;
  try {
    const entry = await storage.getEntry(docName);
    if (!entry) {
      unmergedRooms.delete(docName);
      return true;
    }
    const raw = await readRepoTextFile(entry.absPath);
    // No reconciliation has taken place while both versions are still in the file.
    if (GIT_CONFLICT_MARKER_RE.test(raw)) return false;
    if (held.fileHash === undefined || fileBodyHash(raw) !== held.fileHash) {
      // Not known to be the merge result (its hash could not be remembered, or the file changed since): the file wins in
      // full, the room text goes to the backup, and no merge is forked from the old base.
      if (!(await replaceRoomWithFile(entry, raw, ydoc))) return false;
    } else {
      if (!reconcileLiveRoomAfterMerge(entry, raw, held.base, ydoc)) return false;
    }
    unmergedRooms.delete(docName);
    return true;
  } catch (err) {
    rethrowRefusal(err);
    // eslint-disable-next-line no-console
    console.error(`[collab] could not apply the merge to the open page ${docName} yet:`, err);
    return false;
  }
}

/** The start of a sync: tries again the rooms of `space` a merge was not applied to. Returns how many are still held back. */
export async function retryUnmergedRooms(space: string): Promise<number> {
  let left = 0;
  for (const [id, held] of [...unmergedRooms]) {
    const entry = await storage.getEntry(id).catch(() => undefined);
    if (entry && entry.space !== space) continue;
    if (docs.get(id) !== held.room) {
      unmergedRooms.delete(id); // closed meanwhile: its text is in the snapshot and the backup, the file wins on open
      continue;
    }
    if (!(await reapplyUnmerged(id, held.room))) left += 1;
  }
  return left;
}

/** Rooms whose last save was refused by a pause: not a failure of theirs; the writer is rescheduled when the pause ends. */
const refusedByPause = new WeakSet<Y.Doc>();
/** The space of each room's writer, so a pause waits only for its own space's. */
const writerSpaces = new WeakMap<DebouncedWriter, string>();
/** Each room's own writer, to tell a newer room's from its own (writers is by page). */
const roomWriters = new WeakMap<Y.Doc, DebouncedWriter>();

/** The write of a room was refused by the epoch check: it is superseded from now on, and the page's current room is asked to save at once. */
function yieldToNewerRoom(docName: string, ydoc: Y.Doc): boolean {
  if (docs.get(docName) === ydoc) {
    // The page's own open room, refused by a row an out-of-room write (a scratch doc, an offline create) numbered higher: it
    // takes a new number and saves again.
    void nextRoomEpoch().then((epoch) => roomEpochs.set(ydoc, epoch), () => undefined);
    return false;
  }
  supersededRooms.add(ydoc);
  superseded(docName, ydoc);
  return true;
}

/** True when `ydoc` was superseded; then the page's current room is asked to save, so it rewrites what a late save may have put in the snapshot. */
function superseded(docName: string, ydoc: Y.Doc): boolean {
  if (!supersededRooms.has(ydoc)) return false;
  const current = writers.get(docName);
  // Now, not after the debounce: the snapshot a late save just wrote is older than the room's.
  if (current && current !== roomWriters.get(ydoc)) void current.flush().catch(() => undefined);
  return true;
}

/** A board save that refuses to write will refuse again: a kept state is not retried for ever (the refusal is logged above). */
function dropRefusedKeptState(docName: string, ydoc: Y.Doc): void {
  if (superseded(docName, ydoc)) return;
  if (!forgetKeptState(docName)) return;
  // eslint-disable-next-line no-console
  console.error(`[collab] board ${docName}: the kept room state is dropped, its save is refused`);
}

/**
 * The entry an open room's last save falls back on follows its page: after a rename or a move the file is elsewhere,
 * and a room that does not save again before it closes (with the database down) would otherwise write by the old path.
 * Never throws.
 */
async function refreshRoomEntries(ids: readonly string[]): Promise<void> {
  for (const id of ids) {
    const room = docs.get(id);
    if (!room || !roomEntries.has(room)) continue;
    try {
      const entry = await storage.getEntry(id);
      if (entry) roomEntries.set(room, entry);
    } catch {
      // The database is out of reach: the next successful save refreshes it.
    }
  }
}

/** A direct write or a sync cannot go on while a closing room's final save may still land on top of it. */
async function requireClosingRoomSaved(docName: string): Promise<void> {
  // A room that closed during a merge is saved when the merge is over: a direct write now would be written over by it.
  for (const pause of pausedSpaces.values()) if (pause.closed.has(docName)) throw pageSaving();
  if (!(await closingRoomSaved(docName))) throw pageSaving();
}

/** Spaces whose files a reset is rewriting (withSpaceSavesPaused): nesting count, and the rooms whose save was refused meanwhile. */
const pausedSpaces = new Map<string, { count: number; refused: Set<string>; closed: Map<string, Y.Doc>; resume: boolean }>();

/**
 * The rooms that closed while saves of `space` are paused, by page, with their state: a sync merge hands them to the
 * same reconcile as open rooms (reconcileLiveRoomAfterMerge), then saves them (saveClosedRooms).
 */
export function closedDuringPause(space: string): Map<string, Y.Doc> {
  return new Map(pausedSpaces.get(space)?.closed ?? []);
}

/**
 * The state a room opening on `docName` resumes: a state kept by a failed last save, or, for a page whose room closed
 * during a pause, that room's own state (taken out of `closed`: the merge reaches the new room by the ordinary reconcile,
 * which forks from the base the old room left, so the new room must descend from it). `fromClosed`: the file is whatever
 * the merge makes of it, and is not read as an outside edit that replaces the text. An index update a kept state still
 * owes passes to the opening room `ydoc`, whose next save redoes it.
 */
function takeKeptState(docName: string, space: string, ydoc: Y.Doc): { kept: KeptState | undefined; fromClosed: boolean } {
  const pause = pausedSpaces.get(space);
  const closed = pause?.closed.get(docName);
  if (pause && closed) {
    pause.closed.delete(docName);
    const known = roomFileHashes.get(closed);
    return { kept: { state: yEngineFor(closed).encodeStateAsUpdate(closed), fileHashes: known ? [known] : [], indexBehind: false, durable: false }, fromClosed: true };
  }
  const kept = unstoredStates.get(docName);
  if (kept?.indexBehind) indexBehind.add(ydoc);
  return { kept, fromClosed: false };
}

/** The last save of rooms that closed during a pause, once it is over, for a state a merge has brought up to the merged files. A page opened again meanwhile has its own room. */
export async function saveClosedRooms(rooms: Map<string, Y.Doc>): Promise<void> {
  const jobs: Promise<void>[] = [];
  for (const [id, ydoc] of rooms) {
    if (!closedHolds.has(id)) holdClosedRoom(id, ydoc);
    // A page open and bound has its own room. One still opening is waiting for this very save (closingRoomSaved).
    if (docs.has(id) && !seedingPromises.has(id)) {
      releaseClosedRoom(id);
      continue;
    }
    jobs.push(
      persistDoc(id, ydoc).then(
        () => releaseClosedRoom(id),
        (err: unknown) => {
          // eslint-disable-next-line no-console
          console.error(`[collab] failed to save ${id}, closed during a pause:`, err);
          releaseClosedRoom(id);
        },
      ),
    );
  }
  await Promise.all(jobs);
}

/**
 * Gives up closed rooms the merge could not be applied to: their text goes to page_text_backups (the page opens with the
 * merged file, which wins), and they are released. Saving them would write their pre-merge text over the merge.
 */
export async function discardClosedRooms(rooms: Map<string, Y.Doc>): Promise<void> {
  for (const [id, room] of rooms) {
    try {
      const text = isTableYDocSeeded(room) ? serializeTableFile(withSerializableProse(tableDocFromYDoc(room))) : room.getText('content').toString();
      // eslint-disable-next-line no-console
      console.warn(`[collab] the merge could not be applied to page ${id}, closed during it; its text goes to the backup and the merged file stands`);
      await backupRoomText(id, 'closed during a git merge that could not be applied to it', text, room);
    } catch (err) {
      // eslint-disable-next-line no-console
      console.error(`[collab] could not back up the text of ${id}, closed during a merge:`, err);
    } finally {
      releaseClosedRoom(id);
    }
  }
}

/** Gives up the rooms of a merge that closed during its pause without saving them (the merge could not be applied to them). Their snapshots stand; the pages open the ordinary way. */
export function releaseClosedRooms(rooms: Map<string, Y.Doc>): void {
  for (const id of rooms.keys()) releaseClosedRoom(id);
}

/**
 * Rooms that closed during a merge are registered as closing rooms the moment the pause ends, until saveClosedRooms (or
 * releaseClosedRooms) is done with them: a page opened in between waits for it (closingRoomSaved), instead of resuming
 * the snapshot and getting a merge applied from the old room's base.
 */
const closedHolds = new Map<string, { promise: Promise<void>; resolve: () => void; room: Y.Doc }>();

function holdClosedRoom(id: string, room: Y.Doc): void {
  let resolve!: () => void;
  const promise = new Promise<void>((res) => {
    resolve = res;
  });
  closedHolds.set(id, { promise, resolve, room });
  closingRooms.set(id, promise);
  closingRoomDocs.set(id, room);
}

function releaseClosedRoom(id: string): void {
  const hold = closedHolds.get(id);
  if (!hold) return;
  closedHolds.delete(id);
  if (closingRooms.get(id) === hold.promise) closingRooms.delete(id);
  if (closingRoomDocs.get(id) === hold.room) closingRoomDocs.delete(id);
  hold.resolve();
}

/**
 * Runs `fn` while no room save of a document or table in `space` writes: a
 * retry or a debounced save firing meanwhile returns false and runs again after.
 * Call after flushAll: saves already running finish before `fn` starts.
 */
export async function withSpaceSavesPaused<T>(space: string, fn: () => Promise<T>, opts: { resumeClosed?: Map<string, Y.Doc> } = {}): Promise<T> {
  const pause = pausedSpaces.get(space) ?? { count: 0, refused: new Set<string>(), closed: new Map<string, Y.Doc>(), resume: false };
  // Only a merge brings the closed rooms along (resumeClosed). After a reset a closed room's state is discarded: its page
  // reopens the ordinary way, and the reset file wins.
  if (opts.resumeClosed) pause.resume = true;
  pause.count += 1;
  pausedSpaces.set(space, pause);
  try {
    await pauseSpaceWrites(space);
    await Promise.all([...writers.values()].filter((w) => (writerSpaces.get(w) ?? space) === space).map((w) => w.settle().catch(() => undefined)));
    return await fn();
  } finally {
    pause.count -= 1;
    if (pause.count === 0) {
      // Read here, with no await between this and the end of the pause: a room that closes in the last moments is in.
      if (opts.resumeClosed) {
        for (const [id, room] of pause.closed) {
          opts.resumeClosed.set(id, room);
          holdClosedRoom(id, room);
        }
      }
      if (pausedSpaces.get(space) === pause) pausedSpaces.delete(space);
      resumeSpaceWrites(space);
      // A long pause may have used up a room's retries: its writer would otherwise wait for the next edit.
      for (const name of pause.refused) writers.get(name)?.schedule();
    }
  }
}

/** Rooms that roomSettled sees opening one after the other before it gives up. */
const SETTLE_ATTEMPTS = 5;

/** Waits for a room of `id` that is opening (seed in flight) or closing (final save running), so a direct file write is not overwritten by it. */
export async function roomSettled(id: string): Promise<void> {
  for (let attempt = 0; attempt < SETTLE_ATTEMPTS; attempt++) {
    await seedingPromises.get(id)?.catch(() => undefined);
    await requireClosingRoomSaved(id);
    // While the closing room was saved, the next one may have begun to open.
    if (!seedingPromises.has(id)) return;
  }
  throw pageSaving();
}

/**
 * A last save (closing room, shutdown) that failed while it was being prepared, before any step of the order: the room
 * is gone and nothing retries it, so its state of a seeded room is kept like after a failed snapshot step.
 */
function keepIfFinalSave(docName: string, ydoc: Y.Doc): void {
  if (!(shuttingDown || closingDocs.has(ydoc)) || supersededRooms.has(ydoc)) return;
  if (!(isTableYDocSeeded(ydoc) || isRoomSeeded(docName, ydoc))) return;
  keepState(docName, ydoc);
}

/** A room state kept in memory because a closing save could not store it, or still owes its index update (`indexBehind`). */
interface KeptState {
  state: Uint8Array;
  /**
   * Hashes of a file that is still this room's own: the file as the room last knew it (opened, or written by
   * an earlier save), and the one its last save wrote or would have written. Any other file was changed
   * from outside, and wins on the next open.
   */
  fileHashes: string[];
  /** The file was written but its index update failed (indexBehind): the room that resumes this state owes it. */
  indexBehind: boolean;
  /** The state outlives the process: ydoc_state has it (only the index update is owed), or data/room-spool does. */
  durable: boolean;
}

/**
 * Room state a closing save could not store (its snapshot step failed, or the
 * page could not even be looked up), or whose index update is still owed
 * (`indexBehind`), by page: the next open resumes it, so the
 * last typing is not lost and a client reconnecting with that history does not
 * merge a second copy of the text; retryKeptStates saves it when the database
 * is back. In memory: lost on a restart or a cluster fence, when the file
 * then wins on open, except for a state whose file was written, which is on
 * disk as well (spoolState). Never dropped silently: it leaves only once a snapshot was
 * stored (an index update still owed then passes to the open room, whose close
 * keeps the state again), the page is gone, or an outside edit of the file won
 * over it (the text then goes to the backup).
 */
const unstoredStates = new Map<string, KeptState>();

/** Per room: the hash of the file as the room last knew it — read on open, or written by its last save. */
const roomFileHashes = new WeakMap<Y.Doc, string>();

/**
 * Keeps `ydoc`'s state for the page, replacing an older kept one: any room opened while a state is kept was seeded
 * from it (bindState), so the newer room is a superset of it. The hashes of both are kept.
 */
function keepState(docName: string, ydoc: Y.Doc, ...fileHashes: (string | null | undefined)[]): KeptState {
  const known = roomFileHashes.get(ydoc);
  const previous = unstoredStates.get(docName)?.fileHashes ?? [];
  const kept: KeptState = {
    state: yEngineFor(ydoc).encodeStateAsUpdate(ydoc),
    fileHashes: [...new Set([...previous, known, ...fileHashes].filter((h): h is string => typeof h === 'string'))],
    indexBehind: indexBehind.has(ydoc),
    durable: false,
  };
  unstoredStates.set(docName, kept);
  scheduleKeptRetry();
  return kept;
}

/** Per room: how often it changed since it is watched, and the count that ydoc_state has. */
const roomChanges = new WeakMap<Y.Doc, { now: number; stored: number }>();

function changesOf(ydoc: Y.Doc): { now: number; stored: number } {
  let changes = roomChanges.get(ydoc);
  if (!changes) {
    const counted = (changes = { now: 0, stored: -1 });
    roomChanges.set(ydoc, counted);
    ydoc.on('update', () => {
      counted.now += 1;
    });
  }
  return changes;
}

/** The room holds just what the row's snapshot says: called right after that snapshot was loaded into it. */
function noteLoadedSnapshot(ydoc: Y.Doc): void {
  const changes = changesOf(ydoc);
  changes.stored = changes.now;
}

/** Whether the room holds anything ydoc_state is not known to have. */
function hasUnstoredChanges(ydoc: Y.Doc): boolean {
  const changes = roomChanges.get(ydoc);
  return !changes || changes.stored !== changes.now;
}

/** Pages whose state this process wrote to data/room-spool or took from it. */
const spooledIds = new Set<string>();

/** The state of the page is stored, or not wanted any more: it leaves memory and the disk. */
function forgetKeptState(docName: string): boolean {
  if (spooledIds.delete(docName)) void dropSpool(docName);
  return unstoredStates.delete(docName);
}

/**
 * keepState for a last save that wrote the file (`fileHash`) and could not store the snapshot: the state goes to
 * data/room-spool too, so that the next process resumes it and a tab that is still open does not bring the same text a
 * second time. Only ever for a file that holds the state's text, so that an entry never has page text the file has not:
 * `written` by this save, or found the same.
 */
async function spoolState(docName: string, ydoc: Y.Doc, fileHash: string, written: boolean): Promise<void> {
  const kept = keepState(docName, ydoc, fileHash);
  if (!written && !hasUnstoredChanges(ydoc)) {
    // A room that was only read: ydoc_state has all of it.
    kept.durable = true;
    return;
  }
  const epoch = roomEpochs.get(ydoc);
  if (epoch === undefined) return; // no room, a scratch doc
  spooledIds.add(docName);
  const onDisk = await writeSpool({ pageId: docName, fileHash, epoch, indexBehind: kept.indexBehind, state: kept.state });
  // A state stored meanwhile is gone from here, and its entry is deleted right after this write (forgetKeptState).
  if (onDisk && unstoredStates.get(docName) === kept) kept.durable = true;
}

/**
 * Takes the state an earlier process left on disk (spoolState) into memory, where the open finds it like one this process
 * kept (takeKeptState). Only when it still belongs to the page: no newer room has stored its state (`room_epoch`), and the
 * file holds the text the state was saved with, which the state itself has to confirm. Anything else is dropped, and the
 * file wins as it does without an entry: changed by git or by hand, restored from the trash with another text, or another
 * page's by now. An entry whose file cannot be read stays for the next open.
 */
async function resumeSpooled(entry: storage.PageIndexEntry): Promise<void> {
  const { id } = entry;
  if (unstoredStates.has(id)) return;
  assertSpaceContextAllowed(entry.space);
  const spooled = await readSpool(id);
  if (!spooled) return;
  const row = await queryOne<{ room_epoch: string }>('SELECT room_epoch::text AS room_epoch FROM ydoc_state WHERE page_id = $1', [id]);
  let usable = !row || Number(row.room_epoch) <= spooled.epoch;
  if (usable) {
    let raw: string;
    try {
      raw = await readRepoTextFile(entry.absPath);
    } catch (err) {
      rethrowRefusal(err);
      // eslint-disable-next-line no-console
      console.error(`[collab] could not read the file of ${id}; its room state kept on disk is not used now:`, err);
      return;
    }
    usable = holdsFile(entry, spooled.state, spooled.fileHash, raw);
  }
  if (unstoredStates.has(id)) return;
  if (!usable) {
    // eslint-disable-next-line no-console
    console.warn(`[collab] the room state of ${id} kept on disk is out of date; dropping it, the page opens from the database and its file`);
    await dropSpool(id);
    return;
  }
  spooledIds.add(id);
  unstoredStates.set(id, { state: spooled.state, fileHashes: [spooled.fileHash], indexBehind: spooled.indexBehind, durable: true });
}

/** Whether the page's file `raw` still is `fileHash`, and the room `state` says what it says. */
function holdsFile(entry: storage.PageIndexEntry, state: Uint8Array, fileHash: string, raw: string): boolean {
  const scratch = new Y.Doc();
  try {
    yEngineFor(scratch).applyUpdate(scratch, loadableState(entry.id, state));
    if (isTableEntry(entry)) {
      if (!isTableYDocSeeded(scratch)) return false;
      repairTable(scratch);
      return tableHash(raw) === fileHash && roomTableHash(scratch) === fileHash;
    }
    if (isBoardEntry(entry)) return storage.boardSceneHash(extractScenePayload(raw)) === fileHash && boardSceneHasFileContent(boardSceneFromYDoc(scratch), raw);
    return entry.kind === 'doc' && docHash(storage.splitLeadingFrontmatter(raw).body) === fileHash && docHash(scratch.getText('content').toString()) === fileHash;
  } catch (err) {
    // Not the error itself: it may quote the text.
    // eslint-disable-next-line no-console
    console.error(`[collab] the room state of ${entry.id} kept on disk cannot be loaded (${err instanceof Error ? err.name : 'unknown error'})`);
    return false;
  } finally {
    scratch.destroy();
  }
}

/**
 * A larger entry waits for somebody to open its page. Measured on a laptop, a state typed key by key blocks the event loop
 * for about 0.23 s per MB; a server four times slower needs 3.7 s for 4 MB, and a new leader has 5.5 s to spare between two
 * renewals of its lease.
 */
const SETTLE_MAX_BYTES = 4 * 1024 * 1024;
let settleMaxBytes = SETTLE_MAX_BYTES;
/** Tests only. */
export function setSettleMaxBytesForTests(bytes = SETTLE_MAX_BYTES): void {
  settleMaxBytes = bytes;
}

/**
 * Stores what earlier processes left in data/room-spool, page by page, the way a connection would open them, and drops
 * what belongs to no page any more. Before the first sync with git and the first request, so that few files can change
 * before their state is back; then daily. Entries over SETTLE_MAX_BYTES are left to the opening of their page. Never throws. After `budgetMs` it goes on by itself.
 */
export async function settleRoomSpool(budgetMs = 10_000): Promise<void> {
  const work = (async () => {
    for (const { pageId: id, size } of await spooledPages()) {
      // The lease renewal, the probes and other people's requests get their turn between two entries.
      await new Promise((resolve) => setImmediate(resolve));
      if (docs.has(id) || closingRooms.has(id) || unstoredStates.has(id)) continue;
      try {
        const entry = await storage.getEntry(id);
        if (!entry) {
          await dropSpool(id);
          continue;
        }
        if (size > settleMaxBytes) continue;
        await resumeSpooled(entry);
        if (!unstoredStates.has(id)) continue;
        await ensureDocSeeded(id);
        const ydoc = docs.get(id);
        if (ydoc) await closeIdleRoom(id, ydoc);
      } catch (err) {
        // eslint-disable-next-line no-console
        console.error(`[collab] could not store the room state of ${id} kept on disk:`, err);
        if (unstoredStates.has(id)) scheduleKeptRetry();
      }
    }
    await spoolSettled();
  })().catch((err: unknown) => {
    // eslint-disable-next-line no-console
    console.error('[collab] could not go through the room states kept on disk:', err);
  });
  let timer: ReturnType<typeof setTimeout> | undefined;
  await Promise.race([work, new Promise<void>((resolve) => {
    timer = setTimeout(resolve, budgetMs);
  })]);
  clearTimeout(timer);
}

/** Whether a room state of the page is kept in memory or on disk. */
export function hasKeptState(id: string): boolean {
  return unstoredStates.has(id) || isSpooled(id);
}

const KEPT_RETRY_BASE_MS = 5_000;
const KEPT_RETRY_MAX_MS = 5 * 60_000;
const KEPT_RETRY_ATTEMPTS = 10;
let keptRetryBaseMs = KEPT_RETRY_BASE_MS;
/** Tests only. */
export function setKeptRetryBaseMsForTests(ms: number): void {
  keptRetryBaseMs = ms;
  // A test that cleared its fake timers leaves the retry timer looking armed.
  if (keptRetryTimer) clearTimeout(keptRetryTimer);
  keptRetryTimer = undefined;
  keptRound = 0;
}
let keptRound = 0;
let keptRetryTimer: ReturnType<typeof setTimeout> | undefined;
let keptRetryRunning = false;

/** Arms the one timer that retries the kept states, with a growing pause. */
function scheduleKeptRetry(): void {
  if (keptRetryTimer || keptRetryRunning) return;
  keptRetryTimer = setTimeout(
    () => {
      keptRetryTimer = undefined;
      void retryKeptStates();
    },
    Math.min(keptRetryBaseMs * 2 ** keptRound, KEPT_RETRY_MAX_MS),
  );
  keptRetryTimer.unref?.();
}

/**
 * Saves each kept state by opening its page the way a connection would (the
 * open resumes the kept state and writes it out, bindState) and closing the
 * room again, unless somebody joined it. A page whose room is open or closing
 * saves it itself. Exported for tests; runs from a timer. After
 * KEPT_RETRY_ATTEMPTS rounds the states stay in memory for the next open.
 */
export function retryKeptStates(opts: { once?: boolean } = {}): Promise<void> {
  // A run already going on is the answer: a caller (shutdown) waits for it instead of returning at once.
  if (keptRetryRunning && keptRetryRun) return keptRetryRun;
  keptRetryRun = runKeptRetry(opts);
  return keptRetryRun;
}
let keptRetryRun: Promise<void> | undefined;

async function runKeptRetry(opts: { once?: boolean }): Promise<void> {
  keptRetryRunning = true;
  keptRound += 1;
  try {
    for (const id of [...unstoredStates.keys()]) {
      if (docs.has(id) || closingRooms.has(id)) continue;
      try {
        // A page deleted or trashed meanwhile has nothing to be saved to: the text goes to the backup, where it can be found.
        if (!(await storage.getEntry(id))) {
          await backupGoneKeptState(id);
          forgetKeptState(id);
          continue;
        }
        await ensureDocSeeded(id);
        const ydoc = docs.get(id);
        if (ydoc) await closeIdleRoom(id, ydoc);
      } catch (err) {
        // eslint-disable-next-line no-console
        console.error(`[collab] retry ${keptRound} of saving the kept state of ${id} failed:`, err);
      }
    }
  } finally {
    keptRetryRunning = false;
    if (unstoredStates.size === 0) keptRound = 0;
    else if (opts.once) {
      const lost = [...unstoredStates.values()].filter((kept) => !kept.durable).length;
      const durable = unstoredStates.size - lost;
      // eslint-disable-next-line no-console
      if (lost > 0) console.error(`[collab] ${lost} kept room state(s) could not be saved before shutdown and are lost with the process`);
      // eslint-disable-next-line no-console
      if (durable > 0) console.warn(`[collab] ${durable} kept room state(s) wait on disk or in the database for the next start`);
    } else if (keptRound >= KEPT_RETRY_ATTEMPTS) {
      // eslint-disable-next-line no-console
      console.error(`[collab] giving up saving ${unstoredStates.size} kept room state(s) after ${keptRound} rounds; they stay in memory for the next open`);
      keptRound = 0;
    } else scheduleKeptRetry();
  }
}

/** The text of a kept state whose page is gone goes to page_text_backups (with a log line), not away. Boards and tables have no text to keep. */
async function backupGoneKeptState(docName: string, room?: Y.Doc): Promise<void> {
  const kept = unstoredStates.get(docName);
  if (!kept) return;
  const scratch = new (room ? yEngineFor(room) : Y).Doc();
  let text = '';
  try {
    yEngineFor(scratch).applyUpdate(scratch, kept.state);
    text = scratch.getText('content').toString();
  } finally {
    scratch.destroy();
  }
  // eslint-disable-next-line no-console
  console.warn(`[collab] page ${docName} is gone; the text its failed last save kept (${text.length} characters) goes to the backup`);
  await backupRoomText(docName, 'page deleted while its last save was kept in memory', text, room);
}

/** The final save and removal of a room opened only for retryKeptStates, like y-websocket's closeConn. A room somebody joined meanwhile stays. */
async function closeIdleRoom(id: string, ydoc: Y.Doc): Promise<void> {
  const connections = (): number => (ydoc as unknown as { conns?: Map<unknown, unknown> }).conns?.size ?? 0;
  if (docs.get(id) !== ydoc || connections() > 0) return;
  const saving = writeState(id, ydoc);
  docs.delete(id);
  try {
    await saving;
  } finally {
    ydoc.destroy();
  }
}

/**
 * Writes a doc's current text to disk and stores its Yjs snapshot — the
 * same work the debounced writer below runs on every update, extracted into
 * its own exported function so a test can call it directly against a
 * hand-built doc/scenario.
 *
 * Also home to the round-8 P0 seatbelt: refuses to shrink a page's on-disk
 * body down to something smaller when this doc was never confirmed-seeded
 * (isDocSeeded) — the exact signature of the cold-doc race above landing an
 * edit before bindState could restore the real content. Analogous to the
 * board write path's blank-scene guard (storage.writeBoardSvg): both refuse
 * a write whose shape strongly suggests "real content about to be silently
 * replaced by something clearly incomplete", not any particular size.
 *
 * A LEGITIMATE "select all, delete, save" never trips this: the user can
 * only see/select content that was actually loaded into the doc, which only
 * happens through a completed bindState — so that doc is always already
 * marked seeded by the time a human could act on it. Only a doc that skipped
 * seeding entirely (which ensureDocSeeded above should now make impossible
 * in normal operation — this is a defense-in-depth backstop, not the
 * primary fix) can be both unseeded AND shorter than the file.
 */
export async function persistDoc(docName: string, ydoc: Y.Doc): Promise<boolean> {
  let current: storage.PageIndexEntry | undefined;
  // The entry the room was opened with, standing in for a lookup that fails during a last save.
  let entryHint: storage.PageIndexEntry | undefined;
  try {
    current = await storage.getEntry(docName);
    // What a last save falls back on: the page as the index knows it now (a title edit renames the file).
    if (current) {
      roomEntries.set(ydoc, current);
      roomSpaces.set(ydoc, current.space);
    }
  } catch (err) {
    if (superseded(docName, ydoc)) return true;
    const opened = roomEntries.get(ydoc);
    if (opened && (shuttingDown || closingDocs.has(ydoc))) {
      // The room is going away for good: write its file from the entry it was opened with, whatever the database says.
      // eslint-disable-next-line no-console
      console.error(`[collab] could not look up page ${docName} for its last save; writing it with the entry the room was opened with:`, err);
      current = entryHint = opened;
    } else {
      // eslint-disable-next-line no-console
      console.error(`[collab] could not look up page ${docName} to persist it:`, err);
      // Same rule as a failed file write: the room state must not live only in this process.
      // The file is not written (its path is unknown without the entry). A stored snapshot is enough: the file still
      // holds what the room last wrote, so the next open keeps the snapshot and rewrites it. Failing that, the state is
      // kept in memory, with the hash of the file as the room knew it.
      let stored = false;
      await storeSnapshot(docName, ydoc).then(
        () => {
          // Also when a newer room owns the row (not applied): its state descends from this room's, nothing to keep.
          stored = true;
        },
        (snapErr) => {
          // eslint-disable-next-line no-console
          console.error(`[collab] ALSO failed to store the snapshot of page ${docName}; keeping its latest text in memory and retrying:`, snapErr);
        },
      );
      if (superseded(docName, ydoc)) return true;
      if (stored) forgetKeptState(docName);
      else keepState(docName, ydoc);
      return false;
    }
  }
  if (!current) {
    // Page deleted; nothing to persist to. A kept state's text is not dropped silently, though.
    await backupGoneKeptState(docName, ydoc);
    forgetKeptState(docName);
    return true;
  }
  // An open room a sync merge could not be applied to must not write its pre-merge state over the merged file.
  if (unmergedRooms.get(docName)?.room === ydoc) {
    const pause = pausedSpaces.get(current.space);
    if (pause && !(shuttingDown || closingDocs.has(ydoc))) {
      // The files of the space are being rewritten: not now.
      pause.refused.add(docName);
      refusedByPause.add(ydoc);
      return false;
    }
  }
  if (unmergedRooms.get(docName)?.room === ydoc && (pausedSpaces.has(current.space) || unmergedRooms.get(docName)!.syncing || !(await reapplyUnmerged(docName, ydoc)))) {
    await storeSnapshot(docName, ydoc).catch((err: unknown) => {
      // eslint-disable-next-line no-console
      console.error(`[collab] failed to store the snapshot of ${docName}, whose file is held back after a merge:`, err);
      if (shuttingDown || closingDocs.has(ydoc)) keepState(docName, ydoc);
    });
    return true;
  }
  // Round 26: a table page's body is not a Y.Text at all — it is the six-root
  // structured Y.Doc above, serialized through shared/tables. Everything below
  // this branch is the ORIGINAL doc-kind path, unchanged.
  if (isTableEntry(current)) {
    try {
      return await persistTableDoc(docName, ydoc, current, entryHint);
    } catch (err) {
      // eslint-disable-next-line no-console
      console.error(`[collab] failed to persist table ${docName}:`, err);
      keepIfFinalSave(docName, ydoc);
      return false;
    }
  }
  if (isBoardEntry(current)) {
    try {
      await persistBoardDoc(docName, ydoc, current, entryHint);
    } catch (err) {
      // eslint-disable-next-line no-console
      console.error(`[collab] failed to persist board ${docName}:`, err);
      // The file is behind, the drawing must not be lost with the room: the next open resumes the snapshot.
      if (superseded(docName, ydoc) || !isBoardYDocSeeded(docName)) return true;
      try {
        if (!(await storeSnapshot(docName, ydoc))) return yieldToNewerRoom(docName, ydoc);
        if (superseded(docName, ydoc)) return true;
        // A state kept by an earlier close is older than this one: the next open must not resume it.
        if (!indexBehind.has(ydoc)) forgetKeptState(docName);
        else {
          // The index update is owed: by the retry of kept states when the room is gone, else by its writer.
          if (shuttingDown || closingDocs.has(ydoc)) keepState(docName, ydoc).durable = true;
          else forgetKeptState(docName);
          return false;
        }
      } catch (snapErr) {
        // eslint-disable-next-line no-console
        console.error(`[collab] ALSO failed to store the snapshot of board ${docName}:`, snapErr);
        const onFile = boardsOnFile.get(ydoc);
        if (onFile && (shuttingDown || closingDocs.has(ydoc)) && !superseded(docName, ydoc)) await spoolState(docName, ydoc, onFile.hash, onFile.written);
        else keepIfFinalSave(docName, ydoc);
        return false;
      }
    }
    return true;
  }
  if (current.kind !== 'doc') return true;
  try {
    const newBody = ydoc.getText('content').toString();
    if (!isRoomSeeded(docName, ydoc)) {
      // Line endings aside: a room never holds "\r", the file of a CRLF (or mixed) page keeps them.
      const onDisk = normalizeEol(await storage.readFreshDocBody(docName).catch(unlessRefused('')));
      if (newBody.length < onDisk.length) {
        // eslint-disable-next-line no-console
        console.error(
          `[collab] SEATBELT: refusing to persist page ${docName} — new content is ${newBody.length} chars, ` +
            `shorter than the ${onDisk.length} chars currently on disk, and this doc was never confirmed fully ` +
            `seeded from its persisted state. This is the exact signature of the cold-doc race (an edit landing ` +
            `before bindState could restore the real content) — refusing the write to avoid clobbering real data. ` +
            `If this page genuinely has no meaningful prior content, this is a false trip worth investigating ` +
            `(isDocSeeded should have been true by now).`,
        );
        return true;
      }
    }
    const titleBefore = current.title ?? null;
    const space = current.space;
    return await persistInOrder(docName, ydoc, {
      label: 'page',
      space,
      pending: docHash(newBody),
      // Nothing written when the text is what the file already says: that is a
      // room closing on a page nobody edited (writeState flushes every room).
      writeFile: async () => (await storage.writeDocBodyIfChanged(docName, newBody, undefined, undefined, entryHint)).written,
      reindex: async () => storage.patchEntryContent(await storage.requireEntry(docName), newBody),
      onWritten: () => {
        // Title edited in the H1 (the usual way a new page gets its name): follow
        // with the slug while it is still the auto-derived one — see maybeAutoRenameSlug.
        // Fire-and-forget: it flushes this room, which would wait on this very save.
        const titleAfter = storage.extractH1(newBody);
        if (titleAfter && titleAfter !== titleBefore) {
          void maybeAutoRenameSlug(docName, titleBefore, titleAfter, gitSync.authorFor(space));
        }
      },
    });
  } catch (err) {
    // eslint-disable-next-line no-console
    console.error(`[collab] failed to persist page ${docName}:`, err);
    keepIfFinalSave(docName, ydoc);
    return false;
  }
}

/** What persistInOrder needs from a document or table save. */
interface PersistSteps {
  /** `page` or `table`, for the logs. */
  label: string;
  space: string;
  /** Hash of the file about to be written; null: a file with no hash (never recognized as an own write). */
  pending: string | null;
  /** The file step: true when the file was written, false when it already held this content. Throws storage.FileWrittenError when a database update after the rename failed. */
  writeFile: () => Promise<boolean>;
  /** Redoes the index update a FileWrittenError left behind, when the file is found unchanged. */
  reindex: () => Promise<unknown>;
  /** Runs after an effective write, before the marker step. */
  onWritten?: () => void;
}

/**
 * Snapshot, file, marker: a save cut anywhere leaves a file the next open
 * recognizes as this room's own write (docFileWins, bindTableState).
 * `false`: the writer retries.
 */
async function persistInOrder(docName: string, ydoc: Y.Doc, steps: PersistSteps): Promise<boolean> {
  const { label, pending } = steps;
  if (superseded(docName, ydoc)) return true;
  // A closing room or a shutdown is never retried: its last state goes to the file even unrecorded, and that file wins on the next open.
  const lastChance = shuttingDown || closingDocs.has(ydoc);
  const unmarked = unmarkedWrites.get(ydoc);
  // A reset is rewriting this space's files.
  const pause = pausedSpaces.get(steps.space);
  if (pause && !lastChance) {
    pause.refused.add(docName);
    refusedByPause.add(ydoc);
    return false;
  }
  if (pause) {
    // A closing room cannot retry, and its file would land on the reset's. Only the snapshot is stored, with no
    // pending hash: the next open finds a file that matches no hash of this room, takes it as the reset's, and
    // keeps this room's text in the backup (bindState).
    if (pause.resume) pause.closed.set(docName, ydoc);
    try {
      if (!(await storeSnapshot(docName, ydoc, { marker: unmarked }))) return yieldToNewerRoom(docName, ydoc);
      if (superseded(docName, ydoc)) return true;
      unmarkedWrites.delete(ydoc);
      forgetKeptState(docName);
      return true;
    } catch (err) {
      if (superseded(docName, ydoc)) return true;
      // eslint-disable-next-line no-console
      console.error(`[collab] failed to store the snapshot of ${steps.label} ${docName}, closing during a reset; keeping its state in memory:`, err);
      keepState(docName, ydoc);
      return false;
    }
  }
  let snapshotStored = true;
  try {
    // Not applied: a newer room owns the row. This room's file step, marker and kept state are not its business any more.
    if (!(await storeSnapshot(docName, ydoc, { marker: unmarked, pending }))) return yieldToNewerRoom(docName, ydoc);
    // Superseded while it ran: the hashes and the kept state belong to the newer room now.
    if (superseded(docName, ydoc)) return true;
    unmarkedWrites.delete(ydoc);
    forgetKeptState(docName);
  } catch (err) {
    if (superseded(docName, ydoc)) return true;
    snapshotStored = false;
    // eslint-disable-next-line no-console
    console.error(`[collab] failed to store the snapshot of ${label} ${docName}; ${lastChance ? 'writing its file anyway, the room is closing' : 'not writing its file, retrying'}:`, err);
    if (!lastChance) {
      // A state kept from an earlier close is what a reopen would resume: it must not fall behind this room's typing.
      if (unstoredStates.has(docName)) keepState(docName, ydoc, pending);
      return false;
    }
  }
  let written: boolean;
  let markErr: unknown;
  try {
    written = await steps.writeFile();
  } catch (err) {
    if (superseded(docName, ydoc)) return true;
    if (!(err instanceof storage.FileWrittenError)) {
      // The stored snapshot and its pending hash make the next open keep the room state over the older file.
      // eslint-disable-next-line no-console
      console.error(`[collab] failed to write ${label} ${docName} to its file — keeping the room state in ydoc_state and retrying:`, err);
      if (!snapshotStored) keepState(docName, ydoc, pending);
      return false;
    }
    written = true;
    markErr = err;
  }
  if (superseded(docName, ydoc)) return true;
  // The file now holds this save's content (or already did): what the room last knew of it.
  if (pending !== null) roomFileHashes.set(ydoc, pending);
  if (written) {
    gitSync.noteActivity(steps.space); // starts/resets the ~90s quiet-period auto-commit
    steps.onWritten?.();
  }
  if (markErr && !owesIndex(markErr, docName)) markErr = undefined;
  if (markErr) indexBehind.add(ydoc);
  else if (written) indexBehind.delete(ydoc);
  if (!snapshotStored) {
    if (pending === null) keepState(docName, ydoc);
    else await spoolState(docName, ydoc, pending, written);
    return false;
  }
  if (!markErr && indexBehind.has(ydoc)) {
    // The file already holds this content but its index update failed last time; a retry would otherwise never redo it.
    try {
      await steps.reindex();
      indexBehind.delete(ydoc);
    } catch (err) {
      if (owesIndex(err, docName)) markErr = err;
      else indexBehind.delete(ydoc);
    }
  }
  if (pending !== null) markErr ??= await markFileWritten(steps.space, docName, pending, roomEpochs.get(ydoc) ?? Number.MAX_SAFE_INTEGER).then(() => undefined, (err: unknown) => err);
  if (superseded(docName, ydoc)) return true;
  if (markErr) {
    // The file holds `pending` but the marker does not: the next snapshot step promotes it.
    if (pending !== null) unmarkedWrites.set(ydoc, pending);
    // The room is gone: the retry of kept states redoes the index, with nobody opening the page.
    if (lastChance && indexBehind.has(ydoc)) keepState(docName, ydoc, pending).durable = true;
    // eslint-disable-next-line no-console
    console.error(`[collab] wrote ${label} ${docName} but could not record it; retrying:`, markErr);
    return false;
  }
  return true;
}

/**
 * A doc room's text never holds a carriage return. CodeMirror normalizes
 * "\r\n" to "\n" in every editor, so a "\r" in the Y.Text puts each editor's
 * positions out of step with the document from that character on: remote
 * edits land in the wrong place, and the editor's own consistency repair
 * (web/src/editor/collab-sync.ts) then rewrites the span — with two clients at
 * once, that doubled the page (review of 54d4e76). Every path that puts text
 * into a doc room goes through this.
 */
export function normalizeEol(text: string): string {
  return text.includes('\r') ? text.replace(/\r\n?/g, '\n') : text;
}

/**
 * Removes every "\r" a room already holds (a snapshot stored before
 * normalizeEol existed) — one character at a time, as ordinary deletes, never
 * a whole-text replace: a client reconnecting with the old characters merges
 * these like any concurrent edit (deleting the same character twice is a no-op).
 * A lone "\r" becomes "\n", the way an editor reads it.
 */
export function stripCarriageReturns(ytext: Y.Text): void {
  const text = ytext.toString();
  if (!text.includes('\r')) return;
  ytext.doc!.transact(() => {
    for (let i = text.length - 1; i >= 0; i--) {
      if (text[i] !== '\r') continue;
      ytext.delete(i, 1);
      if (text[i + 1] !== '\n') ytext.insert(i, '\n');
    }
  });
}

/** sha256 of a body as written to a page's file — ydoc_state.file_body_sha256. */
export function fileBodyHash(fileBody: string): string {
  return createHash('sha256').update(fileBody, 'utf8').digest('hex');
}

/** The hash a document's marker and pending hash hold: its body as a file holds it, frontmatter excluded. */
export function docHash(body: string): string {
  return fileBodyHash(storage.docFileBody(normalizeEol(body)));
}

/**
 * A table's marker and pending hash: its canonical form, so page fields written
 * outside the room (order, icon, properties) do not change it. `undefined` for
 * a file that does not parse, which matches nothing.
 */
export function tableHash(text: string): string | undefined {
  const parsed = parseTableFile(text);
  return isTableParseError(parsed) ? undefined : tableDocHash(parsed);
}

/** tableHash of a file already parsed into `parsed`. */
export function tableDocHash(parsed: TableDoc): string {
  return fileBodyHash(serializeTableFile(parsed));
}

/**
 * Per room: the hash of a file it wrote (or adopted on open) whose marker could
 * not be stored. Its next snapshot step promotes it before storing a new pending hash.
 */
const unmarkedWrites = new WeakMap<Y.Doc, string>();

/** Rooms whose file was written but whose index update failed (storage.FileWrittenError): the next save redoes it. */
const indexBehind = new WeakSet<Y.Doc>();

/**
 * Whether an index update that failed after the file was written is worth another try. One that PostgreSQL refuses for what
 * is in it (a text over the 1 MB of a tsvector, say) would fail every time: it is logged once per save and not owed.
 */
function owesIndex(err: unknown, docName: string): boolean {
  const cause = err instanceof storage.FileWrittenError ? err.cause : err;
  if (isTransientDbError(cause)) return true;
  // eslint-disable-next-line no-console
  console.error(`[collab] PostgreSQL refuses the index update of ${docName}; the page is saved, and search keeps its older text:`, cause);
  return false;
}

/** Rooms in their final save (writeState); with `shuttingDown`, the saves that are never retried. */
const closingDocs = new WeakSet<Y.Doc>();
let shuttingDown = false;

/** The marker step: the file now holds `pending`, unless a later snapshot step already replaced it. */
async function markFileWritten(space: string, pageId: string, pending: string, epoch: number): Promise<void> {
  // Only the room that owns the row (or an older one's row, which it has taken over) promotes the hash.
  await spaceQuery(
    space,
    'UPDATE ydoc_state SET file_body_sha256 = pending_file_sha256, pending_file_sha256 = NULL WHERE page_id = $1 AND pending_file_sha256 = $2 AND room_epoch <= $3',
    [pageId, pending, epoch],
  );
}

/**
 * Should the page's FILE replace a resumed room's text? Only when the file
 * changed after this room last wrote it — an external edit, a git pull/merge or
 * reset applied while the room was closed. A file that hashes to the marker or
 * to the pending hash stored with the snapshot is the room's own write; if the
 * snapshot's text differs from it, the snapshot is the newer one (a save cut
 * after its snapshot step — persistDoc) and replacing it would throw away real
 * typing. Neither hash (a snapshot from before 06.10.2026): the file wins.
 */
export function docFileWins(fileBody: string, marker: string | null | undefined, pending?: string | null): boolean {
  // docHash: the hashes are of docFileBody(text written), and a file may lack the final newline.
  const hash = docHash(fileBody);
  return hash !== marker && hash !== pending;
}

/** How many backups one page keeps, and for how long (page_text_backups). */
const BACKUPS_PER_PAGE = 50;
const BACKUP_RETENTION = '30 days';

/**
 * Keeps `body` — a room's whole text, right before the server replaces all of
 * it — in page_text_backups. Never throws: a failed backup is logged, and the
 * caller's own operation goes on as it did before backups existed. Empty text
 * is not kept (nothing to lose).
 */
export async function backupRoomText(pageId: string, reason: string, body: string, room?: Y.Doc): Promise<void> {
  if (!body.trim()) return;
  try {
    const space = await spaceOfPage(pageId, room);
    await spaceQuery(space, 'INSERT INTO page_text_backups (page_id, reason, body) VALUES ($1, $2, $3)', [pageId, reason, body]);
    await spaceQuery(
      space,
      `DELETE FROM page_text_backups
        WHERE page_id = $1
          AND (created_at < now() - $2::interval
               OR id NOT IN (SELECT id FROM page_text_backups WHERE page_id = $1 ORDER BY created_at DESC, id DESC LIMIT $3))`,
      [pageId, BACKUP_RETENTION, BACKUPS_PER_PAGE],
    );
  } catch (err) {
    // eslint-disable-next-line no-console
    console.error(`[collab] failed to back up the text of page ${pageId} before "${reason}":`, err);
  }
}

/**
 * Loads a doc's persisted Yjs state (round: "THE DOUBLING" fix). Returns
 * undefined if this doc has never had a snapshot stored (pre-existing page
 * from before this migration, or a page that's never been opened live).
 */
export async function loadSnapshot(pageId: string): Promise<Uint8Array | undefined> {
  return (await loadSnapshotRow(pageId))?.snapshot;
}

/** loadSnapshot plus the snapshot's file marker and pending hash (see docFileWins). */
export async function loadSnapshotRow(
  pageId: string,
): Promise<{ snapshot: Uint8Array; fileBodySha256: string | null; pendingFileSha256: string | null } | undefined> {
  const row = await queryOne<{ snapshot: Buffer; file_body_sha256: string | null; pending_file_sha256: string | null }>(
    'SELECT snapshot, file_body_sha256, pending_file_sha256 FROM ydoc_state WHERE page_id = $1',
    [pageId],
  );
  return row ? { snapshot: new Uint8Array(row.snapshot), fileBodySha256: row.file_body_sha256, pendingFileSha256: row.pending_file_sha256 } : undefined;
}

/** A state stored before such updates were refused (updateDepth.ts): loaded as it is, the page might never open again. */
function loadableState(docName: string, state: Uint8Array): Uint8Array;
function loadableState(docName: string, state: Uint8Array | undefined): Uint8Array | undefined;
function loadableState(docName: string, state: Uint8Array | undefined): Uint8Array | undefined {
  if (!state || !nestsTooDeep(state)) return state;
  // eslint-disable-next-line no-console
  console.error(`[collab] the stored state of ${docName} nests too deep; loading it without those parts`);
  try {
    return withoutDeepTypes(state);
  } catch {
    return state; // not something to take apart; Yjs may still load it, and what waits in it is dropped
  }
}

/**
 * Persists a doc's full Yjs state. encodeStateAsUpdate() is already a
 * compact MERGED snapshot (not an ever-growing update log), so a plain
 * upsert here is enough — no GC/compaction machinery needed.
 */
export async function storeSnapshot(pageId: string, ydoc: Y.Doc, hashes?: SnapshotHashes): Promise<boolean> {
  // yEngineFor, not the plain ESM `Y` import directly — see its doc comment up top.
  // Encoding via the WRONG copy's encodeStateAsUpdate silently produces bytes
  // inconsistent with the doc's actual internal structure.
  const state = yEngineFor(ydoc).encodeStateAsUpdate(ydoc);
  const changes = changesOf(ydoc);
  const encoded = changes.now;
  // A doc that is no room (a scratch doc of a reset, a test) writes as the newest.
  const epoch = roomEpochs.get(ydoc) ?? (await nextRoomEpoch());
  const applied = await upsertSnapshotRow(await spaceOfPage(pageId, ydoc), pageId, state, hashes, epoch);
  if (applied) changes.stored = Math.max(changes.stored, encoded);
  return applied;
}

/**
 * The order of the rooms of a page (migration 075): a room takes its number from a database sequence when it opens, a later
 * room has a higher one. Every write of a room's state to ydoc_state applies only while the row's epoch is not higher than the
 * room's own, so the write of a room that a newer one has replaced lands nowhere, whenever it reaches the database. A room
 * seeded from a kept state, a state resumed from a room closed during a merge, or opened by the retry takes a new number like
 * any other: it descends from the older state, and its writes win over it.
 */
const roomEpochs = new WeakMap<Y.Doc, number>();

async function nextRoomEpoch(): Promise<number> {
  const rows = await query<{ epoch: string }>("SELECT nextval('ydoc_room_epoch_seq')::text AS epoch");
  return Number(rows[0].epoch);
}

/**
 * What a snapshot write sets beside the snapshot; an absent field keeps the
 * row's value. `marker`: hash of the file as it is on disk (adopted on open,
 * or written by an earlier save); `pending`: hash of the file about to be written.
 */
export interface SnapshotHashes {
  marker?: string;
  pending?: string | null;
}

/** The one upsert every snapshot write goes through — storeSnapshot (a live room's own state) and storeClientSnapshot (a client's, below). */
async function upsertSnapshotRow(space: string, pageId: string, snapshot: Uint8Array, hashes: SnapshotHashes = {}, epoch: number): Promise<boolean> {
  // A fenced pod (or a room of an earlier lease generation) never writes ydoc_state.
  if (cluster.isClusterMode() && !cluster.getHeldLease()) throw pageSaving();
  // `false`: a newer room owns the row and the write was not applied (the WHERE of the update).
  const rows = await spaceQuery(
    space,
    `INSERT INTO ydoc_state (page_id, snapshot, updated_at, file_body_sha256, pending_file_sha256, room_epoch) VALUES ($1, $2, now(), $3, $5, $7)
     ON CONFLICT (page_id) DO UPDATE SET snapshot = EXCLUDED.snapshot, updated_at = now(), room_epoch = EXCLUDED.room_epoch,
       file_body_sha256 = CASE WHEN $4 THEN EXCLUDED.file_body_sha256 ELSE ydoc_state.file_body_sha256 END,
       pending_file_sha256 = CASE WHEN $6 THEN EXCLUDED.pending_file_sha256 ELSE ydoc_state.pending_file_sha256 END
     WHERE ydoc_state.room_epoch <= EXCLUDED.room_epoch
     RETURNING page_id`,
    [pageId, Buffer.from(snapshot), hashes.marker ?? null, hashes.marker !== undefined, hashes.pending ?? null, hashes.pending !== undefined, epoch],
  );
  return rows.length > 0;
}

// ---------------------------------------------------------------------------
// OFFLINE CREATION (29.09.2026) — a page made in the browser without a network
// arrives at POST /api/pages with its final id and the state of its local
// Y.Doc (`ydocState`). Everything below turns that state into (a) the initial
// file content and (b) the room's snapshot.
//
// Why the snapshot has to be the CLIENT'S bytes and not something the server
// re-encodes: THE DOUBLING (see bindState). After the create the browser
// connects its EXISTING doc to the room. If the room resumes from a snapshot
// made of these very bytes, both sides hold the SAME CRDT operations and the
// sync is a no-op. If the server instead seeded a fresh doc from the file, it
// would insert the text under a new client id, and the browser's copy would
// merge in as an unrelated second document: body + body.
// ---------------------------------------------------------------------------

/** What `createPage` needs, plus the bytes to store as the room's snapshot. */
export interface DecodedClientState {
  /** kind 'doc': the Y.Text('content') — the markdown body, no frontmatter. */
  docBody?: string;
  /** kind 'board' with at least one element: the scene rendered as an .excalidraw.svg. Absent for a blank board (the blank starter file is right for it). */
  boardSvg?: string;
  /** The client's own update, byte for byte — apply-able to a fresh doc and identical in CRDT history to the client's. */
  snapshot: Uint8Array;
}

const BASE64_RE = /^[A-Za-z0-9+/]*={0,2}$/;

/**
 * Decodes a client's `ydocState` (base64 of `Y.encodeStateAsUpdate(doc)`).
 * Anything that is not a complete, well-formed Yjs update is a 400 — never a
 * 500: this is untrusted input straight off the wire, and lib0's decoders
 * throw plain RangeErrors/Errors on garbage.
 *
 * The doc is built and read through `yEngineFor` like every other doc in this
 * file (see its doc comment — static Y.* calls must go through the copy that
 * constructed the doc). Only instance methods read it afterwards, which are
 * safe for either copy.
 *
 * The shapes of a board are signed as `author`'s, whatever the client says: only then is the snapshot not its own bytes.
 */
export function decodeClientState(kind: PageKind, base64: string, author: string): DecodedClientState {
  // Buffer.from(_, 'base64') never fails — it silently skips characters it does not
  // understand — so garbage has to be rejected up front, before it decodes to
  // "something".
  if (!base64 || !BASE64_RE.test(base64) || base64.length % 4 === 1) throw badRequest('ydocState is not valid base64');
  const snapshot = new Uint8Array(Buffer.from(base64, 'base64'));

  if (nestsTooDeep(snapshot)) throw badRequest('ydocState is not a valid Yjs update');
  const ydoc = new Y.Doc();
  try {
    try {
      yEngineFor(ydoc).applyUpdate(ydoc, snapshot);
    } catch {
      throw badRequest('ydocState is not a valid Yjs update');
    }
    // An update that refers to operations it does not contain (truncated, or a diff
    // against a state we do not have) is applied "as far as possible" and the rest
    // parked as pending. `Y.encodeStateAsUpdate(doc)` from a whole doc never leaves any.
    if (ydoc.store.pendingStructs || ydoc.store.pendingDs) throw badRequest('ydocState is an incomplete Yjs update');

    if (kind === 'doc') return { docBody: ydoc.getText('content').toString(), snapshot };
    if (kind === 'board') {
      let scene: ExcalidrawScene;
      let signed: Uint8Array = snapshot;
      try {
        if (signWholeBoard(ydoc, author)) signed = yEngineFor(ydoc).encodeStateAsUpdate(ydoc);
        scene = boardSceneFromYDoc(ydoc);
      } catch {
        throw badRequest('ydocState does not hold a board');
      }
      // No elements at all (tombstones count — they are elements the room keeps): a board
      // that was created and never drawn on. The blank starter file is the right file.
      return { boardSvg: scene.elements.length > 0 ? renderSceneSvg(scene) : undefined, snapshot: signed };
    }
    return { snapshot };
  } finally {
    ydoc.destroy();
  }
}

/**
 * Stores the client's own bytes as page `pageId`'s room snapshot (the same
 * `ydoc_state` row storeSnapshot writes), so the room's first bindState
 * RESUMES from the client's CRDT history instead of seeding a new one.
 *
 * The page must already be indexed — `ydoc_state.page_id` references
 * `pages_index`. That fixes the order for POST /api/pages: create the file
 * FIRST, store the snapshot second. If this then fails (the caller logs and
 * carries on), the page and its content are still correct — the room simply
 * seeds from the file, as any never-opened page's does. The one thing lost is
 * the CRDT continuity: a client reconnecting with its old local doc would
 * merge as a second copy (the doubling) — a rare, recoverable degradation, and
 * strictly better than failing a create the file already satisfied.
 */
export async function storeClientSnapshot(space: string, pageId: string, snapshot: Uint8Array, docBody?: string): Promise<void> {
  // createPage writes a blank docBody as the starter file instead: no marker, the first open adopts the starter.
  await upsertSnapshotRow(space, pageId, snapshot, docBody?.trim() ? { marker: docHash(docBody), pending: null } : undefined, await nextRoomEpoch());
}

// ===========================================================================
// Round 26 (DATA TABLES) — structured Y.Doc for `<slug>.table.md` pages.
// See docs/spec-tables.md §6 (normative) for everything below.
//
// A `doc`-kind page's whole CRDT is one `Y.Text('content')`. A `table`-kind
// page can't be: a table is a keyed, ordered, typed structure, and collapsing
// it into one text blob would make every concurrent scenario in spec §6.1
// resolve as "last full-file write wins". So a table room gets SIX root types
// instead of one, exactly as the spec's diagram lays them out:
//
//   meta:    Y.Map                  { id, version, rowIds, seeded }
//   head:    Y.Text                 prose above the table (incl. the H1)
//   tail:    Y.Text                 prose below the table
//   columns: Y.Array<Y.Map>         { id, name, type, …, options: Y.Array<Y.Map> }
//   rows:    Y.Array<Y.Map>         { id, <colId>: scalar | Y.Text (longtext) }
//   views:   Y.Array<Y.Map>         { id, name, columns, sort, filter, … }
//
// WHY Y.Array<Y.Map> rather than a Y.Map keyed by id, for all three
// collections — the brief left this open, the spec's own diagram picks
// arrays, and there is a real reason to agree with it:
//   * Row ORDER is data (spec §2.2 rule 5: file order == default view order;
//     §6.1: "The order of rows is a Y.Array, not a sort field"). A
//     Y.Map<id, row> would have to carry order in a side channel — a separate
//     `order` array or a fractional index per row — and every concurrent
//     insert would then be a concurrent write to THAT, which is strictly
//     worse than letting Yjs's own sequence CRDT resolve it. Column order and
//     view (tab) order have the same property.
//   * Reconciliation-by-key does not actually need a keyed container: the key
//     lives INSIDE each element (`id`), so an O(n) index built at the top of
//     the reconcile pass gives the same by-key matching, while leaving order
//     to be applied separately as a permutation (see reorderByKey).
// The rule that matters is therefore not "which container" but "never address
// an element by position" — every function below looks elements up through an
// id index, and the ONE place that touches positions (reorderByKey) computes
// a minimal permutation instead of rewriting the array.
//
// WHY head/tail are Y.Text and cells are mostly plain values: prose and
// `longtext` cells are where two people genuinely type into the same string
// at the same time, and spec §6.1 requires character-level merging there. A
// scalar cell (number, date, select label, checkbox) has no meaningful
// character-level merge — the spec's own outcome for it is "last writer by
// CRDT order wins", which is exactly what a plain Y.Map value already does.
// View config (`columns`/`sort`/`filter`) is stored as plain JSON inside its
// view's Y.Map for the same reason: spec §6.1's outcome for two people
// editing one view is "last one wins", which is what that gets us.
// ===========================================================================

/** Transaction origin for edits this server makes on a table's behalf (REST/MCP writes). */
export const TABLE_EDIT_ORIGIN = 'folio:table:edit';
/**
 * Transaction origin for the server's own seed/reconcile passes. Clients
 * scope their Y.UndoManager to their OWN origin (spec §6 rule 7), so tagging
 * these separately keeps "the file changed while you were away" out of every
 * collaborator's undo stack.
 */
export const TABLE_SEED_ORIGIN = 'folio:table:seed';

/** Marker inside `meta` recording that this Y.Doc was really populated from a file/snapshot. */
const TABLE_SEEDED_KEY = 'seeded';

type TableOption = NonNullable<TableColumn['options']>[number];
type YMapAny = Y.Map<unknown>;

/**
 * The one mutation shape the whole round speaks, mirroring
 * `web/src/tables/types.ts`'s `TablePatch` field-for-field (TABLES-UI owns
 * that declaration; it is the client's, and a web module cannot be imported
 * from the server). Structurally identical on purpose, so a patch built by
 * the grid and a patch built by a REST handler are the same value.
 *
 * DUPLICATION, FLAGGED: two copies of this union exist. The right long-term
 * home is `shared/tables/` (TABLES-CORE's zone, off-limits this round) —
 * moving it there is a mechanical follow-up that would delete both copies.
 */
export type TablePatch =
  | { kind: 'rows:create'; at: number; rows: TableRow[] }
  | { kind: 'rows:update'; rows: { id: string; values: Record<string, TableCellValue> }[] }
  | { kind: 'rows:delete'; ids: string[] }
  | { kind: 'rows:move'; id: string; target: RowMoveTarget }
  | { kind: 'columns:create'; at: number; column: TableColumn }
  | { kind: 'columns:update'; id: string; patch: Partial<TableColumn> }
  | { kind: 'columns:delete'; id: string }
  | { kind: 'views:create'; view: TableView }
  | { kind: 'views:update'; id: string; patch: Partial<TableView> }
  | { kind: 'views:delete'; id: string };

/**
 * The REST/MCP write path's patch shape, mirroring `TableDocPatch` in
 * server/tables/service.ts (SERVER-TABLES owns that declaration; importing it
 * here would make collab.ts <-> service.ts a require cycle, since service.ts
 * imports this module). Structurally identical on purpose.
 *
 * Two patch vocabularies genuinely exist and both are legitimate: the grid
 * speaks in positional, single-row operations (it has a cursor and a
 * selection), while REST speaks in id sets (it has a request body). Rather
 * than force one caller to translate into the other's idiom — which is where
 * "the grid deleted the wrong rows" bugs come from — editTableDoc accepts
 * both and applies each natively over the same Y.Doc.
 *
 * DUPLICATION, FLAGGED: as with TablePatch above, the right long-term home
 * for both unions is `shared/tables/` (TABLES-CORE's zone, off-limits this
 * round).
 */
export type TableDocPatch =
  | { type: 'insertRows'; rows: TableRow[] }
  | { type: 'replaceRows'; rows: TableRow[] }
  | { type: 'updateRows'; rowIds: string[]; values: Record<string, TableCellValue> }
  | { type: 'moveRow'; rowId: string; target: RowMoveTarget; values?: Record<string, TableCellValue> }
  | { type: 'deleteRows'; rowIds: string[] }
  | { type: 'addColumn'; column: TableColumn }
  | { type: 'updateColumn'; columnId: string; column: Partial<Omit<TableColumn, 'id'>>; rowValues?: Record<string, TableCellValue> }
  | { type: 'deleteColumn'; columnId: string }
  | { type: 'addView'; view: TableView }
  | { type: 'updateView'; viewId: string; view: Partial<Omit<TableView, 'id'>> }
  | { type: 'deleteView'; viewId: string }
  // `head`/`tail` optional: absent = "leave the prose alone" (YAML import),
  // present = replace it (restore-to-sha). Kept in sync by hand with
  // server/tables/service.ts's canonical copy — see this type's doc comment.
  | { type: 'replaceAll'; columns: TableColumn[]; views: TableView[]; rows: TableRow[]; head?: string; tail?: string };

/** Either patch vocabulary — see TableDocPatch's comment for why there are two. */
export type TableEditPatch = TablePatch | TableDocPatch;

/** Narrows a page index entry to a table page, so the branches below read as branches, not casts. */
type TableEntry = storage.PageIndexEntry & { kind: 'table' };
function isTableEntry(entry: storage.PageIndexEntry | undefined): entry is TableEntry {
  return entry !== undefined && entry.kind === 'table';
}

// ---------------------------------------------------------------------------
// Y-type guards that survive the ESM/CJS split
//
// `v instanceof Y.Text` answers "was this built by the ESM copy of Yjs" — for
// a production doc (always WSSharedDoc, i.e. CJS) that is FALSE for every
// nested type it holds. Same dual-instance hazard yEngineFor exists for, one
// level down. Checking BOTH copies is the whole fix.
// ---------------------------------------------------------------------------

function isYText(v: unknown): v is Y.Text {
  return v instanceof Y.Text || v instanceof YCjs.Text;
}
function isYMap(v: unknown): v is YMapAny {
  return v instanceof Y.Map || v instanceof YCjs.Map;
}
function isYArray(v: unknown): v is Y.Array<unknown> {
  return v instanceof Y.Array || v instanceof YCjs.Array;
}

export interface TableRoots {
  meta: YMapAny;
  head: Y.Text;
  tail: Y.Text;
  columns: Y.Array<YMapAny>;
  rows: Y.Array<YMapAny>;
  views: Y.Array<YMapAny>;
}

/** The six root types of a table room. Instance methods only — safe for either Yjs copy. */
export function tableRoots(ydoc: Y.Doc): TableRoots {
  return {
    meta: ydoc.getMap<unknown>('meta'),
    head: ydoc.getText('head'),
    tail: ydoc.getText('tail'),
    columns: ydoc.getArray<YMapAny>('columns'),
    rows: ydoc.getArray<YMapAny>('rows'),
    views: ydoc.getArray<YMapAny>('views'),
  };
}

/** True once seedTableYDoc/reconcileTableYDoc has actually run against this doc. */
export function isTableYDocSeeded(ydoc: Y.Doc): boolean {
  return tableRoots(ydoc).meta.get(TABLE_SEEDED_KEY) === true;
}

/** True when nothing has ever been written into this doc's table roots. */
function tableYDocIsBlank(roots: TableRoots): boolean {
  return (
    roots.meta.size === 0 &&
    roots.head.length === 0 &&
    roots.tail.length === 0 &&
    roots.columns.length === 0 &&
    roots.rows.length === 0 &&
    roots.views.length === 0
  );
}

// ---------------------------------------------------------------------------
// Builders (plain value -> Y types). EVERY constructor goes through the `E`
// engine handed in by yEngineFor — see yEngineFor's doc comment. A Y.Map built
// by the wrong copy and inserted into a doc built by the other one is the
// silent-corruption case that comment describes, one level down.
// ---------------------------------------------------------------------------

function newText(E: typeof Y, value: string): Y.Text {
  const t = new E.Text();
  if (value) t.insert(0, value);
  return t;
}

function buildOptionMap(E: typeof Y, opt: TableOption): YMapAny {
  const m = new E.Map<unknown>();
  m.set('value', opt.value);
  m.set('color', opt.color);
  if (opt.description !== undefined) m.set('description', opt.description);
  return m;
}

function buildColumnMap(E: typeof Y, col: TableColumn): YMapAny {
  const m = new E.Map<unknown>();
  m.set('id', col.id);
  applyColumnFields(E, m, col);
  return m;
}

/** Optional column fields, written only when present so `toJSON()` doesn't grow `undefined`s. */
const COLUMN_SCALAR_FIELDS = ['name', 'type', 'description', 'width', 'align', 'multiple', 'allowCreate', 'precision', 'time', 'default'] as const;

function applyColumnFields(E: typeof Y, m: YMapAny, patch: Partial<TableColumn>): void {
  for (const key of COLUMN_SCALAR_FIELDS) {
    if (!(key in patch)) continue;
    const value = patch[key];
    if (value === undefined) m.delete(key);
    else if (m.get(key) !== value) m.set(key, value);
  }
  if ('options' in patch) {
    if (patch.options === undefined) m.delete('options');
    else {
      const arr = new E.Array<YMapAny>();
      arr.push(patch.options.map((o) => buildOptionMap(E, o)));
      m.set('options', arr);
    }
  }
}

function cellToY(E: typeof Y, col: TableColumn, value: TableCellValue): unknown {
  if (col.type === 'longtext') return newText(E, value == null ? '' : String(value));
  return value ?? null;
}

function buildRowMap(E: typeof Y, columns: readonly TableColumn[], row: TableRow): YMapAny {
  const m = new E.Map<unknown>();
  m.set('id', row.id);
  for (const col of columns) m.set(col.id, cellToY(E, col, row.values[col.id] ?? null));
  return m;
}

const VIEW_FIELDS = ['name', 'icon', 'columns', 'sort', 'filter', 'frozen', 'rowHeight', 'layout', 'groupBy'] as const;

function buildViewMap(E: typeof Y, view: TableView): YMapAny {
  const m = new E.Map<unknown>();
  m.set('id', view.id);
  applyViewFields(m, view);
  return m;
}

function applyViewFields(m: YMapAny, patch: Partial<TableView>): void {
  for (const key of VIEW_FIELDS) {
    if (!(key in patch)) continue;
    const value = patch[key];
    if (value === undefined) m.delete(key);
    // Plain JSON for the nested config objects — spec §6.1's outcome for two
    // people editing one view is "last one wins", which is what this gives.
    else if (!deepEquals(m.get(key), value)) m.set(key, structuredClone(value));
  }
}

// ---------------------------------------------------------------------------
// Readers (Y types -> plain values)
// ---------------------------------------------------------------------------

function plainOf(v: unknown): unknown {
  if (isYText(v)) return v.toString();
  if (isYMap(v) || isYArray(v)) return (v as { toJSON: () => unknown }).toJSON();
  return v;
}

function columnFromY(m: YMapAny): TableColumn {
  const raw: Record<string, unknown> = {};
  for (const [k, v] of m.entries()) raw[k] = plainOf(v);
  const parsed = tableColumnSchema.safeParse(raw);
  if (!parsed.success) {
    throw new Error(`table Y.Doc holds an invalid column ${JSON.stringify(raw.id)}: ${parsed.error.issues.map((i) => `${i.path.join('.')}: ${i.message}`).join('; ')}`);
  }
  return parsed.data;
}

function viewFromY(m: YMapAny): TableView {
  const raw: Record<string, unknown> = {};
  for (const [k, v] of m.entries()) raw[k] = plainOf(v);
  const parsed = tableViewSchema.safeParse(raw);
  if (!parsed.success) {
    throw new Error(`table Y.Doc holds an invalid view ${JSON.stringify(raw.id)}: ${parsed.error.issues.map((i) => `${i.path.join('.')}: ${i.message}`).join('; ')}`);
  }
  return parsed.data;
}

function cellFromY(col: TableColumn, raw: unknown): TableCellValue {
  if (isYText(raw)) {
    const s = raw.toString();
    return s === '' ? null : s;
  }
  if (raw === undefined) return null;
  return raw as TableCellValue;
}

// ---------------------------------------------------------------------------
// Malformed content
//
// Whoever may edit can put anything Yjs can carry into the room, and one piece the readers cannot take used to stop
// every later save. So the room never keeps it: what a socket writes is checked at once (guardTableWrites), and a
// stored state when it is loaded. A field goes back to what it was; what cannot be repaired is taken out.
// ---------------------------------------------------------------------------

const TABLE_REPAIR_ORIGIN = 'folio:table:repair';

/** What a map held under a key before the change that is being checked. */
type OldValue = (key: string) => unknown;
const nothingOld: OldValue = () => undefined;

/** `undefined` for what JSON cannot hold, and so neither the file nor the API. */
function jsonFromY(value: unknown): unknown {
  try {
    const plain = plainOf(value);
    return isPlainJson(plain) ? plain : undefined;
  } catch {
    return undefined; // Yjs types nested too deep to be read
  }
}

/** Makes the fields of a column or a view valid. False when that is not possible. */
function repairFields(
  m: YMapAny,
  schema: typeof tableColumnSchema | typeof tableViewSchema,
  old: OldValue,
  fallback: (key: string) => unknown,
): boolean {
  // Who a column or a view is never changes: under the id of another one the two would be mixed up.
  if (typeof old('id') === 'string' && old('id') !== m.get('id')) m.set('id', old('id'));
  const shape = schema.shape as Record<string, { safeParse: (value: unknown) => { success: boolean } }>;
  const valid = (key: string, value: unknown) => shape[key].safeParse(value).success;
  for (const key of Object.keys(shape)) {
    const value = jsonFromY(m.get(key));
    if (valid(key, value) && (value !== undefined || !m.has(key))) continue;
    const next = [jsonFromY(old(key)), fallback(key)].find((candidate) => candidate !== undefined && valid(key, candidate));
    if (next !== undefined) m.set(key, next);
    else if (valid(key, undefined)) m.delete(key);
    else return false;
  }
  return true;
}

function repairColumn(E: typeof Y, m: YMapAny, old: OldValue): boolean {
  const options = m.has('options') ? jsonFromY(m.get('options')) : undefined;
  if (m.has('options') && !(isYArray(m.get('options')) && tableColumnSchema.shape.options.safeParse(options).success)) {
    const kept = (Array.isArray(options) ? options : []).flatMap((option) => {
      const parsed = tableColumnSchema.shape.options.safeParse([option]);
      return parsed.success ? parsed.data! : [];
    });
    applyColumnFields(E, m, { options: kept });
  }
  return repairFields(m, tableColumnSchema, old, (key) => (key === 'name' ? m.get('id') : key === 'type' ? 'text' : undefined));
}

const repairView = (m: YMapAny, old: OldValue): boolean =>
  repairFields(m, tableViewSchema, old, (key) => (key === 'name' ? m.get('id') || 'view' : undefined));

function isCell(value: unknown): boolean {
  if (value === null || value === undefined || isYText(value)) return true;
  if (Array.isArray(value)) return value.every((item) => typeof item === 'string');
  return typeof value === 'string' || typeof value === 'number' || typeof value === 'boolean';
}

const isRowId = (id: unknown): id is string => typeof id === 'string' && id.trim() !== '';

function repairRow(m: YMapAny, keys: Iterable<string>, old: OldValue): boolean {
  const id = old('id');
  if (isRowId(id) && id !== m.get('id')) m.set('id', id);
  if (!isRowId(m.get('id'))) return false;
  for (const key of [...keys]) {
    if (key === 'id' || isCell(m.get(key))) continue;
    const before = old(key);
    // A text that was replaced is gone from the CRDT; only a plain value can be put back.
    if (before !== undefined && !isYText(before) && isCell(before)) m.set(key, before);
    else m.delete(key);
  }
  return true;
}

function repairList(list: Y.Array<YMapAny>, repair: (m: YMapAny) => boolean): void {
  const items: unknown[] = list.toArray();
  for (let i = items.length - 1; i >= 0; i--) {
    const item = items[i];
    if (!isYMap(item) || !repair(item)) list.delete(i, 1);
  }
}

/**
 * One column per id: the file has the values of a row by column id, and those of a second column would replace the first
 * one's when it is read. Of two, one that is not in `added` stays, else the first.
 */
function dropTwinColumns(columns: Y.Array<YMapAny>, added: ReadonlySet<unknown>): void {
  const items = columns.toArray();
  const kept = new Map<string, YMapAny>();
  for (const m of items) {
    const other = kept.get(idOf(m));
    if (!other || (added.has(other) && !added.has(m))) kept.set(idOf(m), m);
  }
  if (kept.size === items.length) return;
  for (let i = items.length - 1; i >= 0; i--) if (kept.get(idOf(items[i])) !== items[i]) columns.delete(i, 1);
}

/** The whole room, for a state that no socket guard has seen. */
function repairTable(ydoc: Y.Doc): void {
  const E = yEngineFor(ydoc);
  const r = tableRoots(ydoc);
  ydoc.transact(() => {
    repairList(r.columns, (m) => repairColumn(E, m, nothingOld));
    dropTwinColumns(r.columns, new Set());
    repairList(r.views, (m) => repairView(m, nothingOld));
    repairList(r.rows, (m) => repairRow(m, m.keys(), nothingOld));
  }, TABLE_REPAIR_ORIGIN);
}

/** Repairs whatever the socket `conn` writes into an open table, right after each write. `meta` is the server's alone. */
function guardTableWrites(ydoc: Y.Doc, conn: unknown): void {
  const E = yEngineFor(ydoc);
  const { meta, columns, views, rows } = tableRoots(ydoc);
  type Event = Y.YEvent<Y.AbstractType<unknown>>;
  const oldOf = (event: Event | undefined): OldValue => (key) => event?.changes.keys.get(key)?.oldValue;
  const byTarget = (events: Event[]) => new Map<unknown, Event>(events.map((event) => [event.target, event]));

  const onMeta = (event: Y.YMapEvent<unknown>, transaction: Y.Transaction) => {
    if (transaction.origin !== conn) return;
    const changed = [...event.changes.keys].filter(([key, { oldValue }]) => meta.get(key) !== oldValue || (oldValue === undefined && meta.has(key)));
    if (changed.length === 0) return;
    ydoc.transact(() => changed.forEach(([key, { oldValue }]) => (oldValue === undefined ? meta.delete(key) : meta.set(key, oldValue))), TABLE_REPAIR_ORIGIN);
  };
  const onColumns = (events: Event[], transaction: Y.Transaction) => {
    if (transaction.origin !== conn) return;
    const changed = byTarget(events);
    const added = new Set((changed.get(columns)?.changes.delta ?? []).flatMap(({ insert }) => (Array.isArray(insert) ? (insert as unknown[]) : [])));
    ydoc.transact(() => {
      repairList(columns, (m) => repairColumn(E, m, oldOf(changed.get(m))));
      dropTwinColumns(columns, added);
    }, TABLE_REPAIR_ORIGIN);
  };
  const onViews = (events: Event[], transaction: Y.Transaction) => {
    if (transaction.origin !== conn) return;
    const changed = byTarget(events);
    ydoc.transact(() => repairList(views, (m) => repairView(m, oldOf(changed.get(m)))), TABLE_REPAIR_ORIGIN);
  };
  // Only the rows that changed: a table may have 20,000 of them, and this runs on every keystroke.
  const onRows = (events: Event[], transaction: Y.Transaction) => {
    if (transaction.origin !== conn) return;
    const written: [unknown, Iterable<string> | undefined, OldValue][] = [];
    for (const event of events) {
      const target: unknown = event.target;
      if (target === rows) {
        for (const { insert } of event.changes.delta) for (const item of Array.isArray(insert) ? insert : []) written.push([item, undefined, nothingOld]);
      } else if (isYMap(target) && target.parent === (rows as unknown)) written.push([target, event.changes.keys.keys(), oldOf(event)]);
    }
    ydoc.transact(() => {
      const junk = new Set<unknown>();
      for (const [item, keys, old] of written) if (!isYMap(item) || !repairRow(item, keys ?? item.keys(), old)) junk.add(item);
      if (junk.size > 0) repairList(rows, (m) => !junk.has(m));
    }, TABLE_REPAIR_ORIGIN);
  };
  const deep = [[columns, onColumns], [views, onViews], [rows, onRows]] as unknown as [Y.AbstractType<unknown>, Parameters<Y.AbstractType<unknown>['observeDeep']>[0]][];
  meta.observe(onMeta);
  for (const [list, check] of deep) list.observeDeep(check);
  (conn as MinimalEmitter).on('close', () => {
    meta.unobserve(onMeta);
    for (const [list, check] of deep) list.unobserveDeep(check);
  });
}

/**
 * One row, projected through the CURRENT column set. Keys in the Y.Map that
 * no column claims are simply not read — that is the whole mechanism behind
 * spec §6.1's "one person deletes a column, another writes into its cell": the orphaned
 * value stays in the CRDT (so undoing the column deletion brings it back) and
 * is dropped at serialization, never written to the file.
 */
function rowFromY(m: YMapAny, columns: readonly TableColumn[]): TableRow {
  const values: Record<string, TableCellValue> = {};
  for (const col of columns) values[col.id] = cellFromY(col, m.get(col.id));
  return { id: String(m.get('id') ?? ''), values };
}

/**
 * The live Y.Doc as a `TableDoc` — the exact value that gets handed to
 * serializeTableFile, returned from getLiveTable, and sent to REST callers.
 * Throws if the doc holds a structurally invalid column/view: writing a
 * half-understood schema to the file is precisely the silent-data-destruction
 * mode shared/tables/codec.ts refuses on the way in, so this refuses it on
 * the way out too. Callers catch (see persistTableDoc's seatbelt).
 */
export function tableDocFromYDoc(ydoc: Y.Doc): TableDoc {
  const r = tableRoots(ydoc);
  const columns = r.columns.toArray().map(columnFromY);
  const columnIds = new Set(columns.map((c) => c.id));
  const rowIds = r.meta.get('rowIds');
  return {
    meta: {
      id: String(r.meta.get('id') ?? ''),
      version: 1,
      rowIds: rowIds === 'none' ? 'none' : 'column',
    },
    head: r.head.toString(),
    tail: r.tail.toString(),
    columns,
    views: r.views.toArray().map((m) => pruneDanglingColumnRefs(viewFromY(m), columnIds)),
    // `$rank` order, shared with the browser (shared/tables/rank.ts): the file's line order follows it.
    rows: orderedRowMaps(r.rows).map((m) => rowFromY(m, columns)),
  };
}

/**
 * Drops a view's references to columns that no longer exist. The same rule
 * rowFromY applies to cell values, one level up: when one user deletes a
 * column while another has it hidden/sorted/filtered in their view, the
 * reference stays in the CRDT (so undoing the deletion restores the view
 * exactly) but is never SERIALIZED — a `sort:` or `filter:` entry naming a
 * column the schema doesn't have would make the file's own frontmatter
 * self-inconsistent, and every reader of it would have to guess.
 */
function pruneDanglingColumnRefs(view: TableView, columnIds: ReadonlySet<string>): TableView {
  const hidden = view.columns.hidden.filter((id) => columnIds.has(id));
  const order = view.columns.order.filter((id) => columnIds.has(id));
  const width = Object.fromEntries(Object.entries(view.columns.width).filter(([id]) => columnIds.has(id)));
  const sort = view.sort.filter((s) => columnIds.has(s.column));
  const rules = view.filter.rules.filter((rule) => columnIds.has(rule.column));
  const groupByDangles = view.groupBy !== undefined && !columnIds.has(view.groupBy);
  const unchanged =
    hidden.length === view.columns.hidden.length &&
    order.length === view.columns.order.length &&
    Object.keys(width).length === Object.keys(view.columns.width).length &&
    sort.length === view.sort.length &&
    rules.length === view.filter.rules.length &&
    !groupByDangles;
  if (unchanged) return view;
  const pruned: TableView = { ...view, columns: { hidden, order, width }, sort, filter: { ...view.filter, rules } };
  if (groupByDangles) delete pruned.groupBy;
  return pruned;
}

// ---------------------------------------------------------------------------
// Small value helpers
// ---------------------------------------------------------------------------

function deepEquals(a: unknown, b: unknown): boolean {
  if (a === b) return true;
  if (Array.isArray(a) && Array.isArray(b)) return a.length === b.length && a.every((x, i) => deepEquals(x, b[i]));
  if (a && b && typeof a === 'object' && typeof b === 'object') {
    const ka = Object.keys(a as object);
    const kb = Object.keys(b as object);
    if (ka.length !== kb.length) return false;
    return ka.every((k) => deepEquals((a as Record<string, unknown>)[k], (b as Record<string, unknown>)[k]));
  }
  return false;
}

/**
 * Rewrites `t` to `next` touching only the part that actually differs
 * (common prefix/suffix trimmed off). Matters for two reasons: an unchanged
 * head/tail produces ZERO CRDT ops (no spurious remote update, no phantom
 * undo entry), and a one-word change to a paragraph doesn't blow away every
 * collaborator's cursor inside it the way a whole-text replace would.
 */
export function setYText(t: Y.Text, next: string): void {
  replaceInYText(t, 0, t.toString(), next, SET_YTEXT_DIFF_CAP);
}

/** setYText for one stretch of `t`: `cur`, which starts at `at`, becomes `next`. `diffCap`: as in diffOps. */
function replaceInYText(t: Y.Text, at: number, cur: string, next: string, diffCap: number): void {
  if (cur === next) return;
  const max = Math.min(cur.length, next.length);
  let prefix = 0;
  while (prefix < max && cur[prefix] === next[prefix]) prefix++;
  let suffix = 0;
  while (suffix < max - prefix && cur[cur.length - 1 - suffix] === next[next.length - 1 - suffix]) suffix++;
  // Never split a surrogate pair at either edge of the changed span.
  if (prefix > 0 && isHighSurrogate(cur.charCodeAt(prefix - 1))) prefix--;
  if (suffix > 0 && isLowSurrogate(cur.charCodeAt(cur.length - suffix))) suffix--;
  const oldMid = cur.slice(prefix, cur.length - suffix);
  const newMid = next.slice(prefix, next.length - suffix);
  const ops = oldMid && newMid ? diffOps(oldMid, newMid, diffCap) : null;
  const start = at + prefix;
  if (!ops) {
    if (oldMid) t.delete(start, oldMid.length);
    if (newMid) t.insert(start, newMid);
    return;
  }
  // End to start, so earlier offsets stay valid while the text changes.
  for (let i = ops.length - 1; i >= 0; i--) {
    const op = ops[i];
    if (op.del > 0) t.delete(start + op.pos, op.del);
    if (op.ins) t.insert(start + op.pos, op.ins);
  }
}

/** Most code points a character-level diff may insert plus delete before setYText gives up and replaces the whole span. */
const SET_YTEXT_DIFF_CAP = 1024;

function isHighSurrogate(c: number): boolean {
  return c >= 0xd800 && c <= 0xdbff;
}
function isLowSurrogate(c: number): boolean {
  return c >= 0xdc00 && c <= 0xdfff;
}

interface DiffOp {
  /** UTF-16 offset in the old string. */
  pos: number;
  /** UTF-16 length deleted at pos. */
  del: number;
  /** Text inserted at pos. */
  ins: string;
}

/**
 * Character-level (code-point) Myers diff of `a` into `b`, as ordered, non-overlapping ops over `a`'s
 * UTF-16 offsets. Returns null when more than `cap` code points would have to be inserted plus deleted.
 */
function diffOps(a: string, b: string, cap: number): DiffOp[] | null {
  const A = Array.from(a);
  const B = Array.from(b);
  const N = A.length;
  const M = B.length;
  const off = cap + 1;
  const v = new Int32Array(2 * cap + 3);
  const trace: Int32Array[] = [];
  let found = -1;
  for (let d = 0; d <= cap && found < 0; d++) {
    trace.push(v.slice());
    for (let k = -d; k <= d; k += 2) {
      let x = k === -d || (k !== d && v[k - 1 + off] < v[k + 1 + off]) ? v[k + 1 + off] : v[k - 1 + off] + 1;
      let y = x - k;
      while (x < N && y < M && A[x] === B[y]) { x++; y++; }
      v[k + off] = x;
      if (x >= N && y >= M) { found = d; break; }
    }
  }
  if (found < 0) return null;
  const deleted = new Uint8Array(N);
  const insertsAt = new Map<number, string[]>();
  let x = N;
  let y = M;
  for (let d = found; d >= 1; d--) {
    const vv = trace[d];
    const k = x - y;
    const prevK = k === -d || (k !== d && vv[k - 1 + off] < vv[k + 1 + off]) ? k + 1 : k - 1;
    const prevX = vv[prevK + off];
    const prevY = prevX - prevK;
    while (x > prevX && y > prevY) { x--; y--; }
    if (x === prevX) {
      const list = insertsAt.get(prevX);
      if (list) list.unshift(B[prevY]);
      else insertsAt.set(prevX, [B[prevY]]);
    } else {
      deleted[prevX] = 1;
    }
    x = prevX;
    y = prevY;
  }
  const ops: DiffOp[] = [];
  let u16 = 0;
  let i = 0;
  while (i <= N) {
    const ins = (insertsAt.get(i) ?? []).join('');
    let del = 0;
    let j = i;
    while (j < N && deleted[j]) { del += A[j].length; j++; }
    if (del > 0 || ins) ops.push({ pos: u16, del, ins });
    if (j === i) {
      if (i < N) u16 += A[i].length;
      i++;
    } else {
      u16 += del;
      i = j;
    }
  }
  return ops;
}

/** Deep copy of a Y.Map into a fresh, unintegrated one built by `E` — a Y type can only be integrated once. */
function cloneYMap(E: typeof Y, m: YMapAny): YMapAny {
  const out = new E.Map<unknown>();
  for (const [k, v] of m.entries()) out.set(k, cloneYValue(E, v));
  return out;
}

function cloneYValue(E: typeof Y, v: unknown): unknown {
  if (isYText(v)) return newText(E, v.toString());
  if (isYMap(v)) return cloneYMap(E, v);
  if (isYArray(v)) {
    const arr = new E.Array<unknown>();
    arr.push(v.toArray().map((x) => cloneYValue(E, x)));
    return arr;
  }
  return v;
}

// ---------------------------------------------------------------------------
// Reconciliation "file vs snapshot", BY KEY (spec §6 rule 4, normative)
//
// bindState can find two disagreeing versions of the same table: the Yjs
// snapshot in `ydoc_state` (what the last live session left behind) and the
// file on disk (which a `git pull`, an external editor, or another process
// may have rewritten while nothing was live). THE FILE WINS — but *how* it
// wins is the entire risk of this round:
//
//   * Matching is by `id` — rows by row id, columns by column id, views by
//     view id — NEVER by array position. Matching by position means a single
//     row inserted at the top of the file re-attributes every subsequent
//     row's content to the wrong row, which reads to every connected client
//     as "everyone's data shifted by one".
//   * Only genuinely-differing values are written. An unchanged row emits
//     ZERO Yjs operations, so a collaborator watching it sees nothing — this
//     is why reconcileRowMap compares before it sets.
//   * ORDER is applied afterwards as a minimal PERMUTATION (reorderByKey),
//     never as "clear the array and reinsert in file order". The naive
//     version destroys the CRDT identity of every row, including rows nobody
//     moved, discarding any concurrent edit that was mid-flight on them.
// ---------------------------------------------------------------------------

/**
 * Ids that should keep their current slot: a longest increasing subsequence
 * of `current` ordered by each id's position in `target`. Everything else is
 * the minimal set that has to move. O(n log n) — a naive LCS is O(n·m), which
 * at the spec's 20 000-row hard limit is 4·10^8 cell updates inside a
 * blocking transaction.
 */
function stableKeepSet(current: readonly string[], target: readonly string[]): Set<string> {
  const targetPos = new Map<string, number>();
  target.forEach((id, i) => targetPos.set(id, i));

  const positions: number[] = [];
  const ids: string[] = [];
  for (const id of current) {
    const p = targetPos.get(id);
    if (p === undefined) continue; // not in target: it gets deleted, never "kept"
    positions.push(p);
    ids.push(id);
  }

  const tails: number[] = []; // indices into `positions`
  const prev = new Array<number>(positions.length).fill(-1);
  for (let i = 0; i < positions.length; i++) {
    let lo = 0;
    let hi = tails.length;
    while (lo < hi) {
      const mid = (lo + hi) >> 1;
      if (positions[tails[mid]] < positions[i]) lo = mid + 1;
      else hi = mid;
    }
    if (lo > 0) prev[i] = tails[lo - 1];
    if (lo === tails.length) tails.push(i);
    else tails[lo] = i;
  }

  const keep = new Set<string>();
  let k = tails.length > 0 ? tails[tails.length - 1] : -1;
  while (k !== -1) {
    keep.add(ids[k]);
    k = prev[k];
  }
  return keep;
}

/** Element id of an array member, as stored in its own Y.Map. */
function idOf(m: YMapAny): string {
  return String(m.get('id') ?? '');
}

/**
 * Permutes `arr` into `targetIds` order by moving as few elements as
 * possible. Yjs 13 has no Y.Array move operation, so a moved element must be
 * deleted and reinserted as a fresh clone — which costs it its CRDT identity.
 * That cost is why this computes the minimal move set instead of reordering
 * everything. Used for columns and views; rows are ordered by `$rank` instead
 * (reconcileRowRanks), so a row keeps its identity even when it moves.
 */
function reorderByKey(E: typeof Y, arr: Y.Array<YMapAny>, targetIds: readonly string[]): void {
  const current = arr.toArray().map(idOf);
  if (current.length === targetIds.length && current.every((id, i) => id === targetIds[i])) return;

  const keep = stableKeepSet(current, targetIds);

  // Clone the movers BEFORE deleting them — a deleted Y.Map reads back empty.
  const movers = new Map<string, YMapAny>();
  for (let i = 0; i < arr.length; i++) {
    const m = arr.get(i);
    const id = idOf(m);
    if (!keep.has(id)) movers.set(id, cloneYMap(E, m));
  }
  for (let i = arr.length - 1; i >= 0; i--) {
    if (!keep.has(idOf(arr.get(i)))) arr.delete(i, 1);
  }

  let cursor = 0;
  for (const id of targetIds) {
    if (keep.has(id)) {
      cursor++;
      continue;
    }
    const m = movers.get(id);
    if (m) {
      arr.insert(cursor, [m]);
      cursor++;
    }
  }
}

/**
 * By-key upsert of one collection: delete elements the file no longer has,
 * merge the ones it still has IN PLACE, append the new ones. Order is left
 * alone here on purpose — reorderByKey applies it afterwards as a permutation.
 */
function upsertByKey<T>(
  arr: Y.Array<YMapAny>,
  items: readonly T[],
  keyOf: (item: T) => string,
  build: (item: T) => YMapAny,
  merge: (m: YMapAny, item: T) => void,
): void {
  const wanted = new Map<string, T>();
  for (const item of items) wanted.set(keyOf(item), item);

  for (let i = arr.length - 1; i >= 0; i--) {
    if (!wanted.has(idOf(arr.get(i)))) arr.delete(i, 1);
  }

  const present = new Set<string>();
  for (let i = 0; i < arr.length; i++) {
    const m = arr.get(i);
    const item = wanted.get(idOf(m));
    if (item !== undefined) {
      merge(m, item);
      present.add(idOf(m));
    }
  }

  for (const item of items) {
    if (!present.has(keyOf(item))) arr.push([build(item)]);
  }
}

/**
 * Brings the rows' `$rank` order to `targetIds` (the file's order) by writing
 * the keys of as few rows as possible: the longest run of rows already in the
 * right order keeps its keys and every other row gets a key between its kept
 * neighbours. No row is deleted or recreated. Keys longer than
 * RANK_RECONCILE_ANCHOR_LIMIT are never kept, so a file rewritten outside
 * compacts them.
 */
function reconcileRowRanks(rows: Y.Array<YMapAny>, targetIds: readonly string[]): void {
  const byId = new Map<string, YMapAny>();
  for (let i = 0; i < rows.length; i++) byId.set(idOf(rows.get(i)), rows.get(i));
  const rankOf = (m: YMapAny) => m.get(ROW_RANK_KEY);
  const anchors = orderedRowMaps(rows)
    .filter((m) => {
      const rank = rankOf(m);
      return isValidRank(rank) && rank.length <= RANK_RECONCILE_ANCHOR_LIMIT;
    })
    .map(idOf);
  const lis = stableKeepSet(anchors, targetIds);
  const keep = new Set<string>();
  let prev: string | null = null;
  for (const id of targetIds) {
    if (!lis.has(id)) continue;
    const rank = rankOf(byId.get(id)!) as string;
    if (prev !== null && rank <= prev) continue; // equal keys cannot both be anchors
    keep.add(id);
    prev = rank;
  }

  const writes: [YMapAny, string][] = [];
  let lo: string | null = null;
  let gap: YMapAny[] = [];
  const flush = (hi: string | null) => {
    if (gap.length > 0) generateNKeysBetween(lo, hi, gap.length).forEach((key, i) => writes.push([gap[i], key]));
    gap = [];
  };
  try {
    for (const id of targetIds) {
      const m = byId.get(id);
      if (!m) continue;
      if (!keep.has(id)) {
        gap.push(m);
        continue;
      }
      const rank = rankOf(m) as string;
      flush(rank);
      lo = rank;
    }
    flush(null);
  } catch {
    // A gap too narrow for its rows: rank the whole table afresh, in file order.
    writes.length = 0;
    const present = targetIds.map((id) => byId.get(id)).filter((m): m is YMapAny => m !== undefined);
    generateNKeysBetween(null, null, present.length).forEach((key, i) => writes.push([present[i], key]));
  }
  for (const [m, key] of writes) if (rankOf(m) !== key) m.set(ROW_RANK_KEY, key);
}

/** In-place cell merge. Compares before writing so an unchanged row emits no operations at all. */
function reconcileRowMap(E: typeof Y, m: YMapAny, columns: readonly TableColumn[], row: TableRow): void {
  for (const col of columns) {
    const want = row.values[col.id] ?? null;
    const cur = m.get(col.id);
    if (col.type === 'longtext') {
      const wantText = want == null ? '' : String(want);
      if (isYText(cur)) setYText(cur, wantText);
      else m.set(col.id, newText(E, wantText));
      continue;
    }
    // A Y.Text left over from a type change back out of longtext still reads
    // as a plain string through cellFromY, so compare against that.
    const curPlain = isYText(cur) ? cur.toString() : cur;
    if (cur === undefined || !deepEquals(curPlain, want)) m.set(col.id, want);
  }
  // Orphaned keys (columns that no longer exist) are deliberately left alone — spec §6.1.
}

function reconcileColumnMap(E: typeof Y, m: YMapAny, col: TableColumn): void {
  // Pass the full column so absent optional fields are explicitly removed
  // rather than lingering from an older revision of the schema.
  const full: Partial<TableColumn> = { options: undefined };
  for (const key of COLUMN_SCALAR_FIELDS) (full as Record<string, unknown>)[key] = col[key];
  if (col.options !== undefined) full.options = col.options;
  const currentOptions = m.get('options');
  const currentPlain = isYArray(currentOptions) ? currentOptions.toJSON() : undefined;
  if (deepEquals(currentPlain, col.options)) delete full.options; // unchanged: don't rebuild the Y.Array
  applyColumnFields(E, m, full);
}

function reconcileViewMap(m: YMapAny, view: TableView): void {
  // Pass every key explicitly (including undefined) so optional fields removed in Git are deleted from Y.Map.
  const full: Partial<TableView> = {};
  for (const key of VIEW_FIELDS) (full as Record<string, unknown>)[key] = view[key];
  applyViewFields(m, full);
}

/** Wholesale population of a blank Y.Doc from a parsed file. Only ever runs when tableYDocIsBlank. */
export function seedTableYDoc(ydoc: Y.Doc, file: TableDoc): void {
  const E = yEngineFor(ydoc);
  const r = tableRoots(ydoc);
  r.meta.set('id', file.meta.id);
  r.meta.set('version', file.meta.version);
  r.meta.set('rowIds', file.meta.rowIds);
  if (file.head) r.head.insert(0, file.head);
  if (file.tail) r.tail.insert(0, file.tail);
  r.columns.push(file.columns.map((c) => buildColumnMap(E, c)));
  const ranks = generateNKeysBetween(null, null, file.rows.length);
  r.rows.push(
    file.rows.map((row, i) => {
      const m = buildRowMap(E, file.columns, row);
      m.set(ROW_RANK_KEY, ranks[i]);
      return m;
    }),
  );
  r.views.push(file.views.map((v) => buildViewMap(E, v)));
}

/** "File vs snapshot" reconciliation — see the section comment above. The file wins, by key. */
export function reconcileTableYDoc(ydoc: Y.Doc, file: TableDoc): void {
  const E = yEngineFor(ydoc);
  const r = tableRoots(ydoc);

  if (r.meta.get('id') !== file.meta.id) r.meta.set('id', file.meta.id);
  if (r.meta.get('version') !== file.meta.version) r.meta.set('version', file.meta.version);
  if (r.meta.get('rowIds') !== file.meta.rowIds) r.meta.set('rowIds', file.meta.rowIds);

  setYText(r.head, file.head);
  setYText(r.tail, file.tail);

  upsertByKey(r.columns, file.columns, (c) => c.id, (c) => buildColumnMap(E, c), (m, c) => reconcileColumnMap(E, m, c));
  reorderByKey(E, r.columns, file.columns.map((c) => c.id));

  // Rows are reconciled against the FILE's columns, which the pass above has
  // just made authoritative — so a column the file dropped is already gone
  // from `columns` and its per-row values are already orphans by this point.
  upsertByKey(r.rows, file.rows, (row) => row.id, (row) => buildRowMap(E, file.columns, row), (m, row) => reconcileRowMap(E, m, file.columns, row));
  reconcileRowRanks(r.rows, file.rows.map((row) => row.id));

  upsertByKey(r.views, file.views, (v) => v.id, (v) => buildViewMap(E, v), (m, v) => reconcileViewMap(m, v));
  reorderByKey(E, r.views, file.views.map((v) => v.id));
}

// ---------------------------------------------------------------------------
// File IO for table pages
//
// The FILE write goes through storage.writeTableDoc — the same function
// server/tables/service.ts uses when no room is open — so the live path and
// the direct path can never serialize or reindex a table differently. What
// stays here is the READ side, because bindState needs the non-throwing form:
// storage.readFreshTableDoc throws on a structurally invalid file (correct for
// its callers, which are about to render or mutate), whereas an unparseable
// file is something bindState has to survive and refuse to overwrite.
// ---------------------------------------------------------------------------

/** The file's current content, and its parse — `undefined` for unreadable or invalid. */
async function readTableFileState(entry: TableEntry): Promise<{ raw?: string; doc?: TableDoc; error?: string }> {
  let raw: string;
  try {
    raw = await readRepoTextFile(entry.absPath);
  } catch (err) {
    rethrowRefusal(err);
    return { error: `unreadable file (${String(err)})` };
  }
  const parsed = parseTableFile(raw);
  if (isTableParseError(parsed)) return { raw, error: parsed.message };
  return { raw, doc: parsed };
}

/**
 * serializeTableFile writes `${head}<!-- folio:table:begin -->`, relying on
 * parseTableFile's own invariant that `head` is either empty or ends with a
 * newline. A collaborator who deletes the last newline of the prose above the
 * table would otherwise glue the marker onto their sentence — and the marker
 * line no longer being a marker line means the NEXT parse fails and the whole
 * table opens as a raw file. One character of normalization closes that.
 */
function withSerializableProse(doc: TableDoc): TableDoc {
  if (doc.head === '' || doc.head.endsWith('\n')) return doc;
  return { ...doc, head: `${doc.head}\n` };
}

// ---------------------------------------------------------------------------
// The table write path + its seatbelt
// ---------------------------------------------------------------------------

/**
 * The table-kind analogue of persistDoc's round-8 seatbelt — and deliberately
 * NOT the same test. The doc-kind guard is "is the new body shorter than the
 * file"; spec §6 asks for something stronger than a string-length heuristic
 * for tables, because a table's catastrophic failure mode is structural, not
 * short: a Y.Doc that lost its rows array but kept a long `head` is not
 * "shorter", and a legitimate bulk row delete IS.
 *
 * The signal that actually separates them is whether this Y.Doc was ever
 * populated with the real thing:
 *
 *  (a) NO in-CRDT `seeded` marker — this doc never went through a completed
 *      seed/reconcile, so whatever it holds is not authoritative. Refused
 *      unconditionally. This is the "server restarted mid-sync and an empty
 *      Y.Doc got treated as the truth" case, and it is refused whether the
 *      row count went down, up, or nowhere.
 *  (b) The doc's `meta.id` disagrees with the file's — this is not that
 *      file's document at all.
 *  (c) The doc fails schema validation — writing a half-understood schema is
 *      the same class of silent destruction the codec refuses on read.
 *  (d) The process-level seed flag is false (isDocSeeded — the cold-doc race
 *      of round 8) AND the doc has strictly fewer rows or columns than the
 *      file. A user can only delete rows they were shown, which requires a
 *      completed seed, so a legitimate delete never reaches this branch.
 *  (e) BOTH rows and columns are empty while the file has both. No single
 *      user action produces that: deleting every row keeps the schema,
 *      deleting every column keeps the rows. It is only ever the signature of
 *      a blank/partial doc, so it is refused even for a seeded doc.
 *
 * Returns the refusal reason, or undefined to allow the write.
 */
function tableWriteRefusal(docName: string, ydoc: Y.Doc, doc: TableDoc | undefined, file: TableDoc | undefined): string | undefined {
  if (!isTableYDocSeeded(ydoc)) {
    return 'this Y.Doc carries no `seeded` marker — it was never populated from the file or a snapshot';
  }
  if (!doc) return 'the Y.Doc does not hold a structurally valid table';
  if (file) {
    if (doc.meta.id !== file.meta.id) {
      return `the Y.Doc's table id (${doc.meta.id || '<empty>'}) does not match the file's (${file.meta.id})`;
    }
    if (!isRoomSeeded(docName, ydoc) && (doc.rows.length < file.rows.length || doc.columns.length < file.columns.length)) {
      return (
        `the Y.Doc has ${doc.rows.length} row(s)/${doc.columns.length} column(s) against the file's ` +
        `${file.rows.length}/${file.columns.length}, and this doc was never confirmed fully seeded`
      );
    }
    if (doc.rows.length === 0 && doc.columns.length === 0 && (file.rows.length > 0 || file.columns.length > 0)) {
      return 'the Y.Doc has no rows AND no columns while the file has both — the signature of a blank/partial doc, not of any single user action';
    }
  }
  return undefined;
}

/**
 * A sync merge left git conflict markers in the file (same test as
 * git.listConflictedFiles). A doc room carries them as ordinary text, but a
 * table or board room cannot hold them at all: writing the room out would
 * silently resolve the conflict in the room's favour and drop the remote side.
 * Such a file waits for "Take the version from Git" (or a fix in git) instead.
 */
// A line of a file, as git writes them: with the `m` flag a U+2028 in a cell would start one too.
const GIT_CONFLICT_MARKER_RE = /(?:^|\n)(?:<<<<<<<|>>>>>>>) /;

/** Table-kind branch of persistDoc: structured Y.Doc -> TableDoc -> storage.writeTableDoc. `false`: retry. `entryHint`: see persistDoc. */
async function persistTableDoc(docName: string, ydoc: Y.Doc, entry: TableEntry, entryHint?: storage.PageIndexEntry): Promise<boolean> {
  if (superseded(docName, ydoc)) return true;
  const { raw, doc: file } = await readTableFileState(entry);
  if (raw !== undefined && GIT_CONFLICT_MARKER_RE.test(raw)) {
    // eslint-disable-next-line no-console
    console.error(`[collab] refusing to persist table ${docName}: its file has unresolved git conflict markers.`);
    return entryHint ? storeSnapshotOnly(docName, ydoc) : true;
  }
  if (raw !== undefined && !file) {
    // A stored snapshot may carry the seeded flag, which the seatbelt trusts: a file that no longer parses waits for a fix instead.
    // eslint-disable-next-line no-console
    console.error(`[collab] refusing to persist table ${docName}: its file does not parse.`);
    return storeSnapshotOnly(docName, ydoc);
  }

  let doc: TableDoc | undefined;
  let serialized = '';
  let materializeError: unknown;
  const materialize = () => {
    const table = withSerializableProse(tableDocFromYDoc(ydoc));
    serialized = serializeTableFile(table);
    doc = table;
  };
  try {
    materialize();
  } catch {
    try {
      repairTable(ydoc);
      materialize();
    } catch (err) {
      materializeError = err;
    }
  }

  const refusal = tableWriteRefusal(docName, ydoc, doc, file);
  if (refusal || !doc) {
    // eslint-disable-next-line no-console
    console.error(
      `[collab] TABLE SEATBELT: refusing to persist table ${docName} — ${refusal ?? 'unknown reason'}.` +
        (materializeError ? ` (${String(materializeError)})` : '') +
        ' Refusing the write rather than replacing real data with a doc that cannot be trusted.',
    );
    // By a remembered path the refusal may be about another page's file: the room's own state still counts.
    return materializeError || entryHint ? storeSnapshotOnly(docName, ydoc) : true;
  }
  // A file that does not parse back would stop every later save, and the table would not open.
  const pending = tableHash(serialized);
  if (pending === undefined) {
    // eslint-disable-next-line no-console
    console.error(`[collab] refusing to persist table ${docName}: its file would not parse back.`);
    return storeSnapshotOnly(docName, ydoc);
  }

  const table = doc;
  if (isOverHardRowLimit(doc.rows.length)) {
    // eslint-disable-next-line no-console
    console.warn(`[collab] table ${docName} has ${doc.rows.length} rows, over the hard limit (spec §13).`);
  }

  // Skip an identical write: a debounce window that produced no net change to
  // the file (e.g. only orphaned-key writes) shouldn't bump the mtime or arm
  // the auto-commit timer. The snapshot still gets stored — the CRDT moved
  // even when its serialization didn't.
  // Compared as the whole file would be written (order/icon and the page's own properties included, storage.composeTableFile).
  const fresh = entryHint ? storage.tablePageFieldsOf(raw ?? '') : ((await storage.getEntry(docName)) ?? entry);
  const changed = raw === undefined || storage.withTablePageFields(serialized, fresh.explicitOrder, fresh.icon, raw) !== raw;

  return persistInOrder(docName, ydoc, {
    label: 'table',
    space: entry.space,
    pending,
    writeFile: async () => {
      if (!changed) return false;
      await storage.writeTableDoc(docName, table, entryHint);
      return true;
    },
    reindex: async () => storage.indexTableDoc(await storage.requireEntry(docName), table),
  });
}

/**
 * A table save that refuses to write its file because it does not parse, or would not, still stores the room state:
 * what was typed meanwhile would otherwise live only in memory. No pending hash: the file is not the room's, so
 * the next open lets it win by key (and backs the room text up). Only a seeded room is stored; an unseeded one
 * (opened on a file that did not parse) would replace a good snapshot with an empty one. `false`: the writer retries.
 */
async function storeSnapshotOnly(docName: string, ydoc: Y.Doc): Promise<boolean> {
  if (!isTableYDocSeeded(ydoc)) return true;
  try {
    if (!(await storeSnapshot(docName, ydoc, { marker: unmarkedWrites.get(ydoc) }))) return yieldToNewerRoom(docName, ydoc);
    // Superseded while it ran: the kept state belongs to the newer room now.
    if (superseded(docName, ydoc)) return true;
    unmarkedWrites.delete(ydoc);
    forgetKeptState(docName);
    return true;
  } catch (err) {
    if (superseded(docName, ydoc)) return true;
    // eslint-disable-next-line no-console
    console.error(`[collab] failed to store the snapshot of table ${docName}, whose file it cannot write:`, err);
    if (shuttingDown || closingDocs.has(ydoc)) keepState(docName, ydoc);
    return false;
  }
}

/**
 * The check of a request's data and the write must rest on the same version of the table.
 * A read opens no room and changes no file. An outside edit has priority,
 * as in bindTableState.
 */
async function newerTableState(id: string, file: TableDoc): Promise<TableDoc | undefined> {
  const kept = unstoredStates.get(id);
  const row = kept ? undefined : await loadSnapshotRow(id);
  const state = kept?.state ?? row?.snapshot;
  if (!state) return undefined;
  const fileHash = tableDocHash(file);
  const own = kept ? kept.fileHashes.includes(fileHash) : fileHash === row?.fileBodySha256 || fileHash === row?.pendingFileSha256;
  if (!own) return undefined;
  const scratch = new Y.Doc();
  try {
    yEngineFor(scratch).applyUpdate(scratch, loadableState(id, state));
    if (!isTableYDocSeeded(scratch)) return undefined;
    repairTable(scratch);
    const stored = withSerializableProse(tableDocFromYDoc(scratch));
    if (stored.meta.id !== file.meta.id) throw pageSaving();
    const hash = tableHash(serializeTableFile(stored));
    return hash !== undefined && hash !== fileHash ? stored : undefined;
  } finally {
    scratch.destroy();
  }
}

export async function readTableForService(id: string): Promise<TableDoc> {
  if (!isLiveTable(id)) await roomSettled(id);
  const live = getLiveTable(id);
  if (live) return live;
  const file = await storage.readFreshTableDoc(id);
  const newer = await newerTableState(id, file).catch((err) => {
    // eslint-disable-next-line no-console
    console.error(`[collab] could not read the latest state of table ${id}:`, err);
    throw pageSaving();
  });
  return getLiveTable(id) ?? newer ?? file;
}

/**
 * Before a direct change of a closed table's file (the table service): when a newer state than the file is stored or kept,
 * the table is recovered by the rules of opening a shared session (bindTableState), so the change lands on it and not on
 * the stale file. Returns what closes the room again after the change, or undefined when nothing was needed. A recovery
 * that cannot be done now (the database is out of reach) is a retryable 503: the direct change would lose the newer state.
 */
export async function recoverClosedTable(id: string): Promise<(() => Promise<void>) | undefined> {
  const file = hasKeptState(id) ? undefined : await storage.readFreshTableDoc(id);
  try {
    if (file && !(await newerTableState(id, file))) return undefined;
    await ensureDocSeeded(id);
  } catch (err) {
    // eslint-disable-next-line no-console
    console.error(`[collab] could not recover the stored state of table ${id} before a direct change:`, err);
    throw pageSaving();
  }
  const ydoc = docs.get(id);
  if (!ydoc) return undefined;
  return () => closeIdleRoom(id, ydoc);
}

/** The hash of the file the room would write now; `undefined` when it holds no writable table. */
function roomTableHash(ydoc: Y.Doc): string | undefined {
  try {
    return tableHash(serializeTableFile(withSerializableProse(tableDocFromYDoc(ydoc))));
  } catch {
    return undefined;
  }
}

/**
 * Table-kind branch of bindState: restore the snapshot; a file that is the
 * room's own write (marker or pending hash) keeps the stored state, any other
 * file wins, by key. Returns true when the stored state is newer than the file.
 */
async function bindTableState(docName: string, ydoc: Y.Doc, entry: TableEntry): Promise<boolean> {
  const { kept, fromClosed } = takeKeptState(docName, entry.space, ydoc);
  // A load error fails the open, as for documents: seeding from the file would overwrite a newer stored state.
  const row = kept ? undefined : await loadSnapshotRow(docName);
  const snapshot = loadableState(docName, kept?.state ?? row?.snapshot);
  // yEngineFor, not the plain ESM `Y` import — see its doc comment up top.
  if (snapshot) yEngineFor(ydoc).applyUpdate(ydoc, snapshot);
  if (snapshot && snapshot === row?.snapshot) noteLoadedSnapshot(ydoc);
  dropPendingUpdates(ydoc);
  repairTable(ydoc);

  const { doc: parsed, error } = await readTableFileState(entry);
  if (!parsed) {
    // Spec §1: a `.table.md` with broken frontmatter opens in "raw file" mode
    // with a warning — it must NEVER be silently reinterpreted. Leaving the
    // doc unmarked means tableWriteRefusal (a) refuses every subsequent
    // write, so a file we could not read can never be overwritten by a doc we
    // half-understand.
    // eslint-disable-next-line no-console
    console.error(
      `[collab] table ${docName} could not be parsed (${error ?? 'unknown error'}) — ` +
        'leaving the Y.Doc unseeded; the write seatbelt will refuse to overwrite it.',
    );
    return false;
  }

  const fileHash = tableDocHash(parsed);
  roomFileHashes.set(ydoc, fileHash);
  // Only a seeded state can be the writer's: persistTableDoc refuses an unseeded one.
  const own = !kept && isTableYDocSeeded(ydoc);
  const ownKept = !!kept && (fromClosed || kept.fileHashes.includes(fileHash)) && isTableYDocSeeded(ydoc);
  const ownMarker = own && fileHash === row?.fileBodySha256;
  // Also when the marker matches: a pending hash still in the row means that write's index update is owed.
  const ownPending = own && fileHash === row?.pendingFileSha256;
  if (ownPending) await promoteOpenedPending(docName, ydoc, fileHash, () => storage.indexTableDoc(entry, parsed));
  if (ownMarker || ownPending || ownKept) {
    if (roomTableHash(ydoc) === fileHash) {
      // A snapshot from before `$rank`: rank its rows in their current order (same file, so no rewrite) and store it.
      // Valid keys are never rewritten here: an open tab's Undo still points at them.
      const writes = planRankPreparation(tableRoots(ydoc).rows, []);
      if (writes.length > 0) ydoc.transact(() => applyRankWrites(writes), TABLE_SEED_ORIGIN);
      // The writer's save redoes the index update that is owed, and stores the state.
      if (indexBehind.has(ydoc)) {
        unmarkedWrites.set(ydoc, fileHash);
        return true;
      }
      // A kept state the file already holds is stored now, so it leaves memory.
      if (ownKept || writes.length > 0) await adoptOpenedFile(docName, ydoc, fileHash);
      return false;
    }
    // The row may not know this file as the room's own, as in bindStateInner.
    if (ownKept && !fromClosed) unmarkedWrites.set(ydoc, fileHash);
    // eslint-disable-next-line no-console
    console.warn(`[collab] table ${docName}: stored room state is newer than its file; keeping it and rewriting the file`);
    return true;
  }

  const roots = tableRoots(ydoc);
  const blank = tableYDocIsBlank(roots);
  ydoc.transact(() => {
    // Wholesale seeding ONLY into a genuinely blank doc — running it on top of
    // a restored snapshot is THE DOUBLING, one structure level up.
    if (blank) seedTableYDoc(ydoc, parsed);
    else reconcileTableYDoc(ydoc, parsed);
    roots.meta.set(TABLE_SEEDED_KEY, true);
  }, TABLE_SEED_ORIGIN);

  await adoptOpenedFile(docName, ydoc, fileHash);
  return false;
}

/**
 * The room's own write whose marker step never ran: promoted on open; on failure the writer's first snapshot step promotes it.
 * The save may have been cut by its index update (storage.FileWrittenError), and the room that wrote it is gone, so the
 * index is redone from the file now; on failure the new room's next save redoes it, and the pending hash stays in the row
 * so that the next open does if this room never saves.
 */
async function promoteOpenedPending(docName: string, ydoc: Y.Doc, fileHash: string, reindex: () => Promise<unknown>): Promise<void> {
  roomFileHashes.set(ydoc, fileHash);
  try {
    await reindex();
  } catch (err) {
    // eslint-disable-next-line no-console
    console.error(`[collab] failed to redo the index of ${docName} on open:`, err);
    if (owesIndex(err, docName)) {
      indexBehind.add(ydoc);
      // The next snapshot step replaces the pending hash: without this file as the marker, it would read as an outside edit.
      unmarkedWrites.set(ydoc, fileHash);
      return;
    }
  }
  await spaceOfPage(docName, ydoc).then((space) => markFileWritten(space, docName, fileHash, roomEpochs.get(ydoc) ?? Number.MAX_SAFE_INTEGER)).catch((err) => {
    // eslint-disable-next-line no-console
    console.error(`[collab] failed to promote the pending file hash of ${docName} on open:`, err);
    unmarkedWrites.set(ydoc, fileHash);
  });
}

/** An open that adopts the file records it as the marker, so a later cut save is not mistaken for an outside edit; on failure the writer's first snapshot step stores it. */
async function adoptOpenedFile(docName: string, ydoc: Y.Doc, fileHash: string): Promise<void> {
  roomFileHashes.set(ydoc, fileHash);
  await storeSnapshot(docName, ydoc, { marker: fileHash, pending: null }).then(
    () => forgetKeptState(docName),
    (err) => {
      // eslint-disable-next-line no-console
      console.error(`[collab] failed to store the snapshot of ${docName} on open:`, err);
      unmarkedWrites.set(ydoc, fileHash);
    },
  );
}

// ---------------------------------------------------------------------------
// Patch application — the write API SERVER-TABLES calls
// ---------------------------------------------------------------------------

function findIndexById(arr: Y.Array<YMapAny>, id: string): number {
  for (let i = 0; i < arr.length; i++) if (idOf(arr.get(i)) === id) return i;
  return -1;
}

function opSuffix(ydoc: Y.Doc): string {
  return encodeOpSuffix(ydoc.clientID, nextRankSeq(ydoc));
}

/** Appends rows to the Y.Array with keys at sorted position `at` (end when undefined); left unranked only if the gap is unusable. */
function insertRankedRows(E: typeof Y, ydoc: Y.Doc, rows: readonly TableRow[], at?: number): void {
  const r = tableRoots(ydoc);
  const cols = r.columns.toArray().map(columnFromY);
  const ranks = allocateInsertRanks(r.rows, at, rows.length, opSuffix(ydoc));
  r.rows.push(
    rows.map((row, i) => {
      const m = buildRowMap(E, cols, row);
      if (ranks) m.set(ROW_RANK_KEY, ranks[i]);
      return m;
    }),
  );
}

function applyTablePatch(E: typeof Y, ydoc: Y.Doc, patch: TablePatch): void {
  const r = tableRoots(ydoc);
  const columns = () => r.columns.toArray().map(columnFromY);

  switch (patch.kind) {
    case 'rows:create':
      insertRankedRows(E, ydoc, patch.rows, patch.at);
      return;
    case 'rows:update': {
      const cols = columns();
      const byId = new Map(cols.map((c) => [c.id, c]));
      for (const update of patch.rows) {
        const i = findIndexById(r.rows, update.id);
        if (i === -1) continue; // row deleted concurrently: the edit dissolves (spec §6.1)
        const m = r.rows.get(i);
        for (const [colId, value] of Object.entries(update.values)) {
          const col = byId.get(colId);
          if (!col) continue; // column deleted concurrently: don't mint an orphan key
          if (col.type === 'longtext') {
            const cur = m.get(colId);
            const next = value == null ? '' : String(value);
            if (isYText(cur)) setYText(cur, next);
            else m.set(colId, newText(E, next));
            continue;
          }
          m.set(colId, value ?? null);
        }
      }
      return;
    }
    case 'rows:delete': {
      const doomed = new Set(patch.ids);
      for (let i = r.rows.length - 1; i >= 0; i--) if (doomed.has(idOf(r.rows.get(i)))) r.rows.delete(i, 1);
      return;
    }
    case 'rows:move':
      // Only the row's `$rank` changes: no clone, so concurrent edits of its cells survive.
      moveRowRank(r.rows, patch.id, patch.target, opSuffix(ydoc));
      return;
    case 'columns:create': {
      if (findIndexById(r.columns, patch.column.id) !== -1) return; // id already taken
      r.columns.insert(Math.max(0, Math.min(patch.at, r.columns.length)), [buildColumnMap(E, patch.column)]);
      return;
    }
    case 'columns:update': {
      const i = findIndexById(r.columns, patch.id);
      if (i === -1) return;
      applyColumnFields(E, r.columns.get(i), patch.patch);
      return;
    }
    case 'columns:delete': {
      const i = findIndexById(r.columns, patch.id);
      if (i === -1) return;
      r.columns.delete(i, 1);
      // Per-row values for this column are LEFT in their Y.Maps on purpose —
      // spec §6.1: they stop being serialized, and undoing this deletion
      // brings them back.
      return;
    }
    case 'views:create': {
      if (findIndexById(r.views, patch.view.id) !== -1) return;
      r.views.push([buildViewMap(E, patch.view)]);
      return;
    }
    case 'views:update': {
      const i = findIndexById(r.views, patch.id);
      if (i === -1) return;
      applyViewFields(r.views.get(i), patch.patch);
      return;
    }
    case 'views:delete': {
      if (r.views.length <= 1) return; // spec §5: the last view can't be deleted
      const i = findIndexById(r.views, patch.id);
      if (i === -1) return;
      r.views.delete(i, 1);
      return;
    }
    default:
      return;
  }
}

/** The REST/MCP patch vocabulary, applied natively over the same Y.Doc. */
function applyTableDocPatch(E: typeof Y, ydoc: Y.Doc, patch: TableDocPatch): void {
  const r = tableRoots(ydoc);
  const columns = () => r.columns.toArray().map(columnFromY);

  switch (patch.type) {
    case 'insertRows':
      insertRankedRows(E, ydoc, patch.rows);
      return;
    case 'moveRow':
      if (patch.values) applyTablePatch(E, ydoc, { kind: 'rows:update', rows: [{ id: patch.rowId, values: patch.values }] });
      applyTablePatch(E, ydoc, { kind: 'rows:move', id: patch.rowId, target: patch.target });
      return;
    case 'replaceRows':
    case 'replaceAll': {
      // A whole-collection replace is still applied BY KEY, not as "clear and
      // reinsert": a row/column/view whose id survives the replace keeps its
      // CRDT identity (and any concurrent in-flight edit to it), and only
      // genuinely-changed values produce operations. For an import of all-new
      // ids this degrades to a full replace anyway — it just never destroys
      // more than it has to.
      if (patch.type === 'replaceAll') {
        upsertByKey(r.columns, patch.columns, (c) => c.id, (c) => buildColumnMap(E, c), (m, c) => reconcileColumnMap(E, m, c));
        reorderByKey(E, r.columns, patch.columns.map((c) => c.id));
        upsertByKey(r.views, patch.views, (v) => v.id, (v) => buildViewMap(E, v), (m, v) => reconcileViewMap(m, v));
        reorderByKey(E, r.views, patch.views.map((v) => v.id));
        // Prose, when the patch carries it (a restore does, a YAML import
        // doesn't — see the patch type). setYText, not clear-and-reinsert, so
        // a collaborator's cursor in the untouched part of the prose survives.
        if (patch.head !== undefined) setYText(r.head, patch.head);
        if (patch.tail !== undefined) setYText(r.tail, patch.tail);
      }
      const cols = columns();
      upsertByKey(r.rows, patch.rows, (row) => row.id, (row) => buildRowMap(E, cols, row), (m, row) => reconcileRowMap(E, m, cols, row));
      reconcileRowRanks(r.rows, patch.rows.map((row) => row.id));
      return;
    }
    case 'updateRows': {
      const rows = patch.rowIds.map((id) => ({ id, values: patch.values }));
      applyTablePatch(E, ydoc, { kind: 'rows:update', rows });
      return;
    }
    case 'deleteRows':
      applyTablePatch(E, ydoc, { kind: 'rows:delete', ids: patch.rowIds });
      return;
    case 'addColumn':
      applyTablePatch(E, ydoc, { kind: 'columns:create', at: r.columns.length, column: patch.column });
      return;
    case 'updateColumn': {
      applyTablePatch(E, ydoc, { kind: 'columns:update', id: patch.columnId, patch: patch.column });
      // A type change arrives with every affected row's re-derived value in
      // the SAME patch (service.ts folds them together deliberately), so the
      // schema change and the values it implies land in one transaction —
      // there is never an instant where the column says `number` and the
      // cells still hold select labels.
      if (patch.rowValues) {
        const cols = columns();
        const col = cols.find((c) => c.id === patch.columnId);
        if (col) {
          for (const [rowId, value] of Object.entries(patch.rowValues)) {
            const i = findIndexById(r.rows, rowId);
            if (i === -1) continue;
            const m = r.rows.get(i);
            if (col.type === 'longtext') {
              const cur = m.get(col.id);
              const next = value == null ? '' : String(value);
              if (isYText(cur)) setYText(cur, next);
              else m.set(col.id, newText(E, next));
            } else {
              m.set(col.id, value ?? null);
            }
          }
        }
      }
      return;
    }
    case 'deleteColumn':
      applyTablePatch(E, ydoc, { kind: 'columns:delete', id: patch.columnId });
      return;
    case 'addView':
      applyTablePatch(E, ydoc, { kind: 'views:create', view: patch.view });
      return;
    case 'updateView':
      applyTablePatch(E, ydoc, { kind: 'views:update', id: patch.viewId, patch: patch.view });
      return;
    case 'deleteView':
      applyTablePatch(E, ydoc, { kind: 'views:delete', id: patch.viewId });
      return;
    default:
      return;
  }
}

function rankRequestOf(patch: TableEditPatch): RankRequest | undefined {
  if ('kind' in patch) {
    if (patch.kind === 'rows:create') return { kind: 'insert', at: patch.at, count: patch.rows.length };
    if (patch.kind === 'rows:move') return { kind: 'move', id: patch.id, target: patch.target };
    return undefined;
  }
  if (patch.type === 'insertRows') return { kind: 'insert', count: patch.rows.length };
  if (patch.type === 'moveRow') return { kind: 'move', id: patch.rowId, target: patch.target };
  return undefined;
}

function applyEitherPatch(E: typeof Y, ydoc: Y.Doc, patch: TableEditPatch): void {
  if ('kind' in patch) applyTablePatch(E, ydoc, patch);
  else applyTableDocPatch(E, ydoc, patch);
}

/**
 * True when page `id` has a live collab room holding a fully-seeded table.
 * `isDocLive` alone only says "some room is open"; this additionally says
 * "and editTableDoc will work on it", which is the condition callers actually
 * want before routing a write through the CRDT.
 */
export function isLiveTable(id: string): boolean {
  const ydoc = docs.get(id);
  return ydoc !== undefined && isTableYDocSeeded(ydoc);
}

/**
 * Returns the table of an open room, once it can be read.
 * For a closed table readTableForService also compares the snapshot with the file.
 */
export function getLiveTable(id: string): TableDoc | undefined {
  const ydoc = docs.get(id);
  if (!ydoc || !isTableYDocSeeded(ydoc)) return undefined;
  try {
    return tableDocFromYDoc(ydoc);
  } catch (err) {
    // eslint-disable-next-line no-console
    console.error(`[collab] live table ${id} is not structurally valid:`, err);
    return undefined;
  }
}

/**
 * ==== SERVER-TABLES' DEPENDENCY — this signature is the contract. ====
 *
 *   editTableDoc(
 *     id: string,
 *     patch: TableEditPatch | readonly TableEditPatch[],
 *   ): Promise<TableDoc>
 *
 * Applies one patch — or a batch, as ONE Yjs transaction, i.e. one undo step,
 * one debounce window, one commit — to the LIVE Y.Doc of table page `id`, and
 * returns the resulting structural snapshot. `TableEditPatch` accepts BOTH
 * patch vocabularies: server/tables/service.ts's `type`-discriminated
 * `TableDocPatch` and the grid's `kind`-discriminated `TablePatch`.
 *
 * The debounced write-back armed by bindState carries the change to disk;
 * callers never write the file themselves.
 *
 * THROWS when `id` has no live, seeded table room. Guard with `isLiveTable(id)`
 * (or the coarser `isDocLive(id)`) and take the direct-file path instead — the
 * throw is for the genuinely broken cases: no room open at all, the page isn't
 * a table, or bindState could not parse the file and deliberately left the doc
 * unseeded so the seatbelt would refuse to overwrite it. Silently returning a
 * stale doc in any of those would let a caller believe a write landed when it
 * did not.
 *
 * Unknown row/column/view ids inside an otherwise-valid patch are ignored
 * rather than erroring: by the time a REST patch lands, a collaborator may
 * legitimately have deleted its target, and spec §6.1's outcome for that is
 * "the edit dissolves", not a 500.
 */
export async function editTableDoc(id: string, patch: TableEditPatch | readonly TableEditPatch[]): Promise<TableDoc> {
  const ydoc = docs.get(id);
  if (!ydoc) throw new Error(`[collab] editTableDoc: no live collab room for page ${id} — guard with isLiveTable(id)`);
  const entry = await storage.getEntry(id);
  if (!isTableEntry(entry)) throw new Error(`[collab] editTableDoc: page ${id} is not a data table`);
  if (!isTableYDocSeeded(ydoc)) {
    throw new Error(`[collab] editTableDoc: table ${id} is not seeded — its file could not be parsed, so writing to it is refused`);
  }

  const patches: readonly TableEditPatch[] = Array.isArray(patch) ? (patch as readonly TableEditPatch[]) : [patch as TableEditPatch];
  const E = yEngineFor(ydoc);
  const requests = patches.map(rankRequestOf).filter((q): q is RankRequest => q !== undefined);
  ydoc.transact(() => {
    // Backfill/tie/overflow `$rank` writes first; no browser undo stack tracks this origin.
    if (requests.length > 0) applyRankWrites(planRankPreparation(tableRoots(ydoc).rows, requests));
    for (const p of patches) applyEitherPatch(E, ydoc, p);
  }, TABLE_EDIT_ORIGIN);

  return tableDocFromYDoc(ydoc);
}

// ===========================================================================
// Round 29 (BOARD COLLAB) — structured Y.Doc for `kind:'board'` pages. See
// DEV-PLAN.md "Round 29 — live collaboration on whiteboards" (normative) for the full
// contract. Three flat root types instead of table's six — a board's
// concurrency story is much simpler than a table's: elements are addressed
// by id, and the CRDT-level unit of conflict resolution is the WHOLE element
// (a plain JSON blob), never a field inside it. The one thing both rounds
// share is "matching by id, never by position" and "tombstone, never delete".
//
//   elements: Y.Map<string, ExcalidrawElement>  key = element.id, value = the
//             element's flat JSON (INCLUDING isDeleted:true — tombstones are
//             never removed, so two clients can never resurrect what a third
//             one just deleted) and `index` (fractional index — z-order).
//   board:    Y.Map<string, unknown>            viewBackgroundColor and other
//             SCENE-level appState fields — never the local viewport
//             (scrollX/scrollY/zoom), which stays per-client.
//   files:    Y.Map<string, unknown>             embedded image blobs, keyed
//             by their excalidraw fileId.
//
// Reconciliation rule (normative, client AND server): the element with the
// bigger `version` wins; equal `version` -> bigger `versionNonce` wins. This
// server only actually needs that rule in one place — bindBoardState's
// restore-vs-file merge below, when a room resumes from a stored snapshot and
// the FILE may have moved on independently (server down, external edit,
// restore-to-sha) while nothing was live to see it as a Yjs update. A live
// client's own concurrent edits are already resolved by Yjs itself at the
// Y.Map-key level; the version/versionNonce rule is what makes that
// resolution deterministic and excalidraw-meaningful rather than an
// arbitrary last-writer-by-CRDT-clock.
//
// editBoardScene (an agent's full-scene write, or a legacy PUT{svg} routed
// live) is deliberately NOT version-gated: it is a genuine "replace the
// scene" intent (update_board/board_ops rebuild elements from scratch,
// ending up with fresh version:1 objects that would always LOSE against a
// version-gate), so it always wins — same as writeBoardSvg always won
// unconditionally before this round.
// ===========================================================================

/** Narrows a page index entry to a board page — mirrors isTableEntry. */
type BoardEntry = storage.PageIndexEntry & { kind: 'board' };
function isBoardEntry(entry: storage.PageIndexEntry | undefined): entry is BoardEntry {
  return entry !== undefined && entry.kind === 'board';
}

/** Transaction origin for a full-scene write on an agent's/legacy PUT's behalf. */
export const BOARD_EDIT_ORIGIN = 'folio:board:edit';
/** Transaction origin for the server's own seed/reconcile passes (see TABLE_SEED_ORIGIN's rationale). */
export const BOARD_SEED_ORIGIN = 'folio:board:seed';

export interface BoardRoots {
  elements: Y.Map<ExcalidrawElement>;
  board: YMapAny;
  files: YMapAny;
}

/** The three root types of a board room. Instance methods only — safe for either Yjs copy (see isYText/isYMap/isYArray's comment). */
export function boardRoots(ydoc: Y.Doc): BoardRoots {
  return {
    elements: ydoc.getMap<ExcalidrawElement>('elements'),
    board: ydoc.getMap<unknown>('board'),
    files: ydoc.getMap<unknown>('files'),
  };
}

/**
 * Board-kind alias of isDocSeeded. Unlike a table room, a board room needs no
 * separate IN-CRDT seeded marker: a table's marker has to survive being read
 * back out of a Y.Doc reconstructed from nothing but a stored snapshot
 * (tableWriteRefusal must still work after that reconstruction), but a
 * board's seatbelt (persistBoardDoc, below) only ever needs to ask "did THIS
 * PROCESS finish seeding THIS room" — exactly what the doc-kind branch's
 * per-process `seededDocs` map already answers, and its lifetime already
 * coincides 1:1 with the room's lifetime in y-websocket's own `docs` map (see
 * ensureDocSeeded / writeState's `seededDocs.delete`).
 */
export function isBoardYDocSeeded(docName: string): boolean {
  return isDocSeeded(docName);
}

/** Local-only viewport fields that never leave a client's own view — see the section comment's `board` bullet. */
const BOARD_LOCAL_VIEWPORT_KEYS = new Set(['scrollX', 'scrollY', 'zoom', 'width', 'height', 'offsetLeft', 'offsetTop', 'shouldCacheIgnoreZoom']);

function boardAppStateEntries(appState: Record<string, unknown> | undefined): [string, unknown][] {
  return Object.entries(appState ?? {}).filter(([k]) => !BOARD_LOCAL_VIEWPORT_KEYS.has(k));
}

/** True while this room holds at least one non-tombstoned element — the same "was there really something to lose" question writeBoardSvg's own guard asks of the FILE. */
function boardHasLiveElements(roots: BoardRoots): boolean {
  for (const el of roots.elements.values()) {
    if (!el.isDeleted) return true;
  }
  return false;
}

/**
 * Wholesale population of a blank room from a parsed file/payload. Only ever runs when the room is genuinely empty.
 *
 * The room is a Y.Map and has no order of its own, so elements the file carries
 * without an `index` are given one here, from the array order of the file
 * (withBoardIndexes) — otherwise their z-order would be lost the moment they
 * are put in the room, and every reader would fall back to id order.
 */
function seedBoardYDoc(roots: BoardRoots, scene: ExcalidrawScene): void {
  for (const el of withBoardIndexes(scene.elements)) roots.elements.set(el.id, el);
  for (const [k, v] of boardAppStateEntries(scene.appState)) roots.board.set(k, v);
  for (const [fid, f] of Object.entries(scene.files ?? {})) roots.files.set(fid, f);
}

/**
 * "Snapshot vs file", BY VERSION (see the section comment's reconciliation
 * rule) — bindBoardState's restore path, when the room resumes from a stored
 * snapshot and the FILE may have moved on independently. Only ever touches an
 * element when the file's copy actually wins; never tombstones an element the
 * file doesn't mention (the live room may simply be ahead of a stale/
 * debounce-lagging file — that is not evidence the element was deleted).
 * Board-level fields are last-file-wins (they carry no version at all); files
 * merge additively (an embedded image blob is immutable once created, so
 * there is nothing to "reconcile" about one, only to add).
 */
function reconcileBoardYDoc(roots: BoardRoots, file: ExcalidrawScene): void {
  for (const el of withBoardIndexes(file.elements)) {
    const cur = roots.elements.get(el.id);
    if (!cur) {
      roots.elements.set(el.id, el);
      continue;
    }
    if (deepEquals(cur, el)) continue;
    const fileWins = el.version > cur.version || (el.version === cur.version && el.versionNonce > cur.versionNonce);
    if (fileWins) roots.elements.set(el.id, el);
  }
  for (const [k, v] of boardAppStateEntries(file.appState)) {
    if (!deepEquals(roots.board.get(k), v)) roots.board.set(k, v);
  }
  for (const [fid, f] of Object.entries(file.files ?? {})) {
    if (!roots.files.has(fid)) roots.files.set(fid, f);
  }
}

/** An element without the counters Excalidraw bumps on every change (and the timestamp that goes with them): what is left is what the element IS. */
function elementContent(el: ExcalidrawElement): Record<string, unknown> {
  const content: Record<string, unknown> = { ...el };
  delete content.version;
  delete content.versionNonce;
  delete content.updated;
  return content;
}

/**
 * `el` with the stamps of the history card (`stampAuthor` in web/src/diagrams/boardYdoc.ts) made true: whoever drew
 * `previous` stays, the change is `author`'s. A guest has no id, so the name a guest's browser gives stays, after `guest:`.
 */
function signBoardElement(el: ExcalidrawElement, previous: ExcalidrawElement | undefined, author: string): ExcalidrawElement {
  type Stamped = { customData?: Record<string, unknown> };
  const { folioCreatedBy, folioCreatedAt, folioUpdatedBy, ...rest } = (el as Stamped).customData ?? {};
  const isGuest = (id: unknown): id is string => typeof id === 'string' && id.startsWith('guest:');
  const by = isGuest(author) && isGuest(folioUpdatedBy) ? folioUpdatedBy : author;
  const made = previous ? ((previous as Stamped).customData ?? {}) : { folioCreatedBy: by, folioCreatedAt: folioCreatedAt ?? Date.now() };
  if (folioCreatedBy === made.folioCreatedBy && folioCreatedAt === made.folioCreatedAt && folioUpdatedBy === by) return el;
  const customData: Record<string, unknown> = { ...rest, folioUpdatedBy: by };
  if (made.folioCreatedBy !== undefined) customData.folioCreatedBy = made.folioCreatedBy;
  if (made.folioCreatedAt !== undefined) customData.folioCreatedAt = made.folioCreatedAt;
  return { ...el, customData } as ExcalidrawElement;
}

/** signBoardElement for a scene that replaces `current`. A shape nobody changed keeps its stamps. */
function signBoardScene(scene: ExcalidrawScene, current: { get(id: string): ExcalidrawElement | undefined }, author: string): ExcalidrawScene {
  const elements = scene.elements.map((el) => {
    const previous = current.get(el.id);
    return previous && deepEquals(elementContent(previous), elementContent(el)) ? el : signBoardElement(el, previous, author);
  });
  return { ...scene, elements };
}

/** Plain JSON, not too deep: a nested Yjs type, a BigInt or bytes would make every later save of the board fail. */
function isPlainJson(value: unknown, depth = 0): boolean {
  if (value === null || value === undefined) return true;
  if (typeof value !== 'object') return typeof value !== 'bigint';
  if (depth > 100) return false;
  if (Array.isArray(value)) return value.every((item) => isPlainJson(item, depth + 1));
  return Object.getPrototypeOf(value) === Object.prototype && Object.values(value).every((item) => isPlainJson(item, depth + 1));
}

/** A shape under its own id. Under the key of another one it would reach the file with stamps nobody checked. */
function isBoardShape(value: unknown, key: string): value is ExcalidrawElement {
  return typeof value === 'object' && value !== null && (value as { id?: unknown }).id === key && isPlainJson(value);
}

/** A key can be there without a value (Yjs content of another kind): `get` alone would take it for deleted. */
const isBoardValue = (value: unknown): boolean => value !== undefined && isPlainJson(value);

/** Takes out of a stored or sent board what no board holds. True when there was something. */
function dropBoardJunk(ydoc: Y.Doc): boolean {
  const { elements, board, files } = boardRoots(ydoc);
  const reactions = ydoc.getMap<unknown>('reactions');
  const junk: [Y.Map<unknown>, string][] = [];
  for (const key of elements.keys()) if (!isBoardShape(elements.get(key), key)) junk.push([elements as Y.Map<unknown>, key]);
  for (const map of [board, files, reactions]) for (const key of map.keys()) if (!isBoardValue(map.get(key))) junk.push([map, key]);
  if (junk.length > 0) ydoc.transact(() => junk.forEach(([map, key]) => map.delete(key)), BOARD_EDIT_ORIGIN);
  return junk.length > 0;
}

/** A reaction is one key, `<element>|<emoji>|<person>` (web/src/diagrams/reactionsModel.ts). A guest has only a name, which their browser gives. */
function isReactionOf(key: string, author: string): boolean {
  const person = key.split('|').slice(2).join('|');
  return person === author || (author.startsWith('guest:') && person.startsWith('guest:'));
}

/** Every shape of a new board that names an author is `author`'s, and so is every reaction. True when the board had to be changed for that. */
function signWholeBoard(ydoc: Y.Doc, author: string): boolean {
  let changed = dropBoardJunk(ydoc);
  const { elements } = boardRoots(ydoc);
  ydoc.transact(() => {
    for (const [key, el] of [...elements.entries()]) {
      const claims = Object.keys((el as { customData?: object }).customData ?? {});
      const signed = claims.some((name) => name.startsWith('folio')) ? signBoardElement(el, undefined, author) : el;
      if (signed === el) continue;
      elements.set(key, signed);
      changed = true;
    }
    const reactions = ydoc.getMap<unknown>('reactions');
    for (const key of [...reactions.keys()]) {
      if (isReactionOf(key, author)) continue;
      reactions.delete(key);
      changed = true;
    }
  }, BOARD_EDIT_ORIGIN);
  return changed;
}

/** signBoardElement for whatever the socket `conn` writes into an open board. What no board holds is taken out again. */
function signBoardWrites(ydoc: Y.Doc, conn: unknown, author: string): void {
  const { elements, board, files } = boardRoots(ydoc);
  const reactions = ydoc.getMap<unknown>('reactions');
  const sign = (event: Y.YMapEvent<ExcalidrawElement>, transaction: Y.Transaction) => {
    if (transaction.origin !== conn) return;
    const signed: [string, ExcalidrawElement | undefined][] = [];
    // `changes.keys`, not `keysChanged`: a write that lost against a concurrent one is not in it.
    for (const [key, change] of event.changes.keys) {
      const el = elements.get(key);
      if (!elements.has(key)) continue; // deleted
      const previous = isBoardShape(change.oldValue, key) ? change.oldValue : undefined;
      if (!isBoardShape(el, key)) {
        signed.push([key, previous]);
        continue;
      }
      const next = signBoardElement(el, previous, author);
      if (next !== el) signed.push([key, next]);
    }
    if (signed.length > 0) ydoc.transact(() => signed.forEach(([key, el]) => (el ? elements.set(key, el) : elements.delete(key))), BOARD_EDIT_ORIGIN);
  };
  const check = (event: Y.YMapEvent<unknown>, transaction: Y.Transaction) => {
    if (transaction.origin !== conn) return;
    const map = event.target;
    const refused = [...event.changes.keys].filter(([key, { oldValue }]) => {
      if (map === reactions && !isReactionOf(key, author)) return map.has(key) || isBoardValue(oldValue);
      return map.has(key) && !isBoardValue(map.get(key));
    });
    if (refused.length === 0) return;
    ydoc.transact(() => refused.forEach(([key, { oldValue }]) => (isBoardValue(oldValue) ? map.set(key, oldValue) : map.delete(key))), BOARD_EDIT_ORIGIN);
  };
  elements.observe(sign);
  board.observe(check);
  files.observe(check);
  reactions.observe(check);
  (conn as MinimalEmitter).on('close', () => {
    elements.unobserve(sign);
    board.unobserve(check);
    files.unobserve(check);
    reactions.unobserve(check);
  });
}

/** Monotonic, in-process tombstone versionNonce — see applyAgentBoardScene. Doesn't need to be globally unique, only to differ from whatever the element already held. */
let boardTombstoneNonce = 1;

/**
 * The write API `editBoardScene` applies inside a live room: upsert every
 * element the new scene carries (only when it actually differs — an
 * unchanged element emits zero Yjs ops, exactly like a table's cell), then
 * tombstone (never delete the key) every element the room still holds that
 * the new scene DOESN'T mention — spec: "mark with isDeleted: true those that
 * are not in the new scene". Deliberately NOT version-gated — see the section
 * comment for why a full-scene write always wins.
 *
 * Z-order: the room keeps it in each element's `index`, and a scene built on the
 * server (a sketch, a Confluence import, board_ops adding a shape) carries none
 * on some or all of its elements — so the missing ones are given keys from the
 * array order of the scene (withBoardIndexes), new elements landing on top.
 * An element that only changes because it got a key is written with a version
 * above the room's: with equal versions a peer may keep the element it holds
 * (the nonce decides), so a key written without raising the version might
 * never reach an open tab. It is compared WITHOUT the change counters, so
 * handing over the same scene again changes nothing in the room.
 */
function applyAgentBoardScene(roots: BoardRoots, scene: ExcalidrawScene): void {
  const given = new Map(scene.elements.map((e) => [e.id, e]));
  const elements = withBoardIndexes(scene.elements);
  const nextIds = new Set(elements.map((e) => e.id));
  for (const el of elements) {
    const cur = roots.elements.get(el.id);
    if (!cur) {
      roots.elements.set(el.id, el);
      continue;
    }
    const gotKey = given.get(el.id) !== el;
    if (!gotKey) {
      if (!deepEquals(cur, el)) roots.elements.set(el.id, el);
      continue;
    }
    if (deepEquals(elementContent(cur), elementContent(el))) continue;
    const version = Math.max(cur.version ?? 0, el.version ?? 0) + 1;
    roots.elements.set(el.id, { ...el, version, versionNonce: boardTombstoneNonce++ });
  }
  for (const key of [...roots.elements.keys()]) {
    if (nextIds.has(key)) continue;
    const cur = roots.elements.get(key);
    if (cur && !cur.isDeleted) {
      roots.elements.set(key, { ...cur, isDeleted: true, version: (cur.version ?? 0) + 1, versionNonce: boardTombstoneNonce++, updated: Date.now() });
    }
  }
  for (const [k, v] of boardAppStateEntries(scene.appState)) {
    if (!deepEquals(roots.board.get(k), v)) roots.board.set(k, v);
  }
  for (const [fid, f] of Object.entries(scene.files ?? {})) {
    if (!deepEquals(roots.files.get(fid), f)) roots.files.set(fid, f);
  }
}

/**
 * Makes the room hold exactly the board `file` says — the opposite of
 * reconcileBoardYDoc, which lets the room win wherever its element version is
 * higher. "Take the version from Git" (reconcileLiveRoomsAfterReset) cannot use
 * that gate: the user's edits since the last sync have pushed the room's
 * versions above the ones in the file Git holds, and a client that holds those
 * higher versions drops the lower ones it is sent (excalidraw's reconcileElements
 * keeps a local element whose version is higher). So an element is written
 * with a version ABOVE both sides — the one thing every client adopts — and
 * only when its content differs from the room's; a room element the file
 * does not have becomes a tombstone, like in applyAgentBoardScene. Board-level
 * fields follow the file, embedded images are added (they are immutable).
 *
 * The file is not touched: persistBoardDoc keeps it as it is for as long as
 * the room's scene is the file's scene, so these version counters reach Git
 * only together with the next real edit. Elements the file carries without an
 * `index` get one from the array order of the file (withBoardIndexes), like on
 * seeding; the file does not need them to be "the same scene" (see
 * boardSceneHasFileContent).
 */
function resetBoardYDoc(roots: BoardRoots, file: ExcalidrawScene): void {
  const inFile = new Set<string>();
  for (const el of withBoardIndexes(file.elements)) {
    inFile.add(el.id);
    const cur = roots.elements.get(el.id);
    if (!cur) {
      roots.elements.set(el.id, el);
      continue;
    }
    if (deepEquals(elementContent(cur), elementContent(el))) continue;
    roots.elements.set(el.id, { ...el, version: Math.max(cur.version ?? 0, el.version ?? 0) + 1, versionNonce: boardTombstoneNonce++ });
  }
  for (const [key, cur] of [...roots.elements.entries()]) {
    if (inFile.has(key) || cur.isDeleted) continue;
    roots.elements.set(key, { ...cur, isDeleted: true, version: (cur.version ?? 0) + 1, versionNonce: boardTombstoneNonce++, updated: Date.now() });
  }
  const fileFields = new Map(boardAppStateEntries(file.appState));
  for (const [k, v] of fileFields) {
    if (!deepEquals(roots.board.get(k), v)) roots.board.set(k, v);
  }
  for (const k of [...roots.board.keys()]) {
    if (fileFields.has(k)) continue;
    // A file without a background colour means white (boardSceneFromYDoc's default).
    if (k === 'viewBackgroundColor') roots.board.set(k, '#ffffff');
    else roots.board.delete(k);
  }
  for (const [fid, f] of Object.entries(file.files ?? {})) {
    if (!roots.files.has(fid)) roots.files.set(fid, f);
  }
}

/**
 * Element order of the room = z-order (server/boardOrder.ts): by `index`
 * (fractional), a bound text right after its container, ties by `id`.
 *
 * The room's Y.Map has no order of its own, so the elements are first put in id
 * order — the one deterministic order available — and orderBoardElements keeps
 * that order wherever indexes are missing or equal. A room whose elements all
 * carry an `index` (every scene put in a room since elements are given keys on
 * the way in) comes out as it always did, except that a bound text now follows
 * its container.
 */
function sortBoardElements(elements: ExcalidrawElement[]): ExcalidrawElement[] {
  return orderBoardElements([...elements].sort((a, b) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0)));
}

/** The live room as an ExcalidrawScene — includes tombstones, in z-order. Used by persistBoardDoc and by getLiveBoardScene. */
function boardSceneFromYDoc(ydoc: Y.Doc): ExcalidrawScene {
  const roots = boardRoots(ydoc);
  const elements = sortBoardElements([...roots.elements.values()]);
  const appState: Record<string, unknown> = { viewBackgroundColor: '#ffffff', ...roots.board.toJSON() };
  const files = roots.files.toJSON() as Record<string, unknown>;
  return { type: 'excalidraw', version: 2, source: 'folio-board', elements, appState, files };
}

/** Board-kind branch of bindState: restore the snapshot, seed a blank room from the file, or reconcile a resumed one against it (file wins, by version). */
async function bindBoardState(docName: string, ydoc: Y.Doc, entry: BoardEntry): Promise<boolean> {
  // A state kept by a closing save that could not store it (persistDoc, page not found) is newer than the stored one.
  const { kept } = takeKeptState(docName, entry.space, ydoc);
  const row = kept ? undefined : await loadSnapshotRow(docName).catch((err) => {
    // eslint-disable-next-line no-console
    console.error(`[collab] failed to load snapshot for board ${docName}:`, err);
    return undefined;
  });
  const snapshot = loadableState(docName, kept?.state ?? row?.snapshot);
  // yEngineFor, not the plain ESM `Y` import — see its doc comment up top.
  if (snapshot) yEngineFor(ydoc).applyUpdate(ydoc, snapshot);
  if (snapshot && snapshot === row?.snapshot) noteLoadedSnapshot(ydoc);
  // A snapshot carries the updates that waited in its room too (dropPendingUpdates).
  dropPendingUpdates(ydoc);
  dropBoardJunk(ydoc);

  let scene: ExcalidrawScene | undefined;
  let fileScene: string | undefined;
  try {
    const svg = await storage.readBoardSvg(docName);
    const payload = extractScenePayload(svg);
    fileScene = storage.boardSceneHash(payload);
    if (payload) scene = decodeScenePayload(payload);
  } catch (err) {
    // A file too large to read opens only with the room that wrote it: by the hash of its last save, or, for a state stored
    // without one, by what the room would write. Nobody may edit, and then replace, a drawing they do not see.
    const own = () => [...(kept?.fileHashes ?? []), row?.fileBodySha256, storage.boardSceneHash(encodeScenePayload(boardSceneFromYDoc(ydoc)))];
    if (err instanceof SceneTooLargeError && !own().includes(fileScene)) throw err;
    // eslint-disable-next-line no-console
    console.error(`[collab] failed to read board ${docName} for seeding:`, err);
  }
  if (fileScene) roomFileHashes.set(ydoc, fileScene);

  const roots = boardRoots(ydoc);
  const blank = roots.elements.size === 0 && roots.board.size === 0 && roots.files.size === 0;

  if (blank) {
    // No payload: leave the room empty, deliberately not an error — a brand
    // new board (created, never drawn on) has no embedded scene at all yet.
    if (!scene) return false;
    const seededScene = scene;
    ydoc.transact(() => seedBoardYDoc(roots, seededScene), BOARD_SEED_ORIGIN);
    await storeSnapshot(docName, ydoc, { marker: fileScene }).catch((err) => {
      // eslint-disable-next-line no-console
      console.error(`[collab] failed to store initial snapshot for board ${docName}:`, err);
    });
    return false;
  }

  // Resumed from a stored snapshot: the file may have moved on independently
  // (server down, external edit, restore-to-sha) while nothing was live to
  // see it as a Yjs update — reconcile it in, by version, same idea as the
  // doc-kind branch's own "file changed while server was down" diff-apply.
  if (scene) {
    const reconciledScene = scene;
    ydoc.transact(() => reconcileBoardYDoc(roots, reconciledScene), BOARD_SEED_ORIGIN);
  }
  // The kept state is written out as soon as the writer exists.
  return !!kept;
}

/** Number of live (non-tombstoned) elements in a board file, or null when unreadable/no payload — mirrors storage.ts's own excalidrawLiveElementCount, used only by persistBoardDoc's seatbelt below. */
function boardLiveElementCount(svg: string): number | null {
  try {
    const payload = extractScenePayload(svg);
    if (!payload) return null;
    return decodeScenePayload(payload).elements.filter((e) => !e.isDeleted).length;
  } catch (err) {
    rethrowRefusal(err);
    return null;
  }
}

/**
 * True when the board file `svg` already holds what `scene` (the room) holds:
 * the same live elements, in the same order, with the same content, and the
 * same scene-level fields. What it deliberately ignores: the change counters and
 * timestamps of an element (version, versionNonce, updated), tombstones, and
 * embedded images — a room that only differs in those has nothing the file
 * lacks. False for a file it cannot read as a scene (a new board's bare
 * skeleton included), and for one whose elements merely sit in another order:
 * that is still rewritten, which puts them back in z-order.
 *
 * Two things are deliberately NOT a difference: the `index` strings (what
 * counts is which element sits above which, not what the keys are called), and
 * where a bound text sits (the file's list is compared with every bound text
 * moved to its container, as the room's list already has). That is what keeps a
 * board written before elements got keys (no `index`, a label under its box)
 * from being rewritten just because it was opened or "taken from Git": it
 * differs from its room only in those two ways, and the next real edit puts
 * them right. The order of everything else is still compared as the file has it.
 */
function boardSceneHasFileContent(scene: ExcalidrawScene, svg: string): boolean {
  let file: ExcalidrawScene;
  try {
    const payload = extractScenePayload(svg);
    if (!payload) return false;
    file = decodeScenePayload(payload);
  } catch {
    return false;
  }
  const live = (elements: ExcalidrawElement[]): Record<string, unknown>[] =>
    placeBoundTexts(elements.filter((e) => !e.isDeleted)).map((el) => {
      const content = elementContent(el);
      delete content.index;
      return content;
    });
  if (!deepEquals(live(scene.elements), live(file.elements))) return false;
  return deepEquals({ viewBackgroundColor: '#ffffff', ...Object.fromEntries(boardAppStateEntries(file.appState)) }, scene.appState);
}

/** Boards whose last save left the file holding what the room holds, with its hash: only then may the state be spooled. */
const boardsOnFile = new WeakMap<Y.Doc, { hash: string; written: boolean }>();

/**
 * Board-kind branch of persistDoc: persists the room's scene (including tombstones,
 * in z-order: boardOrder.ts) with the blank-overwrite guard active (never `force`).
 *
 * Round-8 seatbelt, board-shaped: exactly the doc branch's OWN rule (refuse
 * only when the write would SHRINK on-disk content AND this process never
 * confirmed the room fully seeded) — not an unconditional "must be seeded"
 * gate. A room this process built via bindState directly (the pattern every
 * collab test in this codebase uses, never going through ensureDocSeeded)
 * must still be able to persist a legitimate, non-shrinking write; only a
 * write that would LOSE live elements from an unconfirmed room is refused —
 * the exact signature of the cold-doc race (an edit landing before bindState
 * could restore the real content).
 *
 * `entryHint` (see persistDoc): a file there that is another page's now, or has conflict markers, is an error and not a
 * refusal, so the caller keeps the room state.
 */
async function persistBoardDoc(docName: string, ydoc: Y.Doc, entry: BoardEntry, entryHint?: storage.PageIndexEntry): Promise<void> {
  boardsOnFile.delete(ydoc);
  if (superseded(docName, ydoc)) return;
  // The same rule as for documents and tables (persistInOrder): while a reset or a sync merge rewrites the files of the
  // space, an open room waits and a closing room stores only its snapshot. Otherwise its old scene lands on the new
  // file, and resetStoredBoardAfterReset then takes it for the file from Git.
  const pause = pausedSpaces.get(entry.space);
  if (pause) {
    if (!(shuttingDown || closingDocs.has(ydoc))) {
      pause.refused.add(docName);
      return;
    }
    if (pause.resume) pause.closed.set(docName, ydoc);
    try {
      if (!(await storeSnapshot(docName, ydoc))) {
        yieldToNewerRoom(docName, ydoc);
        return;
      }
      if (!superseded(docName, ydoc)) forgetKeptState(docName);
    } catch (err) {
      if (superseded(docName, ydoc)) return;
      // eslint-disable-next-line no-console
      console.error(`[collab] failed to store the snapshot of board ${docName}, closing during a pause; keeping its state in memory:`, err);
      keepState(docName, ydoc);
    }
    return;
  }
  const onDisk = await storage.readBoardSvg(docName, entryHint).catch(unlessRefused(''));
  if (superseded(docName, ydoc)) return;
  const scene = boardSceneFromYDoc(ydoc);
  const newLiveCount = scene.elements.filter((e) => !e.isDeleted).length;
  if (!isBoardYDocSeeded(docName)) {
    const onDiskLiveCount = boardLiveElementCount(onDisk);
    if (onDiskLiveCount !== null && newLiveCount < onDiskLiveCount) {
      // eslint-disable-next-line no-console
      console.error(
        `[collab] BOARD SEATBELT: refusing to persist board ${docName} — new scene has ${newLiveCount} live element(s), ` +
          `fewer than the ${onDiskLiveCount} currently on disk, and this room was never confirmed fully seeded from its ` +
          'persisted state. This is the exact signature of the cold-doc race (an edit landing before bindState could ' +
          'restore the real content) — refusing the write to avoid clobbering real data.',
      );
      dropRefusedKeptState(docName, ydoc);
      return;
    }
  }
  if (GIT_CONFLICT_MARKER_RE.test(onDisk)) {
    // eslint-disable-next-line no-console
    console.error(`[collab] refusing to persist board ${docName}: its file has unresolved git conflict markers.`);
    if (entryHint) throw new Error(`board ${docName} has unresolved git conflict markers`);
    dropRefusedKeptState(docName, ydoc);
    return;
  }
  if (boardSceneHasFileContent(scene, onDisk)) {
    // Nothing to write: the file already says what the room says. This is what
    // keeps the file byte-for-byte the one Git holds after "Take the version
    // from Git" (resetBoardYDoc raised the room's version counters above the
    // file's) until somebody really edits the board. The snapshot still follows
    // the room, so a reopened room starts from the same versions.
    if (superseded(docName, ydoc)) return;
    const marker = storage.boardSceneHash(extractScenePayload(onDisk));
    roomFileHashes.set(ydoc, marker);
    boardsOnFile.set(ydoc, { hash: marker, written: false });
    if (indexBehind.has(ydoc)) {
      await storage.indexBoardWrite(entry);
      indexBehind.delete(ydoc);
    }
    if (!(await storeSnapshot(docName, ydoc, { marker }))) {
      yieldToNewerRoom(docName, ydoc);
      return;
    }
    if (superseded(docName, ydoc)) return;
    forgetKeptState(docName);
    return;
  }
  if (superseded(docName, ydoc)) return;
  const svg = renderSceneSvg(scene);
  const marker = storage.boardSceneHash(extractScenePayload(svg));
  // Before the snapshot step: if that fails, the retry finds the file already written and would not report it.
  const fileWritten = () => {
    roomFileHashes.set(ydoc, marker);
    boardsOnFile.set(ydoc, { hash: marker, written: true });
    gitSync.noteActivity(entry.space);
  };
  try {
    await storage.writeRoomBoardSvg(docName, svg, roomFileHashes.get(ydoc), entryHint);
  } catch (err) {
    if (err instanceof storage.FileWrittenError) {
      fileWritten();
      if (owesIndex(err, docName)) indexBehind.add(ydoc);
    }
    // Not a refusal: the disk or the database failed, a transient 5xx (e.g. 503 pageSaving), or the remembered path is another page's. persistDoc stores the snapshot.
    if (!(err instanceof HttpError) || err.status >= 500 || (entryHint && err.status === 409)) throw err;
    // eslint-disable-next-line no-console
    console.error(`[collab] board ${docName} write refused:`, err instanceof Error ? err.message : err);
    dropRefusedKeptState(docName, ydoc);
    return;
  }
  fileWritten();
  indexBehind.delete(ydoc);
  if (!(await storeSnapshot(docName, ydoc, { marker }))) {
    yieldToNewerRoom(docName, ydoc);
    return;
  }
  // Superseded while it ran: the kept state belongs to the newer room now.
  if (superseded(docName, ydoc)) return;
  forgetKeptState(docName);
}

/**
 * True when page `id` has a live board room open — the board analogue of
 * isDocLive (deliberately NOT gated on isBoardYDocSeeded: an incoming EDIT
 * landing on a room this process hasn't finished seeding yet is fine — same
 * as applyMarkdownUpdate/editDocBody for docs — the risk is handled entirely
 * at the PERSIST layer, by persistBoardDoc's own seatbelt above).
 */
export function isLiveBoard(id: string): boolean {
  return docs.has(id);
}

/**
 * The live scene for a board page, or undefined when no room is open for it
 * — the board analogue of getLiveTable/getLiveText. read_page (MCP) consults
 * this before falling back to disk.
 */
export function getLiveBoardScene(id: string): ExcalidrawScene | undefined {
  const ydoc = docs.get(id);
  if (!ydoc) return undefined;
  return boardSceneFromYDoc(ydoc);
}

/**
 * ==== The write API create_board/update_board/board_ops (MCP) and the
 * legacy PUT{svg} route call — this signature is the contract. ====
 *
 *   editBoardScene(id: string, scene: ExcalidrawScene, author?: string): Promise<PageMeta>
 *
 * Live room open -> one Yjs transaction: upsert every element the new scene
 * carries, tombstone every element the room holds that the new scene no
 * longer mentions (spec: "an update is mandatory when an agent has made one" — every
 * open tab sees this the instant the transaction commits, via the room's
 * normal update broadcast). No live room -> straight to storage.writeBoardSvg
 * (never `force` — see the section comment).
 *
 * The blank-overwrite guard applies identically on both paths: an agent (or
 * a legacy PUT) handing over a scene with zero live elements while the
 * current scene (room or file) has some is refused with the same message
 * writeBoardSvg's own guard uses — never silently wipes a board.
 *
 * `author`: who sends the scene, when it comes from outside. Omit it for content of the server's own (a restore).
 */
export async function editBoardScene(id: string, scene: ExcalidrawScene, author?: string): Promise<PageMeta> {
  const ydoc = docs.get(id);
  if (ydoc) {
    const entry = await storage.getEntry(id);
    if (!isBoardEntry(entry)) throw badRequest('page is not a board');
    const roots = boardRoots(ydoc);
    const nextHasLive = scene.elements.some((e) => !e.isDeleted);
    if (!nextHasLive && boardHasLiveElements(roots)) {
      throw badRequest('empty scene over a non-empty board; reload the board');
    }
    const signed = author === undefined ? scene : signBoardScene(scene, roots.elements, author);
    ydoc.transact(() => applyAgentBoardScene(roots, signed), BOARD_EDIT_ORIGIN);
    await flushDoc(id); // synchronous durability for the caller's response, same spirit as editDocBody/patchEntryContent
    return storage.toPageMeta(await storage.requireEntry(id));
  }
  return writeClosedBoard(id, renderSceneSvg(scene), false, author);
}

/** signBoardScene for a board file; the picture stays as it was sent. */
function signBoardSvg(svg: string, currentSvg: string, author: string): string {
  const sceneOf = (text: string) => {
    const payload = extractScenePayload(text);
    try {
      const scene = payload && decodeScenePayload(payload);
      return scene && Array.isArray(scene.elements) ? { payload, scene } : undefined;
    } catch {
      return undefined; // no room can read such a scene either, so it brings no shape
    }
  };
  const next = sceneOf(svg);
  if (!next) return svg;
  const current = new Map(sceneOf(currentSvg)?.scene.elements.map((el) => [el.id, el]));
  // With the marker: the payload alone may stand in the file a second time, before the place it is read from.
  const start = '<!-- payload-start -->';
  return svg.replace(start + next.payload, () => start + encodeScenePayload(signBoardScene(next.scene, current, author)));
}

/** A board may open while the direct SVG replacement waits in the file queue. */
export async function writeClosedBoard(id: string, svg: string, force = false, author?: string): Promise<PageMeta> {
  await roomSettled(id);
  const next = author === undefined ? svg : signBoardSvg(svg, await storage.readBoardSvg(id), author);
  return storage.writeBoardSvg(id, next, force, () => {
    if (isLiveBoard(id) || closingRooms.has(id)) throw pageSaving();
  });
}

/**
 * THE DOUBLING fix: re-seeding a FRESH Y.Doc from the file on every restart
 * (tsx watch restarts constantly in dev) gave the seed insert NEW CRDT
 * operation identity each time. A client that held the page open across the
 * restart still has its OWN copy of the OLD identity's insert ops; on
 * reconnect, Yjs has no way to know the two inserts represent "the same"
 * text — they're structurally independent edits from its point of view — so
 * they merge as two real edits: body+body.
 *
 * Fix: restore the doc's ACTUAL prior state (Y.applyUpdate from a stored
 * snapshot) so identity survives a restart — a reconnecting client merges
 * into the SAME ops, not a parallel copy. Only fall back to reseeding from
 * the file for a doc that's never had a snapshot at all, and in that case
 * store the resulting snapshot immediately, closing the restart window for
 * this doc from that point on.
 */
export async function bindState(docName: string, ydoc: Y.Doc): Promise<void> {
  try {
    await bindStateInner(docName, ydoc);
  } catch (err) {
    dropUnboundRoom(docName, ydoc);
    throw err;
  }
}

/**
 * A room whose open failed (a load error) must not stay: y-websocket registers a room it creates itself (a connection in
 * a close/connect race) before binding it and does not look at the result, so the room would stay in `docs`, empty,
 * unseeded and with no writer, and the page would count as open. Its connections are dropped, so the clients reconnect
 * and open the page again. Rooms ensureDocSeeded creates are dropped there as well; this is for the others.
 */
function dropUnboundRoom(docName: string, ydoc: Y.Doc): void {
  if (docs.get(docName) !== ydoc) return;
  docs.delete(docName);
  if (seededDocs.get(docName) === ydoc) seededDocs.delete(docName);
  // Removed from the room first, so y-websocket's close handler does not treat the room as one that just emptied (and drop a newer one of the same name).
  const conns = (ydoc as unknown as { conns?: Map<{ close: () => void }, unknown> }).conns;
  for (const conn of [...(conns?.keys() ?? [])]) {
    conns!.delete(conn);
    try {
      conn.close();
    } catch {
      // already closed
    }
  }
  ydoc.destroy();
}

async function bindStateInner(docName: string, ydoc: Y.Doc): Promise<void> {
  // Capture the fence and lease generations BEFORE the first await: a fence mid-open drops this room instead of
  // registering a writer or adopting a snapshot under a later lease generation (spec §5.3).
  const startFenceGen = collabFenceGeneration;
  const leaseGeneration = cluster.getHeldLease()?.generation;
  if (cluster.isClusterMode() && leaseGeneration === undefined) throw pageSaving();
  const checkNotFenced = () => {
    if (startFenceGen !== collabFenceGeneration) throw pageSaving();
  };
  return cluster.withLeaseGeneration(leaseGeneration, async () => {
    // A room still in its final save: loading now could read the row before its last snapshot step.
    // After the wait runs out its state is kept in memory, and this open resumes that instead.
    await closingRoomSaved(docName);
    checkNotFenced();
    // After the wait, not before it: the wait must start at once (its timer), and a room of this page that is closing has
    // an older number whatever happens. A page has one room at a time, so the opens cannot swap places.
    roomEpochs.set(ydoc, await nextRoomEpoch());
    checkNotFenced();
    const entry = await storage.getEntry(docName);
    checkNotFenced();
    if (entry) roomSpaces.set(ydoc, entry.space);
    await rememberGuest(docName);
    checkNotFenced();
    if (entry) {
      roomEntries.set(ydoc, entry);
      await resumeSpooled(entry);
      checkNotFenced();
    }
    const ytext = ydoc.getText('content');
    let snapshotAheadOfFile = false;

    if (isTableEntry(entry)) {
      // Round 26 table branch. Same three guarantees as the doc branch below —
      // awaited seeding, snapshot-first restore, file-wins reconciliation — but
      // over the structured Y.Doc, and reconciling BY KEY (spec §6 rule 4).
      snapshotAheadOfFile = await bindTableState(docName, ydoc, entry);
      checkNotFenced();
    } else if (isBoardEntry(entry)) {
      // Round 29 board branch — see the "BOARD COLLAB" section below.
      snapshotAheadOfFile = await bindBoardState(docName, ydoc, entry);
      checkNotFenced();
    } else if (entry && entry.kind === 'doc') {
      const { kept, fromClosed } = takeKeptState(docName, entry.space, ydoc);
      // A load error fails the open (ensureDocSeeded drops the room): seeding from the file would overwrite a newer stored state.
      const row = kept ? undefined : await loadSnapshotRow(docName);
      checkNotFenced();
      const snapshot = loadableState(docName, kept?.state ?? row?.snapshot);

      if (snapshot) {
        // yEngineFor, not the plain ESM `Y` import directly — see its doc comment up top.
        // Applying via the WRONG copy silently corrupts the doc (length bookkeeping
        // updates, but toString() reads back empty or duplicated).
        yEngineFor(ydoc).applyUpdate(ydoc, snapshot);
        if (snapshot === row?.snapshot) noteLoadedSnapshot(ydoc);
        dropPendingUpdates(ydoc);
        const hadCarriageReturns = ytext.toString().includes('\r');
        stripCarriageReturns(ytext);
        // Stored once the writer exists (below): the cleaned text goes to the snapshot and the file.
        if (hadCarriageReturns) snapshotAheadOfFile = true;
        // An unreadable file is NOT an empty or an index-cached one: the
        // reconcile below would replace the restored text with whatever stood in
        // for it. Nothing is reconciled until the file can be read.
        const rawFileBody = await storage.readFreshDocBody(docName).catch((err) => {
          // eslint-disable-next-line no-console
          console.error(`[collab] could not read the file of ${docName} on open; keeping the stored room state:`, err);
          return undefined;
        });
        checkNotFenced();
        const fileBody = rawFileBody === undefined ? undefined : normalizeEol(rawFileBody);
        // Compared with the final newline aside on both sides (docFileBody), not as
        // raw text: a file may lack it (Folio keeps that), and so may the Y.Text. A page
        // typed to the end without a final "\n" has a file that is "different" by
        // that one character on every resume; the whole-body replace below would
        // then delete and reinsert every character under new CRDT identity — and a
        // client that kept typing on top of the old characters (an offline-created
        // page connecting its own doc for the first time is exactly that) merges the
        // replacement in next to its edits: the doubling, from a difference that
        // was never real.
        if (fileBody !== undefined) {
          const fileMoved = storage.docFileBody(fileBody) !== storage.docFileBody(ytext.toString());
          const fileHash = docHash(fileBody);
          roomFileHashes.set(ydoc, fileHash);
          // A kept state is not in the row: it is newer than a file that is the room's own (hashes it kept), and a file
          // equal to its text is adopted below, without a replace.
          const ownKept = !!kept && (fromClosed || kept.fileHashes.includes(fileHash));
          const ownMarker = !kept && fileHash === row?.fileBodySha256;
          // Also when the marker matches: a pending hash still in the row means that write's index update is owed.
          const ownPending = !kept && fileHash === row?.pendingFileSha256;
          if (ownPending) await promoteOpenedPending(docName, ydoc, fileHash, () => storage.patchEntryContent(entry, fileBody));
          if (ownKept && !fileMoved && !indexBehind.has(ydoc)) {
            // The file already holds the kept text: store it now, so the state leaves memory.
            await adoptOpenedFile(docName, ydoc, fileHash);
          } else if (ownMarker || ownPending || ownKept) {
            // The row may not know this file as the room's own: the next snapshot step records it, or a save cut after
            // that step leaves a file that reads as an outside edit. Not after a pause: that file may be the merge's.
            if (ownKept && !fromClosed) unmarkedWrites.set(ydoc, fileHash);
            if (fileMoved) {
              // The snapshot is newer than the file (the file still holds exactly what
              // this room last wrote): keep it, and write it out as soon as the writer exists.
              // eslint-disable-next-line no-console
              console.warn(`[collab] ${docName}: stored room state is newer than its file; keeping it and rewriting the file`);
              snapshotAheadOfFile = true;
            } else if (indexBehind.has(ydoc)) {
              // The writer's save redoes the index update that is owed.
              snapshotAheadOfFile = true;
            }
          } else {
            if (fileMoved) {
              await backupRoomText(docName, 'file changed while the room was closed', ytext.toString(), ydoc);
              checkNotFenced();
              // The file changed while the server was down (external edit, git pull/merge
              // applied straight to disk while nothing was live to see it as a Yjs update).
              // Apply the difference as a REAL EDIT on top of the restored doc — never a
              // reseed — so a concurrently-reconnecting client's ops still merge with this
              // correctly, the same as with any other live edit. Simplest correct approach
              // is a whole-body replace; a real text-diff would be gentler on any
              // concurrent cursors/selections but isn't needed for correctness — an
              // acceptable follow-up, not a gap in this fix.
              ydoc.transact(() => {
                ytext.delete(0, ytext.length);
                ytext.insert(0, fileBody);
              });
            }
            // Not a file this room wrote: adopt it.
            await adoptOpenedFile(docName, ydoc, fileHash);
          }
        }
      } else if (ytext.length === 0) {
        // An unreadable file fails the open: the index's copy of the body is not the page (no comments, no directives).
        const body = normalizeEol(await storage.readFreshDocBody(docName));
        checkNotFenced();
        // Re-check length: bindState is async, and a concurrent update could have raced ahead of us.
        if (ytext.length === 0 && body) {
          ydoc.transact(() => ytext.insert(0, body));
        }
        await adoptOpenedFile(docName, ydoc, docHash(body));
      }
    }

    checkNotFenced();

    // A failed write is retried — with a growing pause — instead of waiting for
    // the next keystroke, which may never come. Only while THIS room is the open
    // one: a closed room's retry would write its old state over a newer room's
    // file and snapshot, or over a fresh git pull. A closed room needs no retry —
    // its snapshot was stored before the file step, so the next open recognizes
    // the file as its own write, resumes the snapshot and rewrites the file (snapshotAheadOfFile).
    let failures = 0;
    let retryTimer: ReturnType<typeof setTimeout> | undefined;
    const writer = createDebouncedWriter(async () => {
      if (retryTimer) {
        clearTimeout(retryTimer);
        retryTimers.delete(retryTimer);
      }
      retryTimer = undefined;
      if (startFenceGen !== collabFenceGeneration) return;
      const ok = await cluster.withLeaseGeneration(leaseGeneration, () => persistDoc(docName, ydoc));
      if (ok) {
        failures = 0;
        return;
      }
      // Held back by a pause (a reset or a sync merge): no failure, no retry timer; the pause's end reschedules the writer.
      if (refusedByPause.delete(ydoc)) return;
      failures += 1;
      if (failures > PERSIST_MAX_RETRIES) {
        // eslint-disable-next-line no-console
        console.error(`[collab] giving up writing page ${docName} after ${failures} attempts; the next edit or the room's close retries it`);
        // The next edit starts a fresh round of attempts.
        failures = 0;
        return;
      }
      if (startFenceGen !== collabFenceGeneration || !isOpenRoom(docName, ydoc)) return;
      const timer = setTimeout(() => {
        retryTimers.delete(timer);
        retryTimer = undefined;
        if (startFenceGen === collabFenceGeneration && isOpenRoom(docName, ydoc)) writer.schedule();
      }, Math.min(persistRetryBaseMs * 2 ** (failures - 1), PERSIST_RETRY_MAX_MS));
      timer.unref?.();
      retryTimer = timer;
      retryTimers.add(timer);
    }, WRITE_DEBOUNCE_MS);
    writers.set(docName, writer);
    roomWriters.set(ydoc, writer);
    if (entry) writerSpaces.set(writer, entry.space);
    ydoc.on('update', () => writer.schedule());
    if (snapshotAheadOfFile) writer.schedule();
  });
}

/** Every pending persist retry timer of every room: a fence clears them all at once. */
const retryTimers = new Set<ReturnType<typeof setTimeout>>();

/** True while `ydoc` is the room y-websocket serves for `docName` — not one already closed (and maybe replaced). */
function isOpenRoom(docName: string, ydoc: Y.Doc): boolean {
  return docs.get(docName) === ydoc;
}

/** Retry cadence for a failed doc write-back (persistDoc returned false). */
let persistRetryBaseMs = 2_000;
/** Tests only. */
export function setPersistRetryBaseMsForTests(ms: number): void {
  persistRetryBaseMs = ms;
}
const PERSIST_RETRY_MAX_MS = 60_000;
const PERSIST_MAX_RETRIES = 8;

/**
 * Flushes the debounced writer immediately, which — since it's the SAME
 * closure bindState armed above — already covers storing the snapshot too;
 * no separate snapshot-store call is needed here.
 */
async function writeState(docName: string, ydoc: Y.Doc): Promise<void> {
  // Read before any await: y-websocket has already dropped the room, and a reopen may soon register its own writer.
  const writer = writers.get(docName);
  closingDocs.add(ydoc);
  closingRoomDocs.set(docName, ydoc);
  // settle: a flush queued on this writer meanwhile (flushAll, a slug rename) also runs before the room is gone.
  const done = writer ? writer.flush().then(() => writer.settle()) : Promise.resolve();
  const waited = done.catch(() => undefined);
  closingRooms.set(docName, waited);
  try {
    await done;
  } finally {
    // A reopen is a fresh WSSharedDoc with its own writer and seeded flag: only this room's go.
    if (writers.get(docName) === writer) writers.delete(docName);
    if (seededDocs.get(docName) === ydoc) seededDocs.delete(docName);
    if (closingRooms.get(docName) === waited) closingRooms.delete(docName);
    if (closingRoomDocs.get(docName) === ydoc) closingRoomDocs.delete(docName);
    // A closed room is no longer held back: its text is in the snapshot and the backup, and the file wins when it opens.
    if (unmergedRooms.get(docName)?.room === ydoc) unmergedRooms.delete(docName);
  }
}

/** Registers the persistence hooks with y-websocket. Call once at server boot. In cluster mode pruning starts on acquisition. */
export function initCollab(opts: { startPruning?: boolean } = {}): void {
  setPersistence({ bindState, writeState });
  if (opts.startPruning ?? true) startBackupPruning();
}

let pruningTimer: ReturnType<typeof setInterval> | undefined;

/**
 * page_text_backups is pruned per page on insert; a page nobody touches again keeps its rows, so everything past
 * retention also goes at start and daily. Idempotent.
 */
export function startBackupPruning(): void {
  if (pruningTimer) return;
  void pruneTextBackups();
  pruningTimer = setInterval(() => {
    void pruneTextBackups();
    void settleRoomSpool();
  }, 24 * 60 * 60 * 1000).unref();
}

/** Idempotent. */
export function stopBackupPruning(): void {
  if (pruningTimer) clearInterval(pruningTimer);
  pruningTimer = undefined;
}

// Freeze inbound edits before the final flush. Leave the documents and
// connections in place until persistence finishes and the sockets close.
export function stopRoomInput(): void {
  for (const doc of docs.values()) {
    const conns = (doc as unknown as { conns?: Map<{ removeAllListeners(event: 'message'): void }, unknown> }).conns;
    for (const conn of conns?.keys() ?? []) conn.removeAllListeners('message');
  }
}

type ClosableConn = { close: (code?: number) => void; terminate?: () => void };

function detachAndClose(ydoc: Y.Doc, immediate: boolean): void {
  // Out of the room first: y-websocket's close handler then never calls writeState, nor drops a later room of that name.
  const conns = (ydoc as unknown as { conns?: Map<ClosableConn, unknown> }).conns;
  for (const conn of [...(conns?.keys() ?? [])]) {
    conns!.delete(conn);
    try {
      conn.close(1012);
    } catch {
      // already closed
    }
    if (immediate) conn.terminate?.();
    else setTimeout(() => conn.terminate?.(), 1_500).unref();
  }
}

/**
 * Cluster fence (server/cluster): every room is dropped at once, with no save of any kind. The rooms' state is in
 * ydoc_state already (a save that did not reach it is the new leader's to redo from the file and snapshot it finds);
 * NEVER a file write, and ydoc_state is neither written nor deleted.
 */
/** Bumped on every cluster fence so an in-flight bindStateInner never registers a writer after the fence. */
let collabFenceGeneration = 0;

export function fenceAllRooms(): void {
  collabFenceGeneration += 1;
  for (const w of writers.values()) w.cancel();
  for (const t of retryTimers) clearTimeout(t);
  retryTimers.clear();
  if (keptRetryTimer) clearTimeout(keptRetryTimer);
  keptRetryTimer = undefined;
  const rooms = new Set<Y.Doc>([...docs.values(), ...closingRoomDocs.values(), ...[...closedHolds.values()].map((h) => h.room)]);
  for (const ydoc of rooms) supersededRooms.add(ydoc);
  for (const [docName, ydoc] of [...docs.entries()]) {
    detachAndClose(ydoc, true);
    docs.delete(docName);
    ydoc.destroy();
  }
  for (const hold of closedHolds.values()) hold.resolve();
  clearRoomMaps();
  shuttingDown = false;
}

/**
 * Handover drain, after flushAll + settleForShutdown: the rooms are saved; their sockets close (1012, clients reconnect
 * to the new leader) and the maps are emptied. `shuttingDown` goes back off so this pod can open rooms again if it
 * ever leads again (a failed canary).
 */
export function clearRoomsAfterFlush(): void {
  collabFenceGeneration++;
  for (const w of writers.values()) w.cancel();
  for (const t of retryTimers) clearTimeout(t);
  retryTimers.clear();
  for (const [docName, ydoc] of [...docs.entries()]) {
    supersededRooms.add(ydoc);
    detachAndClose(ydoc, false);
    docs.delete(docName);
    ydoc.destroy();
  }
  for (const hold of closedHolds.values()) hold.resolve();
  clearRoomMaps();
  shuttingDown = false;
}

function clearRoomMaps(): void {
  closedHolds.clear();
  writers.clear();
  seededDocs.clear();
  seedingPromises.clear();
  unstoredStates.clear();
  // Only what this process knows of them: the entries on disk are for the next one, or for the next leader.
  spooledIds.clear();
  unmergedRooms.clear();
  closingRooms.clear();
  closingRoomDocs.clear();
  pausedSpaces.clear();
  abortPausedSpaceWaits();
}

/** Open rooms right now (tests, probes). */
export function openRoomCount(): number {
  return docs.size;
}

/** Deletes every page_text_backups row older than the retention period. Never throws. */
export async function pruneTextBackups(): Promise<void> {
  try {
    await query('DELETE FROM page_text_backups WHERE created_at < now() - $1::interval', [BACKUP_RETENTION]);
  } catch (err) {
    // eslint-disable-next-line no-console
    console.error('[collab] failed to prune old page text backups:', err);
  }
}

/**
 * server/gitSync.ts's resetSpaceToRemote ("Take the version from Git") rewrites a
 * space's files straight to disk, outside any Y.Doc. For every page whose file
 * the reset changed and whose room is OPEN right now, this brings the room up
 * to the file as a REAL EDIT — the same "file wins" step bindState runs when it
 * resumes from a snapshot — so connected clients get it as an ordinary update.
 *
 * Deliberately NOT dropping ydoc_state or force-closing the room: a fresh seed
 * mints new CRDT identity, and a client reconnecting with its old doc would
 * merge both copies — THE DOUBLING (see bindState). Pages with no open room
 * need nothing here: their next bindState reconciles snapshot against file —
 * except a board, whose reconcile is by element version and so would keep the
 * discarded local scene (resetStoredBoardAfterReset).
 *
 * A board is not reconciled but RESET (resetBoardYDoc): by version the room
 * would keep every element the user edited since the last sync, because those
 * versions are higher than the ones in the file from Git, and an open canvas
 * would keep them too. The file stays as the reset wrote it.
 *
 * A pending debounced write is cancelled first — it holds pre-reset text and
 * would put it straight back on disk. resetSpaceToRemote flushes every writer
 * BEFORE the reset, so nothing typed earlier is lost (it lands in the backup
 * branch). The reconcile edit re-arms the writer, which then writes the file's
 * own content back: a no-op on disk.
 */
export async function reconcileLiveRoomsAfterReset(pageIds: readonly string[]): Promise<void> {
  for (const id of pageIds) {
    const ydoc = docs.get(id);
    if (!ydoc) {
      await resetStoredBoardAfterReset(id);
      continue;
    }
    writers.get(id)?.cancel();
    // The room is brought to the file from Git: a merge held back from it is moot.
    if (unmergedRooms.get(id)?.room === ydoc) unmergedRooms.delete(id);
    try {
      const entry = await storage.getEntry(id);
      if (isTableEntry(entry)) {
        const { doc: parsed } = await readTableFileState(entry);
        if (parsed) ydoc.transact(() => reconcileTableYDoc(ydoc, parsed), TABLE_SEED_ORIGIN);
      } else if (isBoardEntry(entry)) {
        const scene = await readBoardFileScene(id);
        if (scene) {
          ydoc.transact(() => resetBoardYDoc(boardRoots(ydoc), scene), BOARD_SEED_ORIGIN);
          // Not waiting for the debounce: the room's new state goes into the snapshot now, so a restart right after the reset cannot bring the discarded scene back.
          await writers.get(id)?.flush();
        }
      } else if (entry && entry.kind === 'doc') {
        const body = normalizeEol(await storage.readFreshDocBody(id));
        const ytext = ydoc.getText('content');
        if (body !== ytext.toString()) {
          const before = ytext.toString();
          ydoc.transact(() => {
            ytext.delete(0, ytext.length);
            ytext.insert(0, body);
          });
          await backupRoomText(id, 'reset to the version from Git', before, ydoc);
        }
      }
    } catch (err) {
      // eslint-disable-next-line no-console
      console.error(`[collab] failed to reconcile live room ${id} after reset-to-remote:`, err);
    }
  }
}

/** The scene embedded in board `id`'s file, or undefined when the file has none (a bare new board) or cannot be read. */
async function readBoardFileScene(id: string): Promise<ExcalidrawScene | undefined> {
  const payload = extractScenePayload(await storage.readBoardSvg(id));
  return payload ? decodeScenePayload(payload) : undefined;
}

/**
 * The reset's counterpart for a board nobody has open. Its stored room state is
 * what the next open resumes from, and bindBoardState lets that state win over
 * the file wherever its element versions are higher — exactly the discarded
 * local edits. So the stored state gets the same resetBoardYDoc a live room
 * would have got: loaded into a scratch doc (the CRDT history stays, nothing is
 * re-seeded), brought to the file, stored again. A board without stored state
 * needs nothing: it is seeded from the file when opened. A doc or table is not
 * touched — their reconcile on open already follows the file.
 */
async function resetStoredBoardAfterReset(id: string): Promise<void> {
  try {
    if (!isBoardEntry(await storage.getEntry(id))) return;
    const snapshot = await loadSnapshot(id);
    if (!snapshot) return;
    const scene = await readBoardFileScene(id);
    if (!scene) return;
    const scratch = new Y.Doc();
    try {
      yEngineFor(scratch).applyUpdate(scratch, snapshot);
      scratch.transact(() => resetBoardYDoc(boardRoots(scratch), scene), BOARD_SEED_ORIGIN);
      await storeSnapshot(id, scratch, { marker: '' }); // the file it was saved to is gone, and may come back
    } finally {
      scratch.destroy();
    }
  } catch (err) {
    // eslint-disable-next-line no-console
    console.error(`[collab] failed to reset the stored state of board ${id} after reset-to-remote:`, err);
  }
}

/**
 * gitSync.performSync calls this BEFORE it commits: every open room of `space`
 * gets its pending write onto disk (settle — nothing is written for a room with
 * nothing pending), so the commit holds what was typed and git three-way-merges
 * it with the remote, instead of the room writing it over the merge result
 * afterwards. Returns each room's full state as of that write — the base
 * reconcileLiveRoomAfterMerge applies the merge on top of.
 */
export async function settleRoomsForSync(space: string): Promise<Map<string, Uint8Array>> {
  const bases = new Map<string, Uint8Array>();
  for (const id of [...docs.keys()]) {
    if ((await storage.getEntry(id))?.space !== space) continue;
    await seedingPromises.get(id);
    await writers.get(id)?.settle();
    const ydoc = docs.get(id);
    if (ydoc) bases.set(id, yEngineFor(ydoc).encodeStateAsUpdate(ydoc));
  }
  // A closing room's final save would otherwise land on the merge result.
  for (const id of [...closingRooms.keys()]) {
    if ((await storage.getEntry(id))?.space !== space) continue;
    // Merging on top of a final save that is still running would be overwritten by it: the sync is not done now.
    if (!(await closingRoomSaved(id))) throw new Error(`the final save of page ${id} is still running; not syncing now`);
  }
  return bases;
}

/** Page ids with an open room right now. */
export function liveRoomIds(): string[] {
  return [...docs.keys()];
}

/**
 * An ordinary sync merge (gitSync.performSync) just changed `entry`'s file, and
 * its room is open: `raw` is the merged file. Without this the room keeps the
 * pre-merge content, and its next write — or the flush when the last client
 * leaves — puts that back over the merge (01.10.2026).
 *
 * The merge goes in as a REAL edit made on a fork of `base` (the room's state
 * when its text was last written, settleRoomsForSync), never as a reseed — see
 * reconcileLiveRoomsAfterReset for why. Forking matters for whatever reached the
 * room while git was fetching and merging: those edits are not in `base`, so the
 * fork's edit cannot undo them, and Yjs merges the two like any concurrent
 * edits. A room opened during the sync has no base; its current state stands
 * in for one.
 *
 * Doc: the body is rewritten touching only the span that differs (setYText) —
 * conflict markers included, so the room shows the conflict instead of writing
 * over it. Table/board: the same by-key/by-version reconcile bindState runs;
 * a file with conflict markers is left alone (persistTableDoc/persistBoardDoc
 * refuse to write over it). A board element the merge removed is tombstoned,
 * which is safe only against a real base.
 */
export function reconcileLiveRoomAfterMerge(entry: storage.PageIndexEntry, raw: string, base: Uint8Array | undefined, closedRoom?: Y.Doc): boolean {
  const applied = applyMergeToRoom(entry, raw, base, closedRoom);
  // A merge that has reached the room ends any hold on it, whichever merge it was.
  if (applied && unmergedRooms.get(entry.id)?.room === (closedRoom ?? docs.get(entry.id))) unmergedRooms.delete(entry.id);
  return applied;
}

function applyMergeToRoom(entry: storage.PageIndexEntry, raw: string, base: Uint8Array | undefined, closedRoom?: Y.Doc): boolean {
  // A room that closed while the merge ran has the same need: its state is what a reopen resumes. One that is closing
  // right now (writeState has registered it, the pause has not yet recorded it) is found as well.
  const ydoc = closedRoom ?? docs.get(entry.id) ?? pausedSpaces.get(entry.space)?.closed.get(entry.id) ?? closingRoomDocs.get(entry.id);
  // false: no room to merge into (yet); the caller may try again. True also when there is nothing to apply.
  if (!ydoc) return false;
  const E = yEngineFor(ydoc);
  const fork = new E.Doc();
  E.applyUpdate(fork, base ?? E.encodeStateAsUpdate(ydoc));
  const forkedAt = E.encodeStateVector(fork);
  if (isTableEntry(entry)) {
    // An unseeded room is one bindTableState could not parse (raw-file mode); it reseeds on reopen.
    if (GIT_CONFLICT_MARKER_RE.test(raw) || !isTableYDocSeeded(fork)) return true;
    const parsed = parseTableFile(raw);
    if (isTableParseError(parsed)) return true;
    backupTableBeforeConflictingMerge(entry.id, fork, ydoc, parsed);
    fork.transact(() => reconcileTableYDoc(fork, parsed));
  } else if (isBoardEntry(entry)) {
    if (GIT_CONFLICT_MARKER_RE.test(raw)) return true;
    const payload = extractScenePayload(raw);
    if (!payload) return true;
    const scene = decodeScenePayload(payload);
    const roots = boardRoots(fork);
    fork.transact(() => {
      reconcileBoardYDoc(roots, scene);
      if (!base) return true;
      const kept = new Set(scene.elements.map((e) => e.id));
      for (const [id, el] of [...roots.elements.entries()]) {
        if (kept.has(id) || el.isDeleted) continue;
        roots.elements.set(id, { ...el, isDeleted: true, version: (el.version ?? 0) + 1, versionNonce: boardTombstoneNonce++, updated: Date.now() });
      }
    });
  } else if (entry.kind === 'doc') {
    const body = normalizeEol(storage.splitLeadingFrontmatter(raw).body);
    const text = fork.getText('content');
    if (storage.docFileBody(body) === storage.docFileBody(text.toString())) return true;
    fork.transact(() => setYText(text, body));
  } else {
    return true;
  }
  E.applyUpdate(ydoc, E.encodeStateAsUpdate(fork, forkedAt));
  return true;
}

/** True when a cell was changed both in the room (against `base`) and by the merge, to different values. */
export function tableCellConflict(base: TableDoc, room: TableDoc, merged: TableDoc): boolean {
  const cells = (doc: TableDoc): Map<string, string> => {
    const out = new Map<string, string>();
    for (const row of doc.rows) for (const [col, value] of Object.entries(row.values)) out.set(`${row.id}\u0000${col}`, JSON.stringify(value ?? null));
    return out;
  };
  const b = cells(base);
  const r = cells(room);
  const m = cells(merged);
  for (const key of new Set([...b.keys(), ...r.keys(), ...m.keys()])) {
    const was = b.get(key);
    const here = r.get(key);
    const there = m.get(key);
    if (here !== was && there !== was && here !== there) return true;
  }
  return false;
}

/**
 * A merge that changes a cell the room changed as well can keep only one of the two values (by key, the file's): the room's
 * table goes to page_text_backups first, as a text page's room does when a file replaces its text, so the other value
 * can be found. Never throws.
 */
function backupTableBeforeConflictingMerge(id: string, base: Y.Doc, room: Y.Doc, merged: TableDoc): void {
  try {
    if (!isTableYDocSeeded(room)) return;
    const roomDoc = withSerializableProse(tableDocFromYDoc(room));
    if (!tableCellConflict(withSerializableProse(tableDocFromYDoc(base)), roomDoc, merged)) return;
    void backupRoomText(id, 'table cell changed here and by a git merge', serializeTableFile(roomDoc), room);
  } catch (err) {
    // eslint-disable-next-line no-console
    console.error(`[collab] could not check table ${id} for a conflicting merge:`, err);
  }
}

export function isDocLive(id: string): boolean {
  return docs.has(id);
}

/** Open rooms of pages that were deleted for good. */
const purgedRooms = new WeakSet<Y.Doc>();

/**
 * The page is deleted for good, and with it a room state a failed last save kept in memory or on disk. Its open room is
 * left alone: a client that is closed connects again by itself, and would bring its text to whatever page has the id by then.
 */
export function notePurged(id: string): void {
  const room = docs.get(id);
  if (room) purgedRooms.add(room);
  unstoredStates.delete(id);
  spooledIds.delete(id);
  void dropSpool(id);
}

/** Whether somebody still has the page open that was deleted for good under this id. */
export function isPurgedRoomOpen(id: string): boolean {
  const room = docs.get(id);
  return !!room && purgedRooms.has(room);
}

/** The text of the open room of `id`; undefined when none is open, and while one is still loading: its text is empty until then. */
export function getLiveText(id: string): string | undefined {
  return seedingPromises.has(id) ? undefined : docs.get(id)?.getText('content').toString();
}

/**
 * A document's body as a reader gets it: the open room's text, else the file. Waits for a room that is opening or
 * closing. A read never fails for that wait: a room that failed to load or to save in time leaves the file.
 */
export async function readDocBody(id: string): Promise<string> {
  await roomSettled(id).catch(() => undefined);
  return getLiveText(id) ?? storage.readFreshDocBody(id);
}

/** A comment anchor on a stretch of a doc's text: base64 of two Y.encodeRelativePosition, plus the text itself (shared/comments.ts). */
export interface QuoteAnchor {
  anchorFrom: string;
  anchorTo: string;
  quotedText: string;
}

/**
 * The anchor of the first occurrence of `quote` in a doc page's current text
 * (the markdown body, as the editor holds it), or undefined when it is not
 * there. Positions are relative to the page's room, so a page nobody has open
 * is first opened the way a connection would open it (ensureDocSeeded: the
 * stored room state, else the file, whose seed is stored at once) — an anchor
 * computed against any other copy would point at items the next room does not
 * have. A room opened only for this is closed again unless someone joined it.
 * The start sticks to the character after it, the end to the one before, so
 * typing right next to the quote does not stretch the highlight.
 */
export async function anchorQuote(id: string, quote: string): Promise<QuoteAnchor | undefined> {
  const wasLive = docs.has(id);
  await ensureDocSeeded(id);
  const ydoc = docs.get(id);
  if (!ydoc) return undefined;
  try {
    const needle = normalizeEol(quote);
    const ytext = ydoc.getText('content');
    const start = needle ? ytext.toString().indexOf(needle) : -1;
    if (start < 0) return undefined;
    // yEngineFor, not the plain `Y` import — see its doc comment up top.
    const E = yEngineFor(ydoc);
    const encode = (index: number, assoc: number): string => Buffer.from(E.encodeRelativePosition(E.createRelativePositionFromTypeIndex(ytext, index, assoc))).toString('base64');
    return { anchorFrom: encode(start, 0), anchorTo: encode(start + needle.length, -1), quotedText: needle };
  } finally {
    if (!wasLive) await closeRoomIfIdle(id, ydoc);
  }
}

/** What y-websocket's closeConn does for the last connection of a room: write it out, forget it. A room somebody joined meanwhile stays. */
async function closeRoomIfIdle(id: string, ydoc: Y.Doc): Promise<void> {
  const connections = (): number => (ydoc as unknown as { conns?: Map<unknown, unknown> }).conns?.size ?? 0;
  if (docs.get(id) !== ydoc || connections() > 0) return;
  await writers.get(id)?.flush();
  // No await between the last look and the removal: a connection cannot slip in between.
  if (docs.get(id) !== ydoc || connections() > 0) return;
  writers.delete(id);
  seededDocs.delete(id);
  docs.delete(id);
  ydoc.destroy();
}

/**
 * The revision of a document body: an opaque string (sha256 of the end-of-line-normalized markdown). read_page and
 * GET /api/pages/:id return it for the text they return; update_page and PUT /api/pages/:id take it back as
 * `baseRevision` and refuse the write when the body has changed since.
 */
export function bodyRevision(markdown: string): string {
  return createHash('sha256').update(normalizeEol(markdown)).digest('hex');
}

/** A write that named the revision it was based on (`baseRevision`) found the body changed since. Carries the current revision. */
export class RevisionConflictError extends HttpError {
  readonly currentRevision: string;
  constructor(currentRevision: string) {
    super(409, 'the page changed since it was read (revision_conflict); read it again, apply your change to the current text and retry with the new revision', 'revision_conflict');
    this.name = 'RevisionConflictError';
    this.currentRevision = currentRevision;
  }
}

export { requireStorableText } from './storage.js';

/** One replacement in a document's text: `remove`, which stands at offset `at`, becomes `insert`. */
export interface BodySplice {
  at: number;
  remove: string;
  insert: string;
}

/**
 * A new body. With `splices`, the steps that lead to `text` (each offset is one in the text the step before it left):
 * an open page is then changed exactly there, however far apart they are, and a cursor or a comment anchor between
 * two of them stays where it was. Without them the difference to the current text is worked out (setYText).
 */
export interface BodyEdit {
  text: string;
  splices?: BodySplice[];
}

/**
 * Makes the new body from the one that is current at the moment of writing. Runs in the same synchronous block as the
 * change of an open page, or under the locks of a closed page's file, so it must not await. Throws to write nothing.
 */
export type BodyTransform = (current: string) => BodyEdit;

/** A body before and after a write ("\n" line endings); equal when there was nothing to write. */
export interface BodyChange {
  before: string;
  after: string;
}

/**
 * Routes a PUT's markdown through the live Y.Doc (full-text replace inside a
 * transaction) instead of writing the file directly. The doc's own 'update'
 * listener (attached in bindState) picks this up and debounces the disk
 * write; we additionally patch the in-memory index synchronously so the
 * caller's response (and any immediate GET/search) reflects it right away.
 *
 * With `baseRevision`, the live text is compared with it and the replacement
 * is refused (RevisionConflictError, nothing written) on a mismatch. The
 * comparison and the replacement share one synchronous block — no await
 * between them — so nobody can type in between; everything that awaits
 * (entry lookup, icon/cover persist) is done before it or after it. A
 * BodyTransform runs in that block too.
 */
export async function applyMarkdownUpdate(id: string, body: string | BodyTransform, overrideIcon?: string | null, overrideCover?: string | null, baseRevision?: string, keepInBody = typeof body !== 'string'): Promise<BodyChange | undefined> {
  const doc = docs.get(id);
  if (!doc) return undefined;
  // Opened since the caller looked and still empty: whatever was written now would stand next to the text it loads.
  if (seedingPromises.has(id)) throw pageSaving();
  const ytext = doc.getText('content');
  // Early refusal, before anything is persisted (icon/cover below). Re-checked right before the replacement.
  if (baseRevision !== undefined && bodyRevision(ytext.toString()) !== baseRevision) throw new RevisionConflictError(bodyRevision(ytext.toString()));
  const entry = await storage.getEntry(id);
  // Only for a BodyTransform that enforces keepInBody (edit_page): a whole text or link rewrite is written as it always was.
  const requireKept = entry && keepInBody ? await storage.bodyKeptCheck(entry) : undefined;

  // Admit a combined edit before modifying the room. Otherwise a 503 for
  // the metadata could leave a rejected request's text in the live document.
  const apply = async (): Promise<BodyChange> => {
    if (docs.get(id) !== doc) throw pageSaving();
    const before = ytext.toString();
    if (baseRevision !== undefined && bodyRevision(before) !== baseRevision) throw new RevisionConflictError(bodyRevision(before));
    const { text: after, splices }: BodyEdit = typeof body === 'string' ? { text: normalizeEol(body) } : body(before);
    const changed = before !== after;
    if (changed) requireKept?.(after);
    if (changed) {
      // Preserve unchanged Yjs identities so undo still finds earlier typing.
      doc.transact(() => {
        // A diff costs the square of its cap: many splices share what one may cost.
        const diffCap = splices ? Math.floor(SET_YTEXT_DIFF_CAP / Math.sqrt(splices.length)) : 0;
        if (splices) for (const { at, remove, insert } of splices) replaceInYText(ytext, at, remove, insert, diffCap);
        else setYText(ytext, after);
      });
    }
    if (changed) await backupRoomText(id, 'body replaced through the API', before, doc);
    if (entry && (changed || typeof body === 'string')) await storage.patchEntryContent(entry, after);
    return { before, after };
  };
  if (!entry || (overrideIcon === undefined && overrideCover === undefined)) return apply();

  return withSpaceWrite(entry.space, async () => {
    // The room owns the body. Only the current file's text belongs in this metadata write.
    const saveMetadata = () => storage.setDocMetadata(entry, { icon: overrideIcon, cover: overrideCover });
    if (baseRevision === undefined) await saveMetadata();
    const change = await apply();
    if (baseRevision !== undefined) await saveMetadata();
    return change;
    // A whole body without a revision does not wait: the merge would have changed the room meanwhile.
  }, typeof body === 'string' && baseRevision === undefined ? { waitMs: 0 } : {});
}

/**
 * The live-doc-aware "replace a doc's whole body" path, shared by the REST PUT
 * route and MCP's update_page tool — one function, so the two callers can
 * never silently diverge. Live doc open -> through the Y.Doc; otherwise
 * straight to the file.
 *
 * This REPLACES the whole page: it is not a merge. Anything typed into an open
 * room after the caller read the page is replaced too (the replaced text stays
 * in the room backup, backupRoomText). To refuse a write based on a stale read,
 * pass `baseRevision` — the `bodyRevision` that read_page / GET returned; a
 * mismatch throws RevisionConflictError and writes nothing. Without it the
 * write is unconditional. Internal callers (tags, history restore) leave it out
 * on purpose. An edit of a part of the page goes through
 * changeDocBody below with a BodyTransform.
 *
 * For a closed page the check runs under both locks. If a room opened while
 * this request waited, retry against that room instead of overwriting it.
 */
export async function editDocBody(id: string, rawMarkdown: string, overrideIcon?: string | null, overrideCover?: string | null, baseRevision?: string): Promise<PageMeta> {
  return (await changeDocBody(id, rawMarkdown, overrideIcon, overrideCover, baseRevision)).meta;
}

/**
 * editDocBody that also takes a BodyTransform — the new body is made from the
 * text current at the moment of writing, so what somebody types meanwhile is
 * kept even without `baseRevision` — and tells what the write changed. A
 * transform that changes nothing writes nothing.
 */
export async function changeDocBody(id: string, body: string | BodyTransform, overrideIcon?: string | null, overrideCover?: string | null, baseRevision?: string, keepInBody = typeof body !== 'string'): Promise<BodyChange & { meta: PageMeta }> {
  if (typeof body === 'string') storage.requireStorableText(body);
  storage.requireStorableValue([overrideIcon, overrideCover]);
  // A closing room is not live, but its final save would write its old text over this one.
  await roomSettled(id);
  if (isDocLive(id)) {
    const change = await applyMarkdownUpdate(id, body, overrideIcon, overrideCover, baseRevision, keepInBody);
    if (!change) throw pageSaving();
    return { ...change, meta: storage.toPageMeta(await storage.requireEntry(id)) };
  }
  const { meta, before, after } = await storage.rewriteDocBody(id, (raw) => {
    if (isDocLive(id) || closingRooms.has(id)) throw pageSaving();
    if (baseRevision !== undefined) {
      const current = bodyRevision(raw);
      if (current !== baseRevision) throw new RevisionConflictError(current);
    }
    // Normalized for the file too: the next room opened on it is seeded from it.
    if (typeof body === 'string') return normalizeEol(body);
    const current = normalizeEol(raw);
    const { text } = body(current);
    return text === current ? null : text;
  }, overrideIcon, overrideCover, keepInBody, typeof body === 'string' && baseRevision === undefined);
  return { meta, before: normalizeEol(before), after: normalizeEol(after) };
}

async function hasStoredDocument(id: string): Promise<boolean> {
  try {
    return !!(await queryOne('SELECT 1 FROM ydoc_state WHERE page_id = $1', [id]));
  } catch {
    // A failed lookup is not evidence that the file is current.
    throw pageSaving();
  }
}

/** A closed room can still own a newer body. Renaming its stale file would make the file win on reopen. */
export async function applyH1Rename(id: string, title: string, opts?: { refuseSpaceRoot?: boolean }): Promise<boolean> {
  const entry = await storage.getEntry(id);
  if (!entry || (entry.kind !== 'doc' && !isTableEntry(entry))) return false;
  return withSpaceWrite(entry.space, async () => {
    await roomSettled(id);
    let release: (() => Promise<void>) | undefined;
    if (!docs.has(id)) {
      if (isTableEntry(entry)) {
        release = await recoverClosedTable(id);
      } else if (unstoredStates.has(id) || await hasStoredDocument(id)) {
        // Use the ordinary open path so an external Git edit still wins over an older snapshot.
        const temporary = !docs.has(id);
        await ensureDocSeeded(id);
        const opened = docs.get(id);
        if (!opened) throw pageSaving();
        if (temporary) release = () => closeIdleRoom(id, opened);
      }
    }
    try {
      const doc = docs.get(id);
      if (seedingPromises.has(id) || closingRooms.has(id)) throw pageSaving();
      if (!doc) return false;
      return await renameInRoom(id, title, entry, doc, opts);
    } finally {
      await release?.();
    }
  });
}

async function renameInRoom(id: string, title: string, entry: storage.PageIndexEntry, doc: Y.Doc, opts?: { refuseSpaceRoot?: boolean }): Promise<boolean> {
  if (opts?.refuseSpaceRoot && entry.isIndex && entry.dirPath === '') {
    throw badRequest('cannot rename the space root');
  }

  // Round 26: a table's H1 lives in the `head` Y.Text (the prose above the
  // table), not in a `content` Y.Text — everything else about the rename is
  // identical, including the space-root special case below.
  if (isTableEntry(entry)) {
    if (!isTableYDocSeeded(doc)) throw pageSaving();
    const head = tableRoots(doc).head;
    const updated = storage.replaceFirstH1(head.toString(), title);
    doc.transact(() => setYText(head, updated), TABLE_EDIT_ORIGIN);
    if (entry.isIndex && entry.dirPath === '') {
      await storage.noteSpaceNameChange(entry.space, storage.extractH1(updated) ?? title);
    }
    // Same reason the doc branch patches the index synchronously below: the
    // caller's response (and any immediate GET) has to show the new title now,
    // not after the ~800ms debounced write-back.
    const live = getLiveTable(id);
    if (live) await storage.patchEntryContent(entry, storage.tableDocToPlainText(live));
    return true;
  }

  if (entry.kind !== 'doc') return false;
  const ytext = doc.getText('content');
  const updated = storage.replaceFirstH1(ytext.toString(), normalizeEol(title));
  doc.transact(() => setYText(ytext, updated));
  // round 22: renaming the SPACE ROOT's title live is, today, the only existing way a
  // space's effective display name changes post-creation while it's open for editing —
  // see storage.noteSpaceNameChange's doc comment for the full "where does 'name' live" story.
  if (entry.isIndex && entry.dirPath === '') {
    await storage.noteSpaceNameChange(entry.space, storage.extractH1(updated) ?? title);
  }
  await storage.patchEntryContent(entry, updated);
  return true;
}

/**
 * Auto-rename the slug when the title changes and the slug was still the one
 * derived from the OLD title (06.09.2026, owner: "the slug is not renamed
 * after a rename"). A page created as "New page" lives in
 * `new-page.md`; once the user types a real title the file should follow —
 * exactly what the slug dialog would do, backlinks rewritten and all. A slug
 * the user customised (no longer matching the old title) is left alone, as is
 * a space root. Best-effort: a conflict (target exists) or any other failure
 * just keeps the old slug.
 */
export async function maybeAutoRenameSlug(id: string, oldTitle: string | null, newTitle: string | null, author: GitIdentity): Promise<void> {
  if (!oldTitle || !newTitle || oldTitle === newTitle) return;
  const entry = await storage.getEntry(id);
  if (!entry || entry.kind !== 'doc' || entry.isIndex) return;
  const currentSlug = entry.relPath.replace(/^.*\//, '').replace(/\.mdx?$/i, '');
  const oldSlug = translitSlug(oldTitle);
  const newSlug = translitSlug(newTitle);
  // «new-page», «new-page-2», … — every uniqueRelPath variant of the old title counts as auto-derived.
  const derivedFromOld = currentSlug === oldSlug || new RegExp(`^${oldSlug.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}-\\d+$`).test(currentSlug);
  if (!oldSlug || !newSlug || !derivedFromOld || newSlug === currentSlug) return;
  try {
    storage.validateSlug(newSlug);
    await renamePageSlug(id, newSlug, author);
  } catch (err) {
    // eslint-disable-next-line no-console
    console.warn(`[collab] auto slug rename skipped for ${id} (${oldSlug} -> ${newSlug}):`, err instanceof Error ? err.message : err);
  }
}

/** Flushes every pending debounced write immediately. `shutdown`: the process is ending, so no save will be retried (persistDoc). */
export async function flushAll(opts: { shutdown?: boolean } = {}): Promise<void> {
  if (opts.shutdown) shuttingDown = true;
  await Promise.all([...writers.values()].map((w) => w.flush()));
}

/**
 * Shutdown, after flushAll: closing rooms finish their last save, then every state a failed save kept in memory gets one
 * more try (it would be lost with the process). Gives up after `timeoutMs`.
 */
export async function settleForShutdown(timeoutMs: number): Promise<void> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const timedOut = new Promise<void>((resolve) => {
    timer = setTimeout(resolve, timeoutMs);
  });
  const work = (async () => {
    await Promise.all([...closingRooms.values()]);
    // A run of the timer may be going on: wait for it, then try what it left once more.
    if (keptRetryRunning && keptRetryRun) await keptRetryRun.catch(() => undefined);
    if (unstoredStates.size > 0) await retryKeptStates({ once: true });
    await spoolSettled();
  })().catch(() => undefined);
  await Promise.race([work, timedOut]);
  clearTimeout(timer);
}

/** Tests only. */
export function setShuttingDownForTests(value: boolean): void {
  shuttingDown = value;
}

/** Flushes ONE doc's pending debounced write immediately, if it has one — a no-op for a doc that isn't live or has nothing scheduled. Used by renamePageSlug below so a live backlinking page's rewritten link reaches disk (and the working tree) before that operation's own dedicated commit, instead of racing the normal ~800ms debounce. */
export async function flushDoc(id: string): Promise<void> {
  await writers.get(id)?.flush();
}

/** Saves a document or table and tells whether its file has all of `ydoc` (the open room, if any, by default). False when in doubt. */
export async function savedToFile(id: string, ydoc: Y.Doc | undefined = docs.get(id)): Promise<boolean> {
  try {
    await flushDoc(id);
    if (!ydoc) return !unstoredStates.has(id);
    // An update that waits for another one is in no text yet, and comes in with somebody else's edit.
    if (ydoc.store.pendingStructs || ydoc.store.pendingDs) return false;
    const hash = isTableYDocSeeded(ydoc) ? roomTableHash(ydoc) : docHash(ydoc.getText('content').toString());
    return hash !== undefined && hash === roomFileHashes.get(ydoc);
  } catch {
    return false;
  }
}

/**
 * Slug-rename orchestration (round 22): storage.renamePageSlug does the
 * mechanical fs-rename + reindex (and captures every moved id's backlinks
 * BEFORE its own rename/rescan — see SlugRenameMove.backlinks's doc comment
 * for why that ordering matters); this layer additionally rewrites every
 * INCOMING relative markdown link — and every Obsidian wikilink a file
 * written elsewhere carries (`[[old]]`; see links.rewriteRelativeLinks) —
 * across the space that pointed at
 * whatever moved — the renamed page itself, and, when renaming a
 * directory-index, every page nested under it too, since the whole subtree
 * moves together. Lives here (not storage.ts) so it can route each rewrite
 * through the SAME live-doc-aware path a normal edit uses (editDocBody):
 * without that, a backlinking page that's mid-edit right now would have its
 * file overwritten out from under its open Y.Doc session, exactly the
 * "doubling"/desync class of bug this module otherwise guards hard against.
 * flushDoc then forces that rewrite to disk immediately, so the ONE
 * dedicated commit at the end ("docs: rename <old> -> <new>", never folded
 * into a later generic 'folio: update') actually captures it. Pushing, like
 * every other structural mutation in this app, stays the next debounced/
 * manual sync's job, not this endpoint's.
 *
 * The renamed page's OWN live session (if any) needs no special handling at
 * all: its Yjs room is keyed by `id`, which never changes, and every future
 * read/write resolves the page fresh via storage.requireEntry(id) — so it
 * simply keeps writing to whatever file scanSpace just pointed that id at.
 * Exactly the same reason movePage never needed to touch collab.ts either.
 */
export async function renamePageSlug(id: string, newSlug: string, author: GitIdentity, by?: User): Promise<PageMeta> {
  const { meta, moved } = await storage.renamePageSlug(id, newSlug);
  await refreshRoomEntries(moved.map((m) => m.id));
  if (moved.length === 0) return meta; // same slug as before: nothing moved, nothing to relink or commit

  await rewriteLinksAfterMove(moved, by);

  const primary = moved[0];
  await gitSync.commitNow(meta.space, `docs: rename ${primary.oldRelPath} -> ${primary.newRelPath}`, author);
  return meta;
}

/**
 * The link half of a path change (slug rename, file-page extension change):
 * every document that linked to something that moved gets its link rewritten
 * through the live-doc-aware editDocBody and flushed to disk, so the caller's
 * dedicated commit captures it. Does not commit.
 */
/**
 * Whether the change made by `by` may rewrite links in pages of `.agent`. The name of a page is text its editor chooses,
 * and those pages are what the assistant is told: only an administrator's rename or move is carried into them. For
 * anybody else, and when nobody is named, the link there stays as it was.
 */
async function agentPagesFor(space: string | undefined, by: User | undefined): Promise<boolean> {
  return space !== undefined && by !== undefined && (await session.canAdministerSpace(by, space));
}

export async function rewriteLinksAfterMove(moved: storage.SlugRenameMove[], by?: User): Promise<void> {
  const rewritesBySource = new Map<string, Array<{ oldRelPath: string; newRelPath: string }>>();
  for (const m of moved) {
    for (const backlink of m.backlinks) {
      const list = rewritesBySource.get(backlink.id) ?? [];
      list.push({ oldRelPath: m.oldRelPath, newRelPath: m.newRelPath });
      rewritesBySource.set(backlink.id, list);
    }
  }

  // Docs that merely MENTION a moved name but have no recorded backlink (index lag): every move is a candidate for them; rewriteRelativeLinks is a no-op where nothing resolves.
  const space = moved.length > 0 ? (await storage.getEntry(moved[0].id))?.space : undefined;
  // A wikilink is resolved against the whole space, before and after the change.
  const wiki = space ? await links.loadWikiMoveContext(space, new Map(moved.map((m) => [m.oldRelPath, m.newRelPath] as const))) : undefined;
  if (space) {
    const allTargets = moved.map((m) => ({ oldRelPath: m.oldRelPath, newRelPath: m.newRelPath }));
    for (const sourceId of await links.findDocsMentioning(space, moved.map((m) => m.oldRelPath))) {
      if (!rewritesBySource.has(sourceId)) rewritesBySource.set(sourceId, allTargets);
    }
  }

  const agentPages = await agentPagesFor(space, by);
  for (const [sourceId, targets] of rewritesBySource) {
    const srcEntry = await storage.getEntry(sourceId);
    if (srcEntry && !agentPages && isAgentPath(srcEntry.relPath)) continue;
    if (srcEntry?.kind === 'canvas') {
      const movedFiles = new Map(targets.map((t) => [t.oldRelPath, t.newRelPath] as const));
      await rewriteCanvasLinks(srcEntry, movedFiles, movedDirsOf(moved), (text) => {
        let out = text;
        for (const t of targets) out = links.rewriteRelativeLinks(out, srcEntry.dirPath, t.oldRelPath, t.newRelPath, wiki);
        return out;
      });
      continue;
    }
    if (!srcEntry || srcEntry.kind !== 'doc') continue; // boards never carry markdown links (see scanSpace)
    await tryRewriteDocLinks(sourceId, (fresh, currentBody) => {
      // The source may have moved with the rename (a directory rename carries its pages along): its old folder is where its wikilinks were written against.
      const sourceWiki = wiki ? { ...wiki, sourceOldDir: wikiDirOf(wiki.oldPathOf(fresh.relPath)) } : undefined;
      let rewritten = currentBody;
      for (const t of targets) rewritten = links.rewriteRelativeLinks(rewritten, fresh.dirPath, t.oldRelPath, t.newRelPath, sourceWiki);
      return rewritten;
    });
  }
  // Index v2: the whole space's links resolved once more, now that every rewritten source is saved (each save
  // resolved only its own links; a link the rename made point elsewhere is settled here).
  if (space) await resolveSpaceLinksAfterMove(space);
}

/** The files have moved by now: a page whose links cannot be rewritten is logged, the others and the commit go on. */
async function tryRewriteDocLinks(sourceId: string, rewrite: (entry: storage.PageIndexEntry, body: string) => string): Promise<void> {
  await rewriteDocLinks(sourceId, rewrite).catch((err) => {
    // eslint-disable-next-line no-console
    console.error(`[links] failed to rewrite the links of page ${sourceId} after a move:`, err);
  });
}

/**
 * Rewrites links in one doc after a rename or move, live or not. A closed page
 * waits for any active space pause before reading (an open one is changed in
 * its room, which a pause does not hold up) and passes `baseRevision` on the first two
 * attempts so guest-link tracking matches the exact text saved and a concurrent
 * Git merge is never overwritten; if edits keep landing (e.g. continuous typing
 * in a live room), falls back to an atomic `changeDocBody` transform so the
 * post-move link rewrite does not fail with 409 on normal pages. On a page with
 * guest link notes or an active guest, the fallback never rewrites text that
 * changed since `rewritingLinks` ran: it retries, and after five conflicting
 * attempts fails with 409 rather than risking un-tracked guest links.
 */
async function rewriteDocLinks(sourceId: string, rewrite: (entry: storage.PageIndexEntry, body: string) => string): Promise<void> {
  for (let attempt = 0; attempt < 5; attempt++) {
    const initial = await storage.getEntry(sourceId);
    if (!initial || initial.kind !== 'doc') return;
    if (!isDocLive(sourceId) && isSpacePaused(initial.space)) await waitForWritableSpace(initial.space);
    const entry = await storage.getEntry(sourceId);
    if (!entry || entry.kind !== 'doc') return;
    // A room still closing has not written its last text to the file yet: read after it has.
    await roomSettled(sourceId);
    const currentBody = isDocLive(sourceId) ? (getLiveText(sourceId) ?? (await storage.readFreshDocBody(sourceId))) : await storage.readFreshDocBody(sourceId);
    const rewritten = rewrite(entry, currentBody);
    if (rewritten === currentBody) return;
    const guestGenBefore = guestActivityGen(entry.id);
    const saved = await rewritingLinks(entry, await readRepoTextFile(entry.absPath), currentBody, rewritten);
    try {
      if (attempt < 2) {
        await editDocBody(entry.id, rewritten, undefined, undefined, bodyRevision(currentBody));
      } else {
        await changeDocBody(
          entry.id,
          (latest) => {
            // Never rewrite text that changed under guest activity without re-running rewritingLinks on it.
            if (latest !== currentBody && (guestActivityGen(entry.id) !== guestGenBefore || mayHaveGuest(entry.id))) {
              throw new RevisionConflictError(bodyRevision(latest));
            }
            return { text: rewrite(entry, latest) };
          },
          undefined,
          undefined,
          undefined,
          false,
        );
      }
      await flushDoc(entry.id);
      return;
    } catch (err) {
      if (err instanceof RevisionConflictError && attempt < 4) continue;
      throw err;
    } finally {
      saved();
    }
  }
}

/** The folders a slug rename moved: a directory page's (index.md / README.md) folder, old -> new. */
function movedDirsOf(moved: storage.SlugRenameMove[]): Map<string, string> {
  const dirs = new Map<string, string>();
  const dirOfIndex = (p: string) => (/(^|\/)(index|README)\.mdx?$/.test(p) && p.includes('/') ? p.slice(0, p.lastIndexOf('/')) : null);
  for (const m of moved) {
    const from = dirOfIndex(m.oldRelPath);
    const to = dirOfIndex(m.newRelPath);
    if (from !== null && to !== null && from !== to) dirs.set(from, to);
  }
  return dirs;
}

/**
 * A canvas that points at something that moved: its file cards (and group
 * backgrounds) follow the move, and `text` re-aims the links inside its text
 * cards — the way Obsidian keeps a canvas in step with a rename. In every space,
 * light footprint (a vault) included: the wikilinks of notes are rewritten
 * there too (owner, 16.10.2026: a canvas follows a rename like a note does).
 * The file is edited in place, only the changed path strings touched, every
 * other byte kept (shared/canvas/rewrite.ts); a failure is logged, the move stands.
 */
async function rewriteCanvasLinks(
  entry: storage.PageIndexEntry,
  movedFiles: ReadonlyMap<string, string>,
  movedDirs: ReadonlyMap<string, string>,
  text: (cardText: string) => string,
): Promise<void> {
  const mapPath = (value: string) => movedCanvasPath(resolveRelative('', value) ?? value, movedFiles, movedDirs);
  await storage
    .rewriteCanvasFile(entry.id, (raw) =>
      rewriteCanvasStrings(raw, [
        { key: 'file', map: mapPath },
        { key: 'background', map: mapPath },
        { key: 'text', map: (value) => text(value) },
      ]),
    )
    .catch((err) => {
      // eslint-disable-next-line no-console
      console.error(`[canvas] ${entry.space}/${entry.relPath}: could not follow a move:`, err);
    });
}

/** Phase 2 of the page index for a whole space after a rename/move; a failure is logged, the move stands. */
async function resolveSpaceLinksAfterMove(space: string): Promise<void> {
  await pageIndex.resolveSpaceLinks(space).catch((err) => {
    // eslint-disable-next-line no-console
    console.error(`[index] failed to resolve the links of ${space} after a move:`, err);
  });
}

/**
 * Move orchestration: storage.movePageTracked does the mechanical move (and
 * snapshots every moved page's backlinks first); this layer then fixes the
 * links a changed LOCATION breaks — unlike a slug rename, which keeps depth.
 * Two kinds of document need a rewrite, handled in ONE pass per document so a
 * page that is both moved and linked-to is read and written once:
 *  - every moved doc (the page plus its subtree): its own outgoing relative
 *    links and images now start from a different directory;
 *  - every doc linking to something that moved (page backlinks, and asset
 *    links into a moved directory).
 * Each rewrite goes through the live-doc-aware editDocBody + flushDoc, like
 * rewriteLinksAfterMove, so the one dedicated commit ("docs: move <old> ->
 * <new>") captures the file moves and every link fix together. Board, table,
 * form and pdf pages move as plain files (only docs carry markdown links) but
 * can still be link targets.
 */
export async function movePage(id: string, toParentPath: string, author: GitIdentity, by?: User): Promise<PageMeta> {
  const { meta, moved, movedDirs, assetLinkSources } = await storage.movePageTracked(id, toParentPath);
  await refreshRoomEntries(moved.map((m) => m.id));
  if (moved.length === 0) return meta; // already at the destination: nothing moved, nothing to relink or commit

  const movedFiles = new Map(moved.map((m) => [m.oldRelPath, m.newRelPath] as const));
  const movedDirMap = new Map(movedDirs.map((d) => [d.from, d.to] as const));
  // Wikilinks resolve against the whole space, before and after the move.
  const wiki = await links.loadWikiMoveContext(meta.space, movedFiles, movedDirMap);
  // Directory a moved doc's body was written against (its OLD one); unmoved sources keep their current dir.
  const oldDirOfMoved = new Map(moved.map((m) => [m.id, m.oldRelPath.includes('/') ? m.oldRelPath.slice(0, m.oldRelPath.lastIndexOf('/')) : ''] as const));
  const sourceIds = new Set<string>([...oldDirOfMoved.keys(), ...assetLinkSources, ...moved.flatMap((m) => m.backlinks.map((b) => b.id))]);
  // Belt and braces: docs that merely mention a moved name even if the links table lags behind (rebase is a no-op where nothing resolves).
  for (const id of await links.findDocsMentioning(meta.space, moved.map((m) => m.oldRelPath), movedDirs.map((d) => d.from))) sourceIds.add(id);

  const agentPages = await agentPagesFor(meta.space, by);
  for (const sourceId of sourceIds) {
    const srcEntry = await storage.getEntry(sourceId);
    if (srcEntry && !agentPages && isAgentPath(srcEntry.relPath)) continue;
    if (srcEntry?.kind === 'canvas') {
      // Its file cards name paths from the root: only what moved changes. Its text cards' relative links start from its folder.
      const oldDir = oldDirOfMoved.get(sourceId) ?? srcEntry.dirPath;
      await rewriteCanvasLinks(srcEntry, movedFiles, movedDirMap, (text) => links.rebaseRelativeLinks(text, oldDir, srcEntry.dirPath, movedFiles, movedDirMap, wiki));
      continue;
    }
    if (!srcEntry || srcEntry.kind !== 'doc') continue;
    const oldDir = oldDirOfMoved.get(sourceId);
    await tryRewriteDocLinks(sourceId, (fresh, currentBody) =>
      links.rebaseRelativeLinks(currentBody, oldDir ?? fresh.dirPath, fresh.dirPath, movedFiles, movedDirMap, wiki));
  }
  await resolveSpaceLinksAfterMove(meta.space);

  const primary = moved[0];
  await gitSync.commitNow(meta.space, `docs: move ${primary.oldRelPath} -> ${primary.newRelPath}`, author);
  return meta;
}

// ---------------------------------------------------------------------------
// Auth: session + role on upgrade, and server-side read-only enforcement for
// viewer connections (the UI hiding edit controls is not a guard).
//
// y-protocols/sync.js multiplexes THREE things under top-level messageSync
// (0): messageYjsSyncStep1 (0, a peer announcing its state vector — pure
// information, never mutates anything), messageYjsSyncStep2 (1) and
// messageYjsUpdate (2). Both step2 and update end up calling
// `Y.applyUpdate(doc, ...)` — `readUpdate` is literally `readSyncStep2` under
// another name in that module — so BOTH are how a peer's own edits reach the
// shared doc. A read-only connection is therefore allowed to send: awareness
// frames (top-level type 1 — cursors/presence) and sync step 1 (so it still
// receives everyone else's edits) — never step 2 or update.
// ---------------------------------------------------------------------------

const MESSAGE_SYNC = 0;
const MESSAGE_AWARENESS = 1;
const SYNC_STEP_1 = 0;

function isReadOnlySafeFrame(raw: ArrayBuffer | Uint8Array): boolean {
  try {
    const bytes = raw instanceof Uint8Array ? raw : new Uint8Array(raw);
    const decoder = decoding.createDecoder(bytes);
    const topType = decoding.readVarUint(decoder);
    if (topType === MESSAGE_AWARENESS) return bytes.byteLength <= READER_AWARENESS_MAX_BYTES;
    if (topType === MESSAGE_SYNC) return decoding.readVarUint(decoder) === SYNC_STEP_1;
    return false; // unknown top-level type: fail closed
  } catch {
    return false; // malformed frame: fail closed
  }
}

/**
 * Make the clients' periodic resync (y-websocket `resyncInterval`) work in BOTH
 * directions.
 *
 * y-websocket assumes a reliable transport: a frame the socket swallows is
 * never retransmitted, and the two sides stay diverged until someone
 * reconnects. The client's resync tick sends sync step 1 (its state vector),
 * and the reference server answers with step 2 — which repairs only what the
 * CLIENT is missing. The opposite gap (the server missed the client's edit —
 * exactly what the vite dev proxy's `write EPIPE` produced) stays open.
 *
 * So: whenever a connection announces its state vector, announce ours back.
 * The client answers that with its own diff, and the gap closes. Cost is one
 * state-vector frame per client per resync tick.
 */
function replyWithOwnStateVector(conn: unknown, docName: string): void {
  const doc = docs.get(docName);
  const socket = conn as { readyState?: number; send?: (data: Uint8Array) => void };
  if (!doc || typeof socket.send !== 'function' || socket.readyState !== 1 /* OPEN */) return;
  try {
    const encoder = encoding.createEncoder();
    encoding.writeVarUint(encoder, MESSAGE_SYNC);
    syncProtocol.writeSyncStep1(encoder, doc as unknown as Y.Doc);
    socket.send(encoding.toUint8Array(encoder));
  } catch (err) {
    // Never let a reliability nicety break a live connection.
    // eslint-disable-next-line no-console
    console.error(`[collab] resync reply failed for ${docName}:`, err);
  }
}

/**
 * Yjs keeps an update that lacks an earlier one and applies it inside the next write that fills the gap, whoever sends
 * that. On a board it would then be signed as that person's (signBoardWrites), and into a table it could come with a write
 * of the server, which guardTableWrites does not check. On any page, structs that are harmless one by one could add up to
 * what refuseDeepUpdates keeps out, or to a state that does not load. So nothing waits: it is dropped, and its
 * sender, asked for all the server lacks, sends it again in one piece (attachToServer). True when there was one.
 */
function dropPendingUpdates(ydoc: Y.Doc): boolean {
  const { store } = ydoc;
  if (!store.pendingStructs && !store.pendingDs) return false;
  store.pendingStructs = null;
  store.pendingDs = null;
  return true;
}

/**
 * An update no honest client writes can make Yjs throw in the middle of a transaction. From then on the document tells
 * nobody of its changes: nothing is saved or sent on while the room is open. Its content is whole, so the room is closed
 * the ordinary way, which saves it, and the tabs open it anew. Cut off, not asked to close: a socket may not answer.
 */
function reopenStuckRoom(docName: string, ydoc: Y.Doc): void {
  const { _transaction, _transactionCleanups } = ydoc as unknown as { _transaction: unknown; _transactionCleanups: unknown[] };
  if (_transaction !== null || _transactionCleanups.length === 0) return;
  // eslint-disable-next-line no-console
  console.error(`[collab] Yjs gave up on an update of ${docName}; closing its room, to be opened anew`);
  const { conns } = ydoc as unknown as { conns: Map<{ terminate: () => void }, unknown> };
  for (const conn of [...conns.keys()]) conn.terminate();
}

/** A sender whose own state has the gap answers with it again: it is not asked again at once. Its resync tick asks later. */
const RESEND_PAUSE_MS = 2_000;

/** True when the frame is a sync step 1 — a peer announcing its state vector. */
function isSyncStep1Frame(raw: ArrayBuffer | Uint8Array): boolean {
  try {
    const bytes = raw instanceof Uint8Array ? raw : new Uint8Array(raw);
    const decoder = decoding.createDecoder(bytes);
    if (decoding.readVarUint(decoder) !== MESSAGE_SYNC) return false;
    return decoding.readVarUint(decoder) === SYNC_STEP_1;
  } catch {
    return false;
  }
}

interface MinimalEmitter {
  on(event: string, listener: (...args: unknown[]) => void): unknown;
}

/** Top-level y-protocol message type of a frame, or -1 for a malformed one. */
function frameTopType(raw: ArrayBuffer | Uint8Array): number {
  try {
    const bytes = raw instanceof Uint8Array ? raw : new Uint8Array(raw);
    return decoding.readVarUint(decoding.createDecoder(bytes));
  } catch {
    return -1;
  }
}

/**
 * Public sites (visibility 'public'): an anonymous visitor's connection is not
 * only read-only (makeReadOnly) but also SILENT — no awareness in either
 * direction. Inbound awareness is dropped so visitors never show up as
 * collaborators; outbound awareness is dropped so the names, colours and
 * cursors of the people editing the page never reach the public internet.
 * Only sync frames (the document itself, which IS public) pass. Must run
 * BEFORE setupWSConnection, like makeReadOnly.
 */
function makeSilentViewer(conn: unknown, maxStep1Bytes: number): void {
  const emitter = conn as MinimalEmitter & { send: (data: unknown, ...rest: unknown[]) => unknown; close: (code: number) => void };
  const originalOn = emitter.on.bind(emitter);
  emitter.on = ((event: string, listener: (...args: unknown[]) => void) => {
    if (event !== 'message') return originalOn(event, listener);
    return originalOn('message', (data: unknown) => {
      const raw = data as ArrayBuffer | Uint8Array;
      if (isOversizedStep1(raw, maxStep1Bytes)) return emitter.close(1009);
      if (frameTopType(raw) === MESSAGE_SYNC && isReadOnlySafeFrame(raw)) listener(data);
    });
  }) as MinimalEmitter['on'];
  const originalSend = emitter.send.bind(emitter);
  emitter.send = (data: unknown, ...rest: unknown[]) => {
    if (frameTopType(data as ArrayBuffer | Uint8Array) === MESSAGE_AWARENESS) return undefined;
    return originalSend(data, ...rest);
  };
}

/**
 * Patches `conn.on('message', ...)` in place so that when setupWSConnection
 * (below) registers its own listener, incoming update/syncStep2 frames never
 * reach it — they're dropped right here instead. Must run BEFORE
 * setupWSConnection is called for this connection.
 */
function makeReadOnly(conn: unknown, maxStep1Bytes: number): void {
  const emitter = conn as MinimalEmitter & { close: (code: number) => void };
  const originalOn = emitter.on.bind(emitter);
  emitter.on = ((event: string, listener: (...args: unknown[]) => void) => {
    if (event !== 'message') return originalOn(event, listener);
    return originalOn('message', (data: unknown) => {
      if (isOversizedStep1(data as ArrayBuffer, maxStep1Bytes)) return emitter.close(1009);
      if (isReadOnlySafeFrame(data as ArrayBuffer)) listener(data);
      // else: silently dropped — this is the actual read-only enforcement.
    });
  }) as MinimalEmitter['on'];
}

/** A tab whose own copy nests too deep sends it again on every connection, and y-websocket reconnects at once. */
const REFUSED_CLOSE_DELAY_MS = 5_000;

/**
 * Keeps updates that nest too deep out of a room (updateDepth.ts). The socket that sent one is no longer heard, and closed:
 * without it, its later changes would arrive in part, their deletes but not their inserts. Must run BEFORE
 * setupWSConnection, like makeReadOnly.
 */
function refuseDeepUpdates(conn: unknown, docName: string): void {
  const emitter = conn as MinimalEmitter & { close: (code: number) => void };
  const originalOn = emitter.on.bind(emitter);
  // Several listeners hear each message; it is judged once, before the first of them applies it.
  let judged: unknown;
  let refused = false;
  emitter.on = ((event: string, listener: (...args: unknown[]) => void) => {
    if (event !== 'message') return originalOn(event, listener);
    return originalOn('message', (data: unknown, ...rest: unknown[]) => {
      if (!refused && data !== judged) {
        judged = data;
        refused = frameNestsTooDeep(data as ArrayBuffer | Uint8Array, docs.get(docName));
        if (refused) setTimeout(() => emitter.close(1008), REFUSED_CLOSE_DELAY_MS).unref();
      }
      if (!refused) listener(data, ...rest);
    });
  }) as MinimalEmitter['on'];
}

function rejectUpgrade(socket: { write: (chunk: string) => void; destroy: () => void }, status: number, statusText: string): void {
  socket.write(`HTTP/1.1 ${status} ${statusText}\r\nConnection: close\r\nContent-Length: 0\r\n\r\n`);
  socket.destroy();
}

/**
 * The largest message taken from a socket that cannot write (ws would take 100 MiB). Its updates are dropped, but it
 * still answers the server's state vector with all it holds that the server does not, which after a re-seed is the whole
 * document: a tighter limit would put such a tab into a reconnect loop. So the floor is well above a page, and a room
 * that is larger raises it. A socket that writes keeps the default of ws.
 */
const READER_MIN_PAYLOAD_BYTES = 16 * 1024 * 1024;
/** The one thing a viewer's socket makes others receive: a name and a cursor, a few of them at most. */
const READER_AWARENESS_MAX_BYTES = 1024 * 1024;

/**
 * The largest state vector (sync step 1) read from a socket that cannot write: decoding it and answering it run on the
 * event loop, and 15 MiB of one held it for more than a second. An author costs some 7 bytes, so the floor is about
 * 75,000 sessions that ever wrote the page; a room that knows more raises it.
 */
const READER_MIN_VECTOR_BYTES = 512 * 1024;

function readerVectorLimit(docName: string): number {
  const doc = docs.get(docName);
  const own = doc ? Y.encodeStateVector(doc as unknown as Y.Doc).byteLength : 0;
  return Math.max(READER_MIN_VECTOR_BYTES, 4 * own);
}

function isOversizedStep1(raw: ArrayBuffer | Uint8Array, maxBytes: number): boolean {
  return raw.byteLength > maxBytes && isSyncStep1Frame(raw);
}

function readerServer(docName: string): WS.WebSocketServer {
  const doc = docs.get(docName);
  const state = doc ? Y.encodeStateAsUpdate(doc as unknown as Y.Doc).byteLength : 0;
  return new WS.WebSocketServer({ noServer: true, maxPayload: Math.max(READER_MIN_PAYLOAD_BYTES, 3 * state) });
}

/** The room name of an upgrade path; '' when there is none to be had. */
function decodedRoomName(path: string): string {
  try {
    const name = decodeURIComponent(path);
    return name.includes('\0') ? '' : name;
  } catch {
    return '';
  }
}

/** The table `id` as its page shows it, for server/shownRoom.ts. */
function showTable(shown: Y.Doc, id: string): void {
  const table = getLiveTable(id);
  if (!table) return;
  const roots = tableRoots(shown);
  if (!isTableYDocSeeded(shown)) {
    seedTableYDoc(shown, table); // the reconcile adds rows one by one: seconds for a large table
    roots.meta.set(TABLE_SEEDED_KEY, true);
    return;
  }
  reconcileTableYDoc(shown, table);
  // The reconcile leaves the values of a column that is gone in the rows.
  const keys = new Set(['id', ROW_RANK_KEY, ...table.columns.map((column) => column.id)]);
  for (const row of roots.rows.toArray()) for (const key of [...row.keys()]) if (!keys.has(key)) row.delete(key);
}

/** The whiteboard of `room` as it is drawn: no deleted shape, no image only such a shape used, nobody's account id. */
function showBoard(shown: Y.Doc, room: Y.Doc): void {
  const { elements, board, files } = boardRoots(room);
  const live = new Map<string, unknown>();
  const used = new Map<string, unknown>();
  for (const el of elements.values()) {
    if (el.isDeleted) continue;
    const customData = { ...(el as { customData?: Record<string, unknown> }).customData };
    delete customData.folioCreatedBy;
    delete customData.folioUpdatedBy;
    live.set(el.id, { ...el, customData });
    if (el.fileId && files.has(el.fileId)) used.set(el.fileId, files.get(el.fileId));
  }
  // `<element>|<emoji>|<account>` (web/src/diagrams/reactionsModel.ts): a number stands for the account, so the count stays.
  const reactions = new Map<string, unknown>();
  const counts = new Map<string, number>();
  for (const key of [...room.getMap('reactions').keys()].sort()) {
    const [element, emoji] = key.split('|');
    if (!emoji || !live.has(element)) continue;
    const at = (counts.get(`${element}|${emoji}`) ?? 0) + 1;
    counts.set(`${element}|${emoji}`, at);
    reactions.set(`${element}|${emoji}|${at}`, { at });
  }
  for (const [name, wanted] of Object.entries({ elements: live, files: used, board: new Map(boardAppStateEntries(board.toJSON())), reactions })) {
    const map = shown.getMap<unknown>(name);
    for (const key of [...map.keys()]) if (!wanted.has(key)) map.delete(key);
    for (const [key, value] of wanted) if (!deepEquals(map.get(key), value)) map.set(key, value);
  }
}

/** Wires a ws.Server onto the Fastify http.Server for upgrade requests under /collab/<pageId>. */
export function attachToServer(httpServer: HttpServer): void {
  const wss = new WS.WebSocketServer({ noServer: true });
  httpServer.on('upgrade', (req, socket, head) => {
    void (async () => {
      const url = new URL(req.url ?? '/', 'http://internal');
      if (!url.pathname.startsWith('/collab')) return;
      // A standby, draining or fenced pod opens no room (cluster mode).
      const generation = cluster.getHeldLease()?.generation;
      const admitted = () => cluster.acceptsTraffic() && (!cluster.isClusterMode() || (generation !== undefined && cluster.getHeldLease()?.generation === generation));
      if (!admitted()) {
        rejectUpgrade(socket, 503, 'Service Unavailable');
        return;
      }
      // A name that does not decode, or holds a NUL the database takes for no text, is the caller's mistake.
      const docName = decodedRoomName(url.pathname.replace(/^\/collab\/?/, ''));
      if (!docName) {
        rejectUpgrade(socket, 400, 'Bad Request');
        return;
      }

      // Raw upgrade request: never passes through Fastify/@fastify/cookie, so the
      // session cookie is parsed by hand here (session.parseCookieHeader).
      //
      // Deliberately session.userForToken (cookie-hash lookup only), NOT
      // session.resolveAuth/userForRequest — round 7's PAT Bearer support is
      // intentionally NOT wired in here. DEV-PLAN round 7: "WS /collab does
      // NOT accept a PAT (cookie-only)". A PAT is meant for scripted/MCP callers making
      // discrete, auditable calls (each write attributed to the token owner,
      // MCP writes flagged source=mcp); the live collaborative editor's Y.Doc
      // session is a browser-only concept with no equivalent "scope" story for
      // an open-ended real-time stream, so it stays cookie-only.
      const cookieToken = session.upgradeSessionToken(req);
      // Before anything about access is read: a change from here on is judged again once the socket is open.
      const mark = accessMark();
      const user = await session.userForToken(cookieToken);
      // An unknown page and one the caller may not open answer alike (401 anonymous, 404 signed in), so the
      // room name is no existence probe. 'dir:' ids are synthetic folder nodes, never a room.
      const deny = () => rejectUpgrade(socket, user ? 404 : 401, user ? 'Not Found' : 'Unauthorized');
      const entry = docName.startsWith('dir:') ? undefined : await storage.getEntry(docName);
      if (!entry) {
        deny();
        return;
      }

      const credentials: CollabCredentials = {
        sessionToken: cookieToken,
        shareToken: url.searchParams.get('share'),
        expectedOwner: url.searchParams.get('offlineOwner'),
      };
      const access = await resolveCollabAccess(user, credentials, entry);
      if (!access) {
        deny();
        return;
      }
      const { role, guestIdentity } = access;
      // A pdf/office/canvas/base/artifact page is never a Yjs document: nothing for a room to hold. Checked only
      // once access is established, so the kind of a page the caller cannot open is not revealed either.
      if (entry.kind === 'pdf' || entry.kind === 'office' || entry.kind === 'canvas' || entry.kind === 'base' || entry.kind === 'artifact') {
        rejectUpgrade(socket, 400, 'Bad Request');
        return;
      }

      if (!admitted()) return rejectUpgrade(socket, 503, 'Service Unavailable');
      // A table tab from before `$rank` would write rows the order cannot see: it stays connected, read-only, until reloaded.
      const staleTableClient = entry.kind === 'table' && url.searchParams.get('tableOrder') !== 'rank';
      if (session.roleAtLeast(role, 'editor') && !staleTableClient) {
        gitSync.recordEditor(entry.space, guestIdentity ?? { name: user!.name, email: user!.email });
      }

      // What they name opens no file of the space (guestLinks.ts).
      const guestWriter = access.via === 'share' && session.roleAtLeast(role, 'editor') && (entry.kind === 'doc' || entry.kind === 'table');
      let upgraded = false;
      let room: Y.Doc | undefined;
      const guestGone = () => {
        guestLeaves(docName, () => savedToFile(docName, room)).catch((err: unknown) => {
          // eslint-disable-next-line no-console
          console.error(`[collab] could not note that the guest left ${docName}:`, err instanceof Error ? err.message : err);
        });
      };

      // Round 8 P0 fix: seed (or await another connection's already-in-flight
      // seed of) this doc BEFORE handing off to setupWSConnection — see
      // ensureDocSeeded's doc comment above for the full story. Applies
      // identically whether `user` or `guestIdentity` got us here; this was
      // never actually a cookie-vs-share divergence.
      try {
        await ensureDocSeeded(docName);
        room = docs.get(docName);
        if (guestWriter && !socket.destroyed) {
          socket.once('close', () => {
            if (!upgraded) guestGone();
          });
          await guestArrives(docName);
        }
      } catch (err) {
        // eslint-disable-next-line no-console
        console.error(`[collab] failed to seed doc ${docName} before accepting a connection:`, err);
        rejectUpgrade(socket, 500, 'Internal Server Error');
        return;
      }

      if (!admitted()) return rejectUpgrade(socket, 503, 'Service Unavailable');
      const reader = access.via === 'public' || role === 'viewer' || staleTableClient;
      (reader ? readerServer(docName) : wss).handleUpgrade(req, socket, head, (conn) => {
        // Only a socket the SESSION opened (not a share link / public visit) is closed when the session is revoked or the account deactivated.
        if (access.via === 'session' && user && cookieToken) trackConnection(user.id, cookieToken, conn);
        // Anonymous visitor of a public site: read-only AND silent.
        if (access.via === 'public') makeSilentViewer(conn, readerVectorLimit(docName));
        else if (role === 'viewer' || staleTableClient) makeReadOnly(conn, readerVectorLimit(docName));
        else refuseDeepUpdates(conn, docName);
        upgraded = true;
        // The room of a table or a whiteboard holds what its page no longer shows: not for a visitor who only reads.
        if (access.via !== 'session' && role === 'viewer' && (entry.kind === 'table' || entry.kind === 'board')) {
          const room = docs.get(docName);
          if (!room) return conn.close(1011); // setupWSConnection would open the room itself
          serveShownRoom(conn, room, (shown) => (entry.kind === 'table' ? showTable(shown, docName) : showBoard(shown, room)));
        }
        setupWSConnection(conn, req, { docName });
        if (guestWriter) (conn as MinimalEmitter).on('close', guestGone);
        if (entry.kind === 'board') signBoardWrites(docs.get(docName)!, conn, user?.id ?? `guest:${guestIdentity!.name}`);
        if (entry.kind === 'table') guardTableWrites(docs.get(docName)!, conn);
        // After setupWSConnection, so our listener runs alongside its own.
        let askedAt = -Infinity;
        (conn as MinimalEmitter).on('message', (...args: unknown[]) => {
          const raw = args[0] as ArrayBuffer | Uint8Array;
          const room = docs.get(docName);
          if (room) reopenStuckRoom(docName, room);
          if (room && dropPendingUpdates(room) && performance.now() - askedAt > RESEND_PAUSE_MS) {
            askedAt = performance.now();
            replyWithOwnStateVector(conn, docName);
          }
          if (isSyncStep1Frame(raw)) replyWithOwnStateVector(conn, docName);
        });
        trackCollabSocket({ socket: conn, credentials, entry, granted: access }, mark);
      });
    })().catch((err: unknown) => {
      // The message only: the request's address and cookies can hold a share link or a session.
      // eslint-disable-next-line no-console
      console.error('[collab] upgrade failed:', err instanceof Error ? err.message : String(err));
      rejectUpgrade(socket, 500, 'Internal Server Error');
    });
  });
}
