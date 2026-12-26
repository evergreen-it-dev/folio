/**
 * A Confluence import stays inside its target space, whatever `targetPath` says: with the hooks of production through
 * POST /api/import/confluence, and once more for the job alone.
 */
import * as fs from 'node:fs/promises';
import * as path from 'node:path';
import { describe, expect, it, vi } from 'vitest';
import { buildAgentContext } from './assistant/agentContext.js';
import { getJob, startImportJob } from './confluenceImport.js';
import { as, IMPORTED, importTestKit, ORIGINAL } from './confluenceImportTestKit.js';
import { REPOS_DIR } from './reposDir.js';
import * as storage from './storage.js';
import * as userConfluenceCredentials from './userConfluenceCredentials.js';

vi.setConfig({ testTimeout: 60_000, hookTimeout: 60_000 });

describe('the destination of a Confluence import', () => {
  const kit = importTestKit();

  // Each case first shows that POST /api/pages refuses the same place. Both a refused request and an import that lands
  // somewhere harmless are correct here: these cases look only at what must not change.
  describe.each([
    ['a new space', () => ({ targetSpaceMode: 'new', targetSpace: 'Fresh' })],
    ['a new space, asked for without a mode', () => ({ targetSpace: 'Fresh' })],
    ['no target space', () => ({})],
  ])('into %s', (_name, target) => {
    it('does not add or replace pages of another space', async () => {
      const page = await kit.addPage('notes', 'Plan');
      expect((await kit.call('GET', `/api/pages/${page.id}`, as(kit.stranger))).statusCode).toBe(404);
      expect((await kit.call('POST', '/api/pages', as(kit.stranger), { space: kit.team, parentPath: 'notes', title: 'Plan' })).statusCode).toBe(404);
      const before = await kit.filesOf(kit.team);

      kit.wiki.children = ['Plan', 'Added'];
      await kit.importInto(as(kit.stranger), { ...target(), targetPath: `../${kit.team}/notes` });

      expect.soft(await kit.filesOf(kit.team)).toEqual(before);
      expect(await kit.read(page.id)).toContain(ORIGINAL);
    });

    it('does not write outside the folder of the spaces', async () => {
      await fs.writeFile(path.join(kit.outside, 'kept.md'), ORIGINAL);
      expect((await kit.call('POST', '/api/pages', as(kit.owner), { space: kit.team, parentPath: path.relative(storage.getSpaceDir(kit.team), kit.outside), title: 'Kept' })).statusCode).toBe(400);
      kit.wiki.children = ['Kept'];
      // Every space is one folder below REPOS_DIR, so the way out is the same for all of them.
      const targetPath = path.relative(path.join(REPOS_DIR, 'any'), kit.outside);
      await kit.importInto(as(kit.stranger), { ...target(), targetPath });

      expect.soft(await fs.readdir(kit.outside)).toEqual(['kept.md']);
      expect(await fs.readFile(path.join(kit.outside, 'kept.md'), 'utf8')).toBe(ORIGINAL);
    });

    it("does not replace the assistant's rules of another space", async () => {
      await kit.addPage('.agent', 'Style');
      expect((await kit.call('POST', '/api/pages', as(kit.editor), { space: kit.team, parentPath: '.agent', title: 'Style' })).statusCode).toBe(403);
      expect((await kit.call('POST', '/api/pages', as(kit.stranger), { space: kit.team, parentPath: '.agent', title: 'Style' })).statusCode).toBe(404);

      kit.wiki.children = ['Style'];
      await kit.importInto(as(kit.stranger), { ...target(), targetPath: `../${kit.team}/.agent` });

      const { blob } = await buildAgentContext(kit.owner.user, kit.team, 'https://folio.example.com');
      expect(blob).toContain(ORIGINAL);
      expect(blob).not.toContain(IMPORTED);
    });
  });

  it.each([
    ['a new space', () => ({ targetSpaceMode: 'new', targetSpace: 'Fresh' })],
    ['a new space, asked for without a mode', () => ({ targetSpace: 'Fresh' })],
    ['no target space', () => ({})],
    ['a space the importer edits', () => ({ targetSpaceMode: 'existing', targetSpace: kit.team })],
    ['a new space on a Windows host', () => ({ targetSpaceMode: 'new', targetSpace: 'Fresh', targetPath: '..\\elsewhere' })],
  ])('refuses a path that leads out of %s before a space is created or a credential saved', async (_name, target) => {
    const before = (await storage.listSpaces()).map((s) => s.slug);

    const { status } = await kit.importInto(as(kit.editor), { targetPath: 'docs/../../elsewhere', ...target(), save: true });

    expect.soft(status).toBe(400);
    expect.soft((await storage.listSpaces()).map((s) => s.slug)).toEqual(before);
    expect(await userConfluenceCredentials.listForUser(kit.editor.user.id)).toEqual([]);
  });

  // Started without the route, which refuses such a path itself.
  it.each([
    ['pages', 'pages/1/Root'],
    ['a whiteboard', 'whiteboard/9'],
  ])('the job itself refuses to write %s outside the space, and creates none', async (_name, source) => {
    const before = (await storage.listSpaces()).map((s) => s.slug);
    const { id } = startImportJob(
      {
        pageUrl: `${kit.wiki.base}/spaces/DOCS/${source}`,
        auth: { kind: 'basic', token: 'stub-token', email: 'importer@example.com' },
        targetPath: path.relative(path.join(REPOS_DIR, 'any'), kit.outside),
        includeChildren: true,
      },
      kit.stranger.user.id,
      { name: 'stranger', email: 'stranger@acme.example' },
    );
    await vi.waitFor(() => expect(['done', 'error']).toContain(getJob(id)!.status), { timeout: 30_000, interval: 25 });

    expect.soft(getJob(id)).toMatchObject({ status: 'error', error: 'invalid path' });
    expect.soft((await storage.listSpaces()).map((s) => s.slug)).toEqual(before);
    expect(await fs.readdir(kit.outside)).toEqual([]);
  });

  it('lands in the chosen folder of the new space, a page and a whiteboard alike', async () => {
    kit.wiki.children = ['Plan'];
    const pages = await kit.importInto(as(kit.stranger), { targetSpaceMode: 'new', targetSpace: 'Fresh', targetPath: 'docs' });
    expect(pages.job).toMatchObject({ status: 'done', error: null });
    expect(await kit.filesOf(pages.job!.targetSpace!)).toEqual(expect.arrayContaining(['docs/index.md', 'docs/plan.md']));

    const board = await kit.importInto(as(kit.stranger), { targetSpaceMode: 'new', targetSpace: 'Fresh', targetPath: 'docs' }, 'board');
    expect(board.job).toMatchObject({ status: 'done', error: null });
    expect(await kit.filesOf(board.job!.targetSpace!)).toContain('docs/board.excalidraw.svg');
  });

  it('ends well without a target space', async () => {
    const { job } = await kit.importInto(as(kit.stranger), {});
    expect(job).toMatchObject({ status: 'done', error: null });
    expect(await kit.filesOf(job!.targetSpace!)).toContain('index.md');
  });
});
