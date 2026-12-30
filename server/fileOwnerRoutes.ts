/**
 * Grants of owned files (docs/spec-file-owners.md §4): "this page may show that file".
 *
 *   POST   /api/pages/:id/files  { href, confirmWiden? }  -> { granted } | 409 { code: 'widens', audience, git }
 *   DELETE /api/pages/:id/files  { href, pageId? }        -> { revoked }
 *
 * A signed-in person only: never a token, a share link or anything that merely writes text into a page.
 */
import type { FastifyInstance } from 'fastify';
import { z } from 'zod';
import { readRepoTextFile } from './cluster/spaceFs.js';
import { unlessRefused } from './cluster/spaceContext.js';
import { recordAudit } from './audit.js';
import * as session from './auth/session.js';
import { queryOne } from './db/pool.js';
import { badRequest, forbidden, notFound } from './errors.js';
import * as collab from './collab.js';
import { referencedFiles, requireSessionFileAccess, sourceReferences } from './fileAccess.js';
import { releaseAdopted } from './fileAdoption.js';
import * as fileOwners from './fileOwners.js';
import * as git from './git.js';
import * as gitSync from './gitSync.js';
import * as storage from './storage.js';
import { parseBody } from './validate.js';

const grantBody = z.object({ href: z.string().min(1).max(4096), confirmWiden: z.boolean().optional() });
const releaseBody = z.object({ path: z.string().min(1).max(4096) });
const revokeBody = z.object({ href: z.string().min(1).max(4096), pageId: z.string().optional() });

/** The file `href` of the page at `pagePath` means, written as the page would write it (relative, or `/files/...`). */
async function fileOf(href: string, pagePath: string, space: string): Promise<string> {
  // `[[name]]` and `![[name]]` resolve the way the page index resolves them.
  const wiki = /^!?\[\[[^\]\n]+\]\]$/.test(href);
  const [relPath] = wiki
    ? await sourceReferences(`!${href.replace(/^!/, '')}`, pagePath, space)
    : referencedFiles(`<img src="${href.replace(/"/g, '%22')}">`, pagePath, space);
  // A name that finds nothing is answered like the name of a file the caller may not see.
  if (!relPath) throw wiki ? notFound('file') : badRequest('not a file of this space');
  return relPath;
}

export function registerFileOwnerRoutes(app: FastifyInstance): void {
  /** A space administrator takes back a file a page only adopted (never one that was uploaded to it). */
  app.post('/api/spaces/:space/files/release', async (request) => {
    const { space } = request.params as { space: string };
    session.requireCookieAuth(request);
    session.requireWriteScope(request);
    await session.requireSpaceRole(request, space, 'admin');
    const { path: relPath } = parseBody(releaseBody, request.body);
    if (!(await releaseAdopted(space, relPath))) throw notFound('adopted file');
    gitSync.noteActivity(space);
    recordAudit(request.authUser!.id, 'file.release', space, { path: relPath });
    return { released: true };
  });

  /** The files this page shows that some of its readers cannot see, for a person who may show them. */
  app.get('/api/pages/:id/files', async (request) => {
    const { id } = request.params as { id: string };
    const entry = await session.requirePageRole(request, id, 'editor');
    session.requireCookieAuth(request);
    const text = (entry.kind === 'doc' ? collab.getLiveText(id) : undefined) ?? (await readRepoTextFile(entry.absPath).catch(unlessRefused('')));
    const offered = await fileOwners.offers(request.authUser!, entry.space, id, await sourceReferences(text, entry.relPath, entry.space));
    return { files: offered, git: offered.length > 0 && (await git.hasRemote(storage.getRepoDir(entry.space))) };
  });

  /** The page's own files that other pages show, so that whoever edits it can take them back. */
  app.get('/api/pages/:id/files/shown', async (request) => {
    const { id } = request.params as { id: string };
    const entry = await session.requirePageRole(request, id, 'editor');
    session.requireCookieAuth(request);
    return fileOwners.shownElsewhere(request.authUser!, entry.space, id);
  });

  /** What restricting the page would leave visible elsewhere, and which pages would stop showing its files. */
  app.get('/api/pages/:id/files/restrict-preview', async (request) => {
    const { id } = request.params as { id: string };
    const entry = await session.requirePageRole(request, id, 'editor');
    session.requireCookieAuth(request);
    return fileOwners.restrictPreview(entry.space, id);
  });

  app.post('/api/pages/:id/files', async (request, reply) => {
    const { id } = request.params as { id: string };
    const entry = await session.requirePageRole(request, id, 'editor');
    session.requireCookieAuth(request);
    const body = parseBody(grantBody, request.body);
    const relPath = await fileOf(body.href, entry.relPath, entry.space);
    // Who may grant is its own rule (a space administrator may for a file they cannot open); everybody else is told of
    // a file only if they can read it.
    if (!(await fileOwners.mayGrant(request.authUser!, entry.space, relPath))) {
      await requireSessionFileAccess(request, entry.space, relPath);
      // Nothing there: the answer for a closed file or page.
      if (!(await queryOne('SELECT 1 FROM space_files WHERE space_slug = $1 AND path = $2 UNION ALL SELECT 1 FROM pages_index WHERE space_slug = $1 AND path = $2', [entry.space, relPath]))) throw notFound('file');
    }
    const result = await fileOwners.grant(request.authUser!, entry.space, id, relPath, body.confirmWiden === true);
    if ('widens' in result) {
      const remote = await git.hasRemote(storage.getRepoDir(entry.space));
      return reply.status(409).send({ error: 'this would show the file to more people', code: 'widens', audience: result.widens, git: remote });
    }
    if (result.granted) {
      // What was held out of git may now go into it.
      gitSync.noteActivity(entry.space);
      recordAudit(request.authUser!.id, 'file.grant', id, { path: relPath, confirmed: body.confirmWiden === true });
    }
    return result;
  });

  app.delete('/api/pages/:id/files', async (request) => {
    const { id } = request.params as { id: string };
    const entry = await session.requirePageRole(request, id, 'editor');
    session.requireCookieAuth(request);
    const body = parseBody(revokeBody, request.body);
    const relPath = await fileOf(body.href, entry.relPath, entry.space);
    const record = await fileOwners.recordAt(entry.space, relPath);
    if (!record) throw notFound('file');
    // The page giving up what it shows (`id`), or the owner page taking its file back from another (`body.pageId`).
    const target = body.pageId ?? id;
    // A newcomer with a deleted page's id is not that owner.
    if (target !== id && (record.owner_page_id !== id || record.owner_trash_id !== null)) {
      await requireSessionFileAccess(request, entry.space, relPath);
      throw forbidden('only the owner page removes another page’s grant');
    }
    const revoked = await fileOwners.revoke(record, target);
    // Nothing taken back: a file the caller may not see is not told from one that is not there.
    if (!revoked) await requireSessionFileAccess(request, entry.space, relPath);
    if (revoked) {
      gitSync.noteActivity(entry.space);
      recordAudit(request.authUser!.id, 'file.revoke', target, { path: relPath });
    }
    return { revoked };
  });
}
