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
import type { Stats } from 'node:fs';
import * as fs from 'node:fs/promises';
import * as path from 'node:path';
import type { PageKind, TrashItemInfo, TrashKind, TrashListResponse, TrashRestoreResponse, User } from '../../shared/contracts.js';
import { officeFormat } from '../../shared/contracts.js';
import * as storage from '../storage.js';
import { parseNewPageMode } from '../../shared/newPageMode.js';
import type { TrashPagePayload, TrashSpaceSnapshot } from '../storage.js';
import * as store from '../auth/store.js';
import * as roles from '../access/roles.js';
import * as git from '../git.js';
import * as gitSync from '../gitSync.js';
import * as collab from '../collab.js';
import { decodeScenePayload, extractScenePayload } from '../confluenceWhiteboard.js';
import { query, queryOne } from '../db/pool.js';
import { withSpaceLock } from '../db/redis.js';
import { removeSpaceToken } from '../gitCredentials.js';
import { badRequest, conflict, forbidden, notFound } from '../errors.js';
import * as proposals from '../proposals.js';
import { restoreJournal } from '../journal.js';
import { canReadTrashedTarget, dropRulesOfPurgedItem, MemberCache, resolveRestoredAccess } from './access.js';
import { cleanupEmptyTrashDirs, getTrashRoot } from './paths.js';
import * as propsSidecar from '../propsSidecar.js';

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
}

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
  const row = await queryOne<TrashRow>('SELECT * FROM trash_items WHERE id = $1', [id]);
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
  return queryOne<TrashRow>('SELECT * FROM trash_items WHERE id = $1', [id]);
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
  const leftovers = await query<TrashRow>('SELECT * FROM trash_items WHERE space_slug = $1 AND kind <> \'space\' AND deleted_at <= $2', [
    spaceRow.space_slug,
    spaceRow.deleted_at,
  ]);
  let removed = 0;
  for (const row of leftovers) {
    try {
      await removeTrashFiles(row);
    } catch (err) {
      // eslint-disable-next-line no-console
      console.error(`[trash] purged space "${row.space_slug}": failed to remove ${row.trash_path}, keeping its row:`, err);
      continue;
    }
    removed += (await query<{ id: string }>('DELETE FROM trash_items WHERE id = $1 RETURNING id', [row.id])).length;
    await dropRulesOfPurgedItem(row);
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
      try {
        await removeTrashFiles(row);
      } catch (err) {
        // eslint-disable-next-line no-console
        console.error(`[trash] ${label}: failed to remove ${row.trash_path}, keeping its row:`, err);
        return 0;
      }
      await forgetPurgedSpaceToken(row);
      const deleted = (await query<{ id: string }>('DELETE FROM trash_items WHERE id = $1 RETURNING id', [row.id])).length;
      if (deleted) await dropRulesOfPurgedItem(row);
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
    if (!sibling) {
      await forgetPurgedSpaceToken(row);
      await query('DELETE FROM trash_items WHERE id = $1', [row.id]);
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

async function restorePageItem(actor: User, staleRow: TrashRow): Promise<TrashRestoreResponse> {
  const space = staleRow.space_slug;
  const result = await withSpaceLock(space, async () => {
    const row = await rereadRow(staleRow.id);
    if (!row) throw notFound('trash item');
    if (!(await storage.spaceExists(space))) {
      throw conflict(`space "${space}" no longer exists — restore the space itself first`);
    }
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
    let renamed = false;
    if (await destConflicts(spaceRoot, destRel)) {
      renamed = true;
      let n = 1;
      do {
        destRel = suffixedRel(row.orig_path, n++);
      } while (await destConflicts(spaceRoot, destRel));
    }
    const destAbs = path.join(spaceRoot, destRel);
    // The page access rules the item carries, checked against the space as it
    // is now — BEFORE anything moves, so a failure here leaves the item in the
    // trash untouched. They are given to the pages in the same step that
    // indexes them (scanSpace's third argument), never afterwards.
    const restoredAccess = await resolveRestoredAccess(row, space, actor, restoredPathMapper(row, destRel));
    await fs.mkdir(path.dirname(destAbs), { recursive: true });
    // A pdf/office file carries no id in its bytes (storage.ts "Binary page
    // files") — pin the trashed page's id to where it lands so the rescan
    // gives it back.
    const lowerDest = destAbs.toLowerCase();
    // An artifact bundle (a folder) carries no id either.
    if (row.page_id && (lowerDest.endsWith('.pdf') || officeFormat(lowerDest) || row.kind === 'artifact')) storage.claimPageId(destAbs, row.page_id);
    // Light footprint: the docs (and file pages) of the item carry no id either.
    claimTrashedIds(row, spaceRoot, restoredPathMapper(row, destRel));
    await fs.rename(srcAbs, destAbs);
    if (srcChildDirAbs) {
      const destChildDirAbs = destChildDirAbsFor(destAbs, destRel);
      try {
        await fs.rename(srcChildDirAbs, destChildDirAbs);
      } catch (err) {
        // Two renames are not atomic — put the file back in trash before
        // rethrowing so a partial restore never lands on disk (same
        // rollback shape as deletePage/movePage/renamePageSlug).
        await fs.rename(destAbs, srcAbs);
        throw err;
      }
    }
    // The property sidecars the item took along (boards / files), at the restored paths — unless one is there already.
    await restoreSidecars(row, spaceRoot, restoredPathMapper(row, destRel));
    await storage.scanSpace(space, undefined, restoredAccess);
    await query('DELETE FROM trash_items WHERE id = $1', [row.id]);
    await cleanupEmptyTrashDirs(path.dirname(srcAbs));
    // page_id survives inside the file itself (frontmatter id / board's
    // folio-id comment) or, for a PDF, via the claim above, so old links and
    // live collab rooms — both keyed by id — keep working after the rescan.
    return { restoredPath: destRel, pageId: row.page_id, space, renamed } satisfies TrashRestoreResponse;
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

/** Writes back the property sidecars a trash item recorded (TrashPagePayload.props). Best effort: a sidecar never fails a restore. */
async function restoreSidecars(row: TrashRow, contentRootAbs: string, mapPath: (oldRel: string) => string | undefined): Promise<void> {
  const props = (row.payload as { props?: unknown } | null)?.props;
  if (!Array.isArray(props)) return;
  for (const item of props as Array<{ path?: unknown; content?: unknown }>) {
    if (typeof item?.path !== 'string' || typeof item.content !== 'string') continue;
    const target = mapPath(item.path);
    if (!target) continue;
    try {
      if ((await propsSidecar.readSidecarText(contentRootAbs, target)) !== null) continue;
      await propsSidecar.putSidecarText(contentRootAbs, target, item.content);
    } catch (err) {
      // eslint-disable-next-line no-console
      console.error(`[trash] could not restore the properties of ${target}:`, err);
    }
  }
}

/** Claims back, at their restored paths, the ids a light-footprint trash item recorded (TrashPagePayload.ids). */
function claimTrashedIds(row: TrashRow, contentRootAbs: string, mapPath: (oldRel: string) => string | undefined): void {
  const ids = (row.payload as { ids?: unknown } | null)?.ids;
  if (!Array.isArray(ids)) return;
  for (const item of ids as Array<{ pageId?: unknown; relPath?: unknown }>) {
    if (typeof item?.pageId !== 'string' || typeof item.relPath !== 'string') continue;
    const rel = mapPath(item.relPath);
    if (rel) storage.claimPageId(path.join(contentRootAbs, ...rel.split('/')), item.pageId);
  }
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
async function restorePublicSettings(slug: string, settings: TrashSpaceSnapshot['publicSettings'] | undefined): Promise<void> {
  if (!settings) return;
  const primaryHost = settings.primaryHost === 'path' || settings.primaryHost === 'subdomain' || settings.primaryHost === 'domain' ? settings.primaryHost : 'auto';
  await query('UPDATE spaces SET public_allow_download = $2, public_allow_assistant = $3, public_indexing = $4, public_primary_host = $5 WHERE slug = $1', [
    slug,
    settings.allowDownload === true,
    settings.allowAssistant === true,
    settings.indexing !== false,
    primaryHost,
  ]);
  // One at a time: losing one claim must not cost the other.
  if (settings.subdomain) await query('UPDATE spaces SET public_subdomain = $2 WHERE slug = $1', [slug, settings.subdomain]).catch(() => undefined);
  if (settings.domain) await query('UPDATE spaces SET public_domain = $2 WHERE slug = $1', [slug, settings.domain]).catch(() => undefined);
}
function validAssetMode(v: unknown): 'store' | 'repo' {
  return v === 'repo' ? 'repo' : 'store';
}
function validRole(v: unknown): 'viewer' | 'editor' | 'admin' {
  return v === 'admin' || v === 'editor' ? v : 'viewer';
}

/**
 * kind='space': recreate the `spaces` row (name/git config from the
 * snapshot, with a matching `<slug>.folio` as a legacy fallback), put the
 * members with their roles back, move the files home, then a full
 * scanSpace. If the slug (or its on-disk directory) is taken by a NEW
 * space created since, the same never-overwrite rule applies at slug
 * level: restore as `<slug>-restored` and report it (`renamed: true`).
 *
 * Ordering here mirrors deletePage's own reasoning in reverse: files move
 * FIRST, DB rows second — a crash in between leaves an unregistered repo
 * under data/repos while the `kind='space'` row still holds the slug, so the
 * boot skips it; a later restore attempt drops the row (content missing) and
 * the next boot adopts the directory as a bare, memberless space.
 */
async function restoreSpaceItem(actor: User, staleRow: TrashRow): Promise<TrashRestoreResponse> {
  // One lock on the trashed slug around the whole restore; the target slug's own lock only when it is another key (not reentrant).
  const { slug, origSlug, renamed } = await withSpaceLock(staleRow.space_slug, async () => {
    const row = await rereadRow(staleRow.id);
    if (!row) throw notFound('trash item');
    const { main: srcAbs } = await requireTrashContent(row);
    const snapshot = row.payload;
    const rootPath = snapshot?.rootPath ?? '';
    const origSlug = row.page_id || row.space_slug;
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
    let moved = false;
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
      await fs.rename(srcAbs, restoreTargetAbs);
      moved = true;
      // The common case (rootPath '') moved the whole repo incl. .git into the
      // trash, so it comes back a repo already; a backfilled/partial layout
      // gets a fresh git identity instead of none at all.
      if (!(await git.isGitRepo(repoDirAbs))) {
        await git.initWithCommit(repoDirAbs, `docs: restore space ${origSlug}`);
      }
      const lightFootprint = snapshot?.lightFootprint === true;
      const scanIgnore = Array.isArray(snapshot?.scanIgnore) ? snapshot!.scanIgnore.filter((e): e is string => typeof e === 'string') : [];
      const name = snapshot?.name ?? (await readFolioName(repoDirAbs, origSlug, rootPath, lightFootprint)) ?? humanizeSlug(origSlug);
      await query(
        `INSERT INTO spaces (slug, name, repo_url, branch, root_path, status, visibility, asset_mode, scan_ignore, light_footprint, agent_write_mode, new_page_mode)
         VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12)`,
        [slug, name, snapshot?.repoUrl ?? null, snapshot?.branch ?? 'main', rootPath, snapshot?.repoUrl ? 'clean' : 'local', validVisibility(snapshot?.visibility), validAssetMode(snapshot?.assetMode), scanIgnore, lightFootprint, snapshot?.agentWriteMode === 'review' ? 'review' : 'direct', parseNewPageMode(snapshot?.newPageMode)],
      );
      await restoreJournal(slug, snapshot?.journal);
      await storage.setSpaceRootPathCache(slug, rootPath, lightFootprint);
      await restorePublicSettings(slug, snapshot?.publicSettings);
      // Light footprint: page ids that lived only in the dropped index rows (paths are unchanged).
      claimTrashedIds(row, contentRootAbsFor(slug), (oldRel) => oldRel);
      for (const groupRole of snapshot?.groupRoles ?? []) {
        await query('INSERT INTO space_group_roles (space_slug, group_id, role) VALUES ($1,$2,$3) ON CONFLICT (space_slug, group_id) DO NOTHING', [
          slug,
          groupRole.groupId,
          validRole(groupRole.role),
        ]).catch(() => {
          // the group no longer exists (FK) — skip it, restore the rest
        });
      }
      for (const member of snapshot?.members ?? []) {
        await query('INSERT INTO space_members (space_slug, user_id, role) VALUES ($1,$2,$3) ON CONFLICT (space_slug, user_id) DO UPDATE SET role = EXCLUDED.role', [
          slug,
          member.userId,
          validRole(member.role),
        ]).catch(() => {
          // the user account no longer exists (FK) — skip that member, restore the rest
        });
      }
      // Also creates the correct metadata filename when a conflicting slug
      // forced a `-restored` suffix.
      await storage.noteSpaceNameChange(slug, name);
      // The members and the visibility are back, so the rules can be checked against them; the paths are relative to the content root and do not change.
      const restoredAccess = await resolveRestoredAccess(row, slug, actor, (oldRel) => oldRel);
      await storage.scanSpace(slug, undefined, restoredAccess);
      await query('DELETE FROM trash_items WHERE id = $1', [row.id]);
      await cleanupEmptyTrashDirs(path.dirname(srcAbs));
    };
    try {
      await (slug === row.space_slug ? restore() : withSpaceLock(slug, restore));
    } catch (err) {
      // Once the content is in, a failure leaves it there (the trash row still holds the original slug); only an empty reservation goes.
      if (renamed && !moved) await releaseReservation();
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

export async function purgeTrashItem(actor: User, id: string, viaToken: boolean): Promise<{ ok: true }> {
  const visible = await requireVisibleRow(actor, id, viaToken);
  if (viaToken) await proposals.assertTokenMayWriteDirect(visible.space_slug, 'deleting from the trash');
  await withSpaceLock(visible.space_slug, async () => {
    const row = await rereadRow(visible.id);
    if (!row) throw notFound('trash item');
    await removeTrashFiles(row);
    await forgetPurgedSpaceToken(row);
    await query('DELETE FROM trash_items WHERE id = $1', [row.id]);
    await dropRulesOfPurgedItem(row);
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
