import { lstat, mkdir, realpath } from 'node:fs/promises';
import * as path from 'node:path';
import { badRequest } from './errors.js';
import { REPOS_DIR } from './reposDir.js';

/**
 * A repository may hold symlinks, and whoever can push to it chooses where they point. Throws (400) when `abs`, or the
 * nearest folder above it that exists, really lies outside its space's own repository, or inside that repository's
 * `.git`. Asked before a space's file is read, written, moved or walked. A link within the repository is fine, and so
 * is a `data/repos/<slug>` that is itself a link: an operator made that one. Paths outside data/repos are not checked.
 */
export async function assertInsideOwnRepo(abs: string): Promise<void> {
  const [slug, ...rest] = path.relative(REPOS_DIR, path.resolve(abs)).split(path.sep);
  if (!slug || slug === '..' || rest.length === 0) return;
  const root = await realpath(path.join(REPOS_DIR, slug)).catch(() => null);
  if (!root) return; // no repository there yet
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
    return;
  }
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
