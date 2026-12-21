import { ParserExecutionDeferred } from '../../lib/document-parser-machine/index.js';
import type { Attempt, TaskHandler } from '../tasks/execution.js';
import type { TaskEngine } from '../tasks/engine.js';
import { extractOriginalKind, fileDocumentParseKind, type TaskRow } from '../tasks/model.js';
import { chatAttachmentKind, chatKind } from '../chat/model.js';
import type { ManagedDocumentExtractor } from './document-extraction.js';
import { decodeDocumentReference, identifiedParserIntent, type DocumentParseState } from './document-reference.js';

const parserTaskKinds = ['rag.document-ingest', 'text.ingest', extractOriginalKind, fileDocumentParseKind, chatKind, chatAttachmentKind];
export const usesParserCallbacks = (kind: string) => parserTaskKinds.includes(kind);
const parserKindSql = `t.kind IN (${parserTaskKinds.map(kind => `'${kind}'`).join(',')})`;

export const sharedDocumentCompletionSql = `t.kind='${fileDocumentParseKind}' AND t.external_state='none' AND t.external_reference LIKE 'xberg-complete:%'`;
export const parserContinuationSql = `(${parserKindSql}
  AND (t.external_reference LIKE 'xberg-bound:%' OR t.external_reference LIKE 'xberg-job:%'
    OR t.external_reference LIKE 'xberg-cancelling:%')) OR (${sharedDocumentCompletionSql})`;

/** A shared parse with a terminal receipt may only finish local work. Older
 * completed references predate receiptAttempt and are eligible for recovery. */
export function sharedDocumentReceipt(task:Pick<TaskRow,'kind'|'external_state'|'external_reference'>):DocumentParseState|undefined {
  if(task.kind!==fileDocumentParseKind||task.external_state!=='none')return;
  try {
    const state=decodeDocumentReference(task.external_reference??null);
    if(state?.phase==='complete'||(state?.receiptAttempt!==undefined&&['job','cancelling'].includes(state.phase)))return state;
  } catch { /* No valid receipt identity. */ }
}

export function sharedReceiptRecoveryExhausted(task:TaskRow,state:DocumentParseState) {
  return state.receiptAttempt!==undefined&&task.attempt_no-state.receiptAttempt>=task.max_attempts;
}

// Identified submissions can be queried immediately. Legacy POSTs still require a callback or deadline.
export const recoverableParserIntentSql = `${parserKindSql}
  AND t.external_state='unknown' AND t.external_reference LIKE 'xberg-intent:%'
  AND EXISTS (SELECT 1 FROM document_parse_callbacks c WHERE c.task_id=t.id
    AND NOT c.consumed AND (c.job_id=c.id::text OR c.deadline_at<=now()))`;

export const hasBoundParserWork = (reference: string | null | undefined) => /^xberg-(?:bound|job|cancelling):/u.test(reference ?? '') ||
  Boolean(reference?.startsWith('xberg-intent:') && parserRequestId(reference));

export function parserRequestId(reference: unknown): string | undefined {
  if (typeof reference !== 'string') return;
  if(reference.startsWith('xberg-intent:')){
    try{const state=decodeDocumentReference(reference);if(identifiedParserIntent(state))return state.requestId;}
    catch{return;}
    return;
  }
  const match = /^xberg-(?:bound|job|cancelling):([A-Za-z0-9_-]+)$/.exec(reference);
  try {
    const id = match ? JSON.parse(Buffer.from(match[1]!, 'base64url').toString()).requestId : undefined;
    return typeof id === 'string' ? id : undefined;
  } catch { return; }
}

export function deferParserAttempt(engine: TaskEngine, attempt: Attempt, delayMs: number) {
  return engine.defer(attempt, delayMs, async (tx, task) => {
    const requestId = parserRequestId(task.external_reference);
    // A cancelled attempt may hand off a durable parser receipt, but cannot
    // clear cancellation or hand off a legacy POST with no queryable identity.
    const cancelling = task.state === 'cancel_requested' && task.version > attempt.version &&
      Boolean(task.cancel_requested_at && requestId) && usesParserCallbacks(task.kind);
    if (!cancelling && (task.state !== 'running' || task.version !== attempt.version)) return;
    const ready = requestId && (await tx.query('SELECT 1 FROM document_parse_callbacks WHERE request_id=$1 AND terminal_state IS NOT NULL AND NOT consumed', [requestId])).rowCount;
    return { state: cancelling ? 'cancel_requested' : 'waiting_external', delayMs: cancelling || ready ? 0 : delayMs };
  });
}

export const withParserContinuation = (run: TaskHandler,
  extractor?: Pick<ManagedDocumentExtractor, 'stopBusiness'>): TaskHandler => async (attempt, engine) => {
  try {
    const stopped = await extractor?.stopBusiness(attempt, engine);
    if (stopped !== undefined) return stopped;
    return await run(attempt, engine);
  } catch (error) {
    if (!(error instanceof ParserExecutionDeferred)) throw error;
    return deferParserAttempt(engine, attempt, error.delayMs);
  }
};
