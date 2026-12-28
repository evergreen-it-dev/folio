/**
 * The site settings (`.folio/`) and the assistant's folder (`.agent/`) are changed by a space administrator only. A
 * Git conflict on a file there that is not a page (a logo, a font, a picture) is such a change too: which version is
 * published must not be up to an editor. Real git: a bare remote and an independent clone.
 */
import { execFile } from 'node:child_process';
import * as fs from 'node:fs/promises';
import * as os from 'node:os';
import * as path from 'node:path';
import { promisify } from 'node:util';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import * as authStore from './auth/store.js';
import { deleteTestSpace } from './db/testSchema.js';
import * as git from './git.js';
import * as gitSync from './gitSync.js';
import { roleKit, type Person, type RoleKit } from './roleTestKit.js';
import * as storage from './storage.js';

vi.setConfig({ testTimeout: 90_000, hookTimeout: 60_000 });
git.__allowLocalRepoPathsForTests();

const run = promisify(execFile);
const ME = { name: 'Other', email: 'other@example.com' };
const png = (tag: string) => Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0, 1, 2, 255]), Buffer.from(tag)]);

describe('git conflicts on files only a space administrator may change', () => {
  let kit: RoleKit;
  let admin: Person;
  let editor: Person;
  let work: string;
  const slugs: string[] = [];

  beforeAll(async () => {
    kit = await roleKit();
    [admin, editor] = [await kit.person('Admin'), await kit.person('Editor')];
    work = await fs.mkdtemp(path.join(os.tmpdir(), 'folio-conflict-admin-'));
  });

  afterAll(async () => {
    for (const slug of slugs) await deleteTestSpace(slug);
    await fs.rm(work, { recursive: true, force: true });
    await kit?.close();
  });

  /** A synced space where Folio and the remote changed `file` differently; `file` waits for a decision. */
  async function conflictOn(file: string, pages: string[] = []): Promise<{ space: string; local: string }> {
    const at = await fs.mkdtemp(path.join(work, 'case-'));
    const [bare, seed, other] = ['bare.git', 'seed', 'other'].map((d) => path.join(at, d)) as [string, string, string];
    const write = async (root: string, tag: string) => {
      await fs.mkdir(path.dirname(path.join(root, file)), { recursive: true });
      await fs.writeFile(path.join(root, file), png(tag));
    };
    await run('git', ['init', '--bare', '-b', 'main', bare]);
    await fs.mkdir(seed);
    await git.initWithCommit(seed, 'start');
    await fs.writeFile(path.join(seed, 'index.md'), '# Home\n');
    await write(seed, 'base');
    for (const page of pages) await fs.writeFile(path.join(seed, page), png('page'));
    await git.commitAll(seed, 'seed', ME);
    await run('git', ['remote', 'add', 'origin', bare], { cwd: seed });
    await git.push(seed, 'main');
    const { slug } = await storage.createSpaceFromRepo({ name: `Conflict ${path.basename(at)}`, repoUrl: bare, branch: 'main', rootPath: '', createdBy: null });
    slugs.push(slug);
    await storage.scanSpace(slug);
    await authStore.setMembership(slug, admin.user.id, 'admin');
    await authStore.setMembership(slug, editor.user.id, 'editor');
    await git.clone(bare, other, 'main');
    await write(other, 'REMOTE');
    await git.commitAll(other, 'theirs', ME);
    await git.push(other, 'main');
    await write(storage.getRepoDir(slug), 'ADMIN');
    expect((await gitSync.performSync(slug)).status).toBe('conflict');
    return { space: slug, local: path.join(storage.getRepoDir(slug), file) };
  }
  const resolve = (who: Person, space: string, file: string, choice: string) => kit.request(who, 'POST', `/api/spaces/${space}/git/resolve-conflict`, { path: file, choice });

  for (const file of ['.folio/assets/logo.png', '.agent/assets/diagram.png']) {
    it(`${file}: an editor does not decide, an administrator does`, async () => {
      const { space, local } = await conflictOn(file);
      if (file.startsWith('.folio')) {
        // Control: the settings screen refuses the same person.
        expect((await kit.request(editor, 'DELETE', `/api/spaces/${space}/appearance/assets/logo.png`)).statusCode).toBe(403);
      }
      for (const choice of ['keep-mine', 'take-git']) {
        const res = await resolve(editor, space, file, choice);
        expect([choice, res.statusCode >= 400, (await fs.readFile(local)).equals(png('ADMIN'))]).toEqual([choice, true, true]);
      }
      expect((await resolve(admin, space, file, 'take-git')).statusCode).toBe(200);
      expect((await fs.readFile(local)).equals(png('REMOTE'))).toBe(true);
    });
  }

  it('taking the version from Git: the file of the administrator is not replaced by an editor', async () => {
    for (const file of ['.folio/assets/logo.png', '.agent/assets/diagram.png']) {
      const { space, local } = await conflictOn(file);
      await resolve(editor, space, file, 'take-git');
      expect.soft([file, (await fs.readFile(local)).equals(png('ADMIN'))]).toEqual([file, true]);
    }
  });

  it('the properties file of a page is decided by those who may edit that page', async () => {
    const file = '.folio/report.pdf.props.yaml';
    const { space, local } = await conflictOn(file, ['report.pdf']);
    const report = (await storage.listEntries(space)).find((e) => e.relPath === 'report.pdf')!;
    await kit.restrict(admin, report.id);
    expect((await resolve(editor, space, file, 'take-git')).statusCode).toBe(404);
    expect((await fs.readFile(local)).equals(png('ADMIN'))).toBe(true);
    await kit.restrict(admin, report.id, [[editor, 'editor']]);
    expect((await resolve(editor, space, file, 'take-git')).statusCode).toBe(200);
    expect((await fs.readFile(local)).equals(png('REMOTE'))).toBe(true);
  });

  it('control: a page file in .agent is not the editor\'s to decide', async () => {
    const { space, local } = await conflictOn('.agent/handbook.pdf');
    expect((await resolve(editor, space, '.agent/handbook.pdf', 'take-git')).statusCode).toBe(404);
    expect((await fs.readFile(local)).equals(png('ADMIN'))).toBe(true);
  });
});
