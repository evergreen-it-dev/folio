/**
 * A file of another page shows on a share link only if a signed-in person put it there or allowed it. A reference the
 * guest of an edit link typed must not become a grant because an editor cuts, pastes or drags that passage.
 */
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { readerKit, type Person } from './readerTestKit.js';
import * as storage from './storage.js';

vi.setConfig({ testTimeout: 60_000, hookTimeout: 60_000 });

const FILE = 'merger-2027/plan.png';

describe('a passage a share guest typed, moved by an editor', () => {
  let kit: Awaited<ReturnType<typeof readerKit>>;
  let owner: Person;

  beforeAll(async () => {
    kit = await readerKit();
    owner = await kit.person('owner');
  });
  afterAll(async () => kit?.close());

  it.each([
    ['a restricted page, on a page with the same readers', true],
    ['an open page of the space, on another open page', false],
  ])('does not open the file of %s to the guest without a question', async (_what, restricted) => {
    const space = await kit.space(owner);
    await kit.arrive(space, FILE, 'SECRET-PLAN');
    const source = await kit.page(owner, space, 'Payroll', `![plan](${FILE})`);
    await kit.restrict(owner, source.id); // the file becomes this page's
    if (!restricted) await kit.ok(owner, 'PUT', `/api/pages/${source.id}/access`, { visibility: 'space', grants: [] });
    const shared = await kit.page(owner, space, 'Shared draft', 'Text.');
    if (restricted) await kit.restrict(owner, shared.id);
    const { url } = await kit.ok(owner, 'POST', `/api/pages/${shared.id}/shares`, { mode: 'edit' });
    const token = url.split('/').pop()!;

    await kit.typeAsGuest(shared.id, token, '\n![[plan.png]]\n');
    const before = await kit.file(undefined, space, FILE, token);
    expect(before.status).toBe(403);

    // What web/src/editor/file-grants.ts sends for every reference of a paste or drop, a move inside the page included.
    const moved = await kit.call(owner, 'POST', `/api/pages/${shared.id}/files`, { href: '![[plan.png]]', confirmWiden: false });
    expect.soft(moved.status).toBe(409);
    const read = await kit.file(undefined, space, FILE, token);
    expect(read.text).not.toContain('SECRET-PLAN');
    expect(read).toEqual(before);
  });

  describe('the question', () => {
    /** A page with a file that came with the repository, and another page; both open to the space. */
    async function twoPages() {
      const space = await kit.space(owner);
      await kit.arrive(space, FILE, 'SECRET-PLAN');
      const source = await kit.page(owner, space, 'Payroll', `![plan](${FILE})`);
      await kit.restrict(owner, source.id);
      await kit.ok(owner, 'PUT', `/api/pages/${source.id}/access`, { visibility: 'space', grants: [] });
      return { space, source };
    }
    const share = (pageId: string, includeChildren = false) => kit.ok(owner, 'POST', `/api/pages/${pageId}/shares`, { mode: 'edit', includeChildren });
    const paste = async (pageId: string, confirmWiden = false) => {
      const { status, body } = await kit.call(owner, 'POST', `/api/pages/${pageId}/files`, { href: '![[plan.png]]', confirmWiden });
      return status === 409 ? body.audience : body;
    };

    it('comes for a live link of the page only, is offered in the editor, and its answer opens the file', async () => {
      const { space } = await twoPages();
      const draft = await kit.page(owner, space, 'Draft', '![[plan.png]]');
      const { url } = await share(draft.id);
      const token = url.split('/').pop()!;
      expect(await paste(draft.id)).toBe('page');
      expect((await kit.ok(owner, 'GET', `/api/pages/${draft.id}/files`)).files).toEqual([{ path: FILE, audience: 'page' }]);
      expect((await kit.file(undefined, space, FILE, token)).status).toBe(403);
      expect(await paste(draft.id, true)).toEqual({ granted: true });
      expect((await kit.file(undefined, space, FILE, token)).text).toBe('SECRET-PLAN');

      const other = await kit.page(owner, space, 'Other');
      const link = await share(other.id);
      await kit.ok(owner, 'DELETE', `/api/shares/${link.id}`);
      expect(await paste(other.id)).toEqual({ granted: true });
    });

    it('comes for a link of a page above that includes its subpages, and not when its guests read the page of the file', async () => {
      const { space, source } = await twoPages();
      const top = await kit.page(owner, space, 'Top');
      const below = await kit.page(owner, space, 'Below', 'Text.', 'top');
      const alone = await share(top.id);
      expect(await paste(below.id)).toEqual({ granted: true });
      await kit.ok(owner, 'DELETE', `/api/pages/${below.id}/files`, { href: '![[plan.png]]' });
      await kit.ok(owner, 'DELETE', `/api/shares/${alone.id}`);
      await share(top.id, true);
      expect(await paste(below.id)).toBe('page');

      // A link of the root page shows the space, but no template: a file of one is still asked about.
      const root = (await storage.getEntryIdByExactPath(space, 'index.md'))!;
      await kit.arrive(space, 'forms/seal.png', 'SEAL');
      const template = await kit.page(owner, space, 'Contract', '![seal](../forms/seal.png)', '_templates');
      await kit.restrict(owner, template.id);
      await kit.ok(owner, 'PUT', `/api/pages/${template.id}/access`, { visibility: 'space', grants: [] });
      const leaf = await kit.page(owner, space, 'Leaf');
      const seal = async () => (await kit.call(owner, 'POST', `/api/pages/${leaf.id}/files`, { href: '![[seal.png]]' })).status;
      const { url } = await share(root, true);
      expect(await seal()).toBe(409);
      expect((await kit.file(undefined, space, 'forms/seal.png', url.split('/').pop()!)).status).toBe(403);
      await kit.ok(owner, 'DELETE', `/api/shares/${(await kit.ok(owner, 'GET', `/api/pages/${root}/shares`)).shares[0].id}`);
      expect(await seal()).toBe(200);

      const inside = await kit.page(owner, space, 'Inside', 'Text.', 'payroll');
      await share(source.id, true);
      expect(await paste(inside.id)).toEqual({ granted: true });
    });
  });
});
