import { existsSync } from 'node:fs';
import path from 'node:path';
import type { FastifyInstance } from 'fastify';
import type { Table } from 'mdast';
import { Resvg } from '@resvg/resvg-js';
import { openInOwnRepo } from './cluster/spaceFs.js';
import { rethrowRefusal, unlessRefused } from './cluster/spaceContext.js';
import { probeImage } from './export/imageSize.js';
import { resolveShareScope } from './export/shareScope.js';
import { sanitizeSvgForEmbedding } from './export/headerFooterImages.js';
import { stripPaired } from './inlineStrip.js';
import { getPublicSpace, isPublicPage } from './publicSites.js';
import { previewBlocks, previewTableRows, previewText } from './linkPreviewMarkdown.js';
import { escapeHtmlAttr } from './shareMeta.js';
import { getEntry, type PageIndexEntry } from './storage.js';

const PREVIEW_ROUTE = '/api/link-preview/image.png';
const RENDERER_VERSION = '3';
const BOARD_SOURCE_LIMIT = 4 * 1024 * 1024;
const BOARD_DRAWING_LIMIT = 384 * 1024;
const cache = new Map<string, Buffer>();
// Teams' compact link cards center-crop the 16:9 source. Keep content within this inset.
const CONTENT_X = 138;
const CONTENT_WIDTH = 444;
const CONTENT_BOTTOM = 350;

// The Folio image ships Noto Sans. Loading just two faces avoids rescanning all
// installed fonts for every new preview on hosts with many font families.
const fontSources = [
  { dir: '/usr/share/fonts/noto', family: 'Noto Sans', files: ['NotoSans-Regular.ttf', 'NotoSans-Bold.ttf'] },
  { dir: '/usr/share/fonts/truetype/noto', family: 'Noto Sans', files: ['NotoSans-Regular.ttf', 'NotoSans-Bold.ttf'] },
  { dir: '/System/Library/Fonts/Supplemental', family: 'Arial', files: ['Arial.ttf', 'Arial Bold.ttf'] },
];
// Loaded only for a drawing with Korean, Chinese or Japanese text.
const CJK = /[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}\p{Script=Hangul}]/u;
const cjkFontSource = [
  { family: 'Noto Sans CJK JP', files: ['/usr/share/fonts/noto/NotoSansCJK-Regular.ttc', '/usr/share/fonts/noto/NotoSansCJK-Bold.ttc'] },
  { family: 'Noto Sans CJK JP', files: ['/usr/share/fonts/opentype/noto/NotoSansCJK-Regular.ttc', '/usr/share/fonts/opentype/noto/NotoSansCJK-Bold.ttc'] },
  { family: 'Apple SD Gothic Neo', files: ['/System/Library/Fonts/AppleSDGothicNeo.ttc'] },
].find(({ files }) => files.every((file) => existsSync(file)));
const fontSource = fontSources.find(({ dir, files }) => files.every((file) => existsSync(path.join(dir, file))));
const previewFonts = fontSource && {
  loadSystemFonts: false,
  fontFiles: fontSource.files.map((file) => path.join(fontSource.dir, file)),
  defaultFontFamily: fontSource.family,
  sansSerifFamily: fontSource.family,
};

export function generatedPreviewUrl(origin: string, entry: PageIndexEntry, share?: string): string | undefined {
  if (entry.kind !== 'doc' && entry.kind !== 'board') return undefined;
  const query = new URLSearchParams({ page: entry.id, v: `${entry.updatedAt}.${RENDERER_VERSION}` });
  if (share) query.set('share', share);
  return `${origin}${PREVIEW_ROUTE}?${query}`;
}

function textWidth(text: string, fontSize: number): number {
  let width = 0;
  for (const char of text) {
    if (/[ .,:;!'ilI|]/.test(char)) width += 0.36;
    else if (/[MW@%&\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}\p{Script=Hangul}\p{Extended_Pictographic}]/u.test(char)) width += 1;
    else if (/\p{Mark}/u.test(char)) continue;
    else width += 0.69;
  }
  return width * fontSize;
}

function wrap(value: string, width: number, fontSize: number, maxLines: number): string[] {
  const lines: string[] = [];
  let remaining = value.replace(/\s+/g, ' ').trim();
  for (let row = 0; remaining && row < maxLines; row++) {
    let prefix = '';
    let used = 0;
    const last = row === maxLines - 1;
    if (last && textWidth(remaining, fontSize) <= width) return [...lines, remaining];
    const room = last ? width - textWidth('…', fontSize) : width;
    for (const char of remaining) {
      used += textWidth(char, fontSize);
      if (used > room) break;
      prefix += char;
    }
    const space = prefix.lastIndexOf(' ');
    const end = prefix.length === remaining.length || space < prefix.length / 2 ? prefix.length : space;
    if (!end) break;
    lines.push(`${remaining.slice(0, end).trimEnd()}${last ? '…' : ''}`);
    remaining = remaining.slice(end).trimStart();
  }
  return lines;
}

// For a missing glyph, resvg may take a face of another weight, and a fallback face that has every glyph of
// the line replaces the whole line. A line with CJK text is therefore set in the CJK font.
function svgText(value: string, x: number, y: number, size: number, fill: string, weight = 'normal'): string {
  const family = cjkFontSource && CJK.test(value) ? ` font-family="${cjkFontSource.family}"` : '';
  return `<text x="${x}" y="${y}" font-size="${size}" font-weight="${weight}" fill="${fill}"${family}>${escapeHtmlAttr(value)}</text>`;
}

function tableDrawing(table: Table, top: number): { svg: string; height: number } {
  const rows = previewTableRows(table);
  if (!rows.length) return { svg: '', height: 0 };
  const hasHeader = rows.length === table.children.length;
  const columns = Math.min(3, table.children[0].children.length);
  if (!columns) return { svg: '', height: 0 };
  const hiddenColumns = table.children[0].children.length > columns;
  const columnWidths = columns === 2 ? [172, CONTENT_WIDTH - 172] : Array<number>(columns).fill(CONTENT_WIDTH / columns);
  let y = top;
  const parts: string[] = [];
  let visibleRows = 0;
  for (const row of rows.slice(0, 4)) {
    const cells = columnWidths.map((width, col) => {
      const value = row[col] ?? '';
      return wrap(value, width - 22, 18, 2);
    });
    const height = 16 + Math.max(1, ...cells.map((lines) => lines.length)) * 22;
    if (y + height > CONTENT_BOTTOM - 18) break;
    const header = hasHeader && visibleRows === 0;
    parts.push(`<rect x="${CONTENT_X}" y="${y}" width="${CONTENT_WIDTH}" height="${height}" fill="${header ? '#eeedf9' : visibleRows % 2 ? '#faf9ff' : '#fff'}"/>`);
    let left = CONTENT_X;
    for (const [col, lines] of cells.entries()) {
      if (col) parts.push(`<path d="M${left} ${y}v${height}" stroke="#dedbef"/>`);
      for (const [line, text] of lines.entries()) {
        const bold = header || (!hasHeader && columns === 2 && col === 0);
        parts.push(svgText(text, left + 10, y + 23 + line * 22, 18, '#292541', bold ? 'bold' : 'normal'));
      }
      left += columnWidths[col];
    }
    y += height;
    visibleRows++;
    if (visibleRows < rows.length) parts.push(`<path d="M${CONTENT_X} ${y}h${CONTENT_WIDTH}" stroke="#dedbef"/>`);
  }
  if (!visibleRows) return { svg: '', height: 0 };
  parts.push(`<rect x="${CONTENT_X}" y="${top}" width="${CONTENT_WIDTH}" height="${y - top}" rx="5" fill="none" stroke="#dedbef"/>`);
  if (visibleRows < rows.length || hiddenColumns) {
    parts.push(svgText('…', CONTENT_X + 4, y + 18, 20, '#625b86'));
    y += 22;
  }
  return { svg: parts.join(''), height: y - top };
}

function docDrawing(entry: PageIndexEntry): string {
  const title = entry.title.trim() || 'Folio';
  const titleLines = wrap(title, CONTENT_WIDTH, 36, 2);
  const parts = titleLines.map((line, index) => svgText(line, CONTENT_X, 101 + index * 43, 36, '#241f38', 'bold'));
  let y = 76 + titleLines.length * 43;
  for (const block of previewBlocks(entry.body ?? '', title)) {
    if (y >= CONTENT_BOTTOM - 25) break;
    if (block.type === 'table') {
      const table = tableDrawing(block, y + 6);
      if (!table.height) break;
      parts.push(table.svg);
      y += table.height + 12;
      continue;
    }
    const heading = block.type === 'heading';
    const items = block.type === 'list' ? block.children.map((item, index) => `${block.ordered ? `${(block.start ?? 1) + index}.` : '•'} ${previewText(item)}`) : [previewText(block)];
    for (const item of items) {
      const lineHeight = heading ? 31 : 29;
      const maxLines = Math.min(heading ? 2 : 4, Math.floor((CONTENT_BOTTOM - y) / lineHeight));
      if (maxLines <= 0) break;
      const size = heading ? 25 : 22;
      const lines = wrap(item, CONTENT_WIDTH, size, maxLines);
      for (const line of lines) {
        parts.push(svgText(line, CONTENT_X, y + size, size, heading ? '#292541' : '#514c64', heading ? 'bold' : 'normal'));
        y += lineHeight;
      }
      if (lines.length) y += 8;
    }
  }
  return `<rect x="105" y="22" width="510" height="361" rx="18" fill="#fff"/><rect x="${CONTENT_X}" y="48" width="48" height="6" rx="3" fill="#6366f1"/><g font-family="sans-serif">${parts.join('')}</g>`;
}

async function boardDrawing(entry: PageIndexEntry): Promise<string | undefined> {
  const file = await openInOwnRepo(entry.absPath);
  try {
    const stat = await file.stat();
    if (!stat.isFile() || stat.size > BOARD_SOURCE_LIMIT) return undefined;
    const buf = Buffer.alloc(stat.size);
    const { bytesRead } = await file.read(buf, 0, stat.size, 0);
    const drawing = stripPaired(sanitizeSvgForEmbedding(buf.subarray(0, bytesRead).toString('utf8')), 'metadata')
      .replace(/<\/?image\b[^>]*(?:>|$)/gi, '');
    // Tried at the first <svg only: from every one of many, the closing tag is looked for through the whole text.
    const root = /^<svg\b([^>]*)>([\s\S]*)<\/svg\s*>/i.exec(drawing.slice(drawing.search(/<svg\b/i)));
    const viewBox = root && /\bviewBox\s*=\s*["']([^"']+)["']/i.exec(root[1]);
    // resvg opens the file an image element names, under any namespace prefix: what the patterns above left over is not drawn.
    // The prefix ends at XML white space only: \s also takes U+FEFF and U+1680, which XML allows in a name.
    if (!root || !viewBox || drawing.length > BOARD_DRAWING_LIMIT || /<!DOCTYPE|<!ENTITY|@import|<(?:[^ \t\r\n<>/]+:)?(?:fe)?image[\s/>]/i.test(drawing)) return undefined;
    const bounds = viewBox[1].trim().split(/[\s,]+/).map(Number);
    if (bounds.length !== 4 || bounds.some((n) => !Number.isFinite(n) || Math.abs(n) > 1e6) || bounds[2] <= 1 || bounds[3] <= 1) return undefined;
    // Excalidraw stores the drawing's bounds in its viewBox. Fit that rectangle into a fixed card with a margin.
    return `<rect x="105" y="22" width="510" height="361" rx="18" fill="#fff"/><svg x="${CONTENT_X}" y="42" width="${CONTENT_WIDTH}" height="321" viewBox="${bounds.join(' ')}" preserveAspectRatio="xMidYMid meet">${root[2]}</svg>`;
  } finally {
    await file.close();
  }
}

async function pageDrawing(entry: PageIndexEntry): Promise<string> {
  const board = entry.kind === 'board' ? await boardDrawing(entry).catch(unlessRefused(undefined)) : undefined;
  return board ?? docDrawing(entry);
}

function rasterize(drawing: string, width = 720, height = 405, viewBox = '0 0 720 405'): Resvg {
  const svg = `<svg xmlns="http://www.w3.org/2000/svg" xmlns:xlink="http://www.w3.org/1999/xlink" width="${width}" height="${height}" viewBox="${viewBox}"><rect width="720" height="405" fill="#eeedf9"/>${drawing}</svg>`;
  const font = previewFonts && cjkFontSource && CJK.test(drawing) ? { ...previewFonts, fontFiles: [...previewFonts.fontFiles, ...cjkFontSource.files] } : previewFonts;
  return new Resvg(svg, { font });
}

function coverDrawing(buffer: Buffer): string | undefined {
  const image = probeImage(buffer);
  if (!image || !['png', 'jpg', 'gif', 'webp'].includes(image.type)) return undefined;
  if (image.width < 1 || image.height < 1 || image.width * image.height > 12_000_000) return undefined;
  const mime = image.type === 'jpg' ? 'jpeg' : image.type;
  return `<image x="75" y="11" width="570" height="383" preserveAspectRatio="xMidYMid slice" xlink:href="data:image/${mime};base64,${buffer.toString('base64')}"/>`;
}

export async function renderLinkPreviewImage(entry: PageIndexEntry, layout: 'link' | 'card' = 'link', cover?: Buffer): Promise<Buffer | undefined> {
  const key = `${entry.id}:${entry.updatedAt}:${layout}`;
  // A repository cover can change separately from the page. Keep that rendition out of the page cache.
  const hit = !cover && cache.get(key);
  if (hit) return hit;
  try {
    if (entry.kind !== 'doc' && entry.kind !== 'board') return undefined;
    const drawing = (cover && coverDrawing(cover)) || await pageDrawing(entry);
    const raster = layout === 'card' ? rasterize(drawing, 480, 323, '75 11 570 383') : rasterize(drawing);
    const png = raster.render().asPng();
    if (!cover) {
      if (cache.size >= 96) cache.delete(cache.keys().next().value!);
      cache.set(key, png);
    }
    return png;
  } catch (err) {
    rethrowRefusal(err);
    return undefined;
  }
}

export function registerLinkPreviewImageRoute(app: FastifyInstance): void {
  app.get<{ Querystring: { page?: string; share?: string } }>(PREVIEW_ROUTE, async (request, reply) => {
    const { page, share } = request.query;
    if (typeof page !== 'string' || page.length > 128) return reply.code(404).send();
    const entry = await getEntry(page);
    if (!entry) return reply.code(404).send();
    if (share !== undefined) {
      if (typeof share !== 'string' || share.length > 128) return reply.code(404).send();
      const scope = await resolveShareScope(share);
      if (!scope || !scope.collected.ids.has(entry.id)) return reply.code(404).send();
    } else if (!(await getPublicSpace(entry.space)) || !(await isPublicPage(entry))) {
      return reply.code(404).send();
    }
    const png = await renderLinkPreviewImage(entry);
    if (!png) return reply.code(404).send();
    return reply.type('image/png').header('Cache-Control', 'private, max-age=300').send(png);
  });
}
