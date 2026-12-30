import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { getPool, poolQuery, query, queryOne, SpaceTxClosedError, withTransaction } from '../db/pool.js';
import { setUpTestSchema } from '../db/testSchema.js';
import { requireSpaceContext, runWithSpaceContext, SpaceOwnershipLostError } from './spaceContext.js';
import { spaceQuery, spaceTx } from './spaceTx.js';

/** Against a real PostgreSQL. `page_text_backups` has no foreign keys: a row is a note of what was committed. */
let teardown: () => Promise<void>;
beforeAll(async () => {
  teardown = await setUpTestSchema();
}, 60_000);
afterAll(() => teardown());
beforeEach(() => query('DELETE FROM page_text_backups'));
afterEach(() => requireSpaceContext(false));

const NOTE = "INSERT INTO page_text_backups (page_id, reason, body) VALUES ('p', 'test', $1)";
const notes = async () => (await poolQuery<{ body: string }>('SELECT body FROM page_text_backups ORDER BY body')).map((r) => r.body);

/** Every statement that reaches PostgreSQL while `fn` runs, on any connection. */
async function statementsOf(fn: () => Promise<unknown>): Promise<string[]> {
  const { Client } = await import('pg');
  const spy = vi.spyOn(Client.prototype, 'query');
  try {
    await fn();
    return spy.mock.calls.map(([sql]) => (typeof sql === 'string' ? sql : (sql as unknown as { text: string }).text));
  } finally {
    spy.mockRestore();
  }
}

describe('spaceTx', () => {
  it('commits everything or nothing, whichever way the callback asks', async () => {
    await spaceTx('a', async (client) => {
      await client.query(NOTE, ['client']);
      await query(NOTE, ['query']);
      await spaceQuery('a', NOTE, ['spaceQuery']);
      expect(await queryOne('SELECT count(*)::int AS n FROM page_text_backups')).toEqual({ n: 3 });
      expect(await notes()).toEqual([]);
    });
    expect(await notes()).toEqual(['client', 'query', 'spaceQuery']);
    await expect(
      spaceTx('a', async () => {
        await spaceQuery('a', NOTE, ['gone']);
        await query('SELECT 1/0');
      }),
    ).rejects.toThrow(/division by zero/);
    expect(await notes()).toHaveLength(3);
  });

  it('does not report success when a failure caught inside it undid the rest', async () => {
    await expect(spaceTx('a', async () => {
      await spaceQuery('a', NOTE, ['lost']);
      await query('SELECT 1/0').catch(() => undefined);
    })).rejects.toThrow(/rolled back/);
    expect(await notes()).toEqual([]);
  });

  it('makes a transaction inside it a part of it, undone alone when it fails', async () => {
    await spaceTx('a', async () => {
      await spaceQuery('a', NOTE, ['1 outer']);
      await spaceTx('a', () => spaceQuery('a', NOTE, ['2 inner']));
      await expect(spaceTx('a', async () => {
        await spaceQuery('a', NOTE, ['3 undone']);
        throw new Error('inner');
      })).rejects.toThrow('inner');
      await expect(withTransaction((client) => client.query('SELECT 1/0'))).rejects.toThrow(/division by zero/);
      await spaceQuery('a', NOTE, ['4 outer']);
    });
    expect(await notes()).toEqual(['1 outer', '2 inner', '4 outer']);
    await expect(spaceTx('a', async () => {
      await spaceTx('a', () => spaceQuery('a', NOTE, ['5 inner']));
      throw new Error('outer');
    })).rejects.toThrow('outer');
    expect(await notes()).toHaveLength(3);
  });

  it('refuses a write to another space', async () => {
    await spaceTx('a', async () => {
      await expect(spaceQuery('b', NOTE, ['b'])).rejects.toThrow(/space "b" inside a transaction of space "a"/);
      await expect(spaceTx('b', async () => undefined)).rejects.toThrow(/space "b" inside a transaction of space "a"/);
    });
    expect(await notes()).toEqual([]);
  });

  it.each(['commit', 'rollback'])('refuses a query that comes after its %s', async (end) => {
    let finish = (): void => {};
    const over = new Promise<void>((resolve) => (finish = resolve));
    const late: Array<Promise<unknown>> = [];
    await spaceTx('a', async () => {
      late.push(over.then(() => query(NOTE, ['late'])), over.then(() => spaceQuery('a', NOTE, ['late'])), over.then(() => spaceTx('a', async () => undefined)));
      if (end === 'rollback') throw new Error('stop');
    }).catch(() => undefined);
    finish();
    for (const result of await Promise.allSettled(late)) expect(result).toMatchObject({ status: 'rejected', reason: expect.any(SpaceTxClosedError) });
    expect(await notes()).toEqual([]);
  });

  it('keeps what poolQuery writes, whatever becomes of it', async () => {
    await expect(spaceTx('a', async () => {
      await poolQuery(NOTE, ['kept']);
      throw new Error('stop');
    })).rejects.toThrow('stop');
    expect(await notes()).toEqual(['kept']);
  });

  it('holds a lock until it ends', async () => {
    const free = () => poolQuery<{ ok: boolean }>('SELECT pg_try_advisory_xact_lock(4711) AS ok').then(([row]) => row.ok);
    await spaceTx('a', async () => {
      await query('SELECT pg_advisory_xact_lock(4711)');
      expect(await free()).toBe(false);
    });
    expect(await free()).toBe(true);
  });
});

describe('spaceQuery', () => {
  it('is one statement on its own, and joins a transaction that is open', async () => {
    await getPool().query('SELECT 1');
    expect(await statementsOf(() => spaceQuery('a', NOTE, ['x']))).toEqual([NOTE]);
    expect(await statementsOf(() => spaceTx('a', () => spaceQuery('a', NOTE, ['y'])))).toEqual(['BEGIN', NOTE, 'COMMIT']);
  });

  it('gives the rows', async () => {
    expect(await spaceQuery<{ body: string }>('a', `${NOTE} RETURNING body`, ['x'])).toEqual([{ body: 'x' }]);
  });
});

describe('the space context', () => {
  it('is asked for only once a mode requires it', async () => {
    await spaceQuery('a', NOTE, ['1']);
    requireSpaceContext(true);
    const write = () => spaceQuery('a', NOTE, ['2']);
    await expect(write()).rejects.toBeInstanceOf(SpaceOwnershipLostError);
    await expect(spaceTx('a', write)).rejects.toMatchObject({ status: 503, code: 'space_ownership_lost', retryAfter: 2, space: 'a' });
    await expect(runWithSpaceContext({ kind: 'none' }, write)).rejects.toBeInstanceOf(SpaceOwnershipLostError);
    await expect(runWithSpaceContext({ kind: 'space', space: 'b' }, write)).rejects.toBeInstanceOf(SpaceOwnershipLostError);
    expect(await notes()).toEqual(['1']);
    await runWithSpaceContext({ kind: 'space', space: 'a' }, write);
    await runWithSpaceContext({ kind: 'creating', space: 'a' }, () => spaceTx('a', write));
    expect(await notes()).toEqual(['1', '2', '2']);
  });
});
