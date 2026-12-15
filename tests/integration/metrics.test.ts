import { createTestTaskEngine } from '../support/task-engine.js';
import { afterAll, beforeAll, expect, it, vi } from 'vitest';
import { randomUUID } from 'node:crypto';
import type { AddressInfo } from 'node:net';
import { loadConfig } from '../../src/config/config.js';
import { migrate } from '../../src/db/migrate.js';
import { poolFor } from '../../src/plugins/dependencies.js';
import { ApplicationMetrics, listenMetrics, closeMetrics } from '../../src/plugins/metrics.js';
import { QueuePublisher } from '../../src/modules/tasks/publisher.js';
import { createTaskScheduler } from '../../src/apps/task-workflows.js';
import { createTaskWorkers } from '../../src/apps/worker.js';
import { hash, queues, type QueueName } from '../../src/modules/tasks/model.js';
import { insertFixtureUser } from './jwt-fixture.js';

const migrationUrl = process.env.TEST_DATABASE_MIGRATION_URL;
if (!migrationUrl || !/^huahuo_test_/.test(new URL(migrationUrl).pathname.slice(1))) throw new Error('TEST_DB_REQUIRED');
const cfg = loadConfig('worker', { ...process.env, APP_ENV: 'test', LOG_LEVEL: 'silent',
  DATABASE_URL: process.env.TEST_DATABASE_WORKER_URL, REDIS_KEY_PREFIX: 'metrics-' + randomUUID() });
const migrator = loadConfig('migrate', { DATABASE_URL: migrationUrl });
const root = poolFor(migrator), workerPool = poolFor(cfg);
const userId = randomUUID(), workspaceId = randomUUID();
const total = (body: string, kind: string, result: string) => body.split('\n')
  .filter(line => line.startsWith('task_processing_attempts_total{') && line.includes(`kind="${kind}"`) && line.includes(`result="${result}"`))
  .reduce((sum, line) => sum + Number(line.split(' ').at(-1)), 0);
const terminalTotal=(body:string,state:string)=>body.split('\n').filter(line=>line.startsWith('task_terminal_total{')&&line.includes(`state="${state}"`)).reduce((sum,line)=>sum+Number(line.split(' ').at(-1)),0);
function sample(body: string, name: string, labels: Record<string, string> = {}) {
  const line = body.split('\n').find(line => line.startsWith(name + '{') &&
    Object.entries(labels).every(([key, value]) => line.includes(`${key}="${value}"`)));
  return line === undefined ? undefined : Number(line.split(' ').at(-1));
}
async function queued(kind = 'demo.digest', queue: QueueName = 'maintenance') {
  const id = randomUUID(), input = kind === 'demo.digest' ? randomUUID() : null;
  if (input) await root.query("INSERT INTO task_inputs(id,user_id,workspace_id,body) VALUES($1,$2,$3,'metrics fixture')", [input, userId, workspaceId]);
  await root.query(`INSERT INTO tasks(trace_id,id,kind,queue,state,user_id,workspace_id,input_id,created_at)
    VALUES(gen_random_uuid()::text,$1,$2,$3,'queued',$4,$5,$6,now()-interval '1 second')`, [id, kind, queue, userId, workspaceId,input]);
  return id;
}
beforeAll(async () => {
  await migrate(migrator); await insertFixtureUser(root, userId);
  await root.query("INSERT INTO workspaces(id,user_id,display_name,is_default,bootstrap_receipt_id) VALUES($1,$2,'metrics fixture',true,$3)", [workspaceId, userId, randomUUID()]);
}, 20000);
afterAll(async () => { await Promise.all([root.end(), workerPool.end()]); });

it('counts committed attempt results once, excluding rollback, expired leases, duplicates and unknown external outcomes', async () => {
  const metrics = new ApplicationMetrics(cfg);
  const engine = createTestTaskEngine(workerPool, 60000, { metrics: metrics });
  const listener = await listenMetrics(metrics, '127.0.0.1', 0);
  const url = `http://127.0.0.1:${(listener.address() as AddressInfo).port}/metrics`;
  try {
    const before = await (await fetch(url)).text(); expect(total(before, 'demo.digest', 'success')).toBe(0);
    const first = (await engine.claim(await queued(), randomUUID()))!;
    await expect(engine.finish(first, hash('rollback'), 0, async () => { throw new Error('ROLLBACK_PROBE'); })).rejects.toThrow('ROLLBACK_PROBE');
    expect((await root.query('SELECT state FROM tasks WHERE id=$1', [first.task.id])).rows[0].state).toBe('running');
    expect(total(await (await fetch(url)).text(), 'demo.digest', 'success')).toBe(0);
    expect(terminalTotal(await (await fetch(url)).text(),'succeeded')).toBe(0);
    expect(await engine.finish(first, hash('committed'), 0)).toBe(true);
    expect(await engine.finish(first, hash('duplicate'), 0)).toBe(false);
    expect((await root.query('SELECT state FROM tasks WHERE id=$1', [first.task.id])).rows[0].state).toBe('succeeded');

    const failed = (await engine.claim(await queued(), randomUUID()))!;
    expect(await engine.fail(failed, 'TEST_FINAL_FAILURE', false)).toBe(true);
    expect(await engine.fail(failed, 'TEST_DUPLICATE_FAILURE', false)).toBe(false);
    expect((await root.query('SELECT state FROM tasks WHERE id=$1', [failed.task.id])).rows[0].state).toBe('failed');
    const unknown = (await engine.claim(await queued(), randomUUID()))!;
    expect(await engine.markExternal(unknown, 'test-unknown')).toBe(true);
    expect(await engine.fail(unknown, 'TEST_EXTERNAL_UNKNOWN', true)).toBe(true);
    expect((await root.query('SELECT state FROM tasks WHERE id=$1', [unknown.task.id])).rows[0].state).toBe('reconciling');
    const expired = (await engine.claim(await queued(), randomUUID()))!;
    await root.query("UPDATE tasks SET lease_until=now()-interval '1 second' WHERE id=$1", [expired.task.id]);
    expect(await engine.finish(expired, hash('expired'), 0)).toBe(false);
    const after = await (await fetch(url)).text();
    expect(total(after, 'demo.digest', 'success')).toBe(1);
    expect(total(after, 'demo.digest', 'failure')).toBe(1);
    expect(terminalTotal(after,'succeeded')).toBe(1);expect(terminalTotal(after,'failed')).toBe(1);expect(terminalTotal(after,'cancelled')).toBe(0);
    expect(after.split('\n').filter(line=>line.startsWith('task_terminal_duration_seconds_count{')).reduce((sum,line)=>sum+Number(line.split(' ').at(-1)),0)).toBe(2);
    expect(after).not.toContain(first.task.id);
  } finally { await closeMetrics(listener); }
});

it('scrapes due Outbox backlog, claim wait and distinct dispatch outcomes from the Scheduler', async () => {
  const schedulerCfg = loadConfig('scheduler', { ...process.env, APP_ENV: 'test', LOG_LEVEL: 'silent',
    DATABASE_URL: process.env.TEST_DATABASE_SCHEDULER_URL, REDIS_KEY_PREFIX: cfg.queuePrefix });
  const pool = poolFor(schedulerCfg);
  const publisher = new QueuePublisher(schedulerCfg);
  const metrics = new ApplicationMetrics(schedulerCfg);
  const listener = await listenMetrics(metrics, '127.0.0.1', 0);
  const read = async () => (await fetch(`http://127.0.0.1:${(listener.address() as AddressInfo).port}/metrics`)).text();
  const taskIds: string[] = [];
  const scheduler = createTaskScheduler(pool, publisher, undefined, undefined, metrics);
  try {
    const backlogBefore = await scheduler.backlog();
    const dueBefore = sample(await read(), 'task_outbox_due');
    const [due, expired, future, leased] = await Promise.all(Array.from({ length: 4 }, () => queued()));
    taskIds.push(due!, expired!, future!, leased!);
    await root.query(`INSERT INTO task_outbox(id,task_id,status,available_at,lease_until,lease_owner)
      SELECT gen_random_uuid(),task_id,status,available_at,lease_until,
        CASE WHEN lease_until IS NOT NULL THEN gen_random_uuid() END
      FROM (VALUES
        ($1::uuid,'pending','1800-01-01'::timestamptz,NULL::timestamptz),
        ($2::uuid,'delivering','1800-01-02',now()-interval '5 seconds'),
        ($3::uuid,'pending',now()+interval '1 hour',NULL),
        ($4::uuid,'delivering',now()-interval '15 seconds',now()+interval '1 hour')
      ) AS t(task_id,status,available_at,lease_until)`, taskIds);
    const backlog = await createTaskScheduler(pool, publisher, undefined, undefined, metrics).backlog();
    const waiting = await read();
    expect(backlog.count).toBe(backlogBefore.count + 4);
    expect(sample(waiting, 'task_outbox_due')).toBe((dueBefore ?? 0) + 2);
    expect(sample(waiting, 'task_outbox_oldest_due_seconds')).toBeGreaterThanOrEqual(5);

    const failedPublisher = createTaskScheduler(pool, { async publish() { throw new Error('fixture publisher unavailable'); } },
      undefined, undefined, metrics);
    await failedPublisher.dispatch(1);
    expect((await root.query('SELECT status,last_error FROM task_outbox WHERE task_id=$1', [due])).rows[0])
      .toMatchObject({ status: 'pending', last_error: 'QUEUE_UNAVAILABLE' });
    vi.spyOn(scheduler, 'acknowledge').mockRejectedValueOnce(new Error('fixture confirmation unavailable'));
    await scheduler.dispatch(1);
    expect((await root.query('SELECT status,last_error FROM task_outbox WHERE task_id=$1', [expired])).rows[0])
      .toMatchObject({ status: 'pending', last_error: 'QUEUE_UNAVAILABLE' });
    await root.query("UPDATE task_outbox SET available_at='1800-01-01' WHERE task_id=$1", [due]);
    const owner = randomUUID();
    const engine = createTestTaskEngine(workerPool);
    const stalePublisher = createTaskScheduler(pool, { async publish(delivery) {
      await publisher.publish(delivery);
      const attempt = await engine.claim(delivery.task_id,owner);
      expect(attempt?.task.id).toBe(delivery.task_id);
      expect(await engine.finish(attempt!,hash('observed finish'),0)).toBe(true);
    } }, undefined, undefined, metrics);
    await stalePublisher.dispatch(1);
    expect((await root.query('SELECT status FROM task_outbox WHERE task_id=$1', [due])).rows[0])
      .toMatchObject({ status: 'superseded' });
    expect((await root.query('SELECT state FROM tasks WHERE id=$1', [due])).rows[0]?.state).toBe('succeeded');

    await root.query("UPDATE task_outbox SET available_at='1800-01-02' WHERE task_id=$1", [expired]);
    await scheduler.dispatch(1);
    expect((await root.query('SELECT status FROM task_outbox WHERE task_id=$1', [expired])).rows[0]?.status).toBe('sent');
    const body = await read();
    for (const result of ['publish_failed', 'confirm_failed', 'confirm_stale', 'success']) {
      expect(sample(body, 'task_outbox_dispatch_total', { queue: 'maintenance', result })).toBe(1);
    }
    expect(sample(body, 'task_stage_duration_seconds_count', { queue: 'maintenance', stage: 'outbox' })).toBe(4);
    expect(sample(body, 'task_stage_duration_seconds_sum', { queue: 'maintenance', stage: 'outbox' })).toBeGreaterThan(5);
    for (const id of taskIds) expect(body).not.toContain(id);
  } finally {
    await publisher.close();
    await closeMetrics(listener);
    await pool.end();
    await root.query('DELETE FROM task_outbox WHERE task_id=ANY($1::uuid[])', [taskIds]);
    await root.query('DELETE FROM task_events WHERE task_id=ANY($1::uuid[])', [taskIds]);
    await root.query('DELETE FROM task_attempts WHERE task_id=ANY($1::uuid[])', [taskIds]);
    await root.query('DELETE FROM task_results WHERE task_id=ANY($1::uuid[])', [taskIds]);
    await root.query('DELETE FROM tasks WHERE id=ANY($1::uuid[])', [taskIds]);
  }
});

it('scrapes BullMQ queue delay, execution and capacity across two worker runtimes', async () => {
  const firstMetrics = new ApplicationMetrics(cfg), secondMetrics = new ApplicationMetrics(cfg);
  const first = createTaskWorkers(workerPool, { ...cfg, instanceId: randomUUID(), workerQueues: ['indexing', 'generation'] }, firstMetrics);
  const second = createTaskWorkers(workerPool, { ...cfg, instanceId: randomUUID(), workerQueues: ['extraction', 'transcription', 'maintenance'] }, secondMetrics);
  const publisher = new QueuePublisher(cfg);
  const one = await listenMetrics(firstMetrics, '127.0.0.1', 0), two = await listenMetrics(secondMetrics, '127.0.0.1', 0);
  const read = async (server: typeof one) => (await fetch(`http://127.0.0.1:${(server.address() as AddressInfo).port}/metrics`)).text();
  try {
    const tasks = [];
    for (const queue of queues) {
      const id = await queued('demo.digest', queue); tasks.push({ id, expected: 'succeeded' });
      const deliver = () => publisher.queues.get(queue)!.add('execute', { taskId: id },
        { jobId: randomUUID(), removeOnComplete: true, timestamp: Date.now() - 500 });
      if (queue !== 'indexing') {
        await deliver();
        continue;
      }
      const blocker = await root.connect();
      try {
        await blocker.query('BEGIN');
        await blocker.query('SELECT id FROM tasks WHERE id=$1 FOR UPDATE', [id]);
        await deliver();
        await vi.waitFor(async () => {
          expect(sample(await read(one), 'task_worker_slots', { queue, state: 'active' })).toBe(1);
        }, { timeout: 2000 });
      } finally { await blocker.query('ROLLBACK'); blocker.release(); }
    }
    const unsupported = await queued('private-kind-' + randomUUID(), 'indexing'); tasks.push({ id: unsupported, expected: 'failed' });
    await publisher.queues.get('indexing')!.add('execute', { taskId: unsupported }, { jobId: randomUUID(), removeOnComplete: true });
    const deadline = Date.now() + 15000;
    while (true) {
      const rows: { id: string; state: string }[] = (await root.query('SELECT id,state FROM tasks WHERE id=ANY($1::uuid[])', [tasks.map(t => t.id)])).rows;
      if (tasks.every(t => rows.some(row => row.id === t.id && row.state === t.expected))) break;
      if (Date.now() > deadline) throw new Error('METRICS_WORKER_TIMEOUT');
      await new Promise(resolve => setTimeout(resolve, 50));
    }
    const [a, b] = await vi.waitFor(async () => {
      const values = await Promise.all([read(one), read(two)]);
      for (const [body, worker] of [[values[0], first], [values[1], second]] as const) {
        for (const consumer of worker.workers) {
          const queue = consumer.name;
          expect(sample(body, 'task_worker_slots', { queue, state: 'active' })).toBe(0);
          expect(sample(body, 'task_worker_slots', { queue, state: 'capacity' })).toBe(consumer.concurrency);
          expect(sample(body, 'task_stage_duration_seconds_count', { queue, stage: 'execution' })).toBe(queue === 'indexing' ? 2 : 1);
          expect(sample(body, 'task_stage_duration_seconds_count', { queue, stage: 'redis_wait' })).toBe(queue === 'indexing' ? 2 : 1);
          expect(sample(body, 'task_stage_duration_seconds_sum', { queue, stage: 'redis_wait' })).toBeGreaterThanOrEqual(0.49);
        }
      }
      return values;
    });
    expect(total(a, 'demo.digest', 'success')).toBe(2);
    expect(total(b, 'demo.digest', 'success')).toBe(3);
    expect(total(a, 'other', 'failure')).toBe(1);
    expect(total(b, 'other', 'failure')).toBe(0);
    expect(a).not.toContain('private-kind-');
    expect(first.workers).toHaveLength(2); expect(second.workers).toHaveLength(3);
  } finally {
    await Promise.all([first.close(), second.close()]); await publisher.close();
    await Promise.all([closeMetrics(one), closeMetrics(two)]);
  }
}, 25000);
