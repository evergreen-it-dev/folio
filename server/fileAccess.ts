/**
 * `GET /files/<space>/<path>` — raw files of a space's working tree: images
 * and attachments a page embeds or links by relative path (or, in repo asset
 * mode, by the app-absolute `/files/<space>/assets/...` URL an upload
 * returns), and the page files themselves (a board's SVG, a PDF or Office
 * page, the Markdown an agent fetches from a share link's `.md` export).
 *
 * Security review F-01: this used to check only the SPACE — a viewer could
 * read the file of a page that page access hides from them, and a guest
 * holding a link to ONE page could read any file of that page's space (a
 * documented round-8 compromise). The rule now, for both kinds of caller:
 *
 *  - a file that IS a page (any row in pages_index) passes exactly the check
 *    the page API applies to that page: `requirePageRole` for a session, and
 *    membership in the share's own page set (export/shareScope.ts — the same
 *    set the JSON payload, the Markdown link and the collab admission use)
 *    for a share token;
 *  - a file with an owner record (fileOwners.ts, docs/spec-file-owners.md) is read by those who read its owner page or
 *    a page it was granted to; no page's text adds to or takes from that;
 *  - any other file BELONGS TO THE PAGES THAT REFERENCE IT: the pages whose
 *    source links to it or embeds it (see `referencedFiles`), by path or by
 *    name the way the page index resolves it (`![[diagram.png]]`, see
 *    `namedFiles`). Chosen over
 *    "the nearest page whose directory contains it" because in repo asset
 *    mode every upload lands in the space-wide `assets/` folder, and git
 *    repositories commonly keep images in a shared `img/` next to many pages
 *    — a directory rule would hand them all to whichever page owns that
 *    folder, and break the images of every other page. A reference is also
 *    exactly what the reader is shown: a page's own content is the list of
 *    files it hands to whoever can read it. A link written by somebody without
 *    an account is no such reference (guestLinks.ts).
 *      * a session user may read such a file unless every page referencing it
 *        is hidden from them (a file nothing references belongs to the space
 *        as a whole, like before); the common "nothing in this space is
 *        hidden from you" case costs one query and no file reads;
 *      * a share guest may read it only when a page of the share references
 *        it. A board, PDF or Office PAGE embedded or linked by a shared page
 *        is served the same way, provided that page is itself open to the
 *        whole space; a Markdown/table/form page outside the share never is.
 *
 * A visitor with NO session reads the files of a PUBLISHED space (public sites,
 * visibility 'public') by the same rule as a share guest, with the space's
 * public pages (no restricted page, no `.agent/**`, no `_templates/`) as the
 * set: a public page's own file, and what the public pages reference. For any
 * other space that visitor still gets the 401.
 *
 * Never served, to anyone: a dot segment (`.git/**`, `.agent/**`, any
 * dotfile, `..`), a `*.folio` metadata file, anything that is not a regular
 * file, and any path that crosses a symlink — the path that was authorized
 * must be byte-for-byte the file that is sent.
 *
 * What a served file IS to the browser (F-04): anyone who can commit a file to
 * a space chooses its bytes and its name, and this route serves it from the
 * application's own origin — an `.svg` or `.html` opened directly would run
 * its script with the visitor's session. So the response headers come from
 * the same byte-derived policy as the `/a/...` attachments (safeServe.ts):
 * verified rasters and PDF inline, SVG inline under a sandboxing CSP, the
 * rest a download, everything `nosniff`. A page's `<img>` of a repository
 * SVG is unaffected (a CSP on the image resource does not apply to the page
 * that embeds it).
 */
import path from 'node:path';
import type { FastifyInstance, FastifyRequest } from 'fastify';
import * as fastifyStaticModule from '@fastify/static';
import * as spaceFs from './cluster/spaceFs.js';
import { rethrowRefusal, unlessRefused } from './cluster/spaceContext.js';
import { openInOwnRepo, readRepoTextFile, readRepoTextFileOptional } from './cluster/spaceFs.js';
import type { LinkSyntax, User } from '../shared/contracts.js';
import * as session from './auth/session.js';
import * as roles from './access/roles.js';
import { matter } from '../shared/frontMatter.js';
import * as collab from './collab.js';
import { adoptLater } from './fileAdoption.js';
import * as fileOwners from './fileOwners.js';
import { countedLinks, guestLinksOf, guestWriting, WRITTEN_BY_GUEST, type GuestLinks } from './guestLinks.js';
import { query } from './db/pool.js';
import { childPrefixSql, rulePrefixSql } from './access/roleSql.js';
import { HttpError, notFound } from './errors.js';
import { resolveShareScope, type ShareScope } from './export/shareScope.js';
import { artifactBundleOf, isArtifactManifest } from './artifact/manifest.js';
import { boardPicture } from './confluenceWhiteboard.js';
import * as pageAccess from './pageAccess.js';
import { getPublicSpace, publicReadablePageIds } from './publicSites.js';
import { serveHeadersForPath } from './safeServe.js';
import * as storage from './storage.js';
import { parsePageMetaAsync } from './indexV2/parse.js';
import { classifyLinkTarget, type PageLookup } from './indexV2/resolve.js';
import { loadLinkTargets } from './indexV2/store.js';
import type { PageIndexEntry } from './storage.js';
import { queryString } from './validate.js';
import { setSentryUser } from './sentry.js';
import { CANVAS_MAX_BYTES, parseJsonCanvas } from '../shared/canvas/index.js';
import { assertInsideOwnRepo } from './repoBoundary.js';
import { filesClosedByTrash, trashedNaming } from './trash/closedFiles.js';

const fastifyStatic = fastifyStaticModule.default;
/**
 * The safe-serving headers the handler decided for the file it is about to
 * send, by request. Applied in the route's `onSend` hook, never before
 * `reply.sendFile`: @fastify/static sets Content-Type from the file
 * extension itself while it sends and would overwrite anything set earlier
 * (see safeServe.test.ts). A request that fails or is refused never gets an
 * entry, so no error response carries file headers.
 */
const pendingFileHeaders = new WeakMap<FastifyRequest, Record<string, string>>();

type PageKind = PageIndexEntry['kind'];

/** What reading a page's references needs — a full PageIndexEntry fits, and so does a light row. */
type PageSource = Pick<PageIndexEntry, 'id' | 'space' | 'relPath' | 'kind' | 'absPath'>;

/** Kinds whose source is text that can link to or embed other files (a canvas: its file cards, group backgrounds and the links in its text cards). */
const REFERENCING_KINDS: ReadonlySet<PageKind> = new Set(['doc', 'table', 'form', 'canvas']);
/** Page kinds that are a file to look at, not a source to read — embeddable/linkable by another page. */
const FILE_LIKE_KINDS: ReadonlySet<PageKind> = new Set(['board', 'pdf', 'office']);

// ---------------------------------------------------------------------------
// Paths
// ---------------------------------------------------------------------------

/**
 * The space-relative path a request names, or undefined when it must never
 * be served (see the module doc). Empty segments collapse; nothing else is
 * rewritten.
 */
export function normalizeFilePath(raw: string): string | undefined {
  if (raw.includes('\0') || raw.includes('\\')) return undefined;
  const segments = raw.split('/').filter((segment) => segment !== '');
  if (segments.length === 0) return undefined;
  if (segments.some((segment) => segment.startsWith('.'))) return undefined;
  if (segments[segments.length - 1].toLowerCase().endsWith('.folio')) return undefined;
  return segments.join('/');
}

function safeDecode(value: string): string {
  try {
    return decodeURIComponent(value);
  } catch {
    return value;
  }
}

/** `href` as written in the page at `pagePath`, resolved to a space-relative file path — undefined for anything that is not a file of this space. */
function resolveReference(rawHref: string, pagePath: string, space: string): string | undefined {
  let href = rawHref.trim();
  if (href.startsWith('<') && href.endsWith('>')) href = href.slice(1, -1).trim();
  href = href.split('#')[0].split('?')[0];
  if (!href || href.startsWith('//') || /^[a-z][a-z0-9+.-]*:/i.test(href)) return undefined;

  let segments: string[];
  if (href.startsWith('/')) {
    const prefix = `/files/${space}/`;
    if (!href.startsWith(prefix) && !safeDecode(href).startsWith(prefix)) return undefined;
    segments = safeDecode(href.slice(href.indexOf('/', '/files/'.length) + 1)).split('/');
  } else {
    const dir = pagePath.includes('/') ? pagePath.slice(0, pagePath.lastIndexOf('/')).split('/') : [];
    segments = [...dir, ...safeDecode(href).split('/')];
  }
  const out: string[] = [];
  for (const segment of segments) {
    if (segment === '' || segment === '.') continue;
    if (segment === '..') {
      if (out.length === 0) return undefined; // escapes the space root
      out.pop();
    } else {
      out.push(segment);
    }
  }
  return normalizeFilePath(out.join('/'));
}

const INLINE_TARGET_RE = /\]\(\s*(<[^>]*>|[^()\s]*(?:\([^()]*\)[^()\s]*)*)/g;
const REF_DEF_RE = /^\s{0,3}\[[^\]]+\]:\s*(<[^>]*>|\S+)/gm;
const HTML_ATTR_RE = /\b(?:src|href|poster|data)\s*=\s*(?:"([^"]*)"|'([^']*)')/gi;
const FILES_URL_RE = /\/files\/[^\s"'()<>[\]]+/g;

/**
 * Every file of `space` that the source `text` of the page at `pagePath`
 * links to or embeds: inline links and images, reference definitions, HTML
 * `src`/`href`, and any app-absolute `/files/<space>/...` URL anywhere in the
 * text (repo-mode uploads, a cover in frontmatter). Deliberately generous —
 * fenced code included — since it is the page's author who decides what a
 * page references; a link to another Markdown page lands here too, but a
 * reference never grants a page's source (see shareMayReadFile). Not for a page
 * a guest wrote in: there only links count (guestLinks.ts).
 */
export function referencedFiles(text: string, pagePath: string, space: string): Set<string> {
  const out = new Set<string>();
  const add = (href: string | undefined) => {
    if (!href) return;
    const resolved = resolveReference(href, pagePath, space);
    if (resolved) out.add(resolved);
  };
  for (const m of text.matchAll(INLINE_TARGET_RE)) add(m[1]);
  for (const m of text.matchAll(REF_DEF_RE)) add(m[1]);
  for (const m of text.matchAll(HTML_ATTR_RE)) add(m[1] ?? m[2]);
  for (const m of text.matchAll(FILES_URL_RE)) add(m[0]);
  return out;
}

/**
 * The files a `.canvas` file references: its file cards and group backgrounds
 * (paths from the space root, exactly as written — JSON Canvas paths are never
 * relative), plus what its text cards link to or embed (relative to the
 * canvas's folder, like a note's). A file that is not a readable canvas
 * references nothing.
 */
export function canvasReferencedFiles(text: string, pagePath: string, space: string): Set<string> {
  const out = new Set<string>();
  if (text.length > CANVAS_MAX_BYTES) return out;
  const parsed = parseJsonCanvas(text);
  if (!parsed.ok) return out;
  for (const node of parsed.document.nodes) {
    const rootPath = node.type === 'file' ? node.file : node.type === 'group' ? node.background : undefined;
    if (rootPath) {
      const normalized = normalizeFilePath(rootPath);
      if (normalized) out.add(normalized);
    }
    if (node.type === 'text') for (const ref of referencedFiles(node.text, pagePath, space)) out.add(ref);
  }
  return out;
}

/** pageId -> references parsed from its file, keyed by that file's mtime+size and the links guests wrote there. */
const referenceCache = new Map<string, { key: string; refs: Set<string> }>();
const REFERENCE_CACHE_MAX = 5000;

/** The pages and files of a space, loaded once and only when a text has to be resolved outside the index; and what guests wrote there. */
export type LinkTargets = (() => Promise<PageLookup>) & { guests: () => Promise<GuestLinks>; guestsCount: boolean };

/** `guestsCount`: a link of a guest is a reference like any other (the file's owner record has already let the reader in). */
export function linkTargetsOf(space: string, guestsCount = false): LinkTargets {
  let loaded: Promise<PageLookup> | undefined;
  let guests: Promise<GuestLinks> | undefined;
  return Object.assign(() => (loaded ??= loadLinkTargets(space)), { guests: () => (guests ??= guestsCount ? Promise.resolve(new Map()) : guestLinksOf(space)), guestsCount });
}

/** Everything the source of a page that is not in the index links to, by path or by name; `relPath` is where the page was written. */
export async function sourceReferences(text: string, relPath: string, space: string, targets: LinkTargets = linkTargetsOf(space)): Promise<Set<string>> {
  const canvas = relPath.toLowerCase().endsWith('.canvas');
  const refs = canvas ? canvasReferencedFiles(text, relPath, space) : referencedFiles(text, relPath, space);
  const parsed = canvas ? parseJsonCanvas(text) : undefined;
  const sources = !parsed ? [text] : parsed.ok ? parsed.document.nodes.flatMap((node) => (node.type === 'text' ? [node.text] : [])) : [];
  for (const source of sources) for (const named of await namedFiles(source, relPath, targets)) refs.add(named);
  return refs;
}

/** The files `text` of the page at `pagePath` means by the rules of the page index: wikilinks and embeds, and Markdown links that name a file kept in another folder. */
async function namedFiles(text: string, pagePath: string, targets: LinkTargets): Promise<string[]> {
  return filesNamed((await parsePageMetaAsync(text)).links.map((link) => ({ syntax: link.syntax, target: link.linkPath })), pagePath, targets);
}

async function filesNamed(links: ReadonlyArray<{ syntax?: LinkSyntax; kind?: string; target: string }>, pagePath: string, targets: LinkTargets): Promise<string[]> {
  if (links.length === 0) return [];
  const lookup = await targets();
  const dir = pagePath.includes('/') ? pagePath.slice(0, pagePath.lastIndexOf('/')) : '';
  return links.flatMap((link) => {
    const target = classifyLinkTarget(link.syntax ?? (link.kind === 'wiki' ? 'wikilink' : 'md'), link.target, dir, lookup);
    return target.kind === 'asset' && lookup.files?.has(target.targetPath) ? [target.targetPath] : [];
  });
}

/** Does the index hold a link from one of the pages `ids` to the file `relPath`, however it was written? */
async function indexedReference(ids: readonly string[], relPath: string, targets: LinkTargets, kinds: readonly string[] = ['asset']): Promise<boolean> {
  if (ids.length === 0) return false;
  const rows = await query(
    `SELECT 1 FROM page_links l WHERE l.source_page_id = ANY($1::text[]) AND l.target_path = $2 AND l.kind = ANY($3::text[])
        AND ($4 OR NOT ${WRITTEN_BY_GUEST}) LIMIT 1`,
    [ids, relPath, kinds, targets.guestsCount],
  );
  return rows.length > 0;
}

/**
 * The source of a page; '' when there is none, or it is a link that leads out of the space. Any other error is thrown: a
 * page that cannot be read at the moment may name the file, and "names nothing" would open it.
 */
async function sourceOf(abs: string): Promise<string> {
  return (
    (await readRepoTextFileOptional(abs).catch((err) => {
      if (err instanceof HttpError && err.status === 400) return undefined;
      throw err;
    })) ?? ''
  );
}

/**
 * The files a page references right now: its file on disk, plus the live collab text of a doc being edited (not
 * flushed yet). What the file on disk references by NAME is in the index (page_links), which the callers ask;
 * `unindexed` = the page has no rows there, so its file is resolved here. The links of a guest are left out.
 */
export async function pageReferences(page: PageSource, targets: LinkTargets, unindexed = false): Promise<Set<string>> {
  if (!REFERENCING_KINDS.has(page.kind)) return new Set();
  const guests = (await targets.guests()).get(page.id);
  const read = async (text: string, all = false): Promise<Set<string>> => {
    if (page.kind === 'canvas') return canvasReferencedFiles(text, page.relPath, page.space);
    if (!guests) return new Set([...referencedFiles(text, page.relPath, page.space), ...(all ? await namedFiles(text, page.relPath, targets) : [])]);
    const counted = await countedLinks(page, text, guests, all);
    const byPath = counted.flatMap((link) => (link.kind === 'wiki' ? [] : (resolveReference(link.target, page.relPath, page.space) ?? [])));
    return new Set([...byPath, ...(all ? await filesNamed(counted.filter((link) => link.kind !== 'address'), page.relPath, targets) : [])]);
  };
  let refs = new Set<string>();
  const stat = await spaceFs.stat(page.absPath).catch((err: NodeJS.ErrnoException) => {
    if (err.code === 'ENOENT' || err.code === 'ENOTDIR' || err.code === 'ELOOP') return null;
    throw err;
  });
  if (stat?.isFile()) {
    const key = [page.absPath, stat.mtimeMs, stat.size, ...(guests ? [...guests].sort() : [])].join('\0');
    const cached = referenceCache.get(page.id);
    if (cached?.key === key) {
      refs = cached.refs;
    } else {
      refs = await read(await sourceOf(page.absPath));
      referenceCache.delete(page.id);
      referenceCache.set(page.id, { key, refs });
      if (referenceCache.size > REFERENCE_CACHE_MAX) referenceCache.delete(referenceCache.keys().next().value!);
    }
  }
  const live = page.kind === 'doc' && collab.isDocLive(page.id) && !guestWriting(guests) ? collab.getLiveText(page.id) : undefined;
  if (!live && !unindexed) return refs;
  const text = live ?? (page.kind === 'doc' ? await sourceOf(page.absPath) : '');
  return new Set([...refs, ...(await read(text, true))]);
}

async function anyReferences(pages: Iterable<PageSource>, relPath: string, targets: LinkTargets): Promise<boolean> {
  for (const page of pages) if ((await pageReferences(page, targets)).has(relPath)) return true;
  return false;
}

/**
 * The indexed page(s) stored at `relPath`. Case-insensitive on purpose: on a
 * case-insensitive filesystem `SECRET.md` opens `secret.md`, and must meet
 * that page's check rather than slip through as "not a page". An exact match
 * wins when there is one (a case-sensitive filesystem holding both).
 */
async function pagesAt(space: string, relPath: string): Promise<Array<{ id: string; path: string; kind: PageKind }>> {
  const rows = await query<{ id: string; path: string; kind: PageKind }>(
    'SELECT id, path, kind FROM pages_index WHERE space_slug = $1 AND lower(path) = lower($2)',
    [space, relPath],
  );
  const exact = rows.filter((row) => row.path === relPath);
  if (rows.length > 0) return exact.length > 0 ? exact : rows;
  // A file INSIDE an artifact bundle belongs to that page: it is read under the page's own access.
  const bundle = artifactBundleOf(relPath);
  if (!bundle) return rows;
  return query<{ id: string; path: string; kind: PageKind }>(
    "SELECT id, path, kind FROM pages_index WHERE space_slug = $1 AND lower(path) = lower($2) AND kind = 'artifact'",
    [space, bundle],
  );
}

// ---------------------------------------------------------------------------
// Authorization
// ---------------------------------------------------------------------------

/**
 * The rule behind both token-less callers: may `relPath` of `space` be read by
 * somebody whose whole grant is the page set `allowedIds`? Three ways in (module
 * doc): the file IS a page of the set; it is a file-like page (board/PDF/Office)
 * open to the whole space and referenced by a page of the set; or it is a
 * non-page file referenced by a page of the set. `sourceBatches` lists the
 * pages of the set whose content can reference files, lazily and in order
 * (cheap batch first), so a hit in the first never loads the rest.
 */
async function mayReadFromPageSet(
  space: string,
  relPath: string,
  allowedIds: ReadonlySet<string>,
  sourceBatches: ReadonlyArray<() => Promise<Iterable<PageSource>> | Iterable<PageSource>>,
): Promise<boolean> {
  // An artifact's manifest names its source and its properties, which its page withholds from these readers.
  if (isArtifactManifest(relPath)) return false;
  const pages = await pagesAt(space, relPath);
  // A file out of the index that a restriction still closes (see unindexedRestrictedIds) is never part of a share or a public site.
  if (pages.length === 0 && (await unindexedRestrictedIds(space, relPath))) return false;
  if (pages.length > 0 && pages.every((page) => allowedIds.has(page.id))) return true;
  if (pages.length > 0) {
    if (!pages.every((page) => FILE_LIKE_KINDS.has(page.kind))) return false;
    const restricted = await pageAccess.restrictedPageIds(space);
    if (pages.some((page) => restricted.has(page.id))) return false;
  }
  // An owned file needs both: the set has its owner or a grant page, and a page of the set shows it.
  const owned = pages.length === 0 ? await fileOwners.setVerdict(allowedIds, space, relPath) : 'unowned';
  if (owned === 'deny') return false;
  const targets = linkTargetsOf(space, owned === 'allow');
  // A file the index resolved BY NAME (`![[diagram.png]]` found in `attachments/`) is not the path as written in the
  // page, yet the page does reference it: the index's resolved target of a page of the set counts too.
  if (await indexedReference([...allowedIds], relPath, targets, ['asset', 'page'])) return true;
  for (const batch of sourceBatches) {
    if (await anyReferences(await batch(), relPath, targets)) return true;
  }
  return false;
}

/** Share-token caller: the share's own pages, and what those pages reference (module doc). */
export async function shareMayReadFile(scope: ShareScope, space: string, relPath: string): Promise<boolean> {
  if (scope.root.space !== space) return false;
  const batches: Array<() => Promise<Iterable<PageSource>> | Iterable<PageSource>> = [() => scope.collected.pages.map((p) => p.entry)];
  // Past the 200-page export cap, `ids` keeps members `pages` no longer lists.
  if (scope.collected.ids.size > scope.collected.pages.length) {
    batches.push(async () => {
      const listed = new Set(scope.collected.pages.map((p) => p.entry.id));
      return (await storage.listEntryMetadata(space)).filter((e) => scope.collected.ids.has(e.id) && !listed.has(e.id));
    });
  }
  return mayReadFromPageSet(space, relPath, scope.collected.ids, batches);
}

/**
 * Anonymous caller on a published space (public sites): the same rule as a
 * share, with the space's public pages (publicSites.publicReadablePageIds —
 * no restricted page, no `.agent/**`, no `_templates/`) as the set. False for
 * a space that is not public.
 */
export async function publicMayReadFile(space: string, relPath: string): Promise<boolean> {
  if (!(await getPublicSpace(space))) return false;
  const allowed = await publicReadablePageIds(space);
  // A light listing (no page bodies): this runs once per image of a public page.
  const sources = async (): Promise<PageSource[]> => {
    const root = storage.getSpaceDir(space);
    const rows = await query<{ id: string; path: string; kind: PageKind }>('SELECT id, path, kind FROM pages_index WHERE space_slug = $1', [space]);
    return rows.filter((row) => allowed.has(row.id)).map((row) => ({ id: row.id, space, relPath: row.path, kind: row.kind, absPath: path.join(root, row.path) }));
  };
  return mayReadFromPageSet(space, relPath, allowed, [sources]);
}

/** Who is asking for the bytes of a file that is not a page's own. */
export type FileReader = { kind: 'session'; request: FastifyRequest } | { kind: 'share'; scope: ShareScope } | { kind: 'public' };

/**
 * The door (docs/spec-file-owners.md §6): may `reader` have the bytes of `relPath` of `space`? Every route that serves or
 * copies them asks here (or `filesLeftBehind`, or `requireSessionFileAccess` where a session needs the 401/404).
 */
export async function mayReadFile(reader: FileReader, space: string, relPath: string): Promise<boolean> {
  if (reader.kind === 'share') return shareMayReadFile(reader.scope, space, relPath);
  if (reader.kind === 'public') return publicMayReadFile(space, relPath);
  return sessionMayReadFile(reader.request, space)(relPath);
}

/** The files a bulk read of `space` (subtree copy, space ZIP) leaves behind for `user`, from whom `hidden` is hidden. */
export async function filesLeftBehind(user: User, space: string, hidden: Parameters<typeof filesOfHiddenPagesOnly>[1]): Promise<Set<string>> {
  const left = await filesOfHiddenPagesOnly(space, hidden, user.id);
  const recorded = await fileOwners.recordedPaths(space);
  if (recorded.length === 0) return left;
  // Files without a record are asked too: one may carry the bytes of an owned file.
  const files = await query<{ path: string }>('SELECT path FROM space_files WHERE space_slug = $1', [space]);
  for (const relPath of new Set([...recorded, ...files.map((f) => f.path)])) {
    const owned = await fileOwners.userVerdict(user, space, relPath);
    if (owned === 'deny') left.add(relPath);
    else if (owned === 'allow') left.delete(relPath);
  }
  return left;
}

/**
 * `requireUnindexedFileAccess` for many files at once: which of `paths`, files without an owner record that no lost
 * restriction closes, `user` does not get. A page in the trash that would let them in is not asked.
 */
export async function unownedClosedTo(user: User, space: string, paths: ReadonlySet<string>): Promise<Set<string>> {
  if (user.disabled || !(await session.effectiveRole(user, space))) return new Set(paths);
  return filesOfHiddenPagesOnly(space, await pageAccess.hiddenPages(user.id, space, await session.canAdministerSpace(user, space)), user.id, paths);
}

/** Whether the reader an export is made for may have this file of the space. */
export type MayReadFile = (relPath: string) => Promise<boolean>;

/**
 * The same rule for a signed-in caller without a request (an MCP or service call). `ignorePageId`: a page whose naming a
 * file must not by itself open it — the one whose content is being turned into something that carries the bytes.
 */
export function userMayReadFile(user: User, space: string, ignorePageId?: string): MayReadFile {
  return async (relPath) => {
    if (user.disabled || !(await session.effectiveRole(user, space))) return false;
    const pages = await pagesAt(space, relPath);
    for (const page of pages) {
      const entry = await storage.getEntry(page.id);
      if (!entry || !(await session.effectivePageRole(user, entry))) return false;
    }
    if (pages.length > 0) return true;
    return requireUnindexedFileAccess(user, space, relPath, ignorePageId).then(
      () => true,
      (err) => {
        rethrowRefusal(err);
        if (err instanceof HttpError) return false;
        throw err;
      },
    );
  };
}

/** `requireSessionFileAccess` as a yes/no answer, for a file an export leaves out instead of failing. */
export function sessionMayReadFile(request: FastifyRequest, space: string): MayReadFile {
  return (relPath) =>
    requireSessionFileAccess(request, space, relPath).then(
      () => true,
      (err) => {
        rethrowRefusal(err);
        if (err instanceof HttpError) return false;
        throw err;
      },
    );
}

/** Session caller: throws (401/404) unless the user may read this file (module doc). */
export async function requireSessionFileAccess(request: FastifyRequest, space: string, relPath: string): Promise<void> {
  await session.requireSpaceRole(request, space, 'viewer');
  const pages = await pagesAt(space, relPath);
  if (pages.length > 0) {
    for (const page of pages) {
      try {
        await session.requirePageRole(request, page.id, 'viewer');
      } catch (err) {
        // Match missing-file 404 body so a hidden page file is indistinguishable from an absent path.
        if (err instanceof HttpError && err.status === 404) throw notFound('file');
        throw err;
      }
    }
    return;
  }
  await requireUnindexedFileAccess(request.authUser!, space, relPath);
}

/** A file that would be a page if it were indexed. */
const PAGE_FILE_RE = /\.(mdx?|excalidraw\.svg|pdf|docx|xlsx|pptx|canvas|base)$|\.artifact\//;

export function isPageFile(relPath: string): boolean {
  const rel = relPath.toLowerCase();
  return PAGE_FILE_RE.test(rel) && !/(^|\/)assets\//.test(rel);
}

/**
 * The rules (page ids) that close a file out of the index, though none of them is indexed with it (restrictions outlive
 * the index row, migration 076); undefined when none does. Every one of them has to let the reader in. A rule closes:
 *  - the file it remembers as its page (077; covers a file that carries no id, as after an interrupted restore) and
 *    what is below that page; an indexed restricted page closes the unindexed page files below it too (its attachments
 *    follow the pages that show them, as usual);
 *  - a Markdown file that carries its id in its front matter.
 * Light-footprint pages keep their id in the index only. Paths are compared without regard to case.
 */
export async function unindexedRestrictedIds(space: string, relPath: string): Promise<string[] | undefined> {
  const rules = await query<{ page_id: string; indexed: boolean; last_path: string | null; prefix: string | null; page_only: boolean }>(
    `SELECT a.page_id, a.page_only, p.id IS NOT NULL AS indexed,
            -- A leftover rule whose path another page holds now says nothing about that place.
            CASE WHEN p.id IS NULL AND EXISTS (SELECT 1 FROM pages_index h WHERE h.space_slug = a.space_slug AND h.path = a.last_path)
                 THEN NULL ELSE a.last_path END AS last_path,
            ${rulePrefixSql('a', childPrefixSql('p'))} AS prefix
       FROM page_access a LEFT JOIN pages_index p ON p.id = a.page_id
      WHERE a.space_slug = $1`,
    [space],
  );
  const rel = relPath.toLowerCase();
  const below = (prefix: string): boolean => rel.startsWith(prefix.toLowerCase());
  const pageFile = isPageFile(rel);
  const ids = new Set<string>();
  for (const rule of rules) {
    const own = rule.indexed ? undefined : rule.last_path;
    if (rule.indexed ? pageFile && rule.prefix !== null && below(rule.prefix) : !!own && (rel === own.toLowerCase() || below(`${own}/`) || (!rule.page_only && storage.orphanPrefixes(own).some(below)))) {
      ids.add(rule.page_id);
    }
  }
  const carried = await frontmatterId(space, relPath);
  // By id in any space: a copy of a restricted page is as closed as the page.
  if (carried && (await query('SELECT 1 FROM page_access WHERE page_id = $1', [carried])).length > 0) ids.add(carried);
  return ids.size > 0 ? [...ids] : undefined;
}

async function frontmatterId(space: string, relPath: string): Promise<string | undefined> {
  if (!/\.mdx?$/i.test(relPath)) return undefined;
  const abs = path.join(storage.getSpaceDir(space), relPath);
  const stat = await spaceFs.stat(abs).catch(unlessRefused(null));
  if (!stat?.isFile() || stat.size > 4 * 1024 * 1024) return undefined;
  try {
    const id: unknown = matter(await readRepoTextFile(abs), {}).data.id;
    return typeof id === 'string' && id ? id : undefined;
  } catch (err) {
    rethrowRefusal(err);
    return undefined;
  }
}

export async function requireUnindexedFileAccess(user: User, space: string, relPath: string, ignorePageId?: string): Promise<void> {
  const owned = await fileOwners.userVerdict(user, space, relPath);
  if (owned === 'allow') return;
  if (owned === 'deny') throw notFound('file');
  // A file out of the index that restrictions still close is read only by those every one of them lets in.
  const restrictedIds = await unindexedRestrictedIds(space, relPath);
  if (restrictedIds) {
    const spaceRole = await session.effectiveRole(user, space);
    if (!spaceRole || user.disabled) throw notFound('file');
    for (const id of restrictedIds) {
      if (!roles.resolvePageRole(user.id, spaceRole, await roles.loadUnindexedRuleSources(user.id, id, space))) throw notFound('file');
    }
  }
  const hidden = await pageAccess.hiddenPages(user.id, space, await session.canAdministerSpace(user, space));
  // A restricted page in the trash still references its files: its rules decide, as if it were there.
  const trashed = await trashedNaming(space, relPath, user.id);
  if (hidden.length === 0 && trashed !== 'closed') return;
  const root = storage.getSpaceDir(space);
  const hiddenSources = hidden.map((page) => ({ ...page, space, relPath: page.path, absPath: path.join(root, page.path) }));
  const targets = linkTargetsOf(space);
  if (trashed !== 'closed') {
    if (!(await indexedReference(hidden.map((page) => page.id), relPath, targets)) && !(await anyReferences(hiddenSources, relPath, targets))) return;
  }
  // A restricted page names it: it is to be that page's, whatever its text says tomorrow (the backstop of
  // fileAdoption.ts, for what the upgrade or a change of rules has not reached). Today's answer is not changed by it.
  adoptLater(space, relPath);
  if (trashed === 'open') return;

  // Also shown on a page this user CAN open? Then it is theirs as well.
  const hiddenIds = new Set(hidden.map((page) => page.id));
  const readable = (await storage.listEntryMetadata(space)).filter((e) => !hiddenIds.has(e.id) && e.id !== ignorePageId);
  if ((await indexedReference(readable.map((e) => e.id), relPath, targets)) || (await anyReferences(readable, relPath, targets))) return;
  // 404, not 403: a 403 would confirm the hidden page references this file.
  throw notFound('file');
}

/**
 * The non-page files of `space` that belong ONLY to the `hidden` pages — the
 * rule `requireSessionFileAccess` applies to one file, asked of all of them at
 * once: a file belongs to the pages that reference it, and is withheld when
 * every page referencing it is hidden. A file shared with a page that is not
 * hidden, or used by nothing, is not in the set. Used by a subtree copy
 * (server/copyScope.ts) to leave a hidden page's private attachments behind.
 * `among`: only these files are of interest.
 */
export async function filesOfHiddenPagesOnly(space: string, hidden: ReadonlyArray<{ id: string; path: string; kind: PageKind }>, viewerId: string | null = null, among?: ReadonlySet<string>): Promise<Set<string>> {
  // What the restricted pages in the trash close to this viewer (nobody: git) counts like a hidden page's files.
  const only = await filesClosedByTrash(space, viewerId);
  if (hidden.length === 0 && only.size === 0) return only;
  const root = storage.getSpaceDir(space);
  const targets = linkTargetsOf(space);
  const entries = await storage.listEntryMetadata(space);
  const indexed = new Set(entries.map((entry) => entry.id));
  const hiddenIds = new Set(hidden.map((page) => page.id));
  for (const page of hidden) {
    const source: PageSource = { ...page, space, relPath: page.path, absPath: path.join(root, page.path) };
    for (const ref of await pageReferences(source, targets, !indexed.has(page.id))) only.add(ref);
  }
  // Joined with the files: a link to a folder is an 'asset' row too, and the folder is not the page's.
  const named = await query<{ path: string }>(
    `SELECT DISTINCT f.path FROM page_links l JOIN space_files f ON f.space_slug = $1 AND f.path = l.target_path
      WHERE l.kind = 'asset' AND l.source_page_id = ANY($2::text[]) AND NOT ${WRITTEN_BY_GUEST}`,
    [space, [...hiddenIds]],
  );
  for (const row of named) only.add(row.path);
  if (among) for (const file of only) if (!among.has(file)) only.delete(file);
  if (only.size === 0) return only;

  const shown = await query<{ path: string }>(
    `SELECT DISTINCT l.target_path AS path FROM page_links l JOIN pages_index p ON p.id = l.source_page_id
      WHERE l.kind = 'asset' AND l.target_path = ANY($1::text[]) AND p.space_slug = $2 AND NOT (p.id = ANY($3::text[])) AND NOT ${WRITTEN_BY_GUEST}`,
    [[...only], space, [...hiddenIds]],
  );
  for (const row of shown) only.delete(row.path);
  for (const entry of entries) {
    if (only.size === 0) break;
    if (hiddenIds.has(entry.id)) continue;
    for (const ref of await pageReferences(entry, targets)) only.delete(ref);
    if (only.size === 0) break;
  }
  return only;
}

/** True when `relPath` under `root` is a regular file reached without crossing a symlink. */
async function isPlainFileInside(root: string, relPath: string): Promise<boolean> {
  try {
    await assertInsideOwnRepo(root); // realpath below would follow a content root that became a link
    const [realRoot, realFile] = await Promise.all([spaceFs.realpath(root), spaceFs.realpath(path.join(root, relPath))]);
    if (realFile !== path.join(realRoot, relPath)) return false;
    return (await spaceFs.stat(realFile)).isFile();
  } catch (err) {
    rethrowRefusal(err);
    return false;
  }
}

/**
 * The bytes of a file an exported page shows, by the rules of `/files`: never a dot segment or a `*.folio` file, never
 * through a symlink, and only when `mayRead` (the caller's own access rule) lets this reader have it. One larger than
 * `maxBytes` is not read.
 */
export async function readFileForExport(space: string, rawPath: string, mayRead: MayReadFile, maxBytes = Infinity): Promise<Buffer | 'too large' | undefined> {
  const relPath = normalizeFilePath(rawPath);
  if (!relPath || !(await mayRead(relPath))) return undefined;
  const root = storage.getSpaceDir(space);
  if (!(await isPlainFileInside(root, relPath))) return undefined;
  const file = await openInOwnRepo(path.join(root, relPath));
  try {
    if ((await file.stat()).size > maxBytes) return 'too large';
    return await file.readFile();
  } finally {
    await file.close();
  }
}

/** Whether every member of `space` may read the file: by the pages that are neither restricted nor in `.agent`. */
async function openToSpace(space: string, relPath: string): Promise<boolean> {
  const closed = await pageAccess.restrictedPageIds(space);
  const pages = await pagesAt(space, relPath);
  if (pages.length > 0) return !pages.some((page) => closed.has(page.id));
  if (await unindexedRestrictedIds(space, relPath)) return false;
  const entries = await storage.listEntryMetadata(space);
  const owned = await fileOwners.setVerdict(new Set(entries.filter((e) => !closed.has(e.id)).map((e) => e.id)), space, relPath);
  if (owned !== 'unowned') return owned === 'allow';
  const hidden = entries.filter((e) => closed.has(e.id)).map((e) => ({ id: e.id, path: e.relPath, kind: e.kind }));
  return !(await filesOfHiddenPagesOnly(space, hidden)).has(relPath);
}

/**
 * Read a page's repository cover for a card a whole conversation sees: the viewer has to be able to open the page and
 * the file, and the file has to be open to the space.
 */
export async function readRepositoryCover(entry: PageIndexEntry, viewer: User, reference: string, maxBytes: number): Promise<Buffer | undefined> {
  const relPath = resolveReference(reference, entry.relPath, entry.space);
  if (!relPath || !(await session.effectivePageRole(viewer, entry))) return undefined;
  const pages = await pagesAt(entry.space, relPath);
  for (const page of pages) {
    const indexed = await storage.getEntry(page.id);
    if (!indexed || !(await session.effectivePageRole(viewer, indexed))) return undefined;
  }
  if (!pages.length) await requireUnindexedFileAccess(viewer, entry.space, relPath);
  if (!(await openToSpace(entry.space, relPath))) return undefined;
  const root = storage.getSpaceDir(entry.space);
  if (!(await isPlainFileInside(root, relPath))) return undefined;
  const file = await openInOwnRepo(path.join(root, relPath));
  try {
    const stat = await file.stat();
    if (!stat.isFile() || stat.size === 0 || stat.size > maxBytes) return undefined;
    const data = Buffer.alloc(stat.size);
    const { bytesRead } = await file.read(data, 0, stat.size, 0);
    return bytesRead === stat.size ? data : undefined;
  } finally {
    await file.close();
  }
}

// ---------------------------------------------------------------------------
// Route
// ---------------------------------------------------------------------------

/**
 * Registered by server/index.ts as its own Fastify scope, outside the
 * blanket requireSession hook: a share guest has no session, and this route
 * does its own share-token-or-session check (see index.ts's comment there).
 */
export async function registerFileRoutes(app: FastifyInstance): Promise<void> {
  await app.register(fastifyStatic, { root: storage.REPOS_DIR, serve: false });

  app.get(
    '/files/:space/*',
    {
      // Runs after @fastify/static has set its own headers, for 200, 206 and
      // 304 alike; an error status (4xx/5xx) is left exactly as it was.
      onSend: async (request, reply, payload) => {
        const headers = pendingFileHeaders.get(request);
        if (headers && reply.statusCode < 400) reply.headers(headers);
        return payload;
      },
    },
    async (request, reply) => {
      const { space, '*': rest } = request.params as { space: string; '*': string };
      const relPath = normalizeFilePath(rest);
      if (!relPath) throw notFound('file');

      const shareToken = queryString(request.query, 'share');
      if (shareToken) {
        const scope = await resolveShareScope(shareToken); // undefined for unknown OR revoked
        if (!scope) return reply.status(401).send({ error: 'invalid or revoked share token' });
        // Decided from the share's page set and its pages' own content alone,
        // before the filesystem is consulted: 403 here says nothing about
        // whether a file outside the grant exists.
        if (!(await mayReadFile({ kind: 'share', scope }, space, relPath))) return reply.status(403).send({ error: 'share link does not grant access to this file' });
      } else {
        const resolved = await session.resolveAuth(request);
        if (resolved) {
          request.authUser = resolved.user;
          request.tokenScopes = resolved.tokenScopes;
          setSentryUser(resolved.user.id);
          await requireSessionFileAccess(request, space, relPath);
        } else if (await getPublicSpace(space)) {
          // No session, but the space is published (public sites): its public
          // pages and the files they reference are open to anyone.
          if (!(await mayReadFile({ kind: 'public' }, space, relPath))) return reply.status(403).send({ error: 'this file is not part of the public site' });
        } else {
          return reply.status(401).send({ error: 'authentication required' });
        }
      }

      const root = storage.getSpaceDir(space);
      if (!(await isPlainFileInside(root, relPath))) throw notFound('file');
      // The headers describe the very file that is sent: `relPath` is what was
      // authorized and checked above, and sendFile opens `root` + `relPath`
      // (it encodeURI()s the path before @fastify/send decodes it again, so
      // nothing is decoded a second time — a test pins this).
      const headers = await serveHeadersForPath(path.join(root, relPath), path.basename(relPath));
      if (!headers) throw notFound('file'); // vanished since the check, or not a regular file any more
      // Who may read a file changes without the file changing: no cache may answer for this route on its own.
      pendingFileHeaders.set(request, { ...headers, 'cache-control': 'private, no-cache' });
      // Without a session a whiteboard is a picture. `authUser` is set above for a session only.
      if (!request.authUser && /\.excalidraw\.svg$/i.test(relPath)) return reply.send(boardPicture(await spaceFs.readFile(path.join(root, relPath), 'utf8')));
      return reply.sendFile(relPath, root);
    },
  );
}
