/** A space whose upgrade to file owners failed is shown to administrators, who can retry. Real PG, real routes. */
import * as fs from 'node:fs/promises';
import * as path from 'node:path';
import Fastify, { type FastifyInstance } from 'fastify';
import * as fastifyCookieModule from '@fastify/cookie';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { User } from '../shared/contracts.js';
import * as authStore from './auth/store.js';
import * as session from './auth/session.js';
import { query } from './db/pool.js';
import { setUpTestSchema, deleteTestSpace } from './db/testSchema.js';
import { HttpError } from './errors.js';
import { adoptSpaces } from './fileAdoption.js';
import * as pageAccess from './pageAccess.js';
import { registerRoutes } from './routes.js';
import * as storage from './storage.js';

describe('a failed upgrade to file owners', { timeout: 60_000 }, () => {
  let teardown: () => Promise<void>;
  let app: FastifyInstance;
  let admin: User;
  let member: User;
  let space: string;
  const cookie = new Map<string, string>();

  beforeAll(async () => {
    teardown = await setUpTestSchema();
    const user = async (name: string, isAdmin: boolean) => {
      const created = await authStore.createUser({ email: `${name}-${Date.now()}@example.com`, name, passwordHash: 'x', isAdmin });
      cookie.set(created.id, `${session.SESSION_COOKIE_NAME}=${(await authStore.createSession(created.id)).token}`);
      return created;
    };
    [admin, member] = [await user('admin', true), await user('member', false)];
    space = (await storage.createSpace(`Upgrade ${Date.now()}`, admin.id)).slug;
    await authStore.setMembership(space, admin.id, 'admin');
    await authStore.setMembership(space, member.id, 'editor');
    app = Fastify();
    app.decorateRequest('authUser', null);
    app.setErrorHandler((err, _request, reply) => reply.status(err instanceof HttpError ? err.status : 500).send({ error: String(err) }));
    await app.register(fastifyCookieModule.default);
    await app.register(async (scope) => {
      scope.addHook('onRequest', session.requireSession);
      registerRoutes(scope);
    });
    await app.ready();
  });
  afterAll(async () => {
    await app?.close();
    await deleteTestSpace(space).catch(() => {});
    await teardown();
  });

  const row = async () =>
    ((await app.inject({ method: 'GET', url: '/api/admin/spaces', headers: { cookie: cookie.get(admin.id)! } })).json() as Array<{ slug: string; fileUpgradeFailed?: boolean }>).find((s) => s.slug === space)!;
  const retry = (user: User) => app.inject({ method: 'POST', url: `/api/admin/spaces/${space}/file-upgrade`, headers: { cookie: cookie.get(user.id)! } });

  it('is listed, keeps the older rule, and can be retried by an instance admin only', async () => {
    const h = await storage.createPage({ space, parentPath: '', title: 'Payroll', kind: 'doc' });
    await fs.mkdir(path.join(storage.getSpaceDir(space), 'img'), { recursive: true });
    await fs.writeFile(path.join(storage.getSpaceDir(space), 'img/s.png'), 'S');
    await storage.scanSpace(space);
    await storage.writeDocBody(h.id, `# Payroll\n\n![x](/files/${space}/img/s.png)\n`);
    await pageAccess.setAccess(admin, await storage.requireEntry(h.id), 'restricted', []);
    await query('DELETE FROM page_files WHERE space_slug = $1', [space]);
    // A sync that left a file set aside: nothing can be concluded from this tree.
    const held = path.join(storage.getRepoDir(space), '.git', 'folio-held');
    await fs.mkdir(held, { recursive: true });
    await fs.writeFile(path.join(held, 'kept.md'), 'x');
    expect((await adoptSpaces()).failed).toContain(space);
    expect((await row()).fileUpgradeFailed).toBe(true);
    expect((await retry(member)).statusCode).toBe(403);
    expect((await retry(admin)).json()).toMatchObject({ ok: false });
    await fs.rm(held, { recursive: true, force: true });
    expect((await retry(admin)).json()).toEqual({ ok: true });
    expect((await row()).fileUpgradeFailed).toBeUndefined();
    expect((await query('SELECT 1 FROM page_files WHERE space_slug = $1', [space])).length).toBe(1);
  });
});
