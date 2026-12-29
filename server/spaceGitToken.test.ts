/**
 * PUT /api/spaces/:space/git/token (replace or remove the https token of a connected space) and the token handling
 * of connect-git, against a real smart-HTTP remote that asks for a token (server/testGitHttp.ts with `auth`).
 * Whether the stored token is the right one is read from behaviour: a sync against that remote is clean or not.
 */
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import Fastify, { type FastifyInstance } from 'fastify';
import * as fastifyCookieModule from '@fastify/cookie';
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import * as authStore from './auth/store.js';
import { setUpTestSchema, deleteTestSpace } from './db/testSchema.js';
import { query } from './db/pool.js';
import { HttpError } from './errors.js';
import * as session from './auth/session.js';
import * as storage from './storage.js';
import * as git from './git.js';
import { ensureAskpassScript, getSpaceToken, hasSpaceToken, removeSpaceToken, setSpaceToken } from './gitCredentials.js';
import { registerRoutes } from './routes.js';
import { saveCredential } from './userGitCredentials.js';
import { startGitHttpServer, type GitHttpServer } from './testGitHttp.js';

const execFileAsync = promisify(execFile);

const storedToken = getSpaceToken;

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
  const publicAuth = { token: 'tok-push-1', receiveOnly: true };
  let publicGit: GitHttpServer;
  let repoSeq = 0;
  const createdSpaces: string[] = [];

  const headersFor = (cookie?: string) => (cookie ? { cookie } : {});
  const putToken = (space: string, token: unknown, headers: Record<string, string> = { cookie: adminCookie }) =>
    app.inject({ method: 'PUT', url: `/api/spaces/${space}/git/token`, payload: { token } as Record<string, unknown>, headers });
  const connect = (space: string, repoUrl: string, token: string) =>
    app.inject({ method: 'POST', url: `/api/spaces/${space}/connect-git`, payload: { repoUrl, branch: 'main', token }, headers: headersFor(instanceAdminCookie) });
  const syncStatus = async (space: string) => {
    const res = await app.inject({ method: 'POST', url: `/api/spaces/${space}/sync`, headers: headersFor(adminCookie) });
    expect(res.statusCode, res.body).toBe(200);
    return res.json().git.status as string;
  };

  beforeAll(async () => {
    teardownSchema = await setUpTestSchema();
    privateGit = await startGitHttpServer(remoteAuth);
    openGit = await startGitHttpServer();
    publicGit = await startGitHttpServer(publicAuth);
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
    await publicGit?.close();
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

  /** A local space connected through connect-git to an empty remote that asks for `remoteAuth.token` (or, `public`, only to push). */
  async function connectedSpace(name: string, remote: 'private' | 'public' = 'private'): Promise<{ space: string; repoUrl: string }> {
    const space = await newLocalSpace(name);
    const server = remote === 'private' ? privateGit : publicGit;
    const repoUrl = await server.createEmptyRepo(`${remote}-${repoSeq++}`);
    const res = await connect(space, repoUrl, remote === 'private' ? remoteAuth.token : publicAuth.token);
    expect(res.statusCode, res.body).toBe(200);
    return { space, repoUrl };
  }

  it('takes a token saved in "Git access" by its id: only for its own host, its owner and a space they administer', async () => {
    const { space, repoUrl } = await connectedSpace('Saved Token');
    remoteAuth.token = 'tok-right-2';
    expect(await syncStatus(space)).toBe('error');

    const host = new URL(repoUrl).host;
    const apply = (credentialId: string, headers: Record<string, string> = { cookie: adminCookie }) =>
      app.inject({ method: 'PUT', url: `/api/spaces/${space}/git/token`, payload: { credentialId }, headers });
    const right = await saveCredential(adminId, host, 'gitlab', 'tok-right-2');
    const elsewhere = await saveCredential(adminId, 'git.elsewhere.example', 'gitlab', 'tok-right-2');
    const ofEditor = await saveCredential(editorId, host, 'gitlab', 'tok-right-2');

    expect((await apply(elsewhere.id)).statusCode).toBe(404);
    expect((await apply(ofEditor.id)).statusCode).toBe(404);
    expect((await apply(ofEditor.id, { cookie: editorCookie })).statusCode).toBe(403);
    expect((await apply(right.id, { authorization: `Bearer ${adminPat}` })).statusCode).toBe(403);
    expect(await storedToken(space)).toBe('tok-right-1');

    // Neither a made-up id nor an ambiguous body is guessed at.
    expect((await apply('abc')).statusCode).toBe(400);
    const both = await app.inject({ method: 'PUT', url: `/api/spaces/${space}/git/token`, payload: { token: '', credentialId: right.id }, headers: { cookie: adminCookie } });
    expect(both.statusCode).toBe(400);
    // The host is that of the address git pushes to, whatever the row of the space says.
    await execFileAsync('git', ['remote', 'set-url', 'origin', openGit.url('elsewhere')], { cwd: storage.getRepoDir(space) });
    expect((await apply(right.id)).statusCode).toBe(404);
    await execFileAsync('git', ['remote', 'set-url', 'origin', repoUrl], { cwd: storage.getRepoDir(space) });
    expect(await storedToken(space)).toBe('tok-right-1');

    const res = await apply(right.id);
    expect(res.statusCode, res.body).toBe(204);
    expect(await storedToken(space)).toBe('tok-right-2');
    expect(await syncStatus(space)).toBe('clean');

    // A saved token the repository refuses leaves the space with the one it has.
    await saveCredential(adminId, host, 'gitlab', 'tok-wrong');
    expect((await apply(right.id)).statusCode).toBe(400);
    expect(await storedToken(space)).toBe('tok-right-2');
  });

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

  it('checks that the token can push: on a remote anyone may read, a wrong token is refused and the dry run writes no ref', async () => {
    const { space, repoUrl } = await connectedSpace('Token Public', 'public');
    expect((await putToken(space, 'tok-wrong')).statusCode).toBe(400);
    expect(await storedToken(space)).toBe('tok-push-1');
    expect((await putToken(space, 'tok-push-1')).statusCode).toBe(204);
    expect(await syncStatus(space)).toBe('clean');
    const { stdout } = await execFileAsync('git', ['ls-remote', repoUrl], { env: { ...process.env, GIT_TERMINAL_PROMPT: '0' } });
    expect(stdout).toContain('refs/heads/main');
    expect(stdout).not.toContain('folio-token-check');
  });

  it('answers 400 for an SSH remote, which takes no token', async () => {
    const space = await newLocalSpace('Token SSH');
    await query('UPDATE spaces SET repo_url = $2 WHERE slug = $1', [space, 'git@git.example.com:acme/wiki.git']);
    const res = await putToken(space, 'tok-any');
    expect(res.statusCode).toBe(400);
    expect(res.json().error).toMatch(/http\(s\)/);
    expect(await hasSpaceToken(space)).toBe(false);
  });

  it('removes the stored token on an empty one', async () => {
    const { space } = await connectedSpace('Token Clear');
    expect((await putToken(space, '')).statusCode).toBe(204);
    expect(await hasSpaceToken(space)).toBe(false);
    expect(await syncStatus(space)).toBe('error');
    await vi.waitFor(async () => {
      const rows = await query<{ meta: unknown }>(`SELECT meta FROM audit_log WHERE target = $1 AND action = 'space.git_token_removed'`, [space]);
      expect(rows.map((r) => r.meta)).toEqual([null]);
    });
  });

  it('is for a space admin with a browser session only: 401, 403 for an editor, 404 for an instance admin who is not a member, 403 for the admin’s write token', async () => {
    const { space } = await connectedSpace('Token Gate');
    expect((await putToken(space, 'tok-other', {})).statusCode).toBe(401);
    expect((await putToken(space, 'tok-other', { cookie: editorCookie })).statusCode).toBe(403);
    expect((await putToken(space, 'tok-other', { cookie: instanceAdminCookie })).statusCode).toBe(404);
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
    expect(await storedToken(local)).toBe('tok-left');
    expect((await connect(local, privateGit.url('never-created'), 'tok-intruder')).statusCode).toBe(400);
    expect(await storedToken(local)).toBe('tok-left');
  });

  it('a connect-git without a token on a connected space is refused (409) before the orphan removal, and keeps the stored token', async () => {
    const { space } = await connectedSpace('Connect No Token');
    const other = await openGit.createEmptyRepo(`open-${repoSeq++}`);
    const res = await app.inject({ method: 'POST', url: `/api/spaces/${space}/connect-git`, payload: { repoUrl: other, branch: 'main' }, headers: headersFor(instanceAdminCookie) });
    expect(res.statusCode).toBe(409);
    expect(await storedToken(space)).toBe('tok-right-1');
  });

  it('a connect-git without a token removes a token left under the slug, so it never reaches the new remote', async () => {
    const local = await newLocalSpace('Connect Orphan');
    await setSpaceToken(local, 'tok-orphan');
    const repoUrl = await openGit.createEmptyRepo(`open-${repoSeq++}`);
    const res = await app.inject({ method: 'POST', url: `/api/spaces/${local}/connect-git`, payload: { repoUrl, branch: 'main' }, headers: headersFor(instanceAdminCookie) });
    expect(res.statusCode, res.body).toBe(200);
    expect(await hasSpaceToken(local)).toBe(false);
  });

  it('without FOLIO_SECRET a token is refused before anything else happens, and nothing is stored', async () => {
    const { space } = await connectedSpace('Token No Secret');
    const local = await newLocalSpace('Connect No Secret');
    const repoUrl = await privateGit.createEmptyRepo(`private-${repoSeq++}`);
    vi.stubEnv('FOLIO_SECRET', '');
    try {
      for (const res of [await putToken(space, 'tok-right-1'), await connect(local, repoUrl, 'tok-right-1')]) {
        expect(res.statusCode).toBe(500);
        expect(res.json().error).toMatch(/FOLIO_SECRET is not configured/);
      }
      await expect(storage.createSpaceFromRepo({ name: 'No Secret Clone', repoUrl, branch: 'main', rootPath: '', createdBy: adminId, token: 'tok-right-1' })).rejects.toThrow(/FOLIO_SECRET is not configured/);
      expect(await storage.spaceExists('no-secret-clone')).toBe(false);
    } finally {
      vi.unstubAllEnvs();
    }
    expect((await query('SELECT repo_url FROM spaces WHERE slug = $1', [local]))[0]).toEqual({ repo_url: null });
    expect(await syncStatus(space)).toBe('clean');
  });

  it('a token that no longer decrypts fails the sync of its space with the reason; edits are still committed, other spaces sync, the former secret brings it back', async () => {
    const { space: broken } = await connectedSpace('Token Other Secret');
    const { space: open } = await connectedSpace('Token Public Read', 'public');
    vi.stubEnv('FOLIO_SECRET', 'another secret');
    try {
      const { space: healthy } = await connectedSpace('Token New Secret');
      const dir = storage.getRepoDir(broken);
      await storage.createPage({ space: broken, parentPath: '', title: 'Written meanwhile', kind: 'doc' });
      const res = await app.inject({ method: 'POST', url: `/api/spaces/${broken}/sync`, headers: headersFor(adminCookie) });
      expect(res.json().git.status).toBe('error');
      expect(res.json().git.lastError).toMatch(/cannot be decrypted: FOLIO_SECRET is not the one it was saved with/);
      expect((await execFileAsync('git', ['-C', dir, 'status', '--porcelain'])).stdout).toBe('');
      expect(await syncStatus(healthy)).toBe('clean');
      // Reading needs no token there, and the unusable one does not get in the way.
      await expect(git.fetch(storage.getRepoDir(open), 'main', await ensureAskpassScript(), open)).resolves.toBeUndefined();
    } finally {
      vi.unstubAllEnvs();
    }
    expect(await syncStatus(broken)).toBe('clean');
  }, 60_000);
});
