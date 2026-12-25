/** Review finding 4: an open page dropping a link takes nothing for good, and administrators can release what was adopted. */
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import * as authStore from './auth/store.js';
import { query } from './db/pool.js';
import { setUpTestSchema } from './db/testSchema.js';
import { adoptionSettled, releaseAdopted } from './fileAdoption.js';
import { fileKit } from './fileTestKit.js';
import { restrictedPlanFor } from './gitRestricted.js';
import * as storage from './storage.js';
import * as trash from './trash/service.js';

describe('adoption that can be taken back', { timeout: 90_000 }, () => {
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

  it('an open page dropping its link does not give the file away: putting the link back opens it again', async () => {
    const space = await k.newSpace();
    await k.legacy(space, 'img/chart.png', 'CHART');
    const handbook = await k.page(space, 'Handbook', k.link(space, 'img/chart.png'));
    const trap = await k.page(space, 'Trap', k.link(space, 'img/chart.png'));
    await k.restrict(trap);
    await k.write(handbook, 'removed');
    await restrictedPlanFor(space);
    // While only the restricted page names it, it is closed and held, as before the upgrade.
    expect(await k.reads(k.friend, space, 'img/chart.png')).toBe(false);
    expect((await restrictedPlanFor(space)).set.files.has('img/chart.png')).toBe(true);
    await adoptionSettled();
    await k.write(handbook, k.link(space, 'img/chart.png'));
    expect(await k.three(space, 'img/chart.png')).toEqual({ owner: true, friend: true, mallory: true });
    expect(await k.records(space)).toEqual([]);
  });

  it('a picture moved from an open to a restricted page is closed', async () => {
    const space = await k.newSpace();
    await k.legacy(space, 'img/plan.png', 'PLAN');
    const open = await k.page(space, 'Open', k.link(space, 'img/plan.png'));
    const h = await k.page(space, 'Payroll');
    await k.restrict(h);
    // Added there first, removed here after: the other order.
    await k.write(h, k.link(space, 'img/plan.png'));
    await k.write(open, 'moved');
    expect(await k.reads(k.mallory, space, 'img/plan.png')).toBe(false);
    expect((await restrictedPlanFor(space)).set.files.has('img/plan.png')).toBe(true);

    const second = await k.newSpace();
    await k.legacy(second, 'img/plan.png', 'PLAN2');
    const open2 = await k.page(second, 'Open', k.link(second, 'img/plan.png'));
    const h2 = await k.page(second, 'Payroll');
    await k.restrict(h2);
    await k.write(open2, 'moved');
    await k.write(h2, k.link(second, 'img/plan.png'));
    expect(await k.reads(k.mallory, second, 'img/plan.png')).toBe(false);
  });

  it('a space administrator releases an adopted file, never an uploaded one', async () => {
    const space = await k.newSpace();
    await k.legacy(space, 'img/a.png', 'ADOPTED');
    const h = await k.page(space, 'Payroll', k.link(space, 'img/a.png'));
    await k.restrict(h);
    const uploaded = await k.upload(k.owner, space, h.id, 'u.png', 'UPLOADED');
    expect((await k.records(space)).map((r) => r.origin).sort()).toEqual(['adopted', 'upload']);
    expect(await releaseAdopted(space, uploaded)).toBe(false);
    expect(await releaseAdopted(space, 'img/a.png')).toBe(true);
    // Back under the older rule: an open page showing it opens it, and nothing takes it again by itself.
    const front = await k.page(space, 'Front', k.link(space, 'img/a.png'));
    await adoptionSettled();
    expect(await k.reads(k.mallory, space, 'img/a.png')).toBe(true);
    await k.write(front, 'gone');
    await restrictedPlanFor(space);
    await k.restrict(h);
    expect((await k.records(space)).map((r) => r.path)).not.toContain('img/a.png');
  });

  it('after an open page let go, neither a deletion, a move nor a rule about another page adopts the file', async () => {
    const space = await k.newSpace();
    await k.legacy(space, 'img/chart.png', 'CHART');
    const handbook = await k.page(space, 'Handbook', k.link(space, 'img/chart.png'));
    const trap = await k.page(space, 'Trap', k.link(space, 'img/chart.png'));
    await k.restrict(trap);
    await k.write(handbook, 'removed');
    const scratch = await k.page(space, 'Scratch');
    await storage.deletePage(scratch.id, k.mallory.id, async () => {});
    expect(await k.records(space)).toEqual([]);
    await k.page(space, 'Box');
    await storage.movePage((await k.page(space, 'Loose')).id, 'box');
    expect(await k.records(space)).toEqual([]);
    await k.restrict(await k.page(space, 'Unrelated'));
    expect(await k.records(space)).toEqual([]);
    await k.write(handbook, k.link(space, 'img/chart.png'));
    expect(await k.three(space, 'img/chart.png')).toEqual({ owner: true, friend: true, mallory: true });
  });

  it('an adopted file sealed by a purge is reached by the release', async () => {
    const space = await k.newSpace();
    await k.legacy(space, 'img/old.png', 'OLD');
    const h = await k.page(space, 'Payroll', k.link(space, 'img/old.png'));
    await k.restrict(h);
    await storage.deletePage(h.id, k.owner.id, async () => {});
    const [item] = await query<{ id: string }>('SELECT id FROM trash_items WHERE space_slug = $1', [space]);
    await trash.purgeTrashItem((await authStore.findUserById(k.owner.id))!, item!.id, false);
    expect(await k.three(space, 'img/old.png')).toEqual({ owner: false, friend: false, mallory: false });
    expect(await releaseAdopted(space, 'img/old.png')).toBe(true);
    expect(await k.three(space, 'img/old.png')).toEqual({ owner: true, friend: true, mallory: true });
  });
});
