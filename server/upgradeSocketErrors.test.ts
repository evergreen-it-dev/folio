/**
 * A client that asked for a protocol upgrade and then goes away must not take the server with it. Real server/index.ts
 * in a child process, because the failure is the exit of that process. No account and no page: every caller is anonymous.
 * The app is copied to a temp dir so that its data/ is a throwaway one (as in server/cluster/failover.integration.test.ts).
 */
import { spawn, type ChildProcess } from 'node:child_process';
import { once } from 'node:events';
import * as fs from 'node:fs/promises';
import * as net from 'node:net';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { SESSION_COOKIE_NAME } from './auth/session.js';
import { setUpTestSchema } from './db/testSchema.js';

const ROOT = path.resolve(import.meta.dirname, '..');
const BOOT_MS = 60_000;
/** How long the server is watched after the client is gone. */
const SETTLE_MS = 2_000;

const sleep = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));

let teardownSchema: () => Promise<void>;
let appDir: string;
let child: ChildProcess;
let port: number;
let log: string;

const running = (): boolean => child.exitCode === null && child.signalCode === null;

async function healthz(): Promise<number | null> {
  return fetch(`http://127.0.0.1:${port}/healthz`, { signal: AbortSignal.timeout(3_000) }).then((r) => r.status, () => null);
}

/** Loaded into the server process: says when an upgrade request has been handed to its listeners. It watches no socket. */
const UPGRADE_SEEN = `import http from 'node:http';
const emit = http.Server.prototype.emit;
http.Server.prototype.emit = function (event, ...args) {
  const handled = emit.call(this, event, ...args);
  if (event === 'upgrade') process.stdout.write('[test] upgrade seen: ' + args[0].url + '\\n');
  return handled;
};
`;

async function serverHasSeen(target: string): Promise<void> {
  const deadline = Date.now() + 5_000;
  while (!log.includes(`[test] upgrade seen: ${target}\n`)) {
    if (!running() || Date.now() > deadline) throw new Error(`the server did not report the upgrade request for ${target}`);
    await sleep(5);
  }
}

/**
 * Sends one anonymous upgrade request, then leaves: `reset` as a lost client does (RST), `close` in good order (FIN).
 * With `onceSeen` it leaves only after the server has handed the request to its listeners; without, at once.
 */
async function upgradeAndLeave(target: string, how: 'reset' | 'close', cookie?: string, onceSeen = false): Promise<void> {
  const socket = net.connect(port, '127.0.0.1');
  // The server may cut the connection first; that is a correct answer, not a failure of the client.
  socket.on('error', () => undefined);
  await once(socket, 'connect');
  const request = [
    `GET ${target} HTTP/1.1`,
    `Host: 127.0.0.1:${port}`,
    'Connection: Upgrade',
    'Upgrade: websocket',
    'Sec-WebSocket-Version: 13',
    'Sec-WebSocket-Key: dGhlIHNhbXBsZSBub25jZQ==',
    ...(cookie ? [`Cookie: ${cookie}`] : []),
    '\r\n',
  ].join('\r\n');
  await new Promise<void>((resolve) => socket.write(request, () => resolve()));
  if (onceSeen) await serverHasSeen(target);
  if (how === 'reset') socket.resetAndDestroy();
  else socket.end();
}

/** Sends one anonymous upgrade request and stays: does the server end the connection? */
async function closedByServer(target: string): Promise<boolean> {
  const socket = net.connect(port, '127.0.0.1');
  socket.on('error', () => undefined);
  await once(socket, 'connect');
  // An answer that is not read would keep the socket from closing.
  socket.resume();
  const closed = new Promise<boolean>((resolve) => socket.once('close', () => resolve(true)));
  socket.write(`GET ${target} HTTP/1.1\r\nHost: 127.0.0.1:${port}\r\nConnection: Upgrade\r\nUpgrade: websocket\r\n\r\n`);
  const answer = await Promise.race([closed, sleep(SETTLE_MS).then(() => false)]);
  socket.destroy();
  return answer;
}

async function stateAfterClientLeft(): Promise<{ exitCode: number | null; healthz: number | null; uncaught: string | null }> {
  const deadline = Date.now() + SETTLE_MS;
  while (running() && Date.now() < deadline) await sleep(50);
  return {
    exitCode: child.exitCode,
    healthz: await healthz(),
    uncaught: /\[process\] uncaught exception: .*/.exec(log)?.[0] ?? null,
  };
}

const UNHARMED = { exitCode: null, healthz: 200, uncaught: null };

beforeAll(async () => {
  teardownSchema = await setUpTestSchema();
  appDir = await fs.mkdtemp(path.join(os.tmpdir(), 'folio-upgrade-'));
  for (const d of ['server', 'db', 'shared']) await fs.cp(path.join(ROOT, d), path.join(appDir, d), { recursive: true });
  for (const f of ['package.json', 'tsconfig.json', 'tsconfig.node.json']) await fs.copyFile(path.join(ROOT, f), path.join(appDir, f));
  await fs.symlink(path.join(ROOT, 'node_modules'), path.join(appDir, 'node_modules'));
  await fs.writeFile(path.join(appDir, 'upgrade-seen.mjs'), UPGRADE_SEEN);
}, 120_000);

afterAll(async () => {
  await teardownSchema?.();
  if (appDir) await fs.rm(appDir, { recursive: true, force: true });
}, 60_000);

beforeEach(async () => {
  log = '';
  child = spawn(process.execPath, ['--import', 'tsx', '--import', './upgrade-seen.mjs', 'server/index.ts'], {
    cwd: appDir,
    env: {
      PATH: process.env.PATH,
      HOME: appDir,
      TMPDIR: os.tmpdir(),
      GIT_CONFIG_GLOBAL: '/dev/null',
      GIT_CONFIG_NOSYSTEM: '1',
      PORT: '0',
      DATABASE_URL: process.env.DATABASE_URL,
      DB_SCHEMA: process.env.DB_SCHEMA,
      REDIS_URL: process.env.REDIS_URL,
      FOLIO_SECRET: 'upgrade-test-secret-of-32-bytes-or-more',
    },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  const collect = (chunk: Buffer): void => { log += chunk.toString(); };
  child.stdout!.on('data', collect);
  child.stderr!.on('data', collect);
  const deadline = Date.now() + BOOT_MS;
  for (;;) {
    const listening = /Server listening at http:\/\/127\.0\.0\.1:(\d+)/.exec(log);
    if (listening) {
      port = Number(listening[1]);
      if ((await healthz()) === 200) break;
    }
    if (!running() || Date.now() > deadline) throw new Error(`the server did not start:\n${log.slice(-4_000)}`);
    await sleep(100);
  }
}, BOOT_MS + 10_000);

afterEach(async () => {
  if (!child || !running()) return;
  const exited = once(child, 'exit');
  child.kill('SIGKILL');
  await exited;
});

describe('a client that leaves after asking for an upgrade', () => {
  it.each([
    // Nothing ever answers these three: the reset comes once the server has seen the request, however late.
    ['a page room whose name cannot be decoded', '/collab/%zz', undefined, true],
    ['a path without a socket', '/no-such-socket', undefined, true],
    ['a path that only looks like a page room', '/collab/../no-such-socket', undefined, true],
    // These are answered after a query or at once: only a reset that arrives during the query finds the socket unwatched.
    ['a page room', '/collab/no-such-page', undefined, false],
    ['the notification socket', '/events', undefined, false],
    // A cookie that is no session: still anonymous, but the refusal waits for a query.
    ['the notification socket, with an unknown session', '/events', `${SESSION_COOKIE_NAME}=no-such-session`, false],
  ] as const)('does not stop the server when it resets the connection: %s', async (_name, target, cookie, onceSeen) => {
    await upgradeAndLeave(target, 'reset', cookie, onceSeen);
    expect(await stateAfterClientLeft()).toEqual(UNHARMED);
  }, 30_000);

  it.each([
    ['a page room', '/collab/no-such-page'],
    ['a path without a socket', '/no-such-socket'],
  ])('does not stop the server when it closes the connection in good order: %s', async (_name, target) => {
    await upgradeAndLeave(target, 'close');
    expect(await stateAfterClientLeft()).toEqual(UNHARMED);
  }, 30_000);

  it.each([
    ['a path without a socket', '/no-such-socket'],
    ['a page room whose name cannot be decoded', '/collab/%zz'],
  ])('does not leave the connection open when nothing takes it: %s', async (_name, target) => {
    expect(await closedByServer(target)).toBe(true);
  }, 30_000);
});
