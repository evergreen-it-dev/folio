/**
 * The way to the files of a space (issue #39, docs/HANDOFF.md): every read and change under data/repos goes through here
 * and names its space to assertPathAllowed first. server/cluster/spaceFsGuard.test.ts fails on a file that goes around it.
 * One read does and is not seen there: `/files/:space/*` hands its answer to @fastify/static (`reply.sendFile` in
 * server/fileAccess.ts), which opens the file itself, after `realpath` and `open` from here have named the space.
 *
 * Nothing else happens here. The functions named as in node:fs do what those do, for data/.trash and temp files too; the
 * others keep the symlink checks of server/repoBoundary.ts and, in hot standby, the lease and late-write protocol of
 * lateWrite.ts. Changes to a space's files use the latter (server/cluster/repoWriteGuard.test.ts).
 */
import * as nodeFs from 'node:fs';
import * as fs from 'node:fs/promises';
import * as atomicWrite from '../atomicWrite.js';
import * as repoBoundary from '../repoBoundary.js';
import * as lateWrite from './lateWrite.js';
import { assertPathAllowed } from './spaceContext.js';

export { assertPathAllowed, spaceSlugForPath } from './spaceContext.js';

/** The function `of` returns, with its first `paths` arguments checked before each call. */
function checked<F extends (...args: never[]) => Promise<unknown>>(of: () => F, paths = 1): F {
  return (async (...args: never[]) => {
    for (const abs of args.slice(0, paths)) assertPathAllowed(abs);
    return of()(...args);
  }) as unknown as F;
}

export const access = checked(() => fs.access);
export const appendFile = checked(() => fs.appendFile);
export const lstat = checked(() => fs.lstat);
export const mkdir = checked(() => fs.mkdir);
export const open = checked(() => fs.open);
export const readFile = checked(() => fs.readFile);
export const readdir = checked(() => fs.readdir);
export const readlink = checked(() => fs.readlink);
export const realpath = checked(() => fs.realpath);
export const rename = checked(() => fs.rename, 2);
export const rm = checked(() => fs.rm);
export const rmdir = checked(() => fs.rmdir);
export const stat = checked(() => fs.stat);
export const unlink = checked(() => fs.unlink);
export const utimes = checked(() => fs.utimes);
export const writeFile = checked(() => fs.writeFile);

export function createReadStream(abs: string, options?: { start?: number; end?: number }): nodeFs.ReadStream {
  assertPathAllowed(abs);
  return nodeFs.createReadStream(abs, options);
}

export const mkdirInRepo = checked(() => repoBoundary.mkdirInRepo);
export const openInOwnRepo = checked(() => repoBoundary.openInOwnRepo);
export const readInOwnRepo = checked(() => repoBoundary.readInOwnRepo);

export const removeOrphanTempFile = checked(() => atomicWrite.removeOrphanTempFile);
export const writeFileAtomic = checked(() => atomicWrite.writeFileAtomic);
export const writeFileAtomicExclusive = checked(() => atomicWrite.writeFileAtomicExclusive);

export const copyRepoPath = checked(() => lateWrite.copyRepoPath, 2);
export const readRepoBytes = checked(() => lateWrite.readRepoBytes);
export const readRepoTextFile = checked(() => lateWrite.readRepoTextFile);
export const readRepoTextFileOptional = checked(() => lateWrite.readRepoTextFileOptional);
export const removeRepoPath = checked(() => lateWrite.removeRepoPath);
export const renameRepoPath = checked(() => lateWrite.renameRepoPath, 2);
export const repairIfStaleLateWrite = checked(() => lateWrite.repairIfStaleLateWrite);
export const replaceRepoDir = checked(() => lateWrite.replaceRepoDir, 3);
