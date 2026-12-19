/**
 * Redis (ioredis): transient-only state — login rate-limiting and per-space
 * advisory locks (later: realtime presence/state). Never a system of record
 * (DEV-PLAN: "core data does not live in Redis"). When Redis is offline at
 * entry the local gates still apply. Once acquisition starts, a timeout
 * or disconnect cannot authorize a competing writer.
 */
import { randomBytes } from 'node:crypto';
import Redis from 'ioredis';
import { requireWritableSpace, withSpaceWrite } from '../spaceWrites.js';
import { pageSaving } from '../errors.js';
import { loadEnv } from '../env.js';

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
        console.warn(`[redis] unavailable, degrading (in-memory rate limit, unlocked space mutations): ${err.message}`);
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
// mutations and Git operations per space while Redis is available.
// ---------------------------------------------------------------------------

const RELEASE_SCRIPT = `if redis.call("get", KEYS[1]) == ARGV[1] then return redis.call("del", KEYS[1]) else return 0 end`;

export interface SpaceLockOptions {
  ttlMs?: number;
  /** Max time to wait for the lock before reporting contention. */
  waitMs?: number;
}

// Check again after Redis acquisition: a merge can start while the caller waits.
export async function withSpaceLock<T>(space: string, fn: () => Promise<T>, options: SpaceLockOptions = {}): Promise<T> {
  requireWritableSpace(space);
  return advisoryLock(space, () => withSpaceWrite(space, fn), options);
}

// Keep Git operations serialized in this process even when Redis is offline.
// Do not use the ordinary writer gate here: a merge itself pauses and drains it.
const gitTails = new Map<string, Promise<void>>();

export async function withGitSpaceLock<T>(space: string, fn: () => Promise<T>): Promise<T> {
  const previous = gitTails.get(space) ?? Promise.resolve();
  let release!: () => void;
  const tail = new Promise<void>((resolve) => { release = resolve; });
  gitTails.set(space, tail);
  try {
    await previous;
    return await advisoryLock(space, fn, {});
  } finally {
    release();
    if (gitTails.get(space) === tail) gitTails.delete(space);
  }
}

const RENEW_SCRIPT = `if redis.call("get", KEYS[1]) == ARGV[1] then return redis.call("pexpire", KEYS[1], ARGV[2]) else return 0 end`;

async function advisoryLock<T>(space: string, fn: () => Promise<T>, options: SpaceLockOptions): Promise<T> {
  const ttlMs = options.ttlMs ?? 10_000;
  const waitMs = options.waitMs ?? 5_000;

  if (!isRedisReady()) return fn();

  const redis = getRedis();
  const key = `folio:lock:space:${space}`;
  const token = randomBytes(12).toString('hex');
  const deadline = Date.now() + waitMs;
  let acquired = false;

  try {
    while (Date.now() < deadline) {
      const res = await redis.set(key, token, 'PX', ttlMs, 'NX');
      if (res === 'OK') {
        acquired = true;
        break;
      }
      await new Promise((resolve) => setTimeout(resolve, 100));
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
