/**
 * The pure half of uploads: the placeholder, the markdown written for an
 * uploaded file, and the edits that swap one for the other. No editor library,
 * so a table cell can upload pasted images too; the view, the picker and the
 * extension stay in `uploads.ts`.
 */
import { t } from './i18n';
import { formatLinkTarget, relativePath } from './paths';

/** A clipboard link to the image itself is not a caption. */
export function imageCaption(text: string): string {
  const caption = text.trim();
  return /^(?:https?:|blob:|file:|data:)\S+$/i.test(caption) ? '' : caption;
}

export interface TextEdit {
  from: number;
  to: number;
  insert: string;
}

/**
 * What an upload resolved to. `url` is always usable on this origin; `path` is set
 * only for a repo-mode upload (a space that keeps its images in the repository):
 * the file's path relative to the space's content root, e.g. `assets/x.png`.
 */
export interface UploadedAsset {
  url: string;
  path?: string;
}

/** Uploads a file and resolves to the URL the server assigned it (a bare string, or the richer {url, path?}). */
export type AssetUploader = (space: string, file: File, pageId?: string) => Promise<string | UploadedAsset>;

/** The server refused an upload that named no page (`page_required`): the tab is older than the server. */
export class PageRequiredError extends Error {}

/** What to tell the writer about a failed upload: the server's "reload the page" where that is what it said. */
export const uploadFailure = (error: unknown, name: string): string => (error instanceof PageRequiredError ? t('upload.reload') : t('upload.failed', { name }));

/* ----------------------------------------------------------------- pure -- */

export function placeholderFor(filename: string): string {
  return `![${t('upload.placeholder', { name: filename })}]()`;
}

/** Filename without its extension, made safe to sit inside `![...]`. */
export function altTextFor(filename: string): string {
  const base = filename.replace(/\.[^./\\]+$/, '');
  return sanitizeLabel(base) || sanitizeLabel(filename) || 'image';
}

export function linkTextFor(filename: string): string {
  return sanitizeLabel(filename) || 'file';
}

function sanitizeLabel(text: string): string {
  return text.replace(/[[\]\r\n]/g, ' ').replace(/\s+/g, ' ').trim();
}

/**
 * The link target to write into the page for an uploaded file. A store-mode
 * upload (no `path`) keeps the server's URL exactly as it came back. A repo-mode
 * upload is written as a link RELATIVE to the page (`../assets/x.png` for a page
 * at `guides/setup.md`), so the image also renders on GitHub and travels with
 * the docs; Folio resolves such links back to /files/<space>/... itself.
 */
export function assetLinkTarget(uploaded: string | UploadedAsset, pagePath: string): string {
  if (typeof uploaded === 'string') return uploaded;
  if (!uploaded.path) return uploaded.url;
  return formatLinkTarget(relativePath(pagePath, uploaded.path));
}

/** The link target comes back ready to use (see assetLinkTarget); never rewrite it. */
export function markdownFor(filename: string, url: string, isImage: boolean): string {
  return isImage ? `![${altTextFor(filename)}](${url})` : `[${linkTextFor(filename)}](${url})`;
}

/**
 * Put `text` on a line of its own, adding only the newlines that are missing,
 * so an inserted image can be picked up as a block by live mode.
 */
export function lineInsertEdit(line: { from: number; text: string }, pos: number, text: string): TextEdit {
  const offset = pos - line.from;
  const before = line.text.slice(0, offset);
  const after = line.text.slice(offset);
  return {
    from: pos,
    to: pos,
    insert: `${before.trim() === '' ? '' : '\n'}${text}${after.trim() === '' ? '' : '\n'}`,
  };
}

/**
 * Find the placeholder again and swap it for the final markdown (or for nothing,
 * when the upload failed). `hint` is where it was inserted; the search falls back
 * to the whole document because edits above it may have moved it earlier.
 * Returns null when the placeholder is gone — the author deleted it, so the
 * upload result is simply dropped.
 */
export function replacePlaceholderEdit(
  text: string,
  placeholder: string,
  replacement: string,
  hint = 0,
): TextEdit | null {
  if (!placeholder) return null;
  let index = text.indexOf(placeholder, Math.max(0, hint));
  if (index < 0) index = text.indexOf(placeholder);
  if (index < 0) return null;
  return { from: index, to: index + placeholder.length, insert: replacement };
}

/** Replace a rich-paste image marker after its data URL has been uploaded. */
export function replaceClipboardImageEdit(text: string, marker: string, url: string): TextEdit | null {
  if (!marker) return null;
  const at = text.indexOf(marker);
  if (at < 0) return null;
  if (url) return { from: at, to: at + marker.length, insert: url };

  // Failed upload: remove the whole markdown image rather than leaving a
  // broken custom-scheme URL in the page. The marker is unique and generated
  // by us, so the nearest `![` / following `)` is the exact image token.
  const from = text.lastIndexOf('![', at);
  const to = text.indexOf(')', at + marker.length);
  if (from < 0 || to < 0) return { from: at, to: at + marker.length, insert: '' };
  return { from, to: to + 1, insert: '' };
}

export function isImageFile(file: File): boolean {
  return file.type.startsWith('image/');
}
