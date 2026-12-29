/**
 * Two spaces take the id of a page whose file is gone at the same moment (storage.ts upsertPagesIndexRow): the one that
 * comes second finds the first one's file and is refused. Real PG and files.
 */
import { AsyncLocalStorage } from 'node:async_hooks';
import * as fs from 'node:fs/promises';
import * as path from 'node:path';
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import type { User } from '../shared/contracts.js';
import * as authStore from './auth/store.js';
import { poolQuery } from './db/pool.js';
import { deleteTestSpace, setUpTestSchema } from './db/testSchema.js';
import * as git from './git.js';
import * as storage from './storage.js';

describe('an id that moves to another space', () => {
  let teardown: () => Promise<void>;
  let owner: User;
  const spaces: string[] = [];

  beforeAll(async () => {
    teardown = await setUpTestSchema();
    owner = await authStore.createUser({ email: `takeover-${Date.now()}@acme.example`, name: 'Owner', passwordHash: 'x', isAdmin: false });
  }, 60_000);
  afterEach(() => vi.restoreAllMocks());
  afterAll(async () => {
    for (const space of spaces) await deleteTestSpace(space).catch(() => undefined);
    await teardown();
  });

  async function newSpace(): Promise<string> {
    const { slug } = await storage.createSpace(`Takeover ${Date.now()} ${spaces.length}`, owner.id);
    spaces.push(slug);
    return slug;
  }
  const spaceOf = async (id: string) => (await poolQuery<{ space_slug: string }>('SELECT space_slug FROM pages_index WHERE id = $1', [id]))[0]?.space_slug;
  const waiting = async () =>
    (await poolQuery<{ n: number }>("SELECT count(*)::int AS n FROM pg_stat_activity WHERE wait_event_type = 'Lock' AND query LIKE 'INSERT INTO pages_index%'"))[0].n > 0;

  // The file of the holder is looked for when the id is read from the arriving file, and again when its row is taken.
  it.each([1, 2])('is not taken from a space that got it meanwhile (at look %i)', async (look) => {
    const [gone, first, second] = [await newSpace(), await newSpace(), await newSpace()];
    const page = await storage.createPage({ space: gone, parentPath: '', title: 'Plans', kind: 'doc' });
    const from = path.join(storage.getSpaceDir(gone), page.path);
    for (const space of [first, second]) await fs.copyFile(from, path.join(storage.getSpaceDir(space), 'arrived.md'));
    await fs.rm(from);

    let looks = 0;
    let rival: Promise<unknown> | undefined;
    let meanwhile: string | undefined;
    const real = git.hasHeldFiles;
    // The rival is another request: not in the transaction it interrupts.
    const elsewhere = AsyncLocalStorage.snapshot();
    vi.spyOn(git, 'hasHeldFiles').mockImplementation(async (dir, rel) => {
      if (rel === page.path && dir === storage.getRepoDir(gone) && !rival && ++looks === look) {
        let done = false;
        rival = elsewhere(() => storage.scanSpace(second)).finally(() => (done = true));
        await vi.waitFor(async () => expect(done || (await waiting())).toBe(true), 20_000);
        meanwhile = await spaceOf(page.id);
      }
      return real(dir, rel);
    });
    await storage.scanSpace(first);
    expect(rival).toBeDefined();
    await rival;

    // Whoever got it first has its file, and keeps it.
    expect([gone, second]).toContain(meanwhile);
    expect(await spaceOf(page.id)).toBe(meanwhile === second ? second : first);
  }, 60_000);
});
