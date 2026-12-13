import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { setUpTestSchema, deleteTestSpace, allowDelete } from './db/testSchema.js';
import * as authStore from './auth/store.js';
import * as storage from './storage.js';
import * as gitSync from './gitSync.js';
import { listPageChanges, recordPageChange, snapshotPageChange, undoPageChange } from './pageChanges.js';
import { emptyTrash, restoreTrashItem } from './trash/service.js';
import { setAccess } from './pageAccess.js';
import { queryOne } from './db/pool.js';

describe('the personal history of structural changes to pages', () => {
  let teardownSchema: (() => Promise<void>) | undefined;

  beforeAll(async () => {
    teardownSchema = await setUpTestSchema();
  });

  afterAll(async () => {
    await teardownSchema?.();
  });

  it('shows only my actions and unwinds a move and a rename in reverse order', async () => {
    const actor = await authStore.createUser({
      email: `changes-owner-${Date.now()}@test.local`,
      name: 'Owner',
      passwordHash: 'x',
      isAdmin: false,
    });
    const other = await authStore.createUser({
      email: `changes-other-${Date.now()}@test.local`,
      name: 'Other',
      passwordHash: 'x',
      isAdmin: false,
    });
    const space = await storage.createSpace(`Undo stack ${Date.now()}`, actor.id);
    await authStore.setMembership(space.slug, actor.id, 'admin');
    await authStore.setMembership(space.slug, other.id, 'editor');

    try {
      // The destination directory exists thanks to this page; the subject of the test is another page.
      await storage.createPage({ space: space.slug, parentPath: 'destination', title: 'Holder', kind: 'doc' });
      const created = await storage.createPage({ space: space.slug, parentPath: '', title: 'Old title', kind: 'doc' });

      const beforeRename = snapshotPageChange(await storage.requireEntry(created.id));
      await storage.renameDocDirect(created.id, 'New title');
      const afterRename = snapshotPageChange(await storage.requireEntry(created.id));
      await recordPageChange(actor.id, 'page.rename', created.id, space.slug, beforeRename, afterRename);

      const beforeMove = snapshotPageChange(await storage.requireEntry(created.id));
      await storage.movePage(created.id, 'destination');
      const afterMove = snapshotPageChange(await storage.requireEntry(created.id));
      await recordPageChange(actor.id, 'page.move', created.id, space.slug, beforeMove, afterMove);

      expect(await listPageChanges(other.id, space.slug)).toEqual([]);
      const stack = await listPageChanges(actor.id, space.slug);
      expect(stack.map((item) => item.action)).toEqual(['page.move', 'page.rename']);
      expect(stack[0].before?.parentPath).toBe('');
      expect(stack[0].after.parentPath).toBe('destination');

      await undoPageChange(actor, space.slug, stack[0].id, false);
      expect((await storage.requireEntry(created.id)).relPath).toBe('old-title.md');
      expect((await storage.requireEntry(created.id)).title).toBe('New title');

      const remaining = await listPageChanges(actor.id, space.slug);
      expect(remaining).toHaveLength(1);
      await undoPageChange(actor, space.slug, remaining[0].id, false);
      expect((await storage.requireEntry(created.id)).title).toBe('Old title');
      expect(await listPageChanges(actor.id, space.slug)).toEqual([]);
    } finally {
      await gitSync.flushAllPendingSyncs();
      await deleteTestSpace(space.slug);
    }
  });

  it('undoes the deletion of a page — it comes back from the trash to its place', async () => {
    const actor = await authStore.createUser({
      email: `changes-delete-${Date.now()}@test.local`,
      name: 'Owner',
      passwordHash: 'x',
      isAdmin: false,
    });
    const space = await storage.createSpace(`Undo delete ${Date.now()}`, actor.id);
    await authStore.setMembership(space.slug, actor.id, 'admin');

    try {
      const created = await storage.createPage({ space: space.slug, parentPath: '', title: 'Deletable', kind: 'doc' });
      const before = snapshotPageChange(await storage.requireEntry(created.id));

      const trashItemId = await storage.deletePage(created.id, actor.id, allowDelete);
      expect(trashItemId).toBeTruthy();
      await recordPageChange(actor.id, 'page.delete', created.id, space.slug, before, { ...before, trashItemId });

      const stack = await listPageChanges(actor.id, space.slug);
      expect(stack).toHaveLength(1);
      expect(stack[0].action).toBe('page.delete');

      const { page } = await undoPageChange(actor, space.slug, stack[0].id, false);
      expect(page?.path).toBe(before.path);
      const restored = await storage.requireEntry(created.id);
      expect(restored.relPath).toBe('deletable.md');
      expect(restored.title).toBe('Deletable');
      expect(await listPageChanges(actor.id, space.slug)).toEqual([]);
    } finally {
      await gitSync.flushAllPendingSyncs();
      await deleteTestSpace(space.slug);
    }
  });
  it('does not undo a create when it would take along a subpage someone else restricted', async () => {
    const actor = await authStore.createUser({ email: `changes-undo-create-${Date.now()}@test.local`, name: 'Owner', passwordHash: 'x', isAdmin: false });
    const other = await authStore.createUser({ email: `changes-undo-other-${Date.now()}@test.local`, name: 'Other', passwordHash: 'x', isAdmin: false });
    const space = await storage.createSpace(`Undo create ${Date.now()}`, actor.id);
    await authStore.setMembership(space.slug, actor.id, 'admin');
    await authStore.setMembership(space.slug, other.id, 'editor');

    try {
      const created = await storage.createPage({ space: space.slug, parentPath: '', title: 'Parent', kind: 'doc' });
      await recordPageChange(actor.id, 'page.create', created.id, space.slug, undefined, snapshotPageChange(await storage.requireEntry(created.id)));
      const child = await storage.createPage({ space: space.slug, parentPath: 'parent', title: 'Private', kind: 'doc' });
      await setAccess(other, await storage.requireEntry(child.id), 'restricted', []);

      const [change] = await listPageChanges(actor.id, space.slug);
      expect(change.action).toBe('page.create');
      await expect(undoPageChange(actor, space.slug, change.id, false)).rejects.toThrow('you cannot delete this page');
      expect((await storage.requireEntry(created.id)).relPath).toBe('parent.md');
      expect((await storage.requireEntry(child.id)).relPath).toBe('parent/private.md');
      expect(await queryOne('SELECT 1 FROM trash_items WHERE page_id = $1', [created.id])).toBeUndefined();
    } finally {
      await gitSync.flushAllPendingSyncs();
      await deleteTestSpace(space.slug);
    }
  });

  it('undoing a form rename leaves a paired table the actor cannot edit untouched', async () => {
    const actor = await authStore.createUser({ email: `changes-undo-form-${Date.now()}@test.local`, name: 'Owner', passwordHash: 'x', isAdmin: false });
    const other = await authStore.createUser({ email: `changes-undo-form-other-${Date.now()}@test.local`, name: 'Other', passwordHash: 'x', isAdmin: false });
    const space = await storage.createSpace(`Undo form rename ${Date.now()}`, actor.id);
    await authStore.setMembership(space.slug, actor.id, 'editor');
    await authStore.setMembership(space.slug, other.id, 'admin');

    try {
      const form = await storage.createPage({ space: space.slug, parentPath: '', title: 'Survey', kind: 'form' });
      const staleTablePath = (await storage.readFreshFormDoc(form.id)).table;
      const tableId = (await storage.getEntryIdByExactPath(space.slug, staleTablePath))!;
      await storage.renamePageSlug(tableId, 'answers');
      // A title distinct from the undo target, so a leaked rename shows.
      await storage.renameTableFile(tableId, 'Answers');
      await setAccess(other, await storage.requireEntry(tableId), 'restricted', []);

      const before = snapshotPageChange(await storage.requireEntry(form.id));
      await storage.renameFormDirect(form.id, 'Renamed survey');
      await recordPageChange(actor.id, 'page.rename', form.id, space.slug, before, snapshotPageChange(await storage.requireEntry(form.id)));

      const [change] = await listPageChanges(actor.id, space.slug);
      await undoPageChange(actor, space.slug, change.id, false);
      expect((await storage.requireEntry(form.id)).title).toBe('Survey');
      expect((await storage.requireEntry(tableId)).title).toBe('Answers');
      expect((await storage.readFreshFormDoc(form.id)).table).toBe(staleTablePath);
    } finally {
      await gitSync.flushAllPendingSyncs();
      await deleteTestSpace(space.slug);
    }
  });

  describe('the history of a deleted space', () => {
    async function spaceWithOneChange(label: string) {
      const actor = await authStore.createUser({
        email: `changes-${label}-${Date.now()}@test.local`,
        name: 'Owner',
        passwordHash: 'x',
        isAdmin: true,
      });
      const space = await storage.createSpace(`Undo ${label} ${Date.now()}`, actor.id);
      await authStore.setMembership(space.slug, actor.id, 'admin');
      const page = await storage.createPage({ space: space.slug, parentPath: '', title: 'Old title', kind: 'doc' });
      const before = snapshotPageChange(await storage.requireEntry(page.id));
      await storage.renameDocDirect(page.id, 'New title');
      const after = snapshotPageChange(await storage.requireEntry(page.id));
      await recordPageChange(actor.id, 'page.rename', page.id, space.slug, before, after);
      expect(await listPageChanges(actor.id, space.slug)).toHaveLength(1);
      return { actor, space };
    }

    it('does not show up in a NEW space that takes the same slug', async () => {
      const { actor, space } = await spaceWithOneChange('recreated');
      await storage.deleteSpace(space.slug, actor.id);
      // The trash keeps the slug reserved; once purged, the history is still there for insertSpaceRow to clear.
      await emptyTrash(actor, false, space.slug);
      expect(await listPageChanges(actor.id, space.slug)).toHaveLength(1);

      const again = await storage.createSpace(space.name, actor.id);
      try {
        expect(again.slug).toBe(space.slug); // the same name gives the same slug: this is the situation that used to leak
        await authStore.setMembership(again.slug, actor.id, 'admin');
        expect(await listPageChanges(actor.id, again.slug)).toEqual([]);
      } finally {
        await gitSync.flushAllPendingSyncs();
        await deleteTestSpace(again.slug);
      }
    });

    it('is kept while the space sits in the trash, so restoring the space brings it back', async () => {
      const { actor, space } = await spaceWithOneChange('restored');
      await storage.deleteSpace(space.slug, actor.id);
      expect(await listPageChanges(actor.id, space.slug)).toHaveLength(1); // nothing was destroyed by the deletion

      const row = await queryOne<{ id: string }>(`SELECT id FROM trash_items WHERE kind = 'space' AND page_id = $1`, [space.slug]);
      expect(row).toBeDefined();
      const restored = await restoreTrashItem(actor, row!.id, false);
      try {
        expect(restored.space).toBe(space.slug);
        expect(await listPageChanges(actor.id, restored.space)).toHaveLength(1);
      } finally {
        await gitSync.flushAllPendingSyncs();
        await deleteTestSpace(restored.space);
      }
    });
  });
});
