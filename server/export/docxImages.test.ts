/** DOCX images: inline in mixed paragraphs, every embeddable format, |W sizing, visible placeholder. No database needed (storage is mocked). */
import JSZip from 'jszip';
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';

const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'docx-img-'));
vi.mock('../storage.js', () => ({ getSpaceDir: () => dir }));
/** Stands in for chromium: every SVG becomes a PNG of 30 MB. */
vi.mock('./pdf.js', () => ({ rasterizeSvg: async () => Buffer.concat([png(400, 200), Buffer.alloc(30 * 1024 * 1024)]) }));

const { renderDocx } = await import('./docx.js');
const { inlineLocalAssets, markdownToHtml } = await import('./print.js');

function png(w: number, h: number): Buffer {
  const b = Buffer.alloc(33);
  b.writeUInt32BE(0x89504e47, 0);
  b.writeUInt32BE(w, 16);
  b.writeUInt32BE(h, 20);
  return b;
}
const gif = Buffer.concat([Buffer.from('GIF89a', 'latin1'), Buffer.from([0x10, 0, 0x08, 0, 0, 0, 0])]); // 16x8
const jpg = Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0x00, 0x04, 0x00, 0x00, 0xff, 0xc0, 0x00, 0x0b, 0x08, 0x00, 0x28, 0x00, 0x3c, 0x01, 0x01, 0x11, 0x00]); // 60x40

const BASE = 'https://folio.example.com';
const url = (n: string): string => `${BASE}/files/s/${n}`;
const entry = { space: 's', title: 'T' } as never;

async function docx(markdown: string): Promise<{ xml: string; media: string[] }> {
  const zip = await JSZip.loadAsync(await renderDocx({ markdown, entry, baseUrl: BASE, mayReadFile: async () => true }));
  return {
    xml: await zip.file('word/document.xml')!.async('string'),
    media: Object.keys(zip.files).filter((n) => n.startsWith('word/media/') && !n.endsWith('/')),
  };
}

describe('DOCX images', () => {
  beforeAll(() => {
    fs.writeFileSync(path.join(dir, 'a.png'), png(400, 200));
    fs.writeFileSync(path.join(dir, 'b.jpg'), jpg);
    fs.writeFileSync(path.join(dir, 'c.gif'), gif);
    fs.writeFileSync(path.join(dir, 'd.avif'), Buffer.from('not decodable'));
  });
  afterAll(() => fs.rmSync(dir, { recursive: true, force: true }));

  it('embeds PNG, JPEG and GIF inline next to text', async () => {
    const { xml, media } = await docx(`before ![a](${url('a.png')}) mid ![b](${url('b.jpg')}) and ![c](${url('c.gif')}) after`);
    expect(xml.match(/<w:drawing>/g)).toHaveLength(3);
    expect(media.map((m) => path.extname(m)).sort()).toEqual(['.gif', '.jpg', '.png']);
    expect(xml).toContain('before');
    expect(xml).toContain('after');
  });

  it('honours |W and |WxH and keeps the aspect ratio (EMU = px * 9525)', async () => {
    const one = await docx(`x ![a|100](${url('a.png')})`);
    expect(one.xml).toContain(`cx="${100 * 9525}" cy="${50 * 9525}"`);
    const both = await docx(`x ![a|100x100](${url('a.png')})`);
    expect(both.xml).toContain(`cx="${100 * 9525}" cy="${100 * 9525}"`);
    const wide = await docx(`x ![a|5000](${url('a.png')})`);
    expect(wide.xml).toContain(`cx="${620 * 9525}" cy="${310 * 9525}"`);
  });

  it('prints a visible placeholder for an image it cannot embed, in a mixed or a lone paragraph', async () => {
    const mixed = await docx(`text ![pic](${url('d.avif')}) more`);
    expect(mixed.xml).toContain('[image: pic]');
    expect(mixed.xml).not.toContain('<w:drawing>');
    const remote = await docx('text ![r](https://example.org/x.png) more');
    expect(remote.xml).toContain('[image: r]');
  });
});

describe('one large picture shown many times', () => {
  const MB = 1024 * 1024;
  beforeAll(() => {
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(path.join(dir, 'large.png'), Buffer.concat([png(400, 200), Buffer.alloc(20 * MB)]));
    fs.writeFileSync(path.join(dir, 'small.png'), png(40, 20));
    for (let i = 0; i < 8; i++) fs.writeFileSync(path.join(dir, `photo${i}.png`), Buffer.concat([png(400, 200), Buffer.alloc(20 * MB, i)]));
    fs.writeFileSync(path.join(dir, 'large.excalidraw.svg'), `<svg><!--${'x'.repeat(20 * MB)}--></svg>`);
  });
  afterAll(() => fs.rmSync(dir, { recursive: true, force: true }));

  it('DOCX: past the total, a picture is a visible placeholder, and small ones still fit', async () => {
    const { xml } = await docx(`${Array.from({ length: 8 }, (_, i) => `![L${i}](${url('large.png')})\n\n`).join('')}![small](${url('small.png')})\n`);
    expect(xml.match(/<w:drawing>/g)).toHaveLength(4); // three of 20 MB, and the small one
    expect(xml.match(/\[image: L\d\]/g)).toHaveLength(5);
  }, 60_000);

  /** How often a picture file was read while `fn` ran. */
  async function reads(fn: () => Promise<unknown>): Promise<number> {
    // Pictures are read through an open handle (repoBoundary.openInOwnRepo), nothing else here is.
    const handle = await fsp.open(import.meta.filename);
    const read = vi.spyOn(Object.getPrototypeOf(handle) as typeof handle, 'readFile');
    await handle.close();
    try {
      await fn();
      return read.mock.calls.length;
    } finally {
      read.mockRestore();
    }
  }

  it('DOCX: a file is read once, however its path is written', async () => {
    const names = ['large.png', '/large.png', '//large.png', '%6Carge.png', 'large.png?a', 'large.png#b'];
    expect(await reads(() => docx(names.map((n) => `![x](${url(n)})\n`).join('\n')))).toBe(1);
  }, 60_000);

  it('DOCX: an SVG counts with the size of its PNG', async () => {
    for (const n of ['a', 'b', 'c']) fs.writeFileSync(path.join(dir, `${n}.svg`), '<svg/>');
    const { xml } = await docx(['a', 'b', 'c'].map((n) => `![${n}](${url(`${n}.svg`)})\n`).join('\n'));
    expect(xml.match(/<w:drawing>/g)).toHaveLength(2);
    expect(xml).toContain('[image: c]');
  }, 60_000);

  it('DOCX and print: different pictures past the total are not even read', async () => {
    const names = Array.from({ length: 8 }, (_, i) => `photo${i}.png`);
    expect(await reads(() => docx([...names, 'small.png'].map((n) => `![x](${url(n)})\n`).join('\n')))).toBe(4); // three of 20 MB, and the small one
    expect(await reads(() => inlineLocalAssets([...names, 'small.png'].map((n) => `<img src="${url(n)}" alt="x">`).join('\n'), 's', BASE, async () => true))).toBe(3); // base64 adds a third
  }, 60_000);

  it.each([
    [`<img class="c" src="${url('large.png')}" alt="a > b" srcset="${url('large.png')} 2x">`, '<img class="c" alt="a &gt; b">'],
    [`<img alt='"a" > <b' src='${url('large.png')}' srcset='${url('large.png')} 2x'>`, '<img alt="&#x22;a&#x22; &gt; &lt;b">'],
    [`<img alt="a srcset=" title="t" src="${url('large.png')}">`, '<img alt="a srcset=" title="t">'],
    [`![a > b](${url('large.png')} "c > d")`, '<img alt="a &gt; b" title="c &gt; d">'],
  ])('print: %s leaves nothing for the browser to load when it does not fit', async (tag, rest) => {
    const html = await inlineLocalAssets(await markdownToHtml(`${tag}\n`.repeat(4)), 's', BASE, async () => true);
    expect(html.split('data:image/png;base64,').length - 1).toBe(2);
    expect(html.split(rest).length - 1).toBe(2); // two of four fit
  }, 60_000);

  it.each([
    ['different tags', (i: number) => `<img src="${url('large.png')}" alt="${i}">`, 2],
    ['the same tag', () => `<img src="${url('large.png')}" alt="x">`, 2],
    ['a whiteboard, the same tag', () => `<img src="${url('large.excalidraw.svg')}" alt="x">`, 3],
  ])('print: %s', async (_name, tag, fit) => {
    const small = `<p><img src="${url('small.png')}" alt="s"></p>`;
    const html = await inlineLocalAssets(`${Array.from({ length: 8 }, (_, i) => tag(i)).join('\n')}${small}`, 's', BASE, async () => true);
    expect(html.length).toBeLessThan(64 * MB + 10_000);
    expect(html).not.toContain(BASE); // the others keep no address
    expect(html.match(/<img alt="[^"]*">/g)).toHaveLength(8 - fit);
    expect(html.endsWith(`<p><img src="data:image/png;base64,${png(40, 20).toString('base64')}" alt="s"></p>`)).toBe(true);
  }, 60_000);
});
