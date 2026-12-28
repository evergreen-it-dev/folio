/**
 * The id of a page that went to the trash can come again: chosen by a client (POST /api/pages), derived from the path
 * (an artifact, a page of a light-footprint space), or in a file that arrives. The page that has it now is another page. It gets nothing the earlier
 * one kept to its readers: not the live document, the comments, the stored state or the files.
 *
 * `owner` administers the space, `mallory` edits it and is shut out of the restricted page.
 */
import * as fs from 'node:fs/promises';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import * as authStore from './auth/store.js';
import * as collab from './collab.js';
import * as fileOwners from './fileOwners.js';
import * as proposals from './proposals.js';
import { withTransaction } from './db/pool.js';
import { routeKit, type Person } from './routeTestKit.js';
import * as storage from './storage.js';
import { getTrashRoot } from './trash/paths.js';

describe('a page that takes the id of a restricted page in the trash', { timeout: 60_000 }, () => {
  let k: Awaited<ReturnType<typeof routeKit>>;
  let owner: Person;
  let mallory: Person;
  let outsider: Person;

  beforeAll(async () => {
    k = await routeKit();
    [owner, mallory, outsider] = [await k.person('owner'), await k.person('mallory'), await k.person('outsider')];
  }, 60_000);
  afterAll(() => k?.close(), 60_000);

  const SECRET = 'The merger closes in March.';

  const comment = (id: string) => k.ok(owner, 'POST', `/api/pages/${id}/comments`, { anchorFrom: 'AAAA', anchorTo: 'AAAA', quotedText: SECRET, body: 'Not before the board meets.' });
  const purge = async (space: string, id: string) => k.ok(owner, 'DELETE', `/api/trash/${await k.trashItemOf(owner, space, id)}`);
  /** The items of the space as a version made them that did not note which pages went along. */
  const fromEarlierVersion = (space: string) => k.query("UPDATE trash_items SET payload = payload - 'pages' - 'closed' WHERE space_slug = $1", [space]);
  /** A page whose file brings an id, as a git pull or a vault does. The id it got. */
  async function bringId(space: string, id: string): Promise<string> {
    await k.arrive(space, 'notes.md', `---\nid: ${id}\n---\n# Notes\n`);
    return (await storage.getEntryIdByExactPath(space, 'notes.md'))!;
  }

  /** A restricted page of the owner with one uploaded file, and proof that mallory is shut out of both. */
  async function secretPage(space: string, title = 'Plan') {
    const page = await k.page(owner, space, title, { markdown: `# ${title}\n\n${SECRET}\n` });
    await k.restrict(owner, page.id);
    const up = await k.upload(owner, `/api/spaces/${space}/assets`, { pageId: page.id }, 'figures.png', 'FIGURES');
    expect(up.status).toBe(201);
    const file: string = up.body.path;
    expect((await k.call(mallory, 'GET', `/api/pages/${page.id}`)).status).toBe(404);
    expect((await k.file(mallory, space, file)).status).toBe(404);
    expect((await k.file(owner, space, file)).text).toBe('FIGURES');
    return { id: page.id, file };
  }

  it.each(['trashed', 'purged', 'trashed, the id in a file', 'purged, the id in a file'])('does not join the live document an old reader still has open (%s)', async (when) => {
    const space = await k.space(owner, [mallory]);
    const { id } = await k.page(owner, space, 'Plan', { markdown: `# Plan\n\n${SECRET}\n` });
    await k.restrict(owner, id);
    const oldTab = (await k.join(owner, id))!;
    try {
      expect(oldTab.text()).toContain(SECRET);
      expect(await k.join(mallory, id)).toBeUndefined();
      await k.ok(owner, 'DELETE', `/api/pages/${id}`);
      expect(await k.join(mallory, id)).toBeUndefined();

      if (when.startsWith('purged')) await purge(space, id);
      if (when.endsWith('file')) await bringId(space, id);
      else await k.takeId(mallory, space, id);
      const tab = await k.join(mallory, id);
      expect.soft(tab?.text() ?? '').not.toContain(SECRET);
      tab?.type(' ');
      tab?.leave();
    } finally {
      oldTab.leave();
    }
    await collab.roomSettled(id);
    expect.soft((await k.call(mallory, 'GET', `/api/pages/${id}`)).text).not.toContain(SECRET);
  });

  it.each(['trashed', 'purged'])('does not show or moderate the comments of the earlier page (%s), in a space of its author', async (when) => {
    const space = await k.space(owner);
    const mine = await k.space(outsider);
    const { id } = await k.page(owner, space, 'Plan', { markdown: `# Plan\n\n${SECRET}\n` });
    const thread = await comment(id);
    expect((await k.call(outsider, 'GET', `/api/pages/${id}/comments`)).status).toBe(404);
    await k.ok(owner, 'DELETE', `/api/pages/${id}`);
    if (when === 'purged') await purge(space, id);
    expect((await k.call(outsider, 'GET', `/api/pages/${id}/comments`)).status).toBe(404);
    expect((await k.call(outsider, 'DELETE', `/api/comments/${thread.comments[0].id}`)).status).toBe(404);

    await k.takeId(outsider, mine, id);
    const seen = await k.call(outsider, 'GET', `/api/pages/${id}/comments`);
    expect.soft(seen.text).not.toContain(SECRET);
    expect((await k.call(outsider, 'DELETE', `/api/comments/${thread.comments[0].id}`)).status).toBe(404);
  });

  it.each(['trashed', 'purged'])('a file that brings the id to another space does not show the comments of an open page (%s)', async (when) => {
    const space = await k.space(owner);
    const mine = await k.space(outsider);
    const { id } = await k.page(owner, space, 'Plan');
    await comment(id);
    await k.ok(owner, 'DELETE', `/api/pages/${id}`);
    if (when === 'purged') await purge(space, id);
    const brought = await bringId(mine, id);
    expect((await k.call(outsider, 'GET', `/api/pages/${brought}/comments`)).body.threads).toEqual([]);
    expect((await k.call(outsider, 'GET', `/api/pages/${id}/comments`)).text).not.toContain(SECRET);
  });

  it('a file that brings the id back shows the comments of an open page of the space, not those of a restricted one', async () => {
    const space = await k.space(owner, [mallory]);
    const [open, closed] = [await k.page(owner, space, 'Open'), await k.page(owner, space, 'Closed')];
    await k.restrict(owner, closed.id);
    for (const { id } of [open, closed]) {
      await comment(id);
      await k.ok(owner, 'DELETE', `/api/pages/${id}`);
    }
    expect(await bringId(space, open.id)).toBe(open.id);
    expect((await k.call(mallory, 'GET', `/api/pages/${open.id}/comments`)).body.threads).toHaveLength(1);
    await k.arrive(space, 'later.md', `---\nid: ${closed.id}\n---\n# Later\n`);
    expect(await storage.getEntryIdByExactPath(space, 'later.md')).not.toBe(closed.id);
    expect((await k.call(mallory, 'GET', `/api/pages/${closed.id}/comments`)).status).toBe(404);
  });

  it.each(['page', 'page below a restricted one', 'space'])('a closed page keeps its id and its comments when it is restored (%s)', async (what) => {
    const space = await k.space(owner);
    const below = what.includes('below');
    if (below) await k.restrict(owner, (await k.page(owner, space, 'Vault')).id);
    const { id } = await k.page(owner, space, 'Plan', { parentPath: below ? 'vault' : '' });
    if (!below) await k.restrict(owner, id);
    await comment(id);
    if (what !== 'space') await k.ok(owner, 'DELETE', `/api/pages/${id}`);
    else await storage.deleteSpace(space, owner.user.id);
    const [{ id: item }] = await k.query<{ id: string }>('SELECT id FROM trash_items WHERE space_slug = $1', [space]);
    await k.ok(owner, 'POST', `/api/trash/${item}/restore`);
    expect(await storage.getEntryIdByExactPath(space, below ? 'vault/plan.md' : 'plan.md')).toBe(id);
    expect((await k.call(owner, 'GET', `/api/pages/${id}/comments`)).body.threads).toHaveLength(1);
  });

  it('does not open the files of the earlier page when it is deleted in its turn', async () => {
    const space = await k.space(owner, [mallory]);
    const { id, file } = await secretPage(space);
    await k.ok(owner, 'DELETE', `/api/pages/${id}`);
    expect((await k.file(mallory, space, file)).status).toBe(404);
    const taken = await k.takeId(mallory, space, id);
    expect((await k.file(mallory, space, file)).status).toBe(404);
    expect((await fileOwners.filesForGit(space)).hold).toContain(file);

    if (taken) await k.ok(mallory, 'DELETE', `/api/pages/${id}`);
    expect.soft((await k.file(mallory, space, file)).status).toBe(404);
    expect.soft((await fileOwners.filesForGit(space)).hold).toContain(file);
  });

  it('does not list the files of the earlier page', async () => {
    const space = await k.space(owner, [mallory]);
    const { id, file } = await secretPage(space);
    const listed = async () => (await k.ok(mallory, 'GET', `/api/spaces/${space}/files`)).files.map((f: { path: string }) => f.path);
    expect(await listed()).not.toContain(file);
    await k.ok(owner, 'DELETE', `/api/pages/${id}`);
    expect(await listed()).not.toContain(file);
    await k.takeId(mallory, space, id);
    expect(await listed()).not.toContain(file);
  });

  it('does not get the files of the earlier page when that one is restored', async () => {
    const space = await k.space(owner, [mallory]);
    const { id, file } = await secretPage(space);
    await k.ok(owner, 'DELETE', `/api/pages/${id}`);
    const item = await k.trashItemOf(owner, space, id);
    await k.takeId(mallory, space, id);
    await k.ok(owner, 'POST', `/api/trash/${item}/restore`);

    const restored = (await storage.getEntryIdByExactPath(space, 'plan.md'))!;
    expect((await k.call(mallory, 'GET', `/api/pages/${restored}`)).status).toBe(404);
    expect.soft((await k.file(mallory, space, file)).status).toBe(404);
    expect.soft((await fileOwners.filesForGit(space)).hold).toContain(file);
  });

  it('in another space, restricted to its author, does not get the files of a space that is restored', async () => {
    const space = await k.space(owner, [mallory]);
    const mine = await k.space(mallory);
    const { id, file } = await secretPage(space);
    await storage.deleteSpace(space, owner.user.id);
    const [{ id: item }] = await k.query<{ id: string }>("SELECT id FROM trash_items WHERE space_slug = $1 AND kind = 'space'", [space]);
    if (await k.takeId(mallory, mine, id)) await k.restrict(mallory, id);
    await k.ok(owner, 'POST', `/api/trash/${item}/restore`);
    expect((await k.file(mallory, space, file)).status).toBe(404);
  });

  it('does not get what the earlier page was allowed to show when that one is restored', async () => {
    const space = await k.space(owner, [mallory]);
    const { file } = await secretPage(space);
    const board = await k.page(owner, space, 'Board');
    await k.restrict(owner, board.id);
    await k.ok(owner, 'POST', `/api/pages/${board.id}/files`, { href: `/files/${space}/${file}`, confirmWiden: true });
    expect(await k.query('SELECT 1 FROM page_file_grants WHERE page_id = $1', [board.id])).toHaveLength(1);
    await k.ok(owner, 'DELETE', `/api/pages/${board.id}`);
    const item = await k.trashItemOf(owner, space, board.id);
    await k.takeId(mallory, space, board.id);
    expect((await k.file(mallory, space, file)).status).toBe(404);
    await k.ok(owner, 'POST', `/api/trash/${item}/restore`);
    expect((await k.file(mallory, space, file)).status).toBe(404);
  });

  it('does not show the texts agents proposed for the earlier page', async () => {
    const space = await k.space(owner, [mallory]);
    await k.ok(owner, 'PATCH', `/api/spaces/${space}/agent-settings`, { agentWriteMode: 'review' });
    const { id } = await secretPage(space);
    const { token } = await authStore.createApiToken(owner.user.id, 'agent', ['read', 'write']);
    const { proposalId } = await k.ok({ ...owner, bearer: token }, 'PUT', `/api/pages/${id}`, { markdown: `# Plan\n\n${SECRET} Signed.\n` });
    expect((await k.call(mallory, 'GET', `/api/proposals/${proposalId}`)).status).toBe(404);
    await k.ok(owner, 'DELETE', `/api/pages/${id}`);
    expect((await k.call(mallory, 'GET', `/api/proposals/${proposalId}`)).status).toBe(404);

    await k.takeId(mallory, space, id);
    expect.soft((await k.call(mallory, 'GET', `/api/pages/${id}/proposals`)).body.items ?? []).toEqual([]);
    expect.soft((await k.call(mallory, 'GET', `/api/proposals/${proposalId}`)).text).not.toContain(SECRET);
    expect.soft((await k.call(mallory, 'POST', `/api/proposals/${proposalId}/decision`, { decision: 'reject' })).status).toBe(404);
  });

  it.each(['trashed', 'purged'])('does not show the text an accepted proposal made the earlier page from (%s)', async (when) => {
    const space = await k.space(owner, [mallory]);
    const { proposalId } = await proposals.submitProposal({ space, parentPath: '', title: 'Plan', markdown: `# Plan\n\n${SECRET}\n`, author: owner.user, tokenId: 'agent', source: 'mcp' });
    const id: string = (await k.ok(owner, 'POST', `/api/proposals/${proposalId}/decision`, { decision: 'accept' })).resultPageId;
    await k.restrict(owner, id);
    expect((await k.call(mallory, 'GET', `/api/proposals/${proposalId}`)).status).toBe(404);
    await k.ok(owner, 'DELETE', `/api/pages/${id}`);
    if (when === 'purged') await purge(space, id);
    await bringId(space, id);
    expect((await k.call(mallory, 'GET', `/api/proposals/${proposalId}`)).status).toBe(404);
  });

  it.each(['live', 'deleted again'])('a purge keeps the comments of a page that came back since (%s)', async (now) => {
    const space = await k.space(owner);
    const { id } = await k.page(owner, space, 'Plan');
    await comment(id);
    await k.ok(owner, 'DELETE', `/api/pages/${id}`);
    const first = await k.trashItemOf(owner, space, id);
    expect(await bringId(space, id)).toBe(id);
    if (now !== 'live') await k.ok(owner, 'DELETE', `/api/pages/${id}`);
    await k.ok(owner, 'DELETE', `/api/trash/${first}`);
    if (now !== 'live') await k.ok(owner, 'POST', `/api/trash/${await k.trashItemOf(owner, space, id)}/restore`);
    expect((await k.call(owner, 'GET', `/api/pages/${id}/comments`)).body.threads).toHaveLength(1);
  });

  it.each(['one item', 'the whole trash', 'retention', 'the space', 'a restore that finds no files'])('during a purge no file gets an id that still has comments (%s)', async (what) => {
    const space = await k.space(owner);
    const mine = await k.space(outsider);
    const { id } = await k.page(owner, space, 'Plan');
    await comment(id);
    await k.ok(owner, 'DELETE', `/api/pages/${id}`);
    let item = await k.trashItemOf(owner, space, id);
    if (what === 'the space') {
      await storage.deleteSpace(space, owner.user.id);
      item = (await k.query<{ id: string }>("SELECT id FROM trash_items WHERE space_slug = $1 AND kind = 'space'", [space]))[0].id;
    }
    if (what === 'retention') {
      await k.query("UPDATE trash_items SET deleted_at = now() - interval '9 days' WHERE id = $1", [item]);
      await k.query('INSERT INTO trash_settings (id, retention_days) VALUES (1, 5) ON CONFLICT (id) DO UPDATE SET retention_days = 5');
    }
    const restore = what.startsWith('a restore');
    if (restore) await fs.rm(path.join(getTrashRoot(), (await k.query<{ trash_path: string }>('SELECT trash_path FROM trash_items WHERE id = $1', [item]))[0].trash_path));
    let purged!: Promise<unknown>;
    try {
      await withTransaction(async (client) => {
        // The purge stops where it deletes the comments, for as long as this transaction lasts.
        await client.query('LOCK TABLE comment_threads IN EXCLUSIVE MODE');
        purged = what === 'the whole trash' ? k.ok(owner, 'DELETE', `/api/trash?space=${space}`) : what === 'retention' ? k.ok(owner, 'GET', '/api/trash') : restore ? k.call(owner, 'POST', `/api/trash/${item}/restore`) : k.ok(owner, 'DELETE', `/api/trash/${item}`);
        purged.catch(() => {});
        const waits = async () => (await k.query("SELECT 1 FROM pg_locks WHERE relation = 'comment_threads'::regclass AND NOT granted")).length > 0;
        for (let i = 0; !(await waits()); i++) {
          if (i > 200) throw new Error('the purge did not get to the comments');
          await new Promise((resolve) => setTimeout(resolve, 25));
        }
        expect(await bringId(mine, id)).not.toBe(id);
        expect((await k.call(outsider, 'GET', `/api/pages/${id}/comments`)).status).toBe(404);
      });
      await purged;
    } finally {
      await k.query('DELETE FROM trash_settings');
    }
    expect(await k.query('SELECT 1 FROM comment_threads WHERE page_id = $1', [id])).toHaveLength(0);
  });

  it('a restore that finds no files leaves those of the page closed, whoever has the id later', async () => {
    const space = await k.space(owner, [mallory]);
    const other = await secretPage(space, 'Other');
    const { id, file } = await secretPage(space);
    await k.ok(owner, 'POST', `/api/pages/${id}/files`, { href: `/files/${space}/${other.file}`, confirmWiden: true });
    await k.ok(owner, 'DELETE', `/api/pages/${id}`);
    const item = await k.trashItemOf(owner, space, id);
    const [{ trash_path: trashed }] = await k.query<{ trash_path: string }>('SELECT trash_path FROM trash_items WHERE id = $1', [item]);
    await fs.rm(path.join(getTrashRoot(), trashed));
    expect((await k.call(owner, 'POST', `/api/trash/${item}/restore`)).status).toBe(404);
    expect(await k.query('SELECT 1 FROM trash_items WHERE id = $1', [item])).toHaveLength(0);

    expect(await bringId(space, id)).toBe(id);
    for (const secret of [file, other.file]) {
      expect.soft((await k.file(mallory, space, secret)).status).toBe(404);
      expect.soft((await fileOwners.filesForGit(space)).hold).toContain(secret);
    }
    // Only the record is closed. The file stays, for the trash may be on a volume that is not there at the moment.
    expect(await fs.readFile(path.join(storage.getSpaceDir(space), file), 'utf8')).toBe('FIGURES');
  });

  it('a purge deletes the proposals for a page that has nothing else', async () => {
    const space = await k.space(owner);
    const { id } = await k.page(owner, space, 'Plan');
    await proposals.submitProposal({ space, pageId: id, markdown: SECRET, author: owner.user, tokenId: 'agent', source: 'mcp' });
    await k.ok(owner, 'DELETE', `/api/pages/${id}`);
    await purge(space, id);
    expect(await k.query('SELECT 1 FROM page_proposals WHERE page_id = $1', [id])).toHaveLength(0);
  });

  it('an artifact published at the path of a restricted one does not get its shared state', async () => {
    const space = await k.space(owner, [mallory]);
    const publish = async (who: Person): Promise<string> => (await k.ok(who, 'POST', `/api/spaces/${space}/artifacts`, { parentPath: '', title: 'Budget', html: '<p>Budget</p>' })).page.id;
    const state = (who: Person, id: string) => k.call(who, 'GET', `/api/pages/${id}/artifact/state`);
    const id = await publish(owner);
    await k.restrict(owner, id);
    await k.ok(owner, 'PUT', `/api/pages/${id}/artifact/state`, { shared: true, key: 'total', value: SECRET });
    expect((await state(mallory, id)).status).toBe(404);
    await k.ok(owner, 'DELETE', `/api/pages/${id}`);
    expect((await state(mallory, id)).status).toBe(404);

    const item = await k.trashItemOf(owner, space, id);
    const later = await publish(mallory);
    expect.soft((await state(mallory, later)).body).toEqual({ personal: {}, shared: {} });
    await k.ok(mallory, 'PUT', `/api/pages/${later}/artifact/state`, { shared: true, key: 'total', value: 'changed' });
    await k.ok(mallory, 'DELETE', `/api/pages/${later}`);
    await k.ok(owner, 'POST', `/api/trash/${item}/restore`);
    expect.soft((await state(owner, id)).body.shared).toEqual({ total: SECRET });
  });

  describe('that was below the page that was deleted', () => {
    /** A restricted page with an open page below it. */
    async function pageBelow(space: string): Promise<{ parent: string; id: string }> {
      const parent = await k.page(owner, space, 'Vault');
      await k.restrict(owner, parent.id);
      const { id } = await k.page(owner, space, 'Plan', { parentPath: 'vault' });
      expect((await k.call(mallory, 'GET', `/api/pages/${id}`)).status).toBe(404);
      return { parent: parent.id, id };
    }

    /** What is kept by the id of a page of the owner: a comment, a proposal, and a tab somebody has open. */
    async function leaveBehind(space: string, id: string) {
      await k.ok(owner, 'PATCH', `/api/spaces/${space}/agent-settings`, { agentWriteMode: 'review' });
      await k.ok(owner, 'PUT', `/api/pages/${id}`, { markdown: `# Plan\n\n${SECRET}\n` });
      await comment(id);
      const { token } = await authStore.createApiToken(owner.user.id, 'agent', ['read', 'write']);
      const { proposalId } = await k.ok({ ...owner, bearer: token }, 'PUT', `/api/pages/${id}`, { markdown: `${SECRET} Signed.` });
      return { proposalId, tab: (await k.join(owner, id))! };
    }

    it.each([
      ['a restricted page', 'trashed'],
      ['a restricted page', 'purged'],
      ['a space', 'trashed'],
      ['a space', 'purged'],
    ])('a file with its id gets nothing of it (gone with %s, %s)', async (what, when) => {
      const space = await k.space(owner, [mallory]);
      const other = await k.space(mallory);
      const { parent, id } = await pageBelow(space);
      const { proposalId, tab } = await leaveBehind(space, id);
      try {
        expect(tab.text()).toContain(SECRET);
        if (what === 'a space') await storage.deleteSpace(space, owner.user.id);
        else await k.ok(owner, 'DELETE', `/api/pages/${parent}`);
        const [{ id: item }] = await k.query<{ id: string }>('SELECT id FROM trash_items WHERE space_slug = $1', [space]);
        if (when === 'purged') await k.ok(owner, 'DELETE', `/api/trash/${item}`);
        const brought = await bringId(what === 'a space' ? other : space, id);
        const mine = await k.join(mallory, brought);
        expect.soft(mine?.text() ?? '').not.toContain(SECRET);
        mine?.leave();
        for (const page of new Set([id, brought])) expect.soft((await k.call(mallory, 'GET', `/api/pages/${page}/comments`)).text).not.toContain(SECRET);
        expect.soft((await k.call(mallory, 'GET', `/api/proposals/${proposalId}`)).text).not.toContain(SECRET);
      } finally {
        tab.leave();
      }
      // For good means for good: nothing is left for a page that has the id later.
      expect(await k.query('SELECT 1 FROM comment_threads WHERE page_id = $1', [id])).toHaveLength(when === 'purged' ? 0 : 1);
    });

    it.each(['open', 'restricted', 'light footprint'])('a purge keeps the comments of a page that another item can bring back (%s)', async (access) => {
      const space = await k.space(owner);
      const light = access === 'light footprint';
      if (light) await k.ok(owner, 'PATCH', `/api/spaces/${space}/scan-settings`, { lightFootprint: true });
      const parent = await k.page(owner, space, 'Vault');
      const { id } = await k.page(owner, space, 'Plan', { parentPath: 'vault' });
      await comment(id);
      await k.ok(owner, 'DELETE', `/api/pages/${id}`);
      const first = await k.trashItemOf(owner, space, id);
      // The page comes back through git, and goes again with the page above it.
      await k.arrive(space, 'vault/plan.md', light ? '# Plan\n' : `---\nid: ${id}\n---\n# Plan\n`);
      expect(await storage.getEntryIdByExactPath(space, 'vault/plan.md')).toBe(id);
      if (access === 'restricted') await k.restrict(owner, id);
      await k.ok(owner, 'DELETE', `/api/pages/${parent.id}`);
      if (access !== 'open') await fromEarlierVersion(space);
      await k.ok(owner, 'DELETE', `/api/trash/${first}`);
      await k.ok(owner, 'POST', `/api/trash/${await k.trashItemOf(owner, space, parent.id)}/restore`);
      expect(await storage.getEntryIdByExactPath(space, 'vault/plan.md')).toBe(id);
      expect((await k.call(owner, 'GET', `/api/pages/${id}/comments`)).body.threads).toHaveLength(1);
    });

    it('nor of a restricted page that an item of an earlier version names with its rule', async () => {
      const space = await k.space(owner, [mallory]);
      const parent = await k.page(owner, space, 'Vault');
      const { id } = await k.page(owner, space, 'Plan', { parentPath: 'vault' });
      await k.restrict(owner, id);
      await k.ok(owner, 'DELETE', `/api/pages/${parent.id}`);
      await fromEarlierVersion(space);
      expect(await k.takeId(mallory, space, id)).toBe(false);
      expect(await bringId(space, id)).not.toBe(id);
      expect((await k.call(mallory, 'GET', `/api/pages/${id}/comments`)).status).toBe(404);
    });

    it('nor does a file at its place in a light-footprint space (item of an earlier version)', async () => {
      const space = await k.space(owner, [mallory]);
      await k.ok(owner, 'PATCH', `/api/spaces/${space}/scan-settings`, { lightFootprint: true });
      const { parent, id } = await pageBelow(space);
      await comment(id);
      await k.ok(owner, 'DELETE', `/api/pages/${parent}`);
      await fromEarlierVersion(space);
      await k.arrive(space, 'vault/plan.md', '# Plan\n');
      const later = (await storage.getEntryIdByExactPath(space, 'vault/plan.md'))!;
      expect((await k.call(mallory, 'GET', `/api/pages/${later}/comments`)).body.threads).toEqual([]);
      await purge(space, parent);
      expect(await k.query('SELECT 1 FROM comment_threads WHERE page_id = $1', [id])).toHaveLength(0);
    });

    it('comments, proposals and artifact state keep the id taken after a purge by an earlier version', async () => {
      const space = await k.space(owner, [mallory]);
      await k.ok(owner, 'PATCH', `/api/spaces/${space}/agent-settings`, { agentWriteMode: 'review' });
      const { parent, id } = await pageBelow(space);
      await comment(id);
      const proposed = await k.page(owner, space, 'Proposed', { parentPath: 'vault' });
      const { token } = await authStore.createApiToken(owner.user.id, 'agent', ['read', 'write']);
      const { proposalId } = await k.ok({ ...owner, bearer: token }, 'PUT', `/api/pages/${proposed.id}`, { markdown: SECRET });
      const made = await proposals.submitProposal({ space, parentPath: 'vault', title: 'Made', markdown: SECRET, author: owner.user, tokenId: 'agent', source: 'mcp' });
      const madeId: string = (await k.ok(owner, 'POST', `/api/proposals/${made.proposalId}/decision`, { decision: 'accept' })).resultPageId;
      const publish = async (who: Person): Promise<string> => (await k.ok(who, 'POST', `/api/spaces/${space}/artifacts`, { parentPath: 'vault', title: 'Budget', html: '<p>Budget</p>' })).page.id;
      const artifact = await publish(owner);
      await k.ok(owner, 'PUT', `/api/pages/${artifact}/artifact/state`, { shared: true, key: 'total', value: SECRET });
      await k.ok(owner, 'DELETE', `/api/pages/${parent}`);
      await fromEarlierVersion(space);
      await purge(space, parent);

      await k.takeId(mallory, space, id);
      expect.soft((await k.call(mallory, 'GET', `/api/pages/${id}/comments`)).text).not.toContain(SECRET);
      await k.takeId(mallory, space, proposed.id);
      expect.soft((await k.call(mallory, 'GET', `/api/proposals/${proposalId}`)).text).not.toContain(SECRET);
      await k.takeId(mallory, space, madeId);
      expect.soft((await k.call(mallory, 'GET', `/api/proposals/${made.proposalId}`)).text).not.toContain(SECRET);
      const later = await publish(mallory);
      expect.soft((await k.call(mallory, 'GET', `/api/pages/${later}/artifact/state`)).body).toEqual({ personal: {}, shared: {} });
    });

    it('its files keep the id taken', async () => {
      const space = await k.space(owner, [mallory]);
      const { parent, id } = await pageBelow(space);
      const file: string = (await k.upload(owner, `/api/spaces/${space}/assets`, { pageId: id }, 'figures.png', 'FIGURES')).body.path;
      await k.ok(owner, 'DELETE', `/api/pages/${parent}`);
      await fromEarlierVersion(space);
      expect(await k.takeId(mallory, space, id)).toBe(false);
      await k.ok(owner, 'POST', `/api/trash/${await k.trashItemOf(owner, space, parent)}/restore`);
      expect((await k.file(owner, space, file)).text).toBe('FIGURES');
      expect((await k.file(mallory, space, file)).status).toBe(404);
    });

    // Such an item does not name the page, and a file may bring the id. What the deletion took stays with it.
    it.each(['deleted and restored', 'there when the earlier one is restored'])('a file with its id gets neither its files nor its grants (item of an earlier version, %s)', async (when) => {
      const space = await k.space(owner, [mallory]);
      const other = await secretPage(space, 'Other');
      const { parent, id } = await pageBelow(space);
      const file: string = (await k.upload(owner, `/api/spaces/${space}/assets`, { pageId: id }, 'figures.png', 'FIGURES')).body.path;
      await k.ok(owner, 'POST', `/api/pages/${id}/files`, { href: `/files/${space}/${other.file}`, confirmWiden: true });
      expect(await k.query('SELECT 1 FROM page_file_grants WHERE page_id = $1', [id])).toHaveLength(1);
      await k.ok(owner, 'DELETE', `/api/pages/${parent}`);
      await fromEarlierVersion(space);
      const item = await k.trashItemOf(owner, space, parent);
      expect(await bringId(space, id)).toBe(id);
      const closed = async () => {
        const listed = (await k.ok(mallory, 'GET', `/api/spaces/${space}/files`)).files.map((f: { path: string }) => f.path);
        for (const secret of [file, other.file]) {
          expect.soft((await k.file(mallory, space, secret)).status).toBe(404);
          expect.soft(listed).not.toContain(secret);
          expect.soft((await fileOwners.filesForGit(space)).hold).toContain(secret);
        }
      };
      await closed();
      if (when.startsWith('deleted')) {
        await k.ok(mallory, 'DELETE', `/api/pages/${id}`);
        await closed();
        await k.ok(owner, 'POST', `/api/trash/${await k.trashItemOf(owner, space, id)}/restore`);
      } else await k.ok(owner, 'POST', `/api/trash/${item}/restore`);
      await closed();
    });
  });

  // An item of an earlier version does not name a page without a rule of its own, and nothing is left of this one but its files.
  it.each([false, true])('a file with the id in a space of its author does not open the files of a space that is restored (out of the index: %s)', async (ignored) => {
    const space = await k.space(owner, [mallory]);
    const mine = await k.space(mallory);
    await k.restrict(owner, (await k.page(owner, space, 'Vault')).id);
    const { id } = await k.page(owner, space, 'Plan', { parentPath: 'vault' });
    const file: string = (await k.upload(owner, `/api/spaces/${space}/assets`, { pageId: id }, 'figures.png', 'FIGURES')).body.path;
    expect((await k.file(mallory, space, file)).status).toBe(404);
    await storage.deleteSpace(space, owner.user.id);
    await fromEarlierVersion(space);
    const [{ id: item }] = await k.query<{ id: string }>("SELECT id FROM trash_items WHERE space_slug = $1 AND kind = 'space'", [space]);
    await k.arrive(mine, 'own/notes.md', `---\nid: ${id}\n---\n# Notes\n`);
    expect(await storage.getEntryIdByExactPath(mine, 'own/notes.md')).toBe(id);
    await k.restrict(mallory, id);
    if (ignored) await k.ok(mallory, 'PATCH', `/api/spaces/${mine}/scan-settings`, { scanIgnore: ['own/'] });
    await k.ok(owner, 'POST', `/api/trash/${item}/restore`);
    expect((await k.file(mallory, space, file)).status).toBe(404);
  });

  // Root is open, Vault below it is restricted, and Plan has no rule of its own.
  it.each([
    ['restricted', 'itself'],
    ['below Vault', 'itself'],
    ['below Vault, out of the index', 'itself'],
    ['below Vault', 'Vault'],
    ['below Vault', 'Root'],
    ['below Vault', 'the space'],
    ['open', 'itself'],
    ['open', 'Root'],
    ['open', 'the space'],
  ])('a file does not get the id of a closed page, even if nothing is left of it (%s, gone with %s)', async (what, gone) => {
    const space = await k.space(owner, [mallory]);
    const other = await k.space(mallory);
    const root = await k.page(owner, space, 'Root');
    // Only what is at the top of a space can be ignored by its name.
    const ignored = what.includes('out of');
    const vault = await k.page(owner, space, 'Vault', { parentPath: ignored ? '' : 'root' });
    await k.restrict(owner, vault.id);
    const { id } = await k.page(owner, space, 'Plan', { parentPath: ignored ? 'vault' : what === 'below Vault' ? 'root/vault' : 'root' });
    if (what === 'restricted') await k.restrict(owner, id);
    if (ignored) {
      await k.ok(owner, 'PATCH', `/api/spaces/${space}/scan-settings`, { scanIgnore: ['vault.md'] });
      expect(await storage.getEntry(vault.id)).toBeUndefined();
    }
    if (gone === 'the space') await storage.deleteSpace(space, owner.user.id);
    else await k.ok(owner, 'DELETE', `/api/pages/${gone === 'Root' ? root.id : gone === 'Vault' ? vault.id : id}`);
    // A reader who is not connected at the moment would bring the text along later. An open page may come back through git, a closed one is kept out of it.
    const into = gone === 'the space' ? other : space;
    const brought = await bringId(into, id);
    // The new page has an id in the index only, and its file is left as it is.
    if (what === 'open') expect(brought).toBe(id);
    else expect(brought).toMatch(/^doc-/);
    expect(await fs.readFile(path.join(storage.getSpaceDir(into), 'notes.md'), 'utf8')).toContain(`id: ${id}`);
  });

  it('a repository connected again after its space was deleted keeps the ids of pages that left nothing', async () => {
    const space = await k.space(owner);
    const again = await k.space(owner);
    const [plain, discussed] = [await k.page(owner, space, 'Plain'), await k.page(owner, space, 'Discussed')];
    await comment(discussed.id);
    await storage.deleteSpace(space, owner.user.id);
    await k.arrive(again, 'plain.md', `---\nid: ${plain.id}\n---\n# Plain\n`);
    await k.arrive(again, 'discussed.md', `---\nid: ${discussed.id}\n---\n# Discussed\n`);
    expect(await storage.getEntryIdByExactPath(again, 'plain.md')).toBe(plain.id);
    expect(await storage.getEntryIdByExactPath(again, 'discussed.md')).toMatch(/^doc-/);
  });

  it('a page made where a deleted one was gets an id of its own, whatever its kind', async () => {
    const space = await k.space(owner);
    await k.ok(owner, 'PATCH', `/api/spaces/${space}/scan-settings`, { lightFootprint: true });
    const make: Record<string, () => Promise<string>> = {
      doc: async () => (await k.page(owner, space, 'Plan')).id,
      base: async () => (await k.ok(owner, 'POST', '/api/pages', { space, parentPath: '', title: 'Base', kind: 'base' })).id,
      artifact: async () => (await k.ok(owner, 'POST', `/api/spaces/${space}/artifacts`, { parentPath: '', title: 'Budget', html: '<p>Budget</p>' })).page.id,
      pdf: async () => (await storage.uploadFilePage(space, '', 'report.pdf', '.pdf', Buffer.from('%PDF-1.4\n%%EOF\n'))).id,
      office: async () => (await storage.uploadFilePage(space, '', 'report.docx', '.docx', Buffer.from('PK'))).id,
    };
    for (const [kind, create] of Object.entries(make)) {
      const id = await create();
      await k.ok(owner, 'DELETE', `/api/pages/${id}`);
      expect.soft(await create(), kind).not.toBe(id);
    }
  });

  it('nor with FOLIO_STABLE_IDS, nor in a file without an id put where a restricted page was', async () => {
    const space = await k.space(owner, [mallory]);
    process.env.FOLIO_STABLE_IDS = '1';
    try {
      const open = await k.page(owner, space, 'Open');
      await k.ok(owner, 'DELETE', `/api/pages/${open.id}`);
      expect((await k.page(owner, space, 'Open')).id).not.toBe(open.id);
      const closed = await k.page(owner, space, 'Closed');
      await k.restrict(owner, closed.id);
      await comment(closed.id);
      await k.ok(owner, 'DELETE', `/api/pages/${closed.id}`);
      await k.arrive(space, 'closed.md', '# Closed\n');
      expect(await storage.getEntryIdByExactPath(space, 'closed.md')).not.toBe(closed.id);
    } finally {
      delete process.env.FOLIO_STABLE_IDS;
    }
  });

  it.each(['trashed', 'purged'])('nor does one whose files arrive there (%s)', async (when) => {
    const space = await k.space(owner, [mallory]);
    const { id } = (await k.ok(owner, 'POST', `/api/spaces/${space}/artifacts`, { parentPath: '', title: 'Budget', html: '<p>Budget</p>' })).page;
    await k.restrict(owner, id);
    await k.ok(owner, 'PUT', `/api/pages/${id}/artifact/state`, { shared: true, key: 'total', value: SECRET });
    const { absPath, relPath } = await storage.requireEntry(id);
    const kept = await fs.mkdtemp(path.join(os.tmpdir(), 'folio-artifact-'));
    await fs.cp(absPath, kept, { recursive: true });
    await k.ok(owner, 'DELETE', `/api/pages/${id}`);
    if (when === 'purged') await purge(space, id);
    await fs.cp(kept, absPath, { recursive: true });
    await fs.rm(kept, { recursive: true });
    await storage.scanSpace(space);
    const later = (await storage.getEntryIdByExactPath(space, relPath))!;
    expect((await k.call(mallory, 'GET', `/api/pages/${later}/artifact/state`)).body).toEqual({ personal: {}, shared: {} });
  });

  describe('in a light-footprint space, where a page made at the same path gets the same id unasked', () => {
    async function lightSpace(): Promise<string> {
      const space = await k.space(owner, [mallory]);
      await k.ok(owner, 'PATCH', `/api/spaces/${space}/scan-settings`, { lightFootprint: true });
      return space;
    }

    it('it does not show the comments', async () => {
      const space = await lightSpace();
      const { id } = await secretPage(space);
      await comment(id);
      expect((await k.call(mallory, 'GET', `/api/pages/${id}/comments`)).status).toBe(404);
      await k.ok(owner, 'DELETE', `/api/pages/${id}`);
      const later = await k.page(mallory, space, 'Plan');
      expect((await k.call(mallory, 'GET', `/api/pages/${later.id}/comments`)).body.threads).toEqual([]);
    });

    it('it does not open the files when it is deleted in its turn', async () => {
      const space = await lightSpace();
      const { id, file } = await secretPage(space);
      await k.ok(owner, 'DELETE', `/api/pages/${id}`);
      const later = await k.page(mallory, space, 'Plan');
      expect((await k.file(mallory, space, file)).status).toBe(404);
      await k.ok(mallory, 'DELETE', `/api/pages/${later.id}`);
      expect((await k.file(mallory, space, file)).status).toBe(404);
    });
  });
});
