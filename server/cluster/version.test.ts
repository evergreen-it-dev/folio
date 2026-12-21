import { describe, expect, it } from 'vitest';
import { getLocalSchemaVersion } from '../../db/migrate.js';
import { compareClusterVersion, compareCodeVersion, compareSchemaFloor, isSuperseded } from './version.js';

const v = (migrationCount: number, maxMigration: string, codeVersion: string) => ({ migrationCount, maxMigration, codeVersion });

describe('compareClusterVersion', () => {
  it('orders by migration count, then highest migration, then semver', () => {
    expect(compareClusterVersion(v(80, '080_b.sql', '0.4.15'), v(79, '079_a.sql', '0.4.14'))).toBeGreaterThan(0);
    expect(compareClusterVersion(v(79, '079_b.sql', '0.4.14'), v(79, '079_a.sql', '0.4.20'))).toBeGreaterThan(0);
    expect(compareClusterVersion(v(79, '079_a.sql', '0.4.10'), v(79, '079_a.sql', '0.4.9'))).toBeGreaterThan(0);
    expect(compareClusterVersion(v(79, '079_a.sql', '0.4.14'), v(79, '079_a.sql', '0.4.14'))).toBe(0);
  });

  it('ranks a release above its prereleases and falls back to code units for other tags', () => {
    expect(compareCodeVersion('1.0.0', '1.0.0-rc.1')).toBeGreaterThan(0);
    expect(compareCodeVersion('1.0.0-rc.2', '1.0.0-rc.10')).toBeLessThan(0);
    expect(compareCodeVersion('1.0.0-alpha', '1.0.0-1')).toBeGreaterThan(0);
    expect(compareCodeVersion('build-b', 'build-a')).toBeGreaterThan(0);
  });
});

describe('compareSchemaFloor', () => {
  const floor = (n: number, max: string) => ({ appliedMigrationCount: n, appliedMaxMigration: max });
  it('is negative only when the database holds a migration this build lacks', () => {
    expect(compareSchemaFloor(v(78, '078_x.sql', ''), floor(79, '079_y.sql'))).toBeLessThan(0);
    expect(compareSchemaFloor(v(78, '078_x.sql', ''), floor(78, '078_z.sql'))).toBeLessThan(0);
    expect(compareSchemaFloor(v(78, '078_x.sql', ''), floor(78, '078_x.sql'))).toBe(0);
    expect(compareSchemaFloor(v(80, '080_x.sql', ''), floor(78, '078_x.sql'))).toBeGreaterThan(0);
    expect(compareSchemaFloor(v(80, '080_x.sql', ''), floor(0, ''))).toBeGreaterThan(0);
  });

  it('a live newer pod or a higher floor supersedes', () => {
    const me = v(78, '078_x.sql', '0.4.14');
    const row = (n: number, max: string, code: string) => ({ id: 'p', code_version: code, migration_count: n, max_migration: max });
    expect(isSuperseded(me, floor(78, '078_x.sql'), [])).toBe(false);
    expect(isSuperseded(me, floor(78, '078_x.sql'), [row(78, '078_x.sql', '0.4.14')])).toBe(false);
    expect(isSuperseded(me, floor(78, '078_x.sql'), [row(78, '078_x.sql', '0.4.15')])).toBe(true);
    expect(isSuperseded(me, floor(79, '079_y.sql'), [])).toBe(true);
  });
});

describe('getLocalSchemaVersion', () => {
  it('counts every migration file and reports the highest name (078 is the hot-standby one)', async () => {
    const local = await getLocalSchemaVersion();
    expect(local.migrationCount).toBeGreaterThanOrEqual(78);
    expect(local.maxMigration >= '078_cluster_hot_standby.sql').toBe(true);
  });
});
