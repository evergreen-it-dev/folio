/**
 * The undo of an interrupted merge (git.settleInterruptedMerge) for paths that are hard to read or to write: longer than
 * PATH_MAX from the root, not UTF-8, equal but for the case, a folder where a file was. Real git, no database. The kill
 * itself is in cluster/mergeKill.integration.test.ts; here the state it leaves is made with `git merge --no-commit`.
 */
import { execFileSync } from 'node:child_process';
import * as fs from 'node:fs/promises';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import * as gitExec from './cluster/gitExec.js';
import * as git from './git.js';
import { isReader, recoverInterruptedMerge } from './gitLocks.js';
let base: string, bare: string, dir: string;
const REAL_PATH = process.env.PATH;
const sh = (d: string, ...a: string[]) => execFileSync('git', ['-C', d, '-c', 'user.name=O', '-c', 'user.email=o@e.com', ...a], { stdio: 'pipe' }).toString();
const exists = (p: string | Buffer) => fs.lstat(p).then(() => true, () => false);
/** Commits files to the remote without a checkout; null takes one away. The names are given byte by byte (latin1). */
function push(files: Record<string, string | null>) {
  const env = { ...process.env, GIT_INDEX_FILE: path.join(bare, 'idx') };
  const run = (args: string[], input?: Buffer | string) => execFileSync('git', ['-C', bare, '-c', 'user.name=O', '-c', 'user.email=o@example.com', '-c', 'core.ignorecase=false', ...args], { env, input, stdio: ['pipe', 'pipe', 'pipe'] }).toString().trim();
  run(['read-tree', 'main']);
  const lines = Object.entries(files).map(([n, t]) => (t === null ? `0 ${'0'.repeat(40)}\t${n}\0` : `100644 ${run(['hash-object', '-w', '--stdin'], t)}\t${n}\0`));
  run(['update-index', '-z', '--index-info'], Buffer.from(lines.join(''), 'latin1'));
  run(['update-ref', 'refs/heads/main', run(['commit-tree', '-p', 'main', '-m', 'x', run(['write-tree'])])]);
}
beforeEach(async () => {
  git.__allowLocalRepoPathsForTests();
  base = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), 'folio-undo-')));
  bare = path.join(base, 'r.git'); dir = path.join(base, 'space');
  const seed = path.join(base, 'seed');
  execFileSync('git', ['init', '-q', '--bare', '-b', 'main', bare]);
  execFileSync('git', ['clone', '-q', bare, seed], { stdio: 'pipe' });
  await fs.mkdir(path.join(seed, 'guide'));
  for (const n of ['mine.md', 'changed.md', 'guide/a.md', 'gone.md']) await fs.writeFile(path.join(seed, n), `# ${n}\n`);
  sh(seed, 'add', '-A'); sh(seed, 'commit', '-qm', 'seed'); sh(seed, 'push', '-q', 'origin', 'HEAD:main');
  execFileSync('git', ['clone', '-q', bare, dir], { stdio: 'pipe' });
});
afterEach(() => {
  process.env.PATH = REAL_PATH;
  try {
    execFileSync('rm', ['-rf', base], { stdio: 'ignore' });
  } catch {
    // Not every rm can take paths this long away; they stay in the temporary folder.
  }
});
const me = { name: 'F', email: 'f@e.com' };
const sync = async () => { await git.fetch(dir, 'main'); return git.mergeFetchedRemote(dir, 'main'); };
/** The state of a merge killed before its commit. */
async function killed(head = true) {
  await fs.appendFile(path.join(dir, 'mine.md'), 'local\n');
  await git.commitAll(dir, 'local', me);
  await git.fetch(dir, 'main');
  const [initialHead, target] = ['HEAD', 'origin/main'].map((r) => sh(dir, 'rev-parse', r).trim());
  await fs.writeFile(path.join(dir, '.git/folio-merge-in-progress.json'), JSON.stringify({ initialHead, target, branch: 'main', createdAt: '', conflictsBefore: [] }));
  try { sh(dir, 'merge', '--no-commit', '--no-ff', 'origin/main'); } catch (e) { if (!await exists(path.join(dir, '.git/MERGE_HEAD'))) throw e; }
  if (!head) await fs.rm(path.join(dir, '.git/MERGE_HEAD'));
  return initialHead!;
}
const settle = () => recoverInterruptedMerge('space', dir, { force: true });
async function undone(head: string) {
  expect(sh(dir, 'rev-parse', 'HEAD').trim()).toBe(head);
  expect(sh(dir, 'status', '--porcelain')).toBe('');
  expect(await exists(path.join(dir, '.git/folio-merge-in-progress.json'))).toBe(false);
  expect((await sync()).conflict).toBe(false);
}
const MAX = process.platform === 'linux' ? 4096 : 1024;
/** Short enough for git inside the clone, too long from the root. */
function deep() { const p = ['0-deep']; while (p.join('/').length + 101 < MAX - 60) p.push('d'.repeat(100)); const r = `${p.join('/')}/page.txt`; return r.replace('0-deep', '0-deep' + 'e'.repeat(MAX - 20 - r.length)); }
/** Read through git, relative to the clone. */
const text = (rel: string) => sh(dir, 'cat-file', '-p', sh(dir, 'hash-object', '-w', '--', rel).trim());

it('a merge git refuses for a name no file system holds leaves nothing behind', async () => {
  const d = deep(); push({ [d]: 'one\n' }); await sync();
  push({ [d]: 'two\n', [`${'n'.repeat(256)}.md`]: 'x' });
  await expect(sync()).rejects.toThrow(/too long/i);
  expect(await exists(path.join(dir, '.git/folio-merge-in-progress.json'))).toBe(false);
  expect(text(d)).toBe('one\n');
}, 60_000);
it.each([true, false])('a file too long from the root, changed or taken away, comes back (MERGE_HEAD: %s)', async (h) => {
  const d = deep(), g = d.replace('page', 'gone');
  push({ [d]: 'one\n', [g]: 'here\n' }); await sync();
  push({ [d]: 'two\n', [g]: null, 'changed.md': 'c\n' });
  const head = await killed(h); expect(text(d)).toBe('two\n');
  expect(await settle()).toBe('undone');
  expect(text(d)).toBe('one\n'); expect(text(g)).toBe('here\n');
  await undone(head);
}, 60_000);
it('one the merge added goes, unless somebody edited it since', async () => {
  const d = deep(); push({ [d]: 'new\n', 'changed.md': 'c\n' });
  await killed(); expect(await settle()).toBe('undone');
  expect(() => text(d)).toThrow(); expect(sh(dir, 'status', '--porcelain')).toBe('');
  expect(await fs.readdir(dir)).not.toContain(d.split('/')[0]);
  // The same with an edit in it, which stays and is committed.
  await killed();
  // Only git writes there.
  const edited = execFileSync('git', ['-C', dir, 'hash-object', '-w', '--stdin'], { input: 'edited\n' }).toString().trim();
  sh(dir, 'update-index', '--add', '--cacheinfo', `100644,${edited},${d}`);
  sh(dir, 'checkout-index', '-f', '--', d);
  expect(await settle()).toBe('undone'); expect(text(d)).toBe('edited\n');
  await git.commitAll(dir, 'l', me); expect(sh(dir, 'show', `HEAD:${d}`)).toBe('edited\n'); expect((await sync()).conflict).toBe(true);
}, 60_000);
it('a folder in its place, and the other way round', async () => {
  const d = deep(); push({ [d]: 'one\n' }); await sync();
  push({ [d]: null, [`${d}/x`]: 'x\n' }); let head = await killed(); expect(await settle()).toBe('undone'); expect(text(d)).toBe('one\n'); await undone(head);
  push({ [d]: 'back\n', [`${d}/x`]: null }); head = await killed(); expect(await settle()).toBe('undone'); expect(text(`${d}/x`)).toBe('x\n'); await undone(head);
}, 60_000);
it('a path that does not fit under the staging folder or into the quarantine', async () => {
  let r = '0-deep'; while (path.join(dir, r).length + 102 < MAX - 15) r += `/${'d'.repeat(100)}`;
  r += `/${'p'.repeat(MAX - 10 - path.join(dir, r).length)}`;
  push({ [r]: 'one\n' }); await sync(); push({ [r]: 'two and more\n', 'changed.md': 'c\n' });
  const head = await killed(); await fs.truncate(path.join(dir, r), 3);
  expect(await settle()).toBe('undone'); expect(await fs.readFile(path.join(dir, r), 'utf8')).toBe('one\n');
  await undone(head);
}, 60_000);
it('a name that differs from a tracked one only in case', async () => {
  push({ 'MINE.md': 'theirs\n', 'CHANGED.md': 'x\n', 'changed.md': 'y\n' });
  const head = await killed(); expect(await settle()).toBe('undone');
  expect(await fs.readFile(path.join(dir, 'mine.md'), 'utf8')).toContain('local'); expect(sh(dir, 'status', '--porcelain')).toBe(''); expect(sh(dir, 'rev-parse', 'HEAD').trim()).toBe(head);
}, 60_000);
it('a folder in place of a file and a file in place of a folder', async () => {
  push({ 'changed.md': null, 'changed.md/in.md': 'x\n', 'guide/a.md': null, guide: 'f\n' });
  const head = await killed(); expect(await settle()).toBe('undone'); await undone(head);
}, 60_000);
it.runIf(process.platform === 'linux')('names that are not UTF-8', async () => {
  push({ '0-caf\xe9.txt': 'one\n' }); await sync(); push({ '0-caf\xe9.txt': 'two\n', '0-\xff/n\xfe.txt': 'n\n' });
  const head = await killed(); expect(await settle()).toBe('undone'); await undone(head);
}, 60_000);
it.skipIf(process.getuid?.() === 0)('a file nobody may read does not stop the others', async () => {
  push({ 'new1.md': '1\n', 'new2.md': '2\n', 'changed.md': 'c\n', 'gone.md': null });
  await killed(); await fs.chmod(path.join(dir, 'new1.md'), 0);
  expect(await settle()).toBe('undone');
  expect(sh(dir, 'status', '--porcelain')).toBe('?? new1.md\n');
}, 60_000);
it('a full disk is not taken for a path that cannot be written', async () => {
  push({ 'changed.md': 'c\n' }); const head = await killed();
  const real = execFileSync('which', ['git']).toString().trim(); const bin = path.join(base, 'bin'); await fs.mkdir(bin);
  await fs.writeFile(path.join(bin, 'git'), `#!/bin/sh\n[ "$1" = checkout-index ] && { echo "error: unable to write file: No space left on device" >&2; exit 1; }\nexec ${real} "$@"\n`, { mode: 0o755 });
  process.env.PATH = `${bin}:${REAL_PATH}`; expect(await settle()).toBe('left'); process.env.PATH = REAL_PATH;
  expect(await settle()).toBe('undone'); await undone(head);
}, 60_000);
it('tells a git that only reads from one that may write', () => {
  expect(isReader(['git', '-C', '/x', '-c', 'a=b', '--literal-pathspecs', 'log', '-p'])).toBe(true);
  expect(isReader(['/usr/lib/git-core/git', 'merge', 'log'])).toBe(false);
  expect(isReader(['git-remote-https', 'x'])).toBe(true);
  expect(isReader(['git', 'fetch', 'origin'])).toBe(false);
  expect(isReader(['git'])).toBe(false); expect(isReader([''])).toBe(false);
});

it('many paths that do not fit under the staging folder do not take a process each', async () => {
  const depth = MAX - 24 - Buffer.byteLength(dir) - 1;
  let folder = '0-deep';
  while (folder.length + 102 < depth) folder += `/${'d'.repeat(100)}`;
  folder += 'e'.repeat(Math.max(0, Math.min(100, depth - folder.length)));
  const names = Array.from({ length: 300 }, (_, i) => `${folder}/${String(i).padStart(3, '0')}.txt`);
  expect(`${dir}/${names[0]}`.length).toBeLessThan(MAX);
  expect(`${dir}/.git/folio-merge-undo/${names[0]}`.length).toBeGreaterThanOrEqual(MAX);
  push(Object.fromEntries(names.map((n) => [n, 'one\n'])));
  await sync();
  push(Object.fromEntries(names.map((n) => [n, 'two\n'])));
  const head = await killed();
  const spy = vi.spyOn(gitExec, 'spawnGit');
  expect(await settle()).toBe('undone');
  expect(spy.mock.calls.length).toBeLessThan(40);
  spy.mockRestore();
  expect(await fs.readFile(path.join(dir, names[299]!), 'utf8')).toBe('one\n');
  await undone(head);
}, 60_000);

describe('submodules', () => {
  /** Commits to the remote: a commit id where a submodule stands, null for nothing. */
  function pushLinks(links: Record<string, string | null>) {
    const env = { ...process.env, GIT_INDEX_FILE: path.join(bare, 'idx') };
    const run = (args: string[], input?: string) => execFileSync('git', ['-C', bare, '-c', 'user.name=O', '-c', 'user.email=o@example.com', ...args], { env, input, stdio: ['pipe', 'pipe', 'pipe'] }).toString().trim();
    run(['read-tree', 'main']);
    run(['update-index', '-z', '--index-info'], Object.entries(links).map(([n, id]) => (id ? `160000 ${id}\t${n}\0` : `0 ${'0'.repeat(40)}\t${n}\0`)).join(''));
    run(['update-ref', 'refs/heads/main', run(['commit-tree', '-p', 'main', '-m', 'x', run(['write-tree'])])]);
  }
  const [ONE, TWO] = ['1'.repeat(40), '2'.repeat(40)];

  it('a file that made way for one comes back, and the folders of new ones go', async () => {
    pushLinks({ 'changed.md': ONE, 'libs/new': TWO });
    const head = await killed();
    expect((await fs.lstat(path.join(dir, 'changed.md'))).isDirectory()).toBe(true);
    expect(await settle()).toBe('undone');
    expect(await fs.readFile(path.join(dir, 'changed.md'), 'utf8')).toBe('# changed.md\n');
    expect(await exists(path.join(dir, 'libs'))).toBe(false);
    await undone(head);
  }, 60_000);

  it.each([true, false])('the space is held while somebody\'s file stands in the way (MERGE_HEAD: %s)', async (h) => {
    pushLinks({ 'changed.md': ONE });
    const head = await killed(h);
    await fs.writeFile(path.join(dir, 'changed.md/mine.txt'), 'mine\n');
    expect(await settle()).toBe('left');
    expect(await exists(path.join(dir, '.git/folio-merge-in-progress.json'))).toBe(true);
    await expect(git.commitAll(dir, 'no', me)).rejects.toThrow(/interrupted merge/);
    expect(await fs.readFile(path.join(dir, 'changed.md/mine.txt'), 'utf8')).toBe('mine\n');
    await fs.rename(path.join(dir, 'changed.md/mine.txt'), path.join(base, 'mine.txt'));
    expect(await settle()).toBe('undone');
    await undone(head);
  }, 60_000);

  it('one that went away or became a file is there again', async () => {
    pushLinks({ sub: ONE, 'deep/other': TWO });
    await sync();
    pushLinks({ sub: null });
    push({ 'deep/other': 'a file now\n' });
    const head = await killed();
    expect(await exists(path.join(dir, 'sub'))).toBe(false);
    expect(await settle()).toBe('undone');
    for (const p of ['sub', 'deep/other']) expect((await fs.lstat(path.join(dir, p))).isDirectory()).toBe(true);
    expect(sh(dir, 'status', '--porcelain')).toBe('');
    expect(sh(dir, 'rev-parse', 'HEAD').trim()).toBe(head);
  }, 60_000);
});
