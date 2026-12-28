/** The preview picture of a whiteboard draws the whiteboard, never a file of the server that the board's SVG names. */
import * as fs from 'node:fs/promises';
import * as path from 'node:path';
import { Resvg } from '@resvg/resvg-js';
import { afterAll, beforeAll, expect, it } from 'vitest';
import { ANONYMOUS, publicReaderKit, type Person } from './publicReaderTestKit.js';

let kit: Awaited<ReturnType<typeof publicReaderKit>>;
let owner: Person;
beforeAll(async () => {
  kit = await publicReaderKit();
  owner = await kit.person('owner');
}, 60_000);
afterAll(async () => kit?.close(), 60_000);

const PLAIN = 'xmlns="http://www.w3.org/2000/svg"';
const solid = (color: string, size = 40): string => `<svg ${PLAIN} viewBox="0 0 ${size} ${size}" width="${size}" height="${size}"><rect width="${size}" height="${size}" fill="${color}"/></svg>`;

/** The colour in the middle of a PNG, as [r, g, b]. */
function middle(png: Buffer): number[] {
  const image = new Resvg(`<svg ${PLAIN} width="720" height="405"><image width="720" height="405" href="data:image/png;base64,${png.toString('base64')}"/></svg>`, { font: { loadSystemFonts: false } }).render();
  const at = (Math.floor(image.height / 2) * image.width + Math.floor(image.width / 2)) * 4;
  return [...image.pixels.subarray(at, at + 3)];
}

it.each(['an absolute', 'a relative'])('does not draw a picture of a private space that a guest with an edit link names by %s path', async (kind) => {
  const secret = await kit.space(owner);
  const picture = await kit.arrive(secret, 'attachments/plan.png', new Resvg(solid('#ff0000')).render().asPng());
  const drawing = await kit.arrive(secret, 'attachments/drawing.svg', solid('#0000ff'));
  const shared = await kit.space(owner);
  const board = await kit.page(owner, shared, 'Shared board', 'board');
  const { token } = await kit.share(owner, board.id, 'edit');

  // The controls: the guest opens neither the file nor its space.
  expect((await kit.call(ANONYMOUS, 'GET', `/files/${secret}/attachments/plan.png?share=${token}`)).status).toBe(403);
  expect((await kit.call(ANONYMOUS, 'GET', `/files/${secret}/attachments/plan.png`)).status).toBe(401);

  const preview = async (body: string): Promise<number[]> => {
    const svg = `<svg ${PLAIN} viewBox="0 0 100 100"><rect width="100" height="100" fill="#00ff00"/>${body}</svg>`;
    await kit.ok(ANONYMOUS, 'PUT', `/api/share/${token}/board?force=1`, { svg });
    const res = await kit.call(ANONYMOUS, 'GET', `/api/link-preview/image.png?page=${board.id}&share=${token}`);
    expect(res.status).toBe(200);
    return middle(res.bytes);
  };
  const green = await preview('');
  expect(green).toEqual([0, 255, 0]);
  for (const file of [picture, drawing]) {
    const name = kind === 'an absolute' ? file : path.relative(process.cwd(), file);
    await fs.access(name);
    // The same reference on a plain <image> is dropped, and the rest of the board drawn.
    expect(await preview(`<image width="100" height="100" href="${name}"/>`)).toEqual(green);
    const attributes = `xmlns:q="http://www.w3.org/1999/xlink" width="100" height="100" q:href="${name}"`;
    const shapes = {
      prefixed: `<p:image xmlns:p="http://www.w3.org/2000/svg" ${attributes}/>`,
      // Letters of a name to XML, white space to a JavaScript pattern.
      'prefix with U+FEFF': `<p\uFEFF:image xmlns:p\uFEFF="http://www.w3.org/2000/svg" ${attributes}/>`,
      'prefix U+1680': `<\u1680:image xmlns:\u1680="http://www.w3.org/2000/svg" ${attributes}/>`,
      'put together by the clean-up': `<ima<image/>ge ${attributes}/>`,
      'behind a quoted >': `<image id=">" ${attributes}/>`,
      filter: `<filter id="f" x="0" y="0" width="1" height="1"><feImage ${attributes}/></filter><rect width="100" height="100" filter="url(#f)"/>`,
    };
    for (const [shape, svg] of Object.entries(shapes)) {
      const drawn = await preview(svg);
      expect.soft(drawn, `${path.basename(file)}, ${shape}`).not.toEqual([255, 0, 0]);
      expect.soft(drawn, `${path.basename(file)}, ${shape}`).not.toEqual([0, 0, 255]);
    }
  }
}, 60_000);
