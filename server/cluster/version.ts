/** Version gate: which pod is newer, and whether the database schema has moved past this build. */
/** Anything that runs a query: a pg Client, a PoolClient, a Pool, or the lease connection's wrapper. */
export interface Queryable {
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  query<R extends object = any>(text: string, params?: unknown[]): Promise<{ rows: R[] }>;
}

export interface ClusterVersion {
  migrationCount: number;
  maxMigration: string;
  codeVersion: string;
}

export interface AppliedFloor {
  appliedMigrationCount: number;
  appliedMaxMigration: string;
}

function codeUnitCompare(a: string, b: string): number {
  return a < b ? -1 : a > b ? 1 : 0;
}

const SEMVER_RE = /^v?(\d+)\.(\d+)\.(\d+)(?:-([0-9A-Za-z.-]+))?(?:\+[0-9A-Za-z.-]+)?$/;

function comparePrerelease(a: string, b: string): number {
  const pa = a.split('.');
  const pb = b.split('.');
  for (let i = 0; i < Math.max(pa.length, pb.length); i++) {
    const x = pa[i];
    const y = pb[i];
    if (x === undefined) return -1;
    if (y === undefined) return 1;
    const nx = /^\d+$/.test(x);
    const ny = /^\d+$/.test(y);
    if (nx && ny) {
      const d = Number(x) - Number(y);
      if (d !== 0) return Math.sign(d);
    } else if (nx !== ny) {
      return nx ? -1 : 1;
    } else {
      const d = codeUnitCompare(x, y);
      if (d !== 0) return d;
    }
  }
  return 0;
}

export function compareCodeVersion(a: string, b: string): number {
  const ma = SEMVER_RE.exec(a);
  const mb = SEMVER_RE.exec(b);
  if (!ma || !mb) return codeUnitCompare(a, b);
  for (let i = 1; i <= 3; i++) {
    const d = Number(ma[i]) - Number(mb[i]);
    if (d !== 0) return Math.sign(d);
  }
  const pa = ma[4];
  const pb = mb[4];
  if (pa === undefined && pb === undefined) return 0;
  if (pa === undefined) return 1; // a release is newer than its prereleases
  if (pb === undefined) return -1;
  return comparePrerelease(pa, pb);
}

export function compareClusterVersion(a: ClusterVersion, b: ClusterVersion): number {
  if (a.migrationCount !== b.migrationCount) return Math.sign(a.migrationCount - b.migrationCount);
  const m = codeUnitCompare(a.maxMigration, b.maxMigration);
  if (m !== 0) return m;
  return compareCodeVersion(a.codeVersion, b.codeVersion);
}

/** < 0: the database already carries a migration this build does not know. > 0: this build has migrations still to apply. */
export function compareSchemaFloor(pod: Pick<ClusterVersion, 'migrationCount' | 'maxMigration'>, floor: AppliedFloor): number {
  if (pod.migrationCount < floor.appliedMigrationCount) return -1;
  if (pod.migrationCount === floor.appliedMigrationCount) {
    if (pod.maxMigration < floor.appliedMaxMigration) return -1;
    return pod.maxMigration === floor.appliedMaxMigration ? 0 : 1;
  }
  return 1;
}

export function isUndefinedTable(err: unknown): boolean {
  return (err as { code?: string } | null)?.code === '42P01';
}

/** The schema floor as committed: every migration commits with its schema_migrations row, so there is no crash window. */
export async function readAppliedFloor(client: Queryable): Promise<AppliedFloor> {
  try {
    const { rows } = await client.query<{ migration_count: number; max_migration: string }>(
      `SELECT COUNT(*)::int AS migration_count, COALESCE(MAX(name), '') AS max_migration FROM schema_migrations`,
    );
    return { appliedMigrationCount: rows[0]!.migration_count, appliedMaxMigration: rows[0]!.max_migration };
  } catch (err) {
    if (isUndefinedTable(err)) return { appliedMigrationCount: 0, appliedMaxMigration: '' };
    throw err;
  }
}

export interface LivePodRow {
  id: string;
  code_version: string;
  migration_count: number;
  max_migration: string;
}

export function podVersion(row: LivePodRow): ClusterVersion {
  return { migrationCount: row.migration_count, maxMigration: row.max_migration, codeVersion: row.code_version };
}

/** Live (not expired, not fenced, not draining) pods other than `selfId`. Empty when cluster_pods does not exist yet. */
export async function readLivePods(client: Queryable, selfId: string | null): Promise<LivePodRow[]> {
  try {
    const { rows } = await client.query<LivePodRow>(
      `SELECT id, code_version, migration_count, max_migration FROM cluster_pods
        WHERE id IS DISTINCT FROM $1 AND lease_until > now() AND fenced_at IS NULL AND NOT draining`,
      [selfId],
    );
    return rows;
  } catch (err) {
    if (isUndefinedTable(err)) return [];
    throw err;
  }
}

export function isSuperseded(me: ClusterVersion, floor: AppliedFloor, livePods: readonly LivePodRow[]): boolean {
  return compareSchemaFloor(me, floor) < 0 || livePods.some((p) => compareClusterVersion(podVersion(p), me) > 0);
}
