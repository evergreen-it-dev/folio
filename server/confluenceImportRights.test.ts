/**
 * What an import may touch in the space it goes to, asked through POST /api/import/confluence with the hooks of
 * production: it does not replace a page that is already there, whether the importer may edit it or not, does not tell
 * what they may not read, and stops when the role or the token it was started with is gone. Where a right is at stake,
 * the test first shows that the ordinary way is refused.
 */
import * as fs from 'node:fs/promises';
import * as path from 'node:path';
import { describe, expect, it, vi } from 'vitest';
import { buildAgentContext } from './assistant/agentContext.js';
import * as authStore from './auth/store.js';
import * as session from './auth/session.js';
import { as, IMPORTED, importTestKit, ORIGINAL, type Who } from './confluenceImportTestKit.js';
import * as spaceLocks from './db/redis.js';
import * as storage from './storage.js';

vi.setConfig({ testTimeout: 60_000, hookTimeout: 60_000 });

/** Runs `change` when an import (the caller that waits long) asks for the space lock: it has the wiki's answers and its names by then. */
function atLock(change: () => Promise<unknown>): () => void {
  const lock = spaceLocks.withSpaceLock;
  const spy = vi.spyOn(spaceLocks, 'withSpaceLock').mockImplementation(async (space, fn, options) => {
    if (options?.waitMs) await change();
    return lock(space, fn, options);
  });
  return () => spy.mockRestore();
}

describe('the rights of a Confluence import', () => {
  const kit = importTestKit();

  describe('into a space the importer edits', () => {
    /** The editor neither sees the page nor may change it. */
    const expectHidden = async (id: string) => {
      expect((await kit.call('GET', `/api/pages/${id}`, as(kit.editor))).statusCode).toBe(404);
      expect((await kit.call('PUT', `/api/pages/${id}`, as(kit.editor), { markdown: 'Changed.' })).statusCode).toBe(404);
    };

    it('does not replace a restricted page in a folder without a page of its own', async () => {
      const page = await kit.addPage('handbook', 'Salaries');
      await kit.restrict(page.id);
      await expectHidden(page.id);
      // The ordinary way to make a page of that name there takes the next free name.
      const made = await kit.call('POST', '/api/pages', as(kit.editor), { space: kit.team, parentPath: 'handbook', title: 'Salaries' });
      expect(made.json()).toMatchObject({ path: 'handbook/salaries-2.md' });

      kit.wiki.children = ['Salaries'];
      await kit.importInto(as(kit.editor), { targetSpaceMode: 'existing', targetSpace: kit.team, targetPath: 'handbook' });

      expect(await kit.read(page.id)).toContain(ORIGINAL);
    });

    it('does not take the place of a restricted README as the page of a folder', async () => {
      const dir = path.join(storage.getSpaceDir(kit.team), 'handbook');
      await fs.mkdir(dir, { recursive: true });
      await fs.writeFile(path.join(dir, 'README.md'), `# Handbook\n\n${ORIGINAL}\n`);
      await fs.writeFile(path.join(dir, 'salaries.md'), `# Salaries\n\n${ORIGINAL}\n`);
      await storage.scanSpace(kit.team);
      await kit.restrict((await storage.getEntryIdByExactPath(kit.team, 'handbook/README.md'))!);
      const below = (await storage.getEntryIdByExactPath(kit.team, 'handbook/salaries.md'))!;
      await expectHidden(below);

      const target = { targetSpaceMode: 'existing', targetSpace: kit.team, targetPath: 'handbook' };
      const before = await kit.filesOf(kit.team);
      expect((await kit.importInto(as(kit.editor), target)).job).toBeUndefined();
      expect(await kit.filesOf(kit.team)).toEqual(before);
      // Somebody the restriction admits.
      expect((await kit.importInto(as(kit.owner), target)).job).toMatchObject({ status: 'done', error: null });
      // A later change of the README is what makes a scan look at its folder again.
      await fs.appendFile(path.join(dir, 'README.md'), '\nmore\n');
      await storage.scanSpace(kit.team);

      expect(await kit.filesOf(kit.team)).not.toContain('handbook/index.md');
      await expectHidden(below);
    });

    it('does not tell the address of a restricted page through a link on an imported page', async () => {
      const target = { targetSpaceMode: 'existing', targetSpace: kit.team, targetPath: '' };
      await kit.addPage('', 'Existing');
      kit.wiki.children = ['Layoffs in May'];
      expect((await kit.importInto(as(kit.editor), target)).job).toMatchObject({ status: 'done' });
      const id = (await storage.getEntryIdByExactPath(kit.team, 'imported-root/layoffs-in-may.md'))!;
      await kit.restrict(id);
      await expectHidden(id);

      kit.wiki.children = [];
      kit.wiki.rootTitle = 'Other';
      kit.wiki.text = `<a href="${kit.wiki.base}/spaces/DOCS/pages/2/x">see</a>`;
      expect((await kit.importInto(as(kit.editor), { ...target, includeChildren: false })).job).toMatchObject({ status: 'done', error: null });

      const written = (await storage.getEntryIdByExactPath(kit.team, 'imported-root/index.md'))!;
      expect(await kit.read(written, kit.editor)).toContain('[see]');
      expect(await kit.read(written, kit.editor)).not.toContain('layoffs-in-may');
    });

    it('does not replace a page the importer may only view', async () => {
      const page = await kit.addPage('handbook', 'Policy');
      const grants = [{ userId: kit.editor.user.id, role: 'viewer' }];
      expect((await kit.call('PUT', `/api/pages/${page.id}/access`, as(kit.owner), { visibility: 'restricted', grants })).statusCode).toBe(200);
      expect((await kit.call('GET', `/api/pages/${page.id}`, as(kit.editor))).statusCode).toBe(200);
      expect((await kit.call('PUT', `/api/pages/${page.id}`, as(kit.editor), { markdown: 'Changed.' })).statusCode).toBe(403);

      kit.wiki.children = ['Policy'];
      await kit.importInto(as(kit.editor), { targetSpaceMode: 'existing', targetSpace: kit.team, targetPath: 'handbook' });

      expect(await kit.read(page.id)).toContain(ORIGINAL);
    });

    it('does not replace a page of an earlier import that was restricted since', async () => {
      const target = { targetSpaceMode: 'existing', targetSpace: kit.team, targetPath: '' };
      await kit.addPage('', 'Existing');
      kit.wiki.children = ['Budget'];
      kit.wiki.text = ORIGINAL;
      expect((await kit.importInto(as(kit.editor), target)).job).toMatchObject({ status: 'done' });
      const id = (await storage.getEntryIdByExactPath(kit.team, 'imported-root/budget.md'))!;
      await kit.restrict(id);
      await expectHidden(id);

      kit.wiki.text = IMPORTED;
      await kit.importInto(as(kit.editor), target);

      expect(await kit.read(id)).toContain(ORIGINAL);
    });

    it('does not replace a restricted home page of a space without other pages', async () => {
      const id = (await storage.getEntryIdByExactPath(kit.team, 'index.md'))!;
      await storage.writeDocBody(id, `# Home\n\n${ORIGINAL}\n`);
      await kit.restrict(id);
      await expectHidden(id);

      await kit.importInto(as(kit.editor), { targetSpaceMode: 'existing', targetSpace: kit.team, targetPath: '' });

      expect(await kit.read(id)).toContain(ORIGINAL);
    });

    it('does not replace a page of an earlier import that the importer may only view since', async () => {
      const target = { targetSpaceMode: 'existing', targetSpace: kit.team, targetPath: '' };
      await kit.addPage('', 'Existing');
      kit.wiki.children = ['Budget'];
      kit.wiki.text = ORIGINAL;
      expect((await kit.importInto(as(kit.editor), target)).job).toMatchObject({ status: 'done' });
      const id = (await storage.getEntryIdByExactPath(kit.team, 'imported-root/budget.md'))!;
      const grants = [{ userId: kit.editor.user.id, role: 'viewer' }];
      expect((await kit.call('PUT', `/api/pages/${id}/access`, as(kit.owner), { visibility: 'restricted', grants })).statusCode).toBe(200);

      kit.wiki.text = IMPORTED;
      expect((await kit.importInto(as(kit.editor), target)).job).toMatchObject({ status: 'done', error: null });

      expect(await kit.read(id)).toContain(ORIGINAL);
    });

    it('does not take over an untouched home page that is restricted', async () => {
      const id = (await storage.getEntryIdByExactPath(kit.team, 'index.md'))!;
      await kit.restrict(id);
      expect((await kit.importInto(as(kit.editor), { targetSpaceMode: 'existing', targetSpace: kit.team, targetPath: '' })).job).toMatchObject({ status: 'done' });
      expect(await kit.read(id)).not.toContain(IMPORTED);
    });

    it('does not replace the restricted page of a target folder that is on the scan-ignore list', async () => {
      const page = await kit.addPage('handbook', 'Index');
      expect(page.path).toBe('handbook/index.md');
      await kit.restrict(page.id);
      expect((await kit.call('PATCH', `/api/spaces/${kit.team}/scan-settings`, as(kit.owner), { scanIgnore: ['handbook/'] })).statusCode).toBe(200);
      await kit.importInto(as(kit.editor), { targetSpaceMode: 'existing', targetSpace: kit.team, targetPath: 'handbook' });
      expect(await fs.readFile(path.join(storage.getSpaceDir(kit.team), 'handbook/index.md'), 'utf8')).toContain(ORIGINAL);
    });

    it('does not take the name of an indexed page whose file is away for the moment', async () => {
      const page = await kit.addPage('handbook', 'Salaries');
      await kit.restrict(page.id);
      await fs.rm(path.join(storage.getSpaceDir(kit.team), page.path));
      kit.wiki.children = ['Salaries'];
      await kit.importInto(as(kit.editor), { targetSpaceMode: 'existing', targetSpace: kit.team, targetPath: 'handbook' });
      expect(await kit.filesOf(kit.team)).toContain('handbook/salaries-2.md');
      expect(await kit.filesOf(kit.team)).not.toContain('handbook/salaries.md');
    });

    it('does not replace a restricted whiteboard', async () => {
      const board = await storage.createPage({ space: kit.team, parentPath: '', title: 'Roadmap', kind: 'board' });
      const file = path.join(storage.getSpaceDir(kit.team), board.path);
      const before = await fs.readFile(file, 'utf8');
      await kit.restrict(board.id);
      await expectHidden(board.id);

      kit.wiki.boardTitle = 'Roadmap';
      await kit.importInto(as(kit.editor), { targetSpaceMode: 'existing', targetSpace: kit.team }, 'board');

      expect(await fs.readFile(file, 'utf8')).toBe(before);
    });

    it('does not replace a restricted page that is on the scan-ignore list', async () => {
      const page = await kit.addPage('handbook', 'Salaries');
      await kit.restrict(page.id);
      expect((await kit.call('PATCH', `/api/spaces/${kit.team}/scan-settings`, as(kit.owner), { scanIgnore: ['handbook/'] })).statusCode).toBe(200);
      expect((await kit.call('GET', `/files/${kit.team}/handbook/salaries.md`, as(kit.editor))).statusCode).toBe(404);

      kit.wiki.children = ['Salaries'];
      await kit.importInto(as(kit.editor), { targetSpaceMode: 'existing', targetSpace: kit.team, targetPath: 'handbook' });

      expect.soft(await fs.readFile(path.join(storage.getSpaceDir(kit.team), 'handbook/salaries.md'), 'utf8')).toContain(ORIGINAL);
      // Back in the index, the page is still the restricted one.
      expect((await kit.call('PATCH', `/api/spaces/${kit.team}/scan-settings`, as(kit.owner), { scanIgnore: [] })).statusCode).toBe(200);
      const id = (await storage.getEntryIdByExactPath(kit.team, 'handbook/salaries.md'))!;
      expect((await kit.call('GET', `/api/pages/${id}`, as(kit.editor))).statusCode).toBe(404);
    });

    it('does not replace another page that took the path of an earlier import', async () => {
      const target = { targetSpaceMode: 'existing', targetSpace: kit.team, targetPath: '' };
      await kit.addPage('', 'Existing');
      kit.wiki.children = ['Budget'];
      expect((await kit.importInto(as(kit.editor), target)).job).toMatchObject({ status: 'done' });
      const imported = (await storage.getEntryIdByExactPath(kit.team, 'imported-root/budget.md'))!;
      expect((await kit.call('POST', `/api/pages/${imported}/move`, as(kit.owner), { toParentPath: 'archive' })).statusCode).toBe(200);
      const other = await kit.addPage('imported-root', 'Budget');
      expect(other.path).toBe('imported-root/budget.md');
      // The ordinary way to make a page of that name there takes the next free name.
      const made = await kit.call('POST', '/api/pages', as(kit.editor), { space: kit.team, parentPath: 'imported-root', title: 'Budget' });
      expect(made.json()).toMatchObject({ path: 'imported-root/budget-2.md' });

      await kit.importInto(as(kit.editor), target);

      expect(await kit.read(other.id)).toContain(ORIGINAL);
    });

    it("does not replace or add rules of the assistant through a folder that links to them", async () => {
      await kit.addPage('.agent', 'Style');
      await kit.addPage('handbook', 'Other');
      await fs.symlink('../.agent', path.join(storage.getSpaceDir(kit.team), 'handbook/rules'));
      expect((await kit.call('POST', '/api/pages', as(kit.editor), { space: kit.team, parentPath: 'handbook/rules', title: 'Style' })).statusCode).toBe(403);

      // "Rules" has a child, so it becomes the folder handbook/rules/.
      kit.wiki.children = ['Rules'];
      kit.wiki.grandchildren = ['Style'];
      await kit.importInto(as(kit.editor), { targetSpaceMode: 'existing', targetSpace: kit.team, targetPath: 'handbook' });

      expect.soft(await fs.readFile(path.join(storage.getSpaceDir(kit.team), '.agent/style.md'), 'utf8')).toContain(ORIGINAL);
      expect((await buildAgentContext(kit.owner.user, kit.team, 'https://folio.example.com')).blob).not.toContain(IMPORTED);
    });

    it('does not tell the title of a page that was restricted after its import', async () => {
      const target = { targetSpaceMode: 'existing', targetSpace: kit.team, targetPath: '' };
      await kit.addPage('', 'Existing');
      kit.wiki.children = ['Budget'];
      expect((await kit.importInto(as(kit.editor), target)).job).toMatchObject({ status: 'done' });
      const id = (await storage.getEntryIdByExactPath(kit.team, 'imported-root/budget.md'))!;
      await kit.restrict(id);
      expect((await kit.call('PUT', `/api/pages/${id}`, as(kit.owner), { markdown: '# Hidden title\n' })).statusCode).toBe(200);
      expect(await storage.getEntry(id)).toMatchObject({ relPath: 'imported-root/budget.md', title: 'Hidden title' });
      await expectHidden(id);

      kit.wiki.boardLinkTo = 2;
      const { job } = await kit.importInto(as(kit.editor), target, 'board');
      expect(job).toMatchObject({ status: 'done', error: null });

      const board = (await storage.getEntryIdByExactPath(kit.team, 'board.excalidraw.svg'))!;
      expect((await kit.call('GET', `/api/pages/${board}`, as(kit.editor))).statusCode).toBe(200);
      expect(await fs.readFile(path.join(storage.getSpaceDir(kit.team), 'board.excalidraw.svg'), 'utf8')).not.toContain('Hidden title');
    });
  });

  describe('and what stays possible', () => {
    const target = () => ({ targetSpaceMode: 'existing', targetSpace: kit.team, targetPath: '' });
    const fileOf = (rel: string) => path.join(storage.getSpaceDir(kit.team), rel);

    it.each(['this version', 'an earlier version, without page ids'])('updates its own pages in place, with a map file of %s', async (version) => {
      await kit.addPage('', 'Existing');
      kit.wiki.children = ['Budget', 'Plans'];
      kit.wiki.grandchildren = ['Detail'];
      kit.wiki.text = ORIGINAL;
      expect((await kit.importInto(as(kit.editor), target())).job).toMatchObject({ status: 'done', error: null });
      const files = await kit.filesOf(kit.team);
      const id = await storage.getEntryIdByExactPath(kit.team, 'imported-root/budget/detail.md');
      if (version !== 'this version') {
        const map = JSON.parse(await fs.readFile(fileOf('.confluence-map.json'), 'utf8')) as Record<string, string>;
        expect(map).toMatchObject({ 20: 'imported-root/budget/detail.md', 'page:20': id });
        await fs.writeFile(fileOf('.confluence-map.json'), JSON.stringify(Object.fromEntries(Object.entries(map).filter(([key]) => !key.startsWith('page:')))));
      }

      kit.wiki.text = IMPORTED;
      expect((await kit.importInto(as(kit.editor), target())).job).toMatchObject({ status: 'done', error: null });

      expect(await kit.filesOf(kit.team)).toEqual(files);
      expect(await storage.getEntryIdByExactPath(kit.team, 'imported-root/budget/detail.md')).toBe(id);
      expect(await kit.read(id!)).toContain(IMPORTED);
    });

    it.each([
      ['./handbook', 'handbook'],
      ['handbook//sub', 'handbook/sub'],
      ['.', ''],
    ])('reads the target path %s as every other route does', async (targetPath, dir) => {
      if (dir) await kit.addPage(dir, 'Index');
      else await kit.addPage('', 'Existing');
      const index = path.posix.join(dir, 'index.md');
      const before = await fs.readFile(fileOf(index), 'utf8');
      expect((await kit.importInto(as(kit.editor), { ...target(), targetPath })).job).toMatchObject({ status: 'done', error: null });
      expect(await fs.readFile(fileOf(index), 'utf8')).toBe(before);
      const files = await kit.filesOf(kit.team);
      expect(files).toContain(path.posix.join(dir, 'imported-root/index.md'));
      // The second time it finds its own pages again.
      expect((await kit.importInto(as(kit.editor), { ...target(), targetPath })).job).toMatchObject({ status: 'done', error: null });
      expect(await kit.filesOf(kit.team)).toEqual(files);
    });

    it('updates its pages in place when it returns to paths it used before', async () => {
      await kit.addPage('', 'Existing');
      const run = async (over: Record<string, unknown> = {}, source: 'page' | 'board' = 'page') =>
        expect((await kit.importInto(as(kit.editor), { ...target(), ...over }, source)).job).toMatchObject({ status: 'done', error: null });
      // A page without children, with them, and without again.
      kit.wiki.children = ['Api'];
      await run();
      kit.wiki.grandchildren = ['Below'];
      await run();
      kit.wiki.grandchildren = [];
      await run();
      // A whiteboard here, elsewhere, and here again.
      for (const targetPath of ['', 'plans', '']) await run({ targetPath }, 'board');
      const files = (await kit.filesOf(kit.team)).filter((f) => /\.(md|svg)$/.test(f) && /api|board/.test(f));
      expect(files).toEqual(['board.excalidraw.svg', 'imported-root/api.md', 'imported-root/api/below.md', 'imported-root/api/index.md', 'plans/board.excalidraw.svg']);
    });

    it('keeps the names of pages with the same slug when the tree is imported again', async () => {
      await kit.addPage('', 'Existing');
      expect((await kit.importInto(as(kit.editor), target())).job).toMatchObject({ status: 'done', error: null });
      await kit.addPage('imported-root', 'Notes');
      kit.wiki.children = ['Notes', 'Notes!'];
      for (const _time of [1, 2, 3]) {
        expect((await kit.importInto(as(kit.editor), target())).job).toMatchObject({ status: 'done', error: null });
        expect((await kit.filesOf(kit.team)).filter((f) => f.includes('/notes'))).toEqual(['imported-root/notes-2.md', 'imported-root/notes-3.md', 'imported-root/notes.md']);
      }
    });

    it('gives a whiteboard the next free name, and finds it again the second time', async () => {
      await storage.createPage({ space: kit.team, parentPath: '', title: 'Board', kind: 'board' });
      for (const _time of [1, 2]) {
        expect((await kit.importInto(as(kit.editor), target(), 'board')).job).toMatchObject({ status: 'done', error: null });
        expect((await kit.filesOf(kit.team)).filter((f) => f.endsWith('.svg'))).toEqual(['board-2.excalidraw.svg', 'board.excalidraw.svg']);
      }
    });

    it('imports the tree again beside the earlier one when its root is closed to the importer', async () => {
      await kit.addPage('', 'Existing');
      expect((await kit.importInto(as(kit.editor), target())).job).toMatchObject({ status: 'done', error: null });
      await kit.restrict((await storage.getEntryIdByExactPath(kit.team, 'imported-root/index.md'))!);
      expect((await kit.importInto(as(kit.editor), target())).job).toMatchObject({ status: 'done', error: null });
      expect(await kit.filesOf(kit.team)).toContain('imported-root-2/index.md');
    });

    it('stops and writes nothing when a page appears at one of its names meanwhile', async () => {
      kit.wiki.children = ['Late'];
      let page: Awaited<ReturnType<typeof kit.addPage>> | undefined;
      const restore = atLock(async () => (page = await kit.addPage('handbook', 'Late')));
      try {
        const { job } = await kit.importInto(as(kit.editor), { ...target(), targetPath: 'handbook' });
        expect(job).toMatchObject({ status: 'error', error: 'the target folder changed while the import was running, start the import again' });
      } finally {
        restore();
      }
      expect(page).toMatchObject({ path: 'handbook/late.md' });
      expect(await kit.read(page!.id)).toContain(ORIGINAL);
      expect(await kit.filesOf(kit.team)).not.toContain('handbook/index.md');
    });

    it('stops when a page appears after its name was chosen and before its id is looked up', async () => {
      const lookUp = storage.getEntryIdByExactPath;
      let page: { id: string } | undefined;
      let asked = 0;
      const spy = vi.spyOn(storage, 'getEntryIdByExactPath').mockImplementation(async (space, relPath) => {
        if (relPath === 'handbook/late.md' && ++asked === 2) page = await kit.addPage('handbook', 'Late');
        return lookUp(space, relPath);
      });
      kit.wiki.children = ['Late'];
      const { job } = await kit.importInto(as(kit.editor), { ...target(), targetPath: 'handbook' }).finally(() => spy.mockRestore());
      expect(job).toMatchObject({ status: 'error' });
      expect(await kit.read(page!.id)).toContain(ORIGINAL);
    });

    it('stops when a page of its own is closed to the importer meanwhile', async () => {
      await kit.addPage('', 'Existing');
      kit.wiki.children = ['Budget'];
      kit.wiki.text = ORIGINAL;
      expect((await kit.importInto(as(kit.editor), target())).job).toMatchObject({ status: 'done', error: null });
      const id = (await storage.getEntryIdByExactPath(kit.team, 'imported-root/budget.md'))!;
      kit.wiki.text = IMPORTED;
      const restore = atLock(() => kit.restrict(id));
      try {
        expect((await kit.importInto(as(kit.editor), target())).job).toMatchObject({ status: 'error' });
      } finally {
        restore();
      }
      expect(await kit.read(id)).toContain(ORIGINAL);
    });
  });

  it('ends well without a target space, where the job makes the space', async () => {
    const { job } = await kit.importInto(as(kit.stranger), {});
    expect(job).toMatchObject({ status: 'done', error: null });
    expect(await kit.filesOf(job!.targetSpace!)).toContain('index.md');
  });

  it.each(['page', 'board'] as const)('makes the importer the administrator of a space the job creates (%s)', async (source) => {
    const { job } = await kit.importInto(as(kit.stranger), {}, source);
    expect(job).toMatchObject({ status: 'done', error: null });
    expect(await session.effectiveRole(kit.stranger.user, job!.targetSpace!)).toBe('admin');
  });

  describe('while the import runs', () => {
    /** Runs `change` once, while the kit.wiki is asked for the first content, and imports text chosen after it. */
    const importDuring = async (headers: Who, targetPath: string, change: () => Promise<unknown>) => {
      let changed: Promise<unknown> | undefined;
      kit.wiki.text = ORIGINAL;
      kit.wiki.beforeContent = async () => {
        await (changed ??= change());
        kit.wiki.text = IMPORTED;
      };
      const before = await kit.filesOf(kit.team);
      const { job } = await kit.importInto(headers, { targetSpaceMode: 'existing', targetSpace: kit.team, targetPath });
      expect(changed).toBeDefined();
      return { job, added: (await kit.filesOf(kit.team)).filter((f) => !before.includes(f)) };
    };
    const member = () => `/api/spaces/${kit.team}/members/${kit.editor.user.id}`;

    it('stops when the importer is removed from the space', async () => {
      const { added } = await importDuring(as(kit.editor), 'incoming', async () => {
        expect((await kit.call('DELETE', member(), as(kit.owner))).statusCode).toBe(200);
        expect((await kit.call('POST', '/api/pages', as(kit.editor), { space: kit.team, parentPath: 'incoming', title: 'Late' })).statusCode).toBe(404);
      });
      expect(added).toEqual([]);
    });

    it('stops when the importer becomes a viewer', async () => {
      const { added } = await importDuring(as(kit.editor), 'incoming', async () => {
        expect((await kit.call('PUT', member(), as(kit.owner), { role: 'viewer' })).statusCode).toBe(200);
        expect((await kit.call('POST', '/api/pages', as(kit.editor), { space: kit.team, parentPath: 'incoming', title: 'Late' })).statusCode).toBe(403);
      });
      expect(added).toEqual([]);
    });

    it("stops writing the assistant's rules when the importer is no administrator any more", async () => {
      await authStore.setMembership(kit.team, kit.editor.user.id, 'admin');
      const { added } = await importDuring(as(kit.editor), '.agent', async () => {
        expect((await kit.call('PUT', member(), as(kit.owner), { role: 'editor' })).statusCode).toBe(200);
        expect((await kit.call('POST', '/api/pages', as(kit.editor), { space: kit.team, parentPath: '.agent', title: 'Late' })).statusCode).toBe(403);
      });
      expect(added).toEqual([]);
      expect((await buildAgentContext(kit.owner.user, kit.team, 'https://folio.example.com')).blob).not.toContain(IMPORTED);
    });

    it.each(['page', 'board'] as const)('stops when the importer is removed after the last answer of the wiki (%s)', async (source) => {
      kit.wiki.children = ['Budget'];
      const before = await kit.filesOf(kit.team);
      const restore = atLock(() => authStore.removeMembership(kit.team, kit.editor.user.id));
      try {
        const { job } = await kit.importInto(as(kit.editor), { targetSpaceMode: 'existing', targetSpace: kit.team, targetPath: 'incoming' }, source);
        expect(job).toMatchObject({ status: 'error', error: 'the person who started this import may not edit the target space any more' });
      } finally {
        restore();
      }
      expect(await kit.filesOf(kit.team)).toEqual(before);
    });

    it('stops when the API token that started it is revoked', async () => {
      const token = await authStore.createApiToken(kit.editor.user.id, 'ci', ['read', 'write']);
      const bearer = { authorization: `Bearer ${token.token}` };
      const { added } = await importDuring(bearer, 'incoming', async () => {
        expect((await kit.call('DELETE', `/api/me/tokens/${token.id}`, as(kit.editor))).statusCode).toBe(200);
        expect((await kit.call('GET', '/api/spaces', bearer)).statusCode).toBe(401);
      });
      expect(added).toEqual([]);
    });
  });
});
