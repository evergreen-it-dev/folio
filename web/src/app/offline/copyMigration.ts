/**
 * Moves a local copy kept before copies were keyed by account (`folio-y-<pageId>`) to the owner's name
 * (`folio-y-<owner>:<pageId>`), following the ownership rules of the queue: only an entry or a local-page record that
 * ALREADY belongs to `owner` moves its copy. Owner-less leftovers stay under the old name until an editor adopts them.
 *
 * Every function here answers whether the page's copy is now where the caller will look for it. `false` means "not
 * this time": the old copy is untouched, and the caller must not open the new (empty) name as if it were the draft.
 */
import { api } from '../api';
import { dirtyOwnershipKnown, hasLegacyCopy, hasPendingLegacyOwner, markCopyMigrated, markDocDirty, type DirtyKind } from './dirtyDocs';
import { localOwnershipKnown, getLocalPage, hasUnkeyedLocalRecord, markLocalCopyKeyed } from './localPages';
import { migrateLegacyCopy, peekLegacyCopy } from './ydocPersistence';

/** Synchronous pre-check, so callers on a timing-sensitive path do not wait a tick when there is nothing to move. */
export function needsOwnedCopyMigration(pageId: string, owner: string | undefined): boolean {
  if (owner === undefined) return false;
  const local = getLocalPage(pageId);
  return (local !== undefined && local.owner === owner && !local.copyKeyed) || hasLegacyCopy(pageId, owner);
}

/** `true`: nothing was pending, or the copy is now under the owner's name and verified. `false`: try again later. */
export async function ensureOwnedCopy(pageId: string, owner: string | undefined): Promise<boolean> {
  if (owner === undefined) return true;
  const local = getLocalPage(pageId);
  const localCopy = local?.owner === owner && !local.copyKeyed;
  const queued = hasLegacyCopy(pageId, owner);
  if (!localCopy && !queued) return true;
  if (!(await migrateLegacyCopy(pageId, owner))) return false;
  if (localCopy && getLocalPage(pageId)?.owner === owner) await markLocalCopyKeyed(pageId);
  if (queued && hasLegacyCopy(pageId, owner)) markCopyMigrated(pageId);
  return true;
}

/** Pages whose old-name database was already looked at in this tab: the probe is made once per page. */
const orphanChecked = new Set<string>();

/**
 * An old-name copy with NO queue entry and NO local-page record at all (a tab closed on a dead socket, dispose never
 * ran): versions before owners picked it up the next time the page was opened, so this one does too, for an editor of
 * the page. It is merged into the owner's name (verified before the old one is deleted) and the page is listed as
 * having unsynced edits, so the merge itself cannot make a later close delete the only copy.
 * Skipped when ANY account has a claim on the old name (an owner-less entry, or an owned one whose copy has not
 * moved yet, or an unkeyed local-page record): that copy is theirs, not this account's.
 * Returns true when something was merged.
 */
export async function adoptOrphanLegacyCopy(pageId: string, owner: string | undefined, kind: DirtyKind, space: string | undefined): Promise<boolean> {
  if (owner === undefined || space === undefined || orphanChecked.has(pageId)) return false;
  const canAdopt = () => dirtyOwnershipKnown(owner) && localOwnershipKnown() &&
    !hasPendingLegacyOwner(pageId) && !hasUnkeyedLocalRecord(pageId);
  if (!canAdopt()) return false;
  orphanChecked.add(pageId);
  const state = await peekLegacyCopy(pageId);
  if (state === null) {
    orphanChecked.delete(pageId);
    return false;
  }
  const role = await api.getMyPageRole(pageId, owner).then(
    (r) => r.role,
    () => null,
  );
  if ((role !== 'editor' && role !== 'admin') || !canAdopt()) {
    orphanChecked.delete(pageId);
    return false;
  }
  if (!(await migrateLegacyCopy(pageId, owner))) {
    orphanChecked.delete(pageId);
    return false;
  }
  if (!dirtyOwnershipKnown(owner)) return false;
  markDocDirty(pageId, kind, space);
  return true;
}

/** Tests only. */
export function resetCopyMigrationForTests(): void {
  orphanChecked.clear();
}
