import { AsyncLocalStorage } from 'node:async_hooks';
import { createHash, randomInt } from 'node:crypto';
/**
 * File storage + PostgreSQL-backed page index for Folio (round 4 PG core;
 * round 3 git-native layout; round 5 folder/readme/icon/cover bits).
 *
 * Content root moved from data/spaces/<slug> (round 1/2) to
 * data/repos/<slug>/<rootPath> (round 3) — a git clone (or `git init`'d
 * empty repo) per space, git-native. This module still owns all filesystem
 * I/O for page content; the index (id -> meta, space -> tree) lives in the
 * `pages_index` table, safe to drop and rebuild from a scan. Structural
 * mutations run under a per-space Redis advisory lock (server/db/redis.ts).
 *
 * Tree/rendering (round 3): a directory WITH index.md renders as before;
 * WITHOUT index.md but WITH README.md, the README *is* the directory's page
 * (kind doc); with neither, it's a synthetic, unpersisted 'folder' node
 * (id `dir:<relpath>`) — see getTree(). `_templates/` is excluded from the
 * tree (round 5) but still indexed/searchable and reachable via
 * listTemplates().
 */
import * as path from 'node:path';
import { fileURLToPath } from 'node:url';
import { DatabaseError, type PoolClient } from 'pg';
import { matter, type FrontMatterFile } from '../shared/frontMatter.js';
import { ulid } from 'ulidx';
import type { CanvasDocument, CreatePageBody, FormDoc, PageKind, PageMeta, PageStatus, SpaceAssetMode, SpaceGitStatus, SpaceInfo, SpaceVisibility, TableColumn, TableDoc, TableView, TemplateListItem, TreeNode, User } from '../shared/contracts.js';
import { parserSafe } from './searchText.js';
import { effectiveNewPageMode } from './newPageMode.js';
import { parseNewPageMode, type NewPageMode } from '../shared/newPageMode.js';
import { INDEX_META_VERSION, officeFormat, TEMPLATE_DESCRIPTION_KEY, WRITING_RULES_PATH } from '../shared/contracts.js';
import { compileScanIgnore } from './scanIgnore.js';
import { badRequest, conflict, FileWrittenError, forbidden, HttpError, notFound, spaceMergeLeft, spaceSettling } from './errors.js';
import { redactUrlUserinfo } from '../shared/redactUrl.js';
import { translitSlug } from './translit.js';
import { newListenClient, getPool, query, queryOne, withTransaction, type Query } from './db/pool.js';
import { childPrefixOf } from './access/pageTree.js';
import { restrictionChain } from './access/roles.js';
import { childPrefixSql, closedPagesSql, restrictedPlacesSql, restrictionChainSql, rulePrefixSql } from './access/roleSql.js';
import { visiblePagesSql, type PageViewer } from './accessSql.js';
import { isSpacePaused, waitForWritableSpace, withSpaceWrite } from './spaceWrites.js';
import { isAtomicTempName, registerRepoPathMutationObserver } from './atomicWrite.js';
import * as lateWrite from './cluster/lateWrite.js';
import * as spaceFs from './cluster/spaceFs.js';
import { rethrowRefusal, SpaceOwnershipLostError, unlessRefused } from './cluster/spaceContext.js';
import { mkdirInRepo, readInOwnRepo, removeOrphanTempFile, writeFileAtomic, writeFileAtomicExclusive } from './cluster/spaceFs.js';
import { spaceQuery, spaceTx } from './cluster/spaceTx.js';
import { adoptAfterChange, noteOpenPagesGone } from './fileAdoption.js';
import { filesThatStayHome, noteTrashedOwners, recordCopies, renameWithRecords, snapshotFileRecords, type CopiedFile, type FileRecordSnapshot } from './fileLifecycle.js';
import { forgetEarlierPage, markRestrictedOwners, pathKey } from './fileOwners.js';
import { isDocLive, isPurgedRoomOpen } from './collab.js';
import { gitSpaceLockBusy, onSpaceLocked, withSpaceLock } from './db/redis.js';
import * as links from './links.js';
import * as pageIndex from './indexV2/store.js';
import * as git from './git.js';
import { mayHaveGuest, noteGuestLinks } from './guestLinks.js';
import { assertGitTokenCanBeStored, setSpaceToken, removeSpaceToken, ensureAskpassScript } from './gitCredentials.js';
import { encodeCell, isTableParseError, parseTableFile, serializeTableFile } from '../shared/tables/index.js';
import { deriveFieldsFromColumns, isFormParseError, parseFormFile, serializeFormFile, systemColumns } from '../shared/forms/index.js';
import { decodeScenePayload, extractScenePayload, SceneTooLargeError } from './confluenceWhiteboard.js';
import { AGENT_FOLDER, isAgentPath, linksIntoAgentFolder } from './agentPath.js';
import { serverText } from './serverText.js';
import { docIndexText, docIndexTextAsync } from './indexText.js';
import { CANVAS_MAX_BYTES, canvasSearchText, parseJsonCanvas } from '../shared/canvas/index.js';
import { inlineMarkdownToPlainText } from '../shared/inlineText.js';
import { docExtOf, isMdxPath, isStrongIndexName, stripDocExt } from '../shared/mdx.js';
import { computeVerification, hasVerificationProps, pickVerificationProps, VERIFICATION_KEYS, type VerificationProps } from '../shared/verification.js';
import { carryFrontmatterKeys, mergeFrontmatter, opensFrontMatter, writeFrontmatterKeys, type FolioFrontmatter, type FrontmatterKeyEdit } from './frontmatter.js';
import * as propsSidecar from './propsSidecar.js';
import { ownProperties, reservedKeysOf } from './reservedPropertyKeys.js';
import * as spaceFiles from './spaceFiles.js';
import { ARTIFACT_DIR_SUFFIX, artifactStem, isArtifactDirName, parseArtifactManifest } from './artifact/manifest.js';
import * as artifactBundle from './artifact/bundle.js';
import { starterTemplates, type StarterLanguage } from './starterTemplates.js';
import { cleanupEmptyTrashDirs, getTrashRoot } from './trash/paths.js';
import * as restoring from './trash/restoring.js';
import { substituteTemplate, todayDateStamp } from './templateVars.js';

export { TRASH_DIR } from './trash/paths.js';

const SERVER_DIR = path.dirname(fileURLToPath(import.meta.url));
const APP_ROOT = path.resolve(SERVER_DIR, '..');
import { assertInsideOwnRepo, rootPathCache } from './repoBoundary.js';
import { REPOS_DIR } from './reposDir.js';
export { REPOS_DIR };
const LEGACY_SPACES_DIR = path.join(APP_ROOT, 'data', 'spaces');
const TEMPLATES_DIR_NAME = '_templates';

/** Sentinel for pages with no explicit `order`: sorts after every explicitly-ordered sibling. */
const ORDER_SENTINEL = Number.MAX_SAFE_INTEGER;

export interface PageIndexEntry {
  id: string;
  space: string;
  /** POSIX path relative to the space's CONTENT ROOT (repo dir + rootPath), e.g. "architecture/data-flow.md". */
  relPath: string;
  absPath: string;
  kind: 'doc' | 'board' | 'table' | 'pdf' | 'office' | 'form' | 'canvas' | 'base' | 'artifact';
  /** True when this entry represents its containing directory in the tree (index.md, or README.md when index.md is absent there). */
  isIndex: boolean;
  /** POSIX dir containing this file, relative to the content root ("" for root-level files). */
  dirPath: string;
  title: string;
  order: number;
  explicitOrder?: number;
  status: PageStatus;
  explicitStatus?: PageStatus;
  icon?: string;
  cover?: string;
  updatedAt: string;
  /**
   * Cached plain-text content — used for search and as a GET fallback. For
   * docs: the raw markdown body. For tables (round 26): the denormalized
   * "column name: value" text (see tableDocToPlainText below) plus the
   * surrounding head/tail prose. Boards never populate this.
   */
  body?: string;
  /**
   * A document's whole front matter as parsed — set only by indexDocFile during
   * a scan, for the page index (indexV2, `pages_index.frontmatter`). Never read
   * back from the database into an entry.
   */
  frontmatter?: Record<string, unknown>;
  /** A canvas page's parsed document — set only by indexCanvasFile during a scan, for the page index (its links and tags). */
  canvasDoc?: CanvasDocument;
  /** Set by indexCanvasFile / indexArtifactDir when the file's content could not be read: keeps the row/id (and page_access) while forcing a re-read on the next scan. */
  contentUnread?: boolean;
  /** Owner / verified / review_by as the index row holds them - set by rowToEntry only, for toPageMeta's verification state. */
  verificationProps?: VerificationProps;
}

// ---------------------------------------------------------------------------
// Space content-root resolution: repo dir + rootPath. rootPath rarely changes
// (set at space creation), so a cache refreshed at scan/creation time avoids
// making the extremely-hot spaceDir() async everywhere it's used.
// ---------------------------------------------------------------------------

/** Slugs whose `spaces.light_footprint` is set (migration 041): a space whose content root is the repository root that is still "light" — an Obsidian vault. Kept beside rootPathCache, same lifecycle. */
const lightFootprintCache = new Set<string>();
// Spaces that have completed at least one full, error-free scan in this process
// (since boot, cluster acquisition, or the last Git merge/reset/conflict resolution), and when
// (performance.now(): the clock of the machine may be set back).
const fullyScannedSpaces = new Map<string, number>();
// Nothing tells Folio about a file somebody changes on the disk, and a write can fail to report what it left out of
// the index: a background sync still scans the whole space this often.
const FULL_SCAN_MAX_AGE_MS = 30 * 60_000;
const scanInvalidation = new Map<string, number>();
const activeScans = new Map<string, number>();
// Pages whose indexV2 metadata (tags/links/headings/frontmatter) failed to write after pages_index
// already recorded the new (mtime, size): keyed by the generation when marked stale so an older
// overlapping scan cannot clear a newer scan's retry mark.
const staleMetaPages = new Map<string, number>();
// Spaces whose phase-2 resolveLinks failed during a scan: keyed by generation for the same reason.
const staleLinksSpaces = new Map<string, number>();
const inScanSpace = new AsyncLocalStorage<string>();
let nextScanGen = 0;

function recordStaleMetaPage(pageId: string): void {
  staleMetaPages.set(pageId, ++nextScanGen);
}

function clearStaleMetaPageIfCurrent(pageId: string, scanGen: number): void {
  const markedAt = staleMetaPages.get(pageId);
  if (markedAt !== undefined && markedAt <= scanGen) staleMetaPages.delete(pageId);
}

function recordStaleLinksSpace(space: string): void {
  staleLinksSpaces.set(space, ++nextScanGen);
}

function clearStaleLinksSpaceIfCurrent(space: string, scanGen: number): void {
  const markedAt = staleLinksSpaces.get(space);
  if (markedAt !== undefined && markedAt <= scanGen) staleLinksSpaces.delete(space);
}

function spaceSlugForRepoPath(abs: string): string | null {
  const rel = path.relative(REPOS_DIR, abs);
  if (!rel || rel.startsWith('..') || path.isAbsolute(rel)) return null;
  const slash = rel.indexOf(path.sep);
  const slug = slash === -1 ? rel : rel.slice(0, slash);
  return slug && slug !== '.' && slug !== '..' ? slug : null;
}

// Any atomic write, delete, or rename outside the running scan invalidates that scan's
// generation so it cannot mark the space clean after overwriting newer index rows with stale data.
registerRepoPathMutationObserver((abs) => {
  const space = spaceSlugForRepoPath(abs);
  if (space && activeScans.has(space) && inScanSpace.getStore() !== space) {
    markSpaceNeedsScan(space);
  }
});

export function isSpaceFullyScanned(space: string): boolean {
  const at = fullyScannedSpaces.get(space);
  return at !== undefined && performance.now() - at < FULL_SCAN_MAX_AGE_MS;
}

export function markSpaceNeedsScan(space: string): void {
  fullyScannedSpaces.delete(space);
  scanInvalidation.set(space, ++nextScanGen);
}

/** Records a page whose indexV2 metadata update failed so the next full scan re-reads it even if (mtime, size) match. */
export function markPageMetaStale(space: string, pageId: string): void {
  recordStaleMetaPage(pageId);
  markSpaceNeedsScan(space);
}

function rememberSpaceCaches(space: string, rootPath: string, lightFootprint: boolean): void {
  rootPathCache.set(space, rootPath);
  if (lightFootprint) lightFootprintCache.add(space);
  else lightFootprintCache.delete(space);
}

/**
 * Cluster fence and acquisition (server/cluster): every per-space cache a former term may have filled. The next
 * prepareSpacesRegistry refills the root paths. Public-site caches are dropped by the caller (publicSites.ts).
 */
export function clearSpaceCaches(): void {
  rootPathCache.clear();
  lightFootprintCache.clear();
  fullyScannedSpaces.clear();
  scanInvalidation.clear();
  staleMetaPages.clear();
  staleLinksSpaces.clear();
  pageIdClaims.clear();
  derivedIdCache.clear();
  indexOnlyOrphanClaims.clear();
}

function forgetSpaceCaches(space: string): void {
  rootPathCache.delete(space);
  lightFootprintCache.delete(space);
  fullyScannedSpaces.delete(space);
  scanInvalidation.delete(space);
  staleLinksSpaces.delete(space);
}

function repoDir(space: string): string {
  if (!space || space.includes('/') || space.includes('\\') || space === '.' || space === '..' || space.includes('\0')) {
    throw badRequest('invalid space');
  }
  return path.join(REPOS_DIR, space);
}

/** The space's content root: data/repos/<slug>/<rootPath>. */
function spaceDir(space: string): string {
  const rootPath = rootPathCache.get(space) ?? '';
  return rootPath ? path.join(repoDir(space), rootPath) : repoDir(space);
}

/**
 * "Light footprint" (docs-as-code, Obsidian vaults): a space bound to a
 * sub-folder of a repository (non-empty rootPath) is typically the `docs/` of a
 * product repo, and a space whose repository root IS a vault belongs to the
 * vault's owner, so Folio keeps out of the way there: it never ADDS an `id` to a
 * doc's front matter (the id lives in pages_index only, see "Index-only page
 * ids"; an id a file already carries is still used and kept), and its `.folio`
 * metadata is a dotfile inside the content root (folioMetaPath). A rootPath
 * space is light by construction; a rootPath '' space only when
 * `spaces.light_footprint` was set (an admin's choice, or by default on
 * creation from a repository whose files Folio did not create: a vault, a
 * notes repo, a wiki — createSpaceFromRepo). Native spaces are unchanged.
 */
export function isLightFootprintSpace(space: string): boolean {
  return (rootPathCache.get(space) ?? '') !== '' || lightFootprintCache.has(space);
}

/** The shape of an index-only id (pathIdFor) of a kind whose file can carry one: never written over the id in a file. */
const INDEX_ONLY_ID_RE = /^(?:doc|table|form|board)-[0-9a-f]{24}$/;

/** The ids of rules that hold a place for a while (a running copy, a restore under another id), never a page's. */
const TEMPORARY_RULE_RE = /^(?:copying|restoring)-/;

/** Ids derived from a path (pathIdFor, unparseableDocId): no file ever carries the one of its page. */
const DERIVED_ID_RE = /^(?:(?:doc|table|form|board|pdf|office|canvas|base|artifact)-[0-9a-f]{24}|unparsed-[0-9a-f]{20})$/;

/**
 * The `id` handed to persistDocFrontmatter for a doc of `space`: undefined (the
 * file's own key, if any, is left alone) in a light-footprint space, and for a
 * page whose id lives in pages_index only — a file whose `id:` another page
 * already holds (fileIdIsOwn) keeps that foreign value instead of having it
 * overwritten.
 */
function docFileId(space: string, id: string): string | undefined {
  return isLightFootprintSpace(space) || INDEX_ONLY_ID_RE.test(id) ? undefined : id;
}

/** docFileId's board twin: an index-only id leaves the id in the file (`carried`) as it is. */
function boardFileId(id: string, carried: string | null): string {
  return INDEX_ONLY_ID_RE.test(id) && carried ? carried : id;
}

function posixParent(p: string): string {
  const i = p.lastIndexOf('/');
  return i === -1 ? '' : p.slice(0, i);
}
function dirBasename(p: string): string {
  const i = p.lastIndexOf('/');
  return i === -1 ? p : p.slice(i + 1);
}

async function pathExists(p: string): Promise<boolean> {
  try {
    await spaceFs.access(p);
    return true;
  } catch (err) {
    rethrowRefusal(err);
    return false;
  }
}

/** Whether something is at `p`. Only a missing file or folder is `gone`; any other error (no access, a disk or network fault) tells nothing. */
async function presence(p: string): Promise<'there' | 'gone' | 'unknown'> {
  try {
    await spaceFs.access(p);
    return 'there';
  } catch (err) {
    rethrowRefusal(err);
    const { code } = err as NodeJS.ErrnoException;
    return code === 'ENOENT' || code === 'ENOTDIR' ? 'gone' : 'unknown';
  }
}

/** Guards a `parentPath`/`toParentPath` param: no leading "/", no "..", no traversal tricks. */
/** normalizeDirParam for the folder a page is written INTO: never inside an artifact bundle (nothing in one is a page). */
export function normalizePageParentDir(p: string): string {
  const dir = normalizeDirParam(p);
  if (artifactBundleOfRel(dir)) throw badRequest('a page cannot be placed inside an artifact');
  return dir;
}

export function normalizeDirParam(p: string): string {
  const segments = (p ?? '')
    .split('/')
    .map((s) => s.trim())
    .filter((s) => s && s !== '.');
  // A backslash separates folders on a Windows host, where `..\x` would lead out.
  if (segments.some((s) => s === '..' || s.includes('\\') || s.includes('\0'))) throw badRequest('invalid path');
  return segments.join('/');
}

/** Resolves a relative link path (may contain "..") against the space root; rejects escapes. */
function normalizeResolvePath(p: string): string {
  const segments: string[] = [];
  for (const seg of (p ?? '').trim().split('/')) {
    if (seg === '' || seg === '.') continue;
    if (seg === '..') {
      if (segments.length === 0) throw badRequest('path escapes the space root');
      segments.pop();
    } else {
      segments.push(seg);
    }
  }
  return segments.join('/');
}

export function humanize(slug: string): string {
  return slug.replace(/[-_]+/g, ' ').replace(/\b\w/g, (c) => c.toUpperCase());
}

export function isUnderTemplates(relPath: string): boolean {
  return relPath === TEMPLATES_DIR_NAME || relPath.startsWith(`${TEMPLATES_DIR_NAME}/`);
}

// ---------------------------------------------------------------------------
// Text helpers: slugs, titles, frontmatter
// ---------------------------------------------------------------------------

/**
 * Round 1 used this to preserve casing/spacing in a board's filename (which
 * doubles as its title). Round 2's translitSlug() now names every NEW page/
 * board/space instead, so this is only still needed for uploaded asset
 * filenames below, where keeping the original name readable is what you want.
 */
function sanitizeFilenameStem(input: string): string {
  const illegalChars = ['\\', '/', ':', '*', '?', '"', '<', '>', '|'];
  let base = input.trim();
  for (const ch of illegalChars) base = base.split(ch).join('');
  base = base.replace(/\s+/g, ' ').trim();
  return base || `Board ${Date.now().toString(36)}`;
}

function sanitizeAssetFilename(original: string): string {
  const ext = path.extname(original).replace(/[^a-zA-Z0-9.]/g, '');
  const stemRaw = path.basename(original, path.extname(original));
  // Control characters have no place in a name that goes to disk, to git and into page text.
  // eslint-disable-next-line no-control-regex
  const stem = sanitizeFilenameStem(stemRaw).replace(/\s+/g, '-').replace(/[\u0000-\u001f\u007f]/g, '');
  return `${stem || 'asset'}${ext}`;
}

// `\r?`: a CRLF file's lines keep their "\r" here (bodies are split on "\n"),
// and `# Title\r` read as no heading at all — the page was titled by its file
// name until an open normalized the text, and the "new" H1 then auto-renamed the file.
// Trimmed with string code: one pattern for both ends takes cubic time on a long run of blanks.
/** The text of an ATX H1 line without its closing `#`s; '' for any other line. */
function h1Text(line: string): string {
  const open = /^#[ \t]+/.exec(line)?.[0].length;
  if (open === undefined) return '';
  let end = line.endsWith('\r') ? line.length - 1 : line.length;
  for (const chars of [' \t', '#']) while (end > open + 1 && chars.includes(line[end - 1])) end--;
  const text = line.slice(open, end);
  return /[\r\u2028\u2029]/.test(text) ? '' : text.trim();
}
const FENCE_RE = /^(```+|~~~+)/;

/** Line index of the first true ATX H1 (single '#'), skipping fenced code blocks. -1 if none. */
function findH1LineIndex(lines: string[]): number {
  let inFence = false;
  let fenceMarker = '';
  for (let i = 0; i < lines.length; i++) {
    const trimmed = lines[i].trim();
    const fenceMatch = FENCE_RE.exec(trimmed);
    if (fenceMatch) {
      if (!inFence) {
        inFence = true;
        fenceMarker = fenceMatch[1][0];
      } else if (trimmed.startsWith(fenceMarker)) {
        inFence = false;
      }
      continue;
    }
    if (inFence) continue;
    if (h1Text(lines[i])) return i;
  }
  return -1;
}

/**
 * The page title: the first H1, as plain text. The heading's markdown is
 * resolved (`# ==Q4=={.green} **goals**` is "Q4 goals", `:status[x]` is "x",
 * `[a](u)` is "a"; shared/inlineText.ts), so the tree, tabs, search and the
 * space name show words instead of syntax — the file itself keeps the markup
 * and `replaceFirstH1` still writes whatever title it is given. A title with
 * no markup character is returned untouched.
 */
export function extractH1(body: string): string | null {
  const lines = body.split('\n');
  const idx = findH1LineIndex(lines);
  return idx === -1 ? null : inlineMarkdownToPlainText(h1Text(lines[idx]));
}

/** PostgreSQL holds no NUL character. Refused before the write: the file would take it, and the update of the index after it fail. */
export function requireStorableText(text: string | undefined, what: 'text' | 'title' | 'name' = 'text'): void {
  if (text?.includes('\0')) throw badRequest(`the ${what} holds a NUL character, which a page cannot store`);
}

/** requireStorableText for every string (and key) inside a structured input: table cells and columns, form fields, properties. */
export function requireStorableValue(value: unknown): void {
  if (typeof value === 'string') requireStorableText(value);
  else if (value !== null && typeof value === 'object') {
    for (const [key, item] of Object.entries(value)) {
      requireStorableText(key);
      requireStorableValue(item);
    }
  }
}

/** A submitted Markdown page: its text, and the icon/cover its front matter may spell with an escape (`"\0"`). */
export function requireStorableMarkdown(markdown: string): void {
  requireStorableText(markdown);
  const { icon, cover } = splitLeadingFrontmatter(markdown);
  requireStorableValue([icon, cover]);
}

/** A title as one heading line: a line break would turn the rest of it into body content. */
function singleLine(title: string): string {
  return title.replace(/[\r\n]+/g, ' ');
}

/** Rewrites the first H1 in place; prepends one if the body has none. Pure — reused by collab.ts. */
export function replaceFirstH1(body: string, newTitle: string): string {
  const clean = singleLine(newTitle).trim();
  const lines = body.split('\n');
  const idx = findH1LineIndex(lines);
  if (idx === -1) return `# ${clean}\n\n${body}`;
  lines[idx] = `# ${clean}`;
  return lines.join('\n');
}

/**
 * Makes sure a document body made from caller-supplied markdown names itself the
 * way the page was asked to be named. A doc's title IS its first H1 (extractH1;
 * without one the title falls back to the file's slug), so markdown handed to a
 * new page without an H1 would silently retitle it to "release-notes".
 *
 *  - The first non-blank line is an H1: the body is returned untouched, even when
 *    that heading differs from `title`. The heading is the page's real title and
 *    the file name was already derived from `title`; rewriting the caller's own
 *    heading would silently change their content, whereas keeping it only makes
 *    the title in the reply differ from the argument — and the reply states it.
 *  - Anything else (no heading, a paragraph or a fenced block first, a `##`
 *    heading, an empty string): `# <title>` and a blank line are put above it, the
 *    same starter heading a blank page gets. An H1 further down the body does not
 *    count: extractH1 would otherwise let it override the requested title.
 *
 * "First non-blank line" and "is an H1" use the very same test as extractH1 (an
 * ATX `# text` line, no indentation), so the answer here and the title that ends
 * up in the index cannot disagree. `body` must already be free of front matter.
 */
export function ensureLeadingTitle(body: string, title: string): string {
  const rest = body.replace(/^(?:[ \t]*\r?\n)+/, '');
  const firstLine = rest.split('\n', 1)[0];
  if (h1Text(firstLine)) return body;
  const heading = `# ${singleLine(title).trim()}`;
  return rest.trim() === '' ? `${heading}\n` : `${heading}\n\n${rest}`;
}

function titleFallback(relPath: string, kind: PageKind): string {
  const base = path.basename(relPath);
  if (kind === 'board') return base.slice(0, -'.excalidraw.svg'.length);
  // `.table.md` must be stripped whole (round 26) — slicing only '.md' off a
  // table file's basename would leave a bogus ".table" suffix on the title.
  if (kind === 'table') return base.slice(0, -'.table.md'.length);
  // Same whole-suffix rule, round FORMS: `<slug>.form.md`.
  if (kind === 'form') return base.slice(0, -'.form.md'.length);
  // A FILE page (pdf/docx/xlsx/pptx) keeps its EXTENSION in the title — the
  // whole basename, not the stem (owner, 16.09: the same offer exported as
  // .pptx and .pdf sat in the tree as two identical-looking rows). Markdown,
  // boards and tables deliberately keep their stem: there the extension is
  // Folio's own storage detail, while here the file IS the page and its
  // format is what the reader needs to tell two rows apart.
  if (kind === 'pdf' || kind === 'office') return base;
  // A canvas keeps its stem, like Obsidian's file list (the tree icon tells it apart from a note of the same name).
  if (kind === 'canvas') return base.slice(0, -'.canvas'.length);
  // An Obsidian base keeps its stem, as Obsidian names it.
  if (kind === 'base') return base.slice(0, -'.base'.length);
  // An artifact bundle `q3.artifact/` without a manifest title: its folder name without the suffix.
  if (kind === 'artifact') return artifactStem(base);
  return stripDocExt(base);
}

function numericOrder(v: unknown): number | undefined {
  return typeof v === 'number' && Number.isFinite(v) ? v : undefined;
}
function validStatus(v: unknown): PageStatus | undefined {
  return v === 'draft' || v === 'published' || v === 'archived' ? v : undefined;
}
function validStringField(v: unknown): string | undefined {
  return typeof v === 'string' && v.trim() ? v.trim() : undefined;
}

/**
 * A doc body in the form two bodies are compared in: a trailing newline
 * guaranteed. A collab room's Y.Text has no such guarantee (a user who typed at
 * the end of the page leaves it without one), and neither has a file — Folio
 * keeps a file's missing final newline (mergeFrontmatter) — so bindState
 * compares docFileBody(FILE) with docFileBody(Y.Text) when it decides whether
 * the file "moved on" while the room was away. Without it a page whose text
 * merely lacks the final "\n" looked changed on every resume and got its whole
 * body replaced (delete + reinsert), which a client holding edits on top of the
 * old text merges as a doubling.
 */
export function docFileBody(body: string): string {
  return body.endsWith('\n') ? body : `${body}\n`;
}

/** Same file text, as far as a reader can tell: line endings and the final newline aside. */
function sameDocText(a: string, b: string): boolean {
  const lf = (s: string) => (s.includes('\r') ? s.replace(/\r\n?/g, '\n') : s);
  return docFileBody(lf(a)) === docFileBody(lf(b));
}

/**
 * Writes body + Folio's front matter keys (id, order, status, icon, cover) to
 * `abs`, MERGED into the front matter the file already has: every key another
 * tool wrote (Docusaurus, MkDocs, Hugo, Jekyll...) stays as it was — see
 * server/frontmatter.ts. `base` overrides what to merge into (a copy merges
 * into its SOURCE file's block); by default it is the file at `abs` itself.
 */
async function persistDocFrontmatter(abs: string, data: FolioFrontmatter, body: string, base?: { raw: string | undefined }): Promise<void> {
  const baseRaw = base ? base.raw : await spaceFs.readRepoTextFileOptional(abs);
  await writeFileAtomic(abs, mergeFrontmatter(baseRaw, data, body));
}

/**
 * Throws a 409 when the file of a page that is IN the index is gone from the
 * indexed path: a move or delete whose rescan has not run yet. A writer that
 * took the path from the row must not re-create the file there — the page lives
 * elsewhere now, and a second file with its id would be indexed as a duplicate.
 */
async function requireFileAtIndexedPath(abs: string): Promise<void> {
  await spaceFs.access(abs).catch((err: NodeJS.ErrnoException) => {
    if (err.code === 'ENOENT') throw conflict('the page was moved or deleted meanwhile, reload and try again');
  });
}

export { opensFrontMatter };
export { isAtomicTempName } from './atomicWrite.js';
export { removeOrphanTempFile, writeFileAtomic } from './cluster/spaceFs.js';
export { FileWrittenError } from './errors.js';

/**
 * A client may PUT a full file (frontmatter block + body) instead of a bare
 * body — the collab Y.Text only ever carries the body, but round 5's "icon
 * picker writes through PUT markdown (frontmatter block)" implies the
 * client-authored payload can legitimately include one. Detected defensively
 * so either shape works; id/order/status in a submitted frontmatter block
 * are never trusted (the server stays authoritative for those).
 */
export function splitLeadingFrontmatter(markdown: string): { icon?: string; cover?: string; body: string } {
  if (!markdown.startsWith('---')) return { body: markdown };
  const parsed = matter(markdown);
  if (Object.keys(parsed.data).length === 0 && parsed.content === markdown) return { body: markdown };
  return { icon: validStringField(parsed.data.icon), cover: validStringField(parsed.data.cover), body: parsed.content };
}

/**
 * Sets (or, with `undefined`, removes) top-level `order` and `icon` keys in
 * `raw`'s leading frontmatter block, leaving every OTHER key and the whole body
 * exactly as they were. Used for `.table.md` files, whose frontmatter is the
 * table SCHEMA owned by shared/tables/codec.ts — persistDocFrontmatter would
 * throw the schema away, and re-serializing through the codec would need
 * `order` threaded through TableDoc. `lineWidth: -1` matches the codec's own
 * dump options so long labels/descriptions still never wrap.
 */
export function withTablePageFields(raw: string, order: number | undefined, icon: string | undefined, carryFrom?: string): string {
  // Only these two keys are edited (writeFrontmatterKeys): every other key — the schema, and since 15.10.2026 the
  // page's own properties — keeps its bytes (a re-serialization used to turn `due: 2024-05-01` into a timestamp).
  const out = writeFrontmatterKeys(
    raw,
    new Map<string, FrontmatterKeyEdit>([
      ['order', order === undefined ? { remove: true } : { set: order }],
      ['icon', icon === undefined ? { remove: true } : { set: icon }],
    ]),
  );
  if (carryFrom === undefined) return out;
  // The page's own properties sit next to the reserved keys the codec rebuilt from: carried over from the file as
  // it was, byte for byte (reservedPropertyKeys.ts).
  let marker: unknown;
  try {
    marker = matter(out, {}).data.folio;
  } catch {
    marker = undefined;
  }
  const kind = marker === 'form' ? 'form' : 'table';
  const reserved = reservedKeysOf(kind)!;
  return carryFrontmatterKeys(out, carryFrom, (key) => !reserved.has(key));
}

/** The `order` and `icon` a table file holds itself. */
export function tablePageFieldsOf(raw: string): Pick<PageIndexEntry, 'explicitOrder' | 'icon'> {
  const { order, icon } = matter(raw, {}).data;
  return { explicitOrder: numericOrder(order), icon: validStringField(icon) };
}

const FOLIO_ID_RE = /^<!--\s*folio-id:\s*([A-Za-z0-9-]+)\s*-->\s*$/;
const FOLIO_ORDER_RE = /^<!--\s*folio-order:\s*(-?\d+)\s*-->\s*$/;
// title/icon values ride base64-encoded (see encode/decodeBoardHeaderValue below), so the
// captured group is deliberately the base64 alphabet only — never raw user text.
const FOLIO_TITLE_RE = /^<!--\s*folio-title:\s*([A-Za-z0-9+/=]*)\s*-->\s*$/;
const FOLIO_ICON_RE = /^<!--\s*folio-icon:\s*([A-Za-z0-9+/=]*)\s*-->\s*$/;

/**
 * A board's title/icon are free-form user text (a title can contain quotes,
 * `-->`, angle brackets, newlines, emoji, Cyrillic — anything) but have to
 * live inside a single-line XML/SVG comment, which cannot contain a literal
 * newline or the two-character sequence `--` anywhere in it (not just as
 * `-->`) without corrupting the file. Rather than rejecting or stripping
 * characters (which would silently mangle a title the user actually typed),
 * the value is base64-encoded: the base64 alphabet (A-Za-z0-9+/=) contains
 * neither `-` nor `>` nor a newline, so ANY UTF-8 string round-trips exactly
 * and can never break out of the comment or the SVG.
 */
function encodeBoardHeaderValue(v: string): string {
  return Buffer.from(v, 'utf8').toString('base64');
}
function decodeBoardHeaderValue(v: string): string {
  return Buffer.from(v, 'base64').toString('utf8');
}

/**
 * A board file's own metadata block: the leading run of `<!-- folio-*: … -->`
 * comment lines, plus everything after it (`rest`) held VERBATIM.
 *
 * A `.excalidraw.svg` has no frontmatter — the id has always ridden in a
 * leading SVG comment, and `order` (round 22's tree reorder, unblocked here)
 * rides in a second one right below it for exactly the same reasons: it
 * travels with the file through git like a doc's frontmatter `order` does,
 * and it survives a full scanSpace rebuild — which a pages_index column
 * could not, since PG is a DERIVED index in this architecture (db/migrations/
 * 001_init.sql: "safe to drop and rebuild from a scan"). `title`/`icon`
 * (this round) are the doc-shaped fix for a board's title being its
 * filename: they now ride two more comments in the same block, base64-
 * encoded (see encodeBoardHeaderValue) — the filename itself is left alone,
 * so renaming a board no longer moves the file or breaks a link to it.
 *
 * `rest` is deliberately the raw remainder, never re-serialized: the
 * excalidraw scene payload embedded in `<metadata>` IS the drawing, and any
 * round-trip through an XML/SVG parser risks mangling it. An order-only
 * write therefore rewrites the comment lines and copies the scene byte
 * for byte.
 */
interface BoardHeader {
  id: string | null;
  order: number | undefined;
  title: string | undefined;
  icon: string | undefined;
  rest: string;
}

function splitBoardHeader(svg: string): BoardHeader {
  const lines = svg.split('\n');
  let id: string | null = null;
  let order: number | undefined;
  let title: string | undefined;
  let icon: string | undefined;
  let i = 0;
  for (; i < lines.length; i++) {
    const line = lines[i].trim();
    const idMatch = FOLIO_ID_RE.exec(line);
    if (idMatch) {
      if (id === null) id = idMatch[1];
      continue;
    }
    const orderMatch = FOLIO_ORDER_RE.exec(line);
    if (orderMatch) {
      if (order === undefined) order = Number(orderMatch[1]);
      continue;
    }
    const titleMatch = FOLIO_TITLE_RE.exec(line);
    if (titleMatch) {
      if (title === undefined) title = decodeBoardHeaderValue(titleMatch[1]);
      continue;
    }
    const iconMatch = FOLIO_ICON_RE.exec(line);
    if (iconMatch) {
      if (icon === undefined) icon = decodeBoardHeaderValue(iconMatch[1]);
      continue;
    }
    break; // first non-folio line — the SVG itself starts here
  }
  return { id, order, title, icon, rest: lines.slice(i).join('\n') };
}

/** Exported since the trash round: the trash backfill reads a trashed board's page id from the same leading comment scanSpace does — a second, parallel spelling of FOLIO_ID_RE would drift. */
export function extractBoardId(svg: string): string | null {
  return splitBoardHeader(svg).id;
}

function renderBoardHeader(id: string, order: number | undefined, title: string | undefined, icon: string | undefined): string {
  const lines = [`<!-- folio-id: ${id} -->`];
  if (order !== undefined) lines.push(`<!-- folio-order: ${order} -->`);
  if (title !== undefined) lines.push(`<!-- folio-title: ${encodeBoardHeaderValue(title)} -->`);
  if (icon !== undefined) lines.push(`<!-- folio-icon: ${encodeBoardHeaderValue(icon)} -->`);
  return `${lines.join('\n')}\n`;
}

/**
 * Strips any existing leading folio-* comment block and prepends the
 * canonical one, PRESERVING whatever id/order/title/icon was already
 * recorded in the file (see withBoardHeader for the variant that sets them
 * explicitly). Exported since round 24: the Confluence WHITEBOARD importer
 * writes board files straight to disk (same "write the whole tree, then
 * scanSpace once" shape the page importer has always used) and must stamp
 * the id the exact same way createPage/writeBoardSvg do — a second, parallel
 * spelling of this one-line format is precisely the kind of drift that
 * silently re-mints ids on the next scan.
 */
export function withBoardId(svg: string, id: string): string {
  const { order, title, icon, rest } = splitBoardHeader(svg);
  return renderBoardHeader(id, order, title, icon) + rest;
}

/**
 * Same, but with explicit `order`/`title`/`icon` (each undefined clears that
 * comment — e.g. no order comment falls back to title/name ordering, exactly
 * as a board with no order comment has always done). Note `svg`'s OWN header
 * is ignored: the caller supplies the authoritative values, mirroring how
 * writeBoardSvg already forces the canonical id regardless of what a client
 * PUTs — callers that mean to PRESERVE the current title/icon (an order-only
 * or an ordinary scene-only save) must read them off the current on-disk
 * header themselves first (see setBoardOrder/writeBoardSvg).
 */
export function withBoardHeader(svg: string, id: string, order: number | undefined, title: string | undefined, icon: string | undefined): string {
  return renderBoardHeader(id, order, title, icon) + splitBoardHeader(svg).rest;
}

/**
 * True if `svg` has a non-empty embedded excalidraw scene — the base64 blob
 * excalidraw's own SVG export puts in <metadata> between
 * `<!-- payload-start -->` and `<!-- payload-end -->`. Used only for the
 * blank-overwrite sanity guard below: a real excalidraw save always embeds
 * one, so a PUT with none is a strong signal of a client-side bug (e.g. a
 * save firing before the canvas finished hydrating), not a deliberate edit.
 */
function hasExcalidrawScenePayload(svg: string): boolean {
  const start = svg.indexOf('<!-- payload-start -->');
  const end = svg.indexOf('<!-- payload-end -->');
  if (start === -1 || end === -1 || end <= start) return false;
  return svg.slice(start + '<!-- payload-start -->'.length, end).trim().length > 0;
}

/** Number of live elements in an embedded scene; null means absent/corrupt, Infinity a scene too large to read. */
function excalidrawLiveElementCount(svg: string): number | null {
  const payload = extractScenePayload(svg)?.trim();
  if (!payload) return null;
  try {
    const scene = decodeScenePayload(payload);
    return Array.isArray(scene.elements) ? scene.elements.filter((element) => !element.isDeleted).length : null;
  } catch (err) {
    if (err instanceof SceneTooLargeError) return Infinity;
    // Older Excalidraw exports may store a plain base64 JSON scene.
    try {
      const parsed = JSON.parse(Buffer.from(payload, 'base64').toString('utf8')) as {
        encoded?: string;
        elements?: Array<{ isDeleted?: boolean }>;
      };
      const scene = Array.isArray(parsed.elements)
        ? parsed
        : typeof parsed.encoded === 'string'
          ? (JSON.parse(parsed.encoded) as { elements?: Array<{ isDeleted?: boolean }> })
          : null;
      return Array.isArray(scene?.elements) ? scene.elements.filter((element) => !element.isDeleted).length : null;
    } catch {
      return null;
    }
  }
}

// ---------------------------------------------------------------------------
// pages_index row <-> PageIndexEntry mapping
// ---------------------------------------------------------------------------

interface PagesIndexRow {
  id: string;
  space_slug: string;
  path: string;
  kind: 'doc' | 'board' | 'table' | 'pdf' | 'office' | 'form' | 'canvas' | 'base' | 'artifact';
  title: string;
  sort_order: number | null;
  status: PageStatus | null;
  icon: string | null;
  cover: string | null;
  updated_at: string;
  /** Absent from a metadata-only row (listEntryMetadata): the indexed text is what makes a big space's listing heavy. */
  plain_text?: string | null;
  is_index: boolean;
  frontmatter?: unknown;
}

const ENTRY_VERIFICATION_FRONTMATTER = VERIFICATION_KEYS.map((key) => `CASE
  WHEN frontmatter->'${key}' IS NULL THEN '{}'::jsonb
  ELSE jsonb_build_object('${key}', frontmatter->'${key}')
END`).join(' || ');

const ENTRY_METADATA_COLUMNS = `id, space_slug, path, kind, title, sort_order, status, icon, cover,
  updated_at, is_index, (${ENTRY_VERIFICATION_FRONTMATTER}) AS frontmatter`;

function rowToEntry(row: PagesIndexRow): PageIndexEntry {
  const relPath = row.path;
  const verificationProps = pickVerificationProps(row.frontmatter);
  return {
    ...(hasVerificationProps(verificationProps) ? { verificationProps } : {}),
    id: row.id,
    space: row.space_slug,
    relPath,
    absPath: path.join(spaceDir(row.space_slug), relPath),
    kind: row.kind,
    isIndex: row.is_index,
    dirPath: posixParent(relPath),
    title: row.title,
    order: row.sort_order ?? ORDER_SENTINEL,
    explicitOrder: row.sort_order ?? undefined,
    status: row.status ?? 'published',
    explicitStatus: row.status ?? undefined,
    icon: row.icon ?? undefined,
    cover: row.cover ?? undefined,
    updatedAt: new Date(row.updated_at).toISOString(),
    body: row.plain_text ?? undefined,
  };
}

/** PostgreSQL holds no NUL, and a file from git or the disk may: left out of what is indexed, never out of the file. */
function withoutNul(entry: PageIndexEntry): PageIndexEntry {
  const text = <T,>(value: T): T => (typeof value === 'string' ? (value.replaceAll('\0', '') as T) : value);
  const held = JSON.stringify(entry.frontmatter ?? {}).includes('\\u0000');
  return {
    ...entry,
    title: text(entry.title),
    body: text(entry.body),
    icon: text(entry.icon),
    cover: text(entry.cover),
    frontmatter: held ? (JSON.parse(JSON.stringify(entry.frontmatter, (_key, value: unknown) => text(value))) as Record<string, unknown>) : entry.frontmatter,
  };
}

/**
 * Whether the page file at `relPath` that could not be indexed (with `id`, when it got that far) is or may be under a
 * restriction: a rule of its id, one over its path, or — the id unknown — one whose own file is not where it was, which
 * this may be.
 */
async function mayBeRestricted(space: string, relPath: string, id: string | undefined): Promise<boolean> {
  const rules = await query<{ page_id: string; path: string | null; last_path: string | null; prefix: string | null; page_only: boolean }>(
    `SELECT a.page_id, a.page_only, p.path, a.last_path, ${rulePrefixSql('a', childPrefixSql('p'))} AS prefix
       FROM page_access a LEFT JOIN pages_index p ON p.id = a.page_id
      WHERE COALESCE(p.space_slug, a.space_slug) = $1 OR a.page_id = $2`,
    [space, id ?? null],
  );
  for (const rule of rules) {
    if (rule.page_id === id || rule.path === relPath || rule.last_path === relPath) return true;
    const own = rule.path ?? rule.last_path;
    if (!own) continue;
    const prefixes = rule.path ? (rule.prefix ? [rule.prefix] : []) : rule.page_only ? [] : orphanPrefixes(own);
    if (prefixes.some((prefix) => relPath.startsWith(prefix))) return true;
    if (id === undefined && !(await pathExists(path.join(spaceDir(space), own)))) return true;
  }
  return false;
}

/** Ids of the restricted pages the space's trash items took (their own page and those listed with their rules). */
async function restrictedPagesInTrash(space: string): Promise<Set<string>> {
  const rows = await query<{ id: string | null }>(
    `SELECT page_id AS id FROM trash_items WHERE space_slug = $1
     UNION
     SELECT e->>'pageId' FROM trash_items t, jsonb_array_elements(COALESCE(t.payload->'access', '[]'::jsonb)) e
      WHERE t.space_slug = $1 AND NOT (e ? 'inheritedFrom')`,
    [space],
  );
  return new Set(rows.flatMap((row) => (row.id ? [row.id] : [])));
}

/** Where a restricted page was when the scan began (the last known place of one out of the index), and the folder its rule closed there. */
interface RuledPlace {
  path: string;
  prefix: string | null;
}

/**
 * The indexed rows below a restricted page that went from `before` to `entry.relPath`, and whose files went with it.
 * Their paths are rewritten in the transaction that moves the page's row: at no moment is one of them outside the rule.
 */
async function childrenMovedWith(entry: PageIndexEntry, before: RuledPlace): Promise<{ from: string; to: string; ids: string[]; paths: string[] } | undefined> {
  const from = before.prefix;
  const to = childPrefixOf({ path: entry.relPath, kind: entry.kind, isIndex: entry.isIndex });
  if (!from || !to || from === to) return undefined;
  const moved = { from, to, ids: [] as string[], paths: [] as string[] };
  const rows = await query<{ id: string; path: string }>(
    `SELECT id, path FROM pages_index WHERE space_slug = $1 AND path COLLATE "C" >= $2 AND path COLLATE "C" < $3`,
    [entry.space, from, `${from.slice(0, -1)}0`],
  );
  const abs = (rel: string): string => path.join(spaceDir(entry.space), ...rel.split('/'));
  for (const row of rows) {
    const next = `${to}${row.path.slice(from.length)}`;
    if ((await presence(abs(next))) === 'gone') continue;
    if ((await pathExists(abs(row.path))) && !(await isSameFile(abs(row.path), abs(next)))) continue;
    moved.ids.push(row.id);
    moved.paths.push(next);
  }
  return moved;
}

/**
 * Pages proposed for the folder `from` that a restriction closes go to `to` with it, decided ones included: only their
 * folder tells who may read them (proposals.ts mayReview). Run in the transaction that moves the rule. The key gives up
 * the old address, where the same author may now propose another page.
 */
async function moveProposedPages(client: PoolClient, space: string, from: string, to: string): Promise<void> {
  await client.query(
    `UPDATE page_proposals SET parent_path = rtrim($3 || substr(parent_path || '/', length($2) + 1), '/'), dedupe_key = 'moved:' || id
      WHERE space_slug = $1 AND page_id IS NULL AND starts_with(parent_path || '/', $2)`,
    [space, from, to],
  );
}

/**
 * The one place that writes a page's index row from its file. A temporary rule at that path (holdCopyRules, a restore) is
 * read and given to the page in the same statement: the row is never visible without it, whenever the scan began.
 * `ruled`: the page has its final rules, or gets `restoredRule`, and takes no temporary one.
 *
 * The same statement keeps apart the two files that may claim the id of a restricted page. When the page goes to another
 * place, its old one is noted (page_access_left) unless this is the very file, moved (the time and size it had) or Folio
 * moved it (`byFolio`): the page's own file may come back, and refusedTwin restricts it then. The page has its rule at
 * the new place all the same, but does not close other pages already below it.
 */
async function upsertPagesIndexRow(entry: PageIndexEntry, fileMtime: Date | null, fileSize: number, restoredRule?: PageAccessRule, before?: RuledPlace, { ruled = restoredRule !== undefined, byFolio = false } = {}): Promise<void> {
  // Round 26: a table's `body` is populated (by indexTableFile/writeTableDoc) with its
  // denormalized "column: value" text, same slot docs use for their markdown — see
  // PageIndexEntry.body's doc comment. Boards still index as unsearchable (null).
  // Round FORMS: a form's body is its title/description/field labels (indexFormFile) —
  // small, but enough that a form shows up for its own field names in search.
  // A document's `:status[Done]{color=green}` tags are indexed (and shown in
  // snippets) as their text: the attributes are not words anyone searches for;
  // a `%%comment%%` is not content at all (indexText.ts).
  // A canvas: its group labels, text cards, link URLs and edge labels (indexCanvasFile).
  const plainText =
    entry.kind === 'doc'
      ? await docIndexTextAsync(entry.body ?? '')
      : entry.kind === 'table' || entry.kind === 'form' || entry.kind === 'canvas' || entry.kind === 'artifact'
        ? (entry.body ?? '')
        : null;
  // The row of an id never silently moves to ANOTHER space ($16, $17 null): two
  // connected folders whose files carry the same `id:` used to hand the row back
  // and forth on every scan, and a write through it landed in the other space's
  // file. Moving across spaces is allowed only once the page is gone from the
  // holder's space (mayTakeId below) — a file carried from one space to the
  // other — and only from the place that was found empty.
  const sql = `WITH written AS (INSERT INTO pages_index (id, space_slug, path, kind, title, sort_order, status, icon, cover, updated_at, plain_text, is_index, file_mtime, file_size, tsv)
     VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,
       setweight(to_tsvector('simple', ${parserSafe("unaccent(folio_cjk_split($5))")}), 'A') ||
       setweight(to_tsvector('simple', ${parserSafe("unaccent(folio_cjk_split(coalesce($15, '')))")}), 'B'))
     ON CONFLICT (id) DO UPDATE SET
       space_slug = EXCLUDED.space_slug, path = EXCLUDED.path, kind = EXCLUDED.kind,
       title = EXCLUDED.title, sort_order = EXCLUDED.sort_order, status = EXCLUDED.status,
       icon = EXCLUDED.icon, cover = EXCLUDED.cover,
       updated_at = EXCLUDED.updated_at, plain_text = EXCLUDED.plain_text, is_index = EXCLUDED.is_index,
       file_mtime = EXCLUDED.file_mtime, file_size = EXCLUDED.file_size, tsv = EXCLUDED.tsv
     WHERE pages_index.space_slug = EXCLUDED.space_slug OR (pages_index.space_slug = $16 AND pages_index.path = $17)
     RETURNING id),
     held AS (
       SELECT a.page_id, a.owner_id FROM page_access a, written
        WHERE NOT $18::boolean AND a.space_slug = $2 AND a.last_path = $3 AND a.page_id ~ '^(copying|restoring)-' AND a.given_to IS DISTINCT FROM $1),
     first AS (SELECT page_id, owner_id FROM held ORDER BY page_id LIMIT 1),
     rule AS (
       INSERT INTO page_access (page_id, owner_id, space_slug, last_path) SELECT $1, first.owner_id, $2, $3 FROM first
       ON CONFLICT (page_id) DO NOTHING RETURNING page_id),
     grants AS (
       INSERT INTO page_access_grants (page_id, user_id, group_id, role)
       SELECT $1, g.user_id, g.group_id, g.role FROM rule, first JOIN page_access_grants g ON g.page_id = first.page_id
       ON CONFLICT DO NOTHING),
     given AS (UPDATE page_access a SET given_to = $1 FROM held WHERE a.page_id = held.page_id),
     -- Where the page was: its index row before this statement, else what its rule remembers of it.
     was AS (SELECT space_slug, path, file_mtime, file_size FROM pages_index WHERE id = $1),
     arrived AS (
       SELECT a.owner_id, a.space_slug, a.last_path, x.mtime, x.size, (x.mtime = $13 AND x.size = $14) IS TRUE AS same
         FROM written CROSS JOIN page_access a LEFT JOIN was ON true
        CROSS JOIN LATERAL (SELECT CASE WHEN was.path IS NULL THEN a.file_mtime ELSE was.file_mtime END AS mtime, CASE WHEN was.path IS NULL THEN a.file_size ELSE was.file_size END AS size) x
        WHERE a.page_id = $1 AND a.space_slug IS NOT NULL AND a.last_path IS NOT NULL AND NOT $18::boolean AND NOT $19::boolean
          AND ((a.space_slug, a.last_path) IS DISTINCT FROM ($2, $3) OR (was.path IS NULL AND a.file_mtime IS NOT NULL))),
     noted AS (SELECT t.owner_id, t.last_path, (t.file_mtime = $13 AND t.file_size = $14) IS TRUE AS same FROM page_access_left t, written WHERE t.space_slug = $2 AND t.page_id = $1),
     -- The page's own file is back.
     back AS (DELETE FROM page_access_left t USING noted WHERE noted.same AND t.space_slug = $2 AND t.page_id = $1),
     trace AS (
       INSERT INTO page_access_left (space_slug, page_id, owner_id, last_path, file_mtime, file_size)
       SELECT space_slug, $1, owner_id, last_path, mtime, size FROM arrived
        WHERE (NOT same OR space_slug <> $2) AND NOT (space_slug = $2 AND EXISTS (SELECT 1 FROM noted WHERE noted.same))
       ON CONFLICT DO NOTHING),
     peopled AS (SELECT EXISTS (SELECT 1 FROM pages_index c WHERE c.space_slug = $2 AND c.path COLLATE "C" >= $20 AND c.path COLLATE "C" < left($20, -1) || '0') AS below),
     claimed AS (
       UPDATE page_access a SET claimed_id = CASE WHEN v.own THEN NULL ELSE $1 END, page_only = NOT v.own AND v.elsewhere AND (SELECT below FROM peopled)
         FROM (SELECT EXISTS (SELECT 1 FROM noted WHERE noted.same) AS own, (space_slug, last_path) IS DISTINCT FROM ($2, $3) AS elsewhere, same FROM arrived) v
        WHERE a.page_id = $1 AND (v.own OR NOT v.same)),
     -- Its rule went away with the space that had taken it over.
     again AS (
       INSERT INTO page_access (page_id, owner_id, space_slug, last_path, claimed_id, page_only)
       SELECT $1, noted.owner_id, $2, $3, CASE WHEN noted.same THEN NULL ELSE $1 END, NOT noted.same AND noted.last_path <> $3 AND (SELECT below FROM peopled)
         FROM noted WHERE NOT $18::boolean AND NOT EXISTS (SELECT 1 FROM was)
       ON CONFLICT DO NOTHING)
     SELECT id FROM written`;
  const params = [
    entry.id,
    entry.space,
    entry.relPath,
    entry.kind,
    entry.title,
    entry.explicitOrder ?? null,
    entry.explicitStatus ?? null,
    entry.icon ?? null,
    entry.cover ?? null,
    entry.updatedAt,
    plainText,
    entry.isIndex,
    fileMtime,
    fileSize,
    null as string | null, // $15, the text of the vector: withIndexableText
    null, // $16, $17: the place another space's page is taken from
    null,
    ruled,
    byFolio,
    childPrefixOf({ path: entry.relPath, kind: entry.kind, isIndex: entry.isIndex }) ?? null,
  ];
  // A text too long for the vector fails the whole statement, the rule included; the shorter try gives both again.
  const upsert = async (run: (values: unknown[]) => Promise<unknown[]>, client?: PoolClient): Promise<void> => {
    const exec = (): Promise<unknown[]> => withIndexableText(plainText ?? '', (text) => run(params.map((value, i) => (i === 14 ? text : value))), client);
    if ((await exec()).length > 0) return;
    // Nothing written: the id belongs to a page of another space.
    const holder = await idHolder(entry.id);
    const free = await mayTakeId(entry.id, entry.space, entry.relPath);
    if (holder) [params[15], params[16]] = [holder.space_slug, holder.path];
    // Its space may have found the page meanwhile: then the row is not where it was, and stays.
    if (!free || (await exec()).length === 0) throw new Error(`page id ${entry.id} is already used by a page of another space`);
  };
  const moved = before && before.path !== entry.relPath ? await childrenMovedWith(entry, before) : undefined;
  if (!restoredRule && !moved) {
    await upsert((values) => spaceQuery(entry.space, sql, values));
    return;
  }
  // A page coming back from the trash gets its access rule in the SAME
  // transaction as its index row: the row is not visible to anybody before the
  // rule is, so there is no moment at which a restored private page is open.
  await spaceTx(entry.space, async (client) => {
    await upsert(async (values) => (await client.query(sql, values)).rows, client);
    if (restoredRule) await insertPageAccess(client, entry.id, restoredRule);
    if (moved) {
      await moveProposedPages(client, entry.space, moved.from, moved.to);
      await client.query(
        `UPDATE pages_index p SET path = m.path FROM unnest($1::text[], $2::text[]) AS m(id, path)
          WHERE p.id = m.id AND NOT EXISTS (SELECT 1 FROM pages_index h WHERE h.space_slug = p.space_slug AND h.path = m.path)`,
        [moved.ids, moved.paths],
      );
    }
  });
}

/** Whether a holder's file is on disk, or only set aside by a git sync. */
async function holderFile(holder: { space_slug: string; path: string }): Promise<'there' | 'gone' | 'unknown'> {
  const abs = path.join(spaceDir(holder.space_slug), holder.path);
  const repo = repoDir(holder.space_slug);
  const found = await presence(abs);
  if (found !== 'gone') return found;
  if ((await presence(path.join(repo, '.git', 'folio-held'))) === 'unknown') return 'unknown';
  return git.hasHeldFiles(repo, path.relative(repo, abs).split(path.sep).join('/')).then((held) => (held ? 'there' : 'gone'), unlessRefused('unknown'));
}

/**
 * Where the page `id` is, in whatever space: its index row, else the place its restriction remembers. A restricted page out of the index
 * (scan-ignored) still holds its id, or its rule would go to the file that takes it. A place another page has now says nothing.
 */
async function idHolder(id: string): Promise<{ space_slug: string; path: string } | undefined> {
  const row = await queryOne<{ space_slug: string; path: string }>('SELECT space_slug, path FROM pages_index WHERE id = $1', [id]);
  if (row) return row;
  const rule = await queryOne<{ space_slug: string; path: string }>(
    `SELECT a.space_slug, a.last_path AS path FROM page_access a
      WHERE a.page_id = $1 AND a.space_slug IS NOT NULL AND a.last_path IS NOT NULL
        AND NOT EXISTS (SELECT 1 FROM pages_index h WHERE h.space_slug = a.space_slug AND h.path = a.last_path)`,
    [id],
  );
  return rule && (await holderFile(rule)) !== 'gone' ? rule : undefined;
}

/** Trash items that name page `$1`: as the one deleted, or among those that went with it. */
const TRASH_NAMES_PAGE = `((t.page_id = $1 AND t.kind <> 'space') OR t.payload->'pages' @> to_jsonb($1::text)
        OR t.payload->'access' @> jsonb_build_array(jsonb_build_object('pageId', $1::text))
        OR t.payload->'ids' @> jsonb_build_array(jsonb_build_object('pageId', $1::text)))`;
/** Trash items that took page `$1` when it was closed. Those made before `closed` name only the pages with a rule of their own. */
const TRASH_TOOK_CLOSED = `(t.payload->'closed' @> to_jsonb($1::text) OR t.payload->'access' @> jsonb_build_array(jsonb_build_object('pageId', $1::text)))`;

/**
 * Whether an earlier page, now without an index row, still has something under `id` that another page must not get: an open
 * room, comments, proposals, artifact state, files. A page being `made` never takes such an id, nor one the trash names. A
 * file met by a scan may be that page coming back, so there only a deletion that took a restricted page, or in another space,
 * counts, and a page deleted for good that somebody still has open. A closed page is kept out of git: its id is held even if
 * nothing is left, for a tab that lost its connection brings its text along when it connects again.
 */
async function leftByEarlierPage(id: string, space: string, made: boolean): Promise<boolean> {
  const row = await queryOne<{ remains: boolean }>(
    `SELECT EXISTS (SELECT 1 FROM comment_threads WHERE page_id = $1) OR EXISTS (SELECT 1 FROM page_proposals WHERE page_id = $1)
         OR EXISTS (SELECT 1 FROM page_proposals WHERE result_page_id = $1) OR EXISTS (SELECT 1 FROM artifact_state WHERE page_id = $1)
         OR EXISTS (SELECT 1 FROM page_files WHERE owner_page_id = $1 AND owner_trash_id IS NOT NULL) AS remains`,
    [id],
  );
  const remains = row!.remains || isDocLive(id);
  if (made) return remains || !!(await queryOne(`SELECT 1 FROM trash_items t WHERE ${TRASH_NAMES_PAGE}`, [id]));
  if (isPurgedRoomOpen(id)) return true;
  // An item being restored gives its ids back.
  return !!(await queryOne(
    `SELECT 1 FROM trash_items t WHERE t.restoring IS NULL AND (${TRASH_TOOK_CLOSED} OR ($3 AND ${TRASH_NAMES_PAGE}
        AND (t.space_slug <> $2 OR jsonb_array_length(COALESCE(t.payload->'access', '[]'::jsonb)) > 0)))`,
    [id, space, remains],
  ));
}

/** Whether the page at `relPath` may have `id`, derived from its path: this page holds it already, or nobody does and nothing is left under it. */
async function mayHaveDerivedId(id: string, space: string, relPath: string, made: boolean): Promise<boolean> {
  const holder = await idHolder(id);
  return holder ? holder.space_slug === space && holder.path === relPath : !(await leftByEarlierPage(id, space, made));
}

/** A file claims an id, and it cannot be told now whether the page that has it is still there. The file stays out of the index until a later scan can. */
class IdUndecidedError extends Error {
  constructor(readonly pageId: string) {
    super(`cannot tell yet whether the page ${pageId} is gone from its place; the file waits for a later scan`);
  }
}

/**
 * True when the file at `relPath`, which carries `id`, may have it: nobody holds it, this file does, or the holder's file
 * is gone from disk — the id follows the file that carries it now. Out of another space only when the page is nowhere in
 * it, for its file may have been renamed there and not been scanned yet. Throws IdUndecidedError when that cannot be told.
 */
async function mayTakeId(id: string, space: string, relPath: string): Promise<boolean> {
  try {
    const holder = await idHolder(id);
    if (!holder) return !(await leftByEarlierPage(id, space, false));
    if (holder.space_slug === space && holder.path === relPath) return true;
    const file = await holderFile(holder);
    if (file === 'there') return false;
    if (file === 'unknown') throw new IdUndecidedError(id);
    if (holder.space_slug === space) return true;
    if (!(await holderCarriesId(id, holder.space_slug))) return false;
    const look = await lookFor(id, holder.space_slug, space);
    if (!look) throw new IdUndecidedError(id);
    return look === 'gone' && !(await leftByEarlierPage(id, space, false));
  } catch (err) {
    if (err instanceof SpaceOwnershipLostError && err.space !== space) throw new IdUndecidedError(id);
    throw err;
  }
}

/** Whether the file of the page `id` of `space` has the id in it; one that never had it cannot have brought it elsewhere, nor be found by it. */
async function holderCarriesId(id: string, space: string): Promise<boolean> {
  if (DERIVED_ID_RE.test(id)) return false;
  if (!isLightFootprintSpace(space)) return true;
  const row = await queryOne<{ kind: string; file_id: string | null; read: boolean }>(
    `SELECT kind, frontmatter->>'id' AS file_id, meta_version >= $2 AS read FROM pages_index WHERE id = $1`,
    [id, INDEX_META_VERSION],
  );
  if (!row || row.kind !== 'doc') return true;
  if (!row.read) throw new IdUndecidedError(id);
  return row.file_id === id;
}

/** What a look through the files of a space found: the indexed pages whose file was gone before it began, and the ids in the files the index does not know. */
interface SpaceLook {
  at: number;
  gone: ReadonlySet<string>;
  carried: ReadonlySet<string>;
  /** Files whose front matter does not parse, as text. */
  unparsed: readonly string[];
}

/** By the space being scanned, then the space looked through: many files carried over at once share one look. */
const spaceLooks = new Map<string, Map<string, SpaceLook>>();
const SPACE_LOOK_MAX_AGE_MS = 5_000;

/** Whether the page `id`, whose file is not at its place in `space`, is elsewhere in it; undefined when that cannot be told. `forSpace` is the space whose file claims it. */
async function lookFor(id: string, space: string, forSpace: string): Promise<'gone' | 'there' | undefined> {
  const looks = spaceLooks.get(forSpace) ?? new Map<string, SpaceLook>();
  spaceLooks.set(forSpace, looks);
  let look = looks.get(space);
  // A page whose file went away after the look began may have been passed by.
  if (!look || !look.gone.has(id) || performance.now() - look.at > SPACE_LOOK_MAX_AGE_MS) {
    look = await lookThrough(space, forSpace);
    if (!look) return undefined;
    looks.set(space, look);
  }
  if (look.carried.has(id) || look.unparsed.some((text) => text.includes(id))) return 'there';
  return look.gone.has(id) ? 'gone' : undefined;
}

/**
 * Reads, without a lock and without writing, what the index of `space` does not know yet: every page file that is new or
 * changed, in whatever folder (scan-ignored ones too). Undefined when a part cannot be read, or git is at work there.
 */
async function lookThrough(space: string, forSpace: string): Promise<SpaceLook | undefined> {
  const at = performance.now();
  const repo = repoDir(space);
  const root = spaceDir(space);
  // A merge takes files away before it writes the new ones, and a sync sets restricted ones aside.
  const settled = async (): Promise<boolean> => {
    if (isSpacePaused(space) || gitSpaceLockBusy(space)) return false;
    const { runningGitLock } = await import('./gitLocks.js');
    // Half of a merge that was cut short may be on disk, whatever the age of its lock (readyToScan).
    const lock = (await git.mergeMarker(repo))?.file ?? (await runningGitLock(repo));
    if (lock) {
      // eslint-disable-next-line no-console
      console.warn(`[scan] ${forSpace}: a file claims the id of a page of ${space}, where git may be at work (${lock}); it waits for a later scan`);
      return false;
    }
    if (!(await git.hasHeldFiles(repo))) return true;
    // An old copy that stays aside because its path holds something newer is not in the way.
    const { untracked, tracked } = await git.pendingHeld(repo);
    return untracked.length === 0 && tracked.length === 0;
  };
  const gone = new Set<string>();
  const carried = new Set<string>();
  const unparsed: string[] = [];
  const known = new Map<string, { file_mtime: string | null; file_size: string | null }>();
  async function walk(dirAbs: string, dirRel: string): Promise<void> {
    for (const dirent of await spaceFs.readdir(dirAbs, { withFileTypes: true })) {
      const abs = path.join(dirAbs, dirent.name);
      const rel = dirRel ? `${dirRel}/${dirent.name}` : dirent.name;
      if (dirent.isDirectory()) {
        if (dirent.name !== '.git') await walk(abs, rel);
        continue;
      }
      const kind = dirent.isFile() ? pageFileKind(dirent.name) : undefined;
      if (kind !== 'doc' && kind !== 'table' && kind !== 'form' && kind !== 'board') continue;
      const row = known.get(rel);
      if (row?.file_mtime) {
        const stat = await spaceFs.stat(abs);
        if (new Date(row.file_mtime).getTime() === stat.mtime.getTime() && Number(row.file_size) === stat.size) continue;
      }
      const raw = (await readInOwnRepo(abs)).toString('utf8');
      try {
        const id = idInFile(kind, raw);
        if (id) carried.add(id);
      } catch {
        unparsed.push(raw);
      }
    }
  }
  try {
    if (!(await settled())) return undefined;
    const rows = await query<{ id: string; path: string; file_mtime: string | null; file_size: string | null }>('SELECT id, path, file_mtime, file_size FROM pages_index WHERE space_slug = $1', [space]);
    for (const row of rows) {
      known.set(row.path, row);
      if ((await presence(path.join(root, row.path))) === 'gone') gone.add(row.id);
    }
    await walk(root, '');
    return (await settled()) ? { at, gone, carried, unparsed } : undefined;
  } catch (err) {
    if (isConnectionFailure(err)) throw err;
    return undefined;
  }
}

/**
 * Postgres refuses a tsvector over 1 MB ("string is too long for tsvector").
 * A single ~1.8 MB page in a connected repository hit exactly that (prod,
 * 15.09): the upsert threw, the space never finished indexing, and — through
 * the boot scan — took the whole server down. The column keeps the full text;
 * only what goes into the search VECTOR is capped. ~600 KB of UTF-8 input keeps
 * the vector comfortably under the limit even for text with few repeated
 * words, and the first 600 KB of a page is what search realistically needs.
 * Sliced by characters so a multi-byte letter is never cut in half.
 */
const TSVECTOR_INPUT_BYTE_BUDGET = 600_000;
/** What is indexed of a text whose vector is still too long: many different short terms (as of Thai letters). */
const SHORT_TSVECTOR_INPUT_BYTE_BUDGET = 100_000;

/**
 * Runs `write` with the text that goes into the search vector of `body`: capped, then shorter, then none (the title
 * alone), for as long as PostgreSQL says the vector is too long (SQLSTATE 54000). Inside a transaction pass its
 * connection: the failed statement is rolled back to a savepoint, or nothing after it would run.
 */
export async function withIndexableText<T>(body: string, write: (text: string) => Promise<T>, client?: PoolClient): Promise<T> {
  const texts = [() => capForTsvector(body), () => capForTsvector(body, SHORT_TSVECTOR_INPUT_BYTE_BUDGET)];
  for (const text of texts) {
    await client?.query('SAVEPOINT folio_tsvector');
    try {
      const result = await write(text());
      await client?.query('RELEASE SAVEPOINT folio_tsvector');
      return result;
    } catch (err) {
      if ((err as { code?: string }).code !== '54000') throw err;
      await client?.query('ROLLBACK TO SAVEPOINT folio_tsvector');
    }
  }
  return write('');
}

export function capForTsvector(text: string, budget = TSVECTOR_INPUT_BYTE_BUDGET): string {
  if (Buffer.byteLength(text, 'utf8') <= budget) return text;
  let bytes = 0;
  let end = 0;
  for (const ch of text) {
    const size = Buffer.byteLength(ch, 'utf8');
    if (bytes + size > budget) break;
    bytes += size;
    end += ch.length;
  }
  return text.slice(0, end);
}

// ---------------------------------------------------------------------------
// Boot-time layout migration + repo registration (round 3)
// ---------------------------------------------------------------------------

async function listDirs(dir: string): Promise<string[]> {
  try {
    const dirents = await spaceFs.readdir(dir, { withFileTypes: true });
    return dirents.filter((d) => d.isDirectory() && !d.name.startsWith('.')).map((d) => d.name);
  } catch (err) {
    rethrowRefusal(err);
    return [];
  }
}

/** data/spaces/<slug> (round 1/2 layout) -> data/repos/<slug>, git-initialized if not already a repo. Runs once per directory (skips any slug already present under data/repos). */
export async function migrateLegacySpaces(): Promise<void> {
  const legacySlugs = await listDirs(LEGACY_SPACES_DIR);
  if (legacySlugs.length === 0) return;
  await spaceFs.mkdir(REPOS_DIR, { recursive: true });
  const alreadyMigrated = new Set(await listDirs(REPOS_DIR));

  for (const slug of legacySlugs) {
    if (alreadyMigrated.has(slug)) continue;
    const from = path.join(LEGACY_SPACES_DIR, slug);
    const to = path.join(REPOS_DIR, slug);
    await spaceFs.rename(from, to);
    if (!(await git.isGitRepo(to))) {
      await git.initWithCommit(to, 'init: import existing space');
    }
    // eslint-disable-next-line no-console
    console.log(`[migrate] moved data/spaces/${slug} -> data/repos/${slug}`);
  }
}

async function peekTitleFromRoot(dir: string): Promise<string | null> {
  for (const filename of ['index.md', 'index.mdx', 'README.md', 'README.mdx']) {
    try {
      const raw = await spaceFs.readFile(path.join(dir, filename), 'utf8');
      const title = extractH1(matter(raw).content);
      if (title) return title;
    } catch (err) {
      rethrowRefusal(err);
      /* try the next filename */
    }
  }
  return null;
}

/** For every non-empty dir under data/repos not yet in the `spaces` registry, insert a row (rootPath '', no remote -> status 'local'). Visibility stays membership-based — an auto-registered space is invisible to non-admins until someone adds members, by design. The repository of a dir without one is created before the space's first scan, outside the boot lock (ensureSpaceRepository). Returns the dirs that are spaces afterwards; `onlySlugs` narrows the dirs considered (tests). */
export async function registerReposOnBoot(onlySlugs?: readonly string[]): Promise<string[]> {
  await spaceFs.mkdir(REPOS_DIR, { recursive: true });
  const dirs = await listDirs(REPOS_DIR);
  const slugs = onlySlugs ? dirs.filter((slug) => onlySlugs.includes(slug)) : dirs;
  const registered: string[] = [];
  for (const slug of slugs) {
    if (await spaceExists(slug)) {
      registered.push(slug);
      continue;
    }
    // Dot-prefixed names (listDirs drops them) are hidden or temp dirs. An empty directory is a leftover reservation (uniqueSpaceSlug), not a space. Any other name registers as it is: a dropped-in folder or Obsidian vault keeps its name.
    if (slug.startsWith('.')) continue;
    const dir = path.join(REPOS_DIR, slug);
    if ((await spaceFs.readdir(dir).catch(unlessRefused([]))).length === 0) {
      // eslint-disable-next-line no-console
      console.warn(`[boot] skipped repo "${slug}": the directory is empty or unreadable`);
      continue;
    }
    // A directory the trash holds the slug of (e.g. left by a refused creation) is not adopted: the new space would inherit that trash.
    if (await isSpaceSlugTaken(slug)) {
      // eslint-disable-next-line no-console
      console.warn(`[boot] skipped repo "${slug}": the trash still holds its slug`);
      continue;
    }
    const name = (await peekTitleFromRoot(dir)) ?? humanize(slug);
    // A folder dropped in with an `.obsidian/` inside is a vault: register it light, so the first scan writes nothing into it.
    const vault = await isObsidianVault(dir);
    // Nobody holds this slug, so a token stored under it is an orphan (a refused creation, an older purge): fail closed.
    try {
      await removeSpaceToken(slug);
    } catch (err) {
      // eslint-disable-next-line no-console
      console.error(`[boot] skipped repo "${slug}": could not remove the orphan git token under its slug:`, err);
      continue;
    }
    await query(
      `INSERT INTO spaces (slug, name, repo_url, branch, root_path, status, light_footprint) VALUES ($1, $2, NULL, 'main', '', 'local', $3) ON CONFLICT (slug) DO NOTHING`,
      [slug, name, vault],
    );
    registered.push(slug);
    // eslint-disable-next-line no-console
    console.log(
      `[boot] registered pre-existing folder as space "${slug}"${vault ? ' (Obsidian vault: light footprint)' : ''}; it has no members yet, so nobody sees it: an instance administrator adds them under Administration > Access > Spaces`,
    );
  }
  return registered;
}

export async function canInitializeSpaceRepository(slug: string): Promise<boolean> {
  const row = await queryOne<{ repo_url: string | null }>('SELECT repo_url FROM spaces WHERE slug = $1', [slug]);
  return !!row && !row.repo_url;
}

/**
 * A folder dropped into data/repos has no `.git`: without one no edit is ever committed and page history fails. It
 * gets one here, with a first commit of the files as they are. Also for a space an older version registered that way,
 * which is why this runs at every boot and not only at registration. Not for a space with a remote: a new history would
 * have nothing in common with the remote's, and its sync already reports the missing repository.
 *
 * Runs from the boot scan, not under the boot lock: committing a large folder can take longer than another process waits
 * for that lock. The caller holds the space's lock. A failure is logged, never thrown: the pages are indexed either way,
 * and the next boot tries again.
 */
async function ensureSpaceRepository(slug: string, signal?: AbortSignal): Promise<void> {
  try {
    if (!(await canInitializeSpaceRepository(slug))) return;
    const { created } = await git.ensureRepository(repoDir(slug), 'init: import existing folder', signal);
    if (!created) return;
    // eslint-disable-next-line no-console
    console.log(`[boot] space "${slug}" had no git repository: created one with its files as the first commit`);
  } catch (err) {
    // eslint-disable-next-line no-console
    console.error(`[boot] space "${slug}" has no usable git repository, its edits are not committed until a start succeeds in creating one:`, err);
    // Usual with Docker: a mounted or copied folder keeps its owner from the host, the server runs as another user.
    if (err instanceof git.GitError && err.stderr.includes('dubious ownership')) {
      // eslint-disable-next-line no-console
      console.error(`[boot] space "${slug}": git refuses a folder owned by another user. Give ${repoDir(slug)} to the user Folio runs as (chown -R) and restart.`);
    }
  }
}

async function refreshRootPathCache(): Promise<void> {
  const rows = await query<{ slug: string; root_path: string; light_footprint: boolean }>('SELECT slug, root_path, light_footprint FROM spaces');
  rootPathCache.clear();
  lightFootprintCache.clear();
  for (const row of rows) rememberSpaceCaches(row.slug, row.root_path ?? '', row.light_footprint === true);
}

/** A native Folio space's metadata file (`<slug>.folio`, not the light dotfile `.<slug>.folio`) sits at `dirAbs`: the repository was a Folio space before. */
async function holdsNativeFolioMeta(dirAbs: string): Promise<boolean> {
  try {
    return (await spaceFs.readdir(dirAbs, { withFileTypes: true })).some((e) => e.isFile() && !e.name.startsWith('.') && e.name.endsWith('.folio'));
  } catch (err) {
    rethrowRefusal(err);
    return false;
  }
}

/** An Obsidian vault keeps its settings in `.obsidian/` at its root. */
async function isObsidianVault(dirAbs: string): Promise<boolean> {
  try {
    return (await spaceFs.stat(path.join(dirAbs, '.obsidian'))).isDirectory();
  } catch (err) {
    rethrowRefusal(err);
    return false;
  }
}

// ---------------------------------------------------------------------------
// Scanning (streaming: one file's body in memory at a time; skips unchanged
// files via (mtime, size) staleness so a re-scan of an unchanged 16k-file
// repo does almost no work — DEV-PLAN round 4 scan-perf follow-up)
// ---------------------------------------------------------------------------

/** Stable id for a doc whose frontmatter can't be parsed (see indexDocFile) — derived, never written into the file. Not one another page holds, as in freePathId. */
async function unparseableDocId(space: string, relPath: string): Promise<string> {
  for (let attempt = 0; ; attempt++) {
    const id = `unparsed-${createHash('sha1').update(`${space}\0${relPath}${attempt === 0 ? '' : `\0${attempt}`}`).digest('hex').slice(0, 20)}`;
    if (await mayHaveDerivedId(id, space, relPath, false)) return id;
  }
}

/**
 * Whether the `id` a doc, table, form or board file carries can be its page id. Another tool's
 * `id:` (Docusaurus/Jest `id: intro`) is unique neither across folders nor
 * across spaces: two connected docs folders carrying `id: intro` fought over one
 * pages_index row, each scan moving it (and every later write through it) to the
 * space scanned last — an edit in one space landed in the other space's file.
 * The file's id is NOT used when
 *  - another page whose file still exists already holds it (a copy, the same id
 *    in another folder or another space). A rename or move — Folio's or a `git
 *    mv` — leaves the old row pointing at a file that is gone, so the id follows
 *    the file exactly as before (out of another space only once the page is
 *    nowhere in it, see mayTakeId);
 *  - this path already has a row under a different id (given by an earlier
 *    collision): adopting the file's id now would collide with that row on
 *    (space_slug, path) and the file could never be indexed again.
 * Such a file gets an index-only id (resolveIndexOnlyId), and is left
 * as it is (docFileId, boardFileId).
 */
async function fileIdIsOwn(fileId: string, space: string, relPath: string): Promise<boolean> {
  if (TEMPORARY_RULE_RE.test(fileId)) return false;
  const atPath = await pageIdAt(space, relPath, fileId);
  if (atPath) return atPath === fileId;
  // Derived from a path: the page that has it, or whose rule waits for it, does not carry it in its file.
  if (DERIVED_ID_RE.test(fileId) && (await queryOne('SELECT 1 FROM pages_index WHERE id = $1 UNION ALL SELECT 1 FROM page_access WHERE page_id = $1', [fileId]))) return false;
  return mayTakeId(fileId, space, relPath);
}

/**
 * The id of the page at `relPath`: its index row's, else the one that a restriction keeps for a page out of the index
 * (scan-ignored): without it the page would come back under another id, and open. A file with an id nobody else holds
 * (`fileId`) may be another page put there: then only an id that no file carries counts, or the rule of a page whose file
 * had that very id when it left the index (noteFileIds).
 */
async function pageIdAt(space: string, relPath: string, fileId?: string): Promise<string | undefined> {
  const indexed = await getEntryIdByExactPath(space, relPath);
  if (indexed) return indexed;
  const rules = await query<{ id: string; file_id: string | null }>('SELECT page_id AS id, file_id FROM page_access WHERE space_slug = $1 AND last_path = $2 ORDER BY created_at, page_id', [space, relPath]);
  return rules.find(({ id, file_id }) => !TEMPORARY_RULE_RE.test(id) && (fileId === undefined || file_id === fileId || INDEX_ONLY_ID_RE.test(id) || id.startsWith('unparsed-')))?.id;
}

/** The page id of a table, form or board whose file carries `fileId`: that one, or an index-only id when it is not its own (see fileIdIsOwn). */
async function carriedPageId(kind: 'table' | 'form' | 'board', fileId: string, space: string, relPath: string, abs: string, size: number): Promise<string> {
  return takeIdClaim(abs) ?? ((await fileIdIsOwn(fileId, space, relPath)) ? fileId : resolveIndexOnlyId(kind, space, relPath, abs, size));
}

/** The id in the page file at `abs`, whoever has it; undefined when it carries none, cannot be read, or is of a kind that never does. */
async function carriedId(abs: string): Promise<string | undefined> {
  const kind = pageFileKind(path.basename(abs));
  if (kind !== 'doc' && kind !== 'table' && kind !== 'form' && kind !== 'board') return undefined;
  try {
    return idInFile(kind, (await readInOwnRepo(abs)).toString('utf8'));
  } catch (err) {
    rethrowRefusal(err);
    return undefined;
  }
}

/** The id in the text of a page file; throws when its front matter does not parse. */
function idInFile(kind: 'doc' | 'table' | 'form' | 'board', raw: string): string | undefined {
  const id: unknown = kind === 'board' ? splitBoardHeader(raw).id : matter(raw, {}).data.id;
  return typeof id === 'string' && id ? id : undefined;
}

/** Before the restricted pages `leaving` lose their index rows: notes the id in the file of each, see pageIdAt, and what tells that file from another one, see upsertPagesIndexRow. */
async function noteFileIds(space: string, leaving: Array<{ id: string; path: string; file_mtime: string | null; file_size: string | null }>): Promise<void> {
  for (const page of leaving) {
    const fileId = await carriedId(path.join(spaceDir(space), page.path));
    await query(`UPDATE page_access SET file_id = $2, file_mtime = COALESCE($3::timestamptz, 'epoch'), file_size = COALESCE($4::bigint, 0) WHERE page_id = $1`, [page.id, fileId ?? null, page.file_mtime, page.file_size]);
  }
}

/**
 * The rule for a page that meets the index for the first time, when its file carries the id of a restricted page and was
 * refused it, while it cannot be excluded that this file is the page that was restricted:
 *  - after the update of a space where files could share an id (`settle`, migration 087): until now this one was closed by
 *    the id it carries;
 *  - the restricted page moved in this very scan (`moved`), so the two files arrived together;
 *  - the restricted page was at another place of this space before that file, or another space, got its id;
 *  - the restricted page is not at its place now.
 * Any other such file is just a copy, with no rule: whoever can push could close a folder to everybody otherwise. For the
 * same reason the rule closes the page only, when other pages were below it already, unless the file is known to be the
 * page (`stat`) or is at its old place.
 */
async function refusedTwin(entry: PageIndexEntry, stat: { mtime: Date; size: number }, settle: boolean, moved: ReadonlySet<string>): Promise<PageAccessRule | undefined> {
  if (!INDEX_ONLY_ID_RE.test(entry.id)) return undefined;
  const carried = entry.kind === 'doc' && entry.frontmatter ? entry.frontmatter.id : await carriedId(entry.absPath);
  if (typeof carried !== 'string' || !carried || carried === entry.id || TEMPORARY_RULE_RE.test(carried)) return undefined;
  const rule = await queryOne<{ owner_id: string; space_slug: string | null }>('SELECT owner_id, space_slug FROM page_access WHERE page_id = $1', [carried]);
  const left = await queryOne<{ owner_id: string; last_path: string; file_mtime: Date | null; file_size: string | null }>(
    'SELECT owner_id, last_path, file_mtime, file_size FROM page_access_left WHERE space_slug = $1 AND page_id = $2',
    [entry.space, carried],
  );
  if (!rule && !left) return undefined;
  const settling = settle && rule?.space_slug === entry.space;
  if (!settling && !moved.has(carried) && !left) {
    try {
      const holder = await idHolder(carried);
      if (holder && (await holderFile(holder)) === 'there') return undefined;
    } catch (err) {
      if (err instanceof SpaceOwnershipLostError && err.space !== entry.space) throw new IdUndecidedError(carried);
      throw err;
    }
  }
  const known = left && (left.last_path === entry.relPath || (left.file_mtime && new Date(left.file_mtime).getTime() === stat.mtime.getTime() && Number(left.file_size) === stat.size));
  const prefix = childPrefixOf({ path: entry.relPath, kind: entry.kind, isIndex: entry.isIndex });
  const pageOnly =
    !settling && !known && !!prefix &&
    !!(await queryOne(`SELECT 1 FROM pages_index WHERE space_slug = $1 AND path COLLATE "C" >= $2 AND path COLLATE "C" < $3 LIMIT 1`, [entry.space, prefix, `${prefix.slice(0, -1)}0`]));
  const grants = rule ? await query<{ user_id: string | null; group_id: string | null; role: 'viewer' | 'editor' }>('SELECT user_id, group_id, role FROM page_access_grants WHERE page_id = $1', [carried]) : [];
  // eslint-disable-next-line no-console
  console.warn(`[scan] ${entry.space}/${entry.relPath}: has the id of a restricted page, gets the same restriction`);
  return {
    ownerId: (rule ?? left!).owner_id,
    claimed: { id: carried, pageOnly },
    grants: grants.flatMap((g) => (g.user_id ? [{ userId: g.user_id, role: g.role }] : [])),
    groupGrants: grants.flatMap((g) => (g.group_id ? [{ groupId: g.group_id, role: g.role }] : [])),
  };
}

/** Set by an indexer that wrote the file it indexes (an id stamped into a file without one), so the scan stores the post-write mtime/size. */
interface RewriteMark {
  rewritten: boolean;
}

async function indexDocFile(space: string, relPath: string, abs: string, mtime: Date, isIndex: boolean, size: number, mark?: RewriteMark): Promise<PageIndexEntry | null> {
  let raw: string;
  try {
    raw = await spaceFs.readFile(abs, 'utf8');
  } catch (err) {
    rethrowRefusal(err);
    return null;
  }
  // gray-matter THROWS on YAML it can't parse — and hand-written frontmatter
  // breaks it all the time (`title: Fix: login` is an "incomplete explicit
  // mapping pair"; an unclosed quote runs off the end of the stream). Unguarded,
  // one such file aborted scanSpace for the WHOLE space, and during
  // createSpaceFromRepo that surfaced as a bare 500 after the space row was
  // already inserted: the owner's three attempts to connect a repo's `_tasks`
  // folder left three invisible orphan spaces on prod (15.09). indexTableFile
  // below has carried exactly this guard for a while; the doc indexer didn't.
  //
  // A file we can't parse is still indexed — as its raw text, so it shows up
  // and can be opened and fixed — but it is NEVER rewritten: persisting an id
  // into frontmatter we failed to read would mean re-serialising content we
  // don't understand. Its id is therefore derived from (space, path) rather
  // than stored, which keeps it stable across rescans for as long as the file
  // stays put.
  let parsed: FrontMatterFile;
  try {
    // With options, or the error is lost: the text would pass for a document without front matter, get another id and
    // be rewritten.
    parsed = matter(raw, {});
  } catch (err) {
    // eslint-disable-next-line no-console
    console.warn(`[scan] ${space}/${relPath}: unreadable frontmatter, indexing as plain text:`, err instanceof Error ? err.message.split('\n')[0] : err);
    return {
      // A Folio move claimed the id it had (claimIdsForMove): keep it rather than re-deriving from the new path.
      id: takeIdClaim(abs) ?? (await pageIdAt(space, relPath)) ?? (await unparseableDocId(space, relPath)),
      space,
      relPath,
      absPath: abs,
      kind: 'doc',
      isIndex,
      dirPath: posixParent(relPath),
      title: extractH1(raw) ?? titleFallback(relPath, 'doc'),
      order: ORDER_SENTINEL,
      explicitOrder: undefined,
      status: 'published',
      explicitStatus: undefined,
      icon: undefined,
      cover: undefined,
      updatedAt: mtime.toISOString(),
      body: raw,
      frontmatter: {},
    };
  }
  const fileId = typeof parsed.data.id === 'string' && parsed.data.id ? (parsed.data.id as string) : null;
  let id: string;
  const body = parsed.content;
  const explicitOrder = numericOrder(parsed.data.order);
  const explicitStatus = validStatus(parsed.data.status);
  const icon = validStringField(parsed.data.icon);
  const cover = validStringField(parsed.data.cover);
  if (fileId && (await fileIdIsOwn(fileId, space, relPath))) {
    // The file's own id wins; a claim for this path (if any) is spent anyway.
    takeIdClaim(abs);
    id = fileId;
  } else if (fileId || isLightFootprintSpace(space)) {
    // Light footprint: the id lives in pages_index only, never in the file.
    // So does the id of a file whose `id:` another page holds (fileIdIsOwn).
    id = await resolveIndexOnlyId('doc', space, relPath, abs, size);
  } else {
    // No id in the file: the Folio operation that put it here (a claim), else the page already indexed at this path
    // (its id was stripped from the file), else an id derived from space + path - never a random one, so a rebuilt
    // index or a second instance on the same files gives this page the same id (see "Stable page ids").
    id = takeIdClaim(abs) ?? (await getEntryIdByExactPath(space, relPath)) ?? (await freeStableId(space, relPath));
    await persistDocFrontmatter(abs, { id, order: explicitOrder, status: explicitStatus, icon, cover }, body, { raw });
    if (mark) mark.rewritten = true;
  }
  return {
    id,
    space,
    relPath,
    absPath: abs,
    kind: 'doc',
    isIndex,
    dirPath: posixParent(relPath),
    title: extractH1(body) ?? (singleLine(validStringField(parsed.data.title) ?? '') || undefined) ?? titleFallback(relPath, 'doc'),
    order: explicitOrder ?? ORDER_SENTINEL,
    explicitOrder,
    status: explicitStatus ?? 'published',
    explicitStatus,
    icon,
    cover,
    updatedAt: mtime.toISOString(),
    body,
    frontmatter: parsed.data as Record<string, unknown>,
  };
}

async function indexBoardFile(space: string, relPath: string, abs: string, mtime: Date, size: number, mark?: RewriteMark): Promise<PageIndexEntry | null> {
  let raw: string;
  try {
    raw = await spaceFs.readFile(abs, 'utf8');
  } catch (err) {
    rethrowRefusal(err);
    return null;
  }
  // `order` is read straight back out of the file's own comment block, so an
  // explicit board order survives a full index rebuild (drop pages_index,
  // rescan) exactly like a doc's frontmatter `order` does.
  const header = splitBoardHeader(raw);
  let id = header.id && (await carriedPageId('board', header.id, space, relPath, abs, size));
  if (!id) {
    id = takeIdClaim(abs) ?? (await getEntryIdByExactPath(space, relPath)) ?? (await freeStableId(space, relPath));
    await writeFileAtomic(abs, withBoardId(raw, id));
    if (mark) mark.rewritten = true;
  }
  return {
    id,
    space,
    relPath,
    absPath: abs,
    kind: 'board',
    isIndex: false,
    dirPath: posixParent(relPath),
    // A header-less board (every pre-existing one, until someone renames it)
    // keeps showing its filename exactly as before — non-destructive,
    // backward-compatible migration, not a gap.
    title: (header.title && singleLine(header.title)) || titleFallback(relPath, 'board'),
    // No order comment -> the sentinel, i.e. "sorts after every explicitly
    // ordered sibling, then by title" — the pre-existing behaviour, never a
    // random slot.
    order: header.order ?? ORDER_SENTINEL,
    explicitOrder: header.order,
    status: 'published',
    icon: header.icon,
    updatedAt: mtime.toISOString(),
  };
}

// ---------------------------------------------------------------------------
// Index-only page ids: binary page files (PDF, round PDF; DOCX/XLSX/PPTX,
// round OFFICE) and docs of a light-footprint space (isLightFootprintSpace)
//
// A pdf/office page is the owner's own binary file from their repository, so
// Folio NEVER writes into it. (A first version stamped a /FolioID into every
// PDF's catalog via a full re-serialize: the first scan would have rewritten
// every PDF in every repo, committed and pushed them, and broken signed
// documents.) A doc in a light-footprint space is someone's product
// documentation: stamping an `id` into every file would be a mass diff. For
// both, the id lives only in pages_index, resolved in this order:
//  1. a claim registered by the Folio operation that just put the file at
//     this path — create, move, copy, slug rename, trash restore (claimPageId);
//  2. the existing index row at the same path (the ordinary rescan);
//  3. an index row of the SAME kind and size whose file is gone from disk —
//     a rename/move Folio did not perform itself (`git mv` in a pull);
//  4. otherwise a deterministic id from space + path, so a rebuilt index
//     gets the same id back for a file that never moved.
// (A doc that already carries an `id` in its front matter keeps using it.)
const pageIdClaims = new Map<string, string>();
/** Per scan: orphaned rows already handed to a renamed file, so two same-size files of the same kind can't take one id. Reset at the start of scanSpace. */
const indexOnlyOrphanClaims = new Map<string, Set<string>>();

/** Pins the id the next scan gives the page file at `abs` when the file does not carry one itself — see "Index-only page ids" above. */
export function claimPageId(abs: string, id: string): void {
  pageIdClaims.set(path.resolve(abs), id);
}
/** The pdf/office name of claimPageId, kept for existing callers. */
export const claimBinaryId = claimPageId;

function takeIdClaim(abs: string): string | undefined {
  const key = path.resolve(abs);
  const claimed = pageIdClaims.get(key);
  if (claimed) pageIdClaims.delete(key);
  return claimed;
}

type IndexOnlyKind = 'doc' | 'table' | 'form' | 'board' | 'pdf' | 'office' | 'canvas' | 'base' | 'artifact';

function pathIdFor(kind: IndexOnlyKind, space: string, relPath: string, attempt: number): string {
  const seed = attempt === 0 ? `${space}\0${relPath}` : `${space}\0${relPath}\0${attempt}`;
  return `${kind}-${createHash('sha1').update(seed).digest('hex').slice(0, 24)}`;
}

/** Step 4: the path's deterministic id — unless another page already holds it (a page created here and moved away since), then the next one in the same sequence. */
async function freePathId(kind: IndexOnlyKind, space: string, relPath: string, made = false): Promise<string> {
  for (let attempt = 0; ; attempt++) {
    const id = pathIdFor(kind, space, relPath, attempt);
    if (await mayHaveDerivedId(id, space, relPath, made)) return id;
  }
}

// ---------------------------------------------------------------------------
// Stable page ids: the same page, the same id, after the instance is rebuilt
//
// A page's id is the whole of its URL (/s/<space>/p/<id>, /public/<slug>/p/<id>),
// so an id that changes kills every link ever sent. Where the id lives:
//  - docs: front matter `id` (native spaces), the board's header comment, a
//    table's / form's own front matter — written with the content, so a database
//    rebuilt from the repository (drop pages_index, rescan; a fresh instance
//    connected to the same repository) gives every page the same id back;
//  - light-footprint docs, PDFs, Office files, bases, artifacts: no id in the
//    file, so the id is derived from space + path (pathIdFor above);
//  - a file that arrives WITHOUT an id (hand-made, a copy from elsewhere, a
//    repository that was never opened in Folio): its id used to be a random ULID,
//    which exists only in this instance's copy until the next sync — a rebuild
//    before that, or a second instance on the same files, invented another one.
//    Now it is derived from space + path (stableUlid), after the index row at that
//    path (if any) has had its say.
//  - a page created through the API on an instance that is rebuilt from a script
//    (the public demo's daily reset): FOLIO_STABLE_IDS=1 makes the id of a NEW page
//    the same derived value, so the reset instance hands out the ids of the
//    previous one. Off by default: on an ordinary instance deleting a page and
//    creating another at its path must not resurrect the old id.
// ---------------------------------------------------------------------------

const CROCKFORD = '0123456789ABCDEFGHJKMNPQRSTVWXYZ';

/** A ULID-shaped (26 Crockford characters, valid for createPageBodySchema.id) id that is a pure function of space + path (+ attempt, for the rare collision). */
export function stableUlid(space: string, relPath: string, attempt = 0): string {
  const seed = `folio-stable-id\0${space}\0${relPath}${attempt === 0 ? '' : `\0${attempt}`}`;
  const digest = createHash('sha1').update(seed).digest();
  let bits = 0;
  let acc = 0;
  let out = '';
  for (const byte of digest) {
    acc = (acc << 8) | byte;
    bits += 8;
    while (bits >= 5 && out.length < 26) {
      bits -= 5;
      out += CROCKFORD[(acc >> bits) & 31];
    }
    acc &= (1 << bits) - 1;
    if (out.length === 26) break;
  }
  // A real ULID's first character is 0-7 (48-bit timestamp); keep that so nothing that validates the shape objects.
  return `${CROCKFORD[CROCKFORD.indexOf(out[0]) & 7]}${out.slice(1)}`;
}

/** FOLIO_STABLE_IDS=1: pages CREATED through the API get stableUlid ids too (the demo's reset). */
export function stableIdsEnabled(): boolean {
  return ['1', 'true', 'yes', 'on'].includes((process.env.FOLIO_STABLE_IDS ?? '').trim().toLowerCase());
}

/** The path's stableUlid — unless another page already holds it (then the next one in the same sequence). */
async function freeStableId(space: string, relPath: string, made = false): Promise<string> {
  for (let attempt = 0; ; attempt++) {
    const id = stableUlid(space, relPath, attempt);
    if (await mayHaveDerivedId(id, space, relPath, made)) return id;
  }
}

/** The id of a page about to be created at `relPath`: stable when FOLIO_STABLE_IDS is on, else a fresh ULID. */
async function newPageIdAt(space: string, relPath: string): Promise<string> {
  return stableIdsEnabled() ? freeStableId(space, relPath, true) : ulid();
}

/**
 * An id a link used before: the current page of `space` whose derived id (any of the path ids, or stableUlid) is
 * `oldId` — what the link meant when the page had no id in its file, or before the file gained one. Undefined when
 * no page matches. Only runs on a miss (a 404 on its way to a "moved or removed" screen), never on a hit.
 */
export async function findMovedPage(space: string, oldId: string): Promise<PageIndexEntry | undefined> {
  if (!/^(?:(?:doc|pdf|office|canvas|base|artifact)-[0-9a-f]{24}|[0-9A-HJKMNP-TV-Z]{26})$/.test(oldId)) return undefined;
  const now = Date.now();
  let cached = derivedIdCache.get(space);
  if (!cached || now - cached.at > DERIVED_ID_TTL_MS) {
    // One pass over the space, kept for a moment: a public 404 is anonymous, so a flood of well-shaped unknown ids must not each cost a pass.
    const rows = await query<{ id: string; path: string }>('SELECT id, path FROM pages_index WHERE space_slug = $1 LIMIT 50000', [space]);
    const map = new Map<string, string>();
    for (const row of rows) {
      map.set(stableUlid(space, row.path), row.id);
      for (const kind of ['doc', 'pdf', 'office', 'canvas', 'base', 'artifact'] as const) map.set(pathIdFor(kind, space, row.path, 0), row.id);
    }
    cached = { at: now, map };
    derivedIdCache.set(space, cached);
  }
  const id = cached.map.get(oldId);
  return id && id !== oldId ? getEntry(id) : undefined;
}

const DERIVED_ID_TTL_MS = 30_000;
const derivedIdCache = new Map<string, { at: number; map: Map<string, string> }>();

/** For a file without an id of its own: it carries none, or one that another page holds. */
async function resolveIndexOnlyId(kind: IndexOnlyKind, space: string, relPath: string, abs: string, size: number): Promise<string> {
  const claimed = takeIdClaim(abs);
  if (claimed) return claimed;
  const byPath = await pageIdAt(space, relPath);
  if (byPath) return byPath;

  const taken = indexOnlyOrphanClaims.get(space) ?? new Set<string>();
  indexOnlyOrphanClaims.set(space, taken);
  const candidates = await query<{ id: string; path: string }>(
    'SELECT id, path FROM pages_index WHERE space_slug = $1 AND kind = $2 AND file_size = $3',
    [space, kind, size],
  );
  for (const candidate of candidates) {
    if (taken.has(candidate.id)) continue;
    // A table, form or board whose id is in its file: that file, moved, brings the id itself.
    if ((kind === 'table' || kind === 'form' || kind === 'board') && !INDEX_ONLY_ID_RE.test(candidate.id)) continue;
    const file = await holderFile({ space_slug: space, path: candidate.path });
    // This may be that file, moved: as a page of its own it would be open.
    if (file === 'unknown' && (await queryOne('SELECT 1 FROM page_access WHERE page_id = $1', [candidate.id]))) throw new IdUndecidedError(candidate.id);
    if (file !== 'gone') continue;
    taken.add(candidate.id);
    return candidate.id;
  }
  return freePathId(kind, space, relPath);
}

/**
 * Claims, for the files that moved from `srcAbs` (a page file or a whole
 * directory) to `destAbs`, the ids of the pages whose id is not in the file
 * (pdf/office; a file whose id another page has; the claim is simply spent when
 * the file carries its own). Call between the rename, which can fail, and the scan: it reads the index rows of the old paths.
 */
async function claimIdsForMove(space: string, srcAbs: string, destAbs: string): Promise<void> {
  const srcRel = path.relative(spaceDir(space), srcAbs).split(path.sep).join('/');
  const rows = await query<{ id: string; path: string }>(
    `SELECT id, path FROM pages_index
      WHERE space_slug = $1
        AND (path = $2 OR substr(path, 1, length($3)) = $3)`,
    [space, srcRel, `${srcRel}/`],
  );
  for (const row of rows) {
    claimPageId(row.path === srcRel ? destAbs : path.join(destAbs, ...row.path.slice(srcRel.length + 1).split('/')), row.id);
  }
}

/** Shared by indexPdfFile, indexOfficeFile and indexBaseFile — same id resolution, same "never read the bytes" rule, same non-searchable stub shape. */
async function indexBinaryFile(kind: 'pdf' | 'office' | 'base', space: string, relPath: string, abs: string, mtime: Date): Promise<PageIndexEntry | null> {
  // stat only — the bytes are never read, let alone rewritten (see "Binary page files").
  let size: number;
  try {
    size = (await spaceFs.stat(abs)).size;
  } catch (err) {
    rethrowRefusal(err);
    return null;
  }
  const id = await resolveIndexOnlyId(kind, space, relPath, abs, size);

  // A pdf/office page's order/icon live ONLY in this row (see setBinaryPageOrder's
  // doc comment for the trade-off) — nothing on disk carries them, so this scan
  // must inherit whatever the row already has under this SAME id or a rescan
  // (and a rename resolveIndexOnlyId just followed) would silently reset both back
  // to the defaults below. Looked up by id, not by relPath, precisely because
  // resolveIndexOnlyId may have just carried this id over from a different path.
  const existing = await queryOne<{ sort_order: number | null; icon: string | null }>(
    'SELECT sort_order, icon FROM pages_index WHERE id = $1',
    [id],
  );

  return {
    id,
    space,
    relPath,
    absPath: abs,
    kind,
    isIndex: false,
    dirPath: posixParent(relPath),
    title: titleFallback(relPath, kind),
    order: existing?.sort_order ?? ORDER_SENTINEL,
    explicitOrder: existing?.sort_order ?? undefined,
    status: 'published',
    icon: existing?.icon ?? undefined,
    updatedAt: mtime.toISOString(),
    // No plain_text — search by title only (see upsertPagesIndexRow: only
    // 'doc'/'table' populate plainText, so this stays null for tsvector too).
    body: undefined,
  };
}

function indexPdfFile(space: string, relPath: string, abs: string, mtime: Date): Promise<PageIndexEntry | null> {
  return indexBinaryFile('pdf', space, relPath, abs, mtime);
}

/** A .docx/.xlsx/.pptx file becomes a kind:'office' page — same machinery as a pdf, see "Binary page files" above. */
function indexOfficeFile(space: string, relPath: string, abs: string, mtime: Date): Promise<PageIndexEntry | null> {
  return indexBinaryFile('office', space, relPath, abs, mtime);
}

/**
 * A `.canvas` file (JSON Canvas 1.0, Obsidian) becomes a kind:'canvas' page.
 * Like a pdf the file is NEVER written — its id lives in pages_index only
 * (resolveIndexOnlyId), order and icon in the row. Unlike a pdf it is READ: the
 * search text is its group labels, text cards, link URLs and edge labels
 * (shared/canvas/text.ts canvasSearchText), and the parsed document travels on
 * the entry to the page index (file cards and the links / tags inside text
 * cards — indexCanvasMeta). A file over CANVAS_MAX_BYTES or one that is not
 * valid JSON is still a page (it opens on a readable error), searchable by title.
 */
async function indexCanvasFile(space: string, relPath: string, abs: string, mtime: Date): Promise<PageIndexEntry | null> {
  let size: number;
  try {
    size = (await spaceFs.stat(abs)).size;
  } catch (err) {
    rethrowRefusal(err);
    return null;
  }
  const id = await resolveIndexOnlyId('canvas', space, relPath, abs, size);
  const existing = await queryOne<{ sort_order: number | null; icon: string | null }>('SELECT sort_order, icon FROM pages_index WHERE id = $1', [id]);
  let readFailed = false;
  const canvasDoc = size <= CANVAS_MAX_BYTES ? await readCanvasDocument(abs, () => { readFailed = true; }) : undefined;
  return {
    id,
    space,
    relPath,
    absPath: abs,
    kind: 'canvas',
    isIndex: false,
    dirPath: posixParent(relPath),
    title: titleFallback(relPath, 'canvas'),
    order: existing?.sort_order ?? ORDER_SENTINEL,
    explicitOrder: existing?.sort_order ?? undefined,
    status: 'published',
    icon: existing?.icon ?? undefined,
    updatedAt: mtime.toISOString(),
    body: canvasDoc ? canvasSearchText(canvasDoc) : '',
    canvasDoc: canvasDoc ?? { nodes: [], edges: [] },
    contentUnread: readFailed || undefined,
  };
}

/** The parsed document of a `.canvas` file; undefined when it cannot be read or is not a JSON Canvas. */
async function readCanvasDocument(abs: string, onReadError?: () => void): Promise<CanvasDocument | undefined> {
  let raw: string;
  try {
    raw = (await readInOwnRepo(abs)).toString('utf8');
  } catch (err) {
    rethrowRefusal(err);
    const code = (err as NodeJS.ErrnoException | null)?.code;
    if (typeof code === 'string' && code !== 'ENOENT' && code !== 'ENOTDIR') onReadError?.();
    return undefined;
  }
  const parsed = parseJsonCanvas(raw);
  return parsed.ok ? parsed.document : undefined;
}

/** The raw text of a canvas page's file (never written by Folio) — capped: a larger file is refused with a readable message. */
export async function readCanvasRaw(id: string): Promise<{ text: string } | { error: string }> {
  const entry = await requireEntry(id);
  if (entry.kind !== 'canvas') throw badRequest('page is not a canvas');
  let size: number;
  try {
    size = (await spaceFs.stat(entry.absPath)).size;
  } catch (err) {
    rethrowRefusal(err);
    throw notFound('page');
  }
  if (size > CANVAS_MAX_BYTES) {
    return { error: `The canvas file is too large to show (${Math.round(size / 1024 / 1024)} MB; the limit is ${CANVAS_MAX_BYTES / 1024 / 1024} MB).` };
  }
  return { text: await spaceFs.readRepoTextFile(entry.absPath) };
}

/**
 * The page index after a page's SIDECAR properties changed (a board, a file
 * page, a canvas): its tags and `prop:` values. A canvas is indexed from its
 * cards as well, so they are read again — indexing it from an empty body would
 * drop its links.
 */
export async function reindexSidecarProperties(entry: PageIndexEntry, data: Record<string, unknown>): Promise<boolean> {
  const ref = { id: entry.id, space: entry.space, relPath: entry.relPath };
  if (entry.kind === 'canvas') {
    let readFailed = false;
    const doc = (await readCanvasDocument(entry.absPath, () => { readFailed = true; })) ?? { nodes: [], edges: [] };
    if (readFailed) return false;
    return pageIndex.reindexSavedCanvas(ref, doc, data);
  }
  return pageIndex.reindexSavedPage(ref, '', data);
}

/**
 * The ONE write a canvas file ever gets: `transform` of its text, when a page it
 * points at was renamed or moved through Folio, in any space — a vault
 * included, where notes' wikilinks are rewritten too (collab.ts
 * rewriteCanvasLinks — shared/canvas/rewrite.ts keeps every other byte).
 * Written atomically, then the page's row and index are refreshed at once so
 * the next scan sees nothing new. Returns true when the file changed.
 */
export async function rewriteCanvasFile(id: string, transform: (raw: string) => string): Promise<boolean> {
  const entry = await requireEntry(id);
  if (entry.kind !== 'canvas') throw badRequest('page is not a canvas');
  const raw = await spaceFs.readRepoTextFile(entry.absPath).catch(unlessRefused(null));
  if (raw === null || raw.length > CANVAS_MAX_BYTES) return false;
  const next = transform(raw);
  if (next === raw) return false;
  await writeFileAtomic(entry.absPath, next);
  try {
    const stat = await spaceFs.stat(entry.absPath);
    const fresh = await indexCanvasFile(entry.space, entry.relPath, entry.absPath, stat.mtime);
    if (fresh && !fresh.contentUnread) {
      await upsertPagesIndexRow(fresh, stat.mtime, stat.size);
      const sidecar = await propsSidecar.readSidecarText(spaceDir(entry.space), entry.relPath).catch(unlessRefused(null));
      await pageIndex.indexCanvasMeta({ id: fresh.id, space: fresh.space, relPath: fresh.relPath }, fresh.canvasDoc ?? { nodes: [], edges: [] }, propsSidecar.parseSidecar(sidecar).data);
    } else {
      markPageMetaStale(entry.space, entry.id);
    }
    return true;
  } catch (err) {
    markPageMetaStale(entry.space, entry.id);
    throw err;
  }
}

/**
 * Obsidian Bases (16.10.2026): a `.base` file becomes a kind:'base' page — the
 * id machinery of a pdf (the file is Obsidian's YAML and carries no id; order
 * and icon live in the row), searchable by title. Its content is read when the
 * page is opened (server/bases/**), never at scan time.
 */
function indexBaseFile(space: string, relPath: string, abs: string, mtime: Date): Promise<PageIndexEntry | null> {
  return indexBinaryFile('base', space, relPath, abs, mtime);
}

/**
 * Artifacts (21.10.2026, docs/spec-artifacts.md): a `<slug>.artifact/` DIRECTORY is
 * one kind:'artifact' page — the first page kind that is a folder. The scan never
 * walks into it (nothing inside is a page or a file of the files index). The id
 * lives in pages_index only (resolveIndexOnlyId, like a pdf's; "size" there is the
 * bundle fingerprint), order in the row; title and icon come from artifact.yaml
 * (the folder name without the suffix when it has none), properties are the
 * manifest's non-reserved keys (the page index gets them as front matter).
 * Searchable by its title and the visible text of its entry page.
 */
async function indexArtifactDir(space: string, relPath: string, abs: string, fingerprint: { mtime: Date; size: number }): Promise<PageIndexEntry | null> {
  const st = await spaceFs.lstat(abs).catch(unlessRefused(null));
  if (!st?.isDirectory()) return null;
  const id = await resolveIndexOnlyId('artifact', space, relPath, abs, fingerprint.size);
  const existing = await queryOne<{ sort_order: number | null }>('SELECT sort_order FROM pages_index WHERE id = $1', [id]);
  const info = parseArtifactManifest(await artifactBundle.readManifestText(abs), path.basename(abs));
  let readFailed = false;
  const body = await artifactBundle.bundleSearchText(abs, info, () => { readFailed = true; });
  return {
    id,
    space,
    relPath,
    absPath: abs,
    kind: 'artifact',
    isIndex: false,
    dirPath: posixParent(relPath),
    title: (info.manifest.title && singleLine(info.manifest.title)) || titleFallback(relPath, 'artifact'),
    order: existing?.sort_order ?? ORDER_SENTINEL,
    explicitOrder: existing?.sort_order ?? undefined,
    status: 'published',
    icon: info.manifest.icon,
    updatedAt: fingerprint.mtime.toISOString(),
    body,
    frontmatter: info.properties,
    contentUnread: readFailed || undefined,
  };
}

/** fs.cp filter of a bundle copy: no dot entries, no symlinks (the bundle root itself always passes). */
function bundleCopyFilter(rootAbs: string): (src: string) => Promise<boolean> {
  const root = path.resolve(rootAbs);
  return async (src) => {
    if (path.resolve(src) === root) return true;
    if (path.basename(src).startsWith('.')) return false;
    const st = await spaceFs.lstat(src).catch(unlessRefused(null));
    return !!st && !st.isSymbolicLink();
  };
}

/**
 * A new artifact page: `<stem>.artifact/` (unique under `parentPath`) written by
 * `write` (which gets the bundle's absolute path and writes the whole bundle —
 * artifact/bundle.ts writeBundleDir), then indexed. The deterministic path id, unless
 * `id` is given. Returns the page.
 */
export async function createArtifactPage(space: string, parentPathRaw: string, stem: string, write: (dirAbs: string) => Promise<void>): Promise<PageMeta> {
  if (!(await spaceExists(space))) throw notFound('space');
  const parentPath = normalizePageParentDir(parentPathRaw);
  return withSpaceLock(space, async () => {
    await requireIndexable(space, parentPath);
    await mkdirInRepo(path.join(spaceDir(space), parentPath));
    const relPath = await uniqueRelPath(space, parentPath, stem || 'artifact', ARTIFACT_DIR_SUFFIX);
    const abs = path.join(spaceDir(space), relPath);
    claimPageId(abs, await freePathId('artifact', space, relPath, true));
    await write(abs);
    await scanPaths(space, { files: [relPath] });
    let id = await getEntryIdByExactPath(space, relPath);
    if (!id) {
      await scanSpace(space);
      id = await getEntryIdByExactPath(space, relPath);
    }
    if (!id) throw new Error('internal: artifact written but not indexed');
    return toPageMeta(await requireEntry(id));
  });
}

/**
 * Rewrites an existing artifact page under the space lock: `write` gets the bundle's
 * absolute path (and the entry as it is now) and replaces what it must — the whole
 * bundle, or only artifact.yaml. The id is pinned to the path, the page re-indexed at
 * once (title, icon, search text, properties).
 */
export async function rewriteArtifactPage<T>(id: string, write: (dirAbs: string, entry: PageIndexEntry) => Promise<T>): Promise<{ meta: PageMeta; result: T }> {
  const first = await requireEntry(id);
  if (first.kind !== 'artifact') throw badRequest('page is not an artifact');
  return withSpaceLock(first.space, async () => {
    const entry = await requireEntry(id);
    if (entry.kind !== 'artifact') throw badRequest('page is not an artifact');
    const result = await write(entry.absPath, entry);
    claimPageId(entry.absPath, id);
    await scanPaths(entry.space, { files: [entry.relPath] });
    return { meta: toPageMeta(await requireEntry(id)), result };
  });
}

/** `a/q3.artifact/x` -> `a/q3.artifact`; undefined outside a bundle. A folder named `x.artifact` IS a bundle too. */
function artifactBundleOfRel(relDir: string): string | undefined {
  if (!relDir) return undefined;
  const parts = relDir.split('/');
  for (let i = 0; i < parts.length; i++) if (isArtifactDirName(parts[i])) return parts.slice(0, i + 1).join('/');
  return undefined;
}

/**
 * Round 26 (DATA TABLES), spec §11: FTS content for a table page is the
 * denormalized "column name: value" text of every row, plus the free prose
 * above/below the table (`head`/`tail` — head includes the H1). Exported so
 * server/tables/service.ts's direct (non-collab) write path can recompute
 * the same plain_text after a mutation without duplicating this logic.
 */
export function tableDocToPlainText(doc: TableDoc): string {
  const rowLines = doc.rows
    .map((row) => doc.columns.map((col) => `${col.name}: ${encodeCell(col, row.values[col.id] ?? null)}`).join(', '))
    .filter((line) => line.replace(/[,:\s]/g, '').length > 0);
  return [doc.head, rowLines.join('\n'), doc.tail].filter((s) => s && s.trim().length > 0).join('\n\n');
}

/**
 * Round 26 (DATA TABLES). `.table.md` before plain `.md` in scanSpace's own
 * dispatch is what keeps this from ever running on a doc file — see that
 * call site's comment for why the ordering itself is the load-bearing part.
 *
 * A structurally invalid file (bad frontmatter, mismatched row/column
 * counts, hand-edit gone wrong) is never dropped from the index or allowed
 * to abort the whole space scan (spec §1: "does not lose data silently") — it's
 * indexed as a best-effort stub instead: whatever id/title can be recovered
 * from the raw frontmatter/prose, no searchable row content (plain_text
 * stays empty), so the page still exists, is still navigable, and still
 * shows up in the tree. The client is expected to open it in a "raw file"
 * warning mode (spec §1) — that's a later wave's concern, not scanSpace's.
 */
async function indexTableFile(space: string, relPath: string, abs: string, mtime: Date, size: number): Promise<PageIndexEntry | null> {
  let raw: string;
  try {
    raw = await spaceFs.readFile(abs, 'utf8');
  } catch (err) {
    rethrowRefusal(err);
    return null;
  }

  // `order` is NOT part of TableDoc (the codec owns the table's schema, not
  // the page's position in the tree) — it's read straight off the raw
  // frontmatter, the same key an ordinary doc uses, so it also survives a
  // full index rebuild. See setTableOrder/writeTableDoc for the write half.
  // (guarded: a table file with unparseable YAML still has to index as a stub
  // below rather than abort the whole space scan)
  let explicitOrder: number | undefined;
  let explicitIcon: string | undefined;
  // The page's own properties (15.10.2026): the block without the keys that ARE the table — for the page index.
  let own: Record<string, unknown> | undefined;
  try {
    const data = matter(raw, {}).data;
    explicitOrder = numericOrder(data?.order);
    explicitIcon = validStringField(data?.icon);
    own = data && typeof data === 'object' ? ownProperties('table', structuredClone(data) as Record<string, unknown>) : undefined;
  } catch {
    explicitOrder = undefined;
    explicitIcon = undefined;
  }

  const parsed = parseTableFile(raw);
  if (isTableParseError(parsed)) {
    let id: string | undefined;
    let head = '';
    try {
      const fm = matter(raw);
      if (typeof fm.data.id === 'string' && fm.data.id) id = fm.data.id;
      head = fm.content;
    } catch {
      /* even the YAML frontmatter itself is unparseable — nothing recoverable from it */
    }
    // eslint-disable-next-line no-console
    console.error(`[scan] ${space}/${relPath}: invalid table file — ${parsed.message}`);
    return {
      id: id ? await carriedPageId('table', id, space, relPath, abs, size) : (takeIdClaim(abs) ?? ulid()),
      space,
      relPath,
      absPath: abs,
      kind: 'table',
      isIndex: false,
      dirPath: posixParent(relPath),
      title: extractH1(head) ?? titleFallback(relPath, 'table'),
      order: explicitOrder ?? ORDER_SENTINEL,
      explicitOrder,
      icon: explicitIcon,
      status: 'published',
      updatedAt: mtime.toISOString(),
      frontmatter: own,
    };
  }

  return {
    id: await carriedPageId('table', parsed.meta.id, space, relPath, abs, size),
    space,
    relPath,
    absPath: abs,
    kind: 'table',
    isIndex: false, // spec §1: a table file never becomes a directory's index page
    dirPath: posixParent(relPath),
    title: extractH1(parsed.head) ?? titleFallback(relPath, 'table'),
    order: explicitOrder ?? ORDER_SENTINEL,
    explicitOrder,
    icon: explicitIcon,
    status: 'published',
    updatedAt: mtime.toISOString(),
    frontmatter: own,
    body: tableDocToPlainText(parsed),
  };
}

/**
 * Round FORMS — FTS content for a form page: title + description + every
 * field's label/help, denormalized the same "small but searchable" way
 * indexTableFile does for a table's rows. A form has no rows of its own —
 * its content IS the definition.
 */
export function formDocToPlainText(doc: FormDoc): string {
  const fieldLines = doc.fields.map((f) => [f.label, f.help].filter(Boolean).join(': ')).filter((s) => s.trim().length > 0);
  return [doc.title, doc.description ?? '', fieldLines.join('\n')].filter((s) => s.trim().length > 0).join('\n\n');
}

/**
 * Round FORMS. `.form.md` before plain `.md` in scanSpace's own dispatch,
 * same load-bearing ordering `.table.md` already needs (see indexTableFile's
 * own doc comment) — a form file also ends in `.md`.
 *
 * Same "never silently drop a page" rule as indexTableFile: a structurally
 * invalid form file (bad frontmatter, dangling `table` reference — checked
 * lazily, not here) is indexed as a best-effort stub rather than aborting
 * the whole space scan.
 */
async function indexFormFile(space: string, relPath: string, abs: string, mtime: Date, size: number): Promise<PageIndexEntry | null> {
  let raw: string;
  try {
    raw = await spaceFs.readFile(abs, 'utf8');
  } catch (err) {
    rethrowRefusal(err);
    return null;
  }

  // `order`/`icon` live in the same top-level frontmatter keys a table's page
  // position does (see withTablePageFields, reused for forms too) — read
  // straight off the raw frontmatter so they survive a full index rebuild.
  let explicitOrder: number | undefined;
  let explicitIcon: string | undefined;
  // The page's own properties (15.10.2026): the block without the keys that ARE the form — for the page index.
  let own: Record<string, unknown> | undefined;
  try {
    const data = matter(raw, {}).data;
    explicitOrder = numericOrder(data?.order);
    explicitIcon = validStringField(data?.icon);
    own = data && typeof data === 'object' ? ownProperties('form', structuredClone(data) as Record<string, unknown>) : undefined;
  } catch {
    explicitOrder = undefined;
    explicitIcon = undefined;
  }

  const parsed = parseFormFile(raw);
  if (isFormParseError(parsed)) {
    let id: string | undefined;
    try {
      const fm = matter(raw);
      if (typeof fm.data.id === 'string' && fm.data.id) id = fm.data.id;
    } catch {
      /* even the YAML frontmatter itself is unparseable — nothing recoverable from it */
    }
    // eslint-disable-next-line no-console
    console.error(`[scan] ${space}/${relPath}: invalid form file — ${parsed.message}`);
    return {
      id: id ? await carriedPageId('form', id, space, relPath, abs, size) : (takeIdClaim(abs) ?? ulid()),
      space,
      relPath,
      absPath: abs,
      kind: 'form',
      isIndex: false,
      dirPath: posixParent(relPath),
      title: titleFallback(relPath, 'form'),
      order: explicitOrder ?? ORDER_SENTINEL,
      explicitOrder,
      icon: explicitIcon,
      status: 'published',
      updatedAt: mtime.toISOString(),
      frontmatter: own,
    };
  }

  return {
    id: await carriedPageId('form', parsed.meta.id, space, relPath, abs, size),
    space,
    relPath,
    absPath: abs,
    kind: 'form',
    isIndex: false,
    dirPath: posixParent(relPath),
    title: (parsed.title && singleLine(parsed.title)) || titleFallback(relPath, 'form'),
    order: explicitOrder ?? ORDER_SENTINEL,
    explicitOrder,
    icon: explicitIcon,
    status: 'published',
    updatedAt: mtime.toISOString(),
    frontmatter: own,
    body: formDocToPlainText(parsed),
  };
}

export interface ScanStats {
  filesRead: number;
  filesSkipped: number;
  /** Files the scan wrote an id into (a doc or board that had none). Their stored mtime/size are the post-write ones. */
  idsStamped: number;
  /**
   * Markdown-like files Folio does not index (`.markdown`). A Docusaurus `docs/`
   * written in MDX once connected as a space of zero pages with no word about
   * why (docs-as-code test, 14.10.2026); `.mdx` has opened as a page since then,
   * and the scan logs how many of the other dialect it passed over.
   */
  skippedUnsupported: number;
  /** Non-page files the space holds after the scan (`space_files`, wave 3: `assets/`, attachments, any other file). */
  indexedFiles: number;
  durationMs: number;
}

/** Markdown dialects a folder may hold that Folio does not open as pages — counted, never indexed. */
function isUnsupportedMarkdown(lowerName: string): boolean {
  return lowerName.endsWith('.markdown');
}

export interface ScanProgress {
  processedFiles: number;
  totalFiles: number;
}

/** Rescans one space's directory tree and mirrors it into pages_index (upsert changed/new, delete stale). Streaming: files are read, indexed and persisted one at a time — nothing holds more than one file's body at once. */
/** A failure that means the database (or the network to it) is gone — not a problem with one file's data. */
export function isConnectionFailure(err: unknown): boolean {
  const e = err as { code?: unknown } | null;
  const code = typeof e?.code === 'string' ? e.code : '';
  // SQLSTATE class 08 = connection exception; 57P01-03 = admin shutdown / crash / cannot connect now.
  if (/^08/.test(code) || /^57P0[123]$/.test(code)) return true;
  return code === 'ECONNREFUSED' || code === 'ECONNRESET' || code === 'ETIMEDOUT' || code === 'EPIPE';
}

/** Two values as jsonb would hold them (dates as ISO text, object keys in any order). */
function sameJson(a: unknown, b: unknown): boolean {
  const canonical = (v: unknown): string =>
    JSON.stringify(JSON.parse(JSON.stringify(v ?? null)), (_k, x: unknown) =>
      x && typeof x === 'object' && !Array.isArray(x) ? Object.fromEntries(Object.keys(x as Record<string, unknown>).sort().map((k) => [k, (x as Record<string, unknown>)[k]])) : x,
    );
  try {
    return canonical(a) === canonical(b);
  } catch {
    return false;
  }
}

/**
 * What a scoped scan (scanPaths) looks at: folders walked whole and single page files, as POSIX paths relative
 * to the content root. Nothing outside them is read, and nothing is deleted from the index.
 */
export interface ScanScope {
  dirs?: readonly string[];
  files?: readonly string[];
  /** Pages that have their final rules (a copy's own, restrictCopies): they take no temporary one. */
  ruled?: ReadonlySet<string>;
}

/** A scope the scan would not walk the same way a whole-space scan does (a dot folder, an `assets/` folder, an ignored top-level entry, a path that is not tidy). */
class ScanScopeRefused extends Error {
  constructor() {
    super('scan scope is not walkable');
  }
}

function scopeIsWalkable(scope: ScanScope, ignoredAtRoot: (name: string, isDir: boolean) => boolean): boolean {
  const paths = [...(scope.dirs ?? []), ...(scope.files ?? [])];
  return paths.every((p) => {
    const segments = p.split('/');
    if (segments.some((seg) => seg === '' || seg === '.' || seg === '..' || seg.startsWith('.') || seg === 'assets')) return false;
    return !ignoredAtRoot(segments[0], segments.length > 1 || (scope.dirs ?? []).includes(p));
  });
}

/**
 * scanSpace for a KNOWN set of new or changed paths — what the page writes (create, copy, duplicate, make
 * template, from template, upload) have just put on disk. Reads and indexes only those files (and the
 * attachments of those folders), so the cost does not grow with the space: no walk of the whole tree, no
 * mirror of the whole index. The same rows come out as from a full scan, because it is the same per-file
 * code. It removes nothing — a write that DELETES or MOVES pages still needs the full scan — and it falls back
 * to one whenever the scope is not one it can walk faithfully, or the scoped pass fails.
 */
export async function scanPaths(space: string, scope: ScanScope): Promise<ScanStats> {
  return withSpaceWrite(space, async () => {
    try {
      return await scanSpaceImpl(space, undefined, undefined, scope);
    } catch (err) {
      if (err instanceof ScanScopeRefused) return scanSpace(space);
      if (isConnectionFailure(err) || err instanceof SpaceOwnershipLostError) throw err;
      // eslint-disable-next-line no-console
      console.error(`[scan] ${space}: scoped scan failed, scanning the whole space:`, err);
      return scanSpace(space);
    }
  });
}

export function scanSpace(space: string, onProgress?: (progress: ScanProgress) => void, restoredAccess?: RestoredAccess): Promise<ScanStats> {
  return withSpaceWrite(space, () => scanSpaceImpl(space, onProgress, restoredAccess));
}

/** Only for Git's own scan while it holds the pause. */
export function scanMergedSpace(space: string): Promise<ScanStats> {
  return scanSpaceImpl(space);
}

/** The scan itself; with a `scope` it only visits those paths (see scanPaths) and skips every whole-space step: the stale-row cleanup, the files-index mirror, the sidecar comparison. */
async function scanSpaceImpl(space: string, onProgress?: (progress: ScanProgress) => void, restoredAccess?: RestoredAccess, scope?: ScanScope, signal?: AbortSignal): Promise<ScanStats> {
  const cleanSince = fullyScannedSpaces.get(space);
  const startedAt = performance.now();
  const hadOtherActive = (activeScans.get(space) ?? 0) > 0;
  activeScans.set(space, (activeScans.get(space) ?? 0) + 1);
  // Drop the clean flag up front and bump the generation so any throw, early
  // return (readyToScan === false), partial failure, or overlapping scan stops
  // any concurrent scan (older or newer) from marking the space clean over
  // stale or failed work.
  markSpaceNeedsScan(space);
  const gen = scanInvalidation.get(space)!;
  const touched: ScanTouched = {
    upsertedPageIds: new Set(),
    pendingMetaIds: new Set(),
    indexedMetaIds: new Set(),
    linksDirty: false,
  };
  try {
    const { ok, stats } = await inScanSpace.run(space, () => scanSpaceBody(space, gen, hadOtherActive, touched, onProgress, restoredAccess, scope, signal));
    if (
      ok &&
      !hadOtherActive &&
      (!scope || cleanSince !== undefined) &&
      scanInvalidation.get(space) === gen
    ) {
      // A scoped scan has not seen the rest of the space: the last full scan does not get younger.
      fullyScannedSpaces.set(space, scope ? cleanSince! : startedAt);
    }
    return stats;
  } catch (err) {
    // A scan that aborted after upserting pages_index (new mtime/size) left indexV2 metadata
    // or link resolution behind: mark affected pages/space stale so the next scan does not skip them.
    for (const id of touched.upsertedPageIds) if (!touched.indexedMetaIds.has(id)) recordStaleMetaPage(id);
    for (const id of touched.pendingMetaIds) if (!touched.indexedMetaIds.has(id)) recordStaleMetaPage(id);
    if (touched.linksDirty) recordStaleLinksSpace(space);
    throw err;
  } finally {
    const left = (activeScans.get(space) ?? 1) - 1;
    if (left <= 0) activeScans.delete(space);
    else activeScans.set(space, left);
  }
}

interface ScanTouched {
  upsertedPageIds: Set<string>;
  pendingMetaIds: Set<string>;
  indexedMetaIds: Set<string>;
  linksDirty: boolean;
}

async function scanSpaceBody(space: string, scanGen: number, hadOtherActive: boolean, touched: ScanTouched, onProgress?: (progress: ScanProgress) => void, restoredAccess?: RestoredAccess, scope?: ScanScope, signal?: AbortSignal): Promise<{ ok: boolean; stats: ScanStats }> {
  const startedAt = Date.now();
  let scanIncomplete = false;
  const overlapped = (): boolean => hadOtherActive || scanInvalidation.get(space) !== scanGen;
  // Restricted files a sync left set aside: nothing is concluded from this tree until they are back.
  const { readyToScan } = await import('./gitRestricted.js');
  if (!(await readyToScan(space, scope))) return { ok: false, stats: { filesRead: 0, filesSkipped: 0, idsStamped: 0, skippedUnsupported: 0, indexedFiles: 0, durationMs: 0 } };
  // Cluster mode: a write a former leader left stalled is repaired BEFORE the (mtime, size) fast path could skip it.
  await lateWrite.repairStaleLateWritesForSpace(space);
  // A restore from the trash that is not finished: its pages get their ids and rules from every scan. Unreadable = no scan.
  const pending = await restoring.restoringForScan(space);
  for (const claim of pending.claims) claimPageId(claim.abs, claim.pageId);
  if (pending.byId.size > 0) {
    restoredAccess = {
      byId: new Map([...pending.byId, ...(restoredAccess?.byId ?? [])]),
      byPath: new Map([...pending.byPath, ...(restoredAccess?.byPath ?? [])]),
    };
  }
  const ruled = new Map(
    (
      await query<{ id: string; path: string; prefix: string | null }>(
        `SELECT r.page_id AS id, r.path, r.prefix FROM (${restrictedPlacesSql()}) r WHERE r.space_slug = $1 AND r.path IS NOT NULL`,
        [space],
      )
    ).map((row) => [row.id, row]),
  );
  // Folders of a page that could not be indexed and is, or may be, restricted: nothing new in them enters the index
  // in this scan.
  const closedFolders: string[] = [];
  let withheldNew = false;
  const closeBelow = async (relPath: string, id?: string): Promise<void> => {
    if (await mayBeRestricted(space, relPath, id)) closedFolders.push(...orphanPrefixes(relPath));
  };
  const keptOut = (relPath: string): boolean => {
    if (!closedFolders.some((folder) => relPath.startsWith(folder))) return false;
    stillPresent.add(relPath);
    withheldNew ||= !existingByPath.has(relPath);
    return true;
  };
  let visited = 0;
  const appliedRules = new Set<PageAccessRule>();
  /** Restricted pages this scan found at another place. */
  const movedRuled = new Set<string>();
  const root = spaceDir(space);
  await assertInsideOwnRepo(root); // a pushed commit can turn the content root into a link
  indexOnlyOrphanClaims.delete(space);
  spaceLooks.delete(space);
  // The space's own ignore list (+ the defaults), read per scan so a PATCH on any instance is honoured by the next one.
  const scanIgnoreRow = await queryOne<{ scan_ignore: string[] | null }>('SELECT scan_ignore FROM spaces WHERE slug = $1', [space]);
  const ignoredAtRoot = compileScanIgnore(scanIgnoreRow?.scan_ignore);
  if (scope && !scopeIsWalkable(scope, ignoredAtRoot)) throw new ScanScopeRefused();

  const existingRows = await query<{ id: string; path: string; file_mtime: string | null; file_size: string | null; kind: string; title: string; meta_version: number }>(
    scope
      ? `SELECT id, path, file_mtime, file_size, kind, title, meta_version FROM pages_index p
          WHERE space_slug = $1
            AND (path = ANY($2::text[])
                 OR EXISTS (SELECT 1 FROM unnest($3::text[]) d WHERE p.path COLLATE "C" >= d || '/' AND p.path COLLATE "C" < d || '0'))`
      : 'SELECT id, path, file_mtime, file_size, kind, title, meta_version FROM pages_index WHERE space_slug = $1',
    scope ? [space, [...(scope.files ?? [])], [...(scope.dirs ?? [])]] : [space],
  );
  const existingByPath = new Map(existingRows.map((r) => [r.path, r]));
  // See refusedTwin.
  const settleTwins = (await queryOne<{ settled: boolean }>('SELECT id_twins_settled AS settled FROM spaces WHERE slug = $1', [space]))?.settled === false;
  const stillPresent = new Set<string>();
  // Docs whose page index (indexV2: headings, blocks, tags, links) is rebuilt once the walk is done — after the
  // stale rows are gone, so the resolution phase below sees the space as it is now.
  // A canvas carries its parsed document instead of a body (its links and tags are read from the cards).
  const pendingMeta: Array<{ id: string; relPath: string; body: string; frontmatter: Record<string, unknown> | undefined; canvas?: CanvasDocument }> = [];
  // Paths whose page appeared, changed or was re-read (any kind): links that could mean them are re-resolved.
  const readPaths: string[] = [];
  let filesRead = 0;
  let filesSkipped = 0;
  let idsStamped = 0;
  let skippedUnsupported = 0;
  let failedFiles = 0;
  let lastFailure: unknown = null;
  let processedFiles = 0;
  let totalFiles = 0;
  // Property sidecars of boards / PDFs / Office pages (propsSidecar.ts): read once per scan — they are few and
  // small — so a sidecar changed by git is indexed even when its page file did not change.
  // A scoped scan reads just the sidecars of the pages it indexes.
  const isMissingFsErr = (err: unknown): boolean => {
    const code = (err as NodeJS.ErrnoException | null)?.code;
    return code === 'ENOENT' || code === 'ENOTDIR';
  };
  const isOwnSpaceRefusal = (err: unknown): boolean => err instanceof SpaceOwnershipLostError && err.space === space;
  const sidecars = scope
    ? new Map<string, string>()
    : await propsSidecar.listSidecars(root, () => { scanIncomplete = true; }).catch((err) => {
        if (isConnectionFailure(err) || isOwnSpaceRefusal(err)) throw err;
        scanIncomplete = true;
        return new Map<string, string>();
      });
  const sidecarTextOf = async (relPath: string): Promise<string | null> =>
    scope
      ? await propsSidecar.readSidecarText(root, relPath, () => { scanIncomplete = true; }).catch((err) => {
          if (isConnectionFailure(err) || isOwnSpaceRefusal(err)) throw err;
          scanIncomplete = true;
          return null;
        })
      : (sidecars.get(relPath) ?? null);
  // Wave 3: every non-page file the walk meets, for the files index (spaceFiles.ts) — mirrored after the walk.
  const scannedFiles: spaceFiles.ScannedFile[] = [];
  const noteFile = async (abs: string, relPath: string): Promise<void> => {
    if (spaceFiles.isUnlistedFilePath(relPath)) return;
    let st;
    try {
      st = await spaceFs.lstat(abs);
    } catch (err) {
      rethrowRefusal(err);
      if (!isMissingFsErr(err)) scanIncomplete = true;
      return;
    }
    if (st.isFile()) scannedFiles.push({ path: relPath, size: st.size, mtime: st.mtime });
  };

  if (onProgress && !scope) {
    async function count(absDir: string, isRoot: boolean): Promise<void> {
      const dirents = await spaceFs.readdir(absDir, { withFileTypes: true }).catch(unlessRefused([]));
      for (const dirent of dirents) {
        // `.agent/` at the space's CONTENT ROOT is the one dotfile exception
        // (owner spec, 21.09.2026) — see the matching comment in walk() below.
        const isAgentRoot = isRoot && dirent.name === AGENT_FOLDER;
        if (!isAgentRoot && (dirent.name.startsWith('.') || dirent.name === 'assets')) continue;
        if (isRoot && ignoredAtRoot(dirent.name, dirent.isDirectory())) continue;
        const abs = path.join(absDir, dirent.name);
        if (dirent.isDirectory() && isArtifactDirName(dirent.name)) totalFiles++; // a bundle is one page, never walked
        else if (dirent.isDirectory()) await count(abs, false);
        else if (dirent.isFile()) {
          const lower = dirent.name.toLowerCase();
          if (lower.endsWith('.md') || lower.endsWith('.mdx') || lower.endsWith('.excalidraw.svg') || lower.endsWith('.pdf') || officeFormat(lower) || lower.endsWith('.canvas') || lower.endsWith('.base')) totalFiles++; // `.form.md` is also `.md`, already counted
        }
      }
    }
    await count(root, true);
    onProgress({ processedFiles, totalFiles });
  }

  /** One candidate page file met by the walk (or named by a scoped scan): indexed unless its bytes are unchanged. */
  async function visitPageFile(abs: string, relPath: string, name: string, hasIndexMd: boolean, mode: 'pages' | 'files' | 'agent'): Promise<void> {
    const lower = name.toLowerCase();
    // Round 26: `.table.md` MUST be checked BEFORE plain `.md` — a table file also
    // ends in `.md`, so `isMd` is deliberately defined to EXCLUDE anything `isTable`
    // already claimed. Getting this order backwards would misindex every table file
    // as an ordinary doc (and, since a table's rows/columns live in frontmatter that
    // a doc's parser never expects, silently mangle it) — see the mandatory
    // storage.test.ts collision test for what this guards against.
    const isTable = lower.endsWith('.table.md');
    // Round FORMS: same load-bearing ordering as isTable — `.form.md` also
    // ends in `.md`, so isMd below deliberately excludes it too.
    const isForm = !isTable && lower.endsWith('.form.md');
    // `.mdx` (Astro/Nimbus/Starlight/Docusaurus docs) is a document like `.md`: the file stays what it is, only the suffix differs.
    const isMd = !isTable && !isForm && (lower.endsWith('.md') || lower.endsWith('.mdx'));
    const isBoard = lower.endsWith('.excalidraw.svg');
    // Round PDF: case-insensitive, same as every other extension check here
    // (a repo checked out on a case-preserving filesystem can hold `.PDF`).
    const isPdf = lower.endsWith('.pdf');
    // Round OFFICE: same case-insensitive rule; officeFormat is the one
    // source of truth for which of the three extensions this is.
    const isOffice = officeFormat(lower) !== undefined;
    // Obsidian canvas (16.10.2026): a JSON Canvas file, read-only — never written (indexCanvasFile).
    const isCanvas = lower.endsWith('.canvas');
    // Obsidian Bases (16.10.2026): a `.base` file is a view over pages (indexBaseFile).
    const isBase = lower.endsWith('.base');
    // Anything else — including a `.folio` metadata file (round 22) — is never a page:
    // skipped here, so it can never enter pages_index/the tree/search in the first place.
    if (!isMd && !isBoard && !isTable && !isForm && !isPdf && !isOffice && !isCanvas && !isBase) {
      if (isUnsupportedMarkdown(lower)) skippedUnsupported++;
      // Not a page: a file of the space (wave 3) — never one under `.agent/`, never a `*.folio` metadata file.
      if (mode === 'pages') await noteFile(abs, relPath);
      return;
    }

    // A step-down or fence during acquisition stops a long scan within 50 files.
    if (++visited % 50 === 0) signal?.throwIfAborted();
    if (keptOut(relPath)) return;
    const reportProcessed = () => {
      processedFiles++;
      onProgress?.({ processedFiles, totalFiles });
    };

    let stat;
    try {
      stat = await spaceFs.stat(abs);
    } catch (err) {
      rethrowRefusal(err);
      if (!isMissingFsErr(err)) scanIncomplete = true;
      return;
    }
    stillPresent.add(relPath);

    const existing = existingByPath.get(relPath);
    // The mtime+size fast path skips a file whose BYTES are the same — but
    // the title is derived from the PATH and the current titleFallback rule,
    // not from the bytes. When that rule changes (16.09: a file page's title
    // gained its extension), every already-indexed file stayed on its old
    // title forever, because nothing ever re-derived it. Comparing the
    // derived title too costs one pure string call per file and makes such a
    // change self-healing on the next scan — for pages whose title comes
    // from INSIDE the file (doc's H1, board's header) titleFallback is only
    // a fallback, so they are deliberately left to the bytes check alone.
    const derivedTitle = isPdf || isOffice || isCanvas ? titleFallback(relPath, isPdf ? 'pdf' : isOffice ? 'office' : 'canvas') : isBase ? titleFallback(relPath, 'base') : undefined;
    // Index v2: a page indexed by an older parser (meta_version below INDEX_META_VERSION — every row right
    // after migration 042) is read again even though its bytes did not change, so new metadata reaches old rows.
    // Every kind has metadata now: a document's headings / tags / links, a table's or form's own properties
    // (front matter), a board's / file's sidecar properties — a table that kept its fast path would never get its tags.
    const metaStale = existing !== undefined && (staleMetaPages.has(existing.id) || Number(existing.meta_version) < INDEX_META_VERSION);
    const unchanged =
      existing &&
      existing.file_mtime &&
      existing.file_size !== null &&
      new Date(existing.file_mtime).getTime() === stat.mtime.getTime() &&
      Number(existing.file_size) === stat.size &&
      (derivedTitle === undefined || existing.title === derivedTitle) &&
      !metaStale;
    if (unchanged) {
      filesSkipped++;
      reportProcessed();
      return;
    }
    filesRead++;

    // README.md is the directory's index only when this directory has no index.md.
    const isIndex = isMd && (isStrongIndexName(name) || (/^README\.mdx?$/.test(name) && !hasIndexMd));
    // One file must not be able to sink the scan of a whole space. Before
    // this, any throw from a single file's indexing or upsert aborted
    // scanSpace outright — and during createSpaceFromRepo that meant a bare
    // 500 for the whole import (prod, 15.09: a repo's `_tasks` folder). The
    // unparseable-frontmatter case is handled precisely in indexDocFile; this
    // is the backstop for the ones nobody has named yet (the documented
    // (space_slug, path) trap when a file is replaced without its id, and
    // whatever an arbitrary external repository brings along). A skipped
    // file keeps its existing row: it was already added to `stillPresent`
    // above, so the cleanup below won't delete what it failed to refresh.
    let entry: PageIndexEntry | null = null;
    const claimed = pageIdClaims.get(path.resolve(abs));
    const mark: RewriteMark = { rewritten: false };
    try {
      entry = isTable
        ? await indexTableFile(space, relPath, abs, stat.mtime, stat.size)
        : isForm
          ? await indexFormFile(space, relPath, abs, stat.mtime, stat.size)
          : isMd
            ? await indexDocFile(space, relPath, abs, stat.mtime, isIndex, stat.size, mark)
            : isPdf
              ? await indexPdfFile(space, relPath, abs, stat.mtime)
              : isOffice
                ? await indexOfficeFile(space, relPath, abs, stat.mtime)
                : isCanvas
                  ? await indexCanvasFile(space, relPath, abs, stat.mtime)
                : isBase
                  ? await indexBaseFile(space, relPath, abs, stat.mtime)
                  : await indexBoardFile(space, relPath, abs, stat.mtime, stat.size, mark);
      if (entry) {
        entry = withoutNul(entry);
        // Page access that travelled with a trash item (see RestoredAccess): by id first, then by the path the file landed on.
        const rule = restoredAccess ? (restoredAccess.byId.get(entry.id) ?? restoredAccess.byPath.get(entry.relPath)) : undefined;
        const give = rule && !appliedRules.has(rule) ? rule : !existing ? await refusedTwin(entry, stat, settleTwins, movedRuled) : undefined;
        // Stamping an id rewrote the file: index it with the bytes now on disk (else the next boot reads it again), but keep
        // `updatedAt` from the original mtime - stamping an id is not an edit of the page.
        let indexedStat = stat;
        if (mark.rewritten) {
          idsStamped++;
          indexedStat = (await spaceFs.stat(abs).catch(unlessRefused(null))) ?? stat;
        }
        await upsertPagesIndexRow(entry, entry.contentUnread ? null : indexedStat.mtime, indexedStat.size, give, ruled.get(entry.id), { ruled: give !== undefined || scope?.ruled?.has(entry.id), byFolio: claimed === entry.id });
        if (ruled.has(entry.id) && ruled.get(entry.id)!.path !== entry.relPath) movedRuled.add(entry.id);
        touched.upsertedPageIds.add(entry.id);
        if (entry.contentUnread) {
          scanIncomplete = true;
          recordStaleMetaPage(entry.id);
        }
        if (give) appliedRules.add(give);
        // Adopt legitimate external edits / trash restores into page_file_generations (cluster mode only; no-op in off mode).
        if (!mark.rewritten) await lateWrite.recordExternalFileGeneration(abs).catch(() => undefined);
      }
    } catch (err) {
      if (isOwnSpaceRefusal(err)) throw err;
      failedFiles++;
      lastFailure = err;
      // eslint-disable-next-line no-console
      console.warn(`[scan] ${space}/${relPath}: skipped, could not index:`, err instanceof Error ? err.message.split('\n')[0] : err);
      await closeBelow(relPath, err instanceof IdUndecidedError ? err.pageId : entry?.id);
      reportProcessed();
      return;
    }
    if (!entry) {
      scanIncomplete = true;
      return closeBelow(relPath);
    }
    readPaths.push(entry.relPath);
    touched.linksDirty = true;
    if (entry.contentUnread) {
      reportProcessed();
      return;
    }
    if (entry.kind === 'doc') pendingMeta.push({ id: entry.id, relPath: entry.relPath, body: entry.body ?? '', frontmatter: entry.frontmatter });
    // A table's / form's own properties, a board's / file's sidecar: tags and `prop:` of the page (no body to parse).
    else if (entry.kind === 'table' || entry.kind === 'form') pendingMeta.push({ id: entry.id, relPath: entry.relPath, body: '', frontmatter: entry.frontmatter ?? {} });
    else if (propsSidecar.usesSidecar(entry.kind)) {
      pendingMeta.push({
        id: entry.id,
        relPath: entry.relPath,
        body: '',
        frontmatter: propsSidecar.parseSidecar(await sidecarTextOf(entry.relPath)).data,
        canvas: entry.canvasDoc,
      });
    }
    reportProcessed();
  }

  /**
   * One artifact bundle (`<slug>.artifact/`) met by the walk or named by a scoped scan: indexed as ONE page
   * unless its fingerprint (newest mtime + total size of everything inside) is unchanged. Never walked into.
   */
  async function visitArtifactDir(abs: string, relPath: string): Promise<void> {
    let st;
    try {
      st = await spaceFs.lstat(abs);
    } catch (err) {
      rethrowRefusal(err);
      if (!isMissingFsErr(err)) scanIncomplete = true;
      return;
    }
    if (!st.isDirectory()) return;
    const fingerprint = await artifactBundle.bundleFingerprint(abs, () => { scanIncomplete = true; });
    if (keptOut(relPath)) return;
    stillPresent.add(relPath);
    const existing = existingByPath.get(relPath);
    const metaStale = existing !== undefined && (staleMetaPages.has(existing.id) || Number(existing.meta_version) < INDEX_META_VERSION);
    if (
      existing &&
      existing.kind === 'artifact' &&
      existing.file_mtime &&
      existing.file_size !== null &&
      new Date(existing.file_mtime).getTime() === fingerprint.mtime.getTime() &&
      Number(existing.file_size) === fingerprint.size &&
      !metaStale
    ) {
      filesSkipped++;
      processedFiles++;
      onProgress?.({ processedFiles, totalFiles });
      return;
    }
    filesRead++;
    let entry: PageIndexEntry | null = null;
    const claimed = pageIdClaims.get(path.resolve(abs));
    try {
      entry = await indexArtifactDir(space, relPath, abs, fingerprint);
      if (entry) {
        const rule = restoredAccess ? (restoredAccess.byId.get(entry.id) ?? restoredAccess.byPath.get(entry.relPath)) : undefined;
        const give = rule && !appliedRules.has(rule) ? rule : undefined;
        await upsertPagesIndexRow(entry, entry.contentUnread ? null : fingerprint.mtime, fingerprint.size, give, ruled.get(entry.id), { ruled: give !== undefined || scope?.ruled?.has(entry.id), byFolio: claimed === entry.id });
        touched.upsertedPageIds.add(entry.id);
        if (entry.contentUnread) {
          scanIncomplete = true;
          recordStaleMetaPage(entry.id);
        }
        if (give) appliedRules.add(give);
      }
    } catch (err) {
      if (isOwnSpaceRefusal(err)) throw err;
      failedFiles++;
      lastFailure = err;
      // eslint-disable-next-line no-console
      console.warn(`[scan] ${space}/${relPath}: skipped, could not index:`, err instanceof Error ? err.message.split('\n')[0] : err);
      await closeBelow(relPath, err instanceof IdUndecidedError ? err.pageId : entry?.id);
      processedFiles++;
      onProgress?.({ processedFiles, totalFiles });
      return;
    }
    processedFiles++;
    onProgress?.({ processedFiles, totalFiles });
    if (!entry) {
      scanIncomplete = true;
      await closeBelow(relPath);
      return;
    }
    readPaths.push(entry.relPath);
    touched.linksDirty = true;
    if (entry.contentUnread) return;
    // The manifest's own keys are the page's properties: tags and `prop:` of the page (no body to parse for links).
    pendingMeta.push({ id: entry.id, relPath: entry.relPath, body: '', frontmatter: entry.frontmatter ?? {} });
  }

  /**
   * `mode`: 'pages' — the usual walk (pages indexed, every other file noted for
   * the files index); 'files' — inside an `assets/` folder: nothing is a page
   * there (as before), every file is a file; 'agent' — inside `.agent/`: pages
   * only, nothing under a dot folder is ever listed as a file.
   */
  async function walk(absDir: string, relDir: string, mode: 'pages' | 'files' | 'agent' = 'pages'): Promise<void> {
    let dirents;
    try {
      dirents = await spaceFs.readdir(absDir, { withFileTypes: true });
    } catch (err) {
      rethrowRefusal(err);
      if ((err as NodeJS.ErrnoException)?.code !== 'ENOENT' || relDir !== '') scanIncomplete = true;
      return;
    }
    const names = new Set(dirents.map((d) => d.name));
    const hasIndexMd = names.has('index.md') || names.has('index.mdx');

    // A page before what is below it: the folder's index page, then its other pages (artifact bundles among them),
    // then the folders. A page closed only through its parent is never indexed before that parent.
    const rank = (d: (typeof dirents)[number]): number =>
      isStrongIndexName(d.name) ? 0 : /^README\.mdx?$/.test(d.name) ? 1 : d.isDirectory() && !isArtifactDirName(d.name) ? 3 : 2;
    dirents.sort((a, b) => rank(a) - rank(b));

    for (const dirent of dirents) {
      const name = dirent.name;
      // Dotfiles are never pages (nor files of the files index) — EXCEPT
      // `.agent/` at the space's own content root (relDir === '', i.e. this
      // walk call is rooted at `root` itself): admin-only rules pages for the
      // AI assistant (owner spec, 21.09.2026), indexed like any other page. A
      // NESTED `.agent` (someone's `notes/.agent/x.md`) is not this folder and
      // stays skipped, same as every other dotfile.
      const isAgentRoot = relDir === '' && name === AGENT_FOLDER;
      if (dirent.isFile() && isAtomicTempName(name)) {
        // A writeFileAtomic temp file its process never renamed (crash, kill).
        await removeOrphanTempFile(path.join(absDir, name));
        continue;
      }
      if (dirent.isDirectory() && artifactBundle.isTempBundleName(name)) {
        // The temp sibling of an artifact bundle write its process never swapped in (crash, kill) — old ones only.
        await artifactBundle.removeOrphanTempBundle(path.join(absDir, name));
        continue;
      }
      if (!isAgentRoot && name.startsWith('.')) continue;
      // The space's scan-ignore list (default `.obsidian/ .trash/ .git/`, which the dot rule above already covers) names TOP-LEVEL entries only.
      if (relDir === '' && ignoredAtRoot(name, dirent.isDirectory())) continue;
      const abs = path.join(absDir, name);
      const relPath = relDir ? `${relDir}/${name}` : name;
      if (dirent.isDirectory() && mode === 'pages' && isArtifactDirName(name)) {
        // An artifact bundle is ONE page: indexed as such, never walked (nothing inside is a page or a file of the index).
        await visitArtifactDir(abs, relPath);
        continue;
      }
      if (dirent.isDirectory()) {
        // "assets/" (any depth) holds uploaded attachments, not pages: walked for the files index only (wave 3) —
        // except under `.agent/`, where nothing is a file of the index and `assets/` holds no pages either.
        if (name === 'assets' && mode === 'agent') continue;
        const childMode = mode === 'agent' || isAgentRoot ? 'agent' : mode === 'files' || name === 'assets' ? 'files' : 'pages';
        await walk(abs, relPath, childMode);
        continue;
      }
      if (!dirent.isFile()) continue;
      if (mode === 'files' || (mode === 'pages' && name === 'assets')) {
        await noteFile(abs, relPath);
        continue;
      }
      await visitPageFile(abs, relPath, name, hasIndexMd, mode);
    }
  }

  if (scope) {
    // The named files first: a copy's root page before the folder of its children.
    for (const rel of scope.files ?? []) {
      const abs = path.join(root, ...rel.split('/'));
      if (isArtifactDirName(path.posix.basename(rel))) {
        await visitArtifactDir(abs, rel);
        continue;
      }
      const dirNames = await spaceFs.readdir(path.dirname(abs)).catch(unlessRefused([] as string[]));
      await visitPageFile(abs, rel, path.basename(rel), dirNames.includes('index.md') || dirNames.includes('index.mdx'), 'pages');
    }
    for (const dir of scope.dirs ?? []) {
      // A copied bundle named as a folder of the scope is still one page.
      if (isArtifactDirName(path.posix.basename(dir))) await visitArtifactDir(path.join(root, ...dir.split('/')), dir);
      else await walk(path.join(root, ...dir.split('/')), dir);
    }
  } else {
    await walk(root, '');
  }

  // Tolerating individual files must not hide a SYSTEMIC failure — but the
  // first version of this guard decided "systemic" by counting ("every file we
  // tried failed"), and that is precisely what took prod down on 15.09: on a
  // rescan only the one changed file is read, so one bad file is "every file",
  // the scan threw, and the old boot order turned that into a dead process on
  // every restart. Only a genuine loss of the database connection is systemic.
  if (failedFiles > 0 && isConnectionFailure(lastFailure)) throw lastFailure;

  // A restored page whose file the loop above skipped as unchanged (somebody else's scan indexed it first) still gets its rule.
  if (restoredAccess) await reconcileRestoredAccess(space, restoredAccess, appliedRules);

  if (settleTwins && !scope && failedFiles === 0 && !withheldNew) await query('UPDATE spaces SET id_twins_settled = true WHERE slug = $1', [space]);

  // A page the index had already, or whose file did not change, at a place a copy closed.
  if (!scope) await giveCopyRules(space);
  await sweepCopyRules(space);

  // New files were withheld, so a restricted page that seems gone may only have moved: its rows, and what hangs off
  // them, stay (closed as they are) for a scan that can move them.
  if (withheldNew) {
    const trashed = await restrictedPagesInTrash(space);
    for (const [id, { path: at, prefix }] of ruled) {
      if (stillPresent.has(at) || trashed.has(id)) continue;
      stillPresent.add(at);
      for (const row of existingRows) if (prefix && row.path.startsWith(prefix)) stillPresent.add(row.path);
    }
  }

  // Paths whose page went away (or moved: its row now carries the new path): links that meant them are re-resolved.
  // (A scoped scan has not seen the rest of the space, so it removes nothing.)
  const removedPaths = scope ? [] : existingRows.map((r) => r.path).filter((p) => !stillPresent.has(p));
  if (removedPaths.length > 0) touched.linksDirty = true;
  if (!scope && !overlapped()) {
    for (const r of existingRows) if (!stillPresent.has(r.path)) clearStaleMetaPageIfCurrent(r.id, scanGen);
  }
  if (!scope && removedPaths.length > 0) {
    // External deletions (including trash moves outside the protocol): record tombstones in cluster mode.
    for (const rel of removedPaths) {
      await lateWrite.recordExternalFileGeneration(path.join(root, ...rel.split('/'))).catch(() => undefined);
    }
  }
  if (!scope) await noteFileIds(space, [...ruled].flatMap(([id, { path: at }]) => (existingByPath.has(at) && !stillPresent.has(at) ? [{ id, path: at, file_mtime: existingByPath.get(at)!.file_mtime, file_size: existingByPath.get(at)!.file_size }] : [])));
  if (scope) {
    // nothing to clean up
  } else if (stillPresent.size > 0) {
    await spaceQuery(space, 'DELETE FROM pages_index WHERE space_slug = $1 AND NOT (path = ANY($2::text[]))', [space, [...stillPresent]]);
  } else {
    await spaceQuery(space, 'DELETE FROM pages_index WHERE space_slug = $1', [space]);
  }

  // The files index (wave 3), before the resolution below: a file that appeared resolves the links waiting for it,
  // one that went away turns its links unresolved.
  let filePaths: string[] = [];
  /** Files this scan met for the first time. */
  let arrived: string[] = [];
  let indexedFiles = 0;
  try {
    if (scope) {
      // Only the files the scoped walk met (a copied folder's attachments): written, never mirrored against the whole space.
      if (scannedFiles.length > 0) filePaths = arrived = (await spaceFiles.addScannedFiles(space, scannedFiles)).added;
      indexedFiles = scannedFiles.length;
    } else {
      const synced = await spaceFiles.syncScannedFiles(space, scannedFiles);
      filePaths = [...synced.added, ...synced.removed];
      arrived = synced.added;
      indexedFiles = synced.total;
    }
    if (filePaths.length > 0) touched.linksDirty = true;
  } catch (err) {
    recordStaleLinksSpace(space);
    if (isConnectionFailure(err) || isOwnSpaceRefusal(err)) throw err;
    scanIncomplete = true;
    // eslint-disable-next-line no-console
    console.error(`[scan] ${space}: could not update the files index:`, err);
  }

  // A sidecar that changed (or went away) while its page file did not: the page's properties are indexed again.
  // (A scoped scan indexes the sidecars of its own pages and compares nothing else.)
  if (!scope) {
    try {
      const queued = new Set(pendingMeta.map((p) => p.id));
      const rows = await query<{ id: string; path: string; kind: string; frontmatter: Record<string, unknown> | null }>(
        `SELECT id, path, kind, frontmatter FROM pages_index WHERE space_slug = $1 AND kind = ANY($2::text[])`,
        [space, ['board', 'pdf', 'office', 'canvas', 'base']],
      );
      for (const row of rows) {
        if (queued.has(row.id)) continue;
        const data = propsSidecar.parseSidecar(sidecars.get(row.path) ?? null).data;
        if (!staleMetaPages.has(row.id) && sameJson(data, row.frontmatter ?? {})) continue;
        // A canvas is indexed from its cards as well: re-read them, or the property change would wipe its links.
        let canvasReadFailed = false;
        const canvas = row.kind === 'canvas' ? ((await readCanvasDocument(path.join(root, row.path), () => { canvasReadFailed = true; })) ?? { nodes: [], edges: [] }) : undefined;
        if (canvasReadFailed) {
          scanIncomplete = true;
          recordStaleMetaPage(row.id);
          continue;
        }
        touched.pendingMetaIds.add(row.id);
        pendingMeta.push({ id: row.id, relPath: row.path, body: '', frontmatter: data, canvas });
      }
    } catch (err) {
      if (isConnectionFailure(err) || isOwnSpaceRefusal(err)) throw err;
      scanIncomplete = true;
      // eslint-disable-next-line no-console
      console.error(`[scan] ${space}: could not compare the property sidecars:`, err);
    }
  }

  // Index v2, phase 1: the documents read in this scan (their links raw, unresolved).
  // Cooperative (15.10.2026: a big document held the event loop for 339 s on prod): a big body is parsed in chunks
  // with a yield between them (indexV2/parse.ts parsePageMetaAsync), and each body is let go once indexed.
  if (scope) {
    // A handful of pages (a copy): written together, a few statements instead of a dozen round trips each.
    const failedMetaIds = new Set<string>();
    await pageIndex.indexPagesMeta(
      pendingMeta.map((p) => ({ page: { id: p.id, space, relPath: p.relPath }, body: p.body, frontmatter: p.frontmatter, canvas: p.canvas })),
      (page, err) => {
        scanIncomplete = true;
        failedMetaIds.add(page.id);
        recordStaleMetaPage(page.id);
        // eslint-disable-next-line no-console
        console.error(`[index] failed to index ${space}/${page.relPath}:`, err);
      },
    );
    for (const p of pendingMeta) {
      if (failedMetaIds.has(p.id)) continue;
      if (overlapped()) {
        recordStaleMetaPage(p.id);
      } else {
        touched.indexedMetaIds.add(p.id);
        clearStaleMetaPageIfCurrent(p.id, scanGen);
      }
    }
  } else {
    for (const p of pendingMeta) {
      const page = { id: p.id, space, relPath: p.relPath };
      let ok = true;
      await (p.canvas ? pageIndex.indexCanvasMeta(page, p.canvas, p.frontmatter) : pageIndex.indexPageMeta(page, p.body, p.frontmatter)).catch((err) => {
        ok = false;
        scanIncomplete = true;
        recordStaleMetaPage(page.id);
        // eslint-disable-next-line no-console
        console.error(`[index] failed to index ${space}/${p.relPath}:`, err);
      });
      if (ok) {
        if (overlapped()) {
          recordStaleMetaPage(p.id);
        } else {
          touched.indexedMetaIds.add(p.id);
          clearStaleMetaPageIfCurrent(p.id, scanGen);
        }
      }
      p.body = '';
    }
  }
  // Phase 2: resolve against the pages as they are now. Only when something changed, so an idle rescan stays free;
  // a small change resolves just the links it can affect, a big one (a first scan, a pull) the whole space.
  const forceFullResolve = !scope && staleLinksSpaces.has(space);
  if (forceFullResolve || readPaths.length > 0 || removedPaths.length > 0 || filePaths.length > 0) {
    const changedPaths = [...readPaths, ...removedPaths, ...filePaths];
    const resolveScope: pageIndex.ResolveScope =
      forceFullResolve || changedPaths.length > pageIndex.SCOPED_RESOLVE_MAX_PATHS
        ? 'all'
        : { sourceIds: pendingMeta.map((p) => p.id), changedPaths, targetIds: pendingMeta.map((p) => p.id) };
    let resolveOk = true;
    await pageIndex.resolveLinks(space, resolveScope).catch((err) => {
      resolveOk = false;
      scanIncomplete = true;
      recordStaleLinksSpace(space);
      // eslint-disable-next-line no-console
      console.error(`[index] failed to resolve the links of ${space}:`, err);
    });
    if (resolveOk) {
      if (overlapped()) {
        recordStaleLinksSpace(space);
      } else {
        touched.linksDirty = false;
        if (resolveScope === 'all') clearStaleLinksSpaceIfCurrent(space, scanGen);
      }
    }
  }
  // A file that arrives where only a restricted page shows or holds it is that page's from the start.
  if (arrived.length > 0) await adoptAfterChange(space, { candidates: arrived, keepPublished: true });

  // A full scan has indexed what it could: the restores it finished leave the trash, the others keep only what is left to
  // apply. Only those it saw arrived at its start: a restore that moved its files meanwhile may be unseen by the walk.
  if (!scope) {
    const ignored = (rel: string): boolean => ignoredAtRoot(rel.split('/')[0], rel.includes('/'));
    for (const id of pending.arrived) {
      await restoring.completeRestore(id, ignored).catch((err) => {
        scanIncomplete = true;
        // eslint-disable-next-line no-console
        console.error(`[scan] ${space}: could not complete a restore from the trash:`, err);
      });
    }
  }

  const stats: ScanStats = { filesRead, filesSkipped, idsStamped, skippedUnsupported, indexedFiles, durationMs: Date.now() - startedAt };
  // eslint-disable-next-line no-console
  console.log(`[scan] ${space}: ${filesRead} read, ${filesSkipped} unchanged, ${stats.durationMs}ms`);
  if (skippedUnsupported > 0) {
    // eslint-disable-next-line no-console
    console.warn(`[scan] ${space}: ${skippedUnsupported} .markdown file(s) skipped — only .md and .mdx files become pages`);
  }
  return { ok: failedFiles === 0 && !withheldNew && !scanIncomplete, stats };
}

/**
 * The fast half of the boot scan: the spaces REGISTRY only — legacy dir
 * migration, registering data/repos dirs that aren't in `spaces` yet, the
 * root-path cache. Cheap regardless of repository size, and the one thing the
 * rest of startup (importJsonIfNeeded's space_members FKs, periodic fetch,
 * collab room lookups) actually depends on. Returns the slugs whose PAGES still
 * need indexing — see server/bootScan.ts, which does that in the background.
 */
export async function prepareSpacesRegistry(): Promise<string[]> {
  await migrateLegacySpaces();
  const slugs = await registerReposOnBoot();
  await refreshRootPathCache();
  return slugs;
}

/**
 * One space's page scan at boot, under that space's own lock — the server is
 * already serving by the time this runs (bootScan.ts), so it must serialise
 * with a page write or a git sync on the same space exactly like performSync's
 * own scan does.
 */
export async function scanSpaceForBoot(slug: string, opts: { signal?: AbortSignal } = {}): Promise<ScanStats> {
  return withSpaceLock(slug, async () => {
    // Before the scan: the first commit holds the files as they were found, ids the scan stamps go into the next one.
    await ensureSpaceRepository(slug, opts.signal);
    const stats = await withSpaceWrite(slug, () => scanSpaceImpl(slug, undefined, undefined, undefined, opts.signal));
    await commitStampedIds(slug, stats);
    return stats;
  });
}

/**
 * Commits the ids a scan stamped into files, at once, as Folio itself (the system author of the other
 * lifecycle commits). Left in the tree they would be swept into the next quiet-period commit and credited to
 * whoever edited last - thousands of id stamps under one person's name. The caller holds the space lock. Like
 * gitSync.commitNow it never pushes. A failure is logged, never thrown: the ids are on disk and indexed either way.
 */
async function commitStampedIds(space: string, stats: Pick<ScanStats, 'idsStamped'>): Promise<void> {
  if (stats.idsStamped <= 0) return;
  try {
    const dir = repoDir(space);
    await lateWrite.commitAllVerified(space, dir, () => git.commitAll(dir, `folio: stamp page ids (${stats.idsStamped} pages)`, { name: 'Folio', email: 'folio@instance' }));
  } catch (err) {
    // eslint-disable-next-line no-console
    console.error(`[scan] ${space}: could not commit the stamped page ids:`, err);
  }
}

/** Registry + every space's pages, in the foreground. Kept for callers outside the boot path (tests, tooling). */
export async function scanAllSpaces(): Promise<void> {
  const slugs = await prepareSpacesRegistry();
  for (const slug of slugs) await scanSpace(slug);
}

// ---------------------------------------------------------------------------
// Read API
// ---------------------------------------------------------------------------

export function toPageMeta(e: PageIndexEntry): PageMeta {
  // ORDER_SENTINEL (MAX_SAFE_INTEGER) is an internal "sorts after every explicitly
  // ordered sibling" marker used by getTree()'s sort — boards always carry it (they
  // have nowhere to persist an explicit order) and so does any doc without one.
  // getTree() captures its own sort key straight from PageIndexEntry.order before
  // ever calling toPageMeta, so remapping it to a sane default only HERE, in the
  // serialized response, cannot change actual sibling ordering.
  const order = e.order === ORDER_SENTINEL ? 0 : e.order;
  const meta: PageMeta = { id: e.id, space: e.space, path: e.relPath, kind: e.kind, title: e.title, order, status: e.status, updatedAt: e.updatedAt };
  if (e.icon) meta.icon = e.icon;
  if (e.cover) meta.cover = e.cover;
  const verification = e.verificationProps ? computeVerification(e.verificationProps, e.updatedAt) : null;
  if (verification) meta.verification = verification;
  return meta;
}

export async function getEntry(id: string): Promise<PageIndexEntry | undefined> {
  if (id.startsWith('dir:')) throw badRequest('not a page id (synthetic folder node)');
  const row = await queryOne<PagesIndexRow>('SELECT * FROM pages_index WHERE id = $1', [id]);
  return row ? rowToEntry(row) : undefined;
}

export async function requireEntry(id: string): Promise<PageIndexEntry> {
  const entry = await getEntry(id);
  if (!entry) throw notFound('page');
  return entry;
}

/**
 * Exact-path lookup (no index.md/README.md fallback chasing like resolve()
 * does) — round 12's Confluence importer uses this to detect when it's about
 * to write a page onto a path that's ALREADY indexed (most commonly a brand
 * new space's own placeholder index.md, created by createSpace above) and
 * reuse that id instead of minting a fresh one. pages_index has a UNIQUE
 * constraint on (space_slug, path); scanSpace's own upsert keys ON CONFLICT
 * (id), not path — so writing fresh content with a NEW id to a path some
 * OTHER id already owns is a guaranteed constraint violation on the next
 * scan, not just a logical duplicate.
 */
export async function getEntryIdByExactPath(space: string, relPath: string): Promise<string | undefined> {
  const row = await queryOne<{ id: string }>('SELECT id FROM pages_index WHERE space_slug = $1 AND path = $2', [space, relPath]);
  return row?.id;
}

export async function getEntryByExactPath(space: string, relPath: string): Promise<PageIndexEntry | undefined> {
  const row = await queryOne<PagesIndexRow>(
    `SELECT ${ENTRY_METADATA_COLUMNS}, plain_text FROM pages_index WHERE space_slug = $1 AND path = $2`,
    [space, relPath],
  );
  return row ? rowToEntry(row) : undefined;
}

/**
 * Round FORMS bugfix (owner repro, 22.09.2026: "Edit form" permanently
 * refused to save with a "waiting for the table" banner). `form.table` is a
 * space-root-relative path snapshotted once, at pairing time (createPage's
 * 'form' branch / createFormFromTable) — see shared/forms/codec.ts's own doc
 * comment for why it's root-relative at all. Nothing ever rewrites it
 * afterwards: movePage and renamePageSlug both change a page's relPath (the
 * form's own, the table's, or an ancestor directory's) with a plain
 * `spaceFs.rename`, and neither one — nor collab.renamePageSlug's backlink sweep,
 * which only patches markdown `[[links]]` inside OTHER 'doc' pages' bodies —
 * ever touches a form's `table:` frontmatter. So the very first move or slug
 * rename touching either side of the pair leaves `form.table` pointing at a
 * path nothing lives at any more, and `getEntryIdByExactPath` 404s forever.
 *
 * Self-heals by falling back to the pair's actual TREE position, which
 * move/rename can desync from the stored path but can never itself corrupt:
 * ids are stable, and the "leaf page + same-named sibling directory =
 * children" convention (see getSubtree's own doc comment) is exactly the
 * shape createPage/createFormFromTable used to set the pair up in the first
 * place, in either direction (server/forms/service.test.ts pins both):
 *
 *  (a) "+ → Form": the table is the form's own CHILD (nested in
 *      `<formStem>/`) — covers a renamed/moved TABLE (or an ancestor of just
 *      the table) while the form itself stayed put, which is what a sidebar
 *      still showing the table as the form's child (this bug's own repro)
 *      implies happened.
 *  (b) "Create a form" on an existing table: the form is the table's own
 *      child instead — covers the same desync the other direction round.
 *
 * Returns the fresh entry (not just an id) so the caller can compare
 * `.relPath` against the stale stored value and decide whether to self-heal
 * the file.
 *
 * `tableId`, which the form file holds, comes first. Path and position both change hands: an editor of an open page moves
 * the closed table below it along, and can bring it to where another form expects its own. So a table that is closed
 * apart from the form is found by its id only. And a form whose table is gone does not go on with the next one at the
 * path, whose maker would get the answers. `asEditor` allows both, for a caller who asks for the role on the table that
 * is found: to name it to an editor of that table, or when they save or rename the form, which records the id.
 * Callers pass the id of the form file, never one from a request.
 */
export async function resolvePairedTableEntry(
  formEntry: PageIndexEntry,
  tableRelPath: string,
  { tableId, asEditor = false }: { tableId?: string; asEditor?: boolean } = {},
): Promise<PageIndexEntry | undefined> {
  const byId = tableId ? await getEntry(tableId) : undefined;
  if (byId?.kind === 'table' && byId.space === formEntry.space) return byId;
  if (tableId && !asEditor) return undefined;

  const idAtPath = await getEntryIdByExactPath(formEntry.space, tableRelPath);
  const atPath = idAtPath ? await getEntry(idAtPath) : undefined;
  const found = atPath?.kind === 'table' ? atPath : await pairedTableByPlace(formEntry);
  return found && (asEditor || !(await isClosedApart(formEntry, found))) ? found : undefined;
}

/** Whether the table is closed by something the form is not: a restriction, or `.agent`. */
export async function isClosedApart(formEntry: PageIndexEntry, tableEntry: PageIndexEntry): Promise<boolean> {
  if (isAgentPath(tableEntry.relPath) && !isAgentPath(formEntry.relPath)) return true;
  const overForm = new Set((await restrictionChain(formEntry.id)).map((rule) => rule.pageId));
  return (await restrictionChain(tableEntry.id)).some((rule) => !overForm.has(rule.pageId));
}

async function pairedTableByPlace(formEntry: PageIndexEntry): Promise<PageIndexEntry | undefined> {
  const entries = await listEntryMetadata(formEntry.space);

  // (a) the table nested as this form's own child directory.
  const formStem = relPathStem(formEntry.relPath, 'form');
  const childDir = formEntry.dirPath ? `${formEntry.dirPath}/${formStem}` : formStem;
  const childTable = entries.find((e) => e.kind === 'table' && e.dirPath === childDir);
  if (childTable) return getEntry(childTable.id);

  // (b) this form nested as ITS OWN table's child directory (one level up).
  if (formEntry.dirPath) {
    const parentDir = posixParent(formEntry.dirPath);
    const parentStem = dirBasename(formEntry.dirPath);
    const parentTable = entries.find((e) => e.kind === 'table' && e.dirPath === parentDir && relPathStem(e.relPath, 'table') === parentStem);
    if (parentTable) return getEntry(parentTable.id);
  }

  return undefined;
}

export async function listEntries(space?: string): Promise<PageIndexEntry[]> {
  return readEntries(space, `${ENTRY_METADATA_COLUMNS}, plain_text`);
}

/**
 * The structural list of pages: everything the page tree, the template list and
 * structural operations need (ids, paths, titles, order, status, icon, cover, the three
 * verification keys) and NOT the indexed text, the search vector or the rest of the
 * front matter. On a space with tens of thousands of pages `listEntries` drags all of
 * that into the server's memory per request (#19). The entries come back with no `body`.
 */
export async function listEntryMetadata(space?: string): Promise<PageIndexEntry[]> {
  return readEntries(space, ENTRY_METADATA_COLUMNS);
}

async function readEntries(space: string | undefined, columns: string): Promise<PageIndexEntry[]> {
  const rows = space
    ? await query<PagesIndexRow>(`SELECT ${columns} FROM pages_index WHERE space_slug = $1`, [space])
    : await query<PagesIndexRow>(`SELECT ${columns} FROM pages_index`);
  return rows.map(rowToEntry);
}

export async function spaceExists(space: string): Promise<boolean> {
  if (!space || space.includes('/') || space.includes('\\')) return false;
  const row = await queryOne<{ exists: boolean }>('SELECT EXISTS(SELECT 1 FROM spaces WHERE slug = $1) AS exists', [space]);
  return row?.exists ?? false;
}

interface SpaceRow {
  slug: string;
  name: string;
  root_title: string | null;
  page_count: string;
  repo_url: string | null;
  branch: string;
  root_path: string;
  status: string;
  ahead: number | null;
  behind: number | null;
  last_sync_at: string | null;
  last_sync_by_name: string | null;
  last_sync_by_email: string | null;
  last_error: string | null;
  asset_mode: SpaceAssetMode;
  /** Round 27 (access and rights): 'private' (default) or 'instance' — see docs/spec-access.md §3. Not exercised by this module's own access checks (that's server/auth/session.ts's effectiveRole/membershipsFor); carried through purely so SpaceInfo can report it. */
  visibility: SpaceVisibility;
  /** Migration 041: the space's own extra scan-ignore entries, and the explicit light-footprint flag. */
  scan_ignore: string[] | null;
  light_footprint: boolean;
  /** Migration 071: NULL = the instance default. */
  new_page_mode?: string | null;
}

function rowToSpaceInfo(r: SpaceRow): SpaceInfo {
  return {
    slug: r.slug,
    // The space name is its own piece of metadata. A repository root page
    // may have a useful (and different) H1, but it must not silently rename
    // the space selected in the create/rename UI.
    name: r.name,
    pageCount: Number(r.page_count),
    assetMode: r.asset_mode,
    visibility: r.visibility,
    ...(r.light_footprint || r.root_path !== '' ? { lightFootprint: true as const } : {}),
    scanIgnore: r.scan_ignore ?? [],
    newPageModeOverride: parseNewPageMode(r.new_page_mode),
    newPageMode: effectiveNewPageMode(r.new_page_mode),
    git: {
      // The stored URL may hold credentials (spaces connected before userinfo was refused): members never see them.
      repoUrl: redactUrlUserinfo(r.repo_url),
      branch: r.branch,
      rootPath: r.root_path,
      status: r.status as SpaceGitStatus,
      ahead: r.ahead ?? 0,
      behind: r.behind ?? 0,
      lastSyncAt: r.last_sync_at ? new Date(r.last_sync_at).toISOString() : null,
      lastSyncByName: r.last_sync_by_name,
      lastSyncByEmail: r.last_sync_by_email,
      lastError: r.last_error,
    },
  };
}

const SPACE_SELECT_BASE = `SELECT s.slug, s.name, s.repo_url, s.branch, s.root_path, s.status, s.last_sync_at, s.last_sync_by_name, s.last_sync_by_email, s.last_error, s.asset_mode, s.visibility, s.scan_ignore, s.light_footprint, s.new_page_mode,
          (SELECT p.title FROM pages_index p WHERE p.space_slug = s.slug AND p.is_index AND p.path NOT LIKE '%/%') AS root_title,
          COUNT(p2.id) AS page_count
     FROM spaces s
     LEFT JOIN pages_index p2 ON p2.space_slug = s.slug`;
const SPACE_GROUP_BY = `GROUP BY s.slug, s.name, s.repo_url, s.branch, s.root_path, s.status, s.last_sync_at, s.last_sync_by_name, s.last_sync_by_email, s.last_error, s.asset_mode, s.visibility, s.scan_ignore, s.light_footprint, s.new_page_mode`;

/** With `viewer`, `pageCount` counts the pages they may open: a count of every page tells of the closed ones. */
export async function listSpaces(viewer?: PageViewer): Promise<SpaceInfo[]> {
  const params: unknown[] = [];
  const counted = viewer ? ` AND ${visiblePagesSql('p2', viewer, params)}` : '';
  const rows = await query<SpaceRow>(`${SPACE_SELECT_BASE}${counted} ${SPACE_GROUP_BY} ORDER BY s.name`, params);
  return rows.map((r) => rowToSpaceInfo({ ...r, ahead: 0, behind: 0 }));
}

export async function getSpaceInfo(space: string): Promise<SpaceInfo | undefined> {
  const row = await queryOne<SpaceRow>(`${SPACE_SELECT_BASE} WHERE s.slug = $1 ${SPACE_GROUP_BY}`, [space]);
  return row ? rowToSpaceInfo({ ...row, ahead: 0, behind: 0 }) : undefined;
}

/**
 * `.agent/**` page counts (owner spec, 21.09.2026; widened 22.09.2026) — one
 * cheap grouped query for `SpaceInfo.agentRules`. Called with every space the
 * caller is a MEMBER of, not just ones they administer: routes.ts sends the
 * resulting `used`/`pages` to every member (so a viewer can tell rules exist
 * at all), and only gates the `path` link on admin-ness client-side — this
 * function itself returns a COUNT only, never anything from inside `.agent`
 * that a non-admin isn't already allowed to know. A slug with zero `.agent`
 * pages is simply absent from the returned map.
 */
export async function countAgentPages(spaces: readonly string[]): Promise<Map<string, number>> {
  if (spaces.length === 0) return new Map();
  const rows = await query<{ space_slug: string; count: string }>(
    `SELECT space_slug, COUNT(*) AS count FROM pages_index
      WHERE space_slug = ANY($1::text[]) AND (path = $2 OR path LIKE $3)
      GROUP BY space_slug`,
    [spaces, AGENT_FOLDER, `${AGENT_FOLDER}/%`],
  );
  return new Map(rows.map((r) => [r.space_slug, Number(r.count)]));
}

/**
 * The slugs among `spaces` whose `.agent` folder holds the writing-rules page (shared/contracts.ts
 * WRITING_RULES_PATH) — one grouped query, a boolean per space like countAgentPages (`SpaceInfo.agentRules
 * .writingRules`: the client shows "Check against writing rules" only where it is true).
 */
export async function spacesWithWritingRules(spaces: readonly string[]): Promise<Set<string>> {
  if (spaces.length === 0) return new Set();
  const rows = await query<{ space_slug: string }>(
    `SELECT DISTINCT space_slug FROM pages_index WHERE space_slug = ANY($1::text[]) AND path = $2 AND kind = 'doc'`,
    [spaces, WRITING_RULES_PATH],
  );
  return new Set(rows.map((r) => r.space_slug));
}

/**
 * Builds the space's page tree, mixing real pages (index.md/README.md self
 * nodes, same-named X.md + X/ parent pages, and leaves) with synthetic
 * 'folder' nodes only for directories that genuinely have no page of their
 * own. A same-named page claims the directory as its child container, so the
 * sidebar never renders X.md beside a misleading folder X.
 * `_templates/` is excluded (round 5 — reachable via listTemplates instead).
 * `from` (a folder or page path, normalized here) returns only the node there,
 * with everything below it; [] when `allowedPageIds` holds nothing at it, so a
 * folder of hidden pages and one that does not exist are the same answer.
 */
export async function getTree(space: string, allowedPageIds?: ReadonlySet<string>, from = ''): Promise<TreeNode[]> {
  if (!(await spaceExists(space))) throw notFound('space');
  const entries = (await listEntryMetadata(space)).filter((e) => !isUnderTemplates(e.relPath) && (!allowedPageIds || allowedPageIds.has(e.id)));
  return buildTreeFromEntries(space, entries, normalizeDirParam(from));
}

/**
 * The subtree of the space's `_templates/` folder, in the node shape getTree
 * returns (children nested) — the template picker's tree. `[]` when the space
 * has no such folder. Page access is applied like getTree does.
 */
export async function getTemplatesTree(space: string, allowedPageIds?: ReadonlySet<string>): Promise<TreeNode[]> {
  if (!(await spaceExists(space))) throw notFound('space');
  const entries = (await listEntryMetadata(space)).filter((e) => isUnderTemplates(e.relPath) && (!allowedPageIds || allowedPageIds.has(e.id)));
  if (entries.length === 0) return [];
  const root = buildTreeFromEntries(space, entries)[0];
  return root.children.find((n) => n.path === TEMPLATES_DIR_NAME)?.children ?? [];
}

function buildTreeFromEntries(space: string, entries: PageIndexEntry[], from = ''): TreeNode[] {

  const selfForDir = new Map<string, PageIndexEntry>();
  for (const e of entries) if (e.isIndex) selfForDir.set(e.dirPath, e);

  const neededDirs = new Set<string>(['']);
  function markNeeded(d: string): void {
    let cur = d;
    for (;;) {
      if (neededDirs.has(cur)) return;
      neededDirs.add(cur);
      if (cur === '') return;
      cur = posixParent(cur);
    }
  }
  // Every entry's OWN dirPath must exist as a node (a leaf needs its container to place
  // it under; an index entry's dirPath IS the directory it represents, so it also needs
  // to exist as a node — to appear as a child of ITS OWN parent). markNeeded walks the
  // whole ancestor chain, so this alone also synthesizes any in-between directory that
  // has no entry of its own (e.g. a folder two levels deep with nothing at level one).
  for (const e of entries) markNeeded(e.dirPath);

  const subdirsOf = new Map<string, string[]>();
  for (const d of neededDirs) {
    if (d === '') continue;
    const parent = posixParent(d);
    if (!subdirsOf.has(parent)) subdirsOf.set(parent, []);
    subdirsOf.get(parent)!.push(d);
  }
  const leavesOf = new Map<string, PageIndexEntry[]>();
  for (const e of entries) {
    if (e.isIndex) continue;
    if (!leavesOf.has(e.dirPath)) leavesOf.set(e.dirPath, []);
    leavesOf.get(e.dirPath)!.push(e);
  }

  // Form (b): a plain page X.md (or a board/table equivalent) next to X/ is
  // the page for that directory, just as X/index.md is in form (a). Only an
  // unambiguous single page may claim a directory; on an externally-created
  // name collision we keep the synthetic folder rather than hiding a page.
  const claimCandidates = new Map<string, PageIndexEntry[]>();
  for (const e of entries) {
    if (e.isIndex) continue;
    const stem = relPathStem(e.relPath, e.kind);
    const candidate = e.dirPath ? `${e.dirPath}/${stem}` : stem;
    if (!neededDirs.has(candidate) || selfForDir.has(candidate)) continue;
    const candidates = claimCandidates.get(candidate) ?? [];
    candidates.push(e);
    claimCandidates.set(candidate, candidates);
  }
  const claimedSelfForDir = new Map<string, PageIndexEntry>();
  for (const [dirPath, candidates] of claimCandidates) {
    if (candidates.length === 1) claimedSelfForDir.set(dirPath, candidates[0]);
  }
  const claimedPageIds = new Set(Array.from(claimedSelfForDir.values(), (e) => e.id));

  function buildDirNode(dirPath: string): TreeNode {
    const self = selfForDir.get(dirPath) ?? claimedSelfForDir.get(dirPath);
    const scored: Array<{ order: number; title: string; node: TreeNode }> = [];

    for (const leaf of leavesOf.get(dirPath) ?? []) {
      if (claimedPageIds.has(leaf.id)) continue;
      scored.push({ order: leaf.order, title: leaf.title, node: { ...toPageMeta(leaf), children: [] } });
    }
    for (const sub of subdirsOf.get(dirPath) ?? []) {
      const subSelf = selfForDir.get(sub) ?? claimedSelfForDir.get(sub);
      const node = buildDirNode(sub);
      scored.push({ order: subSelf ? subSelf.order : ORDER_SENTINEL, title: subSelf ? subSelf.title : node.title, node });
    }
    scored.sort((a, b) => a.order - b.order || a.title.localeCompare(b.title));
    const children = scored.map((s) => s.node);

    if (self) return { ...toPageMeta(self), children };

    const updatedAt = children.length > 0 ? children.reduce((max, c) => (c.updatedAt > max ? c.updatedAt : max), children[0].updatedAt) : new Date().toISOString();
    return {
      id: `dir:${dirPath}`,
      space,
      path: dirPath,
      kind: 'folder',
      title: humanize(dirBasename(dirPath)),
      order: ORDER_SENTINEL,
      status: 'published',
      updatedAt,
      children,
    };
  }

  /** The node at `rel`: a directory, the page that stands for one, or a leaf page. */
  function nodeAt(rel: string): TreeNode | undefined {
    if (neededDirs.has(rel)) return buildDirNode(rel);
    const page = entries.find((e) => e.relPath === rel);
    if (!page) return undefined;
    if (selfForDir.get(page.dirPath) === page) return buildDirNode(page.dirPath);
    for (const [dirPath, self] of claimedSelfForDir) if (self === page) return buildDirNode(dirPath);
    return { ...toPageMeta(page), children: [] };
  }
  let start = nodeAt(from);
  if (!start) {
    // Another letter case or Unicode form of a path is accepted when only one path fits.
    const fold = (p: string) => p.normalize('NFC').toLowerCase();
    const similar = [...neededDirs, ...entries.map((e) => e.relPath)].filter((p) => fold(p) === fold(from));
    if (similar.length === 1) start = nodeAt(similar[0]);
  }
  return start ? [start] : [];
}

// ---------------------------------------------------------------------------
// One page's subtree (round 13's ::pagetree directive; server side landed in
// round 25 as a prod bug fix — web/src/markdown/PageTree.tsx has always
// fetched GET /api/pages/:id/subtree, and the route simply did not exist, so
// EVERY ::pagetree on the instance 404'd and degraded to "no child pages").
// ---------------------------------------------------------------------------

/**
 * A node of GET /api/pages/:id/subtree. Deliberately narrower than TreeNode:
 * every node here is a REAL, navigable page (the client links straight to
 * /s/:space/p/:id), so there is no synthetic `dir:` folder node in this
 * shape — see collectDirChildren below for what happens to a directory that
 * has no page of its own. A pending shared/contracts.ts addition.
 */
export interface SubtreeNode {
  id: string;
  space: string;
  path: string;
  title: string;
  icon?: string;
  children: SubtreeNode[];
}

export const SUBTREE_MIN_DEPTH = 1;
export const SUBTREE_MAX_DEPTH = 5;
export const SUBTREE_DEFAULT_DEPTH = 2;

/**
 * 1..5, default 2 — the same range and default the directive's own attribute
 * parser uses on the client (web/src/markdown/pagetreeSplit.ts's
 * parsePagetreeDepth), so a hand-typed `?depth=99` can never make the server
 * walk further than the directive itself ever asks for.
 */
export function clampSubtreeDepth(raw: string | number | null | undefined): number {
  if (raw === null || raw === undefined || raw === '') return SUBTREE_DEFAULT_DEPTH;
  const n = typeof raw === 'number' ? Math.trunc(raw) : Number.parseInt(raw, 10);
  if (!Number.isFinite(n)) return SUBTREE_DEFAULT_DEPTH;
  return Math.min(SUBTREE_MAX_DEPTH, Math.max(SUBTREE_MIN_DEPTH, n));
}

/** `notes/plan.md` -> `plan`, `notes/board.excalidraw.svg` -> `board`, `notes/weekly.table.md` -> `weekly`. */
/**
 * What a COPY of `entry` should be named after, before translit/uniquing. The
 * title for everything that has a real one — and the path stem for a file page
 * (pdf/docx/xlsx/pptx), whose title now carries the extension (titleFallback):
 * slugging that would give `offer-pptx.pptx`.
 */
function copyStemFor(entry: { title: string; relPath: string; kind: PageKind }): string {
  return entry.kind === 'pdf' || entry.kind === 'office' ? relPathStem(entry.relPath, entry.kind) : entry.title;
}

export function relPathStem(relPath: string, kind: PageKind): string {
  const base = dirBasename(relPath);
  if (kind === 'board') return base.slice(0, -'.excalidraw.svg'.length);
  // Same whole-suffix rule as titleFallback above: slicing only '.md' off a table
  // left a bogus '.table', so a table's child directory came out as `weekly.table`.
  if (kind === 'table') return base.slice(0, -'.table.md'.length);
  // Same whole-suffix rule, round FORMS.
  if (kind === 'form') return base.slice(0, -'.form.md'.length);
  // A pdf leaf has no sibling children directory in practice (nothing ever
  // creates one), but this must still return a sane stem — same rule as
  // every other kind — for the isDirectory() probe above to check the right
  // path instead of a mangled one.
  if (kind === 'pdf') return base.slice(0, -'.pdf'.length);
  if (kind === 'canvas') return base.slice(0, -'.canvas'.length);
  if (kind === 'base') return base.slice(0, -'.base'.length);
  if (kind === 'artifact') return artifactStem(base);
  // Round OFFICE: same "no real sibling children directory in practice, but
  // still return a sane stem" rule as pdf above.
  if (kind === 'office') {
    const fmt = officeFormat(relPath);
    return fmt ? base.slice(0, -(fmt.length + 1)) : base;
  }
  return stripDocExt(base);
}

/** The folders whose contents are the children of the page file at `pagePath` when the index does not know it. */
export function orphanPrefixes(pagePath: string): string[] {
  const out: string[] = [];
  const dir = posixParent(pagePath);
  const base = dirBasename(pagePath);
  if (/^(index|readme)\.mdx?$/i.test(base) && dir) out.push(`${dir}/`);
  const lower = base.toLowerCase();
  const kind: PageKind | undefined = lower.endsWith('.excalidraw.svg') ? 'board' : lower.endsWith('.table.md') ? 'table' : lower.endsWith('.form.md') ? 'form' : /\.mdx?$/.test(lower) ? 'doc' : undefined;
  const stem = kind ? relPathStem(pagePath, kind) : base.replace(/\.[^.]+$/, '');
  out.push(`${dir ? `${dir}/` : ''}${stem}/`);
  return out;
}

/**
 * The children of one page, `depth` levels deep. Two page shapes have
 * children, and getTree models both of them as well:
 *
 *  (a) the page IS a directory's index (index.md, or README.md when there is
 *      no index.md) — its children are that directory's other entries. This
 *      is exactly getTree's model, scoped to one subtree.
 *
 *  (b) the page is a plain file `X.md` sitting NEXT TO a directory `X/`.
 *      `X/`'s contents are X.md's children, and `X/` is not also listed as a
 *      sibling of X.md (see claimedDirs) — it would otherwise appear twice.
 *
 * A directory with no page of its own (no index.md/README.md, and no
 * same-named sibling file claiming it) is TRANSPARENT: its contents are
 * hoisted into the level where it would have sat, keeping their own sort
 * order. It cannot be a node itself — this response shape has only navigable
 * pages in it — and dropping it would silently hide every real page beneath
 * it, which is the exact failure this endpoint exists to fix.
 */
export async function getSubtree(entry: PageIndexEntry, depth: number, allowedPageIds?: ReadonlySet<string>): Promise<SubtreeNode[]> {
  const entries = (await listEntryMetadata(entry.space)).filter((e) => !isUnderTemplates(e.relPath) && (!allowedPageIds || allowedPageIds.has(e.id)));

  const selfForDir = new Map<string, PageIndexEntry>();
  for (const e of entries) if (e.isIndex) selfForDir.set(e.dirPath, e);

  const leavesOf = new Map<string, PageIndexEntry[]>();
  for (const e of entries) {
    if (e.isIndex) continue;
    const list = leavesOf.get(e.dirPath) ?? [];
    list.push(e);
    leavesOf.set(e.dirPath, list);
  }

  // Every directory that exists at all, including in-between ones with no
  // entry of their own (same ancestor walk getTree does).
  const allDirs = new Set<string>(['']);
  for (const e of entries) {
    let cur = e.dirPath;
    for (;;) {
      if (allDirs.has(cur)) break;
      allDirs.add(cur);
      if (cur === '') break;
      cur = posixParent(cur);
    }
  }
  const subdirsOf = new Map<string, string[]>();
  for (const d of allDirs) {
    if (d === '') continue;
    const parent = posixParent(d);
    const list = subdirsOf.get(parent) ?? [];
    list.push(d);
    subdirsOf.set(parent, list);
  }

  /** The directory whose contents are this page's children, if any. */
  function childDirOf(e: PageIndexEntry): string | undefined {
    if (e.isIndex) return e.dirPath;
    const stem = relPathStem(e.relPath, e.kind);
    const candidate = e.dirPath ? `${e.dirPath}/${stem}` : stem;
    return allDirs.has(candidate) ? candidate : undefined;
  }

  const claimedDirs = new Set<string>();
  for (const e of entries) {
    if (e.isIndex) continue;
    const dir = childDirOf(e);
    if (dir !== undefined) claimedDirs.add(dir);
  }

  interface Scored {
    order: number;
    title: string;
    node: SubtreeNode;
  }

  function nodeFor(e: PageIndexEntry, remaining: number): SubtreeNode {
    const node: SubtreeNode = { id: e.id, space: e.space, path: e.relPath, title: e.title, children: [] };
    if (e.icon) node.icon = e.icon;
    const dir = childDirOf(e);
    if (dir !== undefined && remaining > 1) node.children = collectDirChildren(dir, remaining - 1).map((s) => s.node);
    return node;
  }

  // Recursion always descends (an index page's own directory only ever yields
  // its leaves and strictly deeper subdirectories; a leaf's claimed directory
  // is strictly deeper than the leaf) — no cycle is reachable, and `remaining`
  // bounds it regardless.
  function collectDirChildren(dir: string, remaining: number): Scored[] {
    const out: Scored[] = [];
    for (const leaf of leavesOf.get(dir) ?? []) {
      out.push({ order: leaf.order, title: leaf.title, node: nodeFor(leaf, remaining) });
    }
    for (const sub of subdirsOf.get(dir) ?? []) {
      if (claimedDirs.has(sub)) continue; // already nested under its same-named sibling file
      const self = selfForDir.get(sub);
      if (self) out.push({ order: self.order, title: self.title, node: nodeFor(self, remaining) });
      else out.push(...collectDirChildren(sub, remaining)); // transparent directory
    }
    out.sort((a, b) => a.order - b.order || a.title.localeCompare(b.title));
    return out;
  }

  const rootDir = childDirOf(entry);
  if (rootDir === undefined) return [];
  return collectDirChildren(rootDir, depth).map((s) => s.node);
}

/**
 * The space's templates: what is listed directly in `_templates/` — a leaf
 * page of any kind or a directory-index page `_templates/X/index.md`. A
 * template's own subpages are not templates, and neither is anything inside a
 * folder that has no page of its own. Sorted like the tree. viewer+ (checked
 * by the route).
 */
export async function listTemplates(space: string): Promise<TemplateListItem[]> {
  if (!(await spaceExists(space))) throw notFound('space');
  const entries = await listEntryMetadata(space);
  const top = entries
    .filter((e) => (e.isIndex ? posixParent(e.dirPath) === TEMPLATES_DIR_NAME : e.dirPath === TEMPLATES_DIR_NAME))
    .sort((a, b) => a.order - b.order || a.title.localeCompare(b.title));
  if (top.length === 0) return [];
  // Descriptions ride the page index (`pages_index.frontmatter` holds a page's own properties): one query, no file reads.
  const rows = await query<{ id: string; description: string | null }>(
    `SELECT id, frontmatter->>'${TEMPLATE_DESCRIPTION_KEY}' AS description FROM pages_index WHERE space_slug = $1 AND id = ANY($2::text[])`,
    [space, top.map((e) => e.id)],
  );
  const descriptions = new Map(rows.filter((r) => r.description && r.description.trim()).map((r) => [r.id, r.description!.trim()]));
  return top.map((e) => {
    const meta: TemplateListItem = toPageMeta(e);
    const description = descriptions.get(e.id);
    if (description) meta.description = description;
    return meta;
  });
}

// ---------------------------------------------------------------------------
// Write API
// ---------------------------------------------------------------------------

/**
 * Whether the page `page` cannot have the folder `folder` for its child pages: a restricted page of the same name closes
 * it, or it exists already. The place of a restricted page whose file was lost may be taken by a page put there again;
 * one that brings child pages along (`withChildren`) still needs the folder to be free.
 */
async function folderTaken(space: string, folder: string, page: string, withChildren: boolean): Promise<boolean> {
  const rules = await query<{ path: string }>(`SELECT r.path FROM (${restrictedPlacesSql()}) r WHERE r.space_slug = $1 AND r.prefix = $2`, [space, `${folder}/`]);
  if (rules.some((rule) => rule.path !== page)) return true;
  return (withChildren || rules.length === 0) && (await pathExists(path.join(spaceDir(space), folder)));
}

/**
 * `owns`: the page uses the folder of its name from the start (a new form, whose table goes there, or a copy `withChildren`),
 * so that has to be free too. With `withFiles` (a copy that brings files along) a name is taken too when a file below it has
 * a record, in whatever letter case: that record would speak for the copied file.
 */
async function uniqueRelPath(space: string, parentPath: string, stem: string, ext: string, owns?: { withChildren: boolean }, withFiles = false): Promise<string> {
  let candidate = stem;
  let n = 2;
  // `intro.md` and `intro.mdx` are one name to a reader (and to a link): either one occupies the stem.
  const exts = ext === '.md' || ext === '.mdx' ? ['.md', '.mdx'] : [ext];
  // The merge may have taken the file away, and the row of its page would refuse another one at that path.
  const left = await git.mergeMarker(repoDir(space));
  for (;;) {
    const taken = await Promise.all(
      exts.map((e) => pathExists(path.join(spaceDir(space), parentPath ? `${parentPath}/${candidate}${e}` : `${candidate}${e}`))),
    );
    const base = parentPath ? `${parentPath}/${candidate}` : candidate;
    if (left && (await queryOne('SELECT 1 FROM pages_index WHERE space_slug = $1 AND path = ANY($2::text[])', [space, exts.map((e) => `${base}${e}`)]))) taken.push(true);
    const recorded =
      withFiles && (await queryOne('SELECT 1 FROM page_files WHERE space_slug = $1 AND left(path_key, length($2)) = $2 LIMIT 1', [space, pathKey(`${base}/`)]));
    if (!taken.some(Boolean) && !recorded && !(owns && (await folderTaken(space, base, `${base}${ext}`, owns.withChildren)))) return `${base}${ext}`;
    candidate = `${stem}-${n++}`;
  }
}

/**
 * The suffix a NEW document gets in `parentPath`: `.md`, except in a folder of `.mdx` pages. The nearest folder
 * (this one, then each parent up to the content root) that holds any document decides: only `.mdx` documents
 * there (Nimbus/Starlight/Astro docs written entirely in MDX) -> `.mdx`; any `.md`, or no document anywhere
 * (a fresh space) -> `.md`. So a mixed folder and every ordinary space keep `.md`, and a page created next to
 * `index.mdx` is MDX like its neighbours instead of a stray `.md` the site generator reads differently.
 */
async function defaultDocExt(space: string, parentPath: string): Promise<'.md' | '.mdx'> {
  const root = spaceDir(space);
  let dir = parentPath;
  for (;;) {
    const names = await spaceFs.readdir(path.join(root, dir)).catch(unlessRefused([] as string[]));
    let mdx = 0;
    let md = 0;
    for (const name of names) {
      const lower = name.toLowerCase();
      if (lower.endsWith('.mdx')) mdx++;
      else if (lower.endsWith('.md') && !lower.endsWith('.table.md') && !lower.endsWith('.form.md')) md++;
    }
    if (mdx + md > 0) return mdx > 0 && md === 0 ? '.mdx' : '.md';
    if (!dir) return '.md';
    dir = dir.includes('/') ? dir.slice(0, dir.lastIndexOf('/')) : '';
  }
}

/** Characters a wikilink target (or a file name inside one) cannot carry: path separators, `#` `|` `^` (link syntax), `:`, `[` `]`, `%` and control characters. */
const FILE_STEM_FORBIDDEN_RE = /[/\\#|^:[\]%\u0000-\u001f\u007f]/;
/** Longest file name (bytes) most filesystems take is 255; room is left for `-12` and `.md`. */
const FILE_STEM_MAX_BYTES = 240;

/**
 * `fileStem` of POST /api/pages (wave 2, Obsidian): the exact file name of a new doc without `.md`, so that
 * `[[Note]]` resolves to the file "Create page “Note”" just made. Trimmed, a trailing `.md` dropped; refused
 * when it is empty, starts with a dot, holds a character a link cannot carry, or would make the scan take the
 * file for a data table / form (`x.table.md`, `x.form.md`).
 */
export function normalizeFileStem(raw: string): string {
  let stem = raw.trim();
  if (!stem) throw badRequest('fileStem must not be empty');
  if (stem.startsWith('.')) throw badRequest('fileStem must not start with a dot');
  stem = stem.replace(/\.mdx?$/i, '').trim();
  if (!stem) throw badRequest('fileStem must not be empty');
  if (FILE_STEM_FORBIDDEN_RE.test(stem)) throw badRequest('fileStem must not contain / \\ # | ^ : [ ] % or control characters');
  if (/\.(table|form)$/i.test(stem)) throw badRequest('fileStem must not end with .table or .form');
  if (Buffer.byteLength(stem, 'utf8') > FILE_STEM_MAX_BYTES) throw badRequest('fileStem is too long');
  return stem;
}

/**
 * Initial content for `createPage` — what the CLIENT already wrote into its
 * local Y.Doc while offline (see `decodeClientState` in collab.ts, the only
 * producer). Only `kind: 'doc'` reads `docBody` and only `kind: 'board'` reads
 * `boardSvg`; both are ignored for every other kind, and both are optional so
 * a blank page still gets the ordinary starter file.
 */
export interface CreatePageInitial {
  /** The markdown BODY (no frontmatter) — becomes the file body instead of `# <title>`. */
  docBody?: string;
  /** Name the file (and the MDX front matter title) after the requested title even when `docBody` has an H1 of its own: a reviewed page. */
  keepRequestedTitle?: boolean;
  /** Presentation fields of the submitted Markdown, written with the body in the same write. */
  docIcon?: string;
  docCover?: string;
  /** A rendered `.excalidraw.svg` with the scene embedded — replaces the blank 1x1 starter. */
  boardSvg?: string;
  /** kind 'base': the `.base` YAML (already validated by the caller) instead of the starter view. */
  baseSource?: string;
  /** kind 'doc' with `fileStem`: the file gets exactly that name or the call fails with 409 (the default is the next free `-2`, `-3`, ...). The journal's day pages. */
  exactName?: boolean;
  /** kind 'board': what the board shows comes from this page. The restrictions the board will not be under go with it (carryRestrictions). */
  madeFrom?: { pageId: string; actorId: string };
  /** Asked under the space lock before anything is written, when no page can move any more: throws if the folder is not the right one now. */
  confirmFolder?: () => Promise<void>;
}

/** A new base's file name: the title as Obsidian would name it (letters of any script kept), else its slug. */
function baseFileStem(title: string): string {
  try {
    const stem = normalizeFileStem(title);
    return /\.base$/i.test(stem) ? stem.slice(0, -'.base'.length) || translitSlug(title) : stem;
  } catch {
    return translitSlug(title);
  }
}

/**
 * Every refusal of createPage that is a function of the body alone (title, kind, file name, the folder it goes into):
 * no lookup, nothing created. The route runs it BEFORE it looks at a client-supplied `id`, so a refused body is the
 * same 400 whether or not that id belongs to a page somewhere else. Returns the normalized `fileStem` of a doc.
 */
export function assertCreatableBody(body: Pick<CreatePageBody, 'kind' | 'fileStem' | 'title' | 'parentPath'>): string | undefined {
  if (!singleLine(body.title).trim()) throw badRequest('title is required');
  requireStorableText(body.title, 'title');
  // A pdf/office page only ever comes from an upload (POST /api/spaces/:space/pdf)
  // or a scan finding one already in the repo — never from this generic
  // "blank starter page" endpoint, which has no file bytes to create it with.
  if (body.kind === 'pdf' || body.kind === 'office') throw badRequest('pdf/office pages are created by uploading a file, not by this endpoint');
  // A canvas is an Obsidian file Folio reads, never writes: there is nothing to create here (a board is Folio's own canvas).
  if (body.kind === 'canvas') throw badRequest('canvas pages are read from .canvas files; create a board instead');
  if (body.kind === 'artifact') throw badRequest('artifacts are created through POST /api/spaces/:space/artifacts (or MCP publish_artifact)');
  // Wave 2: an explicit file name for a DOC (ignored for every other kind); refused before anything is created.
  const fileStem = body.kind === 'doc' && body.fileStem !== undefined ? normalizeFileStem(body.fileStem) : undefined;
  normalizePageParentDir(body.parentPath);
  return fileStem;
}


/** `language` decides the language of the default names written INTO a new file (the first view of a data table, the first field of a form's table). */
export async function createPage(body: CreatePageBody, initial?: CreatePageInitial, language?: string): Promise<PageMeta> {
  const meta = await writeNewPage(body, initial, language);
  // An id can come again (chosen by a client, or derived from the path): a new page takes nothing of an earlier one.
  await forgetEarlierPage(meta.space, meta.id);
  return meta;
}

async function writeNewPage(body: CreatePageBody, initial?: CreatePageInitial, language?: string): Promise<PageMeta> {
  let title = singleLine(body.title).trim();
  if (!title) throw badRequest('title is required');
  // An OFFLINE-created doc names itself the way any doc does — by its H1 — and the
  // slug below follows that name, so a title the user retyped in the editor before
  // the page ever reached the server wins over the `title` the create form held.
  // Whitespace-only content counts as "nothing supplied": the starter (`# <title>`)
  // keeps the page findable by name, where an empty file would be titled by its slug.
  const docBody = body.kind === 'doc' && initial?.docBody?.trim() ? initial.docBody : undefined;
  if (docBody !== undefined && !initial?.keepRequestedTitle) title = extractH1(docBody) ?? title;
  const boardSvg = body.kind === 'board' && initial?.boardSvg ? initial.boardSvg : undefined;
  const fileStem = assertCreatableBody(body);
  requireStorableText(docBody);
  requireStorableValue([initial?.docIcon, initial?.docCover]);
  requireStorableValue(body.columns);
  if (!(await spaceExists(body.space))) throw notFound('space');

  return withSpaceLock(body.space, async () => {
    await initial?.confirmFolder?.();
    const parentPath = normalizePageParentDir(body.parentPath);
    await requireIndexable(body.space, parentPath);
    await mkdirParents(path.join(spaceDir(body.space), parentPath));

    // OFFLINE CREATION: the client minted the id (its URL and every link to the page
    // already use it). The route answers a replay of an id that is already taken
    // before it gets here; this re-check, under the space lock, only closes the race
    // of two concurrent creates with the same id — the loser gets a 409 (its retry
    // then finds the page and is answered as a replay) instead of a second file
    // stamped with the same id.
    let id = body.id ?? ulid();
    if (body.id && ((await idHolder(body.id)) || (await leftByEarlierPage(body.id, body.space, true)))) throw conflict('a page with this id already exists');
    // FOLIO_STABLE_IDS: a page the client did not name itself gets the id of its path (see "Stable page ids").
    const idAtPath = async (rel: string): Promise<void> => {
      if (!body.id) id = await newPageIdAt(body.space, rel);
    };
    let relPath: string;
    // Every page file this call writes, for the scoped scan below (a form brings its table).
    const writtenFiles: string[] = [];
    if (body.kind === 'board') {
      relPath = await uniqueRelPath(body.space, parentPath, translitSlug(title), '.excalidraw.svg');
      await idAtPath(relPath);
      // QA-3: the header must carry the TITLE too, not just the id. A board has no
      // frontmatter and no H1, so `folio-title` is the only place its name can live;
      // without it scanSpace falls back to the file name and a board created as
      // "My release plan" typed in Cyrillic showed up in the tree as its transliterated file name. The mechanism
      // was already here and already used by setBoardTitle/writeBoardSvg — creation
      // just never called it. (The doc branch below does the equivalent by writing
      // `# ${title}` into the markdown.)
      const svg = withBoardHeader(
        boardSvg ?? '<svg xmlns="http://www.w3.org/2000/svg" width="1" height="1" viewBox="0 0 1 1"></svg>\n',
        id,
        undefined,
        title,
        undefined,
      );
      // Before the file: it is never there without its rule.
      if (initial?.madeFrom) await carryRestrictions(initial.madeFrom.pageId, id, initial.madeFrom.actorId, body.space, relPath);
      await writeFileAtomic(path.join(spaceDir(body.space), relPath), svg);
    } else if (body.kind === 'table') {
      // Round 26 (DATA TABLES), spec §8: created via the SAME endpoint as a doc/board
      // (kind: 'table'), optionally with a `columns` template. Starter file is
      // empty-but-VALID — a single default view (named in the user's language, per spec §5: "The first
      // view is created automatically when the table is created") and zero rows — serialized
      // through the shared codec so it's byte-for-byte what a normal write would
      // produce, never a hand-rolled frontmatter block.
      relPath = await uniqueRelPath(body.space, parentPath, translitSlug(title), '.table.md');
      await idAtPath(relPath);
      const doc: TableDoc = {
        meta: { id, version: 1, rowIds: 'column' },
        head: `# ${title}\n\n`,
        tail: '',
        columns: body.columns ?? [],
        views: [
          {
            id: 'all',
            name: serverText('table.defaultView', language),
            columns: { hidden: [], order: [], width: {} },
            sort: [],
            filter: { op: 'and', rules: [] },
            frozen: 0,
            rowHeight: 'short',
          } satisfies TableView,
        ],
        rows: [],
      };
      await writeFileAtomic(path.join(spaceDir(body.space), relPath), serializeTableFile(doc));
    } else if (body.kind === 'form') {
      // Round FORMS: "+ → Form" creates the form AND its paired data table
      // in one shot (spec: "1:1 pair") — two direct-file writes, same
      // starter shape the 'table' branch above uses (a single default view,
      // no rows), sensible default schema: one text column. `id` (this
      // function's own top-level ulid) becomes the FORM's id, since that's
      // the page this call returns — the table gets its own, separate id.
      //
      // Nesting (owner decision, post-merge fix): the table is the FORM's
      // own CHILD page — it lives in the `<formSlug>/` directory next to
      // `<formSlug>.form.md`, the same "leaf page + same-named sibling
      // directory = children" convention every other kind already gets for
      // free (childDirOf/relPathStem, getTree/getSubtree) — not a special
      // case, just placing the table's file where an ordinary child page
      // of the form would go. The form's own relPath is minted FIRST
      // (before the table) because the child directory name is derived
      // from IT.
      relPath = await uniqueRelPath(body.space, parentPath, translitSlug(title), '.form.md', { withChildren: false });
      await idAtPath(relPath);
      const formStem = relPathStem(relPath, 'form');
      const tableParentPath = parentPath ? `${parentPath}/${formStem}` : formStem;
      await requireNoLinkIntoAgent(body.space, parentPath, tableParentPath);
      await mkdirInRepo(path.join(spaceDir(body.space), tableParentPath));

      const tableRelPath = await uniqueRelPath(body.space, tableParentPath, translitSlug(title), '.table.md');
      const tableId = await newPageIdAt(body.space, tableRelPath);
      const starterColumns: TableColumn[] = body.columns ?? [{ id: 'field_1', name: serverText('table.firstField', language), type: 'text' }];
      const tableDoc: TableDoc = {
        meta: { id: tableId, version: 1, rowIds: 'column' },
        head: `# ${title}\n\n`,
        tail: '',
        columns: starterColumns,
        views: [
          {
            id: 'all',
            name: serverText('table.defaultView', language),
            columns: { hidden: [], order: [], width: {} },
            sort: [],
            filter: { op: 'and', rules: [] },
            frozen: 0,
            rowHeight: 'short',
          } satisfies TableView,
        ],
        rows: [],
      };
      await writeFileAtomic(path.join(spaceDir(body.space), tableRelPath), serializeTableFile(tableDoc));
      writtenFiles.push(tableRelPath);

      const formDoc: FormDoc = {
        meta: { id, version: 1 },
        table: tableRelPath,
        tableId,
        title,
        public: false,
        fields: deriveFieldsFromColumns(starterColumns),
        body: '',
      };
      await writeFileAtomic(path.join(spaceDir(body.space), relPath), serializeFormFile(formDoc));
    } else if (body.kind === 'base') {
      // Obsidian Bases: the file is Obsidian's YAML and carries no id — the id rides a claim, the path's own
      // deterministic id unless the client minted one (as a light-footprint doc's does). The starter is one
      // table view of the pages in the folder the base is created in (the whole space at the root).
      relPath = await uniqueRelPath(body.space, parentPath, baseFileStem(title), '.base');
      const abs = path.join(spaceDir(body.space), relPath);
      if (!body.id) id = await freePathId('base', body.space, relPath, true);
      claimPageId(abs, id);
      const starter =
        (parentPath ? `filters:\n  and:\n    - file.inFolder(${JSON.stringify(parentPath)})\n` : '') +
        'views:\n  - type: table\n    name: Table\n    order:\n      - file.name\n      - file.folder\n      - file.tags\n      - file.mtime\n    sort:\n      - property: file.mtime\n        direction: DESC\n';
      await writeFileAtomic(abs, initial?.baseSource ?? starter);
    } else {
      const docExt = await defaultDocExt(body.space, parentPath);
      if (initial?.exactName && fileStem) {
        for (const e of ['.md', '.mdx']) {
          if (await pathExists(path.join(spaceDir(body.space), parentPath ? `${parentPath}/${fileStem}${e}` : `${fileStem}${e}`))) throw conflict('a page with this file name already exists');
        }
      }
      relPath = await uniqueRelPath(body.space, parentPath, fileStem ?? translitSlug(title), docExt);
      const abs = path.join(spaceDir(body.space), relPath);
      await idAtPath(relPath);
      const fields = { icon: initial?.docIcon, cover: initial?.docCover };
      if (isLightFootprintSpace(body.space)) {
        // No Folio front matter at all: the id rides a claim into the scan below — the
        // path's own deterministic id unless the client minted one (offline create).
        if (!body.id) id = await freePathId('doc', body.space, relPath, true);
        claimPageId(abs, id);
        // A new `.mdx` page in a docs folder of a site generator gets what that generator asks of every page: a
        // `title` in the front matter (Nimbus and Starlight refuse to build a page without one, and say "do not
        // repeat the title in the body"). A `.md` page keeps its `# Title`.
        if (isMdxPath(relPath) && (docBody === undefined || initial?.keepRequestedTitle)) {
          await persistDocFrontmatter(abs, fields, docBody ?? '', { raw: `---\ntitle: ${JSON.stringify(title)}\n---\n` });
        } else await persistDocFrontmatter(abs, fields, docBody ?? `# ${title}\n`);
      } else {
        await persistDocFrontmatter(abs, { id, ...fields }, docBody ?? `# ${title}\n`);
      }
    }
    await scanPathsOrAll(body.space, { files: [relPath, ...writtenFiles] }, id);
    const entry = await getEntry(id);
    if (!entry) throw new Error('internal: page created but not indexed');
    return toPageMeta(entry);
  }).catch((err) => {
    markSpaceNeedsScan(body.space);
    throw err;
  });
}

/**
 * Uploads a pdf/office file as a new page: the bytes are written exactly as
 * received and the following scan indexes them (id resolved per "Binary page
 * files" above — for a brand-new path that is the deterministic path id).
 * Looked up by exact path afterwards rather than assumed. `ext` is the
 * lowercase extension including the dot (`.pdf`, `.docx`, `.xlsx`, `.pptx`) —
 * the route has already validated it against the filename and magic bytes.
 */
export async function uploadFilePage(space: string, parentPathRaw: string, originalFilename: string, ext: string, bytes: Buffer): Promise<PageMeta> {
  if (!(await spaceExists(space))) throw notFound('space');

  return withSpaceLock(space, async () => {
    const parentPath = normalizePageParentDir(parentPathRaw);
    await requireIndexable(space, parentPath);
    await mkdirInRepo(path.join(spaceDir(space), parentPath));

    const baseName = originalFilename.slice(0, originalFilename.length - ext.length);
    const stem = translitSlug(baseName) || 'document';
    const relPath = await uniqueRelPath(space, parentPath, stem, ext);
    const destAbs = path.join(spaceDir(space), relPath);

    claimPageId(destAbs, await freePathId(ext === '.pdf' ? 'pdf' : 'office', space, relPath, true));
    await writeFileAtomic(destAbs, bytes);

    await scanPaths(space, { files: [relPath] });
    let entryId = await getEntryIdByExactPath(space, relPath);
    if (!entryId) {
      await scanSpace(space);
      entryId = await getEntryIdByExactPath(space, relPath);
    }
    if (!entryId) throw new Error('internal: file uploaded but not indexed');
    return toPageMeta(await requireEntry(entryId));
  });
}

/** The text of a base page's `.base` file (Obsidian Bases, 16.10.2026). */
export async function readBaseRaw(id: string): Promise<{ entry: PageIndexEntry; text: string }> {
  const entry = await requireEntry(id);
  if (entry.kind !== 'base') throw badRequest('page is not a base');
  const text = await spaceFs.readRepoTextFile(entry.absPath).catch((err: NodeJS.ErrnoException) => {
    if (err.code === 'ENOENT') throw notFound('page');
    throw err;
  });
  return { entry, text };
}

/**
 * Rewrites a base page's file: `transform` gets the current text (under the
 * space lock) and returns the new one, or null for "nothing to write". The
 * index row's size / mtime / updated_at follow at once (like writeFilePageBytes)
 * so the next scan sees nothing new. The commit is the debounced auto-commit
 * the route nudges, attributed to the caller (gitSync.recordEditor).
 */
export async function writeBaseRaw(id: string, transform: (current: string, entry: PageIndexEntry) => string | null | Promise<string | null>): Promise<{ entry: PageIndexEntry; text: string; written: boolean }> {
  const first = await requireEntry(id);
  if (first.kind !== 'base') throw badRequest('page is not a base');
  return withSpaceLock(first.space, async () => {
    const entry = await requireEntry(id);
    const current = await spaceFs.readRepoTextFile(entry.absPath);
    const next = await transform(current, entry);
    if (next === null || next === current) return { entry, text: current, written: false };
    await writeFileAtomic(entry.absPath, next);
    try {
      const stat = await spaceFs.stat(entry.absPath);
      await spaceQuery(entry.space, 'UPDATE pages_index SET file_mtime = $2, file_size = $3, updated_at = $4 WHERE id = $1', [id, stat.mtime, stat.size, stat.mtime.toISOString()]);
      return { entry: await requireEntry(id), text: next, written: true };
    } catch (err) {
      markSpaceNeedsScan(entry.space);
      throw err;
    }
  });
}

/**
 * Replaces the bytes of an existing pdf/office page in place. The page keeps its
 * id, path, order, icon and everything keyed by the id (access rules, shares,
 * stars): only the file's content and the index row's size / mtime /
 * updated_at change. The row is updated directly instead of through a rescan,
 * because a rescan skips a file whose (mtime, size) look unchanged — two
 * same-sized versions written within one clock tick would otherwise go
 * unnoticed. File pages carry no extracted text (search is by title only,
 * see "Binary page files"), so there is no text to reindex.
 */
export async function writeFilePageBytes(id: string, bytes: Buffer): Promise<PageMeta> {
  const first = await requireEntry(id);
  if (first.kind !== 'pdf' && first.kind !== 'office') throw badRequest('page is not a pdf/office file');
  return withSpaceLock(first.space, async () => {
    // The lock may have waited out a merge that moved the file.
    const entry = await requireEntry(id);
    if (entry.kind !== 'pdf' && entry.kind !== 'office') throw badRequest('page is not a pdf/office file');
    await writeFileAtomic(entry.absPath, bytes);
    try {
      const stat = await spaceFs.stat(entry.absPath);
      const updatedAt = stat.mtime.toISOString();
      await spaceQuery(entry.space, 'UPDATE pages_index SET file_mtime = $2, file_size = $3, updated_at = $4 WHERE id = $1', [id, stat.mtime, stat.size, updatedAt]);
      return toPageMeta(await requireEntry(id));
    } catch (err) {
      markSpaceNeedsScan(entry.space);
      throw err;
    }
  });
}

/**
 * Gives a pdf/office page a different extension (deck.pptx -> deck.pdf), keeping
 * its id: the file is renamed in place and the id rides a claim into the next
 * scan (the kind can change too, pdf <-> office, which the scan's "same kind"
 * orphan matching would not follow). Like a slug rename, the path changes, so
 * the result lists the move for the caller to rewrite incoming links with.
 * A change of letter case only (.PDF -> .pdf) is not a change.
 */
export async function changeFilePageExtension(id: string, newExt: string): Promise<SlugRenameResult> {
  const first = await requireEntry(id);
  if (first.kind !== 'pdf' && first.kind !== 'office') throw badRequest('page is not a pdf/office file');
  return withSpaceLock(first.space, async () => {
    const entry = await requireEntry(id);
    if (entry.kind !== 'pdf' && entry.kind !== 'office') throw badRequest('page is not a pdf/office file');
    const stem = relPathStem(entry.relPath, entry.kind);
    const currentExt = path.posix.extname(entry.relPath);
    if (currentExt.toLowerCase() === newExt.toLowerCase()) return { meta: toPageMeta(entry), moved: [] };
    const left = await mergeIsLeft(entry.space);

    const destAbs = path.join(path.dirname(entry.absPath), `${stem}${newExt}`);
    const newRelPath = entry.dirPath ? `${entry.dirPath}/${stem}${newExt}` : `${stem}${newExt}`;
    if (await pathExists(destAbs)) throw conflict(`a page already exists at ${newRelPath}`);

    if (await finishRestoresBefore(entry.space, [entry.absPath, destAbs])) await requireEntry(id);
    // Captured before the rename and the rescan, same reason as renamePageSlug.
    const backlinks = await links.getBacklinks(id);
    if (left) await prepareMoveOverLeftMerge(entry.space, [[entry.absPath, destAbs]]);
    claimBinaryId(destAbs, id);
    await spaceFs.renameRepoPath(entry.absPath, destAbs);
    await followSidecars(entry.space, [[entry.relPath, newRelPath, false]]);
    await scanMoved(entry.space, left, [[entry.absPath, destAbs]]);
    return { meta: toPageMeta(await requireEntry(id)), moved: [{ id, oldRelPath: entry.relPath, newRelPath, backlinks }] };
  });
}

/** Errors of insertSpaceRow that do not say whether the row was written (no SQLSTATE: a lost connection; it may still commit). */
const undecidedInserts = new WeakSet<object>();

async function insertSpaceRow(
  slug: string,
  name: string,
  opts: { repoUrl?: string | null; branch?: string; rootPath?: string; status: string; createdBy: string | null; lightFootprint?: boolean },
): Promise<void> {
  let inserted: { slug: string }[];
  try {
    // The slug was picked before a clone that can take minutes: refuse it if the trash took it meanwhile.
    inserted = await query<{ slug: string }>(
      `INSERT INTO spaces (slug, name, repo_url, branch, root_path, status, created_by, light_footprint)
       SELECT $1::text, $2::text, $3::text, $4::text, $5::text, $6::text, $7::uuid, $8::boolean
       WHERE NOT EXISTS (SELECT 1 FROM trash_items WHERE space_slug = $1) RETURNING slug`,
      [slug, name, opts.repoUrl ?? null, opts.branch ?? 'main', opts.rootPath ?? '', opts.status, opts.createdBy, opts.lightFootprint === true],
    );
  } catch (err) {
    if (isUniqueViolation(err)) throw conflict('a space with this slug already exists (try again)');
    if (!isServerReported(err) && typeof err === 'object' && err !== null) undecidedInserts.add(err);
    throw err;
  }
  if (inserted.length === 0) throw conflict('a space with this slug already exists (try again)');
  rememberSpaceCaches(slug, opts.rootPath ?? '', opts.lightFootprint === true);
  // The personal "Undo" history (page_change_history) is keyed by slug and has no
  // foreign key, on purpose. Deleting a space leaves its rows alone — the space sits
  // in the trash and a restore puts it back under the same slug, where they are valid
  // again — so the one moment they can be wrong is HERE: a brand-new space taking a
  // slug that an older, deleted space used. Its first list of changes must be empty.
  // (Also cleans rows that deletions made before this fix left behind.)
  await spaceQuery(slug, 'DELETE FROM page_change_history WHERE space_slug = $1', [slug]).catch((error) => {
    // eslint-disable-next-line no-console
    console.error(`[changes] could not clear stale history for new space "${slug}":`, error);
  });
  // The same for assistant analytics: runs and unanswered reports remember the
  // space by slug, and space admins see only their spaces' slugs. A new space
  // taking an old slug must not inherit the old space's conversations — they stay
  // visible to instance admins, without a space.
  await query('UPDATE ai_runs SET space = NULL, confined_space = NULL WHERE space = $1 OR confined_space = $1', [slug]).catch((error) => {
    // eslint-disable-next-line no-console
    console.error(`[assistant] could not detach old runs from new space "${slug}":`, error);
  });
  await query('UPDATE ai_unanswered_questions SET space = NULL WHERE space = $1', [slug]).catch((error) => {
    // eslint-disable-next-line no-console
    console.error(`[assistant] could not detach old reports from new space "${slug}":`, error);
  });
}

/** A slug stays reserved while the trash holds rows for it: a new space taking it would inherit those rows' visibility. One statement, so a concurrent restore cannot make it look free between two reads. */
export async function isSpaceSlugTaken(slug: string): Promise<boolean> {
  const row = await queryOne<{ taken: boolean }>(
    `SELECT EXISTS(SELECT 1 FROM spaces WHERE slug = $1) OR EXISTS(SELECT 1 FROM trash_items WHERE space_slug = $1)
         OR EXISTS(SELECT 1 FROM trash_items WHERE restoring IS NOT NULL AND restoring->>'space' = $1) AS taken`,
    [slug],
  );
  return row?.taken ?? false;
}

/** A sign-in provider puts new accounts into this space by slug: only an instance administrator, who sets that list, may create a space under it. */
async function isDefaultSpaceSlug(slug: string, createdBy: string | null): Promise<boolean> {
  const row = await queryOne(
    'SELECT 1 FROM auth_providers WHERE jit_default_spaces ? $1::text AND NOT EXISTS (SELECT 1 FROM users WHERE id = $2 AND is_admin) LIMIT 1',
    [slug, createdBy],
  );
  return row !== undefined;
}

/** Picks a free slug and reserves it by creating its empty repository directory, which the caller then owns (discardSpaceReservation on failure). */
async function uniqueSpaceSlug(name: string, createdBy: string | null): Promise<string> {
  const base = translitSlug(name);
  await spaceFs.mkdir(REPOS_DIR, { recursive: true });
  for (let slug = base, n = 2; ; slug = `${base}-${n++}`) {
    if ((await isSpaceSlugTaken(slug)) || (await isDefaultSpaceSlug(slug, createdBy))) continue;
    try {
      // Non-recursive on purpose: EEXIST means a leftover directory (whose files the new space would adopt) or a concurrent creation of the same name.
      await spaceFs.mkdir(repoDir(slug));
      return slug;
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code !== 'EEXIST') throw err;
    }
  }
}

/**
 * Undoes a failed creation: the reserved directory is the caller's own, and a token under a slug nobody holds is an orphan.
 * A row that is or may be written keeps both: an undecided insert error (`cause`), a live row on re-read, a re-read that fails.
 */
async function discardSpaceReservation(slug: string, cause?: unknown): Promise<void> {
  if (typeof cause === 'object' && cause !== null && undecidedInserts.has(cause)) {
    // A re-read could run before a late COMMIT: nothing tells this row will not exist.
    // eslint-disable-next-line no-console
    console.error(`[spaces] the row of failed creation "${slug}" may still be written: keeping its directory and git token`);
    return;
  }
  try {
    if (await spaceExists(slug)) {
      // eslint-disable-next-line no-console
      console.error(`[spaces] failed creation "${slug}" has a live row: keeping its directory and git token`);
      return;
    }
  } catch (err) {
    // eslint-disable-next-line no-console
    console.error(`[spaces] could not check failed creation "${slug}": keeping its directory and git token:`, err);
    return;
  }
  // Token first, while the directory still reserves the slug: once it is gone, another creation can take the slug and store its own token.
  await removeSpaceToken(slug).catch((err) => {
    // eslint-disable-next-line no-console
    console.error(`[spaces] could not remove the git token of failed creation "${slug}":`, err);
  });
  await spaceFs.rm(repoDir(slug), { recursive: true, force: true }).catch((err) => {
    rethrowRefusal(err);
    // eslint-disable-next-line no-console
    console.error(`[spaces] could not remove the directory of failed creation "${slug}":`, err);
  });
}

// ---------------------------------------------------------------------------
// .folio metadata file (round 22): `<slug>.folio` at the REPO ROOT (`dir`,
// NOT the rootPath-adjusted content root — one shared repo can host multiple
// spaces at different rootPaths, each disambiguated by its own slug-named
// file living at that shared repo root rather than needing a spot inside
// each one's own content subtree). v1 shape: {"v":1,"name":"..."} —
// deliberately minimal, extensible later (export letterheads etc. per
// DEV-PLAN). Carries the space's human name across a repo move/re-clone.
// A newly connected space always writes its own exact slug-named file; it
// never adopts another `*.folio` from a shared repository.
//
// Light footprint (isLightFootprintSpace): a space with a rootPath — the
// `docs/` of somebody's product repo — keeps the file INSIDE its content root
// as a dotfile, `<rootPath>/.<slug>.folio`, instead of adding a foreign file
// to the product's root (dotfiles are skipped by Docusaurus/MkDocs/Jekyll, by
// scanSpace and by fileAccess.ts). A legacy `<slug>.folio` that already sits
// at the repo root keeps being read and written where it is (no migration).
// A vault space (rootPath '' plus the light_footprint flag) gets the same
// dotfile, `.<slug>.folio` at the repository root, so Obsidian's file list and
// the vault owner's `git status` stay clean.
// folioMetaPath is the one place that decides; every reader goes through it.
// ---------------------------------------------------------------------------

const FOLIO_META_EXT = '.folio';

/** Where `slug`'s `.folio` lives in the repository at `repoDirAbs` with content root `rootPath` — see the section comment above. */
export async function resolveFolioMetaPath(repoDirAbs: string, slug: string, rootPath: string, lightFootprint = false): Promise<string> {
  const legacy = path.join(repoDirAbs, `${slug}${FOLIO_META_EXT}`);
  if ((!rootPath && !lightFootprint) || (await pathExists(legacy))) return legacy;
  return path.join(repoDirAbs, rootPath, `.${slug}${FOLIO_META_EXT}`);
}

/** The absolute path of this space's `.folio` metadata file (it may not exist yet). */
export function folioMetaPath(space: string): Promise<string> {
  return resolveFolioMetaPath(repoDir(space), space, rootPathCache.get(space) ?? '', lightFootprintCache.has(space));
}

/**
 * Sets `v` and `name` in the space's canonical `.folio` at `file`
 * (folioMetaPath), keeping every other key — the `export` section written by
 * export/spaceSettings.ts above all: a rename used to rewrite the file as
 * `{v, name}` and silently drop the space's PDF/DOCX header and footer.
 * A file that exists but is not a JSON object is left alone (same rule as
 * writeSpaceExportSettings: never be the thing that destroys it).
 * No-ops silently on a blank name. Fire-and-forget-safe by design: this only
 * touches the filesystem — getting it committed is the caller's job, either
 * by riding an already-planned explicit commit (createSpace/
 * createSpaceFromRepo) or by relying on the standard debounced auto-commit
 * (noteSpaceNameChange below), exactly like any other content edit.
 */
async function writeFolioMeta(file: string, name: string): Promise<void> {
  const trimmedName = name.trim();
  if (!trimmedName) return;
  let existing: Record<string, unknown> = {};
  const raw = await spaceFs.readRepoTextFileOptional(file);
  if (raw !== undefined) {
    let value: unknown;
    try {
      value = JSON.parse(raw);
    } catch {
      value = undefined;
    }
    if (value === null || typeof value !== 'object' || Array.isArray(value)) {
      // eslint-disable-next-line no-console
      console.warn(`[folio-meta] ${file} is not a JSON object; left unchanged`);
      return;
    }
    existing = value as Record<string, unknown>;
  }
  const body = `${JSON.stringify({ ...existing, v: 1, name: trimmedName }, null, 2)}\n`;
  if (body === raw) return;
  await mkdirInRepo(path.dirname(file));
  await writeFileAtomic(file, body);
}

/**
 * Called whenever the space's display name changes. Keeps the DB and the
 * canonical `<slug>.folio` metadata file in sync. Git write-back is the
 * caller's responsibility, just like for any other content edit.
 */
export async function noteSpaceNameChange(space: string, name: string): Promise<void> {
  const trimmed = name.trim();
  if (!trimmed) return;
  await query('UPDATE spaces SET name = $2 WHERE slug = $1', [space, trimmed]).catch((err) => {
    // eslint-disable-next-line no-console
    console.error(`[folio-meta] failed to update spaces.name for ${space}:`, err);
  });
  await writeFolioMeta(await folioMetaPath(space), trimmed).catch((err) => {
    // eslint-disable-next-line no-console
    console.error(`[folio-meta] failed to update ${space}.folio:`, err);
  });
}

/** Renames a space without changing its stable slug or its root page H1. */
export async function renameSpace(space: string, name: string): Promise<SpaceInfo> {
  const trimmed = name.trim();
  if (!trimmed) throw badRequest('space name is required');
  requireStorableText(trimmed, 'name');
  if (!(await spaceExists(space))) throw notFound('space');
  await noteSpaceNameChange(space, trimmed);
  const info = await getSpaceInfo(space);
  if (!info) throw notFound('space');
  return info;
}

/** Empty space (round 1/2 behavior, now git-initialized instead of a plain directory). */
export async function createSpace(name: string, createdBy: string | null, opts: { starterTemplates?: boolean; language?: StarterLanguage } = {}): Promise<SpaceInfo> {
  const trimmed = singleLine(name).trim();
  if (!trimmed) throw badRequest('space name is required');
  requireStorableText(trimmed, 'name');
  const slug = await uniqueSpaceSlug(trimmed, createdBy);
  const dir = repoDir(slug);
  // Until the row exists, any failure (a 409 included) gives back the reserved directory and the token.
  try {
    // No live space or trash row holds this slug and its directory is ours: a token stored under it is an orphan. Fail closed.
    await removeSpaceToken(slug);

    await persistDocFrontmatter(path.join(dir, 'index.md'), { id: await newPageIdAt(slug, 'index.md') }, `# ${trimmed}\n`);
    if (opts.starterTemplates) {
      // Written before the initial commit, so they ride `init: create space`.
      const templatesDir = path.join(dir, TEMPLATES_DIR_NAME);
      await spaceFs.mkdir(templatesDir, { recursive: true });
      for (const t of starterTemplates(opts.language)) {
        // The description rides as a key of its own (template-description), merged in next to Folio's.
        const described = `---\n${TEMPLATE_DESCRIPTION_KEY}: ${JSON.stringify(t.description)}\n---\n`;
        await persistDocFrontmatter(path.join(templatesDir, `${t.stem}.md`), { id: await newPageIdAt(slug, `${TEMPLATES_DIR_NAME}/${t.stem}.md`), icon: t.icon }, t.markdown, { raw: described });
      }
    }
    await writeFolioMeta(path.join(dir, `${slug}${FOLIO_META_EXT}`), trimmed); // rides the SAME initial commit as index.md, right below
    await git.initWithCommit(dir, 'init: create space');

    await insertSpaceRow(slug, trimmed, { status: 'local', createdBy });
  } catch (err) {
    await discardSpaceReservation(slug, err);
    throw err;
  }
  await scanSpace(slug);
  const info = await getSpaceInfo(slug);
  if (!info) throw new Error('internal: space created but not indexed');
  return info;
}

/** Space cloned from an existing git repo (round 3 "CREATE FROM REPO"). Clone happens OUTSIDE the space lock (the slug — and its lock key — doesn't exist yet); a failed clone leaves no space row and no directory. */
export async function createSpaceFromRepo(opts: {
  name: string;
  repoUrl: string;
  branch: string;
  rootPath: string;
  createdBy: string | null;
  /** Https token, if any. Stored under the final slug BEFORE cloning (git calls look it up by slug), removed again if the clone/validation fails. */
  token?: string;
  /** Light footprint (no ids in files) for a rootPath '' space. Undefined = on unless the repository was empty or already is a Folio space (a `<slug>.folio` at its root); a vault is always light by default. A non-empty rootPath is light whatever this says. */
  lightFootprint?: boolean;
  onProgress?: (progress: { phase?: 'cloning' | 'scanning' | 'finalizing'; percent?: number; processedFiles?: number; totalFiles?: number }) => void;
}): Promise<SpaceInfo & { vaultDetected?: boolean }> {
  const trimmed = singleLine(opts.name).trim();
  if (!trimmed) throw badRequest('space name is required');
  requireStorableText(trimmed, 'name');
  const rootPath = normalizeDirParam(opts.rootPath ?? '');
  if (opts.token) assertGitTokenCanBeStored();
  const slug = await uniqueSpaceSlug(trimmed, opts.createdBy);
  const dir = repoDir(slug);

  let askpassScript: string | undefined;
  let vaultDetected: boolean;
  // The value submitted in the create dialog is authoritative. A shared
  // repository can contain several `*.folio` files for several root paths;
  // picking the first one made a newly-created space inherit an unrelated
  // previous space's name (for example `healthcheck` appeared as "BO Space").
  const effectiveName = trimmed;
  // Until the row exists, any failure (a 409 included) gives back the reserved directory and the token: left behind, the next boot would adopt the clone and its token.
  try {
    if (opts.token) {
      await setSpaceToken(slug, opts.token);
      askpassScript = await ensureAskpassScript();
    } else {
      // No live space or trash row holds this slug and its directory is ours: a token stored under it is an orphan. Fail closed.
      await removeSpaceToken(slug);
    }

    let emptyRemote = false;
    try {
      // A brand-new instance repo (e.g. this instance's default content repo before
      // its first space) clones fine but has no branches at all — a --branch-scoped
      // clone fails outright against that. Detect it first via ls-remote (cheap,
      // version-independent) and bootstrap main + a root README instead of failing.
      emptyRemote = await git.isEmptyRemote(opts.repoUrl, askpassScript, slug);
      if (emptyRemote) {
        opts.onProgress?.({ phase: 'cloning', percent: 10 });
        await git.cloneEmptyAndBootstrap(opts.repoUrl, dir, opts.branch, '# Folio content repo\n', askpassScript, slug);
      } else {
        opts.onProgress?.({ phase: 'cloning', percent: 8 });
        await git.clone(opts.repoUrl, dir, opts.branch, askpassScript, slug, (percent) => {
          opts.onProgress?.({ phase: 'cloning', percent: 8 + Math.round(percent * 0.47) });
        });
      }
    } catch (err) {
      throw badRequest(`could not clone repository: ${err instanceof Error ? err.message : String(err)}`);
    }

    const contentRoot = rootPath ? path.join(dir, rootPath) : dir;
    await assertInsideOwnRepo(contentRoot);
    const rootPathExists = (await pathExists(contentRoot)) && (await spaceFs.stat(contentRoot)).isDirectory();
    if (!rootPathExists) {
      // The folder doesn't exist yet in this repo (e.g. a fresh top-level folder
      // for a new space in the shared default content repo) — create it with a
      // starter index.md, commit, and push, rather than failing the whole create.
      try {
        await mkdirInRepo(contentRoot);
        // Only reachable with a non-empty rootPath (the repo root always exists),
        // i.e. a light-footprint space: no id in the file, the scan gives it one.
        await persistDocFrontmatter(path.join(contentRoot, 'index.md'), {}, `# ${trimmed}\n`);
        await git.commitAndPushIfRemote(dir, opts.branch, `docs(${slug}): init space`, askpassScript, slug);
      } catch (err) {
        throw badRequest(`could not initialize rootPath "${rootPath}" in the repository: ${err instanceof Error ? err.message : String(err)}`);
      }
    }

    // An Obsidian vault is recognised by its `.obsidian/` folder — at the content root, or at the repository root when the space is a folder inside it.
    vaultDetected = (await isObsidianVault(contentRoot)) || (rootPath !== '' && (await isObsidianVault(dir)));
    // Light by default whenever the repository brings files Folio did not create: a vault, but just as well a
    // vault whose `.obsidian/` is gitignored, a plain notes repo or a GitHub Wiki — the scan below must not add
    // an `id` to any of them (the ids live in pages_index, see "Index-only page ids"). Native footprint stays
    // for a repository that was empty (Folio bootstraps it and creates every page) and for one that already is
    // a Folio space (a `<slug>.folio` at its root: its files carry Folio's ids already).
    const lightFootprint = opts.lightFootprint ?? (vaultDetected || (!emptyRemote && !(await holdsNativeFolioMeta(contentRoot))));

    opts.onProgress?.({ phase: 'finalizing', percent: 56 });
    await insertSpaceRow(slug, effectiveName, { repoUrl: opts.repoUrl, branch: opts.branch, rootPath, status: 'clean', createdBy: opts.createdBy, lightFootprint });
  } catch (err) {
    await discardSpaceReservation(slug, err);
    throw err;
  }
  try {
    const info = await finishSpaceFromRepo(slug, dir, effectiveName, opts, askpassScript);
    return vaultDetected ? { ...info, vaultDetected: true } : info;
  } catch (err) {
    // Anything that fails AFTER the row exists used to leave it behind: the
    // caller never reached setMembership, so the half-made space had no member
    // and was invisible to the person who tried to create it — and each retry
    // minted another one under `-2`, `-3` (exactly what prod showed, 15.09).
    // Undo the whole attempt instead: the row (pages_index/ydoc rows go with it
    // by ON DELETE CASCADE), the clone, the stored token.
    // No row deleted (the space went to the trash meanwhile, its token kept for a restore) or the delete failed: leave the directory and the token alone.
    let deleted: boolean | undefined;
    try {
      deleted = (await spaceQuery(slug, 'DELETE FROM spaces WHERE slug = $1 RETURNING slug', [slug])).length > 0;
    } catch (deleteErr) {
      // eslint-disable-next-line no-console
      console.error(`[spaces] could not remove the row of failed creation "${slug}": keeping its directory and git token:`, deleteErr);
    }
    if (deleted) {
      forgetSpaceCaches(slug);
      await discardSpaceReservation(slug);
    } else if (deleted === false) {
      // eslint-disable-next-line no-console
      console.error(`[spaces] failed creation "${slug}" left no row of its own to remove: keeping its directory and git token`);
    }
    throw err;
  }
}

async function finishSpaceFromRepo(
  slug: string,
  dir: string,
  effectiveName: string,
  opts: { branch: string; onProgress?: (progress: { phase?: 'cloning' | 'scanning' | 'finalizing'; percent?: number; processedFiles?: number; totalFiles?: number }) => void },
  askpassScript: string | undefined,
): Promise<SpaceInfo> {
  await writeFolioMeta(await folioMetaPath(slug), effectiveName);
  // Best-effort: the space is already created and usable without this file ever reaching
  // the remote (unlike the rootPath-bootstrap commit above, which is fatal if it fails —
  // without THAT commit the space would have no content at all). A failure here just means
  // the next manual/periodic sync commits it on a later pass instead.
  await git.commitAndPushIfRemote(dir, opts.branch, `docs(${slug}): space metadata`, askpassScript, slug).catch((err) => {
    // eslint-disable-next-line no-console
    console.error(`[folio-meta] failed to commit/push the .folio metadata of ${slug}:`, err);
  });

  opts.onProgress?.({ phase: 'scanning', percent: 60, processedFiles: 0, totalFiles: 0 });
  const scanned = await scanSpace(slug, ({ processedFiles, totalFiles }) => {
    const ratio = totalFiles > 0 ? processedFiles / totalFiles : 1;
    opts.onProgress?.({ phase: 'scanning', percent: 60 + Math.round(ratio * 36), processedFiles, totalFiles });
  });
  await withSpaceLock(slug, () => commitStampedIds(slug, scanned));
  opts.onProgress?.({ phase: 'finalizing', percent: 98 });
  const info = await getSpaceInfo(slug);
  if (!info) throw new Error('internal: space created but not indexed');
  return info;
}

/**
 * "Connect git" — connects an EXISTING local space (created via
 * createSpace above: `git init`'d, with its own content and its own commit
 * history, but no `origin`) to a real repository after the fact.
 *
 * The key decision this function encodes: a local space's working tree and
 * git history already exist and must never be silently discarded or merged
 * with a stranger's — so this only ever succeeds against a repository
 * `isEmptyRemote()` confirms has ZERO refs. Against an empty remote there is
 * no real "other history" to reconcile: `git remote add` + a plain push is
 * exactly as safe as `cloneEmptyAndBootstrap`'s own "push local into a
 * fresh repo" path, just with content that already existed instead of a
 * freshly-written README. Against a NON-empty remote this throws a 409
 * instead — silently merging two unrelated histories (or worse, force-
 * pushing over one) is not something to do without the user explicitly
 * choosing it, and DEV-PLAN's own guidance for this exact fork ("we create a
 * new space from this repository rather than try to glue them silently") already
 * has a first-class path: CreateSpaceDialog's existing "from a git repository"
 * tab, unchanged by this function. The local space's own content is never
 * touched on this path — the whole operation runs read-then-refuse before
 * a single write happens.
 *
 * Runs entirely under the space's own Redis lock (matching gitSync's
 * performSync precedent for a mutating git op with a network round trip) so
 * a concurrent manual/periodic sync can't interleave with the remote-add +
 * push. The "already connected" check is re-read from the DB INSIDE the
 * lock (not from the `SpaceInfo` the route handler might have looked at
 * moments earlier) specifically to close the TOCTOU window a racing double-
 * submit would otherwise open.
 */
export async function connectSpaceToRepo(
  space: string,
  opts: {
    repoUrl: string;
    branch: string;
    /** Https token, if any — handed to git for this call only, and stored under the space's slug once the space is connected: a refused connect never touches a token already stored. Without one, a token left under the slug is removed once the remote is known to be empty. */
    token?: string;
    /** Called once the space is connected, with how many restricted pages stayed out of the pushed commit. */
    onConnected?: (result: { restrictedPages: number }) => void;
  },
): Promise<SpaceInfo & { vaultDetected?: boolean }> {
  const repoUrl = opts.repoUrl.trim();
  if (!repoUrl) throw badRequest('repository URL is required');
  git.assertNoRepoUrlUserinfo(repoUrl);
  const branch = opts.branch.trim() || 'main';
  const token = opts.token || undefined;
  if (token) assertGitTokenCanBeStored();
  const askpassScript = token ? await ensureAskpassScript() : undefined;

  return withSpaceLock(space, async () => {
    const row = await queryOne<{ repo_url: string | null }>('SELECT repo_url FROM spaces WHERE slug = $1', [space]);
    if (!row) throw notFound('space');
    if (row.repo_url) throw conflict('space is already connected to a git repository');

    let empty: boolean;
    try {
      empty = await git.isEmptyRemote(repoUrl, askpassScript, undefined, token);
    } catch (err) {
      throw badRequest(`could not check the repository: ${err instanceof Error ? err.message : String(err)}`);
    }
    if (!empty) {
      // The core "two histories" fork (see doc comment above): refuse rather than
      // merge/overwrite, and point at the alternative that already exists.
      throw conflict(
        'repository is not empty: the space already has its own content and git history, so connecting it to a non-empty repository would mean two histories that cannot be merged automatically. Create a new space from that repository instead.',
      );
    }

    // Without a token of its own, a token left under this slug is an orphan the next sync would send to the new remote. Fail closed, before origin exists.
    if (!token) await removeSpaceToken(space);

    const dir = repoDir(space);
    let previousTip: string | null = null;
    let restrictedPages = 0;
    try {
      await git.addRemote(dir, repoUrl);
      // A local space's content isn't necessarily committed yet — createPage/writeDocBody
      // etc. write straight to disk and rely on gitSync's own debounced auto-commit (or a
      // manual sync) to fold that into a commit; connecting must not push a HEAD that's
      // missing whatever's currently sitting uncommitted on disk. Same Folio system
      // identity as every other space-lifecycle commit (initWithCommit/
      // cloneEmptyAndBootstrap/the .folio-metadata commit above) — this one isn't
      // attributable to a single edit either. Always pushes after, regardless of whether
      // there WAS anything new to commit: a space with nothing pending (just its original
      // init commit) still needs that commit to actually reach the — until now genuinely
      // empty — remote.
      //
      // GHSA-f4q8 B: what is pushed is ONE fresh root commit of the working tree WITHOUT the restricted pages (their
      // files, folders, sidecars and attachments only they use): the history behind it, which holds every past
      // version of those pages, never leaves the server (the old tip is kept in refs/folio/pre-connect, local only).
      await lateWrite.commitAllVerified(space, dir, async () => {
        const next = await git.commitFilteredRoot(dir, `docs(${space}): connect to remote`, { name: 'Folio', email: 'folio@instance' });
        // Capture the first non-null tip in case commitAllVerified rebuilds the root commit or throws before returning.
        if (previousTip === null && next.previousTip !== null) previousTip = next.previousTip;
        restrictedPages = next.restricted;
        return true;
      });
      const pushGate = await lateWrite.beforePush(space, dir, branch, () => git.commitAll(dir, `docs(${space}): repair before connect push`, { name: 'Folio', email: 'folio@instance' }));
      if (pushGate && !pushGate.ok) throw new Error('repository history contains an unverified stale write; push aborted');
      await git.push(dir, branch, askpassScript, undefined, token);
      await lateWrite.afterPush(space, pushGate);
    } catch (err) {
      await git.revertFilteredRoot(dir, previousTip).catch(() => {});
      await git.removeRemote(dir, 'origin').catch(() => {});
      throw badRequest(`could not connect the repository: ${err instanceof Error ? err.message : String(err)}`);
    }

    await query(`UPDATE spaces SET repo_url = $2, branch = $3, status = 'clean', last_error = NULL WHERE slug = $1`, [
      space,
      repoUrl,
      branch,
    ]);
    if (token) await setSpaceToken(space, token);

    opts.onConnected?.({ restrictedPages });
    await scanSpace(space);
    const updated = await getSpaceInfo(space);
    if (!updated) throw new Error('internal: space connected but not indexed');
    // Informational only: connecting changes nothing about the footprint (a vault registered from data/repos is already light).
    return (await isObsidianVault(spaceDir(space))) ? { ...updated, vaultDetected: true } : updated;
  });
}

/**
 * Replaces (or, with an empty token, removes) the https token of a space that is already connected to a
 * repository: the way back for a space restored as `<slug>-restored` and the way to rotate an expired token.
 * The new token must pass a dry-run push (git.checkPushToken) before it is stored; a refused one leaves the
 * stored token as it was. SSH remotes take no token (400). Under the space lock, so no sync runs with a half-changed credential.
 */
export async function setSpaceGitToken(space: string, tokenOrFor: string | ((repoUrl: string) => Promise<string>)): Promise<void> {
  if (tokenOrFor) assertGitTokenCanBeStored();
  await withSpaceLock(space, async () => {
    const row = await queryOne<{ repo_url: string | null }>('SELECT repo_url FROM spaces WHERE slug = $1', [space]);
    if (!row) throw notFound('space');
    if (!row.repo_url) throw badRequest('space is not connected to a git repository');
    if (!/^https?:\/\//i.test(row.repo_url)) throw badRequest('a token is used only with an http(s) repository');
    // A saved token belongs to one host: it is chosen by the address the push below really goes to, not by the row.
    const token = typeof tokenOrFor === 'string' ? tokenOrFor : await tokenOrFor(await git.originUrl(repoDir(space)));
    if (!token) {
      await removeSpaceToken(space);
      return;
    }
    try {
      await git.checkPushToken(repoDir(space), await ensureAskpassScript(), token);
    } catch (err) {
      // The HTTP message stays generic (git's stderr can carry the remote URL); the admin gets the detail in the server log.
      // userinfo is stripped from every URL in it, and the token is only ever in the env, never in argv or stderr.
      const detail = (err instanceof Error ? err.message : String(err)).replace(/(\b[a-z][a-z0-9+.-]*:\/\/)[^\s/@'"]*@/gi, '$1').split(token).join('***');
      console.warn(`[git] token check for space "${space}" failed: ${detail}`);
      throw badRequest('could not push to the repository with this token: refused or unreachable');
    }
    await setSpaceToken(space, token);
  });
}

/**
 * Patches title/body/updatedAt on the pages_index row for a content-only edit
 * (no directory rescan). Originally doc-only; round 26 (DATA TABLES) also
 * calls this from collab.ts's table persistence path (patching in the
 * denormalized plain-text after a live table edit — see collab.ts:~1604), so
 * the title fallback uses `entry.kind` (already on hand) rather than a
 * hardcoded 'doc' — for a doc entry this is exactly the same as before
 * (entry.kind IS 'doc'), and it now also does the right thing for a table
 * entry with no H1 in its (denormalized) text (titleFallback strips the
 * whole ".table.md" suffix, not just ".md" — see that function's own doc
 * comment for why getting this wrong is the easy way to misname a table).
 */
export async function patchEntryContent(entry: PageIndexEntry, newBody: string): Promise<PageMeta> {
  // A doc's front matter lives in the file only (never in the body or the CRDT): read once, for the title
  // fallback and for the page index.
  try {
    const frontmatter = entry.kind === 'doc' ? await readFrontmatterData(entry.absPath) : undefined;
    const title = extractH1(newBody) ?? validStringField(frontmatter?.title) ?? titleFallback(entry.relPath, entry.kind);
    const updatedAt = new Date().toISOString();
    const plainText = entry.kind === 'doc' ? docIndexText(newBody) : newBody;
    await withIndexableText(plainText, (text) =>
      spaceQuery(
        entry.space,
        `UPDATE pages_index SET
           title = $2, updated_at = $3, plain_text = $4,
           tsv = setweight(to_tsvector('simple', ${parserSafe("unaccent(folio_cjk_split($2))")}), 'A') || setweight(to_tsvector('simple', ${parserSafe("unaccent(folio_cjk_split(coalesce($5, '')))")}), 'B')
         WHERE id = $1`,
        [entry.id, title, updatedAt, plainText, text],
      ),
    );
    entry.body = newBody;
    entry.title = title;
    entry.updatedAt = updatedAt;
    // Index v2: headings, blocks, tags and links of a document, its own links resolved (tables/forms carry none).
    if (entry.kind === 'doc') {
      if (!(await pageIndex.reindexSavedPage({ id: entry.id, space: entry.space, relPath: entry.relPath }, newBody, frontmatter))) {
        markPageMetaStale(entry.space, entry.id);
      }
    }
    return toPageMeta(entry);
  } catch (err) {
    markPageMetaStale(entry.space, entry.id);
    throw err;
  }
}

/**
 * A doc file's front matter data — its `title:` is the title when the body has
 * no H1 (Hugo, Jest/Docusaurus and Jekyll keep the title there; indexDocFile
 * reads it the same way), and the whole block feeds the page index. Never
 * throws: an unreadable file or block just has none ({}).
 */
async function readFrontmatterData(abs: string): Promise<Record<string, unknown>> {
  try {
    return matter(await spaceFs.readRepoTextFile(abs)).data as Record<string, unknown>;
  } catch (err) {
    rethrowRefusal(err);
    return {};
  }
}

/** Direct (non-collab) write of a doc's body. Also used by collab.ts's debounced/flush write-back. `overrideIcon`/`overrideCover` come from a defensively-parsed frontmatter block in the submitted markdown (splitLeadingFrontmatter) — undefined means "keep whatever was already there". */
/**
 * Resolves a PUT's explicit icon/cover field against the current value:
 * undefined (field absent from the request body) -> preserve current;
 * null (field present, explicitly null) -> clear; string -> set. Exported
 * for collab.ts's applyMarkdownUpdate (live-doc PUT path), which needs the
 * identical three-way resolution before persisting via setDocIconCover.
 */
export function resolveIconCoverOverride(override: string | null | undefined, current: string | undefined): string | undefined {
  if (override === undefined) return current;
  return override ?? undefined; // null -> undefined (clear); string -> itself (set)
}

// Wait for any space pause BEFORE taking the per-page file lock so a waiting
// direct write never blocks an admitted writer or room flush needed by the drain,
// and re-read the index entry inside the lock so merged metadata and paths win.
// `replaces`: the caller brings the whole content and does not check what it replaces. After a wait that would be
// what the merge has just brought in, so such a write is refused at once.
async function withDirectPageWrite<T>(id: string, fn: (entry: PageIndexEntry) => Promise<T>, replaces = false): Promise<T> {
  const initial = await requireEntry(id);
  if (isSpacePaused(initial.space)) await waitForWritableSpace(initial.space, replaces ? 0 : undefined);
  return withDocFileLock(id, async () => {
    const entry = await requireEntry(id);
    return withSpaceWrite(entry.space, () => fn(entry), { waitMs: 0 }).catch((err) => {
      // A refusal (a stale revision, a bad request) comes before anything is written.
      if (!(err instanceof HttpError && err.status < 500)) markSpaceNeedsScan(entry.space);
      throw err;
    });
  });
}

const directBodyWrites = new Map<string, Promise<unknown>>();

/** A room opening after the last revision check must seed from the finished write. */
export function pendingBodyWrite(id: string): Promise<unknown> | undefined {
  return directBodyWrites.get(id);
}

export async function writeDocBody(
  id: string, markdown: string, overrideIcon?: string | null, overrideCover?: string | null,
): Promise<PageMeta> {
  return withDirectBodyWrite(id, async (entry) => (await writeLockedDocBody(entry, markdown, overrideIcon, overrideCover)).meta, true);
}

/**
 * writeDocBody whose new body is made from the one on disk NOW, under the same locks: `rewrite` gets it and returns the
 * new one, or null to write nothing at all, icon and cover included (it may throw: nothing is written then either).
 * Answers with the body of the file before and after.
 */
export async function rewriteDocBody(
  id: string, rewrite: (currentBody: string) => string | null, overrideIcon?: string | null, overrideCover?: string | null, keepInBody = false, replaces = false,
): Promise<{ meta: PageMeta; before: string; after: string }> {
  return withDirectBodyWrite(id, async (entry) => {
    const { meta, bodies } = await writeLockedDocBody(entry, rewrite, overrideIcon, overrideCover, undefined, keepInBody);
    return { meta, ...bodies! };
  }, replaces);
}

async function withDirectBodyWrite<T>(id: string, fn: (entry: PageIndexEntry) => Promise<T>, replaces = false): Promise<T> {
  return withDirectPageWrite(id, async (entry) => {
    const writing = fn(entry);
    directBodyWrites.set(id, writing);
    try {
      return await writing;
    } finally {
      directBodyWrites.delete(id);
    }
  }, replaces);
}

/** Tail of the queue of file writers per document id (withDocFileLock). */
const docFileLocks = new Map<string, Promise<void>>();

/**
 * Runs `fn` while no other read-modify-write of the same document's FILE runs
 * in this process. A collab write-back (writeDocBodyIfChanged), an icon/cover
 * or order change (setDocIconCover, setDocOrder), a title rename
 * (renameDocDirect) and a properties save (rewriteDocFrontmatter) each read the
 * file, merge, and write it back: interleaved, the later write put back the
 * block — or the body — the earlier one had just replaced. Collab rooms and the
 * REST API live in the same process, so an in-process queue per page is the
 * whole guarantee (withSpaceLock is best effort and not re-entrant: a git sync
 * holding it flushes rooms). Not re-entrant either — never call one of the
 * functions above from inside another.
 */
export async function withDocFileLock<T>(id: string, fn: () => Promise<T>): Promise<T> {
  const previous = docFileLocks.get(id) ?? Promise.resolve();
  let release!: () => void;
  const mine = new Promise<void>((resolve) => (release = resolve));
  const tail = previous.then(() => mine);
  docFileLocks.set(id, tail);
  try {
    await previous;
    return await fn();
  } finally {
    release();
    if (docFileLocks.get(id) === tail) docFileLocks.delete(id);
  }
}

/**
 * The front matter block of a document, outside the collaborative body
 * (PUT /api/pages/:id/properties, server/properties.ts). Under
 * withDocFileLock: `rewrite` gets the file as it is on disk NOW and returns
 * the new file text, or null to write nothing (it may throw, e.g. a 409 —
 * nothing is written then). It changes only the block; the body bytes are
 * its business to keep.
 *
 * After a write the index row follows the file — Folio's keys (order, status,
 * icon, cover) by the same validation a scan applies, so a foreign
 * `status: deprecated` leaves the row without a status exactly as indexDocFile
 * would; the title (`title:` counts when the body has no H1); search text; the
 * page index (tags from `tags:`/`labels:`, `pages_index.frontmatter`). That row
 * is what the next collab write-back merges into the block it finds on disk
 * (writeDocBodyIfChanged), so an open room's flush keeps every key written
 * here: foreign keys are never touched by that merge, and Folio's keys come
 * back exactly as this left them. Not committed here: the caller nudges the
 * debounced auto-commit, like a page save.
 */
export async function rewriteDocFrontmatter(
  id: string,
  rewrite: (raw: string, entry: PageIndexEntry) => string | null | Promise<string | null>,
): Promise<{ entry: PageIndexEntry; written: boolean }> {
  return withDirectPageWrite(id, async (entry) => {
    if (entry.kind !== 'doc') throw badRequest('page is not a document');
    const raw = await spaceFs.readRepoTextFile(entry.absPath);
    const next = await rewrite(raw, entry);
    if (next === null || next === raw) return { entry, written: false };
    await writeFileAtomic(entry.absPath, next);
    const parsed = matter(next, {});
    const data = parsed.data as Record<string, unknown>;
    const order = numericOrder(data.order);
    const status = validStatus(data.status);
    const icon = validStringField(data.icon);
    const cover = validStringField(data.cover);
    await spaceQuery(entry.space, 'UPDATE pages_index SET sort_order = $2, status = $3, icon = $4, cover = $5 WHERE id = $1', [id, order ?? null, status ?? null, icon ?? null, cover ?? null]);
    entry.explicitOrder = order;
    entry.order = order ?? ORDER_SENTINEL;
    entry.explicitStatus = status;
    entry.status = status ?? 'published';
    entry.icon = icon;
    entry.cover = cover;
    await patchEntryContent(entry, parsed.content);
    return { entry, written: true };
  });
}

/**
 * rewriteDocFrontmatter's twin for a data table / form (15.10.2026, the
 * properties panel): `rewrite` gets the file as it is on disk NOW (under the
 * same per-page file lock writeTableDoc / writeFormDoc take, so a table save
 * and a properties save never interleave) and returns the new text, or null
 * to leave it. Only the page's own keys may change — the caller
 * (properties.ts) edits them with writeFrontmatterKeys, every reserved byte
 * kept. The page's index row is stamped; its properties are re-indexed by the caller.
 */
export async function rewriteTableFormFrontmatter(
  id: string,
  rewrite: (raw: string, entry: PageIndexEntry) => string | null | Promise<string | null>,
): Promise<{ entry: PageIndexEntry; written: boolean }> {
  return withDirectPageWrite(id, async (entry) => {
    if (entry.kind !== 'table' && entry.kind !== 'form') throw badRequest('page is not a data table or a form');
    const raw = await spaceFs.readRepoTextFile(entry.absPath);
    const next = await rewrite(raw, entry);
    if (next === null || next === raw) return { entry, written: false };
    await writeFileAtomic(entry.absPath, next);
    const updatedAt = new Date().toISOString();
    await spaceQuery(entry.space, 'UPDATE pages_index SET updated_at = $2 WHERE id = $1', [id, updatedAt]);
    entry.updatedAt = updatedAt;
    return { entry, written: true };
  });
}

/**
 * writeDocBody, telling whether the file was written. A body that is already
 * what the file says (line endings and the final newline aside) with no Folio
 * key to change writes nothing at all — and leaves the index row as it is.
 * That is every collab room closing on a page nobody edited: y-websocket
 * flushes the room's writer when its last tab leaves (collab.ts writeState),
 * and merely opening a page used to rewrite its file and commit it.
 */
export async function writeDocBodyIfChanged(
  id: string,
  markdown: string,
  overrideIcon?: string | null,
  overrideCover?: string | null,
  /** The last save of a closing room, with the database out of reach: the entry the room was opened with stands in for the lookup. */
  entryHint?: PageIndexEntry,
): Promise<{ meta: PageMeta; written: boolean }> {
  // The entry is read INSIDE the lock: Folio's keys merged below are the row as the last writer of this file left it.
  return withDocFileLock(id, async () => {
    const entry = await requireEntryOr(id, entryHint);
    return writeLockedDocBody(entry, markdown, overrideIcon, overrideCover, entryHint);
  });
}

/** requireEntry; `entryHint` (the last save of a closing room) stands in when the database cannot answer. */
async function requireEntryOr(id: string, entryHint?: PageIndexEntry): Promise<PageIndexEntry> {
  return entryHint
    ? requireEntry(id).catch((err) => {
        if (err instanceof HttpError) throw err;
        return entryHint;
      })
    : requireEntry(id);
}

/** Folio's front matter keys of a page, as its row has them. */
const folioKeysOf = (entry: PageIndexEntry): FolioFrontmatter => ({ id: docFileId(entry.space, entry.id), order: entry.explicitOrder, status: entry.explicitStatus, icon: entry.icon, cover: entry.cover });

/**
 * Refuses a body that would not be read back from the file: where a file has no front matter (light-footprint spaces),
 * a `---` at the start of the body makes it one, and the text up to the next `---`, or all of it, is gone from the page.
 */
function requireBodyKept(raw: string | undefined, keys: FolioFrontmatter, body: string): void {
  if (!opensFrontMatter(body)) return;
  let kept: string | undefined;
  try {
    kept = matter(mergeFrontmatter(raw, keys, body), {}).content;
  } catch {
    // Read as front matter, and not even valid.
  }
  if (kept === undefined || !sameDocText(kept, body)) {
    throw badRequest('a text that starts with `---` would be read as the front matter of this page and disappear from its text; nothing was written. Write a separator as `***`, and set properties with set_page_properties');
  }
}

/** requireBodyKept for the page of an open room, whose text is changed without its file at hand. */
export async function bodyKeptCheck(entry: PageIndexEntry): Promise<(body: string) => void> {
  const raw = await spaceFs.readRepoTextFileOptional(entry.absPath);
  return (body) => requireBodyKept(raw, folioKeysOf(entry), body);
}

/**
 * `bodies` (the file's body before and after) comes with a `body` that is made from the current one. `keepInBody`
 * refuses a new text that the file would not give back as the body (requireBodyKept).
 */
async function writeLockedDocBody(
  entry: PageIndexEntry, body: string | ((currentBody: string) => string | null), overrideIcon?: string | null, overrideCover?: string | null,
  entryHint?: PageIndexEntry, keepInBody = false,
): Promise<{ meta: PageMeta; written: boolean; bodies?: { before: string; after: string } }> {
  const { id } = entry;
  if (entry.kind !== 'doc') throw badRequest('page is not a document');
  const icon = resolveIconCoverOverride(overrideIcon, entry.icon);
  const cover = resolveIconCoverOverride(overrideCover, entry.cover);
  // A missing file is a page moved or deleted since the row was read — never re-created here (see requireFileAtIndexedPath).
  // Database or lease errors from readRepoTextFile MUST propagate instead of returning undefined and dropping foreign frontmatter keys.
  const raw = await spaceFs.readRepoTextFile(entry.absPath).catch((err: NodeJS.ErrnoException) => {
    if (err.code === 'ENOENT') throw conflict('the page was moved or deleted meanwhile, reload and try again');
    throw err;
  });
  // A hint is a path from when the room was opened: the file there may be another page's by now (a rename, a move).
  if (entry === entryHint && raw !== undefined) {
    const expectedId = docFileId(entry.space, entry.id);
    let fileId: unknown;
    try {
      fileId = matter(raw, {}).data.id;
    } catch {
      fileId = undefined;
    }
    if (expectedId !== undefined && fileId !== expectedId) throw conflict('the file at the remembered path is not this page any more; not overwriting it');
  }
  const before = typeof body === 'string' ? undefined : matter(raw).content;
  const unchanged = () => ({ meta: toPageMeta(entry), written: false, bodies: before === undefined ? undefined : { before, after: before } });
  const markdown = typeof body === 'string' ? body : body(before!);
  if (markdown === null) return unchanged();
  const keys = { ...folioKeysOf(entry), icon, cover };
  if (keepInBody) requireBodyKept(raw, keys, markdown);
  const next = mergeFrontmatter(raw, keys, markdown);
  if (raw !== undefined && sameDocText(next, raw)) return unchanged();
  const noted = await noteGuestLinks(entry, raw ?? '', next, markdown).catch((err) => {
    // The last save of a closing room goes to the file whatever the database says, but not with links of a guest that
    // nobody noted: they would count as a member's for good. The room keeps its state and is tried again.
    if (entry !== entryHint || mayHaveGuest(entry.id)) throw err;
    return async () => {};
  });
  await writeFileAtomic(entry.absPath, next);
  try {
    if (icon !== entry.icon || cover !== entry.cover) {
      await spaceQuery(entry.space, 'UPDATE pages_index SET icon = $2, cover = $3 WHERE id = $1', [id, icon ?? null, cover ?? null]);
      entry.icon = icon;
      entry.cover = cover;
    }
    await noted();
    const meta = await patchEntryContent(entry, markdown);
    return { meta, written: true, bodies: before === undefined ? undefined : { before, after: matter(next).content } };
  } catch (err) {
    markSpaceNeedsScan(entry.space);
    throw new FileWrittenError(err);
  }
}

// A queued PUT must take both the body and all omitted fields from the current file/index.
export async function setDocMetadata(entry: PageIndexEntry, patch: { order?: number; icon?: string | null; cover?: string | null }): Promise<void> {
  requireStorableValue([patch.icon, patch.cover]);
  if (isSpacePaused(entry.space)) await waitForWritableSpace(entry.space);
  await withDocFileLock(entry.id, () => withSpaceWrite(entry.space, async () => {
    const fresh = await requireEntry(entry.id);
    if (fresh.space !== entry.space || fresh.kind !== 'doc') throw notFound('page');
    const order = patch.order ?? fresh.explicitOrder;
    const icon = resolveIconCoverOverride(patch.icon, fresh.icon);
    const cover = resolveIconCoverOverride(patch.cover, fresh.cover);
    if (order === fresh.explicitOrder && icon === fresh.icon && cover === fresh.cover) return;
    await requireFileAtIndexedPath(fresh.absPath);
    const raw = await spaceFs.readRepoTextFile(fresh.absPath);
    const { body } = splitLeadingFrontmatter(raw);
    await persistDocFrontmatter(fresh.absPath, { id: docFileId(fresh.space, fresh.id), order, status: fresh.explicitStatus, icon, cover }, body, { raw });
    try {
      await spaceQuery(entry.space, 'UPDATE pages_index SET sort_order = COALESCE($2, sort_order), icon = $3, cover = $4 WHERE id = $1',
        [entry.id, patch.order ?? null, icon ?? null, cover ?? null]);
    } catch (err) {
      markSpaceNeedsScan(fresh.space);
      throw err;
    }
    // The front matter in the index is what a search by property reads.
    const page = { id: fresh.id, space: fresh.space, relPath: fresh.relPath };
    if (!(await pageIndex.reindexSavedPage(page, body, await readFrontmatterData(fresh.absPath)))) markPageMetaStale(fresh.space, fresh.id);
  }, { waitMs: 0 }));
}

/** Low-level write with an explicit body. Direct API edits use setDocMetadata to preserve the file under lock. */
export async function setDocIconCover(
  entry: PageIndexEntry,
  icon: string | undefined,
  cover: string | undefined,
  currentBody: string,
): Promise<void> {
  await withDocFileLock(entry.id, async () => {
    // Order/status as the row says NOW (a properties save may have changed them since the caller read `entry`).
    const fresh = (await getEntry(entry.id)) ?? entry;
    if (icon === fresh.icon && cover === fresh.cover) return;
    await requireFileAtIndexedPath(fresh.absPath);
    await persistDocFrontmatter(fresh.absPath, { id: docFileId(fresh.space, fresh.id), order: fresh.explicitOrder, status: fresh.explicitStatus, icon, cover }, currentBody);
    await spaceQuery(entry.space, 'UPDATE pages_index SET icon = $2, cover = $3 WHERE id = $1', [entry.id, icon ?? null, cover ?? null]);
  });
  entry.icon = icon;
  entry.cover = cover;
}

/**
 * Round 22 (SHELL's tree "Up/Down"): immediately persists an explicit
 * sibling order to BOTH the file's frontmatter and the pages_index row —
 * same "why immediately, not through the debounced write-back" reasoning as
 * setDocIconCover just above (order isn't part of the Yjs body either, so a
 * reorder with no accompanying text edit would never otherwise reach the
 * git-tracked file). Doc pages only — setBoardOrder/setTableOrder below are
 * the board/table twins, each persisting into whatever that kind of file
 * actually has room for.
 */
export async function setDocOrder(entry: PageIndexEntry, order: number, currentBody: string): Promise<void> {
  await withDocFileLock(entry.id, async () => {
    // Status/icon/cover as the row says NOW (see setDocIconCover).
    const fresh = (await getEntry(entry.id)) ?? entry;
    if (order === fresh.explicitOrder) return;
    await requireFileAtIndexedPath(fresh.absPath);
    await persistDocFrontmatter(fresh.absPath, { id: docFileId(fresh.space, fresh.id), order, status: fresh.explicitStatus, icon: fresh.icon, cover: fresh.cover }, currentBody);
    await spaceQuery(entry.space, 'UPDATE pages_index SET sort_order = $2 WHERE id = $1', [entry.id, order]);
  });
  entry.order = order;
  entry.explicitOrder = order;
}

/**
 * setDocOrder's BOARD twin. A `.excalidraw.svg` has no frontmatter, so the
 * order goes where the id already lives: a leading `<!-- folio-order: N -->`
 * comment (see splitBoardHeader). The file is re-read fresh and only its
 * comment block is rewritten — `rest` (the `<svg>` element and the base64
 * excalidraw scene embedded in its `<metadata>`) is copied through
 * unparsed, so an order-only write can never disturb the drawing itself.
 */
export async function setBoardOrder(entry: PageIndexEntry, order: number): Promise<void> {
  await setPageDecoration(entry, 'board', { order });
}

export async function setBoardIcon(entry: PageIndexEntry, icon: string | undefined): Promise<void> {
  await setPageDecoration(entry, 'board', { icon: icon ?? null });
}

/** Read the current file and omitted fields under the same lock as content writes. */
export async function setPageDecoration(
  entry: PageIndexEntry,
  kind: 'board' | 'form' | 'table',
  patch: { order?: number; icon?: string | null },
): Promise<void> {
  await withDirectPageWrite(entry.id, async (fresh) => {
    if (fresh.space !== entry.space || fresh.kind !== kind) throw notFound('page');
    const order = patch.order ?? fresh.explicitOrder;
    const icon = resolveIconCoverOverride(patch.icon, fresh.icon);
    if (order === fresh.explicitOrder && icon === fresh.icon) return;
    const raw = await spaceFs.readRepoTextFile(fresh.absPath);
    let next: string;
    if (kind === 'board') {
      const header = splitBoardHeader(raw);
      next = withBoardHeader(raw, boardFileId(fresh.id, header.id), order, header.title, patch.icon === undefined ? header.icon : icon);
    } else {
      next = withTablePageFields(raw, order, icon);
    }
    await writeFileAtomic(fresh.absPath, next);
    await spaceQuery(fresh.space, 'UPDATE pages_index SET sort_order = $2, icon = $3 WHERE id = $1', [fresh.id, order ?? null, icon ?? null]);
    entry.order = order ?? ORDER_SENTINEL;
    entry.explicitOrder = order;
    entry.icon = icon;
  });
}

/**
 * setDocOrder's TABLE twin (round 26 made `.table.md` a third orderable kind
 * in the very same tree). A table file DOES have frontmatter — but it's the
 * table's SCHEMA, owned by shared/tables/codec.ts, so `order` is set with
 * gray-matter on the leading block alone (body untouched, `lineWidth: -1` to
 * match the codec's own dump options) rather than by round-tripping the doc
 * through parse/serialize. See writeTableDoc for the other half: a normal
 * table write re-applies the order the codec knows nothing about.
 */
export async function setTableOrder(entry: PageIndexEntry, order: number): Promise<void> {
  await setPageDecoration(entry, 'table', { order });
}

export async function setTableIcon(entry: PageIndexEntry, icon: string | undefined): Promise<void> {
  await setPageDecoration(entry, 'table', { icon: icon ?? null });
}

export async function setFormOrder(entry: PageIndexEntry, order: number): Promise<void> {
  await setPageDecoration(entry, 'form', { order });
}

export async function setFormIcon(entry: PageIndexEntry, icon: string | undefined): Promise<void> {
  await setPageDecoration(entry, 'form', { icon: icon ?? null });
}

/**
 * setDocOrder's pdf/office twin. Unlike a doc/board/table, a pdf/office page's
 * underlying file is the OWNER's own binary (see "Binary page files" above) —
 * Folio never writes into it, so there is nowhere inside it to park an order.
 * Trade-off, spelled out because it's the one place this differs from every
 * other kind: order lives ONLY in the derived pages_index row, not in git, so
 * it does not travel with the repo (a clone/fresh space starts unordered) and
 * a rebuilt index has to carry it forward itself — see indexBinaryFile's own
 * lookup-by-id, which is the other half of that: it re-reads this same column
 * on every scan so a rescan doesn't quietly reset what was set here.
 */
export async function setBinaryPageOrder(entry: PageIndexEntry, order: number): Promise<void> {
  // An artifact's order lives in the row too (its icon and title are in its manifest: setArtifactManifestFields).
  if (entry.kind !== 'pdf' && entry.kind !== 'office' && entry.kind !== 'canvas' && entry.kind !== 'base' && entry.kind !== 'artifact') throw badRequest('page is not a pdf/office file or a canvas or a base');
  if (order === entry.explicitOrder) return;
  await spaceQuery(entry.space, 'UPDATE pages_index SET sort_order = $2 WHERE id = $1', [entry.id, order]);
  entry.order = order;
  entry.explicitOrder = order;
}

/** setBinaryPageOrder's icon twin — same "index-only, not in git" trade-off. */
export async function setBinaryPageIcon(entry: PageIndexEntry, icon: string | undefined): Promise<void> {
  if (entry.kind !== 'pdf' && entry.kind !== 'office' && entry.kind !== 'canvas' && entry.kind !== 'base') throw badRequest('page is not a pdf/office file or a canvas or a base');
  if (icon === entry.icon) return;
  await spaceQuery(entry.space, 'UPDATE pages_index SET icon = $2 WHERE id = $1', [entry.id, icon ?? null]);
  entry.icon = icon;
}

/**
 * `force` bypasses the blank-overwrite guard: a board PUT (direct edit or a
 * restore/:sha, which goes through this same function) whose new svg has NO
 * embedded excalidraw scene while the file ON DISK right now has one is
 * rejected as a likely blank-canvas-overwrite bug, not applied. Reading the
 * CURRENT file fresh (not `entry.body`, which boards don't populate) so a
 * fast double-save can't race past a check based on stale state — the same
 * read also supplies the title/icon this write must carry forward, since
 * excalidraw's own SVG export never includes the folio-* header at all.
 */
export async function writeBoardSvg(id: string, svg: string, force = false, beforeWrite?: () => void): Promise<PageMeta> {
  return withDirectBodyWrite(id, async (entry) => {
    beforeWrite?.();
    return writeLockedBoardSvg(entry, svg, force);
  }, true);
}

/** Room saves are drained separately by collab, including a final save already in flight. */
export async function writeRoomBoardSvg(id: string, svg: string, ownScene?: string, entryHint?: PageIndexEntry): Promise<PageMeta> {
  return withDocFileLock(id, async () => writeLockedBoardSvg(await requireEntryOr(id, entryHint), svg, false, { ownScene, entryHint }));
}

/** Tells the scenes of board files apart without reading them. Not the whole file: a rename or a new icon changes its header. */
export function boardSceneHash(payload: string | null): string {
  return createHash('sha256').update(payload ?? '').digest('hex');
}

async function writeLockedBoardSvg(entry: PageIndexEntry, svg: string, force: boolean, room?: { ownScene?: string; entryHint?: PageIndexEntry }): Promise<PageMeta> {
  if (entry.kind !== 'board') throw badRequest('page is not a board');

  const remembered = entry === room?.entryHint;
  const current = await readBoardFile(entry, remembered);
  const currentElements = excalidrawLiveElementCount(current);
  const nextElements = excalidrawLiveElementCount(svg);
  if (
    !force &&
    ((currentElements !== null && currentElements > 0 && (nextElements === null || nextElements === 0)) ||
      (!hasExcalidrawScenePayload(svg) && hasExcalidrawScenePayload(current)))
  ) {
    throw badRequest('empty scene over a non-empty board; reload the board');
  }
  // A room may have grown past the limit; nobody else may bring such a scene. It replaces one only if it is the room's own:
  // any other came from outside, and nothing of it could be merged into the room.
  if (!room && nextElements === Infinity) throw badRequest('the scene is too large');
  if (room && currentElements === Infinity && boardSceneHash(extractScenePayload(current)) !== room.ownScene) {
    throw badRequest('the board file is too large to read; it is not replaced');
  }

  // Always force the canonical id, regardless of what the client's svg embeds
  // — and re-stamp the explicit order/title/icon, none of which excalidraw's
  // own export ever carries: without this, every ordinary board save would
  // silently drop the page's position in the tree and wipe its title/icon.
  const { id: carried, order, title, icon } = splitBoardHeader(current);
  // A remembered entry may be older than the last reordering of the page; the file is not.
  await writeFileAtomic(entry.absPath, withBoardHeader(svg, boardFileId(entry.id, carried), remembered ? order : entry.explicitOrder, title, icon));
  try {
    return await indexBoardWrite(entry);
  } catch (err) {
    throw new FileWrittenError(err);
  }
}

/** writeBoardSvg's index half: a board's row holds nothing of its scene, only the date of its last write. */
export async function indexBoardWrite(entry: PageIndexEntry): Promise<PageMeta> {
  const updatedAt = new Date().toISOString();
  try {
    await spaceQuery(entry.space, 'UPDATE pages_index SET updated_at = $2 WHERE id = $1', [entry.id, updatedAt]);
  } catch (err) {
    markSpaceNeedsScan(entry.space);
    throw err;
  }
  entry.updatedAt = updatedAt;
  return toPageMeta(entry);
}

/** mkdir -p that answers 409 (not a 500) when a component of the path already exists as a FILE (Node: EEXIST/ENOTDIR). */
async function mkdirParents(dirAbs: string): Promise<void> {
  try {
    await mkdirInRepo(dirAbs);
  } catch (err) {
    const code = (err as NodeJS.ErrnoException).code;
    if (code === 'EEXIST' || code === 'ENOTDIR') throw conflict('a file already exists where this page folder would be created');
    throw err;
  }
}

export async function readFreshDocBody(id: string): Promise<string> {
  const entry = await requireEntry(id);
  if (entry.kind !== 'doc') throw badRequest('page is not a document');
  // The index row can outlive the file for a moment (a concurrent move/delete): that is a missing page, not a server fault.
  const raw = await spaceFs.readRepoTextFile(entry.absPath).catch((err: NodeJS.ErrnoException) => {
    if (err.code === 'ENOENT') throw notFound('page');
    throw err;
  });
  return matter(raw).content;
}

export async function readBoardSvg(id: string, entryHint?: PageIndexEntry): Promise<string> {
  const entry = await requireEntryOr(id, entryHint);
  if (entry.kind !== 'board') throw badRequest('page is not a board');
  return readBoardFile(entry, entry === entryHint);
}

/**
 * `remembered`: the path is from when the room was opened, and the file there may be another page's by now. A board with
 * its id in the index only (INDEX_ONLY_ID_RE) cannot be told from another one by its file, so it is refused as well.
 */
async function readBoardFile(entry: PageIndexEntry, remembered: boolean): Promise<string> {
  const raw = await spaceFs.readRepoTextFile(entry.absPath);
  if (remembered && extractBoardId(raw) !== entry.id) {
    throw conflict('the file at the remembered path is not this board any more; not overwriting it');
  }
  return raw;
}

/**
 * Round 26 (DATA TABLES) — reads and PARSES a table page's current file.
 * Throws (not a TableParseError return) on a structurally invalid file: every
 * caller of this function is about to either display or MUTATE the table,
 * and both need a real, valid TableDoc to work with — scanSpace's own
 * indexTableFile is the one place a parse error is tolerated (best-effort
 * stub indexing, spec §1), not here.
 */
/** The whole `.table.md` text for `doc`: the codec's block, the page's `order`/`icon`, and its own properties carried from `prev` (the file as it is). */
export function composeTableFile(doc: TableDoc, entry: Pick<PageIndexEntry, 'explicitOrder' | 'icon'>, prev: string | undefined): string {
  return withTablePageFields(serializeTableFile(doc), entry.explicitOrder, entry.icon, prev);
}

export async function readFreshTableDoc(id: string): Promise<TableDoc> {
  const entry = await requireEntry(id);
  if (entry.kind !== 'table') throw badRequest('page is not a data table');
  const raw = await spaceFs.readRepoTextFile(entry.absPath);
  return parseStoredTable(raw);
}

function parseStoredTable(raw: string): TableDoc {
  const parsed = parseTableFile(raw);
  if (isTableParseError(parsed)) throw badRequest(`table file is invalid: ${parsed.message}`);
  return parsed;
}

/**
 * Direct (non-collab) write of a table's full structural doc — server/
 * tables/service.ts's write path uses this when no collab room is open for
 * the page (mirrors writeDocBody's role for plain docs). Serializes via the
 * shared codec (canonical spacing, GFM-safe), then patches the pages_index
 * row directly rather than a full rescan, same performance reasoning as
 * patchEntryContent.
 *
 * `order` and `icon` are re-applied on top: they're PAGE-tree concerns, not part of
 * TableDoc, so serializeTableFile rebuilds the frontmatter without it — and
 * without this step every ordinary table edit would silently drop the page's
 * position in the sidebar or its icon.
 */
export async function writeTableDoc(id: string, doc: TableDoc, entryHint?: PageIndexEntry): Promise<PageMeta> {
  return withDocFileLock(id, async () => {
    const entry = await requireEntryOr(id, entryHint);
    if (entry.kind !== 'table') throw badRequest('page is not a data table');
    const prev = await spaceFs.readRepoTextFile(entry.absPath);
    if (entry !== entryHint) return writeLockedTable(entry, doc, prev);
    // Same check as readBoardFile: the remembered path may be another table's by now, and a table whose id is in the
    // index only (INDEX_ONLY_ID_RE) cannot be told from another one by its file, so it is refused as well.
    if (parseStoredTable(prev).meta.id !== entry.id) throw conflict('the file at the remembered path is not this table any more; not overwriting it');
    // The remembered entry may be older than the last change of the page's order or icon; the file is not.
    return writeLockedTable({ ...entry, ...tablePageFieldsOf(prev) }, doc, prev, true);
  });
}

/** Read the rows and apply a direct edit inside the same critical section.
 * Serializing only the final writes would let the second patch undo the first.
 */
export async function modifyClosedTable(id: string, change: (current: TableDoc) => TableDoc): Promise<{ doc: TableDoc; meta: PageMeta }> {
  return withDirectBodyWrite(id, async (entry) => {
    if (entry.kind !== 'table') throw badRequest('page is not a data table');
    const raw = await spaceFs.readRepoTextFile(entry.absPath);
    const doc = change(parseStoredTable(raw));
    return { doc, meta: await writeLockedTable(entry, doc, raw) };
  });
}

async function writeLockedTable(entry: PageIndexEntry, doc: TableDoc, raw: string, remembered = false): Promise<PageMeta> {
  const next = composeTableFile(doc, entry, raw);
  const noted = await noteGuestLinks(entry, raw, next).catch((err) => {
    // The same rule as in writeLockedDocBody: links of a guest that nobody noted do not go to the file.
    if (!remembered || mayHaveGuest(entry.id)) throw err;
    return async () => {};
  });
  await writeFileAtomic(entry.absPath, next);
  try {
    await noted();
    return await indexTableDoc(entry, doc);
  } catch (err) {
    markSpaceNeedsScan(entry.space);
    throw new FileWrittenError(err);
  }
}

/** writeTableDoc's index half: the row's title, text and search vector for `doc`. */
export async function indexTableDoc(entry: PageIndexEntry, doc: TableDoc): Promise<PageMeta> {
  const id = entry.id;
  // PostgreSQL holds no NUL character, and a shared session can bring one (requireStorableText keeps it out of the API).
  const title = (extractH1(doc.head) ?? titleFallback(entry.relPath, 'table')).replaceAll('\0', '');
  const updatedAt = new Date().toISOString();
  const plainText = tableDocToPlainText(doc).replaceAll('\0', '');
  await withIndexableText(plainText, (text) =>
    spaceQuery(
      entry.space,
      `UPDATE pages_index SET
         title = $2, updated_at = $3, plain_text = $4,
         tsv = setweight(to_tsvector('simple', ${parserSafe("unaccent(folio_cjk_split($2))")}), 'A') || setweight(to_tsvector('simple', ${parserSafe("unaccent(folio_cjk_split(coalesce($5, '')))")}), 'B')
       WHERE id = $1`,
      [id, title, updatedAt, plainText, text],
    ),
  );
  entry.title = title;
  entry.updatedAt = updatedAt;
  entry.body = plainText;
  return toPageMeta(entry);
}

export async function renameDocDirect(id: string, title: string, opts?: { refuseSpaceRoot?: boolean }): Promise<PageMeta> {
  return withDirectBodyWrite(id, async (entry) => {
    if (entry.kind !== 'doc') throw badRequest('page is not a document');
    if (opts?.refuseSpaceRoot && entry.isIndex && entry.dirPath === '') throw badRequest('cannot rename the space root');
    await requireFileAtIndexedPath(entry.absPath);
    const raw = await spaceFs.readRepoTextFile(entry.absPath);
    const updated = replaceFirstH1(splitLeadingFrontmatter(raw).body, title);
    await persistDocFrontmatter(entry.absPath, { id: docFileId(entry.space, entry.id), order: entry.explicitOrder, status: entry.explicitStatus, icon: entry.icon, cover: entry.cover }, updated, { raw });
    if (entry.isIndex && entry.dirPath === '') await noteSpaceNameChange(entry.space, extractH1(updated) ?? title);
    return patchEntryContent(entry, updated);
  });
}

/**
 * Renames a board — this round's fix for the link-breaking bug the old
 * `renameBoardFile` had: that version translit'd the new title into a slug
 * and `spaceFs.rename`d the file to match, so changing a board's TITLE silently
 * changed its URL and broke every existing link to it. A board is now
 * doc-shaped instead: the title lives in the `folio-title` header comment
 * (splitBoardHeader/renderBoardHeader), and the file — its slug — is never
 * touched here. To change a board's actual filename/slug on purpose, use the
 * dedicated POST /api/pages/:id/slug (storage.renamePageSlug), which already
 * handles boards (keeps `.excalidraw.svg`, rewrites incoming links) exactly
 * like it does docs and tables.
 */
export async function setBoardTitle(id: string, title: string): Promise<PageMeta> {
  return withDirectPageWrite(id, async (entry) => {
    if (entry.kind !== 'board') throw badRequest('page is not a board');
    const clean = title.trim();
    const raw = await spaceFs.readRepoTextFile(entry.absPath);
    const { id: carried, icon } = splitBoardHeader(raw);
    await writeFileAtomic(entry.absPath, withBoardHeader(raw, boardFileId(entry.id, carried), entry.explicitOrder, clean, icon));
    const updatedAt = new Date().toISOString();
    // The file keeps the title as given; the index holds it on one line, as a scan would.
    const indexed = singleLine(clean);
    await spaceQuery(
      entry.space,
      `UPDATE pages_index SET
         title = $2, updated_at = $3,
         tsv = setweight(to_tsvector('simple', ${parserSafe("unaccent(folio_cjk_split($2))")}), 'A') || setweight(to_tsvector('simple', ${parserSafe("unaccent(folio_cjk_split(coalesce(plain_text, '')))")}), 'B')
       WHERE id = $1`,
      [id, indexed, updatedAt],
    );
    entry.title = indexed;
    entry.updatedAt = updatedAt;
    return toPageMeta(entry);
  });
}

/**
 * Round 26 (DATA TABLES), spec §12b.6: unlike a board, a table's "title" is
 * an H1 living INSIDE the file (in `head`), not the filename — so renaming a
 * table is semantically a doc-shaped operation (rewrite the H1) — the same
 * shape a board's title now has too (see setBoardTitle's doc comment), even
 * though a board's title rides a header comment rather than a real H1. This
 * function exists at the same layer and follows the same "direct,
 * non-collab write" shape as writeTableDoc above, for any caller that needs
 * a plain filesystem-level table rename (e.g. MCP, or a fallback path) —
 * but note it is NOT wired into POST /api/pages/:id/rename (server/routes.ts
 * is out of this round's zone). A LIVE table's H1 would need collab.ts's
 * structural equivalent of applyH1Rename (a patch against the `head`
 * fragment of the live Y.Doc, per spec §6/§12b.3) — that's COLLAB-TABLES'
 * territory, not implemented here; this function only ever touches the file
 * directly, same caveat writeTableDoc already carries.
 */
export async function renameTableFile(id: string, title: string): Promise<PageMeta> {
  const { meta } = await modifyClosedTable(id, (doc) => ({ ...doc, head: replaceFirstH1(doc.head, title) }));
  return meta;
}

// ---------------------------------------------------------------------------
// Round FORMS — a form has no live collab room (no Y.Doc wiring in
// collab.ts): its OWN definition is small enough that a direct-file
// read/write, single-editor-at-a-time, is the whole story (owner brief:
// "keep it plain and small"). Row SUBMISSION is the part that has to go
// through the live document (server/forms/service.ts -> server/tables/
// service.ts#insertRows) — see that module for why.
// ---------------------------------------------------------------------------

/** The form's whole file, unparsed — GET /api/pages/:id's (and the share route's) `markdown` field, same role tables.readTableMarkdown plays for a table. The web side parses it with shared/forms/codec.ts. */
export async function readFreshFormRaw(id: string): Promise<string> {
  const entry = await requireEntry(id);
  if (entry.kind !== 'form') throw badRequest('page is not a form');
  return spaceFs.readRepoTextFile(entry.absPath);
}

/** Reads and PARSES a form page's current file. Throws (not a FormParseError return) — same "every caller needs a real doc" reasoning as readFreshTableDoc. */
export async function readFreshFormDoc(id: string): Promise<FormDoc> {
  const entry = await requireEntry(id);
  if (entry.kind !== 'form') throw badRequest('page is not a form');
  const raw = await spaceFs.readRepoTextFile(entry.absPath);
  const parsed = parseFormFile(raw);
  if (isFormParseError(parsed)) throw badRequest(`form file is invalid: ${parsed.message}`);
  return parsed;
}

/**
 * Direct (always — there is no collab room for a form) write of a form's
 * full definition. `id`/`table`/`tableId` are always re-stamped from the CURRENT
 * entry/file rather than trusted from `doc` — a PUT from a stale client
 * tab must never be able to repoint a form at a different table or forge
 * its id.
 */
export async function writeFormDoc(
  id: string,
  doc: Omit<FormDoc, 'meta' | 'table' | 'tableId'>,
  opts: {
    /** Runs under the file lock with the file as it is on disk now, before anything is written; throwing refuses the write (an etag check: forms/service.ts). */
    beforeWrite?: (currentRaw: string) => void;
  } = {},
): Promise<PageMeta> {
  return modifyForm(id, (current) => ({ ...doc, meta: current.meta, table: current.table, tableId: current.tableId }), opts.beforeWrite, true);
}

async function modifyForm(id: string, change: (current: FormDoc) => FormDoc, beforeWrite?: (raw: string) => void, replaces = false): Promise<PageMeta> {
  return withDirectPageWrite(id, async (entry) => {
    if (entry.kind !== 'form') throw badRequest('page is not a form');
    const prev = await spaceFs.readRepoTextFile(entry.absPath);
    beforeWrite?.(prev);
    const current = parseFormFile(prev);
    if (isFormParseError(current)) throw badRequest(`form file is invalid: ${current.message}`);
    const next = change(current);
    requireStorableText(next.title, 'title');
    requireStorableValue(next);
    await writeFileAtomic(entry.absPath, withTablePageFields(serializeFormFile(next), entry.explicitOrder, entry.icon, prev));
    const title = (next.title && singleLine(next.title)) || titleFallback(entry.relPath, 'form');
    const updatedAt = new Date().toISOString();
    const plainText = formDocToPlainText(next);
    try {
      await withIndexableText(plainText, (text) =>
        spaceQuery(
          entry.space,
          `UPDATE pages_index SET
             title = $2, updated_at = $3, plain_text = $4,
             tsv = setweight(to_tsvector('simple', ${parserSafe("unaccent(folio_cjk_split($2))")}), 'A') || setweight(to_tsvector('simple', ${parserSafe("unaccent(folio_cjk_split(coalesce($5, '')))")}), 'B')
           WHERE id = $1`,
          [id, title, updatedAt, plainText, text],
        ),
      );
    } catch (err) {
      markSpaceNeedsScan(entry.space);
      throw err;
    }
    entry.title = title;
    entry.updatedAt = updatedAt;
    entry.body = plainText;
    return toPageMeta(entry);
  }, replaces);
}

/**
 * The ONE writer of `table:` and `tableId:` after pairing — every other form write path
 * (writeFormDoc above) deliberately treats it as immutable, re-reading it
 * off disk rather than accepting whatever a caller passes. This exists
 * solely for resolvePairedTableEntry's stale-path self-heal: once the pair
 * has been found by its actual tree position, this re-stamps the form file
 * with that fresh path so the NEXT resolution takes the fast, exact-path
 * lookup again instead of walking the tree every time. Best-effort by
 * design — a write failure here must never fail resolution, since the
 * caller already has the table it needs regardless of whether this
 * persists; callers should swallow rather than propagate. Title/plain_text
 * in pages_index are untouched: `table` isn't indexed there.
 */
export async function healFormTablePath(id: string, freshTableRelPath: string, tableId?: string): Promise<void> {
  await withDirectPageWrite(id, async (entry) => {
    if (entry.kind !== 'form') return;
    const prev = await spaceFs.readRepoTextFile(entry.absPath);
    const current = parseFormFile(prev);
    if (isFormParseError(current)) return;
    const next: FormDoc = { ...current, table: freshTableRelPath, tableId: tableId ?? current.tableId };
    if (current.table === next.table && current.tableId === next.tableId) return;
    await writeFileAtomic(entry.absPath, withTablePageFields(serializeFormFile(next), entry.explicitOrder, entry.icon, prev));
  });
}

/** setBoardTitle/renameTableFile's FORM twin — a form's title is a frontmatter field, not an H1, so renaming it is a plain frontmatter rewrite. */
export async function renameFormDirect(id: string, title: string): Promise<PageMeta> {
  return modifyForm(id, (doc) => ({ ...doc, title: title.trim() }));
}

/**
 * A form and its table are put into a folder named after the other one. The caller was checked for `parent` only
 * (session.requireAgentWriteAllowed), so a link of that name must not lead the new file into `.agent` from outside it.
 */
async function requireNoLinkIntoAgent(space: string, parent: string, dir: string): Promise<void> {
  const root = spaceDir(space);
  if ((await linksIntoAgentFolder(root, dir)) && !(await linksIntoAgentFolder(root, parent))) throw forbidden('a folder link of this name leads into .agent');
}

/**
 * "Create a form" on an existing table page (spec: "From an existing table
 * page: an action that writes a `X.form.md` with fields derived from its
 * columns"). The table itself is never modified here — pairing is
 * one-directional at creation time; the two files only stay associated
 * through the form's own `table` frontmatter field afterwards.
 *
 * Nesting (owner decision, post-merge fix): opposite direction from
 * createPage's 'form' branch — here the TABLE already exists, so the NEW
 * form becomes the table's own CHILD page, living in the `<tableSlug>/`
 * directory next to the table file (same "same-named sibling directory"
 * convention, see that branch's own comment for the general shape).
 */
export async function createFormFromTable(tableId: string): Promise<PageMeta> {
  const tableEntry = await requireEntry(tableId);
  if (tableEntry.kind !== 'table') throw badRequest('page is not a data table');
  const table = await readFreshTableDoc(tableId);

  const formParentPath = childFolderOf(tableEntry);
  await requireNoLinkIntoAgent(tableEntry.space, tableEntry.dirPath, formParentPath);
  await requireIndexable(tableEntry.space, formParentPath);
  await mkdirInRepo(path.join(spaceDir(tableEntry.space), formParentPath));
  const relPath = await uniqueRelPath(tableEntry.space, formParentPath, translitSlug(tableEntry.title), '.form.md');
  const id = await newPageIdAt(tableEntry.space, relPath);
  const doc: FormDoc = {
    meta: { id, version: 1 },
    table: tableEntry.relPath,
    tableId,
    title: tableEntry.title,
    public: false,
    fields: deriveFieldsFromColumns(table.columns),
    body: '',
  };
  await writeFileAtomic(path.join(spaceDir(tableEntry.space), relPath), serializeFormFile(doc));
  await scanPathsOrAll(tableEntry.space, { files: [relPath] }, id);
  const entry = await getEntry(id);
  if (!entry) throw new Error('internal: form created but not indexed');
  return toPageMeta(entry);
}

/** What a move produced — the rename result plus the directories that moved wholesale (for rebasing links into non-page files inside them) and the pages holding asset links into them. */
export interface PageMoveResult extends SlugRenameResult {
  movedDirs: Array<{ from: string; to: string }>;
  /** Ids of docs whose non-page links (images, files) point INTO a moved directory, captured before the move like `SlugRenameMove.backlinks`. May include moved docs themselves. */
  assetLinkSources: string[];
}

export async function movePage(id: string, toParentPathRaw: string): Promise<PageMeta> {
  return (await movePageTracked(id, toParentPathRaw)).meta;
}

/** Before an operation moves or copies page files: while a sync's restricted files are not back, the index cannot follow it. */
export async function requireSettled(space: string): Promise<void> {
  if (await mergeIsLeft(space)) throw spaceMergeLeft();
}

/**
 * The same for an operation that can also be done in a space whose interrupted merge cannot be undone (true): there the
 * whole space is not scanned, so it has to index its own files (scanMoved, scanPaths) and to check what it touches
 * (requireNoMergeLeftovers, requireIndexable) before it writes anything.
 */
async function mergeIsLeft(space: string): Promise<boolean> {
  const { readyToScan, settleBeforeWork } = await import('./gitRestricted.js');
  const merge = await settleBeforeWork(space);
  if (merge === 'left') return true;
  if (merge === 'running' || (merge === 'held' && !(await readyToScan(space)))) throw spaceSettling();
  return false;
}

/** Before a new page is written into `parentPath`: refused where it could not be indexed afterwards. */
async function requireIndexable(space: string, parentPath: string): Promise<void> {
  const { settleBeforeWork } = await import('./gitRestricted.js');
  const merge = await settleBeforeWork(space);
  if (merge === 'running') throw spaceSettling();
  if (merge === 'left') await requireWalkable(space, parentPath ? [parentPath] : []);
}

/** Only a scan of the whole space indexes such paths (see ScanScopeRefused), and there is none now. */
async function requireWalkable(space: string, dirs: readonly string[]): Promise<void> {
  const row = await queryOne<{ scan_ignore: string[] | null }>('SELECT scan_ignore FROM spaces WHERE slug = $1', [space]);
  if (!scopeIsWalkable({ dirs }, compileScanIgnore(row?.scan_ignore))) throw spaceMergeLeft();
}

/**
 * In a space whose interrupted merge cannot be undone: refuses unless everything under `sources` (files and folders) is
 * Folio's own. That is a file older than the merge, one the index knows with these very bytes (time and size), or one at a
 * path the merge had nothing to write to. An indexed page whose file is gone was taken away by the merge, or set aside for
 * it. Returns the files.
 */
async function requireNoMergeLeftovers(space: string, sources: readonly string[]): Promise<string[]> {
  const [root, repo] = [spaceDir(space), repoDir(space)];
  const relTo = (top: string, abs: string): string => path.relative(top, abs).split(path.sep).join('/');
  const since = (await git.mergeMarker(repo))?.writtenAt ?? 0;
  let mayBeTheirs: ((repoPath: string) => boolean) | undefined;
  const files: string[] = [];
  const visit = async (abs: string, known: ReadonlyMap<string, { mtime: Date; size: string }>): Promise<void> => {
    const st = await spaceFs.lstat(abs);
    if (st.isDirectory()) {
      for (const name of await spaceFs.readdir(abs)) await visit(path.join(abs, name), known);
      return;
    }
    const row = known.get(relTo(root, abs));
    if (st.mtimeMs >= since && !(row && new Date(row.mtime).getTime() === st.mtime.getTime() && Number(row.size) === st.size)) {
      mayBeTheirs ??= await git.mayBeWrittenByMerge(repo, (await getSpaceInfo(space))?.git?.branch ?? 'main');
      if (mayBeTheirs(relTo(repo, abs))) throw spaceMergeLeft();
    }
    files.push(abs);
  };
  for (const source of sources) {
    const at = relTo(root, source);
    const pages = await query<{ path: string; mtime: Date | null; size: string }>(
      'SELECT path, file_mtime AS mtime, file_size AS size FROM pages_index WHERE space_slug = $1 AND (path = $2 OR starts_with(path, $3))',
      [space, at, `${at}/`],
    );
    for (const page of pages) if (!(await pathExists(path.join(root, ...page.path.split('/'))))) throw spaceMergeLeft();
    const listed = await query<{ path: string; mtime: Date; size: string }>('SELECT path, mtime, size FROM space_files WHERE space_slug = $1 AND starts_with(path, $2)', [space, `${at}/`]);
    const known = new Map([...listed, ...pages].flatMap((row) => (row.mtime ? [[row.path, { mtime: row.mtime, size: row.size }] as const] : [])));
    const sidecars = [...(await propsSidecar.sidecarsUnder(root, at, await isDirectory(source))).keys()].map((page) => path.join(root, ...propsSidecar.sidecarRelPath(page).split('/')));
    for (const abs of [source, ...sidecars]) {
      await visit(abs, known).catch((err: NodeJS.ErrnoException) => {
        throw err.code === 'ENOENT' || err.code === 'ENOTDIR' ? spaceMergeLeft() : err;
      });
    }
  }
  return files;
}

/**
 * Before pages move in such a space. `moves`: [from, to] of what is renamed. The new places must be free in the index as
 * well, because the page of a file the merge took away is still there.
 */
async function prepareMoveOverLeftMerge(space: string, moves: ReadonlyArray<readonly [from: string, to: string]>): Promise<void> {
  const root = spaceDir(space);
  const rel = (abs: string): string => path.relative(root, abs).split(path.sep).join('/');
  await requireWalkable(space, moves.map(([, to]) => rel(to)));
  const files = await requireNoMergeLeftovers(space, moves.map(([from]) => from));
  for (const [from, to] of moves) {
    if (rel(from).toLowerCase() === rel(to).toLowerCase()) continue;
    if (await queryOne('SELECT 1 FROM pages_index WHERE space_slug = $1 AND (path = $2 OR starts_with(path, $3)) LIMIT 1', [space, rel(to), `${rel(to)}/`])) throw conflict('a page already exists at the destination');
  }
  await git.noteMovedAway(repoDir(space), files.map((abs) => path.relative(repoDir(space), abs).split(path.sep).join('/')));
}

/** After pages moved: the whole space, or, while an interrupted merge is left in it, only what moved. The ids ride on their claims, so the rows follow. */
async function scanMoved(space: string, left: boolean, moves: ReadonlyArray<readonly [from: string, to: string]>): Promise<void> {
  if (!left) return void (await scanSpace(space));
  const rel = (abs: string): string => path.relative(spaceDir(space), abs).split(path.sep).join('/');
  const scope = { files: [] as string[], dirs: [] as string[] };
  for (const [from, to] of moves) {
    const isDir = (await isDirectory(to)) && !isArtifactDirName(path.basename(to));
    (isDir ? scope.dirs : scope.files).push(rel(to));
    if (isDir) await spaceQuery(space, 'DELETE FROM space_files WHERE space_slug = $1 AND starts_with(path, $2)', [space, `${rel(from)}/`]);
  }
  await scanPaths(space, scope);
}

/**
 * Whether the children folder `folder` stays where it is when the leaf page `entry` moves or is renamed: another,
 * restricted page (beside it, or the folder's own index) closes that folder, and what a restriction closes never leaves with another page.
 * When `entry` is restricted as well, either half would lose a restriction, so nothing moves.
 */
async function folderStaysBehind(entry: PageIndexEntry, folder: string): Promise<boolean> {
  const rows = await query<{ page_id: string }>(
    `SELECT r.page_id FROM (${restrictedPlacesSql()}) r WHERE r.space_slug = $1 AND r.prefix = $2`,
    [entry.space, `${folder}/`],
  );
  const own = rows.some((row) => row.page_id === entry.id);
  if (own && rows.length > 1) throw conflict('this page cannot be moved or renamed together with its child pages');
  return !own && rows.length > 0;
}

/** Whether `entry` cannot take its child pages along to `newRelPath`, because their folder there is taken. */
async function landsOnTakenFolder(entry: PageIndexEntry, newRelPath: string): Promise<boolean> {
  return folderTaken(entry.space, childFolderOf({ ...entry, relPath: newRelPath, dirPath: posixParent(newRelPath) }), newRelPath, true);
}

/**
 * Refuses to take a restricted README.md out of a folder that has an index.md as well: the README is not the folder's page
 * in the tree, but its restriction is what closes the folder (childPrefixSql), and the pages in it would open unnoticed.
 */
async function requireFolderStaysClosed(entry: PageIndexEntry): Promise<void> {
  if (entry.isIndex || !/\/README\.mdx?$/.test(entry.relPath)) return;
  if (!(await queryOne('SELECT 1 FROM page_access WHERE page_id = $1', [entry.id]))) return;
  throw conflict('the restriction of this page closes its folder: lift it before you move, rename or delete the page');
}

/**
 * The rules of restricted pages out of the index (their file was lost) go along with the folder they are in, from `srcAbs`
 * to `destAbs`, and the index rows they close in the same transaction: at no moment is one of those outside the rule. The
 * rows lose their file time, so that the scan reads the files at the new place.
 */
async function moveWaitingRules(space: string, srcAbs: string, destAbs: string): Promise<void> {
  const rel = (abs: string): string => `${path.relative(spaceDir(space), abs).split(path.sep).join('/')}/`;
  const from = rel(srcAbs);
  const to = rel(destAbs);
  const waiting = await query<{ page_id: string; prefix: string | null }>(
    `SELECT r.page_id, r.prefix FROM (${restrictedPlacesSql()}) r WHERE r.space_slug = $1 AND NOT r.indexed AND starts_with(r.path, $2)`,
    [space, from],
  );
  if (waiting.length === 0) return;
  await spaceTx(space, async (client) => {
    await client.query('UPDATE page_access SET last_path = $2 || substr(last_path, length($3) + 1) WHERE page_id = ANY($1::text[])', [waiting.map((rule) => rule.page_id), to, from]);
    await client.query(
      `UPDATE pages_index p SET path = $3 || substr(p.path, length($4) + 1), file_mtime = NULL
        WHERE p.space_slug = $1 AND EXISTS (SELECT 1 FROM unnest($2::text[]) AS u(prefix) WHERE starts_with(p.path, u.prefix))`,
      [space, waiting.flatMap((rule) => rule.prefix ?? []), to, from],
    );
    for (const { prefix } of waiting) if (prefix) await moveProposedPages(client, space, prefix, `${to}${prefix.slice(from.length)}`);
  });
}

/** movePage plus the bookkeeping collab.movePage needs to fix links (see PageMoveResult); `moved` is empty when the page is already at the destination. */
export async function movePageTracked(id: string, toParentPathRaw: string): Promise<PageMoveResult> {
  // Read before the lock only to learn the space (and refuse the root early): a move can wait many seconds for the lock while an earlier
  // one relocates this very page, so the entry is re-read inside the lock and this stale copy is never used for paths.
  const stale = await requireEntry(id);
  if (stale.isIndex && stale.dirPath === '') throw badRequest('cannot move the space root');

  return withSpaceLock(stale.space, async () => {
    const entry = await requireEntry(id);
    // A move never changes a page's space; if the id somehow lives elsewhere now, it is not the page this request was about.
    if (entry.space !== stale.space) throw notFound('page');
    await requireFolderStaysClosed(entry);
    const left = await mergeIsLeft(entry.space);
    const toParentPath = normalizePageParentDir(toParentPathRaw);
    const space = entry.space;
    const srcAbs = entry.isIndex ? path.dirname(entry.absPath) : entry.absPath;
    const basename = path.basename(srcAbs);
    const destDirAbs = path.join(spaceDir(space), toParentPath);
    const destAbs = path.join(destDirAbs, basename);
    // Source and destination, each with its children folder.
    const childStem = entry.isIndex ? undefined : relPathStem(entry.relPath, entry.kind);
    const touched = [srcAbs, destAbs, ...(childStem ? [path.join(path.dirname(entry.absPath), childStem), path.join(destDirAbs, childStem)] : [])];
    if (await finishRestoresBefore(space, touched)) await requireEntry(id);

    // Shape (2): a leaf page (`X.md`) plus a same-named sibling children
    // directory (`X/`, see getSubtree's own doc comment) — the directory must
    // move along with the file, or every child is orphaned. Same stem rule
    // renamePageSlug's own non-index branch uses (relPathStem), so the two
    // never drift apart.
    let childDirSrcAbs: string | undefined;
    let childDirDestAbs: string | undefined;
    if (!entry.isIndex) {
      const stem = relPathStem(entry.relPath, entry.kind);
      const candidate = path.join(path.dirname(entry.absPath), stem);
      if ((await isDirectory(candidate)) && !(await folderStaysBehind(entry, entry.dirPath ? `${entry.dirPath}/${stem}` : stem))) {
        childDirSrcAbs = candidate;
        childDirDestAbs = path.join(destDirAbs, stem);
      }
    }

    // Self-nesting guard: an index page's own directory obviously can't move
    // into its own subtree. A leaf page WITH a children directory has the
    // same problem (moving `plan.md` under `notes/plan/...` would nest its
    // own children directory inside itself), so the guard now covers that
    // subtree too, not just the isIndex directory.
    const subtreeAbs = entry.isIndex ? srcAbs : childDirSrcAbs;
    if (subtreeAbs) {
      const srcWithSep = subtreeAbs + path.sep;
      if (destDirAbs === subtreeAbs || destDirAbs.startsWith(srcWithSep)) {
        throw badRequest('cannot move a page into its own subtree');
      }
    }
    if (srcAbs === destAbs) return { meta: toPageMeta(entry), moved: [], movedDirs: [], assetLinkSources: [] };
    if (await pathExists(destAbs)) throw conflict('a page already exists at the destination');
    const spaceAbs = spaceDir(space);
    const toRel = (abs: string) => path.relative(spaceAbs, abs).split(path.sep).join('/');
    const newPrimaryRelPath = toRel(entry.isIndex ? path.join(destAbs, path.basename(entry.absPath)) : destAbs);
    if ((entry.isIndex || childDirDestAbs) && (await landsOnTakenFolder(entry, newPrimaryRelPath))) throw conflict('a page already exists at the destination');

    // Snapshot the pages that move along (an index page's whole directory, a
    // leaf page's children directory) and every page linking to any of them
    // BEFORE the rename/rescan — same ordering reason as renamePageSlug.
    const movedDir = entry.isIndex ? { from: entry.dirPath, to: toRel(destAbs) } : childDirSrcAbs && childDirDestAbs ? { from: toRel(childDirSrcAbs), to: toRel(childDirDestAbs) } : undefined;
    const descendantsBefore = movedDir
      ? (await listEntryMetadata(space)).filter((e) => e.id !== id && (e.dirPath === movedDir.from || e.dirPath.startsWith(`${movedDir.from}/`)))
      : [];
    const moved: SlugRenameMove[] = [{ id, oldRelPath: entry.relPath, newRelPath: newPrimaryRelPath, backlinks: await links.getBacklinks(id) }];
    if (movedDir) {
      for (const desc of descendantsBefore) {
        moved.push({ id: desc.id, oldRelPath: desc.relPath, newRelPath: `${movedDir.to}${desc.relPath.slice(movedDir.from.length)}`, backlinks: await links.getBacklinks(desc.id) });
      }
    }
    const assetLinkSources = movedDir ? await links.getAssetLinkSources(space, movedDir.from) : [];

    const moves: Array<readonly [string, string]> = [[srcAbs, destAbs], ...(childDirSrcAbs && childDirDestAbs ? [[childDirSrcAbs, childDirDestAbs] as const] : [])];
    if (left) await prepareMoveOverLeftMerge(space, moves);
    await mkdirParents(destDirAbs);
    // The index row can outlive the file (a delete or move that has not been rescanned yet): a conflict, not a server fault.
    await renameWithRecords(srcAbs, destAbs).catch((err: NodeJS.ErrnoException) => {
      if (err.code === 'ENOENT') throw conflict('the page was moved or deleted meanwhile, reload and try again');
      throw err;
    });
    if (childDirSrcAbs && childDirDestAbs) {
      try {
        await renameWithRecords(childDirSrcAbs, childDirDestAbs);
      } catch (err) {
        // Two renames are not atomic — restore the file before rethrowing so
        // a partial move never lands on disk.
        await renameWithRecords(destAbs, srcAbs);
        throw err;
      }
    }
    markSpaceNeedsScan(space);
    await claimIdsForMove(space, srcAbs, destAbs);
    if (childDirSrcAbs && childDirDestAbs) await claimIdsForMove(space, childDirSrcAbs, childDirDestAbs);
    if (entry.isIndex) await moveWaitingRules(space, srcAbs, destAbs);
    else if (childDirSrcAbs && childDirDestAbs) await moveWaitingRules(space, childDirSrcAbs, childDirDestAbs);
    await followSidecars(space, [
      [toRel(srcAbs), toRel(destAbs), entry.isIndex],
      ...(childDirSrcAbs && childDirDestAbs ? [[toRel(childDirSrcAbs), toRel(childDirDestAbs), true] as [string, string, boolean]] : []),
    ]);
    await scanMoved(space, left, moves);
    // Closed by the move: a commit not pushed yet may hold the page at its old path.
    if (await queryOne(`SELECT 1 FROM (${closedPagesSql({ space: '$1' })}) c WHERE c.id = $2`, [space, id])) await git.squashNextPush(getRepoDir(space));
    // A move under a restriction closes what only those pages show (fileAdoption.ts).
    await adoptAfterChange(space, { keepDropped: true });
    await markRestrictedOwners(space);
    return { meta: toPageMeta(await requireEntry(id)), moved, movedDirs: movedDir ? [movedDir] : [], assetLinkSources };
  });
}

/**
 * The property sidecars (propsSidecar.ts) follow pages that moved on disk:
 * `pairs` are [from, to, isDir] content-root-relative paths of what was
 * renamed (a page file, an index page's folder, a leaf page's children
 * folder). Runs inside the operation's space lock, before its rescan, so the
 * sidecars ride the same commit as the move. Never fails the move.
 */
async function followSidecars(space: string, pairs: Array<[string, string, boolean]>): Promise<void> {
  const root = spaceDir(space);
  for (const [from, to, dir] of pairs) {
    await propsSidecar.moveSidecars(root, from, to, dir).catch((err) => {
      // eslint-disable-next-line no-console
      console.error(`[props] ${space}: could not move the property sidecars of ${from}:`, err);
    });
  }
}

/** `notes/board.excalidraw.svg` -> 'board', `notes/weekly.table.md` -> 'table', `notes/report.pdf` -> 'pdf', `notes/plan.docx` -> 'office', `notes/plan.md` -> 'doc'; a non-page file (asset, dotfile) -> undefined. Same suffix-priority rule as the scanSpace walk (`.table.md` before plain `.md`). */
function pageFileKind(name: string): PageKind | undefined {
  const lower = name.toLowerCase();
  if (lower.endsWith('.table.md')) return 'table';
  if (lower.endsWith('.form.md')) return 'form';
  if (lower.endsWith('.excalidraw.svg')) return 'board';
  if (lower.endsWith('.pdf')) return 'pdf';
  if (officeFormat(lower)) return 'office';
  if (lower.endsWith('.canvas')) return 'canvas';
  if (lower.endsWith('.base')) return 'base';
  if (lower.endsWith('.md') || lower.endsWith('.mdx')) return 'doc';
  return undefined;
}

/** True when both paths are one file (the same inode) — a case-only rename on a case-insensitive filesystem. */
async function isSameFile(a: string, b: string): Promise<boolean> {
  try {
    const [sa, sb] = await Promise.all([spaceFs.stat(a), spaceFs.stat(b)]);
    return sa.ino === sb.ino && sa.dev === sb.dev;
  } catch (err) {
    rethrowRefusal(err);
    return false;
  }
}

async function isDirectory(abs: string): Promise<boolean> {
  try {
    return (await spaceFs.stat(abs)).isDirectory();
  } catch (err) {
    rethrowRefusal(err);
    return false;
  }
}

/** Same self-nesting guard movePage uses, generalized to copy: `destParentDirAbs` may not be `srcDirAbs` itself nor anywhere inside it. */
function guardNoSelfNesting(srcDirAbs: string, destParentDirAbs: string): void {
  const srcWithSep = srcDirAbs + path.sep;
  if (destParentDirAbs === srcDirAbs || destParentDirAbs.startsWith(srcWithSep)) {
    throw badRequest('cannot copy a page into its own subtree');
  }
}

/**
 * Rewrites one ALREADY-COPIED page file in place with a fresh id, reading
 * its current on-disk content (or `overrideContent`, for the one root file a
 * caller may be copying live/unsaved content for) to preserve every other
 * piece of presentation metadata. `keepOrder` is false only for the single
 * root page of a copy (which intentionally lands wherever `uniqueRelPath`'s
 * position falls, exactly like the pre-existing single-file copy always
 * has) and true for every other file swept along in a subtree copy, so
 * siblings keep their relative order.
 */
async function rewritePageFileId(space: string, abs: string, kind: PageKind, newId: string, opts: { keepOrder: boolean; overrideContent?: string }): Promise<void> {
  if (kind === 'doc') {
    const raw = opts.overrideContent ?? (await spaceFs.readFile(abs, 'utf8'));
    const parsed = matter(raw);
    const order = opts.keepOrder ? numericOrder(parsed.data.order) : undefined;
    const status = validStatus(parsed.data.status);
    const icon = validStringField(parsed.data.icon);
    const cover = validStringField(parsed.data.cover);
    // Light footprint: the copy's id rides a claim, and an id the source file
    // carried is dropped from the copy (two files must never share one).
    const light = isLightFootprintSpace(space);
    if (light) claimPageId(abs, newId);
    await persistDocFrontmatter(abs, { id: light ? null : newId, order, status, icon, cover }, parsed.content);
  } else if (kind === 'table') {
    const raw = opts.overrideContent ?? (await spaceFs.readFile(abs, 'utf8'));
    const parsedFm = matter(raw);
    const order = opts.keepOrder ? numericOrder(parsedFm.data.order) : undefined;
    const icon = validStringField(parsedFm.data.icon);
    const parsedTable = parseTableFile(raw);
    if (isTableParseError(parsedTable)) throw badRequest(`cannot copy an invalid data table: ${parsedTable.message}`);
    await writeFileAtomic(
      abs,
      withTablePageFields(serializeTableFile({ ...parsedTable, meta: { ...parsedTable.meta, id: newId } }), order, icon, raw),
    );
  } else if (kind === 'form') {
    // Round FORMS: re-stamp the id only, same shape as 'table' above; the table is set by pairCopiedForms, once every copy is there.
    const raw = opts.overrideContent ?? (await spaceFs.readFile(abs, 'utf8'));
    const parsedFm = matter(raw);
    const order = opts.keepOrder ? numericOrder(parsedFm.data.order) : undefined;
    const icon = validStringField(parsedFm.data.icon);
    const parsedForm = parseFormFile(raw);
    if (isFormParseError(parsedForm)) throw badRequest(`cannot copy an invalid form: ${parsedForm.message}`);
    await writeFileAtomic(
      abs,
      withTablePageFields(serializeFormFile({ ...parsedForm, meta: { ...parsedForm.meta, id: newId } }), order, icon, raw),
    );
  } else if (kind === 'pdf' || kind === 'office' || kind === 'canvas' || kind === 'base' || kind === 'artifact') {
    // Never rewritten (see "Binary page files"; a canvas is never written either; an artifact bundle carries no id):
    // the copied bytes stay as they are and the fresh id rides a claim the following scan picks up.
    claimPageId(abs, newId);
  } else {
    const raw = await spaceFs.readFile(abs, 'utf8');
    if (opts.keepOrder) {
      await writeFileAtomic(abs, withBoardId(raw, newId));
    } else {
      const { title, icon } = splitBoardHeader(raw);
      await writeFileAtomic(abs, withBoardHeader(raw, newId, undefined, title, icon));
    }
  }
}

/**
 * What a copy leaves behind for the person asking for it. A copy gets fresh
 * page ids, and page access (`page_access`) is keyed by page id: whatever lands
 * in a copy is open to the whole destination space unless the copy is told
 * otherwise. So a copy must never contain a page its maker cannot open, and a
 * copy of a restricted page must itself stay restricted.
 *
 * The rule (docs/spec-access.md §13):
 *  - a page the caller cannot open (`hiddenPageIds`: a private page they
 *    neither own nor hold a grant on, and `.agent/**` unless they administer
 *    the space) is not copied, and neither is anything below it — its file,
 *    its children folder, its subfolder. Since restrictions are inherited
 *    (stage 7) such children are hidden from the caller as well
 *    (`hiddenPageIds` holds them), and the folder cut keeps non-page files
 *    of the hidden subtree behind too;
 *  - files that belong only to hidden pages (`privateFiles`: referenced by
 *    them and by no page the caller can open — the same ownership rule as the
 *    raw-file route, fileAccess.ts) stay behind; a file shared with an open
 *    page, or used by nothing, is copied;
 *  - the content root's `.agent` folder stays behind as a whole for a caller
 *    who cannot administer the space (`skipAgentFolder`) — non-page files too;
 *  - a file out of the index (scan-ignored, taken away by a sync) that a
 *    restriction still closes stays behind for everybody, unless the copy's root
 *    takes that restriction along: without an index row its copy could not be
 *    given a rule;
 *  - dot entries (`.git`, `.github`, any dotfile) are never page content and
 *    never travel in a subtree copy, for anybody. The one exception is an
 *    admin's `.agent` folder, which a copy of the space root carries as before;
 *  - the copy of a page that has a `page_access` row is restricted to `actorId`
 *    alone: owner = whoever made the copy, no grants. Never wider than the
 *    original, and always something the maker can open and re-share on
 *    purpose. The original owner's and grantees' rights are NOT copied: they
 *    may not be members of the destination space at all, and a grant cannot
 *    outlive a membership (pageAccess.setAccess refuses it).
 *    Restrictions are inherited (stage 7), so the same holds for the copy's
 *    ROOT when the page copied is restricted through an ancestor that does
 *    not travel with it and the copy does not land under that ancestor too:
 *    the root copy gets its own row (owner = the maker), and everything
 *    copied below it inherits that. A copy out of a restricted subtree never
 *    lands open; a duplicate next to the original stays under the same
 *    parents and gets no extra row. A page below the root that is closed by a
 *    page that does not travel either (it is out of the index, or claims the
 *    same folder as the root) gets a row the same way.
 *
 * `copyPage`/`duplicatePage` without a scope apply none of the access rules
 * above (no page is left out and no copy is restricted) — for a caller that
 * reads every page by construction (tests, tooling); every route passes one
 * (see server/copyScope.ts).
 */
export interface CopyScope {
  /** Who makes the copy: the sole owner of the copy of every restricted page. */
  actorId: string;
  /** Set for a person's own copy (never a tool's): the copied pages are granted the files their sources showed. */
  grantTo?: User;
  /** Pages of the SOURCE space the caller cannot open. */
  hiddenPageIds: ReadonlySet<string>;
  /** Space-relative paths of the source space's non-page files that only hidden pages use. */
  privateFiles: ReadonlySet<string>;
  /** Leave the source space's `.agent` folder out entirely. */
  skipAgentFolder: boolean;
  /** Whether the caller may edit a page: a copied form keeps the table of its original only then (pairCopiedForms). */
  mayEdit: (entry: PageIndexEntry) => Promise<boolean>;
}

/**
 * The `fs.cp` filter of one subtree copy: true = copy, false = leave this file
 * or folder (and everything inside a folder) behind. `srcDirAbs` itself always
 * passes — it is the page being copied.
 */
async function copyFilter(source: PageIndexEntry, srcDirAbs: string, sourceEntries: PageIndexEntry[], scope?: CopyScope): Promise<(src: string) => Promise<boolean>> {
  const left = new Set<string>(scope?.privateFiles);
  if (scope?.skipAgentFolder) left.add(AGENT_FOLDER);
  if (scope) {
    for (const entry of sourceEntries) {
      if (!scope.hiddenPageIds.has(entry.id)) continue;
      left.add(entry.relPath);
      if (entry.isIndex) {
        // A directory-index page IS its folder: everything in the folder is below it. (The space root's own index page cannot be hidden from someone who is copying it.)
        if (entry.dirPath !== '') left.add(entry.dirPath);
      } else {
        const stem = relPathStem(entry.relPath, entry.kind);
        left.add(entry.dirPath ? `${entry.dirPath}/${stem}` : stem);
      }
    }
  }
  const spaceRootAbs = spaceDir(source.space);
  const { isPageFile, unindexedRestrictedIds } = await import('./fileAccess.js');
  // The folders above an indexed page count too: the walk has to reach it. What an artifact bundle holds has no row of its own.
  const indexed = new Set(sourceEntries.flatMap(({ relPath }) => relPath.split('/').map((_, i, parts) => parts.slice(0, i + 1).join('/'))));
  // The restrictions the copy's root takes along (restrictCopies) cover what is below it.
  const taken = new Set((await query<{ page_id: string }>(restrictionChainSql('$1'), [source.id])).map((rule) => rule.page_id));
  // An attachment is closed by path only by a rule without an index row: most spaces have none, and are not asked per file.
  const leftover = (await query(`SELECT 1 FROM (${restrictedPlacesSql()}) r WHERE r.space_slug = $1 AND NOT r.indexed LIMIT 1`, [source.space])).length > 0;
  const closedOutOfIndex = async (rel: string): Promise<boolean> => {
    if (indexed.has(rel) || indexed.has(artifactBundleOfRel(rel) ?? '') || !(leftover || isPageFile(rel) || /\.mdx?$/i.test(rel))) return false;
    return ((await unindexedRestrictedIds(source.space, rel)) ?? []).some((id) => !taken.has(id));
  };
  return async (src) => {
    if (path.resolve(src) === path.resolve(srcDirAbs)) return true;
    const rel = path.relative(spaceRootAbs, src).split(path.sep).join('/');
    if (path.basename(src).startsWith('.') && !(rel === AGENT_FOLDER && scope?.skipAgentFolder === false)) return false;
    return !left.has(rel) && !(scope && (await closedOutOfIndex(rel)));
  };
}

/**
 * A copy writes files first and learns their ids on the way. Before the first byte, every place a restricted source
 * page (by its own rule or an inherited one) is going to gets a temporary rule, owned by the copier, by path. A copy
 * that completes replaces them with restrictCopies' rules and removes them. Any other scan that meets one of the files,
 * during the copy or after it stopped, gives it a rule of its own in the statement that writes its index row
 * (upsertPagesIndexRow), so no half of a copy is ever open. A rule is given to a page once (`given_to`): what its owner
 * then decides stays.
 *
 * A rule's id is `copying-<copy>-<n>`. While the copy runs it holds a PostgreSQL session lock named after `<copy>`
 * (lockCopy): every pod sees it, and it goes away with its holder. A rule nobody holds is a stopped copy's.
 */
const COPY_RULE = 'copying-';
/** `<copy>` of the rule id in column `page_id`. */
const COPY_OF = `split_part(page_id, '-', 2)`;
const copyLockKey = (copy: string): string => `hashtextextended('folio:copy:' || ${copy} || ':' || COALESCE(current_schema(), ''), 0)`;

/** Marks the copy `copy` as running until the returned function is called (or this process dies). */
export async function lockCopy(copy: string): Promise<() => Promise<void>> {
  const client = newListenClient();
  client.on('error', () => undefined);
  await client.connect();
  // Closing the session releases the lock.
  const release = (): Promise<void> => client.end().catch(() => undefined);
  try {
    await client.query(`SELECT pg_advisory_lock(${copyLockKey('$1::text')})`, [copy]);
  } catch (err) {
    await release();
    throw err;
  }
  return release;
}

/** The temporary rules of `space` whose copy is not running any more. */
async function deadCopyRules(space: string): Promise<Array<{ page_id: string; owner_id: string; last_path: string }>> {
  const copies = await query<{ copy: string }>(`SELECT DISTINCT ${COPY_OF} AS copy FROM page_access WHERE space_slug = $1 AND starts_with(page_id, $2)`, [space, COPY_RULE]);
  if (copies.length === 0) return [];
  return withTransaction(async (client) => {
    const dead: string[] = [];
    for (const { copy } of copies) {
      // Shared: two readers never take each other for a running copy.
      const { rows } = await client.query<{ ok: boolean }>(`SELECT pg_try_advisory_xact_lock_shared(${copyLockKey('$1::text')}) AS ok`, [copy]);
      if (rows[0]?.ok) dead.push(copy);
    }
    // Read after the locks: a copy that finished meanwhile has removed its rules.
    const { rows } = await client.query<{ page_id: string; owner_id: string; last_path: string }>(
      `SELECT page_id, owner_id, last_path FROM page_access
        WHERE space_slug = $1 AND starts_with(page_id, $2) AND ${COPY_OF} = ANY($3::text[]) AND last_path IS NOT NULL`,
      [space, COPY_RULE, dead],
    );
    return rows;
  });
}

async function holdCopyRules(
  toSpace: string,
  places: ReadonlyArray<{ source: PageIndexEntry; path: string }>,
  actorId: string,
): Promise<{ ids: string[]; release: () => Promise<void> }> {
  const none = { ids: [], release: async () => {} };
  if (places.length === 0) return none;
  const closed = await query<{ id: string }>(closedPagesSql({ space: '$1' }), [places[0].source.space]);
  const restricted = new Set(closed.map((row) => row.id));
  const held = places.filter((place) => restricted.has(place.source.id));
  if (held.length === 0) return none;
  const copy = ulid();
  const ids = held.map((_, n) => `${COPY_RULE}${copy}-${n}`);
  const release = await lockCopy(copy);
  try {
    await query(
      `INSERT INTO page_access (page_id, owner_id, space_slug, last_path)
       SELECT m.id, $3::uuid, $4, m.path FROM unnest($1::text[], $2::text[]) AS m(id, path)`,
      [ids, held.map((place) => place.path), actorId, toSpace],
    );
  } catch (err) {
    await release();
    throw err;
  }
  return { ids, release };
}

/**
 * Gives the pages of `space` that are at a place a copy closed, and have not had it, the rule of that place. Those of a
 * running copy count too. The lock does not say that a copy will finish: a frozen pod keeps its session, and the lock,
 * after another has taken over.
 */
async function giveCopyRules(space: string): Promise<void> {
  await query(
    `WITH held AS (
       SELECT a.page_id AS rule, a.owner_id, p.id, p.path FROM page_access a JOIN pages_index p ON p.space_slug = a.space_slug AND p.path = a.last_path
        WHERE a.space_slug = $1 AND starts_with(a.page_id, $2) AND a.given_to IS DISTINCT FROM p.id),
     rule AS (
       INSERT INTO page_access (page_id, owner_id, space_slug, last_path) SELECT DISTINCT ON (id) id, owner_id, $1, path FROM held ORDER BY id, rule
       ON CONFLICT (page_id) DO NOTHING)
     UPDATE page_access a SET given_to = held.id FROM held WHERE a.page_id = held.rule`,
    [space, COPY_RULE],
  );
}

/**
 * Drops a stopped copy's rules that are done with: no file is at the path (so a page made there later is not the
 * copier's), or its page is indexed and carries a rule under its own id, or has had this one.
 */
async function sweepCopyRules(space: string): Promise<void> {
  const dead = await deadCopyRules(space);
  if (dead.length === 0) return;
  // While a sync has files set aside, their absence says nothing.
  const { readyToScan } = await import('./gitRestricted.js');
  const settled = await readyToScan(space);
  const gone: string[] = [];
  for (const row of dead) {
    // Only a confirmed absence: an unreadable path keeps its rule.
    const absent = await spaceFs.lstat(path.join(spaceDir(space), row.last_path)).then(
      () => false,
      (err: NodeJS.ErrnoException) => {
        rethrowRefusal(err);
        return err.code === 'ENOENT' || err.code === 'ENOTDIR';
      },
    );
    if (settled && absent) gone.push(row.page_id);
  }
  await query(
    `DELETE FROM page_access a
      WHERE a.page_id = ANY($1::text[])
        AND (a.page_id = ANY($2::text[])
             OR EXISTS (SELECT 1 FROM pages_index p WHERE p.space_slug = $3 AND p.path = a.last_path AND p.id = a.given_to)
             OR EXISTS (SELECT 1 FROM pages_index p JOIN page_access b ON b.page_id = p.id WHERE p.space_slug = $3 AND p.path = a.last_path))`,
    [dead.map((row) => row.page_id), gone, space],
  );
}
// Before anything is created under a lock, so that a new file never meets the rule of a file that was not written.
onSpaceLocked(sweepCopyRules);

/** Closes the new page `pageId` at `path` to everybody but `actorId`, if `sourceId`, which its content is from, is under a restriction that does not cover that place too. */
async function carryRestrictions(sourceId: string, pageId: string, actorId: string, toSpace: string, relPath: string): Promise<void> {
  await query(
    `INSERT INTO page_access (page_id, owner_id, space_slug, last_path)
     SELECT $1, $2::uuid, $4, $5
      WHERE EXISTS (SELECT 1 FROM (${restrictionChainSql('$3')}) r
                     WHERE NOT (r.space_slug = $4 AND r.prefix IS NOT NULL AND starts_with($5, r.prefix)))
     ON CONFLICT (page_id) DO NOTHING`,
    [pageId, actorId, sourceId, toSpace, relPath],
  );
}

/**
 * Gives every copied page that has a `page_access` row, or is closed by one that
 * neither travels nor covers the root, its own row in the
 * copy, owned by `actorId` and with no grants (see CopyScope). Run BEFORE the
 * destination is scanned, so that a copy is closed from its first index row.
 */
async function restrictCopies(
  sourceEntries: PageIndexEntry[],
  copied: Array<{ sourceAbs: string; copyId: string }>,
  actorId: string,
  toSpace: string,
  root: { sourceId: string; copyId: string; path: string },
): Promise<void> {
  // Restricted through an ancestor the copy is not under (a duplicate next to the original keeps its parents and
  // needs nothing): the copy's root takes the restriction along (see CopyScope).
  await carryRestrictions(root.sourceId, root.copyId, actorId, toSpace, root.path);
  const idByAbs = new Map(sourceEntries.map((e) => [e.absPath, e.id]));
  const sourceIds: string[] = [];
  const copyIds: string[] = [];
  for (const { sourceAbs, copyId } of copied) {
    const sourceId = idByAbs.get(sourceAbs);
    if (!sourceId) continue;
    sourceIds.push(sourceId);
    copyIds.push(copyId);
  }
  if (sourceIds.length === 0) return;
  await query(
    `WITH stays AS MATERIALIZED (
       SELECT r.space_slug, r.prefix FROM (${restrictedPlacesSql()}) r
        WHERE r.space_slug = (SELECT x.space_slug FROM pages_index x WHERE x.id = $5) AND r.prefix IS NOT NULL
          AND r.page_id <> ALL($1::text[]) AND r.page_id NOT IN (SELECT c.page_id FROM (${restrictionChainSql('$5')}) c)
     )
     INSERT INTO page_access (page_id, owner_id, space_slug)
     SELECT m.copy_id, $3::uuid, $4
       FROM unnest($1::text[], $2::text[]) AS m(source_id, copy_id)
       LEFT JOIN pages_index s ON s.id = m.source_id
      WHERE EXISTS (SELECT 1 FROM page_access a WHERE a.page_id = m.source_id)
         OR EXISTS (SELECT 1 FROM stays WHERE stays.space_slug = s.space_slug AND starts_with(s.path, stays.prefix))
     ON CONFLICT (page_id) DO NOTHING`,
    [sourceIds, copyIds, actorId, toSpace, root.sourceId],
  );
}

/** The copies restrictCopies has dealt with, for the copy's own scan: a page closed by the one above needs no rule of its own. */
const ruledCopies = (copied: CopiedSubtree['copied'], scope: CopyScope | undefined): ReadonlySet<string> | undefined => (scope ? new Set(copied.map((c) => c.copyId)) : undefined);

interface CopiedSubtree {
  /** The fresh id of the file named by `rootFileAbsInSrc`, or '' when none was. */
  rootId: string;
  /** Every page file the sweep gave a fresh id: where it came from, where it is now, and the id it got. */
  copied: Array<{ sourceAbs: string; copyAbs: string; copyId: string }>;
}

/**
 * Gives every copied form its table. The path in the file is one of the source, and names in the copy whatever happens to
 * be there, writable for the copier or not. So a form gets the copy of its table when that came along, within the space
 * the original if the copier may edit that, and otherwise none: no id, and a path in its own folder.
 */
async function pairCopiedForms(fromSpace: string, toSpace: string, copied: CopiedSubtree['copied'], scope: CopyScope | undefined): Promise<void> {
  const rel = (space: string, abs: string): string => path.relative(spaceDir(space), abs).split(path.sep).join('/');
  const copies = new Map(copied.map((c) => [c.sourceAbs, { id: c.copyId, relPath: rel(toSpace, c.copyAbs) }]));
  for (const { sourceAbs, copyAbs } of copied) {
    if (pageFileKind(path.basename(copyAbs)) !== 'form') continue;
    const raw = await spaceFs.readRepoTextFile(copyAbs);
    const form = parseFormFile(raw);
    if (isFormParseError(form)) continue;
    const sourceId = await getEntryIdByExactPath(fromSpace, rel(fromSpace, sourceAbs));
    const table = sourceId ? await resolvePairedTableEntry(await requireEntry(sourceId), form.table, { tableId: form.tableId }) : undefined;
    const stays = table && toSpace === fromSpace && (!scope || (await scope.mayEdit(table)));
    const own = rel(toSpace, copyAbs).slice(0, -'.form.md'.length);
    const next = (table && copies.get(table.absPath)) ?? (stays ? table : { id: undefined, relPath: `${own}/${path.posix.basename(own)}.table.md` });
    const { order, icon } = matter(raw).data;
    await writeFileAtomic(copyAbs, withTablePageFields(serializeFormFile({ ...form, table: next.relPath, tableId: next.id }), numericOrder(order), validStringField(icon), raw));
  }
}

/** Copies a whole page subdirectory (minus what `keep` refuses), then sweeps every page file underneath it (recursively) to a fresh id — assets and other non-page files ride along untouched. Used both for a directory-index page's whole subtree and for a leaf page's `X/` children directory. */
/** The property sidecars of the pages a subtree copy took (`copied`), copied next to the copies. */
async function copySubtreeSidecars(fromSpace: string, srcDirAbs: string, toSpace: string, destDirAbs: string, copied: CopiedSubtree['copied']): Promise<void> {
  const fromRoot = spaceDir(fromSpace);
  const toRoot = spaceDir(toSpace);
  const rel = (root: string, abs: string) => path.relative(root, abs).split(path.sep).join('/');
  for (const item of copied) {
    if (!pageFileKind(path.basename(item.sourceAbs)) || !propsSidecar.usesSidecar(pageFileKind(path.basename(item.sourceAbs))!)) continue;
    const inside = path.relative(srcDirAbs, item.sourceAbs);
    await propsSidecar.copySidecar(fromRoot, rel(fromRoot, item.sourceAbs), toRoot, rel(toRoot, path.join(destDirAbs, inside)));
  }
}

async function copySubtreeAssigningFreshIds(
  toSpace: string,
  srcDirAbs: string,
  destDirAbs: string,
  keep: (src: string) => Promise<boolean>,
  rootFileAbsInSrc?: string,
  rootOverrideContent?: string,
): Promise<CopiedSubtree> {
  await spaceFs.copyRepoPath(srcDirAbs, destDirAbs, { filter: keep });
  const rootRel = rootFileAbsInSrc ? path.relative(srcDirAbs, rootFileAbsInSrc) : undefined;
  let rootId = '';
  const copied: CopiedSubtree['copied'] = [];

  async function walk(dirAbs: string): Promise<void> {
    const items = await spaceFs.readdir(dirAbs, { withFileTypes: true });
    for (const item of items) {
      const abs = path.join(dirAbs, item.name);
      if (item.isDirectory() && isArtifactDirName(item.name)) {
        // An artifact bundle is ONE page: a fresh id by claim, nothing inside it is a page.
        const newId = ulid();
        copied.push({ sourceAbs: path.join(srcDirAbs, path.relative(destDirAbs, abs)), copyAbs: abs, copyId: newId });
        claimPageId(abs, newId);
        continue;
      }
      if (item.isDirectory()) {
        await walk(abs);
        continue;
      }
      if (!item.isFile()) continue;
      const kind = pageFileKind(item.name);
      if (!kind) continue;
      const isRootFile = rootRel !== undefined && path.relative(destDirAbs, abs) === rootRel;
      const newId = ulid();
      if (isRootFile) rootId = newId;
      copied.push({ sourceAbs: path.join(srcDirAbs, path.relative(destDirAbs, abs)), copyAbs: abs, copyId: newId });
      await rewritePageFileId(toSpace, abs, kind, newId, { keepOrder: !isRootFile, overrideContent: isRootFile ? rootOverrideContent : undefined });
    }
  }
  await walk(destDirAbs);
  return { rootId, copied };
}

/**
 * Copies one page into another directory (possibly in another space).
 * Content and presentation metadata are preserved, while identity is
 * intentionally fresh so the derived global index never sees two files
 * with the same page id.
 *
 * `includeChildren` (default true, spec 03.09.2026): a directory-index page
 * (`entry.isIndex`) brings its ENTIRE containing directory along, recreated
 * under a freshly-chosen unique directory name; a leaf page `X.md` brings
 * its sibling children directory `X/` along too, if one exists (the same
 * file-claims-a-same-named-directory shape getTree/getSubtree already read
 * via their local `childDirOf`/claimedDirs — reimplemented here as a plain
 * on-disk directory-existence check, since this only needs to know whether
 * `X/` exists, not render a tree). Every copied page file gets its own
 * fresh id; `false` reproduces the old single-file-only behavior exactly.
 *
 * `scope` (see CopyScope) says what the person asking may not take along —
 * pages page access hides from them, files only those pages use, the `.agent`
 * folder — and who owns the restricted copies; leave it out only for a caller
 * that reads everything.
 */
export async function copyPage(
  id: string,
  toSpace: string,
  toParentPathRaw: string,
  liveContent?: string,
  includeChildren = true,
  scope?: CopyScope,
): Promise<PageMeta> {
  return (await copyPageInternal(id, toSpace, toParentPathRaw, liveContent, includeChildren, scope)).meta;
}

/** copyPage, also saying which ids it gave out (the root's and every page of the subtree), and taking the name the copy's file/directory is built from (`stemTitle`, default: the source's title). */
async function copyPageInternal(
  id: string,
  toSpace: string,
  toParentPathRaw: string,
  liveContent?: string,
  includeChildren = true,
  scope?: CopyScope,
  stemTitle?: string,
): Promise<{ meta: PageMeta; copiedIds: string[] }> {
  const first = await requireEntry(id);
  // The routes have refused a page the caller cannot open before they get here; this keeps the rule true for any other caller.
  if (scope?.hiddenPageIds.has(first.id)) throw forbidden('this page is not available to you');
  if (!(await spaceExists(toSpace))) throw notFound('space');

  const releases: Array<() => Promise<void>> = [];
  return withSpaceLock(toSpace, async () => {
    const left = await mergeIsLeft(first.space);
    if (toSpace === first.space ? left : await mergeIsLeft(toSpace)) await requireIndexable(toSpace, normalizePageParentDir(toParentPathRaw));
    // Read here: the lock may have waited out a merge, and the access rules of the copy follow what is copied.
    const source = await requireEntry(id);
    if (left) {
      const below = path.join(path.dirname(source.absPath), relPathStem(source.relPath, source.kind));
      const whole = source.isIndex && includeChildren;
      await requireNoMergeLeftovers(source.space, whole ? [path.dirname(source.absPath)] : [source.absPath, ...(includeChildren && !source.isIndex && below !== source.absPath && (await isDirectory(below)) ? [below] : [])]);
    }
    const sourceEntries = scope ? await listEntryMetadata(source.space) : [];
    // In another space the old owner means nothing: a file of a restricted or purged owner that does not travel with
    // its owner stays behind.
    if (scope && toSpace !== source.space) {
      const travelling = new Set((await listEntryMetadata(source.space)).filter((e) => e.id === source.id || (includeChildren && isBelow(source, e.relPath))).map((e) => e.id));
      scope = { ...scope, privateFiles: new Set([...scope.privateFiles, ...(await filesThatStayHome(source.space, travelling))]) };
    }
    const filesCopied: CopiedFile[] = [];
    const toParentPath = normalizePageParentDir(toParentPathRaw);
    const destParentDirAbs = path.join(spaceDir(toSpace), toParentPath);
    await mkdirInRepo(destParentDirAbs);

    // Directory-index page + includeChildren: copy the WHOLE directory as a
    // freshly-named subtree, index.md included (with liveContent, if given).
    if (source.isIndex && includeChildren) {
      const srcDirAbs = path.dirname(source.absPath);
      guardNoSelfNesting(srcDirAbs, destParentDirAbs);

      const stem = translitSlug(stemTitle && source.kind !== 'pdf' && source.kind !== 'office' ? stemTitle : copyStemFor(source));
      const uniqueDirRel = await uniqueRelPath(toSpace, toParentPath, stem, '', { withChildren: true }, true);
      const destDirAbs = path.join(spaceDir(toSpace), uniqueDirRel);
      const inCopy = (abs: string): string => `${uniqueDirRel}/${path.relative(srcDirAbs, abs).split(path.sep).join('/')}`;
      const hidden = scope?.hiddenPageIds;
      const holds = scope
        ? await holdCopyRules(toSpace, sourceEntries.filter((e) => e.absPath.startsWith(srcDirAbs + path.sep) && !hidden?.has(e.id)).map((e) => ({ source: e, path: inCopy(e.absPath) })), scope.actorId)
        : undefined;
      if (holds) releases.push(holds.release);

      const { rootId: copiedId, copied } = await copySubtreeAssigningFreshIds(
        toSpace,
        srcDirAbs,
        destDirAbs,
        await copyFilter(source, srcDirAbs, sourceEntries, scope),
        source.absPath,
        liveContent,
      );
      await copySubtreeSidecars(source.space, srcDirAbs, toSpace, destDirAbs, copied);
      filesCopied.push(...(await filesInCopy(source.space, srcDirAbs, toSpace, destDirAbs)));
      await pairCopiedForms(source.space, toSpace, copied, scope);
      if (scope) await restrictCopies(sourceEntries, copied, scope.actorId, toSpace, { sourceId: source.id, copyId: copiedId, path: inCopy(source.absPath) });
      await scanPathsOrAll(toSpace, { dirs: [uniqueDirRel], ruled: ruledCopies(copied, scope) }, copiedId);
      await dropRules(holds?.ids ?? []);
      await recordCopiedFiles(source.space, toSpace, copied, filesCopied, scope);
      return { meta: toPageMeta(await requireEntry(copiedId)), copiedIds: copied.map((c) => c.copyId) };
    }

    // Single-file copy (previous behavior, unchanged for includeChildren=false
    // and for any source that isn't a directory-index page).
    const copiedId = ulid();
    const stem = translitSlug(stemTitle && source.kind !== 'pdf' && source.kind !== 'office' ? stemTitle : copyStemFor(source));
    const ext =
      source.kind === 'board'
        ? '.excalidraw.svg'
        : source.kind === 'table'
          ? '.table.md'
          : source.kind === 'form'
            ? '.form.md'
            : source.kind === 'pdf'
              ? '.pdf'
              : source.kind === 'office'
                ? `.${officeFormat(source.relPath)}`
                : source.kind === 'canvas'
                  ? '.canvas'
                : source.kind === 'base'
                  ? '.base'
                : source.kind === 'artifact'
                  ? ARTIFACT_DIR_SUFFIX
                  : docExtOf(source.relPath) || '.md'; // a copy of an `.mdx` page is an `.mdx` page
    const childSrcDirAbs = path.join(path.dirname(source.absPath), relPathStem(source.relPath, source.kind));
    const withChildren = includeChildren && !source.isIndex && (await isDirectory(childSrcDirAbs));
    const relPath = await uniqueRelPath(toSpace, toParentPath, stem, ext, withChildren ? { withChildren } : undefined, true);
    const destAbs = path.join(spaceDir(toSpace), relPath);
    const copied: CopiedSubtree['copied'] = [{ sourceAbs: source.absPath, copyAbs: destAbs, copyId: copiedId }];
    let holds: string[] = [];
    if (scope) {
      const hidden = scope.hiddenPageIds;
      const below = includeChildren && !source.isIndex ? path.join(path.dirname(source.absPath), relPathStem(source.relPath, source.kind)) + path.sep : undefined;
      const destBelow = relPath.slice(0, relPath.length - ext.length);
      const places = sourceEntries
        .filter((e) => below !== undefined && e.absPath.startsWith(below) && !hidden.has(e.id))
        .map((e) => ({ source: e, path: `${destBelow}/${e.absPath.slice(below!.length).split(path.sep).join('/')}` }));
      const held = await holdCopyRules(toSpace, [{ source, path: relPath }, ...places], scope.actorId);
      releases.push(held.release);
      holds = held.ids;
    }

    if (source.kind === 'doc') {
      const body = liveContent ?? (await readFreshDocBody(id));
      // Merged into the SOURCE file's block, so another tool's keys travel with the copy.
      const sourceRaw = await spaceFs.readRepoTextFileOptional(source.absPath);
      const light = isLightFootprintSpace(toSpace);
      if (light) claimPageId(destAbs, copiedId);
      await persistDocFrontmatter(
        destAbs,
        { id: light ? null : copiedId, status: source.explicitStatus, icon: source.icon, cover: source.cover },
        body,
        { raw: sourceRaw },
      );
    } else if (source.kind === 'table') {
      const raw = liveContent ?? (await spaceFs.readRepoTextFile(source.absPath));
      const parsed = parseTableFile(raw);
      if (isTableParseError(parsed)) throw badRequest(`cannot copy an invalid data table: ${parsed.message}`);
      await writeFileAtomic(
        destAbs,
        withTablePageFields(serializeTableFile({ ...parsed, meta: { ...parsed.meta, id: copiedId } }), undefined, source.icon, raw),
      );
    } else if (source.kind === 'form') {
      // The table is set by pairCopiedForms, as in rewritePageFileId.
      const raw = liveContent ?? (await spaceFs.readRepoTextFile(source.absPath));
      const parsed = parseFormFile(raw);
      if (isFormParseError(parsed)) throw badRequest(`cannot copy an invalid form: ${parsed.message}`);
      await writeFileAtomic(
        destAbs,
        withTablePageFields(serializeFormFile({ ...parsed, meta: { ...parsed.meta, id: copiedId } }), undefined, source.icon, raw),
      );
    } else if (source.kind === 'pdf' || source.kind === 'office' || source.kind === 'canvas' || source.kind === 'base') {
      // Bytes copied as they are (see "Binary page files"; a canvas is never written either); the fresh id rides a claim the scan below picks up.
      claimPageId(destAbs, copiedId);
      await spaceFs.copyRepoPath(source.absPath, destAbs);
    } else if (source.kind === 'artifact') {
      // The whole bundle folder, as it is (no symlinks, no dot entries); the id rides a claim like a pdf's.
      claimPageId(destAbs, copiedId);
      await spaceFs.copyRepoPath(source.absPath, destAbs, { filter: bundleCopyFilter(source.absPath) });
    } else {
      const raw = await spaceFs.readRepoTextFile(source.absPath);
      await writeFileAtomic(destAbs, withBoardHeader(raw, copiedId, undefined, source.title, source.icon));
    }

    // A board's / file's properties (its sidecar) travel with the copy.
    if (propsSidecar.usesSidecar(source.kind)) await propsSidecar.copySidecar(spaceDir(source.space), source.relPath, spaceDir(toSpace), relPath);

    // Leaf page + includeChildren: bring the sibling `X/` children directory
    // along too, if the source has one — same fresh-id sweep, order kept.
    let copiedChildDirRel: string | undefined;
    if (withChildren) {
      guardNoSelfNesting(childSrcDirAbs, destParentDirAbs);
      const destStem = relPathStem(relPath, source.kind);
      const destChildDirAbs = path.join(path.dirname(destAbs), destStem);
      const swept = await copySubtreeAssigningFreshIds(toSpace, childSrcDirAbs, destChildDirAbs, await copyFilter(source, childSrcDirAbs, sourceEntries, scope));
      await copySubtreeSidecars(source.space, childSrcDirAbs, toSpace, destChildDirAbs, swept.copied);
      filesCopied.push(...(await filesInCopy(source.space, childSrcDirAbs, toSpace, destChildDirAbs)));
      copied.push(...swept.copied);
      copiedChildDirRel = path.relative(spaceDir(toSpace), destChildDirAbs).split(path.sep).join('/');
    }

    await pairCopiedForms(source.space, toSpace, copied, scope);
    if (scope) await restrictCopies(sourceEntries, copied, scope.actorId, toSpace, { sourceId: source.id, copyId: copiedId, path: relPath });
    await scanPathsOrAll(toSpace, { files: [relPath], dirs: copiedChildDirRel ? [copiedChildDirRel] : [], ruled: ruledCopies(copied, scope) }, copiedId);
    await dropRules(holds);
    await recordCopiedFiles(source.space, toSpace, copied, filesCopied, scope);
    return { meta: toPageMeta(await requireEntry(copiedId)), copiedIds: copied.map((c) => c.copyId) };
  })
    .catch((err) => {
      markSpaceNeedsScan(toSpace);
      throw err;
    })
    .finally(async () => {
      // A copy that failed leaves its temporary rules: the next scan applies them.
      for (const release of releases) await release();
    });
}

/** The folder that holds the child pages of `page` ('' for the space's root page). */
export function childFolderOf(page: Pick<PageIndexEntry, 'isIndex' | 'dirPath' | 'relPath' | 'kind'>): string {
  return page.isIndex ? page.dirPath : `${page.dirPath ? `${page.dirPath}/` : ''}${relPathStem(page.relPath, page.kind)}`;
}

/** Whether the page file at `relPath` is below `page` (its folder). */
function isBelow(page: PageIndexEntry, relPath: string): boolean {
  const folder = childFolderOf(page);
  return folder === '' || relPath.startsWith(`${folder}/`);
}

/** The recorded files a folder copy took: where each was and where it is now. */
async function filesInCopy(fromSpace: string, srcDirAbs: string, toSpace: string, destDirAbs: string): Promise<CopiedFile[]> {
  const rel = (space: string, abs: string) => path.relative(spaceDir(space), abs).split(path.sep).join('/');
  const fromDir = rel(fromSpace, srcDirAbs);
  const toDir = rel(toSpace, destDirAbs);
  const rows = await query<{ path: string }>('SELECT path FROM page_files WHERE space_slug = $1 AND left(path, length($2)) = $2', [fromSpace, fromDir ? `${fromDir}/` : '']);
  const copied: CopiedFile[] = [];
  for (const row of rows) {
    const to = `${toDir ? `${toDir}/` : ''}${row.path.slice(fromDir ? fromDir.length + 1 : 0)}`;
    if (await spaceFs.stat(path.join(spaceDir(toSpace), to)).then((s) => s.isFile(), unlessRefused(false))) copied.push({ from: row.path, to });
  }
  return copied;
}

/** The records and grants of a copy (fileLifecycle.recordCopies): which page each copy was made from is read off its file. */
async function recordCopiedFiles(fromSpace: string, toSpace: string, copied: CopiedSubtree['copied'], files: readonly CopiedFile[], scope: CopyScope | undefined): Promise<void> {
  const sources = new Map((await listEntryMetadata(fromSpace)).map((e) => [e.absPath, e.id]));
  const pages = copied.map((c) => ({ sourceId: sources.get(c.sourceAbs), copyId: c.copyId }));
  await recordCopies(fromSpace, toSpace, pages, files, scope?.grantTo);
  await adoptAfterChange(toSpace, { keepPublished: true });
  await markRestrictedOwners(toSpace);
}

async function dropRules(pageIds: string[]): Promise<void> {
  if (pageIds.length > 0) await query('DELETE FROM page_access WHERE page_id = ANY($1::text[])', [pageIds]);
}

/** scanPaths for a write that created the page `expectId`; when the scoped pass left it out of the index, the whole space is scanned after all. */
async function scanPathsOrAll(space: string, scope: ScanScope, expectId: string): Promise<void> {
  await scanPaths(space, scope);
  if (!(await getEntry(expectId))) await scanSpace(space);
}

/**
 * "Duplicate" (the owner, 01.10.2026): the page copied NEXT TO ITSELF, its
 * whole subtree along with it — `copyPage` with nothing left to choose. The
 * parent is the directory the page is listed in: its own directory for a leaf
 * `X.md`, the one above for a directory-index page (whose own directory IS the
 * page).
 *
 * `title`, when given, becomes the title of the copy's root page — two rows
 * with the same name side by side would be indistinguishable, so the caller
 * (who knows the reader's language) names it "X (copy)". Children keep their
 * titles. A file page (pdf/office) has no title apart from its filename, and
 * `copyPage` has already given that a unique name.
 */
/** The directory a duplicate of `entry` lands in — the one `entry` itself is listed in. */
export function duplicateParentPath(entry: PageIndexEntry): string {
  // The root page's directory is the space itself: there is no "next to it".
  if (entry.isIndex && entry.dirPath === '') throw badRequest('the space root cannot be duplicated');
  return entry.isIndex ? posixParent(entry.dirPath) : entry.dirPath;
}

export async function duplicatePage(id: string, liveContent?: string, title?: string, scope?: CopyScope): Promise<PageMeta> {
  requireStorableText(title, 'title');
  const source = await requireEntry(id);
  const copied = await copyPage(id, source.space, duplicateParentPath(source), liveContent, true, scope);
  return retitleCopy(copied, title);
}

/** Gives a fresh copy's root page the title `title` (when it has one and differs); a file page (pdf/office/canvas/base) is named by its file. */
async function retitleCopy(copied: PageMeta, title?: string): Promise<PageMeta> {
  const clean = title?.trim();
  if (!clean || clean === copied.title) return copied;
  if (copied.kind === 'doc') return renameDocDirect(copied.id, clean);
  if (copied.kind === 'table') return renameTableFile(copied.id, clean);
  // The form alone: its table may still be the ORIGINAL's (pairCopiedForms),
  // which must not be renamed after a copy of its form.
  if (copied.kind === 'form') return renameFormDirect(copied.id, clean);
  if (copied.kind === 'board') return setBoardTitle(copied.id, clean);
  return copied;
}

/**
 * "New page from a template": the template (any kind, its subpages along)
 * copied under `parentPath`, then {{date}}/{{author}}/{{title}} filled in
 * every copied document. {{title}} is the new root's title — `title`, or the
 * template's own. The copy's file name is built from that title too. The copies
 * have no live editing room yet, so their files are rewritten directly.
 */
export async function createFromTemplate(
  templateId: string,
  space: string,
  parentPath: string,
  opts: { title?: string; author: string; liveContent?: string; scope?: CopyScope },
): Promise<PageMeta> {
  requireStorableText(opts.title, 'title');
  const template = await requireEntry(templateId);
  if (template.space !== space || !isUnderTemplates(template.relPath)) throw badRequest('not a template of this space');
  if (isUnderTemplates(normalizeDirParam(parentPath))) throw badRequest('a page cannot be created inside the templates folder');
  // Flattened before {{title}} substitution: a line break would put the rest of the title in the body.
  const finalTitle = singleLine(opts.title ?? '').trim() || template.title;
  const { meta, copiedIds } = await copyPageInternal(templateId, space, parentPath, opts.liveContent, true, opts.scope, finalTitle);

  const vars = { date: todayDateStamp(), author: opts.author, title: finalTitle };
  for (const copyId of copiedIds) {
    const entry = await getEntry(copyId);
    if (!entry || entry.kind !== 'doc') continue;
    const body = await readFreshDocBody(copyId);
    const filled = substituteTemplate(body, vars);
    if (filled === body) continue;
    await withDocFileLock(copyId, async () => {
      await persistDocFrontmatter(entry.absPath, { id: docFileId(entry.space, entry.id), order: entry.explicitOrder, status: entry.explicitStatus, icon: entry.icon, cover: entry.cover }, filled);
    });
    await patchEntryContent(entry, filled);
  }
  return retitleCopy(toPageMeta(await requireEntry(meta.id)), finalTitle);
}

/**
 * "Use as template": the page copied into the space's `_templates/` folder,
 * keeping its title (and, with `includeChildren`, its subpages). The space's
 * root page cannot be one, and a template is not made a template twice.
 */
export async function makeTemplate(id: string, opts: { includeChildren?: boolean; liveContent?: string; scope?: CopyScope; title?: string } = {}): Promise<PageMeta> {
  requireStorableText(opts.title, 'title');
  const source = await requireEntry(id);
  if (isUnderTemplates(source.relPath)) throw badRequest('this page is already a template');
  if (source.isIndex && source.dirPath === '') throw badRequest('the space root cannot be a template');
  const title = opts.title?.trim() || undefined;
  const { meta } = await copyPageInternal(id, source.space, TEMPLATES_DIR_NAME, opts.liveContent, opts.includeChildren ?? true, opts.scope, title);
  return retitleCopy(meta, title);
}

// ---------------------------------------------------------------------------
// Slug rename (round 22): POST /api/pages/:id/slug. Purely the mechanical
// half — validate, `spaceFs.rename` the file (or, for a directory-index page,
// its whole containing directory — every nested page moves with it, same as
// movePage already does for an index page), and reindex. Deliberately knows
// nothing about backlinks/Yjs/git commits: those need collab.ts's live-doc
// awareness (collab.renamePageSlug composes this with links.ts and gitSync,
// avoiding a storage.ts -> collab.ts import cycle).
// ---------------------------------------------------------------------------

export const SLUG_PATTERN = /^[a-z0-9][a-z0-9-]*$/;
export const MAX_SLUG_LENGTH = 64;

export interface SlugRenameMove {
  id: string;
  oldRelPath: string;
  newRelPath: string;
  /**
   * Every page that linked to THIS id before the rename touched anything —
   * captured before spaceFs.rename/scanSpace run, not after. Necessary, not just
   * cautious: scanSpace's re-read of some OTHER, unrelated page whose cached
   * (mtime, size) happens to already be stale (e.g. a body write that never
   * itself triggered a rescan) can land, in the SAME scan pass, after this
   * page's own row has already been updated to its NEW path — at which
   * point the link resolution (indexV2) can no longer resolve the OLD path and would
   * mark that link 'unresolved' before anyone gets a chance to read it as
   * a backlink. Reading backlinks up front, before either rename or scan,
   * sidesteps that ordering race entirely.
   */
  backlinks: PageMeta[];
}
export interface SlugRenameResult {
  meta: PageMeta;
  /**
   * Every (old relPath -> new relPath) pair this rename actually produced —
   * just the one page for a leaf rename, or the index page PLUS every page
   * nested under it for a directory rename (its whole subtree moves
   * together). Empty when the requested slug was already the current one
   * (a no-op). Ids never change; only paths do — callers use this to find
   * and fix up every INCOMING link across the space.
   */
  moved: SlugRenameMove[];
}

/** Validates a slug in isolation — exported so the route's own zod schema and this function's authoritative check share one definition. */
export function validateSlug(rawSlug: string): string {
  const slug = rawSlug.trim();
  if (!SLUG_PATTERN.test(slug) || slug.length > MAX_SLUG_LENGTH) {
    throw badRequest(`slug must match ${SLUG_PATTERN.source} and be at most ${MAX_SLUG_LENGTH} characters`);
  }
  return slug;
}

/**
 * Kinds whose title IS the file name, as in Obsidian (owner, 16.10.2026): an
 * Obsidian canvas / base is renamed to any valid file name ("My tasks", non-Latin letters too), not
 * to a lowercase-ASCII slug. The extension stays.
 */
export function isFreeNameKind(kind: PageKind): boolean {
  return kind === 'canvas' || kind === 'base';
}

/** What no file name may hold (Obsidian's own rule for a file name) plus control characters. */
const FILE_NAME_FORBIDDEN_RE = /[/\\:*?"<>|\u0000-\u001f\u007f]/;
/** The longest name (bytes, extension excluded) accepted — most filesystems stop at 255 for the whole name. */
export const FILE_NAME_MAX_BYTES = 200;

/**
 * The file stem a canvas / base is renamed to: Unicode and spaces kept (NFC),
 * trimmed, the extension it already has dropped when typed. Refused (400) when
 * empty, starting with a dot, ending with a dot, holding `/ \ : * ? " < > |` or
 * a control character, or too long.
 */
export function normalizeFreeFileName(raw: string, ext: string): string {
  let stem = raw.normalize('NFC').trim();
  if (stem.toLowerCase().endsWith(ext.toLowerCase())) stem = stem.slice(0, -ext.length).trim();
  if (!stem) throw badRequest('the name must not be empty');
  if (stem.startsWith('.')) throw badRequest('the name must not start with a dot');
  if (stem.endsWith('.')) throw badRequest('the name must not end with a dot');
  if (FILE_NAME_FORBIDDEN_RE.test(stem)) throw badRequest('the name must not contain / \\ : * ? " < > | or control characters');
  if (Buffer.byteLength(stem, 'utf8') > FILE_NAME_MAX_BYTES) throw badRequest(`the name is too long (at most ${FILE_NAME_MAX_BYTES} bytes)`);
  return stem;
}

export async function renamePageSlug(id: string, rawSlug: string): Promise<SlugRenameResult> {
  // Pre-lock read only for the space and input checks; the entry is re-read inside the lock (see movePageTracked).
  const stale = await requireEntry(id);
  const free = isFreeNameKind(stale.kind);
  const slug = free ? normalizeFreeFileName(rawSlug, stale.kind === 'canvas' ? '.canvas' : '.base') : validateSlug(rawSlug);
  if (stale.isIndex && stale.dirPath === '') throw badRequest('cannot change the slug of the space root');

  return withSpaceLock(stale.space, async () => {
    const entry = await requireEntry(id);
    if (entry.space !== stale.space) throw notFound('page');
    if (entry.isIndex && entry.dirPath === '') throw badRequest('cannot change the slug of the space root');
    await requireFolderStaysClosed(entry);
    const left = await mergeIsLeft(entry.space);
    const space = entry.space;
    let srcAbs: string;
    let destAbs: string;
    let oldRelPath: string;
    let newRelPath: string;
    // Set for a directory-index rename, OR for a leaf rename whose page has a
    // shape-(2) same-named children directory (X.md + X/) — either way it
    // drives the "every nested page also moved" sweep below. undefined only
    // for a leaf rename with no children directory, which affects just the
    // one file.
    let oldDirForDescendants: string | undefined;
    let newDirForDescendants: string | undefined;
    // Set only for a leaf rename with a shape-(2) children directory — that
    // directory must be renamed along with the file so it stays same-named.
    let childDirSrcAbs: string | undefined;
    let childDirDestAbs: string | undefined;

    // Source and destination of the rename, each with its children folder.
    const holder = path.dirname(entry.isIndex ? path.dirname(entry.absPath) : entry.absPath);
    const stemNow = entry.isIndex ? path.basename(path.dirname(entry.absPath)) : relPathStem(entry.relPath, entry.kind);
    const suffix = entry.isIndex ? '' : path.basename(entry.absPath).slice(stemNow.length);
    const touched = [stemNow, slug].flatMap((stem) => [path.join(holder, stem), path.join(holder, `${stem}${suffix}`)]);
    if (await finishRestoresBefore(entry.space, touched)) await requireEntry(id);

    if (entry.isIndex) {
      const oldDirAbs = path.dirname(entry.absPath);
      const parentAbs = path.dirname(oldDirAbs);
      destAbs = path.join(parentAbs, slug);
      srcAbs = oldDirAbs;
      const basename = path.basename(entry.absPath); // "index.md" or "README.md"
      const parentRel = posixParent(entry.dirPath);
      const newDirRel = parentRel ? `${parentRel}/${slug}` : slug;
      oldRelPath = entry.relPath;
      newRelPath = `${newDirRel}/${basename}`;
      oldDirForDescendants = entry.dirPath;
      newDirForDescendants = newDirRel;
    } else {
      const ext =
        entry.kind === 'board'
          ? '.excalidraw.svg'
          : entry.kind === 'table'
            ? '.table.md'
            : entry.kind === 'form'
              ? '.form.md'
              : entry.kind === 'pdf'
                ? '.pdf'
                : entry.kind === 'office'
                  ? `.${officeFormat(entry.relPath)}`
                  : entry.kind === 'canvas'
                  ? '.canvas'
                  : entry.kind === 'base'
                    ? '.base'
                    : entry.kind === 'artifact'
                      ? ARTIFACT_DIR_SUFFIX
                      : docExtOf(entry.relPath) || '.md'; // a renamed `.mdx` page stays `.mdx`
      srcAbs = entry.absPath;
      destAbs = path.join(path.dirname(entry.absPath), `${slug}${ext}`);
      oldRelPath = entry.relPath;
      newRelPath = entry.dirPath ? `${entry.dirPath}/${slug}${ext}` : `${slug}${ext}`;

      // Shape (2): X.md + X/ — same stem rule movePage's own non-index branch
      // uses (relPathStem), so a rename never drifts the two out of sync.
      const stem = relPathStem(entry.relPath, entry.kind);
      const oldChildDirAbs = path.join(path.dirname(entry.absPath), stem);
      if ((await isDirectory(oldChildDirAbs)) && !(await folderStaysBehind(entry, entry.dirPath ? `${entry.dirPath}/${stem}` : stem))) {
        childDirSrcAbs = oldChildDirAbs;
        childDirDestAbs = path.join(path.dirname(entry.absPath), slug);
        oldDirForDescendants = entry.dirPath ? `${entry.dirPath}/${stem}` : stem;
        newDirForDescendants = entry.dirPath ? `${entry.dirPath}/${slug}` : slug;
      }
    }

    if (srcAbs === destAbs) return { meta: toPageMeta(entry), moved: [] }; // renaming to the same slug: no-op
    // A change of letter case only ("tasks" -> "Tasks") on a case-insensitive filesystem: the destination IS the source.
    const sameFile = srcAbs.toLowerCase() === destAbs.toLowerCase() && (await isSameFile(srcAbs, destAbs));
    if (!sameFile && (await pathExists(destAbs))) {
      throw conflict(free ? `a file named "${path.basename(destAbs)}" already exists in this folder` : 'a page already exists with this slug at this location');
    }
    if (((entry.isIndex && !sameFile) || childDirDestAbs) && (await landsOnTakenFolder(entry, newRelPath))) throw conflict('a page already exists with this slug at this location');

    // Snapshot every page nested under the directory BEFORE renaming it, so we know
    // every id+oldRelPath that's about to move once spaceFs.rename relocates the whole subtree.
    const descendantsBefore =
      oldDirForDescendants !== undefined
        ? (await listEntryMetadata(space)).filter((e) => e.id !== id && (e.dirPath === oldDirForDescendants || e.dirPath.startsWith(`${oldDirForDescendants}/`)))
        : [];

    // Backlinks captured BEFORE spaceFs.rename/scanSpace — see SlugRenameMove.backlinks's doc
    // comment for why doing this after would be a race, not just extra caution.
    const backlinksById = new Map<string, PageMeta[]>();
    backlinksById.set(id, await links.getBacklinks(id));
    for (const desc of descendantsBefore) backlinksById.set(desc.id, await links.getBacklinks(desc.id));

    const moves: Array<readonly [string, string]> = [[srcAbs, destAbs], ...(childDirSrcAbs && childDirDestAbs ? [[childDirSrcAbs, childDirDestAbs] as const] : [])];
    if (left) await prepareMoveOverLeftMerge(space, moves);
    await mkdirInRepo(path.dirname(destAbs));
    await renameWithRecords(srcAbs, destAbs).catch((err: NodeJS.ErrnoException) => {
      if (err.code === 'ENOENT') throw conflict('the page was moved or deleted meanwhile, reload and try again');
      throw err;
    });
    if (childDirSrcAbs && childDirDestAbs) {
      try {
        await renameWithRecords(childDirSrcAbs, childDirDestAbs);
      } catch (err) {
        // Two renames are not atomic — restore the file before rethrowing so
        // a partial rename never lands on disk.
        await renameWithRecords(destAbs, srcAbs);
        throw err;
      }
    }
    markSpaceNeedsScan(space);
    await claimIdsForMove(space, srcAbs, destAbs);
    if (childDirSrcAbs && childDirDestAbs) await claimIdsForMove(space, childDirSrcAbs, childDirDestAbs);
    if (entry.isIndex) await moveWaitingRules(space, srcAbs, destAbs);
    else if (childDirSrcAbs && childDirDestAbs) await moveWaitingRules(space, childDirSrcAbs, childDirDestAbs);
    {
      const spaceAbs = spaceDir(space);
      const rel = (abs: string) => path.relative(spaceAbs, abs).split(path.sep).join('/');
      await followSidecars(space, [
        [rel(srcAbs), rel(destAbs), entry.isIndex],
        ...(childDirSrcAbs && childDirDestAbs ? [[rel(childDirSrcAbs), rel(childDirDestAbs), true] as [string, string, boolean]] : []),
      ]);
    }
    await scanMoved(space, left, moves);

    const moved: SlugRenameMove[] = [{ id, oldRelPath, newRelPath, backlinks: backlinksById.get(id) ?? [] }];
    if (oldDirForDescendants !== undefined && newDirForDescendants !== undefined) {
      for (const desc of descendantsBefore) {
        const suffix = desc.relPath.slice(oldDirForDescendants.length); // keeps the leading '/'
        moved.push({ id: desc.id, oldRelPath: desc.relPath, newRelPath: `${newDirForDescendants}${suffix}`, backlinks: backlinksById.get(desc.id) ?? [] });
      }
    }

    const fresh = await requireEntry(id);
    return { meta: toPageMeta(fresh), moved };
  });
}

// ---------------------------------------------------------------------------
// Deletion -> trash (trash round): deletePage has always MOVED the target
// into data/.trash rather than destroying it; since this round it also
// records what it moved in `trash_items` (db/migrations/018) so the trash
// UI (server/trash/*) can list and restore it.
// ---------------------------------------------------------------------------

/** One page's page-level access rule: a `page_access` row and its `page_access_grants`. */
export interface PageAccessRule {
  ownerId: string;
  grants: Array<{ userId: string; role: 'viewer' | 'editor' }>;
  /** Grants to groups (migration 053); absent in records made before it. */
  groupGrants?: Array<{ groupId: string; role: 'viewer' | 'editor' }>;
  /** The page has the rule because its file carries the id `id` of a restricted page; `pageOnly`: its folder is not closed (migration 092). */
  claimed?: { id: string; pageOnly: boolean };
}

/**
 * What a trash item remembers about one restricted page it carried away. The
 * rule lives in `page_access`, which hangs off the page's index row
 * (ON DELETE CASCADE) — deleting a page drops the row and the rule with it, so
 * the trash keeps the rule and puts it back when the page comes back.
 */
export interface TrashAccessEntry extends PageAccessRule {
  pageId: string;
  /** Space-relative path at deletion time: the fallback match for a file that cannot carry its own id (pdf/office), see RestoredAccess. */
  relPath: string;
  /**
   * Stage 7 (inherited restrictions): set on the entry that records what the
   * deleted ROOT page inherited from restricted ancestors that stay behind —
   * their ids, and as owner/grants the intersection of their rules
   * (intersectAccessRules). A restore applies it only when the page does not
   * land under all of those ancestors again (trash/access.ts).
   */
  inheritedFrom?: string[];
}

/**
 * One rule that lets in nobody the given `levels` (rules that all apply at
 * once) would not: a person keeps a grant only when every level lets them in
 * by name (as its owner or with a grant), a group only when every level has a
 * grant for it, each with the LOWEST role. The owner is the first level owner,
 * from the last level back (the nearest), who every level lets in by name;
 * when there is none, the nearest level's owner (a rule needs one).
 */
export function intersectAccessRules(levels: readonly PageAccessRule[]): PageAccessRule {
  const rank = (role: 'viewer' | 'editor') => (role === 'editor' ? 1 : 0);
  const userRole = (rule: PageAccessRule, userId: string): 'viewer' | 'editor' | undefined =>
    rule.ownerId === userId ? 'editor' : rule.grants.find((grant) => grant.userId === userId)?.role;
  const lowest = (roles: Array<'viewer' | 'editor' | undefined>): 'viewer' | 'editor' | undefined =>
    roles.some((role) => role === undefined) ? undefined : roles.reduce((a, b) => (rank(b!) < rank(a!) ? b : a));
  const people = new Set(levels.flatMap((rule) => [rule.ownerId, ...rule.grants.map((grant) => grant.userId)]));
  const passing = new Map<string, 'viewer' | 'editor'>();
  for (const userId of people) {
    const role = lowest(levels.map((rule) => userRole(rule, userId)));
    if (role) passing.set(userId, role);
  }
  const ownerId = [...levels].reverse().map((rule) => rule.ownerId).find((id) => passing.has(id)) ?? levels[levels.length - 1].ownerId;
  const groups = new Set(levels.flatMap((rule) => (rule.groupGrants ?? []).map((grant) => grant.groupId)));
  const groupGrants: NonNullable<PageAccessRule['groupGrants']> = [];
  for (const groupId of groups) {
    const role = lowest(levels.map((rule) => rule.groupGrants?.find((grant) => grant.groupId === groupId)?.role));
    if (role) groupGrants.push({ groupId, role });
  }
  return {
    ownerId,
    grants: [...passing].filter(([userId]) => userId !== ownerId).map(([userId, role]) => ({ userId, role })),
    ...(groupGrants.length > 0 ? { groupGrants } : {}),
  };
}

/** trash_items.payload of every kind but 'space'; absent `access` = nothing in the item was restricted, or the item is older than this record. */
export interface TrashPagePayload {
  v: 1;
  access?: TrashAccessEntry[];
  /** Light-footprint spaces: the pages the item took along whose id lives only in pages_index (see "Index-only page ids") — claimed back at their restored paths. */
  ids?: TrashIdEntry[];
  /** The ids of all other pages the item took along: what is kept under them is theirs until the item is restored or purged. Absent in items made before this field. */
  pages?: string[];
  /** Those of `pages` that a restriction closed, their own or that of a page above them. */
  closed?: string[];
  /** The property sidecars (propsSidecar.ts) of the boards / files the item took along: page path at deletion time + the file's text — written back at the restored paths. */
  props?: Array<{ path: string; content: string }>;
}

/** One page of a trash item whose id is not stored in its file, with its space-relative path at deletion time. */
export interface TrashIdEntry {
  pageId: string;
  relPath: string;
}

/** trash_items.payload for kind='space' — everything the `DELETE FROM spaces` cascade destroys that files alone can't bring back. Read back by server/trash/service.ts's space restore. */
export interface TrashSpaceSnapshot extends TrashPagePayload {
  /** The file owners of the space (fileLifecycle.ts). */
  files?: FileRecordSnapshot[];
  name: string;
  repoUrl: string | null;
  branch: string;
  rootPath: string;
  visibility: string;
  assetMode: string;
  /** Migration 041; absent in snapshots taken before it. */
  scanIgnore?: string[];
  /** Migration 062; absent in snapshots taken before this field (restored in direct mode). */
  agentWriteMode?: 'direct' | 'review';
  /** Migration 071; absent (or null) in snapshots taken before it and for a space without an override. */
  newPageMode?: 'reading' | 'live' | 'source' | null;
  lightFootprint?: boolean;
  /** Migration 072: the space's journal (null folder = off); absent in snapshots taken before it. */
  journal?: { folder: string | null; template: string | null };
  /** Public-site publish settings (migration 038; indexing/primaryHost: migration 040); absent in snapshots taken before it. */
  publicSettings?: {
    subdomain: string | null;
    domain: string | null;
    allowDownload: boolean;
    allowAssistant: boolean;
    indexing?: boolean;
    primaryHost?: string;
  };
  members: Array<{ userId: string; role: string }>;
  /** Roles of groups in the space (migration 053); absent in snapshots taken before it. */
  groupRoles?: Array<{ groupId: string; role: string }>;
  /** New admin-space deletion moves the complete repo (incl. .git), not only rootPath. */
  fullRepo?: boolean;
}

/**
 * The rules to put back while a restored trash item is indexed (scanSpace's
 * third argument), already checked against who may hold them now. Matched by
 * page id first; `byPath` (the new space-relative path) is the fallback for a
 * pdf/office file, whose id is not stored in the file and may come out
 * different after the move (see "Binary page files"). Each rule is applied
 * to one page at most.
 */
export interface RestoredAccess {
  byId: ReadonlyMap<string, PageAccessRule>;
  byPath: ReadonlyMap<string, PageAccessRule>;
}

/**
 * Writes `rule` for `pageId` on `client`, unless the page already has a rule of its own (then that one stays — a restore never rewrites a live rule).
 * `at` places the rule of a page that is not indexed yet (else the database takes both from the index). True = a row was inserted.
 */
export async function insertPageAccess(client: PoolClient, pageId: string, rule: PageAccessRule, at?: { space: string; path: string }): Promise<boolean> {
  const inserted = await client.query('INSERT INTO page_access (page_id, owner_id, space_slug, last_path, claimed_id, page_only) VALUES ($1, $2, $3, $4, $5, $6) ON CONFLICT (page_id) DO NOTHING', [
    pageId,
    rule.ownerId,
    at?.space ?? null,
    at?.path ?? null,
    rule.claimed?.id ?? null,
    rule.claimed?.pageOnly ?? false,
  ]);
  if (!inserted.rowCount) return false;
  for (const grant of rule.grants) {
    await client.query('INSERT INTO page_access_grants (page_id, user_id, role) VALUES ($1, $2, $3) ON CONFLICT (page_id, user_id) DO NOTHING', [
      pageId,
      grant.userId,
      grant.role,
    ]);
  }
  for (const grant of rule.groupGrants ?? []) {
    await client.query('INSERT INTO page_access_grants (page_id, group_id, role) VALUES ($1, $2, $3) ON CONFLICT (page_id, group_id) DO NOTHING', [
      pageId,
      grant.groupId,
      grant.role,
    ]);
  }
  return true;
}

/**
 * Before content is deleted or moved (`within`: the paths involved; absent = the whole space): finish the restores that
 * placed it, so that the operation finds the pages and their rules. Refused when one cannot be finished. Under the space
 * lock. True = something was settled, and what the caller read before may be out of date.
 */
async function finishRestoresBefore(space: string, within?: readonly string[]): Promise<boolean> {
  const inside = (a: string, b: string) => a === b || a.startsWith(b + path.sep);
  let settled = false;
  for (const row of await restoring.pendingRows(space)) {
    const { item, childDir } = row.restoring;
    const placed = [item, ...(childDir ? [childDir.to] : [])].map(restoring.reposPath);
    if (within && !within.some((w) => placed.some((dest) => inside(dest, w) || inside(w, dest)))) continue;
    const outcome = await restoring.settleRestore(row.id);
    if (outcome === 'gone') continue;
    if (outcome === 'conflict' || outcome === 'busy') throw conflict('a restore from the trash of this content is not finished');
    // The scan completes the restore, or drops the index rows of what went back to the trash.
    await scanSpace(space);
    if (outcome === 'arrived' && (await restoring.pendingRow(row.id))) throw conflict('a restore from the trash of this content is not finished');
    settled = true;
  }
  return settled;
}

/** The rules scanSpace did not get to give while it indexed (the file was skipped as unchanged: somebody else's scan had already indexed it). Matches the index by id, then by path; a page that is not there is skipped. */
async function reconcileRestoredAccess(space: string, restored: RestoredAccess, applied: ReadonlySet<PageAccessRule>): Promise<void> {
  const keys = new Map<PageAccessRule, { ids: string[]; paths: string[] }>();
  const keyOf = (rule: PageAccessRule) => keys.get(rule) ?? keys.set(rule, { ids: [], paths: [] }).get(rule)!;
  for (const [id, rule] of restored.byId) if (!applied.has(rule)) keyOf(rule).ids.push(id);
  for (const [relPath, rule] of restored.byPath) if (!applied.has(rule)) keyOf(rule).paths.push(relPath);
  const taken = new Set<string>();
  for (const [rule, { ids, paths }] of keys) {
    const rows = await query<{ id: string }>('SELECT id FROM pages_index WHERE space_slug = $1 AND (id = ANY($2::text[]) OR path = ANY($3::text[]))', [space, ids, paths]);
    const row = rows.find((r) => !taken.has(r.id));
    if (!row) continue;
    taken.add(row.id);
    await withTransaction((client) => insertPageAccess(client, row.id, rule));
  }
}

/**
 * The access rules of the restricted pages a deletion is about to take away:
 * the page itself, plus (`dirPrefix`, with its trailing slash) every page
 * below it, or (`all`) every page of the space. Read BEFORE the files move and
 * the rescan drops the index rows — afterwards the rules are gone.
 */
async function snapshotPageAccess(space: string, scope: { all: boolean; pageId?: string; dirPrefix?: string }): Promise<TrashAccessEntry[]> {
  const found = await query<{
    id: string;
    path: string;
    indexed: boolean;
    owner_id: string;
    claimed_id: string | null;
    page_only: boolean;
    grants: Array<{ userId: string; role: 'viewer' | 'editor' }>;
    group_grants: Array<{ groupId: string; role: 'viewer' | 'editor' }>;
  }>(
    `SELECT a.claimed_id, a.page_only, a.page_id AS id, COALESCE(p.path, a.last_path) AS path, p.id IS NOT NULL AS indexed, a.owner_id,
            COALESCE((SELECT json_agg(json_build_object('userId', g.user_id, 'role', g.role) ORDER BY g.user_id)
                        FROM page_access_grants g WHERE g.page_id = a.page_id AND g.user_id IS NOT NULL), '[]'::json) AS grants,
            COALESCE((SELECT json_agg(json_build_object('groupId', g.group_id, 'role', g.role) ORDER BY g.group_id)
                        FROM page_access_grants g WHERE g.page_id = a.page_id AND g.group_id IS NOT NULL), '[]'::json) AS group_grants
       FROM page_access a
       LEFT JOIN pages_index p ON p.id = a.page_id
      WHERE COALESCE(p.space_slug, a.space_slug) = $1
        AND COALESCE(p.path, a.last_path) IS NOT NULL
        -- A leftover rule whose path another page holds now says nothing about that page.
        AND (p.id IS NOT NULL OR NOT EXISTS (SELECT 1 FROM pages_index h WHERE h.space_slug = a.space_slug AND h.path = a.last_path))
        AND ($2::boolean OR a.page_id = $3 OR ($4::text IS NOT NULL AND substr(COALESCE(p.path, a.last_path), 1, length($4)) = $4))
      ORDER BY 2`,
    [space, scope.all, scope.pageId ?? null, scope.dirPrefix ?? null],
  );
  // A rule of a page out of the index (scan-ignored) goes along when its file is there to be taken.
  const rows: typeof found = [];
  for (const row of found) if (row.indexed || (await pathExists(path.join(spaceDir(space), row.path)))) rows.push(row);
  const entries: TrashAccessEntry[] = rows.map((row) => ({
    pageId: row.id,
    relPath: row.path,
    ownerId: row.owner_id,
    grants: row.grants,
    ...(row.group_grants.length > 0 ? { groupGrants: row.group_grants } : {}),
    ...(row.claimed_id ? { claimed: { id: row.claimed_id, pageOnly: row.page_only } } : {}),
  }));
  if (!scope.all && scope.pageId) {
    // What the deleted page inherits from restricted ancestors that are not deleted with it (stage 7).
    const ancestors = await query<{
      page_id: string;
      owner_id: string;
      grants: Array<{ userId: string; role: 'viewer' | 'editor' }>;
      group_grants: Array<{ groupId: string; role: 'viewer' | 'editor' }>;
    }>(
      `SELECT c.page_id, c.owner_id,
              COALESCE((SELECT json_agg(json_build_object('userId', g.user_id, 'role', g.role) ORDER BY g.user_id)
                          FROM page_access_grants g WHERE g.page_id = c.page_id AND g.user_id IS NOT NULL), '[]'::json) AS grants,
              COALESCE((SELECT json_agg(json_build_object('groupId', g.group_id, 'role', g.role) ORDER BY g.group_id)
                          FROM page_access_grants g WHERE g.page_id = c.page_id AND g.group_id IS NOT NULL), '[]'::json) AS group_grants
         FROM (${restrictionChainSql('$1')}) c
        WHERE c.page_id <> $1
        ORDER BY length(c.path), c.path`,
      [scope.pageId],
    );
    const root = await getEntry(scope.pageId);
    if (ancestors.length > 0 && root) {
      const levels: PageAccessRule[] = ancestors.map((row) => ({
        ownerId: row.owner_id,
        grants: row.grants,
        ...(row.group_grants.length > 0 ? { groupGrants: row.group_grants } : {}),
      }));
      entries.push({ pageId: root.id, relPath: root.relPath, ...intersectAccessRules(levels), inheritedFrom: ancestors.map((row) => row.page_id) });
    }
  }
  return entries;
}

interface TrashRecord {
  spaceSlug: string;
  pageId: string;
  kind: 'doc' | 'board' | 'table' | 'pdf' | 'office' | 'form' | 'canvas' | 'base' | 'artifact' | 'folder' | 'space';
  origPath: string;
  title: string;
  trashPath: string;
  childrenCount: number;
  payload: TrashSpaceSnapshot | TrashPagePayload | null;
}

/**
 * How many OTHER pages ride along when `target` is moved to trash —
 * pages_index rows under the subtree. `dirPath` is a directory: for an index
 * entry that directory's own row
 * (`dirPath/index.md`) is among the matched rows and must be excluded
 * (`selfIncluded` true, the default). For a shape-(2) page's sibling
 * children directory the leaf page itself (`X.md`) never matches the
 * `dirPath/`-prefix filter in the first place — nothing to exclude, so the
 * caller passes `selfIncluded: false`.
 */
async function countTrashChildren(space: string, dirPath: string, selfIncluded = true): Promise<number> {
  const rows = await query<{ path: string }>('SELECT path FROM pages_index WHERE space_slug = $1', [space]);
  const inSubtree = rows.filter((r) => r.path.startsWith(`${dirPath}/`)).length;
  return selfIncluded ? Math.max(0, inSubtree - 1) : inSubtree;
}

/** Subpages that `deletePage(entry.id)` would take along into the trash, using the same subtree rules and no space lock. */
export async function countPageChildren(entry: PageIndexEntry): Promise<number> {
  if (entry.isIndex) {
    if (entry.dirPath === '') return 0;
    return countTrashChildren(entry.space, posixParent(entry.relPath));
  }
  const stem = relPathStem(entry.relPath, entry.kind);
  const candidate = path.join(path.dirname(entry.absPath), stem);
  if (!(await isDirectory(candidate))) return 0;
  const childDirRelPath = entry.dirPath ? `${entry.dirPath}/${stem}` : stem;
  return countTrashChildren(entry.space, childDirRelPath, false);
}

/**
 * Light footprint: the doc/pdf/office pages a deletion takes away, with their
 * paths — their ids are not in the files, so the restore claims them back
 * (snapshotted, like access, before the rescan drops the rows). Other spaces:
 * nothing (a doc carries its id; pdf/office keep their single-page claim).
 */
async function snapshotIndexOnlyIds(space: string, scope: { all: boolean; pageId?: string; dirPrefix?: string }): Promise<TrashIdEntry[]> {
  if (!isLightFootprintSpace(space)) return [];
  const rows = await query<{ id: string; path: string }>(
    `SELECT id, path FROM pages_index
      WHERE space_slug = $1 AND kind IN ('doc', 'pdf', 'office', 'canvas', 'base', 'artifact')
        AND ($2::boolean OR id = $3 OR ($4::text IS NOT NULL AND substr(path, 1, length($4)) = $4))
      ORDER BY path`,
    [space, scope.all, scope.pageId ?? null, scope.dirPrefix ?? null],
  );
  return rows.map((row) => ({ pageId: row.id, relPath: row.path }));
}

/** The ids of the pages an item takes along, without `pageId` itself, and which of them are closed; nothing when there are none. */
async function snapshotPageIds(space: string, scope: { all: boolean; pageId?: string; dirPrefix?: string }): Promise<Pick<TrashPagePayload, 'pages' | 'closed'>> {
  const rows = await query<{ id: string; closed: boolean }>(
    `SELECT id, id IN (${closedPagesSql({ space: '$1' })}) AS closed FROM pages_index WHERE space_slug = $1 AND ($2::boolean OR (id <> $3 AND $4::text IS NOT NULL AND left(path, length($4)) = $4)) ORDER BY id`,
    [space, scope.all, scope.pageId ?? null, scope.dirPrefix ?? null],
  );
  const closed = rows.filter((row) => row.closed).map((row) => row.id);
  return { ...(rows.length > 0 ? { pages: rows.map((row) => row.id) } : {}), ...(closed.length > 0 ? { closed } : {}) };
}

async function buildSpaceSnapshot(space: string): Promise<TrashSpaceSnapshot | null> {
  const row = await queryOne<{
    name: string;
    repo_url: string | null;
    branch: string;
    root_path: string;
    visibility: string;
    asset_mode: string;
    scan_ignore: string[] | null;
    light_footprint: boolean;
    public_subdomain: string | null;
    public_domain: string | null;
    public_allow_download: boolean;
    public_allow_assistant: boolean;
    public_indexing: boolean;
    public_primary_host: string;
    agent_write_mode: string;
    new_page_mode: string | null;
  }>(
    'SELECT name, repo_url, branch, root_path, visibility, asset_mode, scan_ignore, light_footprint, agent_write_mode, new_page_mode, public_subdomain, public_domain, public_allow_download, public_allow_assistant, public_indexing, public_primary_host FROM spaces WHERE slug = $1',
    [space],
  );
  if (!row) return null;
  const journalRow = await queryOne<{ journal_folder: string | null; journal_template: string | null }>('SELECT journal_folder, journal_template FROM spaces WHERE slug = $1', [space]);
  const members = await query<{ user_id: string; role: string }>('SELECT user_id, role FROM space_members WHERE space_slug = $1', [space]);
  const groupRoles = await query<{ group_id: string; role: string }>('SELECT group_id, role FROM space_group_roles WHERE space_slug = $1', [space]);
  // The `DELETE FROM spaces` below cascades to pages_index and, through page_access.space_slug (migration 076), to every page-access rule of the space.
  const access = await snapshotPageAccess(space, { all: true });
  const ids = await snapshotIndexOnlyIds(space, { all: true });
  const pages = await snapshotPageIds(space, { all: true });
  // `DELETE FROM spaces` cascades to the file records too.
  const files = await snapshotFileRecords(space);
  return {
    v: 1,
    ...(access.length > 0 ? { access } : {}),
    ...(ids.length > 0 ? { ids } : {}),
    ...pages,
    ...(files.length > 0 ? { files } : {}),
    name: row.name,
    repoUrl: row.repo_url,
    branch: row.branch,
    rootPath: row.root_path ?? '',
    visibility: row.visibility ?? 'private',
    assetMode: row.asset_mode ?? 'store',
    scanIgnore: row.scan_ignore ?? [],
    lightFootprint: row.light_footprint === true,
    agentWriteMode: row.agent_write_mode === 'review' ? 'review' : 'direct',
    newPageMode: parseNewPageMode(row.new_page_mode),
    journal: { folder: journalRow?.journal_folder ?? null, template: journalRow?.journal_template ?? null },
    publicSettings: {
      subdomain: row.public_subdomain,
      domain: row.public_domain,
      allowDownload: row.public_allow_download,
      allowAssistant: row.public_allow_assistant,
      indexing: row.public_indexing,
      primaryHost: row.public_primary_host,
    },
    members: members.map((m) => ({ userId: m.user_id, role: m.role })),
    ...(groupRoles.length > 0 ? { groupRoles: groupRoles.map((r) => ({ groupId: r.group_id, role: r.role })) } : {}),
  };
}

/**
 * Removes the page-access rules (and, by cascade, their grants) of pages that were REALLY deleted. Only ids that are not
 * in the index: a page the scan still sees keeps its rule. The scan itself never calls this (a path that vanished from
 * the scan may come back; the rule must be waiting for it).
 */
export async function dropPageAccessRules(pageIds: string[], run: Query = query): Promise<void> {
  if (pageIds.length === 0) return;
  await run('DELETE FROM page_access WHERE page_id = ANY($1::text[]) AND NOT EXISTS (SELECT 1 FROM pages_index p WHERE p.id = page_access.page_id)', [pageIds]);
}

/** The trash payload of a deleted page (or folder): the access rules of the restricted pages it takes along, and (light footprint) the ids its files do not carry, and the ids of the other pages; null when there is none of it. */
async function pagePayload(space: string, pageId: string, dirPrefix: string | undefined): Promise<TrashPagePayload | null> {
  const access = await snapshotPageAccess(space, { all: false, pageId, dirPrefix });
  const ids = await snapshotIndexOnlyIds(space, { all: false, pageId, dirPrefix });
  const pages = await snapshotPageIds(space, { all: false, pageId, dirPrefix });
  if (access.length === 0 && ids.length === 0 && !pages.pages) return null;
  return { v: 1, ...(access.length > 0 ? { access } : {}), ...(ids.length > 0 ? { ids } : {}), ...pages };
}

/**
 * Moves the page (or, for an index page, its whole directory; never the space
 * root, which only deleteSpace removes) into data/.trash and records a `trash_items`
 * row — under the SAME space lock, so nothing else can mutate the space
 * between the move and the record.
 *
 * `deletedBy` (trash round) is the session user's id for the "who deleted it"
 * column; null matches the backfill's "unknown".
 *
 * `assertMayDelete` is the caller's permission check (session.requireMayDelete),
 * run under the lock on the fresh entry, so the subtree it approves is the one moved.
 *
 * Order: INSERT the row, then move, then drop the sidecars. Files never sit in
 * the trash without a row (the boot backfill would file them under the slug
 * without their access rules); a crash after the insert leaves a row whose files
 * are all missing, which the trash self-heal drops. A failed move is undone.
 */
export async function deletePage(id: string, deletedBy: string | null, assertMayDelete: (entry: PageIndexEntry) => Promise<void>): Promise<string> {
  // Pre-lock read only for the space; the entry is re-read inside the lock (see movePageTracked).
  const stale = await requireEntry(id);
  const space = stale.space;

  return withSpaceLock(space, async () => {
    let entry = await requireEntry(id);
    if (entry.space !== space) throw notFound('page');
    // On the fresh entry only: a root README.md becomes the index once a sync removes index.md.
    if (entry.isIndex && entry.dirPath === '') throw badRequest('cannot delete the space root');
    await assertMayDelete(entry);
    await requireFolderStaysClosed(entry);
    await requireSettled(space);
    const placed = entry.isIndex ? [path.dirname(entry.absPath)] : [entry.absPath, path.join(path.dirname(entry.absPath), relPathStem(entry.relPath, entry.kind))];
    // Finishing a restore changes what is there: the permission is asked again, and the deletion works on the page as it is then.
    if (await finishRestoresBefore(space, placed)) {
      entry = await requireEntry(id);
      if (entry.isIndex && entry.dirPath === '') throw badRequest('cannot delete the space root');
      await assertMayDelete(entry);
    }
    const srcAbs = entry.isIndex ? path.dirname(entry.absPath) : entry.absPath;
    const relFromSpace = path.relative(spaceDir(space), srcAbs).split(path.sep).join('/');
    const stamp = new Date().toISOString().replace(/[:.]/g, '-');
    const destAbs = path.join(getTrashRoot(), stamp, space, relFromSpace);

    // Shape (2): a leaf page (`X.md`) plus a same-named sibling children
    // directory (`X/`, see getSubtree's own doc comment) — same stem rule
    // movePage/renamePageSlug use (relPathStem), so the directory follows
    // the file into the trash instead of being left orphaned in the space.
    let childDirSrcAbs: string | undefined;
    let childDirDestAbs: string | undefined;
    let childDirRelPath: string | undefined;
    if (!entry.isIndex) {
      const stem = relPathStem(entry.relPath, entry.kind);
      const candidate = path.join(path.dirname(entry.absPath), stem);
      if (await isDirectory(candidate)) {
        childDirSrcAbs = candidate;
        childDirDestAbs = path.join(path.dirname(destAbs), stem);
        childDirRelPath = entry.dirPath ? `${entry.dirPath}/${stem}` : stem;
      }
    }

    // Snapshot everything the deletion is about to destroy BEFORE touching
    // disk or DB.
    const root = spaceDir(space);
    const props = [
      ...(await propsSidecar.sidecarsUnder(root, relFromSpace, entry.isIndex).catch(unlessRefused(new Map<string, string>()))),
      ...(childDirRelPath ? await propsSidecar.sidecarsUnder(root, childDirRelPath, true).catch(unlessRefused(new Map<string, string>())) : []),
    ].map(([p, content]) => ({ path: p, content }));
    const record: TrashRecord = {
      spaceSlug: space,
      pageId: entry.id,
      kind: entry.isIndex ? 'folder' : entry.kind,
      origPath: entry.isIndex ? posixParent(entry.relPath) : entry.relPath,
      title: entry.title,
      trashPath: `${stamp}/${space}/${relFromSpace}`,
      childrenCount: entry.isIndex
        ? await countTrashChildren(space, posixParent(entry.relPath))
        : childDirRelPath
          ? await countTrashChildren(space, childDirRelPath, false)
          : 0,
      payload: await pagePayload(space, entry.id, entry.isIndex ? `${posixParent(entry.relPath)}/` : childDirRelPath ? `${childDirRelPath}/` : undefined),
    };

    // The property sidecars of what goes to the trash: kept in the trash item (a restore brings them back),
    // removed from `.folio/` only once the files moved (the same commit as the deletion).
    if (props.length > 0) record.payload = { ...((record.payload as TrashPagePayload | null) ?? { v: 1 }), props };

    // Before anything moves and while its rules are there: what only restricted pages show gets its owner (live text
    // included), and the files of the pages that go are noted as going with this deletion.
    await adoptAfterChange(space, { keepDropped: true });
    await markRestrictedOwners(space);
    const trashId = await insertTrashRow(record, deletedBy);
    const goingPrefix = entry.isIndex ? `${posixParent(entry.relPath)}/` : childDirRelPath ? `${childDirRelPath}/` : undefined;
    const going = await query<{ id: string }>('SELECT id FROM pages_index WHERE space_slug = $1 AND (id = $2 OR left(path, length($3)) = $3)', [space, entry.id, goingPrefix ?? '\u0001']);
    await noteTrashedOwners(space, going.map((page) => page.id), trashId);
    await noteOpenPagesGone(space, going.map((page) => page.id));
    const moved: Array<[from: string, to: string]> = [];
    try {
      await mkdirInRepo(path.dirname(destAbs));
      await renameWithRecords(srcAbs, destAbs);
      moved.push([srcAbs, destAbs]);
      if (childDirSrcAbs && childDirDestAbs) {
        await renameWithRecords(childDirSrcAbs, childDirDestAbs);
        moved.push([childDirSrcAbs, childDirDestAbs]);
      }
    } catch (err) {
      // Two renames are not atomic: put back what moved; the row goes only when nothing it owns is left in the trash.
      for (const [from, to] of moved.reverse()) {
        try {
          await renameWithRecords(to, from);
        } catch (backErr) {
          // eslint-disable-next-line no-console
          console.error(`[trash] could not move ${to} back to ${from}; keeping trash row ${trashId}:`, backErr);
          throw err;
        }
      }
      await dropTrashRow(trashId, record.trashPath);
      await cleanupEmptyTrashDirs(path.dirname(destAbs));
      throw err;
    }

    markSpaceNeedsScan(space);
    await propsSidecar.removeSidecars(root, props);

    await scanSpace(space);
    // Rules no longer die with the index row (migration 076): the deletion removes them itself, once the trash item holds a copy.
    await dropPageAccessRules(((record.payload as TrashPagePayload | null)?.access ?? []).filter((e) => !e.inheritedFrom?.length).map((e) => e.pageId));
    // An open page that was the only one showing a restricted page's file is gone.
    await adoptAfterChange(space, { keepPublished: true });
    return trashId;
  });
}

/**
 * Deletes a space by slug even when it has no root index page (a common
 * shape for imported repositories). The complete cloned repository moves
 * to trash, so no orphan `.git` directory can be auto-registered on boot.
 */
export async function deleteSpace(space: string, deletedBy: string | null = null): Promise<void> {
  await withSpaceLock(space, async () => {
    if (await spaceExists(space)) {
      await requireSettled(space);
      await finishRestoresBefore(space);
    }
    const snapshot = await buildSpaceSnapshot(space);
    if (!snapshot) throw notFound('space');
    snapshot.fullRepo = true;

    const pages = await query<{ count: string }>('SELECT COUNT(*)::text AS count FROM pages_index WHERE space_slug = $1', [space]);
    const stamp = new Date().toISOString().replace(/[:.]/g, '-');
    const trashPath = `${stamp}/${space}`;
    const destAbs = path.join(getTrashRoot(), trashPath);
    const record: TrashRecord = {
      spaceSlug: space,
      pageId: space,
      kind: 'space',
      origPath: '',
      title: snapshot.name,
      trashPath,
      childrenCount: Number(pages[0]?.count ?? 0),
      payload: snapshot,
    };

    // Row first, as deletePage: files never sit in the trash without a row.
    const trashId = await insertTrashRow(record, deletedBy);
    const repoAbs = repoDir(space);
    // The connection is taken before the repo moves: a database out of reach then undoes cleanly instead of leaving an unknown state.
    let client: PoolClient | undefined;
    // A checked-out client has no 'error' listener: a dropped connection would otherwise be an uncaught exception.
    let lost: Error | undefined;
    const onLost = (e: Error) => {
      lost ??= e;
    };
    const freeClient = (c: PoolClient, err?: Error | boolean) => {
      c.off('error', onLost);
      c.release(err);
    };
    try {
      client = await getPool().connect();
      client.on('error', onLost);
      await mkdirInRepo(path.dirname(destAbs));
      await spaceFs.renameRepoPath(repoAbs, destAbs);
    } catch (err) {
      if (client) freeClient(client, lost);
      await dropTrashRow(trashId, record.trashPath);
      await cleanupEmptyTrashDirs(path.dirname(destAbs));
      throw err;
    }
    if (lost) {
      // Lost before the DELETE was sent: nothing ran, so the move is undone.
      const err = lost;
      freeClient(client, err);
      try {
        await spaceFs.renameRepoPath(destAbs, repoAbs);
      } catch (backErr) {
        rethrowRefusal(backErr);
        // eslint-disable-next-line no-console
        console.error(`[trash] could not move ${destAbs} back to ${repoAbs} after losing the database connection; keeping trash row ${trashId}:`, backErr);
        throw err;
      }
      await dropTrashRow(trashId, record.trashPath);
      await cleanupEmptyTrashDirs(path.dirname(destAbs));
      throw err;
    }
    let gone: Array<{ slug: string }> = [];
    let deleteErr: unknown;
    // The cascade of a very large space can outlast the pool's statement timeout; the limit is reset afterwards (or the connection destroyed), never pooled raised.
    let limitRaised = false;
    try {
      await client.query('SET statement_timeout = 600000');
      limitRaised = true;
      gone = (await client.query<{ slug: string }>('DELETE FROM spaces WHERE slug = $1 RETURNING slug', [space])).rows;
    } catch (err) {
      deleteErr = err;
    } finally {
      // Anything but a server-reported error may leave the connection unusable: destroy it rather than pool it.
      let destroy: Error | boolean | undefined = lost ?? (deleteErr !== undefined && !isServerReported(deleteErr) ? (deleteErr as Error) : undefined);
      if (!destroy && limitRaised) {
        // A healthy connection goes back to the pool with the pool's own limit.
        destroy = await client.query('RESET statement_timeout').then(
          () => undefined,
          () => true,
        );
      }
      freeClient(client, destroy);
    }
    if (deleteErr !== undefined) {
      const err = deleteErr;
      // The error may have reached us after the commit: a space row already gone is handled as "vanished meanwhile".
      const stillThere = await queryOne('SELECT 1 FROM spaces WHERE slug = $1', [space]).then(
        (row) => row !== undefined,
        () => undefined,
      );
      if (stillThere === false) {
        // eslint-disable-next-line no-console
        console.error(`[trash] deleting space "${space}" failed after its row was gone; keeping trash row ${trashId}:`, err);
      } else if (stillThere === undefined || !isServerReported(err)) {
        // Only a server-reported error (with its SQLSTATE) guarantees the autocommit DELETE rolled back; a lost connection
        // or an unparsed message may still commit (and the re-read, on another connection, may not see it yet).
        // Compensating could drop the only snapshot.
        // eslint-disable-next-line no-console
        console.error(`[trash] deleting space "${space}" ended in an unknown state; keeping trash row ${trashId} and ${destAbs}:`, err);
        throw err;
      } else {
        try {
          await spaceFs.renameRepoPath(destAbs, repoAbs);
        } catch (backErr) {
          rethrowRefusal(backErr);
          // eslint-disable-next-line no-console
          console.error(`[trash] could not move ${destAbs} back to ${repoAbs} after a failed space deletion; keeping trash row ${trashId}:`, backErr);
          throw err;
        }
        await dropTrashRow(trashId, record.trashPath);
        await cleanupEmptyTrashDirs(path.dirname(destAbs));
        throw err;
      }
    }
    forgetSpaceCaches(space);
    // Vanished meanwhile: the row and the moved repo are a consistent trash item, kept.
    if (gone.length === 0) throw notFound('space');
  });
}

/** An error the PostgreSQL server reported with its SQLSTATE: the autocommit statement rolled back. */
function isServerReported(err: unknown): boolean {
  return err instanceof DatabaseError && typeof err.code === 'string';
}

async function insertTrashRow(record: TrashRecord, deletedBy: string | null): Promise<string> {
  const rows = await query<{ id: string }>(
    `INSERT INTO trash_items (space_slug, page_id, kind, orig_path, title, deleted_by, trash_path, children_count, payload)
     VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9) RETURNING id`,
    [record.spaceSlug, record.pageId, record.kind, record.origPath, record.title, deletedBy, record.trashPath, record.childrenCount, record.payload],
  );
  return rows[0]!.id;
}

/** Undoes insertTrashRow after a failed deletion; a failure is logged (the self-heal drops a row whose files are gone), never masking the original error. */
async function dropTrashRow(id: string, trashPath: string): Promise<void> {
  await query('DELETE FROM trash_items WHERE id = $1', [id]).catch((err) => {
    // eslint-disable-next-line no-console
    console.error(`[trash] could not drop trash row ${id} (${trashPath}) after a failed deletion:`, err);
  });
}

export async function resolve(space: string, rawPath: string): Promise<PageMeta> {
  if (!(await spaceExists(space))) throw notFound('space');
  const normalized = normalizeResolvePath(rawPath);
  const found = await resolveNormalized(space, normalized);
  if (found) return found;
  // Tolerant fallbacks for links written for a git host or a site generator
  // (docs-as-code test, 14.10.2026): a percent-encoded path
  // (`Getting%20Started.md`, what `<Getting Started.md>` renders to) and a
  // link without the extension (`getting-started`).
  for (const candidate of links.tolerantLinkPaths(normalized)) {
    const hit = await resolveNormalized(space, candidate);
    if (hit) return hit;
  }
  throw notFound('page');
}

async function resolveNormalized(space: string, normalized: string): Promise<PageMeta | undefined> {
  const direct = await queryOne<PagesIndexRow>('SELECT * FROM pages_index WHERE space_slug = $1 AND path = $2', [space, normalized]);
  if (direct) return toPageMeta(rowToEntry(direct));
  const indexPath = normalized ? `${normalized}/index.md` : 'index.md';
  const asIndex = await queryOne<PagesIndexRow>('SELECT * FROM pages_index WHERE space_slug = $1 AND path = $2', [space, indexPath]);
  if (asIndex) return toPageMeta(rowToEntry(asIndex));
  const mdxIndexPath = normalized ? `${normalized}/index.mdx` : 'index.mdx';
  const asMdxIndex = await queryOne<PagesIndexRow>('SELECT * FROM pages_index WHERE space_slug = $1 AND path = $2', [space, mdxIndexPath]);
  if (asMdxIndex) return toPageMeta(rowToEntry(asMdxIndex));
  const readmePath = normalized ? `${normalized}/README.md` : 'README.md';
  const asReadme = await queryOne<PagesIndexRow>('SELECT * FROM pages_index WHERE space_slug = $1 AND path = $2', [space, readmePath]);
  if (asReadme) return toPageMeta(rowToEntry(asReadme));
  const mdxReadmePath = normalized ? `${normalized}/README.mdx` : 'README.mdx';
  const asMdxReadme = await queryOne<PagesIndexRow>('SELECT * FROM pages_index WHERE space_slug = $1 AND path = $2', [space, mdxReadmePath]);
  if (asMdxReadme) return toPageMeta(rowToEntry(asMdxReadme));
  // Same-named page parent: `X.md` + `X/`. getTree/getSubtree represent the
  // directory as X.md's children, so resolving the ancestor directory `X`
  // must lead back to that real page rather than a synthetic folder route.
  // Only an unambiguous match is accepted; externally-created collisions
  // keep the directory fallback instead of choosing an arbitrary page kind.
  const pairedPaths = [`${normalized}.md`, `${normalized}.mdx`, `${normalized}.table.md`, `${normalized}.form.md`, `${normalized}.excalidraw.svg`];
  const pairedRows = await query<PagesIndexRow>(
    'SELECT * FROM pages_index WHERE space_slug = $1 AND path = ANY($2::text[])',
    [space, pairedPaths],
  );
  if (pairedRows.length === 1) return toPageMeta(rowToEntry(pairedRows[0]));
  // QA-3: the same README fallback, but for a caller who asked for the INDEX of a
  // directory by name ("index.md", "docs/index.md"). Without this the two branches
  // above only ever looked for `index.md/README.md`, so every space created from an
  // ordinary git repository — README in the root, no index.md — answered 404 to the
  // one path its own space home asks for, and the UI concluded the SPACE was gone.
  if (normalized === 'index.md' || normalized.endsWith('/index.md')) {
    const dir = normalized.slice(0, -'index.md'.length);
    // The directory's own page may be `index.mdx` / `README.md` / `README.mdx` (an MDX docs folder, a plain repo).
    const asSibling = await queryOne<PagesIndexRow>(
      'SELECT * FROM pages_index WHERE space_slug = $1 AND path = ANY($2::text[]) ORDER BY array_position($2::text[], path) LIMIT 1',
      [space, [`${dir}index.mdx`, `${dir}README.md`, `${dir}README.mdx`]],
    );
    if (asSibling) return toPageMeta(rowToEntry(asSibling));
  }
  return undefined;
}

/**
 * Repo-mode image upload: writes `<content root>/assets/<name>` (the content root
 * honours the space's `rootPath`, so a docs-as-code space keeps its images in
 * `docs/assets/`). Returns the Folio URL AND `path`, the file's path relative to
 * the content root — the editor turns the latter into a page-relative Markdown
 * link (`../assets/x.png`) so the image renders on the git host too. scanSpace
 * never indexes anything under `assets` as a page; the file is indexed as a
 * FILE (space_files, wave 3) here and by every scan.
 */
export async function saveAssetIntoRepo(space: string, originalName: string, data: Buffer, record?: AssetRecord): Promise<{ url: string; path: string }> {
  return withSpaceWrite(space, () => writeRepoAsset(space, originalName, data, record));
}

/** The owner record of an upload (fileOwners.uploadClaim): made before the file appears under its name. */
export interface AssetRecord {
  claim(relPath: string): Promise<boolean>;
  release(relPath: string): Promise<void>;
}

/** Four characters nobody can guess ahead of the upload, without vowels so that they spell nothing. */
const nameSuffix = (): string => Array.from({ length: 4 }, () => 'bcdfghjkmnpqrstvwxz23456789'[randomInt(27)]).join('');

async function writeRepoAsset(space: string, originalName: string, data: Buffer, record?: AssetRecord): Promise<{ url: string; path: string }> {
  if (!(await spaceExists(space))) throw notFound('space');
  const assetsDir = path.join(spaceDir(space), 'assets');
  await mkdirInRepo(assetsDir);

  const safeName = sanitizeAssetFilename(originalName);
  const ext = path.extname(safeName);
  const stem = safeName.slice(0, safeName.length - ext.length) || 'asset';
  // withSpaceWrite is not a mutex: the name is claimed atomically, so two same-name uploads never overwrite each other.
  const { name: finalName, absPath } = await writeFileAtomicExclusive(
    assetsDir,
    record ? `${stem}-${nameSuffix()}` : stem,
    ext,
    data,
    record && { claim: (name) => record.claim(`assets/${name}`), release: (name) => record.release(`assets/${name}`) },
  );
  // Indexed as a file right away (wave 3): the embed the editor inserts next resolves to it without waiting for a scan.
  if (!(await spaceFiles.recordFile(space, `assets/${finalName}`, absPath))) {
    recordStaleLinksSpace(space);
    markSpaceNeedsScan(space);
  }
  return { url: `/files/${space}/assets/${finalName}`, path: `assets/${finalName}` };
}

/** Space-admin setting "store images in the repository" (`spaces.asset_mode`). */
export async function setSpaceAssetMode(space: string, assetMode: SpaceAssetMode): Promise<void> {
  const rows = await query<{ slug: string }>('UPDATE spaces SET asset_mode = $2 WHERE slug = $1 RETURNING slug', [space, assetMode]);
  if (rows.length === 0) throw notFound('space');
}

/** Space-admin setting "default mode for new pages" (`spaces.new_page_mode`, migration 071); null removes the override. Returns the previous override. */
export async function setSpaceNewPageMode(space: string, mode: NewPageMode | null): Promise<NewPageMode | null> {
  const row = await queryOne<{ previous: string | null }>(
    'UPDATE spaces s SET new_page_mode = $2 FROM (SELECT slug, new_page_mode AS previous FROM spaces WHERE slug = $1 FOR UPDATE) old WHERE s.slug = old.slug RETURNING old.previous',
    [space, mode],
  );
  if (!row) throw notFound('space');
  return parseNewPageMode(row.previous);
}

/**
 * Space-admin scan settings (migration 041): the extra ignore list and the
 * explicit light-footprint flag. A changed ignore list rescans the space under
 * its lock, so the index matches the new list when this returns: pages under a
 * newly ignored top-level entry leave it, pages under a released one enter it
 * (ids of released pages are assigned like any scanned file — none are written
 * into a light-footprint space). Files on disk are never touched.
 */
export async function setSpaceScanSettings(space: string, change: { scanIgnore?: string[]; lightFootprint?: boolean }): Promise<SpaceInfo> {
  return withSpaceLock(space, async () => {
    const before = await queryOne<{ scan_ignore: string[] | null; light_footprint: boolean; root_path: string }>(
      'SELECT scan_ignore, light_footprint, root_path FROM spaces WHERE slug = $1',
      [space],
    );
    if (!before) throw notFound('space');
    const scanIgnore = change.scanIgnore ?? before.scan_ignore ?? [];
    const lightFootprint = change.lightFootprint ?? before.light_footprint;
    await query('UPDATE spaces SET scan_ignore = $2, light_footprint = $3 WHERE slug = $1', [space, scanIgnore, lightFootprint]);
    rememberSpaceCaches(space, before.root_path ?? '', lightFootprint);
    const listChanged = JSON.stringify(scanIgnore) !== JSON.stringify(before.scan_ignore ?? []);
    if (listChanged) await scanSpace(space);
    const info = await getSpaceInfo(space);
    if (!info) throw notFound('space');
    return info;
  });
}

// ---------------------------------------------------------------------------
// Small accessors for gitSync.ts / routes.ts
// ---------------------------------------------------------------------------

export function getRepoDir(space: string): string {
  return repoDir(space);
}
export function getSpaceDir(space: string): string {
  return spaceDir(space);
}
export function getRootPath(space: string): string {
  return rootPathCache.get(space) ?? '';
}
export async function setSpaceRootPathCache(space: string, rootPath: string, lightFootprint = false): Promise<void> {
  rememberSpaceCaches(space, rootPath, lightFootprint);
}

function isUniqueViolation(err: unknown): boolean {
  return typeof err === 'object' && err !== null && (err as { code?: string }).code === '23505';
}
