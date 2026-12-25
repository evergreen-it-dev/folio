/**
 * The pictures a converted board may carry (docs/spec-file-owners.md §4): a board holds the bytes themselves, so whoever
 * reads the board reads them. A picture is embedded only if every reader of the board could read it anyway.
 */
import { childPrefixSql, closedPagesSql } from './access/roleSql.js';
import { findUserById } from './auth/store.js';
import * as session from './auth/session.js';
import { query } from './db/pool.js';
import { mayReadFile, sourceReferences, userMayReadFile, type MayReadFile } from './fileAccess.js';
import * as fileOwners from './fileOwners.js';
import * as pageAccess from './pageAccess.js';
import { getPublicSpace } from './publicSites.js';
import * as storage from './storage.js';
import { trashedRefs } from './trash/closedFiles.js';
import { readRepoTextFile } from './cluster/lateWrite.js';

/** Files some restricted page (live or in the trash) names: everything else is open to the space unless a record says not. */
async function namedByRestricted(space: string): Promise<Set<string>> {
  const named = new Set<string>((await trashedRefs(space)).keys());
  const closed = new Set((await query<{ id: string }>(closedPagesSql({ space: '$1' }), [space])).map((r) => r.id));
  if (closed.size === 0) return named;
  for (const entry of await storage.listEntryMetadata(space)) {
    if (!closed.has(entry.id)) continue;
    const text = await readRepoTextFile(entry.absPath).catch(() => '');
    for (const file of await sourceReferences(text, entry.relPath, space)) named.add(file);
  }
  return named;
}

/**
 * Whether every reader of a new page in `destination` (a folder of `space`) may read the file; `canvasId` is the canvas
 * being converted, whose own naming of a file opens nothing.
 */
export async function boardAudienceMayRead(space: string, destination: string, canvasId: string): Promise<MayReadFile> {
  const rules = await query<{ page_id: string; prefix: string | null }>(
    `SELECT a.page_id, ${childPrefixSql('p')} AS prefix FROM page_access a JOIN pages_index p ON p.id = a.page_id WHERE p.space_slug = $1`,
    [space],
  );
  const folder = destination ? `${destination.replace(/\/+$/, '')}/` : '';
  const above = rules.filter((rule) => rule.prefix !== null && folder.startsWith(rule.prefix)).map((rule) => rule.page_id);
  const restrictedNamed = await namedByRestricted(space);
  const published = above.length === 0 && !!(await getPublicSpace(space));

  return async (relPath) => {
    // A published space: an open board is on the public site.
    if (published && !(await mayReadFile({ kind: 'public' }, space, relPath))) return false;
    if (!restrictedNamed.has(relPath) && !(await fileOwners.recordAt(space, relPath))) return true;
    for (const userId of await pageAccess.activeMemberIds(space)) {
      const user = await findUserById(userId);
      if (!user || user.disabled) continue;
      let readsBoard = true;
      for (const id of above) {
        const entry = await storage.getEntry(id);
        if (entry) readsBoard &&= !!(await session.effectivePageRole(user, entry));
      }
      if (readsBoard && !(await userMayReadFile(user, space, canvasId)(relPath))) return false;
    }
    return true;
  };
}
