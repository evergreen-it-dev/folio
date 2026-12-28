/**
 * Redis (ioredis): transient-only state — login rate-limiting and per-space
 * advisory locks (later: realtime presence/state). Never a system of record
 * (DEV-PLAN: "core data does not live in Redis"). A space lock always holds
 * the in-process mutex first; Redis adds the cross-process lock when it is
 * ready. A timeout or disconnect fails the call, never runs it unlocked.
 */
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

async function advisoryLock<T>(space: string, fn: () => Promise<T>, options: SpaceLockOptions): Promise<T> {
  const ttlMs = options.ttlMs ?? 10_000;
  const waitMs = options.waitMs ?? 5_000;

  // Hot standby: the PostgreSQL instance lease already makes this pod the only writer; a killed leader's 10 s Redis
  // key would otherwise block the takeover when the lease TTL is shorter. The local mutexes above still serialize.
  if (isClusterMode() || !isRedisReady()) return fn();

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
      let timer: NodeJS.Timeout | undefined;
      const expired = new Promise<undefined>((resolve) => {
        timer = setTimeout(() => resolve(undefined), Math.max(0, until - started));
      });
      const reply = await Promise.race([request, expired]).finally(() => clearTimeout(timer));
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

  const renew = setInterval(() => {
    void redis.eval(RENEW_SCRIPT, 1, key, token, ttlMs).catch(() => undefined);
  }, Math.max(1, Math.floor(ttlMs / 3)));
  renew.unref();

  try {
    return await fn();
  } finally {
    clearInterval(renew);
    await redis.eval(RELEASE_SCRIPT, 1, key, token).catch(() => {});
  }
}
