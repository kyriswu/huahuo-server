import type { TaskRow } from './model.js';
import type pg from 'pg';
import type { TaskEngine } from './engine.js';

export type TaskStepOutcome = 'recorded' | 'deferred' | 'stale' | 'retry_scheduled' | 'reconciling';

export interface Attempt {
  task: TaskRow;
  owner: string;
  version: number;
  attempt: number;
  /** Local monotonic time sampled before the database grants or renews the lease. */
  leaseStartedAt?: number;
  beforeCommit?: (tx: pg.PoolClient) => Promise<void>;
  signal?: AbortSignal;
  /** An attempt holding a session during storage I/O can renew its lease on that connection. */
  heartbeatClient?: pg.PoolClient;
  stepOutcome?: TaskStepOutcome;
  /** In-memory phase for diagnosing a failed delivery in the structured log. */
  diagnosticStage?: string;
}

export interface TaskCompletion {
  digest: string;
  bytes: number;
  apply?: (tx: pg.PoolClient) => Promise<void>;
}

/** Returning a completion commits it in the engine. A boolean is the outcome of an executor-owned step. */
export type TaskHandler = (attempt: Attempt, engine: TaskEngine) => Promise<TaskCompletion | boolean>;
export interface TaskFailure {
  state: 'failed' | 'retry_scheduled' | 'reconciling' | 'waiting_external';
  code: string;
  retryable: boolean;
}

export interface TaskBinding {
  run?: TaskHandler;
  /** Return undefined to use the default failure transition. */
  fail?: (attempt: Attempt, code: string, retryable: boolean, engine: TaskEngine) => Promise<boolean | undefined>;
  afterFailedAttempt?: (tx: pg.PoolClient, task: TaskRow, failure: TaskFailure) => void | Promise<void>;
}
export type TaskResolver = (kind: string) => TaskBinding | undefined;

export interface TaskExecutor {
  execute(attempt: Attempt): Promise<TaskCompletion>;
}

export interface ExternalTaskExecutor {
  execute(attempt: Attempt): Promise<boolean>;
  fail?(attempt: Attempt, code: string, retryable: boolean): Promise<boolean>;
}
