/**
 * What an export or a preview of one small page may cost everybody else: they are made on the event loop of the one
 * server process. Real server process with a heap of 512 MB; who plants and who asks is part of each test.
 */
import * as fs from 'node:fs/promises';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { SESSION_COOKIE_NAME } from '../auth/session.js';
import * as authStore from '../auth/store.js';
import { encodeScenePayload } from '../confluenceWhiteboard.js';
import { setUpTestSchema } from '../db/testSchema.js';
import { serverProcess, type Answer } from '../serverProcessKit.js';
import { findChromium } from './pdf.js';

describe('an export of a small page keeps the server alive', () => {
  let teardownSchema: (() => Promise<void>) | undefined;
  let server: Awaited<ReturnType<typeof serverProcess>> | undefined;
  let space: string;
  let tmp: string;
  let author: Record<string, string>;
  let reader: Record<string, string>;

  const ok = async (method: string, url: string, body?: unknown, who = author) => {
    const res = await server!.request(method, url, who, body);
    if (res.status >= 300) throw new Error(`${method} ${url}: ${res.status} ${res.text.slice(0, 300)}`);
    return JSON.parse(res.text || 'null');
  };
  const page = async (title: string, kind = 'doc'): Promise<string> => (await ok('POST', '/api/pages', { space, parentPath: '', title, kind })).id;
  const editLink = async (id: string): Promise<string> => (await ok('POST', `/api/pages/${id}/shares`, { mode: 'edit' })).url.split('/share/')[1];

  beforeAll(async () => {
    teardownSchema = await setUpTestSchema();
    const stamp = Date.now();
    const signIn = async (name: string) => {
      const { id } = await authStore.createUser({ email: `export-cost-${name}-${stamp}@example.com`, name, passwordHash: 'x', isAdmin: false });
      return { id, headers: { cookie: `${SESSION_COOKIE_NAME}=${(await authStore.createSession(id)).token}` } };
    };
    author = (await signIn('author')).headers;
    const viewer = await signIn('viewer');
    reader = viewer.headers;
    tmp = await fs.mkdtemp(path.join(os.tmpdir(), 'folio-export-cost-'));
    // The browser of a PDF export outlives a server that was killed or ran out of memory: note its pid, to stop it.
    const chromium = await findChromium();
    const start = path.join(tmp, 'chromium');
    if (chromium) await fs.writeFile(start, `#!/bin/sh\necho $$ >> '${tmp}/pids'\nexec '${chromium}' "$@"\n`, { mode: 0o755 });
    server = await serverProcess({ heapMb: 512, env: { CHROMIUM_PATH: start, PUBLIC_EXPORT_PER_MINUTE: '100' } });
    await server.ensure();
    space = (await ok('POST', '/api/spaces', { name: `Export cost ${stamp}` })).slug;
    await authStore.setMembership(space, viewer.id, 'viewer');
  }, 120_000);

  beforeEach(() => server!.ensure(), 90_000);

  afterAll(async () => {
    await server?.close();
    for (const pid of (await fs.readFile(path.join(tmp, 'pids'), 'utf8').catch(() => '')).split('\n').filter(Boolean)) {
      try {
        process.kill(Number(pid));
      } catch {
        // It has ended.
      }
    }
    await fs.rm(tmp, { recursive: true, force: true });
    await teardownSchema?.();
  }, 60_000);

  describe.each(['export.docx', 'print'])('%s is made outside of the server process: it outlives a text that is too much', (format) => {
    const exported = async (title: string, markdown: string) => {
      const id = await page(title);
      await ok('PUT', `/api/pages/${id}`, { markdown });
      return server!.request('GET', `/api/pages/${id}/${format}`, reader, undefined, 150_000);
    };
    const square = (n: number, cell: string) => `${`|${cell}`.repeat(n)}|\n${'|-'.repeat(n)}|\n${`${`|${cell}`.repeat(n)}|\n`.repeat(n)}`;

    it.each([
      ['cells with a letter', square(400, 'b')],
      ['rows without a sign of a table', `|a|\n|-|\n${'x\n'.repeat(200_000)}`],
      ['nested lists', `${'- '.repeat(12)}a\n\n`.repeat(25_600)],
      ['nested quotes', `${'> '.repeat(30)}a\n\n`.repeat(14_000)],
    ])('%s', async (name, markdown) => {
      expect((await exported(name, markdown)).status).toBe(413);
      expect((await exported('After it', '# Hello\n')).status).toBe(200);
    }, 200_000);

    it('takes large documents of the ordinary kind, and a formula right under a table', async () => {
      const log = Array.from({ length: 12_000 }, (_, i) => `2026-12-28T10:00:00Z [info] request ${i} done: status=200`).join('\n');
      for (const [name, markdown] of [
        ['Log', `\`\`\`\n${log}\n\`\`\`\n`],
        ['Long', '# Part\n\nSome words of an ordinary page, with a [link](https://example.com).\n\n'.repeat(5_000)],
        ['Table', `|${' a |'.repeat(10)}\n|${' - |'.repeat(10)}\n${`|${' word |'.repeat(10)}\n`.repeat(3_000)}`],
        ['Formula', '| a | b |\n|---|---|\n| 1 | 2 |\n$$\nE\n$$\n'],
      ] as const) expect.soft((await exported(name, markdown)).status, name).toBe(200);
    }, 200_000);
  });

  it('a DOCX with a drawing and two PDFs made at once do not wait for each other for good', async () => {
    const board = await page('Drawing', 'board');
    const { relPath } = (await ok('GET', `/api/pages/${board}`)).meta ?? {};
    const drawing = `![drawing](/files/${space}/${relPath ?? 'drawing.excalidraw.svg'})`;
    const long = await page('Long list');
    await ok('PUT', `/api/pages/${long}`, { markdown: `${'- [ ] another item of a long list\n'.repeat(6_000)}\n${drawing}\n` });
    const plain = await page('Plain');
    await ok('PUT', `/api/pages/${plain}`, { markdown: 'Some words of an ordinary page.\n\n'.repeat(3_000) });
    const get = (id: string, format: string) => server!.request('GET', `/api/pages/${id}/${format}`, reader, undefined, 100_000);
    const docx = get(long, 'export.docx');
    await new Promise((resolve) => setTimeout(resolve, 100));
    const answers = await Promise.all([docx, get(plain, 'export.pdf'), get(plain, 'export.pdf')]);
    expect(answers[0].status).toBe(200);
    for (const { status } of answers.slice(1)) expect([200, 503]).toContain(status); // 503: no Chromium on this machine
  }, 150_000);

  it('a text full of picture tags without an end does not hold up the server', async () => {
    const id = await page('Open tags');
    await ok('PUT', `/api/pages/${id}`, { markdown: `<!-- ${'<img '.repeat(100_000)} -->\n` });
    const printing = server!.request('GET', `/api/pages/${id}/print`, reader, undefined, 60_000);
    let slowest = 0;
    let done = false;
    void printing.finally(() => (done = true)).catch(() => undefined);
    while (!done) slowest = Math.max(slowest, (await server!.request('GET', '/healthz', reader)).ms);
    expect((await printing).status).toBeLessThan(500);
    expect(slowest, 'ms without an answer to anybody').toBeLessThan(1_500);
  }, 90_000);

  describe('a page of 12 KB with a wide table of short rows', () => {
    const n = 1_500;
    const wide = `${'|a'.repeat(n)}|\n${'|-'.repeat(n)}|\n${'|b|\n'.repeat(n)}`;

    it.each(['export.docx', 'print'])('%s, by a viewer', async (format) => {
      const id = await page('Wide');
      await ok('PUT', `/api/pages/${id}`, { markdown: wide });
      expect((await server!.request('GET', `/api/pages/${id}/${format}`, reader)).status).toBe(200);
    }, 120_000);

    it('export.docx, by an anonymous visitor of a published space that allows downloads', async () => {
      const id = await page('Public');
      await ok('PUT', `/api/pages/${id}`, { markdown: wide });
      const url = `/api/public/spaces/${space}/pages/${id}/export.docx`;
      expect((await server!.request('GET', url, {})).status).toBe(404);
      await ok('PUT', `/api/spaces/${space}/public-settings`, { subdomain: null, domain: null, allowDownload: true, allowAssistant: false });
      await ok('PATCH', `/api/spaces/${space}`, { visibility: 'public' });
      expect((await server!.request('GET', url, {})).status).toBe(200);
    }, 120_000);
  });

  describe('a page with 40 photos of 5 MB, in a space that keeps pictures in its repository', () => {
    let id: string;
    beforeAll(async () => {
      await server!.ensure();
      id = await page('Photos');
      await ok('PUT', `/api/spaces/${space}/asset-mode`, { assetMode: 'repo' });
      const png = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==', 'base64');
      const urls: string[] = [];
      for (let i = 0; i < 40; i++) {
        const form = new FormData();
        form.append('pageId', id);
        form.append('file', new Blob([png, Buffer.alloc(5 * 1024 * 1024, i)], { type: 'image/png' }), `photo${i}.png`);
        const res = await fetch(`${server!.baseUrl()}/api/spaces/${space}/assets`, { method: 'POST', headers: author, body: form });
        urls.push(((await res.json()) as { url: string }).url);
      }
      await ok('PUT', `/api/pages/${id}`, { markdown: urls.map((url, i) => `![Photo ${i}](${url})\n`).join('\n') });
    }, 120_000);

    it('print, by a viewer', async () => {
      const res = await server!.request('GET', `/api/pages/${id}/print`, reader);
      expect(res.status).toBe(200);
      expect(res.text).toContain('src="data:image/png;base64,');
      expect(res.text.length).toBeLessThan(70 * 1024 * 1024);
    }, 120_000);

    it('export.pdf, by an anonymous visitor of a published space that allows downloads', async (ctx) => {
      if (!(await findChromium())) ctx.skip();
      await ok('PUT', `/api/spaces/${space}/public-settings`, { subdomain: null, domain: null, allowDownload: true, allowAssistant: false });
      await ok('PATCH', `/api/spaces/${space}`, { visibility: 'public' });
      const res = await server!.request('GET', `/api/public/spaces/${space}/pages/${id}/export.pdf`, {}, undefined, 60_000);
      expect(res.status).toBe(200);
      expect(res.text.startsWith('%PDF-')).toBe(true);
    }, 120_000);

    it('six export.pdf at once: those that wait do not hold their document', async (ctx) => {
      if (!(await findChromium())) ctx.skip();
      const all = await Promise.all(Array.from({ length: 6 }, () => server!.request('GET', `/api/pages/${id}/export.pdf`, reader, undefined, 100_000)));
      expect(all.map((res) => res.status)).toEqual([200, 200, 200, 200, 200, 200]);
    }, 120_000);
  });

  describe('a whiteboard saved by a guest with an edit link', () => {
    let token: string;
    let id: string;
    beforeAll(async () => {
      await server!.ensure();
      id = await page('Drawing', 'board');
      token = await editLink(id);
    }, 90_000);
    const save = async (elements: unknown[], inner = '', end = '</svg>') => {
      const payload = encodeScenePayload({ type: 'excalidraw', version: 2, elements } as never);
      const svg = `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 10 10"><metadata><!-- payload-start -->${payload}<!-- payload-end --></metadata>${inner}${end}`;
      expect((await server!.request('PUT', `/api/share/${token}/board`, {}, { svg })).status).toBe(200);
    };

    it('Markdown export: many shapes with one id do not each repeat its label', async () => {
      await save([{ id: 't', type: 'text', text: 'x'.repeat(100_000), containerId: 'a' }, ...Array.from({ length: 8_000 }, () => ({ id: 'a', type: 'rectangle' }))]);
      const res = await server!.request('GET', `/share/${token}.md`, {});
      expect(res.status).toBe(200);
      expect(res.text.length).toBeLessThan(300_000);
    }, 120_000);

    it.each([
      ['<base ', '</svg>', 380_000],
      ['<metadata>', '</svg>', 900_000],
      ['<image ', '</svg>', 380_000],
      ['<svg>', '', 380_000],
    ])('preview picture: %s many times, not closed', async (unit, end, length) => {
      const picture = async (inner: string): Promise<Answer> => {
        await save([{ id: 'a', type: 'rectangle' }], inner, end);
        return server!.request('GET', `/api/link-preview/image.png?page=${id}&share=${token}`, {});
      };
      const plain = await picture(`<!--${'x'.repeat(length)}-->`);
      const hostile = await picture(unit.repeat(Math.floor(length / unit.length)));
      expect(hostile.ms, `a drawing of the same size: ${plain.ms.toFixed(0)} ms`).toBeLessThan(Math.max(1_500, plain.ms * 5));
    }, 120_000);
  });
});
