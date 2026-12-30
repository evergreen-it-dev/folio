import { createHash } from 'node:crypto';
import type { FastifyInstance } from 'fastify';
import { SignJWT, jwtVerify } from 'jose';
import type { User } from '../../../shared/contracts.js';
import { effectivePageRole } from '../../auth/session.js';
import { findUserById } from '../../auth/store.js';
import { loadEnv } from '../../env.js';
import { rethrowRefusal, unlessRefused } from '../../cluster/spaceContext.js';
import { readRepositoryCover } from '../../fileAccess.js';
import { renderLinkPreviewImage } from '../../linkPreviewImage.js';
import { issuerFor } from '../../oauth/routes.js';
import { getEntry, type PageIndexEntry } from '../../storage.js';
import { isRestricted } from './card.js';

const IMAGE_ROUTE = '/a/teams-card';
const IMAGE_AUDIENCE = 'folio-teams-card-image';

function signingKey(): Buffer {
  loadEnv();
  const secret = process.env.FOLIO_SECRET;
  if (!secret) throw new Error('FOLIO_SECRET is not set');
  return createHash('sha256').update(`${IMAGE_AUDIENCE}:${secret}`).digest();
}

function imageHash(png: Buffer): string {
  return createHash('sha256').update(png).digest('hex');
}

async function cardImage(page: PageIndexEntry, viewer: User, base: string): Promise<string | Buffer | undefined> {
  const cover = page.cover?.trim();
  let repositoryCover: Buffer | undefined;
  if (cover) {
    const origin = new URL(base).origin;
    const url = URL.canParse(cover, origin) && !cover.startsWith('//') && !cover.includes('\\')
      ? new URL(cover, origin)
      : undefined;
    if (url?.protocol === 'https:' && !url.username && !url.password) {
      if (url.origin !== origin || /^\/a\/[a-f0-9]{64}\/[^/]+$/i.test(url.pathname)) return url.href;
    }
    const reference = url?.origin === origin && url.pathname.startsWith('/files/') ? url.pathname : cover;
    repositoryCover = await readRepositoryCover(page, viewer, reference, 2 * 1024 * 1024).catch(unlessRefused(undefined));
  }
  return renderLinkPreviewImage(page, 'card', repositoryCover);
}

/** Teams renders this URL without a Folio session. The signature grants one PNG version, not the page. */
export async function teamsCardImageUrl(page: PageIndexEntry, viewer: User, base: string): Promise<string | undefined> {
  const image = await cardImage(page, viewer, base);
  if (!image || typeof image === 'string') return image;
  const token = await new SignJWT({ page: page.id, sha: imageHash(image) })
    .setProtectedHeader({ alg: 'HS256' })
    .setAudience(IMAGE_AUDIENCE)
    .setSubject(viewer.id)
    .setExpirationTime('30d')
    .sign(signingKey());
  return `${base}${IMAGE_ROUTE}/${token}.png`;
}

export function registerTeamsCardImageRoute(app: FastifyInstance): void {
  app.get<{ Params: { '*': string } }>(`${IMAGE_ROUTE}/*`, async (request, reply) => {
    const filename = request.params['*'];
    if (filename.length > 1024 || !/^[\w.-]+\.png$/.test(filename)) return reply.code(404).send();
    const token = filename.slice(0, -4);
    try {
      const { payload } = await jwtVerify(token, signingKey(), { algorithms: ['HS256'], audience: IMAGE_AUDIENCE, requiredClaims: ['exp', 'sub'] });
      if (typeof payload.page !== 'string' || typeof payload.sha !== 'string') return reply.code(404).send();
      const [page, viewer] = await Promise.all([getEntry(payload.page), findUserById(payload.sub!)]);
      if (!page || !viewer || viewer.disabled || !(await effectivePageRole(viewer, page)) || (await isRestricted(page))) return reply.code(404).send();
      const image = await cardImage(page, viewer, issuerFor(request));
      if (!Buffer.isBuffer(image) || imageHash(image) !== payload.sha) return reply.code(404).send();
      return reply.type('image/png').header('Cache-Control', 'private, max-age=300').send(image);
    } catch (err) {
      rethrowRefusal(err);
      return reply.code(404).send();
    }
  });
}
