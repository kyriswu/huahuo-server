import type pg from 'pg';
import { randomUUID } from 'node:crypto';
import { DomainError } from '../../lib/domain-error.js';
export { DomainError } from '../../lib/domain-error.js';
export type TaskScope = Pick<Scope, 'userId' | 'traceId'> & Partial<Pick<Scope, 'sessionId' | 'authMethod'>>;
export interface Scope {
  readonly authMethod?: 'bearer' | 'cookie';
  readonly userId: string;
  readonly sessionId: string;
  readonly traceId: string;
  readonly chatExecution?: { readonly runId: string; readonly dispatchId: string };
}
export type AccessScope = Scope & { readonly accessJti: string };
const commitCallbacks = new WeakMap<pg.PoolClient, Array<() => Promise<void>>>();
/** Best-effort cache cleanup after the database commit; never changes its result. */
export function afterCommit(tx: pg.PoolClient, callback: () => Promise<void>): void {
  const callbacks = commitCallbacks.get(tx);
  if (!callbacks) throw new Error('TRANSACTION_REQUIRED');
  callbacks.push(callback);
}
export interface TransactionBudget { signal: AbortSignal; remainingMs(): number; }
interface TransactionOptions {
  isolation?: 'repeatable read';
  onConnectionWait?: (seconds: number) => void;
}
export async function transaction<T>(pool: pg.Pool, fn: (tx: pg.PoolClient) => Promise<T>, budget?: TransactionBudget, options?: TransactionOptions): Promise<T> {
  budget?.signal.throwIfAborted();
  const waitingSince = options?.onConnectionWait ? performance.now() : undefined;
  let tx: pg.PoolClient;
  try { tx = await pool.connect(); }
  finally {
    if (waitingSince !== undefined) {
      try { options?.onConnectionWait?.((performance.now() - waitingSince) / 1000); } catch { /* Diagnostics must not affect checkout. */ }
    }
  }
  if (budget?.signal.aborted) { tx.release(); budget.signal.throwIfAborted(); }
  const callbacks: Array<() => Promise<void>> = [];
  commitCallbacks.set(tx, callbacks);
  let connectionError: Error | undefined, discard = false, committed = false;
  let result: T | undefined, failure: unknown, failed = false;
  // Redis can be awaited while this client is checked out but idle. pg emits
  // connection failures there instead of rejecting a query, so retain the error.
  const onError = (error: Error) => { connectionError = error; discard = true; };
  tx.on('error', onError);
  try {
    await tx.query(options?.isolation === 'repeatable read' ? 'BEGIN ISOLATION LEVEL REPEATABLE READ' : 'BEGIN');
    try {
      if (budget) {
        budget.signal.throwIfAborted();
        const remaining = budget.remainingMs(), configured = pool.options?.statement_timeout;
        if (!configured || remaining < configured) {
          await tx.query("SELECT set_config('statement_timeout',$1,true)", [String(Math.max(1, remaining))]);
        }
        budget.signal.throwIfAborted();
      }
      result = await fn(tx);
      budget?.signal.throwIfAborted();
      if (connectionError) throw connectionError;
      await tx.query('COMMIT');
      committed = true;
    }
    catch (e) {
      failed = true; failure = e;
      if (!connectionError) {
        try {
          const commit = e instanceof DomainError && e.commit;
          await tx.query(commit ? 'COMMIT' : 'ROLLBACK');
          committed = commit;
        } catch { discard = true; }
      }
    }
  } catch (e) { failed = true; failure = e; discard = true; }
  finally { commitCallbacks.delete(tx); tx.removeListener('error', onError); tx.release(discard); }
  // Never hold a pool connection or attempt ROLLBACK while cache cleanup waits.
  if (committed) await Promise.allSettled(callbacks.map(async callback => callback()));
  if (failed) throw failure;
  return result as T;
}
export async function lock(tx: pg.PoolClient, value: string) { await tx.query('SELECT pg_advisory_xact_lock(hashtextextended($1, 0))', [value]); }
export async function audit(tx: pg.PoolClient, scope: Scope, action: string, targetId?: string) {
  await tx.query('INSERT INTO user_audit_events(id,user_id,session_id,action,target_id,trace_id) VALUES($1,$2,$3,$4,$5,$6)', [randomUUID(),scope.userId,scope.sessionId,action,targetId ?? null,scope.traceId]);
}
export const activeSessionSql = `SELECT s.id FROM user_sessions s
  JOIN users u ON u.id=s.user_id AND u.status='active' AND u.deleted_at IS NULL
  WHERE s.id=$1 AND s.user_id=$2 AND s.revoked_at IS NULL
    AND s.expires_at>now() AND s.access_expires_at>now() FOR SHARE OF s`;

export async function assertScope(tx: Pick<pg.Client, 'query'>, scope: Scope, threadId?: string, write = false) {
  if (scope.chatExecution) {
    // An internal dispatch authorizes only its claimed turn. The original session
    // ID is a binding to the stored turn, never a reusable login credential.
    const {runId,dispatchId}=scope.chatExecution;
    // Durable tool writes serialize with task cancellation first, then with
    // conversation deletion. Read-only tools need no task or conversation lock.
    if (write) {
      const task = await tx.query('SELECT id FROM tasks WHERE id=$1 AND user_id=$2 FOR SHARE', [runId,scope.userId]);
      if (!task.rowCount) throw new DomainError(401, 'CHAT_EXECUTION_EXPIRED');
    }
    const active=await tx.query(`SELECT m.run_id FROM chat_turns m
      JOIN users u ON u.id=m.user_id AND u.status='active' AND u.deleted_at IS NULL
      JOIN chat_conversations c ON c.id=m.conversation_id AND c.user_id=m.user_id AND c.deleted_at IS NULL
      JOIN tasks t ON t.id=m.run_id AND t.user_id=m.user_id AND t.kind='chat.agent-reply'
      WHERE m.session_id=$1 AND m.user_id=$2 AND m.run_id=$3
        AND ($6::text IS NULL OR m.conversation_id::text=lower($6))
        AND m.agent_claimed_at>clock_timestamp()-interval '6 minutes' AND m.auth_method=$5
        AND t.external_state='submitted' AND t.external_reference=$4
        AND t.state IN ('running','reconciling','waiting_external') AND t.cancel_requested_at IS NULL
      FOR SHARE OF u${write ? ',c' : ''}`,[scope.sessionId,scope.userId,runId,'huox:'+dispatchId,scope.authMethod??'bearer',threadId??null]);
    if(!active.rowCount)throw new DomainError(401,'CHAT_EXECUTION_EXPIRED');
    return;
  }
  const r = await tx.query(activeSessionSql, [scope.sessionId,scope.userId]);
  if (!r.rowCount) throw new DomainError(401,'AUTH_SESSION_EXPIRED');
}
export async function rateLimit(tx: pg.PoolClient, key: string, max: number, seconds: number, admin = false) {
  const table = admin ? 'admin_login_limits' : 'auth_rate_limits';
  const r = await tx.query<{hits:number}>(`INSERT INTO ${table}(key) VALUES($1)
   ON CONFLICT(key) DO UPDATE SET hits=CASE WHEN ${table}.window_started_at<now()-$2*interval '1 second' THEN 1 ELSE ${table}.hits+1 END,
   window_started_at=CASE WHEN ${table}.window_started_at<now()-$2*interval '1 second' THEN now() ELSE ${table}.window_started_at END RETURNING hits`, [key,seconds]);
  if (r.rows[0]!.hits > max) throw new DomainError(429, admin ? 'ADMIN_RATE_LIMITED' : 'SMS_RATE_LIMITED', true);
}
