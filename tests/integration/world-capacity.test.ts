import { randomUUID } from 'node:crypto';
import pg from 'pg';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { loadConfig } from '../../src/config/config.js';
import { migrate } from '../../src/db/migrate.js';
import { admitWorldAudio } from '../../src/modules/external-world/capacity.js';
import { claim, requestWithdrawal } from '../../src/modules/external-world/ledger.js';
import { FunAsrNodePoolStore } from '../../src/modules/funasr/node-pool-store.js';
import { AckNodePoolCoordinator } from '../../src/modules/processing-nodes/ack-pool-coordinator.js';

const database = new URL(process.env.TEST_DATABASE_MIGRATION_URL ?? '');
const workerDatabase = new URL(process.env.TEST_DATABASE_WORKER_URL ?? '');
if (database.hostname !== '127.0.0.1' || !database.port || database.username !== 'huahuo_migrator'
    || !/^\/huahuo_test_[a-z0-9_]+$/u.test(database.pathname) || workerDatabase.username !== 'huahuo_worker'
    || workerDatabase.host !== database.host || workerDatabase.pathname !== database.pathname
    || database.search || workerDatabase.search || database.hash || workerDatabase.hash) {
  throw new Error('ISOLATED_TEST_DATABASE_REQUIRED');
}
const migrator = new pg.Pool({ connectionString: database.href });
const worker = new pg.Pool({ connectionString: workerDatabase.href });
const replica = new pg.Pool({ connectionString: workerDatabase.href });
const source = 'world-capacity-' + randomUUID();
const keys: string[] = [];

beforeAll(async () => {
  await migrate(loadConfig('migrate', { DATABASE_URL: database.href }));
  await migrator.query(`INSERT INTO world_sources(source_key,platform,enabled,next_run_at)
    VALUES ($1,'bilibili',true,'infinity')`, [source]);
}, 20_000);
afterAll(async () => {
  try {
    await migrator.query('DELETE FROM world_ingest_items WHERE source_key=$1', [source]);
    await migrator.query('DELETE FROM world_sources WHERE source_key=$1', [source]);
    await migrator.query('DELETE FROM funasr_jobs WHERE ack_pool_key=ANY($1::text[])', [keys]);
    await migrator.query('DELETE FROM funasr_ack_node_pools WHERE pool_key=ANY($1::text[])', [keys]);
  } finally {
    await Promise.all([migrator.end(), worker.end(), replica.end()]);
  }
});

async function item(pool = worker) {
  const { rows } = await pool.query(`INSERT INTO world_ingest_items(platform,platform_item_id,source_key,source_url)
    VALUES ('bilibili',$1,$2,'https://www.bilibili.com/video/BVtest') RETURNING article_id`, [randomUUID(), source]);
  return (await claim(pool, Number(rows[0].article_id)))!;
}

function fixture(fallbackOnly = false) {
  const settings = { provider: 'ack-cpu' as const, baseUrl: 'http://funasr.test', startupTimeoutMs: 60_000,
    regionId: 'cn-beijing', clusterId: 'c-' + randomUUID(), nodePoolId: 'np-' + randomUUID(), submissionConcurrency: 1 };
  const store = new FunAsrNodePoolStore(worker, settings, fallbackOnly, undefined, true);
  keys.push(store.key);
  const setDesiredSize = vi.fn(async () => {});
  const coordinator = new AckNodePoolCoordinator({
    describe: async () => ({ state: 'active', desiredSize: 0, totalNodes: 0 }), setDesiredSize,
  }, { name: 'funasr', store, startupTimeoutMs: settings.startupTimeoutMs, readCapacity: async () => 2 },
  { idleMs: 60_000 });
  return { store, settings, coordinator, setDesiredSize };
}

const waiting = { code: 'WORLD_ASR_WAITING', blocked: false };

describe('external world ACK CPU reservations', () => {
  it('commits demand before waking a cold pool and releases queued work without consuming a retry', async () => {
    const ack = fixture(true);
    const lease = await item();
    await expect(admitWorldAudio(lease, ack)).rejects.toMatchObject(waiting);
    expect(ack.setDesiredSize).toHaveBeenCalledWith(1, lease.signal);
    expect(await ack.store.counts(replica)).toEqual({ active: 0, queued: 1 });
    await lease.fail(waiting.code, false);
    expect(await ack.store.counts(replica)).toEqual({ active: 0, queued: 0 });
    expect((await replica.query('SELECT pending_plan,attempts FROM world_ingest_items WHERE article_id=$1', [lease.id]))
      .rows[0]).toEqual({ pending_plan: null, attempts: 0 });
  });

  it.each([false, true])('shares capacity with personal jobs and fences stale leases (fallback=%s)', async fallback => {
    const ack = fixture(fallback);
    const { store, settings } = ack;
    const disabled = new FunAsrNodePoolStore(replica, settings, fallback);
    const first = await item();
    const second = await item(replica);
    await store.withLock(async (state, save) => save({ ...state,
      startedAt: new Date(), readyAt: new Date(), maxConcurrency: 2, idleSince: new Date() }));
    await migrator.query(`INSERT INTO public.funasr_jobs
      (task_id,submission_id,asset_id,resource_id,raw_revision_id,ack_pool_key,base_url)
      VALUES ($1,$2,$3,$4,$5,$6,$7)`, [randomUUID(), randomUUID(), randomUUID(), randomUUID(), randomUUID(),
      store.key, settings.baseUrl]);
    await expect(admitWorldAudio(first, ack)).rejects.toMatchObject(waiting);
    expect(await store.worldCounts()).toEqual({ active: 0, queued: 1 });
    await migrator.query('UPDATE funasr_jobs SET finished_at=now() WHERE ack_pool_key=$1', [store.key]);
    await disabled.withLock(async () => {
      await expect(admitWorldAudio(first, ack)).rejects.toMatchObject(waiting);
    });
    await admitWorldAudio(first, ack);
    await admitWorldAudio(first, ack);
    expect((await store.read()).idleSince).toBeNull();
    expect((await disabled.counts()).active).toBe(0);
    expect((await store.counts(replica)).active).toBe(1);
    await expect(admitWorldAudio(second, ack)).rejects.toMatchObject(waiting);
    expect(await store.worldCounts()).toEqual({ active: 1, queued: 1 });
    await migrator.query(`UPDATE world_ingest_items SET lease_until=now()-interval '1 second' WHERE article_id=$1`,
      [first.id]);
    expect(await store.worldCounts()).toEqual({ active: 0, queued: 1 });
    const successor = (await claim(replica, first.id))!;
    await admitWorldAudio(successor, ack);
    await expect(admitWorldAudio(first, ack)).rejects.toThrow('WORLD_LEASE_LOST');
    expect(await store.worldCounts()).toEqual({ active: 1, queued: 1 });
    await requestWithdrawal(worker, first.id);
    await replica.query('UPDATE world_ingest_items SET pending_plan=$2 WHERE article_id=$1', [second.id, { stage: 'save' }]);
    await admitWorldAudio(second, ack);
    await second.fail('WORLD_RETRY', false);
    expect((await worker.query('SELECT pending_plan,next_action FROM world_ingest_items WHERE article_id=$1', [second.id]))
      .rows[0]).toEqual({ pending_plan: { stage: 'save' }, next_action: 'reconcile' });
    expect(await store.worldCounts()).toEqual({ active: 0, queued: 0 });
    expect(ack.setDesiredSize).not.toHaveBeenCalled();
  });
});
