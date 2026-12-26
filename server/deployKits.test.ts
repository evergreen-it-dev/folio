/**
 * The install kits under deploy/: a kit that starts its own reverse proxy keeps the sign-in limit per visitor, and a
 * kit that pins the Folio image does not pin a release from before a published security fix.
 */
import { execFileSync } from 'node:child_process';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import Fastify, { type FastifyInstance } from 'fastify';
import * as fastifyCookieModule from '@fastify/cookie';
import * as yaml from 'js-yaml';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { registerPublicAuthRoutes } from './auth/routes.js';
import { setUpTestSchema } from './db/testSchema.js';
import { HttpError } from './errors.js';
import { parseTrustProxy } from './trustProxy.js';

const repo = path.resolve(import.meta.dirname, '..');
// Upstream keeps the published files in an overlay folder; in the published tree they are at the root.
const overlay = path.join(repo, 'opensource/public');
const root = fs.existsSync(overlay) ? overlay : repo;
const read = (rel: string) => fs.readFileSync(path.join(root, rel), 'utf8');

/** The value the app container gets for `name` when .env holds `env`: only what the compose file lists is passed on. */
function composeEnv(composeFile: string, name: string, env: Record<string, string>): string | undefined {
  const compose = yaml.load(read(composeFile)) as { services: { app: { environment: Record<string, string> } } };
  const raw = compose.services.app.environment[name];
  return raw?.replace(/\$\{(\w+)(?::-([^}]*))?\}/g, (_m, key: string, fallback = '') => env[key] || fallback);
}

describe('sign-in limit behind the proxy of a kit', () => {
  let teardownSchema: () => Promise<void>;
  const apps: FastifyInstance[] = [];

  async function buildApp(trustProxy: string | undefined): Promise<FastifyInstance> {
    const app = Fastify({ trustProxy: parseTrustProxy(trustProxy) });
    app.decorateRequest('authUser', null);
    app.setErrorHandler((err, _request, reply) => {
      if (err instanceof HttpError) return reply.status(err.status).send({ error: err.message });
      return reply.status(500).send({ error: err instanceof Error ? err.message : 'internal error' });
    });
    await app.register(fastifyCookieModule.default);
    registerPublicAuthRoutes(app);
    await app.ready();
    apps.push(app);
    return app;
  }

  /** One sign-in as the proxy container passes it on: its own address on the socket, the visitor's in X-Forwarded-For. */
  async function signIn(app: FastifyInstance, proxy: string, visitor: string): Promise<number> {
    const res = await app.inject({
      method: 'POST',
      url: '/api/auth/login',
      remoteAddress: proxy,
      headers: { 'x-forwarded-for': visitor },
      payload: { email: 'nobody@acme.example', password: 'not the password' },
    });
    return res.statusCode;
  }

  // The limiter lives in Redis for a minute: fresh addresses per case keep the cases and repeated runs apart.
  const visitorAddress = () => `2001:db8::${Math.floor(Math.random() * 0xffff).toString(16)}:${Math.floor(Math.random() * 0xffff).toString(16)}`;
  const proxyAddress = () => `172.${16 + Math.floor(Math.random() * 16)}.${Math.floor(Math.random() * 256)}.${1 + Math.floor(Math.random() * 254)}`;

  beforeAll(async () => {
    teardownSchema = await setUpTestSchema();
  });

  afterAll(async () => {
    for (const app of apps) await app.close();
    await teardownSchema();
  });

  it.each(['docker-compose.yml', 'deploy/vps/docker-compose.yml'])('%s: TRUST_PROXY=true in .env gives every visitor their own limit', async (composeFile) => {
    const app = await buildApp(composeEnv(composeFile, 'TRUST_PROXY', { TRUST_PROXY: 'true' }));
    const [proxy, busy, other] = [proxyAddress(), visitorAddress(), visitorAddress()];
    for (let i = 0; i < 10; i++) expect(await signIn(app, proxy, busy)).toBe(401);
    expect(await signIn(app, proxy, busy)).toBe(429);
    expect(await signIn(app, proxy, other)).toBe(401);
  });

  it('deploy/vps/docker-compose.yml keeps TRUST_PROXY off when .env leaves it unset', () => {
    expect(parseTrustProxy(composeEnv('deploy/vps/docker-compose.yml', 'TRUST_PROXY', {}))).toBe(false);
  });

  it('deploy/vps/install.sh writes TRUST_PROXY=true only when a domain enables Caddy', () => {
    const runInstaller = (extraEnv: Record<string, string>): string => {
      const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'folio-vps-install-'));
      try {
        const binDir = path.join(tmp, 'bin');
        const installDir = path.join(tmp, 'folio');
        fs.mkdirSync(binDir);
        const dockerStub = path.join(binDir, 'docker');
        fs.writeFileSync(dockerStub, '#!/usr/bin/env bash\nexit 0\n', { mode: 0o755 });
        const curlStub = path.join(binDir, 'curl');
        fs.writeFileSync(
          curlStub,
          '#!/usr/bin/env bash\nwhile [ $# -gt 0 ]; do if [ "$1" = "-o" ]; then : > "$2"; shift 2; else shift; fi; done\n',
          { mode: 0o755 },
        );
        execFileSync('bash', [path.join(root, 'deploy/vps/install.sh')], {
          env: {
            PATH: `${binDir}:${process.env.PATH ?? '/usr/bin:/bin'}`,
            HOME: tmp,
            FOLIO_DIR: installDir,
            FOLIO_YES: '1',
            ...extraEnv,
          },
          stdio: 'pipe',
        });
        return fs.readFileSync(path.join(installDir, '.env'), 'utf8');
      } finally {
        fs.rmSync(tmp, { recursive: true, force: true });
      }
    };

    const httpsEnv = runInstaller({ FOLIO_DOMAIN: 'wiki.example.com' });
    expect(httpsEnv).toMatch(/^TRUST_PROXY=true$/m);
    expect(httpsEnv).toMatch(/^COMPOSE_PROFILES=https$/m);

    const httpEnv = runInstaller({});
    expect(httpEnv).not.toMatch(/^TRUST_PROXY=/m);
    expect(httpEnv).not.toMatch(/^COMPOSE_PROFILES=/m);
  });
});

describe('the Folio release a kit pins', () => {
  type Version = [number, number, number];
  const parse = (v: string) => v.split('.').map(Number) as Version;
  const older = (a: Version, b: Version) => (a[0] - b[0] || a[1] - b[1] || a[2] - b[2]) < 0;

  /** The newest release BEFORE the current one that names an advisory of Folio itself: its image exists when the kits are updated. */
  const securityRelease = read('CHANGELOG.md')
    .split(/^## /m)
    .map((section) => ({ version: /^\[(\d+\.\d+\.\d+)\]/.exec(section)?.[1], section }))
    .filter((r): r is { version: string; section: string } => Boolean(r.version))
    .slice(1)
    .find((r) => r.section.includes('evergreen-it-dev/folio/security/advisories/'))!.version;

  const kits = (fs.readdirSync(path.join(root, 'deploy'), { recursive: true }) as string[])
    .filter((file) => /\.(ya?ml|toml|json|xml)$/.test(file))
    .flatMap((file) => {
      const text = read(path.join('deploy', file));
      const pin = /evergreen-it-dev\/folio:v(\d+\.\d+\.\d+)/.exec(text) ?? /id: \$\$cap_folio_version[\s\S]*?defaultValue: v(\d+\.\d+\.\d+)/.exec(text);
      return pin ? [[file, pin[1]] as const] : [];
    });

  it('finds the kits that pin one', () => {
    expect(kits.length).toBeGreaterThan(0);
  });

  it.each(kits)('%s (v%s) is not older than the last published security fix', (_file, version) => {
    expect(older(parse(version), parse(securityRelease)), `v${version} is older than v${securityRelease}`).toBe(false);
  });

  it('kit metadata versions match their pinned image tags', () => {
    const pinOf = (file: string) => {
      const match = /evergreen-it-dev\/folio:v(\d+\.\d+\.\d+)/.exec(read(file));
      expect(match, `missing pinned image in ${file}`).not.toBeNull();
      return match![1];
    };

    const dokployMeta = JSON.parse(read('deploy/dokploy/meta.json')) as { version: string };
    expect(dokployMeta.version).toBe(`v${pinOf('deploy/dokploy/docker-compose.yml')}`);

    const casaos = yaml.load(read('deploy/casaos/docker-compose.yml')) as { 'x-casaos': { version: string } };
    expect(casaos['x-casaos'].version).toBe(pinOf('deploy/casaos/docker-compose.yml'));

    const umbrelApp = yaml.load(read('deploy/umbrel/foliowiki/umbrel-app.yml')) as { version: string };
    expect(umbrelApp.version).toBe(pinOf('deploy/umbrel/foliowiki/docker-compose.yml'));
  });
});
