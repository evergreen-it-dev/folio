/**
 * A link to a page or file its reader may not open looks like a link to nothing. The page index resolves links for the
 * whole space, so every answer that carries their targets (link lists, graph, bases, exports) asks here first.
 *
 * The reads go by lists of ids, one table at a time: joined in one statement, a table that was just filled (an import)
 * and that the planner takes for empty is compared row by row with the others.
 */
import type { LinkSyntax } from '../shared/contracts.js';
import { restrictedPlacesSql } from './access/roleSql.js';
import { visiblePagesSql, type PageViewer } from './accessSql.js';
import { isAgentPath } from './agentPath.js';
import { findUserById } from './auth/store.js';
import { query } from './db/pool.js';
import { mayReadFile, unownedClosedTo, userMayReadFile, type MayReadFile } from './fileAccess.js';
import { pathKey } from './fileOwners.js';
import { WRITTEN_BY_GUEST } from './guestLinks.js';
import { classifyLinkTarget, fileLinkCandidates, NO_FILES, NO_PAGES } from './indexV2/resolve.js';
import { instanceHost } from './publicUrl.js';
import { referencingSources } from './spaceFiles.js';
import { isUnderTemplates } from './storage.js';

/** Files asked about at the same time. */
const ASK_AT_ONCE = 8;

/** The folders in space `$1` that a restricted page closes though it is out of the index. */
const LOST_FOLDERS = `SELECT lower(u.prefix) AS prefix FROM (${restrictedPlacesSql()}) u WHERE NOT u.indexed AND u.space_slug = $1 AND u.prefix IS NOT NULL`;

/** The rule of `/files` for a viewer of the SQL reads. */
async function mayReadAs(viewer: PageViewer, space: string): Promise<MayReadFile> {
  if (viewer.kind === 'public') return (relPath) => mayReadFile({ kind: 'public' }, space, relPath);
  const user = await findUserById(viewer.userId);
  return user ? userMayReadFile(user, space) : async () => false;
}

interface PagePlace {
  id: string;
  space: string;
  path: string;
  open: boolean;
}

/** The pages with these ids: where they are, and whether `viewer` may open them. */
async function pagesFor(viewer: PageViewer | null, ids: Iterable<string>): Promise<Map<string, PagePlace>> {
  const wanted = [...new Set(ids)];
  if (!viewer || wanted.length === 0) return new Map();
  const params: unknown[] = [wanted];
  const rows = await query<PagePlace>(
    `SELECT p.id, p.space_slug AS space, p.path, coalesce(${visiblePagesSql('p', viewer, params)}, false) AS open FROM pages_index p WHERE p.id = ANY($1::text[])`,
    params,
  );
  return new Map(rows.map((row) => [row.id, row]));
}

/**
 * Which of the files `paths`, each linked to by a page the reader opens unless it is in `ask`, are refused by the rule of `/files` (`mayRead`;
 * by default that of `viewer`). Such a page opens most files, so only those are asked for that something else may close:
 * an owner record, a restricted page out of the index, or that nothing the index knows shows it (`ask`). With
 * `viewer`, two answers are plain without it: the owner page is open to them, or it is restricted and the file was
 * granted to no page. A grant is never plain: it ends when the bytes change outside Folio.
 */
export async function closedFiles(space: string, paths: Iterable<string>, viewer: PageViewer | null, options: { ask?: Iterable<string>; mayRead?: MayReadFile } = {}): Promise<Set<string>> {
  const closed = new Set<string>();
  const wanted = [...new Set(paths)];
  if (wanted.length === 0) return closed;
  const suspects = new Set(options.ask ?? []);

  const records = await query<{ path_key: string; owner_page_id: string | null; owner_trash_id: string | null; granted: boolean }>(
    `SELECT r.path_key, r.owner_page_id, r.owner_trash_id, EXISTS (SELECT 1 FROM page_file_grants g WHERE g.file_id = r.id) AS granted
       FROM page_files r WHERE r.space_slug = $1 AND r.path_key = ANY($2::text[])`,
    [space, wanted.map(pathKey)],
  );
  const recordOf = new Map(records.map((record) => [record.path_key, record]));
  const owners = await pagesFor(viewer, records.flatMap((record) => record.owner_page_id ?? []));
  for (const path of wanted) {
    const record = recordOf.get(pathKey(path));
    if (!record) continue;
    const owner = record.owner_trash_id === null && record.owner_page_id !== null ? owners.get(record.owner_page_id) : undefined;
    if (owner?.space !== space) suspects.add(path);
    else if (owner.open) continue;
    // Such a page is closed for another reason than a restriction, and the file may be open all the same.
    else if (record.granted || isAgentPath(owner.path) || isUnderTemplates(owner.path)) suspects.add(path);
    else closed.add(path);
  }
  const lost = await query<{ prefix: string }>(LOST_FOLDERS, [space]);
  const inLost = (path: string) => lost.some(({ prefix }) => path.toLowerCase().startsWith(prefix));
  for (const path of wanted) if (inLost(path)) suspects.add(path);

  let queue = [...suspects].filter((path) => !closed.has(path));
  if (viewer?.kind === 'user' && !options.mayRead) {
    // Only the pages that show it decide on a file without a record, and they are read once for all of them.
    const unowned = new Set(queue.filter((path) => !recordOf.has(pathKey(path)) && !inLost(path)));
    const user = unowned.size > 0 ? await findUserById(viewer.userId) : undefined;
    for (const path of user ? await unownedClosedTo(user, space, unowned) : unowned) closed.add(path);
    queue = queue.filter((path) => !unowned.has(path));
  }
  if (queue.length === 0) return closed;
  const mayRead = options.mayRead ?? (viewer ? await mayReadAs(viewer, space) : async () => false);
  const ask = async (path: string) => {
    if (!(await mayRead(path))) closed.add(path);
  };
  for (let i = 0; i < queue.length; i += ASK_AT_ONCE) await Promise.all(queue.slice(i, i + ASK_AT_ONCE).map(ask));
  return closed;
}

/** Which of `dirs` hold no page `viewer` may open and no file they may have. */
async function closedFolders(space: string, dirs: string[], viewer: PageViewer): Promise<Set<string>> {
  if (dirs.length === 0) return new Set();
  const candidates = [...new Set(dirs.flatMap(fileLinkCandidates))];
  const params: unknown[] = [space, candidates];
  const below = (alias: string) => `${alias}.space_slug = $1 AND ${alias}.path COLLATE "C" >= d.dir || '/' AND ${alias}.path COLLATE "C" < d.dir || '0'`;
  const record = 'EXISTS (SELECT 1 FROM page_files r WHERE r.space_slug = $1 AND r.path_key = lower(normalize(f.path, NFC)))';
  const isOpen = 's.id IN (SELECT id FROM open)';
  // For a file without a record the rule of listSpaceFiles, with the pages worked out once.
  const rows = await query<{ dir: string }>(
    `WITH open AS MATERIALIZED (SELECT p.id FROM pages_index p WHERE p.space_slug = $1 AND ${visiblePagesSql('p', viewer, params)}),
          lost AS MATERIALIZED (${LOST_FOLDERS})
     SELECT d.dir FROM unnest($2::text[]) AS d(dir)
      WHERE EXISTS (SELECT 1 FROM pages_index s WHERE ${below('s')} AND ${isOpen})
         OR EXISTS (SELECT 1 FROM space_files f WHERE ${below('f')} AND NOT ${record}
                     AND NOT EXISTS (SELECT 1 FROM lost WHERE starts_with(lower(f.path), lost.prefix))
                     AND (NOT EXISTS (${referencingSources(null)}) OR EXISTS (${referencingSources(isOpen)})))`,
    params,
  );
  const open = new Set(rows.map((row) => row.dir));
  const recorded = await query<{ dir: string; path: string }>(
    `SELECT d.dir, f.path FROM unnest($2::text[]) AS d(dir) JOIN space_files f ON ${below('f')} WHERE ${record}`,
    [space, candidates.filter((dir) => !open.has(dir))],
  );
  const refused = await closedFiles(space, recorded.map((row) => row.path), viewer);
  for (const row of recorded) if (!refused.has(row.path)) open.add(row.dir);
  return new Set(dirs.filter((dir) => !fileLinkCandidates(dir).some((candidate) => open.has(candidate))));
}

export interface ClosedLink {
  sourceId: string;
  /** What the index records for a link written like this one when nothing is there. */
  targetPath: string;
}

/**
 * The links (page_links id) to a page or file `viewer` may not open, from the pages `sourceIds` of `space`, or from all
 * those `viewer` may open. `viewer` null: a share guest, for whom every page is closed; the caller asks for the files.
 */
export async function closedLinks(space: string, viewer: PageViewer | null, sourceIds?: readonly string[]): Promise<Map<string, ClosedLink>> {
  const params: unknown[] = [space];
  let from = 'false';
  if (sourceIds) from = `s.id = ANY($${params.push(sourceIds)}::text[])`;
  else if (viewer) from = visiblePagesSql('s', viewer, params, { excludeTemplates: true });
  const sources = new Map((await query<{ id: string; path: string }>(`SELECT s.id, s.path FROM pages_index s WHERE s.space_slug = $1 AND ${from}`, params)).map((row) => [row.id, row.path]));
  const links = await query<{ id: string; kind: string; syntax: LinkSyntax; link_path: string; target_path: string; target_page_id: string | null; source_page_id: string; by_guest: boolean }>(
    `SELECT l.id, l.kind, l.syntax, l.link_path, l.target_path, l.target_page_id, l.source_page_id, ${WRITTEN_BY_GUEST} AS by_guest
       FROM page_links l WHERE l.source_page_id = ANY($1::text[]) AND l.kind = ANY($2::text[])`,
    [[...sources.keys()], viewer ? ['page', 'asset'] : ['page']],
  );

  const pages = await pagesFor(viewer, links.flatMap((link) => (link.kind === 'page' && link.target_page_id) || []));
  const assets = links.filter((link) => link.kind === 'asset');
  let closed = new Set<string>();
  if (viewer && assets.length > 0) {
    const files = new Set((await query<{ path: string }>('SELECT path FROM space_files WHERE space_slug = $1 AND path = ANY($2::text[])', [space, assets.map((link) => link.target_path)])).map((row) => row.path));
    const named = assets.filter((link) => files.has(link.target_path));
    closed = new Set([
      ...(await closedFiles(space, named.map((link) => link.target_path), viewer, { ask: named.filter((link) => link.by_guest).map((link) => link.target_path) })),
      ...(await closedFolders(space, assets.filter((link) => !files.has(link.target_path)).map((link) => link.target_path), viewer)),
    ]);
  }

  const nothing = { ...NO_PAGES, files: NO_FILES, space, appHost: instanceHost() };
  const out = new Map<string, ClosedLink>();
  for (const link of links) {
    if (link.kind === 'asset' ? !closed.has(link.target_path) : link.target_page_id !== null && pages.get(link.target_page_id)?.open) continue;
    const source = sources.get(link.source_page_id)!;
    const dir = source.includes('/') ? source.slice(0, source.lastIndexOf('/')) : '';
    out.set(link.id, { sourceId: link.source_page_id, targetPath: classifyLinkTarget(link.syntax, link.link_path, dir, nothing).targetPath });
  }
  return out;
}
