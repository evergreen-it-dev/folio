import * as fs from 'node:fs';
import * as path from 'node:path';
import { describe, expect, it } from 'vitest';

/**
 * Every mutation of a file under data/repos must go through writeFileAtomic or a lateWrite.ts wrapper: in cluster mode
 * that is what fences it with the lease and records it for late-write detection. This guard fails on any new raw
 * writeFile/rename/rm/unlink/cp/copyFile of node:fs, or of its twins in spaceFs.ts, in server/ outside the reviewed
 * allowlist below.
 */
const SERVER = path.resolve(import.meta.dirname, '..');

/** file (relative to server/) -> why its raw calls never touch a repo file, optionally limited to lines matching `only`. */
const ALLOWLIST: Array<{ file: string; why: string; only?: RegExp }> = [
  { file: 'atomicWrite.ts', why: 'the write primitive itself (temp file + rename); repo targets go through its hook' },
  { file: 'cluster/spaceFs.ts', why: 'the twins of node:fs themselves: this guard looks at who calls them' },
  { file: 'cluster/lateWrite.ts', why: 'the late-write protocol: every raw call is inside a fenced, recorded mutation' },
  { file: 'gitLocks.ts', why: '.git internals only (stale lock quarantine and the volume clock probe)' },
  { file: 'git.ts', why: 'git internals and .git/folio-held parking, owned by git operations' },
  { file: 'trash/service.ts', why: 'restore paths belong to Stage 1 item 8 (pending); scans adopt restored files' },
  { file: 'trash/restoring.ts', why: 'the moves of an interrupted restore, split out of trash/service.ts: same reason' },
  { file: 'artifact/bundle.ts', why: 'temp staging directory and orphan temp cleanup only; the swap is replaceRepoDir' },
  { file: 'storage.ts', why: 'legacy data/spaces migration at boot, and cleanup of a space whose creation failed', only: /spaceFs\.rename\(from, to\)|spaceFs\.rm\(repoDir\(slug\)/ },
  { file: 'roomSpool.ts', why: 'data/room-spool, beside data/repos; the module checks the lease itself' },
  { file: 'gitCredentials.ts', why: 'data/system (the token file of 0.4.17 and older), never a space repository' },
  { file: 'assistant/codexHome.ts', why: 'Codex run directories outside data/repos' },
  { file: 'assistant/cursorCliConfig.ts', why: 'Cursor CLI config file outside data/repos' },
  { file: 'assistant/workspace.ts', why: 'assistant workspace outside data/repos' },
  { file: 'auth/importJson.ts', why: 'one-shot JSON import file in data/, never a space repository' },
  { file: 'fileTestKit.ts', why: 'shared set-up of the file access tests, never imported by the server' },
  { file: 'serverProcessKit.ts', why: 'starts a server for the cost tests in a copy of the checkout, never imported by the server' },
  { file: 'closedPageTestKit.ts', why: 'shared set-up of the closed-page tests, never imported by the server', only: /fs\.writeFile\(abs, content\)/ },
  { file: 'readerTestKit.ts', why: 'shared set-up of the tests with several readers, never imported by the server' },
  { file: 'publicReaderTestKit.ts', why: 'shared set-up of the tests on readers without an account, never imported by the server' },
  { file: 'confluenceImportTestKit.ts', why: 'shared set-up of the import tests, never imported by the server', only: /fs\.rm\(kit\.outside/ },
  { file: 'roleTestKit.ts', why: 'shared set-up of role tests, never imported by the server', only: /fs\.rm\(trashRoot/ },
  { file: 'routeTestKit.ts', why: 'shared set-up of route tests, never imported by the server', only: /fs\.writeFile\(abs, content\)|fs\.rm\(trashRoot/ },
  { file: 'gitTree.ts', why: 'shallow clones under os.tmpdir() for GET /api/git/tree' },
  { file: 'serverStallKit.ts', why: 'test helper: a copy of the app in a temp dir' },
  { file: 'testServerProcess.ts', why: 'test helper: a copy of the app in a temp dir' },
  { file: 'testGitHttp.ts', why: 'test helper' },
  { file: 'testGitSpace.ts', why: 'test helper' },
  { file: 'db/testSchema.ts', why: 'test helper' },
];

const MUTATORS = ['writeFile', 'writeFileSync', 'rename', 'renameSync', 'rm', 'rmSync', 'unlink', 'unlinkSync', 'cp', 'cpSync', 'copyFile', 'copyFileSync'];
const MUTATOR_RE = MUTATORS.join('|');
const RAW_CALL = new RegExp(`\\b(?:fs|fsp|fsSync|fsPromises|promises|nodeFs|spaceFs)\\.(?:${MUTATOR_RE})\\(`);
const RAW_IMPORT_ALL = /import\s*\{([^}]*)\}\s*from\s*['"](?:node:fs(?:\/promises)?|[./\w]*spaceFs\.js)['"]/g;
const DYNAMIC_FS_IMPORT = /import\(\s*['"]node:fs(?:\/promises)?['"]\s*\)(?!\s*\.\s*[A-Z])/;

function sources(dir: string): string[] {
  const out: string[] = [];
  for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
    const p = path.join(dir, e.name);
    if (e.isDirectory()) out.push(...sources(p));
    else if (e.name.endsWith('.ts') && !e.name.endsWith('.test.ts')) out.push(p);
  }
  return out;
}

export function extractImportedMutators(text: string): Set<string> {
  const names = new Set<string>();
  for (const m of text.matchAll(RAW_IMPORT_ALL)) {
    for (const part of (m[1] ?? '').split(',')) {
      const trimmed = part.trim();
      if (!trimmed) continue;
      const [orig, alias] = trimmed.split(/\s+as\s+/).map((s) => s.trim());
      if (orig && MUTATORS.includes(orig)) names.add(alias || orig);
    }
  }
  return names;
}

export function scanSourceText(rel: string, text: string): string[] {
  const violations: string[] = [];
  const rule = ALLOWLIST.find((a) => a.file === rel);
  const imported = extractImportedMutators(text);
  const bare = imported.size > 0 ? new RegExp(`(?<![.\\w])(?:${[...imported].join('|')})\\(`) : null;
  text.split('\n').forEach((line, i) => {
    if (/^\s*(\/\/|\*)/.test(line)) return;
    if (!RAW_CALL.test(line) && !DYNAMIC_FS_IMPORT.test(line) && !(bare && bare.test(line))) return;
    if (rule && (!rule.only || rule.only.test(line))) return;
    violations.push(`server/${rel}:${i + 1}: ${line.trim()}`);
  });
  return violations;
}

export function findViolations(): string[] {
  const violations: string[] = [];
  for (const abs of sources(SERVER)) {
    const rel = path.relative(SERVER, abs).split(path.sep).join('/');
    violations.push(...scanSourceText(rel, fs.readFileSync(abs, 'utf8')));
  }
  return violations;
}

describe('repo write guard (AC8)', () => {
  it('no raw repo mutation outside the allowlist', () => {
    expect(findViolations()).toEqual([]);
  });

  it('the guard itself catches every raw mutation shape (named, aliased, multi-import, sync, dynamic)', () => {
    expect(scanSourceText('example.ts', "await fs.writeFile(abs, 'x', 'utf8');")).toHaveLength(1);
    expect(scanSourceText('example.ts', 'await fsp.rm(abs, { force: true });')).toHaveLength(1);
    expect(scanSourceText('example.ts', 'await fsSync.writeFileSync(abs, "x");')).toHaveLength(1);
    expect(scanSourceText('example.ts', 'await spaceFs.rename(a, b);')).toHaveLength(1);
    expect(scanSourceText('example.ts', `import { rm, lstat } from './cluster/spaceFs.js';\nawait rm(abs);`)).toHaveLength(1);
    expect(scanSourceText('example.ts', 'await fs.rename(a, b).catch(() => {});')).toHaveLength(1);
    expect(scanSourceText('example.ts', 'await fs.cp(a, b, { recursive: true });')).toHaveLength(1);
    expect(
      scanSourceText(
        'example.ts',
        `import { existsSync } from 'node:fs';\nimport { writeFile as wf } from "node:fs/promises";\nawait wf(abs, 'x');`,
      ),
    ).toHaveLength(1);
    expect(scanSourceText('example.ts', `const m = await import('node:fs/promises');`)).toHaveLength(1);
    expect(scanSourceText('example.ts', 'await writeFileAtomic(abs, x);')).toEqual([]);
    expect(scanSourceText('example.ts', 'await spaceFs.renameRepoPath(a, b);')).toEqual([]);
  });
});
