/**
 * Checking one form answer must take time that grows about linearly with its size: it runs on the event loop, so while
 * it lasts nobody else is served. Real server process (server/index.ts with its own body limit and submission rate
 * limit), a guest with a share link, answers far below the 1 MiB body limit.
 *
 * The app is copied to a temp dir, as in server/cluster/failover.integration.test.ts, so data/ is a throwaway one.
 */
import { spawn, type ChildProcess } from 'node:child_process';
import * as fs from 'node:fs/promises';
import * as net from 'node:net';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { TableColumn } from '../../shared/contracts.js';
import { SESSION_COOKIE_NAME } from '../auth/session.js';
import * as authStore from '../auth/store.js';
import { setUpTestSchema } from '../db/testSchema.js';

const WORKTREE = path.resolve(import.meta.dirname, '../..');
const COLUMNS: TableColumn[] = [
  { id: 'topic', name: 'Topic', type: 'select', options: [{ value: 'Billing', color: 'blue' }, { value: 'Support', color: 'green' }] },
  { id: 'site', name: 'Site', type: 'link' },
];

/** `count` distinct three-character strings, none of them an option of the column. */
const distinctChoices = (count: number) => Array.from({ length: count }, (_, i) => i.toString(36).padStart(3, '0'));
/** Starts like `[caption](address)` and has `count` places where the caption could end, but no valid address after any of them. */
const brokenLink = (count: number, end: string) => `[${']('.repeat(count)}${end}`;

describe('the time to check a form answer grows about linearly with its size', () => {
  let teardownSchema: (() => Promise<void>) | undefined;
  let root: string;
  let child: ChildProcess;
  let log = '';
  let base: string;
  let cookie: string;
  let formId: string;

  async function api<T>(method: string, url: string, body?: unknown): Promise<T> {
    const res = await fetch(base + url, {
      method,
      headers: { cookie, ...(body === undefined ? {} : { 'content-type': 'application/json' }) },
      body: body === undefined ? undefined : JSON.stringify(body),
      signal: AbortSignal.timeout(30_000),
    });
    const text = await res.text();
    if (!res.ok) throw new Error(`${method} ${url}: ${res.status} ${text}`);
    return JSON.parse(text) as T;
  }

  /** A fresh link per test: the limiter allows five answers a minute for each link and address. */
  async function guest() {
    const { url } = await api<{ url: string }>('POST', `/api/pages/${formId}/shares`, { mode: 'view' });
    const shareToken = url.split('/share/')[1];
    return async (values: Record<string, unknown>): Promise<{ status: number; ms: number }> => {
      const body = JSON.stringify({ values, shareToken });
      expect(body.length).toBeLessThan(256 * 1024); // a quarter of the body limit
      const start = performance.now();
      const res = await fetch(`${base}/api/forms/${formId}/submit`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body,
        signal: AbortSignal.timeout(60_000),
      });
      await res.text();
      return { status: res.status, ms: performance.now() - start };
    };
  }

  /**
   * `control` is an answer of the same size that is cheap to check, so it is what a linear check costs on this machine.
   * The floor keeps noise out: a linear check takes a few milliseconds here, a quadratic one more than half a second.
   */
  function expectLinear(control: number, small: number, large: number): void {
    const growth = `${small.toFixed(0)} ms, then ${large.toFixed(0)} ms for four times the size (control of that size: ${control.toFixed(0)} ms)`;
    expect(large, growth).toBeLessThan(Math.max(200, control * 10));
  }

  beforeAll(async () => {
    teardownSchema = await setUpTestSchema();
    const user = await authStore.createUser({ email: `form-cost-${Date.now()}@example.com`, name: 'Owner', passwordHash: 'x', isAdmin: true });
    cookie = `${SESSION_COOKIE_NAME}=${(await authStore.createSession(user.id)).token}`;

    root = await fs.mkdtemp(path.join(os.tmpdir(), 'folio-form-cost-'));
    for (const d of ['server', 'db', 'shared']) await fs.cp(path.join(WORKTREE, d), path.join(root, d), { recursive: true });
    for (const f of ['package.json', 'tsconfig.json', 'tsconfig.node.json']) await fs.copyFile(path.join(WORKTREE, f), path.join(root, f));
    await fs.symlink(path.join(WORKTREE, 'node_modules'), path.join(root, 'node_modules'));

    const probe = net.createServer();
    await new Promise<void>((r) => probe.listen(0, '127.0.0.1', r));
    const { port } = probe.address() as net.AddressInfo;
    await new Promise<void>((r) => probe.close(() => r()));
    base = `http://127.0.0.1:${port}`;

    child = spawn(process.execPath, ['--max-old-space-size=1024', '--import', 'tsx', 'server/index.ts'], {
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
        FOLIO_SECRET: 'form-cost-test-secret-of-32-bytes-or-more',
      },
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    child.stdout!.on('data', (d) => (log += d));
    child.stderr!.on('data', (d) => (log += d));
    const deadline = Date.now() + 60_000;
    while (!(await fetch(`${base}/readyz`).then((r) => r.ok, () => false))) {
      if (child.exitCode !== null || Date.now() > deadline) throw new Error(`the server did not start:\n${log.slice(-4000)}`);
      await new Promise((r) => setTimeout(r, 100));
    }

    const space = await api<{ slug: string }>('POST', '/api/spaces', { name: `Form cost ${Date.now()}` });
    const table = await api<{ id: string }>('POST', '/api/pages', { space: space.slug, parentPath: '', title: 'Requests', kind: 'table', columns: COLUMNS });
    formId = (await api<{ id: string }>('POST', `/api/pages/${table.id}/create-form`)).id;
    const { markdown } = await api<{ markdown: string }>('GET', `/api/pages/${formId}`);
    await api('PUT', `/api/pages/${formId}`, { markdown: markdown.replace('public: false', 'public: true') });
  }, 120_000);

  afterAll(async () => {
    if (child && child.exitCode === null && child.signalCode === null) {
      const exited = new Promise((r) => child.once('exit', r));
      child.kill('SIGKILL');
      await exited;
    }
    await teardownSchema?.();
    if (root) await fs.rm(root, { recursive: true, force: true });
  }, 60_000);

  it('a choice field: a long list of values that are not options is refused in linear time', async () => {
    const submit = await guest();
    expect((await submit({ topic: 'Billing' })).status).toBe(201);
    // As many items and bytes, but one value. The first one only warms the route up.
    await submit({ topic: Array(40_000).fill('000') });
    const control = await submit({ topic: Array(40_000).fill('000') });
    const small = await submit({ topic: distinctChoices(10_000) });
    const large = await submit({ topic: distinctChoices(40_000) });
    expect([control.status, small.status, large.status]).toEqual([400, 400, 400]);
    expectLinear(control.ms, small.ms, large.ms);
  }, 120_000);

  it.each([
    ['is never closed', ''],
    ['has a space in the address', ' )'],
  ])('a link field: a long text that starts like a captioned link and %s is refused in linear time', async (_name, end) => {
    const submit = await guest();
    expect((await submit({ site: '[Docs](https://example.com/docs)' })).status).toBe(201);
    // As many bytes, but no place where the caption could end. The first one only warms the route up.
    await submit({ site: `[${'x'.repeat(80_000)}${end}` });
    const control = await submit({ site: `[${'x'.repeat(80_000)}${end}` });
    const small = await submit({ site: brokenLink(10_000, end) });
    const large = await submit({ site: brokenLink(40_000, end) });
    expect([control.status, small.status, large.status]).toEqual([400, 400, 400]);
    expectLinear(control.ms, small.ms, large.ms);
  }, 120_000);
});
