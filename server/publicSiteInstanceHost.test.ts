/**
 * The address people open Folio at must never become the public site of a space. PUBLIC_URL names that address; these
 * tests cover an instance where it is still the default (`http://localhost:4870`) or empty, and people use another name.
 */
import Fastify, { type FastifyInstance } from 'fastify';
import * as fastifyCookieModule from '@fastify/cookie';
import * as fastifyMultipartModule from '@fastify/multipart';
import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest';
import * as authStore from './auth/store.js';
import * as session from './auth/session.js';
import { deleteTestSpace, setUpTestSchema } from './db/testSchema.js';
import { HttpError } from './errors.js';
import { renderIndexHtml } from './pageMeta.js';
import { registerProtectedRoutes } from './protectedRoutes.js';
import { registerPublicSiteRoutes } from './publicSiteRoutes.js';
import { publicSiteForShell } from './publicSites.js';

const INSTANCE = 'wiki.acme.example';
const SETTINGS = { allowDownload: false, allowAssistant: false };

describe('the host name of the instance as a custom domain', () => {
  const savedUrl = process.env.PUBLIC_URL;
  const savedSites = process.env.PUBLIC_SITES_DOMAIN;
  let teardown: () => Promise<void>;
  let app: FastifyInstance;
  let counter = 0;
  const spaces: string[] = [];

  beforeAll(async () => {
    teardown = await setUpTestSchema();
    app = Fastify();
    app.decorateRequest('authUser', null);
    app.setErrorHandler((err, _request, reply) => reply.status(err instanceof HttpError ? err.status : 500).send({ error: err instanceof Error ? err.message : 'internal error' }));
    await app.register(fastifyMultipartModule.default);
    await app.register(fastifyCookieModule.default);
    registerPublicSiteRoutes(app);
    await app.register(async (scope) => registerProtectedRoutes(scope, { skipBootBackfill: true }));
    await app.ready();
  }, 60_000);

  afterEach(async () => {
    if (savedUrl === undefined) delete process.env.PUBLIC_URL;
    else process.env.PUBLIC_URL = savedUrl;
    if (savedSites === undefined) delete process.env.PUBLIC_SITES_DOMAIN;
    else process.env.PUBLIC_SITES_DOMAIN = savedSites;
    for (const slug of spaces.splice(0)) await deleteTestSpace(slug);
  });

  afterAll(async () => {
    await app?.close();
    await teardown();
  });

  /** An ordinary member makes a space, publishes it and asks for the instance's host name, from a request to `host`. */
  async function claim(host: string, names: { domain: string | null; subdomain: string | null } = { domain: INSTANCE, subdomain: null }): Promise<number> {
    const user = await authStore.createUser({ email: `member${++counter}@acme.example`, name: 'Member', passwordHash: 'x', isAdmin: false });
    const headers = { host, cookie: `${session.SESSION_COOKIE_NAME}=${(await authStore.createSession(user.id)).token}` };
    const created = await app.inject({ method: 'POST', url: '/api/spaces', headers, payload: { name: `Mine ${counter} ${Date.now()}` } });
    const { slug } = created.json<{ slug: string }>();
    spaces.push(slug);
    expect((await app.inject({ method: 'PATCH', url: `/api/spaces/${slug}`, headers, payload: { visibility: 'public' } })).statusCode).toBe(200);
    return (await app.inject({ method: 'PUT', url: `/api/spaces/${slug}/public-settings`, headers, payload: { ...SETTINGS, ...names } })).statusCode;
  }

  /** What a browser gets at the instance's address: the site API by Host, and the marker that turns the shell into a public site. */
  async function served() {
    const site = await app.inject({ method: 'GET', url: '/api/public/site', headers: { host: INSTANCE } });
    const shell = renderIndexHtml('<html><head><title>Folio</title></head><body></body></html>', `https://${INSTANCE}`, '/login', await publicSiteForShell(INSTANCE, '/login'));
    return { siteApi: site.statusCode, marked: shell.includes('folio-public-site') };
  }

  const APPLICATION = { siteApi: 404, marked: false };

  it('is refused, and stays the application, when PUBLIC_URL names it', async () => {
    process.env.PUBLIC_URL = `https://${INSTANCE}`;
    expect(await claim(INSTANCE)).toBe(400);
    expect(await served()).toEqual(APPLICATION);
  });

  it('stays the application when PUBLIC_URL still has its default', async () => {
    process.env.PUBLIC_URL = 'http://localhost:4870';
    await claim(INSTANCE);
    expect(await served()).toEqual(APPLICATION);
  });

  it('stays the application when PUBLIC_URL is empty', async () => {
    process.env.PUBLIC_URL = '';
    expect(await claim(INSTANCE)).toBe(400); // refused under the name it is asked for...
    await claim('other.acme.example'); // ...whatever name the client puts in the Host header
    expect(await served()).toEqual(APPLICATION);
  });

  it('stays the application when a space asks for its label under PUBLIC_SITES_DOMAIN', async () => {
    process.env.PUBLIC_URL = 'http://localhost:4870';
    process.env.PUBLIC_SITES_DOMAIN = 'acme.example';
    await claim(INSTANCE, { domain: null, subdomain: 'wiki' });
    expect(await served()).toEqual(APPLICATION);
  });
});
