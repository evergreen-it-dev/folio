/**
 * A page is parsed on the event loop of the one server process: while that lasts, nobody is served. Each case sends one
 * request to the real server (a child process, on a copy of the app so that data/ is a throwaway one) and measures how
 * long GET /healthz waits meanwhile.
 */
import { spawn, type ChildProcess } from 'node:child_process';
import * as fs from 'node:fs/promises';
import * as net from 'node:net';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { SESSION_COOKIE_NAME } from './auth/session.js';
import * as authStore from './auth/store.js';
import { setUpTestSchema } from './db/testSchema.js';

const APP = path.resolve(import.meta.dirname, '..');
const ROW = '| Alex Doe | Support | +1 555 0100 | Berlin |\n';
const table = (rows: number) => `| Name | Team | Phone | City |\n| --- | --- | --- | --- |\n${ROW.repeat(rows)}`;

describe('one page does not hold up the server', () => {
  let teardownSchema: (() => Promise<void>) | undefined;
  let root: string;
  let child: ChildProcess;
  let base: string;
  let space: string;
  let owner: string;
  let viewer: string;

  /** One request; `waited` is the longest a health probe waited while it ran. No cookie: an anonymous visitor. */
  async function send(cookie: string | null, method: string, url: string, body?: unknown): Promise<{ status: number; text: string; waited: number }> {
    let running = true;
    let waited = 0;
    const probe = (async () => {
      while (running) {
        const start = performance.now();
        await (await fetch(`${base}/healthz`)).text();
        waited = Math.max(waited, performance.now() - start);
        await new Promise((r) => setTimeout(r, 10));
      }
    })();
    const headers = { ...(cookie && { cookie }), ...(body !== undefined && { 'content-type': 'application/json' }) };
    const res = await fetch(base + url, { method, headers, body: body === undefined ? undefined : JSON.stringify(body) });
    const text = await res.text();
    running = false;
    await probe;
    return { status: res.status, text, waited };
  }

  async function ok<T>(method: string, url: string, body?: unknown): Promise<T> {
    const { status, text } = await send(owner, method, url, body);
    if (status >= 300) throw new Error(`${method} ${url}: ${status} ${text.slice(0, 500)}`);
    return (text ? JSON.parse(text) : undefined) as T;
  }

  const newPage = async (title: string, markdown = '', parentPath = '') => {
    const { id } = await ok<{ id: string }>('POST', '/api/pages', { space, parentPath, title, kind: 'doc' });
    if (markdown) await ok('PUT', `/api/pages/${id}`, { markdown });
    return id;
  };

  beforeAll(async () => {
    teardownSchema = await setUpTestSchema();
    const run = `${process.pid}-${Date.now()}`;
    const person = async (name: string) => {
      const { id } = await authStore.createUser({ email: `${name}-${run}@example.com`, name, passwordHash: 'x', isAdmin: false });
      return { id, cookie: `${SESSION_COOKIE_NAME}=${(await authStore.createSession(id)).token}` };
    };
    owner = (await person('owner')).cookie;
    const reader = await person('viewer');
    viewer = reader.cookie;

    root = await fs.mkdtemp(path.join(os.tmpdir(), 'folio-markdown-cost-'));
    for (const d of ['server', 'db', 'shared']) await fs.cp(path.join(APP, d), path.join(root, d), { recursive: true });
    for (const f of ['package.json', 'tsconfig.json', 'tsconfig.node.json']) await fs.copyFile(path.join(APP, f), path.join(root, f));
    await fs.symlink(path.join(APP, 'node_modules'), path.join(root, 'node_modules'));

    const free = net.createServer();
    await new Promise<void>((r) => free.listen(0, '127.0.0.1', r));
    const { port } = free.address() as net.AddressInfo;
    await new Promise<void>((r) => free.close(() => r()));
    base = `http://127.0.0.1:${port}`;
    const { PATH, HOME, DATABASE_URL, DB_SCHEMA, REDIS_URL } = process.env;
    child = spawn(process.execPath, ['--max-old-space-size=1024', '--import', 'tsx', 'server/index.ts'], {
      cwd: root,
      env: { PATH, HOME, DATABASE_URL, DB_SCHEMA, REDIS_URL, TMPDIR: os.tmpdir(), GIT_CONFIG_GLOBAL: '/dev/null', GIT_CONFIG_NOSYSTEM: '1', PORT: String(port), FOLIO_SECRET: 'markdown-cost-test-secret-of-32-bytes' },
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    let log = '';
    for (const stream of [child.stdout!, child.stderr!]) stream.on('data', (d) => (log = (log + d).slice(-4_000)));
    const deadline = Date.now() + 90_000;
    while (!(await fetch(`${base}/readyz`).then((r) => r.ok, () => false))) {
      if (child.exitCode !== null || Date.now() > deadline) throw new Error(`the server did not start:\n${log}`);
      await new Promise((r) => setTimeout(r, 100));
    }

    space = (await ok<{ slug: string }>('POST', '/api/spaces', { name: `Cost ${run}` })).slug;
    await authStore.setMembership(space, reader.id, 'viewer');
    await ok('PUT', `/api/spaces/${space}/public-settings`, { subdomain: null, domain: null, allowDownload: true, allowAssistant: false });
    await ok('PATCH', `/api/spaces/${space}`, { visibility: 'public' });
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

  describe('an ordinary page with a long table, read', () => {
    let id: string;
    let parent: string;

    beforeAll(async () => {
      id = await newPage('Contacts', `# Contacts\n\n${table(4_300)}\n## End\n\nThat was all.\n`);
      parent = await newPage('Teams', '# Teams\n');
      for (let n = 0; n < 10; n++) await newPage(`Team ${n}`, `# Team ${n}\n\n${table(500)}`, 'teams');
      // The first export loads the converters.
      expect((await send(null, 'GET', `/api/public/spaces/${space}/pages/${await newPage('Small', '# Small\n')}/export.docx`)).status).toBe(200);
    }, 180_000);

    it('one section of it, by an anonymous visitor', async () => {
      const { status, text, waited } = await send(null, 'GET', `/api/public/spaces/${space}/pages/${id}/embed?fragment=end`);
      expect([status, status === 200 && JSON.parse(text).markdown]).toEqual([200, '## End\n\nThat was all.']);
      expect(waited).toBeLessThan(1_500);
    }, 60_000);

    it('as DOCX, by an anonymous visitor', async () => {
      const { status, waited } = await send(null, 'GET', `/api/public/spaces/${space}/pages/${id}/export.docx`);
      expect(status).toBe(200);
      expect(waited).toBeLessThan(4_000);
    }, 60_000);

    it('as DOCX with ten pages below, by an anonymous visitor', async () => {
      const { status, waited } = await send(null, 'GET', `/api/public/spaces/${space}/pages/${parent}/export.docx?children=1`);
      expect(status).toBe(200);
      expect(waited).toBeLessThan(3_000);
    }, 60_000);

    it('as a print document, by a viewer', async () => {
      const { status, text, waited } = await send(viewer, 'GET', `/api/pages/${id}/print`);
      expect([status, text.split('<tr>').length - 1]).toEqual([200, 4_301]);
      expect(waited).toBeLessThan(4_000);
    }, 60_000);
  });

  it.each([
    ['a table indented by one space', table(2_200).replace(/^/gm, ' ')],
    // In a <div> the line is a heading for the page title only, not for the parse of the page.
    ['a heading with much emphasis', `<div>\n# ${'*a_ '.repeat(6_000)}\n</div>\n`],
    ['a long run of dots inside a word', `# Dots\n\na${'.'.repeat(120_000)}b\n`],
    ['a URL with a long run of dots', `# Dots\n\nhttps://example.com/${'.'.repeat(30_000)}b\n`],
  ])('saving %s', async (_what, markdown) => {
    const id = await newPage('Saved');
    expect((await send(viewer, 'PUT', `/api/pages/${id}`, { markdown })).status).toBe(403);
    const { status, waited } = await send(owner, 'PUT', `/api/pages/${id}`, { markdown });
    expect(status).toBe(200);
    expect(waited).toBeLessThan(1_500);
  }, 60_000);
});
