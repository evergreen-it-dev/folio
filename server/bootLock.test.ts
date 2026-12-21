import { randomBytes } from 'node:crypto';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { Pool, type PoolConfig } from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { loadEnv } from './env.js';
import { withBootLock } from './bootLock.js';
import { __setCredentialsFileForTests } from './gitCredentials.js';

/**
 * The boot lock against a real PostgreSQL: each "process" is a pool of its own on a fresh, unmigrated schema,
 * so the advisory lock is contended between distinct sessions exactly as between two booting servers.
 */
loadEnv();
const connectionString = process.env.DATABASE_URL;
if (!connectionString) throw new Error('DATABASE_URL is not set: PG integration tests need a real local PostgreSQL (see .env)');

const schemas: string[] = [];
const pools: Pool[] = [];

async function freshSchema(): Promise<string> {
  const schema = `test_${randomBytes(6).toString('hex')}`;
  const admin = new Pool({ connectionString });
  await admin.query(`CREATE SCHEMA "${schema}"`);
  await admin.end();
  schemas.push(schema);
  return schema;
}

function poolOn(schema: string, extra: PoolConfig = {}): Pool {
  const pool = new Pool({ connectionString, options: `-c search_path=${schema},public`, ...extra });
  pools.push(pool);
  return pool;
}

function deferred(): { promise: Promise<void>; resolve: () => void } {
  let resolve!: () => void;
  const promise = new Promise<void>((r) => (resolve = r));
  return { promise, resolve };
}

/** Resolves with the backend pid once `pool`'s holder has really taken the lock (seen from PostgreSQL, not from timing). */
async function waitForHolder(schema: string): Promise<number> {
  const probe = new Pool({ connectionString });
  try {
    for (let i = 0; i < 100; i++) {
      const { rows } = await probe.query<{ pid: number }>(
        `SELECT pid FROM pg_locks WHERE locktype = 'advisory' AND granted
           AND ((classid::bigint << 32) | objid::bigint) = hashtextextended('folio:boot:' || $1, 0)`,
        [schema],
      );
      if (rows.length > 0) return rows[0].pid;
      await new Promise((r) => setTimeout(r, 10));
    }
    throw new Error('the holder never took the boot lock');
  } finally {
    await probe.end();
  }
}

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

afterAll(async () => {
  for (const pool of pools) await pool.end().catch(() => {});
  const admin = new Pool({ connectionString });
  for (const schema of schemas) await admin.query(`DROP SCHEMA IF EXISTS "${schema}" CASCADE`);
  await admin.end();
});

describe('withBootLock', () => {
  it('AC1: two callers on the same schema never overlap', async () => {
    const schema = await freshSchema();
    const trace: string[] = [];
    const boot = (name: string) =>
      withBootLock(poolOn(schema), async () => {
        trace.push(`start ${name}`);
        await sleep(100);
        trace.push(`end ${name}`);
      });

    await Promise.all([boot('a'), boot('b')]);

    expect([
      ['start a', 'end a', 'start b', 'end b'],
      ['start b', 'end b', 'start a', 'end a'],
    ]).toContainEqual(trace);
  });

  it('AC3: a throwing fn releases the lock for the next caller', async () => {
    const schema = await freshSchema();
    const pool = poolOn(schema);
    await expect(
      withBootLock(pool, async () => {
        throw new Error('migration exploded');
      }),
    ).rejects.toThrow('migration exploded');

    // A short timeout: had the lock stayed held, this would time out instead of running.
    await expect(withBootLock(poolOn(schema), async () => 'next', { timeoutMs: 150 })).resolves.toBe('next');
  });

  it('AC4: a waiter times out with 55P03 without disturbing the holder; a later caller gets in', async () => {
    const schema = await freshSchema();
    const release = deferred();
    const holder = withBootLock(poolOn(schema), async () => {
      await release.promise;
      return 'holder done';
    });
    try {
      await waitForHolder(schema);

      const err = await withBootLock(poolOn(schema), async () => 'never', { timeoutMs: 150 }).catch((e: Error) => e);
      expect(err).toBeInstanceOf(Error);
      expect((err as Error).message).toMatch(/boot lock timed out after 150ms/);
      expect(((err as Error).cause as { code?: string }).code).toBe('55P03');
    } finally {
      release.resolve();
    }

    await expect(holder).resolves.toBe('holder done');
    await expect(withBootLock(poolOn(schema), async () => 'after', { timeoutMs: 150 })).resolves.toBe('after');
  });

  it('AC5: callers on two different schemas do not block each other', async () => {
    const [a, b] = [await freshSchema(), await freshSchema()];
    const release = deferred();
    const holder = withBootLock(poolOn(a), () => release.promise);
    try {
      await waitForHolder(a);
      await expect(withBootLock(poolOn(b), async () => 'other schema', { timeoutMs: 150 })).resolves.toBe('other schema');
    } finally {
      release.resolve();
    }
    await holder;
  });

  it('AC6: every outcome resets the session settings, drops the lock and returns the connection', async () => {
    const schema = await freshSchema();
    // One connection only, with a pool statement timeout of its own: every check below sees the very session the lock used.
    const pool = poolOn(schema, { max: 1, statement_timeout: 5000 });
    const checkSession = async () => {
      expect(pool.totalCount).toBe(1);
      expect(pool.idleCount).toBe(1);
      expect(pool.waitingCount).toBe(0);
      const { rows } = await pool.query(
        `SELECT current_setting('lock_timeout') AS lock_timeout, current_setting('statement_timeout') AS statement_timeout,
                (SELECT count(*)::int FROM pg_locks WHERE locktype = 'advisory' AND pid = pg_backend_pid()) AS advisory`,
      );
      expect(rows[0]).toEqual({ lock_timeout: '0', statement_timeout: '5s', advisory: 0 });
    };

    await withBootLock(pool, async () => 'ok');
    await checkSession();

    await withBootLock(pool, async () => {
      throw new Error('boom');
    }).catch(() => {});
    await checkSession();

    const release = deferred();
    const holder = withBootLock(poolOn(schema), () => release.promise);
    try {
      await waitForHolder(schema);
      await expect(withBootLock(pool, async () => 'never', { timeoutMs: 150 })).rejects.toThrow(/timed out/);
      await checkSession();
    } finally {
      release.resolve();
    }
    await holder;
  });

  it('aborts the signal and rejects boot when the lock-holding PG session is terminated mid-fn', async () => {
    const schema = await freshSchema();
    const entered = deferred();
    const aborted = deferred();
    const steps: string[] = [];

    const run = withBootLock(poolOn(schema), async (signal) => {
      steps.push('step1');
      if (signal.aborted) aborted.resolve();
      else signal.addEventListener('abort', () => aborted.resolve(), { once: true });
      entered.resolve();
      await aborted.promise;
      signal.throwIfAborted();
      steps.push('step2-must-not-run');
      return 'should-not-resolve';
    });
    const outcome = run.catch((e: Error) => e);

    try {
      await entered.promise;
      const holderPid = await waitForHolder(schema);
      const admin = new Pool({ connectionString });
      try {
        await admin.query('SELECT pg_terminate_backend($1)', [holderPid]);
      } finally {
        await admin.end();
      }
    } catch (err) {
      aborted.resolve();
      throw err;
    }

    const err = await outcome;
    expect(err).toBeInstanceOf(Error);
    expect((err as Error).message).toMatch(/boot lock connection lost/);
    expect(steps).toEqual(['step1']);
  });

  it('rejects a timeout that is not a positive integer before touching the pool', async () => {
    const pool = poolOn(await freshSchema());
    for (const timeoutMs of [0, -1, 1.5, Number.NaN]) {
      await expect(withBootLock(pool, async () => 'never', { timeoutMs })).rejects.toThrow(RangeError);
    }
    expect(pool.totalCount).toBe(0);
  });
});

describe('two concurrent boots on a fresh schema', () => {
  let schema: string;
  let credsDir: string;
  const slug = `bootlock-${randomBytes(4).toString('hex')}`;
  let storage: typeof import('./storage.js');

  beforeAll(async () => {
    schema = await freshSchema();
    credsDir = await fs.mkdtemp(path.join(os.tmpdir(), 'folio-bootlock-creds-'));
    // Isolate git-credentials.json so registerReposOnBoot's orphan-token cleanup never touches the checkout's data/.
    __setCredentialsFileForTests(path.join(credsDir, 'git-credentials.json'));
    // storage's queries go through the shared pool (server/db/pool.ts), which reads DB_SCHEMA on first use.
    process.env.DB_SCHEMA = schema;
    storage = await import('./storage.js');
    const dir = path.join(storage.REPOS_DIR, slug);
    await fs.mkdir(dir, { recursive: true });
    await fs.writeFile(path.join(dir, 'index.md'), '# Boot lock test\n');
  });

  afterAll(async () => {
    __setCredentialsFileForTests(null);
    await fs.rm(credsDir, { recursive: true, force: true });
    await fs.rm(path.join(storage.REPOS_DIR, slug), { recursive: true, force: true });
    const { closePool } = await import('./db/pool.js');
    await closePool();
    delete process.env.DB_SCHEMA;
  });

  it('AC2: migrations and the space registry run once each, with no DDL or duplicate-key error', async () => {
    const { migrateOnClient } = await import('../db/migrate.js');
    const boot = (pool: Pool) =>
      withBootLock(pool, async (signal, client) => {
        const { applied } = await migrateOnClient(client, signal);
        signal.throwIfAborted();
        // Restrict to our test slug so the checkout's own data/repos and data/spaces are never touched.
        const slugs = await storage.registerReposOnBoot([slug]);
        return { applied, slugs };
      });

    const [a, b] = await Promise.all([boot(poolOn(schema, { max: 1, connectionTimeoutMillis: 2000 })), boot(poolOn(schema, { max: 1, connectionTimeoutMillis: 2000 }))]);

    // One boot applied everything, the other found nothing left to do.
    const migrationFiles = (await fs.readdir(path.join(import.meta.dirname, '../db/migrations'))).filter((f) => f.endsWith('.sql'));
    expect([a.applied.length, b.applied.length].sort((x, y) => x - y)).toEqual([0, migrationFiles.length]);
    expect(a.slugs).toContain(slug);
    expect(b.slugs).toContain(slug);

    const check = poolOn(schema);
    const { rows: applied } = await check.query('SELECT count(*)::int AS n FROM schema_migrations');
    expect(applied[0].n).toBe(migrationFiles.length);
    const { rows: spaces } = await check.query('SELECT count(*)::int AS n FROM spaces WHERE slug = $1', [slug]);
    expect(spaces[0].n).toBe(1);
  });
});
