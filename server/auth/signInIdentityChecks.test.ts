/**
 * Whose account a sign-in opens: what a second provider, the holder of an invite, a personal Google account or a SCIM
 * token may not decide about somebody else's. Everything goes over HTTP, with the mounts of server/index.ts. The providers are stubs on 127.0.0.1 (OpenID Connect with discovery, JWKS and
 * PKCE; SAML 2.0 with a metadata URL).
 */
import { createHash, randomBytes } from 'node:crypto';
import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';
import Fastify, { type FastifyInstance } from 'fastify';
import * as fastifyCookieModule from '@fastify/cookie';
import * as fastifyMultipartModule from '@fastify/multipart';
import { SignJWT, exportJWK, generateKeyPair, type CryptoKey, type JWK } from 'jose';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import type { AuthProviderBody, AuthProviderInfo, SpaceRole } from '../../shared/contracts.js';
import { getPool, query } from '../db/pool.js';
import { deleteTestSpace, setUpTestSchema } from '../db/testSchema.js';
import { HttpError } from '../errors.js';
import { registerProtectedRoutes } from '../protectedRoutes.js';
import { registerPublicInviteRoutes } from '../routes.js';
import { registerScimRoutes } from '../scim/routes.js';
import { __setOidcFetchForTests, registerOidcRoutes } from './oidc.js';
import * as providers from './providers.js';
import { registerPublicAuthRoutes } from './routes.js';
import { registerSamlRoutes } from './saml.js';
import { buildSamlResponse, decodeRedirectRequest, encodeResponse, idpMetadataXml, makeTestKey, type TestKey } from './samlTestIdp.js';
import * as session from './session.js';
import { resolveSsoSignIn } from './sso.js';
import * as store from './store.js';

type Claims = Record<string, unknown> & { sub: string };
interface Person {
  subject: string;
  email: string;
}

const GOOGLE = 'https://accounts.google.com';
const GOOGLE_ENV = { GOOGLE_CLIENT_ID: 'google-client', GOOGLE_CLIENT_SECRET: 'google-secret', GOOGLE_ALLOWED_DOMAINS: 'acme.example' };
const PASSWORD = 'correct horse battery';

interface Realm {
  /** What the discovery document and the ID tokens say; any operator can write anything here. */
  issuer: string;
  /** Where the endpoints are. */
  base: string;
  key: CryptoKey;
  jwk: JWK;
}

/** One HTTP server for every provider: `/realms/<name>` speaks OpenID Connect, `/saml/<name>/metadata` serves a SAML IdP's metadata. */
class StubIdps {
  private server!: Server;
  private realms = new Map<string, Realm>();
  private samlMetadata = new Map<string, string>();
  private codes = new Map<string, { claims: Claims; authorize: URL }>();
  origin = '';

  async start(): Promise<void> {
    this.server = createServer((req, res) => void this.handle(req, res));
    await new Promise<void>((resolve) => this.server.listen(0, '127.0.0.1', resolve));
    this.origin = `http://127.0.0.1:${(this.server.address() as AddressInfo).port}`;
  }

  async stop(): Promise<void> {
    this.server.closeAllConnections();
    await new Promise((resolve) => this.server.close(resolve));
  }

  /** A realm with a signing key of its own. Returns its address. */
  async realm(name: string, declared: { issuer?: string; base?: string } = {}): Promise<string> {
    const { privateKey, publicKey } = await generateKeyPair('ES256');
    const base = declared.base ?? `${this.origin}/realms/${name}`;
    this.realms.set(name, { issuer: declared.issuer ?? base, base, key: privateKey, jwk: { ...(await exportJWK(publicKey)), kid: `kid-${name}`, alg: 'ES256', use: 'sig' } });
    return base;
  }

  /** Publishes SAML metadata that declares `entityId`. Returns the metadata URL. */
  saml(name: string, entityId: string, key: TestKey): string {
    this.samlMetadata.set(name, idpMetadataXml(entityId, `${this.origin}/saml/${name}/sso`, key.certBase64));
    return `${this.origin}/saml/${name}/metadata`;
  }

  /** The person with these claims signs in at the authorize URL: the query the browser takes back to Folio. */
  signIn(authorizeUrl: string, claims: Claims): string {
    const authorize = new URL(authorizeUrl);
    const code = randomBytes(8).toString('hex');
    this.codes.set(code, { claims, authorize });
    return `code=${code}&state=${encodeURIComponent(authorize.searchParams.get('state')!)}`;
  }

  private async handle(req: IncomingMessage, res: ServerResponse): Promise<void> {
    const url = new URL(req.url!, this.origin);
    const json = (body: unknown, status = 200) => void res.writeHead(status, { 'content-type': 'application/json' }).end(JSON.stringify(body));
    const [, kind, name, endpoint] = /^\/(realms|saml)\/([^/]+)\/(.+)$/.exec(url.pathname) ?? [];
    const metadata = kind === 'saml' && endpoint === 'metadata' ? this.samlMetadata.get(name) : undefined;
    if (metadata) return void res.writeHead(200, { 'content-type': 'application/samlmetadata+xml' }).end(metadata);
    const realm = kind === 'realms' ? this.realms.get(name) : undefined;
    if (!realm) return json({ error: 'not_found' }, 404);
    if (endpoint === '.well-known/openid-configuration') {
      return json({
        issuer: realm.issuer,
        authorization_endpoint: `${realm.base}/authorize`,
        token_endpoint: `${realm.base}/token`,
        jwks_uri: `${realm.base}/jwks`,
        response_types_supported: ['code'],
        subject_types_supported: ['public'],
        id_token_signing_alg_values_supported: ['ES256'],
        code_challenge_methods_supported: ['S256'],
      });
    }
    if (endpoint === 'jwks') return json({ keys: [realm.jwk] });
    if (endpoint !== 'token') return json({ error: 'not_found' }, 404);
    let body = '';
    for await (const chunk of req) body += String(chunk);
    const params = new URLSearchParams(body);
    const entry = this.codes.get(params.get('code') ?? '');
    this.codes.delete(params.get('code') ?? '');
    const challenge = createHash('sha256').update(params.get('code_verifier') ?? '').digest('base64url');
    if (!entry || challenge !== entry.authorize.searchParams.get('code_challenge')) return json({ error: 'invalid_grant' }, 400);
    const idToken = await new SignJWT({ ...entry.claims, nonce: entry.authorize.searchParams.get('nonce')! })
      .setProtectedHeader({ alg: 'ES256', kid: realm.jwk.kid, typ: 'JWT' })
      .setIssuer(realm.issuer)
      .setAudience(entry.authorize.searchParams.get('client_id')!)
      .setIssuedAt()
      .setExpirationTime('5m')
      .sign(realm.key);
    json({ access_token: randomBytes(16).toString('hex'), token_type: 'Bearer', expires_in: 300, id_token: idToken });
  }
}

describe('sign-in: an outside identity does not take over an account', () => {
  const idps = new StubIdps();
  const savedEnv = { ...process.env };
  let teardown: () => Promise<void>;
  let app: FastifyInstance;
  let base: string;
  let admin: { id: string; cookie: string };
  let counter = 0;
  const spaces: string[] = [];

  beforeAll(async () => {
    delete process.env.PUBLIC_URL;
    teardown = await setUpTestSchema();
    await idps.start();
    app = Fastify();
    app.decorateRequest('authUser', null);
    app.setErrorHandler((err, _request, reply) => reply.status(err instanceof HttpError ? err.status : 500).send({ error: err instanceof Error ? err.message : 'internal error' }));
    await app.register(fastifyMultipartModule.default);
    await app.register(fastifyCookieModule.default);
    registerPublicAuthRoutes(app);
    registerOidcRoutes(app);
    registerSamlRoutes(app);
    registerPublicInviteRoutes(app);
    await registerScimRoutes(app);
    await app.register(async (scope) => registerProtectedRoutes(scope, { skipBootBackfill: true }));
    await app.listen({ port: 0, host: '127.0.0.1' });
    base = `http://127.0.0.1:${(app.server.address() as AddressInfo).port}`;
    const root = await store.createUser({ email: 'root@admin.example', name: 'Root', isAdmin: true, passwordHash: 'x' });
    admin = { id: root.id, cookie: await sessionOf(root.id) };
  }, 60_000);

  beforeEach(() => session.__resetLoginRateLimitForTests());

  afterAll(async () => {
    __setOidcFetchForTests(undefined);
    for (const slug of spaces) await deleteTestSpace(slug);
    await app?.close();
    await idps.stop();
    await teardown();
    process.env = savedEnv;
  });

  // --- Folio over HTTP -------------------------------------------------------

  const sessionOf = async (userId: string) => `${session.SESSION_COOKIE_NAME}=${(await store.createSession(userId)).token}`;
  const cookiesOf = (res: Response) => res.headers.getSetCookie().map((c) => c.split(';')[0]).join('; ');

  async function request(method: string, url: string, body: unknown, headers: Record<string, string>): Promise<{ status: number; body: Record<string, unknown>; cookie: string }> {
    const res = await fetch(`${base}${url}`, { method, headers: { ...(body === undefined ? {} : { 'content-type': 'application/json' }), ...headers }, body: body === undefined ? undefined : JSON.stringify(body) });
    const text = await res.text();
    return { status: res.status, body: (text ? JSON.parse(text) : {}) as Record<string, unknown>, cookie: cookiesOf(res) };
  }

  async function ok<T>(method: string, url: string, body: unknown, cookie = admin.cookie): Promise<T> {
    const res = await request(method, url, body, { cookie });
    expect(res.status, `${method} ${url}: ${JSON.stringify(res.body)}`).toBeLessThan(300);
    return res.body as T;
  }

  /** Who a browser with this cookie is, and which spaces it lists. */
  async function whoIs(cookie: string): Promise<{ userId: string | null; email: string | null; spaces: string[] }> {
    const state = await ok<{ user: { id: string; email: string } | null }>('GET', '/api/auth/state', undefined, cookie);
    if (!state.user) return { userId: null, email: null, spaces: [] };
    const listed = await ok<{ spaces: Array<{ slug: string }> }>('GET', '/api/spaces', undefined, cookie);
    return { userId: state.user.id, email: state.user.email, spaces: listed.spaces.map((s) => s.slug) };
  }

  function provider(overrides: Partial<AuthProviderBody>): Promise<AuthProviderInfo> {
    const slug = `idp${++counter}`;
    return ok('POST', '/api/admin/auth/providers', { slug, displayName: slug, clientId: 'folio', enabled: true, ...overrides });
  }

  /** The browser flow, start to finish. `refusal` is the code the login page shows. */
  async function signIn(p: Pick<AuthProviderInfo, 'slug' | 'kind'>, answer: (location: string) => { method: 'GET' | 'POST'; path: string; form?: string }, query = '') {
    const start = await fetch(`${base}/api/auth/${p.kind}/${p.slug}/start${query}`, { redirect: 'manual' });
    const location = start.headers.get('location')!;
    let landed = location;
    let cookie = '';
    if (!location.startsWith(`${base}/`)) {
      const { method, path, form } = answer(location);
      const done = await fetch(`${base}${path}`, { method, redirect: 'manual', body: form, headers: { cookie: cookiesOf(start), ...(form ? { 'content-type': 'application/x-www-form-urlencoded' } : {}) } });
      expect(done.status).toBe(302);
      landed = done.headers.get('location')!;
      cookie = cookiesOf(done);
    }
    return { ...(await whoIs(cookie)), cookie, refusal: new URL(landed).searchParams.get('authError') };
  }

  const oidcSignIn = (p: Pick<AuthProviderInfo, 'slug'>, claims: Claims, query = '') =>
    signIn({ slug: p.slug, kind: 'oidc' }, (location) => ({ method: 'GET', path: `/api/auth/${p.slug === 'google' ? 'google' : `oidc/${p.slug}`}/callback?${idps.signIn(location, claims)}` }), query);

  const samlSignIn = (p: AuthProviderInfo, entityId: string, key: TestKey, person: Person) =>
    signIn(p, (location) => {
      const authn = decodeRedirectRequest(location);
      const xml = buildSamlResponse({ idpEntityId: entityId, audience: p.samlSp!.entityId, acsUrl: p.samlSp!.acsUrl, nameId: person.subject, inResponseTo: authn.id, attributes: { email: person.email }, key });
      return { method: 'POST', path: `/api/auth/saml/${p.slug}/acs`, form: new URLSearchParams({ SAMLResponse: encodeResponse(xml), RelayState: authn.relayState! }).toString() };
    });

  /** A private space with one member besides the administrator who made it. */
  async function privateSpace(userId?: string, role: SpaceRole = 'editor'): Promise<string> {
    const { slug } = await ok<{ slug: string }>('POST', '/api/spaces', { name: `Private ${++counter} ${Date.now()}` });
    spaces.push(slug);
    if (userId) await store.setMembership(slug, userId, role);
    return slug;
  }

  async function person(name: string, opts: { isAdmin?: boolean; domain?: string } = {}) {
    const email = `${name}${++counter}@${opts.domain ?? 'acme.example'}`;
    const user = await store.createUser({ email, name, isAdmin: opts.isAdmin ?? false, passwordHash: 'x' });
    return { id: user.id, email, space: await privateSpace(user.id) };
  }

  // --- Two providers on one instance -----------------------------------------

  describe('a second provider, limited to its own domain', () => {
    let corporateKey: TestKey;
    let partnerKey: TestKey;
    beforeAll(() => {
      corporateKey = makeTestKey('Corporate');
      partnerKey = makeTestKey('Partner');
    });

    /** An administrator linked through the corporate provider, and that provider's issuer. */
    async function linkedAdministrator(kind: 'oidc' | 'saml') {
      const owner = await person('olivia', { isAdmin: true });
      const subject = `subject-${owner.email}`;
      const name = `corp${++counter}`;
      if (kind === 'oidc') {
        const issuer = await idps.realm(name);
        const p = await provider({ issuer, allowedDomains: ['acme.example'] });
        expect((await oidcSignIn(p, { sub: subject, email: owner.email, email_verified: true })).userId).toBe(owner.id);
        return { owner, subject, issuer };
      }
      const issuer = `${idps.origin}/saml/${name}`;
      const p = await provider({ kind: 'saml', allowedDomains: ['acme.example'], saml: { metadataUrl: idps.saml(name, issuer, corporateKey), emailAuthoritative: true } });
      expect((await samlSignIn(p, issuer, corporateKey, { subject, email: owner.email })).userId).toBe(owner.id);
      return { owner, subject, issuer };
    }

    it.each(['saml', 'oidc'] as const)('does not open an account linked through a corporate provider (%s) by serving SAML metadata with its entity ID', async (kind) => {
      const { subject, issuer } = await linkedAdministrator(kind);
      const p = await provider({ kind: 'saml', allowedDomains: ['partner.example'], saml: { metadataUrl: idps.saml(`partner${++counter}`, issuer, partnerKey) } });
      expect(await samlSignIn(p, issuer, partnerKey, { subject, email: 'mallory@partner.example' })).toMatchObject({ email: null, spaces: [] });
    });

    it('does not open an account linked through the corporate provider by serving a discovery document with its issuer', async () => {
      const { subject, issuer } = await linkedAdministrator('oidc');
      const address = await idps.realm(`partner${++counter}`, { issuer });
      const p = await provider({ issuer: `${address}/.well-known/openid-configuration`, allowedDomains: ['partner.example'] });
      expect(await oidcSignIn(p, { sub: subject, email: 'mallory@partner.example', email_verified: true })).toMatchObject({ email: null, spaces: [] });
    });

    it('signs in the people of a provider that was set up again under another slug with the same issuer', async () => {
      const { owner, subject, issuer } = await linkedAdministrator('oidc');
      const again = await provider({ issuer, allowedDomains: ['acme.example'] });
      expect((await oidcSignIn(again, { sub: subject, email: owner.email })).userId).toBe(owner.id);
    });

    it('counts an issuer written with and without a trailing slash as one', async () => {
      // Discovery takes both spellings of an issuer without a path (Okta, Auth0, Google) for the same address.
      const issuer = 'https://idp.acme.example';
      const [first, again] = [await provider({ issuer, allowedDomains: ['acme.example'] }), await provider({ issuer: `${issuer}/`, allowedDomains: ['acme.example'] })];
      const person = await store.createUser({ email: `slash${++counter}@acme.example`, name: 'Slash', passwordHash: null, isAdmin: false });
      await providers.createIdentity({ userId: person.id, providerId: first.id, issuer, subject: 'slash', email: person.email, groups: [] });
      const claims = { subject: 'slash', email: person.email, name: null, groups: [], hd: undefined, emailVerified: true, emailUnverifiedExplicitly: false, emailVouchedForAnother: false };
      expect(await resolveSsoSignIn((await providers.getProviderById(again.id))!, issuer, claims)).toMatchObject({ kind: 'login', userId: person.id });
    });

    it('is refused when it speaks under its own name, when its entity ID is fixed, and when it is configured by issuer', async () => {
      const { owner, subject, issuer } = await linkedAdministrator('saml');
      const mallory = { subject, email: 'mallory@partner.example' };
      const own = `${idps.origin}/saml/own`;
      const honest = await provider({ kind: 'saml', allowedDomains: ['partner.example'], saml: { metadataUrl: idps.saml('own', own, partnerKey) } });
      expect(await samlSignIn(honest, own, partnerKey, mallory)).toMatchObject({ email: null, refusal: 'no_account' });
      expect(await samlSignIn(honest, own, partnerKey, { subject, email: owner.email })).toMatchObject({ email: null, refusal: 'domain' });

      const pinned = await provider({ kind: 'saml', allowedDomains: ['partner.example'], saml: { metadataUrl: idps.saml('pinned', issuer, partnerKey), idpEntityId: own } });
      expect(await samlSignIn(pinned, issuer, partnerKey, mallory)).toMatchObject({ email: null, refusal: 'exchange' });

      const byIssuer = await provider({ issuer: await idps.realm('by-issuer', { issuer }), allowedDomains: ['partner.example'] });
      expect(await oidcSignIn(byIssuer, { sub: subject, email: mallory.email, email_verified: true })).toMatchObject({ email: null, refusal: 'exchange' });
    });
  });

  // --- An account made under an address nobody confirmed ------------------------

  describe('an account that somebody else made under the address of a person who has none yet', () => {
    /** The provider that confirms addresses of acme.example. */
    const confirming = async () => provider({ issuer: await idps.realm(`confirming${++counter}`), allowedDomains: ['acme.example'], jitEnabled: true });

    /** The owner of `email` signs in for the first time, then gets a space of their own (unless they were refused). */
    async function ownerArrives(email: string): Promise<string> {
      const owner = await oidcSignIn(await confirming(), { sub: `subject-${email}`, email, email_verified: true });
      return privateSpace(owner.userId ?? undefined);
    }

    /** Somebody with a link made by a member (an administrator of their own space) makes a password account under `email`. */
    async function holderAccepts(email: string, invite: { email?: string } = {}) {
      const manager = await person('manager');
      const team = (await ok<{ slug: string }>('POST', '/api/spaces', { name: `Team ${++counter} ${Date.now()}` }, await sessionOf(manager.id))).slug;
      spaces.push(team);
      const { url } = await ok<{ url: string }>('POST', '/api/invites', { memberships: [{ space: team, role: 'viewer' }], ...invite }, await sessionOf(manager.id));
      const holder = await request('POST', `/api/invite/${url.split('/').pop()}/accept`, { email, name: 'Mallory', username: `mallory${++counter}`, password: PASSWORD }, {});
      expect(holder.status).toBe(201);
      return holder;
    }

    it.each(['names no address', 'a member pinned to that address'])('made with an invite that %s: the holder of the invite does not share it with the owner', async (kind) => {
      await confirming(); // the address belongs to a domain a provider already serves, without enforcing it
      const email = `olivia${++counter}@acme.example`;
      const holder = await holderAccepts(email, kind === 'names no address' ? {} : { email });

      const space = await ownerArrives(email);
      expect.soft((await whoIs(holder.cookie)).spaces, 'the session from before').not.toContain(space);
      const login = await request('POST', '/api/auth/login', { email, password: PASSWORD }, {});
      expect.soft((await whoIs(login.cookie)).spaces, 'the password from before').not.toContain(space);
    });

    it('made with an invite is not taken over by SCIM, which would open it to the owner of the address', async () => {
      const email = `olivia${++counter}@acme.example`;
      await holderAccepts(email);
      const p = await confirming();
      const { token } = await ok<{ token: string }>('POST', `/api/admin/auth/providers/${p.id}/scim/token`, {});
      const res = await request('POST', '/scim/v2/Users', { schemas: ['urn:ietf:params:scim:schemas:core:2.0:User'], userName: email, active: true }, { authorization: `Bearer ${token}` });
      expect(res.status).toBe(409);
    });

    it('is linked once its person accepts an invite that an instance administrator pinned to the address', async () => {
      const email = `olivia${++counter}@acme.example`;
      const { cookie } = await holderAccepts(email);
      const p = await confirming();
      const claims = { sub: `subject-${email}`, email, email_verified: true };
      expect(await oidcSignIn(p, claims)).toMatchObject({ email: null, refusal: 'link_unverified' });
      const { url } = await ok<{ url: string }>('POST', '/api/invites', { memberships: [], email });
      await ok('POST', `/api/invite/${url.split('/').pop()}/accept-existing`, undefined, cookie);
      expect((await oidcSignIn(p, claims)).userId).toBe((await whoIs(cookie)).userId);
    });

    it('is linked once an instance administrator confirmed the address the access screen shows, and nobody else can', async () => {
      const email = `olivia${++counter}@acme.example`;
      const { cookie } = await holderAccepts(email);
      const { userId } = await whoIs(cookie);
      const p = await confirming();
      const claims = { sub: `subject-${email}`, email, email_verified: true };
      const marked = async () => {
        const { users } = await ok<{ users: Array<{ id: string; emailUnconfirmed?: boolean }> }>('GET', '/api/access/matrix', undefined);
        return users.find((u) => u.id === userId)!.emailUnconfirmed;
      };
      const confirm = (address: string, as: string) => request('POST', `/api/users/${userId}/confirm-email`, { email: address }, { cookie: as });

      expect((await confirm(email, cookie)).status, 'the person themselves').toBe(403);
      expect((await confirm('other@acme.example', admin.cookie)).status, 'an address the account does not have').toBe(409);
      expect(await marked()).toBe(true);
      expect(await oidcSignIn(p, claims)).toMatchObject({ email: null, refusal: 'link_unverified' });

      expect((await confirm(email.toUpperCase(), admin.cookie)).status).toBe(204);
      expect(await marked()).toBeUndefined();
      expect((await confirm(email, admin.cookie)).status, 'a second click').toBe(204);
      expect((await oidcSignIn(p, claims)).userId).toBe(userId);
      await vi.waitFor(async () => {
        const rows = await query<{ actor_id: string }>("SELECT actor_id FROM audit_log WHERE action = 'user.email_confirmed' AND target = $1", [userId]);
        expect(rows.map((r) => r.actor_id)).toEqual([admin.id]);
      });
    });

    it('is linked without a second invite when an instance administrator pinned the first one to the address', async () => {
      const email = `olivia${++counter}@acme.example`;
      const { url } = await ok<{ url: string }>('POST', '/api/invites', { memberships: [], email });
      const made = await request('POST', `/api/invite/${url.split('/').pop()}/accept`, { email, name: 'Olivia', username: `olivia${counter}`, password: PASSWORD }, {});
      expect(made.status).toBe(201);
      const { userId, refusal } = await oidcSignIn(await confirming(), { sub: `subject-${email}`, email, email_verified: true });
      expect(refusal).toBeNull();
      expect(userId).toBe((await whoIs(made.cookie)).userId);
    });

    it('is refused to the holder of an invite pinned to another address, or when the provider is enforced', async () => {
      const accept = async (invite: object, email: string) => {
        const { url } = await ok<{ url: string }>('POST', '/api/invites', { memberships: [], ...invite });
        return (await request('POST', `/api/invite/${url.split('/').pop()}/accept`, { email, name: 'Mallory', username: `mallory${++counter}`, password: PASSWORD }, {})).status;
      };
      expect(await accept({ email: 'mallory@partner.example' }, `olivia${++counter}@acme.example`)).toBe(400);
      await provider({ issuer: await idps.realm('enforcing'), allowedDomains: ['enforced.example'], enforceSso: true });
      expect(await accept({}, 'olivia@enforced.example')).toBe(403);
    });

    it('made with an invite accepted through a provider that does not vouch for addresses: the two people do not share it', async () => {
      const email = `olivia${++counter}@acme.example`;
      const silent = await provider({ issuer: await idps.realm(`silent${counter}`), allowedDomains: ['acme.example'] });
      const { url } = await ok<{ url: string }>('POST', '/api/invites', { memberships: [] });
      const before = await oidcSignIn(silent, { sub: 'mallory', email }, `?invite=${url.split('/').pop()}`);
      expect(before.email).toBe(email);
      const space = await ownerArrives(email);
      expect((await whoIs(before.cookie)).spaces).not.toContain(space);
    });

    it.each(['oidc', 'saml', 'oidc without allowed domains'] as const)('made at first sign-in (%s) by a provider that does not vouch for addresses: the two people do not share it', async (kind) => {
      const email = `olivia${++counter}@acme.example`;
      const name = `silent${counter}`;
      const key = makeTestKey('Silent');
      const entityId = `${idps.origin}/saml/${name}`;
      const silent = await provider(
        kind !== 'saml'
          ? { issuer: await idps.realm(name), allowedDomains: kind === 'oidc' ? ['acme.example'] : [], jitEnabled: true }
          : { kind, allowedDomains: ['acme.example'], jitEnabled: true, saml: { metadataUrl: idps.saml(name, entityId, key) } },
      );
      const asMallory = () => (kind !== 'saml' ? oidcSignIn(silent, { sub: 'mallory', email, ...(kind === 'oidc' ? {} : { email_verified: true }) }) : samlSignIn(silent, entityId, key, { subject: 'mallory', email }));
      const before = await asMallory();
      expect(before.email).toBe(email);

      const space = await ownerArrives(email);
      expect.soft((await whoIs(before.cookie)).spaces, 'the session from before').not.toContain(space);
      expect.soft((await asMallory()).spaces, 'a new sign-in at the first provider').not.toContain(space);
    });
  });

  // --- Google ------------------------------------------------------------------

  describe('Sign in with Google limited to a domain', () => {
    beforeAll(async () => {
      await idps.realm('google', { issuer: GOOGLE, base: GOOGLE });
      __setOidcFetchForTests(((url: string, init: RequestInit) => fetch(url.replace(GOOGLE, `${idps.origin}/realms/google`), init)) as never);
      Object.assign(process.env, GOOGLE_ENV);
      providers.__resetProviderSyncForTests();
      await providers.syncEnvProviders();
    });

    const google = { slug: 'google' };

    it('admits an account of the organization and refuses a personal address or another organization', async () => {
      const email = `member${++counter}@acme.example`;
      expect((await oidcSignIn(google, { sub: `g-${counter}`, email, email_verified: true, hd: 'acme.example' })).email).toBe(email);
      expect(await oidcSignIn(google, { sub: 'g-personal', email: 'someone@mail.example', email_verified: true })).toMatchObject({ email: null, refusal: 'domain' });
      expect(await oidcSignIn(google, { sub: 'g-other', email: `other${counter}@acme.example`, email_verified: true, hd: 'other.example' })).toMatchObject({ email: null, refusal: 'domain' });
    });

    // Without `hd` the account is a personal one: the address was confirmed once, the organization does not manage it.
    it('does not create an account for a personal Google account registered on an address of the domain', async () => {
      expect(await oidcSignIn(google, { sub: 'g-former-new', email: `former${++counter}@acme.example`, email_verified: true })).toMatchObject({ email: null });
    });

    it('does not open an existing account to a personal Google account registered on its address', async () => {
      const owner = await person('olivia');
      expect(await oidcSignIn(google, { sub: 'g-former-link', email: owner.email, email_verified: true })).toMatchObject({ email: null, spaces: [] });
    });

    it('applies the same rule to a provider added by the discovery address of Google', async () => {
      const owner = await person('olivia');
      const p = await provider({ issuer: `${GOOGLE}/.well-known/openid-configuration`, allowedDomains: ['acme.example'] });
      expect(await oidcSignIn(p, { sub: 'g-former-discovery', email: owner.email, email_verified: true })).toMatchObject({ email: null, refusal: 'domain' });
    });

    it('keeps signing in a person who is already linked, and admits Gmail addresses where the administrator lists gmail.com', async () => {
      const linked = { sub: `g-linked-${++counter}`, email: `linked${counter}@acme.example`, email_verified: true };
      const { userId } = await oidcSignIn(google, { ...linked, hd: 'acme.example' });
      expect((await oidcSignIn(google, linked)).userId).toBe(userId);
      const home = await provider({ issuer: GOOGLE, allowedDomains: ['gmail.com'], jitEnabled: true });
      expect((await oidcSignIn(home, { sub: `g-home-${counter}`, email: `example${counter}@gmail.com`, email_verified: true })).email).toBe(`example${counter}@gmail.com`);
    });
  });

  // --- SCIM ------------------------------------------------------------------------

  describe('a SCIM token', () => {
    const USER = 'urn:ietf:params:scim:schemas:core:2.0:User';
    const PATCH = 'urn:ietf:params:scim:api:messages:2.0:PatchOp';

    /** An account linked through the token's provider, and a call with that token. */
    async function provisioning(opts: { isAdmin: boolean; allowedDomains: string[] }) {
      const owner = await person('olivia', { isAdmin: opts.isAdmin });
      const issuer = await idps.realm(`scim${++counter}`);
      const p = await provider({ issuer, allowedDomains: ['acme.example'] });
      expect((await oidcSignIn(p, { sub: `subject-${owner.id}`, email: owner.email, email_verified: true })).userId).toBe(owner.id);
      await ok('PATCH', `/api/admin/auth/providers/${p.id}`, { allowedDomains: opts.allowedDomains });
      const { token } = await ok<{ token: string }>('POST', `/api/admin/auth/providers/${p.id}/scim/token`, {});
      return { owner, scim: (method: string, url: string, body: unknown) => request(method, `/scim/v2${url}`, body, { authorization: `Bearer ${token}` }) };
    }

    it('does not get an address confirmed that it writes while the person accepts an invite pinned to the old one', async () => {
      const { owner, scim } = await provisioning({ isAdmin: false, allowedDomains: [] });
      const { id, url } = await ok<{ id: string; url: string }>('POST', '/api/invites', { memberships: [], email: owner.email });
      const cookie = await sessionOf(owner.id);
      const claims = { sub: `mallory-${++counter}`, email: `mallory${counter}@partner.example`, email_verified: true };

      // The lock on the invite holds the request between its comparison of the address and the confirmation.
      const lock = await getPool().connect();
      try {
        await lock.query('BEGIN');
        const { pid } = (await lock.query<{ pid: number }>('SELECT pg_backend_pid() AS pid FROM invites WHERE id = $1 FOR UPDATE', [id])).rows[0];
        const accepted = ok('POST', `/api/invite/${url.split('/').pop()}/accept-existing`, undefined, cookie);
        await vi.waitFor(async () => expect(await query('SELECT 1 FROM pg_stat_activity WHERE $1 = ANY(pg_blocking_pids(pid))', [pid])).toHaveLength(1), { timeout: 10_000 });
        const emails = [{ type: 'work', primary: true, value: claims.email }];
        expect((await scim('PATCH', `/Users/${owner.id}`, { schemas: [PATCH], Operations: [{ op: 'replace', path: 'emails', value: emails }] })).status).toBe(200);
        await lock.query('COMMIT');
        await accepted;
      } finally {
        lock.release(true); // closes the connection, and with it a transaction left open by a failure
      }

      const second = await provider({ issuer: await idps.realm(`second${++counter}`), allowedDomains: ['partner.example'] });
      expect(await oidcSignIn(second, claims)).toMatchObject({ email: null, refusal: 'link_unverified' });
    });

    it('does not take over an instance administrator by creating a user with their address', async () => {
      const { scim } = await provisioning({ isAdmin: false, allowedDomains: ['acme.example'] });
      const other = await person('ada', { isAdmin: true });
      expect((await scim('POST', '/Users', { schemas: [USER], userName: other.email, active: true })).status).toBe(409);
    });

    it.each([
      ['an instance administrator', 'PATCH', [], 'partner.example'],
      ['an instance administrator', 'PUT', [], 'partner.example'],
      ['an instance administrator', 'PATCH', ['acme.example'], 'acme.example'],
      ['an ordinary member', 'PATCH', [], 'partner.example'],
    ] as const)('does not open %s to a person of another provider by changing their address (%s, allowed domains %j)', async (who, method, allowedDomains, domain) => {
      const { owner, scim } = await provisioning({ isAdmin: who === 'an instance administrator', allowedDomains: [...allowedDomains] });
      const second = await provider({ issuer: await idps.realm(`second${++counter}`), allowedDomains: [domain] });
      const claims = { sub: 'mallory', email: `mallory${counter}@${domain}`, email_verified: true };
      expect(await oidcSignIn(second, claims)).toMatchObject({ email: null, refusal: 'no_account' });

      const emails = [{ type: 'work', primary: true, value: claims.email }];
      await scim(method, `/Users/${owner.id}`, method === 'PUT' ? { schemas: [USER], userName: claims.email, emails } : { schemas: [PATCH], Operations: [{ op: 'replace', path: 'emails', value: emails }] });
      expect(await oidcSignIn(second, claims)).toMatchObject({ email: null, spaces: [] });
    });
  });
});
