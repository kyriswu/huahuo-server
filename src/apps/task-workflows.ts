import { recoverTitleDispatch } from '../modules/content-assets/title-jobs.js';
import type pg from 'pg';
import { finalizeBusinessFailureTx } from '../modules/tasks/business-finalization.js';
import { failInsightAttempt } from '../modules/content-assets/insight-jobs.js';
import { linkChildSettledSql, resumesLinkImport } from '../modules/content-assets/link-task-continuation.js';
import { chatAgentContinuationSql, resumesAgentReply } from '../modules/chat/agent-turn-continuation.js';
import { funAsrContinuationSql, funAsrRecoverySql, resumesFunAsr } from '../modules/funasr/task-continuation.js';
import { recoverableParserIntentSql, hasBoundParserWork, parserContinuationSql, parserRequestId, sharedDocumentReceipt, sharedReceiptRecoveryExhausted, usesParserCallbacks } from '../modules/ingestion/parser-task-continuation.js';
import { encodeDocumentReference } from '../modules/ingestion/document-reference.js';
import { abandonRunningAttemptSql } from '../modules/tasks/lifecycle.js';
import { hasNodeStartup, nodeStartContinuationSql, resumesNodeStart } from '../modules/processing-nodes/task-continuation.js';
import { releasedLeaseSql, type SchedulerDeliveryPolicy, type WorkerDeliveryPolicy } from '../modules/tasks/delivery-policy.js';
import { funAsrTaskKind, insightKind, isFunAsrTask, titleGenerationKind } from '../modules/tasks/model.js';
import { TaskScheduler, type TaskPublisher } from '../modules/tasks/scheduler.js';
import { enrollmentKind } from '../modules/voiceprint/model.js';
import { expiredVoiceprint, voiceprintBacklog } from '../modules/voiceprint/task-dispatch.js';
import type { TaskMetrics } from '../plugins/metrics.js';

const waiting = [parserContinuationSql, recoverableParserIntentSql, nodeStartContinuationSql, linkChildSettledSql, funAsrContinuationSql,
  chatAgentContinuationSql]
  .map(condition => `(${condition})`).join(' OR ');

export function workerDeliveryPolicy(asr: boolean, standaloneVoiceprints = false): WorkerDeliveryPolicy {
  const provider = asr ? `(t.kind<>'${funAsrTaskKind}' OR (${funAsrContinuationSql}))` : `t.kind<>'${funAsrTaskKind}'`;
  const dedicated = standaloneVoiceprints ? ` AND t.kind<>'${enrollmentKind}'` : '';
  return {
    supportedKinds: provider + dedicated,
    continuations: { waiting, cancelled: [parserContinuationSql, recoverableParserIntentSql, nodeStartContinuationSql, funAsrContinuationSql]
      .map(condition => `(${condition})`).join(' OR ') },
    resumesAttempt: task => Boolean(sharedDocumentReceipt(task)) || Boolean(parserRequestId(task.external_reference)) ||
      (usesParserCallbacks(task.kind) && task.external_state === 'unknown' && Boolean(task.external_reference?.startsWith('xberg-intent:'))) ||
      resumesLinkImport(task) || resumesNodeStart(task) || resumesFunAsr(task) || resumesAgentReply(task),
  };
}

const schedulerDeliveryPolicy: SchedulerDeliveryPolicy = {
  continuations: { waiting, cancelled: `(${funAsrContinuationSql} OR (${recoverableParserIntentSql})) AND ${releasedLeaseSql}` },
  recoverable: funAsrRecoverySql,
  async recover(tx, task) {
    if (task.kind === titleGenerationKind && task.external_state !== 'none') {
      await recoverTitleDispatch(tx,task);
      return 'handled';
    }
    if (task.kind === insightKind && task.state === 'running') {
      // The task lock also fences creation of the durable model intent. When
      // this attempt has not registered an intent, it can be delivered again.
      if (task.external_state === 'none' && !task.cancel_requested_at &&
          !(await tx.query("SELECT 1 FROM ai_template_runs WHERE id=$1 AND state IN ('running','succeeded')", [task.id])).rowCount)
        return {state:'queued', restoreBudget:true};
      await failInsightAttempt(tx, task, 'TASK_LEASE_LOST', true, true);
      return 'handled';
    }
    const receipt=sharedDocumentReceipt(task);
    if(receipt){
      if(sharedReceiptRecoveryExhausted(task,receipt)){
        await tx.query(abandonRunningAttemptSql,[task.id,task.attempt_no]);
        // The receipt stays available to an audited recovery, including when
        // Redis could not acknowledge a terminal parser request.
        await finalizeBusinessFailureTx(tx,task,{state:'failed',errorCode:'DOCUMENT_COMPLETION_INTERRUPTED',retryable:true});
        return 'handled';
      }
      if(receipt.receiptAttempt===undefined){
        await tx.query('UPDATE tasks SET external_reference=$2 WHERE id=$1',[task.id,encodeDocumentReference({...receipt,receiptAttempt:task.attempt_no})]);
      }
      return {state:'reconciling',redispatch:true};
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
