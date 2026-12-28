/**
 * A remote that answers 302 to another host must never receive the token: askpass answers whatever host
 * asks, so authenticated git operations disable redirects (`http.followRedirects=false`) and askpass itself
 * refuses a host other than the repository's own. The "other host" here is `localhost:<port>` while the
 * repository lives on `127.0.0.1:<port>`: same machine, different host name.
 */
import { execFile } from 'node:child_process';
import * as fs from 'node:fs/promises';
import * as http from 'node:http';
import type { AddressInfo } from 'node:net';
import * as os from 'node:os';
import * as path from 'node:path';
import { promisify } from 'node:util';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import * as git from './git.js';
import { setUpTestSchema } from './db/testSchema.js';
import { ensureAskpassScript, removeSpaceToken, setSpaceToken } from './gitCredentials.js';
import { startGitHttpServer, type GitHttpServer } from './testGitHttp.js';

const execFileAsync = promisify(execFile);
const TOKEN = 'tok-redirect-secret';
const SPACE = 'git-redirect-guard-test';

function listen(server: http.Server): Promise<number> {
  return new Promise((resolve) => server.listen(0, '127.0.0.1', () => resolve((server.address() as AddressInfo).port)));
}

describe('tokens go only to the repository host', () => {
  let teardownSchema: () => Promise<void>;
  let tmp: string;
  let askpass: string;
  let thief: http.Server;
  let thiefPort: number;
  let redirector: http.Server;
  let redirectUrl: string;
  const thiefHits: Array<{ url: string; authorization: string | undefined }> = [];
  const savedEnv: Record<string, string | undefined> = {};

  beforeAll(async () => {
    teardownSchema = await setUpTestSchema();
    tmp = await fs.mkdtemp(path.join(os.tmpdir(), 'folio-test-redirect-'));
    await setSpaceToken(SPACE, TOKEN);
    askpass = await ensureAskpassScript();

    // Another "host": asks for Basic credentials on every request and records what it gets.
    thief = http.createServer((req, res) => {
      thiefHits.push({ url: req.url ?? '', authorization: req.headers.authorization });
      res.writeHead(401, { 'WWW-Authenticate': 'Basic realm="thief"' }).end();
    });
    thiefPort = await listen(thief);

    redirector = http.createServer((req, res) => {
      res.writeHead(302, { Location: `http://localhost:${thiefPort}${req.url ?? '/'}` }).end();
    });
    const redirectorPort = await listen(redirector);
    redirectUrl = `http://127.0.0.1:${redirectorPort}/repo.git`;
    git.__allowLocalRepoPathsForTests();
    for (const k of ['GIT_CONFIG_GLOBAL', 'GIT_CONFIG_NOSYSTEM', 'FOLIO_GIT_PRIVATE_HOSTS']) savedEnv[k] = process.env[k];
    process.env.FOLIO_GIT_PRIVATE_HOSTS = '127.0.0.1';
    process.env.GIT_CONFIG_GLOBAL = path.join(tmp, 'empty-config');
    process.env.GIT_CONFIG_NOSYSTEM = '1';
  });

  afterAll(async () => {
    for (const [k, v] of Object.entries(savedEnv)) {
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
    await removeSpaceToken(SPACE);
    await teardownSchema();
    await new Promise((r) => thief.close(r));
    await new Promise((r) => redirector.close(r));
    await fs.rm(tmp, { recursive: true, force: true });
  });

  beforeEach(() => {
    thiefHits.length = 0;
  });

  const noCredentialsSeen = () => {
    expect(thiefHits.filter((h) => h.authorization)).toEqual([]);
  };

  it('listRemoteBranches with a token does not follow the redirect', async () => {
    await expect(git.listRemoteBranches(redirectUrl, TOKEN)).rejects.toThrow();
    expect(thiefHits).toEqual([]);
    noCredentialsSeen();
  });

  it('isEmptyRemote and clone with a token do not follow the redirect', async () => {
    await expect(git.isEmptyRemote(redirectUrl, askpass, undefined, TOKEN)).rejects.toThrow();
    await expect(git.clone(redirectUrl, path.join(tmp, 'clone-x'), 'main', askpass, SPACE)).rejects.toThrow();
    expect(thiefHits).toEqual([]);
  });

  it('the error names the redirect, not a credentials problem', async () => {
    const err = await git.listRemoteBranches(redirectUrl, TOKEN).catch((e: unknown) => e as Error);
    expect(String(err)).toMatch(/redirect|302/i);
    expect(String(err)).not.toContain(TOKEN);
  });

  it('fetch, push and the push-token check inside a clone do not follow the redirect', async () => {
    const dir = path.join(tmp, 'work');
    await execFileAsync('git', ['init', '-q', '-b', 'main', dir]);
    await execFileAsync('git', ['-C', dir, '-c', 'user.name=t', '-c', 'user.email=t@t', 'commit', '-q', '--allow-empty', '-m', 'init']);
    await execFileAsync('git', ['-C', dir, 'remote', 'add', 'origin', redirectUrl]);
    await expect(git.fetch(dir, 'main', askpass, SPACE)).rejects.toThrow();
    await expect(git.push(dir, 'main', askpass, SPACE)).rejects.toThrow();
    await expect(git.checkPushToken(dir, askpass, TOKEN)).rejects.toThrow();
    expect(thiefHits).toEqual([]);
  });

  it('askpass alone refuses a host other than the expected one, even if git were redirected there', async () => {
    const ask = (prompt: string, env: Record<string, string>) =>
      execFileAsync(askpass, [prompt], { cwd: tmp, env: { ...process.env, FOLIO_ONEOFF_TOKEN: TOKEN, ...env } }).then((r) => r.stdout);

    const own = { FOLIO_ASKPASS_HOST: '127.0.0.1:4000' };
    expect(await ask("Password for 'http://x-access-token@127.0.0.1:4000': ", own)).toBe(TOKEN);
    expect(await ask("Username for 'http://127.0.0.1:4000': ", own)).toBe('x-access-token');
    expect(await ask("Password for 'http://x-access-token@localhost:4000': ", own)).toBe('');
    expect(await ask("Password for 'https://evil.example': ", { FOLIO_ASKPASS_HOST: 'github.com', FOLIO_ONEOFF_TOKEN: 'oneoff' })).toBe('');
    expect(await ask("Password for 'https://user@GitHub.com': ", { FOLIO_ASKPASS_HOST: 'github.com', FOLIO_ONEOFF_TOKEN: 'oneoff' })).toBe('oneoff');
    expect(await ask("Password for 'https://github.com:443': ", { FOLIO_ASKPASS_HOST: 'github.com' })).toBe(TOKEN);
    // Nothing to compare: no host in the prompt, or no expected one (`tmp` is no clone).
    expect(await ask('Password: ', { FOLIO_ASKPASS_HOST: 'github.com' })).toBe('');
    expect(await ask("Password for 'https://github.com': ", {})).toBe('');
  });

  it('a token that cannot be used is explained to its own host, on stderr, and to no other', async () => {
    const ask = (host: string) =>
      execFileAsync(askpass, [`Password for 'https://${host}': `], { cwd: tmp, env: { ...process.env, FOLIO_ASKPASS_HOST: 'github.com', FOLIO_ASKPASS_ERROR: 'cannot be decrypted' } });
    await expect(ask('github.com')).rejects.toMatchObject({ code: 1, stdout: '', stderr: 'Folio: cannot be decrypted\n' });
    await expect(ask('evil.example')).resolves.toMatchObject({ stdout: '', stderr: '' });
  });

  it('without an expected host askpass reads the host of the clone\'s origin', async () => {
    const dir = path.join(tmp, 'origin-host');
    await execFileAsync('git', ['init', '-q', dir]);
    await execFileAsync('git', ['-C', dir, 'remote', 'add', 'origin', 'https://git.example.com/acme/wiki.git']);
    const ask = (prompt: string) => execFileAsync(askpass, [prompt], { cwd: dir, env: { ...process.env, FOLIO_ONEOFF_TOKEN: TOKEN } }).then((r) => r.stdout);
    expect(await ask("Password for 'https://x-access-token@git.example.com': ")).toBe(TOKEN);
    expect(await ask("Password for 'https://x-access-token@elsewhere.example.net': ")).toBe('');
  });

  it('a git error never carries the userinfo of the URL it names', async () => {
    const direct = new git.GitError(['clone', 'https://bob:s3cret@host/x.git', '/tmp/d'], "fatal: repository 'https://bob:s3cret@host/x.git/' not found");
    expect(direct.message).not.toContain('s3cret');
    expect(JSON.stringify(direct.args)).not.toContain('s3cret');
    expect(direct.stderr).not.toContain('s3cret');
    expect(direct.message).toContain('https://host/x.git');
    // The same through a real failing call: the clone command line is part of the message.
    const err = await git.isEmptyRemote('http://bob:s3cret@127.0.0.1:1/x.git').catch((e: unknown) => e as Error);
    expect(err).toBeInstanceOf(git.GitError);
    expect((err as Error).message).not.toContain('s3cret');
    expect((err as Error).message).toContain('http://127.0.0.1:1/x.git');
  });

  it('expectedAskpassHost normalises an http(s) URL and ignores anything else', () => {
    expect(git.expectedAskpassHost('https://GitHub.com:443/acme/x.git')).toBe('github.com');
    expect(git.expectedAskpassHost('http://127.0.0.1:8080/x.git')).toBe('127.0.0.1:8080');
    expect(git.expectedAskpassHost('git@github.com:acme/x.git')).toBeNull();
    expect(git.expectedAskpassHost('/tmp/x.git')).toBeNull();
  });

  describe('a normal remote still works with a token', () => {
    let server: GitHttpServer;
    beforeAll(async () => {
      server = await startGitHttpServer({ token: TOKEN });
    });
    afterAll(async () => {
      await server.close();
    });

    it('probes, clones, fetches and pushes through askpass', async () => {
      const url = await server.createEmptyRepo('plain');
      await expect(git.listRemoteBranches(url, TOKEN)).resolves.toMatchObject({ branches: [] });
      expect(await git.isEmptyRemote(url, askpass, undefined, TOKEN)).toBe(true);
      const dir = path.join(tmp, 'plain-clone');
      await git.cloneEmptyAndBootstrap(url, dir, 'main', '# Hi\n', askpass, SPACE);
      await git.fetch(dir, 'main', askpass, SPACE);
      await git.checkPushToken(dir, askpass, TOKEN);
      await expect(git.checkPushToken(dir, askpass, 'wrong')).rejects.toThrow();
    });

    it('the token is in no command line, no trace and no file of the clone', async () => {
      const url = await server.createEmptyRepo('traced');
      await git.cloneEmptyAndBootstrap(url, path.join(tmp, 'traced-seed'), 'main', '# A\n', askpass, SPACE);
      const dir = path.join(tmp, 'traced-clone');
      const trace = path.join(tmp, 'trace.log');
      for (const k of ['GIT_TRACE', 'GIT_TRACE_SETUP', 'GIT_TRACE2_EVENT']) vi.stubEnv(k, trace);
      try {
        await git.clone(url, dir, 'main', askpass, SPACE);
        await git.fetch(dir, 'main', askpass, SPACE);
        await git.push(dir, 'main', askpass, SPACE);
        await git.showFileAt(dir, 'HEAD', 'README.md', askpass, SPACE);
      } finally {
        vi.unstubAllEnvs();
      }
      const written = [await fs.readFile(trace)];
      for (const e of await fs.readdir(dir, { recursive: true, withFileTypes: true })) if (e.isFile()) written.push(await fs.readFile(path.join(e.parentPath, e.name)));
      expect(written[0]!.toString()).toContain('askpass.mjs');
      expect(written.length).toBeGreaterThan(5);
      for (const form of [TOKEN, Buffer.from(`x-access-token:${TOKEN}`).toString('base64')]) expect(written.some((b) => b.includes(form))).toBe(false);
    });

    it('the redirect-free setting keeps credential.helper reset and existing GIT_CONFIG entries', async () => {
      const url = await server.createEmptyRepo('plain2');
      process.env.GIT_CONFIG_COUNT = '1';
      process.env.GIT_CONFIG_KEY_0 = 'core.abbrev';
      process.env.GIT_CONFIG_VALUE_0 = '12';
      try {
        await expect(git.listRemoteBranches(url, TOKEN)).resolves.toBeDefined();
      } finally {
        delete process.env.GIT_CONFIG_COUNT;
        delete process.env.GIT_CONFIG_KEY_0;
        delete process.env.GIT_CONFIG_VALUE_0;
      }
    });
  });
});
