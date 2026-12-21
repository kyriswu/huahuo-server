import { Type } from '@sinclair/typebox';
import type { FastifyInstance } from 'fastify';
import { PassThrough } from 'node:stream';
import type pg from 'pg';
import { ErrorSchema } from '../../contracts/envelope.js';
import type { PgEvents } from '../../lib/pg-events.js';
import { idempotencyKey } from '../identity/routes.js';
import { Strict } from '../identity/schemas.js';
import { DomainError, transaction } from '../identity/store.js';
import { isAppEvent, type AppEvent } from './publish.js';
import { readTrustedScope } from '../identity/trusted-scope.js';
import { WorkGate, WorkQueueFullError } from '../../lib/work-gate.js';

export const appEventsPath = '/api/v1/app-events';

type Outcome = 'completed' | 'client_abort' | 'shutdown' | 'backpressure' | 'error';
interface Connection {
  close(reason: Outcome): void;
  notify(event: AppEvent | 'ready'): void;
}

/** Only send invalidations. Every resource read goes back through normal authorization. */
export function registerAppEvents(app: FastifyInstance, pool: pg.Pool, events: PgEvents) {
  const connections = new Map<string, Set<Connection>>();
  // Only the admission transaction uses a pool slot. Keep one slot available for
  // ordinary business traffic and bound the number of pending handshakes.
  const admissionConcurrency = Math.max(1, (pool.options?.max ?? 5) - 1);
  const admissions = new WorkGate(admissionConcurrency, admissionConcurrency * 8, 2, 4);
  function attach(key: string, client: Connection) {
    const group = connections.get(key) ?? new Set();
    group.add(client);
    connections.set(key, group);
    return () => {
      group.delete(client);
      if (!group.size) connections.delete(key);
    };
  }
  function closeAll(reason: Outcome) {
    for (const group of connections.values()) for (const client of group) client.close(reason);
  }
  // A broken LISTEN may have missed a revocation. Re-admit on a fresh handshake.
  events.onDisconnect = () => closeAll('error');
  app.lifecycle.onDrain(() => closeAll('shutdown'));
  app.addHook('preClose', async () => closeAll('shutdown'));
  const pending = new Set<string>();
  let started: Promise<unknown> | undefined;
  function listen() {
    return started ??= Promise.all([
      events.subscribe('bearer_auth_cache',null,key => {
        if (!key) return;
        for (const client of connections.get(key) ?? []) client.close('completed');
      }),
      events.subscribe('app_events',null,payload => {
        if (!payload) return;
        const offset = payload.indexOf(':');
        if (offset !== 36) return;
        const id = payload.slice(0,offset);
        const event = payload.slice(offset+1);
        if (!isAppEvent(event)) return;
        const group = connections.get('user:'+id);
        if (!group || pending.has(payload)) return;
        // A single PostgreSQL read can contain many commits for the same account.
        // Collapse before fan-out so a burst cannot fill even a healthy stream.
        pending.add(payload);
        setImmediate(() => {
          pending.delete(payload);
          for (const client of group) client.notify(event);
        });
      }),
    ]);
  }

  app.get(appEventsPath, {
    schema: {
      description: '按需接收当前账号的变化提示。ready 表示连接就绪，业务自行选择如何处理消息，断线不重放。',
      querystring: Type.Object({}, Strict),
      response: {200: {content:{'text/event-stream':{schema:Type.String()}}},
        400:ErrorSchema,401:ErrorSchema,503:ErrorSchema},
    },
  }, async (request, reply) => {
    const scope = readTrustedScope(request.headers,request.id);
    idempotencyKey(request,'forbidden');
    const admissionAbort = new AbortController();
    const abortAdmission = () => admissionAbort.abort();
    reply.raw.once('close', abortAdmission);
    const waiting = AbortSignal.any([admissionAbort.signal, AbortSignal.timeout(250)]);
    let release: () => void;
    try {
      release = await admissions.acquire(scope.userId, waiting);
    } catch (error) {
      reply.raw.off('close', abortAdmission);
      if (reply.raw.destroyed) return;
      if (waiting.aborted || error instanceof WorkQueueFullError) {
        // Spread reconnects across a wide window, including after a fleet restart.
        reply.header('Retry-After', String(5 + Math.floor(Math.random() * 26)));
        throw new DomainError(503, 'APP_EVENTS_UNAVAILABLE');
      }
      throw error;
    }
    const body = new PassThrough({highWaterMark: 8192});
    const startedAt = performance.now();
    let closed = false, ready = false, count = 0, firstEventSeconds: number | undefined;
    let expiry: NodeJS.Timeout | undefined, heartbeat: NodeJS.Timeout | undefined;
    let detachUser: (() => void) | undefined, detachAccess: (() => void) | undefined;
    const close = (reason: Outcome) => {
      if (closed) return;
      closed = true;
      clearTimeout(expiry);
      clearInterval(heartbeat);
      detachUser?.();
      detachAccess?.();
      if (reason === 'backpressure') reply.raw.destroy();
      body.end();
      if (ready) app.metrics.recordStream('app_events',reason,(performance.now()-startedAt)/1000,firstEventSeconds,count);
    };
    function write(frame:string) {
      if (closed) return;
      if (!body.write(frame)) close('backpressure');
    }
    const client: Connection = {close,notify(event) {
      if (ready && !closed) {
        count++;
        firstEventSeconds ??= (performance.now()-startedAt)/1000;
        write('event: '+event+'\ndata: {"v":1}\n\n');
      }
    }};
    try {
      await listen();
      if (reply.raw.destroyed) return close('client_abort');
      await transaction(pool,async tx => {
        // Register under the session lock so logout cannot commit between check and attach.
        const {rows:[session]} = await tx.query<{access_hash:string;ttl:number}>(`
          SELECT s.access_hash, extract(epoch FROM least(s.access_expires_at,s.expires_at)-clock_timestamp())::float8 AS ttl
          FROM user_sessions s JOIN users u ON s.user_id=u.id
          WHERE s.id=$1 AND s.user_id=$2 AND s.revoked_at IS NULL
            AND u.status='active' AND u.deleted_at IS NULL FOR SHARE OF s,u`,[scope.sessionId,scope.userId]);
        if (!session || !(session.ttl > 0)) throw new DomainError(401,'AUTH_SESSION_EXPIRED');
        if (!events.listening || app.lifecycle.phase !== 'serving') throw new DomainError(503,'APP_EVENTS_UNAVAILABLE');
        detachUser = attach('user:'+scope.userId,client);
        detachAccess = attach('access:'+session.access_hash,client);
        expiry = setTimeout(() => close('completed'),Math.min(session.ttl*1000,2147483647));
        expiry.unref();
      });
      if (closed) throw new DomainError(503,'APP_EVENTS_UNAVAILABLE');
      if (reply.raw.destroyed) return close('client_abort');
      reply.raw.once('close',() => close('client_abort'));
      body.once('close',() => close('client_abort'));
      heartbeat = setInterval(() => write(': keepalive\n\n'),20000);
      heartbeat.unref();
      ready = true;
      client.notify('ready');
      return reply.type('text/event-stream; charset=utf-8').header('X-Accel-Buffering','no')
        .header('Cache-Control','private, no-store, no-transform').send(body);
    } catch (error) {
      close('error');
      throw error;
    } finally {
      reply.raw.off('close', abortAdmission);
      release();
    }
  });
}
