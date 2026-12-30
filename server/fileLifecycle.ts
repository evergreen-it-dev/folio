/**
 * Records follow the bytes through what Folio does with files (docs/spec-file-owners.md §4): moves, the trash and back,
 * purge, copies, and a space that is deleted and restored.
 */
import path from 'node:path';
import * as spaceFs from './cluster/spaceFs.js';
import { unlessRefused } from './cluster/spaceContext.js';
import type { User } from '../shared/contracts.js';
import { query, queryOne } from './db/pool.js';
import { spaceQuery } from './cluster/spaceTx.js';
import { conflict } from './errors.js';
import { linkTargetsOf, pageReferences } from './fileAccess.js';
import { mayGrant, pathKey, type FileRecord } from './fileOwners.js';
import * as storage from './storage.js';
import { trashedRefs } from './trash/closedFiles.js';
import { accessEntriesOf } from './trash/access.js';
import { getTrashRoot } from './trash/paths.js';
import type { TrashRow } from './trash/service.js';

/** Where records put a file that went to the trash: a dot path, which nothing ever serves. */
const TRASHED = '.trash';

/** The space and record path of an absolute path: in a space's content root, or in the trash (`<stamp>/<space>/…`). */
function placeOf(abs: string): { space: string; path: string } | undefined {
  const inTrash = path.relative(getTrashRoot(), abs).split(path.sep);
  if (inTrash[0] && inTrash[0] !== '..' && !path.isAbsolute(inTrash[0])) {
    return inTrash.length > 1 ? { space: inTrash[1], path: [TRASHED, ...inTrash].join('/') } : undefined;
  }
  const [space, ...rest] = path.relative(storage.REPOS_DIR, abs).split(path.sep);
  if (!space || space === '..') return undefined;
  const root = storage.getRootPath(space);
  const rel = rest.join('/');
  if (!root) return { space, path: rel };
  return rel.startsWith(`${root}/`) ? { space, path: rel.slice(root.length + 1) } : undefined;
}

/** Whether both paths name one entry of one folder, as two spellings do on a volume that ignores letter case. A link and what it leads to are two: a rename moves only the link. */
async function isSameEntry(a: string, b: string): Promise<boolean> {
  const [left, right] = await Promise.all([a, b].map((abs) => spaceFs.lstat(abs).catch(unlessRefused(null))));
  return !!left && !!right && left.ino === right.ino && left.dev === right.dev;
}

/** The records of the file, or of the folder's files, at `from` now speak about `to`. */
async function moveRecords(from: string, to: string): Promise<void> {
  const source = placeOf(from);
  const target = placeOf(to);
  // A whole repository moving (a space deleted or restored) is the space's business, not a file's.
  if (!source || !target || !source.path || !target.path) return;
  const space = source.path.startsWith(`${TRASHED}/`) ? target.space : source.space;
  const key = pathKey(source.path);
  const alike = await query<{ id: string; path: string }>(
    "SELECT id, path FROM page_files WHERE space_slug = $1 AND (path_key = $2 OR left(path_key, length($2) + 1) = $2 || '/')",
    [space, key],
  );
  // On a case-sensitive volume `hr/` and `HR/` are two folders with one key: only what is in the one that moves goes with it.
  const depth = source.path.split('/').length;
  const spellings = new Map<string, boolean>([[source.path, true]]);
  const moved: typeof alike = [];
  for (const record of alike) {
    const place = record.path.split('/').slice(0, depth).join('/');
    if (!spellings.has(place)) spellings.set(place, await isSameEntry(path.join(storage.getSpaceDir(space), place), from));
    if (spellings.get(place)) moved.push(record);
  }
  const nextOf = (record: { path: string }) => [target.path, ...record.path.split('/').slice(depth)].join('/');
  // Nor may a record take the place of one, under another spelling there, whose file exists.
  const met = await query<{ path: string }>('SELECT path FROM page_files WHERE space_slug = $1 AND path_key = ANY($2::text[]) AND id <> ALL($3::bigint[])', [
    space,
    moved.map((record) => pathKey(nextOf(record))),
    moved.map((record) => record.id),
  ]);
  const goals = new Set(moved.map(nextOf));
  for (const other of met) {
    const there = await spaceFs.lstat(path.join(storage.getSpaceDir(space), other.path)).catch((err: NodeJS.ErrnoException) => {
      if (err.code === 'ENOENT' || err.code === 'ENOTDIR') return null;
      throw err;
    });
    if (goals.has(other.path) || !there) continue;
    throw conflict('a folder whose name differs only in letter case has a file of the same name');
  }
  for (const record of moved) {
    const next = nextOf(record);
    // A record left behind at the destination speaks of a file that is not there: the moved one takes its place.
    await spaceQuery(space, 'DELETE FROM page_files WHERE space_slug = $1 AND path_key = $2 AND id <> $3', [space, pathKey(next), record.id]);
    await spaceQuery(space, 'UPDATE page_files SET path = $2, path_key = $3 WHERE id = $1', [record.id, next, pathKey(next)]);
  }
}

/** A rename that takes the records along: they are rewritten first, and back again if the rename fails. */
export async function renameWithRecords(from: string, to: string, rename: (from: string, to: string) => Promise<void> = spaceFs.renameRepoPath): Promise<void> {
  await moveRecords(from, to);
  try {
    await rename(from, to);
  } catch (err) {
    await moveRecords(to, from);
    throw err;
  }
}

/** The files of these pages are with the deletion `trashId` from now: it speaks for a page no rule of the item names. What an earlier deletion took stays with that one. */
export async function noteTrashedOwners(space: string, pageIds: readonly string[], trashId: string): Promise<void> {
  await spaceQuery(space, 'UPDATE page_files SET owner_trash_id = $3 WHERE space_slug = $1 AND owner_page_id = ANY($2::text[]) AND owner_trash_id IS NULL', [space, pageIds, trashId]);
  await spaceQuery(space, 'UPDATE page_file_grants g SET trash_id = $3 FROM page_files f WHERE g.file_id = f.id AND f.space_slug = $1 AND g.page_id = ANY($2::text[]) AND g.trash_id IS NULL', [space, pageIds, trashId]);
}

/**
 * Before the pages of a restore are indexed: a page that has one of their ids by now is another page, and the restored one
 * gets a new id. The files that were restricted go to nobody, and the grants go. `trashId`: only what that deletion took.
 */
export async function sealTaken(space: string, trashId: string | null): Promise<void> {
  const taken = (column: string) => `(EXISTS (SELECT 1 FROM pages_index p WHERE p.id = ${column}) OR EXISTS (SELECT 1 FROM page_access a WHERE a.page_id = ${column}))`;
  await spaceQuery(
    space,
    `UPDATE page_files SET owner_page_id = NULL, owner_trash_id = NULL
      WHERE space_slug = $1 AND ($2::uuid IS NULL OR owner_trash_id = $2) AND was_restricted AND ${taken('owner_page_id')}`,
    [space, trashId],
  );
  await spaceQuery(
    space,
    `DELETE FROM page_file_grants g USING page_files f
      WHERE g.file_id = f.id AND f.space_slug = $1 AND ($2::uuid IS NULL OR g.trash_id = $2) AND ${taken('g.page_id')}`,
    [space, trashId],
  );
}

/** An item goes because its files are gone, not by a purge: the restricted files it took belong to nobody, and its grants go. No file is deleted, for the trash may only be out of reach. */
export async function sealFilesOfItem(space: string, trashId: string): Promise<void> {
  await spaceQuery(space, 'UPDATE page_files SET owner_page_id = NULL, owner_trash_id = NULL WHERE owner_trash_id = $1 AND was_restricted', [trashId]);
  await spaceQuery(space, 'DELETE FROM page_file_grants WHERE trash_id = $1', [trashId]);
}

/** After a restore: what belonged to a deletion whose item is gone belongs to its page again. */
export async function wakeRestored(space: string): Promise<void> {
  await spaceQuery(space, 'UPDATE page_files f SET owner_trash_id = NULL WHERE f.space_slug = $1 AND owner_trash_id IS NOT NULL AND NOT EXISTS (SELECT 1 FROM trash_items t WHERE t.id = f.owner_trash_id)', [space]);
  await spaceQuery(space, 'UPDATE page_file_grants g SET trash_id = NULL FROM page_files f WHERE g.file_id = f.id AND f.space_slug = $1 AND g.trash_id IS NOT NULL AND NOT EXISTS (SELECT 1 FROM trash_items t WHERE t.id = g.trash_id)', [space]);
}

// ---------------------------------------------------------------------------
// Purge
// ---------------------------------------------------------------------------

/** Every file a page shows: the live ones, and the restricted ones in the trash (but not of `except`). */
async function namedSomewhere(space: string, except: string): Promise<Set<string>> {
  const named = new Set<string>();
  const targets = linkTargetsOf(space);
  for (const entry of await storage.listEntryMetadata(space)) for (const file of await pageReferences(entry, targets)) named.add(file);
  const links = await query<{ target_path: string }>(
    "SELECT l.target_path FROM page_links l JOIN pages_index s ON s.id = l.source_page_id WHERE s.space_slug = $1 AND l.kind = 'asset'",
    [space],
  );
  for (const link of links) named.add(link.target_path);
  for (const file of (await trashedRefs(space, except)).keys()) named.add(file);
  return named;
}

interface PurgePlan {
  /** Records whose files went with the item's own files. */
  gone: FileRecord[];
  /** Files uploaded to (or copied for) the item's pages that nothing else shows: deleted. */
  remove: FileRecord[];
  /** The others, closed from now on except through grants. */
  seal: FileRecord[];
  /** Files of open pages that something else still shows: unowned again. */
  release: FileRecord[];
}

/** What purging the trash item does to the files its pages own. */
export async function planPurge(row: TrashRow): Promise<PurgePlan> {
  const plan: PurgePlan = { gone: [], remove: [], seal: [], release: [] };
  if (row.kind === 'space') return plan;
  const space = row.space_slug;
  const stamp = row.trash_path.split('/')[0];
  const ids = [row.page_id, ...accessEntriesOf(row).filter((e) => !e.inheritedFrom?.length).map((e) => e.pageId)].filter((id): id is string => !!id);
  const inItem = `${TRASHED}/${stamp}/`;
  const records = await query<FileRecord & { origin: string }>(
    'SELECT * FROM page_files WHERE space_slug = $1 AND (owner_trash_id = $2 OR owner_page_id = ANY($3::text[]) OR left(path, length($4)) = $4)',
    [space, row.id, ids, inItem],
  );
  if (records.length === 0) return plan;
  const named = await namedSomewhere(space, row.id);
  const restricted = accessEntriesOf(row).length > 0;
  for (const record of records) {
    if (record.path.startsWith(inItem)) {
      plan.gone.push(record);
      continue;
    }
    // A page of that id that lives again (restored elsewhere, taken by a sync) keeps what is its own.
    if (record.owner_page_id && (await storage.getEntry(record.owner_page_id))?.space === space && record.owner_trash_id !== row.id) continue;
    const granted = await queryOne('SELECT 1 FROM page_file_grants g JOIN pages_index p ON p.id = g.page_id AND p.space_slug = $2 WHERE g.file_id = $1 AND g.trash_id IS DISTINCT FROM $3', [record.id, space, row.id]);
    // A file the page merely adopted was in the repository before it: it is closed, never destroyed.
    if (!granted && !named.has(record.path) && record.origin !== 'adopted') plan.remove.push(record);
    else if (restricted || record.was_restricted) plan.seal.push(record);
    else plan.release.push(record);
  }
  return plan;
}

/** Applies planPurge; called while the item's row is still there. */
export async function purgeFiles(row: TrashRow): Promise<void> {
  const plan = await planPurge(row);
  // The grants of the pages that are gone for good go with them: a later page of the same id shows nothing.
  if (row.kind !== 'space') {
    await spaceQuery(
      row.space_slug,
      `DELETE FROM page_file_grants g USING page_files f WHERE g.file_id = f.id AND f.space_slug = $1
         AND (g.trash_id = $2 OR (g.page_id = ANY($3::text[]) AND NOT EXISTS (SELECT 1 FROM pages_index p WHERE p.id = g.page_id)))`,
      [row.space_slug, row.id, [row.page_id, ...accessEntriesOf(row).filter((e) => !e.inheritedFrom?.length).map((e) => e.pageId)].filter(Boolean)],
    );
  }
  const root = storage.getSpaceDir(row.space_slug);
  for (const record of plan.remove) {
    await spaceFs.removeRepoPath(path.join(root, record.path)).catch((err) => {
      if ((err as NodeJS.ErrnoException).code !== 'ENOENT') throw err;
    });
    await spaceQuery(row.space_slug, 'DELETE FROM space_files WHERE space_slug = $1 AND path = $2', [row.space_slug, record.path]);
  }
  const forget = [...plan.gone, ...plan.remove, ...plan.release].map((r) => r.id);
  if (forget.length > 0) await spaceQuery(row.space_slug, 'DELETE FROM page_files WHERE id = ANY($1::bigint[])', [forget]);
  if (plan.seal.length > 0) {
    await spaceQuery(row.space_slug, 'UPDATE page_files SET owner_page_id = NULL, owner_trash_id = NULL, was_restricted = true WHERE id = ANY($1::bigint[])', [plan.seal.map((r) => r.id)]);
  }
}

// ---------------------------------------------------------------------------
// Copies
// ---------------------------------------------------------------------------

export interface CopiedPage {
  /** The page copied; undefined for a copy of no indexed page. */
  sourceId: string | undefined;
  copyId: string;
}

export interface CopiedFile {
  /** Content-relative, in the source space and in the destination. */
  from: string;
  to: string;
}

/** Files of `space` whose owner is restricted or purged and is not one of `copiedIds`: a copy to another space leaves them. */
export async function filesThatStayHome(space: string, copiedIds: ReadonlySet<string>): Promise<string[]> {
  const records = await query<FileRecord & { restricted: boolean }>('SELECT * FROM page_files WHERE space_slug = $1', [space]);
  const { ownerState } = await import('./fileOwners.js');
  const stay: string[] = [];
  for (const record of records) {
    if (record.owner_page_id && copiedIds.has(record.owner_page_id)) continue;
    const state = await ownerState(record);
    if (state === 'restricted' || state === 'sealed') stay.push(record.path);
  }
  return stay;
}

/**
 * After a copy: a copied file gets a record of its own (owner: the copy of the owner page, else the same owner), and,
 * for a person's own copy, the copied pages are granted the files their sources owned or were granted that the person
 * reads. A tool's copy grants nothing.
 */
export async function recordCopies(
  from: string,
  to: string,
  pages: readonly CopiedPage[],
  files: readonly CopiedFile[],
  grantTo: User | undefined,
): Promise<void> {
  const copyOf = new Map(pages.filter((p) => p.sourceId).map((p) => [p.sourceId!, p.copyId]));
  for (const file of files) {
    const record = await queryOne<FileRecord>('SELECT * FROM page_files WHERE space_slug = $1 AND path_key = $2', [from, pathKey(file.from)]);
    if (!record) continue;
    const copied = record.owner_page_id ? copyOf.get(record.owner_page_id) : undefined;
    // In another space the old owner means nothing: what is not the copy's own is left unrecorded (open owners only, see filesThatStayHome).
    if (from !== to && !copied) continue;
    await spaceQuery(
      to,
      `INSERT INTO page_files (space_slug, path, path_key, owner_page_id, origin, sha256, size, was_restricted)
       VALUES ($1, $2, $3, $4, 'copy', $5, $6, $7) ON CONFLICT (space_slug, path_key) DO NOTHING`,
      [to, file.to, pathKey(file.to), copied ?? record.owner_page_id, record.sha256, record.size, record.was_restricted],
    );
  }
  if (!grantTo || from !== to || copyOf.size === 0) return;
  for (const [sourceId, copyId] of copyOf) {
    const owned = await query<{ id: string; path: string }>(
      `SELECT f.id, f.path FROM page_files f WHERE f.space_slug = $1
         AND (f.owner_page_id = $2 OR EXISTS (SELECT 1 FROM page_file_grants g WHERE g.file_id = f.id AND g.page_id = $2))`,
      [from, sourceId],
    );
    for (const file of owned) {
      // As by hand: only what the person reads on the owner page, never what a grant alone lets them see.
      if (!(await mayGrant(grantTo, from, file.path))) continue;
      await spaceQuery(to, "INSERT INTO page_file_grants (file_id, page_id, source, granted_by) VALUES ($1, $2, 'copy', $3) ON CONFLICT DO NOTHING", [file.id, copyId, grantTo.id]);
    }
  }
}

// ---------------------------------------------------------------------------
// A space in the trash
// ---------------------------------------------------------------------------

export interface FileRecordSnapshot {
  path: string;
  ownerPageId: string | null;
  ownerTrashId: string | null;
  origin: string;
  uploaderId: string | null;
  sha256: string;
  size: number;
  wasRestricted: boolean;
  grants: Array<{ pageId: string; source: string; grantedBy: string | null; trashId?: string | null }>;
}

export async function snapshotFileRecords(space: string): Promise<FileRecordSnapshot[]> {
  const rows = await query<FileRecord & { origin: string; uploader_id: string | null }>('SELECT * FROM page_files WHERE space_slug = $1', [space]);
  const grants = await query<{ file_id: string; page_id: string; source: string; granted_by: string | null; trash_id: string | null }>(
    'SELECT g.* FROM page_file_grants g JOIN page_files f ON f.id = g.file_id WHERE f.space_slug = $1',
    [space],
  );
  return rows.map((r) => ({
    path: r.path,
    ownerPageId: r.owner_page_id,
    ownerTrashId: r.owner_trash_id,
    origin: r.origin,
    uploaderId: r.uploader_id,
    sha256: r.sha256,
    size: Number(r.size),
    wasRestricted: r.was_restricted,
    grants: grants.filter((g) => g.file_id === r.id).map((g) => ({ pageId: g.page_id, source: g.source, grantedBy: g.granted_by, trashId: g.trash_id })),
  }));
}

/** Puts the records back under `space`, the slug the space was restored as. Users that are gone leave the column empty. */
export async function restoreFileRecords(space: string, snapshot: readonly FileRecordSnapshot[] | undefined): Promise<void> {
  for (const file of snapshot ?? []) {
    const [row] = await spaceQuery<{ id: string }>(
      space,
      `INSERT INTO page_files (space_slug, path, path_key, owner_page_id, owner_trash_id, origin, uploader_id, sha256, size, was_restricted)
       VALUES ($1, $2, $3, $4, $5, $6, (SELECT id FROM users WHERE id = $7), $8, $9, $10) ON CONFLICT (space_slug, path_key) DO NOTHING RETURNING id`,
      [space, file.path, pathKey(file.path), file.ownerPageId, file.ownerTrashId, file.origin, file.uploaderId, file.sha256, file.size, file.wasRestricted],
    );
    if (!row) continue;
    for (const g of file.grants) {
      await spaceQuery(space, 'INSERT INTO page_file_grants (file_id, page_id, source, granted_by, trash_id) VALUES ($1, $2, $3, (SELECT id FROM users WHERE id = $4), $5) ON CONFLICT DO NOTHING', [
        row.id,
        g.pageId,
        g.source,
        g.grantedBy,
        g.trashId ?? null,
      ]);
    }
  }
  await sealTaken(space, null);
}
