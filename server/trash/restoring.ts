/**
 * The marker of a restore in progress (trash_items.restoring) and the steps that settle one. It is committed before the
 * first file moves and removed with the trash row, so that an interrupted restore keeps the access rules: every scan
 * reads it (storage.ts) and the next start settles it (service.ts settlePendingRestores).
 *
 * Imports no storage.ts: storage.ts imports this module.
 */
import * as path from 'node:path';
import * as spaceFs from '../cluster/spaceFs.js';
import { rethrowRefusal } from '../cluster/spaceContext.js';
import { isInsideOwnRepo } from '../repoBoundary.js';
import { query, queryOn, queryOne, withTransaction, type Query } from '../db/pool.js';
import * as propsSidecar from '../propsSidecar.js';
import { notifyRepoPathMutation } from '../atomicWrite.js';
import { renameWithRecords } from '../fileLifecycle.js';
import { REPOS_DIR } from '../reposDir.js';
import type { PageAccessRule } from '../storage.js';
import { cleanupEmptyTrashDirs, getTrashRoot } from './paths.js';
import { withRestoreLock } from './restoreLock.js';

export interface RestoringRule extends PageAccessRule {
  pageId: string;
  /** Content-relative path after the restore; absent = matched by id only. */
  path?: string;
}

export interface RestoringMarker {
  version: 1;
  /** The space whose scans apply the rules (the restored space's slug, possibly suffixed). */
  space: string;
  /** Where the item's main content goes, relative to data/repos (posix). */
  item: string;
  /** Page items: the content-relative destination; '' for a space. */
  destRel: string;
  /** The space's content root inside its repository. */
  rootPath: string;
  lightFootprint: boolean;
  rules: RestoringRule[];
  /** Ids the files do not carry, by content-relative path. */
  claims: Array<{ path: string; pageId: string }>;
  /** Page ids whose page_access row this restore inserted: the only ones an undo may remove. */
  inserted: string[];
  /** The children directory: trash path (relative to the trash root) and destination (relative to data/repos). */
  childDir?: { from: string; to: string };
  sidecars?: Array<{ path: string; content: string }>;
  /** Space items: the spaces row, members and rules are committed. */
  committed?: boolean;
}

export interface RestoringRow {
  id: string;
  kind: string;
  trash_path: string;
  restoring: RestoringMarker;
}

/**
 * `untouched`: the content is still in the trash. `arrived`: it is at the destination. `gone`: at neither.
 */
export type RestoreState = 'untouched' | 'arrived' | 'gone';
/** `undone`: nothing is restored any more, the marker is cleared. `conflict`: the disk does not allow finishing. */
export type SettleOutcome = 'undone' | 'arrived' | 'conflict' | 'gone' | 'busy';

const SELECT = 'SELECT id, kind, trash_path, restoring FROM trash_items WHERE restoring IS NOT NULL';

/** The marker is JSON from the database: refused unless it has the shape every step relies on. */
function checked(row: RestoringRow): RestoringRow {
  const m = row.restoring as Partial<RestoringMarker> | null;
  const ok = m?.version === 1 && typeof m.space === 'string' && typeof m.item === 'string' && Array.isArray(m.rules) && Array.isArray(m.claims) && Array.isArray(m.inserted);
  if (!ok) throw new Error(`trash item ${row.id}: unreadable restore marker`);
  return row;
}

/** The marked items of one space. A marker that does not say its space stops no space's scan. */
export async function pendingRows(space: string): Promise<RestoringRow[]> {
  return (await query<RestoringRow>(`${SELECT} AND restoring->>'space' = $1 ORDER BY deleted_at`, [space])).map(checked);
}

/** Every marked item, unchecked: each one is validated when it is settled. */
export async function pendingItems(): Promise<Array<{ id: string; trash_path: string; kind: string }>> {
  return query(`SELECT id, trash_path, kind FROM trash_items WHERE restoring IS NOT NULL ORDER BY deleted_at`);
}

export async function pendingRow(id: string): Promise<RestoringRow | undefined> {
  const row = await queryOne<RestoringRow>(`${SELECT} AND id = $1`, [id]);
  return row && checked(row);
}

/** False only for a confirmed absence: any other error is thrown, so nothing is decided on an unreadable disk. */
async function exists(abs: string): Promise<boolean> {
  try {
    await spaceFs.lstat(abs);
    return true;
  } catch (err) {
    // ENOTDIR: a parent is a file, so nothing is there either.
    if ((err as NodeJS.ErrnoException).code === 'ENOENT' || (err as NodeJS.ErrnoException).code === 'ENOTDIR') return false;
    throw err;
  }
}

export const reposPath = (rel: string): string => path.join(REPOS_DIR, ...rel.split('/'));
const contentRoot = (marker: RestoringMarker): string => path.join(REPOS_DIR, marker.space, marker.rootPath);

function trashPathAbs(rel: string): string {
  const root = getTrashRoot();
  const abs = path.resolve(root, rel);
  if (!abs.startsWith(root + path.sep)) throw new Error(`invalid trash path: ${rel}`);
  return abs;
}

export async function stateOf(row: RestoringRow): Promise<RestoreState> {
  if (await exists(trashPathAbs(row.trash_path))) return 'untouched';
  return (await exists(reposPath(row.restoring.item))) ? 'arrived' : 'gone';
}

/**
 * Whether a purge has to leave the item alone: a restore of it is not finished and something of it is, or may be, still
 * there. Purged is only what is confirmed gone from everywhere it could be; an unreadable marker or disk confirms nothing.
 * `single`: somebody asked to purge this very item. Children left in the trash do not hold it back then: without its main
 * file no restore can finish, so the item would stay, and reserve its slug, for good.
 */
export async function restoreBlocksPurge(
  row: Omit<RestoringRow, 'restoring'> & { restoring?: RestoringMarker | null; has_restoring?: boolean },
  { single = false } = {},
): Promise<boolean> {
  if (!row.restoring && !row.has_restoring) return false;
  try {
    const { restoring: marker } = checked({ ...row, restoring: row.restoring as RestoringMarker });
    // The restored space is registered: its item is not for a purge to drop.
    if (row.kind === 'space' && marker.committed) return true;
    // Under the lock: content that another process is moving would be seen at neither end.
    return await withRestoreLock(row.id, () => true, async () => {
      const owned = [trashPathAbs(row.trash_path), reposPath(marker.item)];
      if (marker.childDir) owned.push(reposPath(marker.childDir.to));
      if (marker.childDir && !single) owned.push(trashPathAbs(marker.childDir.from));
      for (const abs of owned) if (await exists(abs)) return true;
      return false;
    });
  } catch (err) {
    // eslint-disable-next-line no-console
    console.error(`[trash] cannot tell what is left of ${row.trash_path}, not purging it:`, err);
    return true;
  }
}

/** Removes the rules a restore inserted, except those of a page that is indexed. */
export async function dropInsertedRules(marker: RestoringMarker, run: Query): Promise<void> {
  await run('DELETE FROM page_access a WHERE a.page_id = ANY($1::text[]) AND NOT EXISTS (SELECT 1 FROM pages_index p WHERE p.id = a.page_id)', [marker.inserted]);
}

/** Removes the rules this restore inserted and clears the marker, in one transaction. */
async function forget(row: RestoringRow): Promise<void> {
  await withTransaction(async (client) => {
    await dropInsertedRules(row.restoring, queryOn(client));
    await client.query('UPDATE trash_items SET restoring = NULL WHERE id = $1', [row.id]);
  });
}

/** Gives back the empty directories of a space restore that moved nothing in: rmdir only, never content. */
async function releaseReservation(marker: RestoringMarker): Promise<void> {
  const repo = path.join(REPOS_DIR, marker.space);
  for (let dir = reposPath(marker.item); dir === repo || dir.startsWith(repo + path.sep); dir = path.dirname(dir)) {
    await spaceFs.rmdir(dir).catch(() => undefined);
  }
}

/** Writes the property sidecars the item took along, unless one is there already. Best effort: a sidecar never fails a restore. */
export async function writeSidecars(marker: RestoringMarker): Promise<void> {
  for (const item of marker.sidecars ?? []) {
    try {
      if ((await propsSidecar.readSidecarText(contentRoot(marker), item.path)) !== null) continue;
      await propsSidecar.putSidecarText(contentRoot(marker), item.path, item.content);
    } catch (err) {
      // eslint-disable-next-line no-console
      console.error(`[trash] could not restore the properties of ${item.path}:`, err);
    }
  }
}

/** Moves the main content of a page item back to the trash; `conflict` when that is impossible. */
async function takeBack(row: RestoringRow): Promise<SettleOutcome> {
  const main = trashPathAbs(row.trash_path);
  if (await exists(main)) return 'conflict';
  try {
    const repoItem = reposPath(row.restoring.item);
    await spaceFs.mkdir(path.dirname(main), { recursive: true });
    notifyRepoPathMutation(repoItem);
    try {
      await renameWithRecords(repoItem, main, spaceFs.rename);
    } finally {
      notifyRepoPathMutation(repoItem);
    }
  } catch (err) {
    rethrowRefusal(err);
    // eslint-disable-next-line no-console
    console.error(`[trash] could not move ${row.restoring.item} back to the trash:`, err);
    return 'conflict';
  }
  await forget(row);
  return 'undone';
}

async function settleLocked(row: RestoringRow): Promise<SettleOutcome> {
  const marker = row.restoring;
  const state = await stateOf(row);
  if (row.kind === 'space') {
    if (marker.committed) return state === 'gone' ? 'gone' : 'arrived';
    // A space of that slug that this restore did not register: leave everything as it is.
    if (await queryOne('SELECT 1 FROM spaces WHERE slug = $1', [marker.space])) return 'conflict';
    if (state === 'gone') {
      await releaseReservation(marker);
      return 'gone';
    }
    if (state === 'arrived') {
      const back = trashPathAbs(row.trash_path);
      const repoItem = reposPath(marker.item);
      await spaceFs.mkdir(path.dirname(back), { recursive: true });
      notifyRepoPathMutation(repoItem);
      try {
        await spaceFs.rename(repoItem, back);
      } finally {
        notifyRepoPathMutation(repoItem);
      }
    }
    await releaseReservation(marker);
    await forget(row);
    return 'undone';
  }
  // Nothing moved; a file somebody else put at the destination is not ours to touch.
  if (state === 'untouched') {
    await forget(row);
    return 'undone';
  }
  if (state === 'gone') return 'gone';
  if (marker.childDir) {
    const from = trashPathAbs(marker.childDir.from);
    if (await exists(from)) {
      const to = reposPath(marker.childDir.to);
      // Never overwrite, never through a link out of the space: the item goes back to the trash as a whole, to be restored under a free name.
      if ((await exists(to)) || !(await isInsideOwnRepo(to))) return takeBack(row);
      await spaceFs.mkdir(path.dirname(to), { recursive: true });
      notifyRepoPathMutation(to);
      try {
        await renameWithRecords(from, to, spaceFs.rename);
      } finally {
        notifyRepoPathMutation(to);
      }
    }
  }
  await writeSidecars(marker);
  return 'arrived';
}

/** settleRestore for a caller that holds the item's restore lock already. */
export async function settleHeld(id: string): Promise<SettleOutcome> {
  const row = await pendingRow(id);
  // Gone meanwhile: somebody else completed or undid it.
  return row ? settleLocked(row) : 'undone';
}

/** Brings the disk and the database of one marked item to a consistent step. Idempotent. */
export async function settleRestore(id: string): Promise<SettleOutcome> {
  return withRestoreLock<SettleOutcome>(id, () => 'busy', () => settleHeld(id));
}

/** Whether the page file at `rel` needs its rule from the marker no more. */
async function honoured(space: string, rel: string, ignored: (rel: string) => boolean): Promise<boolean> {
  const page = await queryOne<{ ruled: boolean }>(
    'SELECT a.page_id IS NOT NULL AS ruled FROM pages_index p LEFT JOIN page_access a ON a.page_id = p.id WHERE p.space_slug = $1 AND p.path = $2',
    [space, rel],
  );
  if (page) return page.ruled;
  // Not indexed by choice (scan-ignored): the rule waits at its path. Missing for any other reason, it still needs the marker.
  return ignored(rel) && !!(await queryOne('SELECT 1 FROM page_access WHERE space_slug = $1 AND last_path = $2', [space, rel]));
}

/**
 * After a successful full scan that began with the item arrived (restoringForScan `arrived`): drops from the marker what has been honoured, so that it is never
 * applied again, and deletes the trash row once the item is wholly at its destination with nothing left to apply.
 * `ignored` = that scan's ignore list, for a content-relative path.
 */
export async function completeRestore(id: string, ignored: (rel: string) => boolean): Promise<void> {
  const row = await pendingRow(id);
  if (!row) return;
  const marker = row.restoring;
  if (row.kind === 'space' && !marker.committed) return;
  if ((await stateOf(row)) !== 'arrived') return;
  let blocked = !!marker.childDir && (await exists(trashPathAbs(marker.childDir.from)));
  const rules: RestoringRule[] = [];
  const done = new Set<string>();
  for (const rule of marker.rules) {
    if (rule.path === undefined) continue;
    const present = await exists(path.join(contentRoot(marker), rule.path));
    if (present && (await honoured(marker.space, rule.path, ignored))) done.add(rule.path);
    else {
      rules.push(rule);
      // A file that is not there does not hold the item back.
      blocked ||= present;
    }
  }
  // A file indexed under a new id got its rule by path: the one inserted under the old or placeholder id points at nothing.
  await query(
    `DELETE FROM page_access a
      WHERE a.page_id = ANY($1::text[])
        AND NOT EXISTS (SELECT 1 FROM pages_index p WHERE p.id = a.page_id)
        AND EXISTS (SELECT 1 FROM pages_index p JOIN page_access b ON b.page_id = p.id WHERE p.space_slug = $2 AND p.path = a.last_path)`,
    [marker.inserted, marker.space],
  );
  if (!blocked) {
    await query('DELETE FROM trash_items WHERE id = $1', [row.id]);
    await cleanupEmptyTrashDirs(path.dirname(trashPathAbs(row.trash_path)));
    return;
  }
  const indexed = new Set(
    (
      await query<{ path: string }>('SELECT path FROM pages_index WHERE space_slug = $1 AND path = ANY($2::text[])', [marker.space, marker.claims.map((c) => c.path)])
    ).map((p) => p.path),
  );
  const claims = marker.claims.filter((claim) => !indexed.has(claim.path) && !done.has(claim.path));
  await query('UPDATE trash_items SET restoring = $2::jsonb WHERE id = $1 AND restoring IS NOT NULL', [row.id, JSON.stringify({ ...marker, rules, claims })]);
}

/** What a scan of `space` must apply for restores whose content has arrived. */
export async function restoringForScan(space: string): Promise<{
  byId: Map<string, PageAccessRule>;
  byPath: Map<string, PageAccessRule>;
  claims: Array<{ abs: string; pageId: string }>;
  /** The items wholly moved when the scan starts: the only ones it may complete. */
  arrived: string[];
}> {
  const arrived: string[] = [];
  const byId = new Map<string, PageAccessRule>();
  const byPath = new Map<string, PageAccessRule>();
  const claims: Array<{ abs: string; pageId: string }> = [];
  for (const row of await pendingRows(space)) {
    if ((await stateOf(row)) !== 'arrived') continue;
    const marker = row.restoring;
    if (!marker.childDir || !(await exists(trashPathAbs(marker.childDir.from)))) arrived.push(row.id);
    for (const { pageId, path: rel, ...rule } of marker.rules) {
      byId.set(pageId, rule);
      if (rel !== undefined) byPath.set(rel, rule);
    }
    if (marker.claims.length === 0) continue;
    // An id that is indexed already is not claimed again: honoured here, or held by another page.
    const indexed = await query<{ id: string }>('SELECT id FROM pages_index WHERE id = ANY($1::text[])', [marker.claims.map((c) => c.pageId)]);
    const taken = new Set(indexed.map((p) => p.id));
    for (const claim of marker.claims) {
      if (!taken.has(claim.pageId)) claims.push({ abs: path.join(contentRoot(marker), ...claim.path.split('/')), pageId: claim.pageId });
    }
  }
  return { byId, byPath, claims, arrived };
}
