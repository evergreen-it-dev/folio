/**
 * Trash round: the one place the trash root is resolved. deletePage and
 * deleteSpace write under it, and server/trash/* resolves
 * `trash_items.trash_path` against it. In production this is always TRASH_DIR
 * (data/.trash); the test override points writers and readers alike at a
 * scratch directory instead of the real data/.trash, which on a dev machine
 * contains genuine leftovers this repo's rules forbid touching. Same test-only
 * escape-hatch pattern as session.__resetLoginRateLimitForTests.
 */
import * as fs from 'node:fs/promises';
import * as path from 'node:path';
import { fileURLToPath } from 'node:url';

// Defined here, not imported from storage.ts: storage imports this module, and the cycle would leave TRASH_DIR in its TDZ below.
export const TRASH_DIR = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../data/.trash');

let trashRoot = TRASH_DIR;

export function getTrashRoot(): string {
  return trashRoot;
}

/** Test-only. Pass null to restore the real data/.trash root. */
export function __setTrashRootForTests(dir: string | null): void {
  trashRoot = dir ?? TRASH_DIR;
}

/** Prunes now-empty directories from `startDirAbs` up to (never including) the trash root; stops at the first non-empty one. */
export async function cleanupEmptyTrashDirs(startDirAbs: string): Promise<void> {
  const root = trashRoot;
  let cur = startDirAbs;
  while (cur !== root && cur.startsWith(root + path.sep)) {
    try {
      await fs.rmdir(cur); // fails on a non-empty dir — exactly when to stop
    } catch {
      return;
    }
    cur = path.dirname(cur);
  }
}
