import fs from 'node:fs/promises';
import path from 'node:path';
import JSZip from 'jszip';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { setUpTestSchema, deleteTestSpace } from '../db/testSchema.js';
import * as authStore from '../auth/store.js';
import * as pageAccess from '../pageAccess.js';
import * as storage from '../storage.js';
import { buildSpaceZip } from './spaceZip.js';

describe('space ZIP export', () => {
  let teardownSchema: () => Promise<void>;

  beforeAll(async () => {
    teardownSchema = await setUpTestSchema();
  });

  afterAll(async () => {
    await teardownSchema();
  });

  it('preserves content paths and assets without exporting git internals', async () => {
    const admin = await authStore.createUser({ email: `zip-unit-${Date.now()}@example.com`, name: 'Zip admin', passwordHash: 'x', isAdmin: false });
    const space = await storage.createSpace(`ZIP export ${Date.now()}`, admin.id);
    try {
      await storage.createPage({ space: space.slug, parentPath: '', title: 'Child', kind: 'doc' });
      const root = storage.getSpaceDir(space.slug);
      await fs.mkdir(path.join(root, 'assets'), { recursive: true });
      await fs.writeFile(path.join(root, 'assets', 'sample.txt'), 'asset-body');

      const archive = await JSZip.loadAsync((await buildSpaceZip(space.slug, admin)).archive);
      const names = Object.keys(archive.files);
      expect(names).toContain('index.md');
      expect(names).toContain('child.md');
      expect(names).toContain('assets/sample.txt');
      expect(names.some((name) => name === '.git' || name.startsWith('.git/'))).toBe(false);
      expect(await archive.file('assets/sample.txt')!.async('string')).toBe('asset-body');
    } finally {
      await deleteTestSpace(space.slug);
    }
  });

  it('leaves out a file that only a page hidden from the caller names by ![[wikilink]]', async () => {
    const mk = (name: string) => authStore.createUser({ email: `zip-${name}-${Date.now()}@example.com`, name, passwordHash: 'x', isAdmin: false });
    const [owner, other] = [await mk('owner'), await mk('other')];
    const space = await storage.createSpace(`ZIP wikilink ${Date.now()}`, owner.id);
    try {
      for (const user of [owner, other]) await authStore.setMembership(space.slug, user.id, 'admin');
      const files = path.join(storage.getSpaceDir(space.slug), 'files');
      await fs.mkdir(files, { recursive: true });
      await fs.writeFile(path.join(files, 'only.png'), 'ONLY');
      await fs.writeFile(path.join(files, 'both.png'), 'BOTH');
      const closed = await storage.createPage({ space: space.slug, parentPath: '', title: 'Closed', kind: 'doc' }, { docBody: '# Closed\n\n![[only.png]] ![[both.png]] [[files]]\n' });
      await storage.createPage({ space: space.slug, parentPath: '', title: 'Shown', kind: 'doc' }, { docBody: '# Shown\n\n![[both.png]]\n' });
      await storage.scanSpace(space.slug);
      await pageAccess.setAccess(owner, await storage.requireEntry(closed.id), 'restricted', []);
      const names = async (user: typeof owner) => Object.keys((await JSZip.loadAsync((await buildSpaceZip(space.slug, user)).archive)).files);
      expect(await names(owner)).toEqual(expect.arrayContaining(['closed.md', 'files/only.png', 'files/both.png']));
      const theirs = await names(other);
      expect(theirs).toContain('files/both.png');
      expect(theirs).not.toContain('closed.md');
      expect(theirs).not.toContain('files/only.png');
    } finally {
      await deleteTestSpace(space.slug);
    }
  });
});
