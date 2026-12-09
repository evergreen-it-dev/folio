import { existsSync } from 'node:fs';
import { Resvg } from '@resvg/resvg-js';
import { expect, it } from 'vitest';
import { renderLinkPreviewImage } from './linkPreviewImage.js';
import type { PageIndexEntry } from './storage.js';

const hasCjkFont = [
  ['/usr/share/fonts/noto/NotoSansCJK-Regular.ttc', '/usr/share/fonts/noto/NotoSansCJK-Bold.ttc'],
  ['/usr/share/fonts/opentype/noto/NotoSansCJK-Regular.ttc', '/usr/share/fonts/opentype/noto/NotoSansCJK-Bold.ttc'],
  ['/System/Library/Fonts/AppleSDGothicNeo.ttc'],
].some((files) => files.every((file) => existsSync(file)));

const render = (id: string, title: string, body = '') =>
  renderLinkPreviewImage({ id, title, kind: 'doc', body, updatedAt: '2026-01-01T00:00:00.000Z' } as PageIndexEntry);

function area(png: Buffer, x: number, y: number, width: number, height: number): Buffer {
  const svg = `<svg xmlns="http://www.w3.org/2000/svg" width="720" height="405"><image width="720" height="405" href="data:image/png;base64,${png.toString('base64')}"/></svg>`;
  const { pixels } = new Resvg(svg, { font: { loadSystemFonts: false } }).render();
  return Buffer.concat(Array.from({ length: height }, (_, row) => pixels.subarray(((y + row) * 720 + x) * 4, ((y + row) * 720 + x + width) * 4)));
}

it.skipIf(!hasCjkFont)('draws Korean letters, not one box for every letter', async () => {
  const [one, other] = [await render('A', '가나'), await render('B', '다라')];
  expect(one).toBeDefined();
  expect(one!.equals(other!)).toBe(false);
});

it.skipIf(!hasCjkFont)('draws Korean letters on a bold line in bold', async () => {
  // The preview drops an empty header row. Then the first column of a two-column table is bold and that of a three-column table is not.
  const bold = await render('C', 'Folio', '|  |  |\n| --- | --- |\n| 가나 | x |\n');
  const regular = await render('D', 'Folio', '|  |  |  |\n| --- | --- | --- |\n| 가나 | x | y |\n');
  expect(area(bold!, 140, 125, 120, 38).equals(area(regular!, 140, 125, 120, 38))).toBe(false);
});
