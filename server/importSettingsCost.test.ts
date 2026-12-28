/**
 * One import or one setting of a space must not hold up the server: the work runs on its only event loop. Every
 * signed-in person can create a space, and is its editor and administrator. Real server process, because the inputs
 * kept it busy for seconds, or for ever.
 */
import { crc32 } from 'node:zlib';
import JSZip from 'jszip';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import type { TableColumn } from '../shared/contracts.js';
import { SESSION_COOKIE_NAME } from './auth/session.js';
import * as authStore from './auth/store.js';
import { setUpTestSchema } from './db/testSchema.js';
import { serverProcess } from './serverProcessKit.js';

/** Ordinary requests of these sizes hold the event loop for some tens of milliseconds, more on a busy machine. */
const MAX_STALL_MS = 1000;

describe('imports and space settings', () => {
  let teardownSchema: (() => Promise<void>) | undefined;
  let server: Awaited<ReturnType<typeof serverProcess>> | undefined;
  let owner: Record<string, string>;
  let viewer: Record<string, string>;
  let space: string;

  interface Reply { status: number; text: string; stalledMs: number }

  /** One request, and the longest time GET /healthz waited meanwhile: how long nobody was served. */
  async function send(method: string, url: string, body?: unknown, headers = owner): Promise<Reply> {
    const base = server!.baseUrl();
    const form = body instanceof FormData;
    let running = true;
    let stalledMs = 0;
    const watch = (async () => {
      while (running) {
        const asked = performance.now();
        await fetch(`${base}/healthz`, { signal: AbortSignal.timeout(20_000) }).catch(() => {});
        stalledMs = Math.max(stalledMs, performance.now() - asked);
        await new Promise((r) => setTimeout(r, 5));
      }
    })();
    try {
      const res = await fetch(base + url, {
        method,
        headers: { ...headers, ...(body === undefined || form ? {} : { 'content-type': 'application/json' }) },
        body: body === undefined ? undefined : form ? body : JSON.stringify(body),
        signal: AbortSignal.timeout(15_000),
      });
      const text = await res.text();
      running = false;
      await watch;
      return { status: res.status, text, stalledMs };
    } catch (err) {
      running = false;
      await server!.request('GET', '/healthz', {}, undefined, 1_000).catch(() => {}); // a process that is still busy is replaced
      throw err;
    }
  }
  function expectServed(reply: Reply, status: number): void {
    expect(reply.status, reply.text.slice(0, 300)).toBe(status);
    expect(reply.stalledMs, `nobody was served for ${reply.stalledMs.toFixed(0)} ms`).toBeLessThan(MAX_STALL_MS);
  }
  async function table(columns: TableColumn[]): Promise<string> {
    const { id } = JSON.parse((await send('POST', '/api/pages', { space, parentPath: '', title: `T ${Date.now()}`, kind: 'table', columns })).text);
    return `/api/tables/${id}`;
  }
  const text = (id: string, name = id): TableColumn => ({ id, name, type: 'text' });

  beforeAll(async () => {
    teardownSchema = await setUpTestSchema();
    const stamp = Date.now();
    const user = (name: string) => authStore.createUser({ email: `import-cost-${name}-${stamp}@example.com`, name, passwordHash: 'x', isAdmin: false });
    const cookie = async (id: string) => ({ cookie: `${SESSION_COOKIE_NAME}=${(await authStore.createSession(id)).token}` });
    const [o, v] = [await user('owner'), await user('viewer')];
    [owner, viewer] = [await cookie(o.id), await cookie(v.id)];
    server = await serverProcess({ heapMb: 1024 });
    await server.ensure();
    space = JSON.parse((await send('POST', '/api/spaces', { name: `Import cost ${stamp}` })).text).slug;
    await authStore.setMembership(space, v.id, 'viewer');
  }, 120_000);
  beforeEach(() => server!.ensure(), 90_000);
  afterAll(async () => {
    await server?.close();
    await teardownSchema?.();
  }, 60_000);

  it('the preview of a pasted table: long headers that start alike, too many columns, too many rows', async () => {
    const url = `${await table([text('a')])}/infer`;
    const header = 'Number of employees at the end of the first quarter,Number of employees at the end of the second quarter';
    expect((await send('POST', url, { data: header }, viewer)).status).toBe(403);
    const reply = await send('POST', url, { data: `${header}\n10,12\n` });
    expectServed(reply, 200);
    expect(new Set(JSON.parse(reply.text).columns.map((c: TableColumn) => c.id)).size).toBe(2);

    expectServed(await send('POST', url, { data: 'a,'.repeat(20_000) }), 400);
    const rows = await send('POST', url, { data: `a,b\n${'1,2\n'.repeat(20_001)}` });
    expectServed(rows, 400);
    expect(rows.text).toContain('Rows: 20001 exceeds');
  }, 60_000);

  it('an import whose header names one column many times', async () => {
    const url = await table([text('a'), text('b'), text('c', 'a')]);
    const csv = (data: string, mapping?: Record<string, string>) => send('POST', `${url}/import`, { format: 'csv', mode: 'replace', data, mapping });
    expectServed(await csv('a,'.repeat(40_000)), 200);
    expectServed(await csv('x,'.repeat(40_000), { x: 'b' }), 200);

    // The last cell of a column counts, and of two columns with one name the first.
    expectServed(await csv('a,other,b,a\n1,2,3,4\n'), 200);
    expect(JSON.parse((await send('GET', `${url}/rows`)).text).rows.map((r: { values: unknown }) => r.values)).toEqual([{ a: '4', b: '3', c: null }]);
  }, 60_000);

  it('an import with far too many rows is refused before they are laid out', async () => {
    const columns = Array.from({ length: 80 }, (_, i) => text(`c${i}`));
    const url = await table(columns);
    const data = `${columns.map((c) => c.name).join(',')}\n${'\n'.repeat(400_000)}`;
    const reply = await send('POST', `${url}/import`, { format: 'csv', mode: 'append', data });
    expectServed(reply, 400);
    expect(reply.text).toContain('Rows: ');
  }, 60_000);

  it('an ignore pattern with many wildcards', async () => {
    const url = `/api/spaces/${space}/scan-settings`;
    await send('POST', '/api/pages', { space, parentPath: '', title: 'Long name', fileStem: 'a'.repeat(100) });
    expect((await send('PATCH', url, { scanIgnore: ['*x*b'] }, viewer)).status).toBe(403);
    expectServed(await send('PATCH', url, { scanIgnore: [`${'*a'.repeat(6)}*b`] }), 200);
  }, 60_000);

  async function save(file: string, content: string, headers = owner): Promise<Reply> {
    const url = `/api/spaces/${space}/appearance`;
    const etag = JSON.parse((await send('GET', url)).text).files.find((f: { file: string }) => f.file === file).etag;
    return send('PUT', url, { changes: [{ file, content, etag }] }, headers);
  }
  const NESTED = `a{background:image-set(${'url('.repeat(45_000)}"x"${')'.repeat(45_000)})}`;

  it('stylesheets with url( in url(, also when a visitor of the public site asks for one', async () => {
    expect((await save('site.css', 'a{}', viewer)).status).toBe(403);
    expectServed(await save('export.css', 'url('.repeat(60_000)), 200);
    expectServed(await save('export.css', ''), 200);
    expectServed(await save('site.css', NESTED), 200);
    expect((await send('PATCH', `/api/spaces/${space}`, { visibility: 'public' })).status).toBe(200);
    expectServed(await send('GET', `/api/public/spaces/${space}/site.css`, undefined, {}), 200);
    expectServed(await save('site.css', ''), 200);
  }, 90_000);

  it('a PDF header with many images, or tags without an end', async () => {
    expectServed(await save('pdf-header.html', '<img '.repeat(60_000)), 413);
    const image = (i: number) => `<img src="data:image/gif;base64,${Buffer.from(`GIF89a${String(i).padStart(6, '0')}`).toString('base64')}">`;
    expectServed(await save('pdf-header.html', Array.from({ length: 15_000 }, (_, i) => image(i)).join('')), 413);
  }, 60_000);

  function upload(bytes: Uint8Array<ArrayBuffer>, headers = owner): Promise<Reply> {
    const form = new FormData();
    form.set('file', new Blob([bytes]), 'data.zip');
    return send('POST', `/api/spaces/${space}/artifacts`, form, headers);
  }

  it('an archive that unpacks to more than the limit', async () => {
    const zip = new JSZip();
    zip.file('index.html', '<p>Chart</p>');
    for (let i = 0; i < 10; i++) zip.file(`data-${i}.txt`, new Uint8Array(60_000_000));
    const bytes = new Uint8Array(await zip.generateAsync({ type: 'arraybuffer', compression: 'DEFLATE' }));
    expect((await upload(bytes, viewer)).status).toBe(403);
    const reply = await upload(bytes);
    expectServed(reply, 422);
    expect(reply.text).toContain('tooLarge');
  }, 90_000);

  /** A zip of `count` records that all point to one empty file named `name`, each with `extra` and `comment`. */
  function zipOfRecords(count: number, name: Buffer, extra: Buffer, comment = Buffer.alloc(0)): Uint8Array<ArrayBuffer> {
    const local = Buffer.alloc(30);
    local.writeUInt32LE(0x04034b50, 0);
    local.writeUInt16LE(name.length, 26);
    const record = Buffer.alloc(46);
    record.writeUInt32LE(0x02014b50, 0);
    record.writeUInt16LE(extra.length, 30);
    record.writeUInt16LE(comment.length, 32);
    const list = Buffer.concat(Array<Buffer[]>(count).fill([record, extra, comment]).flat());
    const end = Buffer.alloc(22 + 65_535, 'c'); // with a comment, so that a text read past the last record still ends
    end.fill(0, 0, 20);
    end.writeUInt16LE(65_535, 20);
    end.writeUInt32LE(0x06054b50, 0);
    end.writeUInt16LE(count, 8);
    end.writeUInt16LE(count, 10);
    end.writeUInt32LE(list.length, 12);
    end.writeUInt32LE(local.length + name.length, 16);
    return new Uint8Array(Buffer.concat([local, name, list, end]));
  }

  it.each<[string, () => Uint8Array<ArrayBuffer>]>([
    ['extra fields', () => {
      const extra = Buffer.alloc(65_532);
      for (let at = 0; at < extra.length; at += 4) extra.writeUInt16LE((at * 11) & 0xffff, at);
      return zipOfRecords(365, Buffer.from('index.html'), extra);
    }],
    ['one long name for all entries', () => zipOfRecords(9_900, Buffer.alloc(65_535, 'n'), Buffer.alloc(0))],
    ...([['path', 0x7075], ['comment', 0x6375]] as const).map(([what, id]): [string, () => Uint8Array<ArrayBuffer>] => [`a Unicode ${what} that is read past its record`, () => {
      const name = Buffer.from('index.html');
      const extra = Buffer.from([id & 0xff, id >> 8, 0xff, 0xff, 1]);
      const checksum = Buffer.alloc(4);
      // Of the name, or of the comment itself: ff ff ff ff is its own CRC32.
      checksum.writeUInt32LE(id === 0x7075 ? crc32(name) : 0xffffffff);
      return zipOfRecords(9_900, name, extra, checksum);
    }]),
  ])('an archive whose list of files is far larger than it looks: %s', async (_name, archive) => {
    const reply = await upload(archive());
    expectServed(reply, 422);
    expect(reply.text).toContain('names or extra fields');
    expect((await upload(new Uint8Array(await new JSZip().file('index.html', '<p>Chart</p>').generateAsync({ type: 'arraybuffer' })))).status).toBe(201);
  }, 60_000);

  /** One stored page in a ZIP64 archive, with `data` after the fixed part of its end record. */
  function zip64(data: Buffer): Uint8Array<ArrayBuffer> {
    const [name, page] = [Buffer.from('index.html'), Buffer.from('<p>x</p>')];
    const local = Buffer.alloc(30);
    local.writeUInt32LE(0x04034b50, 0);
    local.writeUInt32LE(crc32(page), 14);
    local.writeUInt32LE(page.length, 18);
    local.writeUInt32LE(page.length, 22);
    local.writeUInt16LE(name.length, 26);
    const record = Buffer.alloc(46);
    record.writeUInt32LE(0x02014b50, 0);
    local.copy(record, 16, 14, 28); // checksum, sizes, length of the name
    const [listAt, listSize] = [local.length + name.length + page.length, record.length + name.length];
    const end64 = Buffer.alloc(56);
    end64.writeUInt32LE(0x06064b50, 0);
    end64.writeUInt32LE(44 + data.length, 4);
    end64.writeUInt32LE(1, 24);
    end64.writeUInt32LE(1, 32);
    end64.writeUInt32LE(listSize, 40);
    end64.writeUInt32LE(listAt, 48);
    const locator = Buffer.alloc(20);
    locator.writeUInt32LE(0x07064b50, 0);
    locator.writeUInt32LE(listAt + listSize, 8);
    locator.writeUInt32LE(1, 16);
    const end = Buffer.alloc(22, 0xff);
    end.writeUInt32LE(0x06054b50, 0);
    end.writeUInt16LE(0, 20);
    return new Uint8Array(Buffer.concat([local, name, page, record, name, end64, data, locator, end]));
  }

  it('a ZIP64 archive whose end record holds a field of negative length', async () => {
    const reply = await upload(zip64(Buffer.from([1, 0, 0xfa, 0xff, 0xff, 0xff]))); // id 1, length -6: back to its own start
    expectServed(reply, 422);
    expect(reply.text).toContain('ZIP64');
  }, 60_000);

  it('an ordinary ZIP64 archive, and one that only holds the signature of its end record in a page', async () => {
    expectServed(await upload(zip64(Buffer.alloc(0))), 201);
    const page = new JSZip().file('index.html', '<p>PK\x06\x06 and more text</p>');
    expectServed(await upload(new Uint8Array(await page.generateAsync({ type: 'arraybuffer', compression: 'STORE' }))), 201);
  }, 60_000);

  it('the search text of an artifact with tags that have no end', async () => {
    for (const html of [`<p>Chart</p>${'<!--'.repeat(50_000)}`, `${'<'.repeat(100_000)}<p>`]) {
      expectServed(await send('POST', `/api/spaces/${space}/artifacts`, { title: 'Chart', html }), 201);
    }
  }, 90_000);
});
