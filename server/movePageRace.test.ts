/**
 * Sentry NODE-EXPRESS-X: a move that waited for the space lock renamed the path it had read BEFORE the lock,
 * which an earlier move had already vacated (ENOENT -> 500). Real PG + real files, through storage.
 */
import * as fs from 'node:fs/promises';
import * as path from 'node:path';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import * as authStore from './auth/store.js';
import { withSpaceLock } from './db/redis.js';
import { deleteTestSpace, setUpTestSchema } from './db/testSchema.js';
import { HttpError } from './errors.js';
import * as storage from './storage.js';

/** Starts the moves while the space lock is held elsewhere, so each reads its page before any of them gets the lock (the production shape: a long move holds the lock). */
async function startedBehindLock<T>(slug: string, start: () => Promise<T>[]): Promise<T[]> {
  let pending: Promise<T>[] = [];
  await withSpaceLock(slug, async () => {
    pending = start();
    await new Promise((resolve) => setTimeout(resolve, 150));
  });
  return Promise.all(pending);
}

// Without Redis withSpaceLock runs unlocked, so stand in for it with an in-process FIFO mutex per space.
vi.mock('./db/redis.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('./db/redis.js')>();
  const tails = new Map<string, Promise<unknown>>();
  const withSpaceLock = async <T,>(space: string, fn: () => Promise<T>): Promise<T> => {
    const prev = tails.get(space) ?? Promise.resolve();
    const run = prev.then(fn, fn);
    tails.set(space, run.catch(() => undefined));
    return run;
  };
  return { ...actual, withSpaceLock };
});

describe('move waiting for the space lock (real PG)', () => {
  let teardownSchema: () => Promise<void>;
  let slug: string;
  let dir: string;

  beforeAll(async () => {
    teardownSchema = await setUpTestSchema();
    const owner = await authStore.createUser({ email: `moverace-${Date.now()}@example.com`, name: 'Owner', passwordHash: 'x', isAdmin: false });
    slug = (await storage.createSpace(`MoveRace ${Date.now()}`, owner.id)).slug;
    dir = storage.getSpaceDir(slug);
  });
  afterAll(async () => {
    await deleteTestSpace(slug);
    await teardownSchema();
  });

  it('two concurrent moves of the same page to the same folder both resolve', async () => {
    const page = await storage.createPage({ space: slug, parentPath: '', title: 'Twice', kind: 'doc' });
    const target = 'archive';
    const results = await startedBehindLock(slug, () => [storage.movePageTracked(page.id, target), storage.movePageTracked(page.id, target)]);
    expect(results).toHaveLength(2);
    const after = await storage.requireEntry(page.id);
    expect(path.posix.dirname(after.relPath)).toBe(target);
    await fs.access(path.join(dir, after.relPath));
  });

  it('a move queued behind the move of its parent page re-reads the page and still lands', async () => {
    const parent = await storage.createPage({ space: slug, parentPath: '', title: 'Parent', kind: 'doc' });
    const child = await storage.createPage({ space: slug, parentPath: 'parent', title: 'Kid', kind: 'doc' });
    const [parentMoved] = await startedBehindLock(slug, () => [storage.movePageTracked(parent.id, 'elsewhere'), storage.movePageTracked(child.id, 'childhome')]);
    expect(parentMoved.meta.id).toBe(parent.id);
    const after = await storage.requireEntry(child.id);
    expect(path.posix.dirname(after.relPath)).toBe('childhome');
    await fs.access(path.join(dir, after.relPath));
  });

  it('a move whose file vanished under the index row answers 409, not a raw ENOENT', async () => {
    const page = await storage.createPage({ space: slug, parentPath: '', title: 'Vanished', kind: 'doc' });
    await fs.rm(path.join(dir, page.path));
    const err = await storage.movePageTracked(page.id, 'archive').catch((e: unknown) => e);
    expect(err).toBeInstanceOf(HttpError);
    expect((err as HttpError).status).toBe(409);
  });
});
