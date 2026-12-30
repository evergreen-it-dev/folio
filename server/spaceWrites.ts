import { AsyncLocalStorage } from 'node:async_hooks';
import { pageSaving } from './errors.js';
import * as cluster from './cluster/index.js';

/** How long a space write waits for a Git pause (merge or reset) to end before failing with 503. */
export const DEFAULT_PAUSE_WAIT_MS = 3_000;
let pauseWaitMs = DEFAULT_PAUSE_WAIT_MS;

export function getPauseWaitMs(): number {
  return pauseWaitMs;
}

/** Override the default pause wait in tests that hold a pause open until a write rejects with 503. */
export function __setPauseWaitMsForTests(ms: number): void {
  pauseWaitMs = ms;
}

// A write admitted before a pause may finish its own nested work (e.g. a
// create followed by a scan). Tasks inherited from a finished write cannot.
const context = new AsyncLocalStorage<{ space: string; done: Promise<void> }>();
const active = new Map<string, Set<Promise<void>>>();
const paused = new Map<string, Set<() => void>>();

function nested(space: string): boolean {
  const parent = context.getStore();
  return parent?.space === space && active.get(space)?.has(parent.done) === true;
}

export function isSpacePaused(space: string): boolean {
  return paused.has(space) && !nested(space);
}

export function requireWritableSpace(space: string): void {
  if (paused.has(space) && !nested(space)) throw pageSaving();
  // Cluster mode: refuse space writes while this pod does not currently hold the instance lease.
  if (cluster.isClusterMode() && !cluster.getHeldLease()) throw pageSaving();
}

/**
 * Waits up to `waitMs` for a local space pause to end before throwing `pageSaving()` (503).
 * Nested work of an admitted write never waits; a lost cluster lease fails immediately,
 * including when fenced mid-wait (`abortPausedSpaceWaits`).
 */
export async function waitForWritableSpace(space: string, waitMs: number = pauseWaitMs): Promise<void> {
  if (nested(space)) return;
  if (cluster.isClusterMode() && !cluster.getHeldLease()) throw pageSaving();
  if (!paused.has(space)) return;
  if (waitMs <= 0) throw pageSaving();
  const deadline = Date.now() + waitMs;
  while (paused.has(space)) {
    const waiters = paused.get(space)!;
    const remaining = deadline - Date.now();
    if (remaining <= 0) throw pageSaving();
    const timedOut = await new Promise<boolean>((resolve) => {
      const wake = () => {
        clearTimeout(timer);
        waiters.delete(wake);
        resolve(false);
      };
      const timer = setTimeout(() => {
        waiters.delete(wake);
        resolve(true);
      }, remaining);
      timer.unref();
      waiters.add(wake);
    });
    if (timedOut) throw pageSaving();
    if (cluster.isClusterMode() && !cluster.getHeldLease()) throw pageSaving();
  }
}

export async function withSpaceWrite<T>(space: string, fn: () => Promise<T>, opts: { waitMs?: number } = {}): Promise<T> {
  if (nested(space)) return fn();
  // Avoid an extra microtask on the unpaused fast path so callers register in `active`
  // synchronously before any subsequent `pauseSpaceWrites` drains in-flight writes.
  if (paused.has(space)) await waitForWritableSpace(space, opts.waitMs);
  requireWritableSpace(space);
  let release!: () => void;
  const done = new Promise<void>((resolve) => { release = resolve; });
  const writers = active.get(space) ?? new Set();
  active.set(space, writers);
  writers.add(done);
  try {
    return await context.run({ space, done }, fn);
  } finally {
    release();
    writers.delete(done);
    if (!writers.size) active.delete(space);
  }
}

// collab owns the nesting count and resumes only after the outermost pause.
export async function pauseSpaceWrites(space: string): Promise<void> {
  if (!paused.has(space)) paused.set(space, new Set());
  const self = context.getStore();
  const mine = self?.space === space ? self.done : undefined;
  const pending = [...(active.get(space) ?? [])].filter((p) => p !== mine);
  await Promise.all(pending);
}

export function resumeSpaceWrites(space: string): void {
  const waiters = paused.get(space);
  if (!waiters) return;
  paused.delete(space);
  for (const wake of [...waiters]) wake();
}

/** Cluster fence / lease release: wake all paused waiters immediately so they re-check the lease and fail with 503. */
export function abortPausedSpaceWaits(): void {
  for (const waiters of paused.values()) {
    for (const wake of [...waiters]) wake();
  }
}
