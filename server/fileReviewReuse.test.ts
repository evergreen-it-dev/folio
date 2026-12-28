/** Review finding 3: a new page inherits no grant and no file of an earlier page that had its id. */
import * as fs from 'node:fs/promises';
import * as path from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import * as authStore from './auth/store.js';
import { query } from './db/pool.js';
import { setUpTestSchema } from './db/testSchema.js';
import * as fileOwners from './fileOwners.js';
import { fileKit } from './fileTestKit.js';
import * as storage from './storage.js';
import * as trash from './trash/service.js';

describe('a page id taken again', { timeout: 90_000 }, () => {
  let teardown: () => Promise<void>;
  let k: Awaited<ReturnType<typeof fileKit>>;
  beforeAll(async () => {
    teardown = await setUpTestSchema();
    k = await fileKit();
  });
  afterAll(async () => {
    await k.cleanup();
    await teardown();
  });

  async function grantedPage(space: string, title: string) {
    const h = await k.page(space, `Secret ${title}`);
    await k.restrict(h);
    const file = await k.upload(k.owner, space, h.id, 'p.png', `S ${title}`);
    const q = await k.page(space, title, k.link(space, file));
    await k.restrict(q);
    await fileOwners.grant((await authStore.findUserById(k.owner.id))!, space, q.id, file, false);
    return { file, q };
  }
  const trashRow = async (pageId: string) => (await query<{ id: string }>('SELECT id FROM trash_items WHERE page_id = $1', [pageId]))[0]!.id;

  it.each(['trashed', 'purged'] as const)('of a %s grant page', async (when) => {
    const space = await k.newSpace();
    const { file, q } = await grantedPage(space, `Q ${when}`);
    await storage.deletePage(q.id, k.owner.id, async () => {});
    if (when === 'purged') await trash.purgeTrashItem((await authStore.findUserById(k.owner.id))!, await trashRow(q.id), false);
    if (when === 'purged') expect(await query('SELECT 1 FROM page_file_grants WHERE page_id = $1', [q.id])).toEqual([]);
    if (when === 'trashed') await expect(k.page(space, 'Taken', '', '', q.id)).rejects.toThrow('already exists');
    else await k.page(space, 'Taken', '', '', q.id);
    expect(await k.reads(k.mallory, space, file)).toBe(false);
  });

  it('a restored grant page shows the file again', async () => {
    const space = await k.newSpace();
    const { file, q } = await grantedPage(space, 'Restored');
    await storage.deletePage(q.id, k.owner.id, async () => {});
    await trash.restoreTrashItem((await authStore.findUserById(k.owner.id))!, await trashRow(q.id), false);
    expect((await query('SELECT 1 FROM page_file_grants WHERE page_id = $1', [q.id])).length).toBe(1);
    expect(await k.reads(k.owner, space, file)).toBe(true);
  });

  it('of an open owner that went to the trash: the newcomer is not its owner', async () => {
    const space = await k.newSpace();
    const p = await k.page(space, 'Draft');
    const file = await k.upload(k.owner, space, p.id, 'd.png', 'DRAFT');
    await storage.deletePage(p.id, k.owner.id, async () => {});
    // Not over the API, which refuses the id: in a file that arrives.
    await fs.writeFile(path.join(storage.getSpaceDir(space), 'taken.md'), `---\nid: ${p.id}\n---\n# Taken\n`);
    await storage.scanSpace(space);
    const taken = await storage.requireEntry(p.id);
    await k.restrict(taken, k.owner);
    // The file follows the trashed page's rules (none: open), not the newcomer's.
    expect(await k.reads(k.mallory, space, file)).toBe(true);
  });
});
