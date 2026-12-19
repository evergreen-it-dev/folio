/**
 * The pool's statement timeout: a hung query fails instead of holding a room's final save, a sync or a request for ever,
 * and the migration runner is exempt (it may rewrite a large table).
 */
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { Pool } from 'pg';
import { runMigrations } from '../../db/migrate.js';
import { setUpTestSchema } from './testSchema.js';
import { DEFAULT_STATEMENT_TIMEOUT_MS, query, statementTimeoutMs } from './pool.js';

describe('statementTimeoutMs', () => {
  it('defaults to a minute, takes DB_STATEMENT_TIMEOUT_MS, and treats 0 as off', () => {
    expect(statementTimeoutMs({})).toBe(DEFAULT_STATEMENT_TIMEOUT_MS);
    expect(DEFAULT_STATEMENT_TIMEOUT_MS).toBe(60_000);
    expect(statementTimeoutMs({ DB_STATEMENT_TIMEOUT_MS: '5000' })).toBe(5000);
    expect(statementTimeoutMs({ DB_STATEMENT_TIMEOUT_MS: '0' })).toBe(0);
    expect(statementTimeoutMs({ DB_STATEMENT_TIMEOUT_MS: 'soon' })).toBe(DEFAULT_STATEMENT_TIMEOUT_MS);
    expect(statementTimeoutMs({ DB_STATEMENT_TIMEOUT_MS: '-1' })).toBe(DEFAULT_STATEMENT_TIMEOUT_MS);
  });
});

describe('the pool with a statement timeout', () => {
  let teardown: () => Promise<void>;
  beforeAll(async () => {
    process.env.DB_STATEMENT_TIMEOUT_MS = '300';
    teardown = await setUpTestSchema();
  });
  afterAll(async () => {
    await teardown();
    delete process.env.DB_STATEMENT_TIMEOUT_MS;
  });

  it('fails a statement that outlasts it, and the pool still answers', async () => {
    await expect(query('SELECT pg_sleep(3)')).rejects.toThrow(/statement timeout/);
    expect((await query<{ one: number }>('SELECT 1 AS one'))[0].one).toBe(1);
  });

  it('lets the migration runner run longer statements, and gives the connection its limit back', async () => {
    // setUpTestSchema ran every migration through this pool with the timeout at 300 ms: it was lifted for them.
    const seen: string[] = [];
    const client = {
      query: async (sql: string) => {
        seen.push(sql.trim().split(/\s+/).slice(0, 4).join(' '));
        return { rows: [{ name: '' }] };
      },
      release: () => seen.push('release'),
    };
    const pool = { connect: async () => client } as unknown as Pool;
    await runMigrations(pool).catch(() => undefined);
    expect(seen[0]).toBe('SET statement_timeout = 0');
    expect(seen.slice(-2)).toEqual(['RESET statement_timeout', 'release']);
    const [{ statement_timeout }] = await query<{ statement_timeout: string }>('SHOW statement_timeout');
    expect(statement_timeout).toBe('300ms');
  });
});
