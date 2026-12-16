import { AsyncLocalStorage } from 'node:async_hooks';
import { randomUUID } from 'node:crypto';
import { expect, it, vi } from 'vitest';
import { loadConfig } from '../../src/config/config.js';
import { migrate } from '../../src/db/migrate.js';
import { poolFor } from '../../src/plugins/dependencies.js';
import { ApplicationMetrics } from '../../src/plugins/metrics.js';
import { createTaskWorkers } from '../../src/apps/worker.js';
import { TaskEngine } from '../../src/modules/tasks/engine.js';
import { hash } from '../../src/modules/tasks/model.js';
import { QueuePublisher } from '../../src/modules/tasks/publisher.js';
import { createTaskScheduler } from '../../src/apps/task-workflows.js';
import { TaskService } from '../../src/modules/tasks/service.js';
import { insertFixtureSession, insertFixtureUser } from './jwt-fixture.js';

const migrationUrl = process.env.TEST_DATABASE_MIGRATION_URL;
if (!migrationUrl) throw new Error('ISOLATED_TEST_DB_REQUIRED');
const database = new URL(migrationUrl);
if (database.hostname !== '127.0.0.1' || !/^\/huahuo_test_[a-f0-9]+$/u.test(database.pathname)) {
  throw new Error('ISOLATED_TEST_DB_REQUIRED');
}

const tasksPerRun = 48;
const content = 'ordinary worker and scheduler verification';
function observation() {
  return { queries: 0, writes: 0, transactions: 0 };
}

it('records the ordinary task cost through PostgreSQL, the Scheduler and the actual Worker', async () => {
  const env = { ...process.env, APP_ENV: 'test', APP_TOKEN_SECRET: 'worker-scheduler-fixture-'.repeat(3),
    APP_PUBLIC_BASE_URL: 'http://127.0.0.1:3000', ENABLE_DEMO_TASKS: 'true', LOG_LEVEL: 'silent', WORKER_QUEUES: 'indexing', REDIS_KEY_PREFIX: 'work-sample-' + randomUUID() };
  const config = (role: 'api-server' | 'worker' | 'scheduler') => loadConfig(role,
    { ...env, DATABASE_URL: process.env[`TEST_DATABASE_${role === 'api-server' ? 'API' : role.toUpperCase()}_URL`] });
  const migrateConfig = loadConfig('migrate', { DATABASE_URL: migrationUrl });
  await migrate(migrateConfig);
  const root = poolFor(migrateConfig), api = poolFor(config('api-server')),
    pool = poolFor(config('worker')), schedulerPool = poolFor(config('scheduler'));
  const userId = await insertFixtureUser(root);
  const sessionId = randomUUID(), workspaceId = randomUUID();
  await insertFixtureSession(root, userId, sessionId);
  await root.query("INSERT INTO workspaces(id,user_id,display_name,state,bootstrap_receipt_id) VALUES($1,$2,'scheduler sample','ready',$3)",
    [workspaceId, userId, randomUUID()]);
  const service = new TaskService(api, env.APP_TOKEN_SECRET);
  const workerConfig = config('worker'), dispatchConfig = config('scheduler');
  const workerMetrics = new ApplicationMetrics(workerConfig), dispatchMetrics = new ApplicationMetrics(dispatchConfig);
  const publisher = new QueuePublisher(dispatchConfig);
  const scheduler = createTaskScheduler(schedulerPool, publisher, randomUUID(), 30000, dispatchMetrics);
  const active = new AsyncLocalStorage<ReturnType<typeof observation>>();
  const engines = new Set<TaskEngine>();
  const perTask = new Map<string, ReturnType<typeof observation>>();
  const claim = TaskEngine.prototype.claim, execute = TaskEngine.prototype.execute;

  pool.on('connect', client => {
    const original = client.query;
    client.query = ((...args: unknown[]) => {
      const counts = active.getStore();
      const sql = typeof args[0] === 'string' ? args[0] : '';
      if (counts) {
        counts.queries++;
        if (/(?:^|\()\s*(?:UPDATE|INSERT\s+INTO|DELETE\s+FROM)\b/iu.test(sql)) {
          counts.writes++;
        }
        if (/^\s*BEGIN\b/iu.test(sql)) counts.transactions++;
      }
      return Reflect.apply(original, client, args);
    }) as typeof client.query;
  });
  const claimSpy = vi.spyOn(TaskEngine.prototype, 'claim').mockImplementation(function (this: TaskEngine, id, ...args) {
    const counts = perTask.get(id);
    if (!counts) return claim.call(this, id, ...args);
    engines.add(this);
    return active.run(counts, () => claim.call(this, id, ...args));
  });
  const executeSpy = vi.spyOn(TaskEngine.prototype, 'execute').mockImplementation(function (this: TaskEngine, attempt) {
    const counts = perTask.get(attempt.task.id);
    if (!counts) return execute.call(this, attempt);
    engines.add(this);
    return active.run(counts, () => execute.call(this, attempt));
  });
  const worker = createTaskWorkers(pool, workerConfig, workerMetrics);
  const scope = { userId, sessionId, traceId: randomUUID() };
  const average = async (metrics: ApplicationMetrics, stage: string) => {
    const histogram = (await metrics.registry.getMetricsAsJSON()).find(m => m.name === 'task_stage_duration_seconds');
    const values = histogram?.values.filter(v => v.labels.queue === 'indexing' && v.labels.stage === stage) ?? [];
    const size = values.find(v => 'metricName' in v && typeof v.metricName === 'string' && v.metricName.endsWith('_count'))?.value;
    const sum = values.find(v => 'metricName' in v && typeof v.metricName === 'string' && v.metricName.endsWith('_sum'))?.value;
    return size && sum !== undefined ? Math.round(1000_000 * sum / size) / 1000 : null;
  };
  try {
    await vi.waitFor(() => expect(worker.healthy()).toBe(true), { timeout: 5000 });
    const ids: string[] = [];
    for (let i = 0; i < tasksPerRun; i++) {
      const { task } = await service.create(scope, { workspaceId, text: content }, randomUUID());
      ids.push(task.taskId);
      perTask.set(task.taskId, observation());
    }
    const cpu = process.cpuUsage(), memory = process.memoryUsage().rss, start = performance.now();
    // The default suite shares PG with other integration fixtures. A clean
    // measurement run uses a single round and no unrelated Outbox entries.
    for (let rounds = 0; rounds < 8; rounds++) {
      await scheduler.tick();
      const pending = await root.query("SELECT 1 FROM task_outbox WHERE task_id=ANY($1::uuid[]) AND status='pending' LIMIT 1", [ids]);
      if (!pending.rowCount) break;
    }
    const rows = await vi.waitFor(async () => {
      const result = await root.query<{ digest: string; attempt_no: number }>(`SELECT r.digest,t.attempt_no FROM tasks t
        JOIN task_results r ON r.task_id=t.id AND r.id=t.result_id
        WHERE t.id=ANY($1::uuid[]) AND t.state='succeeded'`, [ids]);
      expect(result.rows).toHaveLength(tasksPerRun);
      return result.rows;
    }, { interval: 10, timeout: 10_000 });
    const elapsedMs = Math.round(performance.now() - start);
    const used = process.cpuUsage(cpu);
    expect(rows.every(row => row.digest === hash(content) && row.attempt_no === 1)).toBe(true);
    await expect(service.result(scope, ids[0]!)).resolves.toMatchObject({ digest: hash(content), byteCount: Buffer.byteLength(content) });
    const count = [...perTask.values()].reduce((total, value) => ({
      queries: total.queries + value.queries, writes: total.writes + value.writes, transactions: total.transactions + value.transactions,
    }), observation());
    expect(engines.size).toBe(1);
    expect(count.queries).toBeLessThanOrEqual(tasksPerRun * 18);
    expect(count.writes).toBeLessThanOrEqual(tasksPerRun * 9);
    expect(count.transactions).toBeLessThanOrEqual(tasksPerRun * 2);
    console.log(JSON.stringify({ experiment: 'worker-scheduler-ordinary', tasks: tasksPerRun, workers: 1,
      concurrency: worker.workers[0]?.concurrency, elapsedMs, tasksPerSecond: Math.round(tasksPerRun * 1000 / elapsedMs),
      perTask: { queries: count.queries / tasksPerRun, writes: count.writes / tasksPerRun, transactions: count.transactions / tasksPerRun },
      distinctTaskEngines: engines.size, peakWorkerConnections: pool.totalCount, cpuMs: Math.round((used.user + used.system) / 1000),
      rssDeltaKiB: Math.round((process.memoryUsage().rss - memory) / 1024),
      schedulerWaitMeanMs: await average(dispatchMetrics, 'outbox'), redisWaitMeanMs: await average(workerMetrics, 'redis_wait'),
      executionMeanMs: await average(workerMetrics, 'execution'),
    }));
  } finally {
    claimSpy.mockRestore();
    executeSpy.mockRestore();
    await Promise.all([worker.close(), publisher.close()]);
    await Promise.all([root.end(), api.end(), pool.end(), schedulerPool.end()]);
  }
}, 30_000);
