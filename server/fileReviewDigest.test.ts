/** Review finding 2: uploading the bytes of an existing file to a restricted page takes that file from nobody. */
import * as fs from 'node:fs/promises';
import * as path from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { setUpTestSchema } from './db/testSchema.js';
import { adoptionSettled } from './fileAdoption.js';
import { fileKit } from './fileTestKit.js';
import { restrictedPlanFor } from './gitRestricted.js';
import * as storage from './storage.js';

describe('the same bytes on an open and on a restricted page', { timeout: 90_000 }, () => {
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

  it('a legacy file shown on an open page, and one nothing shows, stay what they were', async () => {
    const space = await k.newSpace();
    await k.legacy(space, 'img/logo.png', 'LOGO-BYTES');
    await k.legacy(space, 'img/loose.png', 'LOOSE-BYTES');
    await k.page(space, 'Handbook', k.link(space, 'img/logo.png'));
    const trap = await k.page(space, 'Trap');
    await k.restrict(trap, k.mallory);
    const a = await k.upload(k.mallory, space, trap.id, 'a.png', 'LOGO-BYTES');
    await k.upload(k.mallory, space, trap.id, 'b.png', 'LOOSE-BYTES');
    for (const file of ['img/logo.png', 'img/loose.png']) expect(await k.three(space, file)).toEqual({ owner: true, friend: true, mallory: true });
    await adoptionSettled();
    const held = (await restrictedPlanFor(space)).set.files;
    expect(held.has('img/logo.png')).toBe(false);
    expect(held.has(a)).toBe(true);
    expect((await k.records(space)).map((r) => r.path)).not.toContain('img/logo.png');
    expect(await k.reads(k.friend, space, 'img/logo.png')).toBe(true);
  });

  it('a file Folio moves keeps its record, so no hash of a read is needed for it', async () => {
    const space = await k.newSpace();
    const h = await k.page(space, 'Payroll');
    const folder = h.relPath.replace(/\.md$/, '');
    await fs.mkdir(path.join(storage.getSpaceDir(space), folder), { recursive: true });
    await fs.writeFile(path.join(storage.getSpaceDir(space), folder, 's.png'), 'SECRET');
    await storage.scanSpace(space);
    await k.restrict(h);
    await storage.renamePageSlug(h.id, 'salaries');
    expect(await k.reads(k.mallory, space, 'salaries/s.png')).toBe(false);
  });
});
