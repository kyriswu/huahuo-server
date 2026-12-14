import type { TaskRow } from './model.js';
import type pg from 'pg';
import type { TaskEngine } from './engine.js';

export type TaskStepOutcome = 'recorded' | 'deferred' | 'stale' | 'retry_scheduled' | 'reconciling';

export interface Attempt {
  task: TaskRow;
  owner: string;
  version: number;
  attempt: number;
  voiceprintAtCapacity?: boolean;
  voiceprintCeiling?: number;
  signal?: AbortSignal;
  /** An attempt holding a session during storage I/O can renew its lease on that connection. */
  heartbeatClient?: pg.PoolClient;
  stepOutcome?: TaskStepOutcome;
}

export interface TaskCompletion {
  digest: string;
  bytes: number;
  apply?: (tx: pg.PoolClient) => Promise<void>;
}

/** Returning a completion commits it in the engine. A boolean is the outcome of an executor-owned step. */
export type TaskHandler = (attempt: Attempt, engine: TaskEngine) => Promise<TaskCompletion | boolean>;
export type TaskResolver = (kind: string) => TaskHandler | undefined;

export interface TaskExecutor {
  execute(attempt: Attempt): Promise<TaskCompletion>;
}

export interface ExternalTaskExecutor {
  execute(attempt: Attempt): Promise<boolean>;
  fail?(attempt: Attempt, code: string, retryable: boolean): Promise<boolean>;
}
