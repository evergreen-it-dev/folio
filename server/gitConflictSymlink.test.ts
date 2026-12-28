/**
 * A sync can leave a symbolic link of the remote at a page's path. Recording a conflict, reading the page's history and
 * the scan of a restricted page that is gone do not open what the link points to: a target that never ends or never
 * answers would hold the space, or the server.
 */
import { execFileSync } from 'node:child_process';
import { closeSync, constants, openSync } from 'node:fs';
import * as fs from 'node:fs/promises';
import * as path from 'node:path';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import type { User } from '../shared/contracts.js';
import * as storage from './storage.js';
import { startGitSpaceApp, type GitSpaceApp } from './testGitSpace.js';

vi.setConfig({ testTimeout: 60_000, hookTimeout: 60_000 });

describe('a symbolic link pushed over a page', () => {
  let t: GitSpaceApp;
  let editor: User;

  beforeAll(async () => {
    t = await startGitSpaceApp();
    editor = await t.user('Editor');
  });
  afterAll(() => t?.close());

  async function syncWithLinkTo(target: string) {
    const s = await t.clonedSpace({ 'index.md': '# Home\n', 'notes.md': '# Notes\n' }, [[editor, 'editor']]);
    const [home, notes] = [await t.pageAt(s.slug, 'index.md'), await t.pageAt(s.slug, 'notes.md')];
    await t.ok(editor, 'PUT', `/api/pages/${notes}`, { markdown: '# Notes\n\nedited in Folio\n' });
    await s.push(async () => {
      await fs.rm(path.join(s.clone, 'notes.md'));
      await fs.symlink(target, path.join(s.clone, 'notes.md'));
    });
    return { home, done: t.sync(editor, s.slug).then((git) => git.status) };
  }
  const within = <T>(ms: number, work: Promise<T>) => Promise.race([work, new Promise<string>((resolve) => setTimeout(resolve, ms, 'no answer'))]);

  /** Lets a sync that did open the pipe read its end, so that nothing outlives the test. Not through the thread pool, which may be stuck. */
  const release = (pipe: string) => {
    try {
      closeSync(openSync(pipe, constants.O_WRONLY | constants.O_NONBLOCK));
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code !== 'ENXIO') throw err; // ENXIO: nobody has it open
    }
  };

  it('records the conflict when the link leads nowhere', async () => {
    expect(await (await syncWithLinkTo('not-there')).done).toBe('conflict');
  });

  it('records the conflict without waiting for what the link points to', async () => {
    const pipe = path.join(t.tmp, 'pipe');
    execFileSync('mkfifo', [pipe]);
    const { home, done } = await syncWithLinkTo(pipe);
    const sync = await within(10_000, done);
    const save = (await t.call(editor, 'PUT', `/api/pages/${home}`, { markdown: '# Home\n\nsaved meanwhile\n' })).statusCode;
    release(pipe);
    await done;
    expect({ sync, save }).toEqual({ sync: 'conflict', save: 200 });
  });

  it('answers the history of a page whose file became a link, before the sync has indexed it', async () => {
    const pipe = path.join(t.tmp, 'pipe-history');
    execFileSync('mkfifo', [pipe]);
    const s = await t.clonedSpace({ 'index.md': '# Home\n', 'notes.md': '# Notes\n' }, [[editor, 'editor']]);
    const notes = await t.pageAt(s.slug, 'notes.md');
    await s.push(async () => {
      await fs.rm(path.join(s.clone, 'notes.md'));
      await fs.symlink(pipe, path.join(s.clone, 'notes.md'));
    });
    let status: number | string = '';
    const scan = storage.scanMergedSpace;
    const spy = vi.spyOn(storage, 'scanMergedSpace').mockImplementationOnce(async (...args) => {
      const history = t.call(editor, 'GET', `/api/pages/${notes}/history`).then((res) => res.statusCode);
      status = await within(5_000, history);
      release(pipe);
      await history;
      return scan(...args);
    });
    await t.sync(editor, s.slug);
    spy.mockRestore();
    expect(status).toBe(200);
  });

  it.each(['an ordinary file', 'a pipe'])('scans a restricted page whose folder became a link, with %s in its place', async (what) => {
    const owner = await t.user('Owner');
    const own = await t.ownRepositorySpace(owner, { 'index.md': '# Home\n' });
    const hr = await t.newDoc(owner, own.slug, 'hr', '# hr\n');
    const plan = await t.newDoc(owner, own.slug, 'plan', '# plan\n', { parentPath: 'hr' });
    expect(plan.path).toBe('hr/plan.md');
    await t.ok(owner, 'PUT', `/api/pages/${plan.id}/access`, { visibility: 'restricted', grants: [] });
    await t.sync(owner, own.slug);
    await t.sh(own.clone, ['pull', '-q', 'origin', 'main']);
    const pipe = path.join(t.tmp, `pipe-${t.tag()}`);
    execFileSync('mkfifo', [pipe]);
    await fs.mkdir(path.join(own.clone, 'real'));
    if (what === 'a pipe') await fs.symlink(pipe, path.join(own.clone, 'real/plan.md'));
    else await fs.writeFile(path.join(own.clone, 'real/plan.md'), '# Other\n');
    await fs.symlink('real', path.join(own.clone, 'hr'));
    await own.push();
    const done = t.sync(owner, own.slug).then((git) => git.status);
    const sync = await within(10_000, done);
    const save = (await t.call(owner, 'PUT', `/api/pages/${hr.id}`, { markdown: '# hr\n\nsaved meanwhile\n' })).statusCode;
    release(pipe);
    await done;
    expect((await fs.lstat(path.join(own.dir, 'hr'))).isSymbolicLink()).toBe(true);
    expect({ sync, save }).toEqual({ sync: 'clean', save: 200 });
  });

  it('leaves the server answering others when a person does it in four spaces of their own', async () => {
    const stranger = await t.user('Stranger');
    const elsewhere = await t.localSpace(editor);
    const page = await t.pageAt(elsewhere.slug, 'index.md');
    const pipes: string[] = [];
    const syncs: Array<Promise<unknown>> = [];
    for (let n = 0; n < 4; n += 1) {
      const pipe = path.join(t.tmp, `pipe-${n}`);
      execFileSync('mkfifo', [pipe]);
      const own = await t.ownRepositorySpace(stranger, { 'index.md': '# Home\n', 'notes.md': '# Notes\n' });
      await t.ok(stranger, 'PUT', `/api/pages/${await t.pageAt(own.slug, 'notes.md')}`, { markdown: '# Notes\n\nedited in Folio\n' });
      await fs.rm(path.join(own.clone, 'notes.md'));
      await fs.symlink(pipe, path.join(own.clone, 'notes.md'));
      await own.push();
      pipes.push(pipe);
      syncs.push(t.sync(stranger, own.slug));
    }
    await within(8_000, Promise.all(syncs));
    const read = await within(5_000, t.call(editor, 'GET', `/api/pages/${page}`).then((res) => res.statusCode));
    // One released sync frees a thread for the others, so a few rounds let them all end.
    const all = Promise.all(syncs).then(() => 'ended');
    for (let round = 0; round < 20 && (await within(500, all)) !== 'ended'; round += 1) pipes.forEach(release);
    expect(read).toBe(200);
  });
});
