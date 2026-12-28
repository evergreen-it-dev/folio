/**
 * The real server (server/index.ts, its own body limits and hooks) as a child process, for tests of input that keeps
 * the event loop busy or fills memory: the heap of the child is capped, and it can be killed when it does not answer.
 *
 * The app is copied to a temp dir, as in cluster/failover.integration.test.ts, so data/ is a throwaway one.
 * Call setUpTestSchema() first: the child works in the same schema.
 */
import { spawn } from 'node:child_process';
import * as fs from 'node:fs/promises';
import * as net from 'node:net';
import * as os from 'node:os';
import * as path from 'node:path';
import WebSocket from 'ws';

const WORKTREE = path.resolve(import.meta.dirname, '..');

export interface Answer {
  status: number;
  text: string;
  /** Time of the whole request. */
  ms: number;
  /** The longest time GET /healthz waited for its answer while the request ran: how long nobody was served. */
  stalledMs: number;
}

export interface ServerProcess {
  pid: number;
  log(): string;
  request(method: string, url: string, headers: Record<string, string>, body?: string | Uint8Array<ArrayBuffer>): Promise<Answer>;
  /** Bytes the process holds after a full garbage collection (JS heap and buffers). */
  retainedBytes(): Promise<number>;
  stop(): Promise<void>;
}

export async function startServerProcess(heapMb = 1024): Promise<ServerProcess> {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'folio-server-process-'));
  for (const d of ['server', 'db', 'shared']) await fs.cp(path.join(WORKTREE, d), path.join(root, d), { recursive: true });
  for (const f of ['package.json', 'tsconfig.json', 'tsconfig.node.json']) await fs.copyFile(path.join(WORKTREE, f), path.join(root, f));
  await fs.symlink(path.join(WORKTREE, 'node_modules'), path.join(root, 'node_modules'));

  const probe = net.createServer();
  await new Promise<void>((r) => probe.listen(0, '127.0.0.1', r));
  const { port } = probe.address() as net.AddressInfo;
  await new Promise<void>((r) => probe.close(() => r()));
  const base = `http://127.0.0.1:${port}`;

  let log = '';
  const child = spawn(process.execPath, [`--max-old-space-size=${heapMb}`, '--inspect=127.0.0.1:0', '--import', 'tsx', 'server/index.ts'], {
    cwd: root,
    env: {
      FOLIO_GIT_PRIVATE_HOSTS: '127.0.0.1', // the repositories of testGitHttp.ts
      PATH: process.env.PATH,
      HOME: process.env.HOME,
      TMPDIR: process.env.TMPDIR ?? os.tmpdir(),
      GIT_CONFIG_GLOBAL: '/dev/null',
      GIT_CONFIG_NOSYSTEM: '1',
      PORT: String(port),
      DATABASE_URL: process.env.DATABASE_URL,
      DB_SCHEMA: process.env.DB_SCHEMA,
      REDIS_URL: process.env.REDIS_URL,
      FOLIO_SECRET: 'server-process-test-secret-of-32-bytes-or-more',
    },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  const keep = (d: Buffer) => (log = (log + d).slice(-20_000));
  child.stdout.on('data', keep);
  child.stderr.on('data', keep);
  let inspector: string | undefined;
  child.stderr.on('data', (d) => (inspector ??= /ws:\/\/\S+/.exec(String(d))?.[0]));
  const running = () => child.exitCode === null && child.signalCode === null;

  const stop = async () => {
    if (running()) {
      const exited = new Promise((r) => child.once('exit', r));
      child.kill('SIGKILL');
      await exited;
    }
    await fs.rm(root, { recursive: true, force: true });
  };

  const deadline = Date.now() + 60_000;
  while (!(await fetch(`${base}/readyz`).then((r) => r.ok, () => false))) {
    if (!running() || Date.now() > deadline) {
      await stop();
      throw new Error(`the server did not start:\n${log.slice(-4000)}`);
    }
    await new Promise((r) => setTimeout(r, 100));
  }

  return {
    pid: child.pid!,
    log: () => log,
    async request(method, url, headers, body) {
      let done = false;
      let stalledMs = 0;
      const watch = (async () => {
        while (!done) {
          const start = performance.now();
          await fetch(`${base}/healthz`).then((r) => r.text());
          stalledMs = Math.max(stalledMs, performance.now() - start);
          await new Promise((r) => setTimeout(r, 5));
        }
      })();
      const start = performance.now();
      const answer = await fetch(base + url, { method, headers, body, signal: AbortSignal.timeout(60_000) })
        .then(async (res) => ({ status: res.status, text: await res.text(), ms: performance.now() - start }))
        .finally(() => (done = true));
      await watch; // the last /healthz answer may still be on its way
      return { ...answer, stalledMs };
    },
    async retainedBytes() {
      const ws = new WebSocket(inspector!);
      await new Promise((resolve, reject) => ws.once('open', resolve).once('error', reject));
      const send = (id: number, method: string, params = {}) =>
        new Promise<{ result?: { value: number } }>((resolve) => {
          ws.on('message', (m) => {
            const reply = JSON.parse(String(m)) as { id?: number; result: { result?: { value: number } } };
            if (reply.id === id) resolve(reply.result);
          });
          ws.send(JSON.stringify({ id, method, params }));
        });
      await send(1, 'HeapProfiler.collectGarbage');
      const expression = '(() => { const m = process.memoryUsage(); return m.heapUsed + m.external; })()';
      const { result } = await send(2, 'Runtime.evaluate', { expression });
      ws.close();
      return result!.value;
    },
    stop,
  };
}
