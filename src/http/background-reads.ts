import type { FastifyReply } from 'fastify';
import { WorkGate, WorkQueueFullError } from '../lib/work-gate.js';
import { DomainError } from '../lib/domain-error.js';
import { withRequestCancellation } from './request-cancellation.js';

/** Reserve roughly half of the pool for ordinary business requests during bursts. */
export function createBackgroundReadGate(poolMax: number) {
  const active = Math.max(1, Math.ceil(poolMax / 2));
  return new WorkGate(active, active * 8, 2, 4);
}

export function isAssetCardRead(uri: string | undefined) {
  if (!uri?.startsWith('/api/v1/content-assets?')) return false;
  return new URLSearchParams(uri.slice(uri.indexOf('?') + 1)).has('contentAssetId');
}

export function rejectBackgroundRead(reply: FastifyReply, code: string): never {
  reply.header('Retry-After', String(5 + Math.floor(Math.random() * 26)));
  throw new DomainError(503, code);
}

export async function acquireBackgroundRead(gate: WorkGate, key: string, signal: AbortSignal,
  reply: FastifyReply, code: string) {
  const waiting = AbortSignal.any([signal, AbortSignal.timeout(250)]);
  try {
    return await gate.acquire(key, waiting);
  } catch (error) {
    signal.throwIfAborted();
    if (waiting.aborted || error instanceof WorkQueueFullError) rejectBackgroundRead(reply, code);
    throw error;
  }
}

export function withBackgroundRead<T>(gate:WorkGate, key:string, reply:FastifyReply, code:string, read:()=>Promise<T>) {
  return withRequestCancellation(reply, async signal => {
    const release = await acquireBackgroundRead(gate, key, signal, reply, code);
    try {
      signal.throwIfAborted();
      return await read();
    } finally { release(); }
  });
}
