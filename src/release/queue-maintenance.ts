import { Queue } from 'bullmq';
import { Redis } from 'ioredis';
import type pg from 'pg';
import type { AppConfig } from '../config/config.js';
import { releaseCreditReservationTx } from '../modules/billing/reservations.js';
import type { ReleasePlan } from './plan.js';

export const queueMaintenanceVersion = 52;
const migration = '0052_isolate_worker_queues.sql';
const retiredSettings = ['tasks.concurrency.content', 'tasks.concurrency.ai', 'tasks.concurrency.commercial'];

export function isTestQueueMaintenance(plan: ReleasePlan | undefined): boolean {
  return plan?.id === 'worker-queue-isolation' && plan.rollout?.mode === 'maintenance'
    && !plan.rollout.pendingPrerequisites?.length && plan.database.migrations.length === 1
    && plan.database.migrations[0] === migration
    && plan.database.preflightSql === 'scripts/release/changes/worker-queue-isolation/preflight-db.sql'
    && !plan.compatibility.database && plan.compatibility.api
    && !plan.compatibility.tasks && !plan.compatibility.configuration;
}

export function testQueueBaselineSettings(values: Record<string, unknown>): Record<string, unknown> {
  return Object.fromEntries(Object.entries(values).filter(([key]) => !retiredSettings.includes(key)));
}

/** The maintenance runner has paused all four writers and checked the target
 * database. This runs only inside the 0052 test maintenance transaction. */
export async function resetTestWorkerQueues(tx: pg.PoolClient, config: AppConfig): Promise<void> {
  if (config.appEnv !== 'test' || config.role !== 'migrate' || !config.redisQueueUrl) {
    throw new Error('TEST_QUEUE_RESET_SCOPE_INVALID');
  }
  // The test release supplies the same Redis connection and namespace as the paused Worker.
  const prefix = config.queuePrefix;

  const { rows } = await tx.query<{ reservation_id: string; user_id: string; task_id: string }>(`
    SELECT r.reservation_id,r.user_id,r.task_id FROM public.credit_reservations r
    JOIN public.tasks t ON t.id=r.task_id AND t.user_id=r.user_id
    WHERE r.status='reserved' ORDER BY r.reservation_id`);
  for (const row of rows) {
    await releaseCreditReservationTx(tx, row.reservation_id, { userId: row.user_id, taskId: row.task_id });
  }

  await tx.query(`TRUNCATE public.task_outbox, public.task_schedule_windows, public.task_attempts,
    public.task_events, public.task_inputs, public.task_results, public.tasks,
    public.document_parse_callbacks, public.processing_node_assignments, public.funasr_jobs,
    public.video_transcription_jobs, public.link_media_imports, public.link_media_parts,
    public.content_jobs, public.storage_jobs`);

  const redis = new Redis(config.redisQueueUrl, { lazyConnect: true, enableOfflineQueue: false,
    maxRetriesPerRequest: 1, connectTimeout: 3000, commandTimeout: 5000, retryStrategy: () => null });
  redis.on('error', () => undefined);
  try {
    await redis.connect();
    for (const name of ['content', 'ai', 'commercial', 'maintenance']) {
      const queue = new Queue(name, { prefix, connection: redis });
      try { await queue.obliterate({ force: true }); }
      finally { await queue.close(); }
    }
  } catch {
    throw new Error('TEST_QUEUE_RESET_FAILED');
  } finally {
    redis.disconnect();
  }
}
