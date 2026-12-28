/**
 * Spaces with a real git remote behind the real routes, for tests of the git sync: the protected routes and `/files` as
 * server/index.ts mounts them, local bare repositories as remotes, and a clone per pusher. Like testGitHttp.ts, nothing
 * under server/ imports it outside tests.
 */
import { execFile } from 'node:child_process';
import * as fs from 'node:fs/promises';
import * as os from 'node:os';
import * as path from 'node:path';
import { promisify } from 'node:util';
import Fastify from 'fastify';
import * as fastifyCookieModule from '@fastify/cookie';
import * as fastifyMultipartModule from '@fastify/multipart';
import type { User } from '../shared/contracts.js';
import * as authStore from './auth/store.js';
import * as session from './auth/session.js';
import { deleteTestSpace, setUpTestSchema } from './db/testSchema.js';
import { HttpError } from './errors.js';
import { registerFileRoutes } from './fileAccess.js';
import * as git from './git.js';
import * as gitSync from './gitSync.js';
import { registerProtectedRoutes } from './protectedRoutes.js';
import * as storage from './storage.js';
import { startGitHttpServer, type GitHttpServer } from './testGitHttp.js';
import { __setTrashRootForTests } from './trash/paths.js';

const run = promisify(execFile);
type Method = 'GET' | 'POST' | 'PUT' | 'DELETE';

export type GitSpaceApp = Awaited<ReturnType<typeof startGitSpaceApp>>;

export async function startGitSpaceApp() {
  git.__allowLocalRepoPathsForTests();
  const dropSchema = await setUpTestSchema();
  const tmp = await fs.mkdtemp(path.join(os.tmpdir(), 'folio-git-space-'));
  await fs.mkdir(storage.REPOS_DIR, { recursive: true }); // a fresh checkout has no data/ yet
  const trashRoot = await fs.mkdtemp(path.join(path.dirname(storage.REPOS_DIR), '.trash-test-'));
  __setTrashRootForTests(trashRoot);
  const spaces: string[] = [];
  const cookies = new Map<string, string>();
  let seq = 0;
  let http: GitHttpServer | undefined;
  const tag = () => `${Date.now()}-${process.pid}-${(seq += 1)}`;

  const app = Fastify();
  app.decorateRequest('authUser', null);
  app.setErrorHandler((err, _request, reply) => {
    if (err instanceof HttpError) return reply.status(err.status).send({ error: err.message });
    return reply.status(500).send({ error: err instanceof Error ? err.message : 'internal error' });
  });
  await app.register(fastifyCookieModule.default);
  await app.register(fastifyMultipartModule.default);
  await app.register(registerFileRoutes);
  await app.register(async (scope) => registerProtectedRoutes(scope));
  await app.ready();

  async function user(name: string, isAdmin = false): Promise<User> {
    const made = await authStore.createUser({ email: `${name.toLowerCase()}-${tag()}@example.test`, name, passwordHash: 'x', isAdmin });
    cookies.set(made.id, `${session.SESSION_COOKIE_NAME}=${(await authStore.createSession(made.id)).token}`);
    return made;
  }

  const call = (who: User, method: Method, url: string, payload?: object) =>
    app.inject({ method, url, headers: { cookie: cookies.get(who.id)! }, ...(payload ? { payload } : {}) });

  /** `call` that has to succeed; the parsed body. */
  async function ok<T = Record<string, never>>(who: User, method: Method, url: string, payload?: object): Promise<T> {
    const res = await call(who, method, url, payload);
    if (res.statusCode >= 300) throw new Error(`${method} ${url}: ${res.statusCode} ${res.body}`);
    return res.json() as T;
  }

  const sh = async (cwd: string, args: string[], env: NodeJS.ProcessEnv = {}) =>
    (await run('git', args, { cwd, maxBuffer: 64 * 1024 * 1024, env: { ...process.env, ...env } })).stdout;

  /** A bare repository on `main` holding `files`, and an ordinary clone of it: what somebody who can push has. */
  async function remote(files: Record<string, string | Buffer>) {
    const dir = path.join(tmp, tag());
    const bare = path.join(dir, 'remote.git');
    const clone = path.join(dir, 'clone');
    await fs.mkdir(dir);
    await sh(dir, ['init', '-q', '--bare', '-b', 'main', bare]);
    await fs.mkdir(path.join(bare, 'hooks'), { recursive: true }); // a Git template may have none
    await sh(dir, ['clone', '-q', bare, clone]);
    await sh(clone, ['config', 'user.name', 'Pusher']);
    await sh(clone, ['config', 'user.email', 'pusher@example.test']);
    /** Takes the remote's `main`, applies `edit`, commits and pushes. */
    const push = async (edit: () => Promise<unknown>, to = 'main', env: NodeJS.ProcessEnv = {}) => {
      if ((await sh(bare, ['for-each-ref', 'refs/heads/main'])).trim()) {
        await sh(clone, ['fetch', '-q', 'origin']);
        await sh(clone, ['reset', '-q', '--hard', 'refs/remotes/origin/main']);
      }
      await edit();
      await sh(clone, ['add', '-A', '-f']);
      await sh(clone, ['commit', '-q', '-m', 'pushed']);
      await sh(clone, ['push', '-q', 'origin', `HEAD:refs/heads/${to}`], env);
    };
    if (Object.keys(files).length > 0) {
      await push(async () => {
        for (const [rel, content] of Object.entries(files)) {
          await fs.mkdir(path.dirname(path.join(clone, rel)), { recursive: true });
          await fs.writeFile(path.join(clone, rel), content);
        }
      });
    }
    return {
      bare,
      clone,
      push,
      tree: async () => (await sh(bare, ['ls-tree', '-r', '--name-only', 'main'])).split('\n').filter(Boolean),
      /** Every object anybody with read access to the repository can fetch. */
      objects: () => sh(bare, ['cat-file', '--batch-all-objects', '--batch']),
    };
  }

  /** A space cloned from `remote(files)`, scanned, with `members` in it. */
  async function clonedSpace(files: Record<string, string | Buffer>, members: Array<[User, 'viewer' | 'editor' | 'admin']>) {
    const origin = await remote(files);
    const { slug } = await storage.createSpaceFromRepo({ name: `Cloned ${tag()}`, repoUrl: origin.bare, branch: 'main', rootPath: '', createdBy: null });
    spaces.push(slug);
    await storage.scanSpace(slug);
    for (const [member, role] of members) await authStore.setMembership(slug, member.id, role);
    return { slug, dir: storage.getRepoDir(slug), ...origin };
  }

  /** What any signed-in person can do alone: a space made over the API from a repository of their own. */
  async function ownRepositorySpace(who: User, files: Record<string, string>) {
    http ??= await startGitHttpServer();
    const name = tag();
    const repoUrl = await http.createSeededRepo(name, files);
    const { slug } = await ok<{ slug: string }>(who, 'POST', '/api/spaces', { name: `Own ${name}`, repoUrl, branch: 'main' });
    spaces.push(slug);
    const clone = path.join(tmp, name);
    await sh(tmp, ['clone', '-q', repoUrl, clone]);
    const push = async () => {
      await sh(clone, ['add', '-A']);
      await sh(clone, ['-c', 'user.name=Pusher', '-c', 'user.email=pusher@example.test', 'commit', '-q', '-m', 'pushed']);
      await sh(clone, ['push', '-q', 'origin', 'HEAD:refs/heads/main']);
    };
    return { slug, dir: storage.getRepoDir(slug), clone, push };
  }

  /** A native space without a remote. */
  async function localSpace(owner: User, members: Array<[User, 'viewer' | 'editor' | 'admin']> = []) {
    const { slug } = await storage.createSpace(`Local ${tag()}`, owner.id);
    spaces.push(slug);
    await authStore.setMembership(slug, owner.id, 'admin');
    for (const [member, role] of members) await authStore.setMembership(slug, member.id, role);
    return { slug, dir: storage.getRepoDir(slug) };
  }

  const newDoc = async (who: User, space: string, title: string, markdown: string, extra: object = {}) => {
    const page = await ok<{ id: string; path: string }>(who, 'POST', '/api/pages', { space, parentPath: '', title, kind: 'doc', ...extra });
    await ok(who, 'PUT', `/api/pages/${page.id}`, { markdown });
    return page;
  };
  /** "Sync now", as the person who presses it. */
  const sync = async (who: User, space: string) =>
    (await ok<{ git: { status: string; lastError: string | null } }>(who, 'POST', `/api/spaces/${space}/sync`)).git;
  const pageAt = async (space: string, relPath: string): Promise<string> => {
    const id = await storage.getEntryIdByExactPath(space, relPath);
    if (!id) throw new Error(`no page at ${relPath}`);
    return id;
  };

  async function close(): Promise<void> {
    await gitSync.flushAllPendingSyncs({ commitOnly: true });
    await app.close();
    await http?.close();
    for (const slug of spaces) await deleteTestSpace(slug);
    __setTrashRootForTests(null);
    await fs.rm(trashRoot, { recursive: true, force: true });
    await fs.rm(tmp, { recursive: true, force: true });
    await dropSchema();
  }

  return { app, tmp, spaces, tag, user, call, ok, sh, remote, clonedSpace, ownRepositorySpace, localSpace, newDoc, sync, pageAt, close };
}
