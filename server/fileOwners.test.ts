/**
 * A file belongs to a page (docs/spec-file-owners.md §9): an upload is owned from birth, page text neither grants nor
 * takes away, and a grant is a signed-in person's explicit act. Real PG, real git, the real routes.
 */
import * as fs from 'node:fs/promises';
import * as path from 'node:path';
import Fastify, { type FastifyInstance } from 'fastify';
import * as fastifyCookieModule from '@fastify/cookie';
import * as fastifyMultipartModule from '@fastify/multipart';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { User } from '../shared/contracts.js';
import * as authStore from './auth/store.js';
import * as session from './auth/session.js';
import { query } from './db/pool.js';
import { setUpTestSchema, deleteTestSpace } from './db/testSchema.js';
import { HttpError } from './errors.js';
import { registerFileRoutes, mayReadFile, filesLeftBehind } from './fileAccess.js';
import { registerFileOwnerRoutes } from './fileOwnerRoutes.js';
import { renameWithRecords } from './fileLifecycle.js';
import * as fileOwners from './fileOwners.js';
import { restrictedPlanFor } from './gitRestricted.js';
import * as pageAccess from './pageAccess.js';
import { registerRoutes } from './routes.js';
import { resolveShareScope } from './export/shareScope.js';
import * as shares from './shares.js';
import { registerSpaceFilesRoutes } from './spaceFilesRoutes.js';
import * as storage from './storage.js';

describe('a file belongs to a page', { timeout: 60_000 }, () => {
  let teardown: () => Promise<void>;
  let app: FastifyInstance;
  let owner: User;
  let mallory: User;
  let friend: User;
  const cookies = new Map<string, string>();
  const spaces: string[] = [];

  beforeAll(async () => {
    teardown = await setUpTestSchema();
    const stamp = Date.now();
    const user = async (name: string) => {
      const created = await authStore.createUser({ email: `${name}-${stamp}@example.com`, name, passwordHash: 'x', isAdmin: false });
      cookies.set(created.id, `${session.SESSION_COOKIE_NAME}=${(await authStore.createSession(created.id)).token}`);
      return created;
    };
    [owner, mallory, friend] = [await user('owner'), await user('mallory'), await user('friend')];
    app = Fastify();
    app.decorateRequest('authUser', null);
    app.setErrorHandler((err, _request, reply) => {
      if (err instanceof HttpError) return reply.status(err.status).send({ error: err.message, code: err.code });
      return reply.status(500).send({ error: err instanceof Error ? err.message : 'internal error' });
    });
    await app.register(fastifyCookieModule.default);
    await app.register(fastifyMultipartModule.default);
    await registerFileRoutes(app);
    await app.register(async (scope) => {
      scope.addHook('onRequest', session.requireSession);
      registerRoutes(scope);
      registerFileOwnerRoutes(scope);
      registerSpaceFilesRoutes(scope);
    });
    await app.ready();
  });

  afterAll(async () => {
    await app?.close();
    for (const space of spaces) await deleteTestSpace(space).catch(() => {});
    await teardown();
  });

  async function newSpace(mode: 'repo' | 'store' = 'repo'): Promise<string> {
    const space = (await storage.createSpace(`Owners ${spaces.length} ${Date.now()}`, owner.id)).slug;
    spaces.push(space);
    await authStore.setMembership(space, owner.id, 'admin');
    await authStore.setMembership(space, mallory.id, 'editor');
    await authStore.setMembership(space, friend.id, 'viewer');
    await storage.setSpaceAssetMode(space, mode);
    return space;
  }

  async function page(space: string, title: string, body = '', kind: 'doc' | 'board' = 'doc'): Promise<storage.PageIndexEntry> {
    const meta = await storage.createPage({ space, parentPath: '', title, kind });
    if (body) await storage.writeDocBody(meta.id, `# ${title}\n\n${body}\n`);
    return storage.requireEntry(meta.id);
  }
  const restrict = (entry: storage.PageIndexEntry) => pageAccess.setAccess(owner, entry, 'restricted', []);
  const open = (entry: storage.PageIndexEntry) => pageAccess.setAccess(owner, entry, 'space', []);
  const headers = (user: User) => ({ cookie: cookies.get(user.id)! });

  function send(user: User, space: string, name: string, content: string, pageId?: string) {
    const boundary = '----file-owners';
    const field = pageId ? `--${boundary}\r\nContent-Disposition: form-data; name="pageId"\r\n\r\n${pageId}\r\n` : '';
    const payload = `${field}--${boundary}\r\nContent-Disposition: form-data; name="file"; filename="${name}"\r\nContent-Type: application/octet-stream\r\n\r\n${content}\r\n--${boundary}--\r\n`;
    return app.inject({
      method: 'POST',
      url: `/api/spaces/${space}/assets`,
      payload,
      headers: { ...headers(user), 'content-type': `multipart/form-data; boundary=${boundary}` },
    });
  }
  async function upload(user: User, space: string, pageId: string, name = 'plan.png', content = 'SECRET-PLAN'): Promise<string> {
    const res = await send(user, space, name, content, pageId);
    expect(res.statusCode, res.body).toBe(201);
    return (res.json() as { path: string }).path;
  }
  const get = (space: string, relPath: string, user: User) => app.inject({ method: 'GET', url: `/files/${space}/${relPath}`, headers: headers(user) });
  const status = async (space: string, relPath: string, user: User) => (await get(space, relPath, user)).statusCode;
  const link = (space: string, relPath: string) => `![x](/files/${space}/${relPath})`;
  const grant = (user: User, pageId: string, href: string, confirmWiden?: boolean) =>
    app.inject({ method: 'POST', url: `/api/pages/${pageId}/files`, headers: headers(user), payload: { href, ...(confirmWiden ? { confirmWiden } : {}) } });
  const revoke = (user: User, pageId: string, href: string, target?: string) =>
    app.inject({ method: 'DELETE', url: `/api/pages/${pageId}/files`, headers: headers(user), payload: { href, ...(target ? { pageId: target } : {}) } });

  /** A restricted page of the owner with an uploaded file. */
  async function secret(space: string, title = 'Payroll'): Promise<{ page: storage.PageIndexEntry; file: string }> {
    const h = await page(space, title);
    await restrict(h);
    return { page: h, file: await upload(owner, space, h.id) };
  }

  it('owned_from_birth: closed before any text names it, and whatever names it afterwards', async () => {
    const space = await newSpace();
    const { page: h, file } = await secret(space);
    expect(file).toMatch(/^assets\/plan-[a-z0-9]{4}\.png$/);
    expect(await status(space, file, mallory)).toBe(404);
    expect(await status(space, file, owner)).toBe(200);
    await page(space, 'Hoard', link(space, file));
    await storage.writeDocBody(h.id, `# Payroll\n\n${link(space, file)}\n`);
    expect(await status(space, file, mallory)).toBe(404);
    expect(await status(space, file, friend)).toBe(404);
  });

  it('any_page_kind_owns, and an owned file of an open page is everybody’s', async () => {
    const space = await newSpace();
    const board = await page(space, 'Sketch', '', 'board');
    const file = await upload(mallory, space, board.id);
    expect(await status(space, file, friend)).toBe(200);
    await restrict(board);
    expect(await status(space, file, friend)).toBe(404);
    expect(await status(space, file, mallory)).toBe(404);
    await open(board);
    expect(await status(space, file, friend)).toBe(200);
  });

  it('uploader_has_no_right of their own', async () => {
    const space = await newSpace();
    const p = await page(space, 'Draft');
    const file = await upload(mallory, space, p.id);
    await restrict(p);
    expect(await status(space, file, mallory)).toBe(404);
  });

  it('upload_needs_page in repo mode: nothing is written; store mode ignores the field', async () => {
    const space = await newSpace();
    const res = await send(owner, space, 'a.png', 'x');
    expect(res.statusCode).toBe(400);
    expect(res.json()).toMatchObject({ code: 'page_required' });
    await expect(fs.readdir(path.join(storage.getSpaceDir(space), 'assets'))).rejects.toThrow();
    const h = await page(space, 'Hidden');
    await restrict(h);
    expect((await send(mallory, space, 'a.png', 'x', h.id)).statusCode).toBe(404);
    expect((await send(friend, space, 'a.png', 'x', h.id)).statusCode).toBe(403);
    const other = await newSpace();
    const elsewhere = await page(other, 'Elsewhere');
    expect((await send(owner, space, 'a.png', 'x', elsewhere.id)).statusCode).toBe(404);
    const store = await newSpace('store');
    expect((await send(owner, store, 'a.png', 'x')).statusCode).toBe(201);
    expect((await send(owner, store, 'b.png', 'y', 'no-such-page')).statusCode).toBe(201);
  });

  it('get_during_upload: the record exists before the file does', async () => {
    const space = await newSpace();
    const h = await page(space, 'Payroll');
    await restrict(h);
    const data = Buffer.from('SECRET');
    const seen: boolean[] = [];
    const claim = fileOwners.uploadClaim(space, h.id, owner.id, data);
    await storage.saveAssetIntoRepo(space, 'p.png', data, {
      ...claim,
      claim: async (relPath) => {
        const taken = await claim.claim(relPath);
        seen.push(await fs.access(path.join(storage.getSpaceDir(space), relPath)).then(() => true, () => false));
        return taken;
      },
    });
    expect(seen).toEqual([false]);
  });

  it('upload_never_reuses_name: a recorded name stays taken while its file is gone', async () => {
    const space = await newSpace();
    const h = await page(space, 'Payroll');
    const taken = fileOwners.uploadClaim(space, h.id, owner.id, Buffer.from('a'));
    expect(await taken.claim('assets/gone.png')).toBe(true);
    expect(await taken.claim('assets/GONE.png')).toBe(false);
  });

  it('grant_widens_with_confirm, then anybody who reads the page reads the file', async () => {
    const space = await newSpace();
    const { file } = await secret(space);
    const q = await page(space, 'Handbook', link(space, `missing.png`));
    const asked = await grant(owner, q.id, `/files/${space}/${file}`);
    expect(asked.statusCode).toBe(409);
    expect(asked.json()).toMatchObject({ code: 'widens', audience: 'space', git: false });
    expect(await status(space, file, friend)).toBe(404);
    expect((await grant(owner, q.id, `/files/${space}/${file}`, true)).json()).toEqual({ granted: true });
    expect(await status(space, file, friend)).toBe(200);
  });

  it('tools_never_grant: nobody who cannot read the file, and nobody who cannot edit the page', async () => {
    const space = await newSpace();
    const { file } = await secret(space);
    const mine = await page(space, 'Mine');
    expect((await grant(mallory, mine.id, `/files/${space}/${file}`, true)).statusCode).toBe(404);
    expect((await grant(friend, mine.id, `/files/${space}/${file}`, true)).statusCode).toBe(403);
    expect(await status(space, file, mallory)).toBe(404);
    const { token } = await authStore.createApiToken(owner.id, 'agent', ['read', 'write']);
    const viaToken = await app.inject({
      method: 'POST',
      url: `/api/pages/${mine.id}/files`,
      headers: { authorization: `Bearer ${token}` },
      payload: { href: `/files/${space}/${file}`, confirmWiden: true },
    });
    expect(viaToken.statusCode).toBe(403);
    expect(await status(space, file, mallory)).toBe(404);
  });

  it('grant_follows_page_audience and grant_outlives_narrowing', async () => {
    const space = await newSpace();
    const source = await page(space, 'Source');
    const file = await upload(owner, space, source.id);
    const q = await page(space, 'Q');
    await restrict(q);
    expect((await grant(owner, q.id, `/files/${space}/${file}`)).json()).toEqual({ granted: true });
    await restrict(source);
    expect(await status(space, file, friend)).toBe(404);
    await open(q);
    expect(await status(space, file, friend)).toBe(200);
    await restrict(q);
    expect(await status(space, file, friend)).toBe(404);
  });

  it('revoke_and_trash_narrow: the grant page’s editor or the owner page’s', async () => {
    const space = await newSpace();
    const { page: h, file } = await secret(space);
    const q = await page(space, 'Q');
    const href = `/files/${space}/${file}`;
    await grant(owner, q.id, href, true);
    expect((await revoke(friend, q.id, href)).statusCode).toBe(403);
    expect((await revoke(mallory, q.id, href)).json()).toEqual({ revoked: true });
    expect(await status(space, file, friend)).toBe(404);
    await grant(owner, q.id, href, true);
    expect((await revoke(mallory, q.id, href, 'somebody-else')).statusCode).toBe(403);
    expect((await revoke(owner, h.id, href, q.id)).json()).toEqual({ revoked: true });
    await grant(owner, q.id, href, true);
    await storage.deletePage(q.id, owner.id, async () => {});
    expect(await status(space, file, friend)).toBe(404);
  });

  it('trash_rules_apply to the owner, and page_id_reuse opens nothing', async () => {
    const space = await newSpace();
    const { page: h, file } = await secret(space);
    await storage.deletePage(h.id, owner.id, async () => {});
    expect(await status(space, file, mallory)).toBe(404);
    expect(await status(space, file, friend)).toBe(404);
    expect(await status(space, file, owner)).toBe(200);
    await expect(storage.createPage({ space, parentPath: '', title: 'Again', kind: 'doc', id: h.id })).rejects.toThrow('already exists');
    expect(await status(space, file, mallory)).toBe(404);
  });

  it('a purged owner leaves its files sealed', async () => {
    const space = await newSpace();
    const { file } = await secret(space);
    await query('UPDATE page_files SET owner_page_id = NULL WHERE space_slug = $1', [space]);
    expect(await status(space, file, owner)).toBe(404);
  });

  it('a space administrator cannot show a file whose owner page they do not read: live, or sealed after a purge', async () => {
    const space = await newSpace();
    const { file } = await secret(space);
    await authStore.setMembership(space, mallory.id, 'admin');
    const mine = await page(space, 'Mine', link(space, file));
    for (const sql of ["UPDATE page_files SET origin = 'upload'", "UPDATE page_files SET origin = 'adopted'", "UPDATE page_files SET origin = 'upload', owner_page_id = NULL"]) {
      await query(`${sql} WHERE space_slug = $1`, [space]);
      expect((await grant(mallory, mine.id, file, true)).statusCode, sql).toBe(404);
      expect([await status(space, file, mallory), await status(space, file, friend)], sql).toEqual([404, 404]);
    }
  });

  it('get_after_move_before_scan: a record moves with a file Folio moves; a copy made outside Folio is held out of git only', async () => {
    const space = await newSpace();
    const { page: h, file } = await secret(space);
    const root = storage.getSpaceDir(space);
    await fs.mkdir(path.join(root, 'img'), { recursive: true });
    await renameWithRecords(path.join(root, file), path.join(root, 'img/moved.png'));
    expect(await status(space, 'img/moved.png', mallory)).toBe(404);
    expect(await status(space, 'img/moved.png', owner)).toBe(200);
    // The same bytes written by hand: no read takes them for the secret (that closed other people's files), git does not carry them.
    await fs.writeFile(path.join(root, 'img/copy.png'), 'SECRET-PLAN');
    await storage.scanSpace(space);
    expect(await status(space, 'img/copy.png', mallory)).toBe(200);
    expect((await restrictedPlanFor(space)).set.files).toContain('img/copy.png');
    expect(h.id).toBeTruthy();
  });

  it('changed bytes: closed under a restricted owner without its grants; under an open one the record says nothing', async () => {
    const space = await newSpace();
    const { page: h, file } = await secret(space);
    const q = await page(space, 'Q');
    await grant(owner, q.id, `/files/${space}/${file}`, true);
    await fs.writeFile(path.join(storage.getSpaceDir(space), file), 'OTHER BYTES, LONGER');
    expect(await status(space, file, friend)).toBe(404);
    expect(await status(space, file, owner)).toBe(200);
    await open(h);
    expect(await status(space, file, friend)).toBe(200);
  });

  it('every_route: share, public set, file list, bulk copy and export reader agree; no cache answers for the route', async () => {
    const space = await newSpace();
    const { file } = await secret(space);
    const q = await page(space, 'Shown', link(space, file));
    const share = await shares.createShareLink(q.id, owner.id, 'view', 'http://localhost');
    const token = share.url.split('/').pop()!;
    const scope = (await resolveShareScope(token))!;
    expect(await mayReadFile({ kind: 'share', scope }, space, file)).toBe(false);
    expect(await status(space, file, mallory)).toBe(404);
    const listed = async (user: User) => ((await app.inject({ method: 'GET', url: `/api/spaces/${space}/files`, headers: headers(user) })).json() as { files: Array<{ path: string }> }).files.map((f) => f.path);
    expect(await listed(mallory)).not.toContain(file);
    expect(await listed(owner)).toContain(file);
    const hidden = await pageAccess.hiddenPages(mallory.id, space, false);
    expect([...(await filesLeftBehind(mallory, space, hidden))]).toContain(file);
    await grant(owner, q.id, `/files/${space}/${file}`, true);
    expect(await mayReadFile({ kind: 'share', scope: (await resolveShareScope(token))! }, space, file)).toBe(true);
    expect(await listed(mallory)).toContain(file);
    expect([...(await filesLeftBehind(mallory, space, hidden))]).not.toContain(file);
    expect((await get(space, file, mallory)).headers['cache-control']).toBe('private, no-cache');
  });
});
