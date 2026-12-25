import type { IncomingHttpHeaders } from 'node:http';
import { DomainError, type AccessScope, type Scope } from './store.js';

const uuid = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/iu;

/** The gateway and trusted internal callers supply identity; business handlers
 * never turn a Bearer token or a request body into a user scope. */
export function readTrustedScope(headers: IncomingHttpHeaders, traceId: string, internal = false): Scope {
  const userId = headers['x-huahuo-user-id'];
  const sessionId = headers['x-huahuo-session-id'];
  const method = headers['x-huahuo-auth-method'];
  if (typeof userId !== 'string' || !uuid.test(userId)
    || typeof sessionId !== 'string' || !uuid.test(sessionId)
    || (method !== 'bearer' && method !== 'cookie')) {
    throw new DomainError(401, 'UNAUTHORIZED');
  }
  const runId=internal?headers['x-huahuo-chat-run-id']:undefined;
  const dispatchId=internal?headers['x-huahuo-chat-execution']:undefined;
  if(runId!==undefined||dispatchId!==undefined) {
    if(typeof runId!=='string'||!uuid.test(runId)||typeof dispatchId!=='string'||!uuid.test(dispatchId))
      throw new DomainError(401,'UNAUTHORIZED');
    return Object.freeze({userId:userId.toLowerCase(),sessionId:sessionId.toLowerCase(),authMethod:method,traceId,
      chatExecution:Object.freeze({runId:runId.toLowerCase(),dispatchId:dispatchId.toLowerCase()})});
  }
  return Object.freeze({ userId: userId.toLowerCase(), sessionId: sessionId.toLowerCase(), authMethod: method, traceId });
}

/** Long-lived subscriptions must match the specific access grant verified by ingress. */
export function readTrustedAccessScope(headers: IncomingHttpHeaders, traceId: string): AccessScope {
  const scope = readTrustedScope(headers, traceId);
  const accessJti = headers['x-huahuo-access-jti'];
  if (typeof accessJti !== 'string' || !uuid.test(accessJti)) throw new DomainError(401, 'UNAUTHORIZED');
  return Object.freeze({ ...scope, accessJti: accessJti.toLowerCase() });
}
