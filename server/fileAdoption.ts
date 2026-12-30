/**
 * Files nobody uploaded to a page (older than the records, or brought by git) become owned when a restricted page is
 * what shows them (docs/spec-file-owners.md §5): a restricted page names the file, or holds it in its folder, and no
 * page open to the space shows it. From then on removing links changes nothing.
 */
import path from 'node:path';
import { childPrefixSql, closedPagesSql, rulePrefixSql } from './access/roleSql.js';
import { query, queryOne } from './db/pool.js';
import { spaceQuery } from './cluster/spaceTx.js';
import { linkTargetsOf, pageReferences } from './fileAccess.js';
import { currentDigest, pathKey } from './fileOwners.js';
import * as git from './git.js';
import { WRITTEN_BY_GUEST } from './guestLinks.js';
import * as storage from './storage.js';
import { trashedRefs } from './trash/closedFiles.js';

export interface AdoptOptions {
  /** Look at these files only. */
  candidates?: Iterable<string>;
  /**
   * Leave a file whose bytes the remote has: it is no secret, and it has not been made one by a restriction. Set by
   * everything but a change of rules (restriction, move, deletion, the upgrade).
   */
  keepPublished?: boolean;
  /**
   * The page whose rule has just been set: a file an open page let go of is adopted only if this page or one below it
   * names it. Without this (the upgrade) every such file is; with `keepPublished` none is.
   */
  restricted?: string;
  /** Leave every file an open page let go of: a deletion, a move or a restore restricts nothing anew. */
  keepDropped?: boolean;
}

const ADOPT_AT_ONCE = 8;

interface Referrer {
  id: string;
  /** In the trash: it owns but is never granted to. */
  trashed: boolean;
  age: number;
}

/** Whether anything in `space` restricts a page: without that nothing is ever adopted. */
export async function hasRestrictions(space: string): Promise<boolean> {
  return !!(await queryOne('SELECT 1 FROM page_access WHERE space_slug = $1 LIMIT 1', [space])) || (await trashedRefs(space)).size > 0;
}

/** The files among `candidates` that could be adopted at all, by the index alone: unrecorded and on no open page. */
async function unsettledOf(space: string, candidates: Iterable<string>): Promise<string[]> {
  // Read once: inside the query below it would be worked out again for every link.
  const closed = (await query<{ id: string }>(closedPagesSql({ space: '$1' }), [space])).map((r) => r.id);
  const rows = await query<{ path: string }>(
    `SELECT f.path FROM space_files f
      WHERE f.space_slug = $1 AND f.path = ANY($2::text[])
        AND NOT EXISTS (SELECT 1 FROM page_files r WHERE r.space_slug = f.space_slug AND r.path_key = lower(normalize(f.path, NFC)))
        AND NOT EXISTS (SELECT 1 FROM page_links l JOIN pages_index s ON s.id = l.source_page_id
                         WHERE l.kind = 'asset' AND l.target_path = f.path AND s.space_slug = f.space_slug
                           AND s.id <> ALL($3::text[]) AND NOT ${WRITTEN_BY_GUEST})`,
    [space, [...new Set(candidates)], closed],
  );
  return rows.map((row) => row.path);
}

/** Page `pageId` and every page below it. */
async function subtreeOf(space: string, pageId: string): Promise<Set<string>> {
  const rows = await query<{ id: string }>(
    `SELECT c.id FROM pages_index r JOIN pages_index c ON c.space_slug = r.space_slug AND (c.id = r.id OR left(c.path, length(${childPrefixSql('r')})) = ${childPrefixSql('r')})
      WHERE r.space_slug = $1 AND r.id = $2`,
    [space, pageId],
  );
  return new Set(rows.map((r) => r.id));
}

/** Makes owned every file of `space` that now has to be (module doc). Returns how many records were made. */
export async function adoptFiles(space: string, options: AdoptOptions = {}): Promise<number> {
  const info = await storage.getSpaceInfo(space);
  if (!info) return 0;
  const repo = storage.getRepoDir(space);
  // A sync left restricted files set aside: the tree and the index say nothing reliable until they are back.
  if (await git.hasHeldFiles(repo)) return 0;
  let wanted = options.candidates ? await unsettledOf(space, options.candidates) : undefined;
  if (wanted && wanted.length === 0) return 0;
  // Asked before anything is read or git is run: most spaces restrict nothing.
  if (!(await hasRestrictions(space))) return 0;
  // Asked before the pages are read: a published file would otherwise cost the whole pass every time it is met.
  if (wanted?.length && options.keepPublished) {
    const published = await publishedOf(space, wanted);
    wanted = wanted.filter((file) => !published.has(file));
  }
  if (wanted && wanted.length === 0) return 0;

  const rules = await query<{ page_id: string; indexed: boolean; last_path: string | null; prefix: string | null; age: Date }>(
    `SELECT a.page_id, p.id IS NOT NULL AS indexed, a.last_path, ${rulePrefixSql('a', childPrefixSql('p'))} AS prefix, a.created_at AS age
       FROM page_access a LEFT JOIN pages_index p ON p.id = a.page_id
      WHERE a.space_slug = $1`,
    [space],
  );
  const closed = new Set((await query<{ id: string }>(closedPagesSql({ space: '$1' }), [space])).map((r) => r.id));
  const ageOf = new Map(rules.map((rule) => [rule.page_id, new Date(rule.age).getTime()]));

  const shown = new Set<string>();
  const named = new Map<string, Referrer[]>();
  const add = (file: string, referrer: Referrer) => named.set(file, [...(named.get(file) ?? []), referrer]);
  const referrerOf = (id: string): Referrer => ({ id, trashed: false, age: ageOf.get(id) ?? Number.MAX_SAFE_INTEGER });

  const root = storage.getSpaceDir(space);
  const targets = linkTargetsOf(space);
  const entries = await storage.listEntryMetadata(space);
  for (const entry of entries) {
    for (const file of await pageReferences(entry, targets)) {
      if (closed.has(entry.id)) add(file, referrerOf(entry.id));
      else shown.add(file);
    }
  }
  const links = await query<{ target_path: string; source_page_id: string }>(
    `SELECT l.target_path, l.source_page_id FROM page_links l JOIN pages_index s ON s.id = l.source_page_id
      WHERE s.space_slug = $1 AND l.kind = 'asset' AND NOT ${WRITTEN_BY_GUEST}`,
    [space],
  );
  for (const link of links) {
    if (closed.has(link.source_page_id)) add(link.target_path, referrerOf(link.source_page_id));
    else shown.add(link.target_path);
  }
  // A restricted page out of the index (scan-ignored, taken away by a sync) still names what it names.
  const indexed = new Set(entries.map((entry) => entry.id));
  for (const rule of rules) {
    if (rule.indexed || !rule.last_path || indexed.has(rule.page_id)) continue;
    const kind = /\.mdx?$/i.test(rule.last_path) ? 'doc' : 'board';
    const source = { id: rule.page_id, space, relPath: rule.last_path, kind, absPath: path.join(root, rule.last_path) } as const;
    for (const file of await pageReferences(source, targets, true)) add(file, referrerOf(rule.page_id));
  }
  for (const [file, sets] of await trashedRefs(space)) {
    // A set is every rule the naming page was under; a reader passes all of them. The deepest one speaks for the set: a
    // page under the item's target is judged by all of the item's rules (fileOwners.ts), never by its parent's alone.
    for (const set of sets) {
      const deepest = [...set].sort((a, b) => b.relPath.split('/').length - a.relPath.split('/').length)[0];
      if (deepest) add(file, { id: deepest.pageId, trashed: true, age: Number.MAX_SAFE_INTEGER });
    }
  }

  const pages = new Set((await query<{ path: string }>('SELECT path FROM pages_index WHERE space_slug = $1', [space])).map((r) => r.path));
  const recorded = new Set((await query<{ path_key: string }>('SELECT path_key FROM page_files WHERE space_slug = $1', [space])).map((r) => r.path_key));
  const files = wanted ?? (await query<{ path: string }>('SELECT path FROM space_files WHERE space_slug = $1', [space])).map((r) => r.path);
  // Released by an administrator: never taken again. Dropped by an open page: only the rule set on a page that names it,
  // or the upgrade, takes it — until a restricted page newly names it.
  const marks = await query<{ path_key: string; kind: string }>('SELECT path_key, kind FROM page_file_marks WHERE space_slug = $1', [space]);
  const none = options.keepPublished || options.keepDropped;
  const left = new Set(marks.filter((mark) => mark.kind === 'released' || none).map((mark) => mark.path_key));
  const dropped = new Set(marks.filter((mark) => mark.kind === 'dropped').map((mark) => mark.path_key));
  const claimed = options.restricted ? await subtreeOf(space, options.restricted) : undefined;
  let due: Array<{ file: string; referrers: Referrer[] }> = [];
  for (const file of files) {
    if (pages.has(file) || recorded.has(pathKey(file)) || left.has(pathKey(file)) || shown.has(file)) continue;
    const referrers = [...(named.get(file) ?? [])];
    // The folder speaks only for a file nobody names, and by its innermost restricted page: an outer one would let in
    // readers the inner one shuts out.
    if (referrers.length === 0) {
      const inner = rules.filter((rule) => rule.indexed && rule.prefix && file.startsWith(rule.prefix)).sort((a, b) => b.prefix!.length - a.prefix!.length)[0];
      if (inner) referrers.push(referrerOf(inner.page_id));
    }
    if (referrers.length === 0) continue;
    if (claimed && dropped.has(pathKey(file)) && !referrers.some((referrer) => claimed.has(referrer.id))) continue;
    due.push({ file, referrers: referrers.sort((a, b) => Number(a.trashed) - Number(b.trashed) || a.age - b.age || a.id.localeCompare(b.id)) });
  }
  if (options.keepPublished && due.length > 0) {
    const published = await publishedOf(space, due.map((d) => d.file));
    due = due.filter((d) => !published.has(d.file));
  }

  let made = 0;
  // Several at a time: after a restriction or a deletion this runs inside a commit, for every file at once.
  const give = async ({ file, referrers }: (typeof due)[number]) => {
    const digest = await currentDigest(space, file);
    if (!digest) return;
    const [owner, ...others] = referrers;
    const [row] = await spaceQuery<{ id: string }>(
      space,
      `INSERT INTO page_files (space_slug, path, path_key, owner_page_id, origin, sha256, size, was_restricted)
       VALUES ($1, $2, $3, $4, 'adopted', $5, $6, true) ON CONFLICT (space_slug, path_key) DO NOTHING RETURNING id`,
      [space, file, pathKey(file), owner.id, digest.sha256, digest.size],
    );
    if (!row) return;
    made++;
    for (const other of others) {
      if (other.trashed || other.id === owner.id) continue;
      await spaceQuery(space, "INSERT INTO page_file_grants (file_id, page_id, source) VALUES ($1, $2, 'legacy') ON CONFLICT DO NOTHING", [row.id, other.id]);
    }
  };
  for (let i = 0; i < due.length; i += ADOPT_AT_ONCE) await Promise.all(due.slice(i, i + ADOPT_AT_ONCE).map(give));
  return made;
}

/** space -> the files a read asked about, and the pass that will look at them. */
const queued = new Map<string, { files: Set<string>; done: Promise<void> }>();

/**
 * The backstop of a read: looked at after the answer, so that no request waits for a pass over the pages. Reads that come
 * in while one pass runs share the next.
 */
export function adoptLater(space: string, relPath: string): void {
  const waiting = queued.get(space);
  if (waiting) {
    waiting.files.add(relPath);
    return;
  }
  const files = new Set([relPath]);
  const done = new Promise<void>((resolve) => setImmediate(resolve)).then(async () => {
    queued.delete(space);
    await adoptAfterChange(space, { candidates: files, keepPublished: true });
  });
  queued.set(space, { files, done });
}

/** Resolves when no read's backstop is pending (tests, shutdown). */
export async function adoptionSettled(): Promise<void> {
  while (queued.size > 0) await Promise.all([...queued.values()].map((q) => q.done));
}

/** Which of the content-relative `files` the remote already has, byte for byte. */
export async function publishedOf(space: string, files: readonly string[]): Promise<Set<string>> {
  const rootPath = storage.getRootPath(space);
  const repoPaths = new Map(files.map((file) => [rootPath ? `${rootPath}/${file}` : file, file]));
  const published = await git.publishedPaths(storage.getRepoDir(space), [...repoPaths.keys()]);
  return new Set([...published].map((p) => repoPaths.get(p)!));
}

/** After a change of rules or of the tree. Never fails the change it follows: what is missed is caught by the backstop. */
export async function adoptAfterChange(space: string, options: AdoptOptions = {}): Promise<void> {
  await adoptFiles(space, options).catch((err) => {
    // eslint-disable-next-line no-console
    console.error(`[files] could not give the files of "${space}" their owners:`, err);
  });
}

/**
 * Gives one space its owners (the upgrade, or an administrator's retry) and notes how it went. Killed half way it starts
 * again (the inserts are idempotent, the mark is written last). Until it succeeds the space answers by the older rule.
 */
export async function adoptSpace(slug: string): Promise<{ files: number; error?: string }> {
  try {
    // Held aside: nothing can be read from the tree now.
    if (await git.hasHeldFiles(storage.getRepoDir(slug))) throw new Error('restricted files are set aside by a sync');
    const files = await adoptFiles(slug);
    await spaceQuery(
      slug,
      `INSERT INTO page_files_adopted (space_slug, adopted_at) VALUES ($1, now())
       ON CONFLICT (space_slug) DO UPDATE SET adopted_at = now(), failed_at = NULL, error = NULL`,
      [slug],
    );
    return { files };
  } catch (err) {
    const error = (err instanceof Error ? err.message : String(err)).split('\n')[0];
    // eslint-disable-next-line no-console
    console.error(`[files] "${slug}" has NOT been migrated to file owners; it keeps the older rule until a retry or the next start:`, err);
    await spaceQuery(
      slug,
      `INSERT INTO page_files_adopted (space_slug, failed_at, error) VALUES ($1, now(), $2)
       ON CONFLICT (space_slug) DO UPDATE SET failed_at = now(), error = $2`,
      [slug, error],
    ).catch(() => {});
    return { files: 0, error };
  }
}

/** The spaces whose upgrade failed and has not succeeded since. */
export async function failedUpgrades(): Promise<Set<string>> {
  return new Set((await query<{ space_slug: string }>('SELECT space_slug FROM page_files_adopted WHERE adopted_at IS NULL AND failed_at IS NOT NULL')).map((r) => r.space_slug));
}

/** The upgrade: every space not yet through, whatever its size. */
export async function adoptSpaces(signal?: AbortSignal): Promise<{ spaces: number; files: number; failed: string[] }> {
  const out = { spaces: 0, files: 0, failed: [] as string[] };
  // Runs behind the service: nothing here may end the process or go unsaid.
  const pending = await query<{ slug: string }>(
    'SELECT s.slug FROM spaces s WHERE NOT EXISTS (SELECT 1 FROM page_files_adopted a WHERE a.space_slug = s.slug AND a.adopted_at IS NOT NULL) ORDER BY s.slug',
  ).catch((err) => {
    // eslint-disable-next-line no-console
    console.error('[files] the upgrade to file owners could not start; every space keeps the older rule until the next start:', err);
    return [];
  });
  for (const { slug } of pending) {
    if (signal?.aborted) break;
    const result = await adoptSpace(slug);
    if (result.error) out.failed.push(slug);
    else {
      out.spaces++;
      out.files += result.files;
    }
  }
  return out;
}

/**
 * Page `pageId` was indexed again: it named `before`, it names `after`. An open page letting go of a file marks it, so
 * that nothing gives it away on the spot; a restricted page starting to name one takes that mark off.
 */
export async function noteLinkChange(space: string, pageId: string, before: readonly string[], after: readonly string[]): Promise<void> {
  const restricted = (await query<{ id: string }>(closedPagesSql({ space: '$1' }), [space])).some((r) => r.id === pageId);
  const earlier = new Set(before);
  const later = new Set(after);
  if (restricted) {
    const added = after.filter((file) => !earlier.has(file)).map(pathKey);
    if (added.length > 0) await spaceQuery(space, "DELETE FROM page_file_marks WHERE space_slug = $1 AND kind = 'dropped' AND path_key = ANY($2::text[])", [space, added]);
  } else {
    await markDropped(space, before.filter((file) => !later.has(file)));
  }
}

/** An open page no longer shows these files (edited, or deleted). */
export async function markDropped(space: string, files: readonly string[]): Promise<void> {
  if (files.length === 0) return;
  await spaceQuery(
    space,
    "INSERT INTO page_file_marks (space_slug, path_key, kind) SELECT $1, k, 'dropped' FROM unnest($2::text[]) AS k ON CONFLICT (space_slug, path_key) DO NOTHING",
    [space, [...new Set(files.map(pathKey))]],
  );
}

/**
 * A space administrator takes an ADOPTED file back from the page that got it: the older reference rule speaks for it
 * again, and nothing adopts it any more. Uploaded and copied files stay their page's. True when there was such a file.
 */
export async function releaseAdopted(space: string, relPath: string): Promise<boolean> {
  const rows = await spaceQuery(space, "DELETE FROM page_files WHERE space_slug = $1 AND path_key = $2 AND origin = 'adopted' RETURNING id", [space, pathKey(relPath)]);
  if (rows.length === 0) return false;
  await spaceQuery(
    space,
    "INSERT INTO page_file_marks (space_slug, path_key, kind) VALUES ($1, $2, 'released') ON CONFLICT (space_slug, path_key) DO UPDATE SET kind = 'released'",
    [space, pathKey(relPath)],
  );
  return true;
}

/** Pages about to leave with a deletion: what the open ones among them show is let go of, as by an edit. */
export async function noteOpenPagesGone(space: string, pageIds: readonly string[]): Promise<void> {
  const rows = await query<{ target_path: string }>(
    `SELECT DISTINCT l.target_path FROM page_links l
      WHERE l.kind = 'asset' AND l.source_page_id = ANY($2::text[]) AND l.source_page_id NOT IN (SELECT c.id FROM (${closedPagesSql({ space: '$1' })}) c)`,
    [space, pageIds],
  );
  await markDropped(space, rows.map((r) => r.target_path));
}
