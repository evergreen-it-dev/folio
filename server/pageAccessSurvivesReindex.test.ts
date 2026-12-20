/**
 * GHSA-f4q8 A: a page restriction lives by page id, not by the index row. The full-space scan drops the index row of
 * every path it no longer sees (a page put on the scan-ignore list, a file a sync removed and brought back), and the
 * rule used to go with it (ON DELETE CASCADE): the page came back open to every member. Migration 076 cut that link;
 * only a REAL deletion (page -> trash, purge, space deletion) removes rules, explicitly.
 */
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
import { registerFileRoutes } from './fileAccess.js';
import * as gitSync from './gitSync.js';
import { registerRoutes } from './routes.js';
import * as storage from './storage.js';
import { registerTrashRoutes } from './trash/routes.js';
import { __setTrashRootForTests } from './trash/paths.js';

type Auth = Record<string, string>;

async function buildApp(): Promise<FastifyInstance> {
  const app = Fastify();
  app.decorateRequest('authUser', null);
  app.setErrorHandler((err, _request, reply) => {
    if (err instanceof HttpError) return reply.status(err.status).send({ error: err.message });
    return reply.status(500).send({ error: err instanceof Error ? err.message : 'internal error' });
  });
  await app.register(fastifyCookieModule.default);
  await app.register(registerFileRoutes);
  await app.register(async (protectedScope) => {
    protectedScope.addHook('onRequest', session.requireSession);
    registerRoutes(protectedScope);
    registerTrashRoutes(protectedScope);
  });
  await app.ready();
  return app;
}

describe('page access survives the page leaving the index', () => {
  let teardownSchema: () => Promise<void>;
  let app: FastifyInstance;
  let trashRoot: string;
  let stamp: number;
  let owner: User;
  let outsider: User;
  let grantee: User;
  let ownerAuth: Auth;
  let outsiderAuth: Auth;
  let granteeAuth: Auth;
  const spaces: string[] = [];

  const cookieFor = async (user: User): Promise<Auth> => ({ cookie: `${session.SESSION_COOKIE_NAME}=${(await authStore.createSession(user.id)).token}` });
  const inject = (method: 'GET' | 'PUT' | 'PATCH' | 'DELETE' | 'POST', url: string, headers: Auth, payload?: Record<string, unknown>) =>
    app.inject({ method, url, headers, payload });

  async function newSpace(label: string): Promise<string> {
    const slug = (await storage.createSpace(`${label} ${stamp}`, owner.id)).slug;
    await authStore.setMembership(slug, owner.id, 'admin');
    await authStore.setMembership(slug, outsider.id, 'editor');
    await authStore.setMembership(slug, grantee.id, 'editor');
    spaces.push(slug);
    return slug;
  }

  /** A page file at the space root, restricted to the owner and `grantee` through the real route. */
  async function restrictedPage(space: string, title: string): Promise<storage.PageIndexEntry> {
    const meta = await storage.createPage({ space, parentPath: '', title, kind: 'doc' });
    await storage.writeDocBody(meta.id, `# ${title}\n\nsecret body of ${title}\n`);
    const res = await inject('PUT', `/api/pages/${meta.id}/access`, ownerAuth, { visibility: 'restricted', grants: [{ userId: grantee.id, role: 'viewer' }] });
    expect(res.statusCode).toBe(200);
    return storage.requireEntry(meta.id);
  }

  const rulesOf = async (pageId: string) => (await query<{ page_id: string }>('SELECT page_id FROM page_access WHERE page_id = $1', [pageId])).length;
  const grantsOf = async (pageId: string) => (await query<{ n: string }>('SELECT count(*)::text AS n FROM page_access_grants WHERE page_id = $1', [pageId]))[0].n;
  const pageStatus = async (id: string, who: Auth) => (await inject('GET', `/api/pages/${id}`, who)).statusCode;
  const fileStatus = async (space: string, rel: string, who: Auth) => (await inject('GET', `/files/${space}/${encodeURI(rel)}`, who)).statusCode;
  const setIgnore = (space: string, list: string[]) => inject('PATCH', `/api/spaces/${space}/scan-settings`, ownerAuth, { scanIgnore: list });

  beforeAll(async () => {
    teardownSchema = await setUpTestSchema();
    await fs.mkdir(path.dirname(storage.REPOS_DIR), { recursive: true });
    trashRoot = await fs.mkdtemp(path.join(path.dirname(storage.REPOS_DIR), '.trash-test-'));
    __setTrashRootForTests(trashRoot);
    stamp = Date.now();
    const mk = (name: string) => authStore.createUser({ email: `pa-reindex-${name}-${stamp}@example.com`, name, passwordHash: 'x', isAdmin: false });
    owner = await mk('Owner');
    outsider = await mk('Outsider');
    grantee = await mk('Grantee');
    ownerAuth = await cookieFor(owner);
    outsiderAuth = await cookieFor(outsider);
    granteeAuth = await cookieFor(grantee);
    app = await buildApp();
  }, 60_000);

  afterAll(async () => {
    await app?.close();
    await gitSync.flushAllPendingSyncs();
    for (const s of spaces) await deleteTestSpace(s).catch(() => {});
    await teardownSchema();
    __setTrashRootForTests(null);
    await fs.rm(trashRoot, { recursive: true, force: true }).catch(() => {});
  });

  it('(a)+(b) ignore list on then off: the page stays closed to an outsider, and while ignored its file is not served to them', async () => {
    const space = await newSpace('Reindex ignore');
    const page = await restrictedPage(space, 'Secret');
    expect(await pageStatus(page.id, outsiderAuth)).toBe(404);
    expect(await pageStatus(page.id, granteeAuth)).toBe(200);

    expect((await setIgnore(space, [page.relPath])).statusCode).toBe(200);
    expect(await storage.getEntry(page.id)).toBeUndefined(); // out of the index
    expect(await rulesOf(page.id)).toBe(1); // the rule is not
    expect(await grantsOf(page.id)).toBe('1');
    // (b) the file is on disk, unindexed: it must not be a way around the rule
    expect(await fileStatus(space, page.relPath, outsiderAuth)).toBe(404);
    expect(await fileStatus(space, page.relPath, ownerAuth)).toBe(200);
    expect(await fileStatus(space, page.relPath, granteeAuth)).toBe(200);
    expect(await fileStatus(space, page.relPath.toUpperCase().replace(/\.MD$/, '.md'), outsiderAuth)).toBeGreaterThanOrEqual(404);

    expect((await setIgnore(space, [])).statusCode).toBe(200);
    expect(await storage.getEntry(page.id)).toBeDefined();
    expect(await rulesOf(page.id)).toBe(1);
    expect(await pageStatus(page.id, outsiderAuth)).toBe(404);
    expect(await fileStatus(space, page.relPath, outsiderAuth)).toBe(404);
    expect(await pageStatus(page.id, granteeAuth)).toBe(200);
    expect(await pageStatus(page.id, ownerAuth)).toBe(200);
  });

  it('(c) the file removed from disk, rescanned, put back, rescanned: still restricted', async () => {
    const space = await newSpace('Reindex disk');
    const page = await restrictedPage(space, 'Gone And Back');
    const abs = page.absPath;
    const content = await fs.readFile(abs, 'utf8');
    await fs.rm(abs);
    await storage.scanSpace(space);
    expect(await storage.getEntry(page.id)).toBeUndefined();
    expect(await rulesOf(page.id)).toBe(1);
    await fs.writeFile(abs, content, 'utf8');
    await storage.scanSpace(space);
    expect(await storage.getEntry(page.id)).toBeDefined();
    expect(await pageStatus(page.id, outsiderAuth)).toBe(404);
    expect(await pageStatus(page.id, granteeAuth)).toBe(200);
  });

  it('(d) delete -> trash -> restore: restricted again, exactly one rule and the same grants', async () => {
    const space = await newSpace('Reindex trash');
    const page = await restrictedPage(space, 'Trashed');
    expect((await inject('DELETE', `/api/pages/${page.id}`, ownerAuth)).statusCode).toBe(200);
    expect(await rulesOf(page.id)).toBe(0); // the trash item holds the copy
    const item = (await query<{ id: string }>('SELECT id FROM trash_items WHERE page_id = $1', [page.id]))[0];
    expect((await inject('POST', `/api/trash/${item.id}/restore`, ownerAuth)).statusCode).toBe(200);
    expect(await rulesOf(page.id)).toBe(1);
    expect(await grantsOf(page.id)).toBe('1');
    expect(await pageStatus(page.id, outsiderAuth)).toBe(404);
    expect(await pageStatus(page.id, granteeAuth)).toBe(200);
  });

  it('a restore beside an orphan rule of the same id does not fail and does not duplicate', async () => {
    const space = await newSpace('Reindex orphan restore');
    const page = await restrictedPage(space, 'Orphan Restore');
    expect((await inject('DELETE', `/api/pages/${page.id}`, ownerAuth)).statusCode).toBe(200);
    const item = (await query<{ id: string }>('SELECT id FROM trash_items WHERE page_id = $1', [page.id]))[0];
    await query('INSERT INTO page_access (page_id, owner_id) VALUES ($1, $2)', [page.id, owner.id]); // an orphan
    expect((await inject('POST', `/api/trash/${item.id}/restore`, ownerAuth)).statusCode).toBe(200);
    expect(await rulesOf(page.id)).toBe(1);
    expect(await pageStatus(page.id, outsiderAuth)).toBe(404);
  });

  it('(e) purging the trash item leaves no page_access row', async () => {
    const space = await newSpace('Reindex purge');
    const page = await restrictedPage(space, 'Purged');
    expect((await inject('DELETE', `/api/pages/${page.id}`, ownerAuth)).statusCode).toBe(200);
    const item = (await query<{ id: string }>('SELECT id FROM trash_items WHERE page_id = $1', [page.id]))[0];
    // An orphan that appeared meanwhile (a sync lost the file) is pruned with the item too.
    await query('INSERT INTO page_access (page_id, owner_id) VALUES ($1, $2) ON CONFLICT DO NOTHING', [page.id, owner.id]);
    expect((await inject('DELETE', `/api/trash/${item.id}`, ownerAuth)).statusCode).toBeLessThan(300);
    expect(await rulesOf(page.id)).toBe(0);
    expect(await grantsOf(page.id)).toBe('0');
  });

  it('(f) deleting the space leaves no page_access row, even for a page that was out of the index', async () => {
    const space = await newSpace('Reindex space');
    const visible = await restrictedPage(space, 'Visible Secret');
    const hidden = await restrictedPage(space, 'Ignored Secret');
    expect((await setIgnore(space, [hidden.relPath])).statusCode).toBe(200);
    expect(await rulesOf(hidden.id)).toBe(1);
    await storage.deleteSpace(space, owner.id);
    expect(await rulesOf(visible.id)).toBe(0);
    expect(await rulesOf(hidden.id)).toBe(0);
    expect(await grantsOf(hidden.id)).toBe('0');
  });
});
