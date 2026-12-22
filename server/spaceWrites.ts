import { AsyncLocalStorage } from 'node:async_hooks';
import { pageSaving } from './errors.js';
import * as cluster from './cluster/index.js';

// A write admitted before a pause may finish its own nested work (e.g. a
// create followed by a scan). Tasks inherited from a finished write cannot.
const context = new AsyncLocalStorage<{ space: string; done: Promise<void> }>();
const active = new Map<string, Set<Promise<void>>>();
const paused = new Set<string>();

function nested(space: string): boolean {
  const parent = context.getStore();
  return parent?.space === space && active.get(space)?.has(parent.done) === true;
}

export function requireWritableSpace(space: string): void {
  if (paused.has(space) && !nested(space)) throw pageSaving();
  // Cluster mode: refuse space writes while this pod does not currently hold the instance lease.
  if (cluster.isClusterMode() && !cluster.getHeldLease()) throw pageSaving();
}

export async function withSpaceWrite<T>(space: string, fn: () => Promise<T>): Promise<T> {
  if (nested(space)) return fn();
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
  paused.add(space);
  await Promise.all(active.get(space) ?? []);
}

export function resumeSpaceWrites(space: string): void {
  paused.delete(space);
}
