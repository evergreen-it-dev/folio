/**
 * GHSA-f4q8 B (owner decision): restricted pages never go to git. They stay on the Folio server (file on disk + database),
 * are never committed and never pushed; connecting a space to git is for an INSTANCE admin only and pushes one fresh root
 * commit of the filtered tree. Real git (a local bare remote, an independent clone, an http remote for the route) and real
 * PG, driven through the real performSync / resetSpaceToRemote / connect-git route.
 */
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { execFile } from 'node:child_process';
import * as fs from 'node:fs/promises';
import * as os from 'node:os';
import * as path from 'node:path';
import { promisify } from 'node:util';
import Fastify, { type FastifyInstance } from 'fastify';
import * as fastifyCookieModule from '@fastify/cookie';
import type { User } from '../shared/contracts.js';
import * as authStore from './auth/store.js';
import * as session from './auth/session.js';
import { query } from './db/pool.js';
import { setUpTestSchema, deleteTestSpace } from './db/testSchema.js';
import { HttpError } from './errors.js';
import * as git from './git.js';
import * as gitSync from './gitSync.js';
import * as pageAccess from './pageAccess.js';
import { registerRoutes } from './routes.js';
import * as storage from './storage.js';
import { startGitHttpServer, type GitHttpServer } from './testGitHttp.js';

git.__allowLocalRepoPathsForTests();
const run = promisify(execFile);
const ME = { name: 'Other', email: 'o@example.test' };

describe('restricted pages stay on the Folio server (GHSA-f4q8 B)', () => {
  let teardownSchema: () => Promise<void>;
  let admin: User;
  let spaceAdmin: User;
  let app: FastifyInstance;
  let gitHttp: GitHttpServer;
  const cleanup: string[] = [];
  const spaces: string[] = [];

  beforeAll(async () => {
    teardownSchema = await setUpTestSchema();
    gitHttp = await startGitHttpServer();
    const stamp = Date.now();
    admin = await authStore.createUser({ email: `rl-admin-${stamp}@example.test`, name: 'Admin', passwordHash: 'x', isAdmin: true });
    spaceAdmin = await authStore.createUser({ email: `rl-sadmin-${stamp}@example.test`, name: 'Space Admin', passwordHash: 'x', isAdmin: false });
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
  }, 60_000);

  afterAll(async () => {
    await app?.close();
    await gitSync.flushAllPendingSyncs();
    for (const s of spaces) await deleteTestSpace(s).catch(() => {});
    await teardownSchema();
    await gitHttp?.close();
    await Promise.all(cleanup.map((d) => fs.rm(d, { recursive: true, force: true }).catch(() => {})));
  });

  const cookieFor = async (user: User) => ({ cookie: `${session.SESSION_COOKIE_NAME}=${(await authStore.createSession(user.id)).token}` });
  const sh = async (cwd: string, ...args: string[]) => (await run('git', args, { cwd, maxBuffer: 64 * 1024 * 1024 })).stdout;

  /** What the remote holds, in every commit of every ref: path list and the full patch text. */
  async function remoteTree(bare: string): Promise<string[]> {
    return (await sh(bare, 'ls-tree', '-r', '--name-only', 'main')).split('\n').filter(Boolean);
  }
  const remoteEverything = (bare: string) => sh(bare, 'log', '-p', '--all', '--format=%H %P');

  async function connectedSpace(label: string) {
    const tag = `${Date.now()}-${Math.random().toString(36).slice(2, 7)}`;
    const bare = path.join(os.tmpdir(), `folio-rl-bare-${tag}.git`);
    const seed = path.join(os.tmpdir(), `folio-rl-seed-${tag}`);
    const other = path.join(os.tmpdir(), `folio-rl-other-${tag}`);
    cleanup.push(bare, seed, other);
    await run('git', ['init', '--bare', '-b', 'main', bare]);
    await fs.mkdir(seed, { recursive: true });
    await git.initWithCommit(seed, 'seed placeholder');
    await fs.writeFile(path.join(seed, 'index.md'), '---\nid: 01ARZ3NDEKTSV4RRFFQ69G5FA0\n---\n# Home\n', 'utf8');
    await git.commitAll(seed, 'seed', ME);
    await run('git', ['remote', 'add', 'origin', bare], { cwd: seed });
    await git.push(seed, 'main');
    const space = await storage.createSpaceFromRepo({ name: `${label} ${tag}`, repoUrl: bare, branch: 'main', rootPath: '', createdBy: null });
    spaces.push(space.slug);
    await storage.scanSpace(space.slug);
    await git.clone(bare, other, 'main');
    return { slug: space.slug, dir: storage.getRepoDir(space.slug), bare, other };
  }

  async function newPage(space: string, title: string, body: string, parentPath = '') {
    const meta = await storage.createPage({ space, parentPath, title, kind: 'doc' });
    await storage.writeDocBody(meta.id, body);
    return storage.requireEntry(meta.id);
  }
  const restrict = async (id: string) => pageAccess.setAccess(admin, await storage.requireEntry(id), 'restricted', []);
  const open = async (id: string) => pageAccess.setAccess(admin, await storage.requireEntry(id), 'space', []);
  const auditRows = (action: string, space: string) =>
    query<{ meta: Record<string, unknown> | null }>('SELECT meta FROM audit_log WHERE action = $1 AND target = $2', [action, space]);
  async function waitAudit(action: string, space: string) {
    for (let i = 0; i < 40; i++) {
      const rows = await auditRows(action, space);
      if (rows.length > 0) return rows;
      await new Promise((r) => setTimeout(r, 50));
    }
    return [];
  }

  it('1. connect-git: instance admin only, audited; the remote gets ONE root commit with no restricted page, child, sidecar or private attachment', async () => {
    const space = (await storage.createSpace(`RL connect ${Date.now()}`, admin.id)).slug;
    spaces.push(space);
    await authStore.setMembership(space, admin.id, 'admin');
    await authStore.setMembership(space, spaceAdmin.id, 'admin');
    const dir = storage.getRepoDir(space);
    await fs.mkdir(path.join(dir, 'assets'), { recursive: true });
    await fs.writeFile(path.join(dir, 'assets', 'only-secret.png'), Buffer.from('ONLY-SECRET-ATTACHMENT'));
    await fs.writeFile(path.join(dir, 'assets', 'shared.png'), Buffer.from('SHARED-ATTACHMENT'));
    const secret = await newPage(space, 'Secret', '# Secret\n\nSECRET-V1\n\n![a](assets/only-secret.png)\n![b](assets/shared.png)\n');
    await newPage(space, 'Open', '# Open\n\nopen body\n\n![b](assets/shared.png)\n');
    const child = await newPage(space, 'Child', '# Child\n\nCHILD-SECRET\n', 'secret');
    await storage.scanSpace(space);
    // a page property sidecar of the secret page
    await fs.mkdir(path.join(dir, '.folio'), { recursive: true });
    await fs.writeFile(path.join(dir, '.folio', 'secret.md.props.yaml'), 'status: SIDECAR-SECRET\n');
    // history: an earlier version of the secret page is committed before it is restricted
    await gitSync.commitNow(space, 'v1', { name: 'T', email: 't@example.test' });
    await storage.writeDocBody(secret.id, '# Secret\n\nSECRET-V2\n\n![a](assets/only-secret.png)\n![b](assets/shared.png)\n');
    await gitSync.commitNow(space, 'v2', { name: 'T', email: 't@example.test' });
    await restrict(secret.id);

    const remote = await gitHttp.createEmptyRepo(`rl-connect-${Date.now()}`);
    const post = async (user: User) =>
      app.inject({ method: 'POST', url: `/api/spaces/${space}/connect-git`, payload: { repoUrl: remote, branch: 'main' }, headers: await cookieFor(user) });
    expect((await post(spaceAdmin)).statusCode).toBe(403); // space admin, not instance admin
    const res = await post(admin);
    expect(res.statusCode, res.body).toBe(200);

    const rows = await waitAudit('space.git_connected', space);
    expect(rows).toHaveLength(1);
    expect(rows[0].meta).toMatchObject({ host: expect.stringContaining('127.0.0.1'), restrictedPages: 2 });

    const clone = path.join(os.tmpdir(), `folio-rl-clone-${Date.now()}`);
    cleanup.push(clone);
    await run('git', ['clone', '-q', remote, clone]);
    expect((await sh(clone, 'rev-list', '--count', '--all')).trim()).toBe('1');
    expect((await sh(clone, 'log', '--format=%P')).trim()).toBe(''); // no parent
    const tree = (await sh(clone, 'ls-tree', '-r', '--name-only', 'HEAD')).split('\n').filter(Boolean);
    expect(tree).toContain('open.md');
    expect(tree).toContain('assets/shared.png');
    expect(tree).not.toContain('secret.md');
    expect(tree.some((p) => p.startsWith('secret/'))).toBe(false);
    expect(tree).not.toContain('assets/only-secret.png');
    expect(tree.some((p) => p.includes('props.yaml'))).toBe(false);
    const everything = await sh(clone, 'log', '-p', '--all');
    for (const needle of ['SECRET-V1', 'SECRET-V2', 'CHILD-SECRET', 'SIDECAR-SECRET', 'ONLY-SECRET-ATTACHMENT']) expect(everything).not.toContain(needle);
    // local: everything still there, history kept in the private ref
    expect(await fs.readFile(secret.absPath, 'utf8')).toContain('SECRET-V2');
    expect(await fs.readFile(child.absPath, 'utf8')).toContain('CHILD-SECRET');
    expect((await sh(dir, 'log', '--format=%s', 'refs/folio/pre-connect')).split('\n')).toContain('v1');
  });

  it('2+3. restricting an open page removes it from the remote at the next sync (child too); the file stays; opening it brings it back', async () => {
    const s = await connectedSpace('RL toggle');
    const page = await newPage(s.slug, 'Toggle', '# Toggle\n\nTOGGLE-BODY\n');
    const child = await newPage(s.slug, 'Toggle child', '# Child\n\nTOGGLE-CHILD\n', 'toggle');
    expect((await gitSync.performSync(s.slug)).status).toBe('clean');
    expect(await remoteTree(s.bare)).toEqual(expect.arrayContaining(['toggle.md', 'toggle/toggle-child.md']));

    await restrict(page.id);
    expect((await gitSync.performSync(s.slug)).status).toBe('clean');
    const tree = await remoteTree(s.bare);
    expect(tree).not.toContain('toggle.md');
    expect(tree).not.toContain('toggle/toggle-child.md'); // inherits
    expect(await fs.readFile(page.absPath, 'utf8')).toContain('TOGGLE-BODY');
    expect(await fs.readFile(child.absPath, 'utf8')).toContain('TOGGLE-CHILD');
    expect((await storage.getEntry(page.id))?.relPath).toBe('toggle.md');

    // a new child under the restricted page, a new edit: still never pushed
    await newPage(s.slug, 'Late child', '# Late\n\nLATE-CHILD-SECRET\n', 'toggle');
    await storage.writeDocBody(page.id, '# Toggle\n\nEDITED-SECRET\n');
    expect((await gitSync.performSync(s.slug)).status).toBe('clean');
    expect(await remoteTree(s.bare)).not.toContain('toggle/late-child.md');
    const text = await remoteEverything(s.bare);
    expect(text).not.toContain('EDITED-SECRET');
    expect(text).not.toContain('LATE-CHILD-SECRET');

    await open(page.id);
    expect((await gitSync.performSync(s.slug)).status).toBe('clean');
    expect(await remoteTree(s.bare)).toEqual(expect.arrayContaining(['toggle.md', 'toggle/toggle-child.md', 'toggle/late-child.md']));
  });

  it('4. a remote file at the path of a restricted page: the file takes the path, the restricted page is renamed (same id), audited', async () => {
    const s = await connectedSpace('RL collide');
    const page = await newPage(s.slug, 'Collide', '# Collide\n\nLOCAL-RESTRICTED-BODY\n');
    await restrict(page.id);
    expect((await gitSync.performSync(s.slug)).status).toBe('clean');
    expect(await remoteTree(s.bare)).not.toContain('collide.md');

    await fs.writeFile(path.join(s.other, 'collide.md'), '# Incoming\n\nINCOMING-FROM-GIT\n', 'utf8');
    await git.commitAll(s.other, 'incoming', ME);
    await git.push(s.other, 'main');

    const result = await gitSync.performSync(s.slug);
    expect(result.status, result.lastError ?? '').toBe('clean');
    expect(await fs.readFile(path.join(s.dir, 'collide.md'), 'utf8')).toContain('INCOMING-FROM-GIT');
    const entry = await storage.requireEntry(page.id); // same id, new path
    expect(entry.relPath).not.toBe('collide.md');
    expect(await fs.readFile(entry.absPath, 'utf8')).toContain('LOCAL-RESTRICTED-BODY');
    expect(await query('SELECT 1 FROM page_access WHERE page_id = $1', [page.id])).toHaveLength(1);
    const rows = await waitAudit('git.restricted_renamed', s.slug);
    expect(rows[0]?.meta).toMatchObject({ pageId: page.id, from: 'collide.md' });
    expect(await remoteTree(s.bare)).toContain('collide.md');
    expect(await remoteTree(s.bare)).not.toContain(entry.relPath);
    expect(await remoteEverything(s.bare)).not.toContain('LOCAL-RESTRICTED-BODY');
    expect((await gitSync.performSync(s.slug)).status).toBe('clean');
    expect(await fs.readFile((await storage.requireEntry(page.id)).absPath, 'utf8')).toContain('LOCAL-RESTRICTED-BODY');
  });

  it('4b. a set-aside copy that a failed sync left behind is never overwritten by the next one', async () => {
    const s = await connectedSpace('RL held');
    const page = await newPage(s.slug, 'Kept', '# Kept\n\nNEWER-LOCAL\n');
    await restrict(page.id);
    const first = await newPage(s.slug, 'Earlier', '# Earlier\n\nEARLIER-LOCAL\n');
    await restrict(first.id);
    expect((await gitSync.performSync(s.slug)).status).toBe('clean');
    const held = path.join(await git.heldRootFor(s.dir), 'kept.md');
    await fs.mkdir(path.dirname(held), { recursive: true });
    await fs.writeFile(held, 'ONLY-COPY');
    await fs.writeFile(path.join(s.other, 'kept.md'), '# Incoming\n');
    await fs.writeFile(path.join(s.other, 'earlier.md'), '# Incoming\n');
    await git.commitAll(s.other, 'incoming', ME);
    await git.push(s.other, 'main');
    const result = await gitSync.performSync(s.slug).catch((err: Error) => ({ status: 'error', lastError: err.message }));
    expect(result.status).toBe('error');
    expect(await fs.readFile(held, 'utf8')).toBe('ONLY-COPY');
    expect(await fs.readFile(path.join(s.dir, 'kept.md'), 'utf8')).toContain('NEWER-LOCAL');
    expect(await fs.readFile(path.join(s.dir, 'earlier.md'), 'utf8')).toContain('EARLIER-LOCAL'); // nothing was moved
  });

  it('5. the remote edits the path of a page that became restricted: nothing restricted is pushed, the local file is untouched', async () => {
    const s = await connectedSpace('RL remote edit');
    const page = await newPage(s.slug, 'Edited', '# Edited\n\nORIGINAL-OPEN-TEXT\n');
    expect((await gitSync.performSync(s.slug)).status).toBe('clean');
    await git.fetch(s.other);
    await run('git', ['merge', '-q', 'origin/main'], { cwd: s.other });

    await restrict(page.id);
    await storage.writeDocBody(page.id, '# Edited\n\nLOCAL-RESTRICTED-EDIT\n');
    const local = await fs.readFile(page.absPath, 'utf8');
    await fs.writeFile(path.join(s.other, 'edited.md'), (await fs.readFile(path.join(s.other, 'edited.md'), 'utf8')) + '\nREMOTE-EDIT\n', 'utf8');
    await git.commitAll(s.other, 'remote edit', ME);
    await git.push(s.other, 'main');

    const result = await gitSync.performSync(s.slug);
    expect(result.status, result.lastError ?? '').toBe('clean');
    expect(await fs.readFile(page.absPath, 'utf8')).toBe(local);
    expect(await remoteTree(s.bare)).not.toContain('edited.md');
    expect(await remoteEverything(s.bare)).not.toContain('LOCAL-RESTRICTED-EDIT');
    // and again: stable
    expect((await gitSync.performSync(s.slug)).status).toBe('clean');
    expect(await fs.readFile(page.absPath, 'utf8')).toBe(local);
  });

  it('6. reset to remote keeps restricted files on disk', async () => {
    const s = await connectedSpace('RL reset');
    const page = await newPage(s.slug, 'Reset', '# Reset\n\nRESET-RESTRICTED\n');
    await restrict(page.id);
    expect((await gitSync.performSync(s.slug)).status).toBe('clean');
    await fs.writeFile(path.join(s.other, 'other.md'), '# Other\n', 'utf8');
    await git.commitAll(s.other, 'other', ME);
    await git.push(s.other, 'main');

    const result = await gitSync.resetSpaceToRemote(s.slug);
    expect(result.status, result.lastError ?? '').toBe('clean');
    expect(await fs.readFile(page.absPath, 'utf8')).toContain('RESET-RESTRICTED');
    expect(await fs.readFile(path.join(s.dir, 'other.md'), 'utf8')).toContain('Other');
  });

  it('7. a restricted page on the scan-ignore list (rule without an index row) is not committed', async () => {
    const s = await connectedSpace('RL ignored');
    const page = await newPage(s.slug, 'Hidden', '# Hidden\n\nIGNORED-RESTRICTED\n');
    await restrict(page.id);
    await query('UPDATE spaces SET scan_ignore = $2 WHERE slug = $1', [s.slug, [page.relPath]]);
    await storage.scanSpace(s.slug);
    expect(await storage.getEntry(page.id)).toBeUndefined();
    expect((await gitSync.performSync(s.slug)).status).toBe('clean');
    expect(await remoteTree(s.bare)).not.toContain(page.relPath);
    expect(await remoteEverything(s.bare)).not.toContain('IGNORED-RESTRICTED');
    expect(await fs.readFile(page.absPath, 'utf8')).toContain('IGNORED-RESTRICTED');
  });

  it('8. push guard: a restricted path tracked anyway is refused by the check and cleaned out by push()', async () => {
    const s = await connectedSpace('RL guard');
    const page = await newPage(s.slug, 'Guarded', '# Guarded\n\nGUARDED-SECRET\n');
    await restrict(page.id);
    // simulate a bug: the file is force-added and committed by hand
    await sh(s.dir, 'add', '-f', '--', 'guarded.md');
    await sh(s.dir, '-c', 'user.name=T', '-c', 'user.email=t@example.test', 'commit', '-q', '-m', 'oops');
    const set = { files: new Set(['guarded.md']), prefixes: ['guarded/'] };
    await expect(git.assertNothingRestrictedPushed(s.dir, 'main', set)).rejects.toThrow(/restricted page/);

    await git.push(s.dir, 'main');
    expect(await remoteTree(s.bare)).not.toContain('guarded.md');
    expect(await remoteEverything(s.bare)).not.toContain('GUARDED-SECRET');
    expect(await fs.readFile(page.absPath, 'utf8')).toContain('GUARDED-SECRET');
  });

  it('9. a file only a restricted page names by ![[wikilink]] is not committed; one an open page shows too is', async () => {
    const s = await connectedSpace('RL wikilink');
    await fs.mkdir(path.join(s.dir, 'assets'), { recursive: true });
    await fs.writeFile(path.join(s.dir, 'assets', 'wiki-only.png'), 'WIKI-ONLY-ATTACHMENT');
    await fs.writeFile(path.join(s.dir, 'assets', 'wiki-both.png'), 'WIKI-BOTH-ATTACHMENT');
    await fs.writeFile(path.join(s.dir, 'assets', 'wiki-ignored.png'), 'WIKI-IGNORED-ATTACHMENT');
    const page = await newPage(s.slug, 'Closed', '# Closed\n\n![[wiki-only.png]] ![[wiki-both.png]]\n');
    const ignored = await newPage(s.slug, 'Ignored', '# Ignored\n\n![[wiki-ignored.png]]\n');
    await newPage(s.slug, 'Shown', '# Shown\n\n![[wiki-both.png]]\n');
    await restrict(page.id);
    await restrict(ignored.id);
    await query('UPDATE spaces SET scan_ignore = $2 WHERE slug = $1', [s.slug, [ignored.relPath]]); // out of the index, its rule stays
    await storage.scanSpace(s.slug);
    expect(await storage.getEntry(ignored.id)).toBeUndefined();
    expect((await gitSync.performSync(s.slug)).status).toBe('clean');
    const tree = await remoteTree(s.bare);
    expect(tree).toContain('assets/wiki-both.png');
    expect(tree).not.toContain('assets/wiki-only.png');
    expect(tree).not.toContain('assets/wiki-ignored.png');
    expect(await remoteEverything(s.bare)).not.toMatch(/WIKI-(ONLY|IGNORED)-ATTACHMENT/);
    expect(await fs.readFile(path.join(s.dir, 'assets', 'wiki-only.png'), 'utf8')).toBe('WIKI-ONLY-ATTACHMENT');
  });
});
