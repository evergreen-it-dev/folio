import * as http from 'node:http';
import type { AddressInfo } from 'node:net';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { EndpointGuardError } from './endpointGuard.js';
import { createGuardedFetch } from './guardedFetch.js';

describe('createGuardedFetch', () => {
  let server: http.Server;
  let port: number;
  const hits: string[] = [];

  beforeAll(async () => {
    server = http.createServer((request, response) => {
      hits.push(request.url ?? '');
      if (request.url === '/redirect') {
        response.writeHead(302, { location: 'http://127.0.0.1:1/' });
        return response.end();
      }
      if (request.url === '/sse') {
        response.writeHead(200, { 'content-type': 'text/event-stream' });
        response.write('data: one\n\n');
        setTimeout(() => response.end('data: [DONE]\n\n'), 20);
        return;
      }
      const chunks: Buffer[] = [];
      request.on('data', (chunk: Buffer) => chunks.push(chunk));
      request.on('end', () => {
        response.writeHead(200, { 'content-type': 'application/json' });
        response.end(JSON.stringify({ method: request.method, auth: request.headers.authorization ?? null, body: Buffer.concat(chunks).toString() }));
      });
    });
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    port = (server.address() as AddressInfo).port;
  });

  afterAll(async () => {
    await new Promise((resolve) => server.close(resolve));
  });

  const toLoopback = async () => [{ address: '127.0.0.1', family: 4 }];

  it('refuses at connect time a name that resolves to a private address, for a member', async () => {
    hits.length = 0;
    const guarded = createGuardedFetch('user', { resolve: toLoopback });
    await expect(guarded(`http://rebinding.example:${port}/v1/models`)).rejects.toBeInstanceOf(EndpointGuardError);
    expect(hits).toEqual([]);
    const space = createGuardedFetch('space', { resolve: async () => [{ address: '8.8.8.8', family: 4 }, { address: '10.0.0.5', family: 4 }] });
    await expect(space('https://mixed.example/v1/models')).rejects.toBeInstanceOf(EndpointGuardError);
  });

  it('refuses a literal private address for a member and metadata addresses for everyone', async () => {
    await expect(createGuardedFetch('user')(`http://127.0.0.1:${port}/x`)).rejects.toBeInstanceOf(EndpointGuardError);
    const instance = createGuardedFetch('instance', { resolve: async () => [{ address: '169.254.169.254', family: 4 }] });
    await expect(instance('http://meta.example/x')).rejects.toBeInstanceOf(EndpointGuardError);
  });

  it('lets an instance admin reach a local server, sending POST JSON and a key', async () => {
    const guarded = createGuardedFetch('instance', { resolve: toLoopback });
    const response = await guarded(`http://local.example:${port}/chat`, { method: 'POST', headers: { authorization: 'Bearer k', 'content-type': 'application/json' }, body: '{"a":1}' });
    expect(response.ok).toBe(true);
    expect(await response.json()).toEqual({ method: 'POST', auth: 'Bearer k', body: '{"a":1}' });
  });

  it('streams an event-stream body', async () => {
    const guarded = createGuardedFetch('environment', { resolve: toLoopback });
    const response = await guarded(`http://local.example:${port}/sse`);
    const parts: string[] = [];
    const reader = response.body!.getReader();
    const decoder = new TextDecoder();
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      parts.push(decoder.decode(value));
    }
    expect(parts.join('')).toBe('data: one\n\ndata: [DONE]\n\n');
  });

  it('does not follow redirects', async () => {
    hits.length = 0;
    const guarded = createGuardedFetch('instance', { resolve: toLoopback });
    await expect(guarded(`http://local.example:${port}/redirect`)).rejects.toThrow(/redirect/);
    expect(hits).toEqual(['/redirect']);
  });

  it('honours an abort signal', async () => {
    const guarded = createGuardedFetch('instance', { resolve: toLoopback });
    const controller = new AbortController();
    const pending = guarded(`http://local.example:${port}/chat`, { method: 'POST', body: '{}', signal: controller.signal });
    controller.abort();
    await expect(pending).rejects.toThrow();
    await expect(guarded(`http://local.example:${port}/chat`, { signal: AbortSignal.abort() })).rejects.toThrow();
  });
});
