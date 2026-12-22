/**
 * Restricted pages never go to git (GHSA-f4q8 B, owner decision): a page restricted to named people lives only
 * on the Folio server (its file on disk, its rule in the database). It is never committed and never pushed, so a
 * repository, its history and every clone of it can never carry what page access hides from members.
 *
 * This module computes WHAT stays local for one space (`restrictedSetFor`), and settles the one conflict the
 * rule creates: a file arriving from the remote at the very path of a restricted page (`settleCollisions`).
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
import fs from 'node:fs/promises';
import path from 'node:path';
import { query } from './db/pool.js';
import { childPrefixSql, closedPagesSql } from './access/roleSql.js';
import { SIDECAR_DIR, sidecarRelPath } from './propsSidecar.js';
import { filesOfHiddenPagesOnly } from './fileAccess.js';
import { recordAudit } from './audit.js';
import * as storage from './storage.js';
import type { RestrictedSet } from './git.js';
import { renameRepoPath } from './cluster/lateWrite.js';

type Kind = Parameters<typeof filesOfHiddenPagesOnly>[1][number]['kind'];

function kindOfPath(p: string): Kind {
  return /\.mdx?$/i.test(p) ? 'doc' : 'board';
}

/** The space slug whose repository is `dir` (data/repos/<slug>), or null for any other directory. */
export function spaceOfRepoDir(dir: string): string | null {
  const resolved = path.resolve(dir);
  return path.dirname(resolved) === path.resolve(storage.REPOS_DIR) ? path.basename(resolved) : null;
}

/** The folder whose contents are the children of the page at `pagePath` when the index does not know it (an orphan rule). */
function orphanPrefixes(pagePath: string): string[] {
  const out: string[] = [];
  const base = path.posix.basename(pagePath);
  const dir = path.posix.dirname(pagePath);
  if (/^(index|readme)\.mdx?$/i.test(base) && dir !== '.') out.push(`${dir}/`);
  out.push(`${pagePath.replace(/\.[^./]+$/, '')}/`);
  return out;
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
  const rules = await query<{ page_id: string; path: string | null; last_path: string | null; prefix: string | null; indexed: boolean }>(
    `SELECT a.page_id, p.path, a.last_path, ${childPrefixSql('p')} AS prefix, (p.id IS NOT NULL) AS indexed
       FROM page_access a LEFT JOIN pages_index p ON p.id = a.page_id
      WHERE a.space_slug = $1`,
    [space],
  );
  if (rules.length === 0) return { set, ruledPages };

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
    const prefixes = rule.indexed ? (rule.prefix ? [rule.prefix] : []) : orphanPrefixes(pagePath);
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
  for (const file of await filesOfHiddenPagesOnly(space, hidden)) {
    // A link to another PAGE is not an attachment: that page is open (or closed by its own rule, already in the set).
    if (!pagePaths.has(file)) addFile(file);
  }
  return { set, ruledPages };
}

/** The set git.ts keeps out of commits and pushes for the repository at `dir`; null when `dir` is not a space's repository. */
export async function restrictedSetForDir(dir: string): Promise<RestrictedSet | null> {
  const space = spaceOfRepoDir(dir);
  if (!space) return null;
  return (await restrictedPlanFor(space)).set;
}

// ---------------------------------------------------------------------------
// A remote file at the path of a restricted page
// ---------------------------------------------------------------------------

async function exists(abs: string): Promise<boolean> {
  return fs.lstat(abs).then(
    () => true,
    () => false,
  );
}

async function moveIfExists(from: string, to: string): Promise<boolean> {
  if (!(await exists(from))) return false;
  await fs.mkdir(path.dirname(to), { recursive: true });
  await renameRepoPath(from, to);
  return true;
}

/**
 * The remote brought a file to a path a restricted page occupies. The incoming file takes the path (it is the
 * repository's); the restricted page is renamed to a free name, with its child folder and sidecars, the index row
 * and every row below it follow, and the rename is audited as `git.restricted_renamed`. Whatever restricted
 * file is not a page file (an attachment, a sidecar) keeps its content next to the incoming file as `<name>
 * (restricted)`. `heldRoot` is where git.ts put the local copies aside while the merge ran (`<repo>/.git/folio-held`).
 * Returns the repository paths the restricted files ended up at.
 */
export async function settleCollisions(space: string, dir: string, heldRoot: string, collisions: readonly string[]): Promise<Array<{ from: string; to: string }>> {
  if (collisions.length === 0) return [];
  const rootPath = storage.getRootPath(space);
  const contentRel = (repoRel: string): string | null => (rootPath ? (repoRel.startsWith(`${rootPath}/`) ? repoRel.slice(rootPath.length + 1) : null) : repoRel);
  const plan = await restrictedPlanFor(space);
  const byPath = new Map([...plan.ruledPages].map(([id, p]) => [p, id]));
  const moved: Array<{ from: string; to: string }> = [];

  for (const repoRel of collisions) {
    const rel = contentRel(repoRel);
    const heldFile = path.join(heldRoot, repoRel);
    if (!(await exists(heldFile))) continue;
    const pageId = rel === null ? undefined : byPath.get(rel);
    if (pageId && rel !== null) {
      const ext = path.posix.extname(rel);
      const stem = rel.slice(0, rel.length - ext.length);
      const taken = async (candidate: string): Promise<boolean> =>
        (await exists(path.join(dir, rootPath, `${candidate}${ext}`))) ||
        (await exists(path.join(dir, rootPath, candidate))) ||
        (await exists(path.join(dir, rootPath, sidecarRelPath(`${candidate}${ext}`))));
      let newStem = `${stem}-restricted`;
      for (let n = 2; await taken(newStem); n += 1) newStem = `${stem}-restricted-${n}`;
      const newRel = `${newStem}${ext}`;
      const abs = (r: string): string => path.join(dir, rootPath, r);
      await fs.mkdir(path.dirname(abs(newRel)), { recursive: true });
      await renameRepoPath(heldFile, abs(newRel));
      await moveIfExists(abs(stem), abs(newStem)); // the children
      await moveIfExists(abs(sidecarRelPath(rel)), abs(sidecarRelPath(newRel)));
      await moveIfExists(abs(`${SIDECAR_DIR}/${stem}`), abs(`${SIDECAR_DIR}/${newStem}`));
      // The index follows before the scan sees the files: a page with no id in its file would otherwise come back as a new, open page.
      await query(
        `UPDATE pages_index
            SET path = CASE WHEN id = $2 THEN $4 ELSE $5 || substr(path, length($3) + 1) END
          WHERE space_slug = $1 AND (id = $2 OR starts_with(path, $3 || '/'))`,
        [space, pageId, stem, newRel, newStem],
      );
      moved.push({ from: repoRel, to: rootPath ? `${rootPath}/${newRel}` : newRel });
      recordAudit(null, 'git.restricted_renamed', space, { pageId, from: rel, to: newRel });
    } else {
      const ext = path.posix.extname(repoRel);
      const stem = repoRel.slice(0, repoRel.length - ext.length);
      let candidate = `${stem} (restricted)${ext}`;
      for (let n = 2; await exists(path.join(dir, candidate)); n += 1) candidate = `${stem} (restricted ${n})${ext}`;
      await fs.mkdir(path.dirname(path.join(dir, candidate)), { recursive: true });
      await renameRepoPath(heldFile, path.join(dir, candidate));
      moved.push({ from: repoRel, to: candidate });
      recordAudit(null, 'git.restricted_renamed', space, { from: repoRel, to: candidate });
    }
  }
  return moved;
}
