#!/usr/bin/env node
// Hot-standby failure harness (issue #39, stage 2, Gate 2): runs the failure scenarios against two real Folio
// containers sharing one PostgreSQL and one data volume (docker-compose.yml next to this file).
//
//   node deploy/cluster-test/run.mjs            # build, run, tear down
//   node deploy/cluster-test/run.mjs --keep     # leave the stack up afterwards (inspect, then `docker compose down -v`)
//   node deploy/cluster-test/run.mjs --no-build # use an image already built under FOLIO_CLUSTER_TEST_IMAGE (CI)
//   node deploy/cluster-test/run.mjs --soak N   # repeat the failover scenarios N times (NFS/CephFS volume soak)
//
// Needs Docker with Compose v2 and Node 22+. No npm dependency: the live-editing (WebSocket) scenario is covered by
// server/cluster/failover.integration.test.ts; this harness drives the containers over HTTP and the Docker CLI.
import { execFile } from 'node:child_process';
import crypto from 'node:crypto';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const COMPOSE = ['compose', '-f', path.join(HERE, 'docker-compose.yml')];
const PODS = { 'folio-a': 48701, 'folio-b': 48702, 'folio-canary': 48703 };
const args = process.argv.slice(2);
const keep = args.includes('--keep');
const build = args.includes('--no-build') ? '--no-build' : '--build';
const soakIdx = args.indexOf('--soak');
const rounds = soakIdx >= 0 ? Math.max(1, Number(args[soakIdx + 1]) || 1) : 1;
let cookie = '';

// On older Node the run can end without a word, leaving the stack up.
if (Number(process.versions.node.split('.')[0]) < 22) {
  console.error(`Node 22 or newer is required, this is ${process.versions.node}`);
  process.exit(1);
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const step = (msg) => console.log(`- ${msg}`);

function docker(argv, { allowFail = false } = {}) {
  return new Promise((resolve, reject) => {
    execFile('docker', argv, { maxBuffer: 64 * 1024 * 1024 }, (err, stdout, stderr) => {
      if (err && !allowFail) reject(new Error(`docker ${argv.join(' ')} failed: ${stderr || err.message}`));
      else resolve(String(stdout).trim());
    });
  });
}
const compose = (...a) => docker([...COMPOSE, ...a]);
/** Both output streams of a service: Folio reports a detected late write on stderr. */
const logsOf = async (service) => {
  const id = await containerOf(service);
  return new Promise((resolve, reject) => {
    execFile('docker', ['logs', id], { maxBuffer: 64 * 1024 * 1024 }, (err, stdout, stderr) => (err ? reject(err) : resolve(`${stdout}${stderr}`)));
  });
};
const containerOf = (service) => compose('ps', '-q', service);
const psql = (sql) => compose('exec', '-T', 'postgres', 'psql', '-U', 'folio', '-d', 'folio', '-tAc', sql);

async function waitFor(fn, timeoutMs, label) {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    const v = await fn().catch(() => undefined);
    if (v) return v;
    if (Date.now() > deadline) throw new Error(`timed out after ${timeoutMs} ms waiting for ${label}`);
    await sleep(250);
  }
}

async function readyz(service) {
  const res = await fetch(`http://127.0.0.1:${PODS[service]}/readyz`, { signal: AbortSignal.timeout(3_000) });
  return { status: res.status, body: await res.json() };
}

async function activeAmong(services, timeoutMs = 120_000) {
  return waitFor(async () => {
    for (const s of services) if ((await readyz(s).catch(() => null))?.status === 200) return s;
    return undefined;
  }, timeoutMs, `an active pod among ${services.join(', ')}`);
}

async function stateOf(service) {
  return (await readyz(service).catch(() => null))?.body?.state;
}

async function call(service, method, url, body) {
  const res = await fetch(`http://127.0.0.1:${PODS[service]}${url}`, {
    method,
    headers: { ...(cookie ? { cookie } : {}), ...(body ? { 'content-type': 'application/json' } : {}) },
    body: body ? JSON.stringify(body) : undefined,
    signal: AbortSignal.timeout(60_000),
  });
  for (const c of res.headers.getSetCookie?.() ?? []) if (c.startsWith('folio_session=')) cookie = c.split(';')[0];
  const text = await res.text();
  if (!res.ok) throw new Error(`${method} ${url} on ${service} -> ${res.status} ${text.slice(0, 200)}`);
  return text ? JSON.parse(text) : null;
}

function assert(cond, message) {
  if (!cond) throw new Error(`assertion failed: ${message}`);
}

const other = (s) => (s === 'folio-a' ? 'folio-b' : 'folio-a');

async function scenarioKill(space) {
  const leader = await activeAmong(['folio-a', 'folio-b']);
  const page = await call(leader, 'POST', '/api/pages', { space, parentPath: '', title: `Kill ${crypto.randomBytes(2).toString('hex')}` });
  await call(leader, 'PUT', `/api/pages/${page.id}`, { markdown: '# Kill\n\nSaved before SIGKILL.\n' });
  const t0 = Date.now();
  await docker(['kill', '-s', 'KILL', await containerOf(leader)]);
  const next = await activeAmong([other(leader)]);
  step(`SIGKILL ${leader}: ${next} active after ${Date.now() - t0} ms`);
  const back = await call(next, 'GET', `/api/pages/${page.id}`);
  assert(back.markdown.includes('Saved before SIGKILL.'), 'the saved page survives a SIGKILL takeover');
  await compose('start', leader);
  await waitFor(async () => (await stateOf(leader)) === 'standby', 120_000, `${leader} standby again`);
}

async function scenarioTerm(space) {
  const leader = await activeAmong(['folio-a', 'folio-b']);
  const page = await call(leader, 'POST', '/api/pages', { space, parentPath: '', title: `Term ${crypto.randomBytes(2).toString('hex')}` });
  await call(leader, 'PUT', `/api/pages/${page.id}`, { markdown: '# Term\n\nSaved before SIGTERM.\n' });
  const t0 = Date.now();
  await compose('stop', '-t', '35', leader);
  const next = await activeAmong([other(leader)]);
  step(`SIGTERM ${leader}: graceful handover, ${next} active after ${Date.now() - t0} ms`);
  const log = await compose('exec', '-T', next, 'git', '-C', `/app/data/repos/${space}`, 'log', '-p', '--format=%s');
  assert(log.includes('Saved before SIGTERM.'), 'the drain committed the last edit locally');
  await compose('start', leader);
  await waitFor(async () => (await stateOf(leader)) === 'standby', 120_000, `${leader} standby again`);
}

async function scenarioCutAndStall(space) {
  const leader = await activeAmong(['folio-a', 'folio-b']);
  const oldPod = (await readyz(leader)).body.podId;
  const page = await call(leader, 'POST', '/api/pages', { space, parentPath: '', title: `Stall ${crypto.randomBytes(2).toString('hex')}` });
  const rel = await psql(`SELECT path FROM pages_index WHERE id = '${page.id}'`);
  const file = `/app/data/repos/${space}/${rel}`;
  const stalled = call(leader, 'PUT', `/api/pages/${page.id}`, { markdown: '# Stall\n\nV1 from the fenced leader CLUSTER-TEST-STALL\n' }).then(() => 'saved', () => 'failed');
  // The record the old owner leaves before touching the disk, with the hash of the bytes it is about to write.
  const record = `FROM page_inflight_writes WHERE pod_id = '${oldPod}' AND rel_path = '${rel}' AND op = 'write'`;
  const staleSha = await waitFor(() => psql(`SELECT file_sha256 ${record}`), 10_000, 'the stalled write recorded');
  const network = `${(await compose('config', '--format', 'json').then((j) => JSON.parse(j).name)) ?? 'folio-cluster-test'}_backend`;
  const container = await containerOf(leader);
  await docker(['network', 'disconnect', network, container]);
  const t0 = Date.now();
  const next = await activeAmong([other(leader)]);
  step(`network cut on ${leader}: ${next} active after ${Date.now() - t0} ms`);
  await call(next, 'PUT', `/api/pages/${page.id}`, { markdown: '# Stall\n\nV2 from the new leader\n' });
  // The new owner names the file, the old pod and the hash of the stale bytes: V1 did reach the disk and was caught.
  const detection = new RegExp(`stale late write detected on ${space}/${rel.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')} from pod ${oldPod} \\(term \\d+ < \\d+, hash ${staleSha}\\): restored`);
  // Read from the volume, not through the application. V2 is there and nothing was detected yet: whatever is detected
  // below is a write that lands after the new owner's own save.
  const early = await compose('exec', '-T', next, 'cat', file);
  assert(early.includes('V2 from the new leader') && !early.includes('V1 from the fenced leader'), 'the new owner saved V2 before the stalled V1 landed');
  assert(!detection.test(await logsOf(next)), 'no late write reported while V1 is still stalled');
  assert((await stalled) === 'failed', 'the fenced leader does not report the stalled write as saved');
  // On Linux the cut ends that request at once, long before the stalled write lands (after 25 s, see docker-compose.yml).
  // The new owner looks for a late write when it next reads, scans or commits the file: read only once V1 is on the volume.
  await waitFor(async () => (await compose('exec', '-T', next, 'cat', file)).includes('V1 from the fenced leader') || detection.test(await logsOf(next)), 60_000, 'the stalled V1 on the volume');
  const back = await call(next, 'GET', `/api/pages/${page.id}`);
  assert(back.markdown.includes('V2 from the new leader') && !back.markdown.includes('V1 from the fenced leader'), 'V2 survives the late V1');
  await waitFor(async () => detection.test(await logsOf(next)), 15_000, 'the new owner reporting the stale late write');
  assert(Number(await psql(`SELECT count(*) ${record} AND repaired_at IS NOT NULL`)) === 1, 'the stale write is marked as repaired');
  assert((await compose('exec', '-T', next, 'cat', file)).includes('V2 from the new leader'), 'V2 is back on the volume');
  step(`late V1 detected by ${next} and repaired`);
  await call(next, 'POST', `/api/spaces/${space}/sync`);
  const history = await compose('exec', '-T', next, 'git', '-C', `/app/data/repos/${space}`, 'log', '-p');
  assert(history.includes('V2 from the new leader') && !history.includes('V1 from the fenced leader'), 'V2 is committed, the stale V1 never is');
  await docker(['network', 'connect', network, container]);
  const again = await waitFor(async () => {
    const r = await readyz(leader).catch(() => null);
    return r?.body?.state === 'standby' ? r : undefined;
  }, 120_000, `${leader} re-registered`);
  assert(again.body.podId !== oldPod, 'the fenced pod re-registers under a new pod id');
  step(`${leader} re-registered as ${again.body.podId} (was ${oldPod})`);
}

async function scenarioVersionGate() {
  await compose('--profile', 'canary', 'up', '-d', 'folio-canary');
  const t0 = Date.now();
  await activeAmong(['folio-canary'], 180_000);
  await waitFor(async () => (await stateOf('folio-a')) === 'outdated' && (await stateOf('folio-b')) === 'outdated', 60_000, 'old pods outdated');
  step(`version gate: canary active after ${Date.now() - t0} ms, old pods outdated`);
  await docker(['kill', '-s', 'KILL', await containerOf('folio-canary')]);
  const back = await activeAmong(['folio-a', 'folio-b']);
  step(`failed canary: ${back} recovered`);
  await compose('--profile', 'canary', 'rm', '-f', '-s', 'folio-canary');
}

async function main() {
  step('building and starting the stack');
  await compose('up', '-d', build, 'postgres', 'redis', 'folio-a', 'folio-b');
  const leader = await activeAmong(['folio-a', 'folio-b'], 300_000);
  await waitFor(async () => (await stateOf(other(leader))) === 'standby', 120_000, 'the standby');
  step(`${leader} active, ${other(leader)} standby`);
  const state = await call(leader, 'GET', '/api/auth/state');
  if (state?.needsSetup !== false) {
    await call(leader, 'POST', '/api/auth/setup', { email: `cluster-${crypto.randomBytes(3).toString('hex')}@example.com`, name: 'Cluster Test', password: crypto.randomBytes(12).toString('hex') });
  }
  const space = (await call(leader, 'POST', '/api/spaces', { name: `Cluster ${crypto.randomBytes(2).toString('hex')}` })).slug;
  for (let i = 1; i <= rounds; i++) {
    if (rounds > 1) step(`round ${i}/${rounds}`);
    await scenarioKill(space);
    await scenarioTerm(space);
    await scenarioCutAndStall(space);
  }
  await scenarioVersionGate();
  step('all scenarios passed');
}

try {
  await main();
} catch (err) {
  console.error(err instanceof Error ? err.message : err);
  console.error(await compose('logs', '--tail', '80').catch(() => ''));
  process.exitCode = 1;
} finally {
  if (!keep) await compose('--profile', 'canary', 'down', '-v', '--remove-orphans').catch(() => undefined);
}
