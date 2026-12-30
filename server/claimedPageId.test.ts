/**
 * Two files that claim the id of one restricted page (storage.ts refusedTwin, page_access_left): when it cannot be told
 * which one is the page, both are restricted; such a restriction does not close other pages, and an administrator can
 * lift it. Real PG, files and routes.
 */
import * as fs from 'node:fs/promises';
import * as path from 'node:path';
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import { notClosedSql } from './access/roleSql.js';
import * as authStore from './auth/store.js';
import { query } from './db/pool.js';
import { requireUnindexedFileAccess } from './fileAccess.js';
import * as git from './git.js';
import { STALE_LOCK_AGE_MS } from './gitLocks.js';
import { restrictedPlanFor } from './gitRestricted.js';
import { routeKit, type Person } from './routeTestKit.js';
import * as storage from './storage.js';
import * as trash from './trash/service.js';

describe('two files with the id of a restricted page', { timeout: 60_000 }, () => {
  let k: Awaited<ReturnType<typeof routeKit>>;
  let owner: Person;
  let admin: Person;
  let member: Person;
  /** An administrator of the instance, no member of any space. */
  let root: Person;
  let seq = 0;

  beforeAll(async () => {
    k = await routeKit();
    [owner, admin, member] = [await k.person('owner'), await k.person('admin'), await k.person('member')];
    root = await k.person('root');
    await query('UPDATE users SET is_admin = true WHERE id = $1', [root.user.id]);
  }, 60_000);
  afterEach(() => void vi.restoreAllMocks());
  afterAll(() => k.close());

  const abs = (space: string, rel: string) => path.join(storage.getSpaceDir(space), rel);
  async function put(space: string, rel: string, content: string): Promise<void> {
    await fs.mkdir(path.dirname(abs(space, rel)), { recursive: true });
    await fs.writeFile(abs(space, rel), content);
  }
  async function mv(from: [string, string], to: [string, string]): Promise<void> {
    await fs.mkdir(path.dirname(abs(...to)), { recursive: true });
    await fs.rename(abs(...from), abs(...to));
  }
  const idAt = async (space: string, rel: string) => (await query<{ id: string }>('SELECT id FROM pages_index WHERE space_slug = $1 AND path = $2', [space, rel]))[0]?.id;
  /** What the member can read of the space. */
  const open = async (space: string) =>
    (await query<{ path: string }>(`SELECT p.path FROM pages_index p WHERE p.space_slug = $2 AND ${notClosedSql('p.id', { user: '$1', space: '$2' })} ORDER BY p.path`, [member.user.id, space])).map((r) => r.path);
  const claiming = (id: string) => `---\nid: ${id}\n---\n# Incoming\n`;
  const traces = async (id: string) => (await query<{ space_slug: string }>('SELECT space_slug FROM page_access_left WHERE page_id = $1 ORDER BY space_slug', [id])).map((r) => r.space_slug);
  async function newSpace(): Promise<string> {
    const { slug } = await storage.createSpace(`Claimed ${Date.now()} ${++seq}`, admin.user.id);
    await k.adopt(slug, admin, [owner, member]);
    return slug;
  }
  /** `plans.md` of `owner`, restricted, as the index has it. */
  async function plans() {
    const space = await newSpace();
    const { id } = await k.page(owner, space, 'Plans', { markdown: '# Plans\n\nSecret.\n' });
    await storage.scanSpace(space);
    await k.restrict(owner, id);
    return { space, id };
  }

  describe('in its own space', () => {
    it.each([
      ['a dot folder, as it was', '.trash/plans.md', 'back.md', 'incoming.md', false],
      ['a dot folder, and is changed there', '.trash/plans.md', 'back.md', 'incoming.md', true],
      ['a dot folder, and the other file takes its place', '.trash/plans.md', 'back.md', 'plans.md', false],
      ['a scan-ignored folder', 'drafts/plans.md', 'back.md', 'incoming.md', false],
    ])('the file goes to %s, another one arrives with its id, and it comes back: both are restricted', async (_name, away, back, incoming, edited) => {
      const { space, id } = await plans();
      if (away.startsWith('drafts')) await query("UPDATE spaces SET scan_ignore = '{drafts}' WHERE slug = $1", [space]);
      await mv([space, 'plans.md'], [space, away]);
      await storage.scanSpace(space);
      await put(space, incoming, claiming(id));
      await storage.scanSpace(space);
      expect(await open(space)).toEqual(['index.md']);
      if (edited) await fs.appendFile(abs(space, away), 'more\n');
      await mv([space, away], [space, back]);
      await storage.scanSpace(space);
      expect(await idAt(space, back)).toBeDefined();
      expect(await open(space)).toEqual(['index.md']);
      // Whoever may read it stays the owner of the restriction.
      expect((await k.call(owner, 'GET', `/api/pages/${await idAt(space, back)}`)).status).toBe(200);
    });

    it('the file is renamed on disk, and a scan of the other file alone comes first: both are restricted', async () => {
      const { space, id } = await plans();
      await mv([space, 'plans.md'], [space, 'budget.md']);
      await put(space, 'incoming.md', claiming(id));
      await storage.scanPaths(space, { files: ['incoming.md'] });
      await storage.scanSpace(space);
      expect(await idAt(space, 'budget.md')).toBeDefined();
      expect(await open(space)).toEqual(['index.md']);
    });

    it('a page moved by hand or in Folio is known by its file: a copy made later is just a copy', async () => {
      const { space, id } = await plans();
      await mv([space, 'plans.md'], [space, 'budget.md']);
      await storage.scanSpace(space);
      expect(await traces(id)).toEqual([]);
      await mv([space, 'budget.md'], [space, '.trash/budget.md']);
      await storage.scanSpace(space);
      await mv([space, '.trash/budget.md'], [space, 'budget.md']);
      await storage.scanSpace(space);
      // Changed on disk before Folio moves it: neither the time nor the size tells, but Folio knows.
      await fs.appendFile(abs(space, 'budget.md'), 'more\n');
      await storage.movePage(id, 'archive');
      await storage.renamePageSlug(id, 'costs');
      expect(await idAt(space, 'archive/costs.md')).toBe(id);
      expect(await traces(id)).toEqual([]);
      await put(space, 'copy.md', claiming(id));
      await storage.scanSpace(space);
      expect(await open(space)).toEqual(['copy.md', 'index.md']);
    });

    it('the page itself, known by its file, closes the folder it comes back to', async () => {
      const { space, id } = await plans();
      await put(space, 'box/a.md', '# A\n');
      await mv([space, 'plans.md'], [space, '.trash/plans.md']);
      await storage.scanSpace(space);
      await put(space, 'incoming.md', claiming(id));
      await storage.scanSpace(space);
      expect(await open(space)).toEqual(['box/a.md', 'index.md']);
      await mv([space, '.trash/plans.md'], [space, 'box/index.md']);
      await storage.scanSpace(space);
      expect(await open(space)).toEqual(['index.md']);
    });

    it('an administrator who lifts the restriction of the other file does not open the page itself', async () => {
      const { space, id } = await plans();
      await mv([space, 'plans.md'], [space, '.trash/plans.md']);
      await storage.scanSpace(space);
      await put(space, 'incoming.md', claiming(id));
      await storage.scanSpace(space);
      await k.ok(root, 'PUT', `/api/pages/${id}/access`, { visibility: 'space', grants: [] });
      expect(await open(space)).toEqual(['incoming.md', 'index.md']);
      await mv([space, '.trash/plans.md'], [space, 'back.md']);
      await storage.scanSpace(space);
      expect(await open(space)).toEqual(['incoming.md', 'index.md']);
      expect((await k.call(owner, 'GET', `/api/pages/${await idAt(space, 'back.md')}`)).status).toBe(200);
    });

    it('a new restricted page and a copy of one leave no trace', async () => {
      const { space, id } = await plans();
      const copy = await k.ok(owner, 'POST', `/api/pages/${id}/duplicate`, {});
      expect([...(await traces(id)), ...(await traces(copy.id))]).toEqual([]);
      expect(await query('SELECT 1 FROM page_access WHERE space_slug = $1 AND claimed_id IS NOT NULL', [space])).toEqual([]);
    });

    it('the id put into the index file of a folder closes that file, not the pages that were in the folder', async () => {
      const { space, id } = await plans();
      await put(space, 'handbook/a.md', '# A\n');
      await mv([space, 'plans.md'], [space, '.trash/plans.md']);
      await storage.scanSpace(space);
      await put(space, 'handbook/index.md', claiming(id));
      await storage.scanSpace(space);
      expect(await idAt(space, 'handbook/index.md')).toBe(id);
      expect(await open(space)).toEqual(['handbook/a.md', 'index.md']);
      // The page itself comes back: it has its folder again, the other file does not.
      await mv([space, '.trash/plans.md'], [space, 'plans.md']);
      await put(space, 'plans/alpha.md', '# Alpha\n');
      await storage.scanSpace(space);
      expect(await open(space)).toEqual(['handbook/a.md', 'index.md']);
    });
  });

  describe('that once left the space', () => {
    /** The page went to `other` for a file there, and its own one is away. */
    async function takenOver() {
      const { space, id } = await plans();
      const other = await newSpace();
      const file = await fs.readFile(abs(space, 'plans.md'), 'utf8');
      await fs.rm(abs(space, 'plans.md'));
      await put(other, 'taken.md', claiming(id));
      await storage.scanSpace(other);
      expect(await idAt(other, 'taken.md')).toBe(id);
      await storage.scanSpace(space);
      return { space, other, id, file };
    }

    it('the id in the index file of a folder closes neither the pages of the folder nor their files in git', async () => {
      const { space, id } = await takenOver();
      await put(space, 'handbook/a.md', '# A\n');
      await storage.scanSpace(space);
      await put(space, 'handbook/index.md', claiming(id));
      await storage.scanSpace(space);
      await put(space, 'handbook/b.md', '# B\n');
      await storage.scanSpace(space);
      expect(await open(space)).toEqual(['handbook/a.md', 'handbook/b.md', 'index.md']);
      expect((await k.call(member, 'GET', `/api/pages/${await idAt(space, 'handbook/index.md')}`)).status).toBe(404);
      const { set } = await restrictedPlanFor(space);
      expect([...set.files]).toContain('handbook/index.md');
      expect(set.prefixes.filter((prefix) => 'handbook/a.md'.startsWith(prefix))).toEqual([]);
      // Nor while the file is out of the index, nor after the trash.
      await query("UPDATE spaces SET scan_ignore = '{index.mdx}' WHERE slug = $1", [space]);
      const row = (await idAt(space, 'handbook/index.md'))!;
      await query('DELETE FROM pages_index WHERE id = $1', [row]);
      expect(await open(space)).toEqual(['handbook/a.md', 'handbook/b.md', 'index.md']);
      await requireUnindexedFileAccess(member.user, space, 'handbook/c.md');
      await storage.scanSpace(space);
      const page = (await idAt(space, 'handbook/index.md'))!;
      await storage.deletePage(page, owner.user.id, async () => {});
      expect(await open(space)).toEqual(['index.md']);
      const [item] = await query<{ id: string }>('SELECT id FROM trash_items WHERE page_id = $1', [page]);
      await trash.restoreTrashItem(admin.user, item.id, false);
      expect(await open(space)).toEqual(['handbook/a.md', 'handbook/b.md', 'index.md']);
    });

    it.each(['the owner', 'an administrator of the instance'])('such a restriction is lifted by %s, not by a member or an administrator of the space', async (who) => {
      const { space, id } = await takenOver();
      await put(space, 'incoming.md', claiming(id));
      await storage.scanSpace(space);
      const page = (await idAt(space, 'incoming.md'))!;
      const lift = (by: Person, target = page) => k.call(by, 'PUT', `/api/pages/${target}/access`, { visibility: 'space', grants: [] });
      expect((await lift(member)).status).toBe(404);
      expect(await open(space)).toEqual(['index.md']);
      expect((await lift(admin)).status).toBe(404);
      // An administrator of the instance may not lift an ordinary one, nor give this one other readers.
      expect((await k.call(root, 'PUT', `/api/pages/${page}/access`, { visibility: 'restricted', grants: [{ userId: admin.user.id, role: 'editor' }] })).status).toBe(404);
      const own = await k.page(owner, space, 'Own');
      await k.restrict(owner, own.id);
      for (const by of [admin, root]) expect((await lift(by, own.id)).status).toBe(404);
      expect(await open(space)).toEqual(['index.md']);
      const by = who === 'the owner' ? owner : root;
      expect((await lift(by)).status).toBe(200);
      // The audit row is written after the answer.
      await vi.waitFor(async () => {
        const [entry] = await query<{ actor_id: string; meta: Record<string, unknown> }>("SELECT actor_id, meta FROM audit_log WHERE action = 'page.access' AND target = $1 AND actor_id = $2", [page, by.user.id]);
        expect(entry).toMatchObject({ meta: { visibility: 'space', ...(by === root ? { reason: 'claimed page id' } : {}) } });
      });
      expect(await open(space)).toEqual(['incoming.md', 'index.md']);
      await fs.appendFile(abs(space, 'incoming.md'), 'more\n');
      await storage.scanSpace(space);
      expect(await open(space)).toEqual(['incoming.md', 'index.md']);
      // It says nothing about the page itself, which may still come back.
      expect(await traces(id)).toEqual([space]);
    });

    describe('an administrator of a space cannot open the page itself', () => {
      const lift = (by: Person, page: string) => k.call(by, 'PUT', `/api/pages/${page}/access`, { visibility: 'space', grants: [] });

      it('changed and renamed on disk between two scans', async () => {
        const { space, id } = await plans();
        await mv([space, 'plans.md'], [space, 'budget.md']);
        await fs.appendFile(abs(space, 'budget.md'), 'more\n');
        await storage.scanSpace(space);
        expect(await idAt(space, 'budget.md')).toBe(id);
        expect((await lift(admin, id)).status).toBe(404);
        expect(await open(space)).toEqual(['index.md']);
      });

      it('back after another file got its id', async () => {
        const { space, file } = await takenOver();
        await put(space, 'back.md', file);
        await storage.scanSpace(space);
        expect((await lift(admin, (await idAt(space, 'back.md'))!)).status).toBe(404);
        expect(await open(space)).toEqual(['index.md']);
      });

      it.each([false, true])('by way of a space of their own (the restriction there lifted by an administrator of the instance: %s)', async (lifted) => {
        const { space, other, id, file } = await takenOver();
        await authStore.setMembership(other, member.user.id, 'admin');
        expect((await lift(member, id)).status).toBe(404);
        if (lifted) await k.ok(root, 'PUT', `/api/pages/${id}/access`, { visibility: 'space', grants: [] });
        // Restricted by the member and opened again, the page is theirs, not the one that left.
        if (lifted) await k.restrict(member, id);
        await lift(member, id);
        await put(space, 'back.md', file);
        await storage.scanSpace(space);
        expect(await open(space)).toEqual(['index.md']);
        expect((await k.call(owner, 'GET', `/api/pages/${await idAt(space, 'back.md')}`)).status).toBe(200);
      });
    });

    it('a page restored below one whose restriction no longer closes its folder keeps what it inherited', async () => {
      const { space, id } = await plans();
      const child = await k.page(owner, space, 'Child', { parentPath: 'plans' });
      await storage.deletePage(child.id, owner.user.id, async () => {});
      await query("UPDATE page_access SET claimed_id = 'x', page_only = true WHERE page_id = $1", [id]);
      const [item] = await query<{ id: string }>('SELECT id FROM trash_items WHERE page_id = $1', [child.id]);
      await trash.restoreTrashItem(admin.user, item.id, false);
      expect(await idAt(space, 'plans/child.md')).toBe(child.id);
      expect(await open(space)).toEqual(['index.md']);
    });

    it('a page that is back leaves nothing behind, and a file with its id is just a copy', async () => {
      const { space, id } = await plans();
      const other = await newSpace();
      await mv([space, 'plans.md'], [other, 'plans.md']);
      await storage.scanSpace(other);
      await storage.scanSpace(space);
      expect(await traces(id)).toEqual([space]);
      await mv([other, 'plans.md'], [space, 'plans.md']);
      await storage.scanSpace(space);
      await storage.scanSpace(other);
      expect(await idAt(space, 'plans.md')).toBe(id);
      expect(await traces(id)).not.toContain(space);
      expect(await query('SELECT claimed_id, page_only FROM page_access WHERE page_id = $1', [id])).toEqual([{ claimed_id: null, page_only: false }]);
      await put(space, 'handbook/index.md', claiming(id));
      await put(space, 'handbook/a.md', '# A\n');
      await storage.scanSpace(space);
      expect(await open(space)).toEqual(['handbook/a.md', 'handbook/index.md', 'index.md']);
    });

    it.each(['deleted', 'deleted and purged', 'gone'])('the file comes back after the space that took the page over is %s: restricted', async (how) => {
      const { space, other, file } = await takenOver();
      if (how === 'gone') await query('DELETE FROM spaces WHERE slug = $1', [other]);
      else await storage.deleteSpace(other, admin.user.id);
      if (how === 'deleted and purged') await query('DELETE FROM trash_items WHERE space_slug = $1', [other]);
      await put(space, 'handbook/a.md', '# A\n');
      await storage.scanSpace(space);
      await put(space, 'handbook/index.md', file);
      await storage.scanSpace(space);
      expect(await idAt(space, 'handbook/index.md')).toBeDefined();
      expect(await open(space)).toEqual(['handbook/a.md', 'index.md']);
      expect((await k.call(owner, 'GET', `/api/pages/${await idAt(space, 'handbook/index.md')}`)).status).toBe(200);
    });

    it('a page its owner opened is open for every file with its id', async () => {
      const { space, other, id, file } = await takenOver();
      await k.ok(owner, 'PUT', `/api/pages/${id}/access`, { visibility: 'restricted', grants: [] });
      await k.ok(owner, 'PUT', `/api/pages/${id}/access`, { visibility: 'space', grants: [] });
      expect(await traces(id)).toEqual([]);
      await put(space, 'back.md', file);
      await storage.scanSpace(space);
      expect(await open(space)).toEqual(['back.md', 'index.md']);
      expect(await open(other)).toContain('taken.md');
    });

    it('nothing is taken over while the trash still has the page', async () => {
      const { space, id } = await plans();
      const other = await newSpace();
      // As a deletion leaves it between its steps: the item is written, the file gone, the row still there.
      await query("INSERT INTO trash_items (space_slug, page_id, kind, orig_path, title, trash_path, payload) VALUES ($1, $2, 'doc', 'plans.md', 'Plans', 'x', $3)", [space, id, JSON.stringify({ v: 1, access: [{ pageId: id, relPath: 'plans.md', ownerId: owner.user.id, grants: [] }], closed: [id] })]);
      await fs.rm(abs(space, 'plans.md'));
      await put(other, 'taken.md', claiming(id));
      await storage.scanSpace(other);
      expect(await storage.getEntry(id)).toMatchObject({ space });
    });
  });

  describe('git in the space of the page', () => {
    /** The page file was carried to `other`, which has not been scanned yet. */
    async function carried() {
      const { space, id } = await plans();
      const other = await newSpace();
      await mv([space, 'plans.md'], [other, 'plans.md']);
      return { space, other, id };
    }

    it('an old copy that stays set aside does not hold the file back', async () => {
      const { space, other, id } = await carried();
      const held = path.join(storage.getRepoDir(space), '.git', 'folio-held');
      await fs.mkdir(held);
      await fs.writeFile(path.join(held, 'notes.md'), 'an old copy');
      // It stays aside while its path holds something git has never seen.
      await put(space, 'notes.md', '# Newer\n');
      await storage.scanSpace(other);
      expect(await idAt(other, 'plans.md')).toBe(id);
      expect(await fs.readdir(held)).toEqual(['notes.md']);
    });

    it('a file that a sync has set aside does', async () => {
      const { space, other } = await carried();
      const held = path.join(storage.getRepoDir(space), '.git', 'folio-held');
      await fs.mkdir(held);
      await fs.writeFile(path.join(held, 'notes.md'), 'on its way');
      vi.spyOn(git, 'pendingHeld').mockResolvedValue({ untracked: ['notes.md'], tracked: [] });
      await storage.scanSpace(other);
      expect(await idAt(other, 'plans.md')).toBeUndefined();
    });

    it('a merge that was cut short holds the file back until it is settled, however old', async () => {
      const { space, other, id } = await carried();
      const marker = path.join(storage.getRepoDir(space), '.git', 'folio-merge-in-progress.json');
      await fs.writeFile(marker, '{}');
      const old = new Date(Date.now() - STALE_LOCK_AGE_MS - 60_000);
      await fs.utimes(marker, old, old);
      const warned = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
      await storage.scanSpace(other);
      expect(await idAt(other, 'plans.md')).toBeUndefined();
      expect(warned.mock.calls.flat().join('\n')).toContain(marker);
      await fs.rm(marker);
      await storage.scanSpace(other);
      expect(await idAt(other, 'plans.md')).toBe(id);
    });

    it('a fresh lock holds the file back and is named in the log, an abandoned one does not', async () => {
      const { space, other, id } = await carried();
      const lock = path.join(storage.getRepoDir(space), '.git', 'index.lock');
      await fs.writeFile(lock, '');
      const warned = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
      await storage.scanSpace(other);
      expect(await idAt(other, 'plans.md')).toBeUndefined();
      expect(warned.mock.calls.flat().join('\n')).toContain(lock);
      const old = new Date(Date.now() - STALE_LOCK_AGE_MS - 60_000);
      await fs.utimes(lock, old, old);
      await storage.scanSpace(other);
      expect(await idAt(other, 'plans.md')).toBe(id);
    });
  });
});
