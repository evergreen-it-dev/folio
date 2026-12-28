/**
 * A real server process (server/index.ts) for tests of what one request may cost: such a request can hold the event
 * loop for minutes or end the process, so it must not run inside vitest. The app is copied to a temp dir, as in
 * cluster/failover.integration.test.ts, so data/ is a throwaway one. Call setUpTestSchema() first.
 */
import { spawn, type ChildProcess } from 'node:child_process';
import * as fs from 'node:fs/promises';
import * as net from 'node:net';
import * as os from 'node:os';
import * as path from 'node:path';

const CHECKOUT = path.resolve(import.meta.dirname, '..');

export interface Answer {
  status: number;
  text: string;
  ms: number;
}

export async function serverProcess(opts: { heapMb: number; env?: Record<string, string> }) {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'folio-server-process-'));
  for (const d of ['server', 'db', 'shared']) await fs.cp(path.join(CHECKOUT, d), path.join(root, d), { recursive: true });
  for (const f of ['package.json', 'tsconfig.json', 'tsconfig.node.json']) await fs.copyFile(path.join(CHECKOUT, f), path.join(root, f));
  await fs.symlink(path.join(CHECKOUT, 'node_modules'), path.join(root, 'node_modules'));

  let child: ChildProcess | undefined;
  let log = '';
  let base = '';
  /** A request that got no answer in time may still be running: the process is not used again. */
  let stuck = false;
  const alive = () => child !== undefined && child.exitCode === null && child.signalCode === null;

  async function stop(): Promise<void> {
    if (!child || !alive()) return;
    const exited = new Promise((r) => child!.once('exit', r));
    child.kill('SIGKILL');
    await exited;
  }

  async function start(): Promise<void> {
    await stop();
    stuck = false;
    log = '';
    const probe = net.createServer();
    await new Promise<void>((r) => probe.listen(0, '127.0.0.1', r));
    const { port } = probe.address() as net.AddressInfo;
    await new Promise<void>((r) => probe.close(() => r()));
    base = `http://127.0.0.1:${port}`;
    child = spawn(process.execPath, [`--max-old-space-size=${opts.heapMb}`, '--import', 'tsx', 'server/index.ts'], {
      cwd: root,
      env: {
        PATH: process.env.PATH,
        HOME: process.env.HOME,
        TMPDIR: process.env.TMPDIR ?? os.tmpdir(),
        GIT_CONFIG_GLOBAL: '/dev/null',
        GIT_CONFIG_NOSYSTEM: '1',
        PORT: String(port),
        DATABASE_URL: process.env.DATABASE_URL,
        DB_SCHEMA: process.env.DB_SCHEMA,
        REDIS_URL: process.env.REDIS_URL,
        FOLIO_SECRET: 'server-process-test-secret-of-32-bytes',
        FOLIO_GIT_PRIVATE_HOSTS: '127.0.0.1', // the repositories of testGitHttp.ts
        ...opts.env,
      },
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    const keep = (d: Buffer) => (log = (log + d).slice(-20_000));
    child.stdout!.on('data', keep);
    child.stderr!.on('data', keep);
    const deadline = Date.now() + 60_000;
    while (!(await fetch(`${base}/readyz`).then((r) => r.ok, () => false))) {
      if (!alive() || Date.now() > deadline) throw new Error(`the server did not start:\n${log.slice(-4000)}`);
      await new Promise((r) => setTimeout(r, 100));
    }
  }

  return {
    baseUrl: () => base,
    /** Starts the process, or replaces one that ended or is still busy with an earlier test's request. */
    async ensure(): Promise<void> {
      if (!alive() || stuck) await start();
    },
    /** One request. Throws when the process ends, or has not answered after `withinMs`. */
    async request(method: string, url: string, headers: Record<string, string>, body?: unknown, withinMs = 30_000): Promise<Answer> {
      const started = performance.now();
      try {
        const res = await fetch(base + url, {
          method,
          headers: { ...headers, ...(body === undefined ? {} : { 'content-type': 'application/json' }) },
          body: body === undefined ? undefined : JSON.stringify(body),
          signal: AbortSignal.timeout(withinMs),
        });
        const text = await res.text();
        return { status: res.status, text, ms: performance.now() - started };
      } catch (err) {
        if ((err as Error).name === 'TimeoutError') {
          stuck = true;
          throw new Error(`${method} ${url}: no answer after ${withinMs} ms`);
        }
        // The connection closes a moment before the exit is reported.
        for (let i = 0; i < 50 && alive(); i++) await new Promise((r) => setTimeout(r, 100));
        if (alive()) throw err;
        throw new Error(`${method} ${url}: the server process ended (${/FATAL ERROR[^\n]*/.exec(log)?.[0] ?? log.slice(-500)})`);
      }
    },
    async close(): Promise<void> {
      await stop();
      await fs.rm(root, { recursive: true, force: true });
    },
  };
}
