/**
 * OpenAI-compatible provider credentials on real PostgreSQL (per-file schema) and the real routes through
 * Fastify inject: URL policy per level, config storage, the model list, the check. The remote server is a
 * stubbed global fetch.
 */
import Fastify, { type FastifyInstance } from 'fastify';
import * as fastifyCookieModule from '@fastify/cookie';
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import type { AssistantModelsResponse, AssistantProviderKeyInfo, AssistantSettings, User } from '../../shared/contracts.js';

// The routes use the guarded client; here it is the stubbed global fetch (the guard itself is tested in guardedFetch.test.ts).
vi.mock('./guardedFetch.js', () => ({ createGuardedFetch: () => (...args: Parameters<typeof fetch>) => globalThis.fetch(...args) }));

const { loadEnv } = await import('../env.js');
loadEnv();
const realFolioSecret = process.env.FOLIO_SECRET;
process.env.FOLIO_SECRET = 'openai-routes-test-secret';

const { setUpTestSchema } = await import('../db/testSchema.js');
const { query } = await import('../db/pool.js');
const authStore = await import('../auth/store.js');
const session = await import('../auth/session.js');
const { HttpError } = await import('../errors.js');
const sharedKeys = await import('./sharedKeys.js');
const { registerAssistantRoutes } = await import('./routes.js');
const { registerAssistantAdminRoutes } = await import('./adminRoutes.js');
const { getDecryptedProviderSecret } = await import('./providerCredentials.js');

const PUBLIC_URL = 'https://8.8.8.8/v1';
const personal = '/api/assistant/settings/providers/openai';
const admin = '/api/admin/assistant/providers/openai';

describe('openai provider routes (real PG, fastify inject, stubbed server)', () => {
  let teardownSchema: () => Promise<void>;
  let app: FastifyInstance;
  let owner: User;
  let cookie: string;
  const req = (method: 'GET' | 'PUT' | 'DELETE' | 'POST', url: string, payload?: unknown) =>
    app.inject({ method, url, headers: { cookie }, ...(payload === undefined ? {} : { payload: payload as Record<string, unknown> }) });
  const stubServer = (handler: (url: string) => Response) => {
    const stub = vi.fn(async (url: string) => handler(url));
    vi.stubGlobal('fetch', stub);
    return stub;
  };

  beforeAll(async () => {
    teardownSchema = await setUpTestSchema();
    owner = await authStore.createUser({ email: `openai-${Date.now()}@test.local`, name: 'Openai Owner', passwordHash: 'x', isAdmin: true });
    cookie = `${session.SESSION_COOKIE_NAME}=${(await authStore.createSession(owner.id)).token}`;
    await sharedKeys.setPersonalKeysAllowed(true, owner.id);
    app = Fastify();
    app.decorateRequest('authUser', null);
    app.setErrorHandler((err, _request, reply) => {
      if (err instanceof HttpError) return reply.status(err.status).send({ error: err.message });
      return reply.status(500).send({ error: err instanceof Error ? err.message : 'internal error' });
    });
    await app.register(fastifyCookieModule.default);
    await app.register(async (scope) => {
      scope.addHook('onRequest', session.requireSession);
      registerAssistantRoutes(scope);
      registerAssistantAdminRoutes(scope);
    });
    await app.ready();
  });

  afterEach(() => vi.unstubAllGlobals());

  afterAll(async () => {
    await app?.close();
    await teardownSchema();
    if (realFolioSecret === undefined) delete process.env.FOLIO_SECRET;
    else process.env.FOLIO_SECRET = realFolioSecret;
  });

  it('a member cannot point it at a private, local or metadata address, and nothing is stored', async () => {
    const stub = stubServer(() => new Response('{}', { status: 200 }));
    for (const baseUrl of ['https://10.0.0.5/v1', 'http://8.8.8.8/v1', 'https://localhost/v1', 'http://169.254.169.254/v1']) {
      const response = await req('PUT', `${personal}/key`, { baseUrl, models: ['m1'] });
      expect([baseUrl, response.statusCode]).toEqual([baseUrl, 400]);
    }
    expect(stub).not.toHaveBeenCalled();
    expect(await query(`SELECT 1 FROM assistant_provider_credentials WHERE provider = 'openai'`)).toHaveLength(0);
  });

  it('requires a base URL and models', async () => {
    expect((await req('PUT', `${personal}/key`, { models: ['m1'] })).statusCode).toBe(400);
    expect((await req('PUT', `${personal}/key`, { baseUrl: PUBLIC_URL })).statusCode).toBe(400);
    expect((await req('PUT', `${personal}/key`, { baseUrl: PUBLIC_URL, models: ['has space'] })).statusCode).toBe(400);
    expect((await req('PUT', '/api/assistant/settings/providers/anthropic/key', {})).statusCode).toBe(400);
  });

  it('saves a keyless credential with its config, lists its models and routes to them', async () => {
    const stub = stubServer(() => new Response(JSON.stringify({ choices: [{ message: { content: 'p' } }] }), { status: 200 }));
    const saved = await req('PUT', `${personal}/key`, { baseUrl: `${PUBLIC_URL}/?token=abc#x`, models: ['m1', 'm2:free'] });
    expect(saved.statusCode).toBe(200);
    expect(saved.json()).toMatchObject({ ok: true });
    expect(stub.mock.calls[0]![0]).toBe('https://8.8.8.8/v1/chat/completions');

    const rows = await query<{ config: { baseUrl: string; models: string[] } }>(`SELECT config FROM assistant_provider_credentials WHERE provider = 'openai' AND user_id = $1`, [owner.id]);
    expect(rows[0]!.config).toEqual({ baseUrl: PUBLIC_URL, models: ['m1', 'm2:free'] });
    expect(await getDecryptedProviderSecret('openai', { scope: 'user', userId: owner.id })).toBe('');

    const settings = (await req('GET', '/api/assistant/settings')).json() as AssistantSettings;
    expect(settings.providers.find((provider) => provider.id === 'openai')).toMatchObject({ connected: true, source: 'personal', baseUrl: PUBLIC_URL, models: ['m1', 'm2:free'] });
    expect(settings.routeProvider).toBe('openai');

    const models = (await req('GET', '/api/assistant/models')).json() as AssistantModelsResponse;
    expect(models.items.filter((item) => item.provider === 'openai').map((item) => item.id)).toEqual(['openai:m1', 'openai:m2:free']);

    expect((await req('PUT', '/api/assistant/settings/model', { model: 'openai:m2:free' })).statusCode).toBe(200);
    expect((await req('PUT', '/api/assistant/settings/model', { model: 'openai:other' })).statusCode).toBe(409);

    const audits = await query<{ meta: Record<string, unknown> | null }>(`SELECT meta FROM audit_log WHERE action = 'user.assistant_provider_connected'`);
    expect(audits.at(-1)!.meta).toMatchObject({ provider: 'openai', host: '8.8.8.8' });
    expect(JSON.stringify(audits)).not.toContain('token=abc');
  });

  it('the check says when the server does not know the model', async () => {
    stubServer(() => new Response('{}', { status: 404 }));
    const check = (await req('POST', `${personal}/check`)).json() as { ok: boolean; message?: string };
    expect(check.ok).toBe(false);
    expect(check.message).toMatch(/404.*m1/);
  });

  it('loads the model list of the server, with the saved key only for the saved base URL', async () => {
    const stub = stubServer(() => new Response(JSON.stringify({ data: [{ id: 'z' }, { id: 'a' }] }), { status: 200 }));
    const response = await req('POST', `${personal}/models`, { baseUrl: PUBLIC_URL });
    expect(response.statusCode).toBe(200);
    expect(response.json()).toEqual({ models: ['a', 'z'] });
    expect(stub.mock.calls[0]![0]).toBe('https://8.8.8.8/v1/models');
    expect((await req('POST', `${personal}/models`, { baseUrl: 'https://169.254.169.254/v1' })).statusCode).toBe(400);
    expect((await req('POST', `${personal}/models`, { baseUrl: 'https://192.168.0.2/v1' })).statusCode).toBe(400);
    expect(stub).toHaveBeenCalledTimes(1);
  });

  it('re-saving without a key keeps the saved key for the same base URL and drops it for another', async () => {
    const seen: Array<string | null> = [];
    const stub = vi.fn(async (_url: string, init?: RequestInit) => {
      seen.push(new Headers(init?.headers).get('authorization'));
      return new Response(JSON.stringify({ choices: [] }), { status: 200 });
    });
    vi.stubGlobal('fetch', stub);
    const target = { scope: 'user' as const, userId: owner.id };
    expect((await req('PUT', `${personal}/key`, { baseUrl: PUBLIC_URL, models: ['m1'], apiKey: 'sk-first' })).statusCode).toBe(200);
    expect(await getDecryptedProviderSecret('openai', target)).toBe('sk-first');

    expect((await req('PUT', `${personal}/key`, { baseUrl: `${PUBLIC_URL}/`, models: ['m1', 'm2'] })).statusCode).toBe(200);
    expect(await getDecryptedProviderSecret('openai', target)).toBe('sk-first');
    expect(seen.at(-1)).toBe('Bearer sk-first');

    expect((await req('PUT', `${personal}/key`, { baseUrl: 'https://1.1.1.1/v1', models: ['m1'] })).statusCode).toBe(200);
    expect(await getDecryptedProviderSecret('openai', target)).toBe('');
    expect(seen.at(-1)).toBeNull();

    expect((await req('PUT', `${personal}/key`, { baseUrl: 'https://1.1.1.1/v1', models: ['m1'], apiKey: 'sk-second' })).statusCode).toBe(200);
    expect((await req('PUT', `${personal}/key`, { baseUrl: 'https://1.1.1.1/v1', models: ['m1'], apiKey: '' })).statusCode).toBe(200);
    expect(await getDecryptedProviderSecret('openai', target)).toBe('');
    await req('DELETE', `${personal}/key`);
  });

  it('an instance admin may use a local server; the key info carries the config and never a key', async () => {
    stubServer(() => new Response(JSON.stringify({ choices: [] }), { status: 200 }));
    const saved = await req('PUT', `${admin}/key`, { baseUrl: 'http://localhost:11434/v1', models: ['llama3.1:8b'], apiKey: 'sk-instance-secret' });
    expect(saved.statusCode).toBe(200);
    const info = saved.json() as AssistantProviderKeyInfo;
    expect(info).toMatchObject({ provider: 'openai', scope: 'instance', configured: true, baseUrl: 'http://localhost:11434/v1', models: ['llama3.1:8b'] });
    expect(JSON.stringify(info)).not.toContain('sk-instance-secret');
    expect(((await req('GET', `${admin}/key`)).json() as AssistantProviderKeyInfo).baseUrl).toBe('http://localhost:11434/v1');

    stubServer(() => new Response(JSON.stringify({ data: [{ id: 'llama3.1:8b' }] }), { status: 200 }));
    expect((await req('POST', `${admin}/models`, { baseUrl: 'http://localhost:11434/v1' })).json()).toEqual({ models: ['llama3.1:8b'] });
    expect((await req('DELETE', `${admin}/key`)).statusCode).toBe(204);
  });
});
