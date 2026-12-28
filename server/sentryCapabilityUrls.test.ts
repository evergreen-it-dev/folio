/**
 * Addresses that are a credential by themselves never reach the error reporting service: the token of an artifact
 * (/art/<token>/...) and the image of a Teams card (/a/teams-card/<token>.png). Real routes on a real socket, real SDK,
 * a transport that keeps the envelopes.
 */
import * as fs from 'node:fs/promises';
import * as path from 'node:path';
import type { AddressInfo } from 'node:net';
import type { FastifyInstance } from 'fastify';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { User } from '../shared/contracts.js';
import * as authStore from './auth/store.js';
import { deleteTestSpace, setUpTestSchema } from './db/testSchema.js';
import { __resetSentryForTests, flushSentry, initSentry } from './sentry.js';
import * as storage from './storage.js';

describe('capability addresses in traces', () => {
  let teardownSchema: () => Promise<void>;
  let app: FastifyInstance;
  let base: string;
  let space: string;
  let owner: User;
  const sent: Array<{ type: unknown; payload: Record<string, unknown> }> = [];

  beforeAll(async () => {
    teardownSchema = await setUpTestSchema();
    owner = await authStore.createUser({ email: 'owner@acme.example', name: 'Owner', passwordHash: 'x', isAdmin: false });
    space = (await storage.createSpace(`Reports ${Date.now()}`, owner.id)).slug;
    await authStore.setMembership(space, owner.id, 'admin');
    const bundle = path.join(storage.getSpaceDir(space), 'dash.artifact');
    await fs.mkdir(bundle, { recursive: true });
    await fs.writeFile(path.join(bundle, 'index.html'), '<html><head><title>Dash</title></head><body>Quarterly numbers</body></html>');
    await storage.scanSpace(space);

    const transport = () => ({
      send: async (envelope: unknown[]) => {
        for (const [header, payload] of envelope[1] as Array<[{ type: unknown }, Record<string, unknown>]>) sent.push({ type: header.type, payload });
        return {};
      },
      flush: async () => true,
    });
    initSentry({ SENTRY_DSN: 'https://key@reporting.acme.example/1', SENTRY_TRACES_SAMPLE_RATE: '1' }, { transport: transport as never });

    // Loaded after the SDK, as server/instrument.ts does.
    const { default: Fastify } = await import('fastify');
    const { registerArtifactServeRoutes } = await import('./artifact/serve.js');
    const { registerTeamsCardImageRoute } = await import('./integrations/chat/teamsCardImage.js');
    app = Fastify();
    registerArtifactServeRoutes(app);
    registerTeamsCardImageRoute(app);
    app.get('/share/:token', async () => 'ok');
    await app.listen({ port: 0, host: '127.0.0.1' });
    base = `http://127.0.0.1:${(app.server.address() as AddressInfo).port}`;
  });

  afterAll(async () => {
    await __resetSentryForTests();
    await app?.close();
    await deleteTestSpace(space).catch(() => {});
    await teardownSchema();
  });

  /** Every place of the recorded transactions that holds `secret`, after one request to `url`. */
  async function leaks(url: string, secret: string): Promise<string[]> {
    sent.length = 0;
    const res = await fetch(url);
    expect(res.status).toBe(200);
    await res.arrayBuffer();
    await new Promise((resolve) => setTimeout(resolve, 100));
    await flushSentry(1000);
    const found: string[] = [];
    const walk = (value: unknown, at: string): void => {
      if (typeof value === 'string' && value.includes(secret)) found.push(at);
      else if (value && typeof value === 'object') for (const [key, inner] of Object.entries(value)) walk(inner, `${at}.${key}`);
    };
    for (const item of sent) walk(item.payload, String(item.type));
    return found;
  }

  it('a share link is reported without its token (the rule that exists)', async () => {
    expect(await leaks(`${base}/share/SHARE-TOKEN-1`, 'SHARE-TOKEN-1')).toEqual([]);
    expect(sent.map((item) => item.type)).toContain('transaction');
  });

  it('an artifact file is reported without its token', async () => {
    const { signArtifactToken } = await import('./artifact/token.js');
    const page = (await storage.listEntries(space)).find((entry) => entry.kind === 'artifact')!;
    const token = signArtifactToken(page.id, owner.id);
    expect(await leaks(`${base}/art/${token}/index.html`, token)).toEqual([]);
  });

  it('a Teams card image is reported without its token', async () => {
    const { teamsCardImageUrl } = await import('./integrations/chat/teamsCardImage.js');
    const page = await storage.createPage({ space, parentPath: '', title: 'Roadmap', kind: 'doc' });
    const url = (await teamsCardImageUrl(await storage.requireEntry(page.id), owner, base))!;
    expect(url).toContain('/a/teams-card/');
    expect(await leaks(url, path.basename(url, '.png'))).toEqual([]);
  });
});
