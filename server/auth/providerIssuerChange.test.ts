/**
 * The client secret of a sign-in provider is write-only: no answer returns it. It must not leave by another way
 * either, when the issuer of the provider is changed. Real PostgreSQL, the real admin and sign-in routes, and two
 * local OpenID providers on loopback (plain http is allowed there), so every request is a real one.
 */
import * as http from 'node:http';
import type { AddressInfo } from 'node:net';
import Fastify, { type FastifyInstance } from 'fastify';
import * as fastifyCookieModule from '@fastify/cookie';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import type { AuthProviderInfo } from '../../shared/contracts.js';
import { setUpTestSchema } from '../db/testSchema.js';
import { HttpError } from '../errors.js';
import { registerAuthProviderRoutes } from './providerRoutes.js';
import { registerOidcRoutes } from './oidc.js';
import * as session from './session.js';
import * as store from './store.js';

// Letters only: the Basic header carries the secret form-encoded.
const SECRET = 'clientsecretfortests';

interface Issuer {
  url: string;
  /** Authorization header and body of every token request. */
  tokenRequests: string[];
  server: http.Server;
}

async function startIssuer(): Promise<Issuer> {
  const tokenRequests: string[] = [];
  const server = http.createServer(async (req, res) => {
    const url = `http://${req.headers.host}`;
    res.setHeader('content-type', 'application/json');
    if (req.url === '/.well-known/openid-configuration') {
      return void res.end(JSON.stringify({
        issuer: url,
        authorization_endpoint: `${url}/authorize`,
        token_endpoint: `${url}/token`,
        jwks_uri: `${url}/jwks`,
        response_types_supported: ['code'],
        subject_types_supported: ['public'],
        id_token_signing_alg_values_supported: ['RS256'],
        token_endpoint_auth_methods_supported: ['client_secret_basic'],
      }));
    }
    let body = '';
    for await (const chunk of req) body += String(chunk);
    const basic = Buffer.from((req.headers.authorization ?? '').replace(/^Basic /, ''), 'base64').toString('utf8');
    if (req.url === '/token') tokenRequests.push(`${basic} ${body}`);
    res.writeHead(400).end(JSON.stringify({ error: 'invalid_grant' }));
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  return { url: `http://127.0.0.1:${(server.address() as AddressInfo).port}`, tokenRequests, server };
}

describe('changing the issuer of a sign-in provider (real PG, local OpenID providers)', () => {
  let teardownSchema: () => Promise<void>;
  let app: FastifyInstance;
  let first: Issuer;
  let second: Issuer;
  let cookie: string;

  beforeAll(async () => {
    vi.stubEnv('FOLIO_SECRET', process.env.FOLIO_SECRET || 'issuer-change-test-secret');
    teardownSchema = await setUpTestSchema();
    [first, second] = [await startIssuer(), await startIssuer()];
    const admin = await store.createUser({ email: 'admin@acme.example', name: 'Admin', passwordHash: 'x', isAdmin: true });
    cookie = `${session.SESSION_COOKIE_NAME}=${(await store.createSession(admin.id)).token}`;
    app = Fastify();
    app.decorateRequest('authUser', null);
    app.setErrorHandler((err, _request, reply) => {
      if (err instanceof HttpError) return reply.status(err.status).send({ error: err.message });
      return reply.status(500).send({ error: 'internal server error' });
    });
    await app.register(fastifyCookieModule.default);
    registerOidcRoutes(app);
    await app.register(async (scope) => {
      scope.addHook('onRequest', session.requireSession);
      registerAuthProviderRoutes(scope);
    });
    await app.ready();
  });

  afterAll(async () => {
    await app?.close();
    for (const issuer of [first, second]) {
      issuer?.server.closeAllConnections();
      issuer?.server.close();
    }
    await teardownSchema();
    vi.unstubAllEnvs();
  });

  /** "Test connection" as the admin screen runs it: start, then the callback with a code the provider made up. */
  async function testConnection(slug: string): Promise<void> {
    const start = await app.inject({ method: 'GET', url: `/api/auth/oidc/${slug}/start?test=1`, headers: { cookie } });
    if (start.statusCode !== 302) return; // the provider is not usable any more: nothing was sent
    const state = new URL(String(start.headers.location)).searchParams.get('state')!;
    const flowCookie = start.cookies.map((c) => `${c.name}=${c.value}`).join('; ');
    await app.inject({ method: 'GET', url: `/api/auth/oidc/${slug}/callback?code=c&state=${encodeURIComponent(state)}`, headers: { cookie: `${cookie}; ${flowCookie}` } });
  }

  it('the stored client secret is not sent to the token endpoint of a new issuer', async () => {
    const created = await app.inject({
      method: 'POST',
      url: '/api/admin/auth/providers',
      headers: { cookie },
      payload: { slug: 'acme', displayName: 'Acme', issuer: first.url, clientId: 'folio', clientSecret: SECRET },
    });
    expect(created.statusCode).toBe(201);
    const provider = created.json() as AuthProviderInfo;

    // Controls: no answer shows the secret, and the issuer it was entered for does receive it.
    expect(created.body).not.toContain(SECRET);
    expect((await app.inject({ method: 'GET', url: '/api/admin/auth/providers', headers: { cookie } })).body).not.toContain(SECRET);
    await testConnection('acme');
    expect(first.tokenRequests).toHaveLength(1);
    expect(first.tokenRequests[0]).toContain(SECRET);

    const patch = (payload: object) => app.inject({ method: 'PATCH', url: `/api/admin/auth/providers/${provider.id}`, headers: { cookie }, payload });
    const refused = await patch({ issuer: second.url });
    expect({ status: refused.statusCode, body: refused.json() }).toEqual({ status: 400, body: { error: 'enter the client secret again to change the issuer URL' } });
    await testConnection('acme');
    expect(second.tokenRequests).toEqual([]);

    // The admin screen sends the issuer with every save: the same one asks for nothing and keeps the secret.
    expect((await patch({ issuer: ` ${first.url} `, displayName: 'Acme SSO' })).json()).toMatchObject({ displayName: 'Acme SSO', hasClientSecret: true });
    // With a secret for the new issuer, or without any, the change is made and the old secret stays here.
    expect((await patch({ issuer: second.url, clientSecret: 'secretofthesecond' })).statusCode).toBe(200);
    await testConnection('acme');
    expect((await patch({ issuer: first.url, clientSecret: '' })).json()).toMatchObject({ issuer: first.url, hasClientSecret: false });
    expect((await patch({ issuer: second.url })).statusCode).toBe(200);
    await testConnection('acme');
    expect(second.tokenRequests).toHaveLength(2);
    expect(second.tokenRequests[0]).toContain('secretofthesecond');
    expect(second.tokenRequests.join()).not.toContain(SECRET);
  });
});
