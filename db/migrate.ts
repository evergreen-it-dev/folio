/**
 * Migration runner (pattern mirrors a sibling project's db/migrate.ts): ensures
 * schema_migrations exists, applies every not-yet-applied db/migrations/*.sql
 * file in lexicographic order inside its own transaction, and records it.
 * Re-running does nothing once everything is applied. No automatic rollback
 * — a down-migration is a new numbered file.
 *
 * `runMigrations(pool)` is exported so the
 * vitest PG test helper (a freshly-created per-run schema) can call it
 * directly against a pool that's already pointed at the right
 * database/search_path, instead of shelling out to this file as a script.
 * It takes no lock itself: the callers that can race (server boot, this
 * script's main) hold the boot lock (server/bootLock.ts) around it.
 */
import { readdir, readFile } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import type { Pool, PoolClient } from 'pg';

const migrationsDir = path.join(path.dirname(fileURLToPath(import.meta.url)), 'migrations');

async function listMigrationFiles(): Promise<string[]> {
  try {
    const entries = await readdir(migrationsDir);
    return entries.filter((name) => name.endsWith('.sql')).sort();
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return [];
    throw error;
  }
}

/** The schema this build carries: how many migration files, and the highest name (duplicate numeric prefixes count apart). */
export async function getLocalSchemaVersion(): Promise<{ migrationCount: number; maxMigration: string }> {
  const files = await listMigrationFiles();
  return { migrationCount: files.length, maxMigration: files[files.length - 1] ?? '' };
}

export async function runMigrations(pool: Pool, signal?: AbortSignal): Promise<{ applied: string[] }> {
  signal?.throwIfAborted();
  const client = await pool.connect();
  try {
    // A migration may rewrite a large table; the pool's statement timeout is for the application's own short statements.
    await client.query('SET statement_timeout = 0');
    return await migrateOnClient(client, signal);
  } finally {
    // The connection goes back to the pool: its own limit with it.
    await client.query('RESET statement_timeout').then(
      () => client.release(),
      (err: Error) => client.release(err),
    );
  }
}

// Production callers use the lock holder. A disconnect rolls back the active migration.
export async function migrateOnClient(client: PoolClient, signal?: AbortSignal): Promise<{ applied: string[] }> {
  signal?.throwIfAborted();
  await client.query(
    `CREATE TABLE IF NOT EXISTS schema_migrations (
       name text PRIMARY KEY,
       applied_at timestamptz NOT NULL DEFAULT now()
     );`,
  );

  const { rows } = await client.query<{ name: string }>('SELECT name FROM schema_migrations');
  const applied = new Set(rows.map((row) => row.name));
  const pending = (await listMigrationFiles()).filter((file) => !applied.has(file));

  for (const file of pending) {
    signal?.throwIfAborted();
    const sql = await readFile(path.join(migrationsDir, file), 'utf8');
    await client.query('BEGIN');
    try {
      await client.query(sql);
      await client.query('INSERT INTO schema_migrations (name) VALUES ($1)', [file]);
      await client.query('COMMIT');
      // eslint-disable-next-line no-console
      console.log(`[migrate] applied ${file}`);
    } catch (error) {
      await client.query('ROLLBACK');
      throw error;
    }
  }

  return { applied: pending };
}

async function main(): Promise<void> {
  const { loadEnv } = await import('../server/env.js');
  loadEnv();
  const { Pool } = await import('pg');
  const connectionString = process.env.DATABASE_URL;
  if (!connectionString) throw new Error('DATABASE_URL is not set');
  const pool = new Pool({ connectionString, keepAlive: true });
  pool.on('error', (err: Error) => {
    // eslint-disable-next-line no-console
    console.error('[migrate] idle PostgreSQL client error:', err.message);
  });
  try {
    // Same boot lock as server/index.ts: a manual run never races a server starting on the same schema.
    const { withBootLock } = await import('../server/bootLock.js');
    const { applied } = await withBootLock(pool, (signal, client) => migrateOnClient(client, signal));
    if (applied.length === 0) console.log('[migrate] no pending migrations');
  } finally {
    await pool.end();
  }
}

// Only run as a script (`node db/migrate.ts` / `tsx db/migrate.ts`), never on import.
if (process.argv[1] && fileURLToPath(import.meta.url) === path.resolve(process.argv[1])) {
  main().catch((error: unknown) => {
    console.error('[migrate] failed:', error);
    process.exitCode = 1;
  });
}
