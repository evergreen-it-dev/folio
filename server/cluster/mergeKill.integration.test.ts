/**
 * SIGKILL while a real `git merge` works (issue #39, review item 5). Git writes the files first, then the index, then
 * MERGE_HEAD or the commit: whatever a kill leaves, the next start neither takes files of the remote for new local pages
 * nor loses an edit or a restricted file.
 *
 * Folio itself runs in a child process (performSync), its git stops at a chosen point (a smudge filter or a hook that
 * waits), and both are killed there. Real git, real PostgreSQL. The states nothing can be stopped in are written by hand.
 */
import { execFileSync, spawn } from 'node:child_process';
import * as fs from 'node:fs/promises';
import { createRequire } from 'node:module';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import type * as Y from 'yjs';
import type { User } from '../../shared/contracts.js';
import * as authStore from '../auth/store.js';
import * as collab from '../collab.js';
import { deleteTestSpace, setUpTestSchema } from '../db/testSchema.js';
import * as git from '../git.js';
import { STALE_LOCK_AGE_MS, recoverInterruptedMerge, releaseStaleLocksAtBoot } from '../gitLocks.js';
import { readyToScan } from '../gitRestricted.js';
import * as gitSync from '../gitSync.js';
import * as pageAccess from '../pageAccess.js';
import { withSpaceWrite } from '../spaceWrites.js';
import * as storage from '../storage.js';
import { parseClusterConfig } from './config.js';
import * as gitExec from './gitExec.js';
import * as cluster from './index.js';
import { AcquisitionAborted, recoverSpaceGit } from './recovery.js';

const ROOT = path.resolve(import.meta.dirname, '../..');
const MODES = ['off', 'hot-standby'] as const;
type Mode = (typeof MODES)[number];
/** Where git waits: writing `outside-05.md`, before its commit (MERGE_HEAD is there), right after the merge, or after the commit of a conflicted one. */
type Point = 'checkout' | 'commit' | 'done' | 'conflict committed';

let teardown: () => Promise<void>;
let root: string;
let owner: User;
const spaces: string[] = [];

const sh = (dir: string, ...args: string[]) =>
  execFileSync('git', ['-C', dir, '-c', 'user.name=Outside', '-c', 'user.email=outside@example.com', ...args], { stdio: 'pipe' }).toString();
const exists = (p: string) => fs.lstat(p).then(() => true, () => false);

beforeAll(async () => {
  git.__allowLocalRepoPathsForTests();
  teardown = await setUpTestSchema();
  root = await fs.mkdtemp(path.join(os.tmpdir(), 'folio-merge-kill-'));
  owner = await authStore.createUser({ email: `merge-${Date.now()}@example.com`, name: 'Merge', passwordHash: 'x', isAdmin: true });
}, 60_000);

afterAll(async () => {
  gitSync.cancelAllQuietTimers();
  for (const s of spaces) await deleteTestSpace(s).catch(() => undefined);
  await teardown();
  await fs.rm(root, { recursive: true, force: true });
});

interface Fixture {
  slug: string;
  dir: string;
  bare: string;
  clone: string;
  /** While this file exists, git waits at the chosen point. */
  armed: string;
  marker: string;
}

const outside = (i: number) => `outside-${String(i).padStart(2, '0')}.md`;
const FILES = 10;

/** A connected space with a synced tree, and a remote that then adds, changes, deletes and moves files. */
async function fixture(opts: { local?: boolean; conflict?: boolean; secret?: boolean } = {}): Promise<Fixture> {
  const tag = `${Date.now()}-${spaces.length}`;
  const slug = (await storage.createSpace(`Merge ${tag}`, owner.id)).slug;
  spaces.push(slug);
  const dir = storage.getRepoDir(slug);
  const base = path.join(root, tag);
  const f: Fixture = { slug, dir, bare: path.join(base, 'remote.git'), clone: path.join(base, 'clone'), armed: path.join(base, 'armed'), marker: path.join(dir, '.git', 'folio-merge-in-progress.json') };
  await fs.mkdir(path.join(dir, 'guide'));
  for (const [name, title] of [['changed.md', 'Changed'], ['deleted.md', 'Deleted'], ['guide/moved.md', 'Moved'], ['mine.md', 'Mine']]) await fs.writeFile(path.join(dir, name!), `# ${title}\n\nFirst text.\n`);
  await storage.scanSpace(slug);
  execFileSync('git', ['init', '-q', '--bare', '-b', 'main', f.bare]);
  await storage.connectSpaceToRepo(slug, { repoUrl: f.bare, branch: 'main' });
  expect((await gitSync.performSync(slug)).status).toBe('clean');
  if (opts.secret) {
    const page = await storage.createPage({ space: slug, parentPath: '', title: 'Outside 03', kind: 'doc' });
    await storage.writeDocBody(page.id, '# Outside 03\n\nTHE-SECRET\n');
    await pageAccess.setAccess(owner, await storage.requireEntry(page.id), 'restricted', []);
    expect((await storage.requireEntry(page.id)).relPath).toBe(outside(3));
    expect((await gitSync.performSync(slug)).status).toBe('clean');
  }

  execFileSync('git', ['clone', '-q', f.bare, f.clone]);
  for (let i = 0; i < FILES; i++) await fs.writeFile(path.join(f.clone, outside(i)), `# Outside ${i}\n\nPushed from a clone.\n`);
  await fs.appendFile(path.join(f.clone, 'changed.md'), '\nChanged by the remote.\n');
  sh(f.clone, 'rm', '-q', 'deleted.md');
  await fs.mkdir(path.join(f.clone, 'handbook'));
  sh(f.clone, 'mv', 'guide/moved.md', 'handbook/moved.md');
  if (opts.conflict) await fs.appendFile(path.join(f.clone, 'mine.md'), '\nTheir line.\n');
  sh(f.clone, 'add', '-A');
  sh(f.clone, 'commit', '-qm', 'outside');
  sh(f.clone, 'push', '-q', 'origin', 'HEAD:main');
  // An edit of Folio's own: the next merge needs a commit. Without one it is a fast-forward.
  if (opts.local !== false) await fs.appendFile(path.join(dir, 'mine.md'), '\nA local edit.\n');

  // The wait: writes the pid of the git that runs it, then holds it up for as long as it is armed.
  const wait = path.join(base, 'wait.sh');
  await fs.writeFile(wait, `#!/bin/sh\nif [ -e '${f.armed}' ]; then echo $PPID > '${f.armed}.pid'; while [ -e '${f.armed}' ]; do sleep 0.05; done; fi\n`, { mode: 0o755 });
  return f;
}

async function waitAt(f: Fixture, point: Point): Promise<void> {
  const wait = `${path.dirname(f.armed)}/wait.sh`;
  if (point === 'checkout') {
    await fs.mkdir(path.join(f.dir, '.git/info'), { recursive: true });
    await fs.writeFile(path.join(f.dir, '.git/info/attributes'), `${outside(5)} filter=wait\n`);
    // `exec` keeps git itself the parent of the script.
    sh(f.dir, 'config', 'filter.wait.smudge', `cat; exec ${wait}`);
  } else {
    // Only the merge has a MERGE_HEAD, runs post-merge or has that subject: the commit before it does not wait.
    const [hook, only] = {
      commit: ['commit-msg', '[ -e .git/MERGE_HEAD ] || exit 0\n'],
      done: ['post-merge', ''],
      'conflict committed': ['post-commit', `[ "$(git log -1 --format=%s)" = 'merge with conflicts' ] || exit 0\n`],
    }[point];
    await fs.writeFile(path.join(f.dir, '.git/hooks', hook!), `#!/bin/sh\n${only}exec ${wait}\n`, { mode: 0o755 });
  }
  await fs.writeFile(f.armed, '');
}

const waitingGit = async (f: Fixture): Promise<number> => {
  await vi.waitFor(async () => expect(await fs.readFile(`${f.armed}.pid`, 'utf8')).toMatch(/^\d+\n$/), { timeout: 30_000, interval: 20 });
  return Number(await fs.readFile(`${f.armed}.pid`, 'utf8'));
};
const gone = (pid: number) => vi.waitFor(() => expect(() => process.kill(pid, 0)).toThrow(), { timeout: 10_000, interval: 20 });

/** Starts Folio's sync in a process of its own, as far as `point`. */
async function syncUntil(f: Fixture, point: Point): Promise<{ folio: number; merge: number }> {
  await waitAt(f, point);
  const code = `
    const git = await import('./server/git.ts');
    git.__allowLocalRepoPathsForTests();
    const { performSync } = await import('./server/gitSync.ts');
    console.log(JSON.stringify(await performSync(${JSON.stringify(f.slug)})));`;
  const child = spawn(process.execPath, ['--import', 'tsx', '--input-type=module', '-e', code], { cwd: ROOT, env: process.env, stdio: ['ignore', 'pipe', 'pipe'] });
  let output = '';
  child.stdout.on('data', (d) => (output += String(d)));
  child.stderr.on('data', (d) => (output += String(d)));
  const early = new Promise<never>((_, reject) => child.once('exit', () => reject(new Error(`the sync ended before git waited: ${output}`))));
  early.catch(() => undefined);
  const merge = await Promise.race([waitingGit(f), early]);
  return { folio: child.pid!, merge };
}

/** SIGKILL of Folio and of the git it runs (the merge, or `expected`), at `point`. */
async function killAt(f: Fixture, point: Point, expected = /^\S*git .*\bmerge --no-edit\b/): Promise<void> {
  const { folio, merge } = await syncUntil(f, point);
  const command = execFileSync('ps', ['-o', 'args=', '-p', String(merge)]).toString();
  process.kill(folio, 'SIGKILL');
  process.kill(merge, 'SIGKILL');
  await gone(merge);
  await fs.rm(f.armed);
  expect(command).toMatch(expected);
}

/** Runs `fn` with a git that has no `merge-tree --write-tree`, as before 2.38 (`--stdin`: 2.39). */
async function withoutMergeTree<T>(f: Fixture, fn: () => Promise<T>): Promise<T> {
  const bin = path.join(path.dirname(f.armed), 'old-git');
  const real = execFileSync('which', ['git']).toString().trim();
  await fs.mkdir(bin, { recursive: true });
  await fs.writeFile(path.join(bin, 'git'), `#!/bin/sh\n[ "$1" = merge-tree ] && exit 129\nexec ${real} "$@"\n`, { mode: 0o755 });
  const { PATH } = process.env;
  process.env.PATH = `${bin}:${PATH}`;
  try {
    return await fn();
  } finally {
    process.env.PATH = PATH;
  }
}

/** Content by repository path of what was put aside in .git/folio-quarantine. */
async function quarantined(f: Fixture): Promise<Record<string, string>> {
  const top = path.join(f.dir, '.git/folio-quarantine');
  const out: Record<string, string> = {};
  for (const e of await fs.readdir(top, { recursive: true, withFileTypes: true }).catch(() => [])) {
    const file = path.join(e.parentPath, e.name);
    if (e.isFile()) out[path.relative(top, file).split(path.sep).slice(1).join('/')] = await fs.readFile(file, 'utf8');
  }
  return out;
}

const recover = (mode: Mode, f: Fixture): Promise<unknown> => (mode === 'off' ? releaseStaleLocksAtBoot([f.slug]) : recoverSpaceGit(f.slug));

const LEFTOVERS = ['MERGE_HEAD', 'index.lock', 'folio-merge-in-progress.json', 'folio-merge-undo'];
async function expectSettled(f: Fixture, head: string): Promise<void> {
  expect(sh(f.dir, 'rev-parse', 'HEAD').trim()).toBe(head);
  expect(sh(f.dir, 'status', '--porcelain')).toBe('');
  for (const name of LEFTOVERS) expect(await exists(path.join(f.dir, '.git', name)), name).toBe(false);
}
/** The merge is gone without a trace: HEAD, index and every file as before it. */
async function expectUndone(f: Fixture, head: string): Promise<void> {
  await expectSettled(f, head);
  expect(await exists(path.join(f.dir, 'handbook'))).toBe(false);
}

/** What the next start does after recovery: both sides end up with the same files and no conflict. */
async function expectMerged(f: Fixture): Promise<void> {
  await storage.scanSpaceForBoot(f.slug);
  expect(await exists(f.marker)).toBe(false);
  for (let i = 0; i < 2; i++) expect(await gitSync.performSync(f.slug)).toMatchObject({ status: 'clean', ahead: 0, behind: 0 });
  expect(await git.listConflictedFiles(f.dir)).toEqual([]);
  for (let i = 0; i < FILES; i++) expect(await exists(path.join(f.dir, outside(i))), outside(i)).toBe(true);
  expect(await fs.readFile(path.join(f.dir, 'changed.md'), 'utf8')).toContain('Changed by the remote.');
  expect(await exists(path.join(f.dir, 'deleted.md'))).toBe(false);
  expect(await exists(path.join(f.dir, 'guide/moved.md'))).toBe(false);
  expect(await exists(path.join(f.dir, 'handbook/moved.md'))).toBe(true);
  expect(sh(f.bare, 'rev-parse', 'main')).toBe(sh(f.dir, 'rev-parse', 'HEAD'));
}

describe.each(MODES)('a git merge killed with its Folio, recovery in mode %s', (mode) => {
  it('in the middle of the checkout, before MERGE_HEAD: undone, then merged without a conflict', async () => {
    const f = await fixture();
    await killAt(f, 'checkout');
    const marker = JSON.parse(await fs.readFile(f.marker, 'utf8'));
    const head = sh(f.dir, 'rev-parse', 'HEAD').trim();
    expect(marker).toEqual({ initialHead: head, target: sh(f.bare, 'rev-parse', 'main').trim(), branch: 'main', createdAt: expect.stringMatching(/^\d{4}-.*Z$/), conflictsBefore: [] });
    // Really half way: some files are there, some are not, and git left its lock.
    expect(await exists(path.join(f.dir, outside(4)))).toBe(true);
    expect(await exists(path.join(f.dir, outside(9)))).toBe(false);
    expect(await exists(path.join(f.dir, '.git/index.lock'))).toBe(true);
    expect(await exists(path.join(f.dir, '.git/MERGE_HEAD'))).toBe(false);
    // The kill can also cut a file short.
    await fs.truncate(path.join(f.dir, outside(4)), 7);
    await fs.truncate(path.join(f.dir, 'changed.md'), 20);
    const half = await fs.readFile(path.join(f.dir, 'changed.md'), 'utf8');
    const warn = vi.spyOn(console, 'warn');
    await recover(mode, f);
    const said = warn.mock.calls.flat().join('\n');
    warn.mockRestore();
    await expectUndone(f, head);
    // Nobody can tell such a file from one that was shortened by hand: both copies are kept.
    expect(await quarantined(f)).toEqual({ 'changed.md': half, [outside(4)]: '# Outsi' });
    expect(said).toContain('"changed.md" is, or may be, only the beginning of its merged version');
    expect(said).not.toContain('restricted');
    await expectMerged(f);
  }, 60_000);

  it('after MERGE_HEAD: undone, then merged without a conflict', async () => {
    const f = await fixture();
    await killAt(f, 'commit');
    const head = sh(f.dir, 'rev-parse', 'HEAD').trim();
    expect(await exists(path.join(f.dir, '.git/MERGE_HEAD'))).toBe(true);
    await recover(mode, f);
    await expectUndone(f, head);
    await expectMerged(f);
  }, 60_000);

  it.each([['a merge commit', true], ['a fast-forward', false]])('after %s was completed: it stays', async (_, local) => {
    const f = await fixture({ local });
    await killAt(f, 'done');
    const head = sh(f.dir, 'rev-parse', 'HEAD').trim();
    const target = sh(f.bare, 'rev-parse', 'main').trim();
    expect(sh(f.dir, 'rev-list', '--parents', '-1', 'HEAD').trim().split(' ')).toHaveLength(local ? 3 : 2);
    expect(head === target).toBe(!local);
    expect(await exists(f.marker)).toBe(true);
    // Killed between the commit and git's own clean-up.
    if (local) await fs.writeFile(path.join(f.dir, '.git/MERGE_HEAD'), `${target}\n`);
    await recover(mode, f);
    await expectSettled(f, head);
    await expectMerged(f);
  }, 60_000);

  it('a fast-forward in the middle of its checkout: undone', async () => {
    const f = await fixture({ local: false });
    await killAt(f, 'checkout');
    const head = sh(f.dir, 'rev-parse', 'HEAD').trim();
    await recover(mode, f);
    await expectUndone(f, head);
    await expectMerged(f);
  }, 60_000);

  it('keeps what somebody wrote after the kill, and files git ignores', async () => {
    const f = await fixture();
    // One of them is at a path the merge had not reached yet, with the very bytes the remote has there.
    await fs.appendFile(path.join(f.dir, '.git/info/exclude'), `\nignored.txt\n${outside(8)}\n`);
    await fs.writeFile(path.join(f.dir, 'ignored.txt'), 'ignored');
    await fs.copyFile(path.join(f.clone, outside(8)), path.join(f.dir, outside(8)));
    await killAt(f, 'checkout');
    await fs.appendFile(path.join(f.dir, 'changed.md'), '\nEdited since.\n');
    await fs.appendFile(path.join(f.dir, outside(1)), '\nEdited since.\n');
    await fs.writeFile(path.join(f.dir, 'new.md'), '# New\n');
    await recover(mode, f);
    expect(await fs.readFile(path.join(f.dir, 'changed.md'), 'utf8')).toContain('Edited since.');
    expect(await fs.readFile(path.join(f.dir, outside(1)), 'utf8')).toContain('Edited since.');
    expect(await fs.readFile(path.join(f.dir, 'new.md'), 'utf8')).toBe('# New\n');
    expect(await fs.readFile(path.join(f.dir, 'ignored.txt'), 'utf8')).toBe('ignored');
    expect(await exists(path.join(f.dir, outside(8)))).toBe(true);
    expect(await exists(path.join(f.dir, outside(2)))).toBe(false);
    expect(await exists(f.marker)).toBe(false);
  }, 60_000);

  it.each(['checkout', 'commit', 'done'] as const)('a restricted page set aside for the merge comes back and stays out of git (killed at: %s)', async (point) => {
    const f = await fixture({ secret: true });
    await killAt(f, point);
    const held = path.join(f.dir, '.git/folio-held', outside(3));
    expect(await fs.readFile(held, 'utf8')).toContain('THE-SECRET');
    await recover(mode, f);
    expect(await exists(held)).toBe(false);
    expect(await fs.readFile(path.join(f.dir, outside(3)), 'utf8')).toContain('THE-SECRET');
    await expectMerged(f);
    expect(await fs.readFile(path.join(f.dir, outside(3)), 'utf8')).toContain('THE-SECRET');
    expect(execFileSync('git', ['-C', f.bare, 'cat-file', '--batch-all-objects', '--batch']).toString()).not.toContain('THE-SECRET');
    expect(sh(f.dir, 'log', '--all', '-p')).not.toContain('THE-SECRET');
  }, 60_000);

  it('a conflicted merge before its commit: undone, and the next sync reports the conflict', async () => {
    const f = await fixture({ conflict: true });
    await killAt(f, 'checkout');
    const head = sh(f.dir, 'rev-parse', 'HEAD').trim();
    expect(await fs.readFile(path.join(f.dir, 'mine.md'), 'utf8')).toMatch(/^<{7} HEAD$/m);
    await recover(mode, f);
    await expectUndone(f, head);
    expect((await gitSync.performSync(f.slug)).status).toBe('conflict');
    expect(await exists(f.marker)).toBe(false);
    expect((await git.readConflictLedger(f.dir)).map((r) => r.path)).toEqual(['mine.md']);
    expect(sh(f.dir, 'rev-list', '--parents', '-1', 'HEAD').trim().split(' ')).toHaveLength(3);
  }, 60_000);

  it.each(['checkout', 'commit'] as const)('what the merge wrote cannot be told: everything waits for a recovery that can (killed at: %s)', async (point) => {
    const f = await fixture({ secret: true, conflict: point === 'checkout' });
    await killAt(f, point);
    const head = sh(f.dir, 'rev-parse', 'HEAD').trim();
    const held = path.join(f.dir, '.git/folio-held', outside(3));
    const mine = await fs.readFile(path.join(f.dir, 'mine.md'), 'utf8');
    if (point === 'checkout') expect(mine).toMatch(/^<{7} HEAD$/m);
    await withoutMergeTree(f, async () => {
      const warn = vi.spyOn(console, 'warn');
      await recover(mode, f);
      expect(await exists(f.marker)).toBe(true);
      expect(warn.mock.calls.flat().join('\n')).toMatch(/cannot be told.*nothing is undone or committed/);
      warn.mockRestore();
      expect(await recoverInterruptedMerge(f.slug, f.dir)).toBe('left');
      expect(await gitSync.performSync(f.slug)).toMatchObject({ status: 'error', lastError: expect.stringMatching(/interrupted merge/) });
      expect((await storage.scanSpaceForBoot(f.slug)).filesRead).toBe(0);
    });
    expect(await exists(f.marker)).toBe(true);
    expect(sh(f.dir, 'rev-parse', 'HEAD').trim()).toBe(head);
    expect(await fs.readFile(path.join(f.dir, 'mine.md'), 'utf8')).toBe(mine);
    expect(await exists(path.join(f.dir, outside(4)))).toBe(true);
    expect(await fs.readFile(held, 'utf8')).toContain('THE-SECRET');
    await recover(mode, f);
    await expectUndone(f, head);
    expect(await fs.readFile(path.join(f.dir, outside(3)), 'utf8')).toContain('THE-SECRET');
  }, 60_000);

  it('a refused merge of unrelated histories does not block the space, whatever was edited since', async () => {
    const f = await fixture();
    await git.commitAll(f.dir, 'local', { name: 'Folio', email: 'folio@example.com' });
    sh(f.clone, 'checkout', '-q', '--orphan', 'unrelated');
    sh(f.clone, 'commit', '-qm', 'unrelated');
    sh(f.clone, 'push', '-qf', 'origin', 'HEAD:main');
    await git.fetch(f.dir, 'main');
    const [initialHead, target] = ['HEAD', 'origin/main'].map((rev) => sh(f.dir, 'rev-parse', rev).trim());
    await fs.writeFile(f.marker, JSON.stringify({ initialHead, target, branch: 'main', createdAt: new Date().toISOString(), conflictsBefore: [] }));
    await fs.appendFile(path.join(f.dir, 'changed.md'), '\nEdited since.\n');
    await recover(mode, f);
    expect(await exists(f.marker)).toBe(false);
    expect(await fs.readFile(path.join(f.dir, 'changed.md'), 'utf8')).toContain('Edited since.');
    expect((await gitSync.performSync(f.slug)).lastError).toMatch(/unrelated histories/);
    expect(sh(f.dir, 'show', 'HEAD:changed.md')).toContain('Edited since.');
  }, 60_000);

  describe('the records of conflicts without text markers', () => {
    const CONFLICT_COMMIT = /^\S*git .*\bcommit -m merge with conflicts/;
    const older = { path: 'mine.md', kind: 'binary' as const, oursSha: '1'.repeat(40), theirsSha: '2'.repeat(40) };
    const paths = async (f: Fixture) => (await git.readConflictLedger(f.dir)).map((r) => `${r.kind} ${r.path}`).sort();
    const ALL = ['binary logo.bin', 'binary mine.md', 'deleted deleted.md'];
    const pushFromClone = (f: Fixture, message: string) => {
      sh(f.clone, 'add', '-A');
      sh(f.clone, 'commit', '-qm', message);
      sh(f.clone, 'push', '-q', 'origin', 'HEAD:main');
    };
    /** One conflict of an earlier merge is unresolved, and the next merge brings a deletion and a binary one. */
    const conflicted = async () => {
      const f = await fixture();
      await git.writeConflictLedger(f.dir, [older]);
      await fs.writeFile(path.join(f.clone, 'logo.bin'), 'theirs\0');
      pushFromClone(f, 'logo');
      await fs.writeFile(path.join(f.dir, 'logo.bin'), 'ours\0');
      await fs.appendFile(path.join(f.dir, 'deleted.md'), '\nEdited here.\n');
      return f;
    };

    it('go with a merge undone before its commit, the older one stays', async () => {
      const f = await conflicted();
      await killAt(f, 'commit', CONFLICT_COMMIT);
      const head = sh(f.dir, 'rev-parse', 'HEAD').trim();
      expect(await paths(f)).toEqual(ALL);
      await recover(mode, f);
      await expectUndone(f, head);
      expect(await git.readConflictLedger(f.dir)).toEqual([older]);
      // The remote takes this side of both: the next merge has no conflict, and only the older one holds the push up.
      for (const name of ['logo.bin', 'deleted.md']) await fs.copyFile(path.join(f.dir, name), path.join(f.clone, name));
      pushFromClone(f, 'resolved');
      await gitSync.performSync(f.slug);
      expect(await git.readConflictLedger(f.dir)).toEqual([older]);
      await git.writeConflictLedger(f.dir, (await git.readConflictLedger(f.dir)).filter((r) => r.path !== older.path));
      expect(await gitSync.performSync(f.slug)).toMatchObject({ status: 'clean', ahead: 0, behind: 0 });
      expect(sh(f.bare, 'rev-parse', 'main')).toBe(sh(f.dir, 'rev-parse', 'HEAD'));
    }, 60_000);

    it('stay when the conflict was committed', async () => {
      const f = await conflicted();
      await killAt(f, 'conflict committed', CONFLICT_COMMIT);
      const head = sh(f.dir, 'rev-parse', 'HEAD').trim();
      expect(sh(f.dir, 'rev-list', '--parents', '-1', 'HEAD').trim().split(' ')).toHaveLength(3);
      expect(await exists(f.marker)).toBe(true);
      await recover(mode, f);
      await expectSettled(f, head);
      expect(await paths(f)).toEqual(ALL);
      expect((await gitSync.performSync(f.slug)).lastError).toMatch(/unresolved conflicts remain/);
    }, 60_000);

    it('stay when the marker does not say what was there before', async () => {
      const f = await conflicted();
      await killAt(f, 'commit', CONFLICT_COMMIT);
      const head = sh(f.dir, 'rev-parse', 'HEAD').trim();
      const { atime, mtime } = await fs.stat(f.marker);
      const { conflictsBefore: _, ...marker } = JSON.parse(await fs.readFile(f.marker, 'utf8'));
      await fs.writeFile(f.marker, JSON.stringify(marker));
      await fs.utimes(f.marker, atime, mtime);
      await recover(mode, f);
      await expectUndone(f, head);
      expect(await paths(f)).toEqual(ALL);
    }, 60_000);
  });

  it('nothing to merge: the marker goes, nothing else changes', async () => {
    const f = await fixture();
    expect((await gitSync.performSync(f.slug)).status).toBe('clean');
    const head = sh(f.dir, 'rev-parse', 'HEAD').trim();
    const target = sh(f.dir, 'rev-parse', 'HEAD^2').trim();
    await fs.writeFile(f.marker, JSON.stringify({ initialHead: head, target, branch: 'main', createdAt: new Date().toISOString() }));
    await fs.appendFile(path.join(f.dir, 'mine.md'), '\nNot committed yet.\n');
    const before = sh(f.dir, 'diff');
    await recover(mode, f);
    expect(await exists(f.marker)).toBe(false);
    expect(sh(f.dir, 'rev-parse', 'HEAD').trim()).toBe(head);
    expect(sh(f.dir, 'diff')).toBe(before);
  }, 60_000);

  it('HEAD moved by somebody since: nothing is undone', async () => {
    const f = await fixture();
    await killAt(f, 'checkout');
    await fs.rm(path.join(f.dir, '.git/index.lock'));
    sh(f.dir, 'add', outside(0));
    sh(f.dir, 'commit', '-qm', 'by hand');
    const before = [sh(f.dir, 'rev-parse', 'HEAD'), sh(f.dir, 'status', '--porcelain')];
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    await recover(mode, f);
    expect(warn.mock.calls.flat().join('\n')).toMatch(/nothing is undone, check the repository/);
    warn.mockRestore();
    expect([sh(f.dir, 'rev-parse', 'HEAD'), sh(f.dir, 'status', '--porcelain')]).toEqual(before);
    expect(await exists(f.marker)).toBe(false);
  }, 60_000);

  it("somebody's own merge at the same HEAD is not aborted", async () => {
    const f = await fixture();
    await killAt(f, 'checkout');
    await fs.rm(path.join(f.dir, '.git/index.lock'));
    const other = sh(f.dir, 'commit-tree', '-p', 'HEAD', '-m', 'other', 'HEAD^{tree}').trim();
    await fs.writeFile(path.join(f.dir, '.git/MERGE_HEAD'), `${other}\n`);
    const before = sh(f.dir, 'status', '--porcelain');
    await recover(mode, f);
    expect(await fs.readFile(path.join(f.dir, '.git/MERGE_HEAD'), 'utf8')).toBe(`${other}\n`);
    expect(sh(f.dir, 'status', '--porcelain')).toBe(before);
  }, 60_000);

  it.each(['', '{"initialHead":"main","target":"--all"}', 'null'])('an unreadable marker (%j) undoes nothing, except a merge MERGE_HEAD shows', async (text) => {
    const f = await fixture();
    await killAt(f, 'commit');
    const head = sh(f.dir, 'rev-parse', 'HEAD').trim();
    await fs.writeFile(f.marker, text);
    await fs.writeFile(path.join(f.dir, 'new.md'), '# New\n');
    await recover(mode, f);
    expect(await fs.readFile(path.join(f.dir, 'new.md'), 'utf8')).toBe('# New\n');
    await fs.rm(path.join(f.dir, 'new.md'));
    await expectUndone(f, head);
    // Without MERGE_HEAD.
    await fs.writeFile(f.marker, text);
    await fs.writeFile(path.join(f.dir, 'mine.md'), 'edited\n');
    await recover(mode, f);
    expect(await fs.readFile(path.join(f.dir, 'mine.md'), 'utf8')).toBe('edited\n');
    expect(await exists(f.marker)).toBe(false);
  }, 60_000);
});

it.each(['checkout', 'commit'] as const)('a recovery stopped at any of its steps is finished by the next one (killed at: %s)', async (point) => {
  const f = await fixture({ secret: true });
  await killAt(f, point);
  const head = sh(f.dir, 'rev-parse', 'HEAD').trim();
  const killed = `${f.dir}-killed`;
  await fs.cp(f.dir, killed, { recursive: true, preserveTimestamps: true });
  try {
    let stoppedAt = 0;
    for (let step = 1; ; step++) {
      await fs.rm(f.dir, { recursive: true });
      await fs.cp(killed, f.dir, { recursive: true, preserveTimestamps: true });
      let checks = 0;
      const ctx = { podId: 'p', term: 1n, generation: 1, signal: new AbortController().signal, isStillAcquiring: () => ++checks < step };
      const outcome = await recoverSpaceGit(f.slug, ctx).then(() => 'done', (err) => err);
      if (outcome === 'done') break;
      expect(outcome).toBeInstanceOf(AcquisitionAborted);
      stoppedAt = step;
      expect(await exists(f.marker), `marker after step ${step}`).toBe(true);
      await recoverSpaceGit(f.slug);
      await expectUndone(f, head);
      expect(await fs.readFile(path.join(f.dir, outside(3)), 'utf8'), `step ${step}`).toContain('THE-SECRET');
      // `changed.md` as it was is the beginning of the merged one: put back once, it is not taken for a cut file.
      expect(await quarantined(f), `step ${step}`).toEqual({});
    }
    expect(stoppedAt).toBeGreaterThan(12);
  } finally {
    await fs.rm(killed, { recursive: true, force: true });
  }
  await expectMerged(f);
}, 120_000);

it('a git that outlived its Folio is left to work: no scan and no commit until it has ended', async () => {
  const f = await fixture();
  const { folio, merge } = await syncUntil(f, 'checkout');
  process.kill(folio, 'SIGKILL');
  await gone(folio);
  await releaseStaleLocksAtBoot([f.slug]);
  expect((await storage.scanSpaceForBoot(f.slug)).filesRead).toBe(0);
  expect((await gitSync.performSync(f.slug)).lastError).toMatch(/a git process may still be working/);
  expect(await exists(path.join(f.dir, '.git/index.lock'))).toBe(true);
  expect(await exists(f.marker)).toBe(true);
  process.kill(merge, 'SIGKILL');
  await gone(merge);
  await fs.rm(f.armed);
  await expectMerged(f); // the scan itself settles it
}, 60_000);

it('only the git is killed: the sync fails, and the next one merges without a conflict', async () => {
  const f = await fixture();
  await waitAt(f, 'checkout');
  const sync = gitSync.performSync(f.slug);
  const merge = await waitingGit(f);
  process.kill(merge, 'SIGKILL');
  await gone(merge);
  await fs.rm(f.armed);
  expect((await sync).status).toBe('error');
  // Settled at once, the lock of the dead git included.
  expect(sh(f.dir, 'status', '--porcelain')).toBe('');
  for (const name of LEFTOVERS) expect(await exists(path.join(f.dir, '.git', name)), name).toBe(false);
  await expectMerged(f);
}, 60_000);

it('a page shortened and saved after only the git was killed keeps the new text', async () => {
  const f = await fixture();
  const id = (await storage.getEntryIdByExactPath(f.slug, 'changed.md'))!;
  await waitAt(f, 'checkout');
  const sync = gitSync.performSync(f.slug);
  const merge = await waitingGit(f);
  process.kill(merge, 'SIGKILL');
  await fs.rm(f.armed);
  expect((await sync).status).toBe('error');
  // The new text is the beginning of the merged version too.
  await storage.writeDocBody(id, '# Changed\n');
  const saved = await fs.readFile(path.join(f.dir, 'changed.md'), 'utf8');
  expect(sh(f.dir, 'show', 'origin/main:changed.md').startsWith(saved)).toBe(true);
  await gitSync.commitNow(f.slug, 'save', { name: 'Folio', email: 'folio@example.com' });
  expect(await fs.readFile(path.join(f.dir, 'changed.md'), 'utf8')).toBe(saved);
  expect(sh(f.dir, 'show', 'HEAD:changed.md')).toBe(saved);
}, 60_000);

it.each([
  ['missing', 'rm .git/MERGE_HEAD'],
  ['empty', ': > .git/MERGE_HEAD'],
  ['cut short', 'printf %.20s "$(cat .git/MERGE_HEAD)" > .git/MERGE_HEAD.x; mv .git/MERGE_HEAD.x .git/MERGE_HEAD'],
])('the git is killed after the conflicted files, MERGE_HEAD is %s: no commit without the remote as its parent', async (_, damage) => {
  const f = await fixture({ conflict: true });
  // Too short a moment to hit: the git found first in PATH damages MERGE_HEAD after the real merge and kills itself.
  const bin = path.join(path.dirname(f.armed), 'bin');
  const real = execFileSync('which', ['git']).toString().trim();
  await fs.mkdir(bin);
  await fs.writeFile(path.join(bin, 'git'), `#!/bin/sh\ncase "$*" in *"merge --no-edit"*) ${real} "$@"; ${damage}; kill -9 $$;; esac\nexec ${real} "$@"\n`, { mode: 0o755 });
  const head = async () => sh(f.dir, 'rev-list', '--parents', '-1', 'HEAD').trim().split(' ');
  const PATH = process.env.PATH;
  process.env.PATH = `${bin}:${PATH}`;
  try {
    expect((await gitSync.performSync(f.slug)).status).toBe('error');
  } finally {
    process.env.PATH = PATH;
  }
  expect(await head()).toHaveLength(2);
  expect(sh(f.dir, 'status', '--porcelain')).toBe('');
  expect((await gitSync.performSync(f.slug)).status).toBe('conflict');
  expect(await head()).toHaveLength(3);
}, 60_000);

describe.each(['is killed', 'finishes'])('a leader loses the lease during its merge, its git %s', (end) => {
  it.each([
    ['has not started yet', false],
    ['put the restricted page back and saved it', true],
  ])('and leaves everything to the next leader, which %s', async (_, taken) => {
    const f = await fixture({ secret: true });
    await git.commitAll(f.dir, 'local', { name: 'Folio', email: 'folio@example.com' });
    await git.fetch(f.dir, 'main');
    await waitAt(f, 'checkout');
    const secret = path.join(f.dir, outside(3));
    const held = path.join(f.dir, '.git/folio-held', outside(3));
    let lease: cluster.HeldLease | null = { podId: 'p', term: 1n, generation: 1 };
    cluster.configureCluster(parseClusterConfig({ FOLIO_CLUSTER_MODE: 'hot-standby', FOLIO_SECRET: 's'.repeat(32) }));
    cluster.setClusterRuntime({ state: 'active', podId: 'p', isServing: () => lease !== null, getHeldLease: () => lease, fencePod: () => undefined });
    try {
      const merging = expect(git.mergeFetchedRemote(f.dir, 'main')).rejects.toThrow();
      const merge = await waitingGit(f);
      lease = null;
      if (taken) {
        await fs.rename(held, secret);
        await fs.appendFile(secret, '\nNEW-LEADER-EDIT\n');
      }
      if (end === 'is killed') process.kill(merge, 'SIGKILL');
      await fs.rm(f.armed); // lets the git go on, and frees the pipes of one that is gone
      await merging;
    } finally {
      cluster.setClusterRuntime(null);
      cluster.configureCluster(null);
    }
    expect(await exists(f.marker)).toBe(true);
    expect(await exists(path.join(f.dir, outside(4)))).toBe(true);
    if (taken) expect(await fs.readFile(secret, 'utf8')).toContain('NEW-LEADER-EDIT');
    else expect(await fs.readFile(held, 'utf8')).toContain('THE-SECRET');
    await recoverSpaceGit(f.slug);
    await expectMerged(f);
    expect(await fs.readFile(secret, 'utf8')).toContain('THE-SECRET');
    expect((await fs.readFile(secret, 'utf8')).includes('NEW-LEADER-EDIT')).toBe(taken);
    expect(execFileSync('git', ['-C', f.bare, 'cat-file', '--batch-all-objects', '--batch']).toString()).not.toContain('THE-SECRET');
  }, 60_000);
});

/** Writes a tree git itself would not make: `names` lead to a file with `text`. */
function forgedCommit(repo: string, names: string[], text: string): void {
  const object = (type: string, input: Buffer) => execFileSync('git', ['-C', repo, 'hash-object', '-w', '--literally', '-t', type, '--stdin'], { input }).toString().trim();
  let [mode, id] = ['100644', object('blob', Buffer.from(text))];
  for (const name of [...names].reverse()) {
    const own = names[0] === name ? execFileSync('git', ['-C', repo, 'cat-file', 'tree', 'main^{tree}']) : Buffer.alloc(0);
    // The forged names sort before every page.
    id = object('tree', Buffer.concat([Buffer.from(`${mode} ${name}\0`), Buffer.from(id, 'hex'), own]));
    mode = '40000';
  }
  const commit = execFileSync('git', ['-C', repo, '-c', 'user.name=O', '-c', 'user.email=o@example.com', 'commit-tree', '-p', 'main', '-m', 'forged', id]).toString().trim();
  execFileSync('git', ['-C', repo, 'update-ref', 'refs/heads/main', commit]);
}

it.each([
  ['another space', (f: Fixture) => ['..', `${f.slug}-other`, 'page.md']],
  ['the git dir', () => ['.git', 'probe', 'page.md']],
  ['the git dir in another case', () => ['.GIT', 'probe', 'page.md']],
])('a path of the remote that leads into %s is never followed', async (_, names) => {
  const f = await fixture();
  const parts = names(f);
  const target = path.join(f.dir, ...parts);
  await git.commitAll(f.dir, 'local', { name: 'Folio', email: 'folio@example.com' });
  forgedCommit(f.bare, parts, 'the same bytes\n');
  await git.fetch(f.dir, 'main');
  await fs.mkdir(path.dirname(target), { recursive: true });
  try {
    await fs.writeFile(target, 'the same bytes\n');
    // Written while the merge ran, as far as anybody can tell.
    await fs.utimes(target, new Date(Date.now() + 60_000), new Date(Date.now() + 60_000));
    await expect(git.mergeFetchedRemote(f.dir, 'main')).rejects.toThrow(/would be overwritten by merge/);
    expect(await fs.readFile(target, 'utf8')).toBe('the same bytes\n');
    expect(await exists(f.marker)).toBe(false);
  } finally {
    await fs.rm(path.dirname(target), { recursive: true, force: true });
    if (parts[0] === '.GIT') await fs.rm(path.join(f.dir, '.GIT'), { recursive: true, force: true });
  }
}, 60_000);

it('a merge git refuses: no older file is read', async () => {
  const f = await fixture();
  sh(f.clone, 'checkout', '-q', '--orphan', 'unrelated');
  sh(f.clone, 'commit', '-qm', 'unrelated');
  sh(f.clone, 'push', '-qf', 'origin', 'HEAD:main');
  const spy = vi.spyOn(gitExec, 'spawnGit');
  const result = await gitSync.performSync(f.slug);
  const hashed = spy.mock.calls.filter(([o]) => o.args[0] === 'hash-object').map(([o]) => String(o.input));
  spy.mockRestore();
  expect(result.lastError).toMatch(/unrelated histories/);
  expect(hashed).toEqual([]);
  expect(await exists(f.marker)).toBe(false);
}, 60_000);

it('a merge that failed before it wrote anything does not block the space', async () => {
  const f = await fixture({ conflict: true });
  await git.commitAll(f.dir, 'local', { name: 'Folio', email: 'folio@example.com' });
  await git.fetch(f.dir, 'main');
  // A partial clone that could not fetch a text it has to merge: `git merge-tree` lacks it just the same.
  const blob = sh(f.dir, 'rev-parse', 'origin/main:mine.md').trim();
  const object = path.join(f.dir, '.git/objects', blob.slice(0, 2), blob.slice(2));
  await fs.rename(object, `${object}.away`);
  await expect(git.mergeFetchedRemote(f.dir, 'main')).rejects.toThrow();
  expect(await exists(f.marker)).toBe(false);
  expect(sh(f.dir, 'status', '--porcelain')).toBe('');
  await fs.rename(`${object}.away`, object);
  expect((await gitSync.performSync(f.slug)).status).toBe('conflict');
}, 60_000);

it('a file of more than 64 MiB that was cut short is recognized', async () => {
  const f = await fixture();
  const size = 65 * 1024 * 1024;
  await fs.writeFile(path.join(f.clone, 'a-big.bin'), Buffer.alloc(size, 'x'));
  sh(f.clone, 'add', '-A');
  sh(f.clone, 'commit', '-qm', 'big');
  sh(f.clone, 'push', '-q', 'origin', 'HEAD:main');
  await killAt(f, 'checkout');
  const head = sh(f.dir, 'rev-parse', 'HEAD').trim();
  await fs.truncate(path.join(f.dir, 'a-big.bin'), size - 1);
  await recover('off', f);
  await expectUndone(f, head);
}, 60_000);

it('files too large to compare are put aside, not taken for new ones', async () => {
  const f = await fixture();
  const size = 258 * 1024 * 1024; // more than GIT_MAX_BUFFER_BYTES
  for (const name of ['a-big.bin', 'b-big.bin']) {
    await fs.writeFile(path.join(f.clone, name), '');
    await fs.truncate(path.join(f.clone, name), size);
  }
  sh(f.clone, 'add', '-A');
  sh(f.clone, 'commit', '-qm', 'big');
  sh(f.clone, 'push', '-q', 'origin', 'HEAD:main');
  await killAt(f, 'checkout');
  const head = sh(f.dir, 'rev-parse', 'HEAD').trim();
  // Neither the file on disk nor, for the second one, its merged version can be read whole.
  await fs.truncate(path.join(f.dir, 'a-big.bin'), size - 1);
  await fs.truncate(path.join(f.dir, 'b-big.bin'), 1000);
  await fs.truncate(path.join(f.dir, outside(4)), 0);
  const read = vi.spyOn(gitExec, 'runGitBytes');
  try {
    await recover('off', f);
    expect(read.mock.calls.map(([, args]) => args[2])).toEqual(['--path=b-big.bin']);
  } finally {
    read.mockRestore();
  }
  await expectUndone(f, head);
  const copies = await quarantined(f);
  expect(Object.entries(copies).map(([name, text]) => [name, text.length]).sort()).toEqual([['a-big.bin', size - 1], ['b-big.bin', 1000]]);
}, 60_000);

it('an edit stays when the merged version never reached this clone', async () => {
  const f = await fixture();
  await killAt(f, 'checkout');
  // A partial clone whose merge failed while it fetched the contents.
  const blob = sh(f.dir, 'rev-parse', 'origin/main:changed.md').trim();
  await fs.rm(path.join(f.dir, '.git/objects', blob.slice(0, 2), blob.slice(2)));
  await fs.writeFile(path.join(f.dir, 'changed.md'), '# Changed\n\nEdited since.\n');
  await recover('off', f);
  expect(await fs.readFile(path.join(f.dir, 'changed.md'), 'utf8')).toContain('Edited since.');
  expect(await quarantined(f)).toEqual({});
  expect(await exists(f.marker)).toBe(false);
}, 60_000);

it('the held files stay aside while a failed merge cannot be settled', async () => {
  const f = await fixture({ secret: true });
  await git.commitAll(f.dir, 'local', { name: 'Folio', email: 'folio@example.com' });
  await git.fetch(f.dir, 'main');
  await waitAt(f, 'checkout');
  const merging = expect(git.mergeFetchedRemote(f.dir, 'main')).rejects.toThrow();
  const merge = await waitingGit(f);
  const other = spawn('git', ['cat-file', '--batch'], { cwd: f.dir, stdio: ['pipe', 'ignore', 'ignore'] });
  const ended = new Promise((resolve) => other.once('exit', resolve));
  try {
    process.kill(merge, 'SIGKILL');
    await fs.rm(f.armed);
    await merging;
    expect(await exists(f.marker)).toBe(true);
    expect(await fs.readFile(path.join(f.dir, '.git/folio-held', outside(3)), 'utf8')).toContain('THE-SECRET');
  } finally {
    other.kill('SIGKILL');
    await ended;
  }
  await expectMerged(f);
  expect(await fs.readFile(path.join(f.dir, outside(3)), 'utf8')).toContain('THE-SECRET');
}, 60_000);

it('a recovery that is aborted keeps the marker', async () => {
  const f = await fixture();
  await killAt(f, 'checkout');
  await fs.truncate(path.join(f.dir, outside(4)), 7);
  await fs.rm(path.join(f.dir, '.git/index.lock'));
  // Aborted while the merged version of the cut file is read.
  const controller = new AbortController();
  const real = gitExec.runGitBytes;
  const spy = vi.spyOn(gitExec, 'runGitBytes').mockImplementation((dir, args, signal) => {
    const reading = real(dir, args, signal);
    controller.abort();
    return reading;
  });
  await expect(git.settleInterruptedMerge(f.dir, undefined, controller.signal)).rejects.toMatchObject({ name: 'AbortError' });
  spy.mockRestore();
  expect(await fs.readFile(path.join(f.dir, outside(4)), 'utf8')).toBe('# Outsi');
  expect(await exists(f.marker)).toBe(true);
  await recover('off', f);
  await expectMerged(f);
}, 60_000);

it('nothing is committed while an interrupted merge is not settled', async () => {
  const f = await fixture();
  await killAt(f, 'commit');
  const before = [sh(f.dir, 'rev-parse', 'HEAD'), sh(f.dir, 'status', '--porcelain')];
  await fs.rm(path.join(f.dir, '.git/MERGE_HEAD')); // git itself would refuse a partial commit with it
  const me = { name: 'Folio', email: 'folio@example.com' };
  await expect(git.commitAll(f.dir, 'all', me)).rejects.toThrow(/interrupted merge/);
  await expect(git.commitPaths(f.dir, ['changed.md'], 'some', me)).rejects.toThrow(/interrupted merge/);
  expect([sh(f.dir, 'rev-parse', 'HEAD'), sh(f.dir, 'status', '--porcelain')]).toEqual(before);
  await recover('off', f);
  await expectMerged(f);
}, 60_000);

it('the age of a marker is read from the clock of the volume', async () => {
  const f = await fixture();
  await killAt(f, 'checkout');
  // Without `ps` nobody can tell whether a git is still running, so only the age decides.
  const bin = path.join(path.dirname(f.armed), 'bin');
  await fs.mkdir(bin);
  await fs.symlink(execFileSync('which', ['git']).toString().trim(), path.join(bin, 'git'));
  const { PATH } = process.env;
  const platform = Object.getOwnPropertyDescriptor(process, 'platform')!;
  const now = Date.now();
  const clock = vi.spyOn(Date, 'now').mockReturnValue(now + 2 * STALE_LOCK_AGE_MS);
  process.env.PATH = bin;
  Object.defineProperty(process, 'platform', { ...platform, value: 'darwin' });
  try {
    await expect(recoverInterruptedMerge(f.slug, f.dir)).rejects.toThrow(/may still be working/);
    const old = new Date(now - 2 * STALE_LOCK_AGE_MS);
    await fs.utimes(f.marker, old, old);
    await recoverInterruptedMerge(f.slug, f.dir);
  } finally {
    Object.defineProperty(process, 'platform', platform);
    process.env.PATH = PATH;
    clock.mockRestore();
  }
  await expectMerged(f);
}, 60_000);

it('live recovery pauses page writes so a save between comparison and rename is not overwritten', async () => {
  const f = await fixture();
  await killAt(f, 'checkout');
  await fs.rm(path.join(f.dir, '.git/index.lock'), { force: true });
  const realSpawn = gitExec.spawnGit;
  let savePromise: Promise<void> | undefined;
  const spy = vi.spyOn(gitExec, 'spawnGit').mockImplementation(async (opts) => {
    if (opts.args[0] === 'checkout-index' && !savePromise) {
      savePromise = withSpaceWrite(f.slug, async () => {
        await fs.writeFile(path.join(f.dir, 'changed.md'), '# Changed\n\nSaved during recovery.\n');
      });
      await new Promise((resolve) => setTimeout(resolve, 60));
    }
    return realSpawn(opts);
  });
  try {
    await recoverInterruptedMerge(f.slug, f.dir);
    expect(savePromise).toBeDefined();
    await savePromise;
  } finally {
    spy.mockRestore();
  }
  expect(await fs.readFile(path.join(f.dir, 'changed.md'), 'utf8')).toContain('Saved during recovery.');
  expect(await exists(f.marker)).toBe(false);
}, 60_000);

it('readyToScan inside withSpaceWrite drains a concurrent page write before recovery without deadlocking', async () => {
  const f = await fixture();
  await killAt(f, 'checkout');
  await fs.rm(path.join(f.dir, '.git/index.lock'), { force: true });
  let releaseWrite!: () => void;
  const writeGate = new Promise<void>((resolve) => { releaseWrite = resolve; });
  const inFlight = withSpaceWrite(f.slug, async () => {
    await writeGate;
    await fs.writeFile(path.join(f.dir, 'changed.md'), '# Changed\n\nIn-flight edit before compare.\n');
  });
  const scanning = withSpaceWrite(f.slug, () => readyToScan(f.slug));
  await new Promise((resolve) => setTimeout(resolve, 40));
  releaseWrite();
  const [, ready] = await Promise.all([inFlight, scanning]);
  expect(ready).toBe(true);
  expect(await fs.readFile(path.join(f.dir, 'changed.md'), 'utf8')).toContain('In-flight edit before compare.');
  expect(await exists(f.marker)).toBe(false);
}, 60_000);

it('a room opened on unfinished merge text and closed during recovery does not overwrite the rolled-back file', async () => {
  const yws = createRequire(import.meta.url)('y-websocket/bin/utils') as {
    docs: Map<string, Y.Doc>;
    getPersistence: () => { writeState: (name: string, doc: Y.Doc) => Promise<void> };
  };
  collab.initCollab();
  const f = await fixture();
  await killAt(f, 'checkout');
  await fs.rm(path.join(f.dir, '.git/index.lock'), { force: true });
  const id = (await storage.getEntryIdByExactPath(f.slug, 'changed.md'))!;
  expect(id).toBeTruthy();
  await collab.ensureDocSeeded(id);
  const room = yws.docs.get(id)!;
  expect(room.getText('content').toString()).toContain('Changed by the remote.');
  const realSpawn = gitExec.spawnGit;
  let closing: Promise<void> | undefined;
  const spy = vi.spyOn(gitExec, 'spawnGit').mockImplementation(async (opts) => {
    if (opts.args[0] === 'checkout-index' && !closing) {
      closing = yws.getPersistence().writeState(id, room);
      yws.docs.delete(id);
      await new Promise((resolve) => setTimeout(resolve, 60));
    }
    return realSpawn(opts);
  });
  try {
    await recoverInterruptedMerge(f.slug, f.dir);
    expect(closing).toBeDefined();
    await closing;
  } finally {
    spy.mockRestore();
    yws.docs.delete(id);
  }
  const onDisk = await fs.readFile(path.join(f.dir, 'changed.md'), 'utf8');
  expect(onDisk).toContain('First text.');
  expect(onDisk).not.toContain('Changed by the remote.');
  expect(await exists(f.marker)).toBe(false);
}, 60_000);
