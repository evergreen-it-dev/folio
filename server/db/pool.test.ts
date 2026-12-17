import { execFile } from 'node:child_process';
import * as fs from 'node:fs/promises';
import * as os from 'node:os';
import * as path from 'node:path';
import { promisify } from 'node:util';
import { describe, expect, it } from 'vitest';

const run = promisify(execFile);
const root = path.resolve(import.meta.dirname, '../..');

// A child process, because the server's uncaughtException handler exits: the parent watches whether it survives.
const script = (kill: string) => `import { query, withTransaction } from ${JSON.stringify(path.join(root, 'server/db/pool.ts'))};
process.on('uncaughtException', (e) => { console.log('UNCAUGHT ' + e.message); process.exit(7); });
await withTransaction(async (client) => {
  ${kill}
  await new Promise((r) => setTimeout(r, 1000));
  await client.query('SELECT 1');
}).catch(() => console.log('TX ERR'));
console.log('NEXT ' + (await query('SELECT 1 AS one'))[0].one);
process.exit(0);
`;

describe('withTransaction', () => {
  it.each([
    ['an administrator ends the session', `await query('SELECT pg_terminate_backend($1)', [(await client.query('SELECT pg_backend_pid() AS p')).rows[0].p]);`],
    ['the idle-in-transaction timeout fires', `await client.query('SET LOCAL idle_in_transaction_session_timeout = 100');`],
  ])('a connection lost mid-transaction (%s) fails the transaction, not the process', async (_, kill) => {
    const file = path.join(os.tmpdir(), `folio-pool-${Date.now().toString(36)}-${Math.random().toString(36).slice(2)}.mts`);
    await fs.writeFile(file, script(kill));
    const env = { ...process.env };
    delete env.DB_SCHEMA;
    const res = await run(path.join(root, 'node_modules/.bin/tsx'), [file], { cwd: root, env }).then(
      (r) => ({ code: 0, out: r.stdout }),
      (e: { code: number; stdout: string }) => ({ code: e.code, out: e.stdout }),
    );
    await fs.rm(file, { force: true });
    expect(res).toEqual({ code: 0, out: 'TX ERR\nNEXT 1\n' });
  }, 30_000);
});
