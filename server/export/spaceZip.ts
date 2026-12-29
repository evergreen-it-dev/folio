import path from 'node:path';
import JSZip from 'jszip';
import * as spaceFs from '../cluster/spaceFs.js';
import { readRepoBytes } from '../cluster/spaceFs.js';
import * as collab from '../collab.js';
import type { User } from '../../shared/contracts.js';
import { filesLeftBehind, unindexedRestrictedIds, requireUnindexedFileAccess } from '../fileAccess.js';
import { HttpError } from '../errors.js';
import * as pageAccess from '../pageAccess.js';
import { SIDECAR_DIR, sidecarRelPath } from '../propsSidecar.js';
import * as storage from '../storage.js';
import { assertInsideOwnRepo } from '../repoBoundary.js';

export interface SpaceZip {
  archive: Buffer;
  /** Files written into the archive. */
  files: number;
  /** Pages (including everything below a restricted page) left out because `viewer` cannot open them. */
  omittedPages: number;
}

/**
 * Builds a portable snapshot of one space's content root for `viewer` (a space
 * administrator: the route checks). Git internals are deliberately excluded;
 * markdown, boards, tables, templates and assets are preserved with their
 * relative paths. What page access hides from `viewer` is left out, by the
 * same rule as a subtree copy (copyScope.ts / storage.copyFilter): a hidden
 * page's file, its folder (children, sidecars, files stored inside it), and
 * the attachments only hidden pages reference. `.agent/**` stays: an admin
 * reads it.
 */
export async function buildSpaceZip(space: string, viewer: User): Promise<SpaceZip> {
  const entries = await storage.listEntryMetadata(space);
  const hidden = await pageAccess.hiddenPages(viewer.id, space, true);
  const hiddenIds = new Set(hidden.map((page) => page.id));
  const left = new Set<string>(await filesLeftBehind(viewer, space, hidden));
  for (const entry of entries) {
    if (!hiddenIds.has(entry.id)) continue;
    left.add(entry.relPath);
    // Its property sidecar (boards, PDFs, Office pages) lives apart, under `.folio/`: it carries the page's properties.
    left.add(sidecarRelPath(entry.relPath));
    if (entry.isIndex) {
      // A directory-index page IS its folder (and so is the matching folder of sidecars).
      if (entry.dirPath !== '') {
        left.add(entry.dirPath);
        left.add(`${SIDECAR_DIR}/${entry.dirPath}`);
      }
    } else {
      const stem = storage.relPathStem(entry.relPath, entry.kind);
      const folder = entry.dirPath ? `${entry.dirPath}/${stem}` : stem;
      left.add(folder);
      left.add(`${SIDECAR_DIR}/${folder}`);
    }
  }
  await Promise.all(entries.filter((entry) => !hiddenIds.has(entry.id)).map((entry) => collab.flushDoc(entry.id)));
  let files = 0;
  let omittedUnindexed = 0;
  const indexedPaths = new Set(entries.map((entry) => entry.relPath));

  const root = storage.getSpaceDir(space);
  await assertInsideOwnRepo(root);
  const zip = new JSZip();

  async function addDirectory(absDir: string, relDir: string): Promise<void> {
    const names = (await spaceFs.readdir(absDir)).sort((a, b) => a.localeCompare(b));
    for (const name of names) {
      if (name === '.git') continue;
      const abs = path.join(absDir, name);
      const rel = relDir ? `${relDir}/${name}` : name;
      if (left.has(rel)) continue;
      const stat = await spaceFs.lstat(abs);
      if (stat.isSymbolicLink()) continue;
      if (stat.isDirectory()) await addDirectory(abs, rel);
      else if (stat.isFile()) {
        // A page file out of the index (scan-ignored, or taken away by a sync) keeps its restriction by id (migration 076):
        // only those the rule lets in get it, as with /files.
        if (!indexedPaths.has(rel) && (await unindexedRestrictedIds(space, rel))) {
          try {
            await requireUnindexedFileAccess(viewer, space, rel);
          } catch (err) {
            if (err instanceof HttpError && err.status === 404) {
              omittedUnindexed += 1;
              continue;
            }
            throw err;
          }
        }
        zip.file(rel, await readRepoBytes(abs), { date: stat.mtime });
        files += 1;
      }
    }
  }

  await addDirectory(root, '');
  const archive = await zip.generateAsync({ type: 'nodebuffer', compression: 'DEFLATE', compressionOptions: { level: 6 } });
  return { archive, files, omittedPages: hiddenIds.size + omittedUnindexed };
}
