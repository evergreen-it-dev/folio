/**
 * A push that lands on the path of a restricted file (server/gitRestricted.ts, settleCollisions): the restricted bytes
 * never reach the remote and are never readable by somebody shut out of the page, whatever fails in between. Real git
 * (a bare remote and the pusher's clone), real PG, the real performSync and the real /files route.
 */
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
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
import * as redis from './db/redis.js';
import { setUpTestSchema, deleteTestSpace } from './db/testSchema.js';
import * as lateWrite from './cluster/lateWrite.js';
import * as collab from './collab.js';
import { convertCanvasPage } from './canvasToBoard.js';
import { userViewer } from './accessSql.js';
import * as trash from './trash/service.js';
import { HttpError } from './errors.js';
import { registerFileRoutes } from './fileAccess.js';
import * as git from './git.js';
import { readyToScan } from './gitRestricted.js';
import * as fileOwners from './fileOwners.js';
import * as gitSync from './gitSync.js';
import * as pageAccess from './pageAccess.js';
import * as storage from './storage.js';

git.__allowLocalRepoPathsForTests();
const run = promisify(execFile);
const ME = { name: 'Other', email: 'o@example.test' };

describe('a pushed file at the path of a restricted file', () => {
  let teardownSchema: () => Promise<void>;
  let owner: User;
  let member: User;
  let app: FastifyInstance;
  const cleanup: string[] = [];
  const spaces: string[] = [];

  beforeAll(async () => {
    teardownSchema = await setUpTestSchema();
    const stamp = Date.now();
    owner = await authStore.createUser({ email: `rc-owner-${stamp}@example.test`, name: 'Owner', passwordHash: 'x', isAdmin: false });
    member = await authStore.createUser({ email: `rc-member-${stamp}@example.test`, name: 'Member', passwordHash: 'x', isAdmin: false });
    app = Fastify();
    app.decorateRequest('authUser', null);
    app.setErrorHandler((err, _request, reply) => {
      if (err instanceof HttpError) return reply.status(err.status).send({ error: err.message });
      return reply.status(500).send({ error: err instanceof Error ? err.message : 'internal error' });
    });
    await app.register(fastifyCookieModule.default);
    await app.register(registerFileRoutes);
    await app.ready();
  }, 60_000);

  afterAll(async () => {
    await app?.close();
    await gitSync.flushAllPendingSyncs();
    for (const s of spaces) await deleteTestSpace(s).catch(() => {});
    await teardownSchema();
    await Promise.all(cleanup.map((d) => fs.rm(d, { recursive: true, force: true }).catch(() => {})));
  });

  const sh = async (cwd: string, ...args: string[]) => (await run('git', args, { cwd, maxBuffer: 64 * 1024 * 1024 })).stdout;
  /** Every object the remote holds, reachable or not. */
  const remoteObjects = (bare: string) => sh(bare, 'cat-file', '--batch-all-objects', '--batch');
  const remoteTree = async (bare: string) => (await sh(bare, 'ls-tree', '-r', '--name-only', 'main')).split('\n').filter(Boolean);

  async function connectedSpace(label: string) {
    const tag = `${Date.now()}-${Math.random().toString(36).slice(2, 7)}`;
    const bare = path.join(os.tmpdir(), `folio-rc-bare-${tag}.git`);
    const seed = path.join(os.tmpdir(), `folio-rc-seed-${tag}`);
    const other = path.join(os.tmpdir(), `folio-rc-other-${tag}`);
    cleanup.push(bare, seed, other);
    await run('git', ['init', '--bare', '-b', 'main', bare]);
    await fs.mkdir(seed, { recursive: true });
    await git.initWithCommit(seed, 'seed placeholder');
    await fs.writeFile(path.join(seed, 'home.md'), '---\nid: 01ARZ3NDEKTSV4RRFFQ69G5FA0\n---\n# Home\n', 'utf8');
    await git.commitAll(seed, 'seed', ME);
    await run('git', ['remote', 'add', 'origin', bare], { cwd: seed });
    await git.push(seed, 'main');
    const space = await storage.createSpaceFromRepo({ name: `${label} ${tag}`, repoUrl: bare, branch: 'main', rootPath: '', createdBy: null });
    spaces.push(space.slug);
    await authStore.setMembership(space.slug, owner.id, 'admin');
    await authStore.setMembership(space.slug, member.id, 'viewer');
    await storage.scanSpace(space.slug);
    await git.clone(bare, other, 'main');
    return { slug: space.slug, dir: storage.getRepoDir(space.slug), bare, other };
  }
  type Space = Awaited<ReturnType<typeof connectedSpace>>;

  async function write(root: string, rel: string, content: string) {
    await fs.mkdir(path.dirname(path.join(root, rel)), { recursive: true });
    await fs.writeFile(path.join(root, rel), content, 'utf8');
  }
  const read = (s: Space, rel: string) => fs.readFile(path.join(s.dir, rel), 'utf8');

  async function newPage(s: Space, title: string, body: string, parentPath = '', kind: 'doc' | 'board' = 'doc') {
    const meta = await storage.createPage({ space: s.slug, parentPath, title, kind });
    if (kind === 'doc') await storage.writeDocBody(meta.id, body);
    return storage.requireEntry(meta.id);
  }
  const restrict = async (id: string) => pageAccess.setAccess(owner, await storage.requireEntry(id), 'restricted', []);

  /** The pusher commits `files` on top of the remote and pushes. */
  async function push(s: Space, files: Record<string, string>) {
    await git.fetch(s.other, 'main');
    await sh(s.other, 'reset', '--hard', 'origin/main');
    for (const [rel, content] of Object.entries(files)) await write(s.other, rel, content);
    await sh(s.other, 'add', '-f', '-A');
    await sh(s.other, '-c', 'user.name=O', '-c', 'user.email=o@example.test', 'commit', '-q', '-m', 'pusher');
    await git.push(s.other, 'main');
  }
  async function sync(s: Space) {
    const result = await gitSync.performSync(s.slug);
    expect(result.status, result.lastError ?? '').toBe('clean');
  }

  async function get(user: User, s: Space, rel: string) {
    const { token } = await authStore.createSession(user.id);
    const url = `/files/${s.slug}/${rel.split('/').map(encodeURIComponent).join('/')}`;
    return app.inject({ method: 'GET', url, headers: { cookie: `${session.SESSION_COOKIE_NAME}=${token}` } });
  }

  async function treeFiles(dir: string, rel = ''): Promise<string[]> {
    const out: string[] = [];
    for (const e of await fs.readdir(path.join(dir, rel), { withFileTypes: true })) {
      if (e.name === '.git') continue;
      const r = rel ? `${rel}/${e.name}` : e.name;
      if (e.isDirectory()) out.push(...(await treeFiles(dir, r)));
      else if (e.isFile()) out.push(r); // a pushed symlink is never served
    }
    return out;
  }

  /** The secret is nowhere in the remote, and the member gets a 404 for every file of the tree that holds it. */
  async function expectSafe(s: Space, ...needles: string[]) {
    const objects = await remoteObjects(s.bare);
    const files = await treeFiles(s.dir);
    for (const needle of needles) {
      expect(objects, `${needle} reached the remote`).not.toContain(needle);
      for (const rel of files) {
        if (!(await read(s, rel)).includes(needle)) continue;
        expect((await get(member, s, rel)).statusCode, `${rel} is readable by the member`).toBe(404);
      }
    }
  }
  async function expectOwner(s: Space, rel: string, content: string) {
    const res = await get(owner, s, rel);
    expect(res.statusCode, rel).toBe(200);
    expect(res.body).toBe(content);
  }

  const audit = async (action: string, space: string) => {
    for (let i = 0; i < 40; i++) {
      const rows = await query<{ meta: Record<string, string> }>('SELECT meta FROM audit_log WHERE action = $1 AND target = $2', [action, space]);
      if (rows.length > 0) return rows.map((r) => r.meta);
      await new Promise((r) => setTimeout(r, 50));
    }
    return [];
  };

  /** A restricted page naming assets/secret.png in the given way, already synced. */
  async function secretSpace(label: string, body = '# Closed\n\n![s](assets/secret.png)\n') {
    const s = await connectedSpace(label);
    await write(s.dir, 'assets/secret.png', 'SECRET-ATTACHMENT');
    await storage.scanSpace(s.slug);
    const page = await newPage(s, 'Closed', body);
    await restrict(page.id);
    await sync(s);
    return { s, page };
  }

  async function attachmentStaysPrivate(label: string, body?: (slug: string) => string) {
    const s = await connectedSpace(label);
    await write(s.dir, 'assets/secret.png', 'SECRET-ATTACHMENT');
    await storage.scanSpace(s.slug);
    const text = body?.(s.slug) ?? '# Closed\n\n![s](assets/secret.png)\n';
    const page = await newPage(s, 'Closed', text);
    await restrict(page.id);
    await sync(s);
    await push(s, { 'assets/secret.png': 'DECOY-FROM-PUSHER' });
    await sync(s);
    await sync(s);
    await sync(s);
    await expectSafe(s, 'SECRET-ATTACHMENT');
    await expectOwner(s, 'assets/secret.png', 'SECRET-ATTACHMENT');
    expect(await fs.readFile((await storage.requireEntry(page.id)).absPath, 'utf8')).toContain('secret.png');
    return s;
  }

  it('the attachment keeps its path, stays closed and out of the remote; the pushed file is removed from the remote', async () => {
    const s = await attachmentStaysPrivate('RC markdown');
    expect(await remoteTree(s.bare)).not.toContain('assets/secret.png');
    const [kept] = await audit('git.restricted_kept', s.slug);
    expect(kept).toMatchObject({ path: 'assets/secret.png', author: 'O <o@example.test>', commit: expect.stringMatching(/^[0-9a-f]{40}$/) });
    expect(await sh(s.bare, 'show', '--name-status', '--format=', kept!.commit!)).toContain('assets/secret.png');
    // the commit that removes the pushed file says nothing about why
    expect((await sh(s.bare, 'log', '-1', '--format=%B', 'main')).trim()).toBe('folio:update');
    // the pushed bytes are not lost: the audit names their blob
    expect(await sh(s.dir, 'cat-file', 'blob', kept!.incoming!)).toBe('DECOY-FROM-PUSHER');
  }, 60_000);

  it('a by-name reference', async () => {
    await attachmentStaysPrivate('RC wikilink', () => '# Closed\n\n![[secret.png]]\n');
  }, 60_000);

  it('a /files URL and an HTML reference', async () => {
    await attachmentStaysPrivate('RC url', (slug) => `# Closed\n\n![s](/files/${slug}/assets/secret.png)\n`);
    await attachmentStaysPrivate('RC html', () => '# Closed\n\n<img src="assets/secret.png">\n');
  }, 90_000);

  it('a file two restricted pages name', async () => {
    const { s } = await secretSpace('RC two');
    const second = await newPage(s, 'Second', '# Second\n\n![s](assets/secret.png)\n');
    await restrict(second.id);
    await sync(s);
    await push(s, { 'assets/secret.png': 'DECOY-FROM-PUSHER' });
    await sync(s);
    await sync(s);
    await expectSafe(s, 'SECRET-ATTACHMENT');
    await expectOwner(s, 'assets/secret.png', 'SECRET-ATTACHMENT');
  }, 60_000);

  it('the collision happening twice', async () => {
    const { s } = await secretSpace('RC twice');
    for (const decoy of ['DECOY-ONE', 'DECOY-TWO']) {
      await push(s, { 'assets/secret.png': decoy });
      await sync(s);
      await sync(s);
      await expectSafe(s, 'SECRET-ATTACHMENT');
      await expectOwner(s, 'assets/secret.png', 'SECRET-ATTACHMENT');
    }
  }, 60_000);

  it('a failure in the middle: the file stays set aside, and the next sync finishes the job before committing', async () => {
    const { s } = await secretSpace('RC fail');
    await push(s, { 'assets/secret.png': 'DECOY-FROM-PUSHER' });
    const spy = vi.spyOn(lateWrite, 'renameRepoPath').mockRejectedValueOnce(new Error('disk says no'));
    const failed = await gitSync.performSync(s.slug);
    spy.mockRestore();
    expect(failed.status).toBe('error');
    await expectSafe(s, 'SECRET-ATTACHMENT');
    await sync(s);
    await sync(s);
    await expectSafe(s, 'SECRET-ATTACHMENT');
    await expectOwner(s, 'assets/secret.png', 'SECRET-ATTACHMENT');
  }, 60_000);

  it('a set-aside file that no restriction covers any more goes to quarantine, not into the tree', async () => {
    const s = await connectedSpace('RC quarantine');
    const page = await newPage(s, 'Parent', '# Parent\n');
    await restrict(page.id);
    await sync(s);
    // A page file set aside from a folder nothing restricts, with the pushed file already tracked at its path.
    await push(s, { 'loose.md': '# Pushed\n' });
    await sync(s);
    const heldRoot = await git.heldRootFor(s.dir);
    await write(heldRoot, 'loose.md', 'SECRET-LEFTOVER');
    await sync(s);
    await expectSafe(s, 'SECRET-LEFTOVER');
    expect(await read(s, 'loose.md')).toContain('Pushed');
    const [row] = await audit('git.restricted_quarantined', s.slug);
    expect(row).toMatchObject({ path: 'loose.md' });
    expect(await read(s, row!.quarantine!)).toBe('SECRET-LEFTOVER');
  }, 60_000);

  it('an ordinary collision is unchanged: the pushed file takes an open attachment', async () => {
    const s = await connectedSpace('RC ordinary');
    await write(s.dir, 'assets/open.png', 'OPEN-ATTACHMENT');
    await storage.scanSpace(s.slug);
    await newPage(s, 'Open', '# Open\n\n![o](assets/open.png)\n');
    await sync(s);
    await push(s, { 'assets/open.png': 'NEW-OPEN-ATTACHMENT' });
    await sync(s);
    expect(await read(s, 'assets/open.png')).toBe('NEW-OPEN-ATTACHMENT');
    expect((await get(member, s, 'assets/open.png')).body).toBe('NEW-OPEN-ATTACHMENT');
    expect(await remoteTree(s.bare)).toContain('assets/open.png');
  }, 60_000);

  /** Closed/ holds a child page, an image the restricted page shows from it, and properties. */
  async function folderSpace(label: string) {
    const s = await connectedSpace(label);
    const page = await newPage(s, 'Closed', '# Closed\n\nPAGE-SECRET\n\n![p](closed/pic.png)\n');
    await restrict(page.id);
    const child = await newPage(s, 'Child', '# Child\n\nCHILD-SECRET\n', 'closed');
    await write(s.dir, 'closed/pic.png', 'PIC-SECRET');
    await write(s.dir, '.folio/closed.md.props.yaml', 'status: SIDECAR-SECRET\n');
    await storage.scanSpace(s.slug);
    await sync(s);
    return { s, page, child };
  }
  const FOLDER_SECRETS = ['PAGE-SECRET', 'CHILD-SECRET', 'PIC-SECRET', 'SIDECAR-SECRET'];

  it('a restricted page with a child folder keeps its place: nothing in the folder opens up', async () => {
    const { s, page } = await folderSpace('RC folder');
    await push(s, { 'closed.md': '# Pushed\n' });
    await sync(s);
    await sync(s);
    await expectSafe(s, ...FOLDER_SECRETS);
    expect((await storage.requireEntry(page.id)).relPath).toBe('closed.md');
    await expectOwner(s, 'closed/pic.png', 'PIC-SECRET');
  }, 60_000);

  it('an open room of a page that kept its path is not handed the pushed file', async () => {
    const { s, page } = await folderSpace('RC room');
    const open = await newPage(s, 'Open', '# Open\n');
    await sync(s);
    const live = vi.spyOn(collab, 'liveRoomIds').mockReturnValue([page.id, open.id]);
    const applied = vi.spyOn(collab, 'reconcileLiveRoomAfterMerge').mockReturnValue(true);
    await push(s, { 'closed.md': '# Pushed\n', 'open.md': '# Open, pushed\n' });
    await sync(s);
    const ids = applied.mock.calls.map(([entry]) => entry.id);
    live.mockRestore();
    applied.mockRestore();
    expect(ids).toEqual([open.id]);
  }, 60_000);

  it('the page, its child, its image and its properties all collide at once', async () => {
    const { s, page, child } = await folderSpace('RC all');
    await push(s, { 'closed.md': '# Pushed\n', 'closed/child.md': '# Pushed child\n', 'closed/pic.png': 'DECOY', '.folio/closed.md.props.yaml': 'status: pushed\n' });
    await sync(s);
    await sync(s);
    await expectSafe(s, ...FOLDER_SECRETS);
    expect(await fs.readFile((await storage.requireEntry(page.id)).absPath, 'utf8')).toContain('PAGE-SECRET');
    expect(await fs.readFile((await storage.requireEntry(child.id)).absPath, 'utf8')).toContain('CHILD-SECRET');
    expect(await read(s, '.folio/closed.md.props.yaml')).toContain('SIDECAR-SECRET');
    await expectOwner(s, 'closed/pic.png', 'PIC-SECRET');
  }, 60_000);

  it('a restricted index page keeps its folder closed', async () => {
    const s = await connectedSpace('RC index');
    await write(s.dir, 'guide/index.md', '# Guide\n\nINDEX-SECRET\n');
    await write(s.dir, 'guide/child.md', '# Child\n\nGUIDE-CHILD-SECRET\n');
    await storage.scanSpace(s.slug);
    const id = (await storage.getEntryIdByExactPath(s.slug, 'guide/index.md'))!;
    await restrict(id);
    await sync(s);
    await push(s, { 'guide/index.md': '# Pushed\n' });
    await sync(s);
    await sync(s);
    await expectSafe(s, 'INDEX-SECRET', 'GUIDE-CHILD-SECRET');
    expect((await storage.requireEntry(id)).relPath).toBe('guide/index.md');
  }, 60_000);

  it('a restricted board keeps its path', async () => {
    const s = await connectedSpace('RC board');
    const page = await newPage(s, 'Drawing', '', '', 'board');
    const svg = `${await fs.readFile(page.absPath, 'utf8')}<!-- BOARD-SECRET -->\n`;
    await fs.writeFile(page.absPath, svg);
    await restrict(page.id);
    await sync(s);
    await push(s, { [page.relPath]: '<svg xmlns="http://www.w3.org/2000/svg"/>\n' });
    await sync(s);
    await sync(s);
    await expectSafe(s, 'BOARD-SECRET');
    const entry = await storage.requireEntry(page.id);
    expect(entry.relPath).toBe(page.relPath);
    await expectOwner(s, page.relPath, svg);
  }, 60_000);

  it('a lone restricted page keeps its path, also after a failure half way', async () => {
    const s = await connectedSpace('RC page fail');
    await write(s.dir, 'assets/own.png', 'OWN-SECRET');
    await storage.scanSpace(s.slug);
    const page = await newPage(s, 'Lone', '# Lone\n\nLONE-SECRET\n\n![o](assets/own.png)\n');
    await restrict(page.id);
    await sync(s);
    await push(s, { 'lone.md': '# Pushed\n' });
    const spy = vi.spyOn(lateWrite, 'renameRepoPath').mockRejectedValueOnce(new Error('disk says no'));
    const failed = await gitSync.performSync(s.slug);
    spy.mockRestore();
    expect(failed.status).toBe('error');
    await expectSafe(s, 'LONE-SECRET', 'OWN-SECRET');
    await sync(s);
    await sync(s);
    await expectSafe(s, 'LONE-SECRET', 'OWN-SECRET');
    const entry = await storage.requireEntry(page.id);
    expect(entry.relPath).toBe('lone.md');
    expect(await fs.readFile(entry.absPath, 'utf8')).toContain('LONE-SECRET');
    await expectOwner(s, 'assets/own.png', 'OWN-SECRET');
  }, 60_000);

  it('recovery never destroys a newer untracked file at the path of a set-aside one', async () => {
    const s = await connectedSpace('RC newer');
    const heldRoot = await git.heldRootFor(s.dir);
    await write(heldRoot, 'note.bin', 'OLDER-SET-ASIDE');
    await write(s.dir, 'note.bin', 'NEWER-ON-DISK');
    await git.recoverHeld(s.dir);
    expect(await read(s, 'note.bin')).toBe('OLDER-SET-ASIDE');
    const kept = await treeFiles(path.join(s.dir, '.git', 'folio-quarantine'));
    expect(kept).toHaveLength(1);
    expect(await read(s, `.git/folio-quarantine/${kept[0]}`)).toBe('NEWER-ON-DISK');
  });

  it('a scan takes the git lock only when a set-aside file can be settled', async () => {
    const s = await connectedSpace('RC no lock');
    // Bytes git has never seen are at the path: the older copy stays aside and nothing is pending.
    await write(await git.heldRootFor(s.dir), 'note.bin', 'OLDER-SET-ASIDE');
    await write(s.dir, 'note.bin', 'NEWER-ON-DISK');
    expect(await git.hasHeldFiles(s.dir)).toBe(true);
    expect(await git.pendingHeld(s.dir)).toEqual({ untracked: [], tracked: [] });
    const lock = vi.spyOn(redis, 'withGitSpaceLock');
    try {
      await expect(readyToScan(s.slug)).resolves.toBe(true);
      expect(lock).not.toHaveBeenCalled();
      expect(await read(s, 'note.bin')).toBe('NEWER-ON-DISK');

      await fs.rm(path.join(s.dir, 'note.bin'));
      await expect(readyToScan(s.slug)).resolves.toBe(true);
      expect(lock).toHaveBeenCalledTimes(1);
      expect(await read(s, 'note.bin')).toBe('OLDER-SET-ASIDE');
    } finally {
      lock.mockRestore();
    }
  });

  const trySync = (s: Space) => gitSync.performSync(s.slug);
  /** Every place under the space's repository (git objects aside) that holds `needle`. */
  async function copies(s: Space, needle: string): Promise<string[]> {
    const out: string[] = [];
    const walk = async (rel: string): Promise<void> => {
      for (const e of await fs.readdir(path.join(s.dir, rel), { withFileTypes: true })) {
        const r = rel ? `${rel}/${e.name}` : e.name;
        if (e.name === 'objects' || e.name === 'logs') continue;
        if (e.isDirectory()) await walk(r);
        else if (e.isFile() && (await read(s, r)).includes(needle)) out.push(r);
      }
    };
    await walk('');
    return out;
  }
  async function rawPush(s: Space, change: () => Promise<void>) {
    await git.fetch(s.other, 'main');
    await sh(s.other, 'reset', '--hard', 'origin/main');
    await change();
    await sh(s.other, 'add', '-f', '-A');
    await sh(s.other, '-c', 'user.name=O', '-c', 'user.email=o@example.test', 'commit', '-q', '-m', 'pusher');
    await git.push(s.other, 'main');
  }

  /** The restricted bytes survive (in place or quarantined), closed and local, over two syncs. */
  async function survives(s: Space) {
    await sync(s);
    await sync(s);
    await expectSafe(s, 'SECRET-ATTACHMENT');
    const found = await copies(s, 'SECRET-ATTACHMENT');
    expect(found.length, 'the restricted bytes are gone').toBeGreaterThan(0);
    return found;
  }
  async function expectQuarantined(s: Space, found: string[]) {
    expect(found).toEqual([expect.stringMatching(/^\.git\/folio-quarantine\/.*\/assets\/secret\.png$/)]);
    const [row] = await audit('git.restricted_quarantined', s.slug);
    expect(row).toMatchObject({ path: 'assets/secret.png', quarantine: found[0], commit: expect.any(String), author: 'O <o@example.test>' });
  }

  it('a directory pushed at the path of a restricted attachment', async () => {
    const { s } = await secretSpace('RC dir');
    await push(s, { 'assets/secret.png/x.txt': 'INSIDE' });
    await expectQuarantined(s, await survives(s));
  }, 60_000);

  it('a file pushed at the folder of a restricted attachment', async () => {
    const { s } = await secretSpace('RC parent');
    await rawPush(s, () => write(s.other, 'assets', 'IAMAFILE'));
    await expectQuarantined(s, await survives(s));
  }, 60_000);

  it('the folder of a restricted attachment pushed as a symlink: nothing is restored through it', async () => {
    const { s } = await secretSpace('RC symlink');
    await rawPush(s, async () => {
      await write(s.other, 'pub/readme.txt', 'pub');
      await fs.symlink('pub', path.join(s.other, 'assets'));
    });
    await expectQuarantined(s, await survives(s));
  }, 60_000);

  it('the folder becomes a symlink while the file is set aside', async () => {
    const { s } = await secretSpace('RC symlink later');
    await push(s, { 'assets/secret.png': 'DECOY' });
    const spy = vi.spyOn(lateWrite, 'renameRepoPath').mockRejectedValue(new Error('disk says no'));
    expect((await trySync(s)).status).toBe('error');
    await rawPush(s, async () => {
      await fs.rm(path.join(s.other, 'assets'), { recursive: true, force: true });
      await write(s.other, 'pub/secret.png', 'DECOY2');
      await fs.symlink('pub', path.join(s.other, 'assets'));
    });
    await trySync(s);
    spy.mockRestore();
    await survives(s);
    expect(await fs.readFile(path.join(s.dir, 'pub/secret.png'), 'utf8')).toBe('DECOY2');
  }, 60_000);

  it('the same name in another case', async () => {
    const { s } = await secretSpace('RC case');
    await push(s, { 'assets/Secret.png': 'DECOY-CASE' });
    await survives(s);
    expect(await fs.readFile(path.join(s.dir, 'assets/Secret.png'), 'utf8')).toBe('DECOY-CASE');
  }, 60_000);

  /** A restricted page with its own image, its settle failing for as long as the returned spy lives. */
  async function failedSettle(label: string, withChild: boolean) {
    const s = await connectedSpace(label);
    await write(s.dir, 'assets/own.png', 'OWN-SECRET');
    await storage.scanSpace(s.slug);
    const page = await newPage(s, 'Lone', '# Lone\n\nLONE-SECRET\n\n![o](assets/own.png)\n');
    if (withChild) await newPage(s, 'Kid', '# Kid\n\nKID-SECRET\n', 'lone');
    await restrict(page.id);
    await sync(s);
    await push(s, { 'lone.md': '# Pushed\n' });
    const spy = vi.spyOn(lateWrite, 'renameRepoPath').mockRejectedValue(new Error('disk says no'));
    expect((await trySync(s)).status).toBe('error');
    return { s, page, spy };
  }
  const PAGE_SECRETS = ['LONE-SECRET', 'OWN-SECRET', 'KID-SECRET'];
  const indexOf = (s: Space) => query('SELECT id, path, title FROM pages_index WHERE space_slug = $1 ORDER BY path', [s.slug]);

  it.each([false, true])('a scan while the settle keeps failing leaves the index as it was (child page: %s)', async (withChild) => {
    const { s, page, spy } = await failedSettle(`RC scan ${withChild}`, withChild);
    const before = await indexOf(s);
    await storage.scanSpace(s.slug);
    await storage.scanPaths(s.slug, { files: ['lone.md'] });
    expect(await indexOf(s)).toEqual(before);
    await expectSafe(s, ...PAGE_SECRETS);
    // a commit that does not go through the sync untracks the path: the next sync still finishes the job
    await git.commitAll(s.dir, 'other commit', ME);
    spy.mockRestore();
    await sync(s);
    await sync(s);
    await expectSafe(s, ...PAGE_SECRETS);
    expect((await storage.requireEntry(page.id)).relPath).toBe('lone.md');
    expect(await read(s, 'lone.md')).toContain('LONE-SECRET');
  }, 60_000);

  it('a scan settles by itself once the failure has passed', async () => {
    const { s, spy } = await failedSettle('RC scan settles', false);
    spy.mockRestore();
    await storage.scanSpace(s.slug);
    expect(await read(s, 'lone.md')).toContain('LONE-SECRET');
    await expectSafe(s, ...PAGE_SECRETS);
  }, 60_000);

  it('an error no retry gets past sends the file to quarantine and frees the space', async () => {
    const { s } = await secretSpace('RC stuck');
    await push(s, { 'assets/secret.png': 'DECOY' });
    const spy = vi.spyOn(lateWrite, 'renameRepoPath').mockRejectedValue(Object.assign(new Error('denied'), { code: 'EACCES' }));
    await sync(s);
    spy.mockRestore();
    await survives(s);
    expect((await copies(s, 'SECRET-ATTACHMENT'))[0]).toContain('folio-quarantine');
  }, 60_000);

  it('a kill after the file was set aside, before the merge: the next sync puts it back', async () => {
    const { s } = await secretSpace('RC killed');
    const held = path.join(await git.heldRootFor(s.dir), 'assets/secret.png');
    await fs.mkdir(path.dirname(held), { recursive: true });
    await fs.rename(path.join(s.dir, 'assets/secret.png'), held);
    await sync(s);
    expect(await read(s, 'assets/secret.png')).toBe('SECRET-ATTACHMENT');
    await expectSafe(s, 'SECRET-ATTACHMENT');
  }, 60_000);

  it.each([1, 2, 3])('a failure at rename %i of a collision of page, child and image', async (n) => {
    const s = await connectedSpace(`RC step ${n}`);
    await write(s.dir, 'assets/own.png', 'OWN-SECRET');
    await storage.scanSpace(s.slug);
    const page = await newPage(s, 'Lone', '# Lone\n\nLONE-SECRET\n\n![o](assets/own.png)\n');
    const kid = await newPage(s, 'Kid', '# Kid\n\nKID-SECRET\n', 'lone');
    await restrict(page.id);
    await sync(s);
    await push(s, { 'lone.md': '# Pushed\n', [kid.relPath]: '# Pushed kid\n', 'assets/own.png': 'DECOY' });
    let calls = 0;
    const real = lateWrite.renameRepoPath;
    const spy = vi.spyOn(lateWrite, 'renameRepoPath').mockImplementation(async (from, to) => {
      calls += 1;
      if (calls === n) throw new Error('disk says no');
      return real(from, to);
    });
    expect((await trySync(s)).status).toBe('error');
    await expectSafe(s, ...PAGE_SECRETS);
    await storage.scanSpace(s.slug);
    await expectSafe(s, ...PAGE_SECRETS);
    spy.mockRestore();
    await sync(s);
    await sync(s);
    await expectSafe(s, ...PAGE_SECRETS);
    await expectOwner(s, 'assets/own.png', 'OWN-SECRET');
    expect(await read(s, kid.relPath)).toContain('KID-SECRET');
  }, 60_000);

  it('reset to remote with a collision, then another one', async () => {
    const { s, page } = await secretSpace('RC reset');
    await push(s, { 'assets/secret.png': 'DECOY', 'closed.md': '# Pushed\n' });
    await gitSync.resetSpaceToRemote(s.slug);
    await push(s, { 'closed.md': '# Pushed again\n' });
    await survives(s);
    expect((await storage.requireEntry(page.id)).relPath).toBe('closed.md');
    await expectOwner(s, 'assets/secret.png', 'SECRET-ATTACHMENT');
  }, 60_000);

  it('a space with a root folder', async () => {
    const tag = `${Date.now()}-${Math.random().toString(36).slice(2, 7)}`;
    const bare = path.join(os.tmpdir(), `folio-rc-bare-${tag}.git`);
    const seed = path.join(os.tmpdir(), `folio-rc-seed-${tag}`);
    const other = path.join(os.tmpdir(), `folio-rc-other-${tag}`);
    cleanup.push(bare, seed, other);
    await run('git', ['init', '--bare', '-b', 'main', bare]);
    await write(seed, 'docs/home.md', '---\nid: 01ARZ3NDEKTSV4RRFFQ69G5FA1\n---\n# Home\n');
    await git.initWithCommit(seed, 'seed placeholder');
    await git.commitAll(seed, 'seed', ME);
    await run('git', ['remote', 'add', 'origin', bare], { cwd: seed });
    await git.push(seed, 'main');
    const space = await storage.createSpaceFromRepo({ name: `RC root ${tag}`, repoUrl: bare, branch: 'main', rootPath: 'docs', createdBy: null });
    spaces.push(space.slug);
    await authStore.setMembership(space.slug, owner.id, 'admin');
    await authStore.setMembership(space.slug, member.id, 'viewer');
    await storage.scanSpace(space.slug);
    await git.clone(bare, other, 'main');
    const s = { slug: space.slug, dir: storage.getRepoDir(space.slug), bare, other };
    await write(s.dir, 'docs/assets/secret.png', 'SECRET-ATTACHMENT');
    await storage.scanSpace(s.slug);
    const page = await newPage(s, 'Closed', '# Closed\n\nPAGE-SECRET\n\n![s](assets/secret.png)\n');
    await restrict(page.id);
    await sync(s);
    await push(s, { 'docs/assets/secret.png': 'DECOY', 'docs/closed.md': '# Pushed\n' });
    await sync(s);
    await sync(s);
    const objects = await remoteObjects(bare);
    expect(objects).not.toContain('SECRET-ATTACHMENT');
    expect(objects).not.toContain('PAGE-SECRET');
    expect(await read(s, 'docs/assets/secret.png')).toBe('SECRET-ATTACHMENT');
    expect(await read(s, 'docs/closed.md')).toContain('PAGE-SECRET');
    expect((await get(member, s, 'assets/secret.png')).statusCode).toBe(404);
  }, 60_000);

  it('a restriction never deletes from the remote the files it already has', async () => {
    const s = await connectedSpace('RC published');
    await push(s, { 'src/app.js': 'V1', Makefile: 'all:' });
    await sync(s);
    const page = await newPage(s, 'Mine', '# Mine\n\nMINE-SECRET\n\n[a](src/app.js) [m](Makefile)\n');
    await restrict(page.id);
    await sync(s);
    expect(await remoteTree(s.bare)).toEqual(expect.arrayContaining(['src/app.js', 'Makefile']));
    expect(await remoteTree(s.bare)).not.toContain(page.relPath);
    await push(s, { 'src/app.js': 'V2-COLLEAGUE-WORK' });
    await sync(s);
    await sync(s);
    expect(await remoteTree(s.bare)).toEqual(expect.arrayContaining(['src/app.js', 'Makefile']));
    expect(await read(s, 'src/app.js')).toBe('V2-COLLEAGUE-WORK');
    expect(await audit('git.restricted_kept', s.slug)).toEqual([]);
    // bytes the remote never had are restricted as before, under the same name too
    await write(s.dir, 'src/app.js', 'V3-ONLY-HERE');
    await sync(s);
    expect(await remoteObjects(s.bare)).not.toContain('V3-ONLY-HERE');
    expect(await read(s, 'src/app.js')).toBe('V3-ONLY-HERE');
  }, 60_000);
  it('canvas to board never embeds a picture the converter may not read', async () => {
    const { s } = await secretSpace('SH canvas', '# Closed\n\n![s](assets/secret.png)\n');
    await authStore.setMembership(s.slug, member.id, 'editor');
    expect((await get(member, s, 'assets/secret.png')).statusCode).toBe(404);
    await write(s.dir, 'mine.canvas', JSON.stringify({ nodes: [{ id: 'n1', type: 'file', file: 'assets/secret.png', x: 0, y: 0, width: 200, height: 200 }], edges: [] }));
    await storage.scanSpace(s.slug);
    const [row] = await query<{ id: string }>("SELECT id FROM pages_index WHERE space_slug = $1 AND path = 'mine.canvas'", [s.slug]);
    const result = await convertCanvasPage(await storage.requireEntry(row!.id), userViewer(member), {}, ME, 'http://x.example');
    const board = await storage.requireEntry(result.board.id);
    const b64 = Buffer.from('SECRET-ATTACHMENT').toString('base64');
    expect(await fs.readFile(board.absPath, 'utf8')).not.toContain(b64);
    await sync(s);
    expect(await remoteObjects(s.bare)).not.toContain(b64);
  }, 120_000);

  it('the picture of a trashed restricted page stays closed and out of the remote', async () => {
    const { s, page } = await secretSpace('SH trash');
    await storage.deletePage(page.id, owner.id, async () => {});
    expect((await get(member, s, 'assets/secret.png')).statusCode).toBe(404);
    await sync(s);
    expect(await remoteObjects(s.bare)).not.toContain('SECRET-ATTACHMENT');
  }, 120_000);

  const actions = (s: Space, id: string, childId: string): Record<string, () => Promise<unknown>> => ({
    move: () => storage.movePage(childId, ''),
    'rename slug': () => storage.renamePageSlug(id, 'renamed'),
    delete: () => storage.deletePage(id, owner.id, async () => {}),
    'delete space': () => storage.deleteSpace(s.slug, owner.id),
    copy: () => storage.copyPage(id, s.slug, ''),
    duplicate: () => storage.duplicatePage(id),
    template: () => storage.makeTemplate(id),
    'trash restore': async () => {
      const [row] = await query<{ id: string }>('SELECT id FROM trash_items WHERE space_slug = $1', [s.slug]);
      return trash.restoreTrashItem(owner, row!.id, false);
    },
  });

  it.each(['move', 'rename slug', 'delete', 'delete space', 'copy', 'duplicate', 'template', 'trash restore'])('%s waits for an unsettled space, touching no file', async (name) => {
    const s = await connectedSpace(`RC busy ${name}`);
    await write(s.dir, 'assets/own.png', 'OWN-SECRET');
    await storage.scanSpace(s.slug);
    const page = await newPage(s, 'Lone', '# Lone\n\nLONE-SECRET\n\n![o](assets/own.png)\n');
    const child = await newPage(s, 'Kid', '# Kid\n', 'lone');
    const other = await newPage(s, 'Other', '# Other\n');
    const bin = await newPage(s, 'Bin', '# Bin\n');
    await restrict(page.id);
    if (name === 'trash restore') await storage.deletePage(bin.id, owner.id, async () => {});
    await sync(s);
    await push(s, { 'lone.md': '# Pushed\n' });
    const spy = vi.spyOn(lateWrite, 'renameRepoPath').mockRejectedValue(new Error('disk says no'));
    expect((await trySync(s)).status).toBe('error');
    const before = await treeFiles(s.dir);
    await expect(actions(s, page.id, child.id)[name]!()).rejects.toMatchObject({ status: 503, code: 'space_settling' });
    expect(await treeFiles(s.dir)).toEqual(before);
    // reads, typing and saving go on
    await storage.writeDocBody(other.id, '# Other\n\nstill typing\n');
    expect(await storage.readFreshDocBody(other.id)).toContain('still typing');
    spy.mockRestore();
    await actions(s, page.id, child.id)[name]!();
  }, 60_000);

  /** Counts the git processes of one kind a sync starts. */
  async function gitRuns(fn: () => Promise<unknown>, command: RegExp): Promise<number> {
    const trace = path.join(os.tmpdir(), `folio-rc-trace-${Date.now()}-${Math.random().toString(36).slice(2)}`);
    cleanup.push(trace);
    process.env.GIT_TRACE2_EVENT = trace;
    try {
      await fn();
    } finally {
      delete process.env.GIT_TRACE2_EVENT;
    }
    const lines = (await fs.readFile(trace, 'utf8')).split('\n').filter(Boolean).map((line) => JSON.parse(line) as { event: string; argv?: string[] });
    return lines.filter((line) => line.event === 'start' && command.test(line.argv!.slice(1).join(' '))).length;
  }

  it('checking the published attachments takes one hash-object and is not repeated while nothing changes', async () => {
    const s = await connectedSpace('RC speed');
    const names = ['a.bin', 'b.bin', 'c d.bin', '"quoted".bin', 'e.bin'];
    await push(s, Object.fromEntries(names.map((n) => [`src/${n}`, `bytes of ${n}`])));
    await sync(s);
    const page = await newPage(s, 'Mine', `# Mine\n\n${names.map((n) => `[x](src/${encodeURIComponent(n)})`).join(' ')}\n`);
    await restrict(page.id);
    const hashes = await gitRuns(() => sync(s), /^hash-object/);
    expect(hashes).toBeLessThanOrEqual(2); // one batch, and one more if the listing changed
    // -z: git quotes a name with a quote in the plain listing
    expect((await sh(s.bare, 'ls-tree', '-r', '-z', '--name-only', 'main')).split('\0')).toEqual(expect.arrayContaining(names.map((n) => `src/${n}`)));
    expect(await gitRuns(() => sync(s), /^hash-object/)).toBe(0);
  }, 60_000);

  it.each(['%0A', '%0D', '%09', '%7F'])('a name with %s that no file has does not block git', async (code) => {
    const s = await connectedSpace(`RC ctl ${code.slice(1)}`);
    const page = await newPage(s, 'Closed', `# Closed\n\nCTL-SECRET\n\n![x](assets/a${code}b.png)\n`);
    await restrict(page.id);
    await sync(s);
    await write(s.dir, 'assets/aXb.png', 'OPEN-BYTES');
    await sync(s);
    expect(await remoteTree(s.bare)).toContain('assets/aXb.png');
    await expectSafe(s, 'CTL-SECRET');
  }, 60_000);

  it.each(['\n', '\r'])('a file whose name holds %j stays out of git without failing', async (code) => {
    const s = await connectedSpace('RC ctl file');
    await write(s.dir, `assets/a${code}b.png`, 'CTL-SECRET-BYTES');
    await storage.scanSpace(s.slug);
    const page = await newPage(s, 'Closed', `# Closed\n\n![x](assets/a${encodeURIComponent(code)}b.png)\n`);
    await restrict(page.id);
    await sync(s);
    await sync(s);
    expect(await remoteObjects(s.bare)).not.toContain('CTL-SECRET-BYTES');
    expect(await read(s, `assets/a${code}b.png`)).toBe('CTL-SECRET-BYTES');
  }, 60_000);

  it('a path too long for any file does not block git', async () => {
    const s = await connectedSpace('RC long');
    const page = await newPage(s, 'Closed', `# Closed\n\n![x](assets/${'a'.repeat(200_000)}.png)\n`);
    await restrict(page.id);
    await sync(s);
  }, 60_000);

  const trashRow = async (s: Space) => (await query<{ id: string }>('SELECT id FROM trash_items WHERE space_slug = $1 ORDER BY deleted_at DESC', [s.slug]))[0]!.id;
  const remove = (id: string) => storage.deletePage(id, owner.id, async () => {});

  it.each([
    ['by name', () => '![[secret.png]]'],
    ['by /files URL', (slug: string) => `![s](/files/${slug}/assets/secret.png)`],
  ])('a trashed restricted page keeps the picture it names %s closed; restore and purge go back to the present rules', async (label, ref) => {
    const s = await connectedSpace(`RC trash ${label.slice(3)}`);
    await write(s.dir, 'assets/secret.png', 'SECRET-ATTACHMENT');
    await storage.scanSpace(s.slug);
    const page = await newPage(s, 'Closed', `# Closed\n\n${ref(s.slug)}\n`);
    await restrict(page.id);
    await sync(s);
    await remove(page.id);
    await sync(s);
    await expectSafe(s, 'SECRET-ATTACHMENT');
    await expectOwner(s, 'assets/secret.png', 'SECRET-ATTACHMENT');

    await trash.restoreTrashItem(owner, await trashRow(s), false);
    await sync(s);
    await expectSafe(s, 'SECRET-ATTACHMENT');

    await remove(page.id);
    await trash.purgeTrashItem(owner, await trashRow(s), false);
    // The picture was in the repository before the page took it: closed with the page gone, and kept
    // (docs/spec-file-owners.md §4; only uploaded and copied files are deleted with their page).
    expect((await get(member, s, 'assets/secret.png')).statusCode).toBe(404);
    await fs.access(path.join(s.dir, 'assets/secret.png'));
  }, 60_000);

  it('a child taken along, and what it inherited, stay closed in the trash, relative links read from where the page was', async () => {
    const s = await connectedSpace('RC trash child');
    const page = await newPage(s, 'Top', '# Top\n');
    const child = await newPage(s, 'Kid', '# Kid\n\n![p](../assets/kid.png)\n', 'top');
    await write(s.dir, 'assets/kid.png', 'KID-PICTURE');
    await storage.scanSpace(s.slug);
    await restrict(page.id);
    await sync(s);
    await remove(child.id); // its rule is the inherited one
    await sync(s);
    await expectSafe(s, 'KID-PICTURE');
    await remove(page.id);
    await sync(s);
    await expectSafe(s, 'KID-PICTURE');
  }, 60_000);

  it('a picture of a restricted page is opened by a grant, not by an open page naming it, also after the trash', async () => {
    const { s, page } = await secretSpace('RC trash shown');
    const shown = await newPage(s, 'Open', '# Open\n\n![s](assets/secret.png)\n');
    await remove(page.id);
    await sync(s);
    // Text never grants (docs/spec-file-owners.md §1); the trashed page's rule still holds the picture.
    expect((await get(member, s, 'assets/secret.png')).statusCode).toBe(404);
    await fileOwners.grant(owner, s.slug, shown.id, 'assets/secret.png', true);
    await sync(s);
    expect((await get(member, s, 'assets/secret.png')).statusCode).toBe(200);
    expect(await remoteTree(s.bare)).toContain('assets/secret.png');
  }, 60_000);

  it('an interrupted restore keeps the picture closed', async () => {
    const { s, page } = await secretSpace('RC trash half');
    await remove(page.id);
    const spy = vi.spyOn(storage, 'scanSpace').mockRejectedValue(new Error('killed'));
    await expect(trash.restoreTrashItem(owner, await trashRow(s), false)).rejects.toThrow();
    spy.mockRestore();
    await sync(s);
    await expectSafe(s, 'SECRET-ATTACHMENT');
  }, 60_000);
});
