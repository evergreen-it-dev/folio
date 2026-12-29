/**
 * Trash round (DEV-PLAN "Round 27 — trash: restoring what was deleted") —
 * the business half of the trash API: list, restore, permanent delete,
 * "empty the trash", and the retention setting with its LAZY purge.
 *
 * Same layering as server/access/routes.ts: every function here takes the
 * acting User and does its own authorization, so the whole surface is
 * directly unit-testable against a real PG schema + real fs (this codebase
 * has no HTTP-level test harness); server/trash/routes.ts is only thin
 * Fastify plumbing over these.
 *
 * Visibility/authorization (spec item 4): a space's own admin sees that
 * space's items; an INSTANCE admin sees everything. The latter is a
 * deliberate, explicit exception to the access round's "no instance-admin
 * content bypass" rule: emptying/restoring the instance's trash is
 * ADMINISTRATION of the instance (like managing memberships), not silent
 * reading of a living space's content — and for a deleted SPACE there is no
 * space_members row left to hold any narrower right (the cascade destroyed
 * them; that destruction is exactly what restore undoes). A deleted space
 * additionally stays visible to whoever was its admin per the snapshot in
 * `payload`, so the admin who deleted their own space can bring it back
 * without escalating to an instance admin.
 *
 * A personal access token never carries the instance-admin `all` scope nor
 * reaches a `kind='space'` item: both need a cookie session (`viaToken`).
 */
import { randomUUID } from 'node:crypto';
import type { Stats } from 'node:fs';
import * as fs from 'node:fs/promises';
import * as path from 'node:path';
import type { PageKind, TrashItemInfo, TrashKind, TrashListResponse, TrashRestoreResponse, User } from '../../shared/contracts.js';
import { officeFormat } from '../../shared/contracts.js';
import * as storage from '../storage.js';
import { mkdirInRepo } from '../repoBoundary.js';
import { parseNewPageMode } from '../../shared/newPageMode.js';
import type { RestoredAccess, TrashPagePayload, TrashSpaceSnapshot } from '../storage.js';
import * as store from '../auth/store.js';
import * as roles from '../access/roles.js';
import * as git from '../git.js';
import * as gitSync from '../gitSync.js';
import * as collab from '../collab.js';
import { decodeScenePayload, extractScenePayload } from '../confluenceWhiteboard.js';
import { query, queryOn, queryOne, withTransaction } from '../db/pool.js';
import type { PoolClient } from 'pg';
import { withSpaceLock } from '../db/redis.js';
import { removeSpaceToken } from '../gitCredentials.js';
import { badRequest, conflict, forbidden, notFound } from '../errors.js';
import * as proposals from '../proposals.js';
import { restoreJournal } from '../journal.js';
import { canReadTrashedTarget, dropRulesOfPurgedItem, MemberCache, resolveRestoredAccess } from './access.js';
import { cleanupEmptyTrashDirs, getTrashRoot } from './paths.js';
import * as restoring from './restoring.js';
import { planPurge, purgeFiles, renameWithRecords, restoreFileRecords, sealFilesOfItem, sealTaken, wakeRestored } from '../fileLifecycle.js';
import { adoptAfterChange } from '../fileAdoption.js';
import { markRestrictedOwners } from '../fileOwners.js';
import type { RestoringMarker, RestoringRule } from './restoring.js';
import { withRestoreLock } from './restoreLock.js';

const TRASH_KINDS: TrashKind[] = ['doc', 'board', 'table', 'pdf', 'office', 'form', 'canvas', 'base', 'artifact', 'folder', 'space'];
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export interface TrashRow {
  id: string;
  space_slug: string;
  page_id: string;
  kind: TrashKind;
  orig_path: string;
  title: string;
  deleted_by: string | null;
  deleted_at: string;
  trash_path: string;
  children_count: number;
  /** kind='space': the full snapshot; any other kind: the page access rules the item carries (see ./access.ts); null when it carries none. */
  payload: (TrashPagePayload & Partial<TrashSpaceSnapshot>) | null;
  /**
   * A restore in progress (./restoring.ts). A purge leaves the item alone while any of its content is in the trash or at
   * its destination, when it is a space whose restore already registered it again, and when the marker or the disk
   * cannot be read (restoreBlocksPurge).
   */
  restoring?: RestoringMarker | null;
  /** Whether the column is SQL non-NULL (distinguishes `'null'::jsonb` from NULL, which node-pg both parse as `null`). */
  has_restoring?: boolean;
}

const SELECT_TRASH = 'SELECT *, restoring IS NOT NULL AS has_restoring FROM trash_items';

interface TrashRowJoined extends TrashRow {
  deleted_by_name: string | null;
}

async function pathExists(p: string): Promise<boolean> {
  try {
    await fs.access(p);
    return true;
  } catch {
    return false;
  }
}

/** The leaf page kinds a shape-(2) sibling children directory can ride along with (see restorePageItem) — never 'folder' (that's the whole-directory shape, handled as a single unit already) or 'space'. */
const LEAF_TRASH_KINDS = new Set<TrashKind>(['doc', 'board', 'table', 'pdf', 'office', 'form', 'canvas', 'base', 'artifact']);

// ---------------------------------------------------------------------------
// Visibility scope
// ---------------------------------------------------------------------------

type TrashScope = 'all' | Set<string>;

async function trashScopeFor(user: User, viaToken: boolean): Promise<TrashScope> {
  if (user.isAdmin && !viaToken) return 'all';
  // The space admin of access/roles.ts (direct or, since 053, via a group); a system user never administers.
  const memberships = await roles.spaceRolesForUser(roles.roleSubject(user, user.isSystem === true));
  return new Set(
    Object.entries(memberships)
      .filter(([, role]) => role === 'admin')
      .map(([slug]) => slug),
  );
}

function rowVisible(row: TrashRow, user: User, scope: TrashScope, viaToken: boolean): boolean {
  if (viaToken && row.kind === 'space') return false;
  if (scope === 'all') return true;
  // A deleted SPACE has no space_members rows left to check against — the
  // snapshot is the only surviving record of who administered it. Never the
  // live scope: a newer space may hold the same slug (legacy collisions).
  if (row.kind === 'space') {
    return (row.payload?.members ?? []).some((m) => m.userId === user.id && m.role === 'admin');
  }
  return scope.has(row.space_slug);
}

async function requireVisibleRow(actor: User, id: string, viaToken: boolean): Promise<TrashRow> {
  if (!UUID_RE.test(id)) throw notFound('trash item');
  const row = await queryOne<TrashRow>(`${SELECT_TRASH} WHERE id = $1`, [id]);
  if (!row) throw notFound('trash item');
  const scope = await trashScopeFor(actor, viaToken);
  if (!rowVisible(row, actor, scope, viaToken)) {
    // Same refusal as requireCookieAuth, only when this actor's browser session would see the row.
    if (viaToken && rowVisible(row, actor, await trashScopeFor(actor, false), false)) throw forbidden('not available via API token');
    throw forbidden('requires admin role in this space, or instance admin');
  }
  return row;
}

// ---------------------------------------------------------------------------
// Filesystem plumbing
// ---------------------------------------------------------------------------

/** Resolves a row's trash_path against the trash root, refusing anything that escapes it (trash_path comes from the DB, but a traversal there must still never reach the rest of the disk). */
function trashAbsPath(trashPath: string): string {
  const root = getTrashRoot();
  const abs = path.resolve(root, trashPath);
  if (abs === root || (!abs.startsWith(root + path.sep) && !abs.startsWith(root + '/'))) throw badRequest('invalid trash path');
  return abs;
}

/** A purged deleted space takes its git token along (the next space of that slug must not inherit it), unless a live space or another deleted space (legacy collisions) holds the slug. Runs while the row still reserves the slug. */
async function forgetPurgedSpaceToken(row: TrashRow): Promise<void> {
  if (row.kind !== 'space') return;
  const held = await queryOne<{ held: boolean }>(
    `SELECT EXISTS(SELECT 1 FROM spaces WHERE slug = $1) OR EXISTS(SELECT 1 FROM trash_items WHERE space_slug = $1 AND kind = 'space' AND id <> $2) AS held`,
    [row.space_slug, row.id],
  );
  if (held?.held) return;
  await removeSpaceToken(row.space_slug).catch((err) => {
    // eslint-disable-next-line no-console
    console.error(`[trash] could not remove the git token of purged space "${row.space_slug}":`, err);
  });
}

/**
 * What a row owns on disk: its trash_path and, for a leaf page, the same-named
 * sibling children directory deletePage may have moved along with it
 * (relPathStem, as storage.deletePage). No sibling when the stem could resolve
 * anywhere but next to the file: an empty stem would name the parent.
 */
function ownedTrashPaths(row: Pick<TrashRow, 'trash_path' | 'kind' | 'orig_path'>): { main: string; sibling?: string } {
  const main = trashAbsPath(row.trash_path);
  if (!LEAF_TRASH_KINDS.has(row.kind)) return { main };
  const sibling = path.join(path.dirname(main), storage.relPathStem(row.orig_path, row.kind as PageKind));
  if (path.dirname(sibling) !== path.dirname(main) || sibling === main) return { main };
  return { main, sibling };
}

/** lstat that answers null only for a confirmed absence (ENOENT); any other error (EACCES, EIO) is rethrown. */
async function lstatOrNull(p: string): Promise<Stats | null> {
  try {
    return await fs.lstat(p);
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === 'ENOENT') return null;
    throw err;
  }
}

/** The owned paths actually on disk, whatever their type: deletePage moves a symlinked children directory as the link itself. */
async function presentTrashPaths(owned: { main: string; sibling?: string }): Promise<{ main?: string; sibling?: string }> {
  const main = (await lstatOrNull(owned.main)) ? owned.main : undefined;
  const sibling = owned.sibling && (await lstatOrNull(owned.sibling)) ? owned.sibling : undefined;
  return { main, sibling };
}

/** Sibling first, main path last: a failure leaves the main path, so the row (kept by the caller) still matches what is on disk. */
async function removeTrashFiles(row: TrashRow): Promise<void> {
  const owned = ownedTrashPaths(row);
  const { main, sibling } = await presentTrashPaths(owned);
  if (sibling) await fs.rm(sibling, { recursive: true, force: true });
  if (main) await fs.rm(main, { recursive: true, force: true });
  await cleanupEmptyTrashDirs(path.dirname(owned.main));
}

/** The row as it is now: re-read under the space lock, since deletePage/deleteSpace insert it before moving the files. */
function rereadRow(id: string): Promise<TrashRow | undefined> {
  return queryOne<TrashRow>(`${SELECT_TRASH} WHERE id = $1`, [id]);
}

/** The last step of a purge: the row goes, and with it, in one transaction, what is kept under the ids it holds. `sealFiles`: purgeFiles did not run. Returns the rows deleted. */
async function deletePurgedRow(row: TrashRow, sealFiles = false): Promise<number> {
  return withTransaction(async (client) => {
    if (sealFiles) await sealFilesOfItem(row.id, queryOn(client));
    const deleted = (await client.query('DELETE FROM trash_items WHERE id = $1', [row.id])).rowCount ?? 0;
    if (deleted) {
      if (row.restoring) await restoring.dropInsertedRules(row.restoring, queryOn(client));
      await dropRulesOfPurgedItem(row, queryOn(client));
    }
    return deleted;
  });
}

/**
 * Runs under the space lock, right after a `kind='space'` row was deleted. Page rows trashed before the space went
 * keep its slug reserved for good (nobody but an instance admin sees them, retention is off by default); once no live
 * space and no other deleted space holds the slug, those that belong to this incarnation (deleted_at <= the space's)
 * go too. Files first, a row is kept when its files cannot be removed. Returns the rows deleted.
 */
async function purgeDeletedSpaceLeftovers(spaceRow: TrashRow): Promise<number> {
  if (spaceRow.kind !== 'space') return 0;
  const held = await queryOne<{ held: boolean }>(
    `SELECT EXISTS(SELECT 1 FROM spaces WHERE slug = $1) OR EXISTS(SELECT 1 FROM trash_items WHERE space_slug = $1 AND kind = 'space') AS held`,
    [spaceRow.space_slug],
  );
  if (held?.held) return 0;
  const leftovers = await query<TrashRow>(`${SELECT_TRASH} WHERE space_slug = $1 AND kind <> 'space' AND deleted_at <= $2`, [
    spaceRow.space_slug,
    spaceRow.deleted_at,
  ]);
  let removed = 0;
  for (const row of leftovers) {
    if (await restoring.restoreBlocksPurge(row)) continue;
    try {
      await removeTrashFiles(row);
    } catch (err) {
      // eslint-disable-next-line no-console
      console.error(`[trash] purged space "${row.space_slug}": failed to remove ${row.trash_path}, keeping its row:`, err);
      continue;
    }
    await purgeFiles(row);
    removed += await deletePurgedRow(row);
  }
  return removed;
}

/**
 * Purges rows one by one, each row only after its files are gone: a row never
 * vanishes while its files stay (the boot backfill would list them again, without
 * their access rules). A failed removal is logged and the row kept.
 * The space lock per row (its TTL is not renewed), the row re-read under it (gone: skipped).
 * Returns the rows actually deleted (a concurrent purge never counts one twice).
 */
async function purgeRows(rows: TrashRow[], label: string): Promise<number> {
  let removed = 0;
  for (const stale of rows) {
    removed += await withSpaceLock(stale.space_slug, async () => {
      const row = await rereadRow(stale.id);
      if (!row) return 0;
      if (await restoring.restoreBlocksPurge(row)) return 0;
      try {
        await removeTrashFiles(row);
      } catch (err) {
        // eslint-disable-next-line no-console
        console.error(`[trash] ${label}: failed to remove ${row.trash_path}, keeping its row:`, err);
        return 0;
      }
      await forgetPurgedSpaceToken(row);
      await purgeFiles(row);
      const deleted = await deletePurgedRow(row);
      return deleted + (deleted ? await purgeDeletedSpaceLeftovers(row) : 0);
    });
  }
  return removed;
}

// ---------------------------------------------------------------------------
// Retention: NO auto-purge by default (retention_days NULL); when a period
// is set, the purge is LAZY — it runs when the trash list is opened (spec
// item 6), never on a background timer.
// ---------------------------------------------------------------------------

export async function getTrashSettings(): Promise<{ retentionDays: number | null }> {
  const row = await queryOne<{ retention_days: number | null }>('SELECT retention_days FROM trash_settings WHERE id = 1');
  return { retentionDays: row?.retention_days ?? null };
}

export async function setTrashRetention(actor: User, retentionDays: number | null): Promise<{ retentionDays: number | null }> {
  if (!actor.isAdmin) throw forbidden('requires instance admin');
  await query(
    'INSERT INTO trash_settings (id, retention_days) VALUES (1, $1) ON CONFLICT (id) DO UPDATE SET retention_days = EXCLUDED.retention_days',
    [retentionDays],
  );
  return { retentionDays };
}

async function purgeExpiredLazily(): Promise<void> {
  const { retentionDays } = await getTrashSettings();
  if (retentionDays === null) return;
  const cutoff = new Date(Date.now() - retentionDays * 24 * 60 * 60 * 1000);
  const rows = await query<TrashRow>('SELECT * FROM trash_items WHERE deleted_at < $1', [cutoff]);
  await purgeRows(rows, 'lazy purge');
}

// ---------------------------------------------------------------------------
// GET /api/trash
// ---------------------------------------------------------------------------

export interface TrashListFilters {
  space?: string;
  kind?: string;
  /** yyyy-mm-dd (inclusive start-of-day, UTC). */
  from?: string;
  /** yyyy-mm-dd (inclusive whole day, UTC). */
  to?: string;
  /** 1..500, default 100 — an out-of-range or non-integer value falls back to the default. */
  limit?: number;
  /** >=0, default 0 — a negative or non-integer value falls back to the default. */
  offset?: number;
}

/**
 * `canRead` false = the item is a restricted page the caller was never let
 * into (see access.ts canReadTrashedTarget): the list shows that something
 * was deleted, and by whom and when, but not what it was called or where it
 * lived (the path is made of the title).
 */
function rowToInfo(row: TrashRowJoined, canRead = true): TrashItemInfo {
  return {
    id: row.id,
    space: row.space_slug,
    pageId: row.page_id,
    kind: row.kind,
    origPath: canRead ? row.orig_path : '',
    title: canRead ? row.title : '',
    ...(canRead ? {} : { restricted: true }),
    deletedBy: row.deleted_by ? { id: row.deleted_by, name: row.deleted_by_name ?? '' } : null,
    deletedAt: new Date(row.deleted_at).toISOString(),
    childrenCount: row.children_count,
  };
}

function clampLimit(v: number | undefined): number {
  return Number.isInteger(v) && v! >= 1 && v! <= 500 ? v! : 100;
}
function clampOffset(v: number | undefined): number {
  return Number.isInteger(v) && v! >= 0 ? v! : 0;
}

export async function listTrash(actor: User, viaToken: boolean, filters: TrashListFilters = {}): Promise<TrashListResponse> {
  await purgeExpiredLazily();
  const scope = await trashScopeFor(actor, viaToken);
  const rows = await query<TrashRowJoined>(
    'SELECT t.*, u.name AS deleted_by_name FROM trash_items t LEFT JOIN users u ON u.id = t.deleted_by ORDER BY t.deleted_at DESC',
  );

  // Visible to the actor, BEFORE any of the filters below — `spaces` backs
  // the filter-by-space select itself, so it must list every space the
  // actor could filter to, not just the ones on the current page.
  const visibleRows = rows.filter((row) => rowVisible(row, actor, scope, viaToken));
  const spaces = Array.from(new Set(visibleRows.map((row) => row.space_slug))).sort();

  const kindFilter = TRASH_KINDS.includes(filters.kind as TrashKind) ? (filters.kind as TrashKind) : undefined;
  const fromTs = filters.from ? Date.parse(filters.from) : Number.NaN;
  const toTs = filters.to ? Date.parse(filters.to) + 24 * 60 * 60 * 1000 : Number.NaN; // inclusive whole "to" day

  const filtered = visibleRows
    .filter((row) => !filters.space || row.space_slug === filters.space)
    .filter((row) => !kindFilter || row.kind === kindFilter)
    .filter((row) => {
      const ts = new Date(row.deleted_at).getTime();
      if (!Number.isNaN(fromTs) && ts < fromTs) return false;
      if (!Number.isNaN(toTs) && ts >= toTs) return false;
      return true;
    });

  const limit = clampLimit(filters.limit);
  const offset = clampOffset(filters.offset);
  const members = new MemberCache();
  const items: TrashItemInfo[] = [];
  for (const row of filtered.slice(offset, offset + limit)) items.push(rowToInfo(row, await canReadTrashedTarget(actor, row, members)));
  return { items, total: filtered.length, spaces };
}

// ---------------------------------------------------------------------------
// POST /api/trash/:id/restore
// ---------------------------------------------------------------------------

/** Page-file extensions, longest-suffix first — `.table.md` must be stripped whole before plain `.md` gets a chance (same trap storage.titleFallback documents). */
const PAGE_EXTS = ['.table.md', '.excalidraw.svg', '.pdf', '.docx', '.xlsx', '.pptx', '.md', '.mdx', '.artifact'];

function splitRelExt(rel: string): { base: string; ext: string } {
  const lower = rel.toLowerCase();
  for (const ext of PAGE_EXTS) {
    if (lower.endsWith(ext)) return { base: rel.slice(0, rel.length - ext.length), ext: rel.slice(rel.length - ext.length) };
  }
  return { base: rel, ext: '' }; // directory (kind=folder), or an exotic backfilled file
}

/** `notes/plan.md` -> `notes/plan-restored.md`, then `notes/plan-restored-2.md`, ... (spec item 5: on conflict NEVER overwrite — restore alongside and tell the truth). */
function suffixedRel(orig: string, n: number): string {
  const { base, ext } = splitRelExt(orig);
  return n === 1 ? `${base}-restored${ext}` : `${base}-restored-${n}${ext}`;
}

/** The item's files: its main path and, when it rode along, the sibling children directory (ownedTrashPaths). */
async function requireTrashContent(row: TrashRow): Promise<{ main: string; sibling?: string }> {
  const owned = ownedTrashPaths(row);
  const { main, sibling } = await presentTrashPaths(owned);
  if (!main) {
    // Every owned path confirmed gone (hand-cleaned trash dir, older purge
    // crash): a row pointing at nothing only misleads; drop it. A sibling
    // still on disk keeps the row, so a purge can still remove it.
    if (!sibling && !row.restoring && !row.has_restoring) {
      await forgetPurgedSpaceToken(row);
      await deletePurgedRow(row, true);
      await cleanupEmptyTrashDirs(path.dirname(owned.main));
    }
    throw notFound('trash item content');
  }
  return { main, sibling };
}

/** See its call site in restorePageItem — best-effort, never blocks the restore itself. */
async function syncLiveBoardAfterRestore(id: string): Promise<void> {
  if (!collab.isLiveBoard(id)) return; // nothing open to desync — a future open seeds itself normally from the file
  const svg = await storage.readBoardSvg(id);
  const payload = extractScenePayload(svg);
  if (!payload) return;
  const scene = decodeScenePayload(payload);
  await collab.editBoardScene(id, scene);
}

/**
 * Where a file of the trashed item lives after the restore, from where it
 * lived when it was deleted: the item's own file, and what is below it (the
 * directory of a folder item; the same-named children directory of a leaf).
 * The restore may land under a `-restored` name, so paths cannot be compared
 * as they were; ids are the first match, this is the fallback for a file that
 * has no id of its own (pdf/office).
 */
function restoredPathMapper(row: TrashRow, destRel: string): (oldRel: string) => string | undefined {
  const orig = row.orig_path;
  if (row.kind === 'folder') {
    return (oldRel) => (oldRel === orig ? destRel : orig && oldRel.startsWith(`${orig}/`) ? `${destRel}${oldRel.slice(orig.length)}` : undefined);
  }
  const kind = row.kind as PageKind;
  const childPrefix = (rel: string): string => {
    const slash = rel.lastIndexOf('/');
    return `${slash === -1 ? '' : rel.slice(0, slash + 1)}${storage.relPathStem(rel, kind)}/`;
  };
  const from = childPrefix(orig);
  const to = childPrefix(destRel);
  return (oldRel) => (oldRel === orig ? destRel : oldRel.startsWith(from) ? `${to}${oldRel.slice(from.length)}` : undefined);
}

const NOT_FINISHED = 'a restore of this item is not finished and cannot continue yet';

/** The rules of a resolved restore as the marker keeps them. */
function markerRules(access: RestoredAccess | undefined): RestoringRule[] {
  if (!access) return [];
  const paths = new Map([...access.byPath].map(([rel, rule]) => [rule, rel]));
  return [...access.byId].map(([pageId, rule]) => {
    const rel = paths.get(rule);
    return { pageId, ...rule, ...(rel === undefined ? {} : { path: rel }) };
  });
}

/**
 * Inserts the rules of the pages that have a place in the restore and records in the marker which rows were really
 * inserted. An id that another page holds meanwhile must not carry the rule: it is kept under an id of its own, so that
 * only the restored path matches it.
 */
async function insertMarkerRules(client: PoolClient, space: string, marker: RestoringMarker): Promise<void> {
  const held = await client.query<{ id: string }>('SELECT id FROM pages_index WHERE id = ANY($1::text[])', [marker.rules.map((rule) => rule.pageId)]);
  const taken = new Set(held.rows.map((row) => row.id));
  marker.rules = marker.rules.map((rule) => (taken.has(rule.pageId) ? { ...rule, pageId: `restoring-${randomUUID()}` } : rule));
  marker.inserted = [];
  for (const { pageId, path: rel, ...rule } of marker.rules) {
    if (rel === undefined) continue;
    if (await storage.insertPageAccess(client, pageId, rule, { space, path: rel })) marker.inserted.push(pageId);
    // A rule that was waiting under this id stays as it is, and waits where the file is going.
    else await client.query('UPDATE page_access SET space_slug = $2, last_path = $3 WHERE page_id = $1 AND NOT EXISTS (SELECT 1 FROM pages_index p WHERE p.id = $1)', [pageId, space, rel]);
  }
}

async function saveMarker(run: typeof query, id: string, marker: RestoringMarker): Promise<void> {
  await run('UPDATE trash_items SET restoring = $2::jsonb WHERE id = $1', [id, JSON.stringify(marker)]);
}

/** The ids the trashed files do not carry, at their restored paths: the main pdf/office/artifact, and a light-footprint item's docs. */
function claimsOf(row: TrashRow, mapPath: (oldRel: string) => string | undefined): RestoringMarker['claims'] {
  const claims = new Map<string, string>();
  const lower = row.orig_path.toLowerCase();
  const main = row.kind === 'space' ? undefined : mapPath(row.orig_path);
  if (row.page_id && main !== undefined && (lower.endsWith('.pdf') || officeFormat(lower) || row.kind === 'artifact')) claims.set(main, row.page_id);
  const ids = (row.payload as { ids?: unknown } | null)?.ids;
  for (const item of (Array.isArray(ids) ? ids : []) as Array<{ pageId?: unknown; relPath?: unknown }>) {
    if (typeof item?.pageId !== 'string' || typeof item.relPath !== 'string') continue;
    const rel = mapPath(item.relPath);
    if (rel !== undefined) claims.set(rel, item.pageId);
  }
  return [...claims].map(([rel, pageId]) => ({ path: rel, pageId }));
}

/** The property sidecars a trash item recorded (TrashPagePayload.props), at their restored paths. */
function sidecarsOf(row: TrashRow, mapPath: (oldRel: string) => string | undefined): NonNullable<RestoringMarker['sidecars']> {
  const props = (row.payload as { props?: unknown } | null)?.props;
  const out: NonNullable<RestoringMarker['sidecars']> = [];
  for (const item of (Array.isArray(props) ? props : []) as Array<{ path?: unknown; content?: unknown }>) {
    if (typeof item?.path !== 'string' || typeof item.content !== 'string') continue;
    const target = mapPath(item.path);
    if (target) out.push({ path: target, content: item.content });
  }
  return out;
}

/** From a path under data/repos to the form the marker keeps. */
const reposRel = (abs: string): string => path.relative(storage.REPOS_DIR, abs).split(path.sep).join('/');

/** Moves the content of a page item into the space. The marker and the rules are committed before the first rename. */
async function movePageItem(actor: User, row: TrashRow, space: string): Promise<string> {
  // Shape (2) (see storage.ts getSubtree's doc comment): a leaf page can
  // have brought a same-named sibling children directory into trash along
  // with it (ownedTrashPaths). Restore must bring it back too, at
  // whatever name the file itself ends up restored under, so the pairing
  // never drifts apart even when a conflict forces a `-restored` suffix.
  const { main: srcAbs, sibling: srcChildDirAbs } = await requireTrashContent(row);
  const destChildDirAbsFor = (destAbs: string, rel: string): string =>
    path.join(path.dirname(destAbs), storage.relPathStem(rel, row.kind as PageKind));
  const destConflicts = async (spaceRoot: string, rel: string): Promise<boolean> => {
    const destAbs = path.join(spaceRoot, rel);
    if (await pathExists(destAbs)) return true;
    return srcChildDirAbs ? pathExists(destChildDirAbsFor(destAbs, rel)) : false;
  };

  const spaceRoot = storage.getSpaceDir(space);
  let destRel = row.orig_path;
  if (await destConflicts(spaceRoot, destRel)) {
    let n = 1;
    do {
      destRel = suffixedRel(row.orig_path, n++);
    } while (await destConflicts(spaceRoot, destRel));
  }
  const destAbs = path.join(spaceRoot, destRel);
  const mapPath = restoredPathMapper(row, destRel);
  // The page access rules the item carries, checked against the space as it
  // is now — BEFORE anything moves, so a failure here leaves the item in the
  // trash untouched.
  const rules = markerRules(await resolveRestoredAccess(row, space, actor, mapPath));
  await mkdirInRepo(path.dirname(destAbs));
  const marker: RestoringMarker = {
    version: 1,
    space,
    item: reposRel(destAbs),
    destRel,
    rootPath: storage.getRootPath(space),
    lightFootprint: storage.isLightFootprintSpace(space),
    rules,
    claims: claimsOf(row, mapPath),
    inserted: [],
    sidecars: sidecarsOf(row, mapPath),
    ...(srcChildDirAbs
      ? { childDir: { from: path.relative(getTrashRoot(), srcChildDirAbs).split(path.sep).join('/'), to: reposRel(destChildDirAbsFor(destAbs, destRel)) } }
      : {}),
  };
  // The rules exist before the files do: no scan, commit or crash finds the content without them.
  await withTransaction(async (client) => {
    await sealTaken(space, row.id, queryOn(client));
    await insertMarkerRules(client, space, marker);
    await saveMarker(queryOn(client), row.id, marker);
  });
  /** Takes the rules and the marker back; the first error is the one to report. */
  const undo = () =>
    restoring.settleHeld(row.id).catch((err) => {
      // eslint-disable-next-line no-console
      console.error(`[trash] could not undo the restore of ${row.trash_path}, keeping its marker:`, err);
    });
  try {
    await renameWithRecords(srcAbs, destAbs, fs.rename);
  } catch (err) {
    await undo();
    throw err;
  }
  if (srcChildDirAbs) {
    try {
      await renameWithRecords(srcChildDirAbs, destChildDirAbsFor(destAbs, destRel), fs.rename);
    } catch (err) {
      // Two renames are not atomic — put the file back in trash before
      // rethrowing so a partial restore never lands on disk (same
      // rollback shape as deletePage/movePage/renamePageSlug).
      await renameWithRecords(destAbs, srcAbs, fs.rename);
      await undo();
      throw err;
    }
  }
  // The property sidecars the item took along (boards / files), at the restored paths.
  await restoring.writeSidecars(marker);
  return destRel;
}

async function restorePageItem(actor: User, staleRow: TrashRow): Promise<TrashRestoreResponse> {
  const space = staleRow.space_slug;
  const result = await withSpaceLock(space, async () => {
    if (!(await storage.spaceExists(space))) {
      if (!(await rereadRow(staleRow.id))) throw notFound('trash item');
      throw conflict(`space "${space}" no longer exists — restore the space itself first`);
    }
    await storage.requireSettled(space);
    // A restore that stopped half way is finished (or taken back) first.
    let resumed: string | undefined;
    const current = await rereadRow(staleRow.id);
    if (current?.restoring || current?.has_restoring) {
      const outcome = await restoring.settleRestore(staleRow.id);
      if (outcome === 'conflict' || outcome === 'busy') throw conflict(NOT_FINISHED);
      if (outcome === 'gone') throw notFound('trash item content');
      if (outcome === 'arrived') resumed = (await rereadRow(staleRow.id))?.restoring?.destRel;
    }
    return withRestoreLock(
      staleRow.id,
      () => {
        throw conflict(NOT_FINISHED);
      },
      async () => {
        const row = await rereadRow(staleRow.id);
        if (!row) throw notFound('trash item');
        const destRel = resumed ?? (await movePageItem(actor, row, space));
        // The scan reads the marker: the pages get their ids and rules in the step that indexes them, and it removes the row.
        await storage.scanSpace(space);
        await wakeRestored(space);
        // Restricted again, or an open page showing a restricted page's file again: owners are settled either way.
        await adoptAfterChange(space, { keepDropped: true });
        await markRestrictedOwners(space);
        // page_id survives inside the file itself (frontmatter id / board's
        // folio-id comment) or, for a PDF, via the claim in the marker, so old links and
        // live collab rooms — both keyed by id — keep working after the rescan.
        return { restoredPath: destRel, pageId: row.page_id, space, renamed: destRel !== row.orig_path } satisfies TrashRestoreResponse;
      },
    );
  });

  // Round 29: a board's collab room, unlike a doc's or a table's, keeps
  // running with whatever content it already had in memory across a delete —
  // storage.getEntry(id) returns nothing for a trashed page, so persistDoc's
  // own guard just no-ops the debounced write-back rather than erroring, and
  // nothing ever re-seeds the room from the file the way a fresh bindState
  // would. Push the just-restored file's scene into any live room explicitly,
  // so a tab that stayed open across the delete+restore actually shows the
  // restored content instead of whatever it happened to be holding.
  if (staleRow.kind === 'board') {
    await syncLiveBoardAfterRestore(result.pageId).catch((err) => {
      // eslint-disable-next-line no-console
      console.error(`[trash] failed to sync live board ${result.pageId} after restore:`, err);
    });
  }

  const author = { name: actor.name, email: actor.email };
  gitSync.recordEditor(space, author);
  // Dedicated, immediately-visible commit (spec item 5), same commitNow shape
  // the slug rename uses — outside the lock above, since commitNow takes the
  // space lock itself and withSpaceLock is not reentrant.
  // No noteActivity here: the slug-rename precedent (collab.renamePageSlug) —
  // the dedicated commit IS the write-back; pushing rides the next normal
  // sync, and a 90s quiet timer from a direct service call would only leak
  // into tests.
  await gitSync.commitNow(space, `docs: restore ${result.restoredPath}`, author).catch((err) => {
    // eslint-disable-next-line no-console
    console.error(`[trash] restore commit failed for "${space}":`, err);
  });
  return result;
}

function humanizeSlug(slug: string): string {
  return slug.replace(/[-_]+/g, ' ').replace(/\b\w/g, (c) => c.toUpperCase());
}

/** Reads only this space's canonical metadata (storage.resolveFolioMetaPath: the legacy root file, or a light space's dotfile), never a sibling `*.folio`. */
async function readFolioName(repoDirAbs: string, slug: string, rootPath: string, lightFootprint = false): Promise<string | undefined> {
  try {
    const file = await storage.resolveFolioMetaPath(repoDirAbs, slug, rootPath, lightFootprint);
    const parsed = JSON.parse(await fs.readFile(file, 'utf8')) as { name?: unknown };
    return typeof parsed.name === 'string' && parsed.name.trim() ? parsed.name.trim() : undefined;
  } catch {
    return undefined;
  }
}

function validVisibility(v: unknown): 'private' | 'instance' | 'public' {
  return v === 'instance' || v === 'public' ? v : 'private';
}
/**
 * Puts the public-site publish settings (migrations 038 and 040) of a restored space
 * back. A subdomain / custom domain is unique across the instance and may have
 * been claimed by another space while this one sat in the trash: then the
 * claim is simply left empty (the admin picks a new one) instead of failing
 * the whole restore.
 */
async function restorePublicSettings(client: PoolClient, slug: string, settings: TrashSpaceSnapshot['publicSettings'] | undefined): Promise<void> {
  if (!settings) return;
  const primaryHost = settings.primaryHost === 'path' || settings.primaryHost === 'subdomain' || settings.primaryHost === 'domain' ? settings.primaryHost : 'auto';
  await client.query('UPDATE spaces SET public_allow_download = $2, public_allow_assistant = $3, public_indexing = $4, public_primary_host = $5 WHERE slug = $1', [
    slug,
    settings.allowDownload === true,
    settings.allowAssistant === true,
    settings.indexing !== false,
    primaryHost,
  ]);
  // One at a time: losing one claim must not cost the other.
  if (settings.subdomain) await tolerating(client, () => client.query('UPDATE spaces SET public_subdomain = $2 WHERE slug = $1', [slug, settings.subdomain]));
  if (settings.domain) await tolerating(client, () => client.query('UPDATE spaces SET public_domain = $2 WHERE slug = $1', [slug, settings.domain]));
}
/** A statement inside a transaction whose failure skips it alone. */
async function tolerating(client: PoolClient, fn: () => Promise<unknown>): Promise<void> {
  await client.query('SAVEPOINT tolerated');
  try {
    await fn();
  } catch {
    await client.query('ROLLBACK TO SAVEPOINT tolerated');
  }
  await client.query('RELEASE SAVEPOINT tolerated');
}
function validAssetMode(v: unknown): 'store' | 'repo' {
  return v === 'repo' ? 'repo' : 'store';
}
function validRole(v: unknown): 'viewer' | 'editor' | 'admin' {
  return v === 'admin' || v === 'editor' ? v : 'viewer';
}

/**
 * kind='space': move the files home, recreate the `spaces` row (name/git
 * config from the snapshot, with a matching `<slug>.folio` as a legacy
 * fallback) with its members, roles and page rules, then a full
 * scanSpace. If the slug (or its on-disk directory) is taken by a NEW
 * space created since, the same never-overwrite rule applies at slug
 * level: restore as `<slug>-restored` and report it (`renamed: true`).
 *
 * The marker is committed before the files move, and the spaces row only in
 * one transaction with everything that restricts its pages: an interrupted
 * restore is moved back to the trash, or finished, at the next start.
 */
async function restoreSpaceItem(actor: User, staleRow: TrashRow): Promise<TrashRestoreResponse> {
  // One lock on the trashed slug around the whole restore; the target slug's own lock only when it is another key (not reentrant).
  const { slug, origSlug, renamed } = await withSpaceLock(staleRow.space_slug, async () => {
    let row = await rereadRow(staleRow.id);
    if (!row) throw notFound('trash item');
    if (row.restoring || row.has_restoring) {
      const outcome = await restoring.settleRestore(row.id);
      if (outcome === 'conflict' || outcome === 'busy') throw conflict(NOT_FINISHED);
      if (outcome === 'gone') throw notFound('trash item content');
      if (outcome === 'arrived') {
        const orig = row.page_id || row.space_slug;
        const marker = row.restoring!;
        const target = marker.space;
        const finish = async () => {
          await openRestoredRepo(marker, orig);
          await storage.scanSpace(target);
        };
        await (target === row.space_slug ? finish() : withSpaceLock(target, finish));
        return { slug: target, origSlug: orig, renamed: target !== orig };
      }
      // Taken back to the trash: start over.
      row = await rereadRow(staleRow.id);
      if (!row) throw notFound('trash item');
    }
    const item = row;
    const { main: srcAbs } = await requireTrashContent(item);
    const snapshot = item.payload;
    const rootPath = snapshot?.rootPath ?? '';
    const origSlug = item.page_id || item.space_slug;
    const contentRootAbsFor = (slug: string) => (rootPath ? path.join(storage.REPOS_DIR, slug, rootPath) : path.join(storage.REPOS_DIR, slug));
    const restoreTargetFor = (slug: string) => (snapshot?.fullRepo ? path.join(storage.REPOS_DIR, slug) : contentRootAbsFor(slug));

    let slug = origSlug;
    let renamed = false;
    if ((await storage.spaceExists(slug)) || (await pathExists(restoreTargetFor(slug)))) {
      renamed = true;
      await fs.mkdir(storage.REPOS_DIR, { recursive: true });
      for (let n = 1; ; n++) {
        slug = n === 1 ? `${origSlug}-restored` : `${origSlug}-restored-${n}`;
        if (await storage.isSpaceSlugTaken(slug)) continue;
        try {
          // Reserved like a creation reserves its slug (non-recursive mkdir): a check then a rename would let a creation take the same directory in between and later remove it with the restored content.
          await fs.mkdir(path.join(storage.REPOS_DIR, slug));
          break;
        } catch (err) {
          if ((err as NodeJS.ErrnoException).code !== 'EEXIST') throw err;
        }
      }
    }
    const repoDirAbs = path.join(storage.REPOS_DIR, slug);
    const restoreTargetAbs = restoreTargetFor(slug);
    let marked = false;
    /** Gives the reservation back when nothing was moved in: rmdir only, so it can never remove content. */
    const releaseReservation = async () => {
      for (let dir = restoreTargetAbs; dir === repoDirAbs || dir.startsWith(repoDirAbs + path.sep); dir = path.dirname(dir)) {
        await fs.rmdir(dir).catch(() => {});
      }
    };

    const restore = async () => {
      // The reserved -restored slug was nobody's: a token under it is an orphan the restored space (which has its repoUrl) would inherit. Fail closed. origSlug's token is the space's own.
      if (renamed) await removeSpaceToken(slug);
      await fs.mkdir(path.dirname(restoreTargetAbs), { recursive: true });
      const lightFootprint = snapshot?.lightFootprint === true;
      const marker: RestoringMarker = {
        version: 1,
        space: slug,
        item: reposRel(restoreTargetAbs),
        destRel: '',
        rootPath,
        lightFootprint,
        rules: [],
        // Light footprint: page ids that lived only in the dropped index rows (paths are unchanged).
        claims: claimsOf(item, (oldRel) => oldRel),
        inserted: [],
        committed: false,
      };
      await saveMarker(query, item.id, marker);
      marked = true;
      await fs.rename(srcAbs, restoreTargetAbs);
      const scanIgnore = Array.isArray(snapshot?.scanIgnore) ? snapshot!.scanIgnore.filter((e): e is string => typeof e === 'string') : [];
      const name = snapshot?.name ?? (await readFolioName(repoDirAbs, origSlug, rootPath, lightFootprint)) ?? humanizeSlug(origSlug);
      // One transaction: a committed spaces row always has its page rules.
      await withTransaction(async (client) => {
        const run = queryOn(client);
        await client.query(
          `INSERT INTO spaces (slug, name, repo_url, branch, root_path, status, visibility, asset_mode, scan_ignore, light_footprint, agent_write_mode, new_page_mode)
           VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12)`,
          [slug, name, snapshot?.repoUrl ?? null, snapshot?.branch ?? 'main', rootPath, snapshot?.repoUrl ? 'clean' : 'local', validVisibility(snapshot?.visibility), validAssetMode(snapshot?.assetMode), scanIgnore, lightFootprint, snapshot?.agentWriteMode === 'review' ? 'review' : 'direct', parseNewPageMode(snapshot?.newPageMode)],
        );
        await restoreJournal(slug, snapshot?.journal, run);
        await restorePublicSettings(client, slug, snapshot?.publicSettings);
        for (const groupRole of snapshot?.groupRoles ?? []) {
          // The group may no longer exist (FK): skip it, restore the rest.
          await tolerating(client, () =>
            client.query('INSERT INTO space_group_roles (space_slug, group_id, role) VALUES ($1,$2,$3) ON CONFLICT (space_slug, group_id) DO NOTHING', [
              slug,
              groupRole.groupId,
              validRole(groupRole.role),
            ]),
          );
        }
        for (const member of snapshot?.members ?? []) {
          // The user account may no longer exist (FK): skip that member, restore the rest.
          await tolerating(client, () =>
            client.query('INSERT INTO space_members (space_slug, user_id, role) VALUES ($1,$2,$3) ON CONFLICT (space_slug, user_id) DO UPDATE SET role = EXCLUDED.role', [
              slug,
              member.userId,
              validRole(member.role),
            ]),
          );
        }
        // The members and the visibility are back, so the rules can be checked against them; the paths are relative to the content root and do not change.
        await restoreFileRecords(slug, snapshot?.files, run);
        // The pages deleted from this space before it was deleted itself are this space's, whatever it is called now:
        // under the old name their rules would close nothing here, or close files of a new space that took it.
        if (slug !== origSlug) {
          await run(
            `UPDATE trash_items SET space_slug = $1
              WHERE space_slug = $2 AND kind <> 'space' AND deleted_at <= $3
                AND deleted_at > COALESCE((SELECT max(o.deleted_at) FROM trash_items o
                                            WHERE o.kind = 'space' AND COALESCE(o.page_id, o.space_slug) = $2 AND o.deleted_at < $3), '-infinity')`,
            [slug, origSlug, item.deleted_at],
          );
        }
        marker.rules = markerRules(await resolveRestoredAccess(item, slug, actor, (oldRel) => oldRel, run));
        await insertMarkerRules(client, slug, marker);
        marker.committed = true;
        await saveMarker(run, item.id, marker);
      });
      await openRestoredRepo(marker, origSlug);
      // Also creates the correct metadata filename when a conflicting slug
      // forced a `-restored` suffix.
      await storage.noteSpaceNameChange(slug, name);
      await storage.scanSpace(slug);
    };
    try {
      await withRestoreLock(
        item.id,
        () => {
          throw conflict(NOT_FINISHED);
        },
        () => (slug === item.space_slug ? restore() : withSpaceLock(slug, restore)),
      );
    } catch (err) {
      // Without a committed spaces row the content goes back to the trash; with one, the marker stays and the restore is finished later.
      if (marked) {
        await restoring.settleRestore(item.id).catch((settleErr) => {
          // eslint-disable-next-line no-console
          console.error(`[trash] could not undo the restore of space "${slug}", keeping its marker:`, settleErr);
        });
      } else if (renamed) {
        await releaseReservation();
      }
      throw err;
    }
    return { slug, origSlug, renamed };
  });


  const author = { name: actor.name, email: actor.email };
  gitSync.recordEditor(slug, author);
  await gitSync.commitNow(slug, `docs: restore space ${origSlug}`, author).catch((err) => {
    // eslint-disable-next-line no-console
    console.error(`[trash] restore commit failed for "${slug}":`, err);
  });
  // restoredPath '' = the space root; pageId carries the (possibly suffixed) slug per the contract.
  return { restoredPath: '', pageId: slug, space: slug, renamed };
}

/** A restored space's caches and repository, once its row is committed. */
async function openRestoredRepo(marker: RestoringMarker, origSlug: string): Promise<void> {
  await storage.setSpaceRootPathCache(marker.space, marker.rootPath, marker.lightFootprint);
  // The common case (rootPath '') moved the whole repo incl. .git into the
  // trash, so it comes back a repo already; a backfilled/partial layout
  // gets a fresh git identity instead of none at all. After the page rules,
  // so that the commit leaves restricted pages out.
  const repoDirAbs = path.join(storage.REPOS_DIR, marker.space);
  if (!(await git.isGitRepo(repoDirAbs))) await git.initWithCommit(repoDirAbs, `docs: restore space ${origSlug}`);
}

/**
 * At start, before any scan or commit: every restore a stopped process left behind is taken back (nothing moved, or a
 * space without its row) or brought to where the next full scan completes it. One item's failure never stops the others.
 */
export async function settlePendingRestores(): Promise<void> {
  for (const { id, trash_path, kind } of await restoring.pendingItems()) {
    try {
      const outcome = await restoring.settleRestore(id);
      if (outcome === 'arrived' && kind === 'space') {
        const marker = (await restoring.pendingRow(id))?.restoring;
        if (marker) await openRestoredRepo(marker, marker.space);
      }
      if (outcome === 'conflict' || outcome === 'gone' || outcome === 'busy') {
        // eslint-disable-next-line no-console
        console.error(`[trash] the restore of ${trash_path} is not finished (${outcome}), keeping its marker`);
      }
    } catch (err) {
      // eslint-disable-next-line no-console
      console.error(`[trash] could not settle the restore of ${trash_path}:`, err);
    }
  }
}

export async function restoreTrashItem(actor: User, id: string, viaToken: boolean): Promise<TrashRestoreResponse> {
  const row = await requireVisibleRow(actor, id, viaToken);
  // space_slug never changes on a row, so the slug read here is the one the restore re-reads under the lock.
  if (viaToken) await proposals.assertTokenMayWriteDirect(row.space_slug, 'restoring from the trash');
  if (row.kind === 'space') return restoreSpaceItem(actor, row);
  // Asked before the restore: it deletes the record the answer is made from.
  const mayRead = await canReadTrashedTarget(actor, row, new MemberCache());
  const restored = await restorePageItem(actor, row);
  // An admin who was never let into a restricted page may bring it back (it comes back restricted, to the same people), but is not told where it landed: the path is made of the title.
  return mayRead ? restored : { ...restored, restoredPath: '' };
}

// ---------------------------------------------------------------------------
// DELETE /api/trash/:id (permanently) + DELETE /api/trash ("empty the trash")
// ---------------------------------------------------------------------------

/** How many files would be deleted with the item (the purge confirmation says so). */
export async function previewPurge(actor: User, id: string, viaToken: boolean): Promise<{ files: number }> {
  const row = await requireVisibleRow(actor, id, viaToken);
  return { files: (await planPurge(row)).remove.length };
}

export async function purgeTrashItem(actor: User, id: string, viaToken: boolean): Promise<{ ok: true }> {
  const visible = await requireVisibleRow(actor, id, viaToken);
  if (viaToken) await proposals.assertTokenMayWriteDirect(visible.space_slug, 'deleting from the trash');
  await withSpaceLock(visible.space_slug, async () => {
    const row = await rereadRow(visible.id);
    if (!row) throw notFound('trash item');
    if (await restoring.restoreBlocksPurge(row)) throw conflict('a restore of this item is not finished: restore it first');
    await removeTrashFiles(row);
    await forgetPurgedSpaceToken(row);
    await purgeFiles(row);
    await deletePurgedRow(row);
    await purgeDeletedSpaceLeftovers(row);
  });
  return { ok: true };
}

/** Permanently removes every item the caller can see (optionally narrowed to one space). Files first, row second (purgeRows) — a crash in between leaves a row whose missing files requireTrashContent later self-heals. */
export async function emptyTrash(actor: User, viaToken: boolean, space?: string): Promise<{ removed: number }> {
  // A token empties one named space at a time, never the whole trash it can see.
  if (viaToken && !space) throw badRequest('a token must name the space to empty (?space=)');
  const scope = await trashScopeFor(actor, viaToken);
  // Only a space the caller administers: elsewhere the answer stays { removed: 0 }, which says nothing about its mode.
  if (viaToken && space && scope !== 'all' && scope.has(space)) await proposals.assertTokenMayWriteDirect(space, 'emptying the trash');
  const rows = await query<TrashRow>('SELECT * FROM trash_items ORDER BY deleted_at');
  const targets = rows.filter((row) => rowVisible(row, actor, scope, viaToken) && (!space || row.space_slug === space));
  return { removed: await purgeRows(targets, 'empty') };
}
