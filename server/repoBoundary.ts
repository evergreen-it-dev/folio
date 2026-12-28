import { constants } from 'node:fs';
import { lstat, mkdir, open, readlink, realpath, type FileHandle } from 'node:fs/promises';
import * as path from 'node:path';
import { badRequest } from './errors.js';
import { REPOS_DIR } from './reposDir.js';

/** The content root of each space below its repository, '' for the repository itself. Filled and cleared by storage.ts. */
export const rootPathCache = new Map<string, string>();

/**
 * A repository may hold symlinks, and whoever can push to it chooses where they point. Throws (400) when `abs`, or the
 * nearest folder above it that exists, really lies outside its space's own repository, or inside that repository's
 * `.git`. Asked before a space's file is read, written, moved or walked. A link within the repository is fine here (a read
 * is stricter, see openInOwnRepo), and so is a `data/repos/<slug>` that is itself a link: an operator made that one. Paths
 * outside data/repos are not checked.
 * Returns the real path it checked, undefined when there was nothing to check.
 */
export async function assertInsideOwnRepo(abs: string): Promise<string | undefined> {
  const [slug, ...rest] = path.relative(REPOS_DIR, path.resolve(abs)).split(path.sep);
  if (!slug || slug === '..' || rest.length === 0) return undefined;
  const root = await realpath(path.join(REPOS_DIR, slug)).catch(() => null);
  if (!root) return undefined; // no repository there yet
  for (let n = rest.length; n > 0; n -= 1) {
    const candidate = path.join(REPOS_DIR, slug, ...rest.slice(0, n));
    let real: string | null;
    try {
      real = await realpath(candidate);
    } catch (err) {
      const code = (err as NodeJS.ErrnoException).code;
      if (code !== 'ENOENT' && code !== 'ENOTDIR') throw err;
      const dangling = await lstat(candidate).then((st) => st.isSymbolicLink(), () => false);
      if (!dangling) continue;
      real = null;
    }
    const inside = real === null ? ['..'] : path.relative(root, real).split(path.sep);
    // '.git' in any case: macOS and Windows volumes fold it.
    if (inside[0] === '..' || inside.some((part) => part.toLowerCase() === '.git')) throw badRequest('this path is a symbolic link that leads out of the space');
    return real ?? undefined;
  }
  return undefined;
}

/** assertInsideOwnRepo as a yes/no answer, for a reader that treats such a file as absent. */
export async function isInsideOwnRepo(abs: string): Promise<boolean> {
  return assertInsideOwnRepo(abs).then(
    () => true,
    () => false,
  );
}

/** `mkdir -p` of a folder in a space (assertInsideOwnRepo first). */
export async function mkdirInRepo(dirAbs: string): Promise<void> {
  await assertInsideOwnRepo(dirAbs);
  await mkdir(dirAbs, { recursive: true });
}

const LINKED = 'this path leads through a symbolic link';

/**
 * Where `abs` is when no link below the space's content root is followed; undefined outside data/repos. The content root
 * itself may be a link inside the repository. Rights belong to a path, so a page is never read through a link to another one.
 */
async function ownPath(abs: string): Promise<string | undefined> {
  const [slug, ...rest] = path.relative(REPOS_DIR, path.resolve(abs)).split(path.sep);
  if (!slug || slug === '..' || rest.length === 0) return undefined;
  const repo = path.join(REPOS_DIR, slug);
  const contentRoot = path.join(repo, rootPathCache.get(slug) ?? '');
  const base = path.resolve(abs).startsWith(contentRoot + path.sep) ? contentRoot : repo;
  return path.join((await assertInsideOwnRepo(base)) ?? (await realpath(base)), path.relative(base, path.resolve(abs)));
}

/** True when `abs` exists and is reached without a link (ownPath). */
export async function isOwnPath(abs: string): Promise<boolean> {
  try {
    await assertInsideOwnRepo(abs);
    const own = await ownPath(abs);
    return own === undefined || (await realpath(abs)) === own;
  } catch {
    return false;
  }
}

/** The path of the open file itself, whatever `abs` leads to by now. */
async function openedPath(file: FileHandle, abs: string): Promise<string | undefined> {
  try {
    return await readlink(`/proc/self/fd/${file.fd}`);
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code !== 'ENOENT') throw err;
  }
  // No /proc (macOS, Windows): the path as it is now, if it leads to the open file. Weaker: a folder can change between the two.
  const real = await realpath(abs);
  const [opened, now] = [await file.stat(), await lstat(real)];
  return opened.dev === now.dev && opened.ino === now.ino ? real : undefined;
}

/**
 * Opens a file of a space for reading, never through a link (ownPath). A sync can put one at any part of the path at any
 * moment, so it is the open file that is checked. A save replaces a file by a rename: then the new one is opened.
 */
export async function openInOwnRepo(abs: string): Promise<FileHandle> {
  for (let attempt = 0; attempt < 5; attempt += 1) {
    await assertInsideOwnRepo(abs);
    const own = await ownPath(abs);
    if (own === undefined) return open(abs);
    let file: FileHandle;
    try {
      file = await open(abs, constants.O_RDONLY | constants.O_NONBLOCK | constants.O_NOFOLLOW); // NONBLOCK: a pipe must not hold a thread
    } catch (err) {
      throw (err as NodeJS.ErrnoException).code === 'ELOOP' ? badRequest(LINKED) : err;
    }
    let ok = false;
    try {
      ok = (await openedPath(file, abs)) === own;
      if (ok) return file;
    } finally {
      if (!ok) await file.close();
    }
  }
  throw badRequest(LINKED);
}

/** The bytes of a file of a space (openInOwnRepo). */
export async function readInOwnRepo(abs: string): Promise<Buffer> {
  const file = await openInOwnRepo(abs);
  return file.readFile().finally(() => file.close());
}
