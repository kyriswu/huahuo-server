import { randomUUID } from 'node:crypto';
import Fastify, { type FastifyError } from 'fastify';
import pg from 'pg';
import { afterAll, beforeAll, expect, it } from 'vitest';
import { failure } from '../../src/contracts/envelope.js';
import { migrate } from '../../src/db/migrate.js';
import { registerAsrLogAdminRoutes } from '../../src/modules/admin/asr-logs.js';
import { collectWorkloadPodHistory, registerWorkloadPodAdminRoutes } from '../../src/modules/admin/workload-pods.js';
import { loadTestConfig } from '../sms-fixture.js';

const migrationUrl = process.env.TEST_DATABASE_MIGRATION_URL;
const adminUrl = process.env.TEST_DATABASE_ADMIN_URL;
function isolated(url: string | undefined): url is string {
  return Boolean(url && new URL(url).hostname === '127.0.0.1' && /^\/huahuo_test_[a-z0-9_]+$/u.test(new URL(url).pathname));
}
if (!isolated(migrationUrl) || !isolated(adminUrl) || new URL(adminUrl).pathname !== new URL(migrationUrl).pathname) {
  throw new Error('REAL_ISOLATED_TEST_DATABASE_REQUIRED');
}

const config = loadTestConfig('migrate', { DATABASE_URL: migrationUrl });
const root = new pg.Pool({ connectionString: migrationUrl });
const admin = new pg.Pool({ connectionString: adminUrl });
beforeAll(() => migrate(config), 20_000);
afterAll(() => Promise.all([admin.end(), root.end()]));

const timestamp = () => new Date().toISOString();
function k8sPod(name: string, label: string, container: string) {
  return {
    metadata: { uid: randomUUID(), name, labels: { 'app.kubernetes.io/name': label }, creationTimestamp: timestamp() },
    spec: { containers: [{ name: container, resources: { requests: { cpu: '4', memory: '8Gi' } } }] },
    status: { phase: 'Running', conditions: [{ type: 'Ready', status: 'True', lastTransitionTime: timestamp() }] },
  };
}

it('retains observed document and ASR CPU Pods after departure and guards against incomplete lists', async () => {
  const app = Fastify();
  app.setErrorHandler<FastifyError>((error, req, reply) => {
    return reply.code(error.statusCode ?? 500).send(failure('ADMIN_TEST_REQUEST_FAILED', error.message, req.id));
  });
  registerWorkloadPodAdminRoutes(app, async req => {
    if (req.headers.cookie !== 'test-admin') throw Object.assign(new Error('unauthorized'), { statusCode: 401 });
  }, undefined, admin);
  const doc = k8sPod('docling-history', 'docling-cpu-elastic', 'docling');
  const cpu = k8sPod('funasr-history', 'funasr-cpu', 'funasr');
  const url = '/admin/api/v1/document-parser/pods/history';
  const read = async (path: string) => {
    const response = await app.inject({ url: path, headers: { cookie: 'test-admin' } });
    expect(response.statusCode, response.body).toBe(200);
    return response.json().data.items;
  };
  try {
    expect((await app.inject(url)).statusCode).toBe(401);
    await collectWorkloadPodHistory(app, admin, async ({ path }) => {
      const params = new URL(path, 'https://kubernetes.example').searchParams;
      if (params.get('labelSelector')?.includes('funasr')) return { items: [cpu] };
      if (params.get('continue') === 'page2') return { items: [doc] };
      return { items: [], metadata: { continue: 'page2' } };
    });
    expect(await read(url)).toEqual([]);
    await collectWorkloadPodHistory(app, admin, async ({ path }) => {
      if (path.includes('funasr')) return { items: [cpu] };
      if (path.includes('continue=')) throw new Error('list failed midway');
      return { items: [], metadata: { continue: 'page2' } };
    });
    expect(await read(url)).toEqual([]);

    await collectWorkloadPodHistory(app, admin, async ({ path }) => ({
      items: path.includes('funasr') ? [] : [{ ...doc, status: { phase: 'Failed', reason: 'Evicted' } }],
    }));
    expect(await read(url)).toMatchObject([{
      uid: doc.metadata.uid, name: doc.metadata.name, state: 'failed', reason: 'Evicted', endedAt: expect.any(String),
      readyAt: doc.status.conditions[0]!.lastTransitionTime,
      cpu: { requested: 4, used: null }, memory: { requested: 8 * 2 ** 30, used: null },
    }]);
    expect(await read('/admin/api/v1/asr/cpu-pods/history')).toMatchObject([{
      uid: cpu.metadata.uid, name: cpu.metadata.name, state: 'ready', reason: null, endedAt: expect.any(String), gpu: false,
    }]);
  } finally {
    await app.close();
    await admin.query('DELETE FROM admin_workload_pod_history WHERE pod_uid = ANY($1)', [[doc.metadata.uid, cpu.metadata.uid]]);
  }
});

it('uses the allocation device and separates active ACS Pods from history by actual end time', async () => {
  const gpu = randomUUID(), cpu = randomUUID(), ended = randomUUID();
  const app = Fastify();
  registerAsrLogAdminRoutes(app, admin, async () => {});
  const read = async (query: string) => {
    const response = await app.inject('/admin/api/v1/asr/pod-startups?' + query);
    expect(response.statusCode, response.body).toBe(200);
    return response.json().data.items;
  };
  try {
    await root.query(`INSERT INTO funasr_allocations (id, provider, state, compute_device, pod_ready_at, pod_ended_at, pod_end_reason)
      VALUES ($1,'acs','active','cuda:0',now()-interval '2 days',NULL,NULL),
        ($2,'acs','active','cpu',now(),NULL,NULL),
        ($3,'acs','released','cuda:0',now()-interval '2 days',now(),'abnormal')`, [gpu, cpu, ended]);

    const current = await read('scope=current&days=1');
    expect(current).toEqual(expect.arrayContaining([
      expect.objectContaining({ allocationId: gpu, device: 'cuda:0' }),
      expect.objectContaining({ allocationId: cpu, device: 'cpu' }),
    ]));
    expect(current).not.toContainEqual(expect.objectContaining({ allocationId: ended }));
    const history = await read('scope=history&days=1');
    expect(history).toContainEqual(expect.objectContaining({ allocationId: ended, endReason: 'abnormal', device: 'cuda:0' }));
    expect(history).not.toContainEqual(expect.objectContaining({ allocationId: cpu }));
  } finally {
    await app.close();
    await root.query('DELETE FROM funasr_allocations WHERE id = ANY($1)', [[gpu, cpu, ended]]);
  }
});
