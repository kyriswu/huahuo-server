import type pg from 'pg';
import type { WorkloadPod, WorkloadPodHistoryList } from '../../contracts/workload-pods.js';

export async function recordWorkloadPods(
  pool: pg.Pool, workload: string, pods: Array<{ uid: string; snapshot: WorkloadPod }>, observedAt: Date, complete: boolean,
) {
  await pool.query(`
    WITH observed AS (
      SELECT * FROM jsonb_to_recordset($2::jsonb) AS pod(uid text, snapshot jsonb)
    ), saved AS (
      INSERT INTO public.admin_workload_pod_history AS history (workload, pod_uid, snapshot, observed_at, ended_at)
      SELECT $1, uid, snapshot, $3::timestamptz,
        CASE WHEN snapshot->>'state' IN ('failed', 'completed') THEN $3::timestamptz END
      FROM observed
      ON CONFLICT (workload, pod_uid) DO UPDATE
      SET snapshot = CASE WHEN history.snapshot->>'readyAt' IS NOT NULL
            THEN jsonb_set(EXCLUDED.snapshot, '{readyAt}', history.snapshot->'readyAt')
            ELSE EXCLUDED.snapshot END,
          observed_at = EXCLUDED.observed_at,
          ended_at = CASE WHEN EXCLUDED.ended_at IS NOT NULL THEN coalesce(history.ended_at, EXCLUDED.ended_at) END
      WHERE history.observed_at < EXCLUDED.observed_at
    )
    UPDATE public.admin_workload_pod_history history
    SET ended_at = $3, observed_at = $3
    WHERE $4 AND workload = $1 AND ended_at IS NULL AND observed_at < $3
      AND NOT EXISTS (SELECT 1 FROM observed WHERE uid = history.pod_uid)`,
  [workload, JSON.stringify(pods), observedAt, complete]);
  await pool.query(`DELETE FROM public.admin_workload_pod_history
    WHERE workload = $1 AND ended_at < now() - interval '30 days'`, [workload]);
}

export async function listWorkloadPodHistory(pool: pg.Pool, workload: string): Promise<WorkloadPodHistoryList> {
  const { rows } = await pool.query<{ item: WorkloadPodHistoryList['items'][number] }>(`
    SELECT snapshot || jsonb_build_object('uid', pod_uid, 'endedAt', ended_at) AS item
    FROM public.admin_workload_pod_history
    WHERE workload = $1 AND ended_at >= now() - interval '30 days'
    ORDER BY ended_at DESC, pod_uid LIMIT 100`, [workload]);
  return { items: rows.map(row => row.item) };
}
