import { graphVectorFixture } from '../support/graph-vector-fixture.js';
import { randomUUID } from 'node:crypto';
import { spawn } from 'node:child_process';
import { createServer } from 'node:net';
import { readFile } from 'node:fs/promises';
import { setTimeout as sleep } from 'node:timers/promises';
import { Queue } from 'bullmq';
import { afterAll, afterEach, beforeAll, beforeEach, expect, it, vi } from 'vitest';
import { loadTestConfig } from '../sms-fixture.js';
import { insertFixtureSession, insertFixtureUser, testJwtEnv } from './jwt-fixture.js';
import { poolFor } from '../../src/plugins/dependencies.js';
import { isolatedDatabaseFixture } from '../support/isolated-database.js';
import { TaskService } from '../../src/modules/tasks/service.js';
import { BillingService } from '../../src/modules/billing/service.js';
import { QueuePublisher } from '../../src/modules/tasks/publisher.js';
import { createTaskScheduler } from '../../src/apps/task-workflows.js';
import type { Delivery } from '../../src/modules/tasks/scheduler.js';
import { TaskEngine } from '../../src/modules/tasks/engine.js';
import { bindWorkerTasks } from '../../src/apps/worker-task-bindings.js';
import { finalizeBusinessFailureTx,finalizeBusinessSuccessTx } from '../../src/modules/tasks/business-finalization.js';
import { hash } from '../../src/modules/tasks/model.js';
import { createJevClient } from '../../src/lib/jev/index.js';
import { createGraphReviewer } from '../../src/modules/asset-graph/jev-selector.js';
import { GraphProcessor } from '../../src/modules/asset-graph/processor.js';
import type { graphGenerator } from '../../src/modules/asset-graph/matcher.js';

const databases = isolatedDatabaseFixture('queue');
const redisUrl = new URL(process.env.REDIS_QUEUE_URL!);
if (redisUrl.hostname !== '127.0.0.1' || redisUrl.pathname !== '/15') throw Error('EPHEMERAL_ONLY');
let database: ReturnType<typeof databases.open>;
const env = {
  ...testJwtEnv, APP_ENV: 'test', BILLING_MODE: 'development', LOG_LEVEL: 'silent',
  APP_PUBLIC_BASE_URL: 'http://127.0.0.1:3000', APP_TOKEN_SECRET: 'review-test-only-'.repeat(4),
  REDIS_QUEUE_URL: redisUrl.href, REDIS_CACHE_URL: process.env.REDIS_CACHE_URL, REDIS_KEY_PREFIX: '',
  WORKER_QUEUES: 'generation', SCHEDULER_INTERVAL_MS: '100', TASK_REDELIVERY_MS: '1000',
  RAG_PROVIDER_MODE: 'disabled', RAG_RERANK_PROVIDER: 'disabled', PROCESSING_NODES_CLOUD_CONTROL_ENABLED: 'false',
  METRICS_ENABLED: 'false', ASSET_GRAPH_ENABLED: 'true', ASSET_GRAPH_COMPUTE: 'true',
  ASSET_GRAPH_REVIEW_PROVIDER: 'deepseek', ASSET_GRAPH_CONCURRENCY: '500',
};
const cfg = (role: 'migrate'|'api-server'|'worker'|'scheduler') => loadTestConfig(role, {...env,
  DATABASE_URL:database.url(({migrate:'MIGRATION','api-server':'API',worker:'WORKER',scheduler:'SCHEDULER'} as const)[role])});
let root:ReturnType<typeof poolFor>, api:ReturnType<typeof poolFor>, worker:ReturnType<typeof poolFor>, sched:ReturnType<typeof poolFor>;
let service:TaskService, engine:TaskEngine, publisher:QueuePublisher, scheduler:ReturnType<typeof createTaskScheduler>;
beforeAll(() => databases.prepare(), 30_000);
beforeEach(async () => {
  database = databases.open();
  env.REDIS_KEY_PREFIX = 'task-invariants-' + randomUUID();
  root = poolFor(cfg('migrate'));
  api = poolFor(cfg('api-server'));
  worker = poolFor(cfg('worker'));
  sched = poolFor(cfg('scheduler'));
  service = new TaskService(api,env.APP_TOKEN_SECRET,new BillingService(api,cfg('api-server')));
  engine = new TaskEngine(worker,60_000,{...bindWorkerTasks(worker,{}),
    billing:new BillingService(worker,cfg('worker')),
    finalizeSuccess:finalizeBusinessSuccessTx,finalizeFailure:finalizeBusinessFailureTx});
  publisher = new QueuePublisher(cfg('scheduler'));
  scheduler = createTaskScheduler(sched,publisher);
  await publisher.queues.get('maintenance')!.waitUntilReady();
}, 15_000);
afterEach(async () => {
  try {
    await publisher?.close();
  } finally {
    try { await Promise.all([root?.end(),api?.end(),worker?.end(),sched?.end()]); }
    finally { database?.close(); }
  }
}, 20_000);
afterAll(() => databases.close(), 15_000);

async function reconcile() {
  const connection=await root.connect();
  try {
    const sql=await readFile(new URL('../../scripts/queue-reconciliation.sql',import.meta.url),'utf8');
    const results=await connection.query(sql) as unknown as
      {command:string;rows:{signal:string;n:string}[]}[];
    const rows=results.find(result=>result.command==='SELECT')?.rows;
    if (!rows) throw new Error('RECONCILIATION_RESULT_REQUIRED');
    return Object.fromEntries(rows.map(row=>[row.signal,Number(row.n)]));
  } finally { connection.release(true); }
}

async function account(){
  const userId=await insertFixtureUser(root),sessionId=randomUUID(),workspaceId=randomUUID();
  await insertFixtureSession(root,userId,sessionId);
  await root.query("INSERT INTO workspaces(id,user_id,display_name,is_default,bootstrap_receipt_id) VALUES($1,$2,'audit',true,$3)",[workspaceId,userId,randomUUID()]);
  return {workspaceId,scope:{userId,sessionId,traceId:randomUUID()}};
}
async function create(){
  const u=await account(),text=randomUUID();
  const {task}=await service.create(u.scope,{workspaceId:u.workspaceId,text},randomUUID());
  return {...u,id:task.taskId,text};
}
async function state(id:string){
  return (await root.query(`SELECT t.state,t.version,t.lease_until>clock_timestamp() AS live,
  a.state AS attempt,r.status AS reservation,(SELECT count(*)::int FROM task_results WHERE task_id=t.id) AS results,
  (SELECT count(*)::int FROM credit_ledger_entries WHERE reservation_id=t.reservation_id AND entry_type='release') AS releases
  FROM tasks t LEFT JOIN task_attempts a ON a.task_id=t.id AND a.attempt_no=t.attempt_no
  LEFT JOIN credit_reservations r ON r.reservation_id=t.reservation_id WHERE t.id=$1`,[id])).rows[0];
}
async function start(role:'scheduler'|'worker'){
  const listener=createServer();
  await new Promise<void>(r=>listener.listen(0,'127.0.0.1',r));
  const addr=listener.address(); if(!addr||typeof addr==='string')throw Error('NO_LOOPBACK');
  const port=addr.port;
  await new Promise<void>(r=>listener.close(()=>r()));
  const host=Object.fromEntries(['PATH','HOME','TMPDIR','TMP','TEMP','LANG','TZ','VOLTA_HOME'].map(k=>[k,process.env[k]]));
  const child=spawn(process.execPath,['--import','tsx','src/entrypoints/'+role+'.ts'],{
    env:{...host,...env,HOST:'127.0.0.1',PORT:String(port),DATABASE_URL:cfg(role).databaseUrl},stdio:['ignore','ignore','inherit']});
  const done=new Promise(r=>child.once('exit',r));
  async function ready(){ const response=await fetch('http://127.0.0.1:'+port+'/health/ready',{signal:AbortSignal.timeout(1000)});
    await response.body?.cancel(); return response.status; }
  async function stop(){if(child.exitCode===null&&child.signalCode===null)child.kill('SIGTERM'); const timer=setTimeout(()=>child.kill('SIGKILL'),7000);
    try{await done;}finally{clearTimeout(timer);}}
  try{await vi.waitFor(async()=>expect(await ready()).toBe(200),{timeout:12000,interval:100});}
  catch(e){await stop();throw e;}
  return {ready,stop,drain:()=>child.kill('SIGUSR2')};
}
// A deliberately obsolete source exercises durable claim and settlement without invoking a model.
async function graphEvent(){
  const userId=await insertFixtureUser(root),id=randomUUID();
  await root.query(`INSERT INTO content_events(event_id,user_id,cursor,operation_id,object_kind,object_id,change_type,graph_source,graph_due_at)
  VALUES($1,$2,1,gen_random_uuid(),'asset',gen_random_uuid(),'updated',$3,clock_timestamp())`,
  [id,userId,JSON.stringify({part:'raw',session:randomUUID(),method:'bearer',version:randomUUID()})]);
  return async()=>(await root.query('SELECT graph_outcome FROM content_events WHERE event_id=$1',[id])).rows[0].graph_outcome;
}
async function graphAsset(userId:string,cursor:number,body:string){
  const event=randomUUID(),asset=randomUUID(),version=randomUUID();
  await root.query("INSERT INTO content_assets(content_asset_id,user_id,title,content_asset_revision_id,etag,asset_kind) VALUES($1,$2,'test',$1,'test','image')",[asset,userId]);
  await root.query(`INSERT INTO content_asset_parts(part_revision_id,content_asset_id,part,revision,content_markdown,content_sha256)
    VALUES($1,$2,'raw',1,$3,$4)`,[version,asset,body,hash(body)]);
  await root.query(`INSERT INTO content_events(event_id,user_id,cursor,operation_id,object_kind,object_id,change_type,graph_source,graph_due_at)
    VALUES($1,$2,$3,gen_random_uuid(),'asset',$4,'updated',$5,'2000-01-01')`,
    [event,userId,cursor,asset,JSON.stringify({part:'raw',session:randomUUID(),method:'bearer',version})]);
  return {event,asset,version};
}
it('periodic registrations recover when Redis loses them, while owner processes remain alive',async()=>{
  const graph=new Queue('asset-graph',{connection:publisher.connection,prefix:env.REDIS_KEY_PREFIX});
  const maintenance=publisher.queues.get('maintenance')!;
  const key='tasks.concurrency.assetGraph';
  const {rows:[previous]}=await root.query('SELECT "values" ? $1 AS present,"values"->$1 AS value FROM runtime_configuration WHERE singleton=true',[key]);
  const proc=await start('scheduler');
  try{
    const w=await start('worker');
    try{
      const counts=async()=>[await graph.getJobSchedulersCount(),await maintenance.getJobSchedulersCount()];
      await vi.waitFor(async()=>expect(await counts()).toEqual([1,1]),{timeout:8000});
      expect(await graph.getGlobalConcurrency()).toBe(500);
      expect((await graph.getJobScheduler('a'))?.name).toBe('dispatch');
      const control=await graphEvent();
      await vi.waitFor(async()=>expect(await control()).toBe('superseded'),{timeout:7500});
      expect(await graph.removeJobScheduler('a')).toBe(true);
      expect(await maintenance.removeJobScheduler('link-provider-health')).toBe(true);
      await root.query('UPDATE runtime_configuration SET "values"=jsonb_set("values",ARRAY[$1],to_jsonb($2::int)),revision=revision+1 WHERE singleton=true',[key,4]);
      await sleep(550);
      const next=await graphEvent();
      const ordinary=await create();
      await sleep(16500);
      const observed={counts:await counts(),concurrency:await graph.getGlobalConcurrency(),graph:await next(),scheduler:await proc.ready(),worker:await w.ready(),
        ordinary:(await root.query('SELECT status FROM task_outbox WHERE task_id=$1',[ordinary.id])).rows[0].status};

      expect(observed).toMatchObject({counts:[1,1],concurrency:4,graph:'superseded',ordinary:'sent',scheduler:200,worker:200});
    }finally{await w.stop();}
  }finally{
    await proc.stop();await graph.close();
    if(previous.present)await root.query('UPDATE runtime_configuration SET "values"=jsonb_set("values",ARRAY[$1],$2::jsonb),revision=revision+1 WHERE singleton=true',[key,JSON.stringify(previous.value)]);
    else await root.query('UPDATE runtime_configuration SET "values"="values"-$1,revision=revision+1 WHERE singleton=true',[key]);
  }
},57000);
it('worker paused by SIGUSR2 must not claim a new graph event',async()=>{
  const w=await start('worker');
  try{
    const control=await graphEvent();
    await vi.waitFor(async()=>expect(await control()).toBe('superseded'),{timeout:9000});
    w.drain();
    await vi.waitFor(async()=>expect(await w.ready()).toBe(503),{timeout:3000});
    await sleep(250);
    const next=await graphEvent();
    await sleep(4100);
    const observed={ready:await w.ready(),outcome:await next()};
    expect(observed).toEqual({ready:503,outcome:null});
  }finally{await w.stop();}
},32000);

it('two distinct cancellation keys must retain a live reservation until lease recovery',async()=>{
  const f=await create(),owner=randomUUID();
  // Wait for a live lease before testing cancellation.
  const a=await vi.waitFor(async()=>{
    const attempt=await engine.claim(f.id,owner,'indexing');
    expect(attempt).not.toBeNull();
    return attempt!;
  },{timeout:2000,interval:25});
  const key=randomUUID();
  const one=await service.mutate(f.scope,f.id,'cancel',key,{});
  expect(await service.mutate(f.scope,f.id,'cancel',key,{})).toEqual(one);
  const first=await state(f.id);
  await service.mutate(f.scope,f.id,'cancel',randomUUID(),{});
  const second=await state(f.id);
  expect(await engine.finish(a,hash(f.text),36)).toBe(false);
  await root.query("UPDATE tasks SET lease_until=now()-interval '10 seconds' WHERE id=$1 AND lease_until IS NOT NULL",[f.id]);
  await scheduler.recover();
  const after=await state(f.id);

  expect(first).toMatchObject({state:'cancel_requested',live:true,reservation:'reserved'});
  expect.soft(second).toEqual(first);
  expect(after).toMatchObject({state:'cancelled',attempt:'abandoned',reservation:'released',releases:1,results:0});
  expect((await reconcile()).terminal_with_running_attempt).toBe(0);
});
it('a task cannot commit a different task’s reservation when associations are inconsistent',async()=>{
  const a=await create(),b=await create();
  const attempt=(await engine.claim(a.id,randomUUID(),'indexing'))!;
  // Fault injection via the isolated fixture owner. Neither normal submission nor an API caller sets this association.
  const {rows:[{reservation_id:foreign}]}=await root.query('SELECT reservation_id FROM tasks WHERE id=$1',[b.id]);
  await root.query('UPDATE tasks SET reservation_id=NULL WHERE id=$1',[b.id]);
  await root.query('UPDATE tasks SET reservation_id=$2 WHERE id=$1',[a.id,foreign]);
  let outcome:unknown;
  try{outcome=await engine.finish(attempt,hash(a.text),36);}catch(err){outcome=(err as {code?:string}).code;}
  const observed=await state(a.id);

  expect(outcome).toBe('TASK_RESERVATION_MISMATCH');
  expect(observed).toMatchObject({state:'running',reservation:'reserved',results:0});
  expect(await reconcile()).toMatchObject({task_reservation_mismatch:1,unattached_task_reservation:2});
});
it('partial lot data must not be recorded as fully settled',async()=>{
  const f=await create(), a=(await engine.claim(f.id,randomUUID(),'indexing'))!;
  await root.query('DELETE FROM credit_reservation_lots WHERE reservation_id=(SELECT reservation_id FROM tasks WHERE id=$1)',[f.id]);
  let outcome:unknown;
  try{outcome=await engine.finish(a,hash(f.text),36);}catch(err){outcome=(err as {code?:string}).code;}
  const observed=await state(f.id);
  const lots=(await root.query("SELECT sum(reserved_credits) AS reserved,sum(settled_credits) AS settled FROM credit_lots WHERE user_id=$1",[f.scope.userId])).rows[0];

  expect(outcome).toBe('RESERVATION_LOT_CONFLICT');
  expect.soft(lots).toEqual({reserved:'1',settled:'0'});
  expect(observed).toMatchObject({state:'running',reservation:'reserved',results:0});
  expect(await reconcile()).toMatchObject({reservation_lot_mismatch:1,reserved_lot_balance_mismatch:1});
});
it('one-connection API pool can accept a billed demo task',async()=>{
  const u=await account(), pool=poolFor({...cfg('api-server'),poolMax:1});
  try{
    const single=new TaskService(pool,env.APP_TOKEN_SECRET,new BillingService(pool,cfg('api-server')));
    await expect(single.create(u.scope,{workspaceId:u.workspaceId,text:'x'},randomUUID()))
      .resolves.toMatchObject({task:{state:'queued'}});
  }finally{await pool.end();}
},6500);
it('an old locked sent row must not block an unrelated new delivery',async()=>{
  const old=await create(),fresh=await create();
  // Block only the historical outbox row, leaving both tasks unlocked.
  await root.query("UPDATE task_outbox SET status='sent',sent_at=now()-interval '2 minutes' WHERE task_id=$1",[old.id]);
  await root.query("UPDATE task_outbox SET available_at='2001-01-01' WHERE task_id=$1",[fresh.id]);
  const small=poolFor({...cfg('scheduler'),statementTimeout:350});
  const s=createTaskScheduler(small,publisher);
  const lock=await api.connect();
  let code='OK',status;
  try{
    await lock.query('BEGIN');
    await lock.query('SELECT id FROM task_outbox WHERE task_id=$1 FOR UPDATE',[old.id]);
    try{await s.tick();}catch(err){code=String((err as {code:string}).code);}
    status=(await root.query('SELECT status FROM task_outbox WHERE task_id=$1',[fresh.id])).rows[0].status;
  }finally{await lock.query('ROLLBACK');lock.release();await small.end();}
  await scheduler.tick();
  const unlocked=(await root.query('SELECT status FROM task_outbox WHERE task_id=$1',[fresh.id])).rows[0].status;
  const original=(await root.query('SELECT status,attempts FROM task_outbox WHERE task_id=$1',[old.id])).rows;

  expect.soft(original).toEqual([{status:'sent',attempts:1}]);
  expect({code,status,unlocked}).toEqual({code:'OK',status:'sent',unlocked:'sent'});
});
it('does not let several unavailable queues consume the healthy queues’ dispatch budget',async()=>{
  const f=await create();
  const {scope,workspaceId}=await account();
  await root.query(`WITH jobs AS (INSERT INTO tasks(id,user_id,workspace_id,kind,queue,state,trace_id,available_at)
   SELECT gen_random_uuid(),$1,$2,'fixture.pressure',queue,'queued',$3,'1900-01-01'
   FROM unnest(ARRAY['maintenance','extraction','maintenance','extraction']) q(queue) RETURNING id)
   INSERT INTO task_outbox(id,task_id,available_at) SELECT gen_random_uuid(),id,'1999-01-01' FROM jobs`,
   [scope.userId,workspaceId,scope.traceId]);
  await root.query("UPDATE task_outbox SET available_at='2000-01-01' WHERE task_id=$1",[f.id]);
  const errors:string[]=[];
  const throwing=createTaskScheduler(sched,{
    async publish(d) {
      if (d.queue==='maintenance'||d.queue==='extraction') {
        errors.push(d.queue);
        throw Error('QUEUE_JOB_UNAVAILABLE');
      }
      await publisher.publish(d);
    },
  });
  await throwing.tick();
  expect((await root.query('SELECT status FROM task_outbox WHERE task_id=$1',[f.id])).rows[0].status).toBe('sent');
  expect(errors.sort()).toEqual(['extraction','maintenance']);
  expect((await root.query(`SELECT count(*)::int AS n FROM task_outbox o JOIN tasks t ON t.id=o.task_id
    WHERE t.trace_id=$1 AND o.status='pending' AND o.attempts=1`,[scope.traceId])).rows[0].n).toBe(2);
});

it('a full older page of unconsumed deliveries must not starve repair of another queue',async()=>{
  const {scope,workspaceId}=await account();
  const items=await root.query(`WITH batch AS (
    INSERT INTO tasks(id,user_id,workspace_id,kind,queue,state,trace_id,available_at,created_at)
    SELECT gen_random_uuid(),$1,$2,'fixture.pressure',CASE WHEN n<=50 THEN 'indexing' ELSE 'generation' END,
      'queued',$3,now()-interval '2 minutes',timestamptz '2000-01-01'+n*interval '1 second'
    FROM generate_series(1,51) AS n RETURNING id,queue
  ), sent AS (INSERT INTO task_outbox(id,task_id,status,available_at,sent_at,attempts)
    SELECT gen_random_uuid(),id,'sent',now()-interval '2 minutes',now()-interval '1 minute',1 FROM batch RETURNING id,task_id)
    SELECT sent.id,sent.task_id,batch.queue FROM sent JOIN batch ON batch.id=sent.task_id`,
    [scope.userId,workspaceId,scope.traceId]);
  const target=items.rows.find(row=>row.queue==='generation');
  const old=items.rows.filter(row=>row.queue==='indexing');
  // The first 50 jobs still exist in Redis, the 51st is acknowledged in PG but lost from Redis.
  for(const row of old)await publisher.publish(row);
  const s=createTaskScheduler(sched,publisher,randomUUID(),1000);
  const q=publisher.queues.get('generation')!;
  const rounds=[];
  for(let i=0;i<3;i++){
    await s.tick();
    const counts=(await root.query(`SELECT t.queue,min(o.attempts) AS min,max(o.attempts) AS max
      FROM tasks t JOIN task_outbox o ON t.id=o.task_id WHERE t.trace_id=$1 GROUP BY t.queue ORDER BY t.queue`,[scope.traceId])).rows;
    rounds.push({counts,recovered:!!await q.getJob(target.id)});
    if(i<2)await root.query(`UPDATE task_outbox SET sent_at=clock_timestamp()-interval '1 minute'
      WHERE task_id=ANY($1::uuid[]) AND status='sent'`,[old.map(row=>row.task_id)]);
  }

  expect(rounds[0]?.recovered).toBe(false);
  expect(rounds[1]?.recovered).toBe(true);
  expect(rounds.at(-1)?.recovered).toBe(true);
},16000);
it('graph lease expiry without takeover must not classify a current source as superseded',async()=>{
  const userId=await insertFixtureUser(root);
  const {event,asset,version}=await graphAsset(userId,1,'A current source for graph extraction');
  let calls=0;
  const processor=new GraphProcessor(worker,cfg('worker'),async()=>{
    calls++;
    // Advance both timestamps as if the process had paused past the two-minute lease.
    await root.query("UPDATE asset_graph_accounts SET lease_until=now()-interval '10 seconds' WHERE user_id=$1",[userId]);
    await root.query("UPDATE content_events SET graph_due_at=now()-interval '10 seconds' WHERE event_id=$1",[event]);
    return {items:[]};
  });
  expect(await processor.run(AbortSignal.timeout(6000))).toBe(true);
  expect(calls).toBe(1);
  const observed=(await root.query(`SELECT graph_outcome,graph_due_at IS NOT NULL AS retry,
    EXISTS(SELECT 1 FROM content_asset_parts WHERE content_asset_id=$2 AND part_revision_id=$3) AS current
    FROM content_events WHERE event_id=$1`,[event,asset,version])).rows[0];

  expect(observed).toEqual({graph_outcome:null,retry:true,current:true});
  expect((await root.query('SELECT 1 FROM asset_graph_sources WHERE user_id=$1',[userId])).rowCount).toBe(0);
  const replacement=new GraphProcessor(worker,cfg('worker'),async()=>({items:[]}));
  await vi.waitFor(async()=>expect(await replacement.run(AbortSignal.timeout(6000))).toBe(true),{timeout:5000});
  expect(await replacement.run(AbortSignal.timeout(6000))).toBe(false);
  expect((await root.query('SELECT graph_outcome,graph_due_at FROM content_events WHERE event_id=$1',[event])).rows[0])
    .toEqual({graph_outcome:'empty',graph_due_at:null});
});
it('graph Jev retries explicit saturation, keeps the extraction checkpoint, and settles unknown outcomes',async()=>{
  const userId=await insertFixtureUser(root);
  const generate=vi.fn<ReturnType<typeof graphGenerator>>(async()=>({items:[{text:'负反馈',evidence:'负反馈'}]}));
  const fetchImpl=vi.fn<typeof fetch>(async(_url,init)=>{
    const input=JSON.parse(String(init?.body));
    return Response.json({model:'jev-1.16.0',usage:{input_tokens:10,output_tokens:5},
      answers:Object.fromEntries(Object.keys(input.questions).map(key=>[key,{type:'noul',noul:0.1}]))});
  });
  fetchImpl.mockResolvedValueOnce(new Response('',{status:429,headers:{'retry-after':'90'}}));
  fetchImpl.mockResolvedValueOnce(new Response('',{status:529,headers:{'retry-after':'1'}}));
  const client=createJevClient({apiKey:'fixture-key',model:'jev-1.16.0',timeoutMs:10000},{fetchImpl});
  const config=cfg('worker');
  const processor=new GraphProcessor(worker,config,generate,createGraphReviewer('jev',generate,client),undefined,undefined,graphVectorFixture(.35));
  const run=()=>processor.run(AbortSignal.timeout(6000));
  const receipt=async(event:string)=>(await root.query(`SELECT graph_outcome,graph_attempts,
    extract(epoch FROM graph_due_at-clock_timestamp())::float8 AS delay,
    EXISTS(SELECT 1 FROM asset_graph_accounts WHERE user_id=$2 AND lease IS NOT NULL) AS leased
    FROM content_events WHERE event_id=$1`,[event,userId])).rows[0];
  const retryNow=(event:string)=>root.query("UPDATE content_events SET graph_due_at=clock_timestamp()-interval '1 second' WHERE event_id=$1",[event]);
  const oldLink=(source:string,target:string)=>root.query('INSERT INTO asset_graph_recommendations(user_id,src,dst) VALUES($1,$2,$3)',[userId,source,target]);
  const links=async(source:string)=>(await root.query('SELECT dst FROM asset_graph_recommendations WHERE user_id=$1 AND src=$2',[userId,source])).rows;

  const a=await graphAsset(userId,1,'控制理论通过负反馈抵消系统偏差。');
  expect(await run()).toBe(true);
  expect(await receipt(a.event)).toMatchObject({graph_outcome:'empty',delay:null});
  expect(fetchImpl).not.toHaveBeenCalled();
  const b=await graphAsset(userId,2,'人体以负反馈控制体温。');
  await oldLink(b.asset,a.asset);
  expect(await run()).toBe(true);
  const first=await receipt(b.event);
  expect(first).toMatchObject({graph_outcome:null,graph_attempts:1,leased:false});
  expect(first.delay).toBeGreaterThan(85);
  expect(await links(b.asset)).toEqual([{dst:a.asset}]);
  expect(await run()).toBe(false);
  await retryNow(b.event);
  expect(await run()).toBe(true);
  const second=await receipt(b.event);
  expect(second).toMatchObject({graph_outcome:null,graph_attempts:2,leased:false});
  expect(second.delay).toBeGreaterThan(28);
  expect(generate).toHaveBeenCalledTimes(2);
  expect(await links(b.asset)).toEqual([{dst:a.asset}]);
  await retryNow(b.event);
  expect(await run()).toBe(true);
  expect(await receipt(b.event)).toMatchObject({graph_outcome:'empty',delay:null,leased:false});
  expect(await links(b.asset)).toEqual([]);
  expect(generate).toHaveBeenCalledTimes(2);

  const c=await graphAsset(userId,3,'装置通过负反馈调节过高的压力。');
  await oldLink(c.asset,a.asset);
  fetchImpl.mockRejectedValueOnce(new TypeError('FIXTURE_NETWORK_INTERRUPTED'));
  expect(await run()).toBe(true);
  expect(await receipt(c.event)).toMatchObject({graph_outcome:'failed',delay:null,leased:false});
  expect(await links(c.asset)).toEqual([{dst:a.asset}]);
  expect(await run()).toBe(false);
  expect(generate).toHaveBeenCalledTimes(3);
  expect(fetchImpl).toHaveBeenCalledTimes(4);

  const d=await graphAsset(userId,4,'发酵设备通过负反馈调节温度。');
  fetchImpl.mockImplementationOnce(async(_url,init)=>{
    const input=JSON.parse(String(init?.body));
    expect(input.state.pairs).toHaveLength(3);
    expect(Object.keys(input.questions)).toHaveLength(9);
    return Response.json({model:'jev-1.16.0',usage:{input_tokens:10,output_tokens:5},
      answers:Object.fromEntries(Object.keys(input.questions).map(key=>[key,{type:'noul',noul:.95}]))});
  });
  expect(await run()).toBe(true);
  expect(await receipt(d.event)).toMatchObject({graph_outcome:'completed',delay:null,leased:false});
  expect((await root.query('SELECT dst,display_priority FROM asset_graph_recommendations WHERE user_id=$1 AND src=$2',[userId,d.asset])).rows)
    .toEqual(expect.arrayContaining([a,b,c].map(row=>({dst:row.asset,display_priority:3}))));
  expect(await links(d.asset)).toHaveLength(3);
  expect(fetchImpl).toHaveBeenCalledTimes(5);
});
it('graph work runs across accounts, serializes each account, and releases database connections while models wait',async()=>{
  const first=await insertFixtureUser(root),second=await insertFixtureUser(root);
  await graphAsset(first,1,'First note for account one');
  await graphAsset(first,2,'Second note for account one');
  await graphAsset(second,1,'First note for account two');
  let release!:()=>void;
  const modelReady=new Promise<void>(resolve=>{release=resolve;});
  const generate=vi.fn<ReturnType<typeof graphGenerator>>(async()=>{
    await modelReady;
    return {items:[]};
  });
  const processor=new GraphProcessor(worker,cfg('worker'),generate);
  const run=()=>processor.run(AbortSignal.timeout(6000));
  expect(await processor.availableAccounts(500)).toBe(2);
  const running=[run()];
  try{
    await vi.waitFor(()=>expect(generate).toHaveBeenCalledTimes(1));
    running.push(run());
    await vi.waitFor(()=>expect(generate).toHaveBeenCalledTimes(2));
    expect(new Set(generate.mock.calls.map(([,scope])=>scope.userId))).toEqual(new Set([first,second]));
    expect(worker.idleCount).toBe(worker.totalCount);
    expect(await processor.availableAccounts(500)).toBe(0);
    expect(await run()).toBe(false);
  }finally{
    release();
    await Promise.all(running);
  }
  expect(await processor.availableAccounts(500)).toBe(1);
  expect(await run()).toBe(true);
  expect(generate).toHaveBeenCalledTimes(3);
  expect(await run()).toBe(false);
});
it('settles concurrent reservations once into a missing UTC usage period without granting credits',async()=>{
  const f=await create();
  const {task:second}=await service.create(f.scope,{workspaceId:f.workspaceId,text:'second'},randomUUID());
  const a=(await engine.claim(f.id,randomUUID(),'indexing'))!;
  const b=(await engine.claim(second.taskId,randomUUID(),'indexing'))!;
  // The previous month's reservations are still valid. No new admission has created the current period.
  await root.query(`UPDATE usage_periods SET period_start=(period_start-interval '1 month')::date,period_end=period_start
    WHERE user_id=$1`,[f.scope.userId]);
  await root.query(`UPDATE credit_reservations SET created_at=(date_trunc('month',now() AT TIME ZONE 'UTC') AT TIME ZONE 'UTC')-interval '2 minutes'
    WHERE task_id=ANY($1::uuid[])`,[[f.id,second.taskId]]);
  expect(await Promise.all([engine.finish(a,hash(f.text),36),engine.finish(b,hash('second'),6)])).toEqual([true,true]);
  expect(await engine.finish(a,hash(f.text),36)).toBe(false);
  const period=(await root.query(`SELECT count(*)::int AS periods,sum(settled_credits)::text AS settled FROM usage_periods
    WHERE user_id=$1 AND period_start=date_trunc('month',now() AT TIME ZONE 'UTC')::date`,[f.scope.userId])).rows[0];
  const ledger=(await root.query("SELECT sum(credits)::text AS settled FROM credit_ledger_entries WHERE user_id=$1 AND entry_type='commit'",[f.scope.userId])).rows[0];
  const lots=(await root.query('SELECT count(*)::int AS n,sum(settled_credits)::text AS settled FROM credit_lots WHERE user_id=$1',[f.scope.userId])).rows[0];
  expect(period).toEqual({periods:1,settled:'2'});
  expect(ledger.settled).toBe('2');
  expect(lots).toEqual({n:1,settled:'2'});
  expect((await reconcile()).utc_settlement_user_month_mismatch).toBe(0);
});

it('claims due work in priority order while leaving excluded and orphaned deliveries untouched',async()=>{
  const oldest=await create(),preferred=await create(),excluded=await create();
  await root.query("UPDATE tasks SET queue='maintenance' WHERE id=$1",[oldest.id]);
  await root.query("UPDATE tasks SET queue='generation' WHERE id=$1",[preferred.id]);
  await root.query(`UPDATE task_outbox SET status='delivering',lease_owner=gen_random_uuid(),
    lease_until='1900-01-01',available_at='1901-01-01',attempts=1 WHERE task_id=$1`,[oldest.id]);
  await root.query("UPDATE task_outbox SET available_at='1902-01-01' WHERE task_id=$1",[preferred.id]);
  await root.query("UPDATE task_outbox SET available_at='1900-01-01' WHERE task_id=$1",[excluded.id]);
  const orphan=randomUUID();
  await root.query("INSERT INTO task_outbox(id,task_id,available_at) VALUES($1,$2,'1899-01-01')",[orphan,randomUUID()]);
  const omitted=new Set<Delivery['queue']>(['indexing']);
  const high=await scheduler.claim(new Set<Delivery['queue']>(['generation']),omitted);
  expect(high).toMatchObject({task_id:preferred.id,queue:'generation',attempts:0});
  expect(await scheduler.acknowledge(high!)).toBe(true);
  const recovered=await scheduler.claim(undefined,omitted);
  expect(recovered).toMatchObject({task_id:oldest.id,queue:'maintenance',attempts:1});
  expect(await scheduler.acknowledge(recovered!)).toBe(true);
  expect(await scheduler.claim(undefined,omitted)).toBeNull();
  const remaining=await scheduler.claim();
  expect(remaining).toMatchObject({task_id:excluded.id,queue:'indexing'});
  expect(await scheduler.acknowledge(remaining!)).toBe(true);
  expect(await scheduler.claim()).toBeNull();
  expect((await root.query('SELECT status,attempts FROM task_outbox WHERE id=$1',[orphan])).rows)
    .toEqual([{status:'pending',attempts:0}]);
  expect((await reconcile()).open_outbox_without_task).toBe(1);
});

it('reports historical running attempts and open terminal deliveries through read-only reconciliation',async()=>{
  const f=await create(),first=(await engine.claim(f.id,randomUUID(),'indexing'))!;
  expect(await engine.fail(first,'RETRY_FIXTURE',true)).toBe(true);
  await root.query("UPDATE tasks SET available_at='1900-01-01' WHERE id=$1",[f.id]);
  const second=(await engine.claim(f.id,randomUUID(),'indexing'))!;
  expect(await engine.finish(second,hash(f.text),Buffer.byteLength(f.text))).toBe(true);
  expect(await reconcile()).toMatchObject({terminal_with_running_attempt:0,noncurrent_running_attempt:0,terminal_with_open_delivery:0});

  // Model historical rows left by earlier writers, using the isolated fixture owner.
  await root.query("UPDATE task_attempts SET state='running',finished_at=NULL WHERE task_id=$1 AND attempt_no=$2",[f.id,first.attempt]);
  await root.query('INSERT INTO task_outbox(id,task_id) VALUES($1,$2)',[randomUUID(),f.id]);
  expect(await reconcile()).toMatchObject({terminal_with_running_attempt:1,noncurrent_running_attempt:1,terminal_with_open_delivery:1});
  expect(await reconcile()).toMatchObject({terminal_with_running_attempt:1,noncurrent_running_attempt:1,terminal_with_open_delivery:1});
});

it('retains durable outbox work when a producer has never connected to Redis',async()=>{
  const listener=createServer(socket=>socket.destroy());
  await new Promise<void>(resolve=>listener.listen(0,'127.0.0.1',resolve));
  const address=listener.address();
  if(!address||typeof address==='string')throw Error('NO_LOOPBACK');
  const offline=new QueuePublisher({...cfg('scheduler'),redisQueueUrl:`redis://127.0.0.1:${address.port}/15`});
  const f=await create();
  await root.query("UPDATE task_outbox SET available_at='1900-01-01' WHERE task_id=$1",[f.id]);
  const unavailable=createTaskScheduler(sched,offline);
  const calls=Promise.allSettled([offline.scheduleLinkHealth(),offline.wakeChatCleanup(),unavailable.dispatch()]);
  try{
    const rejected={status:'rejected',reason:expect.objectContaining({message:'QUEUE_UNAVAILABLE'})};
    expect(await Promise.race([calls,sleep(2500,'cold Redis timeout')])).toEqual([
      rejected,rejected,{status:'fulfilled',value:0},
    ]);
    expect((await root.query('SELECT status,last_error,lease_owner FROM task_outbox WHERE task_id=$1',[f.id])).rows)
      .toEqual([{status:'pending',last_error:'QUEUE_UNAVAILABLE',lease_owner:null}]);
  }finally{
    await offline.close();
    await Promise.race([calls,sleep(2500)]);
    await new Promise<void>(resolve=>listener.close(()=>resolve()));
  }
  await root.query("UPDATE task_outbox SET available_at='1900-01-01' WHERE task_id=$1",[f.id]);
  expect(await scheduler.dispatch()).toBe(1);
  expect((await root.query('SELECT status,attempts FROM task_outbox WHERE task_id=$1',[f.id])).rows)
    .toEqual([{status:'sent',attempts:2}]);
},15000);

it('reconciles a periodic registration whose next Redis job is missing',async()=>{
  const queue=publisher.queues.get('maintenance')!;
  const id='link-provider-health';
  await publisher.scheduleLinkHealth();
  const registration=await queue.getJobScheduler(id);
  expect(registration?.next).toBeDefined();
  const lostJobId=`repeat:${id}:${registration!.next}`;
  expect(await queue.getJob(lostJobId)).toBeDefined();
  // Delete only this run's periodic job, retaining its registered scheduler metadata.
  const result=await publisher.connection.multi()
    .del(queue.toKey(lostJobId)).lrem(queue.toKey('wait'),0,lostJobId)
    .lrem(queue.toKey('paused'),0,lostJobId).zrem(queue.toKey('delayed'),lostJobId).exec();
  expect(result?.every(([error])=>error===null)).toBe(true);
  expect(await queue.getJobScheduler(id)).toBeDefined();
  expect(await queue.getJob(lostJobId)).toBeUndefined();

  await publisher.scheduleLinkHealth();
  const repaired=await queue.getJobScheduler(id);
  expect(repaired).toMatchObject({every:60_000,name:'links.health'});
  const job=await queue.getJob(`repeat:${id}:${repaired!.next}`);
  expect(job?.name).toBe('links.health');
  expect(['waiting','delayed']).toContain(await job?.getState());
  expect(await queue.getJobSchedulersCount()).toBe(1);
});

it('repairs an acknowledged delivery that a Worker could not claim yet',async()=>{
  const f=await create();
  const delivery=await scheduler.claim();
  expect(delivery?.task_id).toBe(f.id);
  // Represent a wall-clock rollback between dispatch and claim.
  await root.query("UPDATE tasks SET available_at=clock_timestamp()+interval '30 seconds' WHERE id=$1",[f.id]);
  await publisher.publish(delivery!);
  expect(await scheduler.acknowledge(delivery!)).toBe(true);
  expect(await engine.claim(f.id,randomUUID(),'indexing')).toBeNull();
  await root.query("UPDATE tasks SET available_at=clock_timestamp()-interval '1 minute' WHERE id=$1",[f.id]);
  await root.query("UPDATE task_outbox SET sent_at=clock_timestamp()-interval '1 minute' WHERE task_id=$1",[f.id]);
  const replica=createTaskScheduler(sched,publisher);
  await Promise.all([scheduler.recover(),replica.recover()]);
  const {rows}=await root.query('SELECT id,status FROM task_outbox WHERE task_id=$1',[f.id]);
  expect(rows).toEqual([{id:delivery!.id,status:'pending'}]);
  await scheduler.dispatch();
  const attempt=await engine.claim(f.id,randomUUID(),'indexing');
  expect(attempt).not.toBeNull();
  expect(await engine.finish(attempt!,hash(f.text),36)).toBe(true);
  expect(await engine.claim(f.id,randomUUID(),'indexing')).toBeNull();
});

it('does not allow standalone settlement or release of a task-owned reservation',async()=>{
  const f=await create();
  const {rows:[r]}=await root.query('SELECT reservation_id FROM tasks WHERE id=$1',[f.id]);
  const billing=new BillingService(worker,cfg('worker'));
  await expect(billing.commitReservation(r.reservation_id)).rejects.toMatchObject({code:'TASK_RESERVATION_MISMATCH'});
  await expect(billing.releaseReservation(r.reservation_id)).rejects.toMatchObject({code:'TASK_RESERVATION_MISMATCH'});
  expect(await state(f.id)).toMatchObject({reservation:'reserved',state:'queued'});
});

it('protects task-owned funds from expiry sweeps',async()=>{
  const f=await create();
  const billing=new BillingService(api,cfg('api-server'));
  const {rows:[task]}=await root.query('SELECT reservation_id FROM tasks WHERE id=$1',[f.id]);
  const standalone=await billing.reserveCredits({userId:f.scope.userId,
    reservationKey:randomUUID(),requestedCredits:1n});
  await root.query("UPDATE credit_reservations SET expires_at='1900-01-01' WHERE reservation_id=ANY($1::uuid[])",
    [[task.reservation_id,standalone.reservationId]]);
  const sweeps=await Promise.all([billing.releaseExpiredReservations(),billing.releaseExpiredReservations()]);
  expect(sweeps.reduce((total,sweep)=>total+sweep.released,0)).toBe(1);
  expect(await billing.releaseExpiredReservations()).toEqual({released:0});
  expect(await state(f.id)).toMatchObject({state:'queued',reservation:'reserved',releases:0});
  expect((await root.query('SELECT status FROM credit_reservations WHERE reservation_id=$1',[standalone.reservationId])).rows[0].status)
    .toBe('released');

  await service.mutate(f.scope,f.id,'cancel',randomUUID(),{});
  expect(await state(f.id)).toMatchObject({state:'cancelled',reservation:'released',releases:1});
  await expect(billing.releaseReservation(task.reservation_id)).rejects.toMatchObject({code:'TASK_RESERVATION_MISMATCH'});
  expect((await reconcile()).terminal_reservation_state_mismatch).toBe(0);
});

it('never renews or commits a locally abandoned attempt after the database clock moves back',async()=>{
  const f=await create();
  const attempt=(await engine.claim(f.id,randomUUID(),'indexing'))!;
  const lost=new AbortController();
  attempt.signal=lost.signal;
  await root.query("UPDATE tasks SET lease_until=clock_timestamp()-interval '10 seconds' WHERE id=$1",[f.id]);
  expect(await engine.heartbeat(attempt)).toBe(false);
  lost.abort();
  // Simulate the wall clock returning to a time at which the original lease looks valid.
  await root.query("UPDATE tasks SET lease_until=clock_timestamp()+interval '1 minute' WHERE id=$1",[f.id]);
  expect(await engine.heartbeat(attempt)).toBe(false);
  expect(await engine.markExternal(attempt,'fixture:stale')).toBe(false);
  expect(await engine.finish(attempt,hash(f.text),36)).toBe(false);
  expect(await engine.fail(attempt,'FIXTURE_STALE',false)).toBe(false);
  expect(await state(f.id)).toMatchObject({state:'running',results:0,reservation:'reserved'});
  await root.query("UPDATE tasks SET lease_until=clock_timestamp()-interval '10 seconds' WHERE id=$1",[f.id]);
  await scheduler.recover();
  const next=(await engine.claim(f.id,randomUUID(),'indexing'))!;
  expect(next.owner).not.toBe(attempt.owner);
  expect(await engine.finish(next,hash(f.text),36)).toBe(true);
  expect(await state(f.id)).toMatchObject({state:'succeeded',results:1,reservation:'committed'});
});
