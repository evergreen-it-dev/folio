/**
 * Which addresses the image download of the PDF header/footer templates may open, through the real route
 * (PUT /api/spaces/:space/export-settings). No packet leaves the machine: DNS answers are given by the test, and
 * http.request is replaced by one that notes the address the product chose and connects to a local server instead.
 */
import dns from 'node:dns/promises';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import Fastify, { type FastifyInstance } from 'fastify';
import * as fastifyCookieModule from '@fastify/cookie';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import * as authStore from '../auth/store.js';
import * as session from '../auth/session.js';
import { deleteTestSpace, setUpTestSchema } from '../db/testSchema.js';
import { HttpError } from '../errors.js';
import { registerProtectedRoutes } from '../protectedRoutes.js';

const PNG = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=', 'base64');

describe('addresses the header/footer image download may open (real PG, production route scope)', () => {
  let teardownSchema: () => Promise<void>;
  let app: FastifyInstance;
  let server: http.Server;
  let cookie: string;
  let space: string;
  /** Addresses the product opened a connection to. */
  const opened: string[] = [];

  beforeAll(async () => {
    teardownSchema = await setUpTestSchema();
    server = http.createServer((_req, res) => res.writeHead(200, { 'content-type': 'image/png' }).end(PNG));
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    const { port } = server.address() as AddressInfo;
    const realRequest = http.request;
    vi.spyOn(http, 'request').mockImplementation(((options: http.RequestOptions, onResponse: (res: http.IncomingMessage) => void) => {
      opened.push(String(options.host));
      return realRequest({ ...options, host: '127.0.0.1', port }, onResponse);
    }) as typeof http.request);

    app = Fastify();
    app.decorateRequest('authUser', null);
    app.setErrorHandler((err, _request, reply) => {
      if (err instanceof HttpError) return reply.status(err.status).send({ error: err.message });
      return reply.status(500).send({ error: 'internal server error' });
    });
    await app.register(fastifyCookieModule.default);
    await app.register(async (scope) => registerProtectedRoutes(scope));
    await app.ready();

    // An ordinary person: creating a space makes them its administrator.
    const member = await authStore.createUser({ email: 'member@acme.example', name: 'Member', passwordHash: 'x', isAdmin: false });
    cookie = `${session.SESSION_COOKIE_NAME}=${(await authStore.createSession(member.id)).token}`;
    const created = await app.inject({ method: 'POST', url: '/api/spaces', headers: { cookie }, payload: { name: `Print ${Date.now()}` } });
    expect(created.statusCode).toBe(201);
    space = (created.json() as { slug: string }).slug;
  });

  beforeEach(() => {
    opened.length = 0;
  });

  afterAll(async () => {
    vi.restoreAllMocks();
    await app?.close();
    server?.close();
    if (space) await deleteTestSpace(space);
    await teardownSchema();
  });

  async function saveWithImageOn(address: string) {
    const lookup = vi.spyOn(dns, 'lookup').mockResolvedValue([{ address, family: address.includes(':') ? 6 : 4 }] as never);
    try {
      return await app.inject({
        method: 'PUT',
        url: `/api/spaces/${space}/export-settings`,
        headers: { cookie },
        payload: { headerHtml: `<img src="http://logo.acme.example/logo.png">` },
      });
    } finally {
      lookup.mockRestore();
    }
  }

  it('controls: a public address is fetched, a private one is refused without a connection', async () => {
    expect((await saveWithImageOn('203.0.113.10')).statusCode).toBe(200);
    expect(opened).toEqual(['203.0.113.10']);
    opened.length = 0;
    expect((await saveWithImageOn('10.0.0.5')).statusCode).toBe(400);
    expect(opened).toEqual([]);
  });

  it.each([
    ['shared address space', '100.64.0.10'],
    ['shared address space, used by one cloud for instance metadata', '100.100.100.200'],
    ['IETF protocol assignments', '192.0.0.8'],
    ['benchmarking', '198.18.0.10'],
    ['multicast', '224.0.0.1'],
    ['reserved', '240.0.0.1'],
    ['NAT64 of 10.0.0.5', '64:ff9b::a00:5'],
    ['6to4 of 10.0.0.5', '2002:a00:5::1'],
    ['IPv4-mapped 10.0.0.5 in hexadecimal', '::ffff:a00:5'],
  ])('refuses a name that resolves to a non-public address: %s (%s)', async (_kind, address) => {
    const answer = await saveWithImageOn(address);
    expect({ status: answer.statusCode, opened }).toEqual({ status: 400, opened: [] });
  });
});
