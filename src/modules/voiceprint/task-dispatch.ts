import type pg from 'pg';
import type { SchedulerDeliveryPolicy, ExpiredTask } from '../tasks/delivery-policy.js';
import type { TaskEngine } from '../tasks/engine.js';
import type { Attempt, TaskFailure } from '../tasks/execution.js';
import { lockOwnedAttemptTx } from '../tasks/lifecycle.js';
import { event, type TaskRow } from '../tasks/model.js';
import type { VoiceprintCapabilities } from './dispatch.js';
import { enrollmentKind, voiceprintMatchKind } from './model.js';

export const voiceprintBacklog: NonNullable<SchedulerDeliveryPolicy['dedicatedBacklog']> = {
 kinds: [enrollmentKind, voiceprintMatchKind],
 sql: `SELECT kind AS queue,count(*)::int AS "pendingCount",
   greatest(0,extract(epoch FROM now()-min(available_at)))::double precision AS "oldestWaitingSeconds"
   FROM tasks WHERE kind IN ('voiceprint.enroll','voiceprint.match-transcript') AND external_state='none' AND available_at<=now()
     AND (state IN ('queued','retry_scheduled') OR (state='waiting_external' AND kind='voiceprint.match-transcript'))
   GROUP BY kind`,
};

export function expiredVoiceprint(task: TaskRow): ExpiredTask | undefined {
 if ((task.kind !== enrollmentKind && task.kind !== voiceprintMatchKind) ||
     task.external_state !== 'none' || task.state === 'cancel_requested') return;
 return {state:task.kind===voiceprintMatchKind?'waiting_external':'queued', redispatch:true, restoreBudget:true};
}

export function parkVoiceprintRetry(_tx: pg.PoolClient, _task: TaskRow, failure: TaskFailure) {
 if (failure.state==='retry_scheduled') failure.state='waiting_external';
}

export async function claimVoiceprint(engine:TaskEngine, owner: string, weight: number, ceiling: number, capabilities: VoiceprintCapabilities,signal?:AbortSignal): Promise<Attempt | null> {
  if(signal?.aborted)return null;
  return engine.runTransaction(async tx => {
   const { rows: [cursor] } = await tx.query<{ enrollments_since_match: number; capacity: number; paused: boolean }>(
    `SELECT enrollments_since_match,least(inflight_limit,$1) AS capacity,resume_after>now() AS paused
     FROM voiceprint_dispatch WHERE id=true FOR UPDATE`, [ceiling]);
   if (!cursor) throw new Error('VOICEPRINT_DISPATCH_CURSOR_MISSING');
   if (cursor.paused||signal?.aborted) return null;
   const running = await tx.query<{ count: number }>(`SELECT count(*)::int AS count FROM tasks
     WHERE state='running' AND kind IN ('voiceprint.enroll','voiceprint.match-transcript') AND lease_until>now()`);
   if (running.rows[0]!.count >= cursor.capacity) return null;
   const streak = cursor.enrollments_since_match;
   const kinds = streak >= weight ? [voiceprintMatchKind,enrollmentKind] : [enrollmentKind,voiceprintMatchKind];
   for (const kind of kinds) {
    if (kind === voiceprintMatchKind ? !capabilities.match : !capabilities.enroll) continue;
    const { rows: [task] } = await tx.query<TaskRow>(`
     SELECT * FROM tasks WHERE kind=$1 AND kind IN ('voiceprint.enroll','voiceprint.match-transcript')
       AND (state IN ('queued','retry_scheduled') OR (kind='voiceprint.match-transcript' AND state='waiting_external'))
       AND external_state='none' AND available_at<=now()
     ORDER BY available_at,created_at,id LIMIT 1 FOR UPDATE SKIP LOCKED`,[kind]);
    if(signal?.aborted)return null;
    if (!task) continue;
    const attempt = await engine.claimLocked(tx,task,owner);
    // A stop observed after the claim write but before its commit rolls back
    // the claim and the shared fairness cursor.
    signal?.throwIfAborted();
    if (attempt) {
     await tx.query('UPDATE voiceprint_dispatch SET enrollments_since_match=$1 WHERE id=true',
      [kind===enrollmentKind ? Math.min(streak+1,weight) : 0]);
     if (running.rows[0]!.count + 1 === cursor.capacity) attempt.beforeCommit = async tx => {
      await tx.query(`UPDATE voiceprint_dispatch
       SET inflight_limit=least(inflight_limit+1,$1),probe_after=now()+interval '15 seconds'
       WHERE id=true AND probe_after<=now() AND resume_after<=now() AND inflight_limit<$1`,[ceiling]);
     };
    }
    signal?.throwIfAborted();
    return attempt;
   }
   return null;
  });
 }

export async function yieldVoiceprint(engine:Pick<TaskEngine,'runTransaction'>, a: Attempt, delayMs: number, apply?: (tx: pg.PoolClient) => Promise<void>, fault?: string) {
  const deferred = await engine.runTransaction(async tx => {
   const task = await lockOwnedAttemptTx(tx,a);
   if (!task) return false;
   if (apply) await apply(tx);
   if (fault === 'VOICEPRINT_SERVICE_BUSY' || fault === 'VOICEPRINT_SERVICE_UNAVAILABLE') {
    await tx.query(`UPDATE voiceprint_dispatch SET inflight_limit=greatest(1,inflight_limit/2),
      resume_after=greatest(resume_after,now()+$1*interval '1 millisecond'),
      probe_after=now()+interval '15 seconds' WHERE id=true`, [Math.min(delayMs, 30_000)]);
   }
   await tx.query(`UPDATE tasks SET state=$3,resume_count=resume_count+1,
     lease_owner=NULL,lease_until=NULL,version=version+1,available_at=now()+$2*interval '1 millisecond',
     error_code=NULL,retryable=false,
     voiceprint_failure_since=CASE WHEN nullif($4::text,'VOICEPRINT_SERVICE_BUSY') IS NULL THEN voiceprint_failure_since ELSE coalesce(voiceprint_failure_since,now()) END,
     voiceprint_failures=voiceprint_failures+CASE WHEN nullif($4::text,'VOICEPRINT_SERVICE_BUSY') IS NULL THEN 0 ELSE 1 END
     WHERE id=$1`,[task.id,delayMs,task.kind===voiceprintMatchKind?'waiting_external':'queued',fault??null]);
   await tx.query("UPDATE task_attempts SET state='waiting_external',error_code=$3,finished_at=now() WHERE task_id=$1 AND attempt_no=$2",
    [task.id,a.attempt,fault??null]);
   await event(tx,task.id);
   return true;
  });
  a.stepOutcome=deferred?'deferred':'stale';
  return false;
 }
