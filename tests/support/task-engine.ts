import { workerDeliveryPolicy } from '../../src/apps/task-workflows.js';
import type pg from 'pg';
import { finalizeBusinessFailureTx, finalizeBusinessSuccessTx } from '../../src/modules/tasks/business-finalization.js';
import type { Attempt } from '../../src/modules/tasks/execution.js';
import { queues, type QueueName } from '../../src/modules/tasks/model.js';
import { TaskEngine, type TaskEngineOptions } from '../../src/modules/tasks/engine.js';
import { workerTaskBindings, type WorkerTaskExecutors } from '../../src/apps/worker-task-bindings.js';

// Unit-style workflow fixtures execute individual durable attempts without a Redis
// delivery. Read the queue they would have received from the outbox.
class TestTaskEngine extends TaskEngine {
  async executeAndFollowHandoff(attempt: Attempt) {
    const result = await this.execute(attempt);
    if (attempt.task.queue !== 'extraction' || attempt.stepOutcome !== 'deferred') return result;
    const next = await this.claim(attempt.task.id, attempt.owner, 'indexing');
    return next ? this.execute(next) : result;
  }

  override async claim(id: string, owner: string, queue?: QueueName) {
    if (!queue) {
      const { rows: [task] } = await this.pool.query<{ queue: string }>('SELECT queue FROM tasks WHERE id=$1', [id]);
      queue = queues.find(name => name === task?.queue);
    }
    return queue ? super.claim(id, owner, queue) : null;
  }
}

export function createTestTaskEngine(pool: pg.Pool, leaseMs?: number,
  options: WorkerTaskExecutors & Omit<TaskEngineOptions, 'resolveTask'> = {}) {
  return new TestTaskEngine(pool, leaseMs, { finalizeFailure:finalizeBusinessFailureTx,finalizeSuccess:finalizeBusinessSuccessTx, ...options, resolveTask: workerTaskBindings(pool, options), delivery: workerDeliveryPolicy(Boolean(options.asr)) });
}
