/**
 * Leader-only cleanup of dead pods (spec §6.1): their running assistant runs become errors, their pod rows go.
 * Never touches data/repos, and never time-prunes page_inflight_writes: a stalled write may land at any time.
 */
import type { Queryable } from './version.js';

export async function runSweeperOnce(db: Queryable, currentPodId: string): Promise<{ pods: number; runs: number }> {
  const { rows: dead } = await db.query<{ id: string }>(
    'SELECT id FROM cluster_pods WHERE id <> $1 AND (lease_until <= now() OR fenced_at IS NOT NULL)',
    [currentPodId],
  );
  // pod_id IS NULL: a run started before cluster mode (a full-stop upgrade from 077) that nobody will finish.
  const { rows: runs } = await db.query<{ id: string }>(
    `UPDATE ai_runs SET status = 'error', error = 'pod lease expired', finished_at = now(), updated_at = now()
      WHERE status = 'running'
        AND (pod_id IS NULL
             OR (pod_id <> $1 AND NOT EXISTS (SELECT 1 FROM cluster_pods p
                                               WHERE p.id = ai_runs.pod_id AND p.lease_until > now() AND p.fenced_at IS NULL AND NOT p.draining)))
      RETURNING id`,
    [currentPodId],
  );
  let pods = 0;
  if (dead.length > 0) {
    const { rows } = await db.query<{ id: string }>(
      'DELETE FROM cluster_pods WHERE id = ANY($1::text[]) AND (lease_until <= now() OR fenced_at IS NOT NULL) RETURNING id',
      [dead.map((d) => d.id)],
    );
    pods = rows.length;
  }
  if (pods > 0 || runs.length > 0) {
    // eslint-disable-next-line no-console
    console.log(`[cluster] sweeper: removed ${pods} expired pod(s), released ${runs.length} orphaned assistant run(s)`);
  }
  return { pods, runs: runs.length };
}
