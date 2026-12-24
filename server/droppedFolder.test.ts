/**
 * A folder dropped into data/repos without a repository (an Obsidian vault, say): the start gives it one, without
 * touching its files. Real PostgreSQL + real git. REPOS_DIR is a temporary directory: no real data/repos is touched.
 */
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import * as fs from 'node:fs/promises';
import * as path from 'node:path';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { setUpTestSchema, deleteTestSpace } from './db/testSchema.js';
import { query } from './db/pool.js';
import * as git from './git.js';
import * as gitSync from './gitSync.js';
import * as storage from './storage.js';
import { runBootScan } from './bootScan.js';

vi.mock('./reposDir.js', async () => {
  const { mkdtemp, realpath } = await import('node:fs/promises');
  const { tmpdir } = await import('node:os');
  const { join } = await import('node:path');
  return { REPOS_DIR: await realpath(await mkdtemp(join(tmpdir(), 'folio-dropped-'))) };
});

const execFileAsync = promisify(execFile);
const RUN = `dropped-${Date.now().toString(36)}`;
const AUTHOR = { name: 'Ann Example', email: 'ann@example.com' };
const slugs: string[] = [];

const run = async (cwd: string, ...args: string[]) => (await execFileAsync('git', ['-c', 'user.name=Test', '-c', 'user.email=test@example.com', ...args], { cwd })).stdout.trim();
const subjects = (dir: string) => run(dir, 'log', '--format=%s');
const hasGit = (dir: string) => fs.lstat(path.join(dir, '.git')).then(() => true, () => false);

async function drop(name: string, files: Record<string, string>): Promise<{ slug: string; dir: string }> {
  const slug = `${RUN}-${name}`;
  slugs.push(slug);
  const dir = storage.getRepoDir(slug);
  await fs.mkdir(dir, { recursive: true });
  for (const [rel, content] of Object.entries(files)) {
    await fs.mkdir(path.dirname(path.join(dir, rel)), { recursive: true });
    await fs.writeFile(path.join(dir, rel), content);
  }
  return { slug, dir };
}

/** What a start does with these folders, and with no other folder of the checkout's data/repos. */
async function boot(...only: string[]) {
  const registered = await storage.registerReposOnBoot(only);
  const rows = await query<{ slug: string; light_footprint: boolean }>('SELECT slug, light_footprint FROM spaces WHERE slug = ANY($1)', [registered]);
  for (const r of rows) await storage.setSpaceRootPathCache(r.slug, '', r.light_footprint);
  return runBootScan(registered);
}

async function pageId(slug: string, relPath: string): Promise<string> {
  return (await storage.getEntryIdByExactPath(slug, relPath))!;
}

describe('a folder without a repository under data/repos', () => {
  let teardown: () => Promise<void>;
  beforeAll(async () => {
    teardown = await setUpTestSchema();
  });
  afterAll(async () => {
    for (const slug of slugs) await deleteTestSpace(slug);
    await teardown();
    await fs.rm(storage.REPOS_DIR, { recursive: true, force: true });
  });

  it('gets one at the start: the files stay as they are, an edit is committed, page history works', async () => {
    const files = {
      '.obsidian/app.json': '{"alwaysUpdateLinks":true}\n',
      'Note.md': 'Plain note\r\n\r\nwith [[Other note]].',
      'Other note.md': '---\ntags: [a, b]\n---\n# Other\n',
      'Files/scan.bin': '\u0000\u0001binary',
    };
    const { slug, dir } = await drop('vault', files);
    const log = vi.spyOn(console, 'log');
    await boot(slug);
    const lines = log.mock.calls.map((c) => String(c[0]));
    log.mockRestore();

    expect(await subjects(dir)).toBe('init: import existing folder');
    expect((await run(dir, 'ls-files', '-z')).split('\0').filter(Boolean).sort()).toEqual(Object.keys(files).sort());
    expect(await run(dir, 'status', '--porcelain')).toBe('');
    for (const [rel, content] of Object.entries(files)) expect(await fs.readFile(path.join(dir, rel), 'utf8')).toBe(content);
    // Still nobody's space: the log says who can change that.
    expect(await query('SELECT 1 FROM space_members WHERE space_slug = $1', [slug])).toEqual([]);
    expect(lines.find((l) => l.includes(`registered pre-existing folder as space "${slug}"`))).toMatch(/no members yet.*Administration > Access > Spaces/);

    const id = await pageId(slug, 'Other note.md');
    await storage.writeDocBody(id, '# Other\n\nEdited.\n');
    expect(await gitSync.commitNow(slug, 'docs: edit', AUTHOR)).toBe(true);
    expect((await gitSync.getPageHistory(id)).map((h) => [h.message, h.author])).toEqual([
      ['docs: edit', AUTHOR.name],
      ['init: import existing folder', 'Folio'],
    ]);

    // The next start changes nothing.
    const head = await git.headSha(dir);
    await boot(slug);
    expect(await git.headSha(dir)).toBe(head);
  });

  it('keeps usual secret files out of the repository it creates, unless the folder brings them back', async () => {
    const { slug, dir } = await drop('secrets', {
      'a.md': '# A\n',
      '.env': 'MODE=test',
      'sub/.env.local': 'MODE=test',
      '.env.example': 'MODE=',
      'key.pem': 'test',
      '.obsidian/app.json': '{}',
      '.obsidian/plugins/sync/data.json': '{}',
      '.obsidian/plugins/sync/main.js': '',
    });
    await boot(slug);
    await fs.writeFile(path.join(dir, 'a.md'), 'edited');
    expect(await git.commitAll(dir, 'edit', AUTHOR)).toBe(true);
    expect((await run(dir, 'ls-files')).split('\n').sort()).toEqual(['.env.example', '.obsidian/app.json', '.obsidian/plugins/sync/main.js', 'a.md']);

    const kept = await drop('kept', { '.gitignore': '!.env\n', '.env': 'MODE=test' });
    await git.ensureRepository(kept.dir, 'x');
    expect(await run(kept.dir, 'ls-files', '.env')).toBe('.env');
  });

  it('keeps secrets at any depth out of the repository it creates', async () => {
    const secrets = ['vault/.obsidian/plugins/sync/data.json', 'a/b/.env', 'a/b/server.key', 'a/.npmrc', 'a/b/.netrc', 'a/b/cert.p12', 'a/cert.pfx', 'a/b/key.pem', 'a/b/id_rsa', 'a/b/id_ed25519'];
    const { dir } = await drop('deep', { 'a/page.md': '# A\n', ...Object.fromEntries(secrets.map((p) => [p, 'test'])) });
    await git.ensureRepository(dir, 'x');
    expect(await run(dir, 'ls-files')).toBe('a/page.md');
  });

  it('finishes a start that was killed right after git init, with the excludes in place', async () => {
    const { dir } = await drop('killed', { 'a.md': '# A\n', '.env': 'MODE=test' });
    const real = (await execFileAsync('sh', ['-c', 'command -v git'])).stdout.trim();
    const shim = await fs.mkdtemp(path.join(storage.REPOS_DIR, '.shim-'));
    await fs.writeFile(path.join(shim, 'git'), `#!/bin/sh\n"${real}" "$@"; rc=$?\nfor a; do [ "$a" = init ] && exit 1; done\nexit $rc\n`, { mode: 0o755 });
    vi.stubEnv('PATH', `${shim}:${process.env.PATH}`);
    try {
      await expect(git.ensureRepository(dir, 'import')).rejects.toBeInstanceOf(git.GitError);
    } finally {
      vi.unstubAllEnvs();
    }
    expect((await git.ensureRepository(dir, 'import')).created).toBe(true);
    expect(await run(dir, 'ls-files')).toBe('a.md');
  });

  it('takes a `.git` without HEAD as unfinished, also inside another repository, and leaves a damaged one with objects', async () => {
    const outer = await drop('enclosing', { '.gitignore': 'empty/\nmarked/\ndamaged/\n', 'empty/a.md': '# A\n', 'marked/a.md': '# A\n', 'damaged/a.md': '# A\n' });
    await run(outer.dir, 'init', '-q');
    await run(outer.dir, 'add', '-A');
    await run(outer.dir, 'commit', '-qm', 'outer');
    const head = await git.headSha(outer.dir);
    await fs.mkdir(path.join(outer.dir, 'empty/.git'));
    await fs.mkdir(path.join(outer.dir, 'marked/.git'));
    await fs.writeFile(path.join(outer.dir, 'marked/.git/folio-first-commit'), '');
    for (const name of ['empty', 'marked']) {
      const dir = path.join(outer.dir, name);
      expect((await git.ensureRepository(dir, 'import')).created).toBe(true);
      expect(await run(dir, 'rev-parse', '--show-toplevel')).toBe(dir);
      expect(await subjects(dir)).toBe('import');
    }
    expect(await git.headSha(outer.dir)).toBe(head);

    const damaged = path.join(outer.dir, 'damaged');
    await fs.mkdir(path.join(damaged, '.git/objects/ab'), { recursive: true });
    await fs.writeFile(path.join(damaged, '.git/objects/ab/cd'), 'x');
    expect((await git.ensureRepository(damaged, 'import')).created).toBe(false);
    expect(await fs.readdir(path.join(damaged, '.git'))).toEqual(['objects']);
  });

  it('removes the locks a killed first commit left', async () => {
    const { dir } = await drop('locks', { 'a.md': '# A\n' });
    await run(dir, 'init', '-q', '-b', 'main');
    await fs.writeFile(path.join(dir, '.git/folio-first-commit'), '');
    await fs.mkdir(path.join(dir, '.git/refs/heads'), { recursive: true });
    for (const lock of ['index.lock', 'HEAD.lock', 'refs/heads/main.lock', 'config.lock']) await fs.writeFile(path.join(dir, '.git', lock), '');
    expect((await git.ensureRepository(dir, 'import')).created).toBe(true);
    expect(await subjects(dir)).toBe('import');
  });

  it('says once that a folder which became a repository later keeps its new files out', async () => {
    const { dir } = await drop('later', { 'lib/note.md': '# Note\n' });
    await git.ensureRepository(dir, 'import');
    await run(path.join(dir, 'lib'), 'init', '-q');
    await fs.writeFile(path.join(dir, 'lib/new.md'), '# New\n');
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    try {
      await git.commitAll(dir, 'edit', AUTHOR);
      await git.commitAll(dir, 'edit', AUTHOR);
      await git.commitPaths(dir, ['lib/new.md'], 'settings', AUTHOR);
      expect(warn.mock.calls.filter(([line]) => String(line).includes('skipping nested repositories') && String(line).includes('"lib"'))).toHaveLength(1);
    } finally {
      warn.mockRestore();
    }
  });

  it('says at the start that a `.git` file leads nowhere', async () => {
    const { dir } = await drop('dead', { 'a.md': '# A\n', '.git': 'gitdir: /nowhere/.git/worktrees/dead\n' });
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    try {
      await git.ensureRepository(dir, 'x');
      expect(warn.mock.calls.some(([line]) => String(line).includes('does not lead to a usable repository') && String(line).includes(dir))).toBe(true);
    } finally {
      warn.mockRestore();
    }
  });

  it('makes an empty first commit when every file is excluded', async () => {
    const { dir } = await drop('allsecret', { '.env': 'MODE=test' });
    expect((await git.ensureRepository(dir, 'import')).created).toBe(true);
    expect(await subjects(dir)).toBe('import');
    expect(await run(dir, 'ls-files')).toBe('');
  });

  it('repairs a space an older version registered without one, but not a space with a remote', async () => {
    const local = await drop('older', { 'a.md': '# A\n' });
    const remote = await drop('remote', { 'a.md': '# A\n' });
    await query(`INSERT INTO spaces (slug, name, branch, root_path, status, light_footprint) VALUES ($1, 'Older', 'main', '', 'local', true)`, [local.slug]);
    await query(`INSERT INTO spaces (slug, name, repo_url, branch, root_path, status, light_footprint) VALUES ($1, 'Remote', 'https://git.example.com/acme/docs.git', 'main', '', 'clean', true)`, [remote.slug]);
    await boot(local.slug, remote.slug);
    expect(await subjects(local.dir)).toBe('init: import existing folder');
    expect(await hasGit(remote.dir)).toBe(false);
  });

  it('leaves a repository alone: one without a commit, a `.git` file, and a folder an enclosing repository tracks', async () => {
    const own = await drop('own', { 'a.md': '# A\n' });
    await run(own.dir, 'init', '-q', '-b', 'trunk');
    expect(await git.ensureRepository(own.dir, 'x')).toEqual({ created: false, nested: [] });
    await expect(run(own.dir, 'rev-parse', 'HEAD')).rejects.toThrow();

    const linked = await drop('linked', { 'a.md': '# A\n', '.git': 'gitdir: /nowhere/.git/worktrees/linked\n' });
    expect((await git.ensureRepository(linked.dir, 'x')).created).toBe(false);
    expect(await fs.readFile(path.join(linked.dir, '.git'), 'utf8')).toBe('gitdir: /nowhere/.git/worktrees/linked\n');

    const outer = await drop('outer', { 'tracked/a.md': '# A\n', 'ignored/a.md': '# A\n', '.gitignore': 'ignored/\n' });
    await run(outer.dir, 'init', '-q');
    await run(outer.dir, 'add', '-A');
    expect((await git.ensureRepository(path.join(outer.dir, 'tracked'), 'x')).created).toBe(false);
    expect((await git.ensureRepository(path.join(outer.dir, 'ignored'), 'x')).created).toBe(true);
  });

  it('does not initialize a folder or remove a new owner’s lock after fencing', async () => {
    const { dir } = await drop('fenced', { 'a.md': '# A\n' });
    const signal = AbortSignal.abort();
    await expect(git.ensureRepository(dir, 'import', signal)).rejects.toBe(signal.reason);
    expect(await hasGit(dir)).toBe(false);
    await run(dir, 'init', '-q');
    await fs.writeFile(path.join(dir, '.git/folio-first-commit'), '');
    const lock = path.join(dir, '.git/index.lock');
    await fs.writeFile(lock, 'new owner');
    const owner = new AbortController();
    const retry = git.ensureRepository(dir, 'retry', owner.signal);
    owner.abort();
    await expect(retry).rejects.toBe(owner.signal.reason);
    expect(await fs.readFile(lock, 'utf8')).toBe('new owner');
  });

  it('keeps committing after another boot with empty and fully ignored nested repositories', async () => {
    const { dir, slug } = await drop('empty', { '.obsidian/app.json': '{}', 'a.md': '# A\n' });
    await run(dir, 'init', '-q', 'empty');
    await run(dir, 'init', '-q', 'ignored');
    await fs.writeFile(path.join(dir, 'ignored/.gitignore'), '*\n');
    await fs.writeFile(path.join(dir, 'ignored/local.txt'), 'local');
    await boot(slug);
    await boot(slug);
    await fs.writeFile(path.join(dir, 'a.md'), 'edited');
    expect(await git.commitAll(dir, 'edit', AUTHOR)).toBe(true);
    expect(await run(dir, 'show', 'HEAD:a.md')).toBe('edited');
    expect(await run(dir, 'ls-files', 'empty', 'ignored')).toBe('');
  });

  it('keeps nested local excludes out of the import, later commits and a connection root', async () => {
    const { dir, slug } = await drop('private', { '.gitignore': '.env\n', '.env': 'MODE=test', 'a.md': '# A\n', 'lib/note.md': '# Note\n', 'lib/settings.ini': 'local' });
    const child = path.join(dir, 'lib');
    await run(child, 'init', '-q');
    await fs.appendFile(path.join(child, '.git/info/exclude'), '\n*.ini\n');
    await run(child, 'add', 'note.md');
    await run(child, 'commit', '-qm', 'own history');
    const head = await git.headSha(child);
    const warn = vi.spyOn(console, 'warn');
    try {
      await boot(slug);
      expect(warn.mock.calls.some(([line]) => String(line).includes('skipping nested repositories') && String(line).includes('lib'))).toBe(true);
    } finally {
      warn.mockRestore();
    }
    const tree = () => run(dir, 'ls-tree', '-r', '--name-only', 'HEAD');
    expect(await tree()).toBe('.gitignore\na.md');
    await fs.writeFile(path.join(child, 'later.ini'), 'local');
    await fs.writeFile(path.join(dir, 'a.md'), 'edited');
    expect(await git.commitPaths(dir, ['lib/later.ini'], 'settings', AUTHOR)).toBe(false);
    expect(await git.commitAll(dir, 'edit', AUTHOR)).toBe(true);
    expect(await tree()).toBe('.gitignore\na.md');
    await git.addRemote(dir, 'https://git.example.com/acme/docs.git');
    await git.commitFilteredRoot(dir, 'connect', AUTHOR);
    expect(await tree()).toBe('.gitignore\na.md');
    expect(await git.headSha(child)).toBe(head);
  });

  it('leaves out new files of a folder that became a repository after its pages were tracked', async () => {
    const { dir, slug } = await drop('turned', { '.obsidian/app.json': '{}', 'a.md': '# A\n', 'lib/deep/note.md': '# Note\n' });
    await boot(slug);
    const child = path.join(dir, 'lib');
    await run(child, 'init', '-q');
    await fs.appendFile(path.join(child, '.git/info/exclude'), '\n*.ini\n');
    await fs.writeFile(path.join(child, 'deep/local.ini'), 'local');
    await fs.writeFile(path.join(child, 'deep/note.md'), 'edited');
    expect(await git.commitPaths(dir, ['lib/deep/local.ini'], 'settings', AUTHOR)).toBe(false);
    expect(await git.commitPaths(dir, ['lib/deep/note.md'], 'note', AUTHOR)).toBe(true);
    await fs.writeFile(path.join(child, 'deep/note.md'), 'edited again');
    expect(await git.commitAll(dir, 'edit', AUTHOR)).toBe(true);
    expect(await run(dir, 'show', 'HEAD:lib/deep/note.md')).toBe('edited again');
    await git.commitFilteredRoot(dir, 'connect', AUTHOR);
    expect(await run(dir, 'ls-tree', '-r', '--name-only', 'HEAD', 'lib')).toBe('lib/deep/note.md');
  });

  it('a folder git cannot take in stops neither the start nor the others, and is finished by a later start', async () => {
    const broken = await drop('broken', { '.obsidian/app.json': '{}', 'a.md': '# A\n', 'locked.bin': 'x' });
    const fine = await drop('fine', { '.obsidian/app.json': '{}', 'a.md': '# A\n' });
    await fs.chmod(path.join(broken.dir, 'locked.bin'), 0o000);
    const error = vi.spyOn(console, 'error').mockImplementation(() => {});
    const status = await boot(broken.slug, fine.slug);
    expect(error.mock.calls.some((c) => String(c[0]).includes(`"${broken.slug}" has no usable git repository`))).toBe(true);
    error.mockRestore();
    expect(status.results.map((r) => r.ok)).toEqual([true, true]);
    expect(await pageId(broken.slug, 'a.md')).toBeTruthy();
    expect(await subjects(fine.dir)).toBe('init: import existing folder');

    // As left by a killed `git add`, too.
    await fs.chmod(path.join(broken.dir, 'locked.bin'), 0o644);
    await fs.writeFile(path.join(broken.dir, '.git/index.lock'), '');
    await boot(broken.slug);
    expect(await subjects(broken.dir)).toBe('init: import existing folder');
    expect(await run(broken.dir, 'status', '--porcelain')).toBe('');
  });

  it('says what to do about a folder of another user, and finishes once the owner is right', async () => {
    const { slug, dir } = await drop('foreign', { '.obsidian/app.json': '{}', 'a.md': '# A\n' });
    const error = vi.spyOn(console, 'error').mockImplementation(() => {});
    vi.stubEnv('GIT_TEST_ASSUME_DIFFERENT_OWNER', '1'); // git's own switch for its ownership check
    try {
      await boot(slug);
      expect(error.mock.calls.some(([line]) => String(line).includes(`Give ${dir} to the user Folio runs as`))).toBe(true);
    } finally {
      vi.stubEnv('GIT_TEST_ASSUME_DIFFERENT_OWNER', undefined);
      error.mockRestore();
    }
    await boot(slug);
    expect(await subjects(dir)).toBe('init: import existing folder');
  });

  it('two scans at once create it once', async () => {
    const { slug, dir } = await drop('twice', { '.obsidian/app.json': '{}', 'a.md': '# A\n' });
    await storage.registerReposOnBoot([slug]);
    await storage.setSpaceRootPathCache(slug, '', true);
    await Promise.all([storage.scanSpaceForBoot(slug), storage.scanSpaceForBoot(slug)]);
    expect(await subjects(dir)).toBe('init: import existing folder');
  });
});
