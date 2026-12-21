/**
 * The cluster facade the rest of the server asks: are we in cluster mode, may this pod serve, does it hold the lease.
 * No heavy imports here (storage, collab, git): those modules import this one.
 */
import { AsyncLocalStorage } from 'node:async_hooks';
import type { ClusterConfig } from './config.js';

export interface HeldLease {
  podId: string;
  term: bigint;
  generation: number;
}

export interface ClusterRuntime {
  readonly state: string;
  readonly podId: string;
  isServing(): boolean;
  getHeldLease(): HeldLease | null;
  fencePod(reason: string): void;
}

let config: ClusterConfig | null = null;
let runtime: ClusterRuntime | null = null;

export function configureCluster(c: ClusterConfig | null): void {
  config = c;
}

export function clusterConfig(): ClusterConfig | null {
  return config;
}

export function isClusterMode(): boolean {
  return config?.mode === 'hot-standby';
}

export function setClusterRuntime(rt: ClusterRuntime | null): void {
  runtime = rt;
}

export function clusterRuntime(): ClusterRuntime | null {
  return runtime;
}

/** Work started under one lease generation (a collab room's saves): it may never write under a later one. */
const boundGeneration = new AsyncLocalStorage<number>();

export function withLeaseGeneration<T>(generation: number | undefined, fn: () => T): T {
  return generation === undefined ? fn() : boundGeneration.run(generation, fn);
}

/** The lease this pod holds right now (acquiring, active or draining, before its local deadline), else null. */
export function getHeldLease(): HeldLease | null {
  const lease = runtime?.getHeldLease() ?? null;
  const bound = boundGeneration.getStore();
  if (lease && bound !== undefined && bound !== lease.generation) return null;
  return lease;
}

/** HTTP and WebSocket gate: always open in single-instance mode, only on the active leader in cluster mode. */
export function acceptsTraffic(): boolean {
  return !isClusterMode() || isServing();
}

/** External traffic gate: only the active leader serves in cluster mode. */
export function isServing(): boolean {
  return runtime?.isServing() ?? false;
}

export function fencePod(reason: string): void {
  runtime?.fencePod(reason);
}

export function clusterState(): string {
  return runtime?.state ?? 'starting';
}
