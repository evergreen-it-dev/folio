/** Shared setup of the file-owner review tests: users, spaces, pages and files through the storage layer. */
import { execFile } from 'node:child_process';
import * as fs from 'node:fs/promises';
import * as os from 'node:os';
import * as path from 'node:path';
import { promisify } from 'node:util';
import type { User } from '../shared/contracts.js';
import * as authStore from './auth/store.js';
import { query } from './db/pool.js';
import { deleteTestSpace } from './db/testSchema.js';
import { userMayReadFile } from './fileAccess.js';
import * as fileOwners from './fileOwners.js';
import * as pageAccess from './pageAccess.js';
import * as storage from './storage.js';

const run = promisify(execFile);

export async function fileKit() {
  const user = async (name: string) => authStore.createUser({ email: `${name}-${Date.now()}@example.com`, name, passwordHash: 'x', isAdmin: false });
  const [owner, mallory, friend] = [await user('owner'), await user('mallory'), await user('friend')];
  const spaces: string[] = [];
  const temps: string[] = [];
  const root = (space: string) => storage.getSpaceDir(space);
  return {
    owner,
    mallory,
    friend,
    async cleanup() {
      for (const space of spaces) await deleteTestSpace(space).catch(() => {});
      for (const dir of temps) await fs.rm(dir, { recursive: true, force: true });
    },
    async newSpace(): Promise<string> {
      const space = (await storage.createSpace(`Review ${spaces.length} ${Date.now()}`, owner.id)).slug;
      spaces.push(space);
      await authStore.setMembership(space, owner.id, 'admin');
      await authStore.setMembership(space, mallory.id, 'editor');
      await authStore.setMembership(space, friend.id, 'viewer');
      return space;
    },
    async page(space: string, title: string, body = '', parentPath = '', id?: string): Promise<storage.PageIndexEntry> {
      const meta = await storage.createPage({ space, parentPath, title, kind: 'doc', ...(id ? { id } : {}) });
      if (body) await storage.writeDocBody(meta.id, `# ${title}\n\n${body}\n`);
      return storage.requireEntry(meta.id);
    },
    write: (entry: storage.PageIndexEntry, body: string) => storage.writeDocBody(entry.id, `# ${entry.title}\n\n${body}\n`),
    restrict: (entry: storage.PageIndexEntry, by: User = owner, grants: Parameters<typeof pageAccess.setAccess>[3] = []) =>
      pageAccess.setAccess(by, entry, 'restricted', grants),
    async legacy(space: string, relPath: string, content: string): Promise<void> {
      const abs = path.join(root(space), relPath);
      await fs.mkdir(path.dirname(abs), { recursive: true });
      await fs.writeFile(abs, content);
      await storage.scanSpace(space);
    },
    async upload(by: User, space: string, pageId: string, name: string, content: string): Promise<string> {
      const data = Buffer.from(content);
      return (await storage.saveAssetIntoRepo(space, name, data, fileOwners.uploadClaim(space, pageId, by.id, data))).path;
    },
    link: (space: string, relPath: string) => `![x](/files/${space}/${relPath})`,
    reads: (who: User, space: string, relPath: string) => userMayReadFile(who, space)(relPath),
    async three(space: string, relPath: string) {
      return { owner: await userMayReadFile(owner, space)(relPath), friend: await userMayReadFile(friend, space)(relPath), mallory: await userMayReadFile(mallory, space)(relPath) };
    },
    exists: (space: string, relPath: string) => fs.access(path.join(root(space), relPath)).then(() => true, () => false),
    records: (space: string) => query<{ path: string; owner_page_id: string | null; origin: string }>('SELECT path, owner_page_id, origin FROM page_files WHERE space_slug = $1 ORDER BY path', [space]),
    /** A bare remote for the space's repository with everything now in it pushed. Returns the tree the remote holds. */
    async publish(space: string): Promise<() => Promise<string[]>> {
      const repo = storage.getRepoDir(space);
      const remote = await fs.mkdtemp(path.join(os.tmpdir(), 'folio-review-remote-'));
      temps.push(remote);
      const git = (...args: string[]) => run('git', ['-C', repo, '-c', 'user.name=t', '-c', 'user.email=t@t', ...args]);
      await run('git', ['init', '--bare', '-b', 'main', remote]);
      await git('add', '-A');
      await git('commit', '-q', '--allow-empty', '-m', 'published');
      await git('remote', 'add', 'origin', remote);
      await git('push', '-q', 'origin', 'HEAD:main');
      return async () => (await run('git', ['-C', remote, 'ls-tree', '-r', '--name-only', 'main'])).stdout.split('\n').filter(Boolean);
    },
  };
}
