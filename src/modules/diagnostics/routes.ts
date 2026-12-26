import { InvestigationSource, SendMessage, ThreadParams, ThreadView, type SendMessage as Message, type InvestigationSource as Source } from '../../contracts/investigation.js';
import { devTarget, sendDevTask, taskForTurn } from './dev-task.js';
import type { InvestigationThreads } from './threads.js';
import { Type } from '@sinclair/typebox';
import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import type { AppConfig } from '../../config/config.js';
import { DiagnosticConfigView, DiagnosticResult, DiagnosticTurn, type DiagnosticConfigView as ConfigView } from '../../contracts/diagnostics.js';
import { success, ErrorSchema } from '../../contracts/envelope.js';
import { DomainError } from '../../lib/domain-error.js';
import type { AdminRouteGuard } from '../admin/routes.js';
import type { AdminScope } from '../admin/service.js';
import { Envelope, Strict } from '../identity/schemas.js';
import { maxArchiveBytes } from './archive.js';
import type { DiagnosticService } from './service.js';

const errors = { 400: ErrorSchema, 401: ErrorSchema, 403: ErrorSchema, 404: ErrorSchema, 413: ErrorSchema, 429: ErrorSchema, 503: ErrorSchema };
const root = '/admin/api/v1/diagnostics';
const canRead = (scope: AdminScope) => scope.role === 'superadmin' || scope.canReadClientLogs === true;

export function registerDiagnosticRoutes(app: FastifyInstance, guard: AdminRouteGuard, config: AppConfig, service?: DiagnosticService, threads?:InvestigationThreads) {
  app.get(root + '/config', {
    preHandler: guard.auth,
    schema: { querystring: Type.Object({}, Strict), response: { 200: Envelope(DiagnosticConfigView), ...errors } },
  }, async (req, reply) => {
    reply.header('Cache-Control', 'private, no-store');
    const scope = guard.scope(req);
    const enabled = Boolean(service) && canRead(scope);
    return success({ enabled, ...(enabled && threads && devTarget(service?.settings, scope) && { devTasks: true }), environment: config.appEnv as ConfigView['environment'] }, req.id);
  });

  void app.register(async router => {
    const admitted = new WeakMap<FastifyRequest, { scope: AdminScope; signal: AbortSignal }>();
    const active = new Set<string>();
    const requests = new Map<string, { until: number; count: number }>();
    const admit = async (req: FastifyRequest, reply: FastifyReply) => {
      const scope = guard.scope(req);
      if (!canRead(scope)) throw new DomainError(403, 'ADMIN_FORBIDDEN');
      if (!service) throw new DomainError(503, 'DIAGNOSTICS_DISABLED');
      const threadWrite=Boolean(req.routeOptions.url?.includes('/threads/'));
      if (!threadWrite && (active.size >= 2 || active.has(scope.adminId))) throw new DomainError(429, 'DIAGNOSTICS_BUSY');
      const now = Date.now();
      for (const [id, budget] of requests) if (budget.until <= now) requests.delete(id);
      const budgetKey=(threadWrite?'thread/':'read/')+scope.adminId;
      const budget = requests.get(budgetKey) ?? { until: now + 60_000, count: 0 };
      if (budget.count >= (threadWrite?60:20) || (requests.size >= 500 && !requests.has(budgetKey))) throw new DomainError(429, 'DIAGNOSTICS_BUSY');
      budget.count++;
      requests.set(budgetKey, budget);
      if (!threadWrite) active.add(scope.adminId);
      const controller = new AbortController();
      let done = false;
      const release = () => {
        if (done) return;
        done = true;
        controller.abort();
        if (!threadWrite) active.delete(scope.adminId);
      };
      req.raw.once('aborted', release);
      reply.raw.once('close', release);
      reply.raw.once('finish', release);
      admitted.set(req, { scope, signal: AbortSignal.any([controller.signal, AbortSignal.timeout(45_000)]) });
    };
    const preflight = [guard.auth, guard.csrf, admit];
    async function recheck(req: FastifyRequest, initial: AdminScope) {
      await guard.auth(req);
      const current = guard.scope(req);
      if (!canRead(current) || current.adminId !== initial.adminId || current.sessionId !== initial.sessionId || current.role !== initial.role)
        throw new DomainError(403, 'ADMIN_FORBIDDEN');
    }
    router.addContentTypeParser('application/octet-stream', { parseAs: 'buffer', bodyLimit: maxArchiveBytes }, (_req, body, done) => done(null, body));
    router.post(root + '/attachments', {
      onRequest: preflight, bodyLimit: maxArchiveBytes, schema: {
        querystring: Type.Object({}, Strict), response: { 200: Envelope(Type.Object({ attachmentId: Type.String({ format: 'uuid' }) })), ...errors },
      },
    }, async (req, reply) => {
      const { scope, signal } = admitted.get(req)!;
      if (!Buffer.isBuffer(req.body)) throw new DomainError(400, 'DIAGNOSTICS_ARCHIVE_INVALID');
      const result = req.headers['x-log-format']==='image' && service!.attachments
        ? await service!.attachments!.image(scope,req.body)
        : await service!.attach(scope, req.body, signal, req.headers['x-log-format'] === 'text' ? 'text' : 'jsonl');
      await recheck(req, scope);
      signal.throwIfAborted();
      req.log.info({ event: 'diagnostics.attachment.read', adminId: scope.adminId }, 'Diagnostic attachment read');
      return reply.header('Cache-Control', 'private, no-store').send(success(result, req.id));
    });
    if(threads) {
      const path=root+'/threads/:threadId';
      type Params={threadId:string};
      const response={200:Envelope(ThreadView),...errors};
      const write={onRequest:preflight,bodyLimit:4096};
      const deliver=async(req:FastifyRequest,reply:FastifyReply,value:Promise<ThreadView>)=>{
        const scope=guard.scope(req),result=await value;await recheck(req,scope);
        return reply.header('Cache-Control','private, no-store').send(success(result,req.id));
      };
      router.get<{Params:Params}>(path,{onRequest:guard.auth,schema:{params:ThreadParams,response}},async(req,reply)=>{
        const scope=guard.scope(req);
        if(!canRead(scope))throw new DomainError(403,'ADMIN_FORBIDDEN');
        return deliver(req,reply,threads.get(scope,req.params.threadId));
      });
      router.get<{ Params: Params & { imageId: string } }>(path + '/images/:imageId', {
        onRequest: [guard.auth, admit],
        schema: { params: Type.Object({ threadId: Type.String({ format: 'uuid' }), imageId: Type.String({ format: 'uuid' }) }, Strict) },
      }, async (req, reply) => {
        const { scope, signal } = admitted.get(req)!;
        const { threadId, imageId } = req.params;
        const thread = await threads.get(scope, threadId);
        const source = thread.sources.find(item => item.kind === 'image' && item.id === imageId);
        const image = source && await service!.attachments?.read(scope, imageId);
        if (image?.kind !== 'image') throw new DomainError(404, 'DIAGNOSTICS_ATTACHMENT_EXPIRED');
        await recheck(req, scope);
        signal.throwIfAborted();
        return reply.header('Cache-Control', 'private, no-store')
          .header('X-Content-Type-Options', 'nosniff')
          .header('Cross-Origin-Resource-Policy', 'same-origin')
          .type(image.mime).send(Buffer.from(image.data, 'base64'));
      });
      router.post<{ Params: Params; Body: { turnId: string } }>(path + '/dev-tasks', {
        ...write,
        schema: {
          params: ThreadParams, body: Type.Object({ turnId: Type.String({ format: 'uuid' }) }, Strict),
          response: { 200: Envelope(Type.Object({ taskId: Type.String({ format: 'uuid' }), url: Type.String() }, Strict)), ...errors },
        },
      }, async (req, reply) => {
        const { scope, signal } = admitted.get(req)!;
        const target = devTarget(service?.settings, scope);
        if (!target || config.appEnv !== 'test') throw new DomainError(403, 'ADMIN_FORBIDDEN');
        const { turn, tools } = await threads.completedTurn(scope, req.params.threadId, req.body.turnId);
        await recheck(req, scope);
        signal.throwIfAborted();
        const payload = taskForTurn(target.owner, req.params.threadId, turn, tools);
        const result = await sendDevTask(target, payload, signal);
        await recheck(req, scope);
        req.log.info({ event: 'diagnostics.dev-task.created', adminId: scope.adminId, taskId: result.taskId });
        return reply.header('Cache-Control', 'private, no-store').send(success(result, req.id));
      });
      router.post<{Params:Params;Body:Message}>(path+'/messages',{...write,bodyLimit:12_000,schema:{params:ThreadParams,body:SendMessage,response}},
        async(req,reply)=>deliver(req,reply,threads.submit(guard.scope(req),req.params.threadId,req.body)));
      router.post<{Params:Params;Body:Source}>(path+'/sources',{...write,schema:{params:ThreadParams,body:InvestigationSource,response}},
        async(req,reply)=>deliver(req,reply,threads.addSource(guard.scope(req),req.params.threadId,req.body)));
      router.post<{Params:Params;Body:{id:string}}>(path+'/stop',{...write,schema:{params:ThreadParams,body:Type.Object({id:Type.String({format:'uuid'})},Strict),response}},
        async(req,reply)=>deliver(req,reply,threads.stop(guard.scope(req),req.params.threadId,req.body.id)));
    }
    router.post<{ Body: DiagnosticTurn }>(root + '/turn', {
      onRequest: preflight, bodyLimit: 64 * 1024, schema: {
        querystring: Type.Object({}, Strict), body: DiagnosticTurn, response: { 200: Envelope(DiagnosticResult), ...errors },
      },
    }, async (req, reply) => {
      const { scope, signal } = admitted.get(req)!;
      try {
        const result = await service!.turn(scope, req.body, signal);
        await recheck(req, scope);
        signal.throwIfAborted();
        req.log.info({ event: 'diagnostics.turn.read', adminId: scope.adminId,
          logId: req.body.logId, scenario: result.scenario, sources: result.sources }, 'Diagnostic evidence read');
        return reply.header('Cache-Control', 'private, no-store').send(success(result, req.id));
      } catch (error) {
        if (error instanceof DomainError) throw error;
        throw new DomainError(503, 'DIAGNOSTICS_UNAVAILABLE');
      }
    });
  });
}
