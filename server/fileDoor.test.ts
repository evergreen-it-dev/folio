/**
 * The bytes of a space's files have one door (server/fileAccess.ts, docs/spec-file-owners.md §6). A module that reads
 * them on its own, or asks one of the rules behind the door directly, answers by yesterday's rule the day the rule
 * changes. These tests read the sources.
 */
import * as fs from 'node:fs/promises';
import * as path from 'node:path';
import { describe, expect, it } from 'vitest';

const SERVER = path.dirname(new URL(import.meta.url).pathname);

async function sources(dir = SERVER): Promise<Map<string, string>> {
  const out = new Map<string, string>();
  for (const entry of await fs.readdir(dir, { withFileTypes: true })) {
    const abs = path.join(dir, entry.name);
    if (entry.isDirectory()) for (const [name, text] of await sources(abs)) out.set(name, text);
    else if (/\.ts$/.test(entry.name) && !/(\.test|TestKit)\.ts$/.test(entry.name)) {
      // Comments name these functions freely; only code counts.
      out.set(path.relative(SERVER, abs), (await fs.readFile(abs, 'utf8')).replace(/\/\*[\s\S]*?\*\/|^\s*\/\/.*$/gm, ''));
    }
  }
  return out;
}

const users = async (re: RegExp): Promise<string[]> =>
  [...(await sources())].filter(([, text]) => re.test(text)).map(([name]) => name).sort();

describe('the one door to the files of a space', () => {
  it('nobody outside it asks the share or public rule itself', async () => {
    expect(await users(/\b(shareMayReadFile|publicMayReadFile)\b/)).toEqual(['fileAccess.ts']);
  });

  it('only the git set and the file list ask the hidden-pages rule itself; bulk readers ask filesLeftBehind', async () => {
    // gitRestricted.ts moves over with the held-out-of-git rule (stage 3). spaceFiles.ts reads the records in its own query.
    expect(await users(/\bfilesOfHiddenPagesOnly\b/)).toEqual(['fileAccess.ts', 'gitRestricted.ts', 'spaceFiles.ts']);
  });

  it('a new module that builds paths into a space directory is looked at here first', async () => {
    expect(await users(/\bgetSpaceDir\(/)).toEqual([
      'auth/session.ts', // asks where a folder leads (.agent), reads no file
      'bases/query.ts', // page files
      'canvasToBoard.ts', // picture bytes of a canvas: gets its check on the fix branch
      'confluenceImport.ts', // writes what it imports
      'export/spaceZip.ts', // bulk: filesLeftBehind
      'fileAccess.ts', // the door
      'fileAdoption.ts', // reads which files pages show
      'fileLifecycle.ts', // purge deletes
      'fileOwners.ts', // hashes what the door is asked about
      'journal.ts', // page files
      'properties.ts', // property sidecars
      'propertyTypes.ts', // .folio/
      'publicSeo.ts', // page files
      'spaceAppearance.ts', // .folio/
      'storage.ts', // the storage layer itself
      'tags.ts', // page files
      'trash/closedFiles.ts', // reads trashed page sources, never serves
      'trash/service.ts', // moves, never serves
    ]);
  });
});
