/**
 * Two active/active pods under constant load while pauses, kills and restarts hit one of them after the other (issue #39).
 *
 * Load, all at once, in three spaces:
 *   - two live editors per space, one connected to each pod, who never stop typing;
 *   - REST saves of one page through a random pod, each read back through a random pod;
 *   - new pages and syncs through a random pod;
 *   - with CHAOS_GIT=1, somebody who pushes to the Git remote of two of the spaces.
 *
 * Faults, in turn: STOP (SIGSTOP for longer than the lease, then SIGCONT), KILL (SIGKILL, restart), TERM (SIGTERM, restart).
 *
 * What must hold at the end: every typed marker is in both editors and in the page exactly once, no acknowledged save and no
 * created page is lost, a save is readable at once through either pod, the ownership term never goes back, and every
 * repository passes `git fsck`, is clean after a sync and, with CHAOS_GIT=1, equals its remote.
 *
 * It takes minutes, so it runs only on request:
 *
 *   CHAOS=1 npx vitest run server/cluster/chaos.integration.test.ts
 *   CHAOS=1 CHAOS_ROUNDS=15 CHAOS_GIT=1 CHAOS_SEED=7 npx vitest run server/cluster/chaos.integration.test.ts
 *
 * CHAOS_FAULTS=STOP,KILL,TERM limits the faults. CHAOS_SEED repeats the faults, not the exact timing.
 * CHAOS_KEEP=1 leaves the data folder and the logs of the pods in place. Needs PostgreSQL, Redis, openssl and Git.
 */
import { execFile, execFileSync, spawn, type ChildProcess } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { createWriteStream } from 'node:fs';
import * as fs from 'node:fs/promises';
import * as http from 'node:http';
import * as net from 'node:net';
import * as os from 'node:os';
import * as path from 'node:path';
import { promisify } from 'node:util';
import * as WS from 'ws';
import * as Y from 'yjs';
import { WebsocketProvider } from 'y-websocket';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import * as authStore from '../auth/store.js';
import { SESSION_COOKIE_NAME } from '../auth/session.js';
import { query } from '../db/pool.js';
import { setUpTestSchema } from '../db/testSchema.js';

const ROUNDS = Number(process.env.CHAOS_ROUNDS ?? 6);
const FAULTS = (process.env.CHAOS_FAULTS ?? 'STOP,KILL,TERM').split(',');
const WITH_REMOTE = process.env.CHAOS_GIT === '1';
const LEASE_TTL_MS = 4_000;
const HANDOVER_TIMEOUT_MS = 10_000;
/** The grace period the documentation asks for: the handover timeout and 15 s. */
const STOP_LIMIT_MS = HANDOVER_TIMEOUT_MS + 15_000;

const WORKTREE = path.resolve(import.meta.dirname, '../..');
const execFileAsync = promisify(execFile);
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
// eslint-disable-next-line no-console
const say = (line: string) => console.log(`[chaos] ${line}`);

/** The faults have a sequence of their own: how many requests the load gets through must not change them. */
function randomFrom(seed: number): () => number {
  let state = seed;
  return () => (state = (state * 1103515245 + 12345) & 0x7fffffff) / 0x7fffffff;
}
const SEED = Number(process.env.CHAOS_SEED ?? 1);
const random = randomFrom(SEED);
const randomFault = randomFrom(SEED + 1);

interface Pod {
  name: string;
  port: number;
  internalPort: number;
  child: ChildProcess;
  exited: Promise<void>;
}

let teardownSchema: (() => Promise<void>) | undefined;
let rootDir = '';
let appDir = '';
let certDir = '';
let cookie = '';
const started: Pod[] = [];

async function waitFor(fn: () => Promise<boolean> | boolean, timeoutMs: number, label: string): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (!(await fn())) {
    if (Date.now() > deadline) throw new Error(`timed out waiting for ${label}`);
    await sleep(100);
  }
}

async function freePort(): Promise<number> {
  const s = net.createServer();
  await new Promise<void>((r) => s.listen(0, '127.0.0.1', r));
  const { port } = s.address() as net.AddressInfo;
  await new Promise<void>((r) => s.close(() => r()));
  return port;
}

const isReady = (port: number): Promise<boolean> =>
  fetch(`http://127.0.0.1:${port}/readyz`, { signal: AbortSignal.timeout(3_000) }).then((r) => r.status === 200, () => false);

const logTail = async (name: string) => (await fs.readFile(path.join(rootDir, `${name}.log`), 'utf8')).split('\n').slice(-30).join('\n');

const openssl = (...args: string[]) => execFileSync('openssl', args, { stdio: 'pipe' });
// Everything is spelled out, so that LibreSSL (the openssl of macOS) makes certificates that Node accepts too.
const EC_KEY = ['-newkey', 'ec', '-pkeyopt', 'ec_paramgen_curve:prime256v1', '-pkeyopt', 'ec_param_enc:named_curve', '-nodes'];

function issueCert(name: string): void {
  const file = (ext: string) => path.join(certDir, `${name}.${ext}`);
  openssl('req', '-new', '-sha256', ...EC_KEY, '-keyout', file('key'), '-out', file('csr'), '-subj', `/CN=${name}.acme.example`);
  openssl('x509', '-req', '-sha256', '-in', file('csr'), '-CA', path.join(certDir, 'ca.crt'), '-CAkey', path.join(certDir, 'ca.key'), '-CAcreateserial',
    '-out', file('crt'), '-days', '10', '-extfile', path.join(certDir, 'leaf.cnf'));
}

/** Starts a pod, or starts it again on the same ports and with the same certificate. */
async function startPod(name: string, ports?: { port: number; internalPort: number }): Promise<Pod> {
  const { port, internalPort } = ports ?? { port: await freePort(), internalPort: await freePort() };
  const child = spawn(process.execPath, ['--import', 'tsx', 'server/index.ts'], {
    cwd: appDir,
    env: {
      PATH: process.env.PATH,
      HOME: process.env.HOME,
      TMPDIR: process.env.TMPDIR ?? os.tmpdir(),
      NODE_ENV: 'production',
      GIT_CONFIG_GLOBAL: '/dev/null',
      GIT_CONFIG_NOSYSTEM: '1',
      PORT: String(port),
      DATABASE_URL: process.env.DATABASE_URL ?? 'postgres://folio:folio@localhost:5490/folio',
      DB_SCHEMA: process.env.DB_SCHEMA!,
      REDIS_URL: process.env.REDIS_URL ?? 'redis://localhost:6390',
      PUBLIC_URL: 'http://folio.example.com',
      TRUST_PROXY: '127.0.0.1/32',
      FOLIO_SECRET: 'chaos-test-secret-of-32-bytes-or-more',
      FOLIO_CLUSTER_MODE: 'active-active',
      FOLIO_CLUSTER_INTERNAL_PORT: String(internalPort),
      FOLIO_CLUSTER_INTERNAL_BIND: '127.0.0.1',
      FOLIO_CLUSTER_ADVERTISE_ADDR: `127.0.0.1:${internalPort}`,
      FOLIO_CLUSTER_ALLOW_LOOPBACK_ADDR: '1',
      FOLIO_CLUSTER_INTERNAL_ALLOWLIST: '127.0.0.1',
      FOLIO_CLUSTER_MTLS_CA: path.join(certDir, 'ca.crt'),
      FOLIO_CLUSTER_MTLS_CERT: path.join(certDir, `${name}.crt`),
      FOLIO_CLUSTER_MTLS_KEY: path.join(certDir, `${name}.key`),
      FOLIO_CLUSTER_LEASE_TTL_MS: String(LEASE_TTL_MS),
      FOLIO_CLUSTER_RENEW_INTERVAL_MS: '800',
      FOLIO_CLUSTER_LEASE_MARGIN_MS: '1000',
      FOLIO_CLUSTER_HANDOVER_TIMEOUT_MS: String(HANDOVER_TIMEOUT_MS),
      FOLIO_CLUSTER_MOUNT_CHECK: 'warn',
    },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  const log = createWriteStream(path.join(rootDir, `${name}.log`), { flags: 'a' });
  child.stdout!.pipe(log, { end: false });
  child.stderr!.pipe(log, { end: false });
  const pod: Pod = { name, port, internalPort, child, exited: new Promise((r) => child.once('exit', () => r())) };
  started.push(pod);
  await waitFor(async () => !isRunning(pod) || (await isReady(port)), 60_000, `${name} to be ready`).catch(async (err: Error) => {
    throw new Error(`${err.message}; the end of its log:\n${await logTail(name)}`);
  });
  if (!isRunning(pod)) throw new Error(`${name} stopped while starting; the end of its log:\n${await logTail(name)}`);
  return pod;
}

const isRunning = (p: Pod) => p.child.exitCode === null && p.child.signalCode === null;

async function stopPod(p: Pod, signal: NodeJS.Signals): Promise<void> {
  if (!isRunning(p)) return;
  const from = Date.now();
  p.child.kill(signal);
  await Promise.race([p.exited, sleep(STOP_LIMIT_MS)]);
  if (isRunning(p)) throw new Error(`${p.name} still runs ${STOP_LIMIT_MS / 1000} s after ${signal}; the end of its log:\n${await logTail(p.name)}`);
  if (signal === 'SIGTERM') say(`  stopped after ${Date.now() - from} ms`);
}

/** Status 0: the pod did not answer (it was paused or gone), which says nothing about whether the request took effect. */
async function api<T>(p: Pod, method: string, url: string, body?: unknown): Promise<{ status: number; json: T }> {
  try {
    const res = await fetch(`http://127.0.0.1:${p.port}${url}`, {
      method,
      headers: { cookie, ...(body === undefined ? {} : { 'content-type': 'application/json' }) },
      body: body === undefined ? undefined : JSON.stringify(body),
      signal: AbortSignal.timeout(20_000),
    });
    const text = await res.text();
    return { status: res.status, json: (text ? JSON.parse(text) : null) as T };
  } catch {
    return { status: 0, json: null as T };
  }
}

/** For the preparation and the final checks, when both pods are up. */
async function apiOk<T>(p: Pod, method: string, url: string, body?: unknown): Promise<T> {
  const { status, json } = await api<T>(p, method, url, body);
  if (status < 200 || status >= 300) throw new Error(`${method} ${url} on ${p.name}: ${status} ${JSON.stringify(json)}`);
  return json;
}

class CookieSocket extends WS.WebSocket {
  constructor(url: string, protocols?: string | string[]) {
    super(url, protocols, { headers: { cookie } });
  }
}

/** A Git remote over HTTP, served by `git http-backend`: a local path would not go through the same code. */
async function startGitRemote(projectRoot: string): Promise<{ url: string; close: () => Promise<void> }> {
  const backend = path.join(execFileSync('git', ['--exec-path']).toString().trim(), 'git-http-backend');
  const server = http.createServer((req, res) => {
    const url = new URL(req.url!, 'http://internal');
    const cgi = spawn(backend, [], {
      env: {
        PATH: process.env.PATH,
        GIT_PROJECT_ROOT: projectRoot,
        GIT_HTTP_EXPORT_ALL: '1',
        REMOTE_USER: 'chaos',
        REQUEST_METHOD: req.method!,
        PATH_INFO: url.pathname,
        QUERY_STRING: url.search.slice(1),
        CONTENT_TYPE: req.headers['content-type'] ?? '',
        HTTP_CONTENT_ENCODING: String(req.headers['content-encoding'] ?? ''),
        HTTP_GIT_PROTOCOL: String(req.headers['git-protocol'] ?? ''),
        ...(req.headers['content-length'] ? { CONTENT_LENGTH: req.headers['content-length'] } : {}),
      },
    });
    // The client of a killed pod goes away in the middle of a request.
    cgi.on('error', () => res.destroy());
    cgi.stdin.on('error', () => undefined);
    req.pipe(cgi.stdin);
    let head: Buffer | null = Buffer.alloc(0);
    cgi.stdout.on('data', (chunk: Buffer) => {
      if (!head) return void res.write(chunk);
      head = Buffer.concat([head, chunk]);
      const end = head.indexOf('\r\n\r\n');
      if (end < 0) return;
      let status = 200;
      const headers: Record<string, string> = {};
      for (const line of head.subarray(0, end).toString().split('\r\n')) {
        const colon = line.indexOf(':');
        const value = line.slice(colon + 1).trim();
        if (line.slice(0, colon).toLowerCase() === 'status') status = Number(value.slice(0, 3));
        else headers[line.slice(0, colon)] = value;
      }
      res.writeHead(status, headers);
      res.write(head.subarray(end + 4));
      head = null;
    });
    cgi.on('close', () => res.end());
  });
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
  return {
    url: `http://127.0.0.1:${(server.address() as net.AddressInfo).port}`,
    close: () => new Promise((r) => { server.close(() => r()); server.closeAllConnections(); }),
  };
}

describe.skipIf(process.env.CHAOS !== '1')('two active/active pods under load and faults', () => {
  beforeAll(async () => {
    teardownSchema = await setUpTestSchema();
    rootDir = await fs.mkdtemp(path.join(os.tmpdir(), 'folio-chaos-'));
    appDir = path.join(rootDir, 'app');
    certDir = path.join(rootDir, 'certs');
    await fs.mkdir(path.join(appDir, 'web'), { recursive: true });
    await fs.mkdir(certDir);
    // The pods share one copy of the server, and with it one data folder.
    for (const dir of ['server', 'db', 'shared']) await fs.cp(path.join(WORKTREE, dir), path.join(appDir, dir), { recursive: true });
    for (const file of ['package.json', 'tsconfig.json', 'tsconfig.node.json']) await fs.copyFile(path.join(WORKTREE, file), path.join(appDir, file));
    await fs.symlink(path.join(WORKTREE, 'web', 'dist'), path.join(appDir, 'web', 'dist'));
    await fs.symlink(path.join(WORKTREE, 'node_modules'), path.join(appDir, 'node_modules'));

    await fs.writeFile(path.join(certDir, 'ca.cnf'), '[req]\ndistinguished_name=dn\nx509_extensions=ca\n[dn]\n[ca]\nbasicConstraints=critical,CA:TRUE\nkeyUsage=critical,keyCertSign,cRLSign\nsubjectKeyIdentifier=hash\n');
    openssl('req', '-x509', '-sha256', ...EC_KEY, '-config', path.join(certDir, 'ca.cnf'), '-keyout', path.join(certDir, 'ca.key'), '-out', path.join(certDir, 'ca.crt'), '-days', '10', '-subj', '/CN=Folio chaos test CA');
    await fs.writeFile(path.join(certDir, 'leaf.cnf'), 'basicConstraints=CA:FALSE\nextendedKeyUsage=serverAuth,clientAuth\nsubjectAltName=IP:127.0.0.1,DNS:localhost\n');

    const admin = await authStore.createUser({ email: `chaos-${randomBytes(4).toString('hex')}@example.com`, name: 'Chaos', passwordHash: 'x', isAdmin: true });
    cookie = `${SESSION_COOKIE_NAME}=${(await authStore.createSession(admin.id)).token}`;
  }, 120_000);

  afterAll(async () => {
    for (const pod of started) if (isRunning(pod)) {
      pod.child.kill('SIGCONT');
      pod.child.kill('SIGKILL');
      await pod.exited;
    }
    await teardownSchema?.();
    if (process.env.CHAOS_KEEP === '1') say(`kept ${rootDir}`);
    else if (rootDir) await fs.rm(rootDir, { recursive: true, force: true });
  }, 60_000);

  it('loses nothing', async () => {
    const problems = new Set<string>();
    const counts: Record<string, number> = {};
    const count = (what: string) => { counts[what] = (counts[what] ?? 0) + 1; };

    for (const name of ['pod-a', 'pod-b']) issueCert(name);
    const pods = [await startPod('pod-a'), await startPod('pod-b')];
    const anyPod = () => pods[Math.floor(random() * pods.length)];

    // ---- three spaces: a page for the live editors and one for the REST saves
    const spaces = await Promise.all([0, 1, 2].map(async (i) => {
      const { slug } = await apiOk<{ slug: string }>(pods[i % 2], 'POST', '/api/spaces', { name: `Chaos ${i} ${randomBytes(2).toString('hex')}` });
      const page = async (title: string) => (await apiOk<{ id: string }>(pods[i % 2], 'POST', '/api/pages', { space: slug, parentPath: '', title, kind: 'doc' })).id;
      return { slug, live: await page('Live'), rest: await page('Rest'), sent: 0, acked: 0, created: [] as { id: string; title: string }[], pushed: 0 };
    }));

    const editors = await Promise.all(spaces.flatMap((space, s) => pods.map(async (pod, p) => {
      const doc = new Y.Doc();
      const provider = new WebsocketProvider(`ws://127.0.0.1:${pod.port}/collab`, space.live, doc, {
        WebSocketPolyfill: CookieSocket as unknown as typeof WebSocket,
        disableBc: true,
        maxBackoffTime: 1_000,
      });
      await waitFor(() => provider.synced, 15_000, 'the first sync of an editor');
      return { space: s, name: `editor${s}${p}`, doc, provider, typed: [] as string[] };
    })));

    // ---- the load
    let running = true;
    const load: Promise<void>[] = [];
    const repeat = (pauseMs: number, step: () => Promise<void> | void) => load.push((async () => {
      while (running) {
        await step();
        await sleep(pauseMs);
      }
    })());

    for (const editor of editors) repeat(120, () => {
      const marker = `<${editor.name}:${editor.typed.length + 1}>`;
      const text = editor.doc.getText('content');
      editor.typed.push(marker);
      text.insert(text.length, marker + (editor.typed.length % 10 === 0 ? '\n\n' : ' '));
    });

    const valueOf = (markdown: string) => Number(/value (\d+)/.exec(markdown)?.[1] ?? -1);
    spaces.forEach((space, s) => {
      repeat(100, async () => {
        const n = ++space.sent;
        const saved = await api(anyPod(), 'PUT', `/api/pages/${space.rest}`, { markdown: `# Rest\n\nvalue ${n}\n` });
        count(`save ${saved.status}`);
        if (saved.status === 200) {
          space.acked = n;
          const read = await api<{ markdown: string }>(anyPod(), 'GET', `/api/pages/${space.rest}`);
          if (read.status === 200 && valueOf(read.json.markdown) !== n) problems.add(`space ${s}: read ${valueOf(read.json.markdown)} right after save ${n} was acknowledged`);
        } else if (saved.status !== 0 && saved.status !== 503) {
          problems.add(`space ${s}: a save answered ${saved.status} ${JSON.stringify(saved.json).slice(0, 160)}`);
        }
      });
      let made = 0;
      repeat(400, async () => {
        const title = `New ${s}-${++made}`;
        const page = await api<{ id: string }>(anyPod(), 'POST', '/api/pages', { space: space.slug, parentPath: '', title, kind: 'doc' });
        count(`create ${page.status}`);
        if (page.status >= 200 && page.status < 300) space.created.push({ id: page.json.id, title });
        if (made % 4 === 0) count(`sync ${(await api(anyPod(), 'POST', `/api/spaces/${space.slug}/sync`)).status}`);
      });
    });

    const terms = new Map<string, bigint>();
    repeat(100, async () => {
      for (const row of await query<{ space_slug: string; term: string }>('SELECT space_slug, term FROM space_owners')) {
        const term = BigInt(row.term);
        if (term < (terms.get(row.space_slug) ?? 0n)) problems.add(`the term of ${row.space_slug} went back to ${term}`);
        terms.set(row.space_slug, term);
      }
    });

    const remotes = path.join(rootDir, 'remotes');
    const remote = WITH_REMOTE ? await startGitRemote(remotes) : null;
    if (remote) for (const [s, space] of spaces.slice(0, 2).entries()) {
      const bare = path.join(remotes, `r${s}.git`);
      execFileSync('git', ['init', '-q', '--bare', '-b', 'main', bare]);
      execFileSync('git', ['-C', bare, 'config', 'http.receivepack', 'true']);
      await apiOk(pods[s], 'POST', `/api/spaces/${space.slug}/connect-git`, { repoUrl: `${remote.url}/r${s}.git`, branch: 'main' });
      const clone = path.join(rootDir, `clone${s}`);
      await execFileAsync('git', ['clone', '-q', bare, clone]);
      const git = (...args: string[]) => execFileAsync('git', ['-C', clone, '-c', 'user.name=Outside', '-c', 'user.email=outside@example.com', ...args]);
      repeat(600, async () => {
        const n = space.pushed + 1;
        try {
          await git('fetch', '-q');
          await git('reset', '-q', '--hard', 'origin/main');
          await fs.writeFile(path.join(clone, `outside-${n}.md`), `# Outside ${n}\n\nPushed from a clone.\n`);
          await fs.appendFile(path.join(clone, 'outside-log.md'), `- line ${n}\n`);
          await git('add', '-A');
          await git('commit', '-qm', `outside ${n}`);
          await git('push', '-q', 'origin', 'HEAD:main');
          space.pushed = n;
        } catch {
          count('outside push refused, tried again'); // Folio pushed first
        }
      });
    }

    // ---- the faults
    try {
      for (let round = 0; round < ROUNDS; round++) {
        await sleep(2_500);
        const victim = Math.floor(randomFault() * pods.length);
        const fault = FAULTS[round % FAULTS.length];
        const pod = pods[victim];
        say(`round ${round + 1}/${ROUNDS}: ${fault} ${pod.name}`);
        if (fault === 'STOP') {
          pod.child.kill('SIGSTOP');
          await sleep(LEASE_TTL_MS + 2_500 + randomFault() * 1_500);
          pod.child.kill('SIGCONT');
        } else {
          await stopPod(pod, fault === 'KILL' ? 'SIGKILL' : 'SIGTERM');
          pods[victim] = await startPod(pod.name, pod);
        }
        await waitFor(() => isReady(pods[victim].port), 60_000, `${pod.name} to be ready again`);
      }
      await sleep(3_000);
    } finally {
      running = false;
      await Promise.all(load);
    }

    // ---- what is left
    await waitFor(() => editors.every((e) => e.provider.wsconnected && e.provider.synced), 60_000, 'the editors to be back');
    await sleep(6_000); // the last edits reach the other editor and the file
    const times = (text: string, part: string) => text.split(part).length - 1;
    for (const [s, space] of spaces.entries()) {
      const { markdown } = await apiOk<{ markdown: string }>(pods[0], 'GET', `/api/pages/${space.live}`);
      const here = editors.filter((e) => e.space === s);
      const texts = here.map((e) => e.doc.getText('content').toString());
      if (new Set(texts).size > 1) problems.add(`space ${s}: the editors see different texts`);
      for (const marker of here.flatMap((e) => e.typed)) {
        const seen = [...texts, markdown].map((text) => times(text, marker));
        if (seen.some((n) => n !== 1)) problems.add(`space ${s}: marker ${marker} is in the editors and the page ${seen.join(', ')} times`);
      }

      const last = valueOf((await apiOk<{ markdown: string }>(pods[1], 'GET', `/api/pages/${space.rest}`)).markdown);
      if (last < space.acked) problems.add(`space ${s}: the page holds save ${last}, save ${space.acked} was acknowledged`);
      for (const page of space.created) {
        const { status } = await api(pods[0], 'GET', `/api/pages/${page.id}`);
        if (status !== 200) problems.add(`space ${s}: page "${page.title}" was created and now answers ${status}`);
      }

      const dir = path.join(appDir, 'data/repos', space.slug);
      const git = (...args: string[]) => execFileSync('git', ['-C', dir, ...args], { stdio: 'pipe' }).toString().trim();
      for (let i = 0; i < (space.pushed ? 6 : 1); i++) {
        await apiOk(pods[0], 'POST', `/api/spaces/${space.slug}/sync`);
        if (space.pushed) await sleep(500);
      }
      git('fsck', '--no-dangling');
      if (git('status', '--porcelain')) problems.add(`space ${s}: not clean after a sync: ${git('status', '--porcelain').slice(0, 300)}`);
      if (space.pushed) {
        const theirs = execFileSync('git', ['-C', path.join(remotes, `r${s}.git`), 'rev-parse', 'main^{tree}']).toString().trim();
        if (theirs !== git('rev-parse', 'HEAD^{tree}')) problems.add(`space ${s}: the remote and Folio hold different files`);
        const files = new Set(git('ls-files').split('\n'));
        const log = await fs.readFile(path.join(dir, 'outside-log.md'), 'utf8');
        for (let n = 1; n <= space.pushed; n++) {
          if (!files.has(`outside-${n}.md`)) problems.add(`space ${s}: outside-${n}.md was pushed and is lost`);
          if (times(log, `- line ${n}\n`) !== 1) problems.add(`space ${s}: line ${n} is in outside-log.md ${times(log, `- line ${n}\n`)} times`);
        }
        // `<<<<<<<` in a page: a false conflict, see mergeKill.integration.test.ts.
        const marked = (await Promise.all([...files].filter((f) => f.endsWith('.md')).map(async (f) => /^<{7} /m.test(await fs.readFile(path.join(dir, f), 'utf8'))))).filter(Boolean).length;
        if (marked) problems.add(`space ${s}: conflict markers in ${marked} page(s)`);
      }
      say(`space ${s}: ${here.map((e) => e.typed.length).join(' + ')} markers, last acknowledged save ${space.acked} of ${space.sent}, ${space.created.length} pages created, ${space.pushed} outside pushes, term ${terms.get(space.slug)}`);
    }
    for (const editor of editors) editor.provider.destroy();
    await remote?.close();
    say(`answers: ${JSON.stringify(counts)}`);
    expect([...problems]).toEqual([]);
  }, 300_000 + ROUNDS * 60_000);
});
