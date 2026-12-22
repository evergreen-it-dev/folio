/**
 * Cluster settings (issue #39, stage 2: hot standby). Parsed once at boot and validated fail-fast.
 * FOLIO_CLUSTER_MODE=off (the default) keeps single-instance behaviour unchanged and checks nothing else.
 */
import { hkdfSync } from 'node:crypto';
import { readFileSync } from 'node:fs';
import * as path from 'node:path';
import { fileURLToPath } from 'node:url';

export type ClusterMode = 'off' | 'hot-standby';
export type MountCheckMode = 'enforce' | 'warn' | 'off';

export interface ClusterConfig {
  mode: ClusterMode;
  leaseTtlMs: number;
  renewIntervalMs: number;
  leaseMarginMs: number;
  handoverTimeoutMs: number;
  mountCheck: MountCheckMode;
  codeVersion: string;
  /** HKDF fingerprint of FOLIO_SECRET; null in `off` mode. */
  secretFingerprint: string | null;
}

export const MIN_SECRET_BYTES = 32;

function packageVersion(): string {
  const file = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../package.json');
  return (JSON.parse(readFileSync(file, 'utf8')) as { version?: string }).version ?? '0.0.0';
}

function intSetting(env: NodeJS.ProcessEnv, name: string, fallback: number, min: number, max: number): number {
  const raw = env[name]?.trim();
  const value = raw ? Number(raw) : fallback;
  if (!Number.isSafeInteger(value) || value < min || value > max) {
    throw new Error(`${name} must be an integer between ${min} and ${max}, got ${raw ?? fallback}`);
  }
  return value;
}

/** Key id of the shared secret, never the secret itself and never an unsalted hash of it. */
export function secretFingerprint(secret: string): string {
  return Buffer.from(hkdfSync('sha256', Buffer.from(secret, 'utf8'), Buffer.alloc(0), Buffer.from('folio-cluster-keyid-v1', 'utf8'), 32)).toString('hex');
}

export function parseClusterConfig(env: NodeJS.ProcessEnv = process.env): ClusterConfig {
  const modeRaw = (env.FOLIO_CLUSTER_MODE ?? '').trim().toLowerCase() || 'off';
  if (modeRaw !== 'off' && modeRaw !== 'hot-standby') throw new Error(`FOLIO_CLUSTER_MODE must be "off" or "hot-standby", got "${env.FOLIO_CLUSTER_MODE}"`);
  const mode: ClusterMode = modeRaw;
  if (mode === 'off') env = {};
  const leaseTtlMs = intSetting(env, 'FOLIO_CLUSTER_LEASE_TTL_MS', 10_000, 3_000, 120_000);
  const renewIntervalMs = intSetting(env, 'FOLIO_CLUSTER_RENEW_INTERVAL_MS', 3_000, 500, Math.floor(leaseTtlMs / 2));
  const leaseMarginMs = intSetting(env, 'FOLIO_CLUSTER_LEASE_MARGIN_MS', 1_500, 250, leaseTtlMs - renewIntervalMs - 250);
  const handoverTimeoutMs = intSetting(env, 'FOLIO_CLUSTER_HANDOVER_TIMEOUT_MS', 25_000, 2_000, 120_000);
  const mountRaw = (env.FOLIO_CLUSTER_MOUNT_CHECK ?? '').trim().toLowerCase() || 'enforce';
  if (mountRaw !== 'enforce' && mountRaw !== 'warn' && mountRaw !== 'off') throw new Error(`FOLIO_CLUSTER_MOUNT_CHECK must be "enforce", "warn" or "off", got "${env.FOLIO_CLUSTER_MOUNT_CHECK}"`);
  const codeVersion = env.FOLIO_CLUSTER_VERSION?.trim() || packageVersion();

  let fingerprint: string | null = null;
  if (mode === 'hot-standby') {
    const secret = env.FOLIO_SECRET ?? '';
    if (Buffer.byteLength(secret, 'utf8') < MIN_SECRET_BYTES) throw new Error(`FOLIO_SECRET must be at least ${MIN_SECRET_BYTES} bytes when FOLIO_CLUSTER_MODE=hot-standby`);
    fingerprint = secretFingerprint(secret);
  }
  return { mode, leaseTtlMs, renewIntervalMs, leaseMarginMs, handoverTimeoutMs, mountCheck: mountRaw, codeVersion, secretFingerprint: fingerprint };
}
