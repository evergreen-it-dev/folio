/**
 * Gate 2 failure tests (issue #39, AC9): real Folio server processes in hot-standby mode sharing one PostgreSQL
 * schema and one data/ directory. Each pod reaches PostgreSQL through its own TCP proxy, so a network cut is a real
 * cut of that pod's sockets. The app is copied to a temp dir so the shared data/ is a throwaway one.
 *
 *   1. SIGKILL of the leader during live editing -> takeover, reconnect, no duplicated content
 *   2. SIGTERM graceful handover (same version) -> rooms flushed, git committed, fast takeover
 *   3. PostgreSQL cut on the leader -> fence, takeover, re-registration under a new pod id
 *   4. a write stalled on the fenced leader lands after the new leader saved V2 -> V2 kept, V1 never committed
 *   5. version-gate rolling update, then a failed canary -> the old version recovers
 */
import { spawn, type ChildProcess } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import * as fs from 'node:fs/promises';
import { createWriteStream } from 'node:fs';
import * as net from 'node:net';
import * as os from 'node:os';
import * as path from 'node:path';
import * as WS from 'ws';
import * as Y from 'yjs';
import { WebsocketProvider } from 'y-websocket';
import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest';
import { setUpTestSchema } from '../db/testSchema.js';
import { query } from '../db/pool.js';
import * as authStore from '../auth/store.js';
import { SESSION_COOKIE_NAME } from '../auth/session.js';
import { runGit } from './gitExec.js';

const WORKTREE = path.resolve(import.meta.dirname, '../..');
const DB_URL = new URL(process.env.DATABASE_URL ?? 'postgres://folio:folio@localhost:5490/folio');
const TTL = 3_000;

let teardownSchema: () => Promise<void>;
let appDir: string;
let logDir: string;
let cookie: string;
let space: string;

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

async function waitFor<T>(fn: () => Promise<T | undefined | false> | T | undefined | false, timeoutMs: number, label: string): Promise<T> {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    const v = await fn();
    if (v) return v as T;
    if (Date.now() > deadline) throw new Error(`timed out waiting for ${label}`);
    await sleep(100);
  }
}

// --- PostgreSQL proxy with a kill switch --------------------------------------------

class PgProxy {
  private server!: net.Server;
  private sockets = new Set<net.Socket>();
  private cut = false;
  port = 0;

  async start(): Promise<void> {
    this.server = net.createServer((client) => {
      if (this.cut) return client.destroy();
      const upstream = net.connect(Number(DB_URL.port || 5432), DB_URL.hostname);
      this.sockets.add(client).add(upstream);
      const drop = () => {
        client.destroy();
        upstream.destroy();
        this.sockets.delete(client);
        this.sockets.delete(upstream);
      };
      client.on('error', drop).on('close', drop);
      upstream.on('error', drop).on('close', drop);
      client.pipe(upstream).pipe(client);
    });
    await new Promise<void>((r) => this.server.listen(0, '127.0.0.1', r));
    this.port = (this.server.address() as net.AddressInfo).port;
  }

  /** Every socket of the pod to PostgreSQL dies and new ones are refused: a network partition. */
  cutAll(): void {
    this.cut = true;
    for (const s of this.sockets) s.destroy();
    this.sockets.clear();
  }

  restore(): void {
    this.cut = false;
  }

  async close(): Promise<void> {
    this.cutAll();
    await new Promise<void>((r) => this.server.close(() => r()));
  }
}

// --- pods -----------------------------------------------------------------------------

interface Pod {
  name: string;
  port: number;
  proxy: PgProxy;
  child: ChildProcess;
  log: string;
  exited: Promise<number | null>;
}
const pods: Pod[] = [];

async function freePort(): Promise<number> {
  const s = net.createServer();
  await new Promise<void>((r) => s.listen(0, '127.0.0.1', r));
  const port = (s.address() as net.AddressInfo).port;
  await new Promise<void>((r) => s.close(() => r()));
  return port;
}

async function startPod(name: string, extraEnv: Record<string, string> = {}): Promise<Pod> {
  const proxy = new PgProxy();
  await proxy.start();
  const port = await freePort();
  const dbUrl = new URL(DB_URL);
  dbUrl.hostname = '127.0.0.1';
  dbUrl.port = String(proxy.port);
  const log = path.join(logDir, `${name}.log`);
  const out = createWriteStream(log);
  const child = spawn(process.execPath, ['--import', 'tsx', 'server/index.ts'], {
    cwd: appDir,
    env: {
      PATH: process.env.PATH,
      HOME: process.env.HOME,
      TMPDIR: process.env.TMPDIR ?? os.tmpdir(),
      // Hermetic git: a developer's global config (commit signing through an agent) must not reach the pods.
      GIT_CONFIG_GLOBAL: '/dev/null',
      GIT_CONFIG_NOSYSTEM: '1',
      PORT: String(port),
      DATABASE_URL: dbUrl.toString(),
      DB_SCHEMA: process.env.DB_SCHEMA!,
      REDIS_URL: process.env.REDIS_URL ?? 'redis://localhost:6390',
      FOLIO_CLUSTER_MODE: 'hot-standby',
      FOLIO_SECRET: 'failover-test-secret-of-32-bytes-or-more',
      FOLIO_CLUSTER_LEASE_TTL_MS: String(TTL),
      FOLIO_CLUSTER_RENEW_INTERVAL_MS: '500',
      FOLIO_CLUSTER_LEASE_MARGIN_MS: '1000',
      FOLIO_CLUSTER_HANDOVER_TIMEOUT_MS: '8000',
      FOLIO_CLUSTER_MOUNT_CHECK: 'warn',
      FOLIO_CLUSTER_ALLOW_TEST_FAILPOINTS: '1',
      FOLIO_CLUSTER_TEST_STALL_WRITE: 'STALL-ME-NOW=20000',
      ...extraEnv,
    },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  child.stdout!.pipe(out);
  child.stderr!.pipe(out);
  const exited = new Promise<number | null>((r) => child.once('exit', (code) => r(code)));
  const pod = { name, port, proxy, child, log, exited };
  pods.push(pod);
  return pod;
}

async function stopPod(p: Pod, signal: NodeJS.Signals): Promise<void> {
  if (p.child.exitCode !== null || p.child.signalCode !== null) return;
  process.kill(p.child.pid!, signal);
  await Promise.race([p.exited, sleep(20_000)]);
}

interface Ready {
  status: number;
  body: { ok: boolean; podId?: string; state?: string; term?: string };
}

async function readyz(p: Pod): Promise<Ready | null> {
  try {
    const res = await fetch(`http://127.0.0.1:${p.port}/readyz`, { signal: AbortSignal.timeout(3_000) });
    return { status: res.status, body: (await res.json()) as Ready['body'] };
  } catch {
    return null;
  }
}

async function activeOf(candidates: Pod[], timeoutMs: number): Promise<Pod> {
  return waitFor(async () => {
    for (const p of candidates) if ((await readyz(p))?.status === 200) return p;
    return undefined;
  }, timeoutMs, `an active pod among ${candidates.map((p) => p.name).join(', ')}`);
}

async function api<T = unknown>(p: Pod, method: string, url: string, body?: unknown): Promise<{ status: number; json: T }> {
  const res = await fetch(`http://127.0.0.1:${p.port}${url}`, {
    method,
    headers: { cookie, ...(body !== undefined ? { 'content-type': 'application/json' } : {}) },
    body: body !== undefined ? JSON.stringify(body) : undefined,
    signal: AbortSignal.timeout(30_000),
  });
  const text = await res.text();
  return { status: res.status, json: (text ? JSON.parse(text) : null) as T };
}

async function createDoc(p: Pod, title: string): Promise<string> {
  const r = await api<{ id: string }>(p, 'POST', '/api/pages', { space, parentPath: '', title, kind: 'doc' });
  expect(r.status).toBeLessThan(300);
  return r.json.id;
}

async function markdownOf(p: Pod, id: string): Promise<string> {
  const r = await api<{ markdown: string }>(p, 'GET', `/api/pages/${id}`);
  expect(r.status).toBe(200);
  return r.json.markdown;
}

function cookieSocket(): typeof WS.WebSocket {
  return class extends WS.WebSocket {
    constructor(url: string, protocols?: string | string[]) {
      super(url, protocols, { headers: { cookie } });
    }
  } as unknown as typeof WS.WebSocket;
}

function connect(p: Pod, id: string, doc: Y.Doc): WebsocketProvider {
  return new WebsocketProvider(`ws://127.0.0.1:${p.port}/collab`, id, doc, { WebSocketPolyfill: cookieSocket() as never, disableBc: true });
}

async function synced(provider: WebsocketProvider): Promise<void> {
  await waitFor(() => provider.synced, 10_000, 'collab sync');
}

async function dumpLogs(): Promise<void> {
  for (const p of pods) {
    const text = await fs.readFile(p.log, 'utf8').catch(() => '');
    // eslint-disable-next-line no-console
    console.log(`----- ${p.name} -----\n${text.split('\n').slice(-60).join('\n')}`);
  }
}

beforeAll(async () => {
  teardownSchema = await setUpTestSchema();
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'folio-failover-'));
  appDir = path.join(root, 'app');
  logDir = path.join(root, 'logs');
  await fs.mkdir(logDir, { recursive: true });
  await fs.mkdir(appDir);
  for (const d of ['server', 'db', 'shared']) await fs.cp(path.join(WORKTREE, d), path.join(appDir, d), { recursive: true });
  for (const f of ['package.json', 'tsconfig.json', 'tsconfig.node.json']) await fs.copyFile(path.join(WORKTREE, f), path.join(appDir, f));
  await fs.symlink(path.join(WORKTREE, 'node_modules'), path.join(appDir, 'node_modules'));
  const user = await authStore.createUser({ email: `failover-${randomBytes(4).toString('hex')}@example.com`, name: 'Failover', passwordHash: 'x', isAdmin: true });
  cookie = `${SESSION_COOKIE_NAME}=${(await authStore.createSession(user.id)).token}`;
}, 120_000);

afterAll(async () => {
  for (const p of pods) {
    if (p.child.exitCode === null && p.child.signalCode === null) {
      process.kill(p.child.pid!, 'SIGKILL');
      await Promise.race([p.exited, sleep(5_000)]);
    }
    await p.proxy.close().catch(() => undefined);
  }
  for (const p of pods) expect(p.child.exitCode !== null || p.child.signalCode !== null).toBe(true);
  await teardownSchema();
  await fs.rm(path.dirname(appDir), { recursive: true, force: true });
}, 60_000);

afterEach(async (ctx) => {
  if (ctx.task.result?.state === 'fail') await dumpLogs();
});

describe('two-process failover (AC9, Gate 2)', () => {
  let a: Pod;
  let b: Pod;

  it('boots one active leader and one standby that answers 503 to everything but probes', async () => {
    a = await startPod('a1');
    b = await startPod('b1');
    const leader = await activeOf([a, b], 60_000);
    const standby = leader === a ? b : a;
    await waitFor(async () => (await readyz(standby))?.body.state === 'standby', 30_000, 'standby');
    const health = await fetch(`http://127.0.0.1:${standby.port}/healthz`);
    expect(health.status).toBe(200);
    const blocked = await fetch(`http://127.0.0.1:${standby.port}/api/spaces`, { headers: { cookie } });
    expect(blocked.status).toBe(503);
    expect(blocked.headers.get('retry-after')).toBe('2');
    const spa = await fetch(`http://127.0.0.1:${standby.port}/`);
    expect(spa.status).toBe(503);
    const created = await api<{ slug: string }>(leader, 'POST', '/api/spaces', { name: `Failover ${randomBytes(3).toString('hex')}` });
    expect(created.status).toBeLessThan(300);
    space = created.json.slug;
  }, 120_000);

  it('1: SIGKILL of the leader during live editing: the standby takes over and the reconnecting client duplicates nothing', async () => {
    const leader = await activeOf([a, b], 10_000);
    const standby = leader === a ? b : a;
    const id = await createDoc(leader, 'Live doc');
    const doc = new Y.Doc();
    const p1 = connect(leader, id, doc);
    await synced(p1);
    const text = doc.getText('content');
    doc.transact(() => text.insert(text.length, '\nLine typed before the crash.\n'));
    const expected = text.toString();
    await waitFor(async () => (await markdownOf(leader, id)) === expected, 10_000, 'edit live on the leader');
    await sleep(2_000); // past the write debounce: snapshot and file are stored
    await stopPod(leader, 'SIGKILL');
    p1.destroy();
    const next = await activeOf([standby], 20_000);
    const p2 = connect(next, id, doc);
    await synced(p2);
    await sleep(500);
    expect(text.toString()).toBe(expected);
    expect(await markdownOf(next, id)).toBe(expected);
    expect(expected.split('Line typed before the crash.').length).toBe(2);
    p2.destroy();
    doc.destroy();
    if (leader === a) a = await startPod('a2');
    else b = await startPod('b2');
  }, 120_000);

  it('2: SIGTERM hands over gracefully: the last edit is flushed and committed, the standby serves within the TTL', async () => {
    const leader = await activeOf([a, b], 30_000);
    const standby = leader === a ? b : a;
    await waitFor(async () => (await readyz(standby))?.body.state === 'standby', 30_000, 'standby ready');
    const id = await createDoc(leader, 'Handover doc');
    const doc = new Y.Doc();
    const p1 = connect(leader, id, doc);
    await synced(p1);
    doc.getText('content').insert(doc.getText('content').length, '\nWritten just before SIGTERM.\n');
    await sleep(100); // inside the 800 ms debounce: only the drain's flush can save it
    const t0 = Date.now();
    await stopPod(leader, 'SIGTERM');
    expect(leader.child.exitCode).toBe(0);
    const next = await activeOf([standby], 20_000);
    expect(Date.now() - t0).toBeLessThan(TTL + 8_000);
    p1.destroy();
    expect(await markdownOf(next, id)).toContain('Written just before SIGTERM.');
    const repo = path.join(appDir, 'data', 'repos', space);
    const committed = await runGit(repo, ['log', '-p', '--format=%s']);
    expect(committed).toContain('Written just before SIGTERM.');
    doc.destroy();
    if (leader === a) a = await startPod('a3');
    else b = await startPod('b3');
  }, 120_000);

  it('3 + 4: a PostgreSQL cut fences the leader mid-write; its stalled V1 lands after the new leader saved V2 and is repaired, never committed; the old pod re-registers under a new id', async () => {
    const leader = await activeOf([a, b], 30_000);
    const standby = leader === a ? b : a;
    await waitFor(async () => (await readyz(standby))?.body.state === 'standby', 30_000, 'standby ready');
    const id = await createDoc(leader, 'Stalled doc');
    const oldPodId = (await readyz(leader))!.body.podId!;
    // A room open on the leader when it is fenced: its socket is dropped, ydoc_state is left exactly as it was.
    const roomId = await createDoc(leader, 'Open room');
    const roomDoc = new Y.Doc();
    const room = connect(leader, roomId, roomDoc);
    await synced(room);
    roomDoc.getText('content').insert(roomDoc.getText('content').length, '\nTyped in an open room.\n');
    await sleep(2_000);
    const snapshotBefore = (await query<{ snapshot: Buffer; updated_at: Date }>('SELECT snapshot, updated_at FROM ydoc_state WHERE page_id = $1', [roomId]))[0]!;
    // The PUT stalls between its inflight record and its disk write (FOLIO_CLUSTER_TEST_STALL_WRITE).
    const stalled = api(leader, 'PUT', `/api/pages/${id}`, { markdown: '# Stalled doc\n\nV1 from the fenced leader STALL-ME-NOW\n' }).catch((err: Error) => ({ status: 0, json: err.message }));
    const entryFile = (await query<{ path: string }>('SELECT path FROM pages_index WHERE id = $1', [id]))[0]!.path;
    await waitFor(async () => (await query<{ id: string }>('SELECT id FROM page_inflight_writes WHERE space_slug = $1 AND rel_path = $2 AND repaired_at IS NULL', [space, entryFile])).length > 0, 10_000, 'inflight row of the stalled write');
    leader.proxy.cutAll();
    const next = await activeOf([standby], 20_000);
    expect((await readyz(leader))?.status).toBe(503);
    await waitFor(() => !room.wsconnected, 10_000, 'the fenced room socket closed');
    const snapshotAfter = (await query<{ snapshot: Buffer; updated_at: Date }>('SELECT snapshot, updated_at FROM ydoc_state WHERE page_id = $1', [roomId]))[0]!;
    expect(snapshotAfter.updated_at.getTime()).toBe(snapshotBefore.updated_at.getTime());
    expect(Buffer.compare(snapshotAfter.snapshot, snapshotBefore.snapshot)).toBe(0);
    room.destroy();
    roomDoc.destroy();
    const v2 = '# Stalled doc\n\nV2 from the new leader\n';
    const put = await api(next, 'PUT', `/api/pages/${id}`, { markdown: v2 });
    expect(put.status).toBeLessThan(300);
    // Read from disk, not through the application. V2 is there and nothing was reported yet: whatever is reported
    // below is a write that lands after the new leader's own save.
    const abs = path.join(appDir, 'data', 'repos', space, entryFile);
    expect(await fs.readFile(abs, 'utf8')).not.toContain('V1 from the fenced leader');
    const staleSha = (await query<{ file_sha256: string }>('SELECT file_sha256 FROM page_inflight_writes WHERE space_slug = $1 AND rel_path = $2', [space, entryFile]))[0]!.file_sha256;
    const reported = async () => (await fs.readFile(next.log, 'utf8')).split('\n').some((l) => l.includes(`stale late write detected on ${space}/${entryFile} from pod ${oldPodId} `) && l.includes(`hash ${staleSha}): restored`));
    expect(await reported()).toBe(false);
    const old = await stalled; // the stall ends: V1 lands on disk, its post-write step fails
    expect(old.status === 0 || old.status >= 500).toBe(true);
    const shown = await markdownOf(next, id);
    expect(shown).toContain('V2 from the new leader');
    expect(shown).not.toContain('V1 from the fenced leader');
    expect(await fs.readFile(abs, 'utf8')).toContain('V2 from the new leader');
    // The new owner says so itself, naming the old pod and the hash of the stale bytes: V1 did land and was caught.
    await waitFor(reported, 15_000, 'the new owner reporting the stale late write');
    const detected = await query<{ repaired_at: Date | null }>('SELECT repaired_at FROM page_inflight_writes WHERE space_slug = $1 AND rel_path = $2', [space, entryFile]);
    expect(detected.length).toBe(1);
    expect(detected[0]!.repaired_at).not.toBeNull();
    // A sync now commits: V1 is in no commit.
    const sync = await api(next, 'POST', `/api/spaces/${space}/sync`);
    expect(sync.status).toBeLessThan(300);
    const history = await runGit(path.join(appDir, 'data', 'repos', space), ['log', '-p', '--format=%H', '--', entryFile]);
    expect(history).not.toContain('V1 from the fenced leader');
    expect(history).toContain('V2 from the new leader');
    // The link comes back: the old leader re-registers under a new pod id, as a standby.
    leader.proxy.restore();
    const back = await waitFor(async () => {
      const r = await readyz(leader);
      return r?.body.state === 'standby' ? r : undefined;
    }, 30_000, 'old leader standby again');
    expect(back.body.podId).not.toBe(oldPodId);
    const rows = await query<{ fenced: boolean }>('SELECT fenced_at IS NOT NULL AS fenced FROM cluster_pods WHERE id = $1', [oldPodId]);
    expect(rows.length === 0 || rows[0]!.fenced).toBe(true);
  }, 180_000);

  it('5: a newer version takes over through the version gate; when that canary dies before migrating, the old version recovers', async () => {
    const leader = await activeOf([a, b], 30_000);
    const standby = leader === a ? b : a;
    const canary = await startPod('canary', { FOLIO_CLUSTER_VERSION: '99.0.0' });
    const next = await activeOf([canary], 60_000);
    expect(next).toBe(canary);
    await waitFor(async () => (await readyz(leader))?.body.state === 'outdated', 20_000, 'old leader outdated');
    await waitFor(async () => (await readyz(standby))?.body.state === 'outdated', 20_000, 'old standby outdated');
    await stopPod(canary, 'SIGKILL');
    const recovered = await activeOf([a, b], 30_000);
    expect([a, b]).toContain(recovered);
  }, 180_000);
});

process.on('exit', () => {
  for (const p of pods) if (p.child.exitCode === null && p.child.signalCode === null) p.child.kill('SIGKILL');
});
