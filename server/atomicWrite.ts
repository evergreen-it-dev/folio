/**
 * Crash-safe file writes, shared by the page store (storage.ts) and the
 * content-addressed asset store (assets.ts). Only the leaf reposDir.ts is
 * imported: assets.ts never touches space repos and must not import storage.ts.
 */
import { createHash } from 'node:crypto';
import * as fs from 'node:fs/promises';
import * as path from 'node:path';
import { assertInsideOwnRepo } from './repoBoundary.js';

/** The name writeFileAtomic gives its temp files: `.<file>.<pid>.<random>.tmp`. */
const ATOMIC_TEMP_RE = /^\..+\.\d+\.[0-9a-z]+\.tmp$/;
export function isAtomicTempName(name: string): boolean {
  return ATOMIC_TEMP_RE.test(name);
}

/** A temp file older than this cannot belong to a write still in progress. */
const ORPHAN_TEMP_AGE_MS = 60_000;

/** Removes an orphaned writeFileAtomic temp file — never one young enough to be a write in progress. Never throws. */
export async function removeOrphanTempFile(abs: string): Promise<void> {
  try {
    const stat = await fs.stat(abs);
    if (Date.now() - stat.mtimeMs < ORPHAN_TEMP_AGE_MS) return;
    await fs.rm(abs, { force: true });
  } catch {
    /* gone already, or unreadable — the next scan tries again */
  }
}

const MAX_TEMP_BASE_BYTES = 64;

function truncateUtf8(text: string, maxBytes: number): string {
  if (Buffer.byteLength(text, 'utf8') <= maxBytes) return text;
  let out = '';
  let bytes = 0;
  for (const ch of text) {
    const n = Buffer.byteLength(ch, 'utf8');
    if (bytes + n > maxBytes) break;
    out += ch;
    bytes += n;
  }
  return out;
}

// git.ts excludes this shape from every `git add -A` (ATOMIC_TEMP_PATHSPEC); scanSpace sweeps old ones.
function tempPathFor(dir: string, base: string): string {
  const safe = truncateUtf8(base, MAX_TEMP_BASE_BYTES) || 'tmp';
  return path.join(dir, `.${safe}.${process.pid}.${Date.now().toString(36)}${Math.random().toString(36).slice(2, 8)}.tmp`);
}

/**
 * Writes `content` to `abs` so that the file is either the old one or the new
 * one, never half of the new one: a full disk (ENOSPC) or a crash mid-write
 * used to leave the page's only on-disk copy truncated. The temp file sits in
 * the same directory (rename is atomic only within a filesystem), is dot-named
 * and not `.md`, so no scan indexes it, and is removed if anything fails.
 */
export async function writeFileAtomic(abs: string, content: string | Buffer): Promise<void> {
  notifyRepoPathMutation(abs);
  try {
    if (repoWriteHook?.tracks(abs)) {
      const bytes = typeof content === 'string' ? Buffer.from(content, 'utf8') : content;
      return await repoWriteHook.write(abs, bytes, () => rawWriteFileAtomic(abs, bytes), { exclusive: false });
    }
    return await rawWriteFileAtomic(abs, content);
  } finally {
    notifyRepoPathMutation(abs);
  }
}

type RepoPathMutationObserver = (abs: string) => void;
const repoPathMutationObservers = new Set<RepoPathMutationObserver>();
/** Observes repo path mutations (atomic writes, deletes, renames) without adding storage dependencies to this leaf module. */
export function registerRepoPathMutationObserver(observer: RepoPathMutationObserver): () => void {
  repoPathMutationObservers.add(observer);
  return () => repoPathMutationObservers.delete(observer);
}
export function notifyRepoPathMutation(abs: string): void {
  for (const observer of repoPathMutationObservers) observer(abs);
}

/**
 * Cluster mode (server/cluster/lateWrite.ts) routes every write under data/repos through a lease-fenced protocol. A hook,
 * not an import: this module stays dependency-free (assets.ts uses it and never touches space repos).
 */
export interface RepoWriteHook {
  tracks(abs: string): boolean;
  /** Fences, records, runs `perform` (the actual disk mutation), then commits the file's generation. */
  write(abs: string, bytes: Buffer, perform: () => Promise<void>, opts: { exclusive: boolean }): Promise<void>;
}
let repoWriteHook: RepoWriteHook | null = null;
export function registerRepoWriteHook(hook: RepoWriteHook | null): void {
  repoWriteHook = hook;
}

/** writeFileAtomic without the cluster hook: for the hook itself. */
export async function rawWriteFileAtomic(abs: string, content: string | Buffer): Promise<void> {
  await assertInsideOwnRepo(path.dirname(abs)); // the file itself is replaced by the rename, never followed
  const tmp = tempPathFor(path.dirname(abs), path.basename(abs));
  try {
    // The replaced file keeps its mode: a doc committed as 100755 used to come
    // back 100644 from any write, a diff in git for nothing anyone did.
    const mode = await fs.stat(abs).then(
      (s) => s.mode & 0o7777,
      () => undefined,
    );
    if (typeof content === 'string') await fs.writeFile(tmp, content, 'utf8');
    else await fs.writeFile(tmp, content); // bytes of a pdf/office file: no encoding
    if (mode !== undefined) await fs.chmod(tmp, mode);
    await fs.rename(tmp, abs);
  } catch (err) {
    await fs.rm(tmp, { force: true }).catch(() => undefined);
    throw err;
  }
}

/**
 * Writes `content` under the first free name of `<stem><ext>`, `<stem>-2<ext>`, …
 * in `dir`, never replacing an existing file. The bytes go to a temp file first;
 * `link` then publishes it under a candidate name and fails with EEXIST if that
 * name is taken, so two concurrent writers never claim the same name.
 */
export async function writeFileAtomicExclusive(
  dir: string,
  stem: string,
  ext: string,
  content: Buffer,
  reserve?: { claim(name: string): Promise<boolean>; release(name: string): Promise<void> },
): Promise<{ name: string; absPath: string }> {
  await assertInsideOwnRepo(dir);
  const baseStem = stem || 'asset';
  const tmp = tempPathFor(dir, `${baseStem}${ext}`);
  try {
    await fs.writeFile(tmp, content);
    let linksWork = true;
    for (let n = 1; ; n++) {
      const name = n === 1 ? `${baseStem}${ext}` : `${baseStem}-${n}${ext}`;
      const absPath = path.join(dir, name);
      // `reserve` takes the name (and writes what has to exist before the file does). A name it refuses is passed over;
      // one that is taken and then not published is given back.
      if (reserve && ((await fs.lstat(absPath).then(() => true, () => false)) || !(await reserve.claim(name)))) continue;
      let published = false;
      try {
        const publish = async (op: () => Promise<void>) => {
          notifyRepoPathMutation(absPath);
          try {
            if (repoWriteHook?.tracks(absPath)) await repoWriteHook.write(absPath, content, op, { exclusive: true });
            else await op();
          } finally {
            notifyRepoPathMutation(absPath);
          }
        };
        if (linksWork) {
          try {
            await publish(() => fs.link(tmp, absPath));
            published = true;
            return { name, absPath };
          } catch (err) {
            const code = (err as NodeJS.ErrnoException).code;
            if (code === 'EEXIST') continue;
            if (code !== 'EPERM' && code !== 'ENOTSUP' && code !== 'EOPNOTSUPP' && code !== 'ENOSYS') throw err;
            linksWork = false;
          }
        }
        // Without hard links, reserve the candidate across processes before checking it.
        // Empty directories are invisible to Git. A crash only skips that candidate.
        const key = createHash('sha256').update(name.normalize().toLowerCase()).digest('hex');
        const claim = path.join(dir, `.upload-${key}`);
        try {
          await fs.mkdir(claim);
        } catch (err) {
          if ((err as NodeJS.ErrnoException).code === 'EEXIST') continue;
          throw err;
        }
        try {
          try {
            await fs.lstat(absPath);
            continue;
          } catch (err) {
            if ((err as NodeJS.ErrnoException).code !== 'ENOENT') throw err;
          }
          await publish(() => fs.rename(tmp, absPath));
          published = true;
          return { name, absPath };
        } finally {
          await fs.rmdir(claim).catch(() => undefined);
        }
      } finally {
        if (!published) await reserve?.release(name);
      }
    }
  } finally {
    await fs.rm(tmp, { force: true }).catch(() => undefined);
  }
}
