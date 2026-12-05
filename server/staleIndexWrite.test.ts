/**
 * The window between a move's fs.rename and the rescan that updates the index
 * row: the row still names the OLD path. A write-back landing then must not
 * re-create the file there (a second file with the page's id, indexed under a
 * fallback id). Real PG + real files, through storage.
 */
import * as fs from 'node:fs/promises';
import * as path from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import * as authStore from './auth/store.js';
import { deleteTestSpace, setUpTestSchema } from './db/testSchema.js';
import { HttpError } from './errors.js';
import * as storage from './storage.js';

const statusOf = async (p: Promise<unknown>): Promise<number | undefined> => {
  try {
    await p;
  } catch (err) {
    return err instanceof HttpError ? err.status : -1;
  }
  return undefined;
};

const exists = (abs: string): Promise<boolean> => fs.access(abs).then(() => true, () => false);

describe('a write to a page whose file is gone from its indexed path (real PG)', () => {
  let teardownSchema: () => Promise<void>;
  let slug: string;
  let dir: string;

  beforeAll(async () => {
    teardownSchema = await setUpTestSchema();
    const owner = await authStore.createUser({ email: `stale-${Date.now()}@example.com`, name: 'Owner', passwordHash: 'x', isAdmin: false });
    slug = (await storage.createSpace(`Stale ${Date.now()}`, owner.id)).slug;
    dir = storage.getSpaceDir(slug);
  });
  afterAll(async () => {
    await deleteTestSpace(slug);
    await teardownSchema();
  });

  /** A page whose file was renamed away on disk while the index row still points at the old path. */
  async function pageMovedOnDisk(title: string): Promise<{ id: string; oldAbs: string; newAbs: string }> {
    const page = await storage.createPage({ space: slug, parentPath: '', title, kind: 'doc' });
    const oldAbs = path.join(dir, page.path);
    const newAbs = path.join(dir, `moved-${page.id}.md`);
    await fs.rename(oldAbs, newAbs);
    return { id: page.id, oldAbs, newAbs };
  }

  it('writeDocBodyIfChanged answers 409 and does not re-create the file', async () => {
    const { id, oldAbs, newAbs } = await pageMovedOnDisk('Moved body');
    expect(await statusOf(storage.writeDocBodyIfChanged(id, '# Moved body\n\nnew text\n'))).toBe(409);
    expect(await exists(oldAbs)).toBe(false);
    expect(await exists(newAbs)).toBe(true);
  });

  it('writeDoc answers 409 and does not re-create the file', async () => {
    const { id, oldAbs } = await pageMovedOnDisk('Moved put');
    expect(await statusOf(storage.writeDocBody(id, '# Moved put\n\nnew text\n'))).toBe(409);
    expect(await exists(oldAbs)).toBe(false);
  });

  it('icon, order and title changes do not re-create the file either', async () => {
    const { id, oldAbs } = await pageMovedOnDisk('Moved props');
    const entry = await storage.requireEntry(id);
    expect(await statusOf(storage.setDocIconCover(entry, '🔥', undefined, '# Moved props\n'))).toBe(409);
    expect(await statusOf(storage.setDocOrder(entry, 7, '# Moved props\n'))).toBe(409);
    expect(await statusOf(storage.renameDocDirect(id, 'Renamed'))).toBe(409);
    expect(await exists(oldAbs)).toBe(false);
  });

  it('a page whose file is in place is still written', async () => {
    const page = await storage.createPage({ space: slug, parentPath: '', title: 'Fine', kind: 'doc' });
    await storage.writeDocBody(page.id, '# Fine\n\nedited\n');
    expect(await fs.readFile(path.join(dir, page.path), 'utf8')).toContain('edited');
  });
});
