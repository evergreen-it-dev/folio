/**
 * Where git and the repository list connect. Real PostgreSQL, the production route scope (registerProtectedRoutes), real
 * git and local stubs on loopback: a stub stands for a service on the server's own network, which a person outside of it
 * cannot reach directly.
 */
import { execFile } from 'node:child_process';
import * as fs from 'node:fs/promises';
import * as http from 'node:http';
import * as net from 'node:net';
import * as os from 'node:os';
import * as path from 'node:path';
import { promisify } from 'node:util';
import Fastify, { type FastifyInstance } from 'fastify';
import * as fastifyCookieModule from '@fastify/cookie';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import * as authStore from './auth/store.js';
import * as session from './auth/session.js';
import { runGitBytes } from './cluster/gitExec.js';
import { deleteTestSpace, setUpTestSchema } from './db/testSchema.js';
import { HttpError, httpErrorReply } from './errors.js';
import * as git from './git.js';
import * as gitProviders from './gitProviders.js';
import { registerProtectedRoutes } from './protectedRoutes.js';
import { startGitHttpServer } from './testGitHttp.js';

/** Answers for names git cannot look up itself, or looks up differently, and every name the product asked for. */
const dns = vi.hoisted(() => ({ answers: new Map<string, string>(), asked: [] as string[] }));
vi.mock('node:dns/promises', async (original) => {
  const real = await original<typeof import('node:dns/promises')>();
  const lookup = async (host: string, options: object) => {
    dns.asked.push(host);
    const address = dns.answers.get(host);
    return address ? [{ address, family: net.isIP(address) }] : real.lookup(host, options);
  };
  return { ...real, lookup, default: { ...real, lookup } };
});

const run = promisify(execFile);
const SETTING = 'FOLIO_GIT_PRIVATE_HOSTS';

interface Stub {
  host: string;
  port: number;
  /** The path of every request. */
  hits: string[];
}

describe('outbound git requests (real PG, production route scope)', () => {
  let teardownSchema: () => Promise<void>;
  let app: FastifyInstance;
  let tmp: string;
  let cookie: string;
  const cleanups: Array<() => Promise<void>> = [];
  const spaces: string[] = [];

  async function stub(answer: http.RequestListener = (_req, res) => void res.writeHead(404).end()): Promise<Stub> {
    const hits: string[] = [];
    const server = http.createServer((req, res) => {
      hits.push(req.url ?? '');
      answer(req, res);
    });
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    cleanups.push(() => new Promise((resolve) => { server.close(() => resolve()); server.closeAllConnections(); }));
    const { port } = server.address() as net.AddressInfo;
    return { host: `127.0.0.1:${port}`, port, hits };
  }
  const branches = (repoUrl: string) => app.inject({ method: 'POST', url: '/api/git/branches', headers: { cookie }, payload: { repoUrl } });
  const repos = (host: string) => app.inject({ method: 'GET', url: `/api/git/repos?host=${encodeURIComponent(host)}`, headers: { cookie } });
  const saveCredential = async (host: string) => {
    expect((await app.inject({ method: 'POST', url: '/api/me/git-credentials', headers: { cookie }, payload: { host, provider: 'gitlab', token: 'saved-git-token-for-tests' } })).statusCode).toBe(201);
  };
  const createSpace = async (repoUrl: string) => {
    const created = await app.inject({ method: 'POST', url: '/api/spaces', headers: { cookie }, payload: { name: `Copy ${Date.now()}`, repoUrl, branch: 'main' } });
    if (created.statusCode === 201) spaces.push((created.json() as { slug: string }).slug);
    return created;
  };

  beforeAll(async () => {
    // Nothing from the developer's own git configuration (credential helpers, URL rewrites) takes part.
    vi.stubEnv('GIT_CONFIG_GLOBAL', '/dev/null');
    vi.stubEnv('GIT_CONFIG_NOSYSTEM', '1');
    vi.stubEnv('FOLIO_SECRET', process.env.FOLIO_SECRET || 'git-outbound-test-secret');
    tmp = await fs.mkdtemp(path.join(os.tmpdir(), 'folio-test-gitaddress-'));
    teardownSchema = await setUpTestSchema();
    app = Fastify();
    app.decorateRequest('authUser', null);
    app.setErrorHandler((err, _request, reply) => {
      if (!(err instanceof HttpError)) return reply.status(500).send({ error: 'internal server error' });
      const { headers, body } = httpErrorReply(err);
      return reply.headers(headers).status(err.status).send(body);
    });
    await app.register(fastifyCookieModule.default);
    await app.register(async (scope) => registerProtectedRoutes(scope));
    await app.ready();
    const member = await authStore.createUser({ email: 'member@acme.example', name: 'Member', passwordHash: 'x', isAdmin: false });
    cookie = `${session.SESSION_COOKIE_NAME}=${(await authStore.createSession(member.id)).token}`;
  });

  beforeEach(() => {
    vi.stubEnv(SETTING, '');
    dns.answers.clear();
    dns.asked.length = 0;
  });

  afterEach(async () => {
    for (const cleanup of cleanups.splice(0)) await cleanup();
    for (const slug of spaces.splice(0)) await deleteTestSpace(slug);
  });

  afterAll(async () => {
    await app?.close();
    await teardownSchema();
    vi.unstubAllEnvs();
    await fs.rm(tmp, { recursive: true, force: true });
  });

  it('a repository on a loopback address is refused before git connects, and the answer names the setting', async () => {
    const internal = await stub();
    const repoUrl = `http://${internal.host}/internal/repo.git`;
    const answers = {
      branches: await branches(repoUrl),
      tree: await app.inject({ method: 'GET', url: `/api/git/tree?branch=main&repoUrl=${encodeURIComponent(repoUrl)}`, headers: { cookie } }),
      'create space': await createSpace(repoUrl),
    };
    for (const [name, answer] of Object.entries(answers)) {
      expect(answer.statusCode, name).toBe(400);
      expect(answer.body, name).toContain(SETTING);
    }
    expect(internal.hits).toEqual([]);
  }, 30_000);

  it('a name that resolves to a private address is refused, whatever the spelling of the URL', async () => {
    const internal = await stub();
    dns.answers.set('git.acme.example', '10.0.0.5');
    dns.answers.set('nat64.acme.example', '64:ff9b::a00:5');
    for (const repoUrl of [
      'https://git.acme.example/x.git',
      'https://user@git.acme.example/x.git',
      'ssh://git@git.acme.example/x.git',
      'git@git.acme.example:x.git',
      'https://nat64.acme.example/x.git',
      `http://localhost:${internal.port}/x.git`,
      `http://2130706433:${internal.port}/x.git`,
      `http://[::ffff:127.0.0.1]:${internal.port}/x.git`,
      'git@[::1]:x.git',
    ]) {
      await expect(git.isEmptyRemote(repoUrl), repoUrl).rejects.toThrow(SETTING);
    }
    // git, curl and `new URL` do not agree on the host of these.
    for (const repoUrl of [`http://git.example.com\\@${internal.host}/x.git`, `ssh://${internal.host}%2F@git.example.com/x.git`, `http://localhost.:${internal.port}/x.git`]) {
      await expect(git.isEmptyRemote(repoUrl), repoUrl).rejects.toThrow('invalid repository URL');
    }
    expect(internal.hits).toEqual([]);
  }, 30_000);

  it('git connects to the address that was checked, not to a later answer for the same name', async () => {
    const internal = await stub();
    vi.stubEnv(SETTING, 'localhost');
    // The check sees an address where nobody listens (macOS has no 127.0.0.9: git would wait there); a second lookup by git itself would find the stub.
    dns.answers.set('localhost', '::1');
    await expect(git.isEmptyRemote(`http://localhost:${internal.port}/x.git`)).rejects.toThrow();
    expect(internal.hits).toEqual([]);
  }, 30_000);

  it('control: a listed host is cloned, and only on the listed port', async () => {
    const gitHttp = await startGitHttpServer();
    cleanups.push(() => gitHttp.close());
    const repoUrl = await gitHttp.createSeededRepo('team-docs', { 'index.md': '# Team\n' });
    vi.stubEnv(SETTING, '127.0.0.1:1');
    expect((await createSpace(repoUrl)).statusCode).toBe(400);
    vi.stubEnv(SETTING, `git.acme.example, ${new URL(repoUrl).host}`);
    expect((await createSpace(repoUrl)).statusCode).toBe(201);
    expect((await branches(repoUrl)).json()).toMatchObject({ branches: ['main'] });
  }, 60_000);

  it('a cloud metadata address stays refused when it is listed', async () => {
    vi.stubEnv(SETTING, '169.254.169.254, meta.acme.example');
    dns.answers.set('meta.acme.example', '169.254.169.254');
    await expect(git.isEmptyRemote('http://169.254.169.254/x.git')).rejects.toThrow('cloud metadata');
    await expect(git.isEmptyRemote('http://meta.acme.example/x.git')).rejects.toThrow('cloud metadata');
  });

  it('a repository host cannot redirect git to another host when no token is used', async () => {
    const internal = await stub();
    const outside = await stub((req, res) => void res.writeHead(302, { location: `http://localhost:${internal.port}${req.url}` }).end());
    vi.stubEnv(SETTING, outside.host);
    expect((await branches(`http://${outside.host}/repo.git`)).statusCode).toBe(400);
    expect(outside.hits).toHaveLength(1);
    expect(internal.hits).toEqual([]);
  }, 30_000);

  it('a space whose remote now is on a private address neither syncs nor fetches a missing blob, and its history stays readable', async () => {
    const internal = await stub();
    const dir = path.join(tmp, 'stored');
    const sh = async (...args: string[]) => (await run('git', ['-C', dir, '-c', 'user.name=t', '-c', 'user.email=t@acme.example', ...args])).stdout.trim();
    await run('git', ['init', '-q', '-b', 'main', dir]);
    await fs.writeFile(path.join(dir, 'page.md'), 'first\n');
    await sh('add', '-A');
    await sh('commit', '-q', '-m', 'first');
    const blob = await sh('rev-parse', 'HEAD:page.md');
    const old = await sh('rev-parse', 'HEAD');
    await fs.writeFile(path.join(dir, 'page.md'), 'second\n');
    await sh('commit', '-q', '-am', 'second');
    await sh('remote', 'add', 'origin', `http://${internal.host}/x.git`);
    // A partial clone (clone() uses --filter=blob:none) whose old blob was never fetched.
    await sh('config', 'remote.origin.promisor', 'true');
    await sh('config', 'extensions.partialClone', 'origin');
    await sh('config', 'core.repositoryFormatVersion', '1');
    await fs.rm(path.join(dir, '.git/objects', blob.slice(0, 2), blob.slice(2)));

    await expect(git.fetch(dir, 'main')).rejects.toThrow(SETTING);
    await expect(git.push(dir, 'main')).rejects.toThrow(SETTING);
    await expect(git.checkPushToken(dir, '/bin/false', 'x')).rejects.toThrow(SETTING);
    await expect(git.resetToRemote(dir, 'main')).rejects.toThrow(SETTING);
    await expect(git.showFileAt(dir, old, 'page.md')).rejects.toThrow(SETTING);
    expect(internal.hits).toEqual([]);
    expect(await git.showFileAt(dir, 'HEAD', 'page.md')).toBe('second\n');
    expect(await git.fileHistory(dir, 'page.md')).toHaveLength(2);

    // Control: with the host listed the missing blob is asked for.
    vi.stubEnv(SETTING, internal.host);
    await expect(git.showFileAt(dir, old, 'page.md')).rejects.toThrow();
    expect(internal.hits.length).toBeGreaterThan(0);

    // A command that names no remote does not fetch, also when the host is listed: the one of server/cluster/lateWrite.ts for example.
    internal.hits.length = 0;
    await expect(runGitBytes(dir, ['cat-file', 'blob', blob])).rejects.toThrow();
    await expect(runGitBytes(dir, ['show', `${old}:page.md`])).rejects.toThrow();
    expect(internal.hits).toEqual([]);
  }, 30_000);

  it('a partial clone reads what it has without asking for an address, and fetches an old version when it is needed', async () => {
    const config = path.join(tmp, 'server-config');
    await fs.writeFile(config, '[uploadpack]\n\tallowFilter = true\n\tallowAnySHA1InWant = true\n[user]\n\tname = t\n\temail = t@acme.example\n');
    vi.stubEnv('GIT_CONFIG_GLOBAL', config);
    const gitHttp = await startGitHttpServer();
    cleanups.push(() => gitHttp.close());
    const repoUrl = (await gitHttp.createSeededRepo('versions', { 'page.md': 'first\n', 'other.md': 'other\n' })).replace('127.0.0.1', 'localhost');
    const author = path.join(tmp, 'author');
    await run('git', ['clone', '-q', repoUrl, author]);
    await fs.writeFile(path.join(author, 'page.md'), 'second\n');
    await run('git', ['-C', author, 'commit', '-q', '-am', 'second']);
    await run('git', ['-C', author, 'push', '-q', 'origin', 'HEAD:main']);

    vi.stubEnv(SETTING, 'localhost');
    const dir = path.join(tmp, 'partial');
    await git.clone(repoUrl, dir, 'main');
    dns.asked.length = 0;
    const history = await git.fileHistory(dir, 'page.md');
    expect(history).toHaveLength(2);
    expect(await git.showFileAt(dir, 'HEAD', 'page.md')).toBe('second\n');
    await expect(git.showFileAt(dir, 'HEAD', 'missing.md')).rejects.toThrow('does not exist');
    expect(await git.filesChangedBetween(dir, history[1].sha, 'HEAD')).toEqual(['page.md']);
    expect(dns.asked).toEqual([]);
    expect(await git.fileSizeAt(dir, history[1].sha, 'page.md')).toBe(6);
    expect(await git.showFileAt(dir, history[1].sha, 'page.md')).toBe('first\n');
    expect(dns.asked).toEqual(['localhost']);
  }, 60_000);

  it('the repository list is not requested from a private host saved with a credential, and is from a listed one', async () => {
    const internal = await stub((_req, res) => void res.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify([{ name: 'inventory', http_url_to_repo: 'https://git.acme.example/inventory.git', default_branch: null, description: null }])));
    await saveCredential(internal.host);
    const refused = await repos(internal.host);
    expect(refused.statusCode).toBe(400);
    expect(refused.body).toContain(SETTING);
    expect(internal.hits).toEqual([]);
    vi.stubEnv(SETTING, internal.host);
    expect((await repos(internal.host)).json()).toMatchObject({ repos: [{ name: 'inventory' }] });
  });

  it('the repository list does not follow a redirect to another host', async () => {
    const internal = await stub((_req, res) => void res.writeHead(200, { 'content-type': 'application/json' }).end('[]'));
    const outside = await stub((_req, res) => void res.writeHead(302, { location: `http://localhost:${internal.port}/admin/any/path?q=1` }).end());
    vi.stubEnv(SETTING, outside.host);
    await saveCredential(outside.host);
    await repos(outside.host);
    expect(outside.hits).toHaveLength(1);
    expect(internal.hits).toEqual([]);
  });

  it('a path saved as part of the host does not choose what is requested', async () => {
    let connections = 0;
    const listener = net.createServer((socket) => { connections += 1; socket.destroy(); });
    await new Promise<void>((resolve) => listener.listen(0, '127.0.0.1', resolve));
    cleanups.push(() => new Promise((resolve) => { listener.close(() => resolve()); }));
    const host = `127.0.0.1:${(listener.address() as net.AddressInfo).port}`;
    vi.stubEnv(SETTING, host);
    await expect(gitProviders.listRepos(`${host}/chosen/path?x=`, 'gitlab', 't')).rejects.toMatchObject({ code: 'git_provider_unreachable' });
    expect(connections).toBe(0);
    await expect(gitProviders.listRepos(host, 'gitlab', 't')).rejects.toMatchObject({ code: 'git_provider_unreachable' });
    expect(connections).toBe(1);
  });
});
