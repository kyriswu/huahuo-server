import type pg from 'pg';
import type { TaskRow } from './model.js';
import type { FinalizeUnsuccessfulTask } from './reservations.js';

// Both consumers use the same persisted eligibility for new work. A worker
// additionally needs a released lease, whereas repair also inspects delivery age.
export const runnableTaskSql = "t.state IN ('queued','retry_scheduled') AND t.external_state='none'";
export const releasedLeaseSql = '(t.lease_until IS NULL OR t.lease_until<now())';

export interface TaskContinuations {
  waiting: string;
  cancelled: string;
}

export function continuationTaskSql(continuations?: TaskContinuations) {
  if (!continuations) return 'false';
  return `((t.state IN ('waiting_external','reconciling') AND (${continuations.waiting}))
    OR (t.state='cancel_requested' AND (${continuations.cancelled})))`;
}

export interface WorkerDeliveryPolicy {
  /** Static SQL owned by the registered executors, using t for the task row. */
  supportedKinds: string;
  continuations: TaskContinuations;
  resumesAttempt(task: TaskRow): boolean;
}

export interface ExpiredTask {
  state: 'reconciling' | 'queued' | 'waiting_external' | 'failed' | 'cancelled';
  redispatch?: boolean;
  restoreBudget?: boolean;
}

export interface SchedulerDeliveryPolicy {
  continuations: TaskContinuations;
  /** A parked cancellation can be owned by its external workflow instead of by lease recovery. */
  recoverable: string;
  recover?(tx: pg.PoolClient, task: TaskRow): Promise<ExpiredTask | 'handled' | undefined>;
  finalizeFailure?: FinalizeUnsuccessfulTask;
  dedicatedBacklog?: { sql: string; kinds: readonly string[] };
}
