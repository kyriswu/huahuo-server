import { randomUUID } from 'node:crypto';
import { expect, it, vi } from 'vitest';
import { bindWorkerTasks, type BindWorkerTasks } from '../../src/apps/worker-task-bindings.js';
import { loadConfig } from '../../src/config/config.js';
import { migrate } from '../../src/db/migrate.js';
import { assertScope, transaction } from '../../src/modules/identity/store.js';
import { TaskEngine } from '../../src/modules/tasks/engine.js';
import { enqueueIntent, event, hash } from '../../src/modules/tasks/model.js';
import { QueuePublisher } from '../../src/modules/tasks/publisher.js';
import { assembleTaskWorkers } from '../../src/apps/worker-services.js';
import { createTaskScheduler } from '../../src/apps/task-workflows.js';
import { TaskService } from '../../src/modules/tasks/service.js';
import { poolFor } from '../../src/plugins/dependencies.js';
import { insertFixtureSession, insertFixtureUser } from './jwt-fixture.js';

const migrationUrl = process.env.TEST_DATABASE_MIGRATION_URL;
if (!migrationUrl || new URL(migrationUrl).hostname !== '127.0.0.1' ||
  !/^\/huahuo_test_[a-f0-9]+$/u.test(new URL(migrationUrl).pathname)) throw new Error('ISOLATED_TEST_DB_REQUIRED');

const kind = 'fixture.normalize-note';

it('binds a new workspace task once and uses standard delivery, retry, repair and recovery', async () => {
  const env = { ...process.env, APP_ENV: 'test', LOG_LEVEL: 'silent', APP_PUBLIC_BASE_URL: 'http://127.0.0.1:3000',
    APP_TOKEN_SECRET: 'worker-binding-fixture-'.repeat(3),
    REDIS_KEY_PREFIX: 'task-binding-' + randomUUID(), WORKER_QUEUES: 'indexing,generation' };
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
    await tx.query("INSERT INTO tasks(id,user_id,workspace_id,input_id,kind,queue,state,trace_id) VALUES($1,$2,$3,$4,$5,'indexing','queued',$6)",
      [id, userId, workspaceId, input, kind, scope.traceId]);
    await enqueueIntent(tx, id);
    await event(tx, id);
    return id;
  });
  const entered = new Map<string, number>();
  const bind = vi.fn<BindWorkerTasks>((workerPool, jobs) => {
    const registered = bindWorkerTasks(workerPool, jobs);
    return { ...registered, resolveTask: taskKind => taskKind === kind ? { run: async ({ task, attempt }) => {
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
    } } : registered.resolveTask(taskKind) };
  });
  const publisher = new QueuePublisher(config('scheduler'));
  const scheduler = createTaskScheduler(schedulerPool, publisher);
  const workerConfig = config('worker');
  const worker = assembleTaskWorkers(pool, workerConfig, { bind, rag: {
    async execute() { throw new Error('UNEXPECTED_RAG_TASK'); },
    async close() {},
  } });
  try {
    const lost = await accept('repair THREE '), expired = await accept('resume FOUR ');
    const misplaced = await publisher.queues.get('generation')!.add('execute', { taskId: lost }, { jobId: randomUUID() });
    await vi.waitFor(async () => expect(await misplaced.getState()).toBe('completed'), { timeout: 5000 });
    expect((await service.detail(scope, lost)).task).toMatchObject({ state: 'queued', attempt: 0 });
    expect(entered.has(lost)).toBe(false);
    // One queued job has aged past a successful delivery, but Redis has no job.
    const previous = (await root.query<{ id: string }>(`UPDATE task_outbox SET
      status='sent',sent_at=now()-interval '1 minute' WHERE task_id=$1 RETURNING id`, [lost])).rows[0]!;
    const staleEngine = new TaskEngine(pool), staleOwner = randomUUID();
    expect(await staleEngine.claim(expired, staleOwner, 'indexing')).toMatchObject({ attempt: 1 });
    await root.query("UPDATE tasks SET lease_until=now()-interval '1 minute' WHERE id=$1", [expired]);
    expect((await scheduler.recover()).recovered).toBeGreaterThanOrEqual(1);
    const repaired = await vi.waitFor(async () => {
      const pending = await root.query("SELECT task_id,id FROM task_outbox WHERE task_id=ANY($1) AND status='pending'", [[lost, expired]]);
      if (pending.rows.length < 2) await scheduler.recover();
      expect(pending.rows).toHaveLength(2);
      return pending;
    }, { timeout: 5000 });
    expect(repaired.rows.find(row => row.task_id === lost)?.id).toBe(previous.id);
    const immediate = await accept('ONE'), retry = await accept('retry TWO ');
    await root.query("UPDATE task_outbox SET available_at='1900-01-01' WHERE task_id=ANY($1::uuid[])",
      [[lost, expired, immediate, retry]]);
    await scheduler.dispatch();
    await vi.waitFor(async () => {
      expect((await service.detail(scope, immediate)).task.state).toBe('succeeded');
      expect((await service.detail(scope, lost)).task).toMatchObject({ state: 'succeeded', attempt: 1 });
      expect((await service.detail(scope, expired)).task).toMatchObject({ state: 'succeeded', attempt: 2 });
      expect((await service.detail(scope, retry)).task).toMatchObject({ state: 'retry_scheduled', attempt: 1 });
    }, { timeout: 5000 });
    await vi.waitFor(async () => {
      await scheduler.dispatch();
      expect((await service.detail(scope, retry)).task).toMatchObject({ state: 'succeeded', attempt: 2 });
    }, { timeout: 5500, interval: 100 });
    const duplicate = await publisher.queues.get('indexing')!.add('execute', { taskId: retry }, { jobId: randomUUID() });
    await vi.waitFor(async () => expect(await duplicate.getState()).toBe('completed'), { timeout: 5000 });
    expect(bind).toHaveBeenCalledTimes(1);
    expect(entered).toEqual(new Map([[immediate, 1], [retry, 2], [lost, 1], [expired, 1]]));
    await expect(service.result(scope, lost)).resolves.toMatchObject({ digest: hash('repair three') });
    await expect(service.result(scope, expired)).resolves.toMatchObject({ digest: hash('resume four') });
    const attempts = await root.query('SELECT owner,state,attempt_no FROM task_attempts WHERE task_id=$1 ORDER BY attempt_no', [expired]);
    expect(attempts.rows).toEqual([
      { owner: staleOwner, state: 'abandoned', attempt_no: 1 },
      { owner: workerConfig.instanceId, state: 'succeeded', attempt_no: 2 },
    ]);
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
