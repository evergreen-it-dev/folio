import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { execFile } from 'node:child_process';
import * as fs from 'node:fs/promises';
import * as os from 'node:os';
import * as path from 'node:path';
import { promisify } from 'node:util';

vi.mock('./atomicWrite.js', async (importOriginal) => {
  const real = await importOriginal<typeof import('./atomicWrite.js')>();
  return { ...real, writeFileAtomic: vi.fn(real.writeFileAtomic) };
});

import { writeFileAtomic } from './atomicWrite.js';
import { setUpTestSchema, deleteTestSpace } from './db/testSchema.js';
import * as storage from './storage.js';
import * as git from './git.js';
import * as gitSync from './gitSync.js';
import { query } from './db/pool.js';
import * as authStore from './auth/store.js';
import * as pageAccess from './pageAccess.js';
import type { User } from '../shared/contracts.js';

/**
 * Issue #9: a deletion/modify conflict or a binary conflict is merged and
 * committed locally, which removes git's unmerged index entries and leaves no
 * text markers, so a SECOND sync (or the auto-retry, or a restart) used to read
 * the clone as clean and push the unresolved merge. These tests drive real git
 * repos (a bare remote plus an independent clone) through the real performSync.
 */
git.__allowLocalRepoPathsForTests();
const run = promisify(execFile);
const ME = { name: 'Other', email: 'o@example.test' };

const NOTE_ID = '01ARZ3NDEKTSV4RRFFQ69G5FB1';
const note = (body: string) => `---\nid: ${NOTE_ID}\n---\n# Note\n\n${body}\n`;
const pdf = (tag: string) => Buffer.concat([Buffer.from('%PDF-1.4\n'), Buffer.from([0, 1, 2, 255, 254, 0]), Buffer.from(tag)]);

describe('unresolved git conflicts are not published (issue #9)', () => {
  let teardownSchema: () => Promise<void>;
  let actor: User;
  const cleanup: string[] = [];

  beforeAll(async () => {
    teardownSchema = await setUpTestSchema();
    actor = await authStore.createUser({ email: `conf-actor-${Date.now()}@example.test`, name: 'Actor', passwordHash: 'x', isAdmin: false });
  });
  afterAll(async () => {
    await teardownSchema();
    await Promise.all(cleanup.map((d) => fs.rm(d, { recursive: true, force: true }).catch(() => {})));
  });

  async function tip(bare: string): Promise<string> {
    return (await run('git', ['rev-parse', 'main'], { cwd: bare })).stdout.trim();
  }

  /** A bare remote seeded with `files`, a Folio space cloned from it, and an independent clone of the same base. */
  async function setup(files: Record<string, string | Buffer>) {
    const tag = `${Date.now()}-${Math.random().toString(36).slice(2, 7)}`;
    const bare = path.join(os.tmpdir(), `folio-conf-bare-${tag}.git`);
    const seed = path.join(os.tmpdir(), `folio-conf-seed-${tag}`);
    const other = path.join(os.tmpdir(), `folio-conf-other-${tag}`);
    cleanup.push(bare, seed, other);
    await run('git', ['init', '--bare', '-b', 'main', bare]);
    await fs.mkdir(seed, { recursive: true });
    await git.initWithCommit(seed, 'seed placeholder');
    await fs.writeFile(path.join(seed, 'index.md'), '---\nid: 01ARZ3NDEKTSV4RRFFQ69G5FB0\n---\n# Home\n', 'utf8');
    for (const [name, content] of Object.entries(files)) {
      await fs.mkdir(path.dirname(path.join(seed, name)), { recursive: true });
      await fs.writeFile(path.join(seed, name), content);
    }
    await git.commitAll(seed, 'seed', ME);
    await run('git', ['remote', 'add', 'origin', bare], { cwd: seed });
    await git.push(seed, 'main');
    const space = await storage.createSpaceFromRepo({ name: `Conf ${tag}`, repoUrl: bare, branch: 'main', rootPath: '', createdBy: null });
    await storage.scanSpace(space.slug);
    // The space is created without a creator: the actor resolving conflicts is an explicit editor.
    await authStore.setMembership(space.slug, actor.id, 'editor');
    await git.clone(bare, other, 'main');
    return { slug: space.slug, dir: storage.getRepoDir(space.slug), bare, other };
  }

  async function otherPush(other: string, bare: string, message: string, change: () => Promise<void>): Promise<string> {
    await change();
    await git.commitAll(other, message, ME);
    await git.push(other, 'main');
    return tip(bare);
  }

  async function remoteFile(bare: string, name: string): Promise<Buffer | null> {
    const { stdout } = await run('git', ['--no-pager', 'show', `main:${name}`], { cwd: bare, encoding: 'buffer' }).catch(() => ({ stdout: null }));
    return stdout;
  }

  it('Folio deletes, Git edits: Sync keeps reporting the conflict, never pushes, survives a restart, and each resolution works', async () => {
    for (const choice of ['delete-page', 'keep-page'] as const) {
      const s = await setup({ 'note.md': note('base') });
      const base = await tip(s.bare);
      // 1. delete locally (not synced)  2. Git edits and pushes
      await fs.rm(path.join(s.dir, 'note.md'));
      const upstream = await otherPush(s.other, s.bare, 'edit note', () => fs.writeFile(path.join(s.other, 'note.md'), note('edited in git'), 'utf8'));
      expect(upstream).not.toBe(base);

      // 3. first Sync: conflict, remote untouched
      expect((await gitSync.performSync(s.slug)).status).toBe('conflict');
      expect(await tip(s.bare)).toBe(upstream);
      expect(await git.readConflictLedger(s.dir)).toMatchObject([{ path: 'note.md', kind: 'deleted', deletedBy: 'folio' }]);

      // 4. second Sync and the automatic retry (same entry point): still a conflict, still unpushed
      for (let i = 0; i < 2; i++) {
        const again = await gitSync.performSync(s.slug);
        expect(again.status).toBe('conflict');
        expect(again.lastError).toBeTruthy();
        expect(await tip(s.bare)).toBe(upstream);
      }
      expect((await gitSync.getSpaceConflicts(s.slug, actor)).find((c) => c.path === 'note.md')).toMatchObject({ kind: 'deleted', deletedBy: 'folio' });

      // Restart: fresh module instances, nothing in memory.
      vi.resetModules();
      const gitSync2 = await import('./gitSync.js');
      expect((await gitSync2.performSync(s.slug)).status).toBe('conflict');
      expect(await tip(s.bare)).toBe(upstream);

      // Wrong choice kind is refused.
      await expect(gitSync2.resolveConflict(s.slug, 'note.md', 'take-git', undefined, actor)).rejects.toThrow();

      // Explicit choice, then the next Sync pushes.
      const resolved = await gitSync2.resolveConflict(s.slug, 'note.md', choice, undefined, actor);
      expect(resolved.status).not.toBe('conflict');
      expect(await git.readConflictLedger(s.dir)).toEqual([]);
      expect((await gitSync2.performSync(s.slug)).status).toBe('clean');
      expect(await tip(s.bare)).not.toBe(upstream);
      if (choice === 'delete-page') {
        expect(await remoteFile(s.bare, 'note.md')).toBeNull();
        // Deleted like a normal page delete: a trash item exists and the index row is gone.
        const trash = await query(`SELECT 1 FROM trash_items WHERE space_slug = $1 AND page_id = $2`, [s.slug, NOTE_ID]);
        expect(trash.length).toBe(1);
        expect(await storage.getEntry(NOTE_ID)).toBeFalsy();
      } else {
        expect((await storage.getEntry(NOTE_ID))?.relPath).toBe('note.md');
      }
      if (choice === 'keep-page') expect((await remoteFile(s.bare, 'note.md'))!.toString()).toContain('edited in git');
      // History keeps the competing version either way.
      const { stdout } = await run('git', ['log', '--all', '--format=%s', '--', 'note.md'], { cwd: s.dir });
      expect(stdout).toContain('edit note');
      await deleteTestSpace(s.slug);
    }
  }, 60_000);

  it('a deletion conflict on the root index.md refuses "delete-page" and keeps the ledger entry', async () => {
    const s = await setup({});
    const upstream = await otherPush(s.other, s.bare, 'edit home', () =>
      fs.writeFile(path.join(s.other, 'index.md'), '---\nid: 01ARZ3NDEKTSV4RRFFQ69G5FB0\n---\n# Home\n\nedited in git\n', 'utf8'),
    );
    await fs.rm(path.join(s.dir, 'index.md'));

    expect((await gitSync.performSync(s.slug)).status).toBe('conflict');
    expect(await git.readConflictLedger(s.dir)).toMatchObject([{ path: 'index.md', kind: 'deleted', deletedBy: 'folio' }]);

    await expect(gitSync.resolveConflict(s.slug, 'index.md', 'delete-page', undefined, actor)).rejects.toThrow(/cannot delete the space root/);
    expect(await git.readConflictLedger(s.dir)).toMatchObject([{ path: 'index.md', kind: 'deleted', deletedBy: 'folio' }]);
    expect(await storage.spaceExists(s.slug)).toBe(true);
    expect(await tip(s.bare)).toBe(upstream);
    await deleteTestSpace(s.slug);
  }, 60_000);

  it('"delete-page" is refused for a page the actor cannot edit; the page and the ledger entry stay', async () => {
    const s = await setup({ 'note.md': note('base') });
    const upstream = await otherPush(s.other, s.bare, 'edit note', () => fs.writeFile(path.join(s.other, 'note.md'), note('edited in git'), 'utf8'));
    await fs.rm(path.join(s.dir, 'note.md'));
    expect((await gitSync.performSync(s.slug)).status).toBe('conflict');
    const owner = await authStore.createUser({ email: `conf-owner-${Date.now()}@example.test`, name: 'Owner', passwordHash: 'x', isAdmin: false });
    await authStore.setMembership(s.slug, owner.id, 'editor');
    await pageAccess.setAccess(owner, (await storage.getEntry(NOTE_ID))!, 'restricted', []);

    await expect(gitSync.resolveConflict(s.slug, 'note.md', 'delete-page', undefined, actor)).rejects.toThrow(/you cannot delete this page/);
    expect((await storage.getEntry(NOTE_ID))?.relPath).toBe('note.md');
    expect(await git.readConflictLedger(s.dir)).toMatchObject([{ path: 'note.md', kind: 'deleted', deletedBy: 'folio' }]);
    expect(await query(`SELECT 1 FROM trash_items WHERE space_slug = $1 AND page_id = $2`, [s.slug, NOTE_ID])).toEqual([]);
    expect(await tip(s.bare)).toBe(upstream);
    await deleteTestSpace(s.slug);
  }, 60_000);

  it('"delete-page" on a file with no index entry needs a space admin: an editor gets 403 and the file stays', async () => {
    const s = await setup({ 'data.bin': 'seed', 'readme.md': note('base') });
    // Not a page: a plain file the index never lists, edited upstream while Folio deleted it.
    const upstream = await otherPush(s.other, s.bare, 'edit data', () => fs.writeFile(path.join(s.other, 'data.bin'), 'edited in git'));
    await fs.rm(path.join(s.dir, 'data.bin'));
    expect((await gitSync.performSync(s.slug)).status).toBe('conflict');
    const rec = (await git.readConflictLedger(s.dir)).find((r) => r.kind === 'deleted');
    expect(rec).toBeDefined();
    const file = path.join(s.dir, rec!.path);
    // Put the conflicted file back as the merge left it, unindexed.
    await fs.writeFile(file, 'edited in git');
    expect(await storage.getEntryIdByExactPath(s.slug, rec!.path)).toBeFalsy();

    await expect(gitSync.resolveConflict(s.slug, rec!.path, 'delete-page', undefined, actor)).rejects.toThrow(/only a space admin/);
    expect(await fs.readFile(file, 'utf8')).toBe('edited in git');
    expect(await git.readConflictLedger(s.dir)).toMatchObject([{ path: rec!.path, kind: 'deleted' }]);

    // An API token acts through its own membership only: an instance admin who is just an editor here is refused.
    const rootAdmin = await authStore.createUser({ email: `conf-root-${Date.now()}@example.test`, name: 'Root', passwordHash: 'x', isAdmin: true });
    await authStore.setMembership(s.slug, rootAdmin.id, 'editor');
    await expect(gitSync.resolveConflict(s.slug, rec!.path, 'delete-page', undefined, rootAdmin, true)).rejects.toThrow(/only a space admin/);
    expect(await fs.readFile(file, 'utf8')).toBe('edited in git');

    const admin = await authStore.createUser({ email: `conf-admin-${Date.now()}@example.test`, name: 'Admin', passwordHash: 'x', isAdmin: false });
    await authStore.setMembership(s.slug, admin.id, 'admin');
    const resolved = await gitSync.resolveConflict(s.slug, rec!.path, 'delete-page', undefined, admin);
    expect(resolved.status).not.toBe('conflict');
    expect(await git.readConflictLedger(s.dir)).toEqual([]);
    await expect(fs.access(file)).rejects.toThrow();
    expect(await tip(s.bare)).toBe(upstream);
    await deleteTestSpace(s.slug);
  }, 60_000);

  it('Git deletes, Folio edits: stays a conflict across Syncs; "keep the page" publishes Folio\'s edit', async () => {
    const s = await setup({ 'note.md': note('base') });
    const upstream = await otherPush(s.other, s.bare, 'delete note', () => fs.rm(path.join(s.other, 'note.md')));
    await fs.writeFile(path.join(s.dir, 'note.md'), note('edited in folio'), 'utf8');

    expect((await gitSync.performSync(s.slug)).status).toBe('conflict');
    expect((await gitSync.performSync(s.slug)).status).toBe('conflict');
    expect(await tip(s.bare)).toBe(upstream);
    expect((await gitSync.getSpaceConflicts(s.slug, actor))[0]).toMatchObject({ path: 'note.md', kind: 'deleted', deletedBy: 'git' });

    await gitSync.resolveConflict(s.slug, 'note.md', 'keep-page', undefined, actor);
    expect((await gitSync.performSync(s.slug)).status).toBe('clean');
    expect((await remoteFile(s.bare, 'note.md'))!.toString()).toContain('edited in folio');
    await deleteTestSpace(s.slug);
  }, 60_000);

  it('both sides replace the same PDF: blocked until "keep yours" or "take the version from Git"', async () => {
    for (const choice of ['keep-mine', 'take-git'] as const) {
      const s = await setup({ 'doc.pdf': pdf('base') });
      const upstream = await otherPush(s.other, s.bare, 'new pdf upstream', () => fs.writeFile(path.join(s.other, 'doc.pdf'), pdf('GIT')));
      await fs.writeFile(path.join(s.dir, 'doc.pdf'), pdf('FOLIO'));

      expect((await gitSync.performSync(s.slug)).status).toBe('conflict');
      expect((await gitSync.performSync(s.slug)).status).toBe('conflict');
      expect(await tip(s.bare)).toBe(upstream);
      expect((await gitSync.getSpaceConflicts(s.slug, actor))[0]).toMatchObject({ path: 'doc.pdf', kind: 'binary' });
      await expect(gitSync.resolveConflict(s.slug, 'doc.pdf', 'delete-page', undefined, actor)).rejects.toThrow();

      await gitSync.resolveConflict(s.slug, 'doc.pdf', choice, undefined, actor);
      expect((await gitSync.performSync(s.slug)).status).toBe('clean');
      const published = await remoteFile(s.bare, 'doc.pdf');
      expect(published!.equals(pdf(choice === 'keep-mine' ? 'FOLIO' : 'GIT'))).toBe(true);
      await deleteTestSpace(s.slug);
    }
  }, 60_000);

  it('an ordinary text conflict still blocks until its markers are resolved, then pushes; a plain sync is unaffected', async () => {
    const s = await setup({ 'note.md': note('base'), 'other.md': '# Other\n' });
    const upstream = await otherPush(s.other, s.bare, 'edit', () => fs.writeFile(path.join(s.other, 'note.md'), note('git side'), 'utf8'));
    await fs.writeFile(path.join(s.dir, 'note.md'), note('folio side'), 'utf8');
    expect((await gitSync.performSync(s.slug)).status).toBe('conflict');
    expect((await gitSync.performSync(s.slug)).status).toBe('conflict');
    expect(await tip(s.bare)).toBe(upstream);
    expect((await gitSync.getSpaceConflicts(s.slug, actor))[0]).toMatchObject({ path: 'note.md', kind: 'text' });

    await fs.writeFile(path.join(s.dir, 'note.md'), note('both'), 'utf8');
    expect((await gitSync.performSync(s.slug)).status).toBe('clean');
    expect(await git.readConflictLedger(s.dir)).toEqual([]);
    expect((await remoteFile(s.bare, 'note.md'))!.toString()).toContain('both');

    // A non-conflicting divergence merges and pushes.
    await run('git', ['pull', '-q', '--no-rebase', '--no-edit', 'origin', 'main'], { cwd: s.other });
    await otherPush(s.other, s.bare, 'unrelated', () => fs.writeFile(path.join(s.other, 'x.md'), '# X\n', 'utf8'));
    await fs.writeFile(path.join(s.dir, 'y.md'), '# Y\n', 'utf8');
    expect((await gitSync.performSync(s.slug)).status).toBe('clean');
    expect((await remoteFile(s.bare, 'y.md'))!.toString()).toContain('# Y');
    await deleteTestSpace(s.slug);
  }, 60_000);

  it('"Take the version from Git" for the whole space clears the recorded conflicts', async () => {
    const s = await setup({ 'note.md': note('base') });
    const upstream = await otherPush(s.other, s.bare, 'edit note', () => fs.writeFile(path.join(s.other, 'note.md'), note('git'), 'utf8'));
    await fs.rm(path.join(s.dir, 'note.md'));
    expect((await gitSync.performSync(s.slug)).status).toBe('conflict');

    const reset = await gitSync.resetSpaceToRemote(s.slug);
    expect(reset.status).toBe('clean');
    expect(await git.readConflictLedger(s.dir)).toEqual([]);
    expect((await gitSync.performSync(s.slug)).status).toBe('clean');
    expect(await tip(s.bare)).toBe(upstream);
    await deleteTestSpace(s.slug);
  }, 60_000);

  /** A restricted PDF page with a binary conflict; `outsider` is an editor outside the restriction, `granted` one on it. */
  async function restrictedBinaryConflict() {
    const s = await setup({ 'doc.pdf': pdf('base') });
    await otherPush(s.other, s.bare, 'new pdf upstream', () => fs.writeFile(path.join(s.other, 'doc.pdf'), pdf('GIT')));
    await fs.writeFile(path.join(s.dir, 'doc.pdf'), pdf('FOLIO'));
    expect((await gitSync.performSync(s.slug)).status).toBe('conflict');
    const owner = await authStore.createUser({ email: `conf-own-${Date.now()}@example.test`, name: 'Owner', passwordHash: 'x', isAdmin: false });
    const granted = await authStore.createUser({ email: `conf-grant-${Date.now()}@example.test`, name: 'Granted', passwordHash: 'x', isAdmin: false });
    await authStore.setMembership(s.slug, owner.id, 'editor');
    await authStore.setMembership(s.slug, granted.id, 'viewer');
    const id = (await storage.getEntryIdByExactPath(s.slug, 'doc.pdf'))!;
    expect(id).toBeTruthy();
    await pageAccess.setAccess(owner, (await storage.getEntry(id))!, 'restricted', [{ userId: granted.id, role: 'editor' }]);
    return { s, granted };
  }

  it('an editor outside a page restriction cannot resolve its conflict (take-git / keep-mine): 404, file and ledger unchanged; a granted editor can', async () => {
    for (const choice of ['take-git', 'keep-mine'] as const) {
      const { s, granted } = await restrictedBinaryConflict();
      // `actor` is a space editor but not on the restricted page: it cannot even read it.
      await expect(gitSync.resolveConflict(s.slug, 'doc.pdf', choice, undefined, actor)).rejects.toMatchObject({ status: 404 });
      expect((await fs.readFile(path.join(s.dir, 'doc.pdf'))).equals(pdf('FOLIO'))).toBe(true);
      expect(await git.readConflictLedger(s.dir)).toMatchObject([{ path: 'doc.pdf', kind: 'binary' }]);

      // On the restriction as a viewer only: readable, so 403.
      await pageAccess.setAccess(actor, (await storage.getEntry((await storage.getEntryIdByExactPath(s.slug, 'doc.pdf'))!))!, 'restricted', [{ userId: granted.id, role: 'editor' }, { userId: actor.id, role: 'viewer' }]);
      await expect(gitSync.resolveConflict(s.slug, 'doc.pdf', choice, undefined, actor)).rejects.toMatchObject({ status: 403 });
      expect((await fs.readFile(path.join(s.dir, 'doc.pdf'))).equals(pdf('FOLIO'))).toBe(true);

      await gitSync.resolveConflict(s.slug, 'doc.pdf', choice, undefined, granted);
      expect(await git.readConflictLedger(s.dir)).toEqual([]);
      expect((await fs.readFile(path.join(s.dir, 'doc.pdf'))).equals(pdf(choice === 'take-git' ? 'GIT' : 'FOLIO'))).toBe(true);
      await deleteTestSpace(s.slug);
    }
  }, 90_000);

  it('the conflict list hides a restricted page (path and title) from anyone who cannot read it', async () => {
    const { s, granted } = await restrictedBinaryConflict();
    expect((await gitSync.getSpaceConflicts(s.slug, actor)).map((c) => c.path)).not.toContain('doc.pdf');
    expect(await gitSync.getSpaceConflicts(s.slug, actor)).toEqual([]);
    // Granted viewer-or-better sees it, with the page id.
    expect(await gitSync.getSpaceConflicts(s.slug, granted)).toMatchObject([{ path: 'doc.pdf', kind: 'binary', pageId: expect.any(String) }]);
    // An instance admin without membership has no page access either: nothing leaks to them.
    const root = await authStore.createUser({ email: `conf-rootadm-${Date.now()}@example.test`, name: 'Root', passwordHash: 'x', isAdmin: true });
    expect(await gitSync.getSpaceConflicts(s.slug, root)).toEqual([]);
    await deleteTestSpace(s.slug);
  }, 60_000);

  it('"delete-page" on an indexed page trashes it once: a file put back at the same path afterwards is not removed again', async () => {
    const s = await setup({ 'note.md': note('base') });
    await otherPush(s.other, s.bare, 'edit note', () => fs.writeFile(path.join(s.other, 'note.md'), note('edited in git'), 'utf8'));
    await fs.rm(path.join(s.dir, 'note.md'));
    expect((await gitSync.performSync(s.slug)).status).toBe('conflict');

    // Recreate the path right after deletePage released the space lock, before the locked commit section.
    const realDelete = storage.deletePage;
    const spy = vi.spyOn(storage, 'deletePage').mockImplementation(async (...args) => {
      const out = await realDelete(...args);
      await fs.writeFile(path.join(s.dir, 'note.md'), 'recreated meanwhile');
      return out;
    });
    try {
      await gitSync.resolveConflict(s.slug, 'note.md', 'delete-page', undefined, actor);
    } finally {
      spy.mockRestore();
    }
    expect(await fs.readFile(path.join(s.dir, 'note.md'), 'utf8')).toBe('recreated meanwhile');
    expect((await query(`SELECT 1 FROM trash_items WHERE space_slug = $1 AND page_id = $2`, [s.slug, NOTE_ID])).length).toBe(1);
    expect(await git.readConflictLedger(s.dir)).toEqual([]);
    await deleteTestSpace(s.slug);
  }, 60_000);

  const REF_ID = '01ARZ3NDEKTSV4RRFFQ69G5FB2';
  const refPage = (withImage: boolean) => `---\nid: ${REF_ID}\n---\n# Ref\n\n${withImage ? '![pic](assets/pic.png)\n' : 'no image\n'}`;

  /** An attachment (not an indexed page) with a binary conflict; `ref.md` embeds it when `withImage`. */
  async function attachmentConflict(withImage: boolean) {
    const s = await setup({ 'assets/pic.png': pdf('base'), 'ref.md': refPage(withImage) });
    await otherPush(s.other, s.bare, 'new pic upstream', () => fs.writeFile(path.join(s.other, 'assets/pic.png'), pdf('GIT')));
    await fs.writeFile(path.join(s.dir, 'assets/pic.png'), pdf('FOLIO'));
    expect((await gitSync.performSync(s.slug)).status).toBe('conflict');
    expect(await storage.getEntryIdByExactPath(s.slug, 'assets/pic.png')).toBeFalsy();
    return s;
  }

  it('a plain space editor resolves a binary conflict on an unindexed attachment (take-git)', async () => {
    for (const withImage of [false, true]) {
      const s = await attachmentConflict(withImage);
      const assetAbs = path.join(s.dir, 'assets/pic.png');
      expect(await gitSync.getSpaceConflicts(s.slug, actor)).toMatchObject([{ path: 'assets/pic.png', kind: 'binary' }]);

      // If the atomic write fails (e.g. ENOSPC), the existing asset bytes and conflict ledger stay intact.
      if (!withImage) {
        vi.mocked(writeFileAtomic).mockRejectedValueOnce(Object.assign(new Error('ENOSPC'), { code: 'ENOSPC' }));
        await expect(gitSync.resolveConflict(s.slug, 'assets/pic.png', 'take-git', undefined, actor)).rejects.toMatchObject({ code: 'ENOSPC' });
        expect((await fs.readFile(assetAbs)).equals(pdf('FOLIO'))).toBe(true);
        expect(await git.readConflictLedger(s.dir)).toMatchObject([{ path: 'assets/pic.png', kind: 'binary' }]);
      }

      vi.mocked(writeFileAtomic).mockClear();
      await gitSync.resolveConflict(s.slug, 'assets/pic.png', 'take-git', undefined, actor);
      expect(vi.mocked(writeFileAtomic).mock.calls.some(([abs]) => abs === assetAbs)).toBe(true);
      expect((await fs.readFile(assetAbs)).equals(pdf('GIT'))).toBe(true);
      expect(await git.readConflictLedger(s.dir)).toEqual([]);
      await deleteTestSpace(s.slug);
    }
  }, 90_000);

  it('an attachment only a page restricted away from the editor references: 404 for resolving, hidden from the list, visible to a grantee', async () => {
    const s = await attachmentConflict(true);
    const owner = await authStore.createUser({ email: `conf-aown-${Date.now()}@example.test`, name: 'Owner', passwordHash: 'x', isAdmin: false });
    const granted = await authStore.createUser({ email: `conf-agr-${Date.now()}@example.test`, name: 'Granted', passwordHash: 'x', isAdmin: false });
    await authStore.setMembership(s.slug, owner.id, 'editor');
    await authStore.setMembership(s.slug, granted.id, 'editor');
    await pageAccess.setAccess(owner, (await storage.getEntry(REF_ID))!, 'restricted', [{ userId: granted.id, role: 'editor' }]);

    await expect(gitSync.resolveConflict(s.slug, 'assets/pic.png', 'take-git', undefined, actor)).rejects.toMatchObject({ status: 404 });
    expect((await fs.readFile(path.join(s.dir, 'assets/pic.png'))).equals(pdf('FOLIO'))).toBe(true);
    expect(await git.readConflictLedger(s.dir)).toMatchObject([{ path: 'assets/pic.png', kind: 'binary' }]);
    expect(await gitSync.getSpaceConflicts(s.slug, actor)).toEqual([]);
    expect(await gitSync.getSpaceConflicts(s.slug, granted)).toMatchObject([{ path: 'assets/pic.png' }]);

    await gitSync.resolveConflict(s.slug, 'assets/pic.png', 'take-git', undefined, granted);
    expect((await fs.readFile(path.join(s.dir, 'assets/pic.png'))).equals(pdf('GIT'))).toBe(true);
    await deleteTestSpace(s.slug);
  }, 90_000);
});
