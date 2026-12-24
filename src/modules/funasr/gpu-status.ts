import type pg from 'pg';
import type { AcsComputeStatus } from '../../contracts/compute-status.js';
import type { FunAsrComputeConfig } from '../../integrations/funasr-compute/config.js';
import type { ComputeStatusCache } from '../processing-nodes/compute-status.js';

type Activity = Pick<AcsComputeStatus, 'active' | 'queued' | 'releasing'> & { allocated: boolean };

export function gpuState(activity: Activity): AcsComputeStatus['state'] {
  if (activity.active) return 'working';
  if (activity.queued) return 'provisioning';
  if (activity.allocated) return 'idle';
  return activity.releasing ? 'releasing' : 'standby';
}

// Observe durable assignments across Workers. Calling compute.status() for display would
// advance the ACS race and could create or delete Jobs. No cloud calls belong here.
export function gpuReporter(pool: pg.Pool, mode: Extract<FunAsrComputeConfig, { provider: 'acs' }>,
  idleMs: number, cache: ComputeStatusCache) {
  const { options } = mode;
  const target = {
    namespace: options.namespace, models: [...new Set(options.candidates.map(item => item.model))],
    candidateCount: options.candidates.length + Number(Boolean(options.cpuImage)), batchSize: options.batchSize,
    scheduleTimeoutSeconds: options.gpuScheduleTimeoutSeconds, startupTimeoutSeconds: options.startupTimeoutSeconds,
    idleMs, ackFallback: Boolean(mode.ackFallback),
  };
  let reportAfter = 0;
  return async () => {
    if (Date.now() < reportAfter) return;
    reportAfter = Date.now() + 10_000;
    // Include waiting work before admission and legacy jobs already bound to ACS.
    const { rows: [activity] } = await pool.query<Activity>(`SELECT
      EXISTS(SELECT 1 FROM funasr_allocations WHERE provider='acs' AND state='active') AS allocated,
      (SELECT count(*)::int FROM funasr_allocations WHERE provider='acs' AND state='releasing') AS releasing,
      count(*) FILTER (WHERE j.base_url IS NULL)::int AS queued,
      count(*) FILTER (WHERE j.base_url IS NOT NULL)::int AS active
      FROM (
        SELECT j.base_url FROM funasr_jobs j JOIN funasr_allocations a ON a.id=j.allocation_id
        WHERE j.finished_at IS NULL AND j.delivery IS DISTINCT FROM 'callback'
          AND j.ack_pool_key IS NULL AND a.provider='acs' AND a.state<>'released'
        UNION ALL
        SELECT j.base_url FROM funasr_jobs j JOIN tasks t ON t.id=j.task_id
        WHERE j.world_article_id IS NULL AND j.gpu_waiting_at IS NOT NULL AND j.finished_at IS NULL AND j.allocation_id IS NULL
          AND j.ack_pool_key IS NULL AND t.cancel_requested_at IS NULL AND t.state='queued'
      ) j`);
    if (!activity) return;
    const { queued, active, releasing } = activity;
    const state = gpuState(activity);
    if (state === 'standby') reportAfter = Date.now() + 30_000;
    await cache.publishGpu({ ...target, queued, active, releasing, state, observedAt: Date.now() });
  };
}
