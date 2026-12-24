/**
 * One process at a time works on a trash item's restore. A PostgreSQL session lock on a connection of its own: it also
 * holds between two processes of a rolling update, without Redis, and is released when the holder dies.
 */
import { newListenClient } from '../db/pool.js';

export async function withRestoreLock<T>(itemId: string, busy: () => T | Promise<T>, fn: () => Promise<T>): Promise<T> {
  const client = newListenClient();
  client.on('error', () => undefined);
  await client.connect();
  try {
    const { rows } = await client.query<{ ok: boolean }>(
      `SELECT pg_try_advisory_lock(hashtextextended('folio:restore:' || $1::text || ':' || COALESCE(current_schema(), ''), 0)) AS ok`,
      [itemId],
    );
    return rows[0]?.ok ? await fn() : await busy();
  } finally {
    // Closing the session releases the lock.
    await client.end().catch(() => undefined);
  }
}
