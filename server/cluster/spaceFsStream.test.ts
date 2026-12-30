import { randomBytes } from 'node:crypto';
import * as fs from 'node:fs/promises';
import * as path from 'node:path';
import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest';
import type { User } from '../../shared/contracts.js';
import * as git from '../git.js';
import * as gitSync from '../gitSync.js';
import { putSidecarText, readSidecarText } from '../propsSidecar.js';
import { REPOS_DIR } from '../reposDir.js';
import * as spaceAppearance from '../spaceAppearance.js';
import * as storage from '../storage.js';
import { parseClusterConfig } from './config.js';
import * as cluster from './index.js';
import { requireSpaceContext, runWithSpaceContext, SpaceOwnershipLostError } from './spaceContext.js';
import * as spaceFs from './spaceFs.js';

const space = `spacefs-${randomBytes(4).toString('hex')}`;
const root = path.join(REPOS_DIR, space);
const at = (rel: string) => path.join(root, rel);
const outside = `${root}-trash`;

async function read(stream: AsyncIterable<Buffer>): Promise<string> {
  const chunks: Buffer[] = [];
  for await (const chunk of stream) chunks.push(chunk);
  return Buffer.concat(chunks).toString('utf8');
}

describe('spaceFs', () => {
  beforeAll(async () => {
    await fs.mkdir(root, { recursive: true });
    await fs.writeFile(at('page.md'), 'hello page');
    await fs.writeFile(at('empty.md'), '');
  });
  afterEach(() => {
    requireSpaceContext(false);
    cluster.setClusterRuntime(null);
    cluster.configureCluster(null);
  });
  afterAll(async () => {
    for (const dir of [root, outside]) await fs.rm(dir, { recursive: true, force: true });
  });

  it('streams a file, a part of it, an empty one, and fails on a missing one', async () => {
    expect(await read(spaceFs.createReadStream(at('page.md')))).toBe('hello page');
    expect(await read(spaceFs.createReadStream(at('page.md'), { start: 6, end: 7 }))).toBe('pa');
    expect(await read(spaceFs.createReadStream(at('empty.md')))).toBe('');
    await expect(read(spaceFs.createReadStream(at('missing.md')))).rejects.toMatchObject({ code: 'ENOENT' });
  });

  it('goes on reading the file it opened when a save replaces it', async () => {
    await fs.writeFile(at('big.bin'), Buffer.alloc(300_000, 'a'));
    const stream = spaceFs.createReadStream(at('big.bin'));
    await new Promise((resolve) => stream.once('open', resolve));
    await spaceFs.writeFileAtomic(at('big.bin'), Buffer.alloc(300_000, 'b'));
    expect(await read(stream)).toBe('a'.repeat(300_000));
  });

  it('answers as node:fs does: overloads, options and errors', async () => {
    expect(await spaceFs.readFile(at('page.md'), 'utf8')).toBe('hello page');
    expect(await spaceFs.readFile(at('page.md'))).toEqual(Buffer.from('hello page'));
    expect((await spaceFs.readdir(root, { withFileTypes: true })).find((e) => e.name === 'page.md')?.isFile()).toBe(true);
    await expect(spaceFs.rm(at('missing.md'))).rejects.toMatchObject({ code: 'ENOENT' });
    await spaceFs.rm(at('missing.md'), { force: true });
  });

  it('keeps the checks of what it stands for', async () => {
    await fs.symlink('/etc', at('link'));
    await expect(spaceFs.readRepoTextFile(at('link/hostname'))).rejects.toMatchObject({ status: 400 });
    await expect(spaceFs.writeFileAtomic(at('link/x'), 'x')).rejects.toMatchObject({ status: 400 });
    cluster.configureCluster(parseClusterConfig({ FOLIO_CLUSTER_MODE: 'hot-standby', FOLIO_SECRET: 'x'.repeat(32) }));
    await expect(spaceFs.readRepoTextFile(at('page.md'))).rejects.toMatchObject({ status: 503 });
    await expect(spaceFs.removeRepoPath(at('page.md'))).rejects.toMatchObject({ status: 503 });
    expect(await fs.readFile(at('page.md'), 'utf8')).toBe('hello page');
  });

  it('finds the space of a path', () => {
    expect(spaceFs.spaceSlugForPath(at('a/b.md'))).toBe(space);
    expect(spaceFs.spaceSlugForPath(root)).toBe(space);
    expect(spaceFs.spaceSlugForPath(Buffer.concat([Buffer.from(`${root}/`), Buffer.from([0x80, 0xff])]))).toBe(space);
    for (const p of [REPOS_DIR, path.dirname(REPOS_DIR), `${REPOS_DIR}-other/x`, at('../../assets/x'), '/etc/hostname']) expect(spaceFs.spaceSlugForPath(p), p).toBeNull();
  });

  it('asks for the space of every path once a mode requires it, before it touches anything', async () => {
    await fs.mkdir(outside, { recursive: true });
    requireSpaceContext(true);
    const denied: Array<() => unknown> = [
      () => spaceFs.readFile(at('page.md')),
      () => spaceFs.writeFileAtomic(at('page.md'), 'x'),
      () => spaceFs.renameRepoPath(at('page.md'), path.join(outside, 'x')),
      () => spaceFs.rename(path.join(path.dirname(REPOS_DIR), 'x'), at('x')),
      async () => spaceFs.createReadStream(at('page.md')),
    ];
    for (const use of denied) {
      await expect(use()).rejects.toBeInstanceOf(SpaceOwnershipLostError);
      await expect(runWithSpaceContext({ kind: 'space', space: 'another' }, use)).rejects.toBeInstanceOf(SpaceOwnershipLostError);
    }
    expect(await fs.readFile(at('page.md'), 'utf8')).toBe('hello page');
    expect(await runWithSpaceContext({ kind: 'space', space }, () => spaceFs.readFile(at('page.md'), 'utf8'))).toBe('hello page');
    await spaceFs.lstat('/etc');
  });

  it('does not take the refusal of a space for a page without properties', async () => {
    requireSpaceContext(true);
    await expect(readSidecarText(root, 'page.pdf')).rejects.toBeInstanceOf(SpaceOwnershipLostError);
    await expect(putSidecarText(root, 'page.pdf', 'owner: a\n')).rejects.toBeInstanceOf(SpaceOwnershipLostError);
  });

  it('does not take the refusal of a space for a missing file', async () => {
    requireSpaceContext(true);
    const viewer = { id: 'u1', email: 'u@acme.example', name: 'U', isAdmin: false } as User;
    const looks: Array<() => Promise<unknown>> = [
      () => git.hasHeldFiles(root),
      () => git.hasHeldFiles(root, 'page.md'),
      () => git.isGitRepo(root),
      () => git.readConflictLedger(root),
      () => git.canPutBack(root, 'new.md'),
      () => gitSync.getSpaceConflicts(space, viewer),
      () => spaceAppearance.inlineAssetImages(space, '<img src="logo.png">'),
      () => storage.resolveFolioMetaPath(root, space, 'docs'), // pathExists of storage.ts
    ];
    for (const look of looks) {
      await expect(look(), String(look)).rejects.toBeInstanceOf(SpaceOwnershipLostError);
      await expect(runWithSpaceContext({ kind: 'space', space: 'another' }, look), String(look)).rejects.toBeInstanceOf(SpaceOwnershipLostError);
      await runWithSpaceContext({ kind: 'space', space }, look);
    }
  });
});
