/**
 * What an answer about something else says of a page or file closed to the caller: the page count of a space, the
 * notification about an access request, the audit log, the file grants of a page, the file list. Real PG, real git, the
 * protected routes and MCP.
 */
import * as fs from 'node:fs/promises';
import * as path from 'node:path';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import * as authStore from './auth/store.js';
import { getPool, query } from './db/pool.js';
import * as notifications from './notifications/store.js';
import { readerKit, type Person } from './readerTestKit.js';
import { __resetRateLimitsForTests } from './rateLimit.js';
import * as storage from './storage.js';

vi.setConfig({ testTimeout: 60_000, hookTimeout: 60_000 });

const FOLDER = 'merger-2027';
const FILE = `${FOLDER}/plan.png`;

describe('answers about a closed page', () => {
  let kit: Awaited<ReturnType<typeof readerKit>>;
  let owner: Person;
  let editor: Person;
  let viewer: Person;
  let instanceAdmin: Person;

  beforeAll(async () => {
    kit = await readerKit();
    [owner, editor, viewer, instanceAdmin] = [await kit.person('owner'), await kit.person('editor'), await kit.person('viewer'), await kit.person('root', true)];
  });
  afterAll(async () => kit?.close());
  beforeEach(() => __resetRateLimitsForTests());

  const newSpace = () => kit.space(owner, [[editor, 'editor'], [viewer, 'viewer']]);

  /** `payroll.md`, restricted to the owner, with a file that came with the repository. */
  async function closedPage(space: string) {
    await kit.arrive(space, FILE, 'SECRET-PLAN');
    const page = await kit.page(owner, space, 'Payroll', `![plan](${FILE})`);
    await kit.restrict(owner, page.id);
    // The ordinary paths keep both from the editor.
    expect((await kit.call(editor, 'GET', `/api/pages/${page.id}`)).status).toBe(404);
    expect((await kit.file(editor, space, FILE)).status).toBe(404);
    expect(await kit.listed(editor, space)).not.toContain(FILE);
    return page;
  }

  it('the page count of a space says nothing about pages the caller cannot open, over REST and MCP', async () => {
    const space = await newSpace();
    const closed = await kit.page(owner, space, 'Payroll');
    await kit.restrict(owner, closed.id);
    const counts = async (who = viewer) => [
      (await kit.ok(who, 'GET', '/api/spaces')).spaces.find((s: any) => s.slug === space).pageCount,
      (await kit.mcp(who, 'list_spaces')).find((s: any) => s.slug === space).pageCount,
    ];
    const before = await counts();
    const [all] = await counts(owner);
    const tree = JSON.stringify((await kit.ok(viewer, 'GET', `/api/spaces/${space}/tree`)));
    const hidden = await kit.page(owner, space, 'Dismissals', '', 'payroll');
    expect((await kit.call(viewer, 'GET', `/api/pages/${hidden.id}`)).status).toBe(404);
    expect(JSON.stringify(await kit.ok(viewer, 'GET', `/api/spaces/${space}/tree`))).toBe(tree);
    expect(await counts()).toEqual(before);
    expect(await counts(owner)).toEqual([all + 1, all + 1]);
  });

  it('a refused access request does not tell the requester the title of the page', async () => {
    const space = await newSpace();
    const closed = await closedPage(space);
    await kit.ok(viewer, 'POST', '/api/access-requests', { space, pageId: closed.id });
    const asked = await vi.waitFor(async () => {
      const item = (await kit.ok(owner, 'GET', '/api/notifications')).items.find((i: any) => i.accessRequest?.pageId === closed.id);
      expect(item.accessRequest.pageTitle).toBe('Payroll'); // the owner decides, and reads the page
      return item;
    });
    await kit.ok(owner, 'POST', `/api/access-requests/${asked.accessRequest.id}/decision`, { decision: 'deny' });
    const answer = async () => (await kit.ok(viewer, 'GET', '/api/notifications')).items.find((i: any) => i.accessRequest?.id === asked.accessRequest.id);
    expect((await answer()).accessRequest.status).toBe('denied');
    expect((await kit.call(viewer, 'GET', `/api/pages/${closed.id}`)).status).toBe(404);
    expect.soft(JSON.stringify(await answer())).not.toContain('Payroll');
    // The title it has later is not theirs either.
    await kit.ok(owner, 'PUT', `/api/pages/${closed.id}`, { markdown: '# Dismissals in May\n' });
    expect(JSON.stringify(await answer())).not.toContain('Dismissals');
    // The row as it is pushed into the socket.
    const [row] = await query<{ id: string }>("SELECT id FROM notifications WHERE kind = 'access_decision' AND access_request_id = $1", [asked.accessRequest.id]);
    expect((await notifications.listNotificationsByIds([row.id]))[0].accessRequest).toMatchObject({ pageId: closed.id, pageTitle: null });
  });

  it('an approval that opens the page names it; one that another restriction still blocks does not, to neither side', async () => {
    const space = await newSpace();
    const top = await kit.page(editor, space, 'Board');
    await kit.restrict(editor, top.id);
    const deep = await kit.page(editor, space, 'Dismissals', '', 'board');
    await kit.ok(editor, 'PUT', `/api/pages/${top.id}/access`, { visibility: 'restricted', grants: [{ userId: owner.user.id, role: 'editor' }] });
    await kit.restrict(owner, deep.id);
    expect((await kit.call(editor, 'GET', `/api/pages/${deep.id}`)).status).toBe(404);
    const decide = async (pageId: string) => {
      await kit.ok(viewer, 'POST', '/api/access-requests', { space, pageId });
      const [{ id }] = await query<{ id: string }>('SELECT id FROM access_requests WHERE page_id = $1', [pageId]);
      const { request } = await kit.ok(editor, 'POST', `/api/access-requests/${id}/decision`, { decision: 'approve', role: 'viewer' });
      const row = (await kit.ok(viewer, 'GET', '/api/notifications')).items.find((i: any) => i.accessRequest?.id === id);
      return [request.stillRestricted, request.pageTitle, row.accessRequest.pageTitle];
    };
    expect(await decide(deep.id)).toEqual([true, null, null]);
    const other = await kit.page(editor, space, 'Budget');
    await kit.restrict(editor, other.id);
    expect(await decide(other.id)).toEqual([undefined, 'Budget', 'Budget']);
  });

  it('the audit log names no page the instance administrator may not open', async () => {
    const space = await newSpace();
    const closed = await closedPage(space);
    expect((await kit.call(instanceAdmin, 'GET', `/api/pages/${closed.id}`)).status).toBe(404);
    const event = () => kit.ok(instanceAdmin, 'GET', `/api/admin/audit?target=${closed.id}`);
    await vi.waitFor(async () => expect((await event()).events.length).toBeGreaterThan(0));
    expect.soft((await event()).events[0].targetName).toBeNull();
    expect((await kit.call(instanceAdmin, 'GET', `/api/admin/audit/export.csv?target=${closed.id}`)).text).not.toContain('Payroll');
    // With access to the page the title is back.
    await authStore.setMembership(space, instanceAdmin.user.id, 'viewer');
    await kit.ok(owner, 'PUT', `/api/pages/${closed.id}/access`, { visibility: 'restricted', grants: [{ userId: instanceAdmin.user.id, role: 'viewer' }] });
    expect((await event()).events[0].targetName).toBe('Payroll');
    expect((await kit.call(instanceAdmin, 'GET', `/api/admin/audit/export.csv?target=${closed.id}`)).text).toContain(',Payroll,');
  });

  describe('the file grants of a page', () => {
    const ask = async (method: 'POST' | 'DELETE', pageId: string, href: string, from?: string) => {
      const { status, body } = await kit.call(editor, method, `/api/pages/${pageId}/files`, { href, ...(from ? { pageId: from } : {}) });
      return { status, body };
    };

    it.each([
      ['DELETE', 'a path', 'merger-2027/plan.png', 'merger-2027/nowhere.png'],
      ['DELETE', 'a name', '[[plan.png]]', '[[nowhere.png]]'],
      ['POST', 'a path', 'merger-2027/plan.png', 'merger-2027/nowhere.png'],
      ['POST', 'a name', '[[plan.png]]', '[[nowhere.png]]'],
      ['POST', 'the path of a page', 'payroll.md', 'nowhere.md'],
    ] as const)('%s answers for %s of a closed file as for one that is not there', async (method, _what, closedHref, missingHref) => {
      const space = await newSpace();
      await closedPage(space);
      const notes = await kit.page(editor, space, 'Notes');
      expect(await ask(method, notes.id, closedHref)).toEqual(await ask(method, notes.id, missingHref));
    });

    it('DELETE for another page answers the same, and tells of a rule only for a file the caller can read', async () => {
      const space = await newSpace();
      const closed = await closedPage(space);
      const notes = await kit.page(editor, space, 'Notes');
      expect(await ask('DELETE', notes.id, FILE, 'another-page')).toEqual(await ask('DELETE', notes.id, `${FOLDER}/nowhere.png`, 'another-page'));
      await kit.ok(owner, 'PUT', `/api/pages/${closed.id}/access`, { visibility: 'space', grants: [] });
      expect((await ask('DELETE', notes.id, FILE, 'another-page')).status).toBe(403);
      expect((await ask('DELETE', notes.id, FILE)).body).toEqual({ revoked: false });
      expect((await ask('POST', notes.id, FILE)).body).toEqual({ granted: true });
      expect((await ask('DELETE', notes.id, FILE)).body).toEqual({ revoked: true });
      expect((await ask('POST', notes.id, 'payroll.md')).body).toEqual({ granted: false });
    });
  });

  describe('the file list leaves out a file of a restricted page in the trash, as /files does', () => {
    it.each([
      ['released by an administrator, so that it has no record', FILE, true],
      // JavaScript and PostgreSQL write this letter differently in lower case.
      ['with a dotted capital I in its name', `${FOLDER}/\u0130zmir.png`, false],
    ])('%s', async (_what, file, release) => {
      const space = await newSpace();
      await kit.arrive(space, file, 'SECRET-PLAN');
      const closed = await kit.page(owner, space, 'Payroll', `![plan](${file})`);
      await kit.restrict(owner, closed.id);
      if (release) await kit.ok(owner, 'POST', `/api/spaces/${space}/files/release`, { path: file });
      const seen = async () => [(await kit.file(viewer, space, encodeURI(file))).status, await kit.listed(viewer, space)];
      expect(await seen()).toEqual([404, []]);
      await kit.ok(owner, 'DELETE', `/api/pages/${closed.id}`);
      expect(await seen()).toEqual([404, []]);
    });

    it.each([`${FOLDER}/\u0130zmir.png`, '\u039f\u0394\u039f\u03a3/plan.png'])('and an owned file that no page names any more, whatever its letters: %s', async (file) => {
      const space = await newSpace();
      await kit.arrive(space, file, 'SECRET-PLAN');
      const closed = await kit.page(owner, space, 'Payroll', `![plan](${file})`);
      await kit.restrict(owner, closed.id);
      await kit.ok(owner, 'PUT', `/api/pages/${closed.id}`, { markdown: '# Payroll\n\nNo picture.\n' });
      expect([(await kit.file(viewer, space, encodeURI(file))).status, await kit.listed(viewer, space)]).toEqual([404, []]);
      expect([(await kit.file(owner, space, encodeURI(file))).status, await kit.listed(owner, space)]).toEqual([200, [file]]);
    });

    it.each([
      ['\u0130zmir.png', '\u0130ZM\u0049R.png'],
      ['\u0130zmir.png', '\u0130zmir.PNG'],
    ])('and an owned file %s that something else than Folio renamed to %s', async (before, after) => {
      const space = await newSpace();
      await kit.arrive(space, before, 'SECRET-PLAN');
      const closed = await kit.page(owner, space, 'Payroll', `![plan](${before})`);
      await kit.restrict(owner, closed.id);
      await fs.rename(path.join(storage.getSpaceDir(space), before), path.join(storage.getSpaceDir(space), after));
      await storage.scanSpace(space);
      expect([(await kit.file(viewer, space, encodeURI(after))).status, await kit.listed(viewer, space)]).toEqual([404, []]);
      expect([(await kit.file(owner, space, encodeURI(after))).status, await kit.listed(owner, space)]).toEqual([200, [after]]);
    });

    it('and a released file that a restricted page names in a code block only', async () => {
      const space = await newSpace();
      await kit.arrive(space, FILE, 'SECRET-PLAN');
      const closed = await kit.page(owner, space, 'Payroll', `\`\`\`\n![plan](${FILE})\n\`\`\``);
      await kit.restrict(owner, closed.id);
      await kit.ok(owner, 'POST', `/api/spaces/${space}/files/release`, { path: FILE });
      expect([(await kit.file(viewer, space, FILE)).status, await kit.listed(viewer, space)]).toEqual([404, []]);
      expect([(await kit.file(owner, space, FILE)).status, await kit.listed(owner, space)]).toEqual([200, [FILE]]);
    });

    it('and a file that a page in `.agent` names in a code block only', async () => {
      const space = await newSpace();
      await kit.arrive(space, FILE, 'SECRET-PLAN');
      await kit.arrive(space, '.agent/rules.md', `# Rules\n\n\`\`\`\n![plan](../${FILE})\n\`\`\`\n`);
      expect([(await kit.file(viewer, space, FILE)).status, await kit.listed(viewer, space)]).toEqual([404, []]);
      expect([(await kit.file(owner, space, FILE)).status, await kit.listed(owner, space)]).toEqual([200, [FILE]]);
    });

    it('with as many queries for many such files as for one', async () => {
      const queriesFor = async (n: number) => {
        const space = await newSpace();
        const files = Array.from({ length: n }, (_, i) => `${FOLDER}/scan-${i}.png`);
        for (const file of files) await kit.arrive(space, file, `SECRET-${file}`);
        const closed = await kit.page(owner, space, 'Payroll', `\`\`\`\n${files.map((file) => `![plan](${file})`).join('\n')}\n\`\`\``);
        await kit.restrict(owner, closed.id);
        for (const file of files) await kit.ok(owner, 'POST', `/api/spaces/${space}/files/release`, { path: file });
        const queries = vi.spyOn(getPool(), 'query');
        try {
          expect(await kit.listed(viewer, space)).toEqual([]);
          return queries.mock.calls.length;
        } finally {
          queries.mockRestore();
        }
      };
      const one = await queriesFor(1);
      expect(one).toBeGreaterThan(0);
      expect(await queriesFor(12)).toBe(one);
    });

    it('but not one that an open page shows as well, nor from a person the page was open to', async () => {
      const space = await newSpace();
      await kit.arrive(space, FILE, 'SECRET-PLAN');
      const closed = await kit.page(owner, space, 'Payroll', `![plan](${FILE})`);
      await kit.restrict(owner, closed.id);
      await kit.ok(owner, 'POST', `/api/spaces/${space}/files/release`, { path: FILE });
      await kit.ok(owner, 'DELETE', `/api/pages/${closed.id}`);
      const seen = async (who: Person) => [(await kit.file(who, space, FILE)).status, await kit.listed(who, space)];
      expect(await seen(owner)).toEqual([200, [FILE]]);
      expect(await seen(viewer)).toEqual([404, []]);
      await kit.page(owner, space, 'Open', `![plan](${FILE})`);
      expect(await seen(viewer)).toEqual([200, [FILE]]);
    });
  });
});
