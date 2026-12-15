import { workerDeliveryPolicy } from '../../src/apps/task-workflows.js';
import type pg from 'pg';
import { finalizeBusinessFailureTx, finalizeBusinessSuccessTx } from '../../src/modules/tasks/business-finalization.js';
import { TaskEngine, type TaskEngineOptions } from '../../src/modules/tasks/engine.js';
import { workerTaskBindings, type WorkerTaskExecutors } from '../../src/apps/worker-task-bindings.js';

export function createTestTaskEngine(pool: pg.Pool, leaseMs?: number,
  options: WorkerTaskExecutors & Omit<TaskEngineOptions, 'resolveTask'> = {}) {
  return new TaskEngine(pool, leaseMs, { finalizeFailure:finalizeBusinessFailureTx,finalizeSuccess:finalizeBusinessSuccessTx, ...options, resolveTask: workerTaskBindings(pool, options), delivery: workerDeliveryPolicy(Boolean(options.asr)) });
}
