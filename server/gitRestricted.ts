/**
 * Restricted pages never go to git (GHSA-f4q8 B, owner decision): a page restricted to named people lives only
 * on the Folio server (its file on disk, its rule in the database). It is never committed and never pushed, so a
 * repository, its history and every clone of it can never carry what page access hides from members.
 *
 * This module computes WHAT stays local for one space (`restrictedSetFor`), and settles the one conflict the
 * rule creates: a file arriving from the remote at the very path of a restricted file (`settleCollisions`).
 * server/git.ts applies the set at every commit and every push; see its `prepareStage` / `guardedPush`.
 *
 * What counts as restricted, all of it by PATH so that a move, a rename or a sync keeps being followed:
 *  - the page of every `page_access` rule and everything below it (children inherit by path, childPrefixSql);
 *    a rule whose page is out of the index (scan-ignored, taken away by a sync) is followed by `last_path`
 *    (migration 077) - its file is still on disk and `git add -A` would pick it up;
 *  - the property sidecars of those pages (`.folio/<path>.props.yaml`, `.folio/<child folder>/`);
 *  - the attachments referenced ONLY by restricted pages (an attachment an open page also shows stays in git).
 * A space with no rule costs one indexed query.
 */
import path from 'node:path';
import * as spaceFs from './cluster/spaceFs.js';
import { rethrowRefusal, unlessRefused } from './cluster/spaceContext.js';
import { renameRepoPath } from './cluster/spaceFs.js';
import { query } from './db/pool.js';
import { childPrefixSql, closedPagesSql, rulePrefixSql } from './access/roleSql.js';
import { SIDECAR_DIR, sidecarRelPath } from './propsSidecar.js';
import { adoptAfterChange } from './fileAdoption.js';
import { filesOfHiddenPagesOnly, isPageFile } from './fileAccess.js';
import * as fileOwners from './fileOwners.js';
import { gitSpaceLockBusy, withGitSpaceLock } from './db/redis.js';
import { recordAudit } from './audit.js';
import { trashedRefs } from './trash/closedFiles.js';
import * as storage from './storage.js';
import * as git from './git.js';
import { isRestrictedPath, type RestrictedSet } from './git.js';

type Kind = Parameters<typeof filesOfHiddenPagesOnly>[1][number]['kind'];

function kindOfPath(p: string): Kind {
  return /\.mdx?$/i.test(p) ? 'doc' : 'board';
}

/** The space slug whose repository is `dir` (data/repos/<slug>), or null for any other directory. */
export function spaceOfRepoDir(dir: string): string | null {
  const resolved = path.resolve(dir);
  return path.dirname(resolved) === path.resolve(storage.REPOS_DIR) ? path.basename(resolved) : null;
}

/** `restrictedSetFor`'s result is in REPOSITORY paths (rootPath prepended); this keeps the content-relative twin for callers that need it. */
export interface RestrictedPlan {
  set: RestrictedSet;
  /** Pages (indexed or not) with a rule of their own: id -> content-relative file path. */
  ruledPages: Map<string, string>;
}

export async function restrictedPlanFor(space: string): Promise<RestrictedPlan> {
  const set: RestrictedSet = { files: new Set(), prefixes: [] };
  const ruledPages = new Map<string, string>();
  const rules = await query<{ page_id: string; path: string | null; last_path: string | null; prefix: string | null; indexed: boolean; page_only: boolean }>(
    `SELECT a.page_id, p.path, a.last_path, a.page_only, ${rulePrefixSql('a', childPrefixSql('p'))} AS prefix, (p.id IS NOT NULL) AS indexed
       FROM page_access a LEFT JOIN pages_index p ON p.id = a.page_id
      WHERE a.space_slug = $1`,
    [space],
  );
  // Restricted pages in the trash keep their files out of git too: their rules are not in page_access any more. So do
  // the files of purged restricted pages, whose rules are gone altogether (fileOwners.ts).
  if (rules.length === 0 && (await trashedRefs(space)).size === 0 && !(await fileOwners.hasClosedRecords(space))) return { set, ruledPages };

  const rootPath = storage.getRootPath(space);
  const repoPath = (rel: string): string => (rootPath ? `${rootPath}/${rel}` : rel);
  const addFile = (rel: string): void => void set.files.add(repoPath(rel));
  const addPrefix = (rel: string): void => void set.prefixes.push(repoPath(rel.endsWith('/') ? rel : `${rel}/`));
  const hidden: Array<{ id: string; path: string; kind: Kind }> = [];

  for (const rule of rules) {
    const pagePath = rule.path ?? rule.last_path;
    if (!pagePath) continue; // no path was ever known: nothing on disk to point at
    ruledPages.set(rule.page_id, pagePath);
    addFile(pagePath);
    addFile(sidecarRelPath(pagePath));
    addPrefix(pagePath); // an artifact bundle is a folder
    addPrefix(`${SIDECAR_DIR}/${pagePath}`);
    const prefixes = rule.indexed ? (rule.prefix ? [rule.prefix] : []) : rule.page_only ? [] : storage.orphanPrefixes(pagePath);
    for (const prefix of prefixes) {
      addPrefix(prefix);
      addPrefix(`${SIDECAR_DIR}/${prefix}`);
    }
    if (!rule.indexed) hidden.push({ id: rule.page_id, path: pagePath, kind: kindOfPath(pagePath) });
  }

  // Pages closed by a rule (the page and everything below it), and the attachments only they reference.
  const closed = await query<{ id: string; path: string; kind: Kind }>(
    `WITH closed AS (${closedPagesSql({ space: '$1' })}) SELECT p.id, p.path, p.kind FROM pages_index p WHERE p.space_slug = $1 AND p.id IN (SELECT id FROM closed)`,
    [space],
  );
  hidden.push(...closed);
  set.pages = new Set(hidden.map((page) => page.id)).size;
  const pagePaths = new Set((await query<{ path: string }>('SELECT path FROM pages_index WHERE space_slug = $1', [space])).map((r) => r.path));
  for (const page of hidden) addFile(sidecarRelPath(page.path));
  // What only restricted pages show is theirs from now on (what arrived with git since the last time): the reference rule
  // has just named those files, so this looks at nothing else.
  const shownByHidden = await filesOfHiddenPagesOnly(space, hidden);
  // Almost always every one of them has its record already, and then there is nothing to adopt: one query says so.
  const unrecorded = await fileOwners.unrecordedOf(space, shownByHidden);
  if (unrecorded.length > 0) await adoptAfterChange(space, { candidates: unrecorded, keepPublished: true });
  // An owned file follows its record; the reference rule speaks for the others.
  const owned = await fileOwners.filesForGit(space);
  for (const file of shownByHidden) {
    // A link to another PAGE is not an attachment: that page is open (or closed by its own rule, already in the set).
    if (!pagePaths.has(file) && !owned.release.has(file)) addFile(file);
  }
  for (const file of owned.hold) addFile(file);
  return { set, ruledPages };
}

/** The set git.ts keeps out of commits and pushes for the repository at `dir`; null when `dir` is not a space's repository. */
export async function restrictedSetForDir(dir: string): Promise<RestrictedSet | null> {
  const space = spaceOfRepoDir(dir);
  if (!space) return null;
  return (await restrictedPlanFor(space)).set;
}

// ---------------------------------------------------------------------------
// A remote file at the path of a restricted file
// ---------------------------------------------------------------------------

async function exists(abs: string): Promise<boolean> {
  return spaceFs.lstat(abs).then(
    () => true,
    unlessRefused(false),
  );
}

/** Errors of putting a file back that no retry will get past: the file goes to quarantine instead. */
export const STUCK_CODES: ReadonlySet<string> = new Set(['ENOTDIR', 'EISDIR', 'EEXIST', 'ENOTEMPTY', 'ENAMETOOLONG', 'EACCES', 'EPERM']);

/**
 * The remote brought a file to a path where a restricted file was (git.ts set the local one aside under `heldRoot`,
 * `<repo>/.git/folio-held`, while the merge ran). The restricted file keeps its path, because no other name is certain
 * to be closed by the same rules: the local file goes back over the incoming one, which stays in git history and leaves
 * the remote with the next push. Audited as `git.restricted_kept` with the pushed blob, commit and author.
 *
 * A file that cannot go back (a directory or a symlink is in the way, the name folds into a tracked one) or that no
 * rule covers any more goes to `.git/folio-quarantine` (git.quarantineFile) and never into the tree.
 *
 * Whatever fails or is killed half way, a file not yet settled is still under `.git`, where `settleLeftovers` finds it.
 * Returns the repository paths where the local file is back.
 */
export async function settleCollisions(space: string, dir: string, heldRoot: string, collisions: readonly string[]): Promise<Set<string>> {
  const kept = new Set<string>();
  if (collisions.length === 0) return kept;
  const rootPath = storage.getRootPath(space);
  const isPage = (repoRel: string): boolean => isPageFile(rootPath && repoRel.startsWith(`${rootPath}/`) ? repoRel.slice(rootPath.length + 1) : repoRel);
  let failure: unknown;

  // Page files first: which attachments are still covered is read from the pages, so they have to be back.
  for (const group of [collisions.filter(isPage), collisions.filter((p) => !isPage(p))]) {
    if (group.length === 0) continue;
    const { set } = await restrictedPlanFor(space);
    for (const repoRel of group) {
      const heldFile = path.join(heldRoot, repoRel);
      if (!(await exists(heldFile))) continue;
      const pushed = await git.pushedAt(dir, repoRel);
      try {
        if (!isRestrictedPath(set, repoRel) || !(await git.canPutBack(dir, repoRel))) {
          await git.quarantineFile(dir, heldFile, repoRel, pushed);
          continue;
        }
        await git.keepUnknownFile(dir, repoRel);
        await spaceFs.mkdir(path.dirname(path.join(dir, repoRel)), { recursive: true });
        await renameRepoPath(heldFile, path.join(dir, repoRel));
        kept.add(repoRel);
        recordAudit(null, 'git.restricted_kept', space, { path: repoRel, ...pushed });
      } catch (err) {
        if (STUCK_CODES.has((err as NodeJS.ErrnoException).code ?? '')) await git.quarantineFile(dir, heldFile, repoRel, pushed);
        else failure ??= err; // may pass: the file stays set aside and the next settle tries again
      }
    }
  }
  if (failure) throw failure;
  return kept;
}

/**
 * Settles what a killed or failed sync left set aside, before anything else commits or scans: files git does not
 * track at their path go back, tracked ones are settled as collisions. The caller holds the space's git lock.
 */
export async function settleLeftovers(space: string, dir: string): Promise<void> {
  const { untracked, tracked } = await git.pendingHeld(dir);
  if (untracked.length > 0) await git.restoreHeld(dir, untracked);
  if (tracked.length > 0) await settleCollisions(space, dir, await git.heldRootFor(dir), tracked);
}

/**
 * Before a reset to the remote: nothing may stay set aside, or the reset refuses, and what a restricted page alone shows
 * is known only with its file in place. A copy whose path holds bytes git has never seen (git.pendingHeld) goes back over
 * the beginning of the remote's file, which a cut-off merge left there; anything else at its path is a newer version, and
 * the older copy goes to `.git/folio-quarantine`. The caller holds the space's git lock.
 */
export async function settleLeftoversForReset(space: string, dir: string, branch: string): Promise<void> {
  await settleLeftovers(space, dir);
  const heldRoot = await git.heldRootFor(dir);
  for (const rel of await git.listHeld(dir)) {
    if (await git.beginsLike(dir, `refs/remotes/origin/${branch}`, rel)) await git.restoreHeld(dir, [rel]);
    else await git.quarantineFile(dir, path.join(heldRoot, rel), rel);
  }
}

/**
 * Asked by every space scan. A file still set aside means the tree shows something else in a restricted file's place
 * (or nothing): an index built from that would drop the page's row and with it what closes its attachments. So the scan
 * settles first (when no git operation of this space is running) and, if files remain, leaves the index as it is. The
 * same goes for a merge that was cut short (gitLocks.recoverInterruptedMerge).
 * A scan of named paths only goes ahead when it touches none of them. In a space whose merge cannot be undone (`left`) it
 * does as well: such a scan is asked for files Folio itself has just written, which are no leftovers of a merge.
 */
export async function readyToScan(space: string, scope?: { dirs?: readonly string[]; files?: readonly string[] }): Promise<boolean> {
  const dir = storage.getRepoDir(space);
  const merge = await settleBeforeWork(space);
  if (merge === 'none') return true;
  // Half of a merge is on disk: its files would be taken for new pages and get ids.
  if (merge === 'running' || (merge === 'left' && !scope)) {
    // eslint-disable-next-line no-console
    console.warn(`[scan] ${space}: skipped, the index stays as it was: an interrupted merge is not settled yet`);
    return false;
  }
  const { untracked, tracked } = await git.pendingHeld(dir);
  const rootPath = storage.getRootPath(space);
  let pending = [...untracked, ...tracked].map((p) => (rootPath && p.startsWith(`${rootPath}/`) ? p.slice(rootPath.length + 1) : p));
  if (scope) pending = pending.filter((p) => scope.files?.includes(p) || scope.dirs?.some((d) => p.startsWith(`${d}/`)));
  if (pending.length === 0) return true;
  // eslint-disable-next-line no-console
  console.warn(`[scan] ${space}: skipped, the index stays as it was: ${pending.length} restricted file(s) are still set aside in .git/folio-held`);
  return false;
}

/**
 * Settles what a sync left behind, when no git operation of the space is running. `none`: nothing of the kind is there.
 * `held`: there was, or there still are files set aside. `left`: an interrupted merge that cannot be undone, for which
 * somebody has to take the version from Git. `running`: one that may still be at work, or was not looked at.
 */
export async function settleBeforeWork(space: string): Promise<'none' | 'held' | 'left' | 'running'> {
  const dir = storage.getRepoDir(space);
  if (!(await git.mergeMarker(dir))) {
    if (!(await git.hasHeldFiles(dir))) return 'none';
    // Only copies whose place has a newer version: nothing to settle, so nobody waits for the lock.
    const { untracked, tracked } = await git.pendingHeld(dir);
    if (untracked.length + tracked.length === 0) return 'held';
  }
  const { recoverInterruptedMerge, recoveryLimit } = await import('./gitLocks.js');
  let left = false;
  if (!gitSpaceLockBusy(space)) {
    await withGitSpaceLock(space, async () => {
      left = (await recoverInterruptedMerge(space, dir, { signal: recoveryLimit() })) === 'left';
      if (!left) await settleLeftovers(space, dir);
    }).catch((err) => {
      rethrowRefusal(err);
      // eslint-disable-next-line no-console
      console.error(`[scan] ${space}: could not settle what a sync left behind:`, err);
    });
  }
  return left ? 'left' : (await git.mergeMarker(dir)) ? 'running' : 'held';
}
