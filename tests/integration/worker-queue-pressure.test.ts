import { randomUUID } from 'node:crypto';
import { expect, it, vi } from 'vitest';
import { assembleTaskWorkers } from '../../src/apps/worker-services.js';
import { bindWorkerTasks } from '../../src/apps/worker-task-bindings.js';
import { createTaskScheduler } from '../../src/apps/task-workflows.js';
import { migrate } from '../../src/db/migrate.js';
import { type QueueName } from '../../src/modules/tasks/model.js';
import { QueuePublisher } from '../../src/modules/tasks/publisher.js';
import { poolFor } from '../../src/plugins/dependencies.js';
import { loadTestConfig } from '../sms-fixture.js';
import { insertFixtureUser } from './jwt-fixture.js';

async function fixture() {
  const url = process.env.TEST_DATABASE_MIGRATION_URL;
  if (!url || new URL(url).hostname !== '127.0.0.1' || !/^\/huahuo_test_[a-f0-9]{32}$/u.test(new URL(url).pathname))
    throw new Error('ISOLATED_TEST_DATABASE_REQUIRED');
  const namespace = 'queue-pressure-' + randomUUID();
  const workerConfig = loadTestConfig('worker', { ...process.env, DATABASE_URL:process.env.TEST_DATABASE_WORKER_URL, REDIS_KEY_PREFIX:namespace });
  const schedulerConfig = loadTestConfig('scheduler', { ...process.env, DATABASE_URL:process.env.TEST_DATABASE_SCHEDULER_URL, REDIS_KEY_PREFIX:namespace });
  const ownerConfig = loadTestConfig('migrate', { ...process.env, DATABASE_URL:url });
  await migrate(ownerConfig);
  const root=poolFor(ownerConfig),workerPool=poolFor(workerConfig),schedulerPool=poolFor(schedulerConfig);
  const publisher=new QueuePublisher(schedulerConfig),scheduler=createTaskScheduler(schedulerPool,publisher);
  const userId=await insertFixtureUser(root),workspaceId=randomUUID();
  await root.query("INSERT INTO workspaces(id,user_id,display_name,bootstrap_receipt_id) VALUES($1,$2,'queue isolation',$3)",
    [workspaceId,userId,randomUUID()]);

  async function accept(queues:QueueName[], when='1800-01-01') {
    const result=await root.query<{id:string}>(`WITH queued AS (
      INSERT INTO tasks(id,user_id,workspace_id,kind,queue,state,trace_id,available_at)
      SELECT gen_random_uuid(),$1,$2,'fixture.queue-pressure',queue,'queued',$4,$5
      FROM unnest($3::text[]) queue RETURNING id,available_at
    ) INSERT INTO task_outbox(id,task_id,available_at) SELECT gen_random_uuid(),id,available_at FROM queued RETURNING task_id AS id`,
    [userId,workspaceId,queues,namespace,when]);
    return result.rows.map(row=>row.id);
  }
  async function close(){
    await root.query(`WITH matching AS (SELECT id FROM tasks WHERE user_id=$1 AND trace_id=$2),
      outs AS (DELETE FROM task_outbox WHERE task_id IN (SELECT id FROM matching)),
      events AS (DELETE FROM task_events WHERE task_id IN (SELECT id FROM matching)),
      results AS (DELETE FROM task_results WHERE task_id IN (SELECT id FROM matching)),
      attempts AS (DELETE FROM task_attempts WHERE task_id IN (SELECT id FROM matching))
      DELETE FROM tasks WHERE id IN (SELECT id FROM matching)`,[userId,namespace]);
    await Promise.all([publisher.close(),root.end(),workerPool.end(),schedulerPool.end()]);
  }
  return {root,workerPool,workerConfig,publisher,scheduler,accept,close};
}

it('starts other service queues while one Worker has a large indexing backlog',async()=>{
  const f=await fixture();
  let release!:()=>void;
  const hold=new Promise<void>(resolve=>{release=resolve;});
  const started=new Set<string>();
  const worker=assembleTaskWorkers(f.workerPool,f.workerConfig,{
    rag:{ execute:async()=>{throw new Error('UNEXPECTED_RAG_JOB');},close:async()=>{} },
    bind(pool,jobs){
      const binding=bindWorkerTasks(pool,jobs);
      return {...binding,resolveTask(kind){
        if(kind!=='fixture.queue-pressure')return binding.resolveTask(kind);
        return {run:async ({task})=>{
          started.add(task.id);
          if(task.queue==='indexing')await hold;
          return {digest:'queue-pressure',bytes:0};
        }};
      }};
    },
  });
  try {
    await vi.waitFor(()=>expect(worker.healthy()).toBe(true),{timeout:5000});
    const backlog=await f.accept(Array<QueueName>(100).fill('indexing'));
    // Publish the backlog directly to distinguish waiting in Redis from waiting for dispatch.
    for(const id of backlog)await f.publisher.queues.get('indexing')!.add('execute',{taskId:id});
    const slots=worker.workers.find(queue=>queue.name==='indexing')!.concurrency;
    await vi.waitFor(()=>expect(started.size).toBe(slots));
    const names=['transcription','extraction','generation','maintenance'] as const;
    const probes=await f.accept([...names]);
    await Promise.all(probes.map((taskId,i)=>f.publisher.queues.get(names[i]!)!.add('execute',{taskId})));
    await vi.waitFor(async()=>{
      const {rows}=await f.root.query('SELECT state FROM tasks WHERE id=ANY($1::uuid[])',[probes]);
      expect(rows).toEqual(probes.map(()=>({state:'succeeded'})));
    });
    expect(backlog.filter(id=>started.has(id)).length).toBe(slots);
    expect(await f.publisher.queues.get('indexing')!.getWaitingCount()).toBe(100-slots);
    release();
    await vi.waitFor(async()=>{
      const {rows:[row]}=await f.root.query("SELECT count(*)::int AS n FROM task_results WHERE task_id=ANY($1::uuid[])",[backlog]);
      expect(row.n).toBe(100);
    },{timeout:10000});
  }finally{release();await worker.close();await f.close();}
},25000);

it.each([100,1000])('dispatches service probes in the same sweep with %i earlier indexing intents',async size=>{
  const f=await fixture();
  try{
    await f.accept(Array<QueueName>(size).fill('indexing'));
    const probes=await f.accept(['extraction','transcription'],'1800-01-02');
    await f.scheduler.tick();
    const {rows}=await f.root.query("SELECT status FROM task_outbox WHERE task_id=ANY($1::uuid[])",[probes]);
    console.log(JSON.stringify({case:'outbox-mixed-sweep',size,status:rows.map(row=>row.status)}));
    expect(rows).toEqual(probes.map(()=>({status:'sent'})));
  }finally{await f.close();}
},20000);
