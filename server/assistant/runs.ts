/**
 * AI assistant — RunManager (05.09.2026, db/migrations/024_ai_runs.sql).
 *
 * The principle: an agent run is a server job (an `ai_runs` row + in-memory
 * RunState), NOT an action that lasts inside one HTTP request. `startRun`
 * returns `{ runId, conversationId }` at once; the run itself, through
 * `runAssistant`, is fire-and-forget (`executeRun`, not awaited by the
 * caller). The HTTP level (routes.ts) only subscribes to events through
 * `subscribe`/`peek`/`loadTerminalFromDb` — a dropped connection NEVER
 * cancels a run, only an explicit `stop()` does.
 *
 * The event buffer of a run (everything except `ping`) is kept in memory with
 * a sequential `seq`, so a late or repeated subscriber (after F5, or a second
 * viewer) gets replay(seq > since) and then live events. The terminal event
 * (complete/stopped/error) sits in the buffer too — so a subscription that
 * joined AFTER the run finished (while it is still in memory, until the
 * 15-minute eviction) gets the replay with the terminal event at once and
 * waits for nothing live.
 *
 * Persistence to the database (`ai_runs.text`/`step_status`/`step_label`) is
 * throttled to once per 5 s, SO THAT after F5 or a restart the database shows
 * what the agent managed to do; the terminal fields
 * (`status`/`finished_at`/`error`/`message_id`) are written synchronously and
 * unconditionally at the moment of completion.
 *
 * `onTextDelta` calls (the Cursor SDK emits them practically per token) do
 * NOT become `delta` events one to one — they go through `deltaBatcher.ts`,
 * which coalesces them into ~DELTA_BATCH_MS windows before `emit()`
 * (22.09.2026, the "one letter at a time" complaint). `run.text` (the
 * snapshot for F5/reconnect) stays synchronous every time; only the outgoing
 * event is batched.
 */
import { randomUUID } from 'node:crypto';
import type {
  AssistantMessage,
  AssistantRunEvent,
  AssistantRunInfo,
  AssistantRunMode,
  AssistantRunStatus,
  AssistantRunStep,
  User,
} from '../../shared/contracts.js';
import { conflict, pageSaving } from '../errors.js';
import type { PoolClient } from 'pg';
import { getPool, query, queryOne, withTransaction } from '../db/pool.js';
import { historyHeldClosedContentSql, noteClosedContent } from './analytics.js';
import { openPageOf } from './workspace.js';
import * as assistantStore from './store.js';
import type { AssistantConversationRow } from './store.js';
import { AssistantRunCancelledError } from './cursorRuntime.js';
import { runAssistant } from './runtime/index.js';
import type { AssistantRoute } from './runtime/types.js';
import { createDeltaBatcher, type DeltaBatcher } from './deltaBatcher.js';
import { authorizeAssistantNavigation } from './access.js';
import { createGenerationProgress, realToolName, type GenerationProgress, type GenerationProgressTracker } from './genProgress.js';
import { createApprovalStore, type ApprovalStore, type DecideResult } from './runtime/guard/approvals.js';
import { createRunTiming, type RunTiming, type RunTimingSnapshot } from './runTiming.js';
import { reconcileFinalText, withParagraphGap } from './runText.js';
import * as cluster from '../cluster/index.js';
import { trackAccountWork } from '../accountWork.js';
import { confinementOf } from './runtime/confinement.js';

/** After a distributive Omit — plain `Omit<Union, K>` collapses a discriminated union to its common-key intersection, silently dropping the per-variant fields (`message`, `text`, `code`, …). This distributes over each member first. */
type DistributiveOmit<T, K extends keyof T> = T extends unknown ? Omit<T, K> : never;
type BufferableEvent = DistributiveOmit<Exclude<AssistantRunEvent, { type: 'ping' }>, 'seq'>;
/** The subset of AssistantRunEvent that actually carries `seq` — i.e. everything but `ping` (never buffered, see PING_INTERVAL_MS's own comment). This is what `RunState.events` holds, so reading `.seq` back off it doesn't need a `ping` guard every time. */
type BufferedEvent = Extract<AssistantRunEvent, { seq: number }>;

interface RunState {
  id: string;
  conversationId: string;
  userId: string;
  runMode: AssistantRunMode;
  status: AssistantRunStatus;
  step: AssistantRunStep | null;
  text: string;
  error: string | null;
  messageId: string | null;
  startedAt: string;
  finishedAt: string | null;
  events: BufferedEvent[];
  seq: number;
  subscribers: Set<(event: AssistantRunEvent) => void>;
  abort: AbortController;
  cancel?: () => Promise<void>;
  pingTimer?: NodeJS.Timeout;
  /** Refreshes ai_runs.heartbeat_at while the run is live (stops at the terminal state, or when its final write is pending). */
  heartbeatTimer?: NodeJS.Timeout;
  lastPersist: number;
  donePromise: Promise<void>;
  resolveDone: () => void;
  /** Coalesces onTextDelta's per-token calls into ~DELTA_BATCH_MS frames before they become `delta` events — see deltaBatcher.ts's doc comment for the "one letter at a time" report this fixes. */
  deltaBatcher: DeltaBatcher;
  /** Conversation model id, for the timing summary. */
  model: string;
  /** Turns the SDK's thinking / partial-tool-call / token updates into a throttled "~N tokens" step. */
  progress: GenerationProgressTracker;
  /** Per-step timing of the run (logged at the end, persisted to ai_runs.timing). */
  timing: RunTiming;
  /** Pending user approvals of delete tools (hardened Agent runs). */
  approvals: ApprovalStore;
  /** A tool call (or another non-text event) happened since the last text: the next text chunk starts a new paragraph. */
  textGap: boolean;
  /** Cluster mode: the pod that owns the ai_runs row (every write is guarded by it); null in single-instance mode. */
  podId: string | null;
  /** runsFenceGeneration when the run started: a fence since then makes every later write of this run a no-op. */
  fenceGen: number;
  fenced: boolean;
  /** Takes the run off the account's list (accountWork.ts): deactivating the account aborts what is on it. */
  untrackAccount?: () => void;
}

/** Bumped by fenceAllRuns (cluster fence / step-down). */
let runsFenceGeneration = 0;

function isFenced(run: RunState): boolean {
  return run.fenced || run.fenceGen !== runsFenceGeneration;
}

/** The pod that owns new runs: its id in cluster mode, null otherwise. */
function currentPodId(): string | null {
  return cluster.isClusterMode() ? (cluster.getHeldLease()?.podId ?? cluster.clusterRuntime()?.podId ?? null) : null;
}

/** Live runs — kept 15 min after a terminal state (for late subscribers/replay), then only `ai_runs` in the DB has the history. */
const runsById = new Map<string, RunState>();
/** conversationId -> runId, ONLY while that run is `running` — the "one run per conversation" gate and the `activeRun`/`activeRunId` lookups. Deleted the moment a run settles. */
const activeByConversation = new Map<string, string>();

const TERMINAL_STATUSES: ReadonlySet<AssistantRunStatus> = new Set(['done', 'error', 'cancelled']);
const RETAIN_MS = 15 * 60_000;
// Overridable only for runs.test.ts (real time, no fake timers there) — a
// real subscriber never needs faster than 15s to stay alive through a proxy.
const PING_INTERVAL_MS = Number(process.env.ASSISTANT_RUN_PING_INTERVAL_MS) || 15_000;
const PERSIST_THROTTLE_MS = 5_000;
/** A live run refreshes ai_runs.heartbeat_at this often (overridable for tests only). */
const HEARTBEAT_INTERVAL_MS = Number(process.env.ASSISTANT_RUN_HEARTBEAT_MS) || 15_000;
/** A `running` row whose heartbeat is older than this belongs to a process that is gone: a start in its conversation may release it. */
export const STALE_RUN_HEARTBEAT_MS = Number(process.env.ASSISTANT_RUN_STALE_MS) || 120_000;
/** Backoff between tries of a terminal write that failed (so three tries in all). */
const FINAL_WRITE_BACKOFF_MS = [100, 300];
// Owner report (22.09.2026, "it writes one letter at a time"): the Cursor SDK's own
// onDelta fires per-token; without this, every token became its own NDJSON
// write AND its own client re-render. 75ms sits in the 50-100ms range that
// still reads as a smooth stream to the eye but cuts event/render count by
// roughly 4-8x for a typical token cadence — see deltaBatcher.test.ts.
const DELTA_BATCH_MS = Number(process.env.ASSISTANT_DELTA_BATCH_MS) || 75;
/** At most one "model is thinking / writing a tool call, ~N tokens" status event per this many ms (per phase and tool). */
const PROGRESS_THROTTLE_MS = Number(process.env.ASSISTANT_PROGRESS_THROTTLE_MS) || 500;

function emit(run: RunState, event: BufferableEvent): void {
  run.seq += 1;
  const full = { ...event, seq: run.seq } as BufferedEvent;
  run.events.push(full);
  for (const sub of run.subscribers) sub(full);
}

function pingAll(run: RunState): void {
  for (const sub of run.subscribers) sub({ type: 'ping' });
}

function toRunInfo(run: RunState): AssistantRunInfo {
  return {
    runId: run.id,
    conversationId: run.conversationId,
    runMode: run.runMode,
    status: run.status,
    step: run.step,
    text: run.text,
    seq: run.seq,
    error: run.error,
    messageId: run.messageId,
    startedAt: run.startedAt,
    finishedAt: run.finishedAt,
  };
}

// ---------------------------------------------------------------------------
// DB (ai_runs) — raw here rather than store.ts: tightly coupled to RunState's
// own shape and only ever called from this module.
// ---------------------------------------------------------------------------

interface RawRunRow {
  id: string;
  conversation_id: string;
  user_id: string;
  run_mode: AssistantRunMode;
  status: AssistantRunStatus;
  step_status: string | null;
  step_label: string | null;
  text: string;
  error: string | null;
  message_id: string | null;
  started_at: Date;
  updated_at: Date;
  finished_at: Date | null;
}

/** The partial unique index of migration 073: at most one `running` run per conversation. */
export const ACTIVE_RUN_INDEX = 'ai_runs_one_active_per_conversation';

async function dbInsertRun(client: PoolClient, row: {
  id: string;
  conversationId: string;
  userId: string;
  runMode: AssistantRunMode;
  space: string | null;
  pageId: string | null;
  userMessageId: string;
  podId: string | null;
  confinedSpace: string | null;
}): Promise<void> {
  await client.query(
    `INSERT INTO ai_runs (id, conversation_id, user_id, run_mode, status, space, page_id, user_message_id, pod_id, confined_space, timing)
     VALUES ($1, $2, $3, $4, 'running', $5, $6, $7, $8, $9,
             CASE WHEN ${historyHeldClosedContentSql('$2', '$5')} THEN '{"closedContent": true}'::jsonb END)`,
    [row.id, row.conversationId, row.userId, row.runMode, row.space, row.pageId, row.userMessageId, row.podId, row.confinedSpace],
  );
}

async function dbPersistProgress(run: RunState, progress: { text: string; stepStatus: string | null; stepLabel: string | null }): Promise<void> {
  if (isFenced(run)) return;
  await query(
    `UPDATE ai_runs SET text = $2, step_status = $3, step_label = $4, updated_at = now() WHERE id = $1 AND pod_id IS NOT DISTINCT FROM $5`,
    [run.id, progress.text, progress.stepStatus, progress.stepLabel, run.podId],
  );
}

type Runner = { query: (text: string, params?: unknown[]) => Promise<{ rowCount: number | null }> };
/** Who may still write the row: its pod (null in single-instance mode). */
type RunOwner = { id: string; podId: string | null };
const poolRunner: Runner = { query: (text, params) => getPool().query(text, params) };

type FinalWrite = { status: 'done' | 'error' | 'cancelled'; text: string; messageId: string | null; error: string | null; timing: RunTimingSnapshot | null };

/** The terminal write is conditional on `running`; returns how many rows it changed (0: the row was already settled, by this run's own earlier commit or by someone else). */
async function dbFinishRun(client: Runner, owner: RunOwner, final: FinalWrite): Promise<number> {
  const res = await client.query(
    `UPDATE ai_runs SET status = $2, text = $3, message_id = $4, error = $5, timing = COALESCE(timing || $6::jsonb, $6::jsonb, timing), finished_at = now(), updated_at = now()
      WHERE id = $1 AND status = 'running' AND pod_id IS NOT DISTINCT FROM $7`,
    [owner.id, final.status, final.text, final.messageId, final.error, final.timing ? JSON.stringify(final.timing) : null, owner.podId],
  );
  return res.rowCount ?? 0;
}

/** Thrown inside a finishing transaction when the run's row was no longer `running`: the transaction rolls back (no answer is left behind) and the write is not retried. */
class RunSettledElsewhere extends Error {
  constructor(
    readonly status: string,
    readonly messageId: string | null,
  ) {
    super('the run was released before it finished');
  }
}

const RELEASED_MESSAGE = 'the run was released before it finished';

/** The finishing write of a run: `final` plus the row check. Inside a transaction, a row that is no longer `running` aborts it. */
async function finishInTransaction(client: PoolClient, owner: RunOwner, final: FinalWrite): Promise<void> {
  if ((await dbFinishRun(client, owner, final)) > 0) return;
  const row = await client.query<{ status: string; message_id: string | null }>('SELECT status, message_id FROM ai_runs WHERE id = $1', [owner.id]);
  throw new RunSettledElsewhere(row.rows[0]?.status ?? 'missing', row.rows[0]?.message_id ?? null);
}

/** Errors that a retry cannot cure (SQLSTATE class 22 data exception, 23 integrity violation). */
function isPermanentDbError(err: unknown): boolean {
  const code = (err as { code?: unknown } | null)?.code;
  return typeof code === 'string' && (code.startsWith('22') || code.startsWith('23'));
}

/** Terminal writes that kept failing: retried on the maintenance timer until they land, they hit a permanent error, or MAX_PENDING_ATTEMPTS pass (the stale sweep releases the row anyway). */
const pendingFinals = new Map<string, { final: FinalWrite; attempts: number; podId: string | null; fenceGen: number }>();
const MAX_PENDING_ATTEMPTS = 40;
/** How long the inline first try of an error write may hold back the client's event. */
const INLINE_WRITE_TIMEOUT_MS = 2_500;
let maintenanceTimer: NodeJS.Timeout | undefined;

/** One process-wide timer (started by the first run): retries pending terminal writes and releases abandoned rows. */
function ensureMaintenanceTimer(): void {
  if (maintenanceTimer || maintenanceStopped) return;
  maintenanceTimer = setInterval(() => {
    void flushPendingFinals();
    void sweepStaleRuns();
  }, HEARTBEAT_INTERVAL_MS);
  maintenanceTimer.unref?.();
}

/** Set by a cluster step-down or fence: no maintenance until the next acquisition starts it again. */
let maintenanceStopped = false;

/** Cluster acquisition: (re)starts the maintenance timer. Idempotent. */
export function startMaintenanceTimer(): void {
  maintenanceStopped = false;
  ensureMaintenanceTimer();
}

/** Cluster step-down / fence. Idempotent. */
export function stopMaintenanceTimer(): void {
  maintenanceStopped = true;
  if (maintenanceTimer) clearInterval(maintenanceTimer);
  maintenanceTimer = undefined;
}

async function flushPendingFinals(): Promise<void> {
  for (const [runId, entry] of [...pendingFinals]) {
    if (entry.fenceGen !== runsFenceGeneration) {
      pendingFinals.delete(runId);
      continue;
    }
    try {
      await dbFinishRun(poolRunner, { id: runId, podId: entry.podId }, entry.final);
      pendingFinals.delete(runId);
    } catch (err) {
      entry.attempts += 1;
      if (isPermanentDbError(err) || entry.attempts >= MAX_PENDING_ATTEMPTS) {
        pendingFinals.delete(runId);
        console.error(`assistant run ${runId}: giving up the pending terminal write (${isPermanentDbError(err) ? 'permanent error' : 'too many tries'}):`, err instanceof Error ? err.message : err);
      } else {
        console.warn(`assistant run ${runId}: pending terminal write still failing:`, err instanceof Error ? err.message : err);
      }
    }
  }
}

/** Marks `running` rows with a stale heartbeat as errors, except runs this process is really running. Covers a crashed process, whoever it was. */
async function sweepStaleRuns(): Promise<number> {
  if (cluster.isClusterMode() && !cluster.getHeldLease()) return 0;
  try {
    const live = [...runsById.values()].filter((r) => r.status === 'running').map((r) => r.id);
    const podId = currentPodId();
    const rows = cluster.isClusterMode()
      ? await query<{ id: string }>(
          `UPDATE ai_runs SET status = 'error', error = $3, finished_at = now(), updated_at = now()
            WHERE status = 'running' AND pod_id IS NOT DISTINCT FROM $4
              AND heartbeat_at < now() - make_interval(secs => $1) AND id <> ALL($2::uuid[]) RETURNING id`,
          [STALE_RUN_HEARTBEAT_MS / 1000, live, ABANDONED_MESSAGE, podId],
        )
      : await query<{ id: string }>(
          `UPDATE ai_runs SET status = 'error', error = $3, finished_at = now(), updated_at = now()
            WHERE status = 'running' AND heartbeat_at < now() - make_interval(secs => $1) AND id <> ALL($2::uuid[]) RETURNING id`,
          [STALE_RUN_HEARTBEAT_MS / 1000, live, ABANDONED_MESSAGE],
        );
    if (rows.length > 0) console.warn(`assistant runs: released ${rows.length} abandoned run(s): ${rows.map((r) => r.id).join(', ')}`);
    return rows.length;
  } catch (err) {
    console.warn('assistant runs: stale sweep failed:', err instanceof Error ? err.message : err);
    return 0;
  }
}

const ABANDONED_MESSAGE = 'the run was abandoned (its server stopped sending heartbeats)';

const sleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

/** Runs `write` (a whole transaction or one statement), retrying a transient failure with a short backoff. Throws the last error; a settled-elsewhere marker or a permanent error is not retried. */
async function withFinalRetry<T>(write: () => Promise<T>): Promise<T> {
  for (let i = 0; ; i++) {
    try {
      return await write();
    } catch (err) {
      if (err instanceof RunSettledElsewhere || isPermanentDbError(err) || i >= FINAL_WRITE_BACKOFF_MS.length) throw err;
      await sleep(FINAL_WRITE_BACKOFF_MS[i]!);
    }
  }
}

/**
 * One try now, but never longer than INLINE_WRITE_TIMEOUT_MS (a black-holed database must not hold back the error event, settle or stop).
 * When it fails or times out, retries with backoff and then the pending set run in the background; a permanent error is only logged.
 */
async function persistErrorFinal(run: RunState, final: FinalWrite): Promise<void> {
  if (isFenced(run)) return;
  const attempt = dbFinishRun(poolRunner, run, final).then(() => null);
  let timer: NodeJS.Timeout | undefined;
  const timedOut = new Promise<Error>((resolve) => {
    timer = setTimeout(() => resolve(new Error('the terminal write timed out')), INLINE_WRITE_TIMEOUT_MS);
    timer.unref?.();
  });
  let failure: unknown = null;
  try {
    failure = await Promise.race([attempt.catch((e: unknown) => e), timedOut]);
  } finally {
    clearTimeout(timer);
  }
  if (!failure) return;
  if (isPermanentDbError(failure)) {
    console.error(`assistant run ${run.id}: terminal write rejected, not retried:`, failure instanceof Error ? failure.message : failure);
    return;
  }
  console.warn(`assistant run ${run.id}: failed to persist terminal error:`, failure instanceof Error ? failure.message : failure);
  void withFinalRetry(() => (isFenced(run) ? Promise.resolve(0) : dbFinishRun(poolRunner, run, final))).catch((err) => {
    if (isPermanentDbError(err)) {
      console.error(`assistant run ${run.id}: terminal write rejected, not retried:`, err instanceof Error ? err.message : err);
      return;
    }
    if (isFenced(run)) return;
    pendingFinals.set(run.id, { final, attempts: 0, podId: run.podId, fenceGen: run.fenceGen });
    ensureMaintenanceTimer();
  });
}

/** Test hook: how many terminal writes are waiting for a retry. */
export function pendingFinalCount(): number {
  return pendingFinals.size;
}

async function dbGetRun(runId: string): Promise<RawRunRow | undefined> {
  return queryOne<RawRunRow>('SELECT * FROM ai_runs WHERE id = $1', [runId]);
}

/** Boot recovery (server/index.ts, after runMigrations): a `running` row whose heartbeat is stale means its process died mid-run — there is no in-memory RunState to resume it into, so it is lost. Marked `error` so the conversation doesn't look stuck forever. A row with a fresh heartbeat may belong to another live process (a rolling update) and is left alone; the stale sweep releases it if that process dies too. */
export async function recoverAfterRestart(): Promise<number> {
  const rows = await query<{ id: string }>(
    `UPDATE ai_runs SET status = 'error', error = 'server restarted', finished_at = now(), updated_at = now()
      WHERE status = 'running' AND heartbeat_at < now() - make_interval(secs => $1) RETURNING id`,
    [STALE_RUN_HEARTBEAT_MS / 1000],
  );
  if (rows.length > 0) {
    console.warn(`assistant runs: marked ${rows.length} orphaned running run(s) as error after restart: ${rows.map((r) => r.id).join(', ')}`);
  }
  return rows.length;
}

/**
 * seq stamped on a DB-reconstructed terminal event (loadTerminalFromDb below)
 * — deliberately NOT part of the run's own buffer numbering, because there
 * is no buffer left by the time this is used. It must beat any `since` a
 * reconnecting client could legitimately send, or GET /runs/:runId/events's
 * own `event.seq > since` gate silently drops it and the client (seeing a
 * clean-but-empty response, not an error) just reconnects again forever.
 *
 * This used to be hardcoded to `1`, on the reasoning that "since is at most
 * the run's own last live seq" — backwards: `since` is exactly the count of
 * real events the client already received live BEFORE the run left memory
 * (eviction after RETAIN_MS, or a server restart mid-run), which is often
 * well past 1 for anything but a one-liner reply. Any run with real seq
 * history reconnecting after eviction got `1 > since` = false, an empty
 * body, and `streamOnce` read that as "closed cleanly, no terminal event" —
 * exactly the prod symptom (narration visible, then stuck on
 * "Reconnecting…" with a Stop button, no error, no answer, forever): each
 * reconnect "succeeded" (200, empty body) so subscribeAssistantRun's own
 * give-up budget kept resetting to 0 on every cycle instead of ever
 * expiring into a surfaced error.
 */
const HISTORICAL_EVENT_SEQ = Number.MAX_SAFE_INTEGER;

/** Rebuilds a terminal AssistantRunEvent for a run that is no longer in memory (evicted after RETAIN_MS, or lost across a restart) — used by GET /runs/:runId/events as the one-shot fallback. See HISTORICAL_EVENT_SEQ for why its seq is what it is. */
export async function loadTerminalFromDb(runId: string): Promise<{ userId: string; conversationId: string; event: AssistantRunEvent } | null> {
  const row = await dbGetRun(runId);
  if (!row) return null;
  let event: AssistantRunEvent;
  if (row.status === 'done' && row.message_id) {
    const message = await assistantStore.findMessageById(row.message_id);
    event = message
      ? { type: 'complete', conversationId: row.conversation_id, seq: HISTORICAL_EVENT_SEQ, message: serializeMessage(message) }
      : { type: 'error', code: 'ASSISTANT_PROVIDER_FAILED', seq: HISTORICAL_EVENT_SEQ };
  } else if (row.status === 'cancelled') {
    event = { type: 'stopped', conversationId: row.conversation_id, seq: HISTORICAL_EVENT_SEQ };
  } else {
    // 'error', or a stale 'running' this call raced with recoverAfterRestart on — both surface as an error to the client.
    event = { type: 'error', code: 'ASSISTANT_PROVIDER_FAILED', seq: HISTORICAL_EVENT_SEQ, ...providerErrorFields(row.error) };
  }
  return { userId: row.user_id, conversationId: row.conversation_id, event };
}

function serializeMessage(row: { id: string; role: 'user' | 'assistant'; content: string; createdAt: Date }): AssistantMessage {
  return { id: row.id, role: row.role, content: row.content, createdAt: row.createdAt.toISOString() };
}

// ---------------------------------------------------------------------------
// Public API
// ---------------------------------------------------------------------------

export interface StartRunInput {
  user: User;
  conversation: AssistantConversationRow;
  /** What the model is sent. */
  message: string;
  /** What the conversation keeps and shows as the user's message, when it is not `message` itself (an app-built prompt). */
  displayMessage?: string;
  runMode: AssistantRunMode;
  currentPath: string | null;
  /** The user's local date, YYYY-MM-DD, when the client sent it. */
  localDate?: string;
  space: string | null;
  pageId: string | null;
  /** Which provider, model and credential this run uses (providerRouting.ts). */
  route: AssistantRoute;
  /** Public sites: the published space an anonymous visitor's run is confined to (Ask-only; user = the public visitor system user). */
  publicSpace?: string | null;
}

/**
 * One run per conversation at a time — a second start while one is `running` is a 409, same as the pre-runs.ts `activeConversations` guard.
 *
 * The `space`/`pageId` come from the client, so they are authorized here
 * first (security review F-05): a run for a space the user cannot read is
 * refused before it leaves a message, a run row or a workspace behind. The
 * routes already did this before touching the conversation; this keeps the
 * guarantee for any other caller of the RunManager.
 */
const RUN_IN_PROGRESS_MESSAGE = 'This assistant conversation is already processing a message';

/**
 * Marks the conflicting `running` row as an error when no live run of this process is behind it and either its heartbeat is stale
 * or this process already knows the run is over (its final write is still pending). True when the start may be tried again.
 */
async function releaseStaleRun(conversationId: string): Promise<boolean> {
  if (cluster.isClusterMode() && !cluster.getHeldLease()) return false;
  const podId = currentPodId();
  const row = await queryOne<{ id: string }>(`SELECT id FROM ai_runs WHERE conversation_id = $1 AND status = 'running'`, [conversationId]);
  if (!row) return true; // it finished between the violation and now: just try again
  const local = runsById.get(row.id);
  if (local && local.status === 'running') return false;
  const released = local
    ? await query<{ id: string }>(
        `UPDATE ai_runs SET status = 'error', error = $2, finished_at = now(), updated_at = now()
          WHERE id = $1 AND status = 'running' AND pod_id IS NOT DISTINCT FROM $3 RETURNING id`,
        [row.id, local.error ?? RELEASED_MESSAGE, podId],
      )
    : cluster.isClusterMode()
      ? await query<{ id: string }>(
          `UPDATE ai_runs SET status = 'error', error = $3, finished_at = now(), updated_at = now()
            WHERE id = $1 AND status = 'running' AND pod_id IS NOT DISTINCT FROM $4
              AND heartbeat_at < now() - make_interval(secs => $2) RETURNING id`,
          [row.id, STALE_RUN_HEARTBEAT_MS / 1000, ABANDONED_MESSAGE, podId],
        )
      : await query<{ id: string }>(
          `UPDATE ai_runs SET status = 'error', error = $3, finished_at = now(), updated_at = now()
            WHERE id = $1 AND status = 'running' AND heartbeat_at < now() - make_interval(secs => $2) RETURNING id`,
          [row.id, STALE_RUN_HEARTBEAT_MS / 1000, ABANDONED_MESSAGE],
        );
  if (released.length > 0) console.warn(`assistant runs: released abandoned run ${row.id} of conversation ${conversationId}`);
  return released.length > 0;
}

function isActiveRunViolation(err: unknown): boolean {
  const e = err as { code?: string; constraint?: string } | null;
  return e?.code === '23505' && e.constraint === ACTIVE_RUN_INDEX;
}

export async function startRun(input: StartRunInput): Promise<{ runId: string; conversationId: string }> {
  const startFenceGen = runsFenceGeneration;
  const startLease = cluster.isClusterMode() ? cluster.getHeldLease() : null;
  if (cluster.isClusterMode() && !startLease) throw pageSaving();
  const checkStartNotFenced = () => {
    if (!cluster.acceptsTraffic() || startFenceGen !== runsFenceGeneration) throw pageSaving();
    if (cluster.isClusterMode() && cluster.getHeldLease()?.generation !== startLease?.generation) throw pageSaving();
  };
  await authorizeAssistantNavigation(input.user, input);
  checkStartNotFenced();
  if (input.publicSpace && input.runMode !== 'ask') throw conflict('a public-site assistant run is Ask-only');
  const confinedSpace = confinementOf(input);
  const conversationId = input.conversation.id;
  if (activeByConversation.has(conversationId)) throw conflict(RUN_IN_PROGRESS_MESSAGE);

  const runId = randomUUID();
  const podId = startLease ? startLease.podId : currentPodId();
  // Reserve the slot synchronously (before the first await) so two concurrent
  // POSTs for the same conversation can't both pass the check above.
  activeByConversation.set(conversationId, runId);
  try {
    for (let attempt = 0; ; attempt++) {
      checkStartNotFenced();
      try {
        // The user's message and the run row are one unit: either both exist or neither. The unique index
        // (migration 073) is the real "one active run per conversation" guard; the in-memory check above is a fast path.
        await withTransaction(async (client) => {
          const userMessage = await assistantStore.insertMessage(conversationId, 'user', input.displayMessage ?? input.message, client);
          await dbInsertRun(client, {
            id: runId,
            conversationId,
            userId: input.user.id,
            runMode: input.runMode,
            space: input.space ?? null,
            pageId: input.pageId ?? null,
            userMessageId: userMessage.id,
            podId,
            confinedSpace,
          });
          checkStartNotFenced();
        });
        break;
      } catch (err) {
        if (!isActiveRunViolation(err)) throw err;
        // A row nobody will finish (its process died, or its final write never landed) must not block the conversation forever.
        if (attempt === 0 && (await releaseStaleRun(conversationId))) continue;
        throw conflict(RUN_IN_PROGRESS_MESSAGE);
      }
    }
    checkStartNotFenced();
  } catch (err) {
    if (activeByConversation.get(conversationId) === runId) activeByConversation.delete(conversationId);
    throw err;
  }

  let resolveDone!: () => void;
  const donePromise = new Promise<void>((resolve) => {
    resolveDone = resolve;
  });
  // deltaBatcher's onFlush closes over `run`, which doesn't exist yet at
  // object-literal time — declared with `let` and assigned right after.
  let run!: RunState;
  const abort = new AbortController();
  const deltaBatcher = createDeltaBatcher({
    intervalMs: DELTA_BATCH_MS,
    onFlush: (text) => emit(run, { type: 'delta', text }),
  });
  const progress = createGenerationProgress({
    intervalMs: PROGRESS_THROTTLE_MS,
    onProgress: (p) => setProgress(run, p),
  });
  run = {
    id: runId,
    conversationId,
    userId: input.user.id,
    runMode: input.runMode,
    status: 'running',
    step: { status: 'starting' },
    text: '',
    error: null,
    messageId: null,
    startedAt: new Date().toISOString(),
    finishedAt: null,
    events: [],
    seq: 0,
    subscribers: new Set(),
    abort,
    lastPersist: 0,
    donePromise,
    resolveDone,
    deltaBatcher,
    model: input.route.provider === 'cursor' ? input.route.modelId : `${input.route.provider}:${input.route.modelId}`,
    progress,
    timing: createRunTiming(),
    approvals: createApprovalStore({
      signal: abort.signal,
      onRequested: (request) => emit(run, { type: 'approval_requested', ...request }),
      onResolved: (resolved) => emit(run, { type: 'approval_resolved', ...resolved }),
    }),
    textGap: false,
    podId,
    fenceGen: startFenceGen,
    fenced: false,
  };
  runsById.set(runId, run);
  run.untrackAccount = trackAccountWork(run.userId, () => abortRun(run));
  run.pingTimer = setInterval(() => pingAll(run), PING_INTERVAL_MS);
  run.pingTimer.unref?.();
  ensureMaintenanceTimer();
  run.heartbeatTimer = setInterval(() => {
    if (run.status !== 'running') return;
    if (isFenced(run)) return;
    void query(`UPDATE ai_runs SET heartbeat_at = now() WHERE id = $1 AND status = 'running' AND pod_id IS NOT DISTINCT FROM $2`, [run.id, run.podId]).catch((err) => {
      console.warn(`assistant run ${run.id}: heartbeat failed:`, err instanceof Error ? err.message : err);
    });
  }, HEARTBEAT_INTERVAL_MS);
  run.heartbeatTimer.unref?.();
  emit(run, { type: 'status', status: 'starting' });
  console.log(`assistant run ${runId}: started (conversation ${conversationId}, mode ${input.runMode})`);

  void executeRun(run, input);

  return { runId, conversationId };
}

function setStep(run: RunState, step: AssistantRunStep): void {
  if (
    run.step &&
    run.step.status === step.status &&
    run.step.label === step.label &&
    run.step.tokens === step.tokens &&
    run.step.generating === step.generating
  ) {
    return;
  }
  // Flush any buffered delta text FIRST — otherwise a status change (tool
  // call, thinking) could reach subscribers before the text that preceded it
  // once that text's own batch timer finally fires, scrambling the visible
  // order (text after "calling tool X" when it was actually written before).
  run.deltaBatcher.flush();
  run.step = step;
  emit(run, {
    type: 'status',
    status: step.status,
    label: step.label,
    ...(step.tokens !== undefined ? { tokens: step.tokens } : {}),
    ...(step.generating ? { generating: true } : {}),
  });
}

/** The model is producing output that is not reply text yet: show "thinking / writing a tool call, ~N tokens" (counters only, never the content). */
function setProgress(run: RunState, progress: GenerationProgress): void {
  if (run.status !== 'running') return;
  if (progress.phase === 'thinking') {
    setStep(run, { status: 'thinking', tokens: progress.tokens });
  } else {
    setStep(run, { status: 'tool', ...(progress.tool ? { label: progress.tool } : {}), tokens: progress.tokens, generating: true });
  }
  maybePersist(run);
}

/** One structured, content-free line per timing event: `assistant run timing {"event":…,"runId":…}`. */
function logTiming(run: RunState, event: string, fields: Record<string, unknown>): void {
  console.log('assistant run timing', JSON.stringify({ event, runId: run.id, ...fields }));
}

/** The timing summary to persist with the terminal write — taken before the write, logged by `logTimingSummary` once the outcome is known. */
function snapshotTiming(run: RunState): RunTimingSnapshot {
  return run.timing.snapshot();
}

/** Final timing summary, one structured line per run. */
function logTimingSummary(run: RunState, snapshot: RunTimingSnapshot, outcome: 'done' | 'error' | 'cancelled'): void {
  logTiming(run, 'summary', {
    mode: run.runMode,
    model: run.model,
    outcome,
    warm: snapshot.warm,
    totalMs: snapshot.totalMs,
    toolsReadyMs: snapshot.toolsReadyMs,
    agentReadyMs: snapshot.agentReadyMs,
    sentMs: snapshot.sentMs,
    firstDeltaMs: snapshot.firstDeltaMs,
    firstTextMs: snapshot.firstTextMs,
    turns: snapshot.turns,
    toolCalls: snapshot.toolCalls,
    toolMs: snapshot.toolMs,
    inputTokens: snapshot.inputTokens,
    outputTokens: snapshot.outputTokens,
    tools: snapshot.tools.map((t) => `${t.tool}:${t.ms}${t.ok ? '' : ':err'}`),
  });
}

function maybePersist(run: RunState): void {
  const now = Date.now();
  if (now - run.lastPersist < PERSIST_THROTTLE_MS) return;
  run.lastPersist = now;
  void dbPersistProgress(run, { text: run.text, stepStatus: run.step?.status ?? null, stepLabel: run.step?.label ?? null }).catch((err) => {
    console.warn(`assistant run ${run.id}: progress persist failed:`, err instanceof Error ? err.message : err);
  });
}

async function executeRun(run: RunState, input: StartRunInput): Promise<void> {
  try {
    let replyText: string;
    try {
      // The prompt names the open page, whatever tool is called later. A confined run is not told about a closed one.
      const openPage = input.space && !input.publicSpace && confinementOf(input) === null ? await openPageOf(input) : undefined;
      if (openPage) await noteClosedContent(run.id, input.space!, [JSON.stringify([openPage.id])]);
      replyText = await runAssistant({
        runId: run.id,
        route: input.route,
        user: input.user,
        conversation: input.conversation,
        message: input.message,
        currentPath: input.currentPath,
        localDate: input.localDate,
        space: input.space,
        pageId: input.pageId,
        runMode: input.runMode,
        publicSpace: input.publicSpace ?? null,
        signal: run.abort.signal,
        onRun: (cursorRun) => {
          run.cancel = () => cursorRun.cancel();
        },
        onUpdate: (update) => {
          const first = run.timing.onUpdate(update);
          if (first.firstDelta !== null) logTiming(run, 'first_delta', { type: update.type, ms: first.firstDelta });
          if (first.firstText !== null) logTiming(run, 'first_text', { ms: first.firstText });
          if (update.type === 'tool-call-started' || update.type === 'tool-call-completed' || update.type === 'partial-tool-call' || update.type === 'step-started') {
            run.textGap = true;
          }
          run.progress.handle(update);
          // The tool is done; the model's next round is silent until it writes again — not "working with X".
          if (update.type === 'tool-call-completed' && run.status === 'running') setStep(run, { status: 'thinking' });
        },
        onMilestone: (milestone) => {
          logTiming(run, milestone.replace('-', '_'), { ms: run.timing.milestone(milestone) });
        },
        onWarm: (warm) => run.timing.setWarm(warm),
        requestApproval: (request) => (run.status === 'running' ? run.approvals.request(request) : Promise.resolve({ decision: 'deny' as const })),
        onGuard: (guard) => {
          run.timing.setGuard(guard);
          if (guard.injectionHits > 0 || guard.loopHints > 0 || guard.loopStops > 0 || guard.redactions > 0) {
            logTiming(run, 'guard', { ...guard });
          }
        },
        onToolFinished: (timing) => {
          run.timing.toolFinished(timing);
          logTiming(run, 'tool', { tool: timing.tool, ms: timing.ms, ok: timing.ok });
        },
        onTextDelta: (delta) => {
          // run.text (the snapshot a reconnecting/F5'd client sees via
          // GET /api/assistant/chat's activeRun, and what maybePersist
          // writes to ai_runs) stays updated on EVERY call, synchronously —
          // only the live `delta` EVENT to subscribers is batched below.
          const text = withParagraphGap(run.text, delta, run.textGap);
          if (delta) run.textGap = false;
          run.text += text;
          setStep(run, { status: 'writing' }); // no-op after the first delta (see setStep's dedup guard) — flushes only the true first token, not the whole stream
          run.deltaBatcher.push(text);
          maybePersist(run);
        },
        onTool: (name) => {
          setStep(run, { status: 'tool', label: name });
          maybePersist(run);
        },
        onEvent: (event) => {
          // While the "~N tokens" counter is on screen, the SDK's own thinking / still-running tool_call
          // messages (the same deltas, converted) must not overwrite it with the bare status every time.
          if (event.type === 'thinking') {
            if (run.step?.tokens !== undefined) return;
            setStep(run, { status: 'thinking' });
          } else if (event.type === 'tool_call') {
            if (run.step?.generating && event.status === 'running') return;
            setStep(run, { status: 'tool', label: realToolName(event.name, event.args) });
          } else if (event.type === 'task' && event.text) {
            setStep(run, { status: 'thinking', label: event.text });
          } else {
            return;
          }
          maybePersist(run);
        },
      });
    } catch (err) {
      if (err instanceof AssistantRunCancelledError || run.abort.signal.aborted) {
        await finishCancelled(run);
        return;
      }
      throw err;
    }
    await finishDone(run, replyText);
  } catch (err) {
    await finishError(run, withoutSecret(err, input.route.secret));
  }
}

const MAX_PROVIDER_DETAIL_CHARS = 200;

/** A short reason for the client: key-like strings and bearer tokens removed, one line, capped. The stored message was already stripped of the credential itself. */
export function providerErrorFields(message: string | null): { detail?: string; httpStatus?: number } {
  if (!message) return {};
  const detail = message
    .replace(/Bearer\s+\S+/gi, 'Bearer [redacted]')
    .replace(/\b(?:sk|key|tok|pat|ghp|xox[a-z])[-_][A-Za-z0-9_-]{12,}/gi, '[redacted]')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, MAX_PROVIDER_DETAIL_CHARS);
  if (!detail) return {};
  const status = /\b(?:HTTP|status)\s+(\d{3})\b/i.exec(detail);
  return { detail, ...(status ? { httpStatus: Number(status[1]) } : {}) };
}

/** Whatever a provider library put in the message, the credential itself never reaches ai_runs.error or the log. */
function withoutSecret(err: unknown, secret: string): unknown {
  const message = err instanceof Error ? err.message : String(err);
  if (!secret || !message.includes(secret)) return err;
  return new Error(message.split(secret).join('[redacted]'));
}

async function finishDone(run: RunState, replyText: string): Promise<void> {
  if (isFenced(run)) return settle(run);
  // Any text still sitting in the batcher's buffer becomes its own `delta`
  // event now, ahead of `complete` — a live subscriber's streamText should
  // already equal the final text by the time `complete` arrives, not jump.
  run.deltaBatcher.flush();
  // The saved message reads like the live bubble did (paragraph gaps between turns) when the SDK's result is the same words.
  replyText = reconcileFinalText(run.text, replyText);
  const timing = snapshotTiming(run);
  // The answer and the terminal state of the run are one unit: a crash cannot leave a `done` run without its answer, or an answer with a run still `running`.
  let saved: assistantStore.AssistantMessageRow | null;
  try {
    saved = await withFinalRetry(() => {
      if (isFenced(run)) return Promise.resolve(null);
      return withTransaction(async (client) => {
        const message = await assistantStore.insertMessage(run.conversationId, 'assistant', replyText, client);
        await finishInTransaction(client, run, { status: 'done', text: replyText, messageId: message.id, error: null, timing });
        return message;
      });
    });
  } catch (err) {
    if (isFenced(run)) return settle(run);
    // The row is `done` with a message: an earlier try of this very write committed although its client saw an error. Take that answer, never a second one.
    const stored = err instanceof RunSettledElsewhere && err.status === 'done' && err.messageId ? await assistantStore.findMessageById(err.messageId) : null;
    if (!stored) throw err instanceof RunSettledElsewhere ? new Error(RELEASED_MESSAGE) : err;
    saved = stored;
    replyText = stored.content;
  }
  if (!saved || isFenced(run)) return settle(run);
  run.status = 'done';
  run.text = replyText;
  run.messageId = saved.id;
  run.finishedAt = new Date().toISOString();
  logTimingSummary(run, timing, 'done');
  console.log(`assistant run ${run.id}: done (conversation ${run.conversationId})`);
  emit(run, { type: 'complete', conversationId: run.conversationId, message: serializeMessage(saved) });
  settle(run);
}

async function finishCancelled(run: RunState): Promise<void> {
  if (isFenced(run)) return settle(run);
  run.deltaBatcher.flush();
  const timing = snapshotTiming(run);
  let messageId: string | null;
  try {
    messageId = await withFinalRetry(() => {
      if (isFenced(run)) return Promise.resolve(null);
      return withTransaction(async (client) => {
        const saved = run.text.trim() ? await assistantStore.insertMessage(run.conversationId, 'assistant', run.text, client) : null;
        await finishInTransaction(client, run, { status: 'cancelled', text: run.text, messageId: saved?.id ?? null, error: null, timing });
        return saved?.id ?? null;
      });
    });
  } catch (err) {
    if (isFenced(run)) return settle(run);
    // An earlier try of this write committed although its client saw an error: keep that outcome.
    if (err instanceof RunSettledElsewhere && err.status === 'cancelled') messageId = err.messageId;
    else throw err instanceof RunSettledElsewhere ? new Error(RELEASED_MESSAGE) : err;
  }
  if (isFenced(run)) return settle(run);
  run.messageId = messageId;
  run.status = 'cancelled';
  run.finishedAt = new Date().toISOString();
  logTimingSummary(run, timing, 'cancelled');
  console.log(`assistant run ${run.id}: cancelled (conversation ${run.conversationId})`);
  emit(run, { type: 'stopped', conversationId: run.conversationId });
  settle(run);
}

async function finishError(run: RunState, err: unknown): Promise<void> {
  if (isFenced(run)) return settle(run);
  run.deltaBatcher.flush();
  const message = err instanceof Error ? err.message : String(err);
  const timing = snapshotTiming(run);
  // One try inline; a failing write goes on in the background (retries, then the pending set) and never holds back the event.
  await persistErrorFinal(run, { status: 'error', text: run.text, messageId: null, error: message, timing });
  run.status = 'error';
  run.error = message;
  run.finishedAt = new Date().toISOString();
  logTimingSummary(run, timing, 'error');
  console.warn(`assistant run ${run.id}: provider failed (conversation ${run.conversationId}): ${message}`);
  emit(run, { type: 'error', code: 'ASSISTANT_PROVIDER_FAILED', ...providerErrorFields(message) });
  settle(run);
}

function settle(run: RunState): void {
  if (settled.has(run)) return;
  settled.add(run);
  // Whatever ended the run (done, error, timeout, stop), a request still waiting for the user is denied and can no longer be answered.
  run.approvals.close();
  run.untrackAccount?.();
  if (run.pingTimer) clearInterval(run.pingTimer);
  if (run.heartbeatTimer) clearInterval(run.heartbeatTimer);
  run.deltaBatcher.dispose(); // each finish* already flushed; this only guards a path that somehow didn't
  if (activeByConversation.get(run.conversationId) === run.id) activeByConversation.delete(run.conversationId);
  run.resolveDone();
  const evictTimer = setTimeout(() => runsById.delete(run.id), RETAIN_MS);
  evictTimer.unref?.();
}

const settled = new WeakSet<RunState>();

/** `runId` ownership + status, without the replay side effects of `subscribe` — routes.ts uses this to decide between the live path and the DB fallback, and to 404 a run that belongs to someone else before hijacking the response. */
export function peek(runId: string): { userId: string; conversationId: string; status: AssistantRunStatus } | null {
  const run = runsById.get(runId);
  return run ? { userId: run.userId, conversationId: run.conversationId, status: run.status } : null;
}

/**
 * Replays buffered events with `seq > since`, then (unless the run is
 * already terminal — the replay above already included its terminal event)
 * registers `onEvent` for live events. Returns an unsubscribe function, or
 * `null` if the run isn't in memory (evicted or never existed — the caller
 * should fall back to `loadTerminalFromDb`).
 */
export function subscribe(runId: string, since: number, onEvent: (event: AssistantRunEvent) => void): (() => void) | null {
  const run = runsById.get(runId);
  if (!run) return null;
  for (const event of run.events) {
    if (event.seq > since) onEvent(event);
  }
  if (TERMINAL_STATUSES.has(run.status)) return () => {};
  run.subscribers.add(onEvent);
  return () => run.subscribers.delete(onEvent);
}

/** `stop(runId, userId)` — the only way a run is cancelled. Returns `false` for a 404 (unknown run, or one that belongs to another user); `true` once the run has settled to `cancelled` (idempotent: a already-terminal run is a no-op success). */
export async function stop(runId: string, userId: string): Promise<boolean> {
  const run = runsById.get(runId);
  if (!run || run.userId !== userId) return false;
  if (run.status === 'running') {
    console.log(`assistant run ${runId}: stop requested`);
    run.abort.abort();
    await run.cancel?.().catch(() => undefined);
    await run.donePromise;
  } else {
    // Terminal in memory, but its row may still say `running` (the final write failed): write the state now instead of leaving the conversation blocked.
    const final: FinalWrite = pendingFinals.get(run.id)?.final ?? { status: run.status as FinalWrite['status'], text: run.text, messageId: run.messageId, error: run.error, timing: null };
    try {
      await dbFinishRun(poolRunner, run, final);
      pendingFinals.delete(run.id);
    } catch (err) {
      console.warn(`assistant run ${run.id}: stop could not write the terminal state:`, err instanceof Error ? err.message : err);
    }
  }
  return true;
}

/** `decideApproval(runId, userId, approvalId, decision)` — the user's answer to an `approval_requested` event. `not_found`: unknown run or approval, or a run of another user; `conflict`: already decided or expired. */
export function decideApproval(runId: string, userId: string, approvalId: string, decision: 'allow' | 'deny'): DecideResult {
  const run = runsById.get(runId);
  if (!run || run.userId !== userId) return 'not_found';
  // A run that is no longer running cannot act on an answer: same 409 as for an expired request.
  if (run.status !== 'running') return run.approvals.decide(approvalId, decision) === 'not_found' ? 'not_found' : 'conflict';
  return run.approvals.decide(approvalId, decision);
}

export function getActiveRunForUser(userId: string): AssistantRunInfo | null {
  for (const run of runsById.values()) {
    if (run.userId === userId && run.status === 'running') return toRunInfo(run);
  }
  return null;
}

export function getActiveRunForConversation(conversationId: string): AssistantRunInfo | null {
  const runId = activeByConversation.get(conversationId);
  if (!runId) return null;
  const run = runsById.get(runId);
  return run && run.status === 'running' ? toRunInfo(run) : null;
}

/**
 * Graceful shutdown, bounded by `timeoutMs` so a slow database cannot hold it: this process's live runs are aborted first and given a moment
 * to finish as `cancelled` with their partial text; whatever is still `running` afterwards is marked `error`, so no conversation stays
 * blocked until a heartbeat goes stale.
 */
export async function markRunsInterrupted(timeoutMs = 3_000): Promise<number> {
  const deadline = Date.now() + timeoutMs;
  const left = () => Math.max(0, deadline - Date.now());
  const live = [...runsById.values()].filter((r) => r.status === 'running');
  for (const r of live) {
    abortRun(r);
  }
  const settled = Promise.all(live.map((r) => r.donePromise));
  await Promise.race([settled, sleepUnref(Math.floor(left() * 0.6))]);
  for (const r of live) if (r.heartbeatTimer) clearInterval(r.heartbeatTimer);
  const ids = [...live.filter((r) => r.status === 'running').map((r) => r.id), ...pendingFinals.keys()];
  if (ids.length > 0) {
    const write = query<{ id: string }>(
      `UPDATE ai_runs SET status = 'error', error = 'server restarted', finished_at = now(), updated_at = now()
        WHERE id = ANY($1::uuid[]) AND status = 'running' AND pod_id IS NOT DISTINCT FROM $2 RETURNING id`,
      [ids, currentPodId()],
    ).then((rows) => rows.length);
    await Promise.race([write, sleepUnref(left()).then(() => 0)]).catch(() => 0);
  }
  return live.length;
}

/**
 * Cluster fence: every live run stops here and now and never writes its row again (the new leader's sweeper marks it).
 * The maps are emptied, so a conversation is not stuck behind a run of a former term if this pod leads again.
 */
export function fenceAllRuns(): void {
  runsFenceGeneration++;
  stopMaintenanceTimer();
  pendingFinals.clear();
  for (const run of runsById.values()) {
    if (run.status !== 'running') continue;
    run.fenced = true;
    emit(run, { type: 'stopped', conversationId: run.conversationId });
    run.subscribers.clear();
    if (run.pingTimer) clearInterval(run.pingTimer);
    if (run.heartbeatTimer) clearInterval(run.heartbeatTimer);
    run.approvals.close();
    run.deltaBatcher.dispose();
    abortRun(run);
    settle(run);
  }
  activeByConversation.clear();
  runsById.clear();
}

function abortRun(run: RunState): void {
  run.abort.abort();
  void run.cancel?.().catch(() => undefined);
}

function sleepUnref(ms: number): Promise<void> {
  return new Promise((resolve) => {
    const t = setTimeout(resolve, ms);
    t.unref?.();
  });
}
