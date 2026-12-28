/**
 * The real server (server/index.ts) as a child process, for tests of what may stop or stall the whole process:
 * its uncaughtException handler, its event loop and its memory are the production ones, and a crash ends the
 * child, not the test run. It uses the caller's DATABASE_URL and DB_SCHEMA.
 *
 * NOT a production module: nothing under server/ imports it outside tests.
 */
import { spawn, type ChildProcess } from 'node:child_process';
import { readFile } from 'node:fs/promises';
import * as net from 'node:net';
import * as path from 'node:path';

const ROOT = path.resolve(import.meta.dirname, '..');

/** A public host name for a local stub. Only the last step is changed: see PRELOAD. */
export const PUBLIC_STUB_HOST = 'ai.acme.example';

/**
 * Lets a stub on loopback stand for a public server without touching the address guard: the name resolves to a
 * public address, the product's own `lookup` hook checks that address, and only then is the socket sent to
 * 127.0.0.1. The port and the TLS certificate check stay as they are.
 */
const PRELOAD = `
import dns from 'node:dns';
import net from 'node:net';
import { syncBuiltinESMExports } from 'node:module';
const NAME = ${JSON.stringify(PUBLIC_STUB_HOST)};
const PUBLIC = { address: '203.0.113.10', family: 4 };
const lookup = dns.promises.lookup;
dns.promises.lookup = async (host, options) => (host === NAME ? (options?.all ? [PUBLIC] : PUBLIC) : lookup(host, options));
syncBuiltinESMExports();
const connect = net.Socket.prototype.connect;
net.Socket.prototype.connect = function (...args) {
  const packed = Array.isArray(args[0]);
  const options = packed ? args[0][0] : args[0];
  if (options?.host === NAME && options.lookup) {
    const checked = { ...options, lookup: (host, opts, done) => options.lookup(host, opts, (error, found, family) => {
      if (error) return done(error);
      return Array.isArray(found) ? done(null, found.map(() => ({ address: '127.0.0.1', family: 4 }))) : done(null, '127.0.0.1', family);
    }) };
    if (packed) args[0][0] = checked;
    else args[0] = checked;
  }
  return connect.apply(this, args);
};
`;

export interface ServerProcess {
  origin: string;
  child: ChildProcess;
  /** Set once the process has ended. */
  exit: { code: number | null; signal: NodeJS.Signals | null } | null;
  /** The end of what the process printed. */
  output(): string;
  /** Resident memory now, in MB (Linux). */
  rssMb(): Promise<number>;
  stop(): Promise<void>;
}

async function freePort(): Promise<number> {
  const probe = net.createServer();
  await new Promise<void>((resolve) => probe.listen(0, '127.0.0.1', resolve));
  const { port } = probe.address() as net.AddressInfo;
  await new Promise((resolve) => probe.close(resolve));
  return port;
}

export async function startServerProcess(options: { env?: Record<string, string>; heapMb?: number } = {}): Promise<ServerProcess> {
  const port = await freePort();
  const child = spawn(
    process.execPath,
    [`--max-old-space-size=${options.heapMb ?? 1024}`, '--import', 'tsx', '--import', `data:text/javascript,${encodeURIComponent(PRELOAD)}`, 'server/index.ts'],
    { cwd: ROOT, env: { ...process.env, NODE_ENV: 'development', PORT: String(port), ...options.env }, stdio: ['ignore', 'pipe', 'pipe'] },
  );
  let printed = '';
  const keep = (chunk: Buffer) => {
    printed = (printed + chunk.toString('utf8')).slice(-20_000);
  };
  child.stdout.on('data', keep);
  child.stderr.on('data', keep);
  const server: ServerProcess = {
    origin: `http://127.0.0.1:${port}`,
    child,
    exit: null,
    output: () => printed,
    rssMb: async () => Number(/VmRSS:\s+(\d+)/.exec(await readFile(`/proc/${child.pid}/status`, 'utf8'))?.[1] ?? 0) / 1024,
    stop: async () => {
      if (server.exit) return;
      const ended = new Promise((resolve) => child.once('exit', resolve));
      child.kill('SIGKILL');
      await ended;
    },
  };
  child.on('exit', (code, signal) => {
    server.exit = { code, signal };
  });
  const deadline = Date.now() + 60_000;
  while (Date.now() < deadline) {
    if (server.exit) throw new Error(`the server did not start (${JSON.stringify(server.exit)}):\n${printed}`);
    const up = await fetch(`${server.origin}/healthz`).then((res) => res.ok, () => false);
    if (up) return server;
    await new Promise((resolve) => setTimeout(resolve, 100));
  }
  await server.stop();
  throw new Error(`the server did not answer in time:\n${printed}`);
}

/** Asks /healthz all the time while `work` runs; resolves to the longest wait in ms (what every other person would feel). */
export async function longestStallDuring(server: ServerProcess, work: () => Promise<unknown>): Promise<number> {
  let running = true;
  let longest = 0;
  const watch = (async () => {
    while (running && !server.exit) {
      const start = performance.now();
      await fetch(`${server.origin}/healthz`).then((res) => res.text(), () => undefined);
      longest = Math.max(longest, performance.now() - start);
      await new Promise((resolve) => setTimeout(resolve, 25));
    }
  })();
  try {
    await work();
  } finally {
    running = false;
    await watch;
  }
  return Math.round(longest);
}
