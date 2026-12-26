import { randomUUID } from 'node:crypto';
import pg from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { migrate } from '../../src/db/migrate.js';
import { FunAsrNodePoolStore, type FunAsrNodePoolState } from '../../src/modules/funasr/node-pool-store.js';
import { AckNodePoolStore } from '../../src/modules/processing-nodes/ack-pool-store.js';
import { DocumentAckNodePoolStore } from '../../src/modules/processing-nodes/document-ack.js';
import { loadDocumentAckConfig } from '../../src/config/document-ack.js';
import { documentAckNode } from '../../src/modules/processing-nodes/model.js';
import { transaction } from '../../src/modules/identity/store.js';
import { poolFor } from '../../src/plugins/dependencies.js';
import { loadTestConfig } from '../sms-fixture.js';

const database = process.env.TEST_DATABASE_MIGRATION_URL;
const workerDatabase = process.env.TEST_DATABASE_WORKER_URL;
const adminDatabase = process.env.TEST_DATABASE_ADMIN_URL;
function isolated(url: string | undefined): url is string {
  return !!url && new URL(url).hostname === '127.0.0.1' && /^\/huahuo_test_[a-z0-9_]+$/u.test(new URL(url).pathname);
}
if (!isolated(adminDatabase) || !isolated(database) || !isolated(workerDatabase)
  || new URL(adminDatabase).pathname !== new URL(database).pathname || new URL(workerDatabase).pathname !== new URL(database).pathname) {
  throw new Error('REAL_ISOLATED_TEST_DATABASE_REQUIRED: run scripts/integration.mjs');
}
const migrationConfig = loadTestConfig('migrate', { DATABASE_URL: database });
const migrator = poolFor(migrationConfig);
const worker = new pg.Pool({ connectionString: workerDatabase });
const admin = new pg.Pool({ connectionString: adminDatabase });
const replica = new pg.Pool({ connectionString: workerDatabase });
const target = () => ({ regionId: 'cn-beijing', clusterId: 'c-' + randomUUID(), nodePoolId: 'np-' + randomUUID() });

beforeAll(() => migrate(migrationConfig), 20_000);
afterAll(() => Promise.all([migrator.end(), worker.end(), replica.end(), admin.end()]));

describe('FunASR node pool coordination', () => {
  it('keeps the old ACK coordinator SQL writable after adding the physical binding fields', async () => {
    const store = new AckNodePoolStore(worker, target());
    const observed = new Date();
    const endpoints = [randomUUID()];
    // The deployed coordinator's column list excludes both new fields.
    await worker.query(`INSERT INTO public.funasr_ack_node_pools
      (pool_key, started_at, ready_at, max_concurrency, document_ready_endpoints, document_observed_at)
      VALUES ($1,$2,$2,4,$3,$2)`, [store.key, observed, endpoints]);
    const { rows } = await worker.query(`SELECT max_concurrency, document_ready_endpoints, document_observed_at
      FROM public.funasr_ack_node_pools WHERE pool_key=$1`, [store.key]);
    expect(rows).toEqual([{ max_concurrency: 4, document_ready_endpoints: endpoints, document_observed_at: observed }]);
    await worker.query('UPDATE public.funasr_ack_node_pools SET idle_since=$2 WHERE pool_key=$1', [store.key, observed]);
    const read = await store.read();
    expect(read).toMatchObject({ idleSince: observed, documentReadiness: { endpointIds: endpoints, bindings: {} } });
    expect(read.documentRemoval).toBeUndefined();
  });

  it('uses physical assignment history and protects legacy and reserved work when selecting idle nodes', async () => {
    const ack = loadDocumentAckConfig({
      APP_ENV: 'test', PROCESSING_NODE_DOCUMENT_ACK_ENABLED: 'true',
      PROCESSING_NODE_DOCUMENT_ACK_REGION_ID: 'cn-beijing',
      PROCESSING_NODE_DOCUMENT_ACK_CLUSTER_ID: 'c' + randomUUID().replaceAll('-', ''),
      PROCESSING_NODE_DOCUMENT_ACK_POOL_ID: 'np' + randomUUID().replaceAll('-', ''),
      PROCESSING_NODE_DOCUMENT_ACK_ENDPOINTS: [0, 1, 2].map(i => `http://docling-${i}.headless.test.svc:8000`).join(','),
    })!;
    const store = new DocumentAckNodePoolStore(worker, ack);
    const now = Date.now();
    const members = [0, 1, 2].map(i => ({ instanceId: 'i-fixture' + i, nodeName: 'node-' + i, createdAt: now - 600_000 }));
    const ids = await Promise.all(ack.endpoints.map(async (endpoint, i) => {
      const id = randomUUID();
      const binding = i === 2 ? undefined : { instanceId: members[i]!.instanceId, nodeName: members[i]!.nodeName, podUid: randomUUID() };
      await worker.query(`INSERT INTO public.processing_node_assignments(request_id,node_id,capability,snapshot,started)
        VALUES ($1,$2,'document',$3,$4)`, [id, endpoint.nodeId, JSON.stringify(documentAckNode(ack, endpoint, binding)), i === 0]);
      return id;
    }));
    try {
      await store.withLock(async (_state, _save, client) => {
        expect(await store.idleInstances(client, now, members)).toEqual([]);
        await client.query('UPDATE public.processing_node_assignments SET settled=true,settled_at=$2 WHERE request_id=$1',
          [ids[2], new Date(now - 100_001)]);
        // A reserved, unstarted slot and the unreachable active assignment are still protected.
        expect(await store.idleInstances(client, now, members)).toEqual(['i-fixture2']);
        await client.query('UPDATE public.processing_node_assignments SET settled=true,settled_at=$2 WHERE request_id=$1',
          [ids[1], new Date(now - 10_000)]);
        expect(await store.idleInstances(client, now, members)).toEqual(['i-fixture2']);
        expect(await store.idleInstances(client, now + 90_001, members)).toEqual(['i-fixture1', 'i-fixture2']);
        const reusedName = [{ ...members[0]!, instanceId: 'i-reused' }, ...members.slice(1)];
        expect(await store.idleInstances(client, now + 90_001, reusedName)).toEqual(['i-fixture1', 'i-fixture2']);
      });
    } finally {
      await migrator.query('DELETE FROM public.processing_node_assignments WHERE request_id=ANY($1::text[])', [ids]);
    }
  });

  it('serializes one pool across replicas and persists intent before the lock is released', async () => {
    const poolTarget = target();
    const first = new FunAsrNodePoolStore(worker, poolTarget);
    const second = new FunAsrNodePoolStore(replica, poolTarget);
    const unrelated = new FunAsrNodePoolStore(replica, { ...poolTarget, nodePoolId: 'np-' + randomUUID() });
    const startedAt = new Date('2026-11-30T01:02:03.000Z');
    expect(second.key).toBe(first.key);
    expect(unrelated.key).not.toBe(first.key);

    await expect(first.withLock(async (state, save, client) => {
      const empty: FunAsrNodePoolState = {
        idleSince: null, startedAt: null, readyAt: null, maxConcurrency: null, startupTimedOut: false,
        desiredOperation: null, operationAt: null, operationAccepted: false,
      };
      expect(state).toEqual(empty);
      await save({ ...state, startedAt, desiredOperation: 1, operationAt: startedAt, operationAccepted: true });
      // Simulate the replica inspecting the database while this one still owns the lock and sends the ACK RPC.
      expect((await replica.query('SELECT desired_operation,operation_accepted FROM public.funasr_ack_node_pools WHERE pool_key=$1', [first.key])).rows[0])
        .toEqual({ desired_operation: 1, operation_accepted: true });
      expect((await client.query('SELECT current_user')).rows[0]).toEqual({ current_user: 'huahuo_worker' });
      expect(await second.withLock(async () => { throw new Error('lock was acquired twice'); })).toBe(false);
      expect(await transaction(replica, tx => second.tryLockTransaction(tx))).toBe(false);
      expect(await unrelated.withLock(async () => undefined)).toBe(true);
    })).resolves.toBe(true);

    const idleSince = new Date('2026-11-30T01:03:03.000Z');
    await expect(second.withLock(async (state, save) => {
      expect(state).toMatchObject({ startedAt, desiredOperation: 1, operationAt: startedAt, operationAccepted: true });
      await save({ ...state, idleSince, readyAt: idleSince, maxConcurrency: 8, startupTimedOut: true,
        desiredOperation: null, operationAt: null, operationAccepted: false });
      throw new Error('simulated coordinator loss after committed write');
    })).rejects.toThrow('simulated coordinator loss');

    const restarted = new FunAsrNodePoolStore(worker, poolTarget);
    await expect(restarted.withLock(async state => {
      expect(state).toEqual({ startedAt, idleSince, readyAt: idleSince, maxConcurrency: 8, startupTimedOut: true,
        desiredOperation: null, operationAt: null, operationAccepted: false });
    })).resolves.toBe(true);
    await transaction(replica, async tx => {
      expect(await second.tryLockTransaction(tx)).toBe(true);
      await expect(second.read(tx)).resolves.toMatchObject({ maxConcurrency: 8 });
      expect(await first.withLock(async () => { throw new Error('transaction did not block session lock'); })).toBe(false);
    });
    await expect(first.withLock(async () => undefined)).resolves.toBe(true);
  });

  it('keeps independent pool locks and allows Admin to change only the Docling idle window', async () => {
    const documentTarget = target();
    const asr = new FunAsrNodePoolStore(worker, target());
    const document = new AckNodePoolStore(replica, documentTarget);
    const adminDocument = new AckNodePoolStore(admin, documentTarget);
    const startedAt = new Date();
    const idleSince = new Date();
    const endpointIds = [randomUUID()];
    await asr.withLock(async (initial, save) => {
      await save({ ...initial, startedAt, readyAt: startedAt, maxConcurrency: 2, idleSince });
      await expect(document.withLock(async (state, persist) => {
        await persist({ ...state, startedAt, readyAt: startedAt, maxConcurrency: 2, idleSince,
          documentReadiness: { endpointIds, observedAt: startedAt } });
      })).resolves.toBe(true);
    });
    await expect(adminDocument.read()).resolves.toMatchObject({ documentReadiness: { endpointIds, observedAt: startedAt } });
    await transaction(admin, async tx => {
      expect(await adminDocument.tryLockTransaction(tx)).toBe(true);
      await adminDocument.markBusy(tx);
    });
    expect((await document.read()).idleSince).toBeNull();
    expect((await asr.read()).idleSince).toEqual(idleSince);
    await expect(admin.query('UPDATE public.funasr_ack_node_pools SET desired_operation=2 WHERE pool_key=$1',
      [document.key])).rejects.toMatchObject({ code: '42501' });

    await document.withLock(async (state, save) => {
      await save({ ...state, desiredOperation: 2, operationAt: startedAt });
    });
    await expect(document.read()).resolves.toMatchObject({ desiredOperation: 2, maxConcurrency: 2 });
    const fiveEndpoints = Array.from({ length: 5 }, () => randomUUID());
    await document.withLock(async (state, save) => {
      await save({ ...state, desiredOperation: 5, operationAt: startedAt, maxConcurrency: 10,
        documentReadiness: { endpointIds: fiveEndpoints, observedAt: startedAt } });
    });
    await expect(document.read()).resolves.toMatchObject({ desiredOperation: 5, maxConcurrency: 10,
      documentReadiness: { endpointIds: fiveEndpoints, observedAt: startedAt } });
    await expect(replica.query('UPDATE public.funasr_ack_node_pools SET desired_operation=6 WHERE pool_key=$1',
      [document.key])).rejects.toMatchObject({ code: '23514' });
    await expect(replica.query('UPDATE public.funasr_ack_node_pools SET document_ready_endpoints=$2 WHERE pool_key=$1',
      [document.key, [...fiveEndpoints, randomUUID()]])).rejects.toMatchObject({ code: '23514' });
  });

  it('counts only eligible queued jobs and unfinished slots belonging to the configured pool', async () => {
    const first = new FunAsrNodePoolStore(worker, target());
    const second = new FunAsrNodePoolStore(worker, target());
    const baseline = await first.counts();
    const jobIds: string[] = [];
    try {
      for (const fields of [
        { pool: first.key },
        { pool: first.key, baseUrl: 'http://funasr.test' },
        { pool: second.key },
        { pool: first.key, finishedAt: new Date() },
        {},
        { baseUrl: 'http://old-funasr.test' },
        { allocationId: randomUUID() },
      ]) {
        const taskId = randomUUID();
        await migrator.query(`INSERT INTO public.funasr_jobs
          (task_id,submission_id,asset_id,resource_id,raw_revision_id,ack_pool_key,base_url,allocation_id,finished_at)
          VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9)`, [taskId, randomUUID(), randomUUID(), randomUUID(), randomUUID(),
          fields.pool, fields.baseUrl, fields.allocationId, fields.finishedAt]);
        jobIds.push(taskId);
      }
      await expect(first.counts()).resolves.toEqual({ active: 2, queued: baseline.queued + 1 });
      await expect(second.counts()).resolves.toEqual({ active: 1, queued: baseline.queued + 1 });
    } finally {
      await migrator.query('DELETE FROM public.funasr_jobs WHERE task_id=ANY($1::uuid[])', [jobIds]);
    }
  });

  it('has worker-only pool access, a partial job lookup index and no physical foreign keys', async () => {
    const permissions = (await worker.query(`SELECT
      has_table_privilege('huahuo_worker','public.funasr_ack_node_pools','INSERT') AND
      has_table_privilege('huahuo_worker','public.funasr_ack_node_pools','SELECT') AND
      has_table_privilege('huahuo_worker','public.funasr_ack_node_pools','UPDATE') AS worker_write,
      has_table_privilege('huahuo_api','public.funasr_ack_node_pools','SELECT') AS api_read,
      has_table_privilege('huahuo_scheduler','public.funasr_ack_node_pools','SELECT') AS scheduler_read`)).rows[0];
    expect(permissions).toEqual({ worker_write: true, api_read: false, scheduler_read: false });
    await expect(worker.query('INSERT INTO public.funasr_ack_node_pools (pool_key,operation_accepted) VALUES ($1,true)',
      [new FunAsrNodePoolStore(worker, target()).key])).rejects.toMatchObject({ code: '23514' });
    await expect(worker.query('INSERT INTO public.funasr_ack_node_pools (pool_key,max_concurrency) VALUES ($1,0)',
      [new FunAsrNodePoolStore(worker, target()).key])).rejects.toMatchObject({ code: '23514' });
    const index = (await worker.query(`SELECT indexdef FROM pg_indexes WHERE schemaname='public'
      AND indexname='funasr_jobs_ack_pool_unfinished'`)).rows[0];
    expect(index?.indexdef).toContain('(ack_pool_key) WHERE (finished_at IS NULL)');
    const pending = (await worker.query(`SELECT indexdef FROM pg_indexes WHERE schemaname='public'
      AND indexname='tasks_pending_document_node'`)).rows[0];
    expect(pending?.indexdef).toContain('(pending_document_node_id) WHERE');
    expect(pending?.indexdef).toContain('cancel_requested_at IS NULL');
    const foreignKeys = (await worker.query(`SELECT conname FROM pg_constraint WHERE contype='f'
      AND conrelid IN ('public.funasr_ack_node_pools'::regclass, 'public.funasr_jobs'::regclass, 'public.tasks'::regclass)`)).rows;
    expect(foreignKeys).toEqual([]);
  });
});
