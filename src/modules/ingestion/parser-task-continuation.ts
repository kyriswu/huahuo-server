import { ParserExecutionDeferred } from '../../lib/document-parser-machine/index.js';
import type { Attempt, TaskHandler } from '../tasks/execution.js';
import type { TaskEngine } from '../tasks/engine.js';
import { extractOriginalKind } from '../tasks/model.js';

const parserTaskKinds = ['rag.document-ingest', 'text.ingest', extractOriginalKind, 'chat.reply'];
export const usesParserCallbacks = (kind: string) => parserTaskKinds.includes(kind);

export const parserContinuationSql = `t.kind IN (${parserTaskKinds.map(kind => `'${kind}'`).join(',')})
  AND (t.external_reference LIKE 'xberg-bound:%' OR t.external_reference LIKE 'xberg-job:%'
    OR t.external_reference LIKE 'xberg-cancelling:%')`;

export const hasBoundParserWork = (reference: string | null | undefined) => /^xberg-(?:bound|job|cancelling):/u.test(reference ?? '');

export function parserRequestId(reference: unknown): string | undefined {
  if (typeof reference !== 'string') return;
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
    // clear cancellation or hand off an unconfirmed POST intent.
    const cancelling = task.state === 'cancel_requested' && task.version > attempt.version &&
      Boolean(task.cancel_requested_at && requestId) && usesParserCallbacks(task.kind);
    if (!cancelling && (task.state !== 'running' || task.version !== attempt.version)) return;
    const ready = requestId && (await tx.query('SELECT 1 FROM document_parse_callbacks WHERE request_id=$1 AND terminal_state IS NOT NULL AND NOT consumed', [requestId])).rowCount;
    return { state: cancelling ? 'cancel_requested' : 'waiting_external', delayMs: cancelling || ready ? 0 : delayMs };
  });
}

export const withParserContinuation = (run: TaskHandler): TaskHandler => async (attempt, engine) => {
  try {
    return await run(attempt, engine);
  } catch (error) {
    if (!(error instanceof ParserExecutionDeferred)) throw error;
    return deferParserAttempt(engine, attempt, error.delayMs);
  }
};
