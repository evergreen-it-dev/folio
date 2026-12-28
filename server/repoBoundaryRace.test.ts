/**
 * A sync may turn a page's file into a symbolic link that leads out of the space at any moment of a request. What is sent
 * or copied then is the space's own file or nothing. The moment is set by the test, not by chance: the sync runs right
 * after the boundary check of a read, and the copy runs between the merge and the scan that follows it.
 */
import { existsSync } from 'node:fs';
import * as fs from 'node:fs/promises';
import * as path from 'node:path';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import type { CanvasFileTarget, User } from '../shared/contracts.js';
import { listBundleFiles, resolveBundleFile } from './artifact/bundle.js';
import { readCanvasPictures } from './canvasToBoard.js';
import * as lateWrite from './cluster/lateWrite.js';
import { renderLinkPreviewImage } from './linkPreviewImage.js';
import * as storage from './storage.js';
import { startGitSpaceApp, type GitSpaceApp } from './testGitSpace.js';

vi.setConfig({ testTimeout: 60_000, hookTimeout: 60_000 });

/**
 * What happens to `path` during a read, by step: `before N` and `after N` its N-th realpath, and `opened`. Each step runs once.
 * `noProc` hides /proc, as on macOS.
 */
const during = vi.hoisted(() => ({ path: '', count: 0, noProc: false, steps: {} as Record<string, (() => Promise<unknown>) | undefined> }));
vi.mock('node:fs/promises', async (importOriginal) => {
  const real = await importOriginal<typeof import('node:fs/promises')>();
  const step = async (name: string) => {
    const run = during.steps[name];
    delete during.steps[name];
    await run?.();
  };
  const realpath = async (at: string) => {
    if (at !== during.path) return real.realpath(at);
    const n = (during.count += 1);
    await step(`before ${n}`);
    const resolved = await real.realpath(at);
    await step(`after ${n}`);
    return resolved;
  };
  const open = async (...args: Parameters<typeof real.open>) => {
    const file = await real.open(...args);
    if (args[0] === during.path) await step('opened');
    return file;
  };
  const readlink = async (at: string) => {
    if (during.noProc && at.startsWith('/proc/self/fd/')) throw Object.assign(new Error('no /proc'), { code: 'ENOENT' });
    return real.readlink(at);
  };
  const mocked = { ...real, realpath, open, readlink };
  return { ...mocked, default: mocked };
});
const plan = (file: string, steps: typeof during.steps, noProc = false) => Object.assign(during, { path: file, count: 0, noProc, steps });

const FILES = {
  'index.md': '# Home\n',
  'notes.md': '# Notes\n\nown text\n',
  'report.pdf': '%PDF-1.4\nown text\n%%EOF\n',
  'letter.docx': 'PK own text',
  'map.canvas': '{"nodes":[],"edges":[]}',
  'list.base': 'views:\n  - type: table\n    name: own\n',
  'docs/report.pdf': '%PDF-1.4\nown text\n%%EOF\n',
};

describe('a page file that a sync replaces by a link to another space', () => {
  let t: GitSpaceApp;
  let owner: User;
  let member: User;
  let secret: { id: string; path: string };
  let target: string;
  let s: Awaited<ReturnType<GitSpaceApp['clonedSpace']>>;

  beforeAll(async () => {
    t = await startGitSpaceApp();
    owner = await t.user('Owner');
    member = await t.user('Member');
    const neighbour = await t.localSpace(owner);
    secret = await t.newDoc(owner, neighbour.slug, 'Private plan', '# Private plan\n\nNEIGHBOUR-TEXT\n');
    target = path.join('..', neighbour.slug, secret.path);
  });
  afterAll(() => t?.close());
  beforeEach(async () => {
    plan('', {});
    s = await t.clonedSpace(FILES, [[owner, 'editor'], [member, 'viewer']]);
    expect((await t.call(member, 'GET', `/api/pages/${secret.id}`)).statusCode).toBe(404);
  });

  const pushLink = (rel: string) =>
    s.push(async () => {
      await fs.rm(path.join(s.clone, rel));
      await fs.symlink(target, path.join(s.clone, rel));
    });

  it.each([
    ['the file of a pdf page', 'report.pdf', (id: string) => `/api/pages/${id}/file`],
    ['a document page', 'notes.md', (id: string) => `/api/pages/${id}`],
  ])('is not followed by a read of %s that has passed its check', async (_what, rel, url) => {
    const id = await t.pageAt(s.slug, rel);
    expect((await t.call(member, 'GET', url(id))).body).toContain('own text');
    await pushLink(rel);
    let synced = '';
    plan(path.join(s.dir, rel), { 'after 1': async () => (synced = (await t.sync(owner, s.slug)).status) });
    const res = await t.call(member, 'GET', url(id));
    expect(synced).toBe('clean'); // the whole sync ran inside the read: nothing makes one wait for the other
    expect(res.body).not.toContain('NEIGHBOUR-TEXT');
  });

  it('is not followed when the link comes while the file is already open', async () => {
    const id = await t.pageAt(s.slug, 'report.pdf');
    await pushLink('report.pdf');
    let synced = '';
    plan(path.join(s.dir, 'report.pdf'), { opened: async () => (synced = (await t.sync(owner, s.slug)).status) });
    const res = await t.call(member, 'GET', `/api/pages/${id}/file`);
    expect(synced).toBe('clean');
    expect(res.body).not.toContain('NEIGHBOUR-TEXT');
  });

  /** Swaps `at` for a link to `to` after each check of `file`, and puts the own one back before the next. */
  const flicker = (file: string, at: string, to: string) => {
    const link = async () => {
      await fs.rename(at, `${at}.own`);
      await fs.symlink(to, at);
    };
    const restore = async () => {
      if (!(await fs.lstat(at)).isSymbolicLink()) return;
      await fs.unlink(at);
      await fs.rename(`${at}.own`, at);
    };
    plan(file, { 'after 1': link, opened: restore, 'before 2': restore, 'after 2': link });
  };

  it('is not followed when the link is gone again before the next check', async () => {
    const id = await t.pageAt(s.slug, 'report.pdf');
    const file = path.join(s.dir, 'report.pdf');
    flicker(file, file, target);
    expect((await t.call(member, 'GET', `/api/pages/${id}/file`)).body).not.toContain('NEIGHBOUR-TEXT');
    expect(during.steps['after 1']).toBeUndefined();
  });

  // Without /proc (macOS) only the weaker check exists.
  it.each(existsSync('/proc/self/fd') ? [false, true] : [true])('is not followed when a folder above the file is swapped for a link around each check (without /proc: %s)', async (noProc) => {
    const id = await t.pageAt(s.slug, 'docs/report.pdf');
    const elsewhere = path.join(t.tmp, t.tag());
    await fs.mkdir(elsewhere);
    await fs.writeFile(path.join(elsewhere, 'report.pdf'), 'SERVER-FILE-TEXT');
    flicker(path.join(s.dir, 'docs/report.pdf'), path.join(s.dir, 'docs'), elsewhere);
    during.noProc = noProc;
    if (noProc) delete during.steps['after 2']; // that swap is seen on Linux only
    expect((await t.call(member, 'GET', `/api/pages/${id}/file`)).body).not.toContain('SERVER-FILE-TEXT');
    expect(during.steps['after 1']).toBeUndefined();
  });

  it.each(['after 1', 'opened'])('answers with the new file when a save replaces it during the read (%s)', async (step) => {
    const id = await t.pageAt(s.slug, 'report.pdf');
    const file = path.join(s.dir, 'report.pdf');
    await fs.writeFile(`${file}.new`, '%PDF-1.4\nsaved text\n%%EOF\n');
    plan(file, { [step]: () => fs.rename(`${file}.new`, file) });
    const res = await t.call(member, 'GET', `/api/pages/${id}/file`);
    expect([res.statusCode, res.body]).toEqual([200, '%PDF-1.4\nsaved text\n%%EOF\n']);
  });

  it('is not followed by the preview picture of a board', async () => {
    const svg = (width: number) => `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 400 300"><rect width="${width}" height="200" fill="#123456"/></svg>`;
    const board = await t.ok<{ id: string }>(owner, 'POST', '/api/pages', { space: s.slug, parentPath: '', title: 'Board', kind: 'board' });
    const entry = (await storage.getEntry(board.id))!;
    const render = async (key: string) => (await renderLinkPreviewImage({ ...entry, updatedAt: key }))!.toString('base64');
    const outside = path.join(t.tmp, `${t.tag()}.svg`);
    await fs.writeFile(outside, svg(300));
    await fs.writeFile(entry.absPath, svg(300));
    const leaked = await render('leaked');
    await fs.writeFile(entry.absPath, svg(100));
    expect(await render('own')).not.toBe(leaked);
    plan(entry.absPath, {
      'after 1': async () => {
        await fs.rm(entry.absPath);
        await fs.symlink(outside, entry.absPath);
      },
    });
    const raced = await render('raced');
    expect((await fs.lstat(entry.absPath)).isSymbolicLink()).toBe(true);
    expect(raced).not.toBe(leaked);
  });

  it.each(['report.pdf', 'letter.docx', 'map.canvas', 'list.base'])('is not followed by a copy of %s into another space', async (rel) => {
    const id = await t.pageAt(s.slug, rel);
    const { slug: own, dir: ownDir } = await t.localSpace(member);
    await pushLink(rel);

    let read = 0;
    let copy: Awaited<ReturnType<GitSpaceApp['call']>> | undefined;
    const scan = storage.scanMergedSpace;
    const spy = vi.spyOn(storage, 'scanMergedSpace').mockImplementationOnce(async (...args) => {
      if (rel === 'report.pdf') read = (await t.call(member, 'GET', `/api/pages/${id}/file`)).statusCode;
      copy = await t.call(member, 'POST', `/api/pages/${id}/copy`, { toSpace: own, toParentPath: '' });
      return scan(...args);
    });
    await t.sync(owner, s.slug);
    spy.mockRestore();
    if (rel === 'report.pdf') expect(read).toBe(400); // reading the page at that moment is refused
    const made = copy!.statusCode === 201 ? await fs.readFile(path.join(ownDir, copy!.json().path), 'utf8') : '';
    const served = rel === 'report.pdf' && made ? (await t.call(member, 'GET', `/api/pages/${copy!.json().id}/file`)).body : '';
    expect(made + served).not.toContain('NEIGHBOUR-TEXT');
  });

  it('is not followed out of the data folder by a copy, for a person who only has a repository of their own', async () => {
    const stranger = await t.user('Stranger');
    const file = path.join(t.tmp, 'server.conf');
    await fs.writeFile(file, 'SERVER-FILE-TEXT');
    const from = await t.ownRepositorySpace(stranger, { 'index.md': '# Home\n', 'report.pdf': FILES['report.pdf'] });
    const to = await t.ok<{ slug: string }>(stranger, 'POST', '/api/spaces', { name: `Mine ${t.tag()}` });
    t.spaces.push(to.slug);
    const id = await t.pageAt(from.slug, 'report.pdf');
    await fs.rm(path.join(from.clone, 'report.pdf'));
    await fs.symlink(file, path.join(from.clone, 'report.pdf'));
    await from.push();

    let served = '';
    const scan = storage.scanMergedSpace;
    const spy = vi.spyOn(storage, 'scanMergedSpace').mockImplementationOnce(async (...args) => {
      const copy = await t.call(stranger, 'POST', `/api/pages/${id}/copy`, { toSpace: to.slug, toParentPath: '' });
      if (copy.statusCode === 201) served = (await t.call(stranger, 'GET', `/api/pages/${copy.json().id}/file`)).body;
      return scan(...args);
    });
    await t.sync(stranger, from.slug);
    expect(spy).toHaveBeenCalled();
    spy.mockRestore();
    expect(served).not.toContain('SERVER-FILE-TEXT');
  });

  describe('and a link to a restricted page of the same space', () => {
    /** Pushes `edit`, and asks for `urls` as the member while the merge is on disk and the scan has not run. */
    async function inWindow(space: typeof s, edit: () => Promise<unknown>, ask: () => Promise<string[]>): Promise<string> {
      await space.push(edit);
      let seen: string[] = [];
      const scan = storage.scanMergedSpace;
      const spy = vi.spyOn(storage, 'scanMergedSpace').mockImplementationOnce(async (...args) => {
        seen = await ask();
        return scan(...args);
      });
      await t.sync(owner, space.slug);
      expect(spy).toHaveBeenCalled();
      spy.mockRestore();
      expect(seen.length).toBeGreaterThan(0);
      return seen.join('\n');
    }
    /** A space whose `hr` holds only restricted pages: they are on the server and not in the repository. */
    async function withRestricted(files: Record<string, string>, secrets: Record<string, string>) {
      const space = await t.clonedSpace({ 'index.md': '# Home\n', ...files }, [[owner, 'admin'], [member, 'viewer']]);
      for (const [rel, text] of Object.entries(secrets)) {
        await fs.mkdir(path.dirname(path.join(space.dir, rel)), { recursive: true });
        await fs.writeFile(path.join(space.dir, rel), text);
      }
      await storage.scanSpace(space.slug);
      for (const rel of Object.keys(secrets)) {
        const id = await t.pageAt(space.slug, rel);
        await t.ok(owner, 'PUT', `/api/pages/${id}/access`, { visibility: 'restricted', grants: [] });
        expect((await t.call(member, 'GET', `/api/pages/${id}`)).statusCode).toBe(404);
      }
      return space;
    }
    /** Everything the member gets of a page: its text, its file, and all files of a copy with its children. */
    async function everything(id: string, dest: { slug: string; dir: string }): Promise<string[]> {
      const page = await t.call(member, 'GET', `/api/pages/${id}`);
      const file = await t.call(member, 'GET', `/api/pages/${id}/file`);
      const copy = await t.call(member, 'POST', `/api/pages/${id}/copy`, { toSpace: dest.slug, toParentPath: '', includeChildren: true });
      const copied: string[] = [];
      for (const entry of await fs.readdir(dest.dir, { recursive: true, withFileTypes: true })) {
        if (entry.isFile() && !entry.parentPath.includes('.git')) copied.push(await fs.readFile(path.join(entry.parentPath, entry.name), 'utf8'));
      }
      return [page.body, file.body, copy.body, ...copied];
    }

    it.each([
      ['notes.md', 'hr/plan.md', '# Plan\n\nRESTRICTED-TEXT\n'],
      ['report.pdf', 'hr/plan.pdf', '%PDF-1.4\nRESTRICTED-TEXT\n%%EOF\n'],
    ])('%s does not show it', async (rel, secretRel, text) => {
      const space = await withRestricted({ [rel]: FILES[rel as keyof typeof FILES] }, { [secretRel]: text });
      const dest = await t.localSpace(member);
      const id = await t.pageAt(space.slug, rel);
      const link = async () => {
        await fs.rm(path.join(space.clone, rel));
        await fs.symlink(secretRel, path.join(space.clone, rel));
      };
      expect(await inWindow(space, link, () => everything(id, dest))).not.toContain('RESTRICTED-TEXT');
    });

    it('a folder that became a link does not show the pages behind it, nor does a copy of its pages', async () => {
      const files = { 'docs/plan.md': '# Plan\n', 'docs/plan.pdf': FILES['report.pdf'], 'docs/team.md': '# Team\n', 'docs/team/today.md': '# Today\n' };
      const space = await withRestricted(files, {
        'hr/plan.md': '# Plan\n\nRESTRICTED-TEXT\n',
        'hr/plan.pdf': '%PDF-1.4\nRESTRICTED-TEXT\n%%EOF\n',
        'hr/team/pay.md': '# Pay\n\nRESTRICTED-TEXT\n',
      });
      const ids = await Promise.all(['docs/plan.md', 'docs/plan.pdf', 'docs/team.md'].map((rel) => t.pageAt(space.slug, rel)));
      const link = async () => {
        await fs.rm(path.join(space.clone, 'docs'), { recursive: true });
        await fs.symlink('hr', path.join(space.clone, 'docs'));
      };
      const ask = async () => {
        const seen: string[] = [];
        for (const id of ids) seen.push(...(await everything(id, await t.localSpace(member))));
        // The children of a page, copied as a folder.
        const to = path.join(t.tmp, t.tag());
        await lateWrite.copyRepoPath(path.join(space.dir, 'docs/team'), to).catch(() => undefined);
        seen.push(...(await fs.readdir(to).catch(() => [])).map((name) => `COPIED ${name}`));
        return seen;
      };
      const seen = await inWindow(space, link, ask);
      expect(seen).not.toContain('RESTRICTED-TEXT');
      expect(seen).not.toContain('COPIED pay.md');
    });

    it('an artifact or a canvas picture behind a linked folder is not listed or read', async () => {
      const dir = path.join(s.dir, 'real/x.artifact');
      await fs.mkdir(dir, { recursive: true });
      await fs.writeFile(path.join(dir, 'index.html'), 'RESTRICTED-TEXT');
      await fs.symlink('real', path.join(s.dir, 'linked'));
      expect(await resolveBundleFile(dir, 'index.html')).toBeTruthy();
      const through = path.join(s.dir, 'linked/x.artifact');
      await fs.writeFile(path.join(s.dir, 'real/photo.png'), 'RESTRICTED-TEXT');
      const pictures = (at: string) =>
        readCanvasPictures(s.dir, { nodes: [{ id: 'n', type: 'file', file: at, x: 0, y: 0, width: 1, height: 1 }], edges: [] }, { n: { status: 'file', path: at, media: 'image' } as CanvasFileTarget }, async () => true);
      expect([(await pictures('real/photo.png')).size, (await pictures('linked/photo.png')).size]).toEqual([1, 0]);
      expect([await resolveBundleFile(through, 'index.html'), (await listBundleFiles(through)).files]).toEqual([null, []]);
    });
  });
});
