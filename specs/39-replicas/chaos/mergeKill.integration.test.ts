/**
 * SIGKILL while a real `git merge` is writing the files of a clean merge (issue #39, review item 5).
 *
 * Git writes the files before MERGE_HEAD or the commit exists. If the next owner takes them for new pages, it stamps ids into
 * them and commits them, and the next merge puts conflict markers into pages that nobody edited. A smudge filter slows the
 * checkout down, so that the kill lands in the middle of it.
 *
 * This fails until recovery undoes a merge that was cut short.
 */
import { execFileSync, spawn } from 'node:child_process';
import * as fs from 'node:fs/promises';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterAll, beforeAll, expect, it } from 'vitest';
import * as authStore from '../auth/store.js';
import { deleteTestSpace, setUpTestSchema } from '../db/testSchema.js';
import * as git from '../git.js';
import * as gitSync from '../gitSync.js';
import * as storage from '../storage.js';
import { recoverSpaceGit } from './recovery.js';

const FILES = 20;
let teardown: () => Promise<void>;
let root: string;
let space = '';

beforeAll(async () => {
  git.__allowLocalRepoPathsForTests();
  teardown = await setUpTestSchema();
  root = await fs.mkdtemp(path.join(os.tmpdir(), 'folio-merge-kill-'));
});

afterAll(async () => {
  if (space) await deleteTestSpace(space).catch(() => undefined);
  await teardown();
  await fs.rm(root, { recursive: true, force: true });
});

it('a merge killed during its checkout leaves no conflict in pages nobody edited', async () => {
  const run = (dir: string, ...args: string[]) => execFileSync('git', ['-C', dir, '-c', 'user.name=Outside', '-c', 'user.email=outside@example.com', ...args], { stdio: 'pipe' }).toString();
  const user = await authStore.createUser({ email: `merge-${Date.now()}@example.com`, name: 'Merge', passwordHash: 'x', isAdmin: true });
  space = (await storage.createSpace(`Merge ${Date.now()}`, user.id)).slug;
  const page = await storage.createPage({ space, parentPath: '', title: 'Mine', kind: 'doc' });
  const bare = path.join(root, 'remote.git');
  execFileSync('git', ['init', '-q', '--bare', '-b', 'main', bare]);
  await storage.connectSpaceToRepo(space, { repoUrl: bare, branch: 'main' });
  await gitSync.performSync(space);

  // Somebody pushes new files while Folio has a commit of its own: the next merge is a real one, without conflicts.
  const clone = path.join(root, 'clone');
  execFileSync('git', ['clone', '-q', bare, clone]);
  for (let i = 0; i < FILES; i++) await fs.writeFile(path.join(clone, `outside-${i}.md`), `# Outside ${i}\n\nPushed from a clone.\n`);
  run(clone, 'add', '-A');
  run(clone, 'commit', '-qm', 'outside');
  run(clone, 'push', '-q', 'origin', 'HEAD:main');
  await storage.writeDocBody(page.id, '# Mine\n\nA local edit.\n');
  const dir = storage.getRepoDir(space);
  run(dir, 'add', '-A');
  run(dir, 'commit', '-qm', 'local');
  run(dir, 'fetch', '-q', 'origin');

  const attributes = path.join(dir, '.git/info/attributes');
  await fs.mkdir(path.dirname(attributes), { recursive: true });
  await fs.writeFile(attributes, 'outside-*.md filter=slow\n');
  const merge = spawn('git', ['-C', dir, '-c', 'user.name=Folio', '-c', 'user.email=folio@example.com', '-c', 'filter.slow.smudge=sleep 0.05; cat', 'merge', '--no-edit', 'origin/main'], { detached: true, stdio: 'ignore' });
  const exited = new Promise((r) => merge.once('exit', r));
  const arrived = async () => (await fs.readdir(dir)).filter((f) => f.startsWith('outside-')).length;
  while ((await arrived()) < 8 && merge.exitCode === null) await new Promise((r) => setTimeout(r, 5));
  process.kill(-merge.pid!, 'SIGKILL');
  await exited;
  await fs.rm(attributes);
  // Otherwise the kill came too early or too late and the test shows nothing.
  expect(await arrived()).toBeGreaterThan(0);
  expect(await arrived()).toBeLessThan(FILES);

  // What the next owner does.
  await recoverSpaceGit(space);
  await storage.scanSpaceForBoot(space);
  for (let i = 0; i < 3; i++) await gitSync.performSync(space);

  const marked: string[] = [];
  for (const file of await fs.readdir(dir)) if (file.endsWith('.md') && /^<{7} /m.test(await fs.readFile(path.join(dir, file), 'utf8'))) marked.push(file);
  expect(marked).toEqual([]);
  expect(await arrived()).toBe(FILES);
}, 60_000);
