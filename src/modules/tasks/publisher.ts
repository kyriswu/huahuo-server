import { wakeId, type WorldWake } from '../external-world/schedule.js';
import { Queue } from 'bullmq';
import type { Redis } from 'ioredis';
import { assertQueueControlReady, ensurePeriodicJob, queueControlConnection } from './periodic.js';
import type { AppConfig } from '../../config/config.js';
import { queues, type QueueName } from './model.js';
import { worldAsrQueue, worldQueues, type WorldQueue } from './task-policy.js';
import type { Delivery, TaskPublisher } from './scheduler.js';

// Scheduler publishes deliveries without loading Worker execution dependencies.
export class QueuePublisher implements TaskPublisher {
  readonly connection: Redis;
  readonly queues: Map<QueueName, Queue>;
  private readonly remote = new Map<WorldQueue, Queue>();
  readonly worldAsr: Queue;

  constructor(config: AppConfig) {
    this.connection = queueControlConnection(config.redisQueueUrl);
    // Deliveries already admitted before collection was disabled still need
    // their own lane for receipts, reconciliation and retries.
    this.worldAsr = new Queue(worldAsrQueue,{connection:this.connection,prefix:config.queuePrefix});
    this.worldAsr.on('error',()=>undefined);
    if (config.worldRemote) {
      for (const name of worldQueues) {
        const queue = new Queue(name,{connection:this.connection,prefix:config.queuePrefix});
        queue.on('error',()=>undefined);
        this.remote.set(name, queue);
      }
    }
    this.queues = new Map(queues.map(name => {
      const queue = new Queue(name, { connection: this.connection, prefix: config.queuePrefix });
      queue.on('error', () => undefined);
      return [name, queue];
    }));
  }

  async publish(delivery: Delivery) {
    if (delivery.queue === 'voiceprint') return;
    assertQueueControlReady(this.connection);
    const queue = delivery.background ? this.worldAsr : this.queues.get(delivery.queue);
    if (!queue) throw new Error('QUEUE_JOB_UNAVAILABLE');
    const existing = await queue.getJob(delivery.id);
    if (existing) {
      const state = await existing.getState();
      // A fetched job can finish during drain without claiming the PG task.
      // BullMQ completion/failure therefore cannot suppress durable PG repair.
      if (state === 'completed' || state === 'failed') await existing.retry(state);
      else if (state === 'unknown') throw new Error('QUEUE_JOB_UNAVAILABLE');
      return;
    }
    await queue.add('execute', { taskId: delivery.task_id }, {
      jobId: delivery.id, attempts: 1,
      removeOnComplete: { age: 3600, count: 1000 },
      removeOnFail: { age: 86400, count: 1000 },
    });
  }

  async scheduleLinkHealth() {
    assertQueueControlReady(this.connection);
    await ensurePeriodicJob(this.queues.get('maintenance')!, 'link-provider-health', 60_000, 'links.health', {
      removeOnComplete: true, removeOnFail: true,
    });
  }

  async wakeWorld(jobs:WorldWake[], lane?:WorldQueue) {
    assertQueueControlReady(this.connection);
    const queue = lane ? this.remote.get(lane) : this.queues.get('maintenance');
    if (!queue) throw new Error('WORLD_QUEUE_UNAVAILABLE');
    await queue.addBulk(jobs.map(data=>({
      name:'world.process',data,opts:{jobId:wakeId(data),removeOnComplete:true,removeOnFail:true},
    })));
  }

  async wakeChatCleanup() {
    assertQueueControlReady(this.connection);
    // One wake-up drains a bounded batch; PostgreSQL retains all due receipts.
    await this.queues.get('maintenance')!.add('chat.cleanup', {}, {
      jobId:'chat-cleanup',removeOnComplete:true,removeOnFail:true,
    });
  }

  async close() {
    try {
      await Promise.all([this.worldAsr.close(), ...[...this.remote.values(),...this.queues.values()].map(queue => queue.close())]);
    } finally {
      this.connection.disconnect();
    }
  }
}
