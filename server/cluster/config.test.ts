import { describe, expect, it } from 'vitest';
import { parseClusterConfig, secretFingerprint } from './config.js';

const SECRET = 'x'.repeat(32);

describe('parseClusterConfig', () => {
  it('AC1: defaults to off and requires no secret', () => {
    const c = parseClusterConfig({});
    expect(c.mode).toBe('off');
    expect(c.secretFingerprint).toBeNull();
    expect(c).toMatchObject({ leaseTtlMs: 10_000, renewIntervalMs: 3_000, leaseMarginMs: 1_500, handoverTimeoutMs: 25_000, mountCheck: 'enforce' });
    expect(c.codeVersion).toMatch(/^\d+\.\d+\.\d+/);
  });

  it('ignores unused cluster settings in single-instance mode', () => {
    expect(parseClusterConfig({ FOLIO_CLUSTER_MODE: 'off', FOLIO_CLUSTER_LEASE_TTL_MS: 'oops', FOLIO_CLUSTER_MOUNT_CHECK: 'invalid' })).toEqual(parseClusterConfig({}));
  });

  it('AC2: mode is case-insensitive and anything else fails fast', () => {
    expect(parseClusterConfig({ FOLIO_CLUSTER_MODE: 'Hot-Standby', FOLIO_SECRET: SECRET }).mode).toBe('hot-standby');
    expect(() => parseClusterConfig({ FOLIO_CLUSTER_MODE: 'active-active' })).toThrow(/FOLIO_CLUSTER_MODE/);
  });

  it('AC2: a secret shorter than 32 bytes is refused in hot-standby only', () => {
    expect(() => parseClusterConfig({ FOLIO_CLUSTER_MODE: 'hot-standby', FOLIO_SECRET: 'short' })).toThrow(/FOLIO_SECRET/);
    expect(() => parseClusterConfig({ FOLIO_CLUSTER_MODE: 'hot-standby' })).toThrow(/FOLIO_SECRET/);
    expect(parseClusterConfig({ FOLIO_SECRET: 'short' }).mode).toBe('off');
    // 11 three-byte characters are 33 bytes: the limit counts bytes, not characters.
    expect(parseClusterConfig({ FOLIO_CLUSTER_MODE: 'hot-standby', FOLIO_SECRET: '€'.repeat(11) }).secretFingerprint).toHaveLength(64);
  });

  it('AC2: lease bounds are enforced', () => {
    const base = { FOLIO_CLUSTER_MODE: 'hot-standby', FOLIO_SECRET: SECRET };
    expect(() => parseClusterConfig({ ...base, FOLIO_CLUSTER_LEASE_TTL_MS: '2999' })).toThrow(/LEASE_TTL/);
    expect(() => parseClusterConfig({ ...base, FOLIO_CLUSTER_LEASE_TTL_MS: '10000', FOLIO_CLUSTER_RENEW_INTERVAL_MS: '5001' })).toThrow(/RENEW_INTERVAL/);
    expect(() => parseClusterConfig({ ...base, FOLIO_CLUSTER_LEASE_TTL_MS: '10000', FOLIO_CLUSTER_RENEW_INTERVAL_MS: '3000', FOLIO_CLUSTER_LEASE_MARGIN_MS: '6751' })).toThrow(/LEASE_MARGIN/);
    expect(() => parseClusterConfig({ ...base, FOLIO_CLUSTER_LEASE_MARGIN_MS: '249' })).toThrow(/LEASE_MARGIN/);
    expect(() => parseClusterConfig({ ...base, FOLIO_CLUSTER_HANDOVER_TIMEOUT_MS: '1.5' })).toThrow(/HANDOVER/);
    expect(() => parseClusterConfig({ ...base, FOLIO_CLUSTER_MOUNT_CHECK: 'maybe' })).toThrow(/MOUNT_CHECK/);
    expect(parseClusterConfig({ ...base, FOLIO_CLUSTER_LEASE_TTL_MS: '3000', FOLIO_CLUSTER_RENEW_INTERVAL_MS: '1000', FOLIO_CLUSTER_LEASE_MARGIN_MS: '1750' }).leaseMarginMs).toBe(1750);
  });

  it('AC2: the fingerprint is an HKDF key id, stable and distinct from a plain hash', async () => {
    const { createHash } = await import('node:crypto');
    expect(secretFingerprint(SECRET)).toBe(secretFingerprint(SECRET));
    expect(secretFingerprint(SECRET)).not.toBe(secretFingerprint(`${SECRET}y`));
    expect(secretFingerprint(SECRET)).not.toBe(createHash('sha256').update(SECRET).digest('hex'));
    expect(parseClusterConfig({ FOLIO_CLUSTER_MODE: 'hot-standby', FOLIO_SECRET: SECRET, FOLIO_CLUSTER_VERSION: '9.9.9' }).codeVersion).toBe('9.9.9');
  });
});
