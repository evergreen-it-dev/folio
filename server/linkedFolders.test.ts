/** Symlinks committed to a space's repository: nothing is written, uploaded or indexed through one that leads out of it. */
import { execFileSync } from 'node:child_process';
import * as fs from 'node:fs/promises';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import * as authStore from './auth/store.js';
import * as lateWrite from './cluster/lateWrite.js';
import { setUpTestSchema } from './db/testSchema.js';
import { readFileForExport } from './fileAccess.js';
import * as git from './git.js';
import { assertInsideOwnRepo } from './repoBoundary.js';
import { REPOS_DIR } from './reposDir.js';
import * as storage from './storage.js';

git.__allowLocalRepoPathsForTests(); // the remotes below are plain local bare repositories

const OUT = { status: 400, message: 'this path is a symbolic link that leads out of the space' };
const run = Date.now();
const repo = (slug: string, ...rest: string[]) => path.join(REPOS_DIR, slug, ...rest);

describe('symlinks in a space repository', () => {
  let down: () => Promise<void>;
  let tmp = '';
  let uid = '';
  let slug = '';
  let neighbour = '';
  const slugs: string[] = [];
  const newSpace = async (name: string) => {
    const made = (await storage.createSpace(`${name} ${run}`, uid)).slug;
    slugs.push(made);
    return made;
  };
  /** A bare repository whose `docs` is a symlink to `target`. */
  const remoteWithDocsLink = async (name: string, target: string, extra?: (work: string) => Promise<void>) => {
    const work = path.join(tmp, `${name}-work`);
    const bare = path.join(tmp, `${name}.git`);
    await fs.mkdir(work);
    await fs.writeFile(path.join(work, 'README.md'), '# Readme\n');
    await extra?.(work);
    await fs.symlink(target, path.join(work, 'docs'));
    await git.initWithCommit(work, 'init');
    await git.commitAll(work, 'seed', { name: 'Tester', email: 't@example.test' });
    execFileSync('git', ['clone', '--bare', work, bare], { stdio: 'pipe' });
    return bare;
  };

  beforeAll(async () => {
    down = await setUpTestSchema();
    tmp = await fs.mkdtemp(path.join(os.tmpdir(), 'folio-links-'));
    uid = (await authStore.createUser({ email: 'links@example.com', name: 'Links', passwordHash: 'x', isAdmin: false })).id;
    slug = await newSpace('Links');
    neighbour = await newSpace('Neighbour');
    await storage.createPage({ space: neighbour, parentPath: '', title: 'Private plan', kind: 'doc' });
    await fs.symlink(path.join('..', neighbour), repo(slug, 'out'));
    await fs.symlink(path.join('..', neighbour, 'not-there'), repo(slug, 'dangling'));
    await fs.symlink('.git', repo(slug, 'internals'));
    await fs.mkdir(repo(slug, 'real'));
    await fs.symlink('real', repo(slug, 'alias'));
  });

  afterAll(async () => {
    await down();
    await Promise.all([tmp, ...slugs.map((s) => repo(s))].map((dir) => fs.rm(dir, { recursive: true, force: true })));
  });

  it.each(['out', 'out/deeper', 'dangling', 'internals'])('refuses to create a page in %s and leaves the target alone', async (parentPath) => {
    const before = [await fs.readdir(repo(neighbour)), await fs.readdir(repo(slug, '.git'))];
    await expect(storage.createPage({ space: slug, parentPath, title: 'Planted', kind: 'doc' })).rejects.toMatchObject(OUT);
    expect([await fs.readdir(repo(neighbour)), await fs.readdir(repo(slug, '.git'))]).toEqual(before);
  });

  it('refuses to move a page through the link', async () => {
    const page = await storage.createPage({ space: slug, parentPath: '', title: 'Stays', kind: 'doc' });
    const before = await fs.readdir(repo(neighbour));
    await expect(storage.movePage(page.id, 'out')).rejects.toMatchObject(OUT);
    expect(await fs.readdir(repo(neighbour))).toEqual(before);
    await fs.access(repo(slug, page.path));
  });

  it('refuses an upload when assets/ is such a link', async () => {
    const space = await newSpace('Linked assets');
    await fs.symlink(path.join('..', neighbour), repo(space, 'assets'));
    const before = await fs.readdir(repo(neighbour));
    await expect(storage.saveAssetIntoRepo(space, 'a.png', Buffer.from('x'))).rejects.toMatchObject(OUT);
    expect(await fs.readdir(repo(neighbour))).toEqual(before);
  });

  it('still writes through a link that stays inside the repository', async () => {
    const page = await storage.createPage({ space: slug, parentPath: 'alias', title: 'Inside', kind: 'doc' });
    const name = path.basename(page.path);
    expect(await fs.readdir(repo(slug, 'real'))).toContain(name);
    // Rights belong to a path: the page is read where it is, not through the link.
    expect(await lateWrite.readRepoTextFile(repo(slug, 'real', name))).toContain('Inside');
    await expect(lateWrite.readRepoTextFile(repo(slug, 'alias', name))).rejects.toMatchObject({ status: 400 });
  });

  it('refuses a content root that is a link to another space', async () => {
    const repoUrl = await remoteWithDocsLink('outside', path.join('..', neighbour));
    await expect(storage.createSpaceFromRepo({ name: `Outside ${run}`, repoUrl, branch: 'main', rootPath: 'docs', createdBy: null })).rejects.toMatchObject(OUT);
  });

  it('refuses to scan a content root that a later commit turned into such a link', async () => {
    const repoUrl = await remoteWithDocsLink('later', 'handbook', async (work) => {
      await fs.mkdir(path.join(work, 'handbook'));
      await fs.writeFile(path.join(work, 'handbook', 'start.md'), '# Start\n');
    });
    const space = (await storage.createSpaceFromRepo({ name: `Later ${run}`, repoUrl, branch: 'main', rootPath: 'docs', createdBy: null })).slug;
    slugs.push(space);
    expect(JSON.stringify(await storage.getTree(space))).toContain('Start');
    expect(await lateWrite.readRepoTextFile(repo(space, 'docs', 'start.md'))).toContain('# Start');
    await fs.unlink(repo(space, 'docs'));
    await fs.symlink(path.join('..', neighbour), repo(space, 'docs'));
    await expect(storage.scanSpace(space)).rejects.toMatchObject(OUT);
    expect(JSON.stringify(await storage.getTree(space))).not.toContain('Private plan');
  });
});

describe('reading and removing through a folder that became a link after it was indexed', () => {
  let down: () => Promise<void>;
  const slugs: string[] = [];
  let slug = '';
  let neighbour = '';

  beforeAll(async () => {
    down = await setUpTestSchema();
    const uid = (await authStore.createUser({ email: 'stale@example.com', name: 'Stale', passwordHash: 'x', isAdmin: false })).id;
    for (const name of ['Stale', 'Stale neighbour']) slugs.push((await storage.createSpace(`${name} ${run}`, uid)).slug);
    [slug, neighbour] = slugs as [string, string];
    await fs.mkdir(repo(neighbour, 'notes'));
    await fs.writeFile(repo(neighbour, 'notes', 'plan.txt'), 'private plan');
    await fs.symlink(path.join('..', neighbour, 'notes'), repo(slug, 'notes'));
  });

  afterAll(async () => {
    await down();
    await Promise.all(slugs.map((s) => fs.rm(repo(s), { recursive: true, force: true })));
  });

  it('refuses to read, remove, move or copy what is behind it', async () => {
    const through = repo(slug, 'notes', 'plan.txt');
    await expect(lateWrite.readRepoBytes(through)).rejects.toMatchObject(OUT);
    await expect(lateWrite.removeRepoPath(through)).rejects.toMatchObject(OUT);
    await expect(lateWrite.renameRepoPath(through, repo(slug, 'taken.txt'))).rejects.toMatchObject(OUT);
    await expect(lateWrite.copyRepoPath(through, repo(slug, 'taken.txt'))).rejects.toMatchObject(OUT);
    expect(await fs.readFile(repo(neighbour, 'notes', 'plan.txt'), 'utf8')).toBe('private plan');
  });

  it('removes the link itself', async () => {
    await lateWrite.removeRepoPath(repo(slug, 'notes'));
    expect(await fs.readdir(repo(neighbour, 'notes'))).toEqual(['plan.txt']);
  });

  it('matches .git whatever its case', async () => {
    await fs.mkdir(repo(slug, '.GIT', 'x'), { recursive: true });
    await expect(assertInsideOwnRepo(repo(slug, '.GIT', 'x', 'f.md'))).rejects.toMatchObject(OUT);
  });
});

describe('a content root that became a link', () => {
  let down: () => Promise<void>;
  const slugs: string[] = [];

  beforeAll(async () => {
    down = await setUpTestSchema();
    const uid = (await authStore.createUser({ email: 'root@example.com', name: 'Root', passwordHash: 'x', isAdmin: false })).id;
    for (const name of ['Root', 'Root neighbour']) slugs.push((await storage.createSpace(`${name} ${run}`, uid)).slug);
    await fs.writeFile(repo(slugs[1]!, 'plan.txt'), 'private plan');
    await fs.symlink(path.join('..', slugs[1]!), repo(slugs[0]!, 'docs'));
    await storage.setSpaceRootPathCache(slugs[0]!, 'docs');
  });

  afterAll(async () => {
    await storage.setSpaceRootPathCache(slugs[0]!, '');
    await down();
    await Promise.all(slugs.map((s) => fs.rm(repo(s), { recursive: true, force: true })));
  });

  it('serves no file through it', async () => {
    expect(await readFileForExport(slugs[0]!, 'plan.txt', async () => true)).toBeUndefined();
  });
});
