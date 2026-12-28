/**
 * What a sync merges and pushes is the branch the space is connected to. A tag of the remote that carries a short name
 * of that branch (`origin/main`, `main`) must neither take its place nor stop the sync, and neither must another branch.
 */
import * as fs from 'node:fs/promises';
import * as path from 'node:path';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import type { User } from '../shared/contracts.js';
import * as storage from './storage.js';
import { startGitSpaceApp, type GitSpaceApp } from './testGitSpace.js';

vi.setConfig({ testTimeout: 60_000, hookTimeout: 60_000 });

/** The remote refuses `main` to this person, as a protected branch does; side branches and tags are open. */
const CONTRIBUTOR = { FOLIO_TEST_PUSHER: 'contributor' };
const PROTECT_MAIN = '#!/bin/sh\n[ "$FOLIO_TEST_PUSHER" = contributor ] && [ "$1" = refs/heads/main ] && exit 1\nexit 0\n';

describe('a remote tag named like the remote branch', () => {
  let t: GitSpaceApp;
  let editor: User;

  beforeAll(async () => {
    t = await startGitSpaceApp();
    editor = await t.user('Editor');
  });
  afterAll(() => t?.close());

  it('does not bring the commit of an unprotected branch into the space and the protected branch', async () => {
    const { slug, dir } = await t.localSpace(editor);
    const origin = await t.remote({});
    await storage.connectSpaceToRepo(slug, { repoUrl: origin.bare, branch: 'main' });
    await fs.writeFile(path.join(origin.bare, 'hooks', 'update'), PROTECT_MAIN, { mode: 0o755 });

    const plant = () => fs.writeFile(path.join(origin.clone, 'planted.md'), '# Planted\n');
    await expect(origin.push(plant, 'main', CONTRIBUTOR)).rejects.toThrow(/hook declined/);
    await origin.push(plant, 'proposal', CONTRIBUTOR);
    expect(await t.sync(editor, slug)).toMatchObject({ status: 'clean' });
    expect(await origin.tree()).not.toContain('planted.md'); // a side branch alone changes nothing

    await t.sh(origin.clone, ['tag', 'origin/main', 'HEAD']);
    await t.sh(origin.clone, ['push', '-q', 'origin', 'refs/tags/origin/main'], CONTRIBUTOR);
    await t.sync(editor, slug);
    expect({ remote: await origin.tree(), space: await fs.readdir(dir) }).toEqual({
      remote: expect.not.arrayContaining(['planted.md']),
      space: expect.not.arrayContaining(['planted.md']),
    });
  });

  it('does not hold a cloned space at an old commit', async () => {
    const s = await t.clonedSpace({ 'index.md': '# Home\n' }, [[editor, 'admin']]);
    await fs.writeFile(path.join(s.bare, 'hooks', 'update'), PROTECT_MAIN, { mode: 0o755 });
    await t.sh(s.clone, ['tag', 'origin/main', 'HEAD']);
    await t.sh(s.clone, ['push', '-q', 'origin', 'refs/tags/origin/main'], CONTRIBUTOR);
    await t.sh(s.dir, ['fetch', '-q', 'origin', 'refs/tags/origin/main:refs/tags/origin/main']); // a clone brings the tags along

    await s.push(() => fs.writeFile(path.join(s.clone, 'news.md'), '# News\n'));
    const synced = await t.sync(editor, s.slug);
    const afterSync = await fs.readdir(s.dir);
    await t.ok(editor, 'POST', `/api/spaces/${s.slug}/git/reset-to-remote`, {});
    const afterReset = await fs.readdir(s.dir);
    expect({ status: synced.status, afterSync, afterReset }).toEqual({
      status: 'clean',
      afterSync: expect.arrayContaining(['news.md']),
      afterReset: expect.arrayContaining(['news.md']),
    });
  });

  it('still pushes when the remote has a tag named like the branch', async () => {
    const s = await t.clonedSpace({ 'index.md': '# Home\n' }, [[editor, 'editor']]);
    await t.sh(s.clone, ['tag', 'main', 'HEAD']);
    await t.sh(s.clone, ['push', '-q', 'origin', 'refs/tags/main'], CONTRIBUTOR);
    await t.newDoc(editor, s.slug, 'News', '# News\n');
    expect(await t.sync(editor, s.slug)).toMatchObject({ status: 'clean' });
    expect((await t.sh(s.bare, ['ls-tree', '-r', '--name-only', 'refs/heads/main'])).split('\n')).toContain('news.md');
  });

  it('still fetches when a tag of the remote cannot be stored beside an earlier one', async () => {
    const s = await t.clonedSpace({ 'index.md': '# Home\n' }, [[editor, 'editor']]);
    const tagged = async (name: string) => {
      await s.push(() => fs.writeFile(path.join(s.clone, `${name.replace('/', '-')}.md`), '# News\n'));
      await t.sh(s.clone, ['tag', name, 'HEAD']);
      await t.sh(s.clone, ['push', '-q', 'origin', `refs/tags/${name}`], CONTRIBUTOR);
      return t.sync(editor, s.slug);
    };
    expect(await tagged('draft')).toMatchObject({ status: 'clean' });
    await t.sh(s.clone, ['push', '-q', 'origin', ':refs/tags/draft'], CONTRIBUTOR);
    await t.sh(s.clone, ['tag', '-d', 'draft']);
    expect(await tagged('draft/one')).toMatchObject({ status: 'clean' });
  });

  it('still syncs a connected space when a side branch of the remote cannot be stored beside an earlier one', async () => {
    const { slug, dir } = await t.localSpace(editor);
    const origin = await t.remote({});
    await storage.connectSpaceToRepo(slug, { repoUrl: origin.bare, branch: 'main' });
    const page = (name: string) => () => fs.writeFile(path.join(origin.clone, name), '# Page\n');
    await origin.push(page('draft.md'), 'draft', CONTRIBUTOR);
    expect(await t.sync(editor, slug)).toMatchObject({ status: 'clean' });
    await t.ok(editor, 'POST', `/api/spaces/${slug}/git/reset-to-remote`, {}); // both fetches have seen `draft`

    await t.sh(origin.clone, ['push', '-q', 'origin', ':refs/heads/draft'], CONTRIBUTOR);
    await origin.push(page('draft.md'), 'draft/one', CONTRIBUTOR);
    await origin.push(page('news.md'));
    const synced = await t.sync(editor, slug);
    const afterSync = await fs.readdir(dir);
    await origin.push(page('later.md'));
    const reset = await t.ok<{ git: { status: string } }>(editor, 'POST', `/api/spaces/${slug}/git/reset-to-remote`, {});
    expect({ synced: synced.status, afterSync, reset: reset.git.status, afterReset: await fs.readdir(dir) }).toEqual({
      synced: 'clean',
      afterSync: expect.arrayContaining(['news.md']),
      reset: 'clean',
      afterReset: expect.arrayContaining(['news.md', 'later.md']),
    });
  });
});
