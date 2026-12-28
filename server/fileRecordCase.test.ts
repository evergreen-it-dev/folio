/**
 * File records are unique by the NFC, lower-case path. On a case-sensitive volume `hr/` and `HR/` are two folders: what a
 * person does in one of them never changes who reads the files of the other. Skipped on a case-insensitive volume.
 *
 * `owner` administers the space, `mallory` edits it and is shut out of the restricted page.
 */
import * as fs from 'node:fs/promises';
import * as path from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { routeKit, type Person } from './routeTestKit.js';
import * as storage from './storage.js';

const PDF = (text: string) => `%PDF-1.4\n% ${text}\n%%EOF\n`;

describe('files under two spellings of one path', { timeout: 60_000 }, () => {
  let k: Awaited<ReturnType<typeof routeKit>>;
  let owner: Person;
  let mallory: Person;
  let sensitive: boolean;

  beforeAll(async () => {
    k = await routeKit();
    [owner, mallory] = [await k.person('owner'), await k.person('mallory')];
    const probe = path.join(path.dirname(storage.REPOS_DIR), `.case-probe-${process.pid}`);
    await fs.writeFile(probe, '');
    sensitive = !(await fs.access(probe.toUpperCase()).then(() => true, () => false)) && !(await fs.access(path.join(path.dirname(probe), path.basename(probe).toUpperCase())).then(() => true, () => false));
    await fs.rm(probe);
  }, 60_000);
  afterAll(() => k?.close(), 60_000);

  /** The restricted page hr/plan.md of the owner, with an attachment kept in its folder (a vault or git layout). */
  async function secretFile(space: string): Promise<{ id: string; file: string }> {
    const { id } = await k.page(owner, space, 'Plan', { parentPath: 'hr' });
    const file = 'hr/plan/assets/salaries.pdf';
    await k.arrive(space, file, PDF('SALARIES'));
    await k.restrict(owner, id);
    expect((await k.file(mallory, space, file)).status).toBe(404);
    expect((await k.file(owner, space, file)).text).toContain('SALARIES');
    return { id, file };
  }

  /** mallory's own restricted page `<parent>/plan.md` holding a file of the same relative name, all over HTTP. */
  async function ownPageWithFile(space: string, parentPath: string): Promise<string> {
    const { id } = await k.page(mallory, space, 'Plan', { parentPath });
    await k.upload(mallory, `/api/spaces/${space}/file`, { parentPath: `${parentPath}/plan/assets` }, 'salaries.pdf', PDF('MINE'));
    await k.restrict(mallory, id);
    expect((await k.file(mallory, space, `${parentPath}/plan/assets/salaries.pdf`)).text).toContain('MINE');
    return id;
  }

  it('moving a page to another spelling of a folder does not open the files in it', async (ctx) => {
    if (!sensitive) return ctx.skip();
    const space = await k.space(owner, [mallory]);
    const { file } = await secretFile(space);
    const mine = await ownPageWithFile(space, 'drafts');
    expect((await k.file(mallory, space, file)).status).toBe(404);

    await k.call(mallory, 'POST', `/api/pages/${mine}/move`, { toParentPath: 'HR' });
    expect.soft((await k.file(mallory, space, file)).status).toBe(404);
    expect.soft((await k.file(owner, space, file)).status).toBe(200);
  });

  it.each(['renaming', 'deleting'])('%s the page in one of them leaves the files of the other closed', async (change) => {
    if (!sensitive) return;
    const space = await k.space(owner, [mallory]);
    const { file } = await secretFile(space);
    const { id } = await k.page(mallory, space, 'Plan', { parentPath: 'HR' });
    await k.arrive(space, 'HR/plan/notes.txt', 'NOTES');
    if (change === 'renaming') await k.ok(mallory, 'POST', `/api/pages/${id}/slug`, { slug: 'plan-b' });
    else await k.ok(mallory, 'DELETE', `/api/pages/${id}`);
    expect((await k.file(mallory, space, file)).status).toBe(404);
    expect((await k.file(owner, space, file)).status).toBe(200);
  });

  it.each(['renaming', 'moving'])('%s a page whose folder is a link to the other one leaves the files there closed', async (change) => {
    if (!sensitive) return;
    const space = await k.space(owner, [mallory]);
    const { file } = await secretFile(space);
    const { id } = await k.page(mallory, space, 'Plan', { parentPath: 'HR' });
    await fs.symlink('../hr/plan', path.join(storage.getSpaceDir(space), 'HR/plan'));
    if (change === 'renaming') await k.ok(mallory, 'POST', `/api/pages/${id}/slug`, { slug: 'plan-b' });
    else await k.ok(mallory, 'POST', `/api/pages/${id}/move`, { toParentPath: 'drafts' });
    expect((await k.file(mallory, space, file)).status).toBe(404);
    expect((await k.file(owner, space, file)).status).toBe(200);
  });

  it('a record under another spelling of the same folder goes along', async () => {
    const space = await k.space(owner, [mallory]);
    const { id, file } = await secretFile(space);
    // As on a volume that ignores letter case: both spellings lead to one folder.
    if (sensitive) await fs.symlink('hr', path.join(storage.getSpaceDir(space), 'HR'));
    const [{ id: record }] = await k.query<{ id: string }>("UPDATE page_files SET path = 'HR' || substr(path, 3) WHERE space_slug = $1 AND path = $2 RETURNING id", [space, file]);
    await k.ok(owner, 'POST', `/api/pages/${id}/move`, { toParentPath: 'archive' });
    expect(await k.query('SELECT path FROM page_files WHERE id = $1', [record])).toEqual([{ path: 'archive/plan/assets/salaries.pdf' }]);
    expect((await k.file(mallory, space, 'archive/plan/assets/salaries.pdf')).status).toBe(404);
    expect((await k.file(owner, space, 'archive/plan/assets/salaries.pdf')).status).toBe(200);
  });

  it('a restore next to another spelling is refused, and works once that one is renamed', async () => {
    if (!sensitive) return;
    const space = await k.space(owner, [mallory]);
    const { id, file } = await secretFile(space);
    await k.ok(owner, 'DELETE', `/api/pages/${id}`);
    const mine = await ownPageWithFile(space, 'HR');
    const item = await k.trashItemOf(owner, space, id);
    expect((await k.call(owner, 'POST', `/api/trash/${item}/restore`)).status).toBe(409);
    expect((await k.file(mallory, space, 'HR/plan/assets/salaries.pdf')).text).toContain('MINE');
    expect(await k.trashItemOf(owner, space, id)).toBe(item);

    await k.ok(mallory, 'POST', `/api/pages/${mine}/slug`, { slug: 'plan-b' });
    await k.ok(owner, 'POST', `/api/trash/${item}/restore`);
    expect((await k.file(owner, space, file)).text).toContain('SALARIES');
    expect((await k.file(mallory, space, file)).status).toBe(404);
  });

  it('a record whose file is gone does not stop a move', async () => {
    if (!sensitive) return;
    const space = await k.space(owner, [mallory]);
    const { file } = await secretFile(space);
    const mine = await ownPageWithFile(space, 'drafts');
    await fs.rm(path.join(storage.getSpaceDir(space), file));
    await k.ok(mallory, 'POST', `/api/pages/${mine}/move`, { toParentPath: 'HR' });
    expect((await k.file(mallory, space, 'HR/plan/assets/salaries.pdf')).text).toContain('MINE');
  });

  it.each([false, true])('a copy of a restricted page keeps its files closed (another spelling of the destination in use: %s)', async (used) => {
    if (!sensitive) return;
    const space = await k.space(owner, [mallory]);
    const { id } = await secretFile(space);
    if (used) await ownPageWithFile(space, 'Archive');
    const copy = await k.ok(owner, 'POST', `/api/pages/${id}/copy`, { toSpace: space, toParentPath: 'archive' });
    expect((await k.call(mallory, 'GET', `/api/pages/${copy.id}`)).status).toBe(404);
    // The copy may get another name: the folder it lands in is the one of its page.
    const file = (await storage.requireEntry(copy.id)).relPath.replace(/\.md$/, '/assets/salaries.pdf');
    expect(await fs.readFile(path.join(storage.getSpaceDir(space), file), 'utf8')).toContain('SALARIES');
    expect.soft((await k.file(mallory, space, file)).status).toBe(404);
    expect.soft((await k.file(owner, space, file)).status).toBe(200);
  });
});
