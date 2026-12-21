/**
 * Probes and the traffic gate (spec §9), registered before any other hook or route: liveness never depends on
 * PostgreSQL or the lease; readiness says whether this process serves (in cluster mode: only the active leader). A
 * request reaching a pod that does not serve gets a plain 503, never a thrown error (no 5xx noise in error reporting).
 */
import type { FastifyInstance } from 'fastify';
import * as cluster from './index.js';

const PROBE_PATHS = new Set(['/healthz', '/api/health', '/readyz']);

let activeRequests = 0;

/** Admitted non-probe requests still running: the handover drain waits for them. */
export function activeRequestCount(): number {
  return activeRequests;
}

export interface Readiness {
  status: 200 | 503;
  body: Record<string, unknown>;
}

export function registerProbesAndGate(app: FastifyInstance, readiness: () => Promise<Readiness>, state: () => string = cluster.clusterState): void {
  app.addHook('onRequest', async (request, reply) => {
    const pathname = request.url.split('?')[0];
    if ((request.method === 'GET' || request.method === 'HEAD') && PROBE_PATHS.has(pathname)) return;
    if (!cluster.acceptsTraffic()) {
      return reply.status(503).header('Retry-After', '2').send({ error: 'instance is not ready to serve traffic', state: state() });
    }
    activeRequests++;
    let done = false;
    const release = () => {
      if (done) return;
      done = true;
      activeRequests--;
    };
    // Never request.raw 'close': under Node 24 it fires once the body is read, while the handler still runs.
    reply.raw.once('finish', release);
    reply.raw.once('close', release);
  });
  app.get('/healthz', async () => ({ ok: true }));
  app.get('/api/health', async () => ({ ok: true }));
  app.get('/readyz', async (_request, reply) => {
    const r = await readiness();
    return reply.status(r.status).send(r.body);
  });
}
