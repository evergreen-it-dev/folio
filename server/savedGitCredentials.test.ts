/**
 * A saved git credential goes only to the host it was saved for, and only on behalf of its owner's own session: an API
 * token has no access to it. Real PostgreSQL, the production route scope (registerProtectedRoutes), real git and local
 * servers on loopback.
 */
import * as http from 'node:http';
import type { AddressInfo } from 'node:net';
import Fastify, { type FastifyInstance } from 'fastify';
import * as fastifyCookieModule from '@fastify/cookie';
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import type { GitCredentialInfo } from '../shared/contracts.js';
import * as authStore from './auth/store.js';
import * as session from './auth/session.js';
import { deleteTestSpace, setUpTestSchema } from './db/testSchema.js';
import { HttpError } from './errors.js';
import { registerProtectedRoutes } from './protectedRoutes.js';
import { startGitHttpServer } from './testGitHttp.js';

const GIT_TOKEN = 'saved-git-token-for-tests';
const FORBIDDEN = { status: 403, body: { error: 'not available via API token' } };

describe('who may use a saved git credential, and where it goes', () => {
  let teardownSchema: () => Promise<void>;
  let app: FastifyInstance;
  let cookie: { cookie: string };
  let readToken: { authorization: string };
  let writeToken: { authorization: string };
  const cleanups: Array<() => Promise<void>> = [];
  const spaces: string[] = [];

  async function send(headers: Record<string, string>, method: 'GET' | 'POST', url: string, payload?: object) {
    const res = await app.inject({ method, url, headers, payload });
    return { status: res.statusCode, body: res.json() as Record<string, unknown> };
  }
  async function createSpace(headers: Record<string, string>, payload: { repoUrl: string; token?: string }) {
    const answer = await send(headers, 'POST', '/api/spaces', { name: `Copy ${spaces.length}`, branch: 'main', ...payload });
    if (answer.status === 201) spaces.push(answer.body.slug as string);
    return answer;
  }
  const treeUrl = (repoUrl: string, credentialId = '') => `/api/git/tree?branch=main&repoUrl=${encodeURIComponent(repoUrl)}&credentialId=${credentialId}`;
  const save = async (host: string) => (await send(cookie, 'POST', '/api/me/git-credentials', { host, provider: 'gitlab', token: GIT_TOKEN })).body as unknown as GitCredentialInfo;

  /** A repository whose server asks everybody for `token`; without one, a public repository. */
  async function repo(token?: string): Promise<string> {
    const auth = { token: undefined as unknown as string }; // open while it is seeded
    const server = await startGitHttpServer(auth);
    cleanups.push(() => server.close());
    const repoUrl = await server.createSeededRepo('plans', { 'salaries/index.md': '# Plans\n' });
    if (token) auth.token = token;
    return repoUrl;
  }
  /** A server that notes the password or token of every request. */
  async function listener(answer: (res: http.ServerResponse) => void): Promise<{ host: string; secrets: string[] }> {
    const secrets: string[] = [];
    const server = http.createServer((req, res) => {
      const basic = Buffer.from((req.headers.authorization ?? '').replace(/^Basic /, ''), 'base64').toString('utf8').split(':')[1];
      secrets.push(basic || String(req.headers['private-token'] ?? ''));
      answer(res);
    });
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    cleanups.push(async () => { server.closeAllConnections(); server.close(); });
    return { host: `127.0.0.1:${(server.address() as AddressInfo).port}`, secrets };
  }

  beforeAll(async () => {
    // Nothing from the developer's own git configuration (credential helpers, URL rewrites) takes part.
    vi.stubEnv('GIT_CONFIG_GLOBAL', '/dev/null');
    vi.stubEnv('GIT_CONFIG_NOSYSTEM', '1');
    vi.stubEnv('FOLIO_SECRET', process.env.FOLIO_SECRET || 'saved-git-credentials-test-secret');
    teardownSchema = await setUpTestSchema();
    const owner = await authStore.createUser({ email: 'owner@acme.example', name: 'Owner', passwordHash: 'x', isAdmin: false });
    cookie = { cookie: `${session.SESSION_COOKIE_NAME}=${(await authStore.createSession(owner.id)).token}` };
    readToken = { authorization: `Bearer ${(await authStore.createApiToken(owner.id, 'page reader', ['read'])).token}` };
    writeToken = { authorization: `Bearer ${(await authStore.createApiToken(owner.id, 'page writer', ['read', 'write'])).token}` };
    app = Fastify();
    app.decorateRequest('authUser', null);
    app.setErrorHandler((err, _request, reply) => {
      if (err instanceof HttpError) return reply.status(err.status).send({ error: err.message });
      return reply.status(500).send({ error: 'internal server error' });
    });
    await app.register(fastifyCookieModule.default);
    await app.register(async (scope) => registerProtectedRoutes(scope));
    await app.ready();
  });

  afterEach(async () => {
    for (const slug of spaces.splice(0)) await deleteTestSpace(slug);
    for (const cleanup of cleanups.splice(0)) await cleanup();
  });

  afterAll(async () => {
    await app?.close();
    await teardownSchema();
    vi.unstubAllEnvs();
  });

  it('a credential chosen by its id is not sent to another host', async () => {
    const other = await listener((res) => res.writeHead(401, { 'WWW-Authenticate': 'Basic realm="git"' }).end());
    const saved = await save('git.acme.example');

    expect(await send(cookie, 'GET', treeUrl(`http://${other.host}/x.git`, saved.id))).toEqual({ status: 404, body: { error: 'a saved git credential not found' } });
    expect(other.secrets.filter(Boolean)).toEqual([]);

    // Its own host still gets it.
    const repoUrl = await repo(GIT_TOKEN);
    const own = await save(new URL(repoUrl).host);
    expect(await send(cookie, 'GET', treeUrl(repoUrl, own.id))).toEqual({ status: 200, body: { dirs: ['salaries'] } });
  }, 30_000);

  it('an API token cannot browse repositories with the credential of its owner', async () => {
    const provider = await listener((res) => res.writeHead(200, { 'content-type': 'application/json' }).end('[]'));
    const repoUrl = await repo(GIT_TOKEN);
    await save(provider.host);
    await save(new URL(repoUrl).host);
    const list = (headers: Record<string, string>) => send(headers, 'GET', `/api/git/repos?host=${encodeURIComponent(provider.host)}`);
    const branches = (headers: Record<string, string>, token?: string) => send(headers, 'POST', '/api/git/branches', { repoUrl, token });
    const tree = (headers: Record<string, string>) => send(headers, 'GET', treeUrl(repoUrl));

    for (const token of [readToken, writeToken]) {
      expect({ list: await list(token), branches: await branches(token), tree: await tree(token) }).toEqual({
        list: FORBIDDEN,
        branches: { status: 400, body: { error: 'could not list branches' } },
        tree: FORBIDDEN,
      });
    }
    expect(provider.secrets).toEqual([]);

    // With a git token of its own it lists the branches, and the owner's session still can do all three.
    expect((await branches(readToken, GIT_TOKEN)).body.branches).toEqual(['main']);
    expect((await list(cookie)).status).toBe(200);
    expect(provider.secrets).toEqual([GIT_TOKEN]);
    expect((await branches(cookie)).body.branches).toEqual(['main']);
    expect((await tree(cookie)).body.dirs).toEqual(['salaries']);
  }, 30_000);

  it('an API token cannot copy a private repository with the credential of its owner', async () => {
    const repoUrl = await repo(GIT_TOKEN);
    await save(new URL(repoUrl).host);
    expect((await createSpace(writeToken, { repoUrl })).status).toBe(400);

    // It still creates a space with a git token of its own, or from a public repository, and so does the owner's session with the saved one.
    expect((await createSpace(writeToken, { repoUrl, token: GIT_TOKEN })).status).toBe(201);
    expect((await createSpace(cookie, { repoUrl })).status).toBe(201);
    expect((await createSpace(writeToken, { repoUrl: await repo() })).status).toBe(201);
  }, 60_000);
});
