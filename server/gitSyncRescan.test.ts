/** What a sync still brings into the index when the fetch had nothing new (the fast path: gitSyncNoopFetch.test.ts). */
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import * as fs from 'node:fs/promises';
import * as path from 'node:path';
import type { User } from '../shared/contracts.js';
import { query } from './db/pool.js';
import * as gitSync from './gitSync.js';
import * as storage from './storage.js';
import { startGitSpaceApp, type GitSpaceApp } from './testGitSpace.js';

describe('the index after a sync without remote commits', () => {
  let app: GitSpaceApp;
  let admin: User;

  beforeAll(async () => {
    app = await startGitSpaceApp();
    admin = await app.user('Admin', true);
  }, 60_000);
  afterEach(() => vi.restoreAllMocks());
  afterAll(async () => app?.close(), 60_000);

  const paths = async (space: string) => (await query<{ path: string }>('SELECT path FROM pages_index WHERE space_slug = $1 ORDER BY path', [space])).map((r) => r.path);
  const found = async (space: string, q: string) =>
    (await app.ok<{ hits: Array<{ title: string }> }>(admin, 'GET', `/api/search?q=${q}&space=${space}`)).hits.map((h) => h.title);

  async function editOnDisk(dir: string): Promise<void> {
    await fs.writeFile(path.join(dir, 'kept.md'), '---\nid: rescan-kept\n---\n# Kept\n\nredacted\n');
    await fs.rm(path.join(dir, 'gone.md'));
    await fs.writeFile(path.join(dir, 'added.md'), '# Added\n');
  }
  const files = { 'kept.md': '---\nid: rescan-kept\n---\n# Kept\n\nzebrasecret\n', 'gone.md': '# Gone\n' };

  it('"Sync now" reads files changed on the disk', async () => {
    const { slug, dir } = await app.clonedSpace(files, [[admin, 'admin']]);
    expect((await gitSync.performSync(slug)).status).toBe('clean');
    expect(await found(slug, 'zebrasecret')).toEqual(['Kept']);

    await editOnDisk(dir);
    await app.sync(admin, slug);
    expect(await paths(slug)).toEqual(['added.md', 'kept.md']);
    expect(await found(slug, 'zebrasecret')).toEqual([]);
  }, 60_000);

  it('a background sync reads them once the last full scan is half an hour old', async () => {
    const { slug, dir } = await app.clonedSpace({ ...files, 'kept.md': files['kept.md'].replace('rescan-kept', 'rescan-kept-2') }, [[admin, 'admin']]);
    await gitSync.performSync(slug);
    await fs.writeFile(path.join(dir, 'added.md'), '# Added\n');
    await gitSync.performSync(slug);
    expect(await paths(slug)).not.toContain('added.md');

    // A page made meanwhile is a scoped scan: it does not make the full one younger.
    const now = performance.now.bind(performance);
    const clock = vi.spyOn(performance, 'now').mockImplementation(() => now() + 20 * 60_000);
    await storage.createPage({ space: slug, title: 'Meanwhile', parentPath: '', kind: 'doc' });
    clock.mockImplementation(() => now() + 31 * 60_000);
    await gitSync.performSync(slug);
    expect(await paths(slug)).toContain('added.md');
  }, 60_000);

  it('a refused write does not cost the next background sync a full scan', async () => {
    const { slug } = await app.clonedSpace({ 'r.md': '---\nid: rescan-refused\n---\n# R\n' }, [[admin, 'admin']]);
    await gitSync.performSync(slug);
    const stale = await app.call(admin, 'PUT', '/api/pages/rescan-refused', { markdown: '# Local\n', baseRevision: 'stale' });
    expect(stale.statusCode).toBe(409);
    expect(storage.isSpaceFullyScanned(slug)).toBe(true);
  }, 60_000);

  it('a renamed board is found by its new title only, without a scan', async () => {
    const { slug } = await app.clonedSpace({ 'x.md': '# X\n' }, [[admin, 'admin']]);
    const board = await app.ok<{ id: string }>(admin, 'POST', '/api/pages', { space: slug, parentPath: '', title: 'Quartzite', kind: 'board' });
    await app.ok(admin, 'POST', `/api/pages/${board.id}/rename`, { title: 'Feldspar' });
    expect(await found(slug, 'feldspar')).toEqual(['Feldspar']);
    expect(await found(slug, 'quartzite')).toEqual([]);
  }, 60_000);

  it('the icon and the order of a page reach the front matter in the index, without a scan', async () => {
    const { slug } = await app.clonedSpace({ 'p.md': '---\nid: rescan-meta\nteam: ops\n---\n# P\n\n[[x]]\n', 'x.md': '# X\n' }, [[admin, 'admin']]);
    await storage.setDocMetadata(await storage.requireEntry('rescan-meta'), { icon: 'star', order: 7 });
    const indexed = async () => (await query<{ frontmatter: object }>('SELECT frontmatter FROM pages_index WHERE id = $1', ['rescan-meta']))[0].frontmatter;
    const before = await indexed();
    expect(before).toMatchObject({ team: 'ops', icon: 'star', order: 7 });
    await storage.scanSpace(slug);
    expect(await indexed()).toEqual(before);
  }, 60_000);
});
