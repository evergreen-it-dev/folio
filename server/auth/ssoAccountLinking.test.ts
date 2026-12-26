/**
 * Which existing account a first single sign-on opens, when the person signing in is somebody else at the same
 * identity provider: another subject, carrying the address of a colleague. Everything goes over HTTP: the admin API
 * configures the provider, SCIM provisions the account, /mcp takes the access token, the browser flow ends on the
 * callback. The provider is a stub on 127.0.0.1 (discovery, JWKS, token endpoint with PKCE, userinfo).
 */
import { createHash, randomBytes } from 'node:crypto';
import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';
import Fastify, { type FastifyInstance } from 'fastify';
import * as fastifyCookieModule from '@fastify/cookie';
import * as fastifyMultipartModule from '@fastify/multipart';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import { SignJWT, exportJWK, generateKeyPair, type CryptoKey, type JWK } from 'jose';
import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest';
import type { AuthProviderBody, AuthProviderInfo } from '../../shared/contracts.js';
import { deleteTestSpace, setUpTestSchema } from '../db/testSchema.js';
import { HttpError } from '../errors.js';
import { registerMcpRoutes } from '../mcpRoutes.js';
import { registerProtectedRoutes } from '../protectedRoutes.js';
import { registerScimRoutes } from '../scim/routes.js';
import * as storage from '../storage.js';
import { registerOidcRoutes } from './oidc.js';
import { registerPublicAuthRoutes } from './routes.js';
import * as session from './session.js';
import * as store from './store.js';

type Claims = Record<string, unknown> & { sub: string };

const AUDIENCE = 'folio-mcp';
/** The sign-in reached the account decision and was refused there: a failed code exchange also leaves nobody signed in. */
const REFUSED = expect.stringMatching(/^(link_unverified|already_linked|unverified)$/);
const JWT_ENV = ['FOLIO_MCP_JWT_ISSUER', 'FOLIO_MCP_JWT_AUDIENCE', 'FOLIO_MCP_JWT_EMAIL_MATCH', 'FOLIO_MCP_JWT_ALLOWED_DOMAINS'] as const;

/** One HTTP server, one issuer per path (`<origin>/realms/<name>`), as Keycloak lays them out. */
class StubIdp {
  private server!: Server;
  private key!: CryptoKey;
  private jwk!: JWK;
  private codes = new Map<string, { claims: Claims; authorize: URL }>();
  private accessTokens = new Map<string, Claims>();
  origin = '';

  async start(): Promise<void> {
    const { privateKey, publicKey } = await generateKeyPair('RS256');
    this.key = privateKey;
    this.jwk = { ...(await exportJWK(publicKey)), kid: 'stub-1', alg: 'RS256', use: 'sig' };
    this.server = createServer((req, res) => void this.handle(req, res));
    await new Promise<void>((resolve) => this.server.listen(0, '127.0.0.1', resolve));
    this.origin = `http://127.0.0.1:${(this.server.address() as AddressInfo).port}`;
  }

  async stop(): Promise<void> {
    this.server.closeAllConnections();
    await new Promise((resolve) => this.server.close(resolve));
  }

  issuer(realm: string): string {
    return `${this.origin}/realms/${realm}`;
  }

  /** The person with these claims signs in at the authorize URL: the query the browser takes back to Folio. */
  signIn(authorizeUrl: string, claims: Claims): string {
    const authorize = new URL(authorizeUrl);
    const code = randomBytes(8).toString('hex');
    this.codes.set(code, { claims, authorize });
    return `code=${code}&state=${encodeURIComponent(authorize.searchParams.get('state')!)}`;
  }

  sign(issuer: string, audience: string, claims: Claims, typ: string): Promise<string> {
    return new SignJWT(claims)
      .setProtectedHeader({ alg: 'RS256', kid: 'stub-1', typ })
      .setIssuer(issuer)
      .setAudience(audience)
      .setIssuedAt()
      .setExpirationTime('5m')
      .sign(this.key);
  }

  private async handle(req: IncomingMessage, res: ServerResponse): Promise<void> {
    const url = new URL(req.url!, this.origin);
    const [, issuerPath, endpoint] = /^(\/realms\/[^/]+)\/(.+)$/.exec(url.pathname) ?? [];
    const issuer = `${this.origin}${issuerPath}`;
    const json = (body: unknown, status = 200) => res.writeHead(status, { 'content-type': 'application/json' }).end(JSON.stringify(body));
    if (endpoint === '.well-known/openid-configuration') {
      return void json({
        issuer,
        authorization_endpoint: `${issuer}/authorize`,
        token_endpoint: `${issuer}/token`,
        userinfo_endpoint: `${issuer}/userinfo`,
        jwks_uri: `${issuer}/jwks`,
        response_types_supported: ['code'],
        subject_types_supported: ['public'],
        id_token_signing_alg_values_supported: ['RS256'],
        code_challenge_methods_supported: ['S256'],
      });
    }
    if (endpoint === 'jwks') return void json({ keys: [this.jwk] });
    if (endpoint === 'userinfo') return void json(this.accessTokens.get((req.headers.authorization ?? '').replace(/^Bearer /i, '')) ?? {});
    if (endpoint === 'token') {
      let body = '';
      for await (const chunk of req) body += String(chunk);
      const params = new URLSearchParams(body);
      const entry = this.codes.get(params.get('code') ?? '');
      this.codes.delete(params.get('code') ?? '');
      const challenge = createHash('sha256').update(params.get('code_verifier') ?? '').digest('base64url');
      if (!entry || challenge !== entry.authorize.searchParams.get('code_challenge')) return void json({ error: 'invalid_grant' }, 400);
      const accessToken = randomBytes(16).toString('hex');
      this.accessTokens.set(accessToken, entry.claims);
      const idToken = await this.sign(issuer, entry.authorize.searchParams.get('client_id')!, { ...entry.claims, nonce: entry.authorize.searchParams.get('nonce')! }, 'JWT');
      return void json({ access_token: accessToken, token_type: 'Bearer', expires_in: 300, id_token: idToken });
    }
    json({ error: 'not_found' }, 404);
  }
}

describe('single sign-on: which existing account a colleague with another subject can open', () => {
  const idp = new StubIdp();
  const savedEnv = new Map(JWT_ENV.map((k) => [k, process.env[k]]));
  let teardown: () => Promise<void>;
  let app: FastifyInstance;
  let base: string;
  let adminCookie: string;
  let counter = 0;
  const spaces: string[] = [];

  beforeAll(async () => {
    teardown = await setUpTestSchema();
    await idp.start();
    app = Fastify();
    app.decorateRequest('authUser', null);
    app.setErrorHandler((err, _request, reply) => reply.status(err instanceof HttpError ? err.status : 500).send({ error: err instanceof Error ? err.message : 'internal error' }));
    // The mounts of server/index.ts these flows go through.
    await app.register(fastifyMultipartModule.default);
    await app.register(fastifyCookieModule.default);
    registerPublicAuthRoutes(app);
    registerOidcRoutes(app);
    await registerScimRoutes(app);
    registerMcpRoutes(app);
    await app.register(async (scope) => registerProtectedRoutes(scope, { skipBootBackfill: true }));
    await app.listen({ port: 0, host: '127.0.0.1' });
    base = `http://127.0.0.1:${(app.server.address() as AddressInfo).port}`;
    const admin = await store.createUser({ email: 'root@admin.example', name: 'Root', isAdmin: true, passwordHash: 'x' });
    adminCookie = `${session.SESSION_COOKIE_NAME}=${(await store.createSession(admin.id)).token}`;
  });

  afterEach(() => {
    for (const k of JWT_ENV) {
      const saved = savedEnv.get(k);
      if (saved === undefined) delete process.env[k];
      else process.env[k] = saved;
    }
  });

  afterAll(async () => {
    for (const slug of spaces) await deleteTestSpace(slug);
    await app?.close();
    await idp.stop();
    await teardown();
  });

  async function post<T>(url: string, body: unknown, headers: Record<string, string>): Promise<T> {
    const res = await fetch(`${base}${url}`, { method: 'POST', headers: { 'content-type': 'application/json', ...headers }, body: JSON.stringify(body) });
    const text = await res.text();
    expect(res.ok, `POST ${url}: ${res.status} ${text}`).toBe(true);
    return JSON.parse(text) as T;
  }

  async function provider(overrides: Partial<AuthProviderBody> = {}): Promise<AuthProviderInfo> {
    const slug = `acme${++counter}`;
    return post('/api/admin/auth/providers', { slug, displayName: 'Acme SSO', issuer: idp.issuer(slug), clientId: 'folio', allowedDomains: ['acme.example'], enabled: true, ...overrides }, { cookie: adminCookie });
  }

  /** An address nobody else in this file has, an account for it, and a space only that account is in. */
  async function owner(opts: { isAdmin?: boolean } = {}) {
    const email = `olivia${++counter}@acme.example`;
    const user = await store.createUser({ email, name: 'Olivia Owner', isAdmin: opts.isAdmin ?? false, passwordHash: 'x' });
    const space = (await storage.createSpace(`Olivia ${counter} ${Date.now()}`, user.id)).slug;
    spaces.push(space);
    await store.setMembership(space, user.id, 'editor');
    return { id: user.id, email, space };
  }

  /** Turns SCIM on for the provider (admin API); returns the call its directory provisions people with. */
  async function scim(p: AuthProviderInfo) {
    const { token } = await post<{ token: string }>(`/api/admin/auth/providers/${p.id}/scim/token`, {}, { cookie: adminCookie });
    return (email: string, externalId: string) =>
      post<{ id: string }>(
        '/scim/v2/Users',
        { schemas: ['urn:ietf:params:scim:schemas:core:2.0:User'], userName: email, externalId, emails: [{ type: 'work', primary: true, value: email }], active: true },
        { authorization: `Bearer ${token}` },
      );
  }

  /** The browser flow, start to callback. `signedInAs` is the account the new session belongs to, null when refused. */
  async function webSignIn(p: AuthProviderInfo, claims: Claims, invite = '') {
    const start = await fetch(`${base}/api/auth/oidc/${p.slug}/start${invite && `?invite=${invite}`}`, { redirect: 'manual' });
    const cookies = (res: Response) => res.headers.getSetCookie().map((c) => c.split(';')[0]).join('; ');
    const query = idp.signIn(start.headers.get('location')!, claims);
    const callback = await fetch(`${base}/api/auth/oidc/${p.slug}/callback?${query}`, { redirect: 'manual', headers: { cookie: cookies(start) } });
    expect(callback.status).toBe(302);
    const cookie = cookies(callback);
    const state = (await (await fetch(`${base}/api/auth/state`, { headers: { cookie } })).json()) as { user: { email: string } | null };
    const listed = await fetch(`${base}/api/spaces`, { headers: { cookie } });
    return {
      signedInAs: state.user?.email ?? null,
      spaces: listed.ok ? ((await listed.json()) as { spaces: Array<{ slug: string }> }).spaces.map((s) => s.slug) : [],
      refusal: new URL(callback.headers.get('location')!).searchParams.get('authError'),
    };
  }

  function acceptMcpTokensOf(p: AuthProviderInfo): void {
    process.env.FOLIO_MCP_JWT_ISSUER = p.issuer;
    process.env.FOLIO_MCP_JWT_AUDIENCE = AUDIENCE;
    process.env.FOLIO_MCP_JWT_EMAIL_MATCH = 'true';
    process.env.FOLIO_MCP_JWT_ALLOWED_DOMAINS = 'acme.example';
  }

  /** The spaces list_spaces shows to the bearer of an access token of the provider, or the HTTP status that refused it. */
  async function mcpSpaces(p: AuthProviderInfo, claims: Claims): Promise<string[] | number> {
    const authorization = `Bearer ${await idp.sign(p.issuer, AUDIENCE, claims, 'at+jwt')}`;
    const probe = await fetch(`${base}/mcp`, { headers: { authorization } });
    if (probe.status !== 405) return probe.status; // 405: authenticated, but GET is not served
    const client = new Client({ name: 'sso-linking-test', version: '1.0.0' });
    await client.connect(new StreamableHTTPClientTransport(new URL(`${base}/mcp`), { requestInit: { headers: { authorization } } }));
    try {
      const res = await client.callTool({ name: 'list_spaces', arguments: {} });
      return (JSON.parse((res.content as Array<{ text: string }>)[0].text) as Array<{ slug: string }>).map((s) => s.slug);
    } finally {
      await client.close();
    }
  }

  describe('an account provisioned over SCIM, before its first sign-in', () => {
    it('is not opened by a sign-in whose email the provider marks as unverified', async () => {
      const p = await provider();
      const olivia = await owner();
      const provision = await scim(p);
      expect((await provision(olivia.email, 'dir-olivia')).id).toBe(olivia.id); // SCIM took over the existing account

      const colleague = await webSignIn(p, { sub: 'sub-colleague', email: olivia.email, email_verified: false });
      expect(colleague).toMatchObject({ signedInAs: null, spaces: [], refusal: REFUSED });
    });

    it('is still opened by email when the provider sends no email_verified at all (Entra ID)', async () => {
      const p = await provider();
      const olivia = await owner();
      await (await scim(p))(olivia.email, 'dir-olivia');
      expect(await webSignIn(p, { sub: 'per-app-sub', email: olivia.email })).toMatchObject({ signedInAs: olivia.email, refusal: null });
    });

    it('is not opened by a colleague the directory provisioned with their own subject as externalId', async () => {
      const p = await provider();
      const olivia = await owner();
      const provision = await scim(p);
      await provision(olivia.email, 'dir-olivia');
      const colin = `colin${counter}@acme.example`;
      await provision(colin, 'sub-colin');
      expect((await webSignIn(p, { sub: 'sub-colin', email: olivia.email, email_verified: false })).signedInAs).toBe(colin);
    });
  });

  describe('a sign-in shaped like an Entra ID token: tid, oid, preferred_username, no email_verified', () => {
    const entra = (email: string): Claims => ({
      sub: 'pairwise-sub-of-this-app',
      oid: '7f1c2b9e-0000-4000-8000-000000000001',
      tid: '7f1c2b9e-0000-4000-8000-000000000002',
      name: 'Olivia Owner',
      // Entra keeps the case the directory has.
      preferred_username: email.toUpperCase(),
      email: email.replace('olivia', 'Olivia'),
    });

    it.each([
      ['the email claim', {}],
      ['preferred_username as the email claim', { claimMapping: { email: 'preferred_username' } }],
    ])('opens the provisioned account, then signs in again, with %s', async (_name, overrides) => {
      const p = await provider(overrides);
      const olivia = await owner();
      await (await scim(p))(olivia.email, 'dir-olivia');
      expect(await webSignIn(p, entra(olivia.email))).toMatchObject({ signedInAs: olivia.email, refusal: null });
      expect(await webSignIn(p, entra(olivia.email))).toMatchObject({ signedInAs: olivia.email, refusal: null });
    });

    it('is refused when the same claims carry email_verified as the string "false"', async () => {
      const p = await provider();
      const olivia = await owner();
      await (await scim(p))(olivia.email, 'dir-olivia');
      expect(await webSignIn(p, { ...entra(olivia.email), email_verified: 'false' })).toMatchObject({ signedInAs: null, refusal: 'link_unverified' });
    });
  });

  it('is not opened by a remapped claim when the provider verified another address as `email` (SCIM placeholder)', async () => {
    const p = await provider({ claimMapping: { email: 'preferred_username' } });
    const olivia = await owner();
    await (await scim(p))(olivia.email, 'dir-olivia');
    const colleague = await webSignIn(p, { sub: 'sub-colleague', email: 'colleague@acme.example', email_verified: true, preferred_username: olivia.email });
    expect(colleague).toMatchObject({ signedInAs: null, spaces: [], refusal: REFUSED });
  });

  describe('a new account, by JIT or by invitation, with the email read from another claim than `email`', () => {
    const mapped = { claimMapping: { email: 'preferred_username' } };
    const invite = async (email: string) =>
      (await post<{ url: string }>('/api/invites', { memberships: [], isAdmin: false, expiresInDays: 7, maxUses: 1, email }, { cookie: adminCookie })).url.split('/').pop()!;
    const fresh = (who: string) => `${who}${++counter}@acme.example`;

    it.each([
      ['JIT', false],
      ['an invitation', true],
    ])('refuses, by %s, an address the provider vouched another one instead of', async (_name, invited) => {
      const p = await provider({ ...mapped, jitEnabled: !invited });
      const wanted = fresh('wanted');
      const outcome = await webSignIn(p, { sub: `sub-${counter}`, email: fresh('mallory'), email_verified: true, preferred_username: wanted }, invited ? await invite(wanted) : '');
      expect(outcome).toMatchObject({ signedInAs: null, refusal: 'unverified' });
    });

    it.each([
      ['no email_verified, as Entra ID sends it', (mail: string) => ({ email: `alias.${mail}`, preferred_username: mail })],
      ['no email_verified and no email claim', (mail: string) => ({ preferred_username: mail })],
      ['a verified email claim equal to it', (mail: string) => ({ email: mail.toUpperCase(), email_verified: true, preferred_username: mail })],
    ])('still creates it with %s', async (_name, claims) => {
      for (const invited of [false, true]) {
        const p = await provider({ ...mapped, jitEnabled: !invited });
        const mail = fresh('newcomer');
        const outcome = await webSignIn(p, { sub: `sub-${counter}`, ...claims(mail) }, invited ? await invite(mail) : '');
        expect(outcome).toMatchObject({ signedInAs: mail, refusal: null });
      }
    });

    it.each(['False', 'FALSE'])('takes email_verified %j for a denial', async (flag) => {
      const p = await provider({ jitEnabled: true });
      expect(await webSignIn(p, { sub: `sub-${flag}`, email: fresh('denied'), email_verified: flag })).toMatchObject({ signedInAs: null, refusal: 'unverified' });
    });
  });

  it('refuses an email marked as unverified for an ordinary account, a new one and an invited one', async () => {
    const p = await provider({ jitEnabled: true });
    const olivia = await owner();
    expect(await webSignIn(p, { sub: 'sub-colleague', email: olivia.email, email_verified: false })).toMatchObject({ signedInAs: null, refusal: 'link_unverified' });
    expect(await webSignIn(p, { sub: 'sub-colleague', email: 'nobody@acme.example', email_verified: false })).toMatchObject({ signedInAs: null, refusal: 'unverified' });
    const { url } = await post<{ url: string }>('/api/invites', { memberships: [], isAdmin: false, expiresInDays: 7, maxUses: 1, email: 'invited@acme.example' }, { cookie: adminCookie });
    expect(await webSignIn(await provider(), { sub: 'sub-colleague', email: 'invited@acme.example', email_verified: false }, url.split('/').pop())).toMatchObject({ signedInAs: null, refusal: 'unverified' });
  });

  describe('an account whose owner already signed in', () => {
    // Three shapes: refusing only an explicit `false` leaves the other two open.
    it.each([
      ['marked as unverified', { email_verified: false }],
      ['without email_verified', {}],
      ['marked as verified', { email_verified: true }],
    ])('linked by its first /mcp request, a SCIM account is not opened by another subject with the same email %s', async (_name, flag) => {
      const p = await provider();
      const olivia = await owner();
      await (await scim(p))(olivia.email, 'dir-olivia');
      acceptMcpTokensOf(p);

      // The owner's first contact is /mcp; the link also serves the web application.
      const own = { sub: 'sub-olivia', email: olivia.email, email_verified: true };
      expect(await mcpSpaces(p, own)).toEqual([olivia.space]);
      expect((await webSignIn(p, own)).signedInAs).toBe(olivia.email);

      // Another subject with that email is refused on /mcp, even when the email is verified...
      expect(await mcpSpaces(p, { sub: 'sub-colleague', email: olivia.email, email_verified: true })).toBe(403);
      // ...and must be in the browser.
      const colleague = await webSignIn(p, { sub: 'sub-colleague', email: olivia.email, ...flag });
      expect(colleague).toMatchObject({ signedInAs: null, spaces: [], refusal: REFUSED });
    });

    it('is refused to another subject when the first link was made in the browser, or without SCIM', async () => {
      const p = await provider();
      const olivia = await owner();
      await (await scim(p))(olivia.email, 'dir-olivia');
      expect((await webSignIn(p, { sub: 'sub-olivia', email: olivia.email, email_verified: true })).signedInAs).toBe(olivia.email);
      expect(await webSignIn(p, { sub: 'sub-colleague', email: olivia.email, email_verified: true })).toMatchObject({ signedInAs: null, refusal: 'already_linked' });

      const plain = await provider();
      const other = await owner();
      acceptMcpTokensOf(plain);
      expect(await mcpSpaces(plain, { sub: 'sub-other', email: other.email, email_verified: true })).toEqual([other.space]);
      expect(await webSignIn(plain, { sub: 'sub-colleague', email: other.email, email_verified: true })).toMatchObject({ signedInAs: null, refusal: 'already_linked' });
    });
  });

  describe('the email read from another claim than `email`', () => {
    const mapped = { claimMapping: { email: 'preferred_username' } };

    it.each([
      ['a member', false],
      ['an instance administrator', true],
    ])('email_verified, which speaks of the standard claim, does not link the account of %s', async (_name, isAdmin) => {
      const p = await provider(mapped);
      const olivia = await owner({ isAdmin });
      const colleague = await webSignIn(p, { sub: 'sub-colleague', email: 'colleague@acme.example', email_verified: true, preferred_username: olivia.email });
      expect(colleague).toMatchObject({ signedInAs: null, spaces: [], refusal: REFUSED });
    });

    it('refuses the colleague without the mapping, and without the flag', async () => {
      const olivia = await owner();
      const claims = { sub: 'sub-colleague', email: 'colleague@acme.example', preferred_username: olivia.email };
      expect(await webSignIn(await provider(), { ...claims, email_verified: true })).toMatchObject({ signedInAs: null, refusal: 'no_account' });
      const p = await provider(mapped);
      expect(await webSignIn(p, claims)).toMatchObject({ signedInAs: null, refusal: 'link_unverified' });
    });
  });
});
