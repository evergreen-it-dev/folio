import * as fs from 'node:fs';
import * as path from 'node:path';
import { describe, expect, it } from 'vitest';

/**
 * Git is started in one place, server/cluster/gitExec.ts: that is where a call gets its timeout, its limits, the
 * environment without Folio's secrets and errors without credentials. This guard fails on any other file of server/
 * that can start a process, unless it is listed here with what it starts, and on a listed one that starts git.
 */
const SERVER = path.resolve(import.meta.dirname, '..');
const RUNNER = 'cluster/gitExec.ts';

/** file (relative to server/) -> what it starts instead of git. */
const OTHER_PROGRAMS: Record<string, string> = {
  'gitLocks.ts': 'ps and lsof, to see whether a git process still works in a repository',
  'assistant/codexHome.ts': 'the Codex binary',
  'assistant/codexLogin.ts': 'the Codex binary',
  'assistant/nativeCheck.mjs': 'the assistant binaries, at image build',
};
/** Test helpers the server never imports. */
const TEST_HELPERS = ['testGitHttp.ts', 'testGitSpace.ts', 'fileTestKit.ts', 'serverProcessKit.ts', 'serverStallKit.ts', 'testServerProcess.ts'];
/** Started by git, not by the server: it asks the git around it for the address of the remote. */
const RUN_BY_GIT = 'askpass.mjs';

const CAN_START_PROCESSES = /['"](?:node:)?child_process['"]|['"](?:simple-git|isomorphic-git|execa|cross-spawn|zx|nodegit|dugite)['"]/;
const STARTS_GIT = /\b(?:exec|execSync|execFile|execFileSync|execFileAsync|spawn|spawnSync|fork)\(\s*(?:['"`](?:[^'"`\s]*\/)?git\b)/;

function sources(dir: string): string[] {
  return fs.readdirSync(dir, { withFileTypes: true }).flatMap((e) => {
    const p = path.join(dir, e.name);
    if (e.isDirectory()) return sources(p);
    return /\.(?:ts|mts|cts|js|mjs|cjs)$/.test(e.name) && !/\.test\.ts$/.test(e.name) ? [p] : [];
  });
}

function violation(rel: string, text: string): string | null {
  if (rel === RUNNER || rel === RUN_BY_GIT || TEST_HELPERS.includes(rel)) return null;
  const code = text.replace(/\/\*[\s\S]*?\*\//g, '').replace(/^\s*\/\/.*$/gm, '');
  if (!CAN_START_PROCESSES.test(code)) return null;
  if (!(rel in OTHER_PROGRAMS)) return `server/${rel} can start processes: run git through ${RUNNER}, or list what else it starts`;
  return STARTS_GIT.test(code) ? `server/${rel} starts git itself: use ${RUNNER}` : null;
}

describe('git is started only by cluster/gitExec.ts', () => {
  it('no other server file starts git', () => {
    const files = sources(SERVER);
    expect(files.length).toBeGreaterThan(100);
    expect(files.map((f) => violation(path.relative(SERVER, f).split(path.sep).join('/'), fs.readFileSync(f, 'utf8'))).filter(Boolean)).toEqual([]);
  });

  it('every listed exception still exists and still needs to be one', () => {
    for (const rel of Object.keys(OTHER_PROGRAMS)) {
      expect(CAN_START_PROCESSES.test(fs.readFileSync(path.join(SERVER, rel), 'utf8')), rel).toBe(true);
    }
  });

  it('notices a new direct call', () => {
    const direct = "import { execFile } from 'node:child_process';\nexecFile('git', ['status']);";
    expect(violation('pages.ts', direct)).toMatch(/pages\.ts can start processes/);
    expect(violation('pages.ts', "const { spawn } = await import('child_process');")).not.toBeNull();
    expect(violation('gitLocks.ts', "import { execFile } from 'node:child_process';\nawait execFileAsync(\n  'git', ['gc']);")).toMatch(/starts git itself/);
    expect(violation('gitLocks.ts', "import { execFile } from 'node:child_process';\nexecFile('/usr/bin/git', []);")).toMatch(/starts git itself/);
    expect(violation('pages.ts', "// not through 'node:child_process'")).toBeNull();
  });
});
