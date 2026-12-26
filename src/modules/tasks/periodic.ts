import type { JobSchedulerJson, JobSchedulerTemplateOptions, Queue } from 'bullmq';
import { Redis } from 'ioredis';

// Producers and periodic reconciliation must fail promptly when Redis is unavailable.
export function queueControlConnection(url: string) {
  const connection = new Redis(url, {
    maxRetriesPerRequest: 1,
    enableOfflineQueue: false,
    connectTimeout: 1500,
    commandTimeout: 2000,
  });
  connection.on('error', () => undefined);
  return connection;
}

// BullMQ's initial readiness promise may remain pending until the first Redis connection.
export function assertQueueControlReady(connection: Redis) {
  if (connection.status !== 'ready') throw new Error('QUEUE_UNAVAILABLE');
}

/**
 * Reconcile the registration and its next job. BullMQ 6 identifies an iteration
 * by the scheduler ID and next timestamp. A missing job can leave the metadata
 * behind. Upsert repairs both with the same scheduler ID.
 */
export async function ensurePeriodicJob(queue: Queue, id: string, every: number, name: string, opts: JobSchedulerTemplateOptions) {
  const usable = async (schedule: JobSchedulerJson | undefined) => {
    if (!schedule?.next || schedule.every !== every || schedule.name !== name) return false;
    const job = await queue.getJob(`repeat:${id}:${schedule.next}`);
    if (!job || job.name !== name) return false;
    return ['waiting', 'delayed', 'active', 'prioritized'].includes(await job.getState());
  };
  const previous = await queue.getJobScheduler(id);
  if (await usable(previous)) return;
  // A worker may have advanced the pointer during the observation.
  const latest = await queue.getJobScheduler(id);
  if (latest?.next !== previous?.next && await usable(latest)) return;
  await queue.upsertJobScheduler(id, { every }, { name, opts });
}
