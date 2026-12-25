/** Review finding 6: a file that arrives in the folder of a restricted page is that page's once scanned. */
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { query } from './db/pool.js';
import { setUpTestSchema } from './db/testSchema.js';
import { fileKit } from './fileTestKit.js';
import * as storage from './storage.js';

describe('a file arriving in a restricted folder', { timeout: 90_000 }, () => {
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

  it('a file that arrives in the folder of a restricted page is closed once scanned', async () => {
    const space = await k.newSpace();
    const h = await k.page(space, 'Pay');
    await storage.createPage({ space, parentPath: 'pay', title: 'Kid', kind: 'doc' });
    await k.restrict(h);
    await k.legacy(space, 'pay/sheet.bin', 'FOLDER-SECRET');
    expect(await k.reads(k.mallory, space, 'pay/sheet.bin')).toBe(false);
    expect(await query('SELECT 1 FROM page_files WHERE space_slug = $1', [space])).toHaveLength(1);
  });
});
