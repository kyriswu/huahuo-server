import pg from 'pg';
import type { KbSourceType } from './types.js';

export class KbSourceLockError extends Error {
  readonly retryable = true;
  constructor(readonly code: 'KB_LOCK_LOST'|'KB_LOCK_UNAVAILABLE'|'KB_LEASE_LOST') { super(code); }
}

export interface KbSourceLock {
  readonly signal: AbortSignal;
  transaction<T>(operation: (tx: pg.Client) => Promise<T>): Promise<T>;
}

/** Use one dedicated session for the source lock and protected PG writes. */
export async function withKbSourceLock<T>(
  pool: pg.Pool, type: KbSourceType, id: string, attemptSignal: AbortSignal|undefined,
  operation: (lock: KbSourceLock) => Promise<T>,
): Promise<T> {
  if (attemptSignal?.aborted) throw new KbSourceLockError('KB_LEASE_LOST');
  const client = new pg.Client({
    ...pool.options, application_name:'huahuo-kb-lock', lock_timeout:5000,
    keepAlive:true, keepAliveInitialDelayMillis:5000,
  });
  const controller = new AbortController(), { signal } = controller;
  let acquired = false, disconnected = false, transactionOpen = false, probing = false;
  let closing: Promise<void>|undefined, timer: ReturnType<typeof setInterval>|undefined;
  const close = () => closing ??= client.end().catch(() => {});
  const lost = () => {
    disconnected = true;
    controller.abort(new KbSourceLockError('KB_LOCK_LOST'));
  };
  const cancelled = () => {
    controller.abort(new KbSourceLockError('KB_LEASE_LOST'));
    // Once acquired, keep a live lock until already-issued writes settle.
    if (!acquired) void close();
  };
  client.on('error', lost);
  client.on('end', lost);
  attemptSignal?.addEventListener('abort', cancelled, { once:true });

  const transaction = async <R>(run: (tx: pg.Client) => Promise<R>): Promise<R> => {
    signal.throwIfAborted();
    transactionOpen = true;
    try {
      await client.query('BEGIN');
      signal.throwIfAborted();
      const result = await run(client);
      signal.throwIfAborted();
      await client.query('COMMIT');
      return result;
    } catch (error) {
      if (!disconnected) {
        try { await client.query('ROLLBACK'); }
        catch { lost(); }
      }
      signal.throwIfAborted();
      throw error;
    } finally { transactionOpen = false; }
  };

  try {
    try {
      await client.connect();
      signal.throwIfAborted();
      await client.query('SELECT pg_advisory_lock(hashtextextended($1,0))', ['kb:'+type+':'+id]);
      acquired = true;
    } catch {
      signal.throwIfAborted();
      throw new KbSourceLockError('KB_LOCK_UNAVAILABLE');
    }
    // Probe the lock session itself during external I/O, even if the worker's
    // separate task heartbeat can still reach PostgreSQL.
    timer = setInterval(() => {
      if (transactionOpen || probing || signal.aborted) return;
      probing = true;
      void client.query('SELECT 1').catch(lost).finally(() => { probing = false; });
    }, 5000);
    timer.unref();
    signal.throwIfAborted();
    try {
      const result = await operation({ signal, transaction });
      signal.throwIfAborted();
      return result;
    } catch (error) {
      signal.throwIfAborted();
      throw error;
    }
  } finally {
    if (timer) clearInterval(timer);
    attemptSignal?.removeEventListener('abort', cancelled);
    client.off('end', lost);
    await close();
    client.off('error', lost);
  }
}
