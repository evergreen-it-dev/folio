/**
 * A repository URL with a password in it is refused, with every character git accepts there; otherwise the space would
 * show it to every member (GET /api/spaces/:space/git). Real routes, real PG, a real git remote on 127.0.0.1.
 */
import { execFile } from 'node:child_process';
import * as fs from 'node:fs/promises';
import * as os from 'node:os';
import * as path from 'node:path';
import { promisify } from 'node:util';
import Fastify, { type FastifyInstance } from 'fastify';
import * as fastifyCookieModule from '@fastify/cookie';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import * as authStore from './auth/store.js';
import * as session from './auth/session.js';
import { deleteTestSpace, setUpTestSchema } from './db/testSchema.js';
import { HttpError } from './errors.js';
import { registerRoutes } from './routes.js';
import { startGitHttpServer, type GitHttpServer } from './testGitHttp.js';

const run = promisify(execFile);

describe('a password inside a repository URL', () => {
  let teardownSchema: () => Promise<void>;
  let app: FastifyInstance;
  let creator: Record<string, string>;
  let viewer: Record<string, string>;
  let viewerId: string;
  const created: string[] = [];
  const remotes: GitHttpServer[] = [];

  beforeAll(async () => {
    teardownSchema = await setUpTestSchema();
    const mk = (name: string) => authStore.createUser({ email: `${name}@acme.example`, name, passwordHash: 'x', isAdmin: false });
    const cookie = async (id: string) => ({ cookie: `${session.SESSION_COOKIE_NAME}=${(await authStore.createSession(id)).token}` });
    creator = await cookie((await mk('creator')).id);
    viewerId = (await mk('viewer')).id;
    viewer = await cookie(viewerId);

    app = Fastify();
    app.decorateRequest('authUser', null);
    app.setErrorHandler((err, _request, reply) => {
      if (err instanceof HttpError) return reply.status(err.status).send({ error: err.message });
      return reply.status(500).send({ error: err instanceof Error ? err.message : 'internal error' });
    });
    await app.register(fastifyCookieModule.default);
    await app.register(async (scope) => {
      scope.addHook('onRequest', session.requireSession);
      registerRoutes(scope);
    });
    await app.ready();
  });

  afterAll(async () => {
    await app?.close();
    for (const slug of created) await deleteTestSpace(slug).catch(() => {});
    for (const remote of remotes) await remote.close();
    await teardownSchema();
  });

  it.each([
    ['plain', 'Tr0ub4dor'],
    ['with a single quote', "Tr0ub4dor'3"],
    ['with a double quote', 'Tr0ub4dor"3'],
    ['with a no-break space', 'Tr0ub4dor\u00a03'],
  ])('%s: is refused, and no member can read it', async (_label, password) => {
    const remote = await startGitHttpServer({ token: password });
    remotes.push(remote);
    // Seeding pushes with the same URL, so it is one that git accepts.
    const repoUrl = await seed(remote, password);
    const res = await app.inject({ method: 'POST', url: '/api/spaces', headers: creator, payload: { name: `Handbook ${created.length}`, repoUrl, branch: 'main' } });
    let shown = '';
    if (res.statusCode === 201) {
      const { slug } = res.json() as { slug: string };
      created.push(slug);
      await authStore.setMembership(slug, viewerId, 'viewer');
      const info = await app.inject({ method: 'GET', url: `/api/spaces/${slug}/git`, headers: viewer });
      expect(info.statusCode).toBe(200);
      shown = (info.json() as { repoUrl: string }).repoUrl;
    }
    expect({ status: res.statusCode, shownToViewer: shown }).toEqual({ status: 400, shownToViewer: '' });
  }, 60_000);
});

/** A seeded repository on `remote`, and its URL with the credentials written into it. */
async function seed(remote: GitHttpServer, password: string): Promise<string> {
  const url = new URL(await remote.createEmptyRepo('handbook'));
  const withCredentials = `http://robot:${password}@${url.host}${url.pathname}`;
  const work = await fs.mkdtemp(path.join(os.tmpdir(), 'folio-test-seed-'));
  try {
    await fs.writeFile(path.join(work, 'index.md'), '# Handbook\n');
    await run('git', ['init', '-q', '-b', 'main'], { cwd: work });
    await run('git', ['add', '-A'], { cwd: work });
    await run('git', ['-c', 'user.name=Test', '-c', 'user.email=test@acme.example', 'commit', '-q', '-m', 'seed'], { cwd: work });
    await run('git', ['push', '-q', withCredentials, 'HEAD:refs/heads/main'], { cwd: work, env: { ...process.env, GIT_TERMINAL_PROMPT: '0' } });
  } finally {
    await fs.rm(work, { recursive: true, force: true });
  }
  return withCredentials;
}
