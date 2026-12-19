/**
 * External OIDC / RFC 9068 Bearer JWT authentication for /mcp: config validation, JWKS discovery
 * and caching, failure backoff, key rotation under concurrency, algorithm/claim/SSRF guards,
 * user_identities and opt-in email matching, 401/403/503 boundaries, REST isolation, and
 * end-to-end MCP SDK calls against a real PG test schema.
 */
import type { AddressInfo } from 'node:net';
import Fastify, { type FastifyInstance } from 'fastify';
import * as fastifyCookieModule from '@fastify/cookie';
import { exportJWK, generateKeyPair, SignJWT, type JWK } from 'jose';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import { deleteTestSpace, setUpTestSchema } from './db/testSchema.js';
import { query } from './db/pool.js';
import { HttpError } from './errors.js';
import * as authStore from './auth/store.js';
import * as providers from './auth/providers.js';
import * as session from './auth/session.js';
import * as storage from './storage.js';
import * as oauthStore from './oauth/store.js';
import { registerMcpRoutes, resolveMcpAuthOutcome } from './mcpRoutes.js';
import {
  __resetMcpJwtCacheForTests,
  __setMcpJwtFetchForTests,
  parseMcpJwtConfig,
  resolveExternalMcpJwt,
} from './mcpJwt.js';

const fastifyCookie = fastifyCookieModule.default;

const ISSUER = 'https://idp.acme.example/realms/main';
const JWKS_URL = `${ISSUER}/protocol/openid-connect/certs`;
const AUDIENCE = 'folio-mcp';

const JWT_ENV_KEYS = [
  'FOLIO_MCP_JWT_ISSUER',
  'FOLIO_MCP_JWT_AUDIENCE',
  'FOLIO_MCP_JWT_JWKS_URI',
  'FOLIO_MCP_JWT_SUBJECT_CLAIM',
  'FOLIO_MCP_JWT_ALLOWED_CLIENTS',
  'FOLIO_MCP_JWT_EMAIL_MATCH',
  'FOLIO_MCP_JWT_ALLOWED_DOMAINS',
  'FOLIO_OIDC_ALLOW_HTTP',
] as const;

type PrivateKey = Awaited<ReturnType<typeof generateKeyPair>>['privateKey'];

let app: FastifyInstance;
let base: string;
let teardownSchema: () => Promise<void>;
let providerId: string;
let alice: { id: string; email: string };
let bob: { id: string; email: string };
let disabledUser: { id: string; email: string };
let disabledNoIdentity: { id: string; email: string };
const createdSpaces: string[] = [];
const savedEnv = new Map<string, string | undefined>();

let rsaKey: { privateKey: PrivateKey; publicJwk: JWK };
let rsaKey2: { privateKey: PrivateKey; publicJwk: JWK };
let ecKey: { privateKey: PrivateKey; publicJwk: JWK };

let activeJwks: JWK[] = [];
let discoveryHits = 0;
let jwksHits = 0;
let discoveryOverride: (() => Response | Promise<Response>) | null = null;
let jwksOverride: (() => Response | Promise<Response>) | null = null;

function clearJwtEnv(): void {
  for (const k of JWT_ENV_KEYS) delete process.env[k];
}

function setJwtEnv(vars: Partial<Record<(typeof JWT_ENV_KEYS)[number], string>>): void {
  clearJwtEnv();
  for (const [k, v] of Object.entries(vars)) {
    if (v !== undefined) process.env[k] = v;
  }
}

async function signJwt(
  claims: Record<string, unknown>,
  opts: {
    key?: PrivateKey;
    alg?: string;
    kid?: string | null;
    typ?: string | null;
    issuer?: string | null;
    audience?: string | string[] | null;
    exp?: number | string | null;
    nbf?: number;
  } = {},
): Promise<string> {
  const alg = opts.alg ?? 'RS256';
  const key = opts.key ?? rsaKey.privateKey;
  const header: { alg: string; kid?: string; typ?: string } = { alg };
  if (opts.kid !== null) header.kid = opts.kid ?? 'rsa-1';
  if (opts.typ !== null) header.typ = opts.typ ?? 'at+jwt';

  const builder = new SignJWT(claims).setProtectedHeader(header).setIssuedAt();
  if (opts.issuer !== null) builder.setIssuer(opts.issuer ?? ISSUER);
  if (opts.audience !== null) builder.setAudience(opts.audience ?? AUDIENCE);
  if (opts.exp !== null) builder.setExpirationTime(opts.exp ?? '10m');
  if (opts.nbf !== undefined) builder.setNotBefore(opts.nbf);
  return builder.sign(key);
}

async function mcpClient(bearerToken: string): Promise<Client> {
  const transport = new StreamableHTTPClientTransport(new URL(`${base}/mcp`), {
    requestInit: { headers: { authorization: `Bearer ${bearerToken}` } },
  });
  const client = new Client({ name: 'mcp-jwt-test', version: '1.0.0' });
  await client.connect(transport);
  return client;
}

beforeAll(async () => {
  for (const k of JWT_ENV_KEYS) savedEnv.set(k, process.env[k]);
  teardownSchema = await setUpTestSchema();

  const kp1 = await generateKeyPair('RS256');
  rsaKey = { privateKey: kp1.privateKey, publicJwk: { ...(await exportJWK(kp1.publicKey)), kid: 'rsa-1', use: 'sig', alg: 'RS256' } };
  const kp2 = await generateKeyPair('RS256');
  rsaKey2 = { privateKey: kp2.privateKey, publicJwk: { ...(await exportJWK(kp2.publicKey)), kid: 'rsa-2', use: 'sig', alg: 'RS256' } };
  const kpEc = await generateKeyPair('ES256');
  ecKey = { privateKey: kpEc.privateKey, publicJwk: { ...(await exportJWK(kpEc.publicKey)), kid: 'ec-1', use: 'sig', alg: 'ES256' } };

  const createdAlice = await authStore.createUser({ email: 'alice@acme.example', name: 'Alice', passwordHash: null, isAdmin: false });
  alice = { id: createdAlice.id, email: createdAlice.email };
  const createdBob = await authStore.createUser({ email: 'bob@acme.example', name: 'Bob', passwordHash: null, isAdmin: false });
  bob = { id: createdBob.id, email: createdBob.email };
  const createdDisabled = await authStore.createUser({ email: 'disabled@acme.example', name: 'Disabled', passwordHash: null, isAdmin: false });
  disabledUser = { id: createdDisabled.id, email: createdDisabled.email };
  await authStore.updateUser(disabledUser.id, { disabled: true });
  const createdDisabledNoId = await authStore.createUser({ email: 'disabled-noid@acme.example', name: 'Disabled NoId', passwordHash: null, isAdmin: false });
  disabledNoIdentity = { id: createdDisabledNoId.id, email: createdDisabledNoId.email };
  await authStore.updateUser(disabledNoIdentity.id, { disabled: true });

  const prov = await providers.createProvider({
    slug: 'acme-idp',
    kind: 'oidc',
    displayName: 'Acme IdP',
    issuer: ISSUER,
    clientId: 'folio-web',
    allowedDomains: ['acme.example'],
    jitEnabled: false,
    jitDefaultSpaces: {},
    enforceSso: false,
    enabled: true,
  });
  providerId = prov.id;

  await providers.createIdentity({
    userId: alice.id,
    providerId,
    issuer: ISSUER,
    subject: 'sub-alice',
    email: alice.email,
    groups: [],
  });
  await providers.createIdentity({
    userId: disabledUser.id,
    providerId,
    issuer: ISSUER,
    subject: 'sub-disabled',
    email: disabledUser.email,
    groups: [],
  });
  await providers.createIdentity({
    userId: authStore.PUBLIC_VISITOR_USER_ID,
    providerId,
    issuer: ISSUER,
    subject: 'sub-system',
    email: null,
    groups: [],
  });

  const aliceSpaceInfo = await storage.createSpace(`Alice JWT Space ${Date.now()}`, alice.id, { starterTemplates: false });
  const bobSpaceInfo = await storage.createSpace(`Bob JWT Space ${Date.now()}`, bob.id, { starterTemplates: false });
  const reviewSpaceInfo = await storage.createSpace(`Review JWT Space ${Date.now()}`, alice.id, { starterTemplates: false });
  createdSpaces.push(aliceSpaceInfo.slug, bobSpaceInfo.slug, reviewSpaceInfo.slug);
  await authStore.setMembership(aliceSpaceInfo.slug, alice.id, 'editor');
  await authStore.setMembership(bobSpaceInfo.slug, bob.id, 'admin');
  await authStore.setMembership(reviewSpaceInfo.slug, alice.id, 'editor');
  await query("UPDATE spaces SET agent_write_mode = 'review' WHERE slug = $1", [reviewSpaceInfo.slug]);

  app = Fastify();
  app.decorateRequest('authUser', null);
  app.setErrorHandler((err, _req, reply) => {
    if (err instanceof HttpError) return reply.status(err.status).send({ error: err.message });
    return reply.status(500).send({ error: err instanceof Error ? err.message : 'internal error' });
  });
  await app.register(fastifyCookie);
  registerMcpRoutes(app);
  app.get('/api/probe', { onRequest: session.requireSession }, async (req) => ({ userId: req.authUser!.id }));
  await app.listen({ port: 0, host: '127.0.0.1' });
  base = `http://127.0.0.1:${(app.server.address() as AddressInfo).port}`;
});

beforeEach(() => {
  vi.restoreAllMocks();
  clearJwtEnv();
  __resetMcpJwtCacheForTests();
  activeJwks = [rsaKey.publicJwk, ecKey.publicJwk];
  discoveryHits = 0;
  jwksHits = 0;
  discoveryOverride = null;
  jwksOverride = null;

  __setMcpJwtFetchForTests(async (input) => {
    const url = typeof input === 'string' ? input : input.toString();
    if (url === `${ISSUER}/.well-known/openid-configuration`) {
      discoveryHits++;
      if (discoveryOverride) return discoveryOverride();
      return new Response(JSON.stringify({ issuer: ISSUER, jwks_uri: JWKS_URL }), {
        status: 200,
        headers: { 'content-type': 'application/json' },
      });
    }
    if (url === JWKS_URL) {
      jwksHits++;
      if (jwksOverride) return jwksOverride();
      return new Response(JSON.stringify({ keys: activeJwks }), {
        status: 200,
        headers: { 'content-type': 'application/json' },
      });
    }
    throw new Error(`unexpected fetch in mcpJwt.test.ts: ${url}`);
  });
});

afterEach(() => {
  vi.restoreAllMocks();
  clearJwtEnv();
  __setMcpJwtFetchForTests(null);
  __resetMcpJwtCacheForTests();
});

afterAll(async () => {
  for (const slug of createdSpaces) await deleteTestSpace(slug);
  if (app) await app.close();
  if (teardownSchema) await teardownSchema();
  for (const k of JWT_ENV_KEYS) {
    const prev = savedEnv.get(k);
    if (prev === undefined) delete process.env[k];
    else process.env[k] = prev;
  }
});

describe('MCP-JWT-AC1 & AC2: configuration validation', () => {
  it('MCP-JWT-AC1: returns null when unconfigured (including EMAIL_MATCH=false) and refuses arbitrary JWTs without calling JWKS', async () => {
    expect(parseMcpJwtConfig({})).toBeNull();
    expect(parseMcpJwtConfig({ FOLIO_MCP_JWT_EMAIL_MATCH: 'false' })).toBeNull();

    const token = await signJwt({ sub: 'sub-alice' });
    const res = await fetch(`${base}/mcp`, {
      method: 'POST',
      headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' },
      body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'initialize', params: {} }),
    });
    expect(res.status).toBe(401);
    expect(res.headers.get('www-authenticate')).toContain('resource_metadata=');
    expect(discoveryHits).toBe(0);
    expect(jwksHits).toBe(0);
  });

  it('MCP-JWT-AC2: fails fast on partial or unsafe configuration', () => {
    expect(() => parseMcpJwtConfig({ FOLIO_MCP_JWT_ISSUER: ISSUER })).toThrow(/FOLIO_MCP_JWT_AUDIENCE/);
    expect(() => parseMcpJwtConfig({ FOLIO_MCP_JWT_AUDIENCE: AUDIENCE })).toThrow(/FOLIO_MCP_JWT_ISSUER/);
    expect(() => parseMcpJwtConfig({ FOLIO_MCP_JWT_EMAIL_MATCH: 'true' })).toThrow(/FOLIO_MCP_JWT_ISSUER/);
    expect(() => parseMcpJwtConfig({ FOLIO_MCP_JWT_EMAIL_MATCH: 'treu' })).toThrow(/FOLIO_MCP_JWT_ISSUER/);
    expect(() =>
      parseMcpJwtConfig({
        FOLIO_MCP_JWT_ISSUER: ISSUER,
        FOLIO_MCP_JWT_AUDIENCE: AUDIENCE,
        FOLIO_MCP_JWT_EMAIL_MATCH: 'true',
      }),
    ).toThrow(/FOLIO_MCP_JWT_ALLOWED_DOMAINS/);
    expect(() =>
      parseMcpJwtConfig({
        FOLIO_MCP_JWT_ISSUER: 'http://idp.acme.example/realms/main',
        FOLIO_MCP_JWT_AUDIENCE: AUDIENCE,
      }),
    ).toThrow(/https/);
    expect(() =>
      parseMcpJwtConfig({
        FOLIO_MCP_JWT_ISSUER: 'https://user:pass@idp.acme.example/realms/main',
        FOLIO_MCP_JWT_AUDIENCE: AUDIENCE,
      }),
    ).toThrow(/credentials/);
    expect(() =>
      parseMcpJwtConfig({
        FOLIO_MCP_JWT_ISSUER: ISSUER,
        FOLIO_MCP_JWT_AUDIENCE: AUDIENCE,
        FOLIO_MCP_JWT_JWKS_URI: 'http://idp.acme.example/jwks',
      }),
    ).toThrow(/https/);

    // Preserves trailing slash verbatim and allows loopback HTTP or explicit FOLIO_OIDC_ALLOW_HTTP=1.
    const trailing = parseMcpJwtConfig({
      FOLIO_MCP_JWT_ISSUER: 'https://idp.acme.example/application/o/folio/',
      FOLIO_MCP_JWT_AUDIENCE: 'aud-1, aud-2',
    });
    expect(trailing?.issuer).toBe('https://idp.acme.example/application/o/folio/');
    expect(trailing?.audiences).toEqual(['aud-1', 'aud-2']);
    expect(trailing?.issuerIsLoopback).toBe(false);

    const local = parseMcpJwtConfig({
      FOLIO_MCP_JWT_ISSUER: 'http://localhost:8085/realms/folio',
      FOLIO_MCP_JWT_AUDIENCE: AUDIENCE,
    });
    expect(local?.issuer).toBe('http://localhost:8085/realms/folio');
    expect(local?.issuerIsLoopback).toBe(true);

    const allowHttp = parseMcpJwtConfig({
      FOLIO_MCP_JWT_ISSUER: 'http://keycloak.internal/realms/folio',
      FOLIO_MCP_JWT_AUDIENCE: AUDIENCE,
      FOLIO_OIDC_ALLOW_HTTP: '1',
    });
    expect(allowHttp?.allowHttp).toBe(true);
  });
});

describe('MCP-JWT-AC3, AC4 & AC8: signature, claims, discovery, JWKS caching, rotation and outages', () => {
  it('MCP-JWT-AC3: discovers JWKS once (deduped across concurrent requests), caches it, and verifies RS256 and ES256', async () => {
    setJwtEnv({ FOLIO_MCP_JWT_ISSUER: ISSUER, FOLIO_MCP_JWT_AUDIENCE: AUDIENCE });

    const rsToken = await signJwt({ sub: 'sub-alice' }, { alg: 'RS256', kid: 'rsa-1', typ: 'JWT' });
    const ecToken = await signJwt({ sub: 'sub-alice' }, { key: ecKey.privateKey, alg: 'ES256', kid: 'ec-1', typ: 'application/at+jwt' });

    const [r1, r2] = await Promise.all([resolveExternalMcpJwt(rsToken), resolveExternalMcpJwt(ecToken)]);
    expect(r1.status).toBe('ok');
    expect(r2.status).toBe('ok');
    expect(discoveryHits).toBe(1);
    expect(jwksHits).toBe(1);
  });

  it('MCP-JWT-AC3: skips discovery when FOLIO_MCP_JWT_JWKS_URI is set explicitly and supports kid-less JWTs', async () => {
    setJwtEnv({ FOLIO_MCP_JWT_ISSUER: ISSUER, FOLIO_MCP_JWT_AUDIENCE: AUDIENCE, FOLIO_MCP_JWT_JWKS_URI: JWKS_URL });
    activeJwks = [rsaKey.publicJwk, rsaKey2.publicJwk];

    // Kid-less JWT signed by the second key in JWKS succeeds via multi-candidate loop.
    const kidless = await signJwt({ sub: 'sub-alice' }, { key: rsaKey2.privateKey, kid: null, typ: null });
    expect((await resolveExternalMcpJwt(kidless)).status).toBe('ok');
    expect(discoveryHits).toBe(0);
    expect(jwksHits).toBe(1);

    // Kid-less JWT whose key is past MAX_KIDLESS_ATTEMPTS (5) is rejected without refetching JWKS.
    __resetMcpJwtCacheForTests();
    const dummyJwks = Array.from({ length: 5 }, (_, i) => ({ ...rsaKey.publicJwk, kid: `decoy-${i}` }));
    activeJwks = [...dummyJwks, rsaKey2.publicJwk];
    expect((await resolveExternalMcpJwt(kidless)).status).toBe('unauthenticated');
    expect(jwksHits).toBe(2);
  });

  it('MCP-JWT-AC3: rejects alg=HS256, alg=none, logout+jwt, expired, future nbf, wrong iss/aud, missing exp, empty kid, and bad signature', async () => {
    setJwtEnv({ FOLIO_MCP_JWT_ISSUER: ISSUER, FOLIO_MCP_JWT_AUDIENCE: AUDIENCE });
    activeJwks = [rsaKey.publicJwk, { kty: 'oct', k: Buffer.from('super-secret-symmetric-key-32bytes!').toString('base64url'), kid: 'sym-1', alg: 'HS256', use: 'sig' }];

    const hsToken = await new SignJWT({ sub: 'sub-alice' })
      .setProtectedHeader({ alg: 'HS256', kid: 'sym-1', typ: 'at+jwt' })
      .setIssuer(ISSUER)
      .setAudience(AUDIENCE)
      .setExpirationTime('10m')
      .sign(new TextEncoder().encode('super-secret-symmetric-key-32bytes!'));
    expect((await resolveExternalMcpJwt(hsToken)).status).toBe('unauthenticated');
    expect(jwksHits).toBe(0);

    const noneHeader = Buffer.from(JSON.stringify({ alg: 'none', typ: 'JWT' })).toString('base64url');
    const nonePayload = Buffer.from(JSON.stringify({ iss: ISSUER, aud: AUDIENCE, sub: 'sub-alice', exp: Math.floor(Date.now() / 1000) + 600 })).toString('base64url');
    expect((await resolveExternalMcpJwt(`${noneHeader}.${nonePayload}.sig`)).status).toBe('unauthenticated');

    const emptyKidToken = await signJwt({ sub: 'sub-alice' }, { kid: '' });
    expect((await resolveExternalMcpJwt(emptyKidToken)).status).toBe('unauthenticated');

    const logoutToken = await signJwt({ sub: 'sub-alice' }, { typ: 'logout+jwt' });
    expect((await resolveExternalMcpJwt(logoutToken)).status).toBe('unauthenticated');

    const expiredToken = await signJwt({ sub: 'sub-alice' }, { exp: Math.floor(Date.now() / 1000) - 300 });
    expect((await resolveExternalMcpJwt(expiredToken)).status).toBe('unauthenticated');

    const futureNbf = await signJwt({ sub: 'sub-alice' }, { nbf: Math.floor(Date.now() / 1000) + 300 });
    expect((await resolveExternalMcpJwt(futureNbf)).status).toBe('unauthenticated');

    const noExpToken = await signJwt({ sub: 'sub-alice' }, { exp: null });
    expect((await resolveExternalMcpJwt(noExpToken)).status).toBe('unauthenticated');

    const wrongIss = await signJwt({ sub: 'sub-alice' }, { issuer: 'https://other.example/realms/main' });
    expect((await resolveExternalMcpJwt(wrongIss)).status).toBe('unauthenticated');

    const wrongAud = await signJwt({ sub: 'sub-alice' }, { audience: 'other-api' });
    expect((await resolveExternalMcpJwt(wrongAud)).status).toBe('unauthenticated');

    const forgedSig = await signJwt({ sub: 'sub-alice' }, { key: rsaKey2.privateKey, kid: 'rsa-1' });
    expect((await resolveExternalMcpJwt(forgedSig)).status).toBe('unauthenticated');
  });

  it('MCP-JWT-AC3: rotates JWKS on fresh cache past 30s cooldown, joins concurrent inFlight refresh, and enforces cooldown', async () => {
    setJwtEnv({ FOLIO_MCP_JWT_ISSUER: ISSUER, FOLIO_MCP_JWT_AUDIENCE: AUDIENCE, FOLIO_MCP_JWT_JWKS_URI: JWKS_URL });
    const baseNow = Date.now();
    const nowSpy = vi.spyOn(Date, 'now').mockReturnValue(baseNow);

    const t1 = await signJwt({ sub: 'sub-alice' }, { kid: 'rsa-1', exp: Math.floor(baseNow / 1000) + 3600 });
    expect((await resolveExternalMcpJwt(t1)).status).toBe('ok');
    expect(jwksHits).toBe(1);

    // Unknown kid inside the 30s cooldown does NOT refetch JWKS.
    nowSpy.mockReturnValue(baseNow + 10_000);
    const t2 = await signJwt({ sub: 'sub-alice' }, { key: rsaKey2.privateKey, kid: 'rsa-2', exp: Math.floor(baseNow / 1000) + 3600 });
    expect((await resolveExternalMcpJwt(t2)).status).toBe('unauthenticated');
    expect(jwksHits).toBe(1);

    // Past 30s cooldown (still well within 12h fresh cache): concurrent requests share one in-flight JWKS refresh and both succeed!
    nowSpy.mockReturnValue(baseNow + 31_000);
    activeJwks = [rsaKey.publicJwk, rsaKey2.publicJwk];
    let releaseJwks!: () => void;
    const jwksGate = new Promise<void>((resolve) => {
      releaseJwks = resolve;
    });
    jwksOverride = async () => {
      await jwksGate;
      return new Response(JSON.stringify({ keys: activeJwks }), { status: 200, headers: { 'content-type': 'application/json' } });
    };

    const p1 = resolveExternalMcpJwt(t2);
    const p2 = resolveExternalMcpJwt(t2);
    releaseJwks();
    const [res1, res2] = await Promise.all([p1, p2]);
    expect(res1.status).toBe('ok');
    expect(res2.status).toBe('ok');
    expect(jwksHits).toBe(2);

    // Cooldown re-armed after successful rotation: immediate unknown kid does NOT refetch.
    const t3 = await signJwt({ sub: 'sub-alice' }, { key: rsaKey2.privateKey, kid: 'rsa-unknown', exp: Math.floor(baseNow / 1000) + 3600 });
    expect((await resolveExternalMcpJwt(t3)).status).toBe('unauthenticated');
    expect(jwksHits).toBe(2);
  });

  it('MCP-JWT-AC4: enforces FOLIO_MCP_JWT_ALLOWED_CLIENTS against azp and client_id', async () => {
    setJwtEnv({
      FOLIO_MCP_JWT_ISSUER: ISSUER,
      FOLIO_MCP_JWT_AUDIENCE: AUDIENCE,
      FOLIO_MCP_JWT_ALLOWED_CLIENTS: 'mcp-auth-proxy, other-proxy',
    });

    const withAzp = await signJwt({ sub: 'sub-alice', azp: 'mcp-auth-proxy' });
    expect((await resolveExternalMcpJwt(withAzp)).status).toBe('ok');

    const withClientId = await signJwt({ sub: 'sub-alice', client_id: 'other-proxy' });
    expect((await resolveExternalMcpJwt(withClientId)).status).toBe('ok');

    const missingClient = await signJwt({ sub: 'sub-alice' });
    expect((await resolveExternalMcpJwt(missingClient)).status).toBe('unauthenticated');

    const wrongAzp = await signJwt({ sub: 'sub-alice', azp: 'untrusted-client' });
    expect((await resolveExternalMcpJwt(wrongAzp)).status).toBe('unauthenticated');

    // Malformed non-string azp or mixed azp/client_id are rejected.
    const nonStringAzp = await signJwt({ sub: 'sub-alice', azp: 123, client_id: 'other-proxy' });
    expect((await resolveExternalMcpJwt(nonStringAzp)).status).toBe('unauthenticated');
    const mixedClient = await signJwt({ sub: 'sub-alice', azp: 'mcp-auth-proxy', client_id: 'untrusted-client' });
    expect((await resolveExternalMcpJwt(mixedClient)).status).toBe('unauthenticated');
  });

  it('MCP-JWT-AC8: handles discovery SSRF loopback downgrade, stream read errors, oversized bodies, failure backoff, stale-if-error, and empty JWKS', async () => {
    setJwtEnv({ FOLIO_MCP_JWT_ISSUER: ISSUER, FOLIO_MCP_JWT_AUDIENCE: AUDIENCE });
    const baseNow = Date.now();
    const nowSpy = vi.spyOn(Date, 'now').mockReturnValue(baseNow);
    const token = await signJwt({ sub: 'sub-alice' }, { exp: Math.floor(baseNow / 1000) + 7200 });

    // Discovery returning loopback variants (127/8, IPv4-mapped IPv6, 0.0.0.0, trailing-dot localhost) or cloud metadata is rejected (SSRF guard).
    for (const badJwksUri of [
      'http://127.0.0.1:4870/internal',
      'https://127.0.0.2/jwks',
      'https://[::ffff:127.0.0.1]/jwks',
      'https://0.0.0.0/jwks',
      'https://localhost./jwks',
      'https://169.254.169.254/latest/meta-data',
    ]) {
      __resetMcpJwtCacheForTests();
      discoveryOverride = () =>
        new Response(JSON.stringify({ issuer: ISSUER, jwks_uri: badJwksUri }), {
          status: 200,
          headers: { 'content-type': 'application/json' },
        });
      const res = await resolveExternalMcpJwt(token);
      expect(res.status, `jwks_uri=${badJwksUri}`).toBe('unavailable');
    }

    __resetMcpJwtCacheForTests();
    discoveryHits = 0;
    discoveryOverride = () =>
      new Response(JSON.stringify({ issuer: ISSUER, jwks_uri: 'http://127.0.0.1:4870/internal' }), {
        status: 200,
        headers: { 'content-type': 'application/json' },
      });
    const ssrfRes = await fetch(`${base}/mcp`, {
      method: 'POST',
      headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' },
      body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'initialize', params: {} }),
    });
    expect(ssrfRes.status).toBe(503);
    expect(ssrfRes.headers.get('retry-after')).toBe('5');
    expect(ssrfRes.headers.get('www-authenticate')).toBeNull();
    expect(discoveryHits).toBe(1);

    // Negative failure backoff: second request within 5s returns 503 without hitting discovery again.
    nowSpy.mockReturnValue(baseNow + 2_000);
    expect((await resolveExternalMcpJwt(token)).status).toBe('unavailable');
    expect(discoveryHits).toBe(1);

    // Stream read failure during JWKS body consumption returns 503 (not 401).
    __resetMcpJwtCacheForTests();
    discoveryOverride = null;
    jwksOverride = () =>
      new Response(
        new ReadableStream({
          start(controller) {
            controller.error(new Error('tcp reset mid-body'));
          },
        }),
        { status: 200, headers: { 'content-type': 'application/json' } },
      );
    const streamErrRes = await fetch(`${base}/mcp`, { method: 'GET', headers: { authorization: `Bearer ${token}` } });
    expect(streamErrRes.status).toBe(503);
    expect(streamErrRes.headers.get('www-authenticate')).toBeNull();

    // Oversized chunked JWKS response without Content-Length returns 503.
    __resetMcpJwtCacheForTests();
    jwksOverride = () =>
      new Response(
        new ReadableStream({
          start(controller) {
            controller.enqueue(new Uint8Array(300 * 1024));
            controller.close();
          },
        }),
        { status: 200, headers: { 'content-type': 'application/json' } },
      );
    expect((await resolveExternalMcpJwt(token)).status).toBe('unavailable');

    // Warm valid discovery + JWKS, then advance past 1h discovery TTL with discovery failing: stale-if-error keeps working!
    __resetMcpJwtCacheForTests();
    jwksOverride = null;
    nowSpy.mockReturnValue(baseNow);
    expect((await resolveExternalMcpJwt(token)).status).toBe('ok');

    nowSpy.mockReturnValue(baseNow + 65 * 60 * 1000);
    discoveryOverride = () => new Response('down', { status: 502 });
    expect((await resolveExternalMcpJwt(token)).status).toBe('ok');

    // Empty JWKS ({ keys: [] }) during a refresh returns 503 and does NOT wipe valid cached keys.
    discoveryOverride = null;
    jwksOverride = () => new Response(JSON.stringify({ keys: [] }), { status: 200, headers: { 'content-type': 'application/json' } });
    const unknownKid = await signJwt({ sub: 'sub-alice' }, { key: rsaKey2.privateKey, kid: 'rsa-missing', exp: Math.floor(baseNow / 1000) + 7200 });
    expect((await resolveExternalMcpJwt(unknownKid)).status).toBe('unavailable');
    // Cached rsa-1 still verifies while JWKS refresh failed with empty keys!
    expect((await resolveExternalMcpJwt(token)).status).toBe('ok');
  });
});

describe('MCP-JWT-AC5, AC6, AC7, AC9, AC10 & AC11: user mapping, 403 boundary, REST isolation and end-to-end MCP', () => {
  it('MCP-JWT-AC5, MCP-JWT-AC9 & MCP-JWT-AC11: authenticates via user_identities, enforces RBAC, .agent, review-mode proposals and stable tokenId', async () => {
    setJwtEnv({ FOLIO_MCP_JWT_ISSUER: ISSUER, FOLIO_MCP_JWT_AUDIENCE: AUDIENCE });

    const token1 = await signJwt({ sub: 'sub-alice', azp: 'map-client', jti: 'tok-1' });
    const token2 = await signJwt({ sub: 'sub-alice', azp: 'map-client', jti: 'tok-2' });

    const r1 = await resolveExternalMcpJwt(token1);
    const r2 = await resolveExternalMcpJwt(token2);
    expect(r1.status).toBe('ok');
    expect(r2.status).toBe('ok');
    let expectedTokenId = '';
    if (r1.status === 'ok' && r2.status === 'ok') {
      expect(r1.auth.user.id).toBe(alice.id);
      expect(r1.auth.scopes).toEqual(['read', 'write']);
      expect(r1.auth.tokenId).toMatch(/^ext:[0-9a-f]{32}$/);
      expect(r1.auth.tokenId).toBe(r2.auth.tokenId);
      expectedTokenId = r1.auth.tokenId;
    }

    // End-to-end real MCP SDK client: Alice sees only her spaces, can write, cannot write Bob's space or .agent/.
    const client = await mcpClient(token1);
    try {
      const listRes = await client.callTool({ name: 'list_spaces', arguments: {} });
      const listed = JSON.parse((listRes.content as Array<{ text: string }>)[0].text) as Array<{ slug: string }>;
      expect(listed.map((s) => s.slug)).toContain(createdSpaces[0]);
      expect(listed.map((s) => s.slug)).not.toContain(createdSpaces[1]);

      const createRes = await client.callTool({
        name: 'create_page',
        arguments: { space: createdSpaces[0], parentPath: '', title: 'JWT Created Note', markdown: '# JWT Created Note\n\nWritten over external JWT.' },
      });
      expect(createRes.isError).not.toBe(true);

      // Non-admin editor cannot write under .agent/.
      const agentWrite = await client.callTool({
        name: 'create_page',
        arguments: { space: createdSpaces[0], parentPath: '.agent', title: 'Prompt' },
      });
      expect(agentWrite.isError).toBe(true);

      // RBAC check: writing into Bob's private space is refused.
      const forbiddenWrite = await client.callTool({
        name: 'create_page',
        arguments: { space: createdSpaces[1], parentPath: '', title: 'Intruder' },
      });
      expect(forbiddenWrite.isError).toBe(true);

      // Review mode: create_page queues a proposal carrying the deterministic ext:<hash> token_id.
      const proposalRes = await client.callTool({
        name: 'create_page',
        arguments: { space: createdSpaces[2], parentPath: '', title: 'Proposed Page', markdown: '# Proposed Page\n\nDraft v1' },
      });
      expect(proposalRes.isError).not.toBe(true);
      const proposalsRows = await query<{ author_id: string; token_id: string }>(
        'SELECT author_id, token_id FROM page_proposals WHERE space_slug = $1',
        [createdSpaces[2]],
      );
      expect(proposalsRows).toHaveLength(1);
      expect(proposalsRows[0].author_id).toBe(alice.id);
      expect(proposalsRows[0].token_id).toBe(expectedTokenId);
    } finally {
      await client.close();
    }

    // Case-insensitive Bearer scheme works on GET/DELETE /mcp (returns 405 for authenticated callers).
    const getRes = await fetch(`${base}/mcp`, { method: 'GET', headers: { authorization: `bearer ${token1}` } });
    expect(getRes.status).toBe(405);
    const delRes = await fetch(`${base}/mcp`, { method: 'DELETE', headers: { authorization: `BEARER ${token1}` } });
    expect(delRes.status).toBe(405);
  });

  it('MCP-JWT-AC5: supports custom and dot-path FOLIO_MCP_JWT_SUBJECT_CLAIM', async () => {
    setJwtEnv({
      FOLIO_MCP_JWT_ISSUER: ISSUER,
      FOLIO_MCP_JWT_AUDIENCE: AUDIENCE,
      FOLIO_MCP_JWT_SUBJECT_CLAIM: 'user.ext_id',
    });
    const token = await signJwt({ sub: 'ignored', user: { ext_id: 'sub-alice' } });
    const result = await resolveExternalMcpJwt(token);
    expect(result.status).toBe('ok');
    if (result.status === 'ok') expect(result.auth.user.id).toBe(alice.id);
  });

  it('MCP-JWT-AC6: opt-in email fallback enforces emailMatch, email_verified, allowedDomains, hd, already_linked, and disabled checks', async () => {
    // First: when EMAIL_MATCH is false (even with ALLOWED_DOMAINS set), email fallback is refused.
    setJwtEnv({
      FOLIO_MCP_JWT_ISSUER: ISSUER,
      FOLIO_MCP_JWT_AUDIENCE: AUDIENCE,
      FOLIO_MCP_JWT_EMAIL_MATCH: 'false',
      FOLIO_MCP_JWT_ALLOWED_DOMAINS: 'acme.example',
    });
    const bobToken = await signJwt({ sub: 'pairwise-bob', email: 'Bob@Acme.Example', email_verified: true });
    expect((await resolveExternalMcpJwt(bobToken)).status).toBe('forbidden');

    // Now enable EMAIL_MATCH.
    setJwtEnv({
      FOLIO_MCP_JWT_ISSUER: ISSUER,
      FOLIO_MCP_JWT_AUDIENCE: AUDIENCE,
      FOLIO_MCP_JWT_EMAIL_MATCH: 'true',
      FOLIO_MCP_JWT_ALLOWED_DOMAINS: 'acme.example',
    });

    const usersBefore = (await query<{ c: string }>('SELECT COUNT(*) AS c FROM users'))[0].c;
    const identsBefore = (await query<{ c: string }>('SELECT COUNT(*) AS c FROM user_identities'))[0].c;

    // Bob has no user_identities row for this issuer and matches by verified email in allowed domain.
    const bobResult = await resolveExternalMcpJwt(bobToken);
    expect(bobResult.status).toBe('ok');
    if (bobResult.status === 'ok') expect(bobResult.auth.user.id).toBe(bob.id);

    // Disabled user WITHOUT user_identities row is refused on email path.
    const disabledNoIdToken = await signJwt({ sub: 'pairwise-dis', email: disabledNoIdentity.email, email_verified: true });
    expect((await resolveExternalMcpJwt(disabledNoIdToken)).status).toBe('forbidden');

    // already_linked guard: Alice already has (ISSUER, 'sub-alice'), so a different sub with her email is refused.
    const alreadyLinked = await signJwt({ sub: 'attacker-other-sub', email: alice.email, email_verified: true });
    expect((await resolveExternalMcpJwt(alreadyLinked)).status).toBe('forbidden');

    // Unverified email (false, omitted, or string 'true') is refused with 403.
    const unverifiedFalse = await signJwt({ sub: 'pairwise-bob', email: 'bob@acme.example', email_verified: false });
    expect((await resolveExternalMcpJwt(unverifiedFalse)).status).toBe('forbidden');
    const unverifiedOmitted = await signJwt({ sub: 'pairwise-bob', email: 'bob@acme.example' });
    expect((await resolveExternalMcpJwt(unverifiedOmitted)).status).toBe('forbidden');
    const unverifiedString = await signJwt({ sub: 'pairwise-bob', email: 'bob@acme.example', email_verified: 'true' });
    expect((await resolveExternalMcpJwt(unverifiedString)).status).toBe('forbidden');

    // Disallowed domain or mismatched/malformed hd claim is refused even if email_verified is true.
    const otherDomain = await signJwt({ sub: 'pairwise-other', email: 'bob@evil.example', email_verified: true });
    expect((await resolveExternalMcpJwt(otherDomain)).status).toBe('forbidden');
    const wrongHd = await signJwt({ sub: 'pairwise-bob', email: 'bob@acme.example', email_verified: true, hd: 'other.example' });
    expect((await resolveExternalMcpJwt(wrongHd)).status).toBe('forbidden');
    const nullHd = await signJwt({ sub: 'pairwise-bob', email: 'bob@acme.example', email_verified: true, hd: null });
    expect((await resolveExternalMcpJwt(nullHd)).status).toBe('forbidden');

    // Disabled user matched via (issuer, sub) NEVER falls back to another user's email.
    const disabledWithBobEmail = await signJwt({ sub: 'sub-disabled', email: bob.email, email_verified: true });
    expect((await resolveExternalMcpJwt(disabledWithBobEmail)).status).toBe('forbidden');

    // Unknown user is refused (no JIT user creation, no user_identities mutation).
    const unknownEmail = await signJwt({ sub: 'pairwise-nobody', email: 'nobody@acme.example', email_verified: true });
    expect((await resolveExternalMcpJwt(unknownEmail)).status).toBe('forbidden');

    const usersAfter = (await query<{ c: string }>('SELECT COUNT(*) AS c FROM users'))[0].c;
    const identsAfter = (await query<{ c: string }>('SELECT COUNT(*) AS c FROM user_identities'))[0].c;
    expect(usersAfter).toBe(usersBefore);
    expect(identsAfter).toBe(identsBefore);
  });

  it('MCP-JWT-AC7 & MCP-JWT-AC11: returns 403 with no WWW-Authenticate on POST, GET and DELETE /mcp for missing, disabled, or system users', async () => {
    setJwtEnv({ FOLIO_MCP_JWT_ISSUER: ISSUER, FOLIO_MCP_JWT_AUDIENCE: AUDIENCE });

    for (const sub of ['sub-does-not-exist', 'sub-disabled', 'sub-system']) {
      const token = await signJwt({ sub });
      const postRes = await fetch(`${base}/mcp`, {
        method: 'POST',
        headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' },
        body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'initialize', params: {} }),
      });
      expect(postRes.status, `POST sub=${sub}`).toBe(403);
      expect(postRes.headers.get('www-authenticate')).toBeNull();
      const body = (await postRes.json()) as { error?: { code?: number } };
      expect(body.error?.code).toBe(-32001);

      const getRes = await fetch(`${base}/mcp`, { method: 'GET', headers: { authorization: `Bearer ${token}` } });
      expect(getRes.status, `GET sub=${sub}`).toBe(403);
      expect(getRes.headers.get('www-authenticate')).toBeNull();

      const delRes = await fetch(`${base}/mcp`, { method: 'DELETE', headers: { authorization: `Bearer ${token}` } });
      expect(delRes.status, `DELETE sub=${sub}`).toBe(403);
      expect(delRes.headers.get('www-authenticate')).toBeNull();
    }
  });

  it('MCP-JWT-AC10: external MCP JWT is never accepted on REST API; PATs and Folio OAuth tokens coexist cleanly on /mcp', async () => {
    setJwtEnv({ FOLIO_MCP_JWT_ISSUER: ISSUER, FOLIO_MCP_JWT_AUDIENCE: AUDIENCE });

    const jwt = await signJwt({ sub: 'sub-alice' });
    const restRes = await fetch(`${base}/api/probe`, { headers: { authorization: `Bearer ${jwt}` } });
    expect(restRes.status).toBe(401);

    // PATs still authenticate on /mcp (including case-insensitive Bearer).
    const pat = await authStore.createApiToken(alice.id, 'test-pat', ['read']);
    const patRes = await fetch(`${base}/mcp`, { method: 'GET', headers: { authorization: `bearer ${pat.token}` } });
    expect(patRes.status).toBe(405);

    // Folio OAuth tokens (folio_oat_*) coexist alongside external JWT mode.
    const dcr = await oauthStore.createDcrClient({
      clientName: 'Coexist Client',
      redirectUris: ['https://connector.acme.example/cb'],
      clientUri: null,
    });
    const grantId = await oauthStore.createGrant({
      userId: alice.id,
      clientId: dcr.clientId,
      scopes: ['read'],
      resource: `${base}/mcp`,
    });
    const issued = await oauthStore.issueFirstTokens(grantId);
    const oatRes = await fetch(`${base}/mcp`, { method: 'GET', headers: { authorization: `Bearer ${issued.accessToken}` } });
    expect(oatRes.status).toBe(405);

    // Invalid folio_oat_* and invalid folio_pat_* return 401 without hitting discovery/JWKS.
    __resetMcpJwtCacheForTests();
    const badOat = await fetch(`${base}/mcp`, { method: 'GET', headers: { authorization: `Bearer ${oauthStore.ACCESS_TOKEN_PREFIX}invalid` } });
    expect(badOat.status).toBe(401);
    const badPat = await fetch(`${base}/mcp`, { method: 'GET', headers: { authorization: 'Bearer folio_pat_invalid_token_value' } });
    expect(badPat.status).toBe(401);
    expect(discoveryHits).toBe(0);
    expect(jwksHits).toBe(0);

    // Cookie sessions remain rejected on /mcp.
    const cookieToken = await authStore.createSession(alice.id);
    const cookieRes = await fetch(`${base}/mcp`, {
      method: 'POST',
      headers: { cookie: `${session.SESSION_COOKIE_NAME}=${cookieToken}`, 'content-type': 'application/json' },
      body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'initialize', params: {} }),
    });
    expect(cookieRes.status).toBe(401);
  });

  it('MCP-JWT-AC1: resolveMcpAuthOutcome rejects non-Bearer or empty Authorization headers', async () => {
    setJwtEnv({ FOLIO_MCP_JWT_ISSUER: ISSUER, FOLIO_MCP_JWT_AUDIENCE: AUDIENCE });
    for (const authorization of ['Basic dXNlcjpwYXNz', 'Bearer ', 'Bearer   ']) {
      const fakeReq = { headers: { authorization }, log: app.log } as unknown as Parameters<typeof resolveMcpAuthOutcome>[0];
      expect((await resolveMcpAuthOutcome(fakeReq)).status).toBe('unauthenticated');
    }
  });
});
