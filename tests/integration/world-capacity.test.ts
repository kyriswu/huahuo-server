import { randomUUID } from 'node:crypto';
import pg from 'pg';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { loadConfig } from '../../src/config/config.js';
import { migrate } from '../../src/db/migrate.js';
import { AcsFunAsrPool } from '../../src/modules/funasr/gpu-pool.js';
import { FunAsrNodePoolStore } from '../../src/modules/funasr/node-pool-store.js';
import { AckNodePoolCoordinator } from '../../src/modules/processing-nodes/ack-pool-coordinator.js';
import type { FunComputeStatus } from '../../src/integrations/funasr-compute/types.js';
import { TaskEngine } from '../../src/modules/tasks/engine.js';
import { TaskWorkers } from '../../src/modules/tasks/queue.js';
import { workerDeliveryPolicy } from '../../src/apps/task-workflows.js';
import { QueuePublisher } from '../../src/modules/tasks/publisher.js';
import { TaskScheduler } from '../../src/modules/tasks/scheduler.js';
import { loadTestConfig } from '../sms-fixture.js';
import { syncWorldSources } from '../../src/modules/external-world/discovery.js';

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
let original:{enabled:boolean;platforms:unknown};
const tag=randomUUID(), category=randomUUID(), source='bilibili:topic:'+tag;
const settings = {provider:'ack-cpu' as const,baseUrl:'http://cpu.invalid',startupTimeoutMs:60_000,
  regionId:'test',clusterId:'cluster',nodePoolId:randomUUID(),submissionConcurrency:2};
const store=new FunAsrNodePoolStore(worker,settings,true,600_000);
const resize=vi.fn();
const coordinator=new AckNodePoolCoordinator({
  describe:async()=>({desiredSize:0,totalNodes:0,state:'Active'}),setDesiredSize:resize,
}, {name:'funasr',store,startupTimeoutMs:60_000,readCapacity:async()=>2},{idleMs:10_000});
const start=vi.fn();
const compute = {
  start,release:vi.fn(async()=>'released' as const),
  status:vi.fn(async():Promise<FunComputeStatus>=>({state:'ready' as const,baseUrl:'http://gpu.invalid',slots:2,device:'cuda:0' as const})),
};
function collector(pool:pg.Pool,tianlai=true) {
  return new AcsFunAsrPool(pool,compute,{worldMaxWaitMs:43_200_000,maxPods:5,idleMs:10_000,
    waitMs:600_000,taskTimeoutMs:1_800_000,tianlai,ack:{store,settings}});
}
async function count(sql:string) {
  return Number((await migrator.query(sql)).rows[0].n);
}

beforeAll(async () => {
  await migrate(loadConfig('migrate', { DATABASE_URL: database.href }));
  original=(await migrator.query('SELECT enabled,platforms FROM collection_config WHERE singleton')).rows[0];
  await migrator.query(`INSERT INTO system_tags(id,parent_id,name,code) VALUES
    ($1,NULL,$1::uuid::text,'root_'||$1::uuid::text),($2,$1,'技术','group_'||$2::uuid::text)`,[category,tag]);
  await migrator.query("INSERT INTO collection_topics(platform,tag_id) VALUES('bilibili',$1)",[tag]);
  await migrator.query(`UPDATE collection_config SET enabled=true,
    platforms=jsonb_set(platforms,'{bilibili,enabled}','true') WHERE singleton`);
  await syncWorldSources(migrator,['bilibili']);
  await migrator.query(`WITH articles AS (
    INSERT INTO world_ingest_items(platform,platform_item_id,source_key,source_url,next_action,asr_material)
      SELECT 'bilibili',gen_random_uuid()::text,$1,'https://example.invalid','waiting_asr','{}'
      FROM generate_series(1,1000) RETURNING article_id
  ), parts AS (
    INSERT INTO world_asr_parts(article_id,ordinal,part_id,object_id,bucket,object_version,size_bytes,ready_at,task_id)
      SELECT article_id,0,'1',gen_random_uuid(),'fixture','v1',320044,now()-interval '8 hours',gen_random_uuid()
      FROM articles RETURNING *
  ), queued AS (
    INSERT INTO tasks(id,kind,queue,state,trace_id,max_attempts,external_reference,available_at)
      SELECT task_id,'content-asset.transcribe','transcription','queued',task_id::text,3,'funasr:'||task_id::text,'infinity'
      FROM parts
  ) INSERT INTO funasr_jobs(task_id,submission_id,resource_id,world_article_id,gpu_enqueued_at,gpu_waiting_at,gpu_audio_seconds)
    SELECT task_id,gen_random_uuid(),object_id,article_id,ready_at,now(),10 FROM parts`,[source]);
}, 20_000);
afterAll(async()=>{
  try {
    await migrator.query('DELETE FROM task_outbox WHERE task_id=ANY($1::uuid[])',[userTasks]);
    await migrator.query('DELETE FROM funasr_jobs WHERE task_id=ANY($1::uuid[])',[userTasks]);
    await migrator.query('DELETE FROM tasks WHERE id=ANY($1::uuid[])',[userTasks]);
    await migrator.query(`DELETE FROM task_outbox WHERE task_id IN (SELECT task_id FROM funasr_jobs WHERE world_article_id IN
      (SELECT article_id FROM world_ingest_items WHERE source_key=$1))`,[source]);
    await migrator.query(`DELETE FROM tasks WHERE id IN (SELECT task_id FROM world_asr_parts WHERE article_id IN
      (SELECT article_id FROM world_ingest_items WHERE source_key=$1))`,[source]);
    await migrator.query(`DELETE FROM funasr_jobs WHERE world_article_id IN
      (SELECT article_id FROM world_ingest_items WHERE source_key=$1)`,[source]);
    await migrator.query(`DELETE FROM world_asr_parts WHERE article_id IN
      (SELECT article_id FROM world_ingest_items WHERE source_key=$1)`,[source]);
    await migrator.query('DELETE FROM world_ingest_items WHERE source_key=$1',[source]);
    await migrator.query('DELETE FROM world_sources WHERE source_key=$1',[source]);
    await migrator.query('UPDATE collection_config SET enabled=$1,platforms=$2 WHERE singleton',[original.enabled,original.platforms]);
    await migrator.query('DELETE FROM collection_topics WHERE tag_id=$1',[tag]);
    await migrator.query('DELETE FROM system_tags WHERE id=ANY($1::uuid[])',[[tag,category]]);
    await migrator.query("DELETE FROM funasr_allocations WHERE provider='acs' AND (world_only OR gpu_url='http://gpu.invalid')");
  } finally {await Promise.all([worker.end(),replica.end(),migrator.end()]);}
});

const userTasks:string[]=[];
async function personal(seconds:number,age:number) {
  const id=randomUUID();
  userTasks.push(id);
  await migrator.query(`INSERT INTO tasks(id,user_id,kind,queue,state,trace_id,max_attempts,external_reference,created_at)
    VALUES($1,gen_random_uuid(),'content-asset.transcribe','transcription','queued',$1::uuid::text,3,
      'funasr:'||$1::uuid::text,now()-$2*interval '1 second')`,[id,age]);
  await migrator.query(`INSERT INTO funasr_jobs(task_id,submission_id,resource_id,asset_id,raw_revision_id,
    gpu_enqueued_at,gpu_waiting_at,gpu_audio_seconds)
    VALUES($1,gen_random_uuid(),gen_random_uuid(),gen_random_uuid(),gen_random_uuid(),now()-$2*interval '1 second',now(),$3)`,
  [id,age,seconds]);
  return id;
}

describe('shared ASR pool with a thousand prepared background jobs',()=>{
  it('keeps a restarted eight-hour backlog parked and only starts one GPU after the deadline',async()=>{
    const a=collector(worker), b=collector(replica);
    await Promise.all([a.collect(),b.collect()]);
    await coordinator.collect();
    expect(await store.counts()).toEqual({active:0,queued:0});
    expect(resize).not.toHaveBeenCalled();
    expect(start).not.toHaveBeenCalled();
    const parked=await migrator.query(`SELECT count(*)::int AS n FROM tasks t JOIN world_asr_parts p ON p.task_id=t.id
      JOIN world_ingest_items i ON i.article_id=p.article_id WHERE i.source_key=$1 AND t.user_id IS NULL
        AND t.queue='transcription' AND t.attempt_no=0 AND t.available_at='infinity'`,[source]);
    expect(parked.rows[0].n).toBe(1000);
    expect(await count("SELECT count(*) n FROM funasr_allocations WHERE provider='acs' AND state='active'")).toBe(0);
    await migrator.query(`UPDATE funasr_jobs SET gpu_enqueued_at=now()-interval '12 hours'
      WHERE world_article_id IN (SELECT article_id FROM world_ingest_items WHERE source_key=$1)`,[source]);
    await migrator.query('UPDATE world_sources SET enabled=false WHERE source_key=$1',[source]);
    await collector(replica).collect();
    expect(await count("SELECT count(*) n FROM funasr_allocations WHERE provider='acs' AND state='active'")).toBe(0);
    await migrator.query('UPDATE world_sources SET enabled=true WHERE source_key=$1',[source]);
    const first=collector(worker), second=collector(replica);
    await Promise.all([first.collect(),second.collect()]);
    expect(await count("SELECT count(*) n FROM funasr_allocations WHERE provider='acs' AND state='active' AND world_only")).toBe(1);
    compute.status.mockResolvedValueOnce({state:'missing'});
    await Promise.all([first.collect(),second.collect()]);
    expect(start).toHaveBeenCalledTimes(1);
    expect(start).toHaveBeenCalledWith(expect.any(String),undefined,{preferDefault:false,gpuOnly:true});
    await Promise.all([first.collect(),second.collect()]);
    expect(await count('SELECT count(*) n FROM funasr_jobs WHERE world_article_id IS NOT NULL AND allocation_id IS NOT NULL AND finished_at IS NULL')).toBe(2);
    expect(await count('SELECT count(*) n FROM task_outbox o JOIN funasr_jobs j ON j.task_id=o.task_id WHERE j.world_article_id IS NOT NULL AND j.finished_at IS NULL')).toBe(2);
    expect(await count('SELECT count(*) n FROM funasr_jobs WHERE world_article_id IS NOT NULL AND base_url IS NOT NULL AND allocation_id IS NULL')).toBe(0);
    const {rows:[upload,reserved]}=await migrator.query(`SELECT j.task_id,j.gpu_enqueued_at FROM funasr_jobs j
      JOIN world_ingest_items i ON i.article_id=j.world_article_id
      WHERE i.source_key=$1 AND j.allocation_id IS NOT NULL ORDER BY j.task_id`,[source]);
    const engine=new TaskEngine(worker,30_000,{delivery:workerDeliveryPolicy(true)});
    expect(await engine.claim(upload.task_id,randomUUID(),'transcription',false)).toBeNull();
    expect(await engine.claim(upload.task_id,randomUUID(),'transcription',true)).not.toBeNull();
    await migrator.query("UPDATE tasks SET external_state='unknown' WHERE id=$1",[upload.task_id]);
    await migrator.query("UPDATE funasr_jobs SET upload_attempts=1 WHERE task_id=$1",[upload.task_id]);
    const aged=await personal(1200,140);
    await Promise.all([first.collect(),second.collect()]);
    const {rows:[parkedJob]}=await migrator.query(`SELECT j.allocation_id,j.base_url,j.deadline_at,j.gpu_enqueued_at,
      t.attempt_no,t.available_at='infinity' AS parked,o.status FROM funasr_jobs j
      JOIN tasks t ON t.id=j.task_id JOIN task_outbox o ON o.task_id=t.id WHERE j.task_id=$1`,[reserved.task_id]);
    expect(parkedJob).toEqual({allocation_id:null,base_url:null,deadline_at:null,gpu_enqueued_at:reserved.gpu_enqueued_at,
      attempt_no:0,parked:true,status:'superseded'});
    expect(await engine.claim(reserved.task_id,randomUUID(),'transcription',true)).toBeNull();
    const {rows:occupied}=await migrator.query(`SELECT task_id FROM funasr_jobs WHERE allocation_id IS NOT NULL
      AND finished_at IS NULL`);
    expect(occupied.map(r=>r.task_id).sort()).toEqual([upload.task_id,aged].sort());
    const short=await personal(50,10), long=await personal(900,11);
    await migrator.query(`UPDATE funasr_jobs SET finished_at=now() WHERE allocation_id IS NOT NULL
      AND world_article_id IN (SELECT article_id FROM world_ingest_items WHERE source_key=$1)`,[source]);
    await Promise.all([first.collect(),second.collect()]);
    const {rows}=await migrator.query('SELECT task_id FROM funasr_jobs WHERE task_id=ANY($1::uuid[]) AND allocation_id IS NOT NULL',[[aged,short,long]]);
    expect(rows.map(r=>r.task_id).sort()).toEqual([aged,short].sort());
    await migrator.query('UPDATE funasr_jobs SET finished_at=now() WHERE task_id=ANY($1::uuid[])',[[aged,short]]);
    await first.collect();
    expect(await count("SELECT count(*) n FROM funasr_jobs WHERE allocation_id IS NOT NULL AND finished_at IS NULL")).toBe(2);
    expect(await count("SELECT count(*) n FROM funasr_jobs WHERE world_article_id IS NOT NULL AND allocation_id IS NOT NULL AND finished_at IS NULL")).toBe(1);
    await migrator.query(`UPDATE funasr_jobs SET finished_at=now() WHERE allocation_id IS NOT NULL
      AND world_article_id IN (SELECT article_id FROM world_ingest_items WHERE source_key=$1)`,[source]);
    await migrator.query('UPDATE funasr_jobs SET finished_at=now() WHERE task_id=$1',[long]);
    await migrator.query("UPDATE funasr_allocations SET state='released' WHERE world_only");
    await migrator.query(`UPDATE funasr_jobs SET gpu_enqueued_at=now()-interval '8 hours'
      WHERE world_article_id IN (SELECT article_id FROM world_ingest_items WHERE source_key=$1) AND finished_at IS NULL`,[source]);
    const user=await personal(600,5);
    const userPool=collector(worker,false);
    await userPool.collect();
    expect(await count("SELECT count(*) n FROM funasr_allocations WHERE provider='acs' AND state='active' AND NOT world_only")).toBe(1);
    compute.status.mockResolvedValueOnce({state:'missing'});
    await userPool.collect();
    expect(start).toHaveBeenLastCalledWith(expect.any(String),undefined,{preferDefault:false});
    await userPool.collect();
    expect(await count("SELECT count(*) n FROM funasr_jobs WHERE world_article_id IS NOT NULL AND allocation_id IS NOT NULL AND finished_at IS NULL")).toBe(1);
    expect(await count("SELECT count(*) n FROM funasr_jobs WHERE world_article_id IS NULL AND allocation_id IS NOT NULL AND finished_at IS NULL")).toBe(1);
    await migrator.query(`UPDATE task_outbox SET status='superseded' WHERE task_id IN
      (SELECT task_id FROM funasr_jobs WHERE finished_at IS NOT NULL AND (task_id=ANY($1::uuid[]) OR world_article_id IN
        (SELECT article_id FROM world_ingest_items WHERE source_key=$2)))`,[userTasks,source]);
    const config=loadTestConfig('scheduler',{...process.env,DATABASE_URL:process.env.TEST_DATABASE_SCHEDULER_URL,
      WORLD_ENABLED:'true',WORLD_REMOTE_ENABLED:'true',REDIS_KEY_PREFIX:'world-priority-'+randomUUID()});
    const publisher=new QueuePublisher(config);
    const unrelated=await migrator.connect();
    try {
      // The integration suite shares a database. Keep other fixtures out of
      // this claim without modifying their deliveries.
      await unrelated.query('BEGIN');
      await unrelated.query(`SELECT id FROM task_outbox WHERE status='pending' AND task_id<>$1
        AND task_id NOT IN (SELECT task_id FROM world_asr_parts p JOIN world_ingest_items i USING(article_id)
          WHERE i.source_key=$2) FOR UPDATE`,[user,source]);
      const scheduler=new TaskScheduler(migrator,publisher);
      await publisher.queues.get('transcription')!.waitUntilReady();
      const foreground=await scheduler.claim();
      expect(foreground).toMatchObject({background:false,queue:'transcription'});
      const background=await scheduler.claim();
      expect(background).toMatchObject({background:true,queue:'transcription'});
      await publisher.publish(background!);

      const queue=publisher.queues.get('transcription')!;

      expect(await queue.getJob(background!.id)).toBeUndefined();
      expect((await publisher.worldAsr.getJob(background!.id))?.data.taskId).toBe(background!.task_id);
      // Hold the background submission until the user task is running, without
      // using a timing threshold for the upload itself.
      const workerConfig=loadTestConfig('worker',{...process.env,DATABASE_URL:workerDatabase.href,
        REDIS_KEY_PREFIX:config.queuePrefix,WORKER_QUEUES:'transcription',FUNASR_COMPUTE_PROVIDER:'fixed',
        FUNASR_API_TOKEN:'fixture',FUNASR_COMPUTE_CALLBACK_ORIGIN:'https://server.internal',
        FUNASR_COMPUTE_FIXED_BASE_URL:'http://funasr.internal:8000'});
      let release!:()=>void;
      const held=new Promise<void>(resolve=>{release=resolve;});
      const started=new Set<string>();
      const workers=new TaskWorkers(worker,workerConfig,new TaskEngine(worker,30_000,{
        delivery:workerDeliveryPolicy(true),
        resolveTask:()=>({run:async({task})=>{
          started.add(task.id);
          if (!task.user_id) await held;
          return {digest:'fixture',bytes:0};
        }}),
      }));
      try {
        expect(workers.workers.find(w=>w.name==='transcription')?.concurrency).toBe(1);
        await vi.waitFor(()=>expect(started.has(background!.task_id)).toBe(true),{timeout:5000});
        await publisher.publish(foreground!);
        expect((await queue.getJob(foreground!.id))?.opts.priority??0).toBe(0);
        await vi.waitFor(()=>expect(started.has(foreground!.task_id)).toBe(true),{timeout:5000});
      } finally {
        release();
        await workers.close();
      }
    } finally {
      await unrelated.query('ROLLBACK');
      unrelated.release();
      await publisher.close();
    }
    await migrator.query(`UPDATE funasr_jobs SET finished_at=now() WHERE allocation_id IN
      (SELECT id FROM funasr_allocations WHERE gpu_url=$1)`,['http://gpu.invalid']);
    await migrator.query('UPDATE world_sources SET enabled=false WHERE source_key=$1',[source]);
    await userPool.collect();
    await migrator.query("UPDATE funasr_allocations SET gpu_idle_since=now()-interval '1 minute' WHERE provider='acs' AND state='active'");
    await userPool.collect();
    expect(await count("SELECT count(*) n FROM funasr_allocations WHERE provider='acs' AND state='releasing'")).toBe(1);
  });
});
