import { insertFixtureUser } from './jwt-fixture.js';
import { createTestTaskEngine } from '../support/task-engine.js';
import { randomUUID } from 'node:crypto';
import { Worker } from 'bullmq';
import type { Redis } from 'ioredis';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { loadConfig } from '../../src/config/config.js';
import { isolatedDatabaseFixture } from '../support/isolated-database.js';
import { poolFor } from '../../src/plugins/dependencies.js';
import { transaction } from '../../src/modules/identity/store.js';
import { ProcessingNodeJobs } from '../../src/modules/processing-nodes/jobs.js';
import { enqueueIntent, event, funAsrTaskKind, funAsrTaskReference, linkExtractionKind, type TaskRow } from '../../src/modules/tasks/model.js';
import { QueuePublisher } from '../../src/modules/tasks/publisher.js';
import { type Delivery, TaskScheduler } from '../../src/modules/tasks/scheduler.js';
import { createTaskScheduler } from '../../src/apps/task-workflows.js';
import { deferTaskAttemptTx, wakeExternalTaskTx } from '../../src/modules/tasks/external-continuation.js';
import { finalizeTaskTx, lockOwnedAttemptTx } from '../../src/modules/tasks/lifecycle.js';
import { TaskEngine } from '../../src/modules/tasks/engine.js';
import { TaskWorkers } from '../../src/modules/tasks/queue.js';
import { finalizeBusinessFailureTx } from '../../src/modules/tasks/business-finalization.js';

const database = process.env.TEST_DATABASE_MIGRATION_URL, redisUrl = process.env.REDIS_QUEUE_URL;
if (!database || !/^huahuo_test_[a-z0-9_]+$/u.test(new URL(database).pathname.slice(1))
  || new URL(database).hostname !== '127.0.0.1' || !redisUrl || new URL(redisUrl).hostname !== '127.0.0.1'
  || Number(new URL(redisUrl).pathname.slice(1)) < 10) throw new Error('ISOLATED_DEPENDENCIES_REQUIRED');
const env = { APP_ENV: 'test', LOG_LEVEL: 'silent', REDIS_CACHE_URL: process.env.REDIS_CACHE_URL, REDIS_QUEUE_URL: redisUrl };
const databases=isolatedDatabaseFixture('repair');
let fixtureDatabase:ReturnType<typeof databases.open>;
let root:ReturnType<typeof poolFor>,schedulerPool:ReturnType<typeof poolFor>,workerPool:ReturnType<typeof poolFor>;
let workerConfig:ReturnType<typeof loadConfig>;
let engine:ReturnType<typeof createTestTaskEngine>,asrEngine:ReturnType<typeof createTestTaskEngine>;
let publisher:QueuePublisher,scheduler:TaskScheduler,second:TaskScheduler,prefix:string;
const workers:Worker[]=[],connections:Redis[]=[];
const taskUser=randomUUID(),taskWorkspace=randomUUID();
beforeAll(()=>databases.prepare(),30_000);
beforeEach(async()=>{
  fixtureDatabase=databases.open();
  root=poolFor(loadConfig('migrate',{DATABASE_URL:fixtureDatabase.url('MIGRATION')}));
  schedulerPool=poolFor(loadConfig('scheduler',{...env,DATABASE_URL:fixtureDatabase.url('SCHEDULER')}));
  workerConfig=loadConfig('worker',{...env,DATABASE_URL:fixtureDatabase.url('WORKER')});
  workerPool=poolFor(workerConfig);
  engine=createTestTaskEngine(workerPool,15000);
  asrEngine=createTestTaskEngine(workerPool,15000,{asr:{execute:async attempt=>attempt.task.kind===funAsrTaskKind}});
  await insertFixtureUser(root,taskUser);
  await root.query("INSERT INTO workspaces(id,user_id,display_name,bootstrap_receipt_id) VALUES($1,$2,'delivery fixture',$3)",
    [taskWorkspace,taskUser,randomUUID()]);
  prefix='delivery-repair-'+randomUUID();
  publisher=new QueuePublisher(loadConfig('scheduler',{...env,DATABASE_URL:fixtureDatabase.url('SCHEDULER'),REDIS_KEY_PREFIX:prefix}));
  scheduler=createTaskScheduler(schedulerPool,publisher);
  second=createTaskScheduler(schedulerPool,publisher);
  await publisher.queues.get('maintenance')!.waitUntilReady();
},15_000);
afterEach(async()=>{
  try {
    await Promise.all(workers.splice(0).map(consumer=>consumer.close(true)));
  } finally {
    connections.splice(0).forEach(connection=>connection.disconnect());
    try {await publisher?.close();}
    finally{
      try{await Promise.all([root?.end(),schedulerPool?.end(),workerPool?.end()]);}
      finally{fixtureDatabase?.close();}
    }
  }
},20_000);
afterAll(()=>databases.close(),15_000);

async function task(withIntent = true, kind = 'demo.digest') {
  const id = randomUUID();
  // A fixture task is deliberately due, independently of wall-clock adjustments.
  const scoped = kind === 'demo.digest';
  if (scoped) await root.query("INSERT INTO task_inputs(id,user_id,workspace_id,body) VALUES($1,$2,$3,'delivery fixture')", [id,taskUser,taskWorkspace]);
  await root.query(`INSERT INTO tasks(id,kind,queue,state,trace_id,created_at,available_at,user_id,workspace_id,input_id)
    VALUES($1,$2,'maintenance','queued',$3,'1900-01-01','1900-01-01',$4,$5,$6)`,
    [id,kind,randomUUID(),scoped?taskUser:null,scoped?taskWorkspace:null,scoped?id:null]);
  if (withIntent) {
    await transaction(schedulerPool, tx => enqueueIntent(tx, id));
    await root.query("UPDATE task_outbox SET created_at='1900-01-01', available_at='1900-01-01' WHERE task_id=$1", [id]);
  }
  return id;
}

async function pendingMaintenanceTasks(count: number) {
  const ids = Array.from({ length: count }, () => randomUUID());
  await root.query(`WITH created AS (
    INSERT INTO tasks(id,kind,queue,state,trace_id,available_at)
    SELECT id,'processing.node-start','maintenance','queued',id::text,'1899-01-01'
    FROM unnest($1::uuid[]) AS fixture(id) RETURNING id
  ) INSERT INTO task_outbox(id,task_id,available_at)
    SELECT gen_random_uuid(),id,'1899-01-01' FROM created`, [ids]);
  return ids;
}

async function asrTask() {
  const id = randomUUID();
  await root.query(`INSERT INTO tasks(id,user_id,kind,queue,state,trace_id,created_at,available_at,max_attempts,external_reference)
    VALUES($1,$2,$3,'indexing','queued',$4,'1900-01-01','1900-01-01',1,$5)`,
  [id, randomUUID(), funAsrTaskKind, randomUUID(), funAsrTaskReference(id)]);
  return id;
}
async function deliveries(id: string) {
  return (await root.query<Delivery & { status: string }>(`SELECT o.id,o.task_id,o.attempts,o.status,t.queue
    FROM task_outbox o JOIN tasks t ON t.id=o.task_id WHERE task_id=$1 ORDER BY o.created_at,o.id`, [id])).rows;
}
async function sent(delivery: Delivery) {
  await publisher.publish(delivery);
  await root.query("UPDATE task_outbox SET status='sent',sent_at=now()-interval '1 minute' WHERE id=$1", [delivery.id]);
}
async function repair(id: string) {
  await root.query("UPDATE task_outbox SET sent_at=now()-interval '1 minute' WHERE task_id=$1 AND status='sent'", [id]);
  await Promise.all([scheduler.recover(), second.recover()]);
  // The repair uses the database clock. Explicitly make this test delivery due.
  await root.query("UPDATE task_outbox SET available_at='-infinity' WHERE task_id=$1 AND status='pending'", [id]);
}
async function dispatch(id: string) {
  const delivery = await scheduler.claim(); expect(delivery?.task_id).toBe(id);
  await publisher.publish(delivery!); await scheduler.acknowledge(delivery!);
}
async function redisJobs(id: string) {
  return (await publisher.queues.get('maintenance')!.getJobs(['wait', 'active', 'delayed', 'completed', 'failed']))
    .filter(job => job.data.taskId === id);
}
function manualWorker() {
  const connection = publisher.connection.duplicate({ maxRetriesPerRequest: null }); connections.push(connection);
  const worker = new Worker('maintenance', undefined, { connection, prefix, autorun: false }); workers.push(worker);
  return worker;
}

async function linkWithRunningChild(withIntent = false) {
  const parent = randomUUID(), child = randomUUID();
  await root.query(`INSERT INTO tasks(id,user_id,kind,queue,state,trace_id,attempt_no,available_at)
    VALUES($1,$3,$4,'extraction','waiting_external',$6,1,'1900-01-01'),
          ($2,$3,$5,'transcription','queued',$6,0,'1900-01-01')`,
    [parent, child, taskUser, linkExtractionKind, funAsrTaskKind, randomUUID()]);
  await root.query('UPDATE tasks SET external_reference=$2 WHERE id=$1', [child, funAsrTaskReference(child)]);
  await root.query(`INSERT INTO link_media_parts(link_task_id,node_index,resource_id,asr_task_id,output_identity,output_bucket)
    VALUES($1,0,$2,$3,'link-fixture','link-fixture')`, [parent, randomUUID(), child]);
  if (withIntent) await transaction(schedulerPool, tx => enqueueIntent(tx, parent));
  const attempt = await asrEngine.claim(child, randomUUID());
  expect(attempt).toBeTruthy();
  return { parent, child, attempt: attempt! };
}

describe('delivery repair with real isolated PostgreSQL and Redis', () => {
  it('claims an expired delivery only once and fences the previous acknowledgement for the same owner', async () => {
    const id=await task(), first=(await scheduler.claim())!;
    expect(first).toMatchObject({task_id:id,attempts:0});
    await root.query("UPDATE task_outbox SET lease_until='-infinity' WHERE id=$1",[first.id]);
    const claims=(await Promise.all([scheduler.claim(),scheduler.claim()])).filter(row=>row!==null);
    expect(claims).toHaveLength(1);
    expect(claims[0]).toMatchObject({id:first.id,attempts:1});
    expect(await scheduler.acknowledge(first)).toBe(false);
    expect(await scheduler.acknowledge(claims[0]!)).toBe(true);
    expect(await deliveries(id)).toEqual([expect.objectContaining({status:'sent',attempts:2})]);
  });

  it('commits task and node events with the attempt and rolls them back with a failed terminal effect', async () => {
    const id = await task(true, 'processing.node-start'), nodeId = randomUUID();
    await root.query('UPDATE tasks SET external_reference=$2 WHERE id=$1', [id,'node-start:'+nodeId]);
    const listener = await schedulerPool.connect();
    const notifications: Array<{channel:string;payload:string|undefined}> = [];
    const receive = ({channel,payload}:{channel:string;payload?:string}) => notifications.push({channel,payload});
    const taskNotices = () => notifications.filter(n => n.channel==='task_events' && n.payload===id);
    const nodeNotices = () => notifications.filter(n => n.channel==='processing_node_events' && n.payload===nodeId);
    listener.on('notification',receive);
    try {
      await listener.query('LISTEN task_events');
      await listener.query('LISTEN processing_node_events');
      const missing = randomUUID();
      await transaction(schedulerPool, async tx => {
        await event(tx,id);
        await event(tx,missing);
      });
      const attempt = (await engine.claim(id,randomUUID()))!;
      expect(attempt.task.event_sequence).toBe(2);
      // Each notification is a committed wake-up; duplicate notices from any
      // later rollback must be absent as well as its event row and result.
      await vi.waitFor(() => {
        expect(taskNotices()).toHaveLength(2);
        expect(nodeNotices()).toHaveLength(2);
      });
      await transaction(schedulerPool, tx => enqueueIntent(tx,id));
      const resultId = randomUUID();
      await expect(transaction(workerPool, async tx => {
        const locked = (await lockOwnedAttemptTx(tx,attempt))!;
        await finalizeTaskTx(tx,locked,{state:'succeeded',resultId,result:{digest:'rolled-back',byteCount:11}},async()=>{
          throw new Error('FIXTURE_EFFECT_ROLLBACK');
        });
      })).rejects.toThrow('FIXTURE_EFFECT_ROLLBACK');
      const marker = randomUUID();
      await root.query("SELECT pg_notify('task_events',$1)",[marker]);
      await vi.waitFor(() => expect(notifications).toContainEqual({channel:'task_events',payload:marker}));
      expect(notifications.filter(n=>n.payload===missing)).toEqual([]);
      expect(taskNotices()).toHaveLength(2);
      expect(nodeNotices()).toHaveLength(2);
      expect((await root.query('SELECT state,event_sequence,result_id FROM tasks WHERE id=$1',[id])).rows)
        .toEqual([{state:'running',event_sequence:2,result_id:null}]);
      expect((await root.query('SELECT state FROM task_attempts WHERE task_id=$1',[id])).rows).toEqual([{state:'running'}]);
      expect((await root.query('SELECT id FROM task_results WHERE task_id=$1',[id])).rows).toEqual([]);
      expect((await deliveries(id)).filter(row=>row.status==='pending')).toHaveLength(1);

      expect(await engine.finish(attempt,'committed',9)).toBe(true);
      await vi.waitFor(() => {
        expect(taskNotices()).toHaveLength(3);
        expect(nodeNotices()).toHaveLength(3);
      });
      expect((await root.query('SELECT sequence,state FROM task_events WHERE task_id=$1 ORDER BY sequence',[id])).rows)
        .toEqual([{sequence:1,state:'queued'},{sequence:2,state:'running'},{sequence:3,state:'succeeded'}]);
      expect((await root.query('SELECT state FROM task_attempts WHERE task_id=$1',[id])).rows).toEqual([{state:'succeeded'}]);
      expect((await root.query('SELECT digest FROM task_results WHERE task_id=$1',[id])).rows).toEqual([{digest:'committed'}]);
      expect((await deliveries(id)).map(row=>row.status)).toEqual(['superseded','superseded']);
    } finally {
      listener.off('notification',receive);
      try { await listener.query('UNLISTEN *'); } finally { listener.release(); }
    }
  });

  it.each([false, true])('cancels a link while its child settles with existing wake-up = %s', async withIntent => {
    const { parent, child, attempt } = await linkWithRunningChild(withIntent);
    let cancellation: Promise<void> | undefined;
    try {
      await transaction(workerPool, async tx => {
        const row = (await lockOwnedAttemptTx(tx, attempt))!;
        expect(row).toBeTruthy();
        const { rows: [connection] } = await tx.query<{ pid: number }>('SELECT pg_backend_pid() AS pid');
        cancellation = transaction(workerPool, async parentTx => {
          const locked = (await parentTx.query<TaskRow>('SELECT * FROM tasks WHERE id=$1 FOR UPDATE', [parent])).rows[0]!;
          await finalizeBusinessFailureTx(parentTx, locked, { state: 'cancelled' });
        });
        void cancellation.catch(() => undefined);
        // The parent now owns its task lock and is waiting for the child's transaction.
        await vi.waitFor(async () => {
          const { rows: [state] } = await root.query(`SELECT EXISTS(
            SELECT 1 FROM pg_stat_activity WHERE datname=current_database() AND $1::int=ANY(pg_blocking_pids(pid))
          ) AS waiting`, [connection!.pid]);
          expect(state!.waiting).toBe(true);
        }, { timeout: 2500 });
        await tx.query("SET LOCAL lock_timeout='500ms'");
        await tx.query("UPDATE task_attempts SET state='failed',finished_at=now() WHERE task_id=$1 AND attempt_no=$2", [child, attempt.attempt]);
        await finalizeBusinessFailureTx(tx, row, { state: 'failed', errorCode: 'FIXTURE_FAILURE', retryable: false });
      });
      await cancellation;
      expect((await root.query('SELECT state FROM tasks WHERE id=$1', [parent])).rows[0]).toEqual({ state: 'cancelled' });
      expect((await deliveries(parent)).map(row => row.status)).toEqual(withIntent ? ['superseded'] : []);
      await scheduler.recover();
      expect(await scheduler.claim()).toBeNull();
    } finally { await cancellation?.catch(() => undefined); }
  });

  it('repairs the child completion wake-up when the nonterminal parent is locked', async () => {
    const { parent, attempt } = await linkWithRunningChild();
    await transaction(schedulerPool, async tx => {
      await tx.query('SELECT id FROM tasks WHERE id=$1 FOR UPDATE', [parent]);
      expect(await asrEngine.finish(attempt, 'child-result', 12)).toBe(true);
      expect(await deliveries(parent)).toEqual([]);
    });
    await scheduler.recover();
    expect(await deliveries(parent)).toEqual([expect.objectContaining({ status: 'pending', task_id: parent })]);
    expect(await engine.claim(parent, randomUUID())).toBeTruthy();
  });

  it('cannot create a new timed delivery after a concurrent transaction cancels the task', async () => {
    const id = await task(false);
    let recorded = false;
    const { wake } = await transaction(workerPool, async tx => {
      const { rows: [connection] } = await tx.query<{ pid: number }>('SELECT pg_backend_pid() AS pid');
      const locked = (await tx.query<TaskRow>('SELECT * FROM tasks WHERE id=$1 FOR UPDATE', [id])).rows[0]!;
      await finalizeTaskTx(tx, locked, { state: 'cancelled' });
      const wake = transaction(schedulerPool, async nextTx => {
        await enqueueIntent(nextTx, id, 5000);
      }).then(() => { recorded = true; });
      void wake.catch(() => undefined);
      await vi.waitFor(async () => {
        const { rows: [state] } = await root.query(`SELECT EXISTS(
          SELECT 1 FROM pg_stat_activity WHERE datname=current_database() AND $1::int=ANY(pg_blocking_pids(pid))
        ) AS waiting`, [connection!.pid]);
        expect(recorded || state!.waiting).toBe(true);
      }, { timeout: 2500 });
      return { wake };
    });
    await wake;
    expect(await deliveries(id)).toEqual([]);
  });

  it.each(['success', 'failure'] as const)('retires a concurrent wake-up on terminal %s', async outcome => {
    const id = await task(), attempt = (await engine.claim(id, randomUUID()))!;
    await transaction(schedulerPool, tx => enqueueIntent(tx, id));
    expect((await deliveries(id)).filter(row => row.status === 'pending')).toHaveLength(1);
    if (outcome === 'success') expect(await engine.finish(attempt, 'terminal', 8)).toBe(true);
    else expect(await engine.fail(attempt, 'PERMANENT_FIXTURE_FAILURE', false)).toBe(true);
    expect((await deliveries(id)).map(row => row.status)).toEqual(['superseded', 'superseded']);
    await scheduler.recover();
    expect(await scheduler.claim()).toBeNull();
  });

  it('does not start a handler with a lease already expired while waiting for the outbox lock', async () => {
    const id = await task(), leaseMs = 1000;
    const [delivery] = await deliveries(id);
    const starts: Array<{ leaseUntil: number; live: boolean }> = [];
    const worker = new TaskEngine(workerPool, leaseMs, { resolveTask: () => ({
      async run(attempt) {
        const { rows: [state] } = await root.query<{ live: boolean }>(
          'SELECT lease_until>clock_timestamp() AS live FROM tasks WHERE id=$1', [id]);
        starts.push({ leaseUntil: attempt.task.lease_until!.getTime(), live: state!.live });
        return { digest: 'valid-lease', bytes: 11 };
      },
    }) });
    const consumer = new TaskWorkers(workerPool, {
      ...workerConfig, queuePrefix: prefix, workerQueues: ['maintenance'], taskLeaseMs: leaseMs,
    }, worker);
    try {
      await vi.waitFor(() => expect(consumer.healthy()).toBe(true), { timeout: 5000 });
      const releaseTime = await transaction(schedulerPool, async blocker => {
        const { rows: [lock] } = await blocker.query<{ pid: number }>(
          'SELECT pg_backend_pid() AS pid FROM task_outbox WHERE task_id=$1 FOR UPDATE', [id]);
        // Redis can receive the wake-up before Scheduler acknowledges in PG.
        await publisher.publish(delivery!);
        await vi.waitFor(async () => {
          const { rows: [state] } = await root.query(`SELECT EXISTS(
            SELECT 1 FROM pg_stat_activity WHERE datname=current_database() AND $1::int=ANY(pg_blocking_pids(pid))
          ) AS waiting`, [lock!.pid]);
          expect(state!.waiting).toBe(true);
        }, { interval: 10, timeout: 3000 });
        // Wait beyond the configured lease only after the Worker is blocked.
        const { rows: [release] } = await blocker.query<{ at: Date }>(
          'SELECT clock_timestamp() AS at FROM pg_sleep($1::double precision / 1000)', [leaseMs + 100]);
        return release!.at.getTime();
      });
      await vi.waitFor(() => expect(starts).toHaveLength(1), { timeout: 5000 });
      expect(starts[0]!.leaseUntil).toBeGreaterThan(releaseTime);
      expect(starts[0]!.live).toBe(true);
      await vi.waitFor(async () => {
        expect((await root.query('SELECT state FROM tasks WHERE id=$1', [id])).rows[0]).toEqual({ state: 'succeeded' });
      });
      expect((await root.query('SELECT attempt_no,state FROM task_attempts WHERE task_id=$1', [id])).rows)
        .toEqual([{ attempt_no: 1, state: 'succeeded' }]);
      expect((await root.query('SELECT attempt_no FROM task_results WHERE task_id=$1', [id])).rows)
        .toEqual([{ attempt_no: 1 }]);
    } finally { await consumer.close(); }
  });

  it('skips an expired claim before invoking the handler and allows lease recovery', async () => {
    const id = await task(), leaseMs = 300;
    const run = vi.fn(async () => ({ digest: 'recovered', bytes: 9 }));
    const worker = new TaskEngine(workerPool, leaseMs, { resolveTask: () => ({ run }) });
    const attempt = (await worker.claim(id, randomUUID(), 'maintenance'))!;
    expect(attempt).toBeTruthy();
    await root.query('SELECT pg_sleep($1::double precision / 1000)', [leaseMs + 100]);
    expect(await worker.execute(attempt)).toBe(false);
    expect(run).not.toHaveBeenCalled();
    await scheduler.recover();
    const next = (await worker.claim(id, randomUUID(), 'maintenance'))!;
    expect(next).toBeTruthy();
    expect(await worker.execute(next)).toBe(true);
    expect(run).toHaveBeenCalledOnce();
    expect((await root.query('SELECT state FROM task_attempts WHERE task_id=$1 ORDER BY attempt_no', [id])).rows)
      .toEqual([{ state: 'abandoned' }, { state: 'succeeded' }]);
    expect((await root.query('SELECT attempt_no FROM task_results WHERE task_id=$1', [id])).rows)
      .toEqual([{ attempt_no: 2 }]);
  });

  it('renews a delayed but still valid claim before invoking its handler', async () => {
    const id = await task(), leaseMs = 2000;
    let handlerLease: Date | undefined;
    const worker = new TaskEngine(workerPool, leaseMs, { resolveTask: () => ({
      async run() {
        const { rows: [current] } = await root.query<{ lease_until: Date }>('SELECT lease_until FROM tasks WHERE id=$1', [id]);
        handlerLease = current!.lease_until;
        return { digest: 'renewed', bytes: 7 };
      },
    }) });
    const attempt = (await worker.claim(id, randomUUID(), 'maintenance'))!;
    const originalLease = attempt.task.lease_until!;
    await root.query('SELECT pg_sleep(1.1)');
    expect(await worker.execute(attempt)).toBe(true);
    expect(handlerLease!.getTime()).toBeGreaterThan(originalLease.getTime());
    expect((await root.query('SELECT attempt_no FROM task_results WHERE task_id=$1', [id])).rows)
      .toEqual([{ attempt_no: 1 }]);
  });

  it('keeps one outbox row and one waiting Redis job across repeated concurrent repair rounds', async () => {
    const id = await task(), delivery = (await deliveries(id))[0]!;
    await sent(delivery);
    for (let round = 0; round < 5; round++) {
      await repair(id);
      expect(await deliveries(id)).toEqual([expect.objectContaining({ id: delivery.id, status: 'pending' })]);
      await Promise.all([scheduler.dispatch(), second.dispatch()]);
      expect(await deliveries(id)).toEqual([expect.objectContaining({ id: delivery.id, status: 'sent', attempts: round + 1 })]);
      expect((await redisJobs(id)).map(job => job.id)).toEqual([delivery.id]);
    }
    expect((await root.query('SELECT state,attempt_no FROM tasks WHERE id=$1', [id])).rows[0]).toEqual({ state: 'queued', attempt_no: 0 });
  });

  it('rearms only the latest successful delivery and creates an intent when no sent history exists', async () => {
    const id = await task(), latest = (await deliveries(id))[0]!, older = randomUUID();
    await sent(latest);
    await root.query(`INSERT INTO task_outbox(id,task_id,status,sent_at,created_at)
      VALUES($1,$2,'sent',now()-interval '2 minutes','1899-01-01')`, [older, id]);
    await Promise.all([scheduler.recover(), second.recover()]);
    expect(await deliveries(id)).toEqual([
      expect.objectContaining({ id: older, status: 'sent' }), expect.objectContaining({ id: latest.id, status: 'pending' }),
    ]);
    const missing = await task(false);
    await Promise.all([scheduler.recover(), second.recover()]);
    expect(await deliveries(missing)).toEqual([expect.objectContaining({ task_id: missing, status: 'pending' })]);
  });

  it.each(['completed', 'failed'] as const)('requeues a retained %s Redis job when PG work was never claimed', async state => {
    const id = await task(), delivery = (await deliveries(id))[0]!;
    await sent(delivery);
    const worker = manualWorker(), token = randomUUID(), job = await worker.getNextJob(token, { block: false });
    expect(job.id).toBe(delivery.id);
    if (state === 'completed') await job.moveToCompleted(null, token, false);
    else await job.moveToFailed(new Error('before PG claim'), token, false);
    expect(await job.getState()).toBe(state);
    await repair(id); await dispatch(id);
    expect(await job.getState()).toBe('waiting');
    expect((await redisJobs(id)).map(item => item.id)).toEqual([delivery.id]);
    const nextToken = randomUUID(), next = await worker.getNextJob(nextToken, { block: false });
    expect(next.id).toBe(delivery.id);
    const attempt = await engine.claim(id, randomUUID()); expect(attempt).not.toBeNull();
    expect(await engine.execute(attempt!)).toBe(true);
    await next.moveToCompleted(null, nextToken, false);
    expect((await root.query('SELECT count(*)::int n FROM task_results WHERE task_id=$1', [id])).rows[0].n).toBe(1);
    expect(await deliveries(id)).toHaveLength(1);
  });

  it('preserves active and delayed deliveries and recreates a lost Redis job with the same ID', async () => {
    const id = await task(), delivery = (await deliveries(id))[0]!;
    await sent(delivery);
    const worker = manualWorker(), token = randomUUID(), job = await worker.getNextJob(token, { block: false });
    await repair(id); await dispatch(id); expect(await job.getState()).toBe('active');
    await job.moveToDelayed(Date.now() + 60_000, token);
    await repair(id); await dispatch(id); expect(await job.getState()).toBe('delayed');
    expect(await redisJobs(id)).toHaveLength(1);
    await job.remove(); await repair(id); await dispatch(id);
    expect((await publisher.queues.get('maintenance')!.getJob(delivery.id))?.data).toEqual({ taskId: id });
    expect(await deliveries(id)).toHaveLength(1);
  });

  it.each(['retry', 'continuation'] as const)('keeps a %s when the previous delivery settles late', async step => {
    const id = await task(true, 'processing.node-start');
    const [original] = await deliveries(id);
    const worker = manualWorker(), token = randomUUID();
    let markPublished!: () => void;
    let allowReply!: () => void;
    const published = new Promise<void>(resolve => { markPublished = resolve; });
    const reply = new Promise<void>(resolve => { allowReply = resolve; });
    const slowPublisher = createTaskScheduler(schedulerPool, {
      publish: async delivery => {
        await publisher.publish(delivery);
        if (delivery.id !== original!.id) return;
        markPublished();
        await reply;
        if (step === 'continuation') throw new Error('Lost Redis response after publishing');
      },
    });
    const sending = slowPublisher.dispatch();
    let previous;
    try {
      await Promise.race([published, sending.then(() => { throw new Error('Initial dispatch ended early'); })]);
      previous = await worker.getNextJob(token, { block: false });
      expect(previous?.id).toBe(original!.id);
      expect(previous!.data.taskId).toBe(id);
      const attempt = (await engine.claim(previous!.data.taskId, randomUUID()))!;
      expect(attempt).toBeTruthy();
      if (step === 'retry') {
        expect(await engine.fail(attempt, 'TEMPORARY_FAILURE', true)).toBe(true);
      } else {
        await engine.markExternal(attempt, 'node-start:' + randomUUID());
        await engine.defer(attempt, 0);
      }
    } finally {
      allowReply();
      await sending;
    }

    const intents = await deliveries(id);
    expect(intents).toHaveLength(2);
    expect(intents.find(delivery => delivery.id === original!.id)?.status).toBe('superseded');
    const next = intents.find(delivery => delivery.id !== original!.id)!;
    // Advance only the retry deadline. No delivery repair or Redis completion of the old job.
    if (step === 'retry') {
      expect(next.status).toBe('pending');
      await root.query("UPDATE task_outbox SET available_at='1900-01-01' WHERE id=$1", [next.id]);
      await root.query("UPDATE tasks SET available_at='1900-01-01' WHERE id=$1", [id]);
    }
    // Continuations scheduled for the current database time can briefly become future after a clock rollback.
    await vi.waitFor(async()=>{
      await Promise.all([scheduler.dispatch(),second.dispatch()]);
      expect((await deliveries(id)).find(delivery=>delivery.id===next.id)?.status).toBe('sent');
    },{timeout:5000,interval:50});
    expect(await previous!.getState()).toBe('active');
    const nextToken = randomUUID(), job = await worker.getNextJob(nextToken, { block: false });
    expect(job?.id).toBe(next.id);
    const claims = await vi.waitFor(async()=>{
      const claims=await Promise.all([engine.claim(id,randomUUID()),engine.claim(id,randomUUID())]);
      expect(claims.filter(Boolean)).toHaveLength(1);
      return claims;
    },{timeout:5000,interval:50});
    expect(await engine.finish(claims.find(attempt=>attempt!==null)!, 'fixture', 0)).toBe(true);
    await job!.moveToCompleted(null, nextToken, false);
    await previous!.moveToCompleted(null, token, false);
    expect((await root.query('SELECT count(*)::int AS n FROM task_results WHERE task_id=$1', [id])).rows[0].n).toBe(1);
  });

  it('dispatches new work before older deliveries just rearmed by concurrent repair', async () => {
    const oldTasks = (await root.query<{ id: string }>(`INSERT INTO tasks(id,kind,queue,state,trace_id,created_at,available_at)
      SELECT gen_random_uuid(),'processing.node-start','indexing','queued',gen_random_uuid()::text,'1900-01-01','1900-01-01'
      FROM generate_series(1, 25) RETURNING id`)).rows.map(row => row.id);
    const old = (await root.query<{ id: string; task_id: string }>(`INSERT INTO task_outbox(id,task_id,status,created_at,sent_at)
      SELECT gen_random_uuid(),id,'sent','1900-01-01',now()-interval '1 minute'
      FROM unnest($1::uuid[]) AS t(id) RETURNING id,task_id`, [oldTasks])).rows;
    await publisher.queues.get('indexing')!.addBulk(old.map(delivery => ({
      name: 'execute', data: { taskId: delivery.task_id }, opts: { jobId: delivery.id },
    })));
    const fresh = await task(false);
    await transaction(schedulerPool, tx => enqueueIntent(tx, fresh));
    const [firstDelivery] = await deliveries(fresh);
    // Fix the relative due order while the old sent rows will get the current repair timestamp.
    await root.query("UPDATE task_outbox SET available_at='2000-01-01' WHERE id=$1",[firstDelivery!.id]);
    const unrelated = await task();
    await root.query("UPDATE tasks SET queue='indexing' WHERE id=$1", [unrelated]);
    await Promise.all([scheduler.recover(), second.recover()]);

    await scheduler.dispatch();

    expect((await deliveries(fresh))[0]).toMatchObject({ id: firstDelivery!.id, status: 'sent', attempts: 1 });
    expect((await publisher.queues.get('maintenance')!.getJob(firstDelivery!.id))?.data).toEqual({ taskId: fresh });
    await second.dispatch();
    const waiting = await publisher.queues.get('indexing')!.getWaiting();
    expect(waiting.some(job => job.data.taskId === unrelated)).toBe(true);
    const repairedJobs = waiting.filter(job => oldTasks.includes(job.data.taskId));
    expect(repairedJobs).toHaveLength(old.length);
    expect(repairedJobs.map(job => job.id)).toEqual(expect.arrayContaining(old.map(delivery => delivery.id)));
    const repaired = await root.query(`SELECT count(*)::int AS n FROM task_outbox
      WHERE task_id=ANY($1) AND status='sent' AND attempts=1`, [oldTasks]);
    expect(repaired.rows[0].n).toBe(old.length);
  });

  it('keeps automatic retries and external continuations as new explicit intents', async () => {
    for (const continuation of [false, true]) {
      const id = await task(true, continuation ? 'processing.node-start' : 'demo.digest'), first = (await deliveries(id))[0]!;
      await sent(first);
      const attempt = (await engine.claim(id, randomUUID()))!;
      if (!continuation) await engine.fail(attempt, 'TEMPORARY_FAILURE', true);
      else {
        await engine.markExternal(attempt, 'node-start:' + randomUUID());
        await engine.defer(attempt, 0);
      }
      const intents = await deliveries(id);
      expect(intents).toHaveLength(2);
      expect(intents.find(delivery => delivery.id === first.id)?.status).toBe('sent');
      const next = intents.find(delivery => delivery.status === 'pending')!; expect(next.id).not.toBe(first.id);
      await repair(id); expect(await deliveries(id)).toEqual(intents);
      await root.query("UPDATE tasks SET available_at='1900-01-01' WHERE id=$1", [id]);
      const claimed = (await engine.claim(id, randomUUID()))!;
      expect(claimed.attempt).toBe(2); expect(claimed.task.resume_count).toBe(continuation ? 1 : 0);
    }
  });

  it('counts failed retries after concurrent recovery of a settled node startup', async () => {
    const id = await task(true, 'processing.node-start'), nodeId = randomUUID();
    const requestId = 'manual:' + id;
    const nodeJobs = new ProcessingNodeJobs(workerPool, workerConfig);
    const nodeEngine = createTestTaskEngine(workerPool, 15000, { node: nodeJobs });
    const worker = manualWorker();
    try {
      await root.query('UPDATE tasks SET external_reference=$2,created_at=now() WHERE id=$1', [id, 'node-start:' + nodeId]);
      await dispatch(id);
      const initial = await worker.getNextJob(randomUUID(), { block: false });
      expect(initial?.data.taskId).toBe(id);
      const original = await nodeEngine.claim(initial!.data.taskId, randomUUID());
      expect(original?.attempt).toBe(1);
      // The provider assignment settles before the original Worker can finish the PG task.
      await root.query(`INSERT INTO processing_node_assignments(request_id,node_id,capability,snapshot,started,settled,settled_at)
        VALUES($1,$2,'document',$3,true,true,now())`, [requestId, nodeId, JSON.stringify({ id: nodeId })]);
      await root.query("UPDATE tasks SET lease_until=now()-interval '10 seconds' WHERE id=$1", [id]);
      await Promise.all([scheduler.recover(), second.recover()]);
      expect((await deliveries(id)).filter(delivery => delivery.status === 'pending')).toHaveLength(1);

      const history: Array<{ state: string; attempt_no: number; resume_count: number }> = [];
      for (let round = 0; round < 6; round++) {
        // Advance the existing retry deadlines in this fixture without sleeping.
        await root.query("UPDATE tasks SET available_at='1900-01-01' WHERE id=$1", [id]);
        await root.query("UPDATE task_outbox SET available_at='1900-01-01' WHERE task_id=$1 AND status='pending'", [id]);
        await dispatch(id);
        const token = randomUUID(), job = await worker.getNextJob(token, { block: false });
        expect(job?.data.taskId).toBe(id);
        expect(job?.id).not.toBe(initial!.id);
        const claims = await Promise.all([nodeEngine.claim(job!.data.taskId, randomUUID()), nodeEngine.claim(job!.data.taskId, randomUUID())]);
        const attempts = claims.filter(attempt => attempt !== null);
        expect(attempts).toHaveLength(1);
        await expect(nodeEngine.execute(attempts[0]!)).rejects.toMatchObject({ code: 'PROCESSING_ASSIGNMENT_SETTLED' });
        await nodeEngine.fail(attempts[0]!, 'PROCESSING_ASSIGNMENT_SETTLED', true);
        await job!.moveToCompleted(null, token, false);
        const current = (await root.query('SELECT state,attempt_no,resume_count FROM tasks WHERE id=$1', [id])).rows[0];
        history.push(current);
        if (current.state === 'failed') break;
      }
      expect(history).toEqual([
        { state: 'retry_scheduled', attempt_no: 2, resume_count: 1 },
        { state: 'retry_scheduled', attempt_no: 3, resume_count: 1 },
        { state: 'failed', attempt_no: 4, resume_count: 1 },
      ]);
      expect((await deliveries(id)).filter(delivery => delivery.status === 'pending')).toHaveLength(0);
    } finally {
      await nodeJobs.close();
      await root.query('DELETE FROM processing_node_assignments WHERE request_id=$1', [requestId]);
    }
  });

  it('continues a full delivery batch within the round limit and shares remaining work across two schedulers', async () => {
    const ids = await pendingMaintenanceTasks(120);
    const [future] = await pendingMaintenanceTasks(1);
    await root.query(`WITH scheduled AS (
      UPDATE tasks SET available_at=now()+interval '1 minute' WHERE id=$1 RETURNING id,available_at
    ) UPDATE task_outbox o SET available_at=s.available_at FROM scheduled s WHERE o.task_id=s.id`, [future]);
    const outbox = async () => (await root.query<{ id: string; status: string; attempts: number }>(
      'SELECT id,status,attempts FROM task_outbox WHERE task_id=ANY($1::uuid[])', [ids],
    )).rows;
    const queue = publisher.queues.get('maintenance')!;

    await scheduler.tick();
    const sent = (await outbox()).filter(row => row.status === 'sent');
    expect(sent.length).toBeGreaterThan(20);
    expect(sent.length).toBeLessThanOrEqual(80);
    expect(await queue.getWaitingCount()).toBe(sent.length);

    await Promise.all([scheduler.tick(), second.tick()]);
    const delivered = await outbox();
    expect(delivered).toHaveLength(ids.length);
    expect(delivered.every(row => row.status === 'sent' && row.attempts === 1)).toBe(true);
    expect((await queue.getJobs(['wait'])).map(job => job.id).sort()).toEqual(delivered.map(row => row.id).sort());
    expect(await deliveries(future!)).toEqual([expect.objectContaining({ status: 'pending', attempts: 0 })]);
  });

  it.each(['publish failure', 'drain', 'time budget'] as const)('stops additional dispatch on %s and releases the current delivery lease', async reason => {
    const ids = await pendingMaintenanceTasks(30);
    const fixtureIds = new Set<string>(ids);
    let stopping = false;
    let now = 0;
    let publishes = 0;
    const interrupted = createTaskScheduler(schedulerPool, {
      async publish(delivery) {
          if (!fixtureIds.has(delivery.task_id)) return publisher.publish(delivery);
        publishes++;
        if (publishes === 21 && reason === 'publish failure') throw new Error('Fixture Redis write failed');
        await publisher.publish(delivery);
        if (publishes === 21 && reason === 'drain') stopping = true;
        if (publishes === 21 && reason === 'time budget') now = 1050;
      },
    });

    const clock = reason === 'time budget' ? vi.spyOn(performance, 'now').mockImplementation(() => now) : undefined;
    try { await interrupted.tick(() => stopping); }
    finally { clock?.mockRestore(); }

    const { rows: [counts] } = await root.query(`SELECT
      count(*) FILTER (WHERE status='sent')::int AS sent,
      count(*) FILTER (WHERE status='pending' AND attempts=0)::int AS untouched,
      count(*) FILTER (WHERE status='pending' AND attempts=1 AND last_error='QUEUE_UNAVAILABLE')::int AS backed_off,
      count(*) FILTER (WHERE lease_owner IS NOT NULL OR lease_until IS NOT NULL)::int AS leased
      FROM task_outbox WHERE task_id=ANY($1::uuid[])`, [ids]);
    expect(counts).toEqual({
      sent: reason === 'publish failure' ? 20 : 21,
      untouched: 9,
      backed_off: reason === 'publish failure' ? 1 : 0,
      leased: 0,
    });
    expect(await publisher.queues.get('maintenance')!.getWaitingCount()).toBe(counts.sent);
  });

  it('keeps a deferred ASR attempt idle until its outbox is brought forward by a callback', async () => {
    const id = await asrTask();
    expect(await engine.claim(id, randomUUID())).toBeNull();
    const first = (await asrEngine.claim(id, randomUUID()))!;
    expect(first.task.resume_count).toBe(0);
    await transaction(workerPool, async tx => {
      const row = (await lockOwnedAttemptTx(tx, first))!;
      await deferTaskAttemptTx(tx, row, first, 120_000);
    });
    expect(await asrEngine.claim(id, randomUUID())).toBeNull();
    expect(await deliveries(id)).toHaveLength(1);
    await transaction(workerPool, async tx => {
      const row = (await tx.query<TaskRow>('SELECT * FROM tasks WHERE id=$1 FOR UPDATE', [id])).rows[0]!;
      expect(await wakeExternalTaskTx(tx, row)).toBe(true);
    });
    expect(await deliveries(id)).toHaveLength(1);
    const resumed = (await asrEngine.claim(id, randomUUID()))!;
    expect(resumed.task.attempt_no - resumed.task.resume_count).toBe(1);
    expect(await asrEngine.execute(resumed)).toBe(true);
  });

  it('repairs an expired ASR attempt and any lost delivery for its deferred continuation', async () => {
    const id = await asrTask();
    await asrEngine.claim(id, randomUUID());
    await root.query("UPDATE tasks SET lease_until=now()-interval '10 seconds' WHERE id=$1", [id]);
    await Promise.all([scheduler.recover(), second.recover()]);
    expect(await deliveries(id)).toEqual([expect.objectContaining({task_id:id,status:'pending'})]);
    const resumed = (await asrEngine.claim(id, randomUUID()))!;
    expect(resumed.task.resume_count).toBe(1);
    await transaction(workerPool, async tx => {
      const row = (await lockOwnedAttemptTx(tx, resumed))!;
      await deferTaskAttemptTx(tx, row, resumed, 60_000);
    });
    await root.query('DELETE FROM task_outbox WHERE task_id=$1', [id]);
    await root.query("UPDATE tasks SET available_at=now()-interval '1 second' WHERE id=$1", [id]);
    await Promise.all([scheduler.recover(), second.recover()]);
    expect(await deliveries(id)).toEqual([expect.objectContaining({task_id:id,status:'pending'})]);
    expect((await asrEngine.claim(id, randomUUID()))?.task.resume_count).toBe(2);
  });
});
