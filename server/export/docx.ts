/** The DOCX of a page: docxDocument.ts builds it in the export thread, the pictures it asks for are read here. */
import { normalizeFilePath, readFileForExport, type MayReadFile } from '../fileAccess.js';
import { rethrowRefusal } from '../cluster/spaceContext.js';
import type { PageIndexEntry } from '../storage.js';
import type { LoadedImage } from './docxDocument.js';
import { runExport } from './exportThread.js';
import { probeImage } from './imageSize.js';
import { rasterizeSvg } from './pdf.js';

interface ImageContext {
  space: string;
  baseUrl: string;
  mayReadFile: MayReadFile;
  /** Images already read/rasterized, keyed by their path in the space. */
  imageCache: Map<string, LoadedImage | null>;
}

/** The picture at `url`, unless it adds more than `maxBytes`: that is remembered like a missing one, without its bytes. */
async function loadImage(ctx: ImageContext, url: string, maxBytes: number): Promise<LoadedImage | null> {
  const prefixes = [`${ctx.baseUrl}/files/${ctx.space}/`, `/files/${ctx.space}/`];
  const prefix = prefixes.find((p) => url.startsWith(p));
  if (!prefix) return null; // remote images are not fetched — same policy as the PDF path

  let relPath: string | undefined;
  try {
    relPath = normalizeFilePath(decodeURIComponent(url.slice(prefix.length).split('#')[0].split('?')[0])); // `a//b` is `a/b`: one file, one copy
  } catch {
    return null;
  }
  if (!relPath) return null;
  const cached = ctx.imageCache.get(relPath);
  if (cached !== undefined) return cached && cached.data.length <= maxBytes ? cached : null;

  let result: LoadedImage | null = null;
  try {
    const data = await readFileForExport(ctx.space, relPath, ctx.mayReadFile, maxBytes);
    if (!data || data === 'too large') {
      // Left out like a missing file: the reader cannot open it, it is behind a symlink, or it does not fit.
    } else if (/\.svg$/i.test(relPath)) {
      // R23 addendum 3: SVG in DOCX is unreliable, so the board goes through
      // the same chromium the PDF path already needs, at 2x for legible labels.
      const svg = data.toString('utf8');
      const png = await rasterizeSvg(svg.replace(/^(?:\s*<!--\s*folio-[a-z-]+:[^>]*-->)+\s*/i, ''));
      if (png) {
        const size = probeImage(png) ?? { width: 620, height: 400 };
        result = { data: png, type: 'png', width: size.width, height: size.height };
      }
    } else {
      const probe = probeImage(data);
      if (probe && probe.type !== 'webp') {
        result = { data, type: probe.type, width: probe.width, height: probe.height };
      } else if (probe) {
        // WebP: docx cannot embed it and no image library is installed, so chromium (already needed for PDF) decodes it.
        const w = Math.min(probe.width, 4000);
        const h = Math.max(1, Math.round((probe.height * w) / Math.max(1, probe.width)));
        const png = await rasterizeSvg(
          `<svg xmlns="http://www.w3.org/2000/svg" xmlns:xlink="http://www.w3.org/1999/xlink" width="${w}" height="${h}" viewBox="0 0 ${w} ${h}"><image width="${w}" height="${h}" href="data:image/webp;base64,${data.toString('base64')}"/></svg>`,
          w,
        );
        if (png) result = { data: png, type: 'png', width: probe.width, height: probe.height };
      }
    }
    // Anything else (AVIF, TIFF, ...) stays null: the caller prints a visible placeholder rather than dropping it.
  } catch (err) {
    rethrowRefusal(err);
    result = null;
  }

  if (result && result.data.length > maxBytes) result = null; // an SVG or WebP may grow as a PNG
  ctx.imageCache.set(relPath, result);
  return result;
}

export interface RenderDocxOptions {
  markdown: string;
  entry: PageIndexEntry;
  baseUrl: string;
  mayReadFile: MayReadFile;
}

export async function renderDocx(opts: RenderDocxOptions): Promise<Buffer> {
  const ctx: ImageContext = { space: opts.entry.space, baseUrl: opts.baseUrl, mayReadFile: opts.mayReadFile, imageCache: new Map() };
  const bytes = await runExport({ kind: 'docx', markdown: opts.markdown, title: opts.entry.title }, (url, maxBytes) => loadImage(ctx, url, maxBytes));
  return Buffer.from(bytes as Uint8Array);
}
