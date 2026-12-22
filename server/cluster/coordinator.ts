/**
 * The instance lease (issue #39, stage 2, spec §4-§5, §7): one PostgreSQL row names the pod that owns every space.
 * The lease lives on a dedicated connection; a monotonic local deadline fences the pod even when that connection hangs.
 *
 *   starting -> standby -(claim)-> acquiring -(recovery)-> active -(step-down)-> draining -> outdated / exit
 *   any lease-holding state -(lease lost)-> fenced -(PG back, new pod id)-> standby / outdated
 */
import type { Client, Pool } from 'pg';
import { ulid } from 'ulidx';
import { migrateOnClient } from '../../db/migrate.js';
import { BOOT_LOCK_ID_SQL, BOOT_LOCK_KEY, withBootLock } from '../bootLock.js';
import type { ClusterConfig } from './config.js';
import type { ClusterRuntime, HeldLease } from './index.js';
import { PodRegistry } from './registry.js';
import { compareClusterVersion, compareSchemaFloor, isSuperseded, isUndefinedTable, podVersion, readAppliedFloor, readLivePods, type ClusterVersion, type Queryable } from './version.js';

export type PodState = 'starting' | 'standby' | 'acquiring' | 'active' | 'draining' | 'outdated' | 'fenced' | 'stopped';
export const LEASE_HOLDING_STATES: ReadonlySet<PodState> = new Set(['acquiring', 'active', 'draining']);

export type BootMigrationResult = 'applied' | 'hard_outdated' | 'superseded';

export interface AcquireContext {
  podId: string;
  term: bigint;
  generation: number;
  signal: AbortSignal;
  isStillAcquiring(): boolean;
}

export interface DrainContext {
  reason: 'sigterm' | 'version';
  remainingMs(): number;
  /** The lease is still ours (no fence since the drain began). */
  stillHolding(): boolean;
}

export interface CoordinatorHooks {
  /** Acquisition recovery (spec §6.2); checks ctx.isStillAcquiring() between steps. */
  acquire(ctx: AcquireContext): Promise<void>;
  /** Handover drain steps 2-7 (spec §7), bounded by ctx.remainingMs(). */
  drain(ctx: DrainContext): Promise<void>;
  /** Local fencing beyond the registry: rooms, sockets, runs, caches. Never writes a repo file or ydoc_state. */
  fenceLocal(reason: string): Promise<void>;
  /** After the lease is released (getHeldLease() is null): drops path caches. */
  afterRelease(): Promise<void> | void;
  /** runClusterBootMigrations for a pod recovering from 'outdated'. */
  runMigrations(): Promise<BootMigrationResult>;
  /** Step-down could not interrupt acquisition in time: the process ends without releasing (the lease expires). */
  exitHard(): void;
}

export interface CoordinatorOptions {
  config: ClusterConfig;
  me: ClusterVersion;
  hooks: CoordinatorHooks;
  newClient: () => Client;
  migrationsApplied: boolean;
  log?: (msg: string) => void;
}

const sleep = (ms: number) => new Promise<void>((r) => setTimeout(r, ms).unref?.());

function secs(ms: number): number {
  return ms / 1000;
}

function isSqlError(err: unknown): boolean {
  return typeof (err as { code?: unknown } | null)?.code === 'string' && /^[0-9A-Z]{5}$/.test((err as { code: string }).code);
}

export class ClusterCoordinator implements ClusterRuntime {
  state: PodState = 'starting';
  podId: string = ulid();
  term = 0n;
  generation = 0;
  fencesCount = 0;
  migrationsApplied: boolean;
  readonly registry = new PodRegistry();

  private localDeadlineMs = 0;
  private client: Client | null = null;
  private connecting: Promise<Client> | null = null;
  private renewTimer: NodeJS.Timeout | undefined;
  private watchdogTimer: NodeJS.Timeout | undefined;
  private renewInFlight: Promise<void> | null = null;
  private renewPaused = false;
  private kickTimer: NodeJS.Timeout | undefined;
  private acquiringPromise: Promise<void> | null = null;
  private acquiringAbort: AbortController | null = null;
  private stepDownPromise: Promise<void> | null = null;
  private migrationRecoveryPromise: Promise<void> | null = null;
  private acquireFailures = 0;
  private fencePromise: Promise<void> | null = null;
  private stopped = false;
  private readonly log: (msg: string) => void;

  constructor(private readonly opts: CoordinatorOptions) {
    this.migrationsApplied = opts.migrationsApplied;
    // eslint-disable-next-line no-console
    this.log = opts.log ?? ((m) => console.log(m));
  }

  private get cfg(): ClusterConfig {
    return this.opts.config;
  }

  // --- predicates ----------------------------------------------------------------

  isServing(): boolean {
    return this.state === 'active' && performance.now() < this.localDeadlineMs;
  }

  getHeldLease(): HeldLease | null {
    if (!LEASE_HOLDING_STATES.has(this.state) || performance.now() >= this.localDeadlineMs) return null;
    return { podId: this.podId, term: this.term, generation: this.generation };
  }

  /** Test and probe hook: milliseconds left before the local deadline (0 when not holding). */
  deadlineRemainingMs(): number {
    return Math.max(0, this.localDeadlineMs - performance.now());
  }

  // --- dedicated connection ------------------------------------------------------

  private async getClient(): Promise<Client> {
    if (this.client) return this.client;
    if (this.connecting) return this.connecting;
    const c = this.opts.newClient();
    this.connecting = (async () => {
      c.on('error', () => this.dropClient(c));
      c.on('notification', (msg) => {
        if (msg.channel === 'folio_cluster') this.kick();
      });
      try {
        await c.connect();
        await c.query('LISTEN folio_cluster');
      } catch (err) {
        this.dropClient(c);
        throw err;
      }
      this.client = c;
      return c;
    })().finally(() => {
      this.connecting = null;
    });
    return this.connecting;
  }

  private dropClient(c: Client | null = this.client): void {
    if (!c) return;
    if (this.client === c) this.client = null;
    // A socket hung on a cut network would keep end() waiting: destroy it.
    (c as unknown as { connection?: { stream?: { destroy?: () => void } } }).connection?.stream?.destroy?.();
    c.end().catch(() => undefined);
  }

  private async q<R extends object = Record<string, unknown>>(sql: string, params?: unknown[]): Promise<{ rows: R[]; rowCount: number }> {
    const c = await this.getClient();
    try {
      const r = await c.query<R>(sql, params);
      return { rows: r.rows, rowCount: r.rowCount ?? 0 };
    } catch (err) {
      if (!isSqlError(err)) this.dropClient(c);
      throw err;
    }
  }

  private readonly qq: Queryable = { query: (s, p) => this.q(s, p) };

  private async tx<T>(fn: (client: Client) => Promise<T>): Promise<T> {
    // Never reconnect mid-transaction. COMMIT on a fresh session would succeed
    // with a warning even though the old session rolled back the claim.
    const client = await this.getClient();
    try {
      await client.query('BEGIN');
      const result = await fn(client);
      const commit = await client.query('COMMIT');
      if (commit.command !== 'COMMIT') throw new Error('cluster transaction rolled back');
      return result;
    } catch (err) {
      await client.query('ROLLBACK').catch(() => this.dropClient(client));
      throw err;
    }
  }

  // --- registration ----------------------------------------------------------------

  /** Inserts this pod's row (or revives it) and tells the others a version registered. False when cluster_pods does not exist yet. */
  async registerPod(): Promise<boolean> {
    try {
      await this.q(
        `INSERT INTO cluster_pods (id, code_version, migration_count, max_migration, lease_until)
         VALUES ($1, $2, $3, $4, now() + make_interval(secs => $5))
         ON CONFLICT (id) DO UPDATE SET lease_until = EXCLUDED.lease_until, draining = false, fenced_at = NULL,
           code_version = EXCLUDED.code_version, migration_count = EXCLUDED.migration_count, max_migration = EXCLUDED.max_migration`,
        [this.podId, this.opts.me.codeVersion, this.opts.me.migrationCount, this.opts.me.maxMigration, secs(this.cfg.leaseTtlMs)],
      );
    } catch (err) {
      if (isUndefinedTable(err)) return false;
      throw err;
    }
    await this.q(`SELECT pg_notify('folio_cluster', 'version')`);
    return true;
  }

  /** Starts the renew loop and the watchdog. In 'starting' they only keep the pod row alive. */
  startLoops(): void {
    if (this.renewTimer) return;
    this.renewTimer = setInterval(() => void this.tick(), this.cfg.renewIntervalMs);
    this.renewTimer.unref?.();
    this.watchdogTimer = setInterval(() => this.watchdog(), 250);
    this.watchdogTimer.unref?.();
  }

  /** Enters the given state after boot and tries to claim at once. */
  async start(initial: 'standby' | 'outdated'): Promise<void> {
    this.state = initial;
    this.startLoops();
    await this.tick();
  }

  /**
   * Boot step 3: waits until no older pod holds a live lease, or until a newer pod shows up ('superseded').
   * Throws past the budget: never migrate under an active older writer.
   */
  async waitForOlderLeader(budgetMs: number): Promise<'clear' | 'superseded'> {
    const deadline = performance.now() + budgetMs;
    for (;;) {
      try {
        const live = await readLivePods(this.qq, this.podId);
        if (live.some((p) => compareClusterVersion(podVersion(p), this.opts.me) > 0)) return 'superseded';
        const { rows } = await this.q<{ holder_pod_id: string | null; live: boolean; code_version: string | null; migration_count: number | null; max_migration: string | null }>(
          `SELECT l.holder_pod_id, l.lease_until > now() AS live, p.code_version, p.migration_count, p.max_migration
             FROM cluster_instance_lease l LEFT JOIN cluster_pods p ON p.id = l.holder_pod_id WHERE l.id = 1`,
        );
        const h = rows[0];
        if (!h || !h.holder_pod_id || !h.live || h.holder_pod_id === this.podId) return 'clear';
        if (h.code_version !== null && compareClusterVersion({ codeVersion: h.code_version, migrationCount: h.migration_count!, maxMigration: h.max_migration! }, this.opts.me) >= 0) return 'clear';
      } catch (err) {
        if (isUndefinedTable(err)) return 'clear';
        if (performance.now() >= deadline) throw err;
      }
      if (performance.now() >= deadline) {
        await this.deregister();
        throw new Error('[cluster] an older pod still holds the instance lease past the wait budget; refusing to migrate under it');
      }
      await sleep(250);
    }
  }

  /** Expires this pod's row (best effort). */
  async deregister(): Promise<void> {
    await this.q(`UPDATE cluster_pods SET draining = true, lease_until = now() WHERE id = $1`, [this.podId]).catch(() => undefined);
  }

  // --- renew loop ------------------------------------------------------------------

  /** Runs a tick soon (a NOTIFY on folio_cluster: a pod registered or released). */
  private kick(): void {
    if (this.kickTimer || this.stopped) return;
    this.kickTimer = setTimeout(() => {
      this.kickTimer = undefined;
      void this.tick();
    }, 20);
    this.kickTimer.unref?.();
  }

  tick(): Promise<void> {
    if (this.renewInFlight) return this.renewInFlight;
    if (this.stopped || this.renewPaused || this.state === 'fenced' || this.state === 'stopped') return Promise.resolve();
    const p = this.renewOnce()
      .catch((err) => {
        if (!this.stopped) this.log(`[cluster] renew failed: ${err instanceof Error ? err.message : String(err)}`);
      })
      .finally(() => {
        if (this.renewInFlight === p) this.renewInFlight = null;
      });
    this.renewInFlight = p;
    return p;
  }

  private async renewOnce(): Promise<void> {
    const reqGen = this.generation;
    const sentAt = performance.now();
    const state = this.state;
    const holding = LEASE_HOLDING_STATES.has(state);
    let lostLease = false;
    const result = await this.tx(async (client) => {
      const pod = await client.query(`UPDATE cluster_pods SET lease_until = now() + make_interval(secs => $2) WHERE id = $1 AND fenced_at IS NULL`, [this.podId, secs(this.cfg.leaseTtlMs)]);
      if (holding) {
        const r = await client.query(
          `UPDATE cluster_instance_lease SET lease_until = now() + make_interval(secs => $3)
            WHERE id = 1 AND holder_pod_id = $1 AND term = $2 AND lease_until > now() RETURNING term`,
          [this.podId, this.term.toString(), secs(this.cfg.leaseTtlMs)],
        );
        if (r.rowCount === 0) {
          lostLease = true;
          throw new Error('lease lost');
        }
      }
      const floor = await readAppliedFloor(client);
      const live = await readLivePods(client, this.podId);
      return { podRowAlive: (pod.rowCount ?? 0) > 0, floor, live };
    }).catch((err) => {
      if (lostLease) return null;
      throw err;
    });
    if (reqGen !== this.generation) return; // a fence (or a claim) happened meanwhile: this answer is stale
    if (result === null) {
      this.fencePod('instance lease lost in database');
      return;
    }
    if (holding) {
      if (!result.podRowAlive) {
        this.fencePod('pod row lost while holding the lease');
        return;
      }
      if (LEASE_HOLDING_STATES.has(this.state)) this.localDeadlineMs = sentAt + this.cfg.leaseTtlMs - this.cfg.leaseMarginMs;
    } else if (!result.podRowAlive && (this.state === 'standby' || this.state === 'outdated' || this.state === 'starting')) {
      await this.registerPod().catch(() => undefined);
    }
    const superseded = isSuperseded(this.opts.me, result.floor, result.live);
    const floorCmp = compareSchemaFloor(this.opts.me, result.floor);
    if (this.state === 'starting') return;
    if (superseded) {
      if (this.state === 'standby') this.enterOutdated('a newer version is live');
      else if (this.state === 'acquiring' || this.state === 'active') void this.beginStepDown('version');
      return;
    }
    if (this.state === 'outdated') {
      if (!this.migrationsApplied || floorCmp > 0) {
        this.recoverMigrations();
        return;
      }
      if (floorCmp === 0) {
        await this.q(`UPDATE cluster_pods SET draining = false, fenced_at = NULL, lease_until = now() + make_interval(secs => $2) WHERE id = $1`, [this.podId, secs(this.cfg.leaseTtlMs)]);
        if (this.state === 'outdated' && reqGen === this.generation) {
          this.state = 'standby';
          this.log(`[cluster] pod ${this.podId} back to standby: the newer version is gone`);
        }
      }
    }
    if (this.state === 'standby') await this.tryClaim();
  }

  private enterOutdated(why: string): void {
    if (this.state === 'outdated') return;
    this.state = 'outdated';
    this.log(`[cluster] pod ${this.podId} outdated: ${why}`);
  }

  private recoverMigrations(): void {
    if (this.migrationRecoveryPromise) return;
    this.migrationRecoveryPromise = this.opts.hooks
      .runMigrations()
      .then((r) => {
        if (r === 'applied') this.migrationsApplied = true;
      })
      .catch((err) => this.log(`[cluster] migration recovery failed (retrying on a later tick): ${err instanceof Error ? err.message : String(err)}`))
      .finally(() => {
        this.migrationRecoveryPromise = null;
      });
  }

  // --- claim -------------------------------------------------------------------------

  private async tryClaim(): Promise<void> {
    if (!this.migrationsApplied || this.state !== 'standby') return;
    const reqGen = this.generation;
    const sentAt = performance.now();
    const outcome = await this.tx(async (client) => {
      const lock = await client.query<{ ok: boolean }>(`SELECT pg_try_advisory_xact_lock(${BOOT_LOCK_ID_SQL}) AS ok`, [BOOT_LOCK_KEY]);
      if (!lock.rows[0]?.ok) return { kind: 'busy' as const }; // a pod is migrating right now
      const floor = await readAppliedFloor(client);
      const cmp = compareSchemaFloor(this.opts.me, floor);
      if (cmp < 0) return { kind: 'outdated' as const };
      if (cmp > 0) return { kind: 'migrate' as const };
      const live = await readLivePods(client, this.podId);
      if (live.some((p) => compareClusterVersion(podVersion(p), this.opts.me) > 0)) return { kind: 'outdated' as const };
      // Only the lease row decides ownership. A separate heartbeat can expire before a concurrent renewal commits.
      const r = await client.query<{ term: string }>(
        `UPDATE cluster_instance_lease
            SET holder_pod_id = $1, term = term + 1, acquired_at = now(),
                lease_until = now() + make_interval(secs => $2), released_at = NULL
          WHERE id = 1
            AND (holder_pod_id IS NULL OR lease_until <= now())
          RETURNING term`,
        [this.podId, secs(this.cfg.leaseTtlMs)],
      );
      return r.rows[0] ? { kind: 'claimed' as const, term: BigInt(r.rows[0].term) } : { kind: 'held' as const };
    });
    if (outcome.kind === 'outdated') {
      if (this.state === 'standby') this.enterOutdated('the schema or a live pod is newer');
      return;
    }
    if (outcome.kind === 'migrate') {
      this.migrationsApplied = false;
      this.recoverMigrations();
      return;
    }
    if (outcome.kind !== 'claimed') return;
    if (reqGen !== this.generation || this.state !== 'standby' || this.stopped) {
      await this.releaseLease(outcome.term).catch(() => undefined);
      return;
    }
    this.term = outcome.term;
    this.generation++;
    // Armed before 'acquiring': the watchdog counts from the moment the claim was sent.
    this.localDeadlineMs = sentAt + this.cfg.leaseTtlMs - this.cfg.leaseMarginMs;
    this.state = 'acquiring';
    this.log(`[cluster] pod ${this.podId} claimed the instance lease (term ${this.term})`);
    this.startAcquisition();
  }

  private startAcquisition(): void {
    const myGen = this.generation;
    const myTerm = this.term;
    const abort = new AbortController();
    this.acquiringAbort = abort;
    const isStillAcquiring = () => this.state === 'acquiring' && this.generation === myGen && this.getHeldLease()?.term === myTerm && !abort.signal.aborted;
    const t0 = performance.now();
    const p = this.opts.hooks
      .acquire({ podId: this.podId, term: myTerm, generation: myGen, signal: abort.signal, isStillAcquiring })
      .then(() => {
        if (!isStillAcquiring()) return;
        this.acquireFailures = 0;
        this.state = 'active';
        this.log(`[cluster] pod ${this.podId} active (term ${myTerm}, recovered in ${Math.round(performance.now() - t0)}ms)`);
      })
      .catch((err) => {
        if (isStillAcquiring()) {
          this.acquireFailures += 1;
          this.fencePod(`acquisition failed: ${err instanceof Error ? err.message : String(err)}`);
        }
      })
      .finally(() => {
        if (this.acquiringPromise === p) this.acquiringPromise = null;
        if (this.acquiringAbort === abort) this.acquiringAbort = null;
      });
    this.acquiringPromise = p;
  }

  private async releaseLease(term: bigint, owner = this.podId): Promise<void> {
    await this.tx(async (client) => {
      await client.query(
        `UPDATE cluster_instance_lease SET holder_pod_id = NULL, released_at = now(), lease_until = to_timestamp(0)
          WHERE id = 1 AND holder_pod_id = $1 AND term = $2`,
        [owner, term.toString()],
      );
      await client.query(`UPDATE cluster_pods SET draining = true, lease_until = now() WHERE id = $1`, [owner]);
      await client.query(`SELECT pg_notify('folio_cluster', 'released')`);
    });
  }

  // --- watchdog & fence ---------------------------------------------------------------

  private watchdog(): void {
    if (LEASE_HOLDING_STATES.has(this.state) && performance.now() >= this.localDeadlineMs) this.fencePod('local lease deadline exceeded');
  }

  /** Idempotent: drops everything the pod holds for its term, then re-registers under a new pod id. Never exits. */
  fencePod(reason: string): void {
    if (this.state === 'fenced' || this.state === 'stopped') return;
    const oldPod = this.podId;
    const oldTerm = this.term;
    this.generation++;
    this.state = 'fenced';
    this.localDeadlineMs = 0;
    this.fencesCount++;
    this.log(`[cluster] fencing pod ${oldPod} (term ${oldTerm}): ${reason}`);
    this.acquiringAbort?.abort();
    const myGen = this.generation;
    const oldClient = this.client;
    this.client = null;
    this.fencePromise = (async () => {
      await this.fenceLocalOnly(reason);
      // Best effort, bounded: a fresh connection, since the old one may be the one that hung.
      if (oldClient) this.dropClient(oldClient);
      await Promise.race([this.q(`UPDATE cluster_pods SET fenced_at = now(), lease_until = now() WHERE id = $1`, [oldPod]).catch(() => undefined), sleep(2_000)]);
      if (this.generation === myGen) await this.reregister(myGen);
    })().catch((err) => this.log(`[cluster] fence of ${oldPod} failed: ${err instanceof Error ? err.message : String(err)}`));
  }

  /** Fence steps 1-2 without touching PostgreSQL (also the hard exit path of a stuck step-down). */
  private async fenceLocalOnly(reason: string, timeoutMs = 5_000): Promise<void> {
    if (this.state !== 'fenced' && this.state !== 'stopped') {
      this.generation++;
      this.state = 'fenced';
      this.localDeadlineMs = 0;
    }
    const work = Promise.all([
      this.registry.drainAll(timeoutMs),
      Promise.resolve()
        .then(() => this.opts.hooks.fenceLocal(reason))
        .catch((err) => this.log(`[cluster] local fence failed: ${String(err)}`)),
    ]);
    let timer: NodeJS.Timeout | undefined;
    await Promise.race([work, new Promise<void>((r) => (timer = setTimeout(r, timeoutMs)))]);
    clearTimeout(timer);
  }

  /** Resolves once the fence in progress has finished re-registering (tests). */
  async fenceSettled(): Promise<void> {
    await this.fencePromise;
  }

  private async reregister(myGen: number): Promise<void> {
    if (this.acquireFailures > 0) {
      // Back off after persistent acquisition failures (e.g. read-only or full volume) so we never spin tight fence/term loops.
      const backoffMs = Math.min(this.cfg.renewIntervalMs * 2 ** Math.min(this.acquireFailures - 1, 4), 30_000);
      await sleep(backoffMs);
      if (this.stopped || this.state !== 'fenced' || this.generation !== myGen) return;
    }
    while (!this.stopped && this.state === 'fenced' && this.generation === myGen) {
      try {
        await this.q('SELECT 1');
        const fp = await this.q<{ secret_fingerprint: string }>('SELECT secret_fingerprint FROM cluster_meta WHERE id = 1').catch((err) => {
          if (isUndefinedTable(err)) return { rows: [], rowCount: 0 };
          throw err;
        });
        const stored = fp.rows[0]?.secret_fingerprint;
        if (stored && this.cfg.secretFingerprint && stored !== this.cfg.secretFingerprint) {
          this.log('[cluster] FOLIO_SECRET no longer matches the cluster; staying fenced');
          await sleep(this.cfg.renewIntervalMs);
          continue;
        }
        const floor = await readAppliedFloor(this.qq);
        this.podId = ulid();
        this.term = 0n;
        await this.registerPod();
        const live = await readLivePods(this.qq, this.podId);
        if (this.state !== 'fenced' || this.generation !== myGen) return;
        this.renewPaused = false;
        this.state = isSuperseded(this.opts.me, floor, live) ? 'outdated' : 'standby';
        this.log(`[cluster] re-registered as pod ${this.podId} (${this.state})`);
        void this.tick();
        return;
      } catch {
        this.dropClient();
        await sleep(this.cfg.renewIntervalMs);
      }
    }
  }

  // --- step-down -----------------------------------------------------------------------

  /** Ordered handover (spec §7). 'version': ends 'outdated' and keeps polling. 'sigterm': ends 'stopped'. */
  beginStepDown(reason: 'sigterm' | 'version'): Promise<void> {
    if (this.stepDownPromise) return this.stepDownPromise;
    if (!LEASE_HOLDING_STATES.has(this.state)) {
      if (reason === 'version' && this.state === 'standby') this.enterOutdated('a newer version is live');
      if (reason === 'sigterm') return this.stopNotHolding();
      return Promise.resolve();
    }
    const p = this.stepDown(reason).finally(() => {
      if (this.stepDownPromise === p) this.stepDownPromise = null;
    });
    this.stepDownPromise = p;
    return p;
  }

  private async stopNotHolding(): Promise<void> {
    this.stopped = true;
    this.clearTimers();
    await this.renewInFlight;
    await this.deregister();
    this.state = 'stopped';
    this.dropClient();
  }

  private async stepDown(reason: 'sigterm' | 'version'): Promise<void> {
    const myGen = this.generation;
    const myTerm = this.term;
    const owner = this.podId;
    const drainDeadline = performance.now() + this.cfg.handoverTimeoutMs;
    const remainingMs = () => Math.max(0, drainDeadline - performance.now());
    this.state = 'draining';
    this.log(`[cluster] pod ${this.podId} draining (${reason}, term ${myTerm})`);
    const stillHolding = () => this.generation === myGen && this.getHeldLease() !== null;
    if (this.acquiringPromise) {
      this.acquiringAbort?.abort();
      let timer: NodeJS.Timeout | undefined;
      const finished = await Promise.race([this.acquiringPromise.then(() => true), new Promise<boolean>((r) => (timer = setTimeout(() => r(false), remainingMs())))]);
      clearTimeout(timer);
      if (!finished) {
        // A step stuck on the volume cannot be interrupted: no release, no fenced_at, the lease simply expires after exit.
        this.log('[cluster] acquisition did not stop within the handover budget; exiting without releasing the lease');
        this.clearTimers();
        await this.fenceLocalOnly('step-down during a stuck acquisition', Math.min(500, Math.max(50, Math.floor(this.cfg.handoverTimeoutMs / 4))));
        this.opts.hooks.exitHard();
        return;
      }
    }
    let drainTimer: NodeJS.Timeout | undefined;
    const drainPromise = Promise.resolve()
      .then(() => this.opts.hooks.drain({ reason, remainingMs, stillHolding }))
      .then(
        () => true,
        (err) => {
          this.log(`[cluster] drain failed: ${err instanceof Error ? err.message : String(err)}`);
          return false;
        },
      );
    const drainFinished = await Promise.race([
      drainPromise,
      new Promise<boolean>((r) => (drainTimer = setTimeout(() => r(false), remainingMs()))),
    ]);
    clearTimeout(drainTimer);
    if (this.generation !== myGen) return; // fenced during the drain: the fence did the rest
    if (!drainFinished) {
      // A flush/git step hung past handoverTimeoutMs: stop renewing and exit hard without releasing the lease early.
      this.log('[cluster] handover drain failed or exceeded budget; exiting without releasing the lease');
      this.clearTimers();
      await this.fenceLocalOnly('handover drain failed or exceeded budget', Math.min(500, Math.max(50, Math.floor(this.cfg.handoverTimeoutMs / 4))));
      this.opts.hooks.exitHard();
      return;
    }
    await this.registry.drainAll();
    if (this.generation !== myGen) return;
    this.renewPaused = true;
    await this.renewInFlight;
    if (this.generation !== myGen) return;
    try {
      await this.releaseLease(myTerm, owner);
    } catch (err) {
      this.log(`[cluster] lease release failed (it expires on its own): ${err instanceof Error ? err.message : String(err)}`);
    }
    if (this.generation !== myGen) return;
    this.localDeadlineMs = 0;
    await this.opts.hooks.afterRelease();
    this.log(`[cluster] pod ${this.podId} released the instance lease (term ${myTerm})`);
    if (reason === 'version') {
      this.state = 'outdated';
      this.renewPaused = false;
    } else {
      this.stopped = true;
      this.clearTimers();
      this.state = 'stopped';
      this.dropClient();
    }
  }

  private clearTimers(): void {
    clearInterval(this.renewTimer);
    clearInterval(this.watchdogTimer);
    clearTimeout(this.kickTimer);
    this.renewTimer = undefined;
    this.watchdogTimer = undefined;
  }

  /** Tests: stops every loop and closes the connection without touching the lease (a "kill -9"). */
  async kill(): Promise<void> {
    this.stopped = true;
    this.clearTimers();
    this.acquiringAbort?.abort();
    await this.renewInFlight;
    this.dropClient();
    this.state = 'stopped';
  }

  /** Tests: simulates a frozen renew (a hung socket): the watchdog alone must fence. */
  freezeRenew(frozen: boolean): void {
    this.renewPaused = frozen;
  }
}

// --- boot migrations -------------------------------------------------------------------

export interface BootMigrationOptions {
  pool: Pool;
  me: ClusterVersion;
  secretFingerprint: string | null;
  selfPodId: () => string | null;
  syncEnvProviders: () => Promise<void>;
  budgetMs: number;
  retryDelayMs?: number;
}

/**
 * Boot step 4 (and 'outdated' recovery): migrations and the secret fingerprint under the boot lock, never under a live
 * older leader (the claim takes the same advisory key, so no older pod can claim while this holds it).
 * PostgreSQL only: no file under data/ is touched here.
 */
export async function runClusterBootMigrations(o: BootMigrationOptions): Promise<BootMigrationResult> {
  const deadline = performance.now() + o.budgetMs;
  for (;;) {
    const r = await withBootLock(o.pool, async (signal, client) => {
      const floor = await readAppliedFloor(client);
      if (compareSchemaFloor(o.me, floor) < 0) return 'hard_outdated' as const;
      const self = o.selfPodId();
      const live = await readLivePods(client, self);
      if (live.some((p) => compareClusterVersion(podVersion(p), o.me) > 0)) return 'superseded' as const;
      try {
        const { rows } = await client.query<{ holder_pod_id: string | null; code_version: string | null; migration_count: number | null; max_migration: string | null }>(
          `SELECT l.holder_pod_id, p.code_version, p.migration_count, p.max_migration
             FROM cluster_instance_lease l LEFT JOIN cluster_pods p ON p.id = l.holder_pod_id
            WHERE l.id = 1 AND l.holder_pod_id IS NOT NULL AND l.holder_pod_id IS DISTINCT FROM $1 AND l.lease_until > now()`,
          [self],
        );
        const h = rows[0];
        if (h && (h.code_version === null || compareClusterVersion({ codeVersion: h.code_version, migrationCount: h.migration_count!, maxMigration: h.max_migration! }, o.me) < 0)) {
          return 'retry' as const; // an older leader claimed just before we took the lock: let it step down first
        }
      } catch (err) {
        if (!isUndefinedTable(err)) throw err;
      }
      await migrateOnClient(client, signal);
      signal.throwIfAborted();
      if (o.secretFingerprint) await upsertSecretFingerprint(client, o.secretFingerprint, self);
      await o.syncEnvProviders();
      return 'applied' as const;
    });
    if (r !== 'retry') return r;
    if (performance.now() >= deadline) throw new Error('[cluster] an older pod kept the instance lease past the migration budget');
    await sleep(o.retryDelayMs ?? 500);
  }
}

/** Refuses a FOLIO_SECRET that differs from the one live pods use; after a full stop, adopts the new one. */
export async function upsertSecretFingerprint(client: Queryable, fingerprint: string, selfPodId: string | null): Promise<void> {
  await client.query('BEGIN');
  try {
    const { rows } = await client.query<{ secret_fingerprint: string }>('SELECT secret_fingerprint FROM cluster_meta WHERE id = 1 FOR UPDATE');
    const stored = rows[0]?.secret_fingerprint;
    if (stored !== fingerprint) {
      if (stored && (await readLivePods(client, selfPodId)).length > 0) {
        throw new Error('FOLIO_SECRET does not match the active cluster; rotate secrets with a full stop');
      }
      await client.query(
        `INSERT INTO cluster_meta (id, secret_fingerprint) VALUES (1, $1)
         ON CONFLICT (id) DO UPDATE SET secret_fingerprint = EXCLUDED.secret_fingerprint, updated_at = now()`,
        [fingerprint],
      );
    }
    await client.query('COMMIT');
  } catch (err) {
    await client.query('ROLLBACK').catch(() => undefined);
    throw err;
  }
}

/** Boot step 3, before migrating: a fingerprint mismatch with live pods fails fast (cluster_meta may not exist yet). */
export async function checkSecretFingerprint(client: Queryable, fingerprint: string, selfPodId: string | null): Promise<void> {
  try {
    const { rows } = await client.query<{ secret_fingerprint: string }>('SELECT secret_fingerprint FROM cluster_meta WHERE id = 1');
    const stored = rows[0]?.secret_fingerprint;
    if (stored && stored !== fingerprint && (await readLivePods(client, selfPodId)).length > 0) {
      throw new Error('FOLIO_SECRET does not match the active cluster; rotate secrets with a full stop');
    }
  } catch (err) {
    if (!isUndefinedTable(err)) throw err;
  }
}
