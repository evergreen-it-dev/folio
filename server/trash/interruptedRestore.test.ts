/**
 * An interrupted trash restore keeps the access rules: whatever step a process
 * stops at, the next start (or the next scan) finds the restored content as
 * restricted as it was when it was deleted.
 *
 * A "stopped process" is a restore that never returns from the step it was in:
 * nothing of it runs afterwards, and its in-process locks are forgotten
 * (`sim.epoch`), as after a real restart.
 */
import { execFile } from 'node:child_process';
import * as fs from 'node:fs/promises';
import * as path from 'node:path';
import { promisify } from 'node:util';
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import type { User } from '../../shared/contracts.js';
import { registerRepoWriteHook } from '../atomicWrite.js';
import * as authStore from '../auth/store.js';
import * as session from '../auth/session.js';
import { parseClusterConfig, type ClusterMode } from '../cluster/config.js';
import * as cluster from '../cluster/index.js';
import { installRepoWriteHook } from '../cluster/lateWrite.js';
import { PodRegistry } from '../cluster/registry.js';
import { acquireAllSpaces } from '../cluster/recovery.js';
import { query, queryOne } from '../db/pool.js';
import { allowDelete, deleteTestSpace, setUpTestSchema } from '../db/testSchema.js';
import { requireUnindexedFileAccess, userMayReadFile } from '../fileAccess.js';
import * as git from '../git.js';
import * as gitSync from '../gitSync.js';
import * as spaceFiles from '../spaceFiles.js';
import * as storage from '../storage.js';
import { withRestoreLock } from './restoreLock.js';
import { __setTrashRootForTests } from './paths.js';
import * as service from './service.js';

const sim = vi.hoisted(() => ({
  epoch: 0,
  onRename: undefined as undefined | ((from: string, to: string) => 'before' | 'after' | 'fail' | undefined),
  reached: undefined as undefined | (() => void),
  hung: [] as Array<() => void>,
  stop(): Promise<never> {
    return new Promise((_, reject) => {
      this.hung.push(() => reject(new Error('process stopped')));
      this.reached?.();
    });
  },
}));

vi.mock('node:fs/promises', async (importOriginal) => {
  const actual = await importOriginal<typeof import('node:fs/promises')>();
  const rename: typeof actual.rename = async (from, to) => {
    const stop = sim.onRename?.(String(from), String(to));
    if (!stop) return actual.rename(from, to);
    sim.onRename = undefined;
    if (stop === 'fail') throw new Error('rename refused');
    if (stop === 'after') await actual.rename(from, to);
    return sim.stop();
  };
  return { ...actual, rename, default: { ...actual, rename } };
});
vi.mock('../spaceLock.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../spaceLock.js')>();
  return { withLocalSpaceMutex: <T>(space: string, fn: () => Promise<T>, waitMs?: number) => actual.withLocalSpaceMutex(`${space}#${sim.epoch}`, fn, waitMs) };
});
vi.mock('./restoreLock.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('./restoreLock.js')>();
  return { withRestoreLock: <T>(id: string, busy: () => T, fn: () => Promise<T>) => actual.withRestoreLock(`${id}#${sim.epoch}`, busy, fn) };
});

let teardownSchema: () => Promise<void>;
let trashRoot: string;
let owner: User;
let member: User;
let count = 0;
const slugs: string[] = [];

beforeAll(async () => {
  teardownSchema = await setUpTestSchema();
  await fs.mkdir(path.dirname(storage.REPOS_DIR), { recursive: true });
  trashRoot = await fs.mkdtemp(path.join(path.dirname(storage.REPOS_DIR), '.trash-test-'));
  __setTrashRootForTests(trashRoot);
  const mkUser = (name: string) => authStore.createUser({ email: `interrupted-${name}-${Date.now()}@example.com`, name, passwordHash: 'x', isAdmin: false });
  owner = await mkUser('owner');
  member = await mkUser('member');
});

afterEach(async () => {
  sim.onRename = undefined;
  sim.reached = undefined;
  vi.restoreAllMocks();
  for (const release of sim.hung.splice(0)) release();
  await new Promise((resolve) => setTimeout(resolve, 300));
});

afterAll(async () => {
  await gitSync.flushAllPendingSyncs();
  for (const slug of slugs) await deleteTestSpace(slug).catch(() => {});
  await teardownSchema();
  __setTrashRootForTests(null);
  await fs.rm(trashRoot, { recursive: true, force: true }).catch(() => {});
});

async function makeSpace(): Promise<string> {
  const slug = (await storage.createSpace(`Interrupted ${Date.now()} ${count++}`, owner.id)).slug;
  slugs.push(slug, `${slug}-restored`);
  await authStore.setMembership(slug, owner.id, 'admin');
  await authStore.setMembership(slug, member.id, 'editor');
  return slug;
}

async function doc(space: string, parentPath: string, title: string): Promise<storage.PageIndexEntry> {
  const meta = await storage.createPage({ space, parentPath, title, kind: 'doc' });
  await storage.writeDocBody(meta.id, `# ${title}\n\nsecret words of ${title}\n`);
  return storage.requireEntry(meta.id);
}

const restrict = (pageId: string) => query('INSERT INTO page_access (page_id, owner_id) VALUES ($1, $2)', [pageId, owner.id]);

async function trashPage(pageId: string): Promise<string> {
  await storage.deletePage(pageId, owner.id, allowDelete);
  return (await queryOne<{ id: string }>('SELECT id FROM trash_items WHERE page_id = $1 ORDER BY deleted_at DESC', [pageId]))!.id;
}

async function trashSpace(slug: string): Promise<string> {
  await storage.deleteSpace(slug, owner.id);
  return (await queryOne<{ id: string }>(`SELECT id FROM trash_items WHERE space_slug = $1 AND kind = 'space'`, [slug]))!.id;
}

/** The role of the plain member and of the owner on an indexed page. */
async function roles(pageId: string): Promise<{ member: string | undefined; owner: string | undefined }> {
  const entry = await storage.getEntry(pageId);
  if (!entry) return { member: 'not indexed', owner: 'not indexed' };
  return { member: await session.effectivePageRole(member, entry), owner: await session.effectivePageRole(owner, entry) };
}
const RESTRICTED = { member: undefined, owner: 'editor' };

const rowOf = (id: string) => queryOne('SELECT * FROM trash_items WHERE id = $1', [id]);
const ruleOf = (pageId: string) => queryOne('SELECT 1 FROM page_access WHERE page_id = $1', [pageId]);
const exists = (abs: string) => fs.access(abs).then(() => true, () => false);
const inSpace = (space: string, rel: string) => path.join(storage.getSpaceDir(space), rel);
const fromTrash = (from: string) => from.startsWith(trashRoot + path.sep);

/** Restores until `sim.stop()` is reached, then "restarts". */
async function restoreAndStop(itemId: string): Promise<void> {
  const reached = new Promise<void>((resolve) => (sim.reached = resolve));
  const run = service.restoreTrashItem(owner, itemId, false);
  run.catch(() => undefined);
  await Promise.race([reached, run.then(() => Promise.reject(new Error('the restore finished: nothing stopped it')))]);
  sim.epoch++;
}

/** The start path: settle, adopt repositories, index. */
async function start(...spaces: string[]): Promise<void> {
  await (service as Partial<typeof service>).settlePendingRestores?.();
  await storage.registerReposOnBoot(spaces);
  for (const space of spaces) if (await storage.spaceExists(space)) await storage.scanSpaceForBoot(space);
}

describe('an interrupted restore keeps the access rules', { timeout: 30_000 }, () => {
  it('a) stopped right after the file moved', async () => {
    const space = await makeSpace();
    const page = await doc(space, '', 'Plan');
    await restrict(page.id);
    const item = await trashPage(page.id);
    sim.onRename = (from) => (fromTrash(from) ? 'after' : undefined);
    await restoreAndStop(item);

    await start(space);

    expect(await roles(page.id)).toEqual(RESTRICTED);
    expect(await rowOf(item)).toBeUndefined();
  });

  it('b) stopped before the children folder moved', async () => {
    const space = await makeSpace();
    const parent = await doc(space, '', 'Parent');
    const child = await doc(space, 'parent', 'Child');
    await restrict(parent.id);
    await restrict(child.id);
    const item = await trashPage(parent.id);
    sim.onRename = (from) => (fromTrash(from) ? 'after' : undefined);
    await restoreAndStop(item);
    expect(await exists(inSpace(space, child.relPath))).toBe(false);

    await start(space);

    expect(await exists(inSpace(space, child.relPath))).toBe(true);
    expect(await roles(parent.id)).toEqual(RESTRICTED);
    expect(await roles(child.id)).toEqual(RESTRICTED);
    expect(await rowOf(item)).toBeUndefined();
  });

  it('c) a pdf restored under a new name, also not served raw before it is indexed', async () => {
    const space = await makeSpace();
    await fs.writeFile(inSpace(space, 'deck.pdf'), '%PDF-1.4 secret');
    await storage.scanSpace(space);
    const pageId = (await storage.getEntryIdByExactPath(space, 'deck.pdf'))!;
    await restrict(pageId);
    const item = await trashPage(pageId);
    await fs.writeFile(inSpace(space, 'deck.pdf'), '%PDF-1.4 another file');
    sim.onRename = (from) => (fromTrash(from) ? 'after' : undefined);
    await restoreAndStop(item);
    await expect(requireUnindexedFileAccess(member, space, 'deck-restored.pdf')).rejects.toThrow();

    await start(space);

    const restored = (await storage.getEntryIdByExactPath(space, 'deck-restored.pdf'))!;
    expect(await roles(restored)).toEqual(RESTRICTED);
    expect((await roles((await storage.getEntryIdByExactPath(space, 'deck.pdf'))!)).member).toBe('editor');
    expect(await rowOf(item)).toBeUndefined();
  });

  it('d) a light-footprint document, whose id is not in the file', async () => {
    const space = await makeSpace();
    await query('UPDATE spaces SET light_footprint = true WHERE slug = $1', [space]);
    await storage.setSpaceRootPathCache(space, '', true);
    const page = await doc(space, '', 'Light');
    expect(await fs.readFile(inSpace(space, page.relPath), 'utf8')).not.toContain(page.id);
    await restrict(page.id);
    const item = await trashPage(page.id);
    sim.onRename = (from) => (fromTrash(from) ? 'after' : undefined);
    await restoreAndStop(item);

    await start(space);

    expect(await roles(page.id)).toEqual(RESTRICTED);
    expect(await rowOf(item)).toBeUndefined();
  });

  it('e) stopped before anything moved: no rule stays behind, and the restore works again', async () => {
    const space = await makeSpace();
    const page = await doc(space, '', 'Waiting');
    await restrict(page.id);
    const item = await trashPage(page.id);
    sim.onRename = (from) => (fromTrash(from) ? 'before' : undefined);
    await restoreAndStop(item);

    await start(space);

    expect(await ruleOf(page.id)).toBeUndefined();
    expect(await rowOf(item)).toMatchObject({ restoring: null });
    expect(await exists(inSpace(space, page.relPath))).toBe(false);
    await service.restoreTrashItem(owner, item, false);
    expect(await roles(page.id)).toEqual(RESTRICTED);
  });

  /** A restore in a live process whose scan fails. */
  async function failScan(): Promise<{ space: string; page: storage.PageIndexEntry; item: string }> {
    const space = await makeSpace();
    const page = await doc(space, '', 'Broken scan');
    await restrict(page.id);
    const item = await trashPage(page.id);
    const spy = vi.spyOn(storage, 'scanSpace').mockRejectedValueOnce(new Error('scan broke'));
    await expect(service.restoreTrashItem(owner, item, false)).rejects.toThrow('scan broke');
    spy.mockRestore();
    return { space, page, item };
  }

  it('f) the scan fails: an ordinary scan restricts the page and completes the restore', async () => {
    const { space, page, item } = await failScan();

    await storage.scanSpace(space);

    expect(await roles(page.id)).toEqual(RESTRICTED);
    expect(await rowOf(item)).toBeUndefined();
  });

  it('f) the scan fails: a second click completes', async () => {
    const { page, item } = await failScan();

    await expect(service.restoreTrashItem(owner, item, false)).resolves.toMatchObject({ pageId: page.id, restoredPath: page.relPath });

    expect(await rowOf(item)).toBeUndefined();
    expect(await roles(page.id)).toEqual(RESTRICTED);
  });

  it.each([
    ['under its own slug', false],
    ['under a -restored slug', true],
  ])('g) a space stopped before its row was written, %s: moved back, not adopted, restores again', async (_label, taken) => {
    const space = await makeSpace();
    const page = await doc(space, '', 'Inside');
    await restrict(page.id);
    const item = await trashSpace(space);
    const target = taken ? `${space}-restored` : space;
    if (taken) {
      await fs.mkdir(storage.getRepoDir(space));
      await fs.writeFile(path.join(storage.getRepoDir(space), 'keep.txt'), 'x');
    }
    sim.onRename = (from) => (fromTrash(from) ? 'after' : undefined);
    await restoreAndStop(item);

    await start(target);

    expect(await storage.spaceExists(target)).toBe(false);
    await expect(service.restoreTrashItem(owner, item, false)).resolves.toMatchObject({ space: target });
    expect(await roles(page.id)).toEqual(RESTRICTED);
    expect(await rowOf(item)).toBeUndefined();
    if (taken) await fs.rm(storage.getRepoDir(space), { recursive: true, force: true });
  });

  it('g) a space stopped between its row and the scan', async () => {
    const space = await makeSpace();
    const page = await doc(space, '', 'Inside');
    await restrict(page.id);
    const item = await trashSpace(space);
    vi.spyOn(storage, 'scanSpace').mockImplementation(() => sim.stop());
    await restoreAndStop(item);
    vi.restoreAllMocks();

    await start(space);

    expect(await roles(page.id)).toEqual(RESTRICTED);
    expect(await rowOf(item)).toBeUndefined();
  });

  it('h) purge and empty leave an arrived item alone', async () => {
    const { space, page, item } = await failScan();

    await expect(service.purgeTrashItem(owner, item, false)).rejects.toMatchObject({ status: 409 });
    expect(await service.emptyTrash(owner, false, space)).toEqual({ removed: 0 });

    expect(await rowOf(item)).toBeDefined();
    expect(await ruleOf(page.id)).toBeDefined();
    expect(await exists(inSpace(space, page.relPath))).toBe(true);
  });

  /** A restore stopped before anything moved: its rules and its marker are committed, its files are still in the trash. */
  async function stopBeforeMove(): Promise<{ space: string; page: storage.PageIndexEntry; item: string; file: string }> {
    const space = await makeSpace();
    const page = await doc(space, '', 'Not moved yet');
    await restrict(page.id);
    const item = await trashPage(page.id);
    sim.onRename = (from) => (fromTrash(from) ? 'before' : undefined);
    await restoreAndStop(item);
    const row = (await rowOf(item)) as { trash_path: string; restoring: unknown };
    expect(row.restoring).toMatchObject({ rules: [{ pageId: page.id }] });
    return { space, page, item, file: path.join(trashRoot, row.trash_path) };
  }

  async function sweepByRetention(item: string): Promise<void> {
    await query(`UPDATE trash_items SET deleted_at = now() - interval '30 days' WHERE id = $1`, [item]);
    await query('INSERT INTO trash_settings (id, retention_days) VALUES (1, 7) ON CONFLICT (id) DO UPDATE SET retention_days = 7');
    try {
      await service.listTrash(owner, false);
    } finally {
      await query('UPDATE trash_settings SET retention_days = NULL WHERE id = 1');
    }
  }

  it.each<[string, (item: string, space: string) => Promise<void>]>([
    ['one by one', (item) => expect(service.purgeTrashItem(owner, item, false)).rejects.toMatchObject({ status: 409 })],
    ['with "empty the trash"', async (_item, space) => expect(await service.emptyTrash(owner, false, space)).toEqual({ removed: 0 })],
    ['by the retention period', sweepByRetention],
  ])('h) an item whose restore stopped before its files moved is not purged %s, and restores afterwards', async (_way, purge) => {
    const { space, page, item, file } = await stopBeforeMove();

    await purge(item, space);

    expect(await rowOf(item)).toMatchObject({ restoring: { rules: [{ pageId: page.id }] } });
    expect(await ruleOf(page.id)).toBeDefined();
    expect(await exists(file)).toBe(true);
    await service.restoreTrashItem(owner, item, false);
    expect(await roles(page.id)).toEqual(RESTRICTED);
  });

  it('h) purging a deleted space leaves a page item whose restore stopped before its files moved', async () => {
    const { space, item, file } = await stopBeforeMove();
    const { restoring } = (await rowOf(item)) as { restoring: unknown };
    const spaceItem = await trashSpace(space);
    // Not a state a stopped process leaves: the deletion of the space settled the restore. The marker is written directly, to test the guard of purgeDeletedSpaceLeftovers.
    await query('UPDATE trash_items SET restoring = $2::jsonb WHERE id = $1', [item, JSON.stringify(restoring)]);

    await service.purgeTrashItem(owner, spaceItem, false);

    expect(await rowOf(spaceItem)).toBeUndefined();
    expect(await rowOf(item)).toBeDefined();
    expect(await exists(file)).toBe(true);
  });

  /** A restore of box/plan.md stopped before its children folder moved, whose moved file is lost since. `at` = the four places its content can be. */
  async function loseMovedFile(before?: (item: string, space: string, plan: storage.PageIndexEntry) => Promise<void>) {
    const space = await makeSpace();
    await doc(space, '', 'Box');
    const plan = await doc(space, 'box', 'Plan');
    const child = await doc(space, 'box/plan', 'Child');
    await restrict(plan.id);
    await restrict(child.id);
    const item = await trashPage(plan.id);
    await before?.(item, space, plan);
    sim.onRename = (from) => (fromTrash(from) ? 'after' : undefined);
    await restoreAndStop(item);
    const row = (await rowOf(item)) as { trash_path: string; restoring: { item: string; inserted: string[]; childDir: { from: string; to: string } } };
    const { childDir, inserted } = row.restoring;
    const at = {
      trash: path.join(trashRoot, row.trash_path),
      moved: path.join(storage.REPOS_DIR, row.restoring.item),
      childrenInTrash: path.join(trashRoot, childDir.from),
      childrenMoved: path.join(storage.REPOS_DIR, childDir.to),
    };
    await fs.rm(at.moved);
    return { space, plan, child, item, inserted, at };
  }

  it('h) an item gone from everywhere is purged with the rules its restore inserted, except that of a page indexed meanwhile', async () => {
    // Another page holds the id of the plan, so its rule waits under a placeholder.
    const { space, child, item, inserted, at } = await loseMovedFile((id, slug, plan) => tookId(id, slug, 'copy.md', plan.id));
    await fs.rm(at.childrenInTrash, { recursive: true });
    await withId(space, 'live.md', child.id);
    const placeholder = inserted.find((id) => id.startsWith('restoring-'))!;
    expect(inserted.sort()).toEqual([child.id, placeholder].sort());
    expect(await ruleOf(placeholder)).toBeDefined();

    await expect(service.purgeTrashItem(owner, item, false)).resolves.toEqual({ ok: true });

    expect(await rowOf(item)).toBeUndefined();
    expect(await ruleOf(placeholder)).toBeUndefined();
    expect(await roles(child.id)).toEqual(RESTRICTED);
  });

  it('h) purging a deleted space takes a page item gone from everywhere along and frees the slug', async () => {
    const { space, item, at } = await loseMovedFile();
    await fs.rm(at.childrenInTrash, { recursive: true });
    const spaceItem = await trashSpace(space);
    expect(await rowOf(item)).toMatchObject({ restoring: { version: 1 } });

    await service.purgeTrashItem(owner, spaceItem, false);

    expect(await rowOf(item)).toBeUndefined();
    expect(await storage.isSpaceSlugTaken(space)).toBe(false);
  });

  it('h) an item whose moved file is lost and whose children are still in the trash is purged only when asked for by itself', async () => {
    // Another page holds the id of the plan, so its rule waits under a placeholder only the marker names.
    const { space, child, item, inserted, at } = await loseMovedFile((id, slug, plan) => tookId(id, slug, 'copy.md', plan.id));
    expect(inserted).toHaveLength(2);
    await expect(service.restoreTrashItem(owner, item, false)).rejects.toMatchObject({ status: 404 });

    expect(await service.emptyTrash(owner, false, space)).toEqual({ removed: 0 });
    await sweepByRetention(item);
    expect(await rowOf(item)).toBeDefined();
    expect(await ruleOf(child.id)).toBeDefined();
    expect(await exists(at.childrenInTrash)).toBe(true);

    await expect(service.purgeTrashItem(owner, item, false)).resolves.toEqual({ ok: true });

    expect(await rowOf(item)).toBeUndefined();
    expect(await exists(at.childrenInTrash)).toBe(false);
    for (const id of inserted) expect(await ruleOf(id)).toBeUndefined();
  });

  it('h) purging a deleted space keeps such an item; purging the item by itself then frees the slug', async () => {
    const { space, item, inserted, at } = await loseMovedFile();
    const spaceItem = await trashSpace(space);

    await service.purgeTrashItem(owner, spaceItem, false);

    expect(await rowOf(spaceItem)).toBeUndefined();
    expect(await rowOf(item)).toBeDefined();
    expect(await exists(at.childrenInTrash)).toBe(true);
    expect(await storage.isSpaceSlugTaken(space)).toBe(true);

    await expect(service.purgeTrashItem({ ...owner, isAdmin: true }, item, false)).resolves.toEqual({ ok: true });

    expect(await rowOf(item)).toBeUndefined();
    expect(await exists(at.childrenInTrash)).toBe(false);
    for (const id of inserted) expect(await ruleOf(id)).toBeUndefined();
    expect(await storage.isSpaceSlugTaken(space)).toBe(false);
  });

  /** `loseMovedFile` with its children still in the trash, then `change`. */
  const stuckThen = (change: (lost: Awaited<ReturnType<typeof loseMovedFile>>) => Promise<unknown>) => async () => {
    const lost = await loseMovedFile();
    await change(lost);
    expect(await exists(lost.at.childrenInTrash)).toBe(true);
    return lost;
  };

  it.each<[string, () => Promise<{ space: string; item: string }>]>([
    ['its children are in the trash and its main file is back there', stuckThen(({ at }) => fs.writeFile(at.trash, '# Plan\n'))],
    ['its children are in the trash and its main file is back at the destination', stuckThen(({ at }) => fs.writeFile(at.moved, '# Plan\n'))],
    ['its children are in the trash and at the destination', stuckThen(({ at }) => fs.mkdir(at.childrenMoved, { recursive: true }))],
    [
      'its children are in the trash and its destination cannot be read',
      stuckThen(async ({ space }) => {
        await fs.rm(inSpace(space, 'box'), { recursive: true });
        await fs.symlink('box', inSpace(space, 'box')); // a loop: ELOOP, also for root
      }),
    ],
    [
      'its children are in the trash and its marker has an unknown version',
      stuckThen(({ item }) => query(`UPDATE trash_items SET restoring = jsonb_set(restoring, '{version}', '9') WHERE id = $1`, [item])),
    ],
    [
      'its children are at the destination',
      async () => {
        const lost = await loseMovedFile();
        await fs.mkdir(path.dirname(lost.at.childrenMoved), { recursive: true });
        await fs.rename(lost.at.childrenInTrash, lost.at.childrenMoved);
        return lost;
      },
    ],
    [
      'its destination cannot be read',
      async () => {
        const lost = await loseMovedFile();
        await fs.rm(lost.at.childrenInTrash, { recursive: true });
        await fs.rm(inSpace(lost.space, 'box'), { recursive: true });
        await fs.symlink('box', inSpace(lost.space, 'box')); // a loop: ELOOP, also for root
        return lost;
      },
    ],
    [
      'its marker is unreadable',
      async () => {
        const lost = await loseMovedFile();
        await fs.rm(lost.at.childrenInTrash, { recursive: true });
        await query(`UPDATE trash_items SET restoring = jsonb_build_object('version', 9, 'space', $2::text) WHERE id = $1`, [lost.item, lost.space]);
        return lost;
      },
    ],
    [
      'its marker is JSON null',
      async () => {
        const lost = await loseMovedFile();
        await fs.rm(lost.at.childrenInTrash, { recursive: true });
        await query(`UPDATE trash_items SET restoring = 'null'::jsonb WHERE id = $1`, [lost.item]);
        return lost;
      },
    ],
    [
      'it is a space whose content arrived before the space was registered',
      async () => {
        const space = await makeSpace();
        const item = await trashSpace(space);
        sim.onRename = (from) => (fromTrash(from) ? 'after' : undefined);
        await restoreAndStop(item);
        return { space, item };
      },
    ],
    [
      'it is a space that is registered again',
      async () => {
        const space = await makeSpace();
        const item = await trashSpace(space);
        vi.spyOn(storage, 'scanSpace').mockImplementation(() => sim.stop());
        await restoreAndStop(item);
        vi.restoreAllMocks();
        await fs.rm(storage.getRepoDir(space), { recursive: true });
        return { space, item };
      },
    ],
  ])('h) an item whose restore is not finished is not purged when %s', async (_why, arrange) => {
    const { space, item } = await arrange();

    await expect(service.purgeTrashItem(owner, item, false)).rejects.toMatchObject({ status: 409 });
    expect(await service.emptyTrash(owner, false, space)).toEqual({ removed: 0 });

    expect(await rowOf(item)).toBeDefined();
    await query('UPDATE trash_items SET restoring = NULL WHERE id = $1', [item]);
  });

  it.each([
    ['nowhere', false],
    ['only in the trash, as children', true],
  ])('h) an item another process is restoring is not purged when its content seems to be %s', async (_where, childrenLeft) => {
    const { item, at } = await loseMovedFile();
    if (!childrenLeft) await fs.rm(at.childrenInTrash, { recursive: true });

    await withRestoreLock(
      item,
      () => Promise.reject(new Error('lock not taken')),
      () => expect(service.purgeTrashItem(owner, item, false)).rejects.toMatchObject({ status: 409 }),
    );

    await expect(service.purgeTrashItem(owner, item, false)).resolves.toEqual({ ok: true });
  });

  it('h) deleting a folder around an arrived page finishes the restore first, so the rule goes along', async () => {
    const space = await makeSpace();
    const parent = await doc(space, '', 'Box');
    const child = await doc(space, 'box', 'Kept');
    await restrict(child.id);
    const item = await trashPage(child.id);
    const spy = vi.spyOn(storage, 'scanSpace').mockRejectedValueOnce(new Error('scan broke'));
    await expect(service.restoreTrashItem(owner, item, false)).rejects.toThrow('scan broke');
    spy.mockRestore();

    const again = await trashPage(parent.id);

    expect(await rowOf(item)).toBeUndefined();
    expect((await rowOf(again)) as { payload: unknown }).toMatchObject({ payload: { access: [{ pageId: child.id }] } });
  });

  it('i) a new leader settles before it recovers and scans', async () => {
    const space = await makeSpace();
    // Only the settling step moves a children folder: a scan alone would leave it in the trash.
    const page = await doc(space, '', 'Parent');
    const child = await doc(space, 'parent', 'Child');
    await restrict(page.id);
    const item = await trashPage(page.id);
    sim.onRename = (from) => (fromTrash(from) ? 'after' : undefined);
    await restoreAndStop(item);
    vi.spyOn(storage, 'prepareSpacesRegistry').mockResolvedValue([space]);
    const registry = new PodRegistry();
    const real = git.recoverHeld;
    const atRecovery: boolean[] = [];
    vi.spyOn(git, 'recoverHeld').mockImplementation(async (...args) => {
      atRecovery.push(await exists(inSpace(space, child.relPath)));
      return real(...args);
    });

    await acquireAllSpaces(
      { podId: 'p', term: 1n, generation: 1, signal: new AbortController().signal, isStillAcquiring: () => true },
      { registry, sweepIntervalMs: 60_000 },
    );
    await registry.drainAll();

    expect(atRecovery).toEqual([true]);
    expect(await roles(page.id)).toEqual(RESTRICTED);
    expect(await roles(child.id)).toEqual(RESTRICTED);
    expect(await rowOf(item)).toBeUndefined();
  });

  it('j) a folder somebody else put at the destination: the item goes back to the trash and restores under a free name', async () => {
    const space = await makeSpace();
    const parent = await doc(space, '', 'Parent');
    const child = await doc(space, 'parent', 'Child');
    await restrict(parent.id);
    const item = await trashPage(parent.id);
    sim.onRename = (from) => (fromTrash(from) ? 'after' : undefined);
    await restoreAndStop(item);
    await fs.mkdir(inSpace(space, 'parent'));
    await fs.writeFile(inSpace(space, 'parent/child.md'), '# Somebody else\n');

    await start(space);

    expect(await fs.readFile(inSpace(space, 'parent/child.md'), 'utf8')).toContain('Somebody else');
    expect(await exists(inSpace(space, parent.relPath))).toBe(false);
    expect(await rowOf(item)).toMatchObject({ restoring: null });

    await expect(service.restoreTrashItem(owner, item, false)).resolves.toMatchObject({ restoredPath: 'parent-restored.md' });
    expect(await roles(parent.id)).toEqual(RESTRICTED);
    expect(await roles(child.id)).toEqual(RESTRICTED);
  });

  it('k) a commit between the stop and the start leaves the restricted file out', async () => {
    const space = await makeSpace();
    const page = await doc(space, '', 'Private');
    await restrict(page.id);
    const item = await trashPage(page.id);
    sim.onRename = (from) => (fromTrash(from) ? 'after' : undefined);
    await restoreAndStop(item);
    await fs.writeFile(inSpace(space, 'open.md'), '# Open\n');
    // Restricted pages are left out only of a repository that can leave the server.
    await promisify(execFile)('git', ['remote', 'add', 'origin', path.join(trashRoot, 'remote.git')], { cwd: storage.getRepoDir(space) });

    await git.commitAll(storage.getRepoDir(space), 'sync', { name: 'Test', email: 'test@example.com' });

    const tracked = (await promisify(execFile)('git', ['ls-files'], { cwd: storage.getRepoDir(space) })).stdout.split('\n');
    expect(tracked).toContain('open.md');
    expect(tracked).not.toContain(page.relPath);
  });

  /** A restricted pdf whose restore stopped at a failed scan. */
  async function failedPdf(): Promise<{ space: string; pageId: string }> {
    const space = await makeSpace();
    await fs.writeFile(inSpace(space, 'deck.pdf'), '%PDF-1.4 secret');
    await storage.scanSpace(space);
    const pageId = (await storage.getEntryIdByExactPath(space, 'deck.pdf'))!;
    await restrict(pageId);
    const item = await trashPage(pageId);
    const spy = vi.spyOn(storage, 'scanSpace').mockRejectedValueOnce(new Error('scan broke'));
    await expect(service.restoreTrashItem(owner, item, false)).rejects.toThrow('scan broke');
    spy.mockRestore();
    return { space, pageId };
  }

  it('a honoured rule is not applied to another file later: moved page stays restricted, a new file at the old path is open', async () => {
    const { space, pageId } = await failedPdf();
    await storage.scanSpace(space);
    await doc(space, '', 'Box');
    await fs.mkdir(inSpace(space, 'box'), { recursive: true });
    await storage.movePage(pageId, 'box');
    await fs.writeFile(inSpace(space, 'deck.pdf'), '%PDF-1.4 new');
    await storage.scanSpace(space);

    expect(await roles(pageId)).toEqual(RESTRICTED);
    expect((await storage.getEntry(pageId))!.relPath).toBe('box/deck.pdf');
    expect((await roles((await storage.getEntryIdByExactPath(space, 'deck.pdf'))!)).member).toBe('editor');
  });

  it('a page its owner opened after the restore stays open on the next scan', async () => {
    const { space, pageId } = await failedPdf();
    await storage.scanSpace(space);
    expect(await roles(pageId)).toEqual(RESTRICTED);

    await query('DELETE FROM page_access WHERE page_id = $1', [pageId]);
    await storage.scanSpace(space);

    expect((await roles(pageId)).member).toBe('editor');
  });

  it('an item that cannot complete keeps only the rules still to apply', async () => {
    const space = await makeSpace();
    const parent = await doc(space, '', 'Parent');
    const fine = await doc(space, 'parent', 'Fine');
    const broken = await doc(space, 'parent', 'Broken');
    await restrict(fine.id);
    await restrict(broken.id);
    const item = await trashPage(parent.id);
    await query(`CREATE FUNCTION refuse_broken() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN RAISE EXCEPTION 'no index'; END $$`);
    await query(`CREATE TRIGGER refuse_broken BEFORE INSERT ON pages_index FOR EACH ROW WHEN (NEW.id = '${broken.id}') EXECUTE PROCEDURE refuse_broken()`);
    try {
      await service.restoreTrashItem(owner, item, false);
      expect((await rowOf(item)) as object).toMatchObject({ restoring: { rules: [{ pageId: broken.id }] } });
      await query('DELETE FROM page_access WHERE page_id = $1', [fine.id]);
      await storage.scanSpace(space);
      expect((await roles(fine.id)).member).toBe('editor');
      expect(await ruleOf(broken.id)).toBeDefined();
    } finally {
      await query('DROP TRIGGER refuse_broken ON pages_index');
      await query('DROP FUNCTION refuse_broken()');
    }
    await storage.scanSpace(space);
    expect(await roles(broken.id)).toEqual(RESTRICTED);
    expect(await rowOf(item)).toBeUndefined();
  });

  it('moving the folder around an unfinished restore finishes it first', async () => {
    const space = await makeSpace();
    const parent = await doc(space, '', 'Box');
    const child = await doc(space, 'box', 'Kept');
    const other = await doc(space, '', 'Other');
    await fs.mkdir(inSpace(space, 'other'), { recursive: true });
    await restrict(child.id);
    const item = await trashPage(child.id);
    const spy = vi.spyOn(storage, 'scanSpace').mockRejectedValueOnce(new Error('scan broke'));
    await expect(service.restoreTrashItem(owner, item, false)).rejects.toThrow('scan broke');
    spy.mockRestore();

    await storage.movePage(parent.id, other.relPath.replace(/\.md$/, ''));

    expect(await rowOf(item)).toBeUndefined();
    expect((await storage.getEntry(child.id))!.relPath).toBe('other/box/kept.md');
    expect(await roles(child.id)).toEqual(RESTRICTED);
  });

  it('a delete that finishes a restore asks for permission again', async () => {
    const space = await makeSpace();
    const parent = await doc(space, '', 'Box');
    const child = await doc(space, 'box', 'Kept');
    const item = await trashPage(child.id);
    const spy = vi.spyOn(storage, 'scanSpace').mockRejectedValueOnce(new Error('scan broke'));
    await expect(service.restoreTrashItem(owner, item, false)).rejects.toThrow('scan broke');
    spy.mockRestore();
    const asked = vi.fn(async () => {});

    await storage.deletePage(parent.id, owner.id, asked);

    expect(asked).toHaveBeenCalledTimes(2);
    expect(asked.mock.calls[1]).toMatchObject([{ id: parent.id, relPath: 'box.md' }]);
  });

  it('an unreadable marker does not stop the start or another space', async () => {
    const bad = await makeSpace();
    const good = await makeSpace();
    const badPage = await doc(bad, '', 'Bad');
    const nullPage = await doc(bad, '', 'Null');
    const page = await doc(good, '', 'Good');
    await restrict(page.id);
    const badItem = await trashPage(badPage.id);
    const nullItem = await trashPage(nullPage.id);
    await query(`UPDATE trash_items SET restoring = jsonb_build_object('version', 9, 'space', $2::text) WHERE id = $1`, [badItem, bad]);
    await query(`UPDATE trash_items SET restoring = 'null'::jsonb WHERE id = $1`, [nullItem]);
    const item = await trashPage(page.id);
    sim.onRename = (from) => (fromTrash(from) ? 'after' : undefined);
    await restoreAndStop(item);

    await start(good);

    expect(await roles(page.id)).toEqual(RESTRICTED);
    await expect(storage.scanSpace(bad)).rejects.toThrow('unreadable restore marker');
    await query('UPDATE trash_items SET restoring = NULL WHERE id = ANY($1::uuid[])', [[badItem, nullItem]]);
  });

  async function withId(space: string, rel: string, id: string): Promise<void> {
    await fs.writeFile(inSpace(space, rel), `---\nid: ${id}\n---\n# Live copy\n`);
    await storage.scanSpace(space);
  }

  /** `withId` as an earlier version let it happen: a file could take the id of a restricted page in the trash. */
  async function tookId(item: string, space: string, rel: string, id: string): Promise<void> {
    await query("UPDATE trash_items SET restoring = '{}' WHERE id = $1", [item]); // an item being restored holds no id
    await withId(space, rel, id);
    await query('UPDATE trash_items SET restoring = NULL WHERE id = $1', [item]);
    expect(await storage.getEntryIdByExactPath(space, rel)).toBe(id);
  }

  it('an id another page of the space holds meanwhile: that page stays open, the restored copy is restricted', async () => {
    const space = await makeSpace();
    const page = await doc(space, '', 'Plan');
    await restrict(page.id);
    const item = await trashPage(page.id);
    await tookId(item, space, 'plan.md', page.id);

    await service.restoreTrashItem(owner, item, false);

    expect((await roles(page.id)).member).toBe('editor');
    expect(await roles((await storage.getEntryIdByExactPath(space, 'plan-restored.md'))!)).toEqual(RESTRICTED);
    expect(await rowOf(item)).toBeUndefined();
    expect(await query("SELECT 1 FROM page_access WHERE page_id LIKE 'restoring-%'")).toEqual([]);
  });

  it('a space restore: an id a page of another space holds meanwhile stays open there', async () => {
    const space = await makeSpace();
    const elsewhere = await makeSpace();
    const page = await doc(space, '', 'Inside');
    await restrict(page.id);
    const item = await trashSpace(space);
    await tookId(item, elsewhere, 'copy.md', page.id);

    await service.restoreTrashItem(owner, item, false);

    expect((await roles(page.id)).member).toBe('editor');
    expect(await roles((await storage.getEntryIdByExactPath(space, page.relPath))!)).toEqual(RESTRICTED);
  });

  it('undoing a restore keeps the rule of a page that is indexed meanwhile', async () => {
    const space = await makeSpace();
    const page = await doc(space, '', 'Plan');
    await restrict(page.id);
    const item = await trashPage(page.id);
    sim.onRename = (from) => (fromTrash(from) ? 'before' : undefined);
    await restoreAndStop(item);
    await withId(space, 'live.md', page.id);

    await start(space);

    expect(await roles(page.id)).toEqual(RESTRICTED);
  });

  it('a scan-ignored destination completes, and deleting the space keeps the rule', async () => {
    const space = await makeSpace();
    await fs.mkdir(inSpace(space, 'skip'));
    await fs.writeFile(inSpace(space, 'skip/note.md'), '# Note\n');
    await storage.scanSpace(space);
    const pageId = (await storage.getEntryIdByExactPath(space, 'skip/note.md'))!;
    await restrict(pageId);
    const item = await trashPage(pageId);
    await query(`UPDATE spaces SET scan_ignore = ARRAY['skip/'] WHERE slug = $1`, [space]);

    await service.restoreTrashItem(owner, item, false);

    expect(await rowOf(item)).toBeUndefined();
    await expect(requireUnindexedFileAccess(member, space, 'skip/note.md')).rejects.toThrow();
    const spaceItem = await trashSpace(space);
    expect((await rowOf(spaceItem)) as object).toMatchObject({ payload: { access: [{ pageId, relPath: 'skip/note.md' }] } });
  });

  it('a raw file is closed by every rule over it, without regard to case; other attachments stay open', async () => {
    const space = await makeSpace();
    const secret = await doc(space, '', 'Secret');
    await doc(space, '', 'Open');
    await restrict(secret.id);
    const rule = async (id: string, last: string, user: User) => query('INSERT INTO page_access (page_id, owner_id, space_slug, last_path) VALUES ($1,$2,$3,$4)', [id, user.id, space, last]);
    await rule(`gone-${space}`, 'gone/index.md', owner);
    await rule(`mine-${space}`, 'two.pdf', member);
    await rule(`theirs-${space}`, 'two.pdf', owner);
    await rule(`table-${space}`, 'week.table.md', owner);
    const put = async (rel: string) => {
      await fs.mkdir(path.dirname(inSpace(space, rel)), { recursive: true });
      await fs.writeFile(inSpace(space, rel), 'x');
    };
    for (const rel of ['gone/child.png', 'GONE/Child.png', 'two.pdf', 'secret/below.pdf', 'week/cell.png', 'picture.png', 'plain/picture.png']) await put(rel);

    for (const rel of ['gone/child.png', 'GONE/Child.png', 'two.pdf', 'secret/below.pdf', 'week/cell.png']) {
      await expect(requireUnindexedFileAccess(member, space, rel), rel).rejects.toThrow();
      await expect(requireUnindexedFileAccess(owner, space, rel), rel)[rel === 'two.pdf' ? 'rejects' : 'resolves'][rel === 'two.pdf' ? 'toThrow' : 'toBeUndefined']();
    }
    await put('secret/shown.png');
    for (const rel of ['picture.png', 'plain/picture.png', 'secret/shown.png']) await expect(requireUnindexedFileAccess(member, space, rel), rel).resolves.toBeUndefined();
  });

  it('a restore another process is working on is still ruled by the scan', async () => {
    const space = await makeSpace();
    const page = await doc(space, '', 'Busy');
    await restrict(page.id);
    const item = await trashPage(page.id);
    sim.onRename = (from) => (fromTrash(from) ? 'after' : undefined);
    await restoreAndStop(item);

    await withRestoreLock(
      item,
      () => Promise.reject(new Error('lock not taken')),
      () => start(space),
    );

    expect(await roles(page.id)).toEqual(RESTRICTED);
  });

  it('a space restore that cannot be settled is not adopted', async () => {
    const space = await makeSpace();
    await restrict((await doc(space, '', 'Inside')).id);
    const item = await trashSpace(space);
    await fs.mkdir(storage.getRepoDir(space));
    await fs.writeFile(path.join(storage.getRepoDir(space), 'keep.txt'), 'x');
    sim.onRename = (from) => (fromTrash(from) ? 'after' : undefined);
    await restoreAndStop(item);
    // The move back to the trash fails.
    sim.onRename = () => 'fail';

    await start(`${space}-restored`);

    expect(await rowOf(item)).toMatchObject({ restoring: { committed: false } });
    expect(await exists(path.join(storage.getRepoDir(`${space}-restored`), 'index.md'))).toBe(true);
    expect(await storage.spaceExists(`${space}-restored`)).toBe(false);
    await fs.rm(storage.getRepoDir(space), { recursive: true, force: true });
  });

  it('a scan that began before the files moved completes nothing', async () => {
    const space = await makeSpace();
    await fs.writeFile(inSpace(space, 'deck.pdf'), '%PDF-1.4 secret');
    await storage.scanSpace(space);
    const pageId = (await storage.getEntryIdByExactPath(space, 'deck.pdf'))!;
    await restrict(pageId);
    const item = await trashPage(pageId);
    await fs.writeFile(inSpace(space, 'deck.pdf'), '%PDF-1.4 another file');
    // An earlier scan that has walked the space and not finished yet.
    let release!: () => void;
    let walked!: () => void;
    const paused = new Promise<void>((resolve) => (walked = resolve));
    const real = spaceFiles.syncScannedFiles;
    vi.spyOn(spaceFiles, 'syncScannedFiles').mockImplementationOnce(async (...args) => {
      walked();
      await new Promise<void>((resolve) => (release = resolve));
      return real(...args);
    });
    const earlier = storage.scanSpace(space);
    await paused;
    const spy = vi.spyOn(storage, 'scanSpace').mockRejectedValueOnce(new Error('scan broke'));
    await expect(service.restoreTrashItem(owner, item, false)).rejects.toThrow('scan broke');
    spy.mockRestore();

    release();
    await earlier;

    expect(await rowOf(item)).toBeDefined();
    await storage.scanSpace(space);
    expect(await roles((await storage.getEntryIdByExactPath(space, 'deck-restored.pdf'))!)).toEqual(RESTRICTED);
  });

  it('a leftover rule at a path another page holds now hides nothing, also after the space went through the trash', async () => {
    const space = await makeSpace();
    const old = await doc(space, '', 'Box');
    await restrict(old.id);
    await fs.rm(inSpace(space, 'box.md'));
    await storage.scanSpace(space);
    await withId(space, 'box.md', `new-${space}`);
    await fs.mkdir(inSpace(space, 'box'));
    await fs.writeFile(inSpace(space, 'box/pic.png'), 'x');

    await expect(requireUnindexedFileAccess(member, space, 'box/pic.png')).resolves.toBeUndefined();

    await service.restoreTrashItem(owner, await trashSpace(space), false);
    expect((await roles(`new-${space}`)).member).toBe('editor');
  });

  it('a copy of a restricted page in another space is as closed as the page', async () => {
    const space = await makeSpace();
    const elsewhere = await makeSpace();
    const page = await doc(space, '', 'Original');
    await restrict(page.id);
    await fs.writeFile(inSpace(elsewhere, 'copy.md'), `---\nid: ${page.id}\n---\n# Copy\n`);

    await expect(requireUnindexedFileAccess(member, elsewhere, 'copy.md')).rejects.toThrow();
  });

  it('a slug rename is not held back by an unfinished restore of a neighbour', async () => {
    const space = await makeSpace();
    const page = await doc(space, '', 'Gone');
    const other = await doc(space, '', 'Neighbour');
    const item = await trashPage(page.id);
    sim.onRename = (from) => (fromTrash(from) ? 'after' : undefined);
    await restoreAndStop(item);

    await withRestoreLock(
      item,
      () => Promise.reject(new Error('lock not taken')),
      async () => {
        await expect(storage.renamePageSlug(other.id, 'renamed')).resolves.toBeDefined();
      },
    );
  });
});

/**
 * Two protections keep an interrupted restore closed, and each hides the loss of the other from a test that only looks
 * at the end: the rules committed before the first rename (insertMarkerRules), and the rules every scan takes from the
 * marker (restoringForScan). Each test here fails when its own protection alone is gone.
 */
describe.each<ClusterMode>(['off', 'hot-standby'])('each protection of an interrupted restore on its own (cluster mode %s)', { timeout: 30_000 }, (mode) => {
  let reader: User;
  let lease: cluster.HeldLease | null = null;

  /** This process becomes the next leader, in PostgreSQL and in the local runtime. */
  async function takeLease(): Promise<cluster.HeldLease> {
    const [row] = await query<{ term: string }>(
      `UPDATE cluster_instance_lease SET holder_pod_id = 'pod-' || (term + 1), term = term + 1, lease_until = now() + interval '1 hour' WHERE id = 1 RETURNING term`,
    );
    lease = { podId: `pod-${row.term}`, term: BigInt(row.term), generation: Number(row.term) };
    return lease;
  }

  beforeAll(async () => {
    reader = await authStore.createUser({ email: `interrupted-reader-${mode}-${Date.now()}@example.com`, name: 'reader', passwordHash: 'x', isAdmin: false });
    if (mode === 'off') return;
    cluster.configureCluster(parseClusterConfig({ FOLIO_CLUSTER_MODE: mode, FOLIO_SECRET: 'x'.repeat(32) }));
    cluster.setClusterRuntime({
      state: 'active',
      podId: 'test-pod',
      isServing: () => lease !== null,
      getHeldLease: () => lease,
      fencePod: () => {
        lease = null;
      },
    });
    installRepoWriteHook();
    await takeLease();
  });

  afterAll(() => {
    registerRepoWriteHook(null);
    cluster.setClusterRuntime(null);
    cluster.configureCluster(null);
  });

  /** What the next process does before it serves: the start in single-instance mode, the acquisition by a new leader in hot standby. */
  async function recover(space: string): Promise<void> {
    if (mode === 'off') return start(space);
    const held = await takeLease();
    vi.spyOn(storage, 'prepareSpacesRegistry').mockResolvedValue([space]);
    const registry = new PodRegistry();
    const abort = new AbortController();
    try {
      await acquireAllSpaces({ ...held, signal: abort.signal, isStillAcquiring: () => true }, { registry, sweepIntervalMs: 60_000 });
    } finally {
      abort.abort();
      await registry.drainAll();
    }
  }

  const people = () => ({ owner, member, reader });

  async function mayReadFile(space: string, relPath: string): Promise<Record<string, boolean>> {
    const out: Record<string, boolean> = {};
    for (const [name, user] of Object.entries(people())) out[name] = await userMayReadFile(user, space)(relPath);
    return out;
  }

  /** Every person's role on every page, and whether they get its raw file. */
  async function decisions(space: string, pages: storage.PageIndexEntry[]): Promise<Record<string, unknown>> {
    const out: Record<string, unknown> = {};
    for (const { id, relPath } of pages) {
      const entry = await storage.getEntry(id);
      const role: Record<string, string> = {};
      for (const [name, user] of Object.entries(people())) role[name] = entry ? ((await session.effectivePageRole(user, entry)) ?? 'none') : 'not indexed';
      out[relPath] = { role, file: await mayReadFile(space, relPath) };
    }
    return out;
  }

  const rulesOf = (pageIds: string[]) =>
    query(
      `SELECT a.page_id, a.owner_id, a.space_slug, a.last_path,
              (SELECT json_agg(json_build_object('user', g.user_id, 'role', g.role)) FROM page_access_grants g WHERE g.page_id = a.page_id) AS grants
         FROM page_access a WHERE a.page_id = ANY($1::text[]) ORDER BY a.last_path`,
      [pageIds],
    );

  /** A restricted page (one reader let in) over an open page and a page restricted further, deleted; its restore stopped right after the first rename. */
  async function stopAfterFirstRename() {
    const space = await makeSpace();
    await authStore.setMembership(space, reader.id, 'editor');
    const plan = await doc(space, '', 'Plan');
    const inherits = await doc(space, 'plan', 'Inherits');
    const narrower = await doc(space, 'plan', 'Narrower');
    const open = await doc(space, '', 'Open');
    await restrict(plan.id);
    await query(`INSERT INTO page_access_grants (page_id, user_id, role) VALUES ($1, $2, 'viewer')`, [plan.id, reader.id]);
    await restrict(narrower.id);
    const pages = [plan, inherits, narrower, open];
    const restricted = [plan.id, narrower.id];
    const before = { decisions: await decisions(space, pages), rules: await rulesOf(restricted) };
    expect(before.decisions).toEqual({
      'plan.md': { role: { owner: 'editor', member: 'none', reader: 'viewer' }, file: { owner: true, member: false, reader: true } },
      'plan/inherits.md': { role: { owner: 'editor', member: 'none', reader: 'viewer' }, file: { owner: true, member: false, reader: true } },
      'plan/narrower.md': { role: { owner: 'editor', member: 'none', reader: 'none' }, file: { owner: true, member: false, reader: false } },
      'open.md': { role: { owner: 'admin', member: 'editor', reader: 'editor' }, file: { owner: true, member: true, reader: true } },
    });
    const item = await trashPage(plan.id);
    expect(await rulesOf(restricted)).toEqual([]);
    sim.onRename = (from) => (fromTrash(from) ? 'after' : undefined);
    await restoreAndStop(item);
    expect(await exists(inSpace(space, plan.relPath))).toBe(true);
    expect(await storage.getEntry(plan.id)).toBeUndefined();
    return { space, plan, pages, restricted, before, item };
  }

  it('the rules are committed before the first rename: no moved file is open while nothing has scanned it', async () => {
    const { space, plan, pages, restricted, before } = await stopAfterFirstRename();

    expect(await mayReadFile(space, plan.relPath)).toEqual({ owner: true, member: false, reader: true });
    expect(await rulesOf(restricted)).toEqual(before.rules);

    await recover(space);

    expect(await decisions(space, pages)).toEqual(before.decisions);
  });

  it('the scan puts the rules of the marker back when page_access has none', async () => {
    const { space, pages, restricted, before, item } = await stopAfterFirstRename();
    await query('DELETE FROM page_access WHERE page_id = ANY($1::text[])', [restricted]);

    await recover(space);

    expect(await decisions(space, pages)).toEqual(before.decisions);
    expect(await rulesOf(restricted)).toEqual(before.rules);
    expect(await rowOf(item)).toBeUndefined();
  });
});
