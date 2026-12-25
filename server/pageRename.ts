/**
 * Shared per-kind page title mutation, used by POST /api/pages/:id/rename,
 * pageChanges undo, and MCP rename_page so the three paths never diverge.
 */
import type { PageMeta, User } from '../shared/contracts.js';
import type { PageIndexEntry } from './storage.js';
import * as storage from './storage.js';
import * as collab from './collab.js';
import * as forms from './forms/service.js';
import { setArtifactTitleIcon } from './artifact/service.js';
import { badRequest } from './errors.js';

export interface RenamePageTitleOptions {
  /** Refuses renaming the space root (checked on the re-read entry too); set by MCP only. */
  refuseSpaceRoot?: boolean;
  /** Also auto-rename a doc's auto-derived slug (`maybeAutoRenameSlug`). False on undo; free-name kinds always rename by file (`page.slug`). */
  followFileName?: boolean;
}

export async function renamePageTitle(
  entry: PageIndexEntry,
  title: string,
  actor: User,
  opts: RenamePageTitleOptions = {},
): Promise<PageMeta> {
  storage.requireStorableText(title, 'title');
  const { id } = entry;
  const author = { name: actor.name, email: actor.email };
  if (opts.refuseSpaceRoot && entry.isIndex && entry.dirPath === '') {
    throw badRequest('cannot rename the space root');
  }
  const renameOpts = opts.refuseSpaceRoot ? { refuseSpaceRoot: true } : undefined;

  if (entry.kind === 'doc') {
    const result = (await collab.applyH1Rename(id, title, renameOpts))
      ? storage.toPageMeta(await storage.requireEntry(id))
      : await storage.renameDocDirect(id, title, renameOpts);
    if (opts.followFileName) {
      await collab.maybeAutoRenameSlug(id, entry.title ?? null, title, author);
      return storage.toPageMeta(await storage.requireEntry(id));
    }
    return result;
  }
  if (entry.kind === 'table') {
    return (await collab.applyH1Rename(id, title, renameOpts))
      ? storage.toPageMeta(await storage.requireEntry(id))
      : await storage.renameTableFile(id, title);
  }
  if (entry.kind === 'pdf' || entry.kind === 'office') {
    throw badRequest('a pdf/office page has no separate title — use the slug rename to change its filename');
  }
  if (entry.kind === 'artifact') {
    return setArtifactTitleIcon(id, { title }, actor);
  }
  if (storage.isFreeNameKind(entry.kind)) {
    return collab.renamePageSlug(id, title, author, actor);
  }
  if (entry.kind === 'form') {
    const result = await storage.renameFormDirect(id, title);
    const formDoc = await storage.readFreshFormDoc(id);
    await forms.renamePairedTableBestEffort(entry, formDoc.table, title.trim(), actor);
    return result;
  }
  return storage.setBoardTitle(id, title);
}
