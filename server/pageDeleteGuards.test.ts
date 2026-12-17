/**
 * DELETE /api/pages/:id never removes a space: the root index page (index.md, or a README.md the
 * server made the root index) is refused with 400, by cookie and by write PAT alike. Only
 * storage.deleteSpace removes a space. It removes a page only when the caller may edit it and every
 * page its deletion takes along (session.requireMayDelete), 403 otherwise.
 * Same Fastify-inject harness as server/syncEditorGate.test.ts.
 */
import * as fs from 'node:fs/promises';
import * as path from 'node:path';
import Fastify, { type FastifyInstance } from 'fastify';
import * as fastifyCookieModule from '@fastify/cookie';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { ApiTokenScope, PageAccessGrant, User } from '../shared/contracts.js';
import * as authStore from './auth/store.js';
import { setUpTestSchema, deleteTestSpace } from './db/testSchema.js';
import { query } from './db/pool.js';
import { HttpError } from './errors.js';
import * as session from './auth/session.js';
import * as pageAccess from './pageAccess.js';
import * as storage from './storage.js';
import * as gitSync from './gitSync.js';
import { registerRoutes } from './routes.js';

async function buildApp(): Promise<FastifyInstance> {
  const app = Fastify();
  app.decorateRequest('authUser', null);
  app.setErrorHandler((err, _request, reply) => {
    if (err instanceof HttpError) return reply.status(err.status).send({ error: err.message });
    return reply.status(500).send({ error: err instanceof Error ? err.message : 'internal error' });
  });
  await app.register(fastifyCookieModule.default);
  await app.register(async (protectedScope) => {
    protectedScope.addHook('onRequest', session.requireSession);
    registerRoutes(protectedScope);
  });
  await app.ready();
  return app;
}

describe('DELETE /api/pages/:id', () => {
  let teardownSchema: () => Promise<void>;
  let app: FastifyInstance;
  let cookie: string;
  let writePat: string;
  let adminId: string;
  let other: User;
  let editorCookie: string;
  let editor: User;
  const slugs: string[] = [];

  beforeAll(async () => {
    teardownSchema = await setUpTestSchema();
    const admin = await authStore.createUser({ email: `pdg-admin-${Date.now()}@test.local`, name: 'PDG Admin', passwordHash: 'x', isAdmin: false });
    adminId = admin.id;
    cookie = `${session.SESSION_COOKIE_NAME}=${(await authStore.createSession(admin.id)).token}`;
    writePat = (await authStore.createApiToken(admin.id, 'read write', ['read', 'write'] as ApiTokenScope[])).token;
    other = await authStore.createUser({ email: `pdg-other-${Date.now()}@test.local`, name: 'PDG Other', passwordHash: 'x', isAdmin: false });
    editor = await authStore.createUser({ email: `pdg-editor-${Date.now()}@test.local`, name: 'PDG Editor', passwordHash: 'x', isAdmin: false });
    editorCookie = `${session.SESSION_COOKIE_NAME}=${(await authStore.createSession(editor.id)).token}`;
    app = await buildApp();
  });

  afterAll(async () => {
    await gitSync.flushAllPendingSyncs();
    await app?.close();
    for (const slug of slugs) await deleteTestSpace(slug).catch(() => {});
    await teardownSchema();
  });

  async function makeSpace(name: string): Promise<string> {
    const created = await storage.createSpace(`PDG ${name} ${Date.now()}`, adminId);
    slugs.push(created.slug);
    await authStore.setMembership(created.slug, adminId, 'admin');
    await authStore.setMembership(created.slug, other.id, 'editor');
    await authStore.setMembership(created.slug, editor.id, 'editor');
    return created.slug;
  }

  const rootOf = async (space: string) => (await storage.listEntries(space)).find((e) => e.isIndex && e.dirPath === '')!;
  const del = (id: string, auth: { cookie?: string; pat?: string }) =>
    app.inject({
      method: 'DELETE',
      url: `/api/pages/${id}`,
      headers: { ...(auth.cookie ? { cookie: auth.cookie } : {}), ...(auth.pat ? { authorization: `Bearer ${auth.pat}` } : {}) },
    });

  async function expectRefused(space: string, id: string, auth: { cookie?: string; pat?: string }) {
    const res = await del(id, auth);
    expect(res.statusCode).toBe(400);
    expect(res.json().error).toBe('cannot delete the space root');
    expect(await storage.spaceExists(space)).toBe(true);
    expect(await storage.getEntry(id)).toBeTruthy();
    expect(await query(`SELECT 1 FROM trash_items WHERE kind = 'space' AND space_slug = $1`, [space])).toEqual([]);
  }

  it('index.md root: 400 by cookie and by write PAT, the space stays, no space trash row', async () => {
    const space = await makeSpace('index');
    const root = await rootOf(space);
    expect(root.relPath).toBe('index.md');
    await expectRefused(space, root.id, { cookie });
    await expectRefused(space, root.id, { pat: writePat });
  });

  it('README.md root (no index.md): 400 by cookie and by write PAT', async () => {
    const space = await makeSpace('readme');
    const dir = storage.getSpaceDir(space);
    await fs.writeFile(path.join(dir, 'README.md'), '# Readme\n', 'utf8');
    await fs.rm(path.join(dir, 'index.md'));
    await storage.scanSpace(space);
    const root = await rootOf(space);
    expect(root.relPath).toBe('README.md');
    await expectRefused(space, root.id, { cookie });
    await expectRefused(space, root.id, { pat: writePat });
  });

  /** Writes `files` into a fresh space and returns their page entries by relative path. */
  async function spaceWith(name: string, files: string[]): Promise<{ space: string; page: (rel: string) => Promise<storage.PageIndexEntry> }> {
    const space = await makeSpace(name);
    const dir = storage.getSpaceDir(space);
    for (const rel of files) {
      await fs.mkdir(path.dirname(path.join(dir, rel)), { recursive: true });
      await fs.writeFile(path.join(dir, rel), `# ${path.basename(rel, '.md')}\n`, 'utf8');
    }
    await storage.scanSpace(space);
    const page = async (rel: string) => (await storage.getEntry((await storage.getEntryIdByExactPath(space, rel))!))!;
    return { space, page };
  }

  const restrict = async (entry: storage.PageIndexEntry, grants: PageAccessGrant[] = []) => pageAccess.setAccess(other, entry, 'restricted', grants);

  async function expectForbidden(ids: string[], target: string, auth: { cookie?: string; pat?: string }) {
    const res = await del(target, auth);
    expect(res.statusCode).toBe(403);
    expect(res.json().error).toBe('you cannot delete this page');
    for (const id of ids) expect(await storage.getEntry(id)).toBeTruthy();
    expect(await query('SELECT 1 FROM trash_items WHERE page_id = ANY($1)', [ids])).toEqual([]);
  }

  it('leaf whose children directory holds a page restricted to someone else: 403 by cookie, both pages stay', async () => {
    const { page } = await spaceWith('leaf', ['parent.md', 'parent/secret.md']);
    const [parent, secret] = [await page('parent.md'), await page('parent/secret.md')];
    await restrict(secret);
    await expectForbidden([parent.id, secret.id], parent.id, { cookie });
  });

  it('folder index whose folder holds a restricted page: 403 by write PAT', async () => {
    const { page } = await spaceWith('folder', ['team/index.md', 'team/deep/secret.md']);
    const [index, secret] = [await page('team/index.md'), await page('team/deep/secret.md')];
    await restrict(secret);
    await expectForbidden([index.id, secret.id], index.id, { pat: writePat });
  });

  it('a viewer grant on the restricted child is not enough (403); an editor grant is (200)', async () => {
    const { page } = await spaceWith('grant', ['parent.md', 'parent/shared.md']);
    const [parent, shared] = [await page('parent.md'), await page('parent/shared.md')];
    await restrict(shared, [{ userId: adminId, role: 'viewer' }]);
    await expectForbidden([parent.id, shared.id], parent.id, { cookie });

    await restrict(shared, [{ userId: adminId, role: 'editor' }]);
    const res = await del(parent.id, { cookie });
    expect(res.statusCode).toBe(200);
    expect(await storage.getEntry(parent.id)).toBeFalsy();
    expect(await storage.getEntry(shared.id)).toBeFalsy();
  });

  it('a non-admin editor cannot delete .agent/index.md (the target check covers every .agent page below it)', async () => {
    const { page } = await spaceWith('agent', ['.agent/index.md', '.agent/notes.md']);
    const [index, notes] = [await page('.agent/index.md'), await page('.agent/notes.md')];
    const res = await del(index.id, { cookie: editorCookie });
    expect(res.statusCode).toBe(404);
    // The deletion callback alone refuses it too, through the target's role.
    await expect(session.requireMayDelete(editor, index)).rejects.toThrow('you cannot delete this page');
    expect(await storage.getEntry(index.id)).toBeTruthy();
    expect(await storage.getEntry(notes.id)).toBeTruthy();
  });

  it('a leaf below a folder takes its own children directory along: a restricted page there refuses it (403)', async () => {
    const { page } = await spaceWith('nested', ['docs/parent.md', 'docs/parent/secret.md', 'docs/sibling.md']);
    const [parent, secret] = [await page('docs/parent.md'), await page('docs/parent/secret.md')];
    await restrict(secret);
    await expectForbidden([parent.id, secret.id], parent.id, { cookie });
  });

  it('the deletion callback refuses the space root and the system user on its own', async () => {
    const { space, page } = await spaceWith('callback', ['note.md']);
    await expect(session.requireMayDelete(editor, await rootOf(space))).rejects.toThrow('you cannot delete this page');
    await expect(session.requireMayDelete({ ...editor, isSystem: true }, await page('note.md'))).rejects.toThrow('you cannot delete this page');
    await expect(session.requireMayDelete(editor, await page('note.md'))).resolves.toBeUndefined();
  });
});
