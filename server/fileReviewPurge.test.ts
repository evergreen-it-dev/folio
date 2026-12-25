/** Review finding 1: a file a page only adopted is never deleted — not by a purge, emptying the trash, retention or the commit after. */
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import * as authStore from './auth/store.js';
import { query } from './db/pool.js';
import { setUpTestSchema } from './db/testSchema.js';
import { fileKit } from './fileTestKit.js';
import * as git from './git.js';
import * as storage from './storage.js';
import * as trash from './trash/service.js';

describe('purging the trash and adopted files', { timeout: 90_000 }, () => {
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

  it.each(['purge', 'empty', 'retention'] as const)('%s keeps an adopted file, on disk and at the remote', async (how) => {
    const space = await k.newSpace();
    await k.legacy(space, 'docs/contract.bin', 'CONTRACT');
    const tree = await k.publish(space);
    const trap = await k.page(space, 'Trap', k.link(space, 'docs/contract.bin'));
    await k.restrict(trap);
    await storage.deletePage(trap.id, k.owner.id, async () => {});
    const [item] = await query<{ id: string }>('SELECT id FROM trash_items WHERE space_slug = $1', [space]);
    const owner = { ...(await authStore.findUserById(k.owner.id))!, isAdmin: how === 'retention' };
    if (how === 'purge') await trash.purgeTrashItem(owner, item!.id, false);
    if (how === 'empty') await trash.emptyTrash(owner, false, space);
    if (how === 'retention') {
      await trash.setTrashRetention(owner, 1);
      await query("UPDATE trash_items SET deleted_at = now() - interval '3 days' WHERE id = $1", [item!.id]);
      await trash.listTrash(owner, false);
      await trash.setTrashRetention(owner, null);
    }
    expect(await query('SELECT 1 FROM trash_items WHERE id = $1', [item!.id])).toEqual([]);
    expect(await k.exists(space, 'docs/contract.bin')).toBe(true);
    await git.commitAll(storage.getRepoDir(space), 'folio:update', { name: 't', email: 't@t' });
    await git.push(storage.getRepoDir(space), 'main');
    expect(await tree()).toContain('docs/contract.bin');
  });
});
