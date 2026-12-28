/**
 * A proposed page follows the restrictions of the place it is proposed for (proposals.test.ts). Two cases where the
 * place is not what the proposal's folder says: a day of the journal that already has a page of its own, and a folder
 * that was moved or renamed after the proposal was sent.
 */
import * as fs from 'node:fs/promises';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import type { ProposalListResponse } from '../shared/proposals.js';
import * as journal from './journal.js';
import { query } from './db/pool.js';
import { withSpaceLock } from './db/redis.js';
import { roleKit, type Person, type RoleKit } from './roleTestKit.js';
import * as storage from './storage.js';

vi.mock('./journal.js', { spy: true });

vi.setConfig({ testTimeout: 60_000, hookTimeout: 60_000 });

describe('proposals and restrictions', () => {
  let kit: RoleKit;
  let admin: Person;
  let insider: Person; // an editor the restrictions let in
  let editor: Person; // an editor they do not
  let space: string;

  const page = async (title: string, parentPath = '') => ((await kit.request(admin, 'POST', '/api/pages', { space, parentPath, title, kind: 'doc' })).json() as { id: string }).id;
  const propose = async (who: Person, parentPath: string, title: string, markdown: string) => {
    const answer = await kit.tool(who, 'create_page', { space, parentPath, title, markdown });
    expect(answer.data?.status, answer.text).toBe('proposed');
    return answer.data.proposalId as string;
  };
  const decide = (who: Person, id: string, decision: 'accept' | 'reject') => kit.request(who, 'POST', `/api/proposals/${id}/decision`, { decision });

  beforeAll(async () => {
    kit = await roleKit();
    [admin, insider, editor] = [await kit.person('Admin'), await kit.person('Insider'), await kit.person('Editor')];
    space = await kit.space('Proposed', [[admin, 'admin'], [insider, 'editor'], [editor, 'editor']]);
    expect((await kit.request(admin, 'PATCH', `/api/spaces/${space}/journal-settings`, { folder: 'journal' })).statusCode).toBe(200);
    expect((await kit.request(admin, 'PATCH', `/api/spaces/${space}/agent-settings`, { agentWriteMode: 'review' })).statusCode).toBe(200);
  });

  afterAll(() => kit?.close());

  it('accepting a proposed journal day does not write into the page of that day when it is closed to the reviewer', async () => {
    const day = ((await kit.request(admin, 'POST', `/api/spaces/${space}/journal/2026-03-02`, {})).json() as { id: string }).id;
    await kit.restrict(admin, day);
    // Control: every other way to that page is closed.
    expect((await kit.request(editor, 'PUT', `/api/pages/${day}`, { markdown: 'x' })).statusCode).toBe(404);
    expect((await kit.request(editor, 'POST', `/api/spaces/${space}/journal/2026-03-02`, {})).statusCode).toBe(404);
    const before = await storage.readFreshDocBody(day);

    const id = await propose(editor, 'journal', '2026-03-02', '---\nicon: "🔥"\n---\nPLANTED LINE');
    const decided = await decide(editor, id, 'accept');
    expect(decided.statusCode).toBe(404);
    expect.soft(await storage.readFreshDocBody(day)).toBe(before);
    expect.soft((await storage.requireEntry(day)).icon ?? null).toBeNull();
  });

  describe('a page proposed below a restricted page', () => {
    let count = 0;

    async function proposedInside(): Promise<{ parent: string; folder: string; pending: string; rejected: string }> {
      const folder = `closed-${++count}`;
      const parent = await page(folder);
      await kit.restrict(admin, parent, [[insider, 'editor']]);
      const pending = await propose(insider, folder, 'Pending', 'CLOSED-TEXT');
      const rejected = await propose(insider, folder, 'Rejected', 'CLOSED-TEXT');
      expect((await decide(insider, rejected, 'reject')).statusCode).toBe(200);
      return { parent, folder, pending, rejected };
    }
    async function expectClosed(ids: string[]): Promise<void> {
      for (const id of ids) {
        const got = await kit.request(editor, 'GET', `/api/proposals/${id}`);
        expect.soft([got.statusCode, got.body.includes('CLOSED-TEXT')]).toEqual([404, false]);
      }
      const listed = await Promise.all(['', '?status=decided'].map(async (q) => ((await kit.request(editor, 'GET', `/api/spaces/${space}/proposals${q}`)).json() as ProposalListResponse).items.map((i) => i.id)));
      for (const id of ids) expect.soft(listed.flat()).not.toContain(id);
    }

    it('control: is closed to the other editors while the page stays where it is', async () => {
      const { pending, rejected } = await proposedInside();
      await expectClosed([pending, rejected]);
    });

    it('stays closed to them after the restricted page was moved', async () => {
      const { parent, pending, rejected } = await proposedInside();
      expect((await kit.request(insider, 'POST', `/api/pages/${parent}/move`, { toParentPath: 'archive' })).statusCode).toBe(200);
      await expectClosed([pending, rejected]);
    });

    it('stays closed to them after the restricted page got another address', async () => {
      const { parent, folder, pending, rejected } = await proposedInside();
      expect((await kit.request(insider, 'POST', `/api/pages/${parent}/slug`, { slug: `renamed-${folder}` })).statusCode).toBe(200);
      await expectClosed([pending, rejected]);
    });

    it('stays closed to them after a folder above the restricted page was moved, also when the file of that page was lost', async () => {
      for (const lost of [false, true]) {
        const top = `top-${++count}`;
        const above = await page(top);
        const parent = await page('Inner', top);
        await kit.restrict(admin, parent, [[insider, 'editor']]);
        const pending = await propose(insider, `${top}/inner`, 'Pending', 'CLOSED-TEXT');
        const beside = await propose(insider, `${top}/inner-2`, 'Beside', 'open');
        if (lost) {
          await fs.rm((await storage.requireEntry(parent)).absPath);
          await storage.scanSpace(space);
          expect(await storage.getEntry(parent)).toBeUndefined();
        }
        await expectClosed([pending]);
        expect((await kit.request(admin, 'POST', `/api/pages/${above}/move`, { toParentPath: 'archive' })).statusCode).toBe(200);
        await expectClosed([pending]);
        expect((await kit.request(insider, 'GET', `/api/proposals/${pending}`)).json()).toMatchObject({ parentPath: `archive/${top}/inner` });
        expect((await kit.request(editor, 'GET', `/api/proposals/${beside}`)).statusCode).toBe(200);
      }
    });

    it('is not mixed up with a page the same agent proposes at the old address, and lands below the restricted page', async () => {
      const { parent, folder, pending } = await proposedInside();
      expect((await kit.request(insider, 'POST', `/api/pages/${parent}/move`, { toParentPath: 'archive' })).statusCode).toBe(200);
      const again = await propose(insider, folder, 'Pending', 'open');
      expect(again).not.toBe(pending);
      await expectClosed([pending]);
      expect((await decide(insider, pending, 'accept')).statusCode).toBe(200);
      expect(await kit.paths(space)).toContain(`archive/${folder}/pending.md`);
    });

    it.each(['closed-page', 'journal'])('is not written at the old address when it is accepted while the page above moves (%s)', async (kind) => {
      const inJournal = kind === 'journal';
      let folder = 'journal';
      let parent = '';
      if (inJournal) {
        // The page that closes the journal; the day is written into its folder.
        parent = await page('journal');
        await kit.restrict(admin, parent, [[insider, 'editor']]);
      } else ({ parent, folder } = await proposedInside());
      const title = inJournal ? '2026-03-09' : 'Between';
      const id = await propose(insider, folder, title, 'CLOSED-TEXT');
      const status = async () => (await query<{ status: string }>('SELECT status FROM page_proposals WHERE id = $1', [id]))[0]!.status;
      let move!: ReturnType<typeof kit.request>;
      let decided!: ReturnType<typeof kit.request>;
      // Both wait for this lock: the move first, then the page of a proposal that is claimed already.
      await withSpaceLock(space, async () => {
        move = kit.request(insider, 'POST', `/api/pages/${parent}/move`, { toParentPath: 'archive' });
        void move.then(() => undefined);
        await new Promise((resolve) => setTimeout(resolve, 300));
        decided = decide(insider, id, 'accept');
        void decided.then(() => undefined);
        await vi.waitFor(async () => expect(await status()).toBe('accepted'), 3000);
      });
      expect((await move).statusCode).toBe(200);
      expect((await decided).statusCode).toBe(409);
      expect((await kit.paths(space)).filter((p) => p.startsWith(`${folder}/`) && p.includes(title.toLowerCase()))).toEqual([]);
      expect(await status()).toBe('pending');
      await expectClosed([id]);
      expect((await decide(insider, id, 'accept')).statusCode).toBe(200);
      expect((await kit.paths(space)).filter((p) => p.includes(title.toLowerCase()))).toEqual([`archive/${folder}/${title.toLowerCase()}.md`]);
    });

    it('is not added to an open page of the same day that is at the old address by then', async () => {
      const diary = `diary-${++count}`;
      const parent = await page(diary);
      await kit.restrict(admin, parent, [[insider, 'editor']]);
      expect((await kit.request(admin, 'PATCH', `/api/spaces/${space}/journal-settings`, { folder: diary })).statusCode).toBe(200);
      const id = await propose(insider, diary, '2026-03-10', 'CLOSED-TEXT');
      let opened = '';
      vi.mocked(journal.journalDayAt).mockImplementationOnce(async (...args) => {
        // The proposal is claimed. Before its day is looked up, the restricted page leaves and somebody makes the day again.
        expect((await kit.request(insider, 'POST', `/api/pages/${parent}/move`, { toParentPath: 'archive' })).statusCode).toBe(200);
        opened = (await storage.createPage({ space, parentPath: diary, title: '2026-03-10', kind: 'doc', fileStem: '2026-03-10' })).id;
        return journal.journalDayAt(...args);
      });
      expect((await decide(insider, id, 'accept')).statusCode).toBe(409);
      expect(opened).not.toBe('');
      expect(await storage.readFreshDocBody(opened)).not.toContain('CLOSED-TEXT');
      await expectClosed([id]);
    });

    it('cannot be published by them in the open after the move', async () => {
      const { parent, folder, pending } = await proposedInside();
      expect((await kit.request(insider, 'POST', `/api/pages/${parent}/move`, { toParentPath: 'archive' })).statusCode).toBe(200);
      expect.soft((await decide(editor, pending, 'accept')).statusCode).toBe(404);
      expect((await kit.paths(space)).filter((p) => p.startsWith(`${folder}/`))).toEqual([]);
    });
  });
});
