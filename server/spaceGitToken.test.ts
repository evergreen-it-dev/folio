/**
 * PUT /api/spaces/:space/git/token (replace or remove the https token of a connected space) and the token handling
 * of connect-git, against a real smart-HTTP remote that asks for a token (server/testGitHttp.ts with `auth`).
 * Whether the stored token is the right one is read from behaviour: a sync against that remote is clean or not.
 */
import Fastify, { type FastifyInstance } from 'fastify';
import * as fastifyCookieModule from '@fastify/cookie';
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import * as authStore from './auth/store.js';
import { setUpTestSchema, deleteTestSpace } from './db/testSchema.js';
import { query } from './db/pool.js';
import { HttpError } from './errors.js';
import * as session from './auth/session.js';
import * as storage from './storage.js';
import { hasSpaceToken, removeSpaceToken, setSpaceToken } from './gitCredentials.js';
import { registerRoutes } from './routes.js';
import { startGitHttpServer, type GitHttpServer } from './testGitHttp.js';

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

describe('PUT /api/spaces/:space/git/token (real PG + real git over http with auth)', () => {
  let teardownSchema: () => Promise<void>;
  let app: FastifyInstance;
  let adminCookie: string;
  let editorCookie: string;
  let instanceAdminCookie: string;
  let adminId: string;
  let editorId: string;
  let adminPat: string;
  const remoteAuth = { token: 'tok-right-1' };
  let privateGit: GitHttpServer;
  let openGit: GitHttpServer;
  let repoSeq = 0;
  const createdSpaces: string[] = [];

  const headersFor = (cookie?: string) => (cookie ? { cookie } : {});
  const putToken = (space: string, token: unknown, headers: Record<string, string> = { cookie: adminCookie }) =>
    app.inject({ method: 'PUT', url: `/api/spaces/${space}/git/token`, payload: { token } as Record<string, unknown>, headers });
  const connect = (space: string, repoUrl: string, token: string) =>
    app.inject({ method: 'POST', url: `/api/spaces/${space}/connect-git`, payload: { repoUrl, branch: 'main', token }, headers: headersFor(adminCookie) });
  const syncStatus = async (space: string) => {
    const res = await app.inject({ method: 'POST', url: `/api/spaces/${space}/sync`, headers: headersFor(adminCookie) });
    expect(res.statusCode, res.body).toBe(200);
    return res.json().git.status as string;
  };

  beforeAll(async () => {
    teardownSchema = await setUpTestSchema();
    privateGit = await startGitHttpServer(remoteAuth);
    openGit = await startGitHttpServer();
    const admin = await authStore.createUser({ email: `gt-admin-${Date.now()}@test.local`, name: 'GT Admin', passwordHash: 'x', isAdmin: false });
    const editor = await authStore.createUser({ email: `gt-editor-${Date.now()}@test.local`, name: 'GT Editor', passwordHash: 'x', isAdmin: false });
    adminId = admin.id;
    editorId = editor.id;
    adminCookie = `${session.SESSION_COOKIE_NAME}=${(await authStore.createSession(admin.id)).token}`;
    editorCookie = `${session.SESSION_COOKIE_NAME}=${(await authStore.createSession(editor.id)).token}`;
    const instanceAdmin = await authStore.createUser({ email: `gt-root-${Date.now()}@test.local`, name: 'GT Root', passwordHash: 'x', isAdmin: true });
    instanceAdminCookie = `${session.SESSION_COOKIE_NAME}=${(await authStore.createSession(instanceAdmin.id)).token}`;
    adminPat = (await authStore.createApiToken(admin.id, 'git token', ['read', 'write'])).token;
    app = await buildApp();
  });

  afterAll(async () => {
    await app?.close();
    await teardownSchema();
    await privateGit?.close();
    await openGit?.close();
  });

  afterEach(async () => {
    remoteAuth.token = 'tok-right-1';
    for (const s of createdSpaces.splice(0)) {
      await removeSpaceToken(s).catch(() => {});
      await deleteTestSpace(s).catch(() => {});
    }
  });

  async function newLocalSpace(name: string): Promise<string> {
    const created = await storage.createSpace(`${name} ${Date.now()}`, adminId);
    await authStore.setMembership(created.slug, adminId, 'admin');
    await authStore.setMembership(created.slug, editorId, 'editor');
    createdSpaces.push(created.slug);
    return created.slug;
  }

  /** A local space connected through connect-git to an empty remote that asks for `remoteAuth.token`. */
  async function connectedSpace(name: string): Promise<{ space: string; repoUrl: string }> {
    const space = await newLocalSpace(name);
    const repoUrl = await privateGit.createEmptyRepo(`private-${repoSeq++}`);
    const res = await connect(space, repoUrl, remoteAuth.token);
    expect(res.statusCode, res.body).toBe(200);
    return { space, repoUrl };
  }

  it('gives a connected space that lost its token a working one back, and rotates it after the remote changes it', async () => {
    const { space } = await connectedSpace('Token Back');
    expect(await syncStatus(space)).toBe('clean');

    // The state of a space restored as `<slug>-restored`: repository kept, token gone.
    await removeSpaceToken(space);
    expect(await syncStatus(space)).toBe('error');
    expect((await putToken(space, 'tok-right-1')).statusCode).toBe(204);
    expect(await syncStatus(space)).toBe('clean');

    remoteAuth.token = 'tok-right-2';
    expect(await syncStatus(space)).toBe('error');
    const res = await putToken(space, '  tok-right-2\n');
    expect(res.statusCode, res.body).toBe(204);
    expect(await syncStatus(space)).toBe('clean');

    await vi.waitFor(async () => {
      const rows = await query<{ action: string; meta: unknown }>(`SELECT action, meta FROM audit_log WHERE target = $1 AND action LIKE 'space.git_token%'`, [space]);
      expect(rows.map((r) => [r.action, r.meta])).toEqual([
        ['space.git_token_set', null],
        ['space.git_token_set', null],
      ]);
    });
  });

  it('refuses a token the remote does not accept with 400 and keeps the stored one', async () => {
    const { space } = await connectedSpace('Token Wrong');
    const res = await putToken(space, 'tok-wrong');
    expect(res.statusCode).toBe(400);
    expect(res.body).not.toContain('tok-wrong');
    expect(await syncStatus(space)).toBe('clean');
  });

  it('removes the stored token on an empty one', async () => {
    const { space } = await connectedSpace('Token Clear');
    expect((await putToken(space, '')).statusCode).toBe(204);
    expect(await hasSpaceToken(space)).toBe(false);
    expect(await syncStatus(space)).toBe('error');
  });

  it('is for a space admin with a browser session only: 401, 403 for an editor and an instance admin who is not a member, 403 for the admin’s write token', async () => {
    const { space } = await connectedSpace('Token Gate');
    expect((await putToken(space, 'tok-other', {})).statusCode).toBe(401);
    expect((await putToken(space, 'tok-other', { cookie: editorCookie })).statusCode).toBe(403);
    expect((await putToken(space, 'tok-other', { cookie: instanceAdminCookie })).statusCode).toBe(403);
    const pat = await putToken(space, 'tok-other', { authorization: `Bearer ${adminPat}` });
    expect(pat.statusCode).toBe(403);
    expect(pat.json().error).toMatch(/not available via API token/);
    expect((await putToken('definitely-not-a-space', 'tok-other')).statusCode).toBe(404);
    expect(await syncStatus(space)).toBe('clean');
  });

  it('answers 400 for a space without a repository and stores nothing', async () => {
    const space = await newLocalSpace('Token Local');
    const res = await putToken(space, 'tok-right-1');
    expect(res.statusCode).toBe(400);
    expect(res.json().error).toMatch(/not connected/);
    expect(await hasSpaceToken(space)).toBe(false);
  });

  it('a refused connect-git leaves a stored token alone: already connected (409), non-empty remote (409), unreachable remote (400)', async () => {
    const { space } = await connectedSpace('Connect Refused');
    const other = await privateGit.createEmptyRepo(`private-${repoSeq++}`);
    expect((await connect(space, other, 'tok-intruder')).statusCode).toBe(409);
    expect(await syncStatus(space)).toBe('clean');

    // A local space holding a token (left by an earlier connection) and two refusals before anything is pushed.
    const local = await newLocalSpace('Connect Refused Local');
    await setSpaceToken(local, 'tok-left');
    const seeded = await openGit.createSeededRepo(`seeded-${repoSeq++}`, { 'stranger.md': '# Stranger\n' });
    expect((await connect(local, seeded, 'tok-intruder')).statusCode).toBe(409);
    expect(await hasSpaceToken(local)).toBe(true);
    expect((await connect(local, privateGit.url('never-created'), 'tok-intruder')).statusCode).toBe(400);
    expect(await hasSpaceToken(local)).toBe(true);
  });
});
