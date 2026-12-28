/**
 * Which files of a space somebody without an account can open by writing their name: the guest of an edit link types
 * through the real /collab room, an answer to a public form goes through its route. Everybody else goes through the real
 * routes. Files that "came with Git" are pulled from a local bare remote by the sync route.
 *
 * A guest has no reading right in the space, so a file they were not shown must not open because they named it.
 */
import { execFile } from 'node:child_process';
import * as fs from 'node:fs/promises';
import * as os from 'node:os';
import * as path from 'node:path';
import { promisify } from 'node:util';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import * as Y from 'yjs';
import type { PageMeta } from '../shared/contracts.js';
import { closedPageKit, until, type Person } from './closedPageTestKit.js';
import * as collab from './collab.js';
import * as db from './db/pool.js';
import { query } from './db/pool.js';
import { filesLeftBehind, linkTargetsOf, pageReferences } from './fileAccess.js';
import { adoptionSettled, adoptSpaces } from './fileAdoption.js';
import { resolveShareScope } from './export/shareScope.js';
import { filesForGit } from './fileOwners.js';
import * as git from './git.js';
import * as gitSync from './gitSync.js';
import { guestArrives, guestLeaves, noteGuestLinks } from './guestLinks.js';
import * as parse from './indexV2/parse.js';
import { resolveSpaceLinks } from './indexV2/store.js';
import { hiddenPages } from './pageAccess.js';
import * as storage from './storage.js';

vi.setConfig({ testTimeout: 60_000, hookTimeout: 60_000 });
git.__allowLocalRepoPathsForTests(); // the remote below is a local bare repository
const run = promisify(execFile);

describe('files of a space and somebody without an account', () => {
  let kit: Awaited<ReturnType<typeof closedPageKit>>;
  let owner: Person;
  /** An editor of the space whom restricted pages shut out. */
  let member: Person;
  const temps: string[] = [];

  beforeAll(async () => {
    kit = await closedPageKit();
    [owner, member] = [await kit.person('owner'), await kit.person('member')];
  });
  afterAll(async () => {
    await kit?.close();
    for (const dir of temps) await fs.rm(dir, { recursive: true, force: true });
  });

  const newSpace = () => kit.space(owner, [[member, 'editor']]);
  /** The one page the guest is given, and the token of the link to it. */
  async function handout(space: string, mode: 'view' | 'edit' = 'edit'): Promise<{ page: PageMeta; id: string; share: string }> {
    const page = await kit.page(owner, space, 'Handout', 'Please add your remarks.');
    return { page, id: page.id, share: await kit.share(owner, page.id, mode) };
  }
  /** A public form, the token to answer it, and one to see the table of the answers. */
  async function publicForm(space: string): Promise<{ form: string; table: string; shareToken: string; view: string }> {
    const columns = [{ id: 'note', name: 'Note', type: 'text' }];
    const table = await kit.ok(owner, 'POST', '/api/pages', { space, parentPath: '', title: 'Answers', kind: 'table', columns });
    const form = await kit.ok(owner, 'POST', `/api/pages/${table.id}/create-form`);
    const { markdown } = await kit.ok(owner, 'GET', `/api/pages/${form.id}`);
    await kit.ok(owner, 'PUT', `/api/pages/${form.id}`, { markdown: markdown.replace('public: false', 'public: true') });
    return { form: form.id, table: table.id, shareToken: await kit.share(owner, form.id, 'view'), view: await kit.share(owner, table.id, 'view') };
  }
  /** Commits files on another machine, pushes them to the space's remote and syncs the space. */
  async function arriveByGit(space: string, files: Record<string, string>): Promise<void> {
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'folio-guest-links-'));
    temps.push(dir);
    const [bare, clone] = [path.join(dir, 'remote.git'), path.join(dir, 'clone')];
    await run('git', ['init', '-q', '--bare', '-b', 'main', bare]);
    const repo = storage.getRepoDir(space);
    await gitSync.flushAllPendingSyncs();
    await run('git', ['-C', repo, 'push', '-q', bare, 'HEAD:refs/heads/main']);
    await run('git', ['clone', '-q', bare, clone]);
    for (const [rel, content] of Object.entries(files)) {
      await fs.mkdir(path.dirname(path.join(clone, rel)), { recursive: true });
      await fs.writeFile(path.join(clone, rel), content);
    }
    await run('git', ['-C', clone, 'add', '-A']);
    await run('git', ['-C', clone, '-c', 'user.name=Robin', '-c', 'user.email=robin@example.com', 'commit', '-q', '-m', 'files']);
    await run('git', ['-C', clone, 'push', '-q', 'origin', 'HEAD:main']);
    await run('git', ['-C', repo, 'remote', 'add', 'origin', bare]);
    await query("UPDATE spaces SET repo_url = $2, branch = 'main' WHERE slug = $1", [space, bare]);
    await kit.ok(owner, 'POST', `/api/spaces/${space}/sync`);
    for (const rel of Object.keys(files)) await fs.access(path.join(storage.getSpaceDir(space), rel));
  }

  const asGuest = async (space: string, rel: string, share: string) => (await kit.file(undefined, space, rel, share)).status;
  const asMember = async (space: string, rel: string) => (await kit.file(member, space, rel)).status;
  const leftBehind = async (space: string) => filesLeftBehind(member.user, space, await hiddenPages(member.user.id, space, false));
  const guestMark = async (id: string) => (await query("SELECT 1 FROM page_guest_links WHERE page_id = $1 AND link = ''", [id])).length > 0;

  describe('a name the guest typed does not open', () => {
    it('a file no page shows, before and after the page is saved, however it is written', async () => {
      const space = await newSpace();
      const { id, share } = await handout(space);
      const written: Record<string, string> = {
        'finance/plain.csv': '[x](finance/plain.csv)',
        'finance/name.csv': '![[NAME.csv]]',
        'finance/dots.csv': '[x](finance/dots.csv/.)',
        'finance/wiki-dots.csv': '![[finance/wiki-dots.csv/.]]',
        'finance/two words.csv': '[x](finance/two%20words.csv)',
        'finance/address.csv': `see /files/${space}/finance/address.csv`,
        'finance/code.csv': `\n\`\`\`\n/files/${space}/finance/code.csv\n\`\`\`\n`,
        'finance/html.csv': '<a href="finance/html.csv">x</a>',
        'finance/encoded.csv': `[x](/files/${space}/finance%2Fencoded.csv)`,
        'finance/wiki words.csv': '![[wiki%20words.csv]]',
        'finance/entity.csv': '[x](finance/entity&period;csv)',
        'finance/reference.csv': '[x]\n\n[x]: finance/reference.csv',
      };
      await kit.arrive(space, Object.fromEntries(Object.keys(written).map((rel) => [rel, 'SECRET'])));
      expect(await asMember(space, 'finance/plain.csv')).toBe(200); // documented: open to every member of the space
      const answers = async () => Object.fromEntries(await Promise.all(Object.keys(written).map(async (rel) => [rel, await asGuest(space, encodeURI(rel), share)])));
      const refused = Object.fromEntries(Object.keys(written).map((rel) => [rel, 403]));
      expect(await answers()).toEqual(refused);
      const guest = await kit.join(id, { share });
      for (const text of Object.values(written)) await guest.type(text);
      expect(await answers()).toEqual(refused);
      await guest.save();
      expect(await answers()).toEqual(refused);
      await guest.leave();
      await resolveSpaceLinks(space); // as after a rename: some of these are found only now
      expect(await answers()).toEqual(refused);
      // Nor for a view link of the page, or a visitor once the space is published.
      const view = await kit.share(owner, id, 'view');
      expect(await asGuest(space, 'finance/plain.csv', view)).toBe(403);
      await kit.publish(space);
      expect((await kit.file(undefined, space, 'finance/plain.csv')).status).toBe(403);
      const links = await kit.ok(undefined, 'GET', `/api/public/spaces/${space}/pages/${id}/links`);
      expect(links.links.filter((l: any) => l.kind !== 'unresolved')).toEqual([]);
      expect(links.links.find((l: any) => l.linkPath === 'NAME.csv').targetPath).toBe('NAME.csv');
    });

    it('a file that arrives after its name', async () => {
      const space = await newSpace();
      const { id, share } = await handout(space);
      await kit.typeAsGuest(id, share, '![[forecast.csv]] [x](finance/budget.csv)');
      await kit.arrive(space, { 'finance/forecast.csv': 'FORECAST', 'finance/budget.csv': 'BUDGET' });
      expect(await asGuest(space, 'finance/forecast.csv', share)).toBe(403);
      expect(await asGuest(space, 'finance/budget.csv', share)).toBe(403);
    });

    it('a file from Git that only a restricted page shows, neither to the guest nor to a member', async () => {
      const space = await newSpace();
      const { id, share } = await handout(space);
      const payroll = await kit.page(owner, space, 'Payroll', '![x](img/payroll.png)');
      await kit.restrict(owner, payroll.id);
      await arriveByGit(space, { 'img/payroll.png': 'PAYROLL' });
      expect(await asMember(space, 'img/payroll.png')).toBe(404);
      await adoptionSettled();
      expect(await query('SELECT 1 FROM page_files WHERE space_slug = $1', [space])).toEqual([]); // the remote has it: no record
      await kit.typeAsGuest(id, share, '![x](img/payroll.png)');
      expect({ guest: await asGuest(space, 'img/payroll.png', share), member: await asMember(space, 'img/payroll.png') }).toEqual({ guest: 403, member: 404 });
      expect(await kit.listed(member, space)).toEqual([]);
      expect([...(await leftBehind(space))]).toEqual(['img/payroll.png']); // a copy or ZIP by the member
      expect((await kit.ok(member, 'GET', `/api/pages/${id}/meta`)).links.map((l: any) => l.kind)).toEqual(['unresolved']);
    });

    it('a file whose only other page is restricted after the guest named it', async () => {
      const space = await newSpace();
      const { id, share } = await handout(space);
      const payroll = await kit.page(owner, space, 'Payroll', '![x](img/payroll.png)');
      await kit.arrive(space, { 'img/payroll.png': 'PAYROLL' });
      await kit.typeAsGuest(id, share, '![x](img/payroll.png)');
      await kit.restrict(owner, payroll.id);
      // It becomes the restricted page's, as if the guest had written nothing.
      expect(await query('SELECT owner_page_id FROM page_files WHERE space_slug = $1', [space])).toEqual([{ owner_page_id: payroll.id }]);
      expect({ guest: await asGuest(space, 'img/payroll.png', share), member: await asMember(space, 'img/payroll.png') }).toEqual({ guest: 403, member: 404 });
    });

    it('a file that a restricted page names after the guest did', async () => {
      const space = await newSpace();
      const { id, share } = await handout(space);
      const payroll = await kit.page(owner, space, 'Payroll');
      await kit.restrict(owner, payroll.id);
      await kit.arrive(space, { 'img/payroll.png': 'PAYROLL' });
      await kit.typeAsGuest(id, share, '![x](img/payroll.png)');
      await kit.write(owner, payroll, '![x](img/payroll.png)');
      expect(await query('SELECT owner_page_id FROM page_files WHERE space_slug = $1', [space])).toEqual([{ owner_page_id: payroll.id }]);
      expect(await asMember(space, 'img/payroll.png')).toBe(404);
    });

    it('an upload from before the owner records, after the upgrade has gone through the space', async () => {
      const space = await newSpace();
      const { id, share } = await handout(space);
      const roadmap = await kit.page(owner, space, 'Roadmap');
      const { path: rel } = await kit.upload(owner, space, 'assets', 'plan.png', 'PLAN', roadmap.id);
      await kit.write(owner, roadmap, `![x](${rel})`);
      // What an older version leaves: the file and the text, no record and no mark of the upgrade.
      await query('DELETE FROM page_files WHERE space_slug = $1', [space]);
      await query('DELETE FROM page_files_adopted WHERE space_slug = $1', [space]);
      expect((await adoptSpaces()).failed).toEqual([]);
      await kit.typeAsGuest(id, share, `![x](${rel})`);
      expect(await asGuest(space, rel, share)).toBe(403);
    });

    it('an open PDF page that is not shared, by path or by address, also after it was renamed', async () => {
      const space = await newSpace();
      const { id, share } = await handout(space);
      const pdf = await kit.upload(owner, space, 'file', 'contract.pdf', '%PDF-1.7 CONTRACT');
      const other = await kit.upload(owner, space, 'file', 'lease.pdf', '%PDF-1.7 LEASE');
      await kit.typeAsGuest(id, share, `[x](${pdf.path}) [y](/s/${space}/p/${other.id})`);
      expect(await asGuest(space, pdf.path, share)).toBe(403);
      expect(await asGuest(space, other.path, share)).toBe(403);
      await kit.ok(owner, 'POST', `/api/pages/${pdf.id}/slug`, { slug: 'deal' });
      expect((await kit.ok(owner, 'GET', `/api/pages/${id}`)).markdown).toContain('(deal.pdf)');
      expect(await asGuest(space, 'deal.pdf', share)).toBe(403);
    });

    it('a file named without its folder, nor does the link list tell where it is', async () => {
      const space = await newSpace();
      const { id, share } = await handout(space);
      await kit.arrive(space, { 'finance/2026/q3/forecast.csv': 'FORECAST' });
      await kit.typeAsGuest(id, share, '![[budget.csv]] ![[forecast.csv]] ![[salaries.csv]] [x](forecast.csv)');
      expect((await kit.ok(undefined, 'GET', `/api/share/${share}/links`)).links).toEqual([]);
      expect((await kit.call(undefined, 'GET', `/share/${share}.md`)).text).not.toContain('q3');
    });

    it('a file named in a room that was cut off before it was saved', async () => {
      const space = await newSpace();
      const { id, page, share } = await handout(space);
      await kit.arrive(space, { 'finance/forecast.csv': 'FORECAST' });
      // What a killed process leaves of a guest's visit: their mark, and a text only the next room saves.
      await kit.typeAsGuest(id, share, 'Hello.');
      await until('the guest is gone', async () => !(await guestMark(id)));
      await query("INSERT INTO page_guest_links (page_id, link) VALUES ($1, '')", [id]);
      await kit.write(member, page, '[x](finance/forecast.csv)');
      expect(await asGuest(space, 'finance/forecast.csv', share)).toBe(403);
    });

    it('a file named by an update that would wait for the next edit of a member: the room drops it (collab.dropPendingUpdates)', async () => {
      const space = await newSpace();
      const { id, share } = await handout(space);
      await kit.arrive(space, { 'finance/forecast.csv': 'FORECAST' });
      const [editor, guest] = [await kit.join(id, { who: member }), await kit.join(id, { share })];
      const draft = new Y.Doc();
      Y.applyUpdate(draft, Y.encodeStateAsUpdate(guest.doc));
      const updates: Uint8Array[] = [];
      draft.on('update', (update: Uint8Array) => updates.push(update));
      for (const part of ['\nFirst.\n', '[x](finance/forecast.csv)']) draft.getText('content').insert(draft.getText('content').length, part);
      guest.send(updates[1]);
      await guest.type('Bye.');
      await guest.leave();
      await new Promise((resolve) => setTimeout(resolve, 500)); // the departure has been worked through
      editor.send(updates[0]);
      await until('the update came in', () => !!collab.getLiveText(id)?.includes('First.'));
      await editor.save();
      await editor.leave();
      expect((await kit.ok(owner, 'GET', `/api/pages/${id}`)).markdown).not.toContain('forecast');
      expect(await asGuest(space, 'finance/forecast.csv', share)).toBe(403);
    });

    it('a file named in an answer to a public form, on a table that is shared, also in two answers', async () => {
      const space = await newSpace();
      const { form, shareToken, view } = await publicForm(space);
      await kit.arrive(space, { 'finance/forecast.csv': 'FORECAST', 'finance/budget.csv': 'BUDGET', 'finance/open.csv': 'OPEN' });
      const answer = (note: string) => kit.ok(undefined, 'POST', `/api/forms/${form}/submit`, { shareToken, values: { note } });
      await answer('[x](finance/forecast.csv)');
      await answer('[x](<');
      await answer('a/../../finance/budget.csv>)');
      expect(await asGuest(space, 'finance/forecast.csv', view)).toBe(403);
      expect(await asGuest(space, 'finance/budget.csv', view)).toBe(403);
      // An answer of a member opens what it names.
      await kit.ok(member, 'POST', `/api/forms/${form}/submit`, { values: { note: '[x](finance/open.csv)' } });
      expect(await asGuest(space, 'finance/open.csv', view)).toBe(200);
    });
  });

  describe('a name the page has already does not cover for the guest', () => {
    it.each([
      ['a picture of the same name in another folder', '![x](img/report.csv)', '[y](finance/report.csv)', 'finance/report.csv'],
      ['an address on another site', '[src](https://example.com/pub/report.csv)', '![[report.csv]]', 'finance/report.csv'],
      ['the same name in code', '`[[report.csv]]` and\n\n```\n[x](report.csv)\n```', '![[report.csv]]', 'finance/report.csv'],
      ['a link to another file of that name, written as a wikilink', '![[img/report.csv]]', '![[finance/report.csv]]', 'finance/report.csv'],
    ])('%s', async (_what, before, typed, rel) => {
      const space = await newSpace();
      const { id, page, share } = await handout(space);
      await kit.arrive(space, { 'img/report.csv': 'OPEN', 'finance/report.csv': 'SECRET' });
      await kit.write(member, page, before);
      const ofMember = before.includes('img/') ? 200 : 403;
      expect(await asGuest(space, rel, share)).toBe(403);
      await kit.typeAsGuest(id, share, typed);
      expect({ secret: await asGuest(space, rel, share), member: await asGuest(space, 'img/report.csv', share) }).toEqual({ secret: 403, member: ofMember });
      expect((await kit.ok(undefined, 'GET', `/api/share/${share}/links`)).links.map((l: any) => l.targetPath)).not.toContain(rel);
      await kit.publish(space);
      expect((await kit.file(undefined, space, rel)).status).toBe(403);
    });

    it('an address of a PDF on another site', async () => {
      const space = await newSpace();
      const { id, page, share } = await handout(space);
      const pdf = await kit.upload(owner, space, 'file', 'contract.pdf', '%PDF-1.7 CONTRACT');
      await kit.write(member, page, '[src](https://example.com/pub/contract.pdf)');
      await kit.typeAsGuest(id, share, `[x](${pdf.path})`);
      expect(await asGuest(space, pdf.path, share)).toBe(403);
    });

    it('a name that differs after a question mark only', async () => {
      const space = await newSpace();
      const { id, page, share } = await handout(space);
      await kit.arrive(space, { 'img/plan?1.csv': 'OPEN', 'finance/plan?2.csv': 'SECRET' });
      await kit.write(member, page, '![[plan?1.csv]]');
      await kit.typeAsGuest(id, share, '![[plan?2.csv]]');
      const answers = async () => [await asGuest(space, 'img/plan%3F1.csv', share), await asGuest(space, 'finance/plan%3F2.csv', share)];
      expect(await answers()).toEqual([200, 403]);
      // The same from the text of an open room.
      await until('the guest is gone', async () => !(await guestMark(id)));
      const editor = await kit.join(id, { who: member });
      expect(await answers()).toEqual([200, 403]);
      await editor.leave();
    });

    it('a file that belongs to the page, asked for first', async () => {
      const space = await newSpace();
      const { id, page, share } = await handout(space);
      const { path: own } = await kit.upload(member, space, 'assets', 'photo.png', 'PHOTO', id);
      await kit.arrive(space, { 'finance/report.csv': 'SECRET' });
      await kit.write(member, page, `\`\`\`\n/files/${space}/${own}\n\`\`\``);
      await kit.typeAsGuest(id, share, `\`\`\`\n/files/${space}/finance/report.csv\n\`\`\``);
      expect([await asGuest(space, own, share), await asGuest(space, 'finance/report.csv', share)]).toEqual([200, 403]);
    });

    it('a file a member named in an answer to a form', async () => {
      const space = await newSpace();
      const { form, shareToken, view } = await publicForm(space);
      await kit.arrive(space, { 'img/image.png': 'OPEN', 'finance/image.png': 'SECRET' });
      await kit.ok(member, 'POST', `/api/forms/${form}/submit`, { values: { note: '![x](img/image.png)' } });
      await kit.ok(undefined, 'POST', `/api/forms/${form}/submit`, { shareToken, values: { note: '![x](finance/image.png)' } });
      expect({ secret: await asGuest(space, 'finance/image.png', view), member: await asGuest(space, 'img/image.png', view) }).toEqual({ secret: 403, member: 200 });
    });

    it('nor does a block that looks like front matter, where files have none of their own', async () => {
      const space = await newSpace();
      await kit.ok(owner, 'PATCH', `/api/spaces/${space}/scan-settings`, { lightFootprint: true });
      await kit.arrive(space, { 'vault.md': 'Text.\n', 'finance/src=1.csv': 'SECRET' });
      const id = (await storage.getEntryIdByExactPath(space, 'vault.md'))!;
      const share = await kit.share(owner, id, 'edit');
      const guest = await kit.join(id, { share });
      guest.doc.getText('content').insert(0, '---\nx: "![[src=1.csv]]"\n---\n');
      await until('the text arrived', () => !!collab.getLiveText(id)?.includes('src=1'));
      await guest.save();
      expect(await asGuest(space, 'finance/src=1.csv', share)).toBe(403);
      await guest.leave();
      expect(await asGuest(space, 'finance/src=1.csv', share)).toBe(403);
    });

    it('nor for a restriction that is set later', async () => {
      const space = await newSpace();
      const { id, page, share } = await handout(space);
      const payroll = await kit.page(owner, space, 'Payroll', '![x](hr/image.png)');
      await kit.arrive(space, { 'img/image.png': 'OPEN', 'hr/image.png': 'PAYROLL' });
      await kit.write(member, page, '![x](img/image.png)');
      await kit.typeAsGuest(id, share, '![y](hr/image.png)');
      await kit.restrict(owner, payroll.id);
      expect({ guest: await asGuest(space, 'hr/image.png', share), member: await asMember(space, 'hr/image.png'), open: await asGuest(space, 'img/image.png', share) }).toEqual({ guest: 403, member: 404, open: 200 });
    });
  });

  describe('a member who edits the text around it does not make it theirs', () => {
    const TEXT = 'We met teh supplier on Monday.';

    /** A guest changes `TEXT` as `edits` say, one save after the other, and leaves; then a member changes it once more. */
    async function edited(edits: Array<[string, string]>, member1: [string, string], light = false) {
      const space = await newSpace();
      if (light) await kit.ok(owner, 'PATCH', `/api/spaces/${space}/scan-settings`, { lightFootprint: true });
      await kit.arrive(space, { 'handout.md': `${TEXT}\n`, 'finance/secret.csv': 'SECRET', 'finance/$ecret.csv': 'SECRET', 'finance/src=1.csv': 'SECRET', "finance/it's.csv": 'SECRET', 'finance/a((1)).csv': 'SECRET', 'finance/b).csv': 'SECRET' });
      const id = (await storage.getEntryIdByExactPath(space, 'handout.md'))!;
      const share = await kit.share(owner, id, 'edit');
      await kit.publish(space);
      const guest = await kit.join(id, { share });
      const rel = ['finance/src=1.csv', 'finance/$ecret.csv', "finance/it's.csv", 'finance/a((1)).csv', 'finance/b).csv'].find((name) => edits[0][1].includes(name.slice(8, -4))) ?? 'finance/secret.csv';
      const answers = async () => [await asGuest(space, rel, share), (await kit.file(undefined, space, rel)).status];
      for (const [from, to] of edits) {
        await guest.replace(from, to.replace('SPACE', space));
        await guest.save();
        expect(await answers()).toEqual([403, 403]);
      }
      await guest.leave();
      await until('the guest is gone', async () => !(await guestMark(id)));
      // First an edit somewhere else, which changes nothing of it.
      const before = (await kit.ok(member, 'GET', `/api/pages/${id}`)).markdown;
      await kit.ok(member, 'PUT', `/api/pages/${id}`, { markdown: `Agenda.\n\n${before}`.replace('Agenda.\n\n---\n', '---\nagenda: yes\n') });
      expect(await answers()).toEqual([403, 403]);
      const { markdown } = await kit.ok(member, 'GET', `/api/pages/${id}`);
      expect(markdown).toContain(member1[0]);
      await kit.ok(member, 'PUT', `/api/pages/${id}`, { markdown: markdown.replace(member1[0], () => member1[1]) });
      await resolveSpaceLinks(space);
      return answers();
    }

    it.each<[string, Array<[string, string]>, [string, string]]>([
      ['a link in angle brackets around a paragraph', [[TEXT, `[x](<a\n\n${TEXT}\n\n/../finance/secret.csv>)`]], ['teh', 'the']],
      ['an address in quotes around a paragraph', [[TEXT, `<a href="a\n\n${TEXT}\n\n/../finance/secret.csv">x</a>`]], ['teh', 'the']],
      ['a link around a part of a line', [[TEXT, `[x](<a ${TEXT} /../finance/secret.csv>)`]], ['teh', 'the']],
      ['a link around one word', [['teh', '[x](teh/../finance/secret.csv)']], ['teh', 'the']],
      ['a link around one word, with encoded dots', [['teh', '[x](teh/%2e%2E/finance/secret.csv)']], ['teh', 'the']],
      ['a link around one word, with an encoded slash', [['teh', '[x](teh%2F..%2Ffinance/secret.csv)']], ['teh', 'the']],
      ['a link that a slash in the text leads elsewhere', [[TEXT, `[x](<a and/or ${TEXT} /../../finance/secret.csv>)`]], [TEXT, 'We met']],
      ['an address with an open quote', [[TEXT, `href="finance/secret.csv# ${TEXT}`]], ['supplier', '"supplier"']],
      ['an address with an open single quote and no space', [['teh supplier', `teh href='finance/secret.csv#suppliers`]], ['suppliers', "supplier's"]],
      ['an address with an open quote and no space', [['teh', 'href="finance/secret.csv#teh']], ['teh', '"the"']],
      ['a tag with an open quote', [['teh supplier', '<a href="finance/secret.csv#size 5 >teh</a> supplier']], ['5 >', '5" >']],
      ['a definition that nothing uses yet', [[TEXT, `${TEXT} See [teh list].\n\n[the list]: finance/secret.csv`]], ['[teh list]', '[the list]']],
      ['a name with an apostrophe, in code', [[TEXT, `${TEXT} \`<a href="finance/it's.csv">x</a>\``]], [`\`<a href="finance/it's.csv">x</a>\``, `<a href="finance/it's.csv">x</a>`]],
      ['a name with parentheses, in code', [[TEXT, `${TEXT} \`[x](finance/a((1)).csv)\``]], ['`[x](finance/a((1)).csv)`', '[x](finance/a((1)).csv)']],
      ['an escaped name, in code', [[TEXT, `${TEXT} \`[x](finance/a\\(\\(1\\)\\).csv)\``]], ['`[x](finance/a\\(\\(1\\)\\).csv)`', '[x](finance/a\\(\\(1\\)\\).csv)']],
      ['an address on the next line of a quote, in code', [[TEXT, `> \`\`\`\n> ${TEXT}\n>\n> [x](\n> finance/secret.csv)`]], ['> ```\n', '']],
      ['an address that is longer than any path, in code', [[TEXT, `${TEXT} \`[x](${'./'.repeat(600)}finance/secret.csv)\``]], ['`[x](', '[x](']],
      ['an address with a character reference, in code', [[TEXT, `${TEXT} \`[x](finance/secret&period;csv)\``]], ['`[x](finance/secret&period;csv)`', '[x](finance/secret&period;csv)']],
      ['a link with an open angle bracket', [[TEXT, `[x](<finance/secret.csv# ${TEXT}`]], ['supplier', 'supplier -> buyer']],
      ['a part after the #', [['teh', '/files/SPACE/finance/secret.csv#teh']], ['teh', 'the']],
      ['a part after the ?', [['teh', '[x](/files/SPACE/finance/secret.csv?teh)']], ['teh', 'the']],
      ['a part after the ? that changes', [[TEXT, `${TEXT} [x](finance/secret.csv?a)`]], ['csv?a', 'csv?b']],
      ['a name with one escaped parenthesis, in code', [[TEXT, `${TEXT} b) \`[x](finance/b\\).csv)\``]], ['`[x](finance/b\\).csv)`', '[x](finance/b\\).csv)']],
      ['a code block that is never closed', [[TEXT, `\`\`\`\n${TEXT}\n\n![[secret.csv]]`]], ['```\n', '']],
      ['a tilde block in a quote', [[TEXT, `> ~~~\n> ${TEXT}\n>\n> ![[secret.csv]]`]], ['> ~~~\n', '']],
      ['inline code', [[TEXT, `${TEXT} \`![[secret.csv]]\``]], ['`![[secret.csv]]`', '![[secret.csv]]']],
      ['a comment', [[TEXT, `<!--\n${TEXT}\n\n![[secret.csv]]\n`]], ['<!--\n', '']],
      ['an indented block', [[TEXT, `${TEXT}\n\n    ![[secret.csv]]`]], ['    ![[', '![[']],
      ['a name with a dollar sign, in code', [[TEXT, `${TEXT} \`![[$ecret.csv]]\``]], ['`![[$ecret.csv]]`', '![[$ecret.csv]]']],
      ['a name with a dollar sign, in a comment', [[TEXT, `${TEXT} %%![[$ecret.csv]]%%`]], ['%%![[$ecret.csv]]%%', '![[$ecret.csv]]']],
      ['a path with a dollar sign, in a comment', [[TEXT, `${TEXT}\n\n<!-- [x](finance/$ecret.csv) -->`]], ['<!-- [x](finance/$ecret.csv) -->', '[x](finance/$ecret.csv)']],
    ])('%s', async (_what, edits, change) => {
      expect(await edited(edits, change)).toEqual([403, 403]);
    });

    it.each(['![[secret.csv]]', '![[$ecret.csv]]', '![[src=1.csv]]'])('nor the guest alone with %s, in two steps, where files have no front matter of their own', async (link) => {
      const [block, bare] = [`---\nx: |\n  \`\`\`\n---\n${link}\n`, `---\nx: |\n---\n${link}\n`];
      expect(await edited([[TEXT, `${block}${TEXT}`], [block, bare]], ['teh', 'the'], true)).toEqual([403, 403]);
    });

    it.each([['a text', ''], ['one the parser fails on', '>'.repeat(9000)]])('nor an address in front matter above %s, where files have none of their own', async (_what, above) => {
      expect(await edited([[TEXT, `---\nplan: /files/SPACE/finance/secret.csv\n---\n${above}${TEXT}`]], ['teh', 'the'], true)).toEqual([403, 403]);
    });

    it.each(['![[secret.csv]]', '![[src=1.csv]]'])('nor whoever has the file read again with %s, where files have no front matter of their own', async (link) => {
      const space = await newSpace();
      await kit.ok(owner, 'PATCH', `/api/spaces/${space}/scan-settings`, { lightFootprint: true });
      const rel = `finance/${link.slice(3, -2)}`;
      await kit.arrive(space, { 'handout.md': 'Text.\n', [rel]: 'SECRET' });
      const id = (await storage.getEntryIdByExactPath(space, 'handout.md'))!;
      const share = await kit.share(owner, id, 'edit');
      const guest = await kit.join(id, { share });
      await guest.replace('Text.', `---\nx: |\n  \`\`\`\n---\n${link}`);
      await guest.save();
      await guest.leave();
      expect(await asGuest(space, rel, share)).toBe(403);
      await until('the guest is gone', async () => !(await guestMark(id)));
      const editor = await kit.join(id, { who: member });
      expect(await asGuest(space, rel, share)).toBe(403);
      await editor.leave();
      const { absPath } = await storage.requireEntry(id);
      await fs.utimes(absPath, new Date(), new Date(Date.now() + 60_000));
      await storage.scanSpace(space);
      expect(await asGuest(space, rel, share)).toBe(403);
    });

    it.each<[string, string, string]>([
      ['an address', 'finance/secret.csv', '---\nplan: /files/SPACE/finance/secret.csv\n---'],
      ['a cover', 'finance/secret.csv', '---\ncover: /files/SPACE/finance/secret.csv\n---'],
      ['a fence', 'finance/src=1.csv', '---\nx: |\n  ```\n---\n![[src=1.csv]]'],
    ])('nor whoever opens a page that begins with %s in a block like front matter', async (_what, rel, block) => {
      const space = await newSpace();
      const { id, share } = await handout(space);
      await kit.arrive(space, { [rel]: 'SECRET' });
      await kit.publish(space);
      const answers = async () => [await asGuest(space, rel, share), (await kit.file(undefined, space, rel)).status];
      const guest = await kit.join(id, { share });
      const text = guest.doc.getText('content').toString();
      await guest.replace(text, `${block.replace('SPACE', space)}\n${text}`);
      await guest.save();
      expect(await answers()).toEqual([403, 403]);
      await guest.leave();
      await until('the guest is gone', async () => !(await guestMark(id)));
      const editor = await kit.join(id, { who: member });
      expect(await answers()).toEqual([403, 403]);
      await editor.type('Seen.');
      expect(await answers()).toEqual([403, 403]);
      await editor.save();
      expect(await answers()).toEqual([403, 403]);
      await editor.leave();
    });

    it.each<[string, string, (text: string) => string]>([
      ['below the text', 'secret.csv', (text) => `${text}\n---\n`],
      ['below the text', 'src=1.csv', (text) => `${text}\n---\n`],
      ['above the last line', 'secret.csv', (text) => text.replace('Words.', '---\nWords.')],
    ])('nor who adds a line %s, with %s in code, that the file takes for the end of an older block', async (_what, name, line) => {
      const space = await newSpace();
      await kit.ok(owner, 'PATCH', `/api/spaces/${space}/scan-settings`, { lightFootprint: true });
      await kit.arrive(space, { 'handout.md': `~~~\n![[${name}]]\n~~~\n\nWords.\n`, [`finance/${name}`]: 'SECRET' });
      const id = (await storage.getEntryIdByExactPath(space, 'handout.md'))!;
      const share = await kit.share(owner, id, 'edit');
      const edit = async (by: { share: string } | { who: Person }, change: (text: string) => string) => {
        const client = await kit.join(id, by);
        const text = client.doc.getText('content').toString();
        await client.replace(text, change(text));
        await client.save();
        await client.leave();
        expect(await asGuest(space, `finance/${name}`, share)).toBe(403);
      };
      await edit({ share }, (text) => text.replace('~~~', '---\n```'));
      await edit({ who: member }, line);
      await edit({ share }, (text) => `<a href="finance/${name}">x</a>\n${text}`);
      await edit({ share }, (text) => `[r]: finance/${name}\n${text}`);
      const { absPath } = await storage.requireEntry(id);
      await fs.utimes(absPath, new Date(), new Date(Date.now() + 60_000));
      await storage.scanSpace(space);
      expect(await asGuest(space, `finance/${name}`, share)).toBe(403);
    });

    it('nor who takes out what is above such a block', async () => {
      const space = await newSpace();
      const { id, share } = await handout(space);
      await kit.arrive(space, { 'finance/secret.csv': 'SECRET' });
      const guest = await kit.join(id, { share });
      const text = guest.doc.getText('content').toString();
      await guest.replace(text, `Hello.\n\n---\nplan: /files/${space}/finance/secret.csv\n---\n${text}`);
      await guest.save();
      await guest.leave();
      await until('the guest is gone', async () => !(await guestMark(id)));
      const editor = await kit.join(id, { who: member });
      await editor.replace('Hello.\n\n', '');
      expect(await asGuest(space, 'finance/secret.csv', share)).toBe(403);
      await editor.save();
      expect(await asGuest(space, 'finance/secret.csv', share)).toBe(403);
      await editor.leave();
    });

    it('nor who moves a page that begins with such a block', async () => {
      const space = await newSpace();
      const { id, share } = await handout(space);
      await kit.arrive(space, { 'finance/1.csv': 'SECRET' });
      await kit.page(owner, space, 'Drafts');
      const guest = await kit.join(id, { share });
      const text = guest.doc.getText('content').toString();
      await guest.replace(text, `---\nx: |\n  \`\`\`\n---\n![x](finance/1.csv)\n${text}`);
      await guest.save();
      await guest.leave();
      await until('the guest is gone', async () => !(await guestMark(id)));
      const editor = await kit.join(id, { who: member });
      await kit.ok(owner, 'POST', `/api/pages/${id}/move`, { toParentPath: 'drafts' });
      expect(await asGuest(space, 'finance/1.csv', share)).toBe(403);
      await editor.leave();
      expect(await asGuest(space, 'finance/1.csv', share)).toBe(403);
    });

    it('nor in the address of a page, where the name of the space does not matter', async () => {
      const space = await newSpace();
      const { id, page, share } = await handout(space);
      const pdf = await kit.upload(owner, space, 'file', 'contract.pdf', '%PDF-1.7 CONTRACT');
      await kit.typeAsGuest(id, share, `[x](/s/teh/p/${pdf.id})`);
      expect(await asGuest(space, pdf.path, share)).toBe(403);
      await until('the guest is gone', async () => !(await guestMark(id)));
      await kit.write(member, page, `[x](/s/the/p/${pdf.id})`);
      expect(await asGuest(space, pdf.path, share)).toBe(403);
      // Their own link works, once that of the guest is out.
      await kit.write(member, page, 'Without.');
      await kit.write(member, page, `[x](/s/${space}/p/${pdf.id})`);
      expect(await asGuest(space, pdf.path, share)).toBe(200);
    });

    it('nor in a bare address of the site, in code', async () => {
      vi.stubEnv('PUBLIC_URL', 'https://wiki.example.com');
      try {
        const space = await newSpace();
        const { id, page, share } = await handout(space);
        const pdf = await kit.upload(owner, space, 'file', 'contract.pdf', '%PDF-1.7 CONTRACT');
        const address = `https://wiki.example.com/s/${space}/p/${pdf.id}`;
        await kit.typeAsGuest(id, share, `\`${address}\``);
        await until('the guest is gone', async () => !(await guestMark(id)));
        await kit.write(member, page, `See ${address} for it.`);
        expect(await asGuest(space, pdf.path, share)).toBe(403);
        await kit.write(member, page, 'Without.');
        await kit.write(member, page, `See ${address} for it.`);
        expect(await asGuest(space, pdf.path, share)).toBe(200);
      } finally {
        vi.unstubAllEnvs();
      }
    });

    it('nor when the page moves between the two steps', async () => {
      const space = await newSpace();
      await kit.ok(owner, 'PATCH', `/api/spaces/${space}/scan-settings`, { lightFootprint: true });
      await kit.arrive(space, { 'handout.md': 'Text.\n', 'finance/src=1.csv': 'SECRET', 'finance/other.csv': 'OTHER' });
      const id = (await storage.getEntryIdByExactPath(space, 'handout.md'))!;
      const share = await kit.share(owner, id, 'edit');
      await kit.page(owner, space, 'Drafts');
      const guest = await kit.join(id, { share });
      // A name that holds the beginning of a link itself is not seen whole while it is hidden.
      await guest.replace('Text.', '---\nx: "![b](finance/other.csv)"\ny: |\n  ```\n---\n![[src=1.csv]]\n');
      await guest.save();
      await guest.replace('  ```\n', '');
      await kit.ok(owner, 'POST', `/api/pages/${id}/move`, { toParentPath: 'drafts' });
      expect(guest.doc.getText('content').toString()).toContain('../finance/other.csv');
      await guest.save();
      expect(await asGuest(space, 'finance/src=1.csv', share)).toBe(403);
      expect(await asGuest(space, 'finance/other.csv', share)).toBe(403);
      await guest.leave();
    });

    it('nor in a table, in the answer between two answers of a guest', async () => {
      const space = await newSpace();
      const { form, table, shareToken, view } = await publicForm(space);
      await kit.arrive(space, { 'finance/secret.csv': 'SECRET' });
      const answer = (note: string) => kit.ok(undefined, 'POST', `/api/forms/${form}/submit`, { shareToken, values: { note } });
      await answer('[x](<a');
      const { rowId } = await kit.ok(member, 'POST', `/api/forms/${form}/submit`, { values: { note: TEXT } });
      await answer('/../finance/secret.csv>)');
      expect(await asGuest(space, 'finance/secret.csv', view)).toBe(403);
      await kit.ok(member, 'PATCH', `/api/tables/${table}/rows/${rowId}`, { values: { note: TEXT.replace('teh', 'the') } });
      expect(await fs.readFile((await storage.requireEntry(table)).absPath, 'utf8')).toContain('met the supplier');
      expect(await asGuest(space, 'finance/secret.csv', view)).toBe(403);
    });

    it('nor in the answer of a guest itself', async () => {
      const space = await newSpace();
      const { form, table, shareToken, view } = await publicForm(space);
      await kit.arrive(space, { 'finance/secret.csv': 'SECRET' });
      const { rowId } = await kit.ok(undefined, 'POST', `/api/forms/${form}/submit`, { shareToken, values: { note: "href='finance/secret.csv#suppliers" } });
      expect(await asGuest(space, 'finance/secret.csv', view)).toBe(403);
      await kit.ok(member, 'PATCH', `/api/tables/${table}/rows/${rowId}`, { values: { note: "href='finance/secret.csv#supplier's" } });
      expect(await asGuest(space, 'finance/secret.csv', view)).toBe(403);
      await kit.ok(member, 'PATCH', `/api/tables/${table}/rows/${rowId}`, { values: { note: "<a href='finance/secret.csv#supplier's >x</a> <a href='finance/secret.csv#supplier' >x</a>" } });
      expect(await asGuest(space, 'finance/secret.csv', view)).toBe(403);
      await kit.ok(member, 'PATCH', `/api/tables/${table}/rows/${rowId}`, { values: { note: '[x](the/../finance/secret.csv)' } });
      expect(await asGuest(space, 'finance/secret.csv', view)).toBe(403);
      const long = `[x](${'./'.repeat(600)}finance/secret.csv)`;
      const { rowId: other } = await kit.ok(undefined, 'POST', `/api/forms/${form}/submit`, { shareToken, values: { note: `\`${long}\`` } });
      await kit.ok(member, 'PATCH', `/api/tables/${table}/rows/${other}`, { values: { note: long } });
      expect(await asGuest(space, 'finance/secret.csv', view)).toBe(403);
    });

    it('while the links of the member go on to work in a table', async () => {
      const space = await newSpace();
      const { form, table, shareToken, view } = await publicForm(space);
      await kit.arrive(space, { 'img/my plan.png': 'PLAN', 'img/late plan.png': 'LATE' });
      await kit.ok(member, 'POST', `/api/tables/${table}/rows`, { rows: [{ note: '![x](<img/my plan.png>)' }] });
      expect(await asGuest(space, 'img/my%20plan.png', view)).toBe(200);
      await kit.ok(undefined, 'POST', `/api/forms/${form}/submit`, { shareToken, values: { note: 'Hello' } });
      await kit.ok(member, 'POST', `/api/tables/${table}/rows`, { rows: [{ note: '![x](<img/late plan.png>)' }] });
      expect([await asGuest(space, 'img/my%20plan.png', view), await asGuest(space, 'img/late%20plan.png', view)]).toEqual([200, 200]);
    });

    it('while the links of the member go on to work', async () => {
      const space = await newSpace();
      const { id, page, share } = await handout(space);
      await kit.arrive(space, { 'img/my plan.png': 'PLAN', 'img/chart.png': 'CHART' });
      await kit.typeAsGuest(id, share, 'Hello.');
      await until('the guest is gone', async () => !(await guestMark(id)));
      await kit.write(member, page, '![a](<img/my plan.png>)\n\n<img src="img/chart.png">');
      expect([await asGuest(space, 'img/my%20plan.png', share), await asGuest(space, 'img/chart.png', share)]).toEqual([200, 200]);
    });
  });

  it('a text the parser fails on is saved, and opens nothing until it can be read', async () => {
    const space = await newSpace();
    const { id, page, share } = await handout(space);
    await kit.arrive(space, { 'img/diagram.png': 'DIAGRAM', 'finance/secret.csv': 'SECRET', 'finance/other.csv': 'OTHER' });
    await kit.write(member, page, '![x](img/diagram.png)');
    vi.spyOn(console, 'error').mockImplementation(() => undefined);
    try {
      await kit.typeAsGuest(id, share, `[y](finance/secret.csv)\n\n${'>'.repeat(9000)}`);
      await until('the guest is gone', async () => !(await guestMark(id)));
      const answers = async () => [await asGuest(space, 'finance/secret.csv', share), await asGuest(space, 'finance/other.csv', share), await asMember(space, 'img/diagram.png')];
      expect(await answers()).toEqual([403, 403, 200]);
      expect(await asGuest(space, 'img/diagram.png', share)).toBe(403); // what is whose is not known now
      const { markdown } = await kit.ok(member, 'GET', `/api/pages/${id}`);
      await kit.ok(member, 'PUT', `/api/pages/${id}`, { markdown: `${markdown}\n\nReviewed.\n` });
      expect(await fs.readFile((await storage.requireEntry(id)).absPath, 'utf8')).toContain('Reviewed.');
      expect(await answers()).toEqual([403, 403, 200]);
      // Once it can be read, what it linked to then is nobody's word but the guest's, until a member puts it back.
      await kit.ok(member, 'PUT', `/api/pages/${id}`, { markdown: `${markdown.replace(/>{9000}/, '')}\n\nReviewed.\n` });
      expect(await query("SELECT 1 FROM page_guest_links WHERE page_id = $1 AND link = '!'", [id])).toEqual([]);
      expect([...(await answers()), await asGuest(space, 'img/diagram.png', share)]).toEqual([403, 403, 200, 403]);
      await kit.write(member, page, 'Without.');
      await kit.write(member, page, '![x](img/diagram.png)');
      expect([...(await answers()), await asGuest(space, 'img/diagram.png', share)]).toEqual([403, 403, 200, 200]);
      // The same when it is a guest who takes it out.
      const guest = await kit.join(id, { share });
      await guest.type('>'.repeat(9000));
      await guest.save();
      expect(await asGuest(space, 'img/diagram.png', share)).toBe(403);
      await guest.replace('>'.repeat(9000), '![[other.csv]]');
      await guest.save();
      expect([...(await answers()), await asGuest(space, 'img/diagram.png', share)]).toEqual([403, 403, 200, 403]);
      await guest.leave();
    } finally {
      vi.restoreAllMocks();
    }
  });

  it('a link that was in code when a guest wrote opens nothing until a member takes it out and puts it back', async () => {
    const space = await newSpace();
    const { id, page, share } = await handout(space);
    await kit.arrive(space, { 'img/diagram.png': 'PNG' });
    await kit.write(member, page, 'See `![[diagram.png]]`.');
    await kit.typeAsGuest(id, share, 'Thanks.');
    await until('the guest is gone', async () => !(await guestMark(id)));
    await kit.write(member, page, 'See ![[diagram.png]].');
    expect(await asGuest(space, 'img/diagram.png', share)).toBe(403);
    await kit.write(member, page, 'Without.');
    await kit.write(member, page, 'See ![[diagram.png]].');
    expect(await asGuest(space, 'img/diagram.png', share)).toBe(200);
  });

  describe('a text the parser fails on does not cover for what the guest uncovers', () => {
    const DEEP = '>'.repeat(9000);
    const HIDDEN: Array<[string, string]> = [
      ['`[[secret.csv]]`', '[[secret.csv]]'],
      ['`[x](secret.csv)`', '[x](secret.csv)'],
      ['%%[[secret.csv]]%%', '[[secret.csv]]'],
    ];
    /** A page of a member that has `hidden`, and what a guest and a visitor get of the file. */
    async function hiding(hidden: string) {
      const space = await newSpace();
      const { id, page, share } = await handout(space);
      await kit.arrive(space, { 'finance/secret.csv': 'SECRET' });
      await kit.write(member, page, `See ${hidden} for the syntax.`);
      await kit.publish(space);
      const answers = async () => [await asGuest(space, 'finance/secret.csv', share), (await kit.file(undefined, space, 'finance/secret.csv')).status];
      return { space, id, page, share, answers };
    }
    beforeEach(() => void vi.spyOn(console, 'error').mockImplementation(() => undefined));
    afterEach(() => void vi.restoreAllMocks());

    it.each(HIDDEN)('%s, by the guest in the save that mends the text', async (hidden, bare) => {
      const { id, share, answers } = await hiding(hidden);
      const guest = await kit.join(id, { share });
      await guest.type(DEEP);
      await guest.save();
      expect(await answers()).toEqual([403, 403]);
      const text = guest.doc.getText('content').toString();
      await guest.replace(text, text.replace(DEEP, '').replace(hidden, bare));
      await guest.save();
      expect(await answers()).toEqual([403, 403]);
      await guest.leave();
      expect(await answers()).toEqual([403, 403]);
    });

    it.each(HIDDEN)('%s, in the save that breaks the text, which a member mends', async (hidden, bare) => {
      const { id, page, share, answers } = await hiding(hidden);
      const guest = await kit.join(id, { share });
      const text = guest.doc.getText('content').toString();
      await guest.replace(text, `${text.replace(hidden, bare)}\n\n${DEEP}`);
      await guest.save();
      await guest.leave();
      await until('the guest is gone', async () => !(await guestMark(id)));
      await kit.write(member, page, `See ${bare} for the syntax.`);
      expect(await answers()).toEqual([403, 403]);
    });

    it('nor does a parser that reads the same text the next time', async () => {
      const { id, share, answers } = await hiding('`[[secret.csv]]`');
      const guest = await kit.join(id, { share });
      const text = guest.doc.getText('content').toString();
      const broken = vi.spyOn(parse, 'parsePageMetaAsync').mockRejectedValue(new RangeError('Maximum call stack size exceeded (test)'));
      await guest.replace(text, text.replaceAll('`', ''));
      await guest.save();
      broken.mockRestore();
      await guest.type('Bye.');
      await guest.save();
      expect(await answers()).toEqual([403, 403]);
      await guest.leave();
    });

    it('nor when only the reading of the next scan fails', async () => {
      const space = await newSpace();
      await kit.ok(owner, 'PATCH', `/api/spaces/${space}/scan-settings`, { lightFootprint: true });
      await kit.arrive(space, { 'handout.md': 'Text.\n', 'finance/src=1.csv': 'SECRET' });
      const id = (await storage.getEntryIdByExactPath(space, 'handout.md'))!;
      const share = await kit.share(owner, id, 'edit');
      const guest = await kit.join(id, { share });
      const read = parse.parsePageMetaAsync;
      vi.spyOn(parse, 'parsePageMetaAsync').mockImplementation((text, ...rest) =>
        !text.startsWith('![[src') ? read(text, ...rest) : Promise.reject(new RangeError('Maximum call stack size exceeded (test)')));
      await guest.replace('Text.', '---\nx: |\n  ```\n---\n![[src=1.csv]]');
      await guest.save();
      expect(await query("SELECT 1 FROM page_guest_links WHERE page_id = $1 AND link = '!'", [id])).toHaveLength(1);
      await guest.leave();
    });

    it('nor does a page whose row is gone while its share link is read', async () => {
      const { space, id, share } = await hiding('nothing');
      await kit.typeAsGuest(id, share, `[x](/files/${space}/finance/secret.csv)`);
      const scope = (await resolveShareScope(share))!;
      const entry = scope.collected.pages[0].entry;
      const refs = () => pageReferences(entry, linkTargetsOf(space), true);
      expect([...(await refs())]).toEqual([]);
      await query('DELETE FROM pages_index WHERE id = $1', [id]);
      expect([...(await refs())]).toEqual([]);
      await storage.scanSpace(space);
    });

    it('nor when its links follow a move', async () => {
      const { space, id, share } = await hiding('`[x](finance/secret.csv)`');
      await kit.page(owner, space, 'Drafts');
      const guest = await kit.join(id, { share });
      const text = guest.doc.getText('content').toString();
      const broken = vi.spyOn(parse, 'parsePageMetaAsync').mockRejectedValue(new RangeError('Maximum call stack size exceeded (test)'));
      await guest.replace(text, text.replaceAll('`', ''));
      await guest.save();
      broken.mockRestore();
      await kit.ok(owner, 'POST', `/api/pages/${id}/move`, { toParentPath: 'drafts' });
      expect(guest.doc.getText('content').toString()).toContain('](../finance/secret.csv)');
      expect(await asGuest(space, 'finance/secret.csv', share)).toBe(403);
      await guest.leave();
    });
  });

  it('a text of nothing but beginnings of links is noted in one pass', async () => {
    const { id } = await handout(await newSpace());
    await guestArrives(id);
    try {
      const page = { id, kind: 'doc' };
      const SIZE = 400_000;
      const time = async (text: string) => {
        let best = Infinity;
        for (let run = 0; run < 3; run++) {
          const start = performance.now();
          await noteGuestLinks(page, 'Text.', `\`\`\`\n${text}\n\`\`\``);
          best = Math.min(best, performance.now() - start);
        }
        return best;
      };
      await time('word '.repeat(SIZE / 5));
      const plain = await time('word '.repeat(SIZE / 5));
      const parts = ['[a](', '[a](<', '[[', ']:', 'href=" ', "'src=a", 'https://a'].map((part): [string, string] => [part, part.repeat(SIZE / part.length)]);
      // All different, so that none of them is known from the one before.
      parts.push(['[a](x1[a](x2', Array.from({ length: SIZE / 10 }, (_, i) => `[a](x${i}`).join('')]);
      for (const [name, text] of parts) {
        const ms = await time(text);
        // The parser took 46 s for the first of them.
        expect(ms, `${name}: ${ms.toFixed(0)} ms, plain text: ${plain.toFixed(0)} ms`).toBeLessThan(Math.max(2500, plain * 12));
      }
    } finally {
      await guestLeaves(id, async () => true);
    }
  });

  it('a name in decomposed Unicode is closed in the links, copies and lists too', async () => {
    const space = await newSpace();
    const { id, share } = await handout(space);
    const name = 'r\u00e9sum\u00e9.csv'.normalize('NFD');
    const payroll = await kit.page(owner, space, 'Payroll', `[x](finance/q3/${name})`);
    await kit.restrict(owner, payroll.id);
    await arriveByGit(space, { [`finance/q3/${name}`]: 'RESUME' });
    await kit.typeAsGuest(id, share, `![[${name}]]`);
    await kit.publish(space);
    expect(await asGuest(space, encodeURI(`finance/q3/${name}`), share)).toBe(403);
    expect(await asMember(space, encodeURI(`finance/q3/${name}`))).toBe(404);
    for (const answer of [
      await kit.ok(undefined, 'GET', `/api/public/spaces/${space}/pages/${id}/links`),
      await kit.ok(member, 'GET', `/api/pages/${id}/meta`),
      await kit.mcp(member, 'get_page_metadata', { id }),
    ]) {
      expect(answer.links.map((l: any) => [l.kind, l.targetPath])).toEqual([['unresolved', name]]);
    }
    expect((await kit.ok(member, 'GET', `/api/spaces/${space}/graph?files=1`)).nodes.filter((n: any) => n.kind === 'file')).toEqual([]);
    expect((await kit.call(undefined, 'GET', `/share/${share}.md`)).text).not.toContain('q3');
    expect((await kit.call(member, 'GET', `/api/pages/${id}/export.md`)).text).not.toContain('q3');
    expect(await kit.listed(member, space)).toEqual([]);
    expect([...(await leftBehind(space))]).toEqual([`finance/q3/${name}`]);
  });

  it.each([
    ['the links of a guest', false],
    ['what a killed process left of a guest', true],
  ])('a last save that cannot note %s does not write it', async (_what, killed) => {
    const space = await newSpace();
    const { id, share } = await handout(space);
    await kit.arrive(space, { 'finance/forecast.csv': 'FORECAST' });
    // Such a process leaves the mark, and the text in the snapshot; whoever opens the room next brings it to the file.
    if (killed) await query("INSERT INTO page_guest_links (page_id, link) VALUES ($1, '')", [id]);
    const guest = await kit.join(id, killed ? { who: member } : { share });
    await guest.type('![[forecast.csv]]');
    const cut = async () => {
      throw new Error('database cut (test)');
    };
    vi.spyOn(db, 'query').mockImplementation(cut as never);
    vi.spyOn(db, 'queryOne').mockImplementation(cut as never);
    vi.spyOn(console, 'error').mockImplementation(() => undefined);
    try {
      await guest.leave();
      await until('the room is closed', () => !collab.isDocLive(id));
    } finally {
      vi.restoreAllMocks();
    }
    const file = async () => fs.readFile((await storage.requireEntry(id)).absPath, 'utf8');
    expect(await file()).not.toContain('forecast');
    // Nothing is lost: the text is saved, and noted, once the database is back.
    await collab.retryKeptStates();
    expect(await file()).toContain('forecast');
    expect(await asGuest(space, 'finance/forecast.csv', share)).toBe(403);
  });

  it('a file without an owner that a guest named, with the bytes of a closed one, stays out of Git', async () => {
    const space = await newSpace();
    const { id, page, share } = await handout(space);
    const payroll = await kit.page(owner, space, 'Payroll');
    await kit.restrict(owner, payroll.id);
    await kit.upload(owner, space, 'assets', 'plan.png', 'SAME BYTES', payroll.id);
    await kit.arrive(space, { 'img/alias.png': 'SAME BYTES' });
    expect((await filesForGit(space)).hold).toContain('img/alias.png');
    await kit.typeAsGuest(id, share, '![x](img/alias.png)');
    expect((await filesForGit(space)).hold).toContain('img/alias.png');
    // A member who shows it on an open page lets it go, as before.
    await kit.write(member, page, 'Without a picture.');
    await until('the guest is gone', async () => !(await guestMark(id)));
    await kit.write(member, page, '![x](img/alias.png)');
    expect((await filesForGit(space)).hold).not.toContain('img/alias.png');
  });

  it('links that follow a rename or a move stay whose they were, also while a guest is there', async () => {
    const space = await newSpace();
    const { id, page, share } = await handout(space);
    const [open, closed] = [await kit.upload(owner, space, 'file', 'open.pdf', '%PDF-1.7 OPEN'), await kit.upload(owner, space, 'file', 'contract.pdf', '%PDF-1.7 CONTRACT')];
    await kit.arrive(space, { 'img/open.png': 'OPEN', 'img/secret.png': 'SECRET' });
    await kit.write(member, page, '[a](open.pdf) ![b](img/open.png)');
    const guest = await kit.join(id, { share });
    await guest.type('[e](img/../open.pdf)'); // becomes the same link as the member's
    await guest.save();
    await guest.type('[c](contract.pdf) ![d](img/secret.png)');
    const answers = async (...rels: string[]) => Promise.all(rels.map((rel) => asGuest(space, rel, share)));
    await kit.ok(owner, 'POST', `/api/pages/${open.id}/slug`, { slug: 'offer' });
    await kit.ok(owner, 'POST', `/api/pages/${closed.id}/slug`, { slug: 'deal' });
    expect(await answers('offer.pdf', 'img/open.png', 'deal.pdf', 'img/secret.png')).toEqual([200, 200, 403, 403]);
    await kit.page(owner, space, 'Drafts');
    await kit.ok(owner, 'POST', `/api/pages/${id}/move`, { toParentPath: 'drafts' });
    expect((await kit.ok(owner, 'GET', `/api/pages/${id}`)).markdown).toContain('](../img/secret.png)');
    expect(await answers('offer.pdf', 'img/open.png', 'deal.pdf', 'img/secret.png')).toEqual([200, 200, 403, 403]);
    await guest.leave();
    await until('the guest is gone', async () => !(await guestMark(id)));
    await kit.ok(owner, 'POST', `/api/pages/${id}/move`, { toParentPath: '' });
    expect(await answers('offer.pdf', 'img/open.png', 'deal.pdf', 'img/secret.png')).toEqual([200, 200, 403, 403]);
  });

  it('a link in a comment that follows a move stays the guest\'s when a member uncovers it', async () => {
    const space = await newSpace();
    const { id, page, share } = await handout(space);
    await kit.arrive(space, { 'finance/secret.csv': 'SECRET' });
    await kit.page(owner, space, 'Drafts');
    await kit.typeAsGuest(id, share, '<!-- [x](finance/secret.csv) -->');
    await until('the guest is gone', async () => !(await guestMark(id)));
    await kit.ok(owner, 'POST', `/api/pages/${id}/move`, { toParentPath: 'drafts' });
    const { markdown } = await kit.ok(owner, 'GET', `/api/pages/${id}`);
    expect(markdown).toContain('<!-- [x](../finance/secret.csv) -->');
    await kit.ok(member, 'PUT', `/api/pages/${page.id}`, { markdown: markdown.replace('<!-- ', '').replace(' -->', '') });
    expect(await asGuest(space, 'finance/secret.csv', share)).toBe(403);
  });

  it.each([
    ['breaks one picture and mends another', '![b](<finance/my plan.png>) and ![c](drafts/<finance/my plan.png>)', '[x](finance/secret.csv)'],
    ['shortens a path that begins like a link of the member', '![a](img/open.png) and more', '[x](img/open.png>/../../finance/secret.csv?>)'],
  ])('a move that %s does not give a guest\'s link to the member', async (_what, text, link) => {
    const space = await newSpace();
    const { id, page, share } = await handout(space);
    await kit.arrive(space, { 'finance/my plan.png': 'PLAN', 'img/open.png': 'OPEN', 'finance/secret.csv': 'SECRET' });
    await kit.page(owner, space, 'Drafts');
    await kit.write(member, page, text);
    const guest = await kit.join(id, { share });
    await guest.replace(' and ', ` ${link} `);
    await guest.save();
    expect(await asGuest(space, 'finance/secret.csv', share)).toBe(403);
    await guest.leave();
    await kit.ok(owner, 'POST', `/api/pages/${id}/move`, { toParentPath: 'drafts' });
    expect((await kit.ok(owner, 'GET', `/api/pages/${id}`)).markdown).toContain('[x](../finance/secret.csv');
    expect(await asGuest(space, 'finance/secret.csv', share)).toBe(403);
  });

  it('a move between folders whose names look like the beginning of a link works, and opens nothing of a guest', async () => {
    const space = await newSpace();
    await kit.arrive(space, { '[[/handout.md': '[a](../src=a/open.csv)\n', '[[/local.csv': 'LOCAL', 'src=a/sub/index.md': '# Sub\n', 'src=a/open.csv': 'OPEN', 'held.csv': 'HELD' });
    const id = (await storage.getEntryIdByExactPath(space, '[[/handout.md'))!;
    const share = await kit.share(owner, id, 'edit');
    const answers = async () => [await asGuest(space, encodeURI('[[/local.csv'), share), await asGuest(space, 'held.csv', share)];
    await kit.typeAsGuest(id, share, `[b](local.csv)\n\n[g](/files/${space}/held.csv)`);
    await until('the guest is gone', async () => !(await guestMark(id)));
    expect(await answers()).toEqual([403, 403]);
    // As many beginnings as before, but `src=` is gone and `[[` is new.
    await kit.ok(owner, 'POST', `/api/pages/${id}/move`, { toParentPath: 'src=a/sub' });
    const { markdown } = await kit.ok(owner, 'GET', `/api/pages/${id}`);
    expect(markdown).toContain('[a](../open.csv)');
    expect(markdown).toContain('[b](../../[[/local.csv)');
    expect(await answers()).toEqual([403, 403]);
  });

  it('a move while a guest is there tells what they typed since the last save from what a member wrote', async () => {
    const space = await newSpace();
    const { id, page, share } = await handout(space);
    await kit.arrive(space, { 'img/open.png': 'OPEN', 'finance/secret.csv': 'SECRET' });
    await kit.page(owner, space, 'Drafts');
    await kit.write(member, page, '![a](img/open.png?v=2)');
    const guest = await kit.join(id, { share });
    await guest.type('[x](finance/secret.csv)');
    await kit.ok(owner, 'POST', `/api/pages/${id}/move`, { toParentPath: 'drafts' });
    await guest.save();
    expect(guest.doc.getText('content').toString()).toContain('[x](../finance/secret.csv)');
    await guest.leave();
    await until('the guest is gone', async () => !(await guestMark(id)));
    expect([await asGuest(space, 'img/open.png', share), await asGuest(space, 'finance/secret.csv', share)]).toEqual([200, 403]);
  });

  it('the links of a member stay theirs when a move leaves one of them broken', async () => {
    const space = await newSpace();
    const { id, page, share } = await handout(space);
    await kit.arrive(space, { 'finance/my plan.png': 'PLAN', 'img/open.png': 'OPEN', 'finance/secret.csv': 'SECRET' });
    await kit.page(owner, space, 'Drafts');
    await kit.write(member, page, '![b](<finance/my plan.png>) ![a](img/open.png)');
    await kit.typeAsGuest(id, share, 'Thanks. <!-- [x](finance/secret.csv) -->');
    await until('the guest is gone', async () => !(await guestMark(id)));
    expect(await asGuest(space, 'img/open.png', share)).toBe(200);
    await kit.ok(owner, 'POST', `/api/pages/${id}/move`, { toParentPath: 'drafts' });
    expect(await asGuest(space, 'img/open.png', share)).toBe(200);
    // Also while a guest is there again, who has not touched it.
    await kit.typeAsGuest(id, share, 'Bye.');
    expect(await asGuest(space, 'img/open.png', share)).toBe(200);
    const { markdown } = await kit.ok(owner, 'GET', `/api/pages/${id}`);
    await kit.ok(member, 'PUT', `/api/pages/${id}`, { markdown: markdown.replace('<!-- ', '').replace(' -->', '') });
    expect(await asGuest(space, 'finance/secret.csv', share)).toBe(403);
    expect(await asGuest(space, 'img/open.png', share)).toBe(200);
  });

  it('a name the guest typed on a restricted page takes the file from nobody', async () => {
    const space = await newSpace();
    const { id, share } = await handout(space);
    await kit.restrict(owner, id);
    await arriveByGit(space, { 'img/diagram.png': 'DIAGRAM' });
    await kit.typeAsGuest(id, share, '![x](img/diagram.png)');
    expect(await asMember(space, 'img/diagram.png')).toBe(200);
    expect([...(await leftBehind(space))]).toEqual([]);
  });

  it('the mark of a guest stays when what they wrote could not be saved, or another guest is there', async () => {
    const { id } = await handout(await newSpace());
    await guestArrives(id);
    await guestArrives(id);
    await guestLeaves(id, async () => true);
    expect(await guestMark(id)).toBe(true);
    await guestLeaves(id, async () => false);
    expect(await guestMark(id)).toBe(true);
    await guestArrives(id);
    await guestLeaves(id, async () => true);
    expect(await guestMark(id)).toBe(false);
  });

  describe('what a member wrote opens as before', () => {
    it('a link from before the guest came, also when the guest writes it again', async () => {
      const space = await newSpace();
      const { id, page, share } = await handout(space);
      await kit.arrive(space, { 'img/diagram.png': 'DIAGRAM' });
      await kit.write(member, page, '![x](img/diagram.png)');
      const guest = await kit.join(id, { share });
      await guest.type('![[diagram.png]]');
      await guest.save();
      expect(await asGuest(space, 'img/diagram.png', share)).toBe(200);
      await guest.leave();
      expect(await asGuest(space, 'img/diagram.png', share)).toBe(200);
      expect((await kit.ok(undefined, 'GET', `/api/share/${share}/links`)).links.map((l: any) => l.targetPath)).toContain('img/diagram.png');
    });

    it('an address in the front matter of a file that Folio adds none to', async () => {
      const space = await newSpace();
      await kit.ok(owner, 'PATCH', `/api/spaces/${space}/scan-settings`, { lightFootprint: true });
      await kit.arrive(space, { 'handout.md': `---\nplan: /files/${space}/img/plan.png\n---\nText.\n`, 'img/plan.png': 'PNG' });
      const id = (await storage.getEntryIdByExactPath(space, 'handout.md'))!;
      const share = await kit.share(owner, id, 'edit');
      await kit.typeAsGuest(id, share, 'Thanks.');
      expect(await asGuest(space, 'img/plan.png', share)).toBe(200);
    });

    it('a picture uploaded to the page while the guest is there, at once', async () => {
      const space = await newSpace();
      const { id, share } = await handout(space);
      const guest = await kit.join(id, { share });
      const { path: rel } = await kit.upload(member, space, 'assets', 'photo.png', 'PHOTO', id);
      const editor = await kit.join(id, { who: member });
      await editor.type(`![x](/files/${space}/${rel})`);
      expect(await asGuest(space, rel, share)).toBe(200);
      await editor.leave();
      await guest.leave();
    });

    it('a link added after the guest left, and one the guest wrote once it was taken out and put back', async () => {
      const space = await newSpace();
      const { id, page, share } = await handout(space);
      await kit.arrive(space, { 'img/diagram.png': 'DIAGRAM', 'img/chart.png': 'CHART' });
      await kit.typeAsGuest(id, share, '![x](img/diagram.png)');
      await until('the guest is gone', async () => !(await guestMark(id)));
      await kit.write(member, page, '![x](img/diagram.png) ![y](img/chart.png)');
      expect(await asGuest(space, 'img/chart.png', share)).toBe(200);
      expect(await asGuest(space, 'img/diagram.png', share)).toBe(403);
      await kit.write(member, page, 'Without pictures.');
      await kit.write(member, page, '![x](img/diagram.png)');
      expect(await asGuest(space, 'img/diagram.png', share)).toBe(200);
    });
  });
});
