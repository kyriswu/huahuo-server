import type { TaskRow } from './model.js';
import type pg from 'pg';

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

export interface TaskExecutor {
  execute(attempt: Attempt): Promise<{ digest: string; bytes: number }>;
}

export interface ExternalTaskExecutor {
  execute(attempt: Attempt): Promise<boolean>;
  fail?(attempt: Attempt, code: string, retryable: boolean): Promise<boolean>;
}
