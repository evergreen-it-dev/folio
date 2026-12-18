/**
 * A scan that stamps ids into files must (1) index those files with their post-write mtime/size, so the next scan
 * skips them, and (2) get the stamps committed at once as Folio, never left for the next quiet commit to credit to
 * whoever edited last. Real PG + real git (see lightFootprint.test.ts).
 */
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import * as fs from 'node:fs/promises';
import * as os from 'node:os';
import * as path from 'node:path';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { setUpTestSchema, deleteTestSpace } from './db/testSchema.js';
import * as storage from './storage.js';
import * as git from './git.js';
import { query } from './db/pool.js';

git.__allowLocalRepoPathsForTests();
const execFileAsync = promisify(execFile);
const RUN = `stamp-${Date.now().toString(36)}`;
const createdSlugs = new Set<string>();
const tmpDirs: string[] = [];

const BOARD = '<svg xmlns="http://www.w3.org/2000/svg" width="10" height="10"></svg>\n';

async function gitOut(repo: string, args: string[]): Promise<string> {
  return (await execFileAsync('git', args, { cwd: repo })).stdout.trim();
}

async function seededBareRepo(files: Record<string, string>): Promise<string> {
  const bare = path.join(os.tmpdir(), `folio-${RUN}-${Math.random().toString(36).slice(2, 8)}.git`);
  const seed = `${bare}-seed`;
  tmpDirs.push(bare, seed);
  await execFileAsync('git', ['init', '--bare', '-b', 'main', bare]);
  await fs.mkdir(seed, { recursive: true });
  await git.initWithCommit(seed, 'seed placeholder');
  for (const [rel, content] of Object.entries(files)) {
    await fs.mkdir(path.dirname(path.join(seed, rel)), { recursive: true });
    await fs.writeFile(path.join(seed, rel), content, 'utf8');
  }
  await git.commitAll(seed, 'seed', { name: 'Tester', email: 't@example.test' });
  await execFileAsync('git', ['remote', 'add', 'origin', bare], { cwd: seed });
  await git.push(seed, 'main');
  return bare;
}

/** A local space (own repo, no remote) holding `files` already committed by a person, with the index brought up to date. */
async function localSpaceWith(name: string, files: Record<string, string>): Promise<{ slug: string; repo: string }> {
  const info = await storage.createSpace(`${RUN} ${name}`, null);
  createdSlugs.add(info.slug);
  const repo = storage.getRepoDir(info.slug);
  for (const [rel, content] of Object.entries(files)) await fs.writeFile(path.join(repo, rel), content, 'utf8');
  await git.commitAll(repo, 'add files', { name: 'Tester', email: 't@example.test' });
  return { slug: info.slug, repo };
}

describe('ids stamped by a scan (real PG + git)', () => {
  let teardownSchema: () => Promise<void>;

  beforeAll(async () => {
    teardownSchema = await setUpTestSchema();
  });
  afterAll(async () => {
    for (const slug of createdSlugs) await deleteTestSpace(slug);
    for (const dir of tmpDirs) await fs.rm(dir, { recursive: true, force: true }).catch(() => {});
    await teardownSchema();
  });

  it('a doc without an id is read once: the second scan skips it, and updatedAt stays the file mtime from before the stamp', async () => {
    const { slug, repo } = await localSpaceWith('docs', { 'a.md': '# A\n', 'b.md': '# B\n', 'c.md': '# C\n' });
    const old = new Date('2024-03-01T10:00:00Z');
    for (const f of ['a.md', 'b.md', 'c.md']) await fs.utimes(path.join(repo, f), old, old);

    const first = await storage.scanSpace(slug);
    expect(first.filesRead).toBe(3);
    expect(first.idsStamped).toBe(3);
    expect(await fs.readFile(path.join(repo, 'a.md'), 'utf8')).toMatch(/^---\nid: /);

    const second = await storage.scanSpace(slug);
    expect(second.filesRead).toBe(0);
    expect(second.filesSkipped).toBeGreaterThanOrEqual(3);
    expect(second.idsStamped).toBe(0);

    const rows = await query<{ updated_at: Date | string; file_mtime: Date | string }>(`SELECT * FROM pages_index WHERE space_slug = $1 AND path = 'a.md'`, [slug]);
    const stat = await fs.stat(path.join(repo, 'a.md'));
    expect(new Date(rows[0].file_mtime).getTime()).toBe(stat.mtime.getTime());
    expect(await storage.getEntry((await query<{ id: string }>(`SELECT id FROM pages_index WHERE space_slug = $1 AND path = 'a.md'`, [slug]))[0].id).then((e) => e?.updatedAt)).toBe(old.toISOString());
  });

  it('a board svg without an id is read once too', async () => {
    const { slug, repo } = await localSpaceWith('board', { 'sketch.excalidraw.svg': BOARD });
    const first = await storage.scanSpace(slug);
    expect(first.idsStamped).toBe(1);
    expect(await fs.readFile(path.join(repo, 'sketch.excalidraw.svg'), 'utf8')).toContain('folio-id:');
    const second = await storage.scanSpace(slug);
    expect(second.filesRead).toBe(0);
    expect(second.filesSkipped).toBeGreaterThanOrEqual(1);
  });

  it('the boot scan of a local space without a remote commits the stamps as Folio and leaves a clean tree', async () => {
    const { slug, repo } = await localSpaceWith('boot', { 'x.md': '# X\n', 'y.md': '# Y\n', 'sketch.excalidraw.svg': BOARD });
    await storage.scanSpaceForBoot(slug);
    expect(await gitOut(repo, ['status', '--porcelain'])).toBe('');
    expect(await gitOut(repo, ['log', '-1', '--format=%an <%ae>|%s'])).toBe('Folio <folio@instance>|folio: stamp page ids (3 pages)');
    // nothing left to stamp: a second boot makes no commit
    const head = await gitOut(repo, ['rev-parse', 'HEAD']);
    await storage.scanSpaceForBoot(slug);
    expect(await gitOut(repo, ['rev-parse', 'HEAD'])).toBe(head);
  });

  it('createSpaceFromRepo commits the ids it stamped into a native-mode import', async () => {
    const bare = await seededBareRepo({ 'one.md': '# One\n', 'two.md': '# Two\n' });
    const info = await storage.createSpaceFromRepo({ name: `${RUN} import`, repoUrl: bare, branch: 'main', rootPath: '', lightFootprint: false, createdBy: null });
    createdSlugs.add(info.slug);
    const repo = storage.getRepoDir(info.slug);
    expect(await gitOut(repo, ['status', '--porcelain'])).toBe('');
    expect(await gitOut(repo, ['log', '-1', '--format=%an|%s'])).toBe('Folio|folio: stamp page ids (2 pages)');
  });

  it('a light-footprint space stamps nothing and makes no commit', async () => {
    const bare = await seededBareRepo({ 'one.md': '# One\n', 'two.md': '# Two\n' });
    const info = await storage.createSpaceFromRepo({ name: `${RUN} light`, repoUrl: bare, branch: 'main', rootPath: '', lightFootprint: true, createdBy: null });
    createdSlugs.add(info.slug);
    const repo = storage.getRepoDir(info.slug);
    const before = await gitOut(repo, ['rev-list', '--count', 'HEAD']);
    const stats = await storage.scanSpaceForBoot(info.slug);
    expect(stats.idsStamped).toBe(0);
    expect(await gitOut(repo, ['rev-list', '--count', 'HEAD'])).toBe(before);
    expect(await gitOut(repo, ['log', '--format=%s'])).not.toContain('stamp page ids');
  });
});
