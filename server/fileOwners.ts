/**
 * A file belongs to a page (docs/spec-file-owners.md). This module holds the records and answers, for one file that
 * is not a page's own: does its record let this reader in, keep them out, or say nothing ('unowned': the older rule of
 * fileAccess.ts decides)?
 *
 * A record is never rewritten by a read. Whether its owner is open, restricted or gone, and whether the bytes at its
 * path are still the recorded ones, is worked out each time.
 */
import { createHash } from 'node:crypto';
import path from 'node:path';
import * as spaceFs from './cluster/spaceFs.js';
import { unlessRefused } from './cluster/spaceContext.js';
import { spaceQuery } from './cluster/spaceTx.js';
import type { User } from '../shared/contracts.js';
import * as session from './auth/session.js';
import { childPrefixSql } from './access/roleSql.js';
import * as roles from './access/roles.js';
import { findUserById } from './auth/store.js';
import { query, queryOne } from './db/pool.js';
import { WRITTEN_BY_GUEST } from './guestLinks.js';
import { resolveShareScope } from './export/shareScope.js';
import * as pageAccess from './pageAccess.js';
import { getPublicSpace } from './publicSites.js';
import * as storage from './storage.js';
import { accessEntriesOf, rulesOfTrashedPage, targetRulesOf } from './trash/access.js';
import type { TrashRow } from './trash/service.js';
import type { TrashAccessEntry } from './storage.js';

export type Verdict = 'allow' | 'deny' | 'unowned';

export interface FileRecord {
  id: string;
  space_slug: string;
  path: string;
  path_key: string;
  owner_page_id: string | null;
  origin: 'upload' | 'adopted' | 'copy';
  sha256: string;
  size: string;
  was_restricted: boolean;
  /** The deletion that took the owner to the trash (a page of a trashed folder is named by no item). */
  owner_trash_id: string | null;
}

export const pathKey = (relPath: string): string => relPath.normalize('NFC').toLowerCase();

export const digestOf = (data: Buffer): string => createHash('sha256').update(data).digest('hex');

export async function recordAt(space: string, relPath: string): Promise<FileRecord | undefined> {
  return queryOne<FileRecord>('SELECT * FROM page_files WHERE space_slug = $1 AND path_key = $2', [space, pathKey(relPath)]);
}

/** Hashes of files `space_files` has no row for yet (a file just moved or just arrived), by path, size and mtime. */
const unlistedDigests = new Map<string, { key: string; sha256: string }>();
const DIGEST_CACHE_MAX = 2000;
const HASH_AT_ONCE = 16;
/** A grant of a page in the trash sleeps until the item is restored (the item goes) or purged (the grant goes with it). */
export const LIVE_GRANT = '(g.trash_id IS NULL OR NOT EXISTS (SELECT 1 FROM trash_items t WHERE t.id = g.trash_id))';

/**
 * The sha256 and size of the file at `relPath` now; undefined when there is none. Kept in `space_files.sha256`, which
 * every upsert of a changed size or mtime resets (spaceFiles.ts), so a read costs one stat.
 */
export async function currentDigest(space: string, relPath: string): Promise<{ sha256: string; size: number } | undefined> {
  const abs = path.join(storage.getSpaceDir(space), relPath);
  const stat = await spaceFs.lstat(abs).catch(unlessRefused(null));
  if (!stat?.isFile()) return undefined;
  const row = await queryOne<{ size: string; mtime: Date; sha256: string | null }>('SELECT size, mtime, sha256 FROM space_files WHERE space_slug = $1 AND path = $2', [space, relPath]);
  const listed = !!row && Number(row.size) === stat.size && new Date(row.mtime).getTime() === stat.mtime.getTime();
  if (listed && row.sha256) return { sha256: row.sha256, size: stat.size };
  const key = `${stat.size}\0${stat.mtimeMs}\0${stat.ctimeMs}`;
  let sha256 = unlistedDigests.get(abs)?.key === key ? unlistedDigests.get(abs)!.sha256 : undefined;
  if (!sha256) {
    const hash = createHash('sha256');
    for await (const chunk of spaceFs.createReadStream(abs)) hash.update(chunk as Buffer);
    sha256 = hash.digest('hex');
    unlistedDigests.delete(abs);
    unlistedDigests.set(abs, { key, sha256 });
    if (unlistedDigests.size > DIGEST_CACHE_MAX) unlistedDigests.delete(unlistedDigests.keys().next().value!);
  }
  if (listed) await spaceQuery(space, 'UPDATE space_files SET sha256 = $3 WHERE space_slug = $1 AND path = $2 AND size = $4', [space, relPath, sha256, stat.size]);
  return { sha256, size: stat.size };
}

// ---------------------------------------------------------------------------
// Pages: the owner and the grant holders
// ---------------------------------------------------------------------------

/** The rules of the trash that speak for a page: an item that names it, else the deletion that took it (`trashId`). */
async function trashRulesOf(space: string, pageId: string, trashId: string | null): Promise<TrashAccessEntry[] | undefined> {
  const named = await rulesOfTrashedPage(space, pageId);
  if (named || !trashId) return named;
  const item = await queryOne<{ payload: unknown }>('SELECT payload FROM trash_items WHERE id = $1 AND space_slug = $2', [trashId, space]);
  return item ? accessEntriesOf(item as Parameters<typeof accessEntriesOf>[0]) : undefined;
}

/** Whether anything restricts page `pageId` for `space`, by every source that knows it; undefined when none does. */
/** The rules of the deletion that took a page, while its item exists: then nothing else speaks for what it owned. */
async function deletionRules(space: string, pageId: string, trashId: string | null): Promise<TrashAccessEntry[] | undefined> {
  if (!trashId) return undefined;
  const item = await queryOne<{ page_id: string | null; payload: unknown; kind: string }>('SELECT page_id, payload, kind FROM trash_items WHERE id = $1 AND space_slug = $2', [trashId, space]);
  if (!item) return undefined;
  const row = item as unknown as TrashRow;
  return item.page_id === pageId ? targetRulesOf(row) : accessEntriesOf(row);
}

async function pageState(space: string, pageId: string, trashId: string | null = null): Promise<'open' | 'restricted' | undefined> {
  const gone = await deletionRules(space, pageId, trashId);
  if (gone) return gone.length > 0 ? 'restricted' : 'open';
  const entry = await storage.getEntry(pageId);
  const live = entry?.space === space;
  const trashed = await trashRulesOf(space, pageId, trashId);
  if (live && (await pageAccess.restrictedPageIds(space)).has(pageId)) return 'restricted';
  if (trashed?.length) return 'restricted';
  // A rule whose page is out of the index (scan-ignored, taken away by a sync).
  if (!live && (await queryOne('SELECT 1 FROM page_access WHERE page_id = $1', [pageId]))) return 'restricted';
  return live || trashed ? 'open' : undefined;
}

/**
 * Does page `pageId` let `user` in: every source that knows it has to (so a new page that takes a trashed page's id
 * opens nothing of it). Undefined when no source knows the page.
 */
async function pageLetsIn(user: User, space: string, pageId: string, trashId: string | null = null): Promise<boolean | undefined> {
  const answers: boolean[] = [];
  // What a deleted page owned follows that deletion's rules only: a newcomer with its id is another page.
  const gone = await deletionRules(space, pageId, trashId);
  const entry = gone ? undefined : await storage.getEntry(pageId);
  const live = entry?.space === space;
  if (live) answers.push(!!(await session.effectivePageRole(user, entry!)));
  const trashed = gone ?? (await trashRulesOf(space, pageId, trashId));
  if (trashed) {
    const groups = new Set((await query<{ group_id: string }>('SELECT group_id FROM group_members WHERE user_id = $1', [user.id])).map((g) => g.group_id));
    answers.push(
      trashed.every(
        (rule) => rule.ownerId === user.id || rule.grants.some((g) => g.userId === user.id) || (rule.groupGrants ?? []).some((g) => groups.has(g.groupId)),
      ),
    );
  }
  if (!live && !gone) {
    const sources = await roles.loadUnindexedRuleSources(user.id, pageId, space);
    if (sources.restrictions.length > 0) answers.push(!!roles.resolvePageRole(user.id, await session.effectiveRole(user, space), sources));
  }
  return answers.length > 0 ? answers.every(Boolean) : undefined;
}

/** A grant counts only while its page is in the file's space and not in the trash. */
async function grantPages(record: FileRecord): Promise<string[]> {
  const rows = await query<{ page_id: string }>(
    `SELECT g.page_id FROM page_file_grants g JOIN pages_index p ON p.id = g.page_id AND p.space_slug = $2 WHERE g.file_id = $1 AND ${LIVE_GRANT}`,
    [record.id, record.space_slug],
  );
  const live: string[] = [];
  for (const row of rows) if (!(await rulesOfTrashedPage(record.space_slug, row.page_id))) live.push(row.page_id);
  return live;
}

export type OwnerState = 'open' | 'restricted' | 'sealed' | 'gone';

export async function ownerState(record: FileRecord): Promise<OwnerState> {
  if (record.owner_page_id === null) return 'sealed';
  return (await pageState(record.space_slug, record.owner_page_id, record.owner_trash_id)) ?? (record.was_restricted ? 'restricted' : 'gone');
}

// ---------------------------------------------------------------------------
// The verdict
// ---------------------------------------------------------------------------

interface Judged {
  record: FileRecord;
  /** The bytes at the path are no longer the recorded ones: grants do not carry over to them. */
  changed: boolean;
}

/** The record that speaks for the file at `relPath`, if one does. */
async function recordFor(space: string, relPath: string): Promise<Judged | undefined> {
  const record = await recordAt(space, relPath);
  if (!record) return undefined;
  const digest = await currentDigest(space, relPath);
  const changed = !!digest && digest.sha256 !== record.sha256;
  const state = await ownerState(record);
  // An open owner says nothing about other bytes; a page that is gone and never was restricted says nothing at all.
  if (state === 'gone' || (changed && state === 'open')) return undefined;
  return { record, changed };
}

/** What the records say to a signed-in reader. 'unowned' leaves the decision to the reference rule. */
export async function userVerdict(user: User, space: string, relPath: string): Promise<Verdict> {
  const judged = await recordFor(space, relPath);
  if (!judged) return 'unowned';
  if (user.disabled || !(await session.effectiveRole(user, space))) return 'deny';
  const { record, changed } = judged;
  if (record.owner_page_id !== null && (await pageLetsIn(user, space, record.owner_page_id, record.owner_trash_id))) return 'allow';
  if (!changed) for (const page of await grantPages(record)) if (await pageLetsIn(user, space, page)) return 'allow';
  return 'deny';
}

/**
 * The same for a reader whose whole access is a page set (a share link, a public site): the owner or a grant page has to
 * be in it. 'allow' is not enough by itself: the set must also show the file (fileAccess.ts).
 */
export async function setVerdict(pageIds: ReadonlySet<string>, space: string, relPath: string): Promise<Verdict> {
  const judged = await recordFor(space, relPath);
  if (!judged) return 'unowned';
  const { record, changed } = judged;
  const candidates = [...(record.owner_page_id === null ? [] : [record.owner_page_id]), ...(changed ? [] : await grantPages(record))];
  for (const page of candidates) {
    // A page of the set is a live open page; a trash item that knows its id still closes what the trashed page owned.
    if (pageIds.has(page) && !(await trashRulesOf(space, page, page === record.owner_page_id ? record.owner_trash_id : null))?.length) return 'allow';
  }
  return 'deny';
}

/** A record of a purged or once restricted owner: the space may have files to hold though no rule is left. */
export async function hasClosedRecords(space: string): Promise<boolean> {
  return !!(await queryOne('SELECT 1 FROM page_files WHERE space_slug = $1 AND (owner_page_id IS NULL OR was_restricted) LIMIT 1', [space]));
}

/** Which of `paths` are files of the space (not pages) without a record. */
export async function unrecordedOf(space: string, paths: ReadonlySet<string>): Promise<string[]> {
  if (paths.size === 0) return [];
  const known = new Set((await query<{ path_key: string }>('SELECT path_key FROM page_files WHERE space_slug = $1', [space])).map((r) => r.path_key));
  const missing = [...paths].filter((file) => !known.has(pathKey(file)));
  if (missing.length === 0) return [];
  return (await query<{ path: string }>('SELECT path FROM space_files WHERE space_slug = $1 AND path = ANY($2::text[])', [space, missing])).map((r) => r.path);
}

/** Records of `space` by path, for the bulk readers. */
export async function recordedPaths(space: string): Promise<string[]> {
  return (await query<{ path: string }>('SELECT path FROM page_files WHERE space_slug = $1', [space])).map((r) => r.path);
}

// ---------------------------------------------------------------------------
// Records
// ---------------------------------------------------------------------------

/** The record of an upload, made before the file appears. `claim` is false when the name is taken. */
export function uploadClaim(space: string, pageId: string, uploaderId: string, data: Buffer) {
  const sha256 = digestOf(data);
  return {
    async claim(relPath: string): Promise<boolean> {
      const restricted = (await pageState(space, pageId)) === 'restricted';
      const rows = await spaceQuery(
        space,
        `INSERT INTO page_files (space_slug, path, path_key, owner_page_id, origin, uploader_id, sha256, size, was_restricted)
         VALUES ($1, $2, $3, $4, 'upload', $5, $6, $7, $8) ON CONFLICT (space_slug, path_key) DO NOTHING RETURNING id`,
        [space, relPath, pathKey(relPath), pageId, uploaderId, sha256, data.length, restricted],
      );
      return rows.length > 0;
    },
    async release(relPath: string): Promise<void> {
      await spaceQuery(space, 'DELETE FROM page_files WHERE space_slug = $1 AND path_key = $2 AND owner_page_id = $3', [space, pathKey(relPath), pageId]);
    },
  };
}

/** After a rule changed: remember which owners are restricted now, for the day their page is out of every source. */
export async function markRestrictedOwners(space: string): Promise<void> {
  const restricted = [...(await pageAccess.restrictedPageIds(space))];
  if (restricted.length === 0) return;
  await spaceQuery(space, 'UPDATE page_files SET was_restricted = true WHERE space_slug = $1 AND owner_page_id = ANY($2::text[])', [space, restricted]);
}

// ---------------------------------------------------------------------------
// Grants
// ---------------------------------------------------------------------------

/**
 * Who may show an owned file elsewhere: somebody who reads its OWNER page. Reading it through a grant is not enough (it
 * needs none: the file is theirs to see wherever it is shown), or a grant of theirs would outlive the one they rest on.
 * A space administrator is no exception: for an adopted file they have the audited release instead.
 */
async function mayGrantRecord(user: User, record: FileRecord): Promise<boolean> {
  if (user.disabled || record.owner_page_id === null || !(await session.effectiveRole(user, record.space_slug))) return false;
  return !!(await pageLetsIn(user, record.space_slug, record.owner_page_id, record.owner_trash_id));
}

/** `mayGrantRecord` for the file at `relPath`; false when it has no owner (and needs no grant). */
export async function mayGrant(user: User, space: string, relPath: string): Promise<boolean> {
  const judged = await recordFor(space, relPath);
  return !!judged && mayGrantRecord(user, judged.record);
}

export type GrantResult = { granted: boolean } | { widens: 'space' | 'page' };

/**
 * Would showing the file on `page` let in somebody who cannot read it now? 'space': the page is open to everybody in
 * the space; 'page': it is restricted, or read over a share link, yet some of its readers cannot read the file.
 */
async function widening(record: FileRecord, page: string): Promise<'space' | 'page' | undefined> {
  const holders = [...(record.owner_page_id === null ? [] : [record.owner_page_id]), ...(await grantPages(record))];
  return (await widensInSpace(record, page, holders)) ?? ((await widensToGuests(page, holders)) ? 'page' : undefined);
}

/**
 * Would the guests of a live share link of `page` get the file with it? A reference may be one they typed, and an editor
 * who moves that passage must not open the file to them unasked.
 */
async function widensToGuests(page: string, holders: readonly string[]): Promise<boolean> {
  // Candidates by path; the scope of the link decides. The root page has no prefix: its link may show the whole space.
  const links = await query<{ token: string }>(
    `SELECT l.token FROM share_links l JOIN pages_index r ON r.id = l.page_id JOIN pages_index p ON p.id = $1 AND p.space_slug = r.space_slug
      WHERE l.revoked_at IS NULL AND (r.id = p.id OR (l.include_children AND starts_with(p.path, COALESCE(${childPrefixSql('r')}, ''))))`,
    [page],
  );
  for (const { token } of links) {
    const ids = (await resolveShareScope(token))?.collected.ids;
    if (ids?.has(page) && !holders.some((holder) => ids.has(holder))) return true;
  }
  return false;
}

async function widensInSpace(record: FileRecord, page: string, holders: readonly string[]): Promise<'space' | 'page' | undefined> {
  for (const holder of holders) if ((await pageState(record.space_slug, holder)) === 'open') return undefined;
  if ((await pageState(record.space_slug, page)) !== 'restricted') return 'space';
  for (const userId of await pageAccess.activeMemberIds(record.space_slug)) {
    const user = await findUserById(userId);
    if (!user || !(await pageLetsIn(user, record.space_slug, page))) continue;
    let reads = false;
    for (const holder of holders) reads ||= !!(await pageLetsIn(user, record.space_slug, holder));
    if (!reads) return 'page';
  }
  return undefined;
}

/**
 * "Page `pageId` may show the file at `relPath`". The caller (the route) has established that `user` edits the page. A
 * file without a record, or owned by the page itself, needs none; nothing is made for one `user` may not grant.
 */
export async function grant(user: User, space: string, pageId: string, relPath: string, confirmWiden: boolean): Promise<GrantResult> {
  const judged = await recordFor(space, relPath);
  if (!judged || (judged.record.owner_page_id === pageId && !(await deletionRules(space, pageId, judged.record.owner_trash_id)))) return { granted: false };
  let { record } = judged;
  if (!(await mayGrantRecord(user, record))) return { granted: false };
  if (judged.changed) {
    // Somebody who reads the file through its owner shows the new bytes: the record is about them from now on.
    const digest = await currentDigest(space, relPath);
    if (digest) {
      await spaceQuery(space, 'DELETE FROM page_file_grants WHERE file_id = $1', [record.id]);
      await spaceQuery(space, 'UPDATE page_files SET sha256 = $2, size = $3 WHERE id = $1', [record.id, digest.sha256, digest.size]);
      record = { ...record, sha256: digest.sha256 };
    }
  }
  if (await queryOne('SELECT 1 FROM page_file_grants WHERE file_id = $1 AND page_id = $2', [record.id, pageId])) return { granted: true };
  const widens = await widening(record, pageId);
  if (widens && !confirmWiden) return { widens };
  await spaceQuery(
    space,
    `INSERT INTO page_file_grants (file_id, page_id, source, granted_by) VALUES ($1, $2, 'person', $3) ON CONFLICT DO NOTHING`,
    [record.id, pageId, user.id],
  );
  return { granted: true };
}

/** Removes the grant of `pageId` for the file; true when there was one. */
export async function revoke(record: FileRecord, pageId: string): Promise<boolean> {
  const rows = await spaceQuery(record.space_slug, 'DELETE FROM page_file_grants WHERE file_id = $1 AND page_id = $2 RETURNING page_id', [record.id, pageId]);
  return rows.length > 0;
}

/** pageState for many pages at once: everything it asks is read one time. */
async function pageStates(space: string): Promise<((pageId: string, trashId: string | null) => 'open' | 'restricted' | undefined) & { trashed(pageId: string): boolean }> {
  const live = new Set((await query<{ id: string }>('SELECT id FROM pages_index WHERE space_slug = $1', [space])).map((r) => r.id));
  const restricted = await pageAccess.restrictedPageIds(space);
  const ruled = new Set((await query<{ page_id: string }>('SELECT page_id FROM page_access WHERE space_slug = $1 OR space_slug IS NULL', [space])).map((r) => r.page_id));
  const items = await query<TrashRow>("SELECT * FROM trash_items WHERE space_slug = $1 AND kind <> 'space'", [space]);
  // As rulesOfTrashedPage: an item's own target page is under the target's rules, a page it merely names under all of them.
  const byPage = new Map<string, TrashAccessEntry[]>();
  const byItem = new Map<string, TrashAccessEntry[]>();
  const add = (pageId: string, rules: TrashAccessEntry[]) => byPage.set(pageId, [...(byPage.get(pageId) ?? []), ...rules]);
  for (const item of items) {
    const entries = accessEntriesOf(item);
    byItem.set(item.id, entries);
    if (item.page_id) add(item.page_id, targetRulesOf(item));
    for (const id of new Set(entries.map((entry) => entry.pageId))) if (id !== item.page_id) add(id, entries);
  }
  const stateOf = (pageId: string, trashId: string | null) => {
    const gone = trashId ? byItem.get(trashId) : undefined;
    if (gone) return gone.length > 0 ? 'restricted' : 'open';
    const trashed = byPage.get(pageId);
    if (live.has(pageId) && restricted.has(pageId)) return 'restricted';
    if (trashed?.length) return 'restricted';
    if (!live.has(pageId) && ruled.has(pageId)) return 'restricted';
    return live.has(pageId) || trashed ? 'open' : undefined;
  };
  return Object.assign(stateOf, { trashed: (pageId: string) => byPage.has(pageId) });
}

/**
 * What the records add to and take from the files git must not carry (content-relative): `hold` — the owner is
 * restricted or purged and no open page was granted the file; `release` — the file is owned and open.
 */
export async function filesForGit(space: string): Promise<{ hold: Set<string>; release: Set<string> }> {
  const hold = new Set<string>();
  const release = new Set<string>();
  const records = await query<FileRecord>('SELECT * FROM page_files WHERE space_slug = $1', [space]);
  if (records.length === 0) return { hold, release };
  const stateOf = await pageStates(space);
  const grants = new Map<string, string[]>();
  for (const g of await query<{ file_id: string; page_id: string }>(
    `SELECT g.file_id, g.page_id FROM page_file_grants g JOIN pages_index p ON p.id = g.page_id AND p.space_slug = $1 JOIN page_files f ON f.id = g.file_id AND f.space_slug = $1 WHERE ${LIVE_GRANT}`,
    [space],
  )) {
    grants.set(g.file_id, [...(grants.get(g.file_id) ?? []), g.page_id]);
  }
  const closed: FileRecord[] = [];
  for (const record of records) {
    const owner = record.owner_page_id === null ? 'sealed' : (stateOf(record.owner_page_id, record.owner_trash_id) ?? (record.was_restricted ? 'restricted' : 'gone'));
    if (owner === 'gone') continue;
    let open = owner === 'open';
    // A grant of a trashed page is suspended: a page the trash knows is not 'open' by this unless nothing restricted it.
    for (const page of open ? [] : (grants.get(record.id) ?? [])) open ||= !stateOf.trashed(page) && stateOf(page, null) === 'open';
    (open ? release : hold).add(record.path);
    if (owner !== 'open') closed.push(record);
  }
  if (closed.length === 0) return { hold, release };
  // Unrecorded files that carry the bytes of a closed one (moved by a way that did not carry the record).
  const known = new Set(records.map((record) => record.path_key));
  const sizes = new Set(closed.map((record) => String(record.size)));
  const files = await query<{ path: string; size: string; mtime: Date; sha256: string | null }>('SELECT path, size, mtime, sha256 FROM space_files WHERE space_slug = $1', [space]);
  // Never a file an open page shows: the same bytes put on a restricted page take nothing from anybody.
  const restricted = [...(await pageAccess.restrictedPageIds(space))];
  const shown = new Set(
    (await query<{ target_path: string }>(
      `SELECT DISTINCT l.target_path FROM page_links l JOIN pages_index p ON p.id = l.source_page_id
        WHERE p.space_slug = $1 AND l.kind = 'asset' AND p.id <> ALL($2::text[]) AND NOT ${WRITTEN_BY_GUEST}`,
      [space, restricted],
    )).map((r) => r.target_path),
  );
  const wanted = files.filter((file) => !known.has(pathKey(file.path)) && sizes.has(String(file.size)) && file.size !== '0' && !shown.has(file.path));
  const root = storage.getSpaceDir(space);
  // The cached hash is the scan's view of the file, as its size and place are: only files without one are read, several
  // at a time, and remembered in one statement. This runs at every commit and push.
  const unhashed = wanted.filter((file) => !file.sha256);
  const computed: Array<{ path: string; size: string; mtime: Date; sha256: string }> = [];
  for (let i = 0; i < unhashed.length; i += HASH_AT_ONCE) {
    await Promise.all(
      unhashed.slice(i, i + HASH_AT_ONCE).map(async (file) => {
        const abs = path.join(root, file.path);
        const stat = await spaceFs.lstat(abs).catch(unlessRefused(null));
        if (!stat?.isFile()) return;
        file.sha256 = digestOf(await spaceFs.readFile(abs));
        if (stat.size === Number(file.size) && stat.mtime.getTime() === new Date(file.mtime).getTime()) computed.push({ ...file, sha256: file.sha256 });
      }),
    );
  }
  if (computed.length > 0) {
    await spaceQuery(
      space,
      `UPDATE space_files f SET sha256 = c.sha256 FROM unnest($2::text[], $3::text[], $4::bigint[]) AS c(path, sha256, size)
        WHERE f.space_slug = $1 AND f.path = c.path AND f.size = c.size`,
      [space, computed.map((c) => c.path), computed.map((c) => c.sha256), computed.map((c) => c.size)],
    );
  }
  const secret = new Set(closed.map((record) => record.sha256));
  for (const file of wanted) if (file.sha256 && secret.has(file.sha256)) hold.add(file.path);
  return { hold, release };
}

/**
 * Which of `paths`, shown on page `pageId`, `user` may offer to its readers: files of another page that the user reads
 * and some reader of this page cannot.
 */
export async function offers(user: User, space: string, pageId: string, paths: Iterable<string>): Promise<Array<{ path: string; audience: 'space' | 'page' | 'public' }>> {
  const out: Array<{ path: string; audience: 'space' | 'page' | 'public' }> = [];
  // A published space: what an open page shows is on the public site.
  const published = !!(await getPublicSpace(space));
  for (const relPath of paths) {
    const judged = await recordFor(space, relPath);
    if (!judged || judged.record.owner_page_id === pageId || !(await mayGrantRecord(user, judged.record))) continue;
    if (!judged.changed && (await queryOne('SELECT 1 FROM page_file_grants WHERE file_id = $1 AND page_id = $2', [judged.record.id, pageId]))) continue;
    const audience = await widening(judged.record, pageId);
    if (audience) out.push({ path: relPath, audience: audience === 'space' && published ? 'public' : audience });
  }
  return out;
}

/** What restricting page `pageId` (and what is below it) would leave behind, for the dialog that does it. */
export async function restrictPreview(space: string, pageId: string): Promise<{ staysVisible: number; stopsShowing: number }> {
  const subtree = new Set((await query<{ id: string }>(
    `SELECT c.id FROM pages_index r JOIN pages_index c ON c.space_slug = r.space_slug AND (c.id = r.id OR left(c.path, length(${childPrefixSql('r')})) = ${childPrefixSql('r')})
      WHERE r.id = $1 AND r.space_slug = $2`,
    [pageId, space],
  )).map((r) => r.id));
  const restricted = await pageAccess.restrictedPageIds(space);
  const openOutside = (id: string) => !subtree.has(id) && !restricted.has(id);
  const links = await query<{ target_path: string; source_page_id: string }>(
    "SELECT l.target_path, l.source_page_id FROM page_links l JOIN pages_index s ON s.id = l.source_page_id WHERE s.space_slug = $1 AND l.kind = 'asset'",
    [space],
  );
  const grants = await query<{ path: string; page_id: string | null; owner_page_id: string | null }>(
    'SELECT f.path, g.page_id, f.owner_page_id FROM page_files f LEFT JOIN page_file_grants g ON g.file_id = f.id WHERE f.space_slug = $1',
    [space],
  );
  const owned = new Set(grants.filter((g) => g.owner_page_id && subtree.has(g.owner_page_id)).map((g) => g.path));
  const recorded = new Set(grants.map((g) => g.path));
  const granted = new Set(grants.filter((g) => owned.has(g.path) && g.page_id && openOutside(g.page_id)).map((g) => `${g.page_id}\0${g.path}`));
  const stays = new Set([...granted].map((key) => key.split('\0')[1]));
  const stops = new Set<string>();
  const namedInside = new Set(links.filter((l) => subtree.has(l.source_page_id)).map((l) => l.target_path));
  for (const link of links) {
    if (!openOutside(link.source_page_id)) continue;
    if (owned.has(link.target_path)) {
      if (!granted.has(`${link.source_page_id}\0${link.target_path}`)) stops.add(link.source_page_id);
    } else if (!recorded.has(link.target_path) && namedInside.has(link.target_path)) {
      // Unowned and shown outside: it stays where it is shown.
      stays.add(link.target_path);
    }
  }
  return { staysVisible: stays.size, stopsShowing: stops.size };
}

/**
 * A page just made with `pageId`: whatever an earlier page of that id was granted or owned is not its own. What is
 * still in the trash keeps its place there (the item's rules speak for it).
 */
export async function forgetEarlierPage(space: string, pageId: string): Promise<void> {
  await spaceQuery(space, 'DELETE FROM page_file_grants g USING page_files f WHERE g.file_id = f.id AND f.space_slug = $1 AND g.page_id = $2 AND g.trash_id IS NULL', [space, pageId]);
  await spaceQuery(space, 'UPDATE page_files SET owner_page_id = NULL WHERE space_slug = $1 AND owner_page_id = $2 AND owner_trash_id IS NULL AND was_restricted', [space, pageId]);
  await spaceQuery(space, 'DELETE FROM page_files WHERE space_slug = $1 AND owner_page_id = $2 AND owner_trash_id IS NULL AND NOT was_restricted', [space, pageId]);
}

export interface ShownElsewhere {
  /** How many of the page's files are shown on some other page. */
  files: number;
  /** Where, for the pages `user` can open. */
  items: Array<{ path: string; pageId: string; title: string }>;
  /** Pages `user` cannot open: counted only. */
  hiddenPages: number;
}

/** The files page `pageId` owns that other pages were granted, for the person who may take them back. */
export async function shownElsewhere(user: User, space: string, pageId: string): Promise<ShownElsewhere> {
  const rows = await query<{ path: string; page_id: string }>(
    `SELECT f.path, g.page_id FROM page_files f JOIN page_file_grants g ON g.file_id = f.id
       JOIN pages_index p ON p.id = g.page_id AND p.space_slug = f.space_slug
      WHERE f.space_slug = $1 AND f.owner_page_id = $2 AND f.owner_trash_id IS NULL AND g.page_id <> $2 AND ${LIVE_GRANT}
      ORDER BY f.path, g.page_id`,
    [space, pageId],
  );
  const titles = new Map<string, string | null>();
  const hidden = new Set<string>();
  const items: ShownElsewhere['items'] = [];
  for (const row of rows) {
    if (!titles.has(row.page_id)) {
      const entry = await storage.getEntry(row.page_id);
      titles.set(row.page_id, entry && (await session.effectivePageRole(user, entry)) ? entry.title : null);
    }
    const title = titles.get(row.page_id);
    if (title === null || title === undefined) hidden.add(row.page_id);
    else items.push({ path: row.path, pageId: row.page_id, title });
  }
  return { files: new Set(rows.map((row) => row.path)).size, items, hiddenPages: hidden.size };
}
