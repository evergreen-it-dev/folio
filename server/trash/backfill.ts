/**
 * Trash round, spec item 3: best-effort backfill of a PRE-EXISTING
 * data/.trash/** into `trash_items` at boot. Every deletion before this
 * round moved files into data/.trash without recording anything, so the
 * owner's already-deleted pages must show up in the new trash UI too.
 *
 * Everything here is reconstruction from the on-disk layout deletePage has
 * always produced (`<stamp>/<space>/<path-inside-space>`):
 *   - deleted_at — parsed back out of the stamp directory's name (an ISO
 *     timestamp with ':' and '.' replaced by '-'), falling back to the
 *     directory's mtime;
 *   - page_id — frontmatter `id:` for docs/tables, the leading
 *     `<!-- folio-id: … -->` comment for boards (storage.extractBoardId,
 *     the same reader scanSpace uses);
 *   - title — first H1, else the filename;
 *   - deleted_by — always null (nobody recorded who);
 *   - payload — always null: there is no membership snapshot to
 *     reconstruct for a pre-round space deletion, so restoring one brings
 *     the files back but memberships must be re-granted by hand.
 *
 * Which node inside `<stamp>/<space>/` was THE deleted target is inferred:
 * deletePage mkdir's only the parent chain of the target, so a single-page
 * deletion is a strict single-child chain down to one file, while a
 * directory deletion ends at a directory holding several entries (or an
 * index.md). Genuinely ambiguous layouts (a deleted directory whose entire
 * content was one file) are recorded as the deeper node — restoring it
 * recreates the identical files either way. A whole-space deletion is
 * recognized by content sitting directly under `<stamp>/<space>/` (its
 * index.md, a `.git` directory, or multiple top-level entries). A leaf page
 * next to a directory of its stem is that leaf with its children, one item.
 * A `<stamp>/<space>/` any row already owns is skipped whole, and so is a
 * page whose own space was deleted after it (a row or an on-disk stamp) when a
 * newer live space of that slug exists. A live space's created_at alone is
 * not evidence: a database loss or re-registration resets it to now().
 *
 * Best-effort by spec: any unparseable/garbage stamp directory is logged
 * and skipped, never fatal. Idempotent across restarts via the UNIQUE
 * trash_path + ON CONFLICT DO NOTHING.
 */
import * as fs from 'node:fs/promises';
import * as path from 'node:path';
import type { Dirent } from 'node:fs';
import * as matterNS from 'gray-matter';
import { extractBoardId, extractH1, relPathStem } from '../storage.js';
import { officeFormat } from '../../shared/contracts.js';
import { isDirIndexName } from '../../shared/mdx.js';
import { artifactStem, isArtifactDirName } from '../artifact/manifest.js';
import { query, queryOne } from '../db/pool.js';
import { getTrashRoot } from './paths.js';

// Same CJS interop fallback storage.ts documents for gray-matter.
const matter = (typeof matterNS === 'function' ? matterNS : (matterNS as unknown as { default: typeof matterNS }).default) as typeof matterNS;

const STAMP_RE = /^(\d{4}-\d{2}-\d{2})T(\d{2})-(\d{2})-(\d{2})-(\d{3})Z$/;

function parseStamp(name: string): Date | null {
  const m = STAMP_RE.exec(name);
  if (!m) return null;
  const date = new Date(`${m[1]}T${m[2]}:${m[3]}:${m[4]}.${m[5]}Z`);
  return Number.isNaN(date.getTime()) ? null : date;
}

function humanizeSlug(slug: string): string {
  return slug.replace(/[-_]+/g, ' ').replace(/\b\w/g, (c) => c.toUpperCase());
}

function visibleOf(dirents: Dirent[]): Dirent[] {
  // Dotfiles (.DS_Store and friends) were never pages and must not skew the
  // single-child-chain detection below.
  return dirents.filter((d) => !d.name.startsWith('.'));
}

async function listVisible(dir: string): Promise<Dirent[]> {
  return visibleOf(await fs.readdir(dir, { withFileTypes: true }));
}

/** Counts page FILES (md incl. .table.md, .excalidraw.svg) in a subtree — same skip rules as scanSpace (assets/, dotfiles). */
async function countPageFiles(absDir: string): Promise<number> {
  let count = 0;
  let dirents: Dirent[];
  try {
    dirents = await listVisible(absDir);
  } catch {
    return 0;
  }
  for (const d of dirents) {
    if (d.name === 'assets') continue;
    const abs = path.join(absDir, d.name);
    if (d.isDirectory()) {
      count += await countPageFiles(abs);
    } else if (d.isFile()) {
      const lower = d.name.toLowerCase();
      if (lower.endsWith('.md') || lower.endsWith('.mdx') || lower.endsWith('.excalidraw.svg') || lower.endsWith('.pdf') || officeFormat(lower)) count++;
    }
  }
  return count;
}

interface DetectedTarget {
  /** '' when the space dir itself is the target (kind space). */
  relInside: string;
  shape: 'space' | 'folder' | 'file' | 'artifact';
  /** A leaf pair's children directory, relative to the space dir; never a symlink (its pages are counted). */
  childDir?: string;
}

/** The page kind of a leaf page file name, from the same extension table fieldsForFile records; null for anything else. */
function leafKindOf(name: string): 'doc' | 'board' | 'table' | 'pdf' | 'office' | 'form' | 'canvas' | 'base' | null {
  const lower = name.toLowerCase();
  if (lower.endsWith('.excalidraw.svg')) return 'board';
  if (lower.endsWith('.table.md')) return 'table';
  if (lower.endsWith('.form.md')) return 'form';
  if (lower.endsWith('.md') || lower.endsWith('.mdx')) return 'doc';
  if (lower.endsWith('.pdf')) return 'pdf';
  if (officeFormat(lower)) return 'office';
  if (lower.endsWith('.canvas')) return 'canvas';
  if (lower.endsWith('.base')) return 'base';
  return null;
}

/**
 * A leaf page plus the same-named children directory deletePage moved along
 * with it (relPathStem): one item, not a folder. deletePage follows a symlinked
 * children directory and moves the link, so a link pairs too (never read).
 */
function leafPair(rawEntries: Dirent[], relPrefix: string): DetectedTarget | null {
  // Raw listing, dotfiles included: deletePage leaves the pair alone, so a `.obsidian/` beside it means a whole space.
  const entries = visibleOf(rawEntries);
  if (rawEntries.length !== 2 || entries.length !== 2) return null;
  for (const [leaf, dir] of [entries, [...entries].reverse()]) {
    if (!dir.isDirectory() && !dir.isSymbolicLink()) continue;
    const childDir = dir.isDirectory() ? `${relPrefix}${dir.name}` : undefined;
    if (leaf.isFile() && !isDirIndexName(leaf.name)) {
      const kind = leafKindOf(leaf.name);
      if (kind && relPathStem(leaf.name, kind) === dir.name) return { relInside: `${relPrefix}${leaf.name}`, shape: 'file', childDir };
    } else if (leaf.isDirectory() && isArtifactDirName(leaf.name) && artifactStem(leaf.name) === dir.name) {
      return { relInside: `${relPrefix}${leaf.name}`, shape: 'artifact', childDir };
    }
  }
  return null;
}

async function isRealDirectory(p: string): Promise<boolean> {
  return (await fs.lstat(p).catch(() => null))?.isDirectory() ?? false;
}

async function detectTarget(spaceDirAbs: string): Promise<DetectedTarget | null> {
  // deleteSpace moves the whole repo, .git included: a space whatever its layout (listVisible hides .git).
  if (await isRealDirectory(path.join(spaceDirAbs, '.git'))) return { relInside: '', shape: 'space' };
  const rawTop = await fs.readdir(spaceDirAbs, { withFileTypes: true });
  const top = visibleOf(rawTop);
  if (top.length === 0) return null;
  if (top.some((d) => d.isFile() && isDirIndexName(d.name))) return { relInside: '', shape: 'space' };
  const topPair = leafPair(rawTop, '');
  if (topPair) return topPair;
  if (top.length > 1) {
    return { relInside: '', shape: 'space' }; // content sits directly at the space level -> the whole content root moved here
  }
  const only = top[0];
  if (only.isFile()) return { relInside: only.name, shape: 'file' };
  // A symlink is never a directory here: following it would read outside the trash.
  if (!only.isDirectory()) return null;
  // An artifact bundle is one page however many files it holds.
  if (isArtifactDirName(only.name)) return { relInside: only.name, shape: 'artifact' };

  // Single-directory chain: descend until the deleted node reveals itself.
  let rel = only.name;
  let cur = path.join(spaceDirAbs, only.name);
  for (;;) {
    const rawEntries = await fs.readdir(cur, { withFileTypes: true });
    const entries = visibleOf(rawEntries);
    if (entries.length === 0) return { relInside: rel, shape: 'folder' }; // empty dir was the target
    if (entries.some((d) => d.isFile() && isDirIndexName(d.name))) return { relInside: rel, shape: 'folder' };
    const pair = leafPair(rawEntries, `${rel}/`);
    if (pair) return pair;
    if (entries.length > 1) return { relInside: rel, shape: 'folder' };
    const child = entries[0];
    if (child.isFile()) return { relInside: `${rel}/${child.name}`, shape: 'file' };
    if (!child.isDirectory()) return { relInside: rel, shape: 'folder' }; // a symlink: never followed
    if (isArtifactDirName(child.name)) return { relInside: `${rel}/${child.name}`, shape: 'artifact' };
    rel = `${rel}/${child.name}`;
    cur = path.join(cur, child.name);
  }
}

/**
 * Times of every whole-space deletion of `slug` that is known: a kind='space' trash row, or a
 * `<stamp>/<slug>` on disk laid out as a whole space (a legacy entry has no row, its stamp is
 * its deletion time). Cached per slug for one backfill run.
 */
async function spaceDeletionTimes(rootDir: string, stampDirs: Dirent[], slug: string, cache: Map<string, Date[]>): Promise<Date[]> {
  const cached = cache.get(slug);
  if (cached) return cached;
  const times: Date[] = [];
  const rows = await query<{ deleted_at: Date }>(`SELECT deleted_at FROM trash_items WHERE space_slug = $1 AND kind = 'space'`, [slug]);
  for (const row of rows) times.push(row.deleted_at);
  for (const stampDir of stampDirs) {
    const spaceAbs = path.join(rootDir, stampDir.name, slug);
    if (!(await isRealDirectory(spaceAbs))) continue;
    try {
      if ((await detectTarget(spaceAbs))?.shape !== 'space') continue;
      times.push(parseStamp(stampDir.name) ?? (await fs.stat(path.join(rootDir, stampDir.name))).mtime);
    } catch {
      // unreadable layout: not a known space deletion
    }
  }
  cache.set(slug, times);
  return times;
}

/** The first whole-space deletion of `slug` after the page's deletion and not after the live space's creation, or null. */
async function spaceDeletionBetween(rootDir: string, stampDirs: Dirent[], slug: string, pageDeletedAt: Date, liveCreatedAt: Date, cache: Map<string, Date[]>): Promise<Date | null> {
  const times = await spaceDeletionTimes(rootDir, stampDirs, slug, cache);
  return times.filter((t) => t > pageDeletedAt && t <= liveCreatedAt).sort((x, y) => x.getTime() - y.getTime())[0] ?? null;
}

interface BackfillFields {
  pageId: string | null;
  kind: 'doc' | 'board' | 'table' | 'pdf' | 'office' | 'form' | 'canvas' | 'base' | 'artifact' | 'folder' | 'space';
  title: string;
  childrenCount: number;
}

/** id + title of a doc/table file, tolerant of broken YAML/garbage (null id / filename title, never a throw). */
async function readDocIdTitle(absFile: string, stem: string): Promise<{ id: string | null; title: string }> {
  let raw: string;
  try {
    raw = await fs.readFile(absFile, 'utf8');
  } catch {
    return { id: null, title: stem };
  }
  try {
    const parsed = matter(raw);
    const id = typeof parsed.data.id === 'string' && parsed.data.id ? parsed.data.id : null;
    return { id, title: extractH1(parsed.content) ?? stem };
  } catch {
    return { id: null, title: extractH1(raw) ?? stem };
  }
}

async function fieldsForFile(absFile: string, relInside: string): Promise<BackfillFields | null> {
  const base = path.basename(relInside);
  const kind = leafKindOf(base);
  if (!kind) return null; // not a page file — nothing to record
  const stem = relPathStem(base, kind);
  if (kind === 'board') {
    let id: string | null = null;
    try {
      id = extractBoardId(await fs.readFile(absFile, 'utf8'));
    } catch {
      id = null;
    }
    return { pageId: id, kind, title: stem, childrenCount: 0 };
  }
  if (kind === 'table' || kind === 'form' || kind === 'doc') {
    // A form's title lives in frontmatter `title:`, not an H1: it degrades to
    // the filename stem, acceptable for this rare boot-recovery path (the id,
    // the part that matters for restore, is still read correctly).
    const { id, title } = await readDocIdTitle(absFile, stem);
    return { pageId: id, kind, title, childrenCount: 0 };
  }
  // pdf, office, canvas, base: no id in the file (storage.ts "Binary page files"; never written by Folio).
  return { pageId: null, kind, title: stem, childrenCount: 0 };
}

async function fieldsForDir(absDir: string, fallbackTitle: string, shape: 'folder' | 'space'): Promise<BackfillFields> {
  let indexId: string | null = null;
  let title = fallbackTitle;
  let hasIndex = false;
  for (const name of ['index.md', 'index.mdx', 'README.md', 'README.mdx']) {
    // lstat, not access: a symlinked index would be read from outside the trash.
    if (!(await fs.lstat(path.join(absDir, name)).catch(() => null))?.isFile()) continue;
    hasIndex = true;
    const read = await readDocIdTitle(path.join(absDir, name), fallbackTitle);
    indexId = read.id;
    title = read.title;
    break;
  }
  const pages = await countPageFiles(absDir);
  return { pageId: indexId, kind: shape, title, childrenCount: Math.max(0, pages - (hasIndex ? 1 : 0)) };
}

/**
 * Scans `rootDir` (default: the real data/.trash) and records every
 * not-yet-known deletion. Returns counts for logging/tests. Never throws
 * for content-level garbage; only a totally unreadable root surfaces as 0s.
 */
export async function backfillTrashFromDisk(rootDir = getTrashRoot()): Promise<{ scanned: number; recorded: number }> {
  let stampDirs: Dirent[];
  try {
    stampDirs = (await fs.readdir(rootDir, { withFileTypes: true })).filter((d) => d.isDirectory());
  } catch {
    return { scanned: 0, recorded: 0 }; // no data/.trash at all — nothing ever deleted
  }

  let scanned = 0;
  let recorded = 0;
  const spaceDeletions = new Map<string, Date[]>();
  for (const stampDir of stampDirs) {
    const stampAbs = path.join(rootDir, stampDir.name);
    let deletedAt = parseStamp(stampDir.name);
    try {
      if (!deletedAt) deletedAt = (await fs.stat(stampAbs)).mtime;
      const spaceDirs = (await listVisible(stampAbs)).filter((d) => d.isDirectory());
      for (const spaceDir of spaceDirs) {
        scanned++;
        try {
          // One deletion per <stamp>/<space>: any row under it owns it whole (starts_with, as LIKE reads `_` and `%` as wildcards).
          const prefix = `${stampDir.name}/${spaceDir.name}`;
          const owned = await query(`SELECT 1 FROM trash_items WHERE trash_path = $1 OR starts_with(trash_path, $1 || '/') LIMIT 1`, [prefix]);
          if (owned.length > 0) continue;
          const spaceAbs = path.join(stampAbs, spaceDir.name);
          const target = await detectTarget(spaceAbs);
          if (!target) continue;

          const targetAbs = target.relInside ? path.join(spaceAbs, target.relInside) : spaceAbs;
          let fields: BackfillFields | null;
          if (target.shape === 'file') {
            fields = await fieldsForFile(targetAbs, target.relInside);
          } else if (target.shape === 'artifact') {
            // An artifact bundle carries no id in its files (the id lived in the index only).
            fields = { pageId: null, kind: 'artifact', title: artifactStem(target.relInside), childrenCount: 0 };
          } else if (target.shape === 'folder') {
            fields = await fieldsForDir(targetAbs, humanizeSlug(path.basename(target.relInside)), 'folder');
          } else {
            fields = await fieldsForDir(targetAbs, humanizeSlug(spaceDir.name), 'space');
          }
          if (!fields) continue;
          // A page whose own space was deleted after the page, with a live space of that slug created since, belongs to the deleted space: a row of the live space's trash would hand its admins another space's pages (a kind 'space' row stays hidden from them and restores as -restored). The signal is that space deletion, not the live space's created_at alone: a database loss or a re-registration resets created_at to now() without any such deletion, and those entries must come back.
          if (fields.kind !== 'space') {
            const live = await queryOne<{ created_at: Date }>('SELECT created_at FROM spaces WHERE slug = $1', [spaceDir.name]);
            if (live) {
              const spaceDeletedAt = await spaceDeletionBetween(rootDir, stampDirs, spaceDir.name, deletedAt, live.created_at, spaceDeletions);
              if (spaceDeletedAt) {
                // eslint-disable-next-line no-console
                console.warn(`[trash] backfill: skipping ${prefix}: its space "${spaceDir.name}" was deleted at ${spaceDeletedAt.toISOString()} and a newer space of that name exists; the files stay on disk`);
                continue;
              }
            }
          }
          // Same count as deletePage's for a leaf that took its children directory along.
          if (target.childDir) fields.childrenCount = await countPageFiles(path.join(spaceAbs, target.childDir));

          const trashPath = target.relInside ? `${stampDir.name}/${spaceDir.name}/${target.relInside}` : `${stampDir.name}/${spaceDir.name}`;
          // For kind='space' the contract's pageId is the slug; a file/folder
          // with no recoverable id gets a synthetic one — it only serves as a
          // stable reference until restore, when scanSpace re-reads the real
          // ids from the files themselves.
          const pageId = fields.kind === 'space' ? spaceDir.name : (fields.pageId ?? `trash-${stampDir.name}-${spaceDir.name}`.slice(0, 60));
          const inserted = await query<{ id: string }>(
            `INSERT INTO trash_items (space_slug, page_id, kind, orig_path, title, deleted_by, deleted_at, trash_path, children_count, payload)
             VALUES ($1,$2,$3,$4,$5,NULL,$6,$7,$8,NULL)
             ON CONFLICT (trash_path) DO NOTHING
             RETURNING id`,
            [spaceDir.name, pageId, fields.kind, target.relInside, fields.title, deletedAt, trashPath, fields.childrenCount],
          );
          recorded += inserted.length;
        } catch (err) {
          // eslint-disable-next-line no-console
          console.error(`[trash] backfill: skipping ${stampDir.name}/${spaceDir.name}:`, err);
        }
      }
    } catch (err) {
      // eslint-disable-next-line no-console
      console.error(`[trash] backfill: skipping stamp dir ${stampDir.name}:`, err);
    }
  }
  if (recorded > 0) {
    // eslint-disable-next-line no-console
    console.log(`[trash] backfill: recorded ${recorded} pre-existing deletion(s) from ${rootDir}`);
  }
  return { scanned, recorded };
}
