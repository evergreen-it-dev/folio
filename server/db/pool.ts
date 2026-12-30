/**
 * PostgreSQL connection pool + query helpers. Lazy singleton: getPool()
 * reads DATABASE_URL (and the optional DB_SCHEMA test override) the first
 * time it's actually needed, not at module-import time, so a test file can
 * set process.env.DB_SCHEMA before its first query and get an isolated
 * per-run schema (CREATE SCHEMA test_xxx + this pool's search_path) without
 * this module needing to know anything about tests.
 */
import { AsyncLocalStorage } from 'node:async_hooks';
import { Client, Pool, type PoolClient } from 'pg';
import { loadEnv } from '../env.js';

/** The open spaceTx (server/cluster/spaceTx.ts) of the current async context. */
export interface TxStore {
  readonly client: PoolClient;
  readonly space: string;
  /** Set before COMMIT or ROLLBACK is sent: from then on the connection may serve somebody else. */
  closed: boolean;
  savepoints: number;
}

export const txClientAls = new AsyncLocalStorage<TxStore>();

/** Work a spaceTx callback started and did not await: its queries must not reach a connection that went back to the pool. */
export class SpaceTxClosedError extends Error {
  constructor(space: string) {
    super(`query on a finished transaction of space "${space}"`);
    this.name = 'SpaceTxClosedError';
  }
}

/** The transaction this code runs in, if any. Throws when that transaction is over. */
export function activeTx(): TxStore | undefined {
  const store = txClientAls.getStore();
  if (store?.closed) throw new SpaceTxClosedError(store.space);
  return store;
}

let pool: Pool | undefined;

/**
 * How long the database may spend on one statement, lock waits included (statement_timeout). A query that hangs
 * (a lock nobody releases, a stuck backend) fails with an error instead of holding a request, a room's final save or a
 * sync forever. The application's statements are short: bulk work (the files index, the page index, imports) runs in
 * chunks of a few hundred to a thousand rows. The one exception is the migration runner, which lifts the limit for its
 * own connection (db/migrate.ts). DB_STATEMENT_TIMEOUT_MS overrides it; 0 turns it off.
 */
export const DEFAULT_STATEMENT_TIMEOUT_MS = 60_000;
/** How long a request for a pooled connection waits when all are busy, instead of waiting for ever. */
const CONNECT_TIMEOUT_MS = 30_000;

export function statementTimeoutMs(env: NodeJS.ProcessEnv = process.env): number {
  const raw = env.DB_STATEMENT_TIMEOUT_MS?.trim();
  if (!raw) return DEFAULT_STATEMENT_TIMEOUT_MS;
  const n = Number(raw);
  return Number.isInteger(n) && n >= 0 ? n : DEFAULT_STATEMENT_TIMEOUT_MS;
}

function connectionOptions(): string | undefined {
  const schema = process.env.DB_SCHEMA;
  return schema ? `-c search_path=${schema},public` : undefined;
}

export function getPool(): Pool {
  if (!pool) {
    loadEnv();
    const connectionString = process.env.DATABASE_URL;
    if (!connectionString) throw new Error('DATABASE_URL is not set (check .env)');
    const timeout = statementTimeoutMs();
    pool = new Pool({
      connectionString,
      options: connectionOptions(),
      ...(timeout > 0 ? { statement_timeout: timeout } : {}),
      connectionTimeoutMillis: CONNECT_TIMEOUT_MS,
      // A half-open connection (a network that dropped it silently) is not cut by statement_timeout: probe it.
      keepAlive: true,
    });
    // An idle pooled client that loses its connection (Postgres restart, "terminating connection due to administrator
    // command") emits 'error' on the pool; without a listener that is an uncaught exception and kills the process.
    // The pool drops the broken client itself and opens a new one on the next query.
    pool.on('error', (err) => {
      // eslint-disable-next-line no-console
      console.warn(`[db] idle client error, the pool will replace it: ${err.message}`);
    });
  }
  return pool;
}

/**
 * A connection of its own, OUTSIDE the pool, for LISTEN: a listener holds its
 * connection for the life of the process, and a pooled connection that never
 * comes back would silently shrink the pool by one. Same database, same
 * search_path (the DB_SCHEMA override) as the pool, so `current_schema()` on it
 * answers the same as on any query the app runs. The caller connects it and
 * owns its errors.
 */
export function newListenClient(): Client {
  loadEnv();
  const connectionString = process.env.DATABASE_URL;
  if (!connectionString) throw new Error('DATABASE_URL is not set (check .env)');
  return new Client({ connectionString, options: connectionOptions(), keepAlive: true, keepAliveInitialDelayMillis: 30_000, connectionTimeoutMillis: 10_000 });
}

/**
 * The cluster lease connection (server/cluster/coordinator.ts): outside the pool so a saturated pool or a slow scan can
 * never starve lease renewal, with short timeouts so a hung socket fails fast while the monotonic watchdog keeps counting.
 */
export function newClusterLeaseClient(): Client {
  loadEnv();
  const connectionString = process.env.DATABASE_URL;
  if (!connectionString) throw new Error('DATABASE_URL is not set (check .env)');
  return new Client({
    connectionString,
    options: connectionOptions(),
    statement_timeout: 2_000,
    query_timeout: 2_500,
    connectionTimeoutMillis: 2_000,
    keepAlive: true,
  });
}

/** On the transaction of the surrounding spaceTx, else on the pool. */
export async function query<T extends object = Record<string, unknown>>(text: string, params?: unknown[]): Promise<T[]> {
  const res = await (activeTx()?.client ?? getPool()).query(text, params);
  return res.rows as T[];
}

export async function queryOne<T extends object = Record<string, unknown>>(text: string, params?: unknown[]): Promise<T | undefined> {
  const rows = await query<T>(text, params);
  return rows[0];
}

/** `query`, or the same on a transaction's connection (queryOn). */
export type Query = <T extends object = Record<string, unknown>>(text: string, params?: unknown[]) => Promise<T[]>;

export function queryOn(client: PoolClient): Query {
  return async <T extends object>(text: string, params?: unknown[]) => (await client.query(text, params)).rows as T[];
}

/** For what must be committed (or seen) whatever the surrounding spaceTx does: always on the pool. */
export async function poolQuery<T extends object = Record<string, unknown>>(text: string, params?: unknown[]): Promise<T[]> {
  return (await getPool().query(text, params)).rows as T[];
}

export async function poolQueryOne<T extends object = Record<string, unknown>>(text: string, params?: unknown[]): Promise<T | undefined> {
  return (await poolQuery<T>(text, params))[0];
}

async function withSavepoint<T>(store: TxStore, fn: (client: PoolClient) => Promise<T>): Promise<T> {
  const name = `folio_sp_${++store.savepoints}`;
  await store.client.query(`SAVEPOINT ${name}`);
  try {
    const result = await fn(store.client);
    await store.client.query(`RELEASE SAVEPOINT ${name}`);
    return result;
  } catch (err) {
    await store.client.query(`ROLLBACK TO SAVEPOINT ${name}; RELEASE SAVEPOINT ${name}`).catch(() => undefined);
    throw err;
  }
}

/**
 * Runs `fn` inside a BEGIN/COMMIT, ROLLBACK on throw. Inside a spaceTx it is a savepoint of that transaction.
 * `mustCommit`: throws when PostgreSQL answers COMMIT with a rollback, because `fn` caught the error of a failed query.
 */
export async function withTransaction<T>(fn: (client: PoolClient) => Promise<T>, { mustCommit = false } = {}): Promise<T> {
  const outer = activeTx();
  if (outer) return withSavepoint(outer, fn);
  const client = await getPool().connect();
  // The pool drops its 'error' listener on checkout: a connection lost mid-transaction would otherwise be an uncaught exception.
  let lost: Error | undefined;
  const onLost = (e: Error) => {
    lost ??= e;
  };
  client.on('error', onLost);
  try {
    await client.query('BEGIN');
    const result = await fn(client);
    const { command } = await client.query('COMMIT');
    if (mustCommit && command !== 'COMMIT') throw new Error('the transaction was rolled back: a query in it failed and its error was caught');
    return result;
  } catch (err) {
    await client.query('ROLLBACK').catch((e: Error) => onLost(e));
    throw err;
  } finally {
    client.off('error', onLost);
    // A lost connection, or one that could not roll back, is destroyed rather than pooled.
    client.release(lost);
  }
}

function redact(url: string): string {
  try {
    const u = new URL(url);
    if (u.password) u.password = '***';
    return u.toString();
  } catch {
    return url;
  }
}

/** Fail-fast connectivity check — call once at boot (DEV-PLAN: "PG unreachable -> fail-fast with a clear hint"). */
export async function ensurePgReachable(): Promise<void> {
  try {
    await getPool().query('SELECT 1');
  } catch (err) {
    const url = process.env.DATABASE_URL ?? '(DATABASE_URL is not set)';
    throw new Error(
      `Cannot reach PostgreSQL at ${redact(url)}. Is it running? Try: docker compose up -d\n` + `Original error: ${(err as Error).message}`,
    );
  }
}

export async function closePool(): Promise<void> {
  if (pool) {
    await pool.end();
    pool = undefined;
  }
}
