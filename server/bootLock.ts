/**
 * The boot lock: one PostgreSQL session advisory lock that serializes the
 * start-up steps several processes sharing one database (a rolling update, a
 * crash loop, replicas) would otherwise race on: schema migrations, the space
 * registry, the SSO env sync, the one-shot JSON import.
 *
 * The lock is keyed by `current_schema()` too, so per-run test schemas never
 * block each other while processes on the same schema strictly take turns.
 * It is held by a connection of its own for the whole of `fn`; migrations use this
 * same session so they cannot outlive the lock. Other steps use the pool.
 */
import type { Pool, PoolClient } from 'pg';

export const DEFAULT_BOOT_LOCK_TIMEOUT_MS = 120_000;

/** The boot lock's name. The cluster lease claim (server/cluster/coordinator.ts) takes the same key, so a claim never runs during a migration. */
export const BOOT_LOCK_KEY = 'folio:boot';
/** The advisory lock id SQL for a key passed as $1 (schema-scoped). */
export const BOOT_LOCK_ID_SQL = `hashtextextended($1 || ':' || COALESCE(current_schema(), ''), 0)`;
const LOCK_ID = BOOT_LOCK_ID_SQL;

export interface BootLockOptions {
  /** How long to wait for another process's boot to finish before giving up. */
  timeoutMs?: number;
  /** Lock name, before the schema is appended. */
  key?: string;
}

export async function withBootLock<T>(pool: Pool, fn: (signal: AbortSignal, client: PoolClient) => Promise<T>, options: BootLockOptions = {}): Promise<T> {
  const timeoutMs = options.timeoutMs ?? DEFAULT_BOOT_LOCK_TIMEOUT_MS;
  if (!Number.isSafeInteger(timeoutMs) || timeoutMs <= 0) throw new RangeError(`boot lock timeout must be a positive integer of milliseconds, got ${timeoutMs}`);
  const key = options.key ?? BOOT_LOCK_KEY;

  const client = await pool.connect();
  const controller = new AbortController();
  // The pool drops its own 'error' listener on checkout: a connection lost while held would otherwise crash the process.
  let lost: Error | undefined;
  let releasing = false;
  const onError = (err: Error) => {
    lost ??= err;
    // eslint-disable-next-line no-console
    console.error(`[boot] lost the boot lock connection: ${err.message}`);
    if (!releasing && !controller.signal.aborted) {
      controller.abort(new Error(`boot lock connection lost: ${err.message}`, { cause: err }));
    }
  };
  client.on('error', onError);
  let acquired = false;
  try {
    // Waiting for another boot (a long migration) must not be cut by the pool's statement timeout; lock_timeout bounds it.
    await client.query('SET statement_timeout = 0');
    await client.query(`SET lock_timeout = '${timeoutMs}ms'`);
    try {
      await client.query(`SELECT pg_advisory_lock(${LOCK_ID})`, [key]);
    } catch (err) {
      if ((err as { code?: string }).code === '55P03') {
        throw new Error(`boot lock timed out after ${timeoutMs}ms: another Folio process is still starting on this database schema`, { cause: err });
      }
      throw err;
    }
    acquired = true;
    await client.query('RESET lock_timeout');
    const result = await fn(controller.signal, client);
    if (lost) {
      throw (controller.signal.reason instanceof Error
        ? controller.signal.reason
        : new Error(`boot lock connection lost: ${lost.message}`, { cause: lost }));
    }
    return result;
  } finally {
    releasing = true;
    let broken = lost;
    if (!broken) {
      try {
        if (acquired) await client.query(`SELECT pg_advisory_unlock(${LOCK_ID})`, [key]);
        await client.query('RESET lock_timeout; RESET statement_timeout');
      } catch (err) {
        broken = err as Error;
      }
    }
    // Listener off only now: the cleanup queries above may still hit a lost connection.
    client.off('error', onError);
    // A broken connection is destroyed, not pooled; PostgreSQL then drops the session lock with it.
    client.release(broken);
  }
}
