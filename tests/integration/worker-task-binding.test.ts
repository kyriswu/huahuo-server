import { randomUUID } from 'node:crypto';
import { expect, it, vi } from 'vitest';
import { workerTaskBindings, type BindWorkerTasks } from '../../src/apps/worker-task-bindings.js';
import { loadConfig } from '../../src/config/config.js';
import { migrate } from '../../src/db/migrate.js';
import { assertScope, transaction } from '../../src/modules/identity/store.js';
import { enqueueIntent, event, hash } from '../../src/modules/tasks/model.js';
import { QueuePublisher } from '../../src/modules/tasks/publisher.js';
import { TaskWorkers } from '../../src/modules/tasks/queue.js';
import { TaskScheduler } from '../../src/modules/tasks/scheduler.js';
import { TaskService } from '../../src/modules/tasks/service.js';
import { poolFor } from '../../src/plugins/dependencies.js';
import { insertFixtureSession, insertFixtureUser } from './jwt-fixture.js';

const migrationUrl = process.env.TEST_DATABASE_MIGRATION_URL;
if (!migrationUrl || new URL(migrationUrl).hostname !== '127.0.0.1' ||
  !/^\/huahuo_test_[a-f0-9]+$/u.test(new URL(migrationUrl).pathname)) throw new Error('ISOLATED_TEST_DB_REQUIRED');

const kind = 'fixture.normalize-note';

it('binds a new workspace task once and uses the standard delivery, retry and result paths', async () => {
  const env = { ...process.env, APP_ENV: 'test', LOG_LEVEL: 'silent', APP_PUBLIC_BASE_URL: 'http://127.0.0.1:3000',
    APP_TOKEN_SECRET: 'worker-binding-fixture-'.repeat(3),
    REDIS_KEY_PREFIX: 'task-binding-' + randomUUID(), WORKER_QUEUES: 'content' };
  const config = (role: 'api-server' | 'worker' | 'scheduler') => loadConfig(role,
    { ...env, DATABASE_URL: process.env[`TEST_DATABASE_${role === 'api-server' ? 'API' : role.toUpperCase()}_URL`] });
  const migrateConfig = loadConfig('migrate', { DATABASE_URL: migrationUrl });
  await migrate(migrateConfig);
  const root = poolFor(migrateConfig), api = poolFor(config('api-server'));
  const pool = poolFor(config('worker')), schedulerPool = poolFor(config('scheduler'));
  const userId = await insertFixtureUser(root), workspaceId = randomUUID(), sessionId = randomUUID();
  await insertFixtureSession(root, userId, sessionId);
  await root.query("INSERT INTO workspaces(id,user_id,display_name,bootstrap_receipt_id) VALUES ($1,$2,'new-task fixture',$3)",
    [workspaceId, userId, randomUUID()]);
  const scope = { userId, sessionId, traceId: randomUUID() };
  const service = new TaskService(api, env.APP_TOKEN_SECRET);
  const accept = (body: string) => transaction(api, async tx => {
    await assertScope(tx, scope);
    const workspace = await tx.query("SELECT id FROM workspaces WHERE id=$1 AND user_id=$2 AND state='ready' FOR SHARE", [workspaceId, userId]);
    if (!workspace.rowCount) throw new Error('FIXTURE_WORKSPACE_REQUIRED');
    const id = randomUUID(), input = randomUUID();
    await tx.query('INSERT INTO task_inputs(id,user_id,workspace_id,body) VALUES($1,$2,$3,$4)', [input, userId, workspaceId, body]);
    await tx.query("INSERT INTO tasks(id,user_id,workspace_id,input_id,kind,queue,state,trace_id) VALUES($1,$2,$3,$4,$5,'content','queued',$6)",
      [id, userId, workspaceId, input, kind, scope.traceId]);
    await enqueueIntent(tx, id);
    await event(tx, id);
    return id;
  });
  const entered = new Map<string, number>();
  const bind = vi.fn<BindWorkerTasks>((workerPool, jobs) => {
    const registered = workerTaskBindings(workerPool, jobs);
    return taskKind => taskKind === kind ? async ({ task, attempt }) => {
      entered.set(task.id, (entered.get(task.id) ?? 0) + 1);
      const { rows: [input] } = await workerPool.query<{ body: string }>(
        'SELECT body FROM task_inputs WHERE id=$1 AND user_id=$2 AND workspace_id=$3',
        [task.input_id, task.user_id, task.workspace_id]);
      if (!input) throw new Error('FIXTURE_INPUT_MISSING');
      if (input.body.startsWith('retry') && attempt === 1) {
        throw Object.assign(new Error('temporary fixture error'), { code: 'FIXTURE_TEMPORARY', retryable: true });
      }
      const result = input.body.trim().toLowerCase();
      return { digest: hash(result), bytes: Buffer.byteLength(result) };
    } : registered(taskKind);
  });
  const publisher = new QueuePublisher(config('scheduler'));
  const scheduler = new TaskScheduler(schedulerPool, publisher);
  const worker = new TaskWorkers(pool, config('worker'), {
    async execute() { throw new Error('UNEXPECTED_RAG_TASK'); },
    async close() {},
  }, bind);
  try {
    const immediate = await accept('ONE'), retry = await accept('retry TWO ');
    await scheduler.dispatch();
    await vi.waitFor(async () => {
      expect((await service.detail(scope, immediate)).task.state).toBe('succeeded');
      expect((await service.detail(scope, retry)).task).toMatchObject({ state: 'retry_scheduled', attempt: 1 });
    }, { timeout: 5000 });
    await vi.waitFor(async () => {
      await scheduler.dispatch();
      expect((await service.detail(scope, retry)).task).toMatchObject({ state: 'succeeded', attempt: 2 });
    }, { timeout: 5500, interval: 100 });
    const duplicate = await publisher.queues.get('content')!.add('execute', { taskId: retry }, { jobId: randomUUID() });
    await vi.waitFor(async () => expect(await duplicate.getState()).toBe('completed'), { timeout: 5000 });
    expect(bind).toHaveBeenCalledTimes(1);
    expect(entered).toEqual(new Map([[immediate, 1], [retry, 2]]));
    await expect(service.result(scope, immediate)).resolves.toMatchObject({ digest: hash('one'), byteCount: 3 });
    await expect(service.result(scope, retry)).resolves.toMatchObject({ digest: hash('retry two'), byteCount: 9 });
    const result = await root.query('SELECT task_id,attempt_no FROM task_results WHERE task_id=ANY($1::uuid[])', [[immediate, retry]]);
    expect(result.rows).toHaveLength(2);
    expect(result.rows).toContainEqual({ task_id: retry, attempt_no: 2 });
    const events = await root.query('SELECT state FROM task_events WHERE task_id=$1 ORDER BY sequence', [retry]);
    expect(events.rows.map(row => row.state)).toEqual(['queued', 'running', 'retry_scheduled', 'running', 'succeeded']);
  } finally {
    await Promise.all([worker.close(), publisher.close()]);
    await Promise.all([root.end(), api.end(), pool.end(), schedulerPool.end()]);
  }
}, 30_000);
