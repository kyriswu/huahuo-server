import { randomUUID } from 'node:crypto';
import type { FastifyInstance, FastifyRequest } from 'fastify';
import type pg from 'pg';
import {
  KubernetesActionResult, KubernetesCleanup, KubernetesHistory, KubernetesLog, KubernetesLogQuery,
  KubernetesOverview, KubernetesWorkloadAction,
  KubernetesTerminalCapabilities, KubernetesTerminalInput, KubernetesTerminalSession, KubernetesTerminalStart,
  Node01TerminalStart,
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
import { node01, node01Connector } from './node01-terminal.js';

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
  terminalRequest = createAdminKubernetesTransport(), terminals = new KubernetesTerminals(),
  hostConnector = node01Connector(environment, () => app.log.warn({ event: 'admin.node01.terminal.remote_close_failed' }, 'Node01 remote session close could not be confirmed'))) {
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
  const auditTerminalClose = (req: FastifyRequest, action: string, target: string) => {
    const scope = guard.scope(req);
    return (id: string, reason: string) => pool.query(`INSERT INTO admin_audit_events(id,admin_id,action,target_id,reason,trace_id) VALUES($1,$2,$3,$4,$5,$6)`,
      [randomUUID(), scope.adminId, action, target, JSON.stringify({ sessionId: id, reason }), req.id])
      .then(() => undefined)
      .catch(() => req.log.warn({ event: 'admin.kubernetes.terminal.audit_failed' }, 'Terminal close audit failed'));
  };
  app.addHook('onReady', async () => { if (environment === 'test') terminals.startTimer(); });
  app.addHook('preClose', async () => { await terminals.stop(); });
  const terminalEnabled = () => {
    if (environment !== 'test') throw new DomainError(403, 'KUBERNETES_TERMINAL_DISABLED');
  };
  app.get(`${prefix}/terminal/capabilities`, { preHandler: read, schema: { response: { 200: Envelope(KubernetesTerminalCapabilities), ...errors } } }, async (req, reply) => {
    reply.header('Cache-Control', 'no-store');
    return success({ namespaces: await terminalNamespaces(environment, terminalRequest), node01: environment === 'test' && Boolean(hostConnector) }, req.id);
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
      auditTerminalClose(req, 'kubernetes.terminal.close', target)), req.id);
  });
  app.post(`${prefix}/terminal/node01`, { preHandler: write, schema: { body: Node01TerminalStart,
    response: { 200: Envelope(KubernetesTerminalSession), ...errors } } }, async (req, reply) => {
    terminalEnabled();
    if (!hostConnector) throw new DomainError(403, 'NODE01_TERMINAL_DISABLED');
    reply.header('Cache-Control', 'no-store');
    const target = `${node01.name}/${node01.instanceId}/${node01.username}`;
    return success(await terminals.startConnection(guard.scope(req), hostConnector,
      id => audit(req, 'node01.terminal.open', target)(JSON.stringify({ sessionId: id, username: node01.username })),
      auditTerminalClose(req, 'node01.terminal.close', target)), req.id);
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
  app.get(`${prefix}/overview`, { preHandler: read, schema: { response: { 200: Envelope(KubernetesOverview), ...errors } } }, async (req, reply) => {
    reply.header('Cache-Control', 'no-store');
    return success(await dashboard.overview(), req.id);
  });
  app.get(`${prefix}/history`, { preHandler: read, schema: { response: { 200: Envelope(KubernetesHistory), ...errors } } }, async (req, reply) => {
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
