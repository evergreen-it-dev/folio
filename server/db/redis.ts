/**
 * Redis (ioredis): transient-only state — login rate-limiting and per-space
 * advisory locks (later: realtime presence/state). Never a system of record
 * (DEV-PLAN: "core data does not live in Redis"). A space lock always holds
 * the in-process mutex first; Redis adds the cross-process lock when it is
 * ready. A timeout or disconnect fails the call, never runs it unlocked.
 */
import { AsyncLocalStorage } from 'node:async_hooks';
import { randomBytes } from 'node:crypto';
import Redis from 'ioredis';
import { getPauseWaitMs, isSpacePaused, requireWritableSpace, waitForWritableSpace, withSpaceWrite } from '../spaceWrites.js';
import { pageSaving } from '../errors.js';
import { withLocalSpaceMutex } from '../spaceLock.js';
import { loadEnv } from '../env.js';
import { isClusterMode } from '../cluster/index.js';

let client: Redis | undefined;
let warnedUnavailable = false;

export function getRedis(): Redis {
  if (!client) {
    loadEnv();
    const url = process.env.REDIS_URL ?? 'redis://localhost:6379';
    client = new Redis(url, {
      // Fail fast per command instead of queueing behind a dead connection —
      // callers below treat a rejected command as "Redis is down right now".
      maxRetriesPerRequest: 1,
      retryStrategy: (times) => Math.min(times * 500, 10_000),
      lazyConnect: false,
    });
    client.on('error', (err) => {
      if (!warnedUnavailable) {
        warnedUnavailable = true;
        // eslint-disable-next-line no-console
        console.warn(`[redis] unavailable, degrading (in-memory rate limit, in-process space locks only): ${err.message}`);
      }
    });
    client.on('ready', () => {
      warnedUnavailable = false;
    });
  }
  return client;
}

export function isRedisReady(): boolean {
  return client?.status === 'ready';
}

export async function closeRedis(): Promise<void> {
  if (client) {
    client.disconnect();
    client = undefined;
  }
}

// ---------------------------------------------------------------------------
// Login rate limiting: sliding window via a per-IP sorted set (score = ms
// timestamp). Mirrors the shape of the round-2 in-memory limiter so the two
// are interchangeable to callers.
// ---------------------------------------------------------------------------

const RATE_LIMIT_WINDOW_MS = 60_000;
const RATE_LIMIT_MAX_ATTEMPTS = 10;

export interface RateLimitResult {
  limited: boolean;
  retryAfterSeconds?: number;
}

export async function checkLoginRateLimitRedis(ip: string): Promise<RateLimitResult> {
  const redis = getRedis();
  const key = `folio:ratelimit:login:${ip}`;
  const now = Date.now();
  await redis.zremrangebyscore(key, 0, now - RATE_LIMIT_WINDOW_MS);
  const count = await redis.zcard(key);

  if (count >= RATE_LIMIT_MAX_ATTEMPTS) {
    const oldest = await redis.zrange(key, '0', '0', 'WITHSCORES');
    const oldestScore = oldest.length >= 2 ? Number(oldest[1]) : now;
    const retryAfterMs = oldestScore + RATE_LIMIT_WINDOW_MS - now;
    return { limited: true, retryAfterSeconds: Math.max(1, Math.ceil(retryAfterMs / 1000)) };
  }

  await redis.zadd(key, String(now), `${now}-${randomBytes(4).toString('hex')}`);
  await redis.pexpire(key, RATE_LIMIT_WINDOW_MS);
  return { limited: false };
}

// ---------------------------------------------------------------------------
// Per-space advisory locks: SET NX PX to acquire, a token-checked Lua script
// to release (never delete a lock you don't own — e.g. one that already
// expired and was re-acquired by someone else). Serializes structural
// mutations and Git operations per space across processes while Redis is available.
// ---------------------------------------------------------------------------

const RELEASE_SCRIPT = `if redis.call("get", KEYS[1]) == ARGV[1] then return redis.call("del", KEYS[1]) else return 0 end`;

export interface SpaceLockOptions {
  ttlMs?: number;
  /** Max time to wait for the lock before reporting contention. */
  waitMs?: number;
}

let beforeSpaceWork: ((space: string) => Promise<void>) | undefined;

/** `hook` runs once a space or git lock of `space` is held, before the work (storage.ts: the rules of dead copies). */
export function onSpaceLocked(hook: (space: string) => Promise<void>): void {
  beforeSpaceWork = hook;
}

// Wait for any space pause BEFORE taking the local mutex (never while holding it,
// so a queued caller never delays a merge drain). Both the pause wait and the
// local mutex wait count against waitMs, so Redis only gets what is left of it.
export async function withSpaceLock<T>(space: string, fn: () => Promise<T>, options: SpaceLockOptions = {}): Promise<T> {
  const waitMs = options.waitMs ?? 5_000;
  const deadline = Date.now() + waitMs;
  const pauseWait = options.waitMs ?? Math.min(waitMs, getPauseWaitMs());
  if (isSpacePaused(space)) await waitForWritableSpace(space, pauseWait);
  else requireWritableSpace(space);
  return withLocalSpaceMutex(space, async () => {
    requireWritableSpace(space);
    const work = async (): Promise<T> => {
      await beforeSpaceWork?.(space);
      return fn();
    };
    return advisoryLock(space, () => withSpaceWrite(space, work, { waitMs: 0 }), { ...options, waitMs: Math.max(0, deadline - Date.now()) });
  }, Math.max(0, deadline - Date.now()));
}

// Keep Git operations serialized in this process even when Redis is offline.
// Neither the ordinary writer gate nor the space mutex: a merge pauses and drains
// writers, and a writer holding the mutex must finish for that drain to end.
const gitTails = new Map<string, Promise<void>>();

/** Whether a git operation of `space` runs or waits in this process (the lock is not re-entrant). */
export function gitSpaceLockBusy(space: string): boolean {
  return gitTails.has(space);
}

export async function withGitSpaceLock<T>(space: string, fn: () => Promise<T>, options: SpaceLockOptions = {}): Promise<T> {
  const previous = gitTails.get(space) ?? Promise.resolve();
  let release!: () => void;
  const tail = new Promise<void>((resolve) => { release = resolve; });
  gitTails.set(space, tail);
  try {
    await previous;
    return await advisoryLock(
      space,
      async () => {
        await beforeSpaceWork?.(space);
        return fn();
      },
      options,
    );
  } finally {
    release();
    if (gitTails.get(space) === tail) gitTails.delete(space);
  }
}

const RENEW_SCRIPT = `if redis.call("get", KEYS[1]) == ARGV[1] then return redis.call("pexpire", KEYS[1], ARGV[2]) else return 0 end`;

interface AdvisoryLock {
  redis: Redis;
  key: string;
  token: string;
  ttlMs: number;
  /** Redis no longer has our token (expired, taken by another process) or did not say in time: nothing more may start under the lock. */
  lost: boolean;
  /** The call that took the lock and the nested ones running or waiting under it: the last to end gives the key back. */
  holders: number;
  /** The call that took the lock is done: a timer or task it left behind takes a lock of its own. */
  closing: boolean;
  released: boolean;
  renew?: NodeJS.Timeout;
}

// The Redis locks held by the callers of the running code: settling under a space lock takes the git lock, on the same key.
const heldAdvisoryLocks = new AsyncLocalStorage<ReadonlyMap<string, AdvisoryLock>>();

/** The reply, or undefined when it takes longer than `ms`. */
async function replyWithin<T>(request: Promise<T>, ms: number): Promise<T | undefined> {
  let timer: NodeJS.Timeout | undefined;
  const expired = new Promise<undefined>((resolve) => {
    timer = setTimeout(() => resolve(undefined), Math.max(0, ms));
  });
  return Promise.race([request, expired]).finally(() => clearTimeout(timer));
}

/**
 * Renews `lock` if Redis still has our token; anything else marks it lost: no connection, no answer within `ms`, or one
 * this process read so late that the renewed key may be gone again. The timer goes on renewing a lost lock, because the
 * work that started under it still runs; a key another process took is left alone.
 */
async function renewOnce(lock: AdvisoryLock, ms: number): Promise<void> {
  const started = performance.now();
  // Sent without a connection too: ioredis queues it, and a reconnection before the TTL ends can still renew the key.
  const request = lock.redis.eval(RENEW_SCRIPT, 1, lock.key, lock.token, lock.ttlMs).catch(() => undefined);
  const reply = isRedisReady() ? await replyWithin(request, ms) : undefined;
  if (reply !== 1 || performance.now() - started >= ms) lock.lost = true;
}

/** Whether more work may start under `lock`: once lost, never again. */
async function confirmHeld(lock: AdvisoryLock, ms: number): Promise<boolean> {
  if (!lock.lost) await renewOnce(lock, ms);
  return !lock.lost && !lock.released;
}

/** One holder of `lock` is done; the last one stops the renewals and gives the key back. */
async function releaseHolder(lock: AdvisoryLock, waitMs: number): Promise<void> {
  lock.holders -= 1;
  if (lock.holders > 0) return;
  lock.released = true;
  clearInterval(lock.renew);
  // Bounds the wait only. During a reconnection ioredis queues the script: it may run on a later one, or be dropped once
  // maxRetriesPerRequest (1) is exceeded, which depends on the parity of retryAttempts. The TTL then ends the key.
  const releaseBudgetMs = Math.min(waitMs > 0 ? waitMs : 1_000, lock.ttlMs, 1_000);
  await replyWithin(lock.redis.eval(RELEASE_SCRIPT, 1, lock.key, lock.token).catch(() => undefined), releaseBudgetMs);
}

async function advisoryLock<T>(space: string, fn: () => Promise<T>, options: SpaceLockOptions): Promise<T> {
  const ttlMs = options.ttlMs ?? 10_000;
  const waitMs = options.waitMs ?? 5_000;

  // Hot standby: the PostgreSQL instance lease already makes this pod the only writer; a killed leader's 10 s Redis
  // key would otherwise block the takeover when the lease TTL is shorter. The local mutexes above still serialize.
  if (isClusterMode()) return fn();
  const outer = heldAdvisoryLocks.getStore();
  const outerLock = outer?.get(space);
  // Before asking whether Redis is there: a chain that took the lock in Redis does not go on without it.
  if (outerLock && !outerLock.closing && !outerLock.released) {
    // Counted before the first await: the call that took the lock may end while Redis is being asked.
    outerLock.holders += 1;
    try {
      const confirmBudgetMs = Math.min(waitMs > 0 ? waitMs : 1_000, outerLock.ttlMs);
      if (!(await confirmHeld(outerLock, confirmBudgetMs))) throw pageSaving();
      return await fn();
    } finally {
      await releaseHolder(outerLock, waitMs);
    }
  }
  if (!isRedisReady()) return fn();

  const redis = getRedis();
  const key = `folio:lock:space:${space}`;
  const token = randomBytes(12).toString('hex');
  const deadline = Date.now() + waitMs;
  let acquired = false;

  try {
    // Try at least once: a caller whose local wait used up its budget may still find the lock free.
    let tried = false;
    while (!tried || Date.now() < deadline) {
      tried = true;
      const started = Date.now();
      const until = Math.min(deadline, started + ttlMs);
      const request = redis.set(key, token, 'PX', ttlMs, 'NX');
      const reply = await replyWithin(request, until - started);
      if (reply === undefined || Date.now() >= started + ttlMs || (waitMs > 0 && Date.now() >= deadline)) {
        // A delayed SET can succeed after the caller has left. Only release our own token.
        void request.then((result) => {
          if (result === 'OK') return redis.eval(RELEASE_SCRIPT, 1, key, token);
        }).catch(() => undefined);
        throw pageSaving();
      }
      if (reply === 'OK') {
        acquired = true;
        break;
      }
      const remaining = deadline - Date.now();
      if (!(remaining > 0)) break;
      await new Promise((resolve) => setTimeout(resolve, Math.min(100, remaining)));
    }
  } catch {
    throw pageSaving();
  }

  if (!acquired) throw pageSaving();

  const lock: AdvisoryLock = { redis, key, token, ttlMs, lost: false, holders: 1, closing: false, released: false };
  lock.renew = setInterval(() => {
    void renewOnce(lock, ttlMs);
  }, Math.max(1, Math.floor(ttlMs / 3)));
  lock.renew.unref();

  try {
    return await heldAdvisoryLocks.run(new Map([...(outer ?? []), [space, lock]]), fn);
  } finally {
    // Never waits for the nested work left running: it may itself be waiting for the local lock this caller holds.
    lock.closing = true;
    await releaseHolder(lock, waitMs);
  }
}
