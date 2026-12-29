/**
 * Writes to the tables made from a space's files (pages_index, page_files, ydoc_state, ...) name the space they belong
 * to (issue #39, docs/HANDOFF.md). server/cluster/spaceTxGuard.test.ts fails on one that does not.
 *
 * `spaceTx` is a transaction: every query() below its callback joins it. `spaceQuery` is one statement, which PostgreSQL
 * makes atomic by itself, so it costs one round trip instead of three; inside a spaceTx it joins the transaction.
 */
import type { PoolClient } from 'pg';
import { activeTx, query, txClientAls, withTransaction, type TxStore } from '../db/pool.js';
import { assertSpaceContextAllowed } from './spaceContext.js';

/** True inside a transaction of `space`, which was checked when it began. */
function joins(space: string): boolean {
  const outer = activeTx();
  if (outer && outer.space !== space) throw new Error(`a write to space "${space}" inside a transaction of space "${outer.space}"`);
  return outer !== undefined;
}

/** Await everything the callback starts: a query that comes after its end throws SpaceTxClosedError. */
export async function spaceTx<T>(space: string, fn: (client: PoolClient) => Promise<T>): Promise<T> {
  if (joins(space)) return withTransaction(fn);
  assertSpaceContextAllowed(space);
  const run = async (client: PoolClient): Promise<T> => {
    const store: TxStore = { client, space, closed: false, savepoints: 0 };
    try {
      return await txClientAls.run(store, () => fn(client));
    } finally {
      store.closed = true;
    }
  };
  // Every query() of the callback is on this connection: one whose failure is caught would undo the rest without a word.
  return withTransaction(run, { mustCommit: true });
}

/** One statement, no transaction of its own. Two that belong together, or a lock to hold, need spaceTx. */
export async function spaceQuery<T extends object = Record<string, unknown>>(space: string, sql: string, params?: unknown[]): Promise<T[]> {
  if (!joins(space)) assertSpaceContextAllowed(space);
  return query<T>(sql, params);
}
