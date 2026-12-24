import { recoverTitleDispatch } from '../modules/content-assets/title-jobs.js';
import type pg from 'pg';
import { finalizeBusinessFailureTx } from '../modules/tasks/business-finalization.js';
import { failInsightAttempt } from '../modules/content-assets/insight-jobs.js';
import { linkChildSettledSql, resumesLinkImport } from '../modules/content-assets/link-task-continuation.js';
import { funAsrContinuationSql, funAsrRecoverySql, resumesFunAsr } from '../modules/funasr/task-continuation.js';
import { expiredParserIntentSql, hasBoundParserWork, parserContinuationSql, parserRequestId, usesParserCallbacks } from '../modules/ingestion/parser-task-continuation.js';
import { hasNodeStartup, nodeStartContinuationSql, resumesNodeStart } from '../modules/processing-nodes/task-continuation.js';
import { releasedLeaseSql, type SchedulerDeliveryPolicy, type WorkerDeliveryPolicy } from '../modules/tasks/delivery-policy.js';
import { funAsrTaskKind, insightKind, isFunAsrTask, titleGenerationKind } from '../modules/tasks/model.js';
import { TaskScheduler, type TaskPublisher } from '../modules/tasks/scheduler.js';
import { enrollmentKind } from '../modules/voiceprint/model.js';
import { expiredVoiceprint, voiceprintBacklog } from '../modules/voiceprint/task-dispatch.js';
import type { TaskMetrics } from '../plugins/metrics.js';

const waiting = [parserContinuationSql, expiredParserIntentSql, nodeStartContinuationSql, linkChildSettledSql, funAsrContinuationSql]
  .map(condition => `(${condition})`).join(' OR ');

export function workerDeliveryPolicy(asr: boolean, standaloneVoiceprints = false): WorkerDeliveryPolicy {
  const provider = asr ? `(t.kind<>'${funAsrTaskKind}' OR (${funAsrContinuationSql}))` : `t.kind<>'${funAsrTaskKind}'`;
  const dedicated = standaloneVoiceprints ? ` AND t.kind<>'${enrollmentKind}'` : '';
  return {
    supportedKinds: provider + dedicated,
    continuations: { waiting, cancelled: [parserContinuationSql, expiredParserIntentSql, nodeStartContinuationSql, funAsrContinuationSql]
      .map(condition => `(${condition})`).join(' OR ') },
    resumesAttempt: task => Boolean(parserRequestId(task.external_reference)) ||
      (usesParserCallbacks(task.kind) && task.external_state === 'unknown' && Boolean(task.external_reference?.startsWith('xberg-intent:'))) ||
      resumesLinkImport(task) || resumesNodeStart(task) || resumesFunAsr(task),
  };
}

const schedulerDeliveryPolicy: SchedulerDeliveryPolicy = {
  continuations: { waiting, cancelled: `(${funAsrContinuationSql} OR (${expiredParserIntentSql})) AND ${releasedLeaseSql}` },
  recoverable: funAsrRecoverySql,
  async recover(tx, task) {
    if (task.kind === titleGenerationKind && task.external_state !== 'none') {
      await recoverTitleDispatch(tx,task);
      return 'handled';
    }
    if (task.kind === insightKind && task.state === 'running') {
      await failInsightAttempt(tx, task, 'TASK_LEASE_LOST', true, true);
      return 'handled';
    }
    // A bound parser or node operation can be reconciled by its owning executor.
    if (hasBoundParserWork(task.external_reference) || hasNodeStartup(task.external_reference) || isFunAsrTask(task))
      return { state: 'reconciling', redispatch: true };
    return expiredVoiceprint(task);
  },
  finalizeFailure: finalizeBusinessFailureTx,
  dedicatedBacklog: voiceprintBacklog,
};

export function createTaskScheduler(pool: pg.Pool, publisher: TaskPublisher, owner?: string,
  redeliveryMs?: number, metrics?: TaskMetrics) {
  return new TaskScheduler(pool, publisher, owner, redeliveryMs, metrics, schedulerDeliveryPolicy);
}
