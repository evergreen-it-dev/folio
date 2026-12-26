import * as fs from 'node:fs';
import * as fsp from 'node:fs/promises';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { runGit } from './cluster/gitExec.js';
import * as git from './git.js';
import { isFolioSecretEnv } from './gitEnv.js';

const ROOT = path.resolve(import.meta.dirname, '..');

const SECRETS = [
  'DATABASE_URL', 'REDIS_URL', 'FOLIO_SECRET', 'S3_ACCESS_KEY', 'S3_SECRET_KEY', 'GOOGLE_CLIENT_SECRET', 'GITHUB_CLIENT_SECRET',
  'FOLIO_OIDC_KEYCLOAK_CLIENT_SECRET', 'FOLIO_SLACK_SIGNING_SECRET', 'FOLIO_SLACK_BOT_TOKEN', 'FOLIO_TEAMS_APP_PASSWORD', 'FOLIO_DEMO_ACCOUNTS',
  'CURSOR_API_KEY', 'ANTHROPIC_API_KEY', 'MINIMAX_API_KEY', 'OPENAI_COMPAT_API_KEY', 'SENTRY_DSN', 'FOLIO_ONEOFF_TOKEN',
];
const KEPT = [
  'TMPDIR', 'GNUPGHOME', 'LANG', 'LC_ALL', 'HOME', 'PATH', 'SSH_AUTH_SOCK', 'SSH_AGENT_PID', 'HTTPS_PROXY', 'https_proxy', 'NO_PROXY', 'XDG_CONFIG_HOME',
  'GIT_SSH_COMMAND', 'GIT_SSL_CAINFO', 'GIT_AUTHOR_NAME', 'MY_HOOK_SETTING', 'DEPLOY_HOOK_TOKEN', 'PUBLIC_URL', 'FOLIO_DEFAULT_REPO_URL',
];

describe('the environment of git', () => {
  afterEach(() => vi.unstubAllEnvs());

  it('a hook sees no secret of Folio, and everything the operator set', async () => {
    const dir = await fsp.mkdtemp(path.join(os.tmpdir(), 'folio-git-env-'));
    try {
      await runGit(dir, ['init', '-b', 'main']);
      const seen = path.join(dir, '.git', 'seen');
      await fsp.writeFile(path.join(dir, '.git', 'hooks', 'pre-commit'), `#!/bin/sh\nenv > "${seen}"\n`, { mode: 0o755 });
      await fsp.writeFile(path.join(dir, 'a.md'), '# A\n');
      for (const name of SECRETS) vi.stubEnv(name, `secret-of-${name}`);
      const real = new Set(['HOME', 'PATH', 'TMPDIR', 'GNUPGHOME', 'LANG', 'LC_ALL']); // git and sh use these: a made-up value would break them
      for (const name of KEPT) vi.stubEnv(name, real.has(name) ? (process.env[name] ?? (name.startsWith('L') ? 'C' : dir)) : `kept-${name}`);
      await git.commitAll(dir, 'msg', { name: 'A', email: 'a@example.test' });
      const env = await fsp.readFile(seen, 'utf8');
      expect(env).not.toContain('secret-of-');
      const names = new Set(env.split('\n').map((l) => l.split('=')[0]));
      expect(SECRETS.filter((n) => names.has(n))).toEqual([]);
      expect(KEPT.filter((n) => !names.has(n))).toEqual([]);
    } finally {
      await fsp.rm(dir, { recursive: true, force: true });
    }
  });
});

// ---------------------------------------------------------------------------
// Completeness: a new secret variable must be recognized by isFolioSecretEnv.
// ---------------------------------------------------------------------------

const LOOKS_SECRET = /(?:^|_)(?:SECRET|TOKEN|PASSWORD|PASSWD|PASSPHRASE|KEY|DSN|CREDENTIALS?|ACCOUNTS)$|^(?:DATABASE|REDIS|POSTGRES|PG|SMTP|AMQP|MONGO)\w*_UR[IL]$/;
/** Looks like a secret and is none, or never reaches the server process. */
const NOT_FOLIO_SECRETS: Record<string, string> = {
  MINIO_ROOT_PASSWORD: 'the MinIO container of the development compose file',
  KC_BOOTSTRAP_ADMIN_PASSWORD: 'the Keycloak container of the development compose file',
  DOCX_HIGHLIGHT_BY_TOKEN: 'a colour table named in a comment, not a variable',
};

function files(dir: string, wanted: RegExp): string[] {
  return fs.readdirSync(dir, { withFileTypes: true }).flatMap((e) => {
    const p = path.join(dir, e.name);
    if (e.name === 'node_modules') return [];
    return e.isDirectory() ? files(p, wanted) : wanted.test(e.name) && !/\.test\./.test(e.name) ? [p] : [];
  });
}

/** Variable names in code: `env.NAME`, a quoted 'NAME', and the fixed end of a built one (`${prefix}CLIENT_SECRET`, always under FOLIO_). */
function namesInCode(text: string): string[] {
  return [
    ...[...text.matchAll(/\benv\??\.([A-Z][A-Z0-9_]+)\b/g)].map((m) => m[1]!),
    ...[...text.matchAll(/['"`]([A-Z][A-Z0-9]*_[A-Z0-9_]+)['"`]/g)].map((m) => m[1]!),
    ...[...text.matchAll(/\$\{\w+\}([A-Z][A-Z0-9_]*)`/g)].map((m) => `FOLIO_X_${m[1]}`),
  ];
}
/** Variable names in .env.example and compose files: `NAME=`, `# NAME=`, `NAME: value`, `- NAME=value`. */
function namesInConfig(text: string): string[] {
  return [...text.matchAll(/^[\s#-]*([A-Z][A-Z0-9_]+)\s*[=:]/gm)].map((m) => m[1]!);
}

const unlisted = (names: Iterable<string>): string[] => [...new Set(names)].filter((n) => LOOKS_SECRET.test(n) && !isFolioSecretEnv(n) && !(n in NOT_FOLIO_SECRETS)).sort();

describe('every secret variable of Folio is known to gitEnv', () => {
  const code = ['server', 'shared', 'db'].flatMap((d) => files(path.join(ROOT, d), /\.(?:ts|mjs|js)$/));
  // The public tree has its compose files at the root, this one keeps them under opensource/.
  const config = [
    path.join(ROOT, '.env.example'),
    ...fs.readdirSync(ROOT).filter((f) => /compose.*\.ya?ml$/.test(f)).map((f) => path.join(ROOT, f)),
    ...['deploy', 'opensource/public', 'opensource/demo/deploy'].map((d) => path.join(ROOT, d)).filter((d) => fs.existsSync(d)).flatMap((d) => files(d, /\.(?:ya?ml|env\.example)$/)),
  ];

  it('in the code', () => {
    const names = code.flatMap((f) => namesInCode(fs.readFileSync(f, 'utf8')));
    expect(names).toEqual(expect.arrayContaining(['DATABASE_URL', 'FOLIO_SECRET', 'FOLIO_X_CLIENT_SECRET', 'ANTHROPIC_API_KEY']));
    expect(unlisted(names)).toEqual([]);
  });

  it('in .env.example and the compose files', () => {
    const names = config.flatMap((f) => namesInConfig(fs.readFileSync(f, 'utf8')));
    expect(names).toEqual(expect.arrayContaining(['FOLIO_SECRET', 'GOOGLE_CLIENT_SECRET', 'CURSOR_API_KEY']));
    expect(unlisted(names)).toEqual([]);
  });

  it('notices a new one', () => {
    expect(unlisted(namesInCode("connect(process.env.SMTP_PASSWORD, env['MAILGUN_API_KEY'], pick('NEW_VENDOR_TOKEN'))"))).toEqual(['MAILGUN_API_KEY', 'NEW_VENDOR_TOKEN', 'SMTP_PASSWORD']);
    expect(unlisted(namesInConfig('# SMTP_URL=smtp://user:pw@host\n      - NEW_SECRET=${NEW_SECRET}\n'))).toEqual(['NEW_SECRET', 'SMTP_URL']);
  });
});
