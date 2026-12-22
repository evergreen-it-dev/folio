import { Client } from 'pg';
import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest';
import { setUpTestSchema } from '../db/testSchema.js';
import { getPool, newClusterLeaseClient } from '../db/pool.js';
import { getLocalSchemaVersion } from '../../db/migrate.js';
import { withBootLock } from '../bootLock.js';
import { parseClusterConfig, secretFingerprint } from './config.js';
import { ClusterCoordinator, runClusterBootMigrations, type CoordinatorHooks, type DrainContext } from './coordinator.js';
import type { ClusterVersion } from './version.js';

/**
 * The lease protocol against a real PostgreSQL: every coordinator is a "pod" with its own dedicated connection on one
 * shared schema, so claims, renewals, fences and the version gate contend exactly as between processes.
 */
let teardown: () => Promise<void>;
let me: ClusterVersion;
const SECRET = 'a-cluster-secret-of-at-least-32-bytes!';
const cfg = parseClusterConfig({
  FOLIO_CLUSTER_MODE: 'hot-standby',
  FOLIO_SECRET: SECRET,
  FOLIO_CLUSTER_LEASE_TTL_MS: '3000',
  FOLIO_CLUSTER_RENEW_INTERVAL_MS: '500',
  FOLIO_CLUSTER_LEASE_MARGIN_MS: '1000',
  FOLIO_CLUSTER_HANDOVER_TIMEOUT_MS: '4000',
});
const pods: ClusterCoordinator[] = [];

beforeAll(async () => {
  teardown = await setUpTestSchema();
  const local = await getLocalSchemaVersion();
  me = { ...local, codeVersion: '0.4.14' };
});

afterEach(async () => {
  for (const p of pods.splice(0)) await p.kill();
  await getPool().query(`UPDATE cluster_instance_lease SET holder_pod_id = NULL, lease_until = to_timestamp(0) WHERE id = 1`);
  await getPool().query('DELETE FROM cluster_pods');
  await getPool().query('DELETE FROM cluster_meta');
  await getPool().query(`DELETE FROM schema_migrations WHERE name LIKE '999_%'`);
});

afterAll(async () => {
  await teardown();
});

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

async function waitFor(cond: () => boolean | Promise<boolean>, timeoutMs = 10_000, label = 'condition'): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (!(await cond())) {
    if (Date.now() > deadline) throw new Error(`timed out waiting for ${label}`);
    await sleep(25);
  }
}

interface Trace {
  acquired: number;
  drained: DrainContext['reason'][];
  fenced: string[];
  migrations: number;
}

function pod(opts: { version?: Partial<ClusterVersion>; acquireMs?: number; drainMs?: number; migrationsApplied?: boolean; newClient?: () => Client } = {}): { c: ClusterCoordinator; t: Trace } {
  const t: Trace = { acquired: 0, drained: [], fenced: [], migrations: 0 };
  const hooks: CoordinatorHooks = {
    async acquire(ctx) {
      t.acquired++;
      const end = Date.now() + (opts.acquireMs ?? 0);
      while (Date.now() < end) {
        if (!ctx.isStillAcquiring()) return;
        await sleep(50);
      }
    },
    async drain(ctx) {
      t.drained.push(ctx.reason);
      if (opts.drainMs) await sleep(Math.min(opts.drainMs, ctx.remainingMs()));
    },
    async fenceLocal(reason) {
      t.fenced.push(reason);
    },
    afterRelease() {},
    async runMigrations() {
      t.migrations++;
      return 'applied';
    },
    exitHard() {
      throw new Error('exitHard called');
    },
  };
  const c = new ClusterCoordinator({
    config: cfg,
    me: { ...me, ...opts.version },
    hooks,
    newClient: opts.newClient ?? newClusterLeaseClient,
    migrationsApplied: opts.migrationsApplied ?? true,
    log: () => undefined,
  });
  pods.push(c);
  return { c, t };
}

async function leaseRow(): Promise<{ holder_pod_id: string | null; term: string }> {
  const { rows } = await getPool().query<{ holder_pod_id: string | null; term: string }>('SELECT holder_pod_id, term FROM cluster_instance_lease WHERE id = 1');
  return rows[0]!;
}

describe('cluster lease (AC3, AC4)', () => {
  it('AC3: one pod claims and serves, the other waits; the standby takes over once the leader dies, even through an acquisition longer than the TTL', async () => {
    const { c: p1 } = pod();
    await p1.registerPod();
    await p1.start('standby');
    await waitFor(() => p1.state === 'active', 5_000, 'P1 active');
    const term1 = p1.term;
    expect((await leaseRow()).holder_pod_id).toBe(p1.podId);
    expect(p1.isServing()).toBe(true);

    const { c: p2, t: t2 } = pod({ acquireMs: 4_500 }); // longer than the 3 s TTL: renewals must carry it
    await p2.registerPod();
    await p2.start('standby');
    await sleep(800);
    expect(p2.state).toBe('standby');
    expect(p2.getHeldLease()).toBeNull();
    expect(p2.isServing()).toBe(false);

    await p1.kill(); // kill -9: no release
    await waitFor(() => p2.state === 'acquiring', 8_000, 'P2 acquiring');
    expect(p2.term).toBe(term1 + 1n);
    await waitFor(() => p2.state === 'active', 10_000, 'P2 active after a long acquisition');
    expect(t2.acquired).toBe(1);
    expect(t2.drained).toEqual([]);
    expect(p2.getHeldLease()?.term).toBe(term1 + 1n);
    expect((await leaseRow()).holder_pod_id).toBe(p2.podId);
  }, 30_000);

  it('AC4: a frozen renew is fenced by the monotonic deadline; the pod comes back under a new pod id', async () => {
    const { c: p1, t } = pod();
    await p1.registerPod();
    await p1.start('standby');
    await waitFor(() => p1.state === 'active', 5_000, 'P1 active');
    const oldPod = p1.podId;
    // Saturating the pool changes nothing: the lease connection is not in it.
    const held = await Promise.all(Array.from({ length: 10 }, () => getPool().connect()));
    try {
      await sleep(1_200);
      expect(p1.state).toBe('active');
    } finally {
      for (const h of held) h.release();
    }
    p1.freezeRenew(true);
    const frozenAt = performance.now();
    await waitFor(() => p1.state === 'fenced' || p1.state === 'standby', 5_000, 'fence');
    expect(performance.now() - frozenAt).toBeLessThan(cfg.leaseTtlMs);
    expect(t.fenced[0]).toMatch(/local lease deadline exceeded/);
    expect(p1.getHeldLease()).toBeNull();
    expect(p1.registry.size).toBe(0);
    p1.freezeRenew(false);
    await p1.fenceSettled();
    expect(p1.state).toBe('standby');
    expect(p1.podId).not.toBe(oldPod);
    const { rows } = await getPool().query<{ fenced: boolean }>('SELECT fenced_at IS NOT NULL AS fenced FROM cluster_pods WHERE id = $1', [oldPod]);
    expect(rows[0]?.fenced).toBe(true);
    // Its old lease expires, then it may lead again (a new term).
    await waitFor(() => p1.state === 'active', 8_000, 'P1 active again');
    expect(p1.fencesCount).toBe(1);
  }, 30_000);

  it('AC4: a late renew answer that arrives after a fence never re-arms the pod', async () => {
    let delayRenew = false;
    let released!: () => void;
    const gate = new Promise<void>((r) => (released = r));
    const newClient = () => {
      const client = newClusterLeaseClient();
      const original = client.query.bind(client) as (...a: unknown[]) => Promise<unknown>;
      (client as unknown as { query: (...a: unknown[]) => Promise<unknown> }).query = async (...args: unknown[]) => {
        if (delayRenew && typeof args[0] === 'string' && (args[0] as string).includes('UPDATE cluster_instance_lease SET lease_until')) await gate;
        return original(...args);
      };
      return client;
    };
    const { c: p1 } = pod({ newClient });
    await p1.registerPod();
    await p1.start('standby');
    await waitFor(() => p1.state === 'active', 5_000, 'P1 active');
    delayRenew = true;
    const inflight = p1.tick();
    await sleep(100);
    p1.fencePod('test fence');
    expect(p1.getHeldLease()).toBeNull();
    released();
    await inflight;
    expect(p1.getHeldLease()).toBeNull();
    expect(p1.isServing()).toBe(false);
    expect(['fenced', 'standby']).toContain(p1.state);
  }, 20_000);

  it('never serves if the claim connection dies between UPDATE and COMMIT', async () => {
    const { c, t } = pod({ newClient: () => {
      const client = newClusterLeaseClient();
      const query = client.query.bind(client) as (...args: unknown[]) => Promise<unknown>;
      (client as unknown as { query: typeof query }).query = async (...args) => {
        const result = await query(...args);
        if (String(args[0]).includes('term = term + 1')) client.emit('error', new Error('connection lost'));
        return result;
      };
      return client;
    } });
    await c.registerPod();
    await c.start('standby');
    expect((await leaseRow()).holder_pod_id).toBeNull();
    expect(t.acquired).toBe(0);
    expect(c.isServing()).toBe(false);
  });

  it('never steals a live instance lease when the separate pod heartbeat expires', async () => {
    const { c: leader } = pod();
    await leader.registerPod();
    await leader.start('standby');
    await waitFor(() => leader.isServing());
    leader.freezeRenew(true);
    await getPool().query('UPDATE cluster_pods SET lease_until = now() WHERE id = $1', [leader.podId]);
    const { c: standby } = pod();
    await standby.registerPod();
    await standby.start('standby');
    expect(leader.isServing()).toBe(true);
    expect(standby.state).toBe('standby');
    expect((await leaseRow()).holder_pod_id).toBe(leader.podId);
  });

  it('a claim never runs while another pod holds the boot lock (migrations)', async () => {
    const { c: p1 } = pod();
    await p1.registerPod();
    let release!: () => void;
    const holding = new Promise<void>((r) => (release = r));
    let locked!: () => void;
    const isLocked = new Promise<void>((r) => (locked = r));
    const lock = withBootLock(getPool(), async () => {
      locked();
      await holding;
    });
    await isLocked;
    await p1.start('standby');
    await sleep(1_000);
    expect(p1.state).toBe('standby');
    release();
    await lock;
    await waitFor(() => p1.state === 'active', 5_000, 'claim after the boot lock');
  }, 20_000);
});

describe('version gate (AC5)', () => {
  it('a newer pod makes the leader step down (renewing through the drain) and the older standby go outdated; the newer pod claims', async () => {
    const { c: old, t: tOld } = pod();
    await old.registerPod();
    await old.start('standby');
    await waitFor(() => old.state === 'active', 5_000, 'old active');
    const { c: old2 } = pod();
    await old2.registerPod();
    await old2.start('standby');
    await sleep(500);
    expect(old2.state).toBe('standby');

    const { c: neo } = pod({ version: { codeVersion: '0.4.15' } });
    await neo.registerPod();
    await waitFor(() => old.state === 'outdated', 8_000, 'old outdated');
    expect(tOld.drained).toEqual(['version']);
    await waitFor(() => old2.state === 'outdated', 5_000, 'old2 outdated');
    expect((await leaseRow()).holder_pod_id).toBeNull();
    await neo.start('standby');
    await waitFor(() => neo.state === 'active', 5_000, 'new active');
    expect(old.getHeldLease()).toBeNull();
    expect(old2.getHeldLease()).toBeNull();
  }, 30_000);

  it('failed canary: the newer pod dies before migrating, the old ones recover (and one that skipped migrations runs them first)', async () => {
    const { c: old } = pod();
    await old.registerPod();
    await old.start('standby');
    await waitFor(() => old.state === 'active', 5_000, 'old active');
    const { c: bad } = pod({ version: { codeVersion: '0.4.15' } });
    await bad.registerPod();
    bad.startLoops();
    await waitFor(() => old.state === 'outdated', 8_000, 'old outdated');
    const { c: mid, t: tMid } = pod({ migrationsApplied: false });
    await mid.registerPod();
    await mid.start('outdated');
    await bad.kill(); // crashed before its first migration: schema_migrations unchanged
    await waitFor(() => old.state === 'active' || mid.state === 'active', 12_000, 'a recovered pod leads again');
    await waitFor(() => mid.state === 'standby' || mid.state === 'active', 5_000, 'mid recovered');
    expect(tMid.migrations).toBeGreaterThanOrEqual(1);
    expect(mid.migrationsApplied).toBe(true);
  }, 30_000);

  it('a migration this build does not know keeps it outdated for good (partial canary migration)', async () => {
    const { c: old } = pod();
    await old.registerPod();
    await old.start('standby');
    await waitFor(() => old.state === 'active', 5_000, 'old active');
    await getPool().query(`INSERT INTO schema_migrations (name) VALUES ('999_future_canary.sql')`);
    await waitFor(() => old.state === 'outdated', 8_000, 'old outdated after the floor moved');
    await sleep(cfg.leaseTtlMs + 500);
    expect(old.state).toBe('outdated');
    const r = await runClusterBootMigrations({ pool: getPool(), me, secretFingerprint: null, selfPodId: () => null, syncEnvProviders: async () => {}, budgetMs: 1_000 });
    expect(r).toBe('hard_outdated');
  }, 30_000);

  it('same-version graceful rollover: SIGTERM on the leader hands over to the standby at once', async () => {
    const { c: p1, t: t1 } = pod();
    await p1.registerPod();
    await p1.start('standby');
    await waitFor(() => p1.state === 'active', 5_000, 'P1 active');
    const { c: p2 } = pod();
    await p2.registerPod();
    await p2.start('standby');
    const t0 = performance.now();
    await p1.beginStepDown('sigterm');
    expect(p1.state).toBe('stopped');
    expect(t1.drained).toEqual(['sigterm']);
    await waitFor(() => p2.state === 'active', 5_000, 'P2 active');
    // The NOTIFY wakes the standby: well under the TTL.
    expect(performance.now() - t0).toBeLessThan(cfg.leaseTtlMs);
  }, 20_000);
});

describe('boot migrations and the shared secret (AC2)', () => {
  it('refuses a different FOLIO_SECRET while a pod is live, adopts it after a full stop', async () => {
    const fpA = secretFingerprint(SECRET);
    const fpB = secretFingerprint(`${SECRET}-rotated`);
    const base = { pool: getPool(), me, selfPodId: () => null, syncEnvProviders: async () => {}, budgetMs: 2_000 };
    expect(await runClusterBootMigrations({ ...base, secretFingerprint: fpA })).toBe('applied');
    const { c: live } = pod();
    await live.registerPod();
    await expect(runClusterBootMigrations({ ...base, secretFingerprint: fpB })).rejects.toThrow(/FOLIO_SECRET does not match/);
    await live.deregister();
    expect(await runClusterBootMigrations({ ...base, secretFingerprint: fpB })).toBe('applied');
    const { rows } = await getPool().query<{ secret_fingerprint: string }>('SELECT secret_fingerprint FROM cluster_meta WHERE id = 1');
    expect(rows[0]?.secret_fingerprint).toBe(fpB);
  }, 20_000);

  it('waits while a live older leader drains instead of migrating under it, and stops waiting for a newer pod', async () => {
    const { c: older } = pod({ version: { codeVersion: '0.4.13' }, drainMs: 2_500 });
    await older.registerPod();
    await older.start('standby');
    await waitFor(() => older.state === 'active', 5_000, 'older active');
    const { c: booting } = pod();
    await booting.registerPod();
    booting.startLoops();
    await waitFor(() => older.state === 'draining', 5_000, 'older draining');
    // Draining still holds the lease: a short budget runs out.
    await expect(booting.waitForOlderLeader(500)).rejects.toThrow(/older pod still holds/);
    const { c: booting2 } = pod();
    await booting2.registerPod();
    booting2.startLoops();
    expect(await booting2.waitForOlderLeader(6_000)).toBe('clear');
    expect(older.state).toBe('outdated');
    const { c: newer } = pod({ version: { codeVersion: '0.5.0' } });
    await newer.registerPod();
    const { c: booting3 } = pod();
    await booting3.registerPod();
    expect(await booting3.waitForOlderLeader(2_000)).toBe('superseded');
  }, 20_000);

  it.each(['hangs', 'rejects'])('exits hard without releasing the lease when hooks.drain %s', async (failure) => {
    let exitedHard = false;
    const shortCfg = parseClusterConfig({
      FOLIO_CLUSTER_MODE: 'hot-standby',
      FOLIO_SECRET: SECRET,
      FOLIO_CLUSTER_LEASE_TTL_MS: '4000',
      FOLIO_CLUSTER_RENEW_INTERVAL_MS: '1000',
      FOLIO_CLUSTER_LEASE_MARGIN_MS: '1000',
      FOLIO_CLUSTER_HANDOVER_TIMEOUT_MS: '2000',
    });
    const c = new ClusterCoordinator({
      config: shortCfg,
      me,
      hooks: {
        acquire: async () => {},
        drain: () => failure === 'hangs' ? new Promise<void>(() => {}) : Promise.reject(new Error('flush failed')),
        fenceLocal: () => new Promise<void>(() => {}), // async cleanup (e.g. warm slot) also hangs
        afterRelease: () => {},
        runMigrations: async () => 'applied',
        exitHard: () => {
          exitedHard = true;
        },
      },
      newClient: newClusterLeaseClient,
      migrationsApplied: true,
      log: () => {},
    });
    pods.push(c);
    await c.registerPod();
    await c.start('standby');
    await waitFor(() => c.state === 'active', 5_000, 'active');
    const t0 = performance.now();
    await c.beginStepDown('sigterm');
    expect(exitedHard).toBe(true);
    expect(c.state).toBe('fenced');
    expect(c.getHeldLease()).toBeNull();
    expect(performance.now() - t0).toBeLessThan(3_500);
    // Lease was NOT prematurely released in PG; standby waits for lease_until to expire.
    expect((await leaseRow()).holder_pod_id).toBe(c.podId);
  }, 15_000);

  it('backs off on persistent acquisition failures instead of spinning tight fence/term loops', async () => {
    const fastCfg = parseClusterConfig({
      FOLIO_CLUSTER_MODE: 'hot-standby',
      FOLIO_SECRET: SECRET,
      FOLIO_CLUSTER_LEASE_TTL_MS: '4000',
      FOLIO_CLUSTER_RENEW_INTERVAL_MS: '500',
      FOLIO_CLUSTER_LEASE_MARGIN_MS: '1000',
      FOLIO_CLUSTER_HANDOVER_TIMEOUT_MS: '3000',
    });
    const c = new ClusterCoordinator({
      config: fastCfg,
      me,
      hooks: {
        acquire: async () => {
          throw new Error('simulated read-only volume');
        },
        drain: async () => {},
        fenceLocal: async () => {},
        afterRelease: () => {},
        runMigrations: async () => 'applied',
        exitHard: () => {},
      },
      newClient: newClusterLeaseClient,
      migrationsApplied: true,
      log: () => {},
    });
    pods.push(c);
    await c.registerPod();
    await c.start('standby');
    // After fencing, even this pod must wait for the previous instance lease to expire.
    await sleep(2_200);
    expect(c.fencesCount).toBe(1);
    await waitFor(() => c.fencesCount === 2, fastCfg.leaseTtlMs, 'retry after expiry');
  }, 10_000);
});
