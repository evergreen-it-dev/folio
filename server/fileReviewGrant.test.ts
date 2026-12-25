/** A grant is made by somebody who reads the OWNER page; a reader through a grant cannot make one that outlives it. */
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import * as authStore from './auth/store.js';
import { resolveCopyScope } from './copyScope.js';
import { query } from './db/pool.js';
import { setUpTestSchema } from './db/testSchema.js';
import * as fileOwners from './fileOwners.js';
import { fileKit } from './fileTestKit.js';
import * as storage from './storage.js';

describe('who may grant', { timeout: 90_000 }, () => {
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

  const user = async (id: string) => (await authStore.findUserById(id))!;
  const grantsOf = async (space: string) =>
    (await query<{ page_id: string }>('SELECT g.page_id FROM page_file_grants g JOIN page_files f ON f.id = g.file_id WHERE f.space_slug = $1', [space])).map((g) => g.page_id);

  async function shown(space: string) {
    const h = await k.page(space, 'Payroll');
    await k.restrict(h);
    const file = await k.upload(k.owner, space, h.id, 'plan.png', 'SECRET');
    const q = await k.page(space, 'Handbook', k.link(space, file));
    await fileOwners.grant(await user(k.owner.id), space, q.id, file, true);
    return { h, file, q };
  }

  it('a reader through a grant makes none, so revoking the first closes the file', async () => {
    const space = await k.newSpace();
    const { file, q } = await shown(space);
    const mine = await k.page(space, 'Mine');
    await k.restrict(mine, k.mallory);
    expect(await k.reads(k.mallory, space, file)).toBe(true);
    expect(await fileOwners.grant(await user(k.mallory.id), space, mine.id, file, true)).toEqual({ granted: false });
    expect(await fileOwners.offers(await user(k.mallory.id), space, mine.id, [file])).toEqual([]);
    const record = (await fileOwners.recordAt(space, file))!;
    await fileOwners.revoke(record, q.id);
    expect(await k.reads(k.friend, space, file)).toBe(false);
    expect(await k.reads(k.mallory, space, file)).toBe(false);
  });

  it('nor do their duplicate, copy or template of a page that shows it', async () => {
    const space = await k.newSpace();
    const { file, q } = await shown(space);
    const mallory = await user(k.mallory.id);
    const scope = async (id: string) => resolveCopyScope(mallory, await storage.requireEntry(id), true, true);
    await storage.duplicatePage(q.id, undefined, 'Copy', await scope(q.id));
    await storage.copyPage(q.id, space, '', undefined, true, await scope(q.id));
    const template = await storage.createPage({ space, parentPath: '_templates', title: 'Tpl', kind: 'doc' });
    await storage.writeDocBody(template.id, `# Tpl\n\n${k.link(space, file)}\n`);
    await storage.createFromTemplate(template.id, space, '', { author: 'm', title: 'From', scope: await scope(template.id) });
    expect(await grantsOf(space)).toEqual([q.id]);
  });

  it('the owner page’s editor is told where its files are shown; a page they cannot open is only counted', async () => {
    const space = await k.newSpace();
    const { h, file, q } = await shown(space);
    const secretPlace = await k.page(space, 'Elsewhere', k.link(space, file));
    await fileOwners.grant(await user(k.owner.id), space, secretPlace.id, file, true);
    await k.restrict(secretPlace, k.mallory);
    expect(await fileOwners.shownElsewhere(await user(k.owner.id), space, h.id)).toEqual({ files: 1, items: [{ path: file, pageId: q.id, title: 'Handbook' }], hiddenPages: 1 });
  });

  it('a reader of the owner page grants; a space administrator who is not let into it does not, whatever the file is', async () => {
    const space = await k.newSpace();
    await k.legacy(space, 'img/old.png', 'OLD');
    const h = await k.page(space, 'Payroll', k.link(space, 'img/old.png'));
    await k.restrict(h, k.mallory);
    const q = await k.page(space, 'Handbook');
    // The space's administrator is not let into the page; for an adopted file they have the audited release instead.
    const uploaded = await k.upload(k.mallory, space, h.id, 'u.png', 'UP');
    expect(await fileOwners.grant(await user(k.friend.id), space, q.id, 'img/old.png', true)).toEqual({ granted: false });
    expect(await fileOwners.grant(await user(k.owner.id), space, q.id, uploaded, true)).toEqual({ granted: false });
    expect(await fileOwners.grant(await user(k.owner.id), space, q.id, 'img/old.png', true)).toEqual({ granted: false });
    expect(await fileOwners.grant(await user(k.mallory.id), space, q.id, 'img/old.png', true)).toEqual({ granted: true });
    await query('UPDATE page_files SET owner_page_id = NULL WHERE space_slug = $1 AND path = $2', [space, uploaded]);
    expect(await fileOwners.grant(await user(k.owner.id), space, q.id, uploaded, true)).toEqual({ granted: false });
  });
});
