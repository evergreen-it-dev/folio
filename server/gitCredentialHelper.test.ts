/**
 * A credential helper configured on the host (macOS keychain, Windows GCM, libsecret) must not be consulted when
 * Folio authenticates through its askpass helper: git asks helpers BEFORE askpass and stores the token in them
 * after a successful auth, so a wrong token would be replaced by a cached one and tokens would leak into the keychain.
 */
import { execFile } from 'node:child_process';
import * as fs from 'node:fs/promises';
import * as os from 'node:os';
import * as path from 'node:path';
import { promisify } from 'node:util';
import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest';
import * as git from './git.js';
import { startGitHttpServer, type GitHttpServer } from './testGitHttp.js';

const execFileAsync = promisify(execFile);

describe('credential helpers are bypassed when askpass is used', () => {
  let server: GitHttpServer;
  let url: string;
  let tmp: string;
  let marker: string;
  let globalConfig: string;
  const saved: Record<string, string | undefined> = {};
  const ENV_KEYS = ['GIT_CONFIG_GLOBAL', 'GIT_CONFIG_NOSYSTEM', 'GIT_CONFIG_COUNT', 'GIT_CONFIG_KEY_0', 'GIT_CONFIG_VALUE_0', 'MARKER'];
  // Contains `;` and quotes, so it has to be quoted when written to a config file (an unquoted `;` starts a comment).
  const helper = '!f() { echo called >> "$MARKER"; }; f';

  beforeAll(async () => {
    server = await startGitHttpServer({ token: 'tok-helper-1' });
    url = await server.createEmptyRepo('helper');
    tmp = await fs.mkdtemp(path.join(os.tmpdir(), 'folio-test-credhelper-'));
    marker = path.join(tmp, 'marker');
    globalConfig = path.join(tmp, 'gitconfig');
    await fs.writeFile(globalConfig, `[credential]\n\thelper = "${helper.replace(/\\/g, '\\\\').replace(/"/g, '\\"')}"\n`);
    for (const k of ENV_KEYS) saved[k] = process.env[k];
  });

  afterEach(async () => {
    for (const k of ENV_KEYS) {
      if (saved[k] === undefined) delete process.env[k];
      else process.env[k] = saved[k];
    }
    await fs.rm(marker, { force: true });
  });

  afterAll(async () => {
    await server.close();
    await fs.rm(tmp, { recursive: true, force: true });
  });

  const markerExists = () => fs.access(marker).then(() => true, () => false);

  it('control: a plain git call does consult the configured helper', async () => {
    process.env.GIT_CONFIG_GLOBAL = globalConfig;
    process.env.GIT_CONFIG_NOSYSTEM = '1';
    process.env.MARKER = marker;
    await execFileAsync('git', ['ls-remote', url], { env: { ...process.env, GIT_TERMINAL_PROMPT: '0' } }).catch(() => undefined);
    expect(await markerExists()).toBe(true);
  });

  it('listRemoteBranches authenticates through askpass and never calls the helper', async () => {
    process.env.GIT_CONFIG_GLOBAL = globalConfig;
    process.env.GIT_CONFIG_NOSYSTEM = '1';
    process.env.MARKER = marker;
    await expect(git.listRemoteBranches(url, 'tok-helper-1')).resolves.toBeDefined();
    await expect(git.listRemoteBranches(url, 'wrong-token')).rejects.toThrow();
    expect(await markerExists()).toBe(false);
  });

  it('a helper configured through GIT_CONFIG_COUNT env entries is reset too, and the entries are preserved', async () => {
    process.env.GIT_CONFIG_NOSYSTEM = '1';
    process.env.GIT_CONFIG_GLOBAL = path.join(tmp, 'empty-config');
    process.env.MARKER = marker;
    process.env.GIT_CONFIG_COUNT = '1';
    process.env.GIT_CONFIG_KEY_0 = 'credential.helper';
    process.env.GIT_CONFIG_VALUE_0 = helper;
    await expect(git.listRemoteBranches(url, 'tok-helper-1')).resolves.toBeDefined();
    expect(await markerExists()).toBe(false);
  });
});
