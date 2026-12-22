/** Local, read-mostly git calls of the cluster code (history inspection, recovery). Remote operations stay in server/git.ts. */
import { execFile } from 'node:child_process';

const TIMEOUT_MS = 60_000;

export function runGit(dir: string, args: string[], signal?: AbortSignal): Promise<string> {
  return new Promise((resolve, reject) => {
    execFile('git', args, { cwd: dir, signal, timeout: TIMEOUT_MS, maxBuffer: 64 * 1024 * 1024, encoding: 'utf8' }, (err, stdout, stderr) => {
      if (err) reject(new Error(`git ${args.join(' ')} failed: ${String(stderr).trim() || err.message}`));
      else resolve(stdout);
    });
  });
}

export function runGitBytes(dir: string, args: string[]): Promise<Buffer> {
  return new Promise((resolve, reject) => {
    execFile('git', args, { cwd: dir, timeout: TIMEOUT_MS, maxBuffer: 256 * 1024 * 1024, encoding: 'buffer' }, (err, stdout, stderr) => {
      if (err) reject(new Error(`git ${args.join(' ')} failed: ${stderr.toString().trim() || err.message}`));
      else resolve(stdout);
    });
  });
}

export async function gitOk(dir: string, args: string[], signal?: AbortSignal): Promise<boolean> {
  return runGit(dir, args, signal).then(
    () => true,
    () => false,
  );
}
