/**
 * Room states whose page file was written while the database could not take their snapshot (the last save of a closing
 * room or of a shutdown), one local file per page. The next process resumes the room from it: a room seeded from the page
 * file instead would hold the same edits as new operations, and a tab that kept the page open would merge its own on top.
 *
 * Beside data/repos, never inside a repository. Only with FOLIO_CLUSTER_MODE=off: another pod would not see the file, so
 * in cluster mode nothing here reads, writes or removes anything.
 */
import { createHash } from 'node:crypto';
import * as fs from 'node:fs/promises';
import * as path from 'node:path';
import { writeFileAtomic } from './atomicWrite.js';
import { isClusterMode } from './cluster/index.js';
import { REPOS_DIR } from './reposDir.js';

const PENDING_SNAPSHOTS_DIR = path.join(path.dirname(REPOS_DIR), 'pending-snapshots');
const VERSION = 1;

export interface PendingSnapshot {
  state: Uint8Array;
  /** Hash of the page file written with this state, as ydoc_state.file_body_sha256 holds it (for a board, storage.boardSceneHash). */
  fileHash: string;
  /** The file was written without its index update: the room that resumes the state owes it. */
  indexBehind?: boolean;
  /** Number of the room that saved it (ydoc_state.room_epoch): a row with a higher one is newer. */
  epoch?: number;
}

const sha256 = (data: string | Uint8Array): string => createHash('sha256').update(data).digest('hex');

/** The page id comes from outside (a room name, a file's front matter): hashed, it cannot name a path. */
export function pendingSnapshotPath(pageId: string): string {
  return path.join(PENDING_SNAPSHOTS_DIR, `${sha256(pageId)}.json`);
}

/** The last operation of each page: they run one after the other, so a removal also takes the file of a write still running. */
const tails = new Map<string, Promise<unknown>>();
async function inOrder<T>(pageId: string, job: () => Promise<T>): Promise<T> {
  const run = (tails.get(pageId) ?? Promise.resolve()).then(job);
  const tail = run.catch(() => undefined);
  tails.set(pageId, tail);
  try {
    return await run;
  } finally {
    if (tails.get(pageId) === tail) tails.delete(pageId);
  }
}

/** `wanted` is asked before the write and after it; `false`: the state was replaced meanwhile, and nothing of it stays on the disk. */
export async function writePendingSnapshot(pageId: string, { state, fileHash, indexBehind, epoch }: PendingSnapshot, wanted: () => boolean = () => true): Promise<boolean> {
  if (isClusterMode()) return false;
  return inOrder(pageId, async () => {
    if (!wanted()) return false;
    // The text of restricted pages too: nobody but the server's own user. chmod: mkdir and the write leave the mode of what exists.
    await fs.mkdir(PENDING_SNAPSHOTS_DIR, { recursive: true, mode: 0o700 });
    await fs.chmod(PENDING_SNAPSHOTS_DIR, 0o700);
    const file = { version: VERSION, pageId, fileHash, indexBehind, epoch, stateHash: sha256(state), state: Buffer.from(state).toString('base64') };
    await writeFileAtomic(pendingSnapshotPath(pageId), JSON.stringify(file));
    await fs.chmod(pendingSnapshotPath(pageId), 0o600);
    if (wanted()) return true;
    await removeFile(pageId);
    return false;
  });
}

/** undefined: there is none, or it is damaged or of another version (logged and removed). Throws when it is there and cannot be read: its page must not open without it. */
export async function readPendingSnapshot(pageId: string): Promise<PendingSnapshot | undefined> {
  if (isClusterMode()) return undefined;
  return inOrder(pageId, () => readFile(pageId));
}

async function readFile(pageId: string): Promise<PendingSnapshot | undefined> {
  let raw: string;
  try {
    raw = await fs.readFile(pendingSnapshotPath(pageId), 'utf8');
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === 'ENOENT') return undefined;
    throw err;
  }
  try {
    const file = JSON.parse(raw) as Record<string, unknown> | null;
    if (file?.version !== VERSION || file.pageId !== pageId) throw new Error('not a snapshot of this page and version');
    const state = new Uint8Array(Buffer.from(String(file.state), 'base64'));
    const { fileHash, indexBehind, epoch } = file;
    if (
      typeof fileHash !== 'string' ||
      (indexBehind !== undefined && typeof indexBehind !== 'boolean') ||
      (epoch !== undefined && !(Number.isSafeInteger(epoch) && (epoch as number) >= 0)) ||
      sha256(state) !== file.stateHash
    ) {
      throw new Error('damaged content');
    }
    return { state, fileHash, indexBehind, epoch: epoch as number | undefined };
  } catch (err) {
    // eslint-disable-next-line no-console
    console.warn(`[collab] ignoring the local snapshot of page ${pageId}:`, err);
    await removeFile(pageId);
    return undefined;
  }
}

/** `maxEpoch`: only one saved by a room up to that number; a later one, or one that cannot be read, stays. Never throws. */
export async function removePendingSnapshot(pageId: string, { maxEpoch }: { maxEpoch?: number } = {}): Promise<void> {
  if (isClusterMode()) return;
  await inOrder(pageId, async () => {
    if (maxEpoch !== undefined) {
      try {
        const local = await readFile(pageId);
        if (!local || (local.epoch ?? 0) > maxEpoch) return;
      } catch (err) {
        // eslint-disable-next-line no-console
        console.warn(`[collab] could not read the local snapshot of page ${pageId}; it stays:`, err);
        return;
      }
    }
    await removeFile(pageId);
  });
}

async function removeFile(pageId: string): Promise<void> {
  await fs.rm(pendingSnapshotPath(pageId), { force: true }).catch((err: unknown) => {
    // eslint-disable-next-line no-console
    console.warn(`[collab] could not remove the local snapshot of page ${pageId}:`, err);
  });
}
