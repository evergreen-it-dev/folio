/**
 * Property sidecars (15.10.2026, owner's decision): the properties of a page
 * whose file cannot hold front matter — a board (`.excalidraw.svg`), a PDF, an
 * Office file — live in a YAML file under the space's `.folio/` folder (at the
 * content root, the folder the site/PDF settings and `properties.json` use),
 * mirroring the page's path:
 *
 *   docs/report.pdf            ->  .folio/docs/report.pdf.props.yaml
 *   boards/flow.excalidraw.svg ->  .folio/boards/flow.excalidraw.svg.props.yaml
 *
 * The file is a plain YAML mapping with the same value model as front matter
 * (it is read and edited by the very same code: server/frontmatter.ts, over
 * the text wrapped in `---` lines, so an edit keeps every other byte — key
 * order, comments, quoting). It exists only while the page has a property:
 * the first one creates it, removing the last one deletes it.
 *
 * This module is the file-system half, relative to a content root (no space
 * lookups, no commits): paths, reading, the text edit, and the moves a page's
 * rename / move / delete / copy / restore make (storage.ts and trash). The
 * write with its commit is properties.ts (spaceAppearance.ts writeFolioFile).
 * Never through a symlink; `.folio/` and every folder under it must be real
 * directories. Sidecars are never pages and never files of the files index
 * (the scan skips dot folders).
 */
import path from 'node:path';
import { rethrowRefusal, unlessRefused } from './cluster/spaceContext.js';
import * as spaceFs from './cluster/spaceFs.js';
import { readRepoTextFile, removeRepoPath, repairIfStaleLateWrite, writeFileAtomic } from './cluster/spaceFs.js';
import type { PageKind } from '../shared/contracts.js';
import { readFrontmatterBlock, writeFrontmatterKeys, type FrontmatterKeyEdit } from './frontmatter.js';
import { assertInsideOwnRepo } from './repoBoundary.js';
import { HttpError } from './errors.js';

export const SIDECAR_DIR = '.folio';
export const SIDECAR_SUFFIX = '.props.yaml';
/** A sidecar larger than this is not read (shown as unreadable, read-only). */
export const SIDECAR_MAX_BYTES = 256 * 1024;

const SIDECAR_KINDS: ReadonlySet<PageKind> = new Set<PageKind>(['board', 'pdf', 'office', 'canvas', 'base']);

/** Pages whose properties live in a sidecar. */
export function usesSidecar(kind: PageKind): boolean {
  return SIDECAR_KINDS.has(kind);
}

/** True for a page path that cannot name a sidecar safely. */
function unsafeRel(rel: string): boolean {
  return rel === '' || rel.startsWith('/') || rel.split('/').some((part) => part === '' || part === '.' || part === '..');
}

/** `docs/report.pdf` -> `.folio/docs/report.pdf.props.yaml` (content-root relative, POSIX). */
export function sidecarRelPath(pageRelPath: string): string {
  return `${SIDECAR_DIR}/${pageRelPath}${SIDECAR_SUFFIX}`;
}

/** `.folio/docs/report.pdf.props.yaml` -> `docs/report.pdf`; null for anything else. */
export function pageRelOfSidecar(sidecarRel: string): string | null {
  if (!sidecarRel.startsWith(`${SIDECAR_DIR}/`) || !sidecarRel.endsWith(SIDECAR_SUFFIX)) return null;
  const rel = sidecarRel.slice(SIDECAR_DIR.length + 1, -SIDECAR_SUFFIX.length);
  return unsafeRel(rel) ? null : rel;
}

function absOf(contentRoot: string, rel: string): string {
  return path.join(contentRoot, ...rel.split('/'));
}

const isMissingFsErr = (err: unknown): boolean => {
  const code = (err as NodeJS.ErrnoException | null)?.code;
  return code === 'ENOENT' || code === 'ENOTDIR';
};

/** Every directory from `.folio` down to `relDir` is a real directory (true when one is missing: nothing to read, mkdir makes real ones). */
async function dirsAreSafe(contentRoot: string, relDir: string, onReadError?: () => void): Promise<boolean> {
  // lstat below sees links under the content root, not a content root that is one itself.
  try {
    await assertInsideOwnRepo(path.join(contentRoot, relDir));
  } catch (err) {
    rethrowRefusal(err);
    if (!(err instanceof HttpError)) onReadError?.();
    return false;
  }
  let abs = contentRoot;
  for (const part of relDir.split('/')) {
    abs = path.join(abs, part);
    try {
      const st = await spaceFs.lstat(abs);
      if (st.isSymbolicLink() || !st.isDirectory()) return false;
    } catch (err) {
      if (isMissingFsErr(err)) return true;
      rethrowRefusal(err); // the client asks again; "no properties" would be a wrong answer
      onReadError?.();
      return false;
    }
  }
  return true;
}

/** mkdir -p of `relDir` under the content root, refusing a symlink or a file on the way. */
export async function ensureSidecarDirs(contentRoot: string, relDir: string): Promise<void> {
  if (!(await dirsAreSafe(contentRoot, relDir))) throw new Error(`${relDir} is not a directory in the repository`);
  await spaceFs.mkdir(absOf(contentRoot, relDir), { recursive: true });
}

/** The sidecar's text, or null (none, too big, a symlink, under a symlinked folder). */
export async function readSidecarText(contentRoot: string, pageRelPath: string, onReadError?: () => void): Promise<string | null> {
  if (unsafeRel(pageRelPath)) return null;
  const rel = sidecarRelPath(pageRelPath);
  if (!(await dirsAreSafe(contentRoot, path.posix.dirname(rel), onReadError))) return null;
  const abs = absOf(contentRoot, rel);
  // Repair stale late-writes (including a stale unlink or oversized write) before lstat, and let DB/lease errors propagate.
  await repairIfStaleLateWrite(abs);
  let st;
  try {
    st = await spaceFs.lstat(abs);
  } catch (err) {
    const code = (err as NodeJS.ErrnoException | null)?.code;
    if (code === 'ENOENT' || code === 'ENOTDIR') return null;
    throw err;
  }
  if (!st.isFile() || st.size > SIDECAR_MAX_BYTES) return null;
  try {
    return await readRepoTextFile(abs);
  } catch (err) {
    const code = (err as NodeJS.ErrnoException | null)?.code;
    if (code === 'ENOENT' || code === 'ENOTDIR' || code === 'EISDIR') return null;
    throw err;
  }
}

/** A line YAML would read as a document marker: the text cannot be wrapped as a front matter block. */
const DOCUMENT_MARKER_RE = /^(?:---|\.\.\.)[ \t]*\r?$/m;

/** The sidecar text as a front matter block (`---` lines around it), for the front matter editors. */
export function wrapSidecar(text: string): string {
  const body = text === '' || text.endsWith('\n') ? text : `${text}\n`;
  return `---\n${body}---\n`;
}

/** wrapSidecar undone. */
export function unwrapSidecar(raw: string): string {
  if (raw === '') return '';
  const open = /^---[ \t]*\r?\n/.exec(raw);
  const close = /(?:^|\n)---[ \t]*\r?\n?$/.exec(raw);
  if (!open || !close) throw new Error('internal: sidecar edit lost its delimiters');
  return raw.slice(open[0].length, close.index + (close[0].startsWith('\n') ? 1 : 0));
}

export interface SidecarData {
  /** The mapping ({} for an empty or missing file, and for one that cannot be read). */
  data: Record<string, unknown>;
  parseable: boolean;
}

/** The sidecar text as a mapping. Not a YAML mapping (a list, a scalar, a second document) -> unparseable. */
export function parseSidecar(text: string | null): SidecarData {
  if (text === null || text.trim() === '') return { data: {}, parseable: true };
  if (DOCUMENT_MARKER_RE.test(text)) return { data: {}, parseable: false };
  const block = readFrontmatterBlock(wrapSidecar(text));
  if (!block.parseable) return { data: {}, parseable: false };
  const data = block.data as unknown;
  if (!data || typeof data !== 'object' || Array.isArray(data)) return { data: {}, parseable: false };
  return { data: data as Record<string, unknown>, parseable: true };
}

/**
 * The sidecar text after `edits` (writeFrontmatterKeys rules: untouched keys
 * keep their bytes, a new key is appended, a removed key loses its lines).
 * '' when nothing is left — the caller deletes the file then.
 */
export function editSidecarText(text: string | null, edits: ReadonlyMap<string, FrontmatterKeyEdit>): string {
  const current = text ?? '';
  const out = unwrapSidecar(writeFrontmatterKeys(wrapSidecar(current), edits));
  // A file left with nothing but blank lines (and no comment) has nothing to keep.
  return out.trim() === '' ? '' : out;
}

/** Removes empty folders from `relDir` up to (not including) `.folio`. */
async function pruneEmptyDirs(contentRoot: string, relDir: string): Promise<void> {
  let dir = relDir;
  while (dir.startsWith(`${SIDECAR_DIR}/`)) {
    try {
      await spaceFs.rmdir(absOf(contentRoot, dir));
    } catch (err) {
      rethrowRefusal(err);
      return; // not empty (or gone): stop
    }
    dir = path.posix.dirname(dir);
  }
}

/** Writes (or with null / '' deletes) one sidecar, without a commit — for callers that commit it with other files. Returns the content-root-relative path. */
export async function putSidecarText(contentRoot: string, pageRelPath: string, text: string | null): Promise<string> {
  if (unsafeRel(pageRelPath)) throw new Error(`invalid page path: ${pageRelPath}`);
  const rel = sidecarRelPath(pageRelPath);
  const abs = absOf(contentRoot, rel);
  if (text === null || text === '') {
    const st = await spaceFs.lstat(abs).catch(unlessRefused(null));
    if (st && (st.isFile() || st.isSymbolicLink())) await removeRepoPath(abs);
    await pruneEmptyDirs(contentRoot, path.posix.dirname(rel));
    return rel;
  }
  await ensureSidecarDirs(contentRoot, path.posix.dirname(rel));
  const st = await spaceFs.lstat(abs).catch(unlessRefused(null));
  if (st?.isSymbolicLink()) await removeRepoPath(abs);
  await writeFileAtomic(abs, text);
  return rel;
}

/** Every sidecar of the content root: page path -> text (unreadable ones are left out; `onReadError` is called on non-ENOENT read errors). */
export async function listSidecars(contentRoot: string, onReadError?: () => void): Promise<Map<string, string>> {
  const out = new Map<string, string>();
  const root = absOf(contentRoot, SIDECAR_DIR);
  if (!(await dirsAreSafe(contentRoot, SIDECAR_DIR, onReadError))) return out;
  async function walk(absDir: string, relDir: string): Promise<void> {
    let dirents;
    try {
      dirents = await spaceFs.readdir(absDir, { withFileTypes: true });
    } catch (err) {
      rethrowRefusal(err);
      if (!isMissingFsErr(err)) onReadError?.();
      return;
    }
    for (const dirent of dirents) {
      const rel = `${relDir}/${dirent.name}`;
      if (dirent.isDirectory()) {
        await walk(path.join(absDir, dirent.name), rel);
        continue;
      }
      if (!dirent.isFile() || !dirent.name.endsWith(SIDECAR_SUFFIX)) continue;
      const pageRel = pageRelOfSidecar(rel);
      if (!pageRel) continue;
      const abs = path.join(absDir, dirent.name);
      // Repair before lstat and let DB/lease errors propagate; isolate per-file FS read errors so one unreadable sidecar never drops the rest.
      await repairIfStaleLateWrite(abs);
      let st;
      try {
        st = await spaceFs.lstat(abs);
      } catch (err) {
        rethrowRefusal(err);
        if (!isMissingFsErr(err)) onReadError?.();
        continue;
      }
      if (!st.isFile() || st.size > SIDECAR_MAX_BYTES) continue;
      const text = await readRepoTextFile(abs).catch((err) => {
        if (['ENOENT', 'EISDIR', 'ENOTDIR', 'EACCES', 'EPERM', 'EIO'].includes(err?.code)) {
          if (!isMissingFsErr(err)) onReadError?.();
          return null;
        }
        throw err;
      });
      if (text !== null) out.set(pageRel, text);
    }
  }
  await walk(root, SIDECAR_DIR);
  return out;
}

/** The sidecars of one page path (`dir` false) or of every page under a folder (`dir` true): page path -> text. */
export async function sidecarsUnder(contentRoot: string, rel: string, dir: boolean): Promise<Map<string, string>> {
  if (unsafeRel(rel)) return new Map();
  if (!dir) {
    const text = await readSidecarText(contentRoot, rel);
    return text === null ? new Map() : new Map([[rel, text]]);
  }
  const all = await listSidecars(contentRoot);
  return new Map([...all].filter(([pageRel]) => pageRel.startsWith(`${rel}/`)));
}

/**
 * The sidecars follow a page (or a folder of pages) that moved from `fromRel`
 * to `toRel` on disk: each one is moved to the new path (an existing sidecar
 * there is replaced — it described a file that is not there any more).
 * Best effort per file: one that cannot move is logged and left. Returns the
 * content-root-relative paths touched (old and new), for a commit.
 */
export async function moveSidecars(contentRoot: string, fromRel: string, toRel: string, dir: boolean): Promise<string[]> {
  if (fromRel === toRel || unsafeRel(fromRel) || unsafeRel(toRel)) return [];
  const touched: string[] = [];
  for (const [pageRel, text] of await sidecarsUnder(contentRoot, fromRel, dir)) {
    const target = dir ? `${toRel}${pageRel.slice(fromRel.length)}` : toRel;
    try {
      touched.push(await putSidecarText(contentRoot, target, text));
      touched.push(await putSidecarText(contentRoot, pageRel, null));
    } catch (err) {
      // eslint-disable-next-line no-console
      console.error(`[props] could not move the properties of ${pageRel} to ${target}:`, err);
    }
  }
  return touched;
}

/** Copies the sidecar of a page at `fromRel` (content root `fromRoot`) to `toRel` under `toRoot` (a copy of the page; another space allowed). Best effort. */
export async function copySidecar(fromRoot: string, fromRel: string, toRoot: string, toRel: string): Promise<void> {
  if (unsafeRel(fromRel) || unsafeRel(toRel)) return;
  const text = await readSidecarText(fromRoot, fromRel);
  if (text === null) return;
  await putSidecarText(toRoot, toRel, text).catch((err) => {
    // eslint-disable-next-line no-console
    console.error(`[props] could not copy the properties of ${fromRel} to ${toRel}:`, err);
  });
}

/** Deletes exactly the sidecars a trash item saved (never one read again here: a sidecar that failed the first read was not saved). Best effort per file. */
export async function removeSidecars(contentRoot: string, saved: Array<{ path: string }>): Promise<void> {
  for (const { path: pageRel } of saved) {
    try {
      await putSidecarText(contentRoot, pageRel, null);
    } catch (err) {
      // eslint-disable-next-line no-console
      console.error(`[props] could not remove the properties of ${pageRel}:`, err);
    }
  }
}
