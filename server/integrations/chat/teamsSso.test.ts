/**
 * Teams tab single sign-on: Entra tokens signed with a locally generated key whose JWKS a stub
 * serves in place of login.microsoftonline.com; the endpoint, the link-required fallback played
 * through the sign-in popup, the session cookie, and the CSRF rule of Teams sessions.
 */
import type { FastifyInstance } from 'fastify';
import { SignJWT, exportJWK, generateKeyPair, type CryptoKey } from 'jose';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import type { User } from '../../../shared/contracts.js';
import * as authStore from '../../auth/store.js';
import * as session from '../../auth/session.js';
import { query } from '../../db/pool.js';
import { setUpTestSchema } from '../../db/testSchema.js';
import { CONNECT_COOKIE } from './connect.js';
import { deleteLinkForUser, listLinksForUser } from './links.js';
import { BASE, approveFolioConsent, buildChatTestApp, cookieFrom, makeEntraSignInKit, pathOf, resetChatFetch, stubChatFetch } from './testHarness.js';
import { __resetTeamsSsoKeysForTests, entraIssuerV1, entraIssuerV2, entraKeysUrl, ssoAudience } from './teamsSso.js';
import { __resetTeamsSsoRateLimitForTests } from './teamsSsoRoutes.js';

const APP_ID = '00000000-1111-2222-3333-444444444444';
const TENANT = 'aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee';
const HOST = 'folio.example.com';
const BOT_APP_ID = '11111111-aaaa-2222-bbbb-333333333333';
const ENV: Record<string, string> = { PUBLIC_URL: BASE, FOLIO_TEAMS_APP_ID: BOT_APP_ID, FOLIO_TEAMS_SSO_APP_ID: APP_ID, FOLIO_TEAMS_TENANT_ID: TENANT, FOLIO_TEAMS_APP_PASSWORD: 'test-client-secret' };

let teardown: () => Promise<void>;
let app: FastifyInstance;
const saved: Record<string, string | undefined> = {};
let privateKey: CryptoKey;
let otherKey: CryptoKey;
let jwk: Record<string, unknown>;
let entra: Awaited<ReturnType<typeof makeEntraSignInKit>>;
let bob: User;
let bobCookie: string;
let carol: User;

async function entraToken(claims: Record<string, unknown> = {}, opts: { key?: CryptoKey; issuer?: string; audience?: string; exp?: string | number } = {}): Promise<string> {
  return new SignJWT({ tid: TENANT, oid: 'oid-bob', name: 'Bob Teams', scp: 'access_as_user', ver: '2.0', azp: '1fec8e78-bce4-4aaf-ab1b-5451cc387264', ...claims })
    .setProtectedHeader({ alg: 'RS256', kid: 'entra-key' })
    .setIssuer(opts.issuer ?? entraIssuerV2(TENANT))
    .setAudience(opts.audience ?? ssoAudience(HOST, APP_ID))
    .setIssuedAt()
    .setExpirationTime(opts.exp ?? '10m')
    .sign(opts.key ?? privateKey);
}

const sso = (body: Record<string, unknown>) =>
  app.inject({ method: 'POST', url: '/api/integrations/teams/sso', headers: { 'content-type': 'application/json', origin: BASE }, payload: JSON.stringify(body) });

beforeAll(async () => {
  for (const [k, v] of Object.entries(ENV)) {
    saved[k] = process.env[k];
    process.env[k] = v;
  }
  teardown = await setUpTestSchema();
  app = await buildChatTestApp();
  entra = await makeEntraSignInKit(TENANT, BOT_APP_ID);
  const pair = await generateKeyPair('RS256', { extractable: true });
  privateKey = pair.privateKey;
  otherKey = (await generateKeyPair('RS256')).privateKey;
  jwk = { ...(await exportJWK(pair.publicKey)), kid: 'entra-key', use: 'sig' };
  const stamp = Date.now();
  bob = await authStore.createUser({ email: `sso-bob-${stamp}@test.local`, name: 'Bob', passwordHash: 'x', isAdmin: false });
  bobCookie = `${session.SESSION_COOKIE_NAME}=${(await authStore.createSession(bob.id)).token}`;
  carol = await authStore.createUser({ email: `sso-carol-${stamp}@test.local`, name: 'Carol', passwordHash: 'x', isAdmin: false });
});

afterAll(async () => {
  resetChatFetch();
  await app.close();
  await teardown();
  for (const [k, v] of Object.entries(saved)) {
    if (v === undefined) delete process.env[k];
    else process.env[k] = v;
  }
});

beforeEach(() => {
  __resetTeamsSsoKeysForTests();
  __resetTeamsSsoRateLimitForTests();
  stubChatFetch({ [entraKeysUrl(TENANT)]: () => ({ keys: [jwk, entra.jwk] }), ...entra.tokenRoute });
});

describe('login CSRF on /sso', () => {
  it('refuses a foreign or missing Origin before looking at the token', async () => {
    const post = async (headers: Record<string, string>) =>
      (await app.inject({ method: 'POST', url: '/api/integrations/teams/sso', headers: { 'content-type': 'application/json', ...headers }, payload: JSON.stringify({ token: await entraToken({ oid: 'oid-bob' }) }) })).statusCode;
    expect(await post({ origin: 'https://evil.example.com' })).toBe(403);
    expect(await post({})).toBe(403);
    expect(await post({ origin: BASE })).toBe(401); // passed the guard: link_required
  });
});

describe('Entra token validation', () => {
  // An unmapped but valid token answers link_required; anything refused answers invalid_token.
  const verdict = async (token: string) => (await sso({ token })).json().error;

  it('accepts a good token (v2 and v1 issuer, api:// and bare app id audience)', async () => {
    expect(await verdict(await entraToken())).toBe('link_required');
    expect(await verdict(await entraToken({}, { issuer: entraIssuerV1(TENANT) }))).toBe('link_required');
    expect(await verdict(await entraToken({}, { audience: APP_ID }))).toBe('link_required');
    // v1 tokens carry `appid` instead of `azp`.
    expect(await verdict(await entraToken({ azp: undefined, appid: '5e3ce6c0-2b1f-4285-8d4b-75ee78787346' }))).toBe('link_required');
  });

  it.each([
    ['wrong tenant (tid)', async () => entraToken({ tid: 'other-tenant' })],
    ['wrong tenant (issuer)', async () => entraToken({}, { issuer: entraIssuerV2('other-tenant') })],
    ['wrong audience', async () => entraToken({}, { audience: 'api://evil.example.com/' + APP_ID })],
    ['expired', async () => entraToken({}, { exp: Math.floor(Date.now() / 1000) - 600 })],
    ['a client that is not Teams / Microsoft 365 (azp)', async () => entraToken({ azp: '99999999-aaaa-bbbb-cccc-dddddddddddd' })],
    ['no azp or appid', async () => entraToken({ azp: undefined })],
    ['missing scope', async () => entraToken({ scp: 'User.Read' })],
    ['no scope claim', async () => entraToken({ scp: undefined })],
    ['signed by another key', async () => entraToken({}, { key: otherKey })],
    ['not a JWT', async () => 'garbage'],
  ])('refuses %s', async (_name, make) => {
    const res = await sso({ token: await make() });
    expect(res.statusCode).toBe(401);
    expect(res.json().error).toBe('invalid_token');
    expect(res.headers['set-cookie']).toBeUndefined();
  });
});

describe('mapping and the Teams session', () => {
  it('an unmapped user gets link_required with a connect URL, never matched by email', async () => {
    await authStore.createUser({ email: 'oid-bob@test.local', name: 'Same email', passwordHash: 'x', isAdmin: false }).catch(() => undefined);
    const res = await sso({ token: await entraToken({ email: bob.email, preferred_username: bob.email }) });
    expect(res.statusCode).toBe(401);
    expect(res.json().error).toBe('link_required');
    expect(res.json().connectUrl).toContain('/api/integrations/teams/connect?ticket=');
    expect(res.headers['set-cookie']).toBeUndefined();
  });

  it('the connect fallback links the Entra object id, then SSO signs in with a Teams session cookie', async () => {
    const first = await sso({ token: await entraToken() });
    const start = await app.inject({ method: 'GET', url: pathOf(first.json().connectUrl) });
    const signed = await entra.signIn(app, start, { oid: 'oid-bob', name: 'Bob Teams' });
    if ('stopped' in signed) throw new Error(`sign-in stopped: ${signed.stopped.statusCode}`);
    const connectCookie = signed.cookie;
    const back = await approveFolioConsent(app, signed.authorizeUrl, bobCookie);
    const finish = await app.inject({ method: 'GET', url: pathOf(back), headers: { cookie: connectCookie } });
    const magic = /data-code="([^"]+)"/.exec(finish.body)![1];

    // A code made for one Entra user does not link another.
    expect((await sso({ token: await entraToken({ oid: 'oid-mallory' }), linkCode: magic })).json().error).toBe('link_required');

    const prev = process.env.NODE_ENV;
    process.env.NODE_ENV = 'production';
    try {
      const ok = await sso({ token: await entraToken(), linkCode: magic });
      expect(ok.statusCode).toBe(200);
      expect(ok.json().user.id).toBe(bob.id);
      const raw = ([] as string[]).concat(ok.headers['set-cookie'] as string | string[]).find((c) => c.startsWith(`${session.SESSION_COOKIE_NAME}=`))!;
      expect(raw).toMatch(/SameSite=None/i);
      expect(raw).toMatch(/Secure/);
      expect(raw).toMatch(/Partitioned/);
      expect(raw).toMatch(/HttpOnly/i);
      expect(raw.split(';')[0]).toContain(`${session.SESSION_COOKIE_NAME}=teams_`);
      const rows = await query<{ n: string }>(`SELECT count(*)::text AS n FROM sessions WHERE user_id = $1 AND expires_at < now() + interval '13 hours'`, [bob.id]);
      expect(Number(rows[0].n)).toBeGreaterThan(0);
    } finally {
      process.env.NODE_ENV = prev;
    }

    // Next time the link alone is enough.
    expect((await sso({ token: await entraToken() })).statusCode).toBe(200);
    expect((await sso({ token: await entraToken({ oid: 'oid-carol' }) })).statusCode).toBe(401);

    // Removing the link ends the person's Teams-tab sessions, not their ordinary ones.
    const teamsCount = async () => Number((await query<{ n: string }>(`SELECT count(*)::text AS n FROM sessions WHERE user_id = $1 AND is_teams`, [bob.id]))[0].n);
    expect(await teamsCount()).toBeGreaterThan(0);
    const links = await listLinksForUser(bob.id);
    expect(await deleteLinkForUser(bob.id, links.find((l) => l.platform === 'teams')!.id)).toBe(true);
    expect(await teamsCount()).toBe(0);
    expect(await authStore.resolveSessionUserId(bobCookie.split('=')[1])).toBe(bob.id);
    expect((await sso({ token: await entraToken() })).json().error).toBe('link_required');
  });

  it('maps a provider identity whose subject is the object id (never a disabled user)', async () => {
    const provider = await query<{ id: string }>(
      `INSERT INTO auth_providers (slug, kind, source, display_name, issuer, client_id, enabled) VALUES ('entra-sso-test', 'oidc', 'db', 'Entra', $1, 'cid', true) RETURNING id`,
      [entraIssuerV2(TENANT)],
    );
    await query(`INSERT INTO user_identities (user_id, provider_id, issuer, subject) VALUES ($1, $2, $3, 'oid-carol')`, [carol.id, provider[0].id, entraIssuerV2(TENANT)]);
    const res = await sso({ token: await entraToken({ oid: 'oid-carol' }) });
    expect(res.statusCode).toBe(200);
    expect(res.json().user.id).toBe(carol.id);
    await authStore.updateUser(carol.id, { disabled: true });
    expect((await sso({ token: await entraToken({ oid: 'oid-carol' }) })).statusCode).toBe(401);
  });
});

describe('linking is bound to the person in the browser (Microsoft sign-in)', () => {
  const connectUrl = async (oid = 'oid-dave') => {
    const res = await sso({ token: await entraToken({ oid }) });
    expect(res.json().error).toBe('link_required');
    return pathOf(res.json().connectUrl);
  };

  it('refuses when the Microsoft sign-in is another person than the ticket names, and nothing continues', async () => {
    const start = await app.inject({ method: 'GET', url: await connectUrl() });
    expect(start.statusCode).toBe(302);
    expect(new URL(String(start.headers.location)).searchParams.get('prompt')).toBe('none');
    const out = await entra.signIn(app, start, { oid: 'oid-victim' });
    expect('stopped' in out && out.stopped.statusCode).toBe(403);
    const cont = await app.inject({ method: 'GET', url: '/api/integrations/teams/connect/continue', headers: { cookie: cookieFrom(start, CONNECT_COOKIE) } });
    expect(cont.statusCode).toBe(400);
  });

  it('a ticket works once', async () => {
    const url = await connectUrl('oid-erin');
    expect((await app.inject({ method: 'GET', url })).statusCode).toBe(302);
    expect((await app.inject({ method: 'GET', url })).statusCode).toBe(400);
  });

  it('an ID token with the wrong nonce or audience is refused', async () => {
    for (const claims of [{ nonce: 'someone-elses' }, { aud: 'other-app' }]) {
      const start = await app.inject({ method: 'GET', url: await connectUrl('oid-frank') });
      const out = await entra.signIn(app, start, { oid: 'oid-frank' }, claims);
      expect('stopped' in out && out.stopped.statusCode, JSON.stringify(claims)).toBe(400);
    }
  });

  it('falls back to an interactive sign-in when the silent one needs a screen, but only once', async () => {
    const start = await app.inject({ method: 'GET', url: await connectUrl('oid-gina') });
    const cookie = cookieFrom(start, CONNECT_COOKIE);
    const authorize = new URL(String(start.headers.location));
    const state = authorize.searchParams.get('state')!;
    const back = new URL(authorize.searchParams.get('redirect_uri')!).pathname;
    const second = await app.inject({ method: 'GET', url: `${back}?error=interaction_required&state=${state}`, headers: { cookie } });
    expect(second.statusCode).toBe(302);
    const again = new URL(String(second.headers.location));
    expect(again.searchParams.has('prompt')).toBe(false);
    expect(again.searchParams.get('nonce')).not.toBe(authorize.searchParams.get('nonce'));
    const third = await app.inject({ method: 'GET', url: `${back}?error=login_required&state=${state}`, headers: { cookie } });
    expect(third.statusCode).toBe(400);
  });

  it('fails closed without FOLIO_TEAMS_APP_PASSWORD', async () => {
    const url = await connectUrl('oid-hank');
    const prior = process.env.FOLIO_TEAMS_APP_PASSWORD;
    delete process.env.FOLIO_TEAMS_APP_PASSWORD;
    try {
      const res = await app.inject({ method: 'GET', url });
      expect(res.statusCode).toBe(503);
      expect(res.body).toContain('FOLIO_TEAMS_APP_PASSWORD');
    } finally {
      process.env.FOLIO_TEAMS_APP_PASSWORD = prior;
    }
  });
});

describe('CSRF rule of Teams sessions', () => {
  const del = (cookie: string, origin?: string) =>
    app.inject({ method: 'DELETE', url: '/api/me/chat-links/11111111-1111-1111-1111-111111111111', headers: { cookie, ...(origin ? { origin } : {}) } });

  it('refuses a state-changing request from a foreign or missing Origin, allows the instance origin and reads', async () => {
    const teams = `${session.SESSION_COOKIE_NAME}=${(await authStore.createSession(bob.id, {}, { teams: true })).token}`;
    expect((await del(teams, 'https://evil.example.com')).statusCode).toBe(403);
    expect((await del(teams)).statusCode).toBe(403);
    expect((await del(teams, BASE)).statusCode).toBe(404); // passed the guard, then "chat link" not found
    expect((await app.inject({ method: 'GET', url: '/api/me/chat-links', headers: { cookie: teams, origin: 'https://evil.example.com' } })).statusCode).toBe(200);
  });

  it('ignores a spoofed X-Forwarded-Host: with PUBLIC_URL only that origin counts', async () => {
    const teams = `${session.SESSION_COOKIE_NAME}=${(await authStore.createSession(bob.id, {}, { teams: true })).token}`;
    const res = await app.inject({
      method: 'DELETE',
      url: '/api/me/chat-links/11111111-1111-1111-1111-111111111111',
      headers: { cookie: teams, origin: 'https://evil.example.com', 'x-forwarded-host': 'evil.example.com', host: 'evil.example.com' },
    });
    expect(res.statusCode).toBe(403);
  });

  it('without PUBLIC_URL compares the raw Host header only, never X-Forwarded-Host', () => {
    const saved = process.env.PUBLIC_URL;
    delete process.env.PUBLIC_URL;
    try {
      expect(session.teamsOriginAllowed('https://folio.example.com', 'folio.example.com')).toBe(true);
      expect(session.teamsOriginAllowed('https://evil.example.com', 'folio.example.com')).toBe(false);
      expect(session.teamsOriginAllowed(undefined, 'folio.example.com')).toBe(false);
    } finally {
      process.env.PUBLIC_URL = saved;
    }
  });

  it('leaves ordinary sessions alone', async () => {
    expect((await del(bobCookie, 'https://evil.example.com')).statusCode).toBe(404);
    expect((await del(bobCookie)).statusCode).toBe(404);
  });

  it('upgradeSessionToken ignores a Teams session from a foreign Origin', async () => {
    const { token } = await authStore.createSession(bob.id, {}, { teams: true });
    const cookie = `${session.SESSION_COOKIE_NAME}=${token}`;
    expect(session.upgradeSessionToken({ headers: { cookie, origin: BASE, host: HOST } })).toBe(token);
    expect(session.upgradeSessionToken({ headers: { cookie, origin: 'https://evil.example.com', host: HOST } })).toBeUndefined();
    expect(session.upgradeSessionToken({ headers: { cookie, host: HOST } })).toBeUndefined();
  });
});
