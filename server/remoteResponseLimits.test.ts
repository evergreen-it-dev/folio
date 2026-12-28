/**
 * What a remote server named by an ordinary member may do to the process that serves everybody: an answer the
 * client library cannot represent, an answer without an end, a page tree without an end, a page that is slow to
 * convert. The product runs as its own process (testServerProcess.ts); the remote servers are local stubs.
 */
import { execFile } from 'node:child_process';
import * as fs from 'node:fs/promises';
import * as http from 'node:http';
import * as https from 'node:https';
import type { AddressInfo } from 'node:net';
import * as os from 'node:os';
import * as path from 'node:path';
import { promisify } from 'node:util';
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import * as authStore from './auth/store.js';
import * as session from './auth/session.js';
import { deleteTestSpace, setUpTestSchema } from './db/testSchema.js';
import { longestStallDuring, PUBLIC_STUB_HOST, startServerProcess, type ServerProcess } from './testServerProcess.js';

const MB = 1024 * 1024;
type Answer = (req: http.IncomingMessage, res: http.ServerResponse) => unknown;

/** Writes `chunk` until `limit` bytes are out or the reader hangs up; resolves to the bytes the reader took. */
async function pour(res: http.ServerResponse, chunk: Buffer, limit: number): Promise<number> {
  let sent = 0;
  let closed = false;
  res.on('close', () => { closed = true; });
  res.on('error', () => { closed = true; });
  while (sent < limit && !closed) {
    sent += chunk.length;
    if (!res.write(chunk)) {
      await new Promise<void>((resolve) => {
        const go = () => {
          res.off('drain', go);
          res.off('close', go);
          resolve();
        };
        res.on('drain', go);
        res.on('close', go);
      });
    }
  }
  const taken = sent - (closed ? res.writableLength : 0);
  if (!closed) res.end();
  return taken;
}

describe('answers of a remote server chosen by a member (real PG, the server as a child process)', () => {
  let teardownSchema: () => Promise<void>;
  let tmp: string;
  let server: ServerProcess | undefined;
  let cookie: string;
  /** Sessions of five more members. */
  const others: string[] = [];
  /** Public https server of the member (an OpenAI-compatible endpoint), and a Confluence the operator allowed. */
  let ai: https.Server;
  let wiki: http.Server;
  let answerAi: Answer;
  let answerWiki: Answer;
  let aiBase: string;
  let wikiBase: string;
  let spaceName = 0;
  /** Why the last import ended in an error. */
  let importError = '';
  const spaces: string[] = [];

  const portOf = (listening: http.Server | https.Server) => (listening.address() as AddressInfo).port;
  const json = (res: http.ServerResponse, body: unknown) => res.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify(body));

  beforeAll(async () => {
    teardownSchema = await setUpTestSchema();
    tmp = await fs.mkdtemp(path.join(os.tmpdir(), 'folio-test-remote-'));
    const [key, cert] = [path.join(tmp, 'key.pem'), path.join(tmp, 'cert.pem')];
    await promisify(execFile)('openssl', ['req', '-x509', '-newkey', 'ec', '-pkeyopt', 'ec_paramgen_curve:prime256v1', '-nodes', '-days', '2', '-subj', `/CN=${PUBLIC_STUB_HOST}`, '-addext', `subjectAltName=DNS:${PUBLIC_STUB_HOST}`, '-keyout', key, '-out', cert]);
    ai = https.createServer({ key: await fs.readFile(key), cert: await fs.readFile(cert) }, (req, res) => void answerAi(req, res));
    wiki = http.createServer((req, res) => void answerWiki(req, res));
    await Promise.all([ai, wiki].map((s) => new Promise<void>((resolve) => s.listen(0, '127.0.0.1', resolve))));
    aiBase = `https://${PUBLIC_STUB_HOST}:${portOf(ai)}/v1`;
    wikiBase = `http://127.0.0.1:${portOf(wiki)}/wiki`;
    const member = await authStore.createUser({ email: 'member@acme.example', name: 'Member', passwordHash: 'x', isAdmin: false });
    cookie = `${session.SESSION_COOKIE_NAME}=${(await authStore.createSession(member.id)).token}`;
    for (let i = 0; i < 5; i += 1) {
      const other = await authStore.createUser({ email: `member-${i}@acme.example`, name: `Member ${i}`, passwordHash: 'x', isAdmin: false });
      others.push(`${session.SESSION_COOKIE_NAME}=${(await authStore.createSession(other.id)).token}`);
    }
  }, 60_000);

  afterEach(async () => {
    for (const slug of spaces.splice(0)) await deleteTestSpace(slug);
  });

  afterAll(async () => {
    await server?.stop();
    for (const s of [ai, wiki]) {
      s?.closeAllConnections();
      s?.close();
    }
    await fs.rm(tmp, { recursive: true, force: true });
    await teardownSchema();
  });

  /** The running server, started again when an earlier test ended it. */
  async function running(): Promise<ServerProcess> {
    if (!server || server.exit) {
      // Below the 512 MB node takes by itself in a container of 1 GB, the least Folio is run with.
      server = await startServerProcess({ heapMb: 370, env: { NODE_EXTRA_CA_CERTS: path.join(tmp, 'cert.pem'), FOLIO_CONFLUENCE_PRIVATE_HOSTS: '127.0.0.1' } });
    }
    return server;
  }

  async function call(method: string, url: string, body?: unknown, as = cookie): Promise<{ status: number; body: Record<string, unknown> }> {
    const { origin } = await running();
    const res = await fetch(`${origin}${url}`, { method, headers: { cookie: as, ...(body ? { 'content-type': 'application/json' } : {}) }, body: body ? JSON.stringify(body) : undefined }).catch(() => null);
    return res ? { status: res.status, body: (await res.json().catch(() => ({}))) as Record<string, unknown> } : { status: 0, body: {} };
  }
  /** How the process is after a request: an exit is only visible a moment after the connection drops. */
  async function processState(current: ServerProcess): Promise<string> {
    for (let attempt = 0; attempt < 100 && !current.exit; attempt += 1) {
      if (await fetch(`${current.origin}/healthz`).then((res) => res.ok, () => false)) return 'running';
      await new Promise((resolve) => setTimeout(resolve, 100));
    }
    return `ended with code ${current.exit?.code}: ${/uncaught exception: (.*)/.exec(current.output())?.[1] ?? ''}`;
  }
  const loadModels = () => call('POST', '/api/assistant/settings/providers/openai/models', { baseUrl: aiBase });

  /** Asks for an import of page 1 of the stub wiki into a new space. */
  async function startImport(as = cookie, includeChildren = true): Promise<{ status: number; body: Record<string, unknown> }> {
    spaceName += 1;
    const started = await call('POST', '/api/import/confluence', {
      pageUrl: `${wikiBase}/spaces/ENG/pages/1/Page`,
      auth: { kind: 'pat', token: 'x' },
      targetSpaceMode: 'new',
      targetSpace: `Remote ${Date.now()} ${spaceName}`,
      includeChildren,
    }, as);
    if (typeof started.body.targetSpace === 'string') spaces.push(started.body.targetSpace);
    return started;
  }
  const jobOf = async (started: { body: Record<string, unknown> }, as = cookie) => (await call('GET', `/api/import/jobs/${String(started.body.id)}`, undefined, as)).body;

  /** Imports page 1 of the stub wiki into a new space of the member and waits for the job to settle. */
  async function importPage(includeChildren = true): Promise<string> {
    const started = await startImport(cookie, includeChildren);
    for (;;) {
      if (server?.exit) return 'server ended';
      const body = await jobOf(started);
      importError = String(body.error ?? '');
      if (body.status === 'done' || body.status === 'error') return body.status;
      await new Promise((resolve) => setTimeout(resolve, 50));
    }
  }

  /** A wiki of one page; `overrides` answers the paths it knows. */
  const onePageWiki = (html: string, overrides: (url: URL, res: http.ServerResponse) => boolean = () => false): Answer => (req, res) => {
    const url = new URL(req.url ?? '/', 'http://stub');
    if (overrides(url, res)) return;
    if (/\/child\//.test(url.pathname)) return void json(res, { results: [], size: 0 });
    json(res, { id: '1', title: 'Page', body: { export_view: { value: html }, storage: { value: '' } } });
  };

  it('control: an error of the remote server is reported and the process goes on', async () => {
    answerAi = (_req, res) => res.writeHead(500).end('{}');
    const { child } = await running();
    expect((await loadModels()).status).toBe(502);
    answerWiki = onePageWiki('<p>text</p>');
    expect(await importPage()).toBe('done');
    expect((await running()).child).toBe(child);
  }, 90_000);

  it.each([
    ['a status outside 200-599', 'HTTP/1.1 999 Odd\r\ncontent-length: 0\r\n\r\n'],
    ['a control character in the reason phrase', 'HTTP/1.1 200 O\u0001K\r\ncontent-length: 2\r\n\r\n{}'],
  ])('a model server that answers with %s does not end the process', async (_name, raw) => {
    answerAi = (_req, res) => res.socket!.end(raw);
    const current = await running();
    const answer = await loadModels();
    expect({ process: await processState(current), status: answer.status }).toEqual({ process: 'running', status: 502 });
  }, 90_000);

  it('a Confluence server that answers with a status outside 200-599 does not end the process', async () => {
    answerWiki = (_req, res) => res.socket!.end('HTTP/1.1 999 Odd\r\ncontent-length: 0\r\n\r\n');
    const current = await running();
    const outcome = await importPage();
    expect({ process: await processState(current), outcome }).toEqual({ process: 'running', outcome: 'error' });
  }, 90_000);

  it('an endless model list is not read to the end', async () => {
    let taken = 0;
    answerAi = async (_req, res) => {
      res.writeHead(200, { 'content-type': 'application/json' });
      res.write('{"data":[{"id":"');
      taken = await pour(res, Buffer.alloc(64 * 1024, 'a'), 48 * MB);
    };
    await loadModels();
    expect(Math.round(taken / MB)).toBeLessThan(48);
  }, 90_000);

  it('a model answer that never ends its line is not read to the end', async () => {
    answerAi = (_req, res) => json(res, { choices: [{ message: { content: 'p' } }] });
    expect((await call('PUT', '/api/assistant/settings/providers/openai/key', { baseUrl: aiBase, models: ['m1'] })).status).toBe(200);
    let taken = 0;
    const answered = new Promise<void>((resolve) => {
      answerAi = async (_req, res) => {
        res.writeHead(200, { 'content-type': 'text/event-stream' });
        res.write('data: ');
        taken = await pour(res, Buffer.alloc(16 * 1024, 'a'), 24 * MB);
        resolve();
      };
    });
    expect((await call('POST', '/api/assistant/runs', { message: 'hello', startNew: true })).status).toBe(202);
    await answered;
    expect(Math.round(taken / MB)).toBeLessThan(24);
  }, 120_000);

  it('an attachment above the 64 MB limit is not read to the end when its size is not announced', async () => {
    let taken = 0;
    answerWiki = onePageWiki('<p>text</p>', (url, res) => {
      if (url.pathname.endsWith('/child/attachment')) {
        json(res, { results: [{ title: 'big.bin', metadata: { mediaType: 'application/octet-stream' }, _links: { download: '/download/big.bin' } }] });
        return true;
      }
      if (!url.pathname.endsWith('/download/big.bin')) return false;
      res.writeHead(200);
      void pour(res, Buffer.alloc(64 * 1024), 96 * MB).then((bytes) => { taken = bytes; });
      return true;
    });
    expect(await importPage()).toBe('done'); // without that one
    expect(Math.round(taken / MB)).toBeLessThan(80);
  }, 120_000);

  it.each([
    ['a page that is its own child', { results: [{ id: '1', title: 'Page' }], size: 1 }, 'done'],
    ['a list of children that always announces a next part', { results: Array.from({ length: 100 }, (_, i) => ({ id: String(i + 2), title: `Child ${i}` })), size: 100 }, 'done'],
    ['a list of children without an end', (start: number) => ({ results: Array.from({ length: 100 }, (_, i) => ({ id: String(start + i + 2), title: 'Child' })), size: 100 }), 'error'],
    ['thousands of pages, each with as many below it', (_start: number, parent: number) => (parent > 6_001 ? { results: [], size: 0 } : { results: Array.from({ length: 6_000 }, (_, i) => ({ id: String((parent - 1) * 6_000 + i + 2), title: 'Child' })), size: 1 }), 'error'],
    ['a page below a page without an end', (_start: number, parent: number) => ({ results: [{ id: String(parent + 1), title: 'Child' }], size: 1 }), 'error'],
  ])('the walk through a Confluence tree ends for %s', async (_name, children, outcome) => {
    const STUB_GIVES_UP = 150;
    let listings = 0;
    answerWiki = onePageWiki('<p>text</p>', (url, res) => {
      if (listings >= STUB_GIVES_UP) {
        res.writeHead(404).end(); // ends the job
        return true;
      }
      const parent = Number(/\/content\/(\d+)\/child\/page$/.exec(url.pathname)?.[1]);
      if (!parent || (parent !== 1 && typeof children !== 'function')) return false;
      listings += 1;
      json(res, typeof children === 'function' ? children(Number(url.searchParams.get('start')), parent) : children);
      return true;
    });
    const status = await importPage();
    expect(listings).toBeLessThan(STUB_GIVES_UP);
    expect(status).toBe(outcome);
  }, 120_000);

  it.each([
    ['an answer of many small values above the limit', 60, 'error', 'larger than 8 MB'],
    ['one just below it', 7.5, 'done', ''],
  ])('%s does not end the process', async (_name, mb, outcome, reason) => {
    const dense = `{"size":1,"results":[${'{},'.repeat(Math.floor((mb * MB) / 3))}{}]}`;
    answerWiki = onePageWiki('<p>text</p>', (url, res) => {
      if (!url.pathname.endsWith('/content/1/child/page')) return false;
      res.writeHead(200, { 'content-type': 'application/json' }).end(dense);
      return true;
    });
    const current = await running();
    const status = await importPage();
    expect({ process: await processState(current), status }).toEqual({ process: 'running', status: outcome });
    expect(importError).toContain(reason);
  }, 120_000);

  /** A wiki of page 1 and `count` children with `html` each, and `storage` as their authored source. */
  const wikiOfPages = (count: number, html: string, storage = ''): Answer => (req, res) => {
    const [, id, child] = /\/content\/(\d+)(?:\/child\/(\w+))?$/.exec(new URL(req.url ?? '/', 'http://stub').pathname) ?? [];
    if (id === '1' && child === 'page') return void json(res, { results: Array.from({ length: Math.min(count, 99) }, (_, i) => ({ id: String(i + 2) })), size: 99 });
    if (child) return void json(res, { results: [], size: 0 });
    json(res, { id, title: `Page ${id}`, body: { export_view: { value: id === '1' ? '<p>text</p>' : html }, storage: { value: id === '1' ? '' : storage } } });
  };
  // One character outside Latin-1 doubles what a text takes in memory.
  const wide = (chars: number) => `<p>ж ${'word '.repeat(chars / 5)}</p>`;

  it.each([
    ['pages of 7 MB', 16, () => wide(7 * MB), 'error'],
    ['small pages whose Markdown is many times longer', 90, () => '<blockquote>x'.repeat(650), 'error'],
    ['pages of the largest size, as many as the limit allows', 38, () => wide(0.99 * MB), 'done'],
  ])('an import of %s does not end the process', async (_name, count, html, outcome) => {
    answerWiki = wikiOfPages(count, html());
    const current = await running();
    const status = await importPage();
    expect({ process: await processState(current), status }).toEqual({ process: 'running', status: outcome });
    if (outcome === 'error') expect(importError).toContain('too large for one import');
  }, 240_000);

  // Each import may fill the memory one import is allowed, and has a worker thread.
  it.each([
    ['six small imports', 6, () => wikiOfPages(20, `<p>${'word '.repeat(1_000)}</p>`)],
    ['two imports as large as the limit allows', 2, () => wikiOfPages(38, '<p>text</p>', wide(0.99 * MB))],
  ])('%s of different people run one after the other', async (_name, count, wiki) => {
    answerWiki = wiki();
    const current = await running();
    const people = [cookie, ...others].slice(0, count);
    const started = await Promise.all(people.map((as) => startImport(as)));
    expect(started.map((s) => s.status)).toEqual(people.map(() => 201));
    let most = 0;
    let states: unknown[];
    do {
      states = await Promise.all(started.map(async (job, i) => (current.exit ? 'server ended' : (await jobOf(job, people[i])).status)));
      most = Math.max(most, states.filter((s) => s === 'running').length);
      await new Promise((resolve) => setTimeout(resolve, 25));
    } while (states.some((s) => s === 'queued' || s === 'running'));
    expect({ process: await processState(current), states, most }).toEqual({ process: 'running', states: people.map(() => 'done'), most: 1 });
  }, 240_000);

  it('several requests of one person at the same moment start one import and create one space', async () => {
    answerWiki = onePageWiki('<p>text</p>');
    const slugs = async () => ((await call('GET', '/api/spaces', undefined, others[1])).body.spaces as Array<{ slug: string }>).map((s) => s.slug);
    const before = await slugs();
    const started = await Promise.all(Array.from({ length: 4 }, () => startImport(others[1])));
    expect(started.map((s) => s.status).sort()).toEqual([201, 409, 409, 409]);
    const job = started.find((s) => s.status === 201)!;
    expect(await slugs()).toEqual(expect.arrayContaining([...before, job.body.targetSpace]));
    expect(await slugs()).toHaveLength(before.length + 1);
    await vi.waitFor(async () => expect((await jobOf(job, others[1])).status).toBe('done'), { timeout: 30_000, interval: 50 });

    // A request that is refused before its import starts leaves the person free to try again.
    expect((await call('POST', '/api/import/confluence', { pageUrl: `${wikiBase}/spaces/ENG/pages/1/Page`, auth: { kind: 'pat', token: 'x' }, targetSpaceMode: 'new', targetSpace: '\u0000' }, others[1])).status).toBeGreaterThanOrEqual(400);
    const again = await startImport(others[1]);
    expect(again.status).toBe(201);
    await vi.waitFor(async () => expect((await jobOf(again, others[1])).status).toBe('done'), { timeout: 30_000, interval: 50 });
  }, 90_000);

  it('a second import of the same person is refused while the first runs, and an import that fails lets the next one start', async () => {
    let release = () => {};
    const held = new Promise<void>((resolve) => { release = resolve; });
    let refuse = true;
    const wiki = onePageWiki('<p>text</p>');
    answerWiki = async (req, res) => {
      if (!refuse) return wiki(req, res);
      await held;
      res.writeHead(404).end();
    };
    const first = await startImport();
    const other = await startImport(others[0]);
    const owned = async () => JSON.stringify((await call('GET', '/api/spaces')).body);
    const before = await owned();
    expect(before).toContain(String(first.body.targetSpace));
    const second = await startImport();
    expect({ status: second.status, error: second.body.error }).toEqual({ status: 409, error: expect.stringContaining('still running') });
    expect(await owned()).toBe(before);
    expect((await jobOf(other, others[0])).status).toBe('queued');
    // A waiting import counts as well.
    expect((await startImport(others[0])).status).toBe(409);

    release();
    await vi.waitFor(async () => expect((await jobOf(first)).status).toBe('error'), { timeout: 20_000, interval: 50 });
    refuse = false;
    await vi.waitFor(async () => expect((await jobOf(other, others[0])).status).toBe('done'), { timeout: 30_000, interval: 50 });
    expect(await importPage()).toBe('done');
  }, 90_000);

  it.each(['title of a page', 'id of a page', 'name of an attachment'])('a %s of many megabytes does not end the process', async (what) => {
    const long = 'a'.repeat(7 * MB);
    answerWiki = onePageWiki('', (url, res) => {
      if (url.pathname.endsWith('/download/x')) res.end('x');
      else if (what === 'name of an attachment' && url.pathname.endsWith('/child/attachment')) json(res, { results: [{ title: long, _links: { download: '/download/x' } }] });
      else if (/\/child\//.test(url.pathname)) return false;
      else json(res, { id: what === 'id of a page' ? long : '1', title: what === 'title of a page' ? long : 'Page', body: { export_view: { value: '<p>text</p>' } } });
      return true;
    });
    const current = await running();
    const status = await importPage();
    expect({ process: await processState(current), status }).toEqual({ process: 'running', status: 'done' });
  }, 120_000);

  it('an import above the limit ends at once, also when the answer that got it there is optional', async () => {
    // 5 children with 7.5 MB each are below the limit, the attachments of the last one are above it.
    let next = 0;
    const pad = 'a'.repeat(7.5 * MB);
    answerWiki = onePageWiki('<p>text</p>', (url, res) => {
      const [, id, child] = /\/content\/(\d+)(?:\/child\/(\w+))?$/.exec(url.pathname) ?? [];
      if (id === '1' && child === 'page') json(res, { results: Array.from({ length: 6 }, (_, i) => ({ id: String(i + 2) })), size: 6 });
      else if (id === '7' && !child) json(res, { id, title: 'Next', next: (next += 1) });
      else if (Number(id) > 1 && !child) json(res, { id, title: `Child ${id}`, pad });
      else if (id === '6' && child === 'attachment') json(res, { results: [], pad });
      else return false;
      return true;
    });
    expect(await importPage()).toBe('error');
    expect(importError).toContain('too large for one import');
    expect(next).toBe(0);
  }, 120_000);

  it('one import does not take more text into memory than its limit', async () => {
    const PARTS = 10;
    const pad = 'a'.repeat(7.5 * MB);
    let parts = 0;
    answerWiki = onePageWiki('<p>text</p>', (url, res) => {
      if (!url.pathname.endsWith('/content/1/child/page')) return false;
      parts += 1;
      if (parts > PARTS) res.writeHead(404).end();
      else json(res, { results: [{ id: `c${parts}` }], size: 100, pad });
      return true;
    });
    expect(await importPage()).toBe('error');
    expect(importError).toContain('too large for one import');
    expect(parts).toBeLessThan(PARTS);
  }, 120_000);

  it('no more attachments of a page are downloaded than were asked for', async () => {
    let downloads = 0;
    answerWiki = onePageWiki('<p>text</p>', (url, res) => {
      if (url.pathname.endsWith('/child/attachment')) {
        json(res, { results: Array.from({ length: 230 }, (_, i) => ({ title: `${i}.bin`, _links: { download: `/download/${i}.bin` } })) });
        return true;
      }
      if (!url.pathname.includes('/download/')) return false;
      downloads += 1;
      res.writeHead(404).end();
      return true;
    });
    expect(await importPage()).toBe('done');
    expect(downloads).toBe(200);
  }, 120_000);

  it.each([
    ['tags that are never closed', '<p', 160],
    ['style elements that are never closed', '<style>', 512],
    ['deeply nested blocks', '<div>', 64],
  ])('converting one imported page does not stop the server for everybody: %s', async (_name, unit, kb) => {
    answerWiki = onePageWiki(unit.repeat(Math.floor((kb * 1024) / unit.length)));
    const stall = await longestStallDuring(await running(), () => importPage(false));
    expect(stall).toBeLessThan(3_000);
  }, 120_000);
});
