import { compressLargeJson } from '../../http/compress-json.js';
import { randomUUID } from 'node:crypto';
import type { FastifyInstance, FastifyRequest } from 'fastify';
import type pg from 'pg';
import {
  KubernetesActionResult, KubernetesCleanup, KubernetesHistory, KubernetesLog, KubernetesLogQuery,
  KubernetesOverview, KubernetesWorkloadAction,
  KubernetesTerminalCapabilities, KubernetesTerminalInput, KubernetesTerminalSession, KubernetesTerminalStart,
} from '../../contracts/admin-kubernetes.js';
import { ErrorSchema, success } from '../../contracts/envelope.js';
import { KubernetesApiError } from '../../integrations/funasr-compute/kubernetes.js';
import { Envelope } from '../identity/schemas.js';
import { DomainError, transaction } from '../identity/store.js';
import type { AdminRouteGuard } from './routes.js';
import { assertSuperadmin } from './service.js';
import { KubernetesDashboard } from './kubernetes-dashboard.js';
import { createAdminKubernetesTransport } from './workload-pods.js';
import { KubernetesTerminals, terminalNamespaces } from './kubernetes-terminal.js';

const prefix = '/admin/api/v1/kubernetes';
const errors = { 400: ErrorSchema, 401: ErrorSchema, 403: ErrorSchema, 404: ErrorSchema, 409: ErrorSchema, 503: ErrorSchema };

function clusterError(error: unknown): never {
  if (error instanceof DomainError) throw error;
  if (error instanceof KubernetesApiError) {
    if (error.status === 403) throw new DomainError(403, 'KUBERNETES_PERMISSION_DENIED');
    if (error.status === 404) throw new DomainError(404, 'KUBERNETES_OBJECT_NOT_FOUND');
    if (error.status === 409) throw new DomainError(409, 'KUBERNETES_OBJECT_CHANGED');
    if (error.status === 400 || error.status === 406 || error.status === 422) throw new DomainError(409, 'KUBERNETES_REQUEST_REJECTED');
  }
  throw new DomainError(503, 'KUBERNETES_UNAVAILABLE');
}

export function registerKubernetesDashboardRoutes(app: FastifyInstance, guard: AdminRouteGuard, pool: pg.Pool, environment: string,
  dashboard = new KubernetesDashboard(createAdminKubernetesTransport(), process.env.ADMIN_KUBERNETES_OPERATIONS_ENABLED === 'true', environment),
  terminalRequest = createAdminKubernetesTransport(), terminals = new KubernetesTerminals()) {
  const superadmin = async (req: FastifyRequest) => {
    if (guard.scope(req).role !== 'superadmin') throw new DomainError(403, 'ADMIN_FORBIDDEN');
  };
  const read = [guard.auth, superadmin];
  const write = [...read, guard.csrf];
  const audit = (req: FastifyRequest, action: string, target: string) => async (reason: string) => {
    const scope = guard.scope(req);
    await transaction(pool, async tx => {
      await assertSuperadmin(tx, scope);
      await tx.query(`INSERT INTO admin_audit_events(id,admin_id,action,target_id,reason,trace_id) VALUES($1,$2,$3,$4,$5,$6)`,
        [randomUUID(), scope.adminId, action, target, reason, req.id]);
    });
  };
  app.addHook('onReady', async () => { if (environment === 'test') terminals.startTimer(); });
  app.addHook('preClose', async () => { await terminals.stop(); });
  const terminalEnabled = () => {
    if (environment !== 'test') throw new DomainError(403, 'KUBERNETES_TERMINAL_DISABLED');
  };
  app.get(`${prefix}/terminal/capabilities`, { preHandler: read, schema: { response: { 200: Envelope(KubernetesTerminalCapabilities), ...errors } } }, async (req, reply) => {
    reply.header('Cache-Control', 'no-store');
    return success({ namespaces: await terminalNamespaces(environment, terminalRequest) }, req.id);
  });
  app.post(`${prefix}/terminal`, { preHandler: write, schema: { body: KubernetesTerminalStart,
    response: { 200: Envelope(KubernetesTerminalSession), ...errors } } }, async (req, reply) => {
    terminalEnabled();
    reply.header('Cache-Control', 'no-store');
    const input = req.body as KubernetesTerminalStart;
    if (!(await terminalNamespaces(environment, terminalRequest)).includes(input.namespace)) throw new DomainError(403, 'KUBERNETES_PERMISSION_DENIED');
    try { await dashboard.requireRunningContainer(input); } catch (error) { clusterError(error); }
    const scope = guard.scope(req);
    const target = `${input.namespace}/${input.name}/${input.uid}/${input.container}`;
    return success(await terminals.start(scope, input, id => audit(req, 'kubernetes.terminal.open', target)(JSON.stringify({ sessionId: id, shell: input.shell })),
      (id, reason) => {
        return pool.query(`INSERT INTO admin_audit_events(id,admin_id,action,target_id,reason,trace_id) VALUES($1,$2,$3,$4,$5,$6)`,
          [randomUUID(), scope.adminId, 'kubernetes.terminal.close', target, JSON.stringify({ sessionId: id, reason }), req.id])
          .then(() => undefined)
          .catch(() => req.log.warn({ event: 'admin.kubernetes.terminal.audit_failed' }, 'Terminal close audit failed'));
      }), req.id);
  });
  app.get(`${prefix}/terminal/:id/events`, { preHandler: read, schema: { params: KubernetesTerminalSession } }, async (req, reply) => {
    terminalEnabled();
    const { id } = req.params as KubernetesTerminalSession;
    const stream = terminals.attach(id, guard.scope(req), async () => { await guard.auth(req); await superadmin(req); });
    reply.raw.once('close', () => stream.destroy());
    return reply.type('text/event-stream; charset=utf-8').header('Cache-Control', 'no-store, no-transform')
      .header('X-Accel-Buffering', 'no').send(stream);
  });
  app.post(`${prefix}/terminal/:id/input`, { preHandler: write, bodyLimit: 64 * 1024, schema: {
    params: KubernetesTerminalSession, body: KubernetesTerminalInput, response: { 200: Envelope(KubernetesActionResult), ...errors },
  } }, async (req, reply) => {
    terminalEnabled();
    reply.header('Cache-Control', 'no-store');
    terminals.input((req.params as KubernetesTerminalSession).id, guard.scope(req), req.body as KubernetesTerminalInput);
    return success({ accepted: true as const }, req.id);
  });
  app.delete(`${prefix}/terminal/:id`, { preHandler: write, schema: { params: KubernetesTerminalSession, response: { 200: Envelope(KubernetesActionResult), ...errors } } }, async (req, reply) => {
    terminalEnabled();
    reply.header('Cache-Control', 'no-store');
    terminals.close((req.params as KubernetesTerminalSession).id, guard.scope(req));
    return success({ accepted: true as const }, req.id);
  });
  app.get(`${prefix}/overview`, { preHandler: read, onSend: compressLargeJson, schema: { response: { 200: Envelope(KubernetesOverview), ...errors } } }, async (req, reply) => {
    reply.header('Cache-Control', 'no-store');
    return success(await dashboard.overview(), req.id);
  });
  app.get(`${prefix}/history`, { preHandler: read, onSend: compressLargeJson, schema: { response: { 200: Envelope(KubernetesHistory), ...errors } } }, async (req, reply) => {
    reply.header('Cache-Control', 'no-store');
    return success(await dashboard.history(), req.id);
  });
  app.get(`${prefix}/logs`, { preHandler: read, schema: { querystring: KubernetesLogQuery, response: { 200: Envelope(KubernetesLog), ...errors } } }, async (req, reply) => {
    reply.header('Cache-Control', 'no-store');
    try { return success(await dashboard.logs(req.query as KubernetesLogQuery), req.id); }
    catch (error) {
      if (error instanceof KubernetesApiError) req.log.warn({ event: 'admin.kubernetes.logs.unavailable', upstreamStatus: error.status }, 'Kubernetes container log request failed');
      clusterError(error);
    }
  });
  app.post(`${prefix}/workload-action`, { preHandler: write, schema: { body: KubernetesWorkloadAction, response: { 200: Envelope(KubernetesActionResult), ...errors } } }, async (req, reply) => {
    reply.header('Cache-Control', 'no-store');
    const input = req.body as KubernetesWorkloadAction;
    try {
      await dashboard.workloadAction(input, audit(req, `kubernetes.workload.${input.action}.request`, `${input.namespace}/${input.kind}/${input.name}/${input.uid}`));
      return success({ accepted: true as const }, req.id);
    } catch (error) { clusterError(error); }
  });
  app.post(`${prefix}/cleanup`, { preHandler: write, schema: { body: KubernetesCleanup, response: { 200: Envelope(KubernetesActionResult), ...errors } } }, async (req, reply) => {
    reply.header('Cache-Control', 'no-store');
    const input = req.body as KubernetesCleanup;
    try {
      await dashboard.cleanup(input, audit(req, 'kubernetes.pod.cleanup.request', `${input.namespace}/${input.name}/${input.uid}`));
      return success({ accepted: true as const }, req.id);
    } catch (error) { clusterError(error); }
  });
}
