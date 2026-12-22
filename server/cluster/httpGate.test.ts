import Fastify from 'fastify';
import { afterEach, describe, expect, it } from 'vitest';
import { shouldServeSpaFallback } from '../spaFallback.js';
import { parseClusterConfig } from './config.js';
import * as cluster from './index.js';
import { activeRequestCount, registerProbesAndGate } from './httpGate.js';

let serving = true;

function app() {
  const a = Fastify();
  registerProbesAndGate(a, async () => (serving ? { status: 200, body: { ok: true } } : { status: 503, body: { ok: false } }));
  a.get('/api/ok', async () => ({ ok: true }));
  a.get('/api/boom', async () => {
    throw new Error('boom');
  });
  a.get('/api/slow', async () => {
    await new Promise((r) => setTimeout(r, 200));
    return { ok: true };
  });
  return a;
}

afterEach(() => {
  cluster.setClusterRuntime(null);
  cluster.configureCluster(null);
  serving = true;
});

describe('probes and traffic gate', () => {
  it('AC1: single-instance mode serves everything; /healthz and /readyz are never SPA routes', async () => {
    const a = app();
    expect((await a.inject({ method: 'GET', url: '/healthz' })).json()).toEqual({ ok: true });
    expect((await a.inject({ method: 'HEAD', url: '/healthz' })).statusCode).toBe(200);
    expect((await a.inject({ method: 'GET', url: '/api/health' })).statusCode).toBe(200);
    expect((await a.inject({ method: 'GET', url: '/readyz' })).statusCode).toBe(200);
    expect((await a.inject({ method: 'GET', url: '/api/ok' })).statusCode).toBe(200);
    expect(shouldServeSpaFallback('GET', '/healthz')).toBe(false);
    expect(shouldServeSpaFallback('GET', '/readyz')).toBe(false);
    await a.close();
  });

  it('AC3: a pod that does not serve answers 503 + Retry-After to everything but the probes, without counting it', async () => {
    cluster.configureCluster(parseClusterConfig({ FOLIO_CLUSTER_MODE: 'hot-standby', FOLIO_SECRET: 'x'.repeat(32) }));
    cluster.setClusterRuntime({ state: 'standby', podId: 'p', isServing: () => false, getHeldLease: () => null, fencePod: () => {} });
    serving = false;
    const a = app();
    expect((await a.inject({ method: 'GET', url: '/healthz' })).statusCode).toBe(200);
    expect((await a.inject({ method: 'GET', url: '/readyz' })).statusCode).toBe(503);
    for (const url of ['/api/ok', '/', '/files/x/y.png', '/mcp']) {
      const r = await a.inject({ method: 'GET', url });
      expect(r.statusCode).toBe(503);
      expect(r.headers['retry-after']).toBe('2');
      expect(r.json()).toMatchObject({ state: 'standby' });
    }
    expect((await a.inject({ method: 'POST', url: '/readyz' })).statusCode).toBe(503); // only GET/HEAD probes pass
    expect(activeRequestCount()).toBe(0);
    await a.close();
  });

  it('AC6: admitted requests are counted once and released on normal and error responses alike', async () => {
    const a = app();
    await a.listen({ port: 0, host: '127.0.0.1' });
    const base = `http://127.0.0.1:${(a.server.address() as { port: number }).port}`;
    const slow = fetch(`${base}/api/slow`);
    await new Promise((r) => setTimeout(r, 50));
    expect(activeRequestCount()).toBe(1);
    await slow;
    expect((await fetch(`${base}/api/boom`)).status).toBe(500);
    expect((await fetch(`${base}/api/ok`)).status).toBe(200);
    await new Promise((r) => setTimeout(r, 20));
    expect(activeRequestCount()).toBe(0);
    await a.close();
  });

  it('does not let a running request borrow a later lease or report readiness after losing it', async () => {
    let generation = 1;
    cluster.configureCluster(parseClusterConfig({ FOLIO_CLUSTER_MODE: 'hot-standby', FOLIO_SECRET: 'x'.repeat(32) }));
    cluster.setClusterRuntime({
      state: 'active', podId: 'p', isServing: () => serving, fencePod: () => {},
      getHeldLease: () => ({ podId: 'p', generation, term: BigInt(generation) }),
    });
    const a = Fastify();
    registerProbesAndGate(a, async () => {
      serving = false;
      return { status: 200, body: { ok: true } };
    });
    a.post('/write', async () => {
      await Promise.resolve();
      generation++;
      return { allowed: !!cluster.getHeldLease() };
    });
    expect((await a.inject({ method: 'POST', url: '/write' })).json()).toEqual({ allowed: false });
    expect((await a.inject({ method: 'GET', url: '/readyz' })).statusCode).toBe(503);
    await a.close();
  });

  it('reports custom schema-outdated state on non-probe 503 responses', async () => {
    cluster.configureCluster(parseClusterConfig({ FOLIO_CLUSTER_MODE: 'hot-standby', FOLIO_SECRET: 'x'.repeat(32) }));
    const a = Fastify();
    registerProbesAndGate(a, async () => ({ status: 503, body: { ok: false, state: 'outdated', reason: 'schema_outdated' } }), () => 'outdated');
    a.get('/api/ok', async () => ({ ok: true }));
    const r = await a.inject({ method: 'GET', url: '/api/ok' });
    expect(r.statusCode).toBe(503);
    expect(r.json()).toMatchObject({ state: 'outdated' });
    await a.close();
  });
});
