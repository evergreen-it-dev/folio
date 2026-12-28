/**
 * The push guard of a connected space looks at every commit that leaves the server: what a restricted page holds must not
 * reach the remote inside a merge commit, nor under a path the page had before.
 */
import * as fs from 'node:fs/promises';
import * as path from 'node:path';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import type { User } from '../shared/contracts.js';
import * as git from './git.js';
import { startGitSpaceApp, type GitSpaceApp } from './testGitSpace.js';

vi.setConfig({ testTimeout: 60_000, hookTimeout: 60_000 });

describe('restricted pages and the commits a sync pushes', () => {
  let t: GitSpaceApp;
  let owner: User;
  let member: User;

  beforeAll(async () => {
    t = await startGitSpaceApp();
    owner = await t.user('Owner');
    member = await t.user('Member');
  });
  afterAll(() => t?.close());

  const space = () => t.clonedSpace({ 'index.md': '# Home\n', 'notes.md': '# Notes\n\nfirst line\n' }, [[owner, 'editor'], [member, 'editor']]);
  const restrict = (id: string) => t.ok(owner, 'PUT', `/api/pages/${id}/access`, { visibility: 'restricted', grants: [] });

  /** A restricted page that never left the server, and a pushed change that conflicts with an edit made in Folio. */
  async function conflictedMerge(gitignore: string | null) {
    const s = await space();
    const page = await t.newDoc(owner, s.slug, 'Salaries', '# Salaries\n\nRESTRICTED-TEXT\n');
    await restrict(page.id);
    expect(await t.sync(member, s.slug)).toMatchObject({ status: 'clean' });
    expect(await s.objects()).not.toContain('RESTRICTED-TEXT');
    expect((await t.call(member, 'GET', `/api/pages/${page.id}`)).statusCode).toBe(404);

    const notes = await t.pageAt(s.slug, 'notes.md');
    await t.ok(member, 'PUT', `/api/pages/${notes}`, { markdown: '# Notes\n\nedited in Folio\n' });
    await s.push(async () => {
      await fs.writeFile(path.join(s.clone, 'notes.md'), '# Notes\n\nedited in git\n');
      if (gitignore) await fs.writeFile(path.join(s.clone, '.gitignore'), gitignore);
    });
    expect(await t.sync(member, s.slug)).toMatchObject({ status: 'conflict' });
    // Somebody resolves the conflict in the editor, as the interface asks, and syncs again.
    await t.ok(member, 'PUT', `/api/pages/${notes}`, { markdown: '# Notes\n\nresolved\n' });
    expect(await t.sync(member, s.slug)).toMatchObject({ status: 'clean' });
    expect(await s.tree()).not.toContain(page.path);
    return s;
  }

  it('a conflicted merge keeps the restricted page on the server', async () => {
    const s = await conflictedMerge(null);
    expect(await s.objects()).not.toContain('RESTRICTED-TEXT');
  });

  it.each([
    ['names the restricted page', '!/salaries.md\n'],
    ['re-includes everything', '!*\n'],
  ])('a pushed .gitignore that %s does not bring it into the merge commit', async (_what, gitignore) => {
    const s = await conflictedMerge(gitignore);
    expect(await s.objects()).not.toContain('RESTRICTED-TEXT');
  });

  it('taking the version from git keeps a restricted page that a pushed .gitignore re-includes', async () => {
    const s = await space();
    const admin = await t.user('Admin', true);
    const page = await t.newDoc(owner, s.slug, 'Salaries', '# Salaries\n\nRESTRICTED-TEXT\n');
    await restrict(page.id);
    const child = await t.newDoc(owner, s.slug, 'Bonus', '# Bonus\n\nRESTRICTED-CHILD\n', { parentPath: 'salaries' });
    expect(await t.sync(member, s.slug)).toMatchObject({ status: 'clean' });
    const file = path.join(s.dir, page.path);
    await t.ok(admin, 'POST', `/api/spaces/${s.slug}/git/reset-to-remote`, {});
    expect(await fs.readFile(file, 'utf8')).toContain('RESTRICTED-TEXT'); // an ordinary reset leaves it alone

    await s.push(() => fs.writeFile(path.join(s.clone, '.gitignore'), '!*\n'));
    await t.ok(admin, 'POST', `/api/spaces/${s.slug}/git/reset-to-remote`, {});
    expect(await fs.readFile(file, 'utf8').catch(() => 'the file is gone')).toContain('RESTRICTED-TEXT');
    // A page below it, in a folder that git does not track at all.
    expect(await fs.readFile(path.join(s.dir, child.path), 'utf8').catch(() => 'the file is gone')).toContain('RESTRICTED-CHILD');
  });

  it('a restricted page that a pushed .gitignore re-includes is in no commit, so a rename leaves nothing behind', async () => {
    const s = await space();
    const page = await t.newDoc(owner, s.slug, 'Salaries', '# Salaries\n\nRESTRICTED-TEXT\n');
    await restrict(page.id);
    await s.push(() => fs.writeFile(path.join(s.clone, '.gitignore'), '!*\n'));
    expect(await t.sync(member, s.slug)).toMatchObject({ status: 'clean' });
    await t.newDoc(member, s.slug, 'Other', '# Other\n');
    await git.commitAll(s.dir, 'folio:update', { name: 'Member', email: 'member@example.test' }); // a commit without a push
    expect(await t.sh(s.dir, ['ls-tree', '-r', '--name-only', 'HEAD'])).not.toContain(page.path);
    await t.ok(owner, 'POST', `/api/pages/${page.id}/slug`, { slug: 'pay' });
    expect(await t.sync(member, s.slug)).toMatchObject({ status: 'clean' });
    expect(await s.objects()).not.toContain('RESTRICTED-TEXT');
  });

  it('the check of outgoing commits reads merge commits too', async () => {
    const s = await space();
    const set = { files: new Set(['secret.md']), prefixes: [] };
    await s.push(() => fs.writeFile(path.join(s.clone, 'news.md'), '# News\n'));
    await fs.writeFile(path.join(s.dir, 'local.md'), '# Local\n');
    await git.commitAll(s.dir, 'folio:update', { name: 'Member', email: 'member@example.test' });
    await git.fetch(s.dir, 'main');
    const as = ['-c', 'user.name=Folio', '-c', 'user.email=folio@example.test'];
    await t.sh(s.dir, [...as, 'merge', '-q', '--no-commit', 'refs/remotes/origin/main']);
    await fs.writeFile(path.join(s.dir, 'secret.md'), 'RESTRICTED-TEXT\n');
    await t.sh(s.dir, ['add', 'secret.md']);
    await t.sh(s.dir, [...as, 'commit', '-q', '-m', 'merge']);
    await t.sh(s.dir, ['rm', '-q', 'secret.md']);
    await t.sh(s.dir, [...as, 'commit', '-q', '-m', 'removed']);
    await expect(git.assertNothingRestrictedPushed(s.dir, 'main', set)).rejects.toThrow(/refusing to push/);
  });

  describe('a page committed while it was open, restricted before the next push', () => {
    /** The page is in a local commit (moving any page commits the space without pushing), then its owner restricts it. */
    async function committedThenRestricted() {
      const s = await space();
      const page = await t.newDoc(owner, s.slug, 'Salaries', '# Salaries\n\nRESTRICTED-TEXT\n');
      const other = await t.newDoc(member, s.slug, 'Other', '# Other\n');
      await t.newDoc(member, s.slug, 'Folder', '# Folder\n');
      await t.ok(member, 'POST', `/api/pages/${other.id}/move`, { toParentPath: 'folder' });
      expect(await t.sh(s.dir, ['ls-tree', '-r', '--name-only', 'HEAD'])).toContain(page.path);
      expect(await s.objects()).not.toContain('RESTRICTED-TEXT');
      await restrict(page.id);
      return { ...s, page };
    }

    it('is not pushed when it stays where it was', async () => {
      const s = await committedThenRestricted();
      expect(await t.sync(member, s.slug)).toMatchObject({ status: 'clean' });
      expect(await s.objects()).not.toContain('RESTRICTED-TEXT');
    });

    it('is not pushed under its former path when it was moved', async () => {
      const s = await committedThenRestricted();
      await t.ok(owner, 'POST', `/api/pages/${s.page.id}/move`, { toParentPath: 'folder' });
      expect(await t.sync(member, s.slug)).toMatchObject({ status: 'clean' });
      expect(await s.tree()).not.toContain('folder/salaries.md');
      expect(await s.objects()).not.toContain('RESTRICTED-TEXT');
    });

    it('is not pushed under its former path when it was renamed', async () => {
      const s = await committedThenRestricted();
      await t.ok(owner, 'POST', `/api/pages/${s.page.id}/slug`, { slug: 'pay' });
      expect(await t.sync(member, s.slug)).toMatchObject({ status: 'clean' });
      expect(await s.objects()).not.toContain('RESTRICTED-TEXT');
    });

    it('is not pushed when it was closed by a move below a restricted page', async () => {
      const s = await space();
      const page = await t.newDoc(owner, s.slug, 'Salaries', '# Salaries\n\nRESTRICTED-TEXT\n');
      const closed = await t.newDoc(owner, s.slug, 'Closed', '# Closed\n');
      await restrict(closed.id);
      expect(await t.sync(member, s.slug)).toMatchObject({ status: 'clean' }); // the text is out: it was open
      await t.ok(owner, 'PUT', `/api/pages/${page.id}`, { markdown: '# Salaries\n\nLATER-TEXT\n' });
      await git.commitAll(s.dir, 'folio:update', { name: 'Owner', email: 'owner@example.test' }); // a commit without a push
      await t.ok(owner, 'POST', `/api/pages/${page.id}/move`, { toParentPath: 'closed' });
      expect((await t.call(member, 'GET', `/api/pages/${page.id}`)).statusCode).toBe(404);
      expect(await t.sync(member, s.slug)).toMatchObject({ status: 'clean' });
      expect(await s.tree()).not.toContain(page.path);
      expect(await s.objects()).not.toContain('LATER-TEXT');
    });

    it('is not pushed when it was deleted', async () => {
      const s = await committedThenRestricted();
      await t.ok(owner, 'DELETE', `/api/pages/${s.page.id}`);
      expect(await t.sync(member, s.slug)).toMatchObject({ status: 'clean' });
      expect(await s.objects()).not.toContain('RESTRICTED-TEXT');
    });
  });
});
