import { randomUUID } from 'node:crypto';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Readable } from 'node:stream';
import { readFile } from 'node:fs/promises';
import { FunAsrJobs } from '../../src/modules/funasr/jobs.js';
import { insertFixtureUser } from './jwt-fixture.js';
import { transaction } from '../../src/modules/identity/store.js';
import { enqueueChatTranscription, FunAsrStore } from '../../src/modules/funasr/store.js';
import { FunAsrClient } from '../../src/integrations/funasr/client.js';
import { ContentAssetService } from '../../src/modules/content-assets/service.js';
import { BillingService } from '../../src/modules/billing/service.js';
import { worldAudioCleaner, preparePart, registerWorldAsr, reserveParts, resumePreparation } from '../../src/modules/external-world/asr.js';
import type { StoragePort, ObjectMetadata } from '../../src/modules/storage/port.js';
import { Worker } from 'bullmq';
import { Redis } from 'ioredis';
import pg from 'pg';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { ManticoreWorldStore, worldTables } from '../../src/integrations/search-index/world.js';
import { ManticoreClient } from '../../src/integrations/search-index/manticore.js';
import { processWorldItem } from '../../src/modules/external-world/ingest.js';
import { claim, requestRebuild, requestWithdrawal, worldChanges } from '../../src/modules/external-world/ledger.js';
import { syncWorldSources } from '../../src/modules/external-world/discovery.js';
import { authorizedWorldProvider, WorldProviderError } from '../../src/modules/external-world/provider.js';
import { readWorldArticle, readWorldCitation, readWorldFragment } from '../../src/modules/external-world/read.js';
import { scheduleWorld, type WorldWake } from '../../src/modules/external-world/schedule.js';
import { worldHandler } from '../../src/modules/external-world/runtime.js';
import { QueuePublisher } from '../../src/modules/tasks/publisher.js';
import { TaskWorkers } from '../../src/modules/tasks/queue.js';
import { workerDeliveryPolicy } from '../../src/apps/task-workflows.js';
import { TaskEngine } from '../../src/modules/tasks/engine.js';
import { loadTestConfig } from '../sms-fixture.js';
import { buildApiServer } from '../../src/apps/api-server.js';
import { dependencies } from '../helpers.js';
import { ApplicationMetrics, withApplicationMetrics } from '../../src/plugins/metrics.js';
import { citationPath, searchPath, worldTlsFixture } from '../world-mtls-fixture.js';

const endpoint = process.env.TEST_MANTICORE_URL;
const tagId = randomUUID();
const category = randomUUID(), leaf = randomUUID();
const sourceKey = 'bilibili:topic:' + tagId;
const subtitle = '甲'.repeat(1498)+'\n\n'+'乙'.repeat(1498)+'\n\n'+'丙'.repeat(998)+'\n\n'+
  '丁'.repeat(94)+' X7 '+'戊'.repeat(351)+'。'+'己'.repeat(3742);
function sample(text:string) {
  const platformItemId = 'BV'+randomUUID().replaceAll('-','').slice(0,10);
  return {platform:'bilibili',platformItemId,sourceUrl:'https://www.bilibili.com/video/'+platformItemId,
    title:'发球机',mediaKind:'video',tagIds:[tagId],accessMode:'public',subtitle:text};
}
const feed = (work:ReturnType<typeof sample>)=>({authorized:true,items:[work]});
const providerTaskId=()=>'task_'+randomUUID().replaceAll('-','');
const providerEventId=()=>'evt_'+randomUUID().replaceAll('-','');

function audioFixture() {
    const objects=new Map<string,{metadata:ObjectMetadata;content:Buffer}>();
    const storage:StoragePort={
      put:vi.fn(),stat:vi.fn(),
      async head(key) {
        if (!objects.has(key)) throw Object.assign(new Error('not found'),{code:'NoSuchKey'});
        return objects.get(key)!.metadata;
      },
      async putFile(key,path,contentType,uploadSessionId) {
        const content=await readFile(path);
        objects.set(key,{metadata:{version:randomUUID(),uploadSessionId,contentType,bytes:content.length},content});
      },
      async read(key,_range,version) {
        expect(version).toBe(objects.get(key)!.metadata.version);
        return Readable.from([objects.get(key)!.content]);
      },
      async remove(key,version) {
        expect(version).toBe(objects.get(key)!.metadata.version);
        objects.delete(key);
      },
    };
    const target={storage,bucket:'fixture'};
    return {storage,objects,target};
}

describe.skipIf(!endpoint)('world durable ingestion with real PostgreSQL and Manticore',()=>{
  let root:pg.Pool, worker:pg.Pool, api:pg.Pool, scheduler:pg.Pool;
  let reader:ManticoreWorldStore, writer:ManticoreWorldStore;
  let original:{enabled:boolean; platforms:unknown}|undefined;
  function pool(role:string) {
    const url = new URL(process.env['TEST_DATABASE_'+role+'_URL']!);
    if (url.hostname!=='127.0.0.1' || !url.port || !/^\/huahuo_test_[a-f0-9]{32}$/.test(url.pathname) ||
      url.username!=='huahuo_'+(role==='MIGRATION'?'migrator':role.toLowerCase())) throw new Error('ISOLATED_DATABASE_REQUIRED');
    return new pg.Pool({connectionString:url.href});
  }
  beforeAll(async()=>{
    if (!endpoint || !/^http:\/\/127\.0\.0\.1:\d+$/.test(endpoint)) throw Error('ISOLATED_MANTICORE_REQUIRED');
    root=pool('MIGRATION'); worker=pool('WORKER'); api=pool('API'); scheduler=pool('SCHEDULER');
    writer=new ManticoreWorldStore({url:endpoint,token:process.env.TEST_MANTICORE_WRITER!});
    reader=new ManticoreWorldStore({url:endpoint,token:process.env.TEST_MANTICORE_READER!});
    original = (await root.query('SELECT enabled,platforms FROM collection_config WHERE singleton')).rows[0];
    await root.query(`INSERT INTO system_tags(id,parent_id,name,code) VALUES
      ($1,NULL,$1::uuid::text,'root_'||$1::uuid::text),($2,$1,'技术','group_'||$2::uuid::text),
      ($3,$2,'机器人','leaf_'||$3::uuid::text)`,[category,tagId,leaf]);
    await root.query("INSERT INTO collection_topics(platform,tag_id) VALUES('bilibili',$1)",[tagId]);
    await root.query(`UPDATE collection_config SET enabled=true,
      platforms=jsonb_set(platforms,'{bilibili,enabled}','true') WHERE singleton`);
    await syncWorldSources(scheduler,['bilibili']);
  });
  afterAll(async()=>{
    try {
      if (original) {
        await root.query('UPDATE collection_config SET enabled=$1,platforms=$2 WHERE singleton',[original.enabled,original.platforms]);
        await root.query('DELETE FROM collection_topics WHERE tag_id=$1',[tagId]);
        await root.query('DELETE FROM system_tags WHERE id=ANY($1::uuid[])',[[tagId,leaf,category]]);
        await root.query('UPDATE world_sources SET enabled=false WHERE source_key=$1',[sourceKey]);
      }
    } finally { await Promise.all([root,worker,api,scheduler].map(p=>p?.end())); }
  });

  async function discover(text=subtitle) {
    const work=sample(text);
    const result=await worker.query(`INSERT INTO world_ingest_items(platform,platform_item_id,source_key,source_url)
      VALUES('bilibili',$1,$2,$3) RETURNING article_id`,[work.platformItemId,sourceKey,work.sourceUrl]);
    const id=Number(result.rows[0].article_id);
    const provider=authorizedWorldProvider(feed(work));
    const run=()=>processWorldItem(worker,writer,id,provider);
    const offline=()=>processWorldItem(worker,writer,id);
    const row=async()=>(await root.query('SELECT * FROM world_ingest_items WHERE article_id=$1',[id])).rows[0];
    const due=()=>root.query("UPDATE world_ingest_items SET due_at=now() WHERE article_id=$1",[id]);
    const events=async()=>(await worldChanges(api,'0')).filter(e=>e.article_id===String(id)).map(e=>e.event_kind);
    return {work,id,run,offline,row,due,events};
  }

  it('resumes an interrupted multipart handoff, retries only the failed part and publishes in original order',async()=>{
    const a=await discover();
    const {storage,objects,target}=audioFixture();
    const cleanAudio=worldAudioCleaner(worker,target);
    const lease=(await claim(worker,a.id))!;
    const parts=await reserveParts(lease,target.bucket,{
      material:{title:'分集',author:'作者',description:'介绍',coverUrl:'',publishedMs:0,mediaKind:'video',topics:[],accessMode:'public',parts:[]},
      media:[{id:'111',urls:[]},{id:'222',urls:[]},{id:'333',urls:[]}],
    });
    for (const p of parts) await preparePart(lease,target,p,async wav=>writeFile(wav,Buffer.alloc(32044,1)));
    // The last upload succeeded before its receipt. No provider or playback cache is available.
    await root.query(`UPDATE world_asr_parts SET ready_at=NULL,object_version=NULL,size_bytes=NULL
      WHERE article_id=$1 AND ordinal=2`,[a.id]);
    await root.query('UPDATE world_ingest_items SET lease_until=now() WHERE article_id=$1',[a.id]);
    const successor=(await claim(worker,a.id))!;
    await expect(resumePreparation(successor,target)).resolves.toBe(true);
    expect(await a.row()).toMatchObject({lease_token:null,next_action:'waiting_asr'});
    const jobs=async()=>(await worker.query(`SELECT p.ordinal,p.task_id,p.ready_at,j.gpu_enqueued_at
      FROM world_asr_parts p JOIN funasr_jobs j USING(task_id) WHERE p.article_id=$1 ORDER BY p.ordinal`,[a.id])).rows;
    const first=await jobs();
    expect(first).toHaveLength(3);
    expect(objects.size).toBe(3);
    expect(await a.offline()).toBe('skipped');
    const settle=async(id:string,text:string|null,error:string|null)=>{
      await root.query(`UPDATE tasks SET state=$2,result_id=$3,error_code=$4,available_at=now() WHERE id=$1`,
        [id,error==='FUNASR_TRANSCRIPTION_FAILED'?'failed':'succeeded',error==='FUNASR_TRANSCRIPTION_FAILED'?null:randomUUID(),error]);
      await root.query(`UPDATE funasr_jobs SET finished_at=now(),gpu_waiting_at=NULL,transcript=$2,error_code=$3 WHERE task_id=$1`,
        [id,text ? {text} : null,error]);
    };
    await settle(first[2].task_id,'第三段',null);
    await settle(first[1].task_id,null,'FUNASR_TRANSCRIPTION_FAILED');
    await settle(first[0].task_id,'第一段',null);
    await a.offline();
    const retry=await jobs();
    expect(retry[0]).toEqual(first[0]);
    expect(retry[2]).toEqual(first[2]);
    expect(retry[1].task_id).not.toBe(first[1].task_id);
    expect(retry[1].gpu_enqueued_at).toEqual(first[1].ready_at);
    await settle(retry[1].task_id,null,'FUNASR_NO_SPEECH');
    await root.query('UPDATE world_sources SET enabled=false WHERE source_key=$1',[sourceKey]);
    expect(await a.offline()).toBe('skipped');
    await root.query('UPDATE world_sources SET enabled=true WHERE source_key=$1',[sourceKey]);
    await a.offline();
    await a.offline();
    expect((await readWorldArticle(reader,a.id))?.parts).toEqual([{part:'transcript',origin:'asr',text:'第一段\n\n第三段'}]);
    const deletion=vi.spyOn(storage,'remove').mockRejectedValueOnce(new Error('temporary OSS failure'));
    await expect(cleanAudio()).rejects.toThrow('WORLD_AUDIO_CLEANUP_FAILED');
    expect(objects.size).toBe(1);
    deletion.mockRestore();
    await cleanAudio();
    expect(objects.size).toBe(0);
    expect((await a.row()).asr_material).toBeNull();
  });

  it('cancels an unassigned transcription on withdrawal and cleans the reserved audio',async()=>{
    const a=await discover();
    const {target,objects}=audioFixture();
    const cleanAudio=worldAudioCleaner(worker,target);
    const lease=(await claim(worker,a.id))!;
    const [part]=await reserveParts(lease,target.bucket,{
      material:{title:'待撤回',author:'作者',description:'',coverUrl:'',publishedMs:0,mediaKind:'video',topics:[],accessMode:'public',parts:[]},
      media:[{id:'1',urls:[]}],
    });
    await preparePart(lease,target,part!,async wav=>writeFile(wav,Buffer.alloc(32044,1)));
    await root.query('UPDATE world_ingest_items SET lease_until=now() WHERE article_id=$1',[a.id]);
    await resumePreparation((await claim(worker,a.id))!,target);
    await requestWithdrawal(worker,a.id);
    await a.offline();
    expect((await worker.query('SELECT t.state FROM tasks t JOIN funasr_jobs j ON t.id=j.task_id WHERE world_article_id=$1',[a.id])).rows)
      .toEqual([{state:'cancelled'}]);
    await cleanAudio();
    expect(objects.size).toBe(0);
    expect(await a.events()).toEqual(['withdrawn']);
  });

  async function preparedArticle() {
    const article=await discover();
    const {target,storage,objects}=audioFixture();
    const lease=(await claim(worker,article.id))!;
    const [part]=await reserveParts(lease,target.bucket,{
      material:{title:'收尾测试',author:'作者',description:'',coverUrl:'',publishedMs:0,mediaKind:'video',topics:[],accessMode:'public',parts:[]},
      media:[{id:'1',urls:[]}],
    });
    await preparePart(lease,target,part!,wav=>writeFile(wav,Buffer.alloc(32044)));
    await registerWorldAsr(lease);
    const {rows:[job]}=await worker.query('SELECT task_id,submission_id FROM funasr_jobs WHERE world_article_id=$1',[article.id]);
    return {article,target,storage,objects,job};
  }

  function fixedAsr(storage:StoragePort,fetchImpl:typeof fetch,db=worker) {
    const config=loadTestConfig('worker',{...process.env,WORKER_QUEUES:'transcription',
      DATABASE_URL:process.env.TEST_DATABASE_WORKER_URL,WORLD_ENABLED:'true',WORLD_REMOTE_ENABLED:'true',
      FUNASR_COMPUTE_PROVIDER:'fixed',FUNASR_COMPUTE_FIXED_BASE_URL:'http://funasr.internal:8000',
      FUNASR_API_TOKEN:'fixture',FUNASR_COMPUTE_CALLBACK_ORIGIN:'https://server.internal'});
    const settings=config.funAsr!;
    if (settings.role!=='worker') throw Error('WORKER_REQUIRED');
    const store=new FunAsrStore(db,new ContentAssetService(db,'fixture',config));
    const asr=new FunAsrJobs(db,settings,{compute:{start:vi.fn(),release:vi.fn(),
      status:async()=>({state:'ready',baseUrl:'http://funasr.internal:8000',slots:2})}},
    new FunAsrClient({apiToken:'fixture',fetchImpl}),storage,'aliyun-oss','fixture',store,new BillingService(db,config));
    const engine=new TaskEngine(db,30_000,{delivery:workerDeliveryPolicy(true)});
    const run=async(id:string)=>{
      const attempt=await engine.claim(id,randomUUID(),'transcription');
      expect(attempt).toBeTruthy();
      await asr.execute(attempt!);
    };
    return {asr,store,run};
  }

  it('returns an expired unclaimed reservation to the pool without spending a part retry',async()=>{
    const {article,storage,job}=await preparedArticle();
    const remoteId=providerTaskId();
    const post=vi.fn(async()=>Response.json({task_id:remoteId},{status:202}));
    const {asr,run,store}=fixedAsr(storage,post);
    await asr.collect();
    await root.query(`UPDATE funasr_jobs SET deadline_at=now()-interval '1 second'
      WHERE task_id=$1 AND allocation_id IS NOT NULL`,[job.task_id]);
    await run(job.task_id);
    expect(post).not.toHaveBeenCalled();
    const {rows:[parked]}=await worker.query(`SELECT t.state,t.attempt_no-t.resume_count AS spent,
      j.allocation_id,j.finished_at,j.gpu_enqueued_at=date_trunc('milliseconds',p.ready_at) AS original_time,p.retries
      FROM funasr_jobs j JOIN world_asr_parts p USING(task_id) JOIN tasks t ON t.id=j.task_id
      WHERE j.task_id=$1`,[job.task_id]);
    expect(parked).toEqual({state:'queued',spent:0,allocation_id:null,finished_at:null,original_time:true,retries:0});
    await asr.collect();
    await run(job.task_id);
    expect(post).toHaveBeenCalledTimes(1);
    await store.receive(job.submission_id,{taskId:remoteId,eventId:providerEventId(),status:'succeeded',error:null,
      result:{text:'恢复成功',durationSeconds:1,processingSeconds:0.1,segments:[],speakers:[]}});
    await run(job.task_id);
    await article.offline();
    expect((await readWorldArticle(reader,article.id))?.parts[0]?.text).toBe('恢复成功');
  });

  it('backs off repeated OSS read failures across slot releases and honors a longer Retry-After',async()=>{
    const {article,storage,job}=await preparedArticle();
    const read=vi.spyOn(storage,'read').mockRejectedValueOnce(Error('timeout')).mockRejectedValueOnce(Error('timeout'));
    const post=vi.fn(async()=>new Response(null,{status:429,headers:{'Retry-After':'90'}}));
    const {asr,run}=fixedAsr(storage,post);
    const delays:number[]=[];
    for (let index=0;index<3;index++) {
      await root.query('UPDATE funasr_jobs SET gpu_waiting_at=now() WHERE task_id=$1',[job.task_id]);
      await asr.collect();
      await run(job.task_id);
      const {rows:[row]}=await worker.query(`SELECT j.allocation_id,extract(epoch FROM j.gpu_waiting_at-a.finished_at)::int AS delay
        FROM funasr_jobs j JOIN tasks t ON t.id=j.task_id
        JOIN task_attempts a ON a.task_id=t.id AND a.attempt_no=t.attempt_no WHERE j.task_id=$1`,[job.task_id]);
      expect(row.allocation_id).toBeNull();
      delays.push(row.delay);
    }
    read.mockRestore();
    await requestWithdrawal(worker,article.id);
    await article.offline();
    expect(post).toHaveBeenCalledTimes(1);
    expect(delays).toEqual([3,6,90]);
  });

  it('publishes a metadata-only article after a silent ASR callback is finalized by the Worker',async()=>{
    const {article,target,storage,objects,job}=await preparedArticle();
    const cleanAudio=worldAudioCleaner(worker,target);
    const remoteId=providerTaskId();
    const {asr,store,run}=fixedAsr(storage,async()=>Response.json({task_id:remoteId},{status:202}));
    await asr.collect();
    await run(job.task_id);
    expect((await worker.query('SELECT remote_task_id FROM funasr_jobs WHERE task_id=$1',[job.task_id])).rows[0].remote_task_id).toBe(remoteId);
    await store.receive(job.submission_id,{taskId:remoteId,eventId:providerEventId(),status:'succeeded',error:null,
      result:{text:'',durationSeconds:1,processingSeconds:0.1,segments:[],speakers:[]}});
    await run(job.task_id);
    await article.offline();
    expect((await readWorldArticle(reader,article.id))?.head.material_state).toBe('metadata_only');
    expect(await article.events()).toEqual(['article_collected']);
    await cleanAudio();
    expect(objects.size).toBe(0);
  });

  it('settles a withdrawn upload that receives a definite 429 after withdrawal has completed',async()=>{
    const {article,target,storage,objects,job}=await preparedArticle();
    const cleanAudio=worldAudioCleaner(worker,target);
    const {asr,run}=fixedAsr(storage,async()=>{
      await requestWithdrawal(worker,article.id);
      await article.offline();
      expect(await article.events()).toEqual(['withdrawn']);
      return new Response(null,{status:429});
    });
    await asr.collect();
    await run(job.task_id);
    const state=async()=>(await worker.query('SELECT state FROM tasks WHERE id=$1',[job.task_id])).rows[0].state;
    if (await state()==='queued') await run(job.task_id);
    expect(await state()).toBe('cancelled');
    await cleanAudio();
    expect(objects.size).toBe(0);
  });

  async function userAudio() {
    const id=randomUUID(),resourceId=randomUUID(),userId=await insertFixtureUser(root);
    const billing=new BillingService(root,loadTestConfig('worker',{...process.env,DATABASE_URL:process.env.TEST_DATABASE_WORKER_URL}));
    await transaction(root,async tx=>{
      await tx.query(`INSERT INTO resources(resource_id,user_id,file_name,mime_type,size_bytes,object_key,object_version,storage_driver,storage_bucket,status)
        VALUES($1,$2,'voice.wav','audio/wav',32044,$1,'v1','aliyun-oss','fixture','ready')`,[resourceId,userId]);
      await enqueueChatTranscription(tx,{userId,traceId:id},{taskId:id,resourceId,chatMediaKind:'audio'},0,billing);
      await tx.query(`INSERT INTO chat_attachment_contents(user_id,resource_id,object_version,task_id)
        VALUES($1,$2,'v1',$3)`,[userId,resourceId,id]);
    });
    return id;
  }

  it('admits the next fixed-endpoint user after either of two running world jobs releases a slot',async()=>{
    const first=await preparedArticle(), second=await preparedArticle();
    // Both articles share the same bucket. Serve their immutable bytes and the user WAV.
    const storage={...first.storage,read:async()=>Readable.from([Buffer.alloc(32044)])};
    const post=vi.fn(async()=>Response.json({task_id:providerTaskId()},{status:202}));
    const {asr,run,store}=fixedAsr(storage,post);
    await asr.collect();
    await run(first.job.task_id);
    await run(second.job.task_id);
    const userId=await userAudio();
    await run(userId);
    expect(post).toHaveBeenCalledTimes(2);
    const deliver=async(id:string)=>{
      const {rows:[job]}=await worker.query('SELECT submission_id,remote_task_id FROM funasr_jobs WHERE task_id=$1',[id]);
      expect(job.remote_task_id).toMatch(/^task_[0-9a-f]{32}$/);
      await store.receive(job.submission_id,{taskId:job.remote_task_id,eventId:providerEventId(),status:'succeeded',error:null,
        result:{text:'片段',durationSeconds:1,processingSeconds:0.1,segments:[],speakers:[]}});
    };
    await deliver(first.job.task_id);
    await root.query('UPDATE tasks SET available_at=now() WHERE id=$1',[userId]);
    await run(userId);
    expect(post).toHaveBeenCalledTimes(3);
    for (const id of [second.job.task_id,userId]) {
      await deliver(id);
      await run(id);
    }
    await run(first.job.task_id);
  });

  it('submits user audio through a single-connection Worker pool while a 64 MiB world PUT is held',async()=>{
    const article=await discover();
    const dbUrl=process.env.TEST_DATABASE_WORKER_URL;
    const db=new pg.Pool({connectionString:dbUrl,max:1,connectionTimeoutMillis:1500});
    const locks=new pg.Pool({connectionString:dbUrl,max:1});
    const {target,storage}=audioFixture();
    let markStarted!:()=>void, release!:()=>void;
    const started=new Promise<void>(resolve=>{markStarted=resolve;});
    const held=new Promise<void>(resolve=>{release=resolve;});
    const put=storage.putFile!.bind(storage);
    storage.putFile=async(...args)=>{markStarted();await held;await put(...args);};
    let upload:Promise<void>|undefined;
    try {
      const lease=(await claim(db,article.id))!;
      const [part]=await reserveParts(lease,target.bucket,{
        material:{title:'后台上传',author:'作者',description:'',coverUrl:'',publishedMs:0,mediaKind:'video',topics:[],accessMode:'public',parts:[]},
        media:[{id:'1',urls:[]}],
      });
      upload=preparePart(lease,{...target,lockPool:locks},part!,wav=>writeFile(wav,Buffer.alloc(64*1024*1024)));
      await Promise.race([started,upload.then(()=>{throw Error('PUT did not start');})]);
      const taskId=await userAudio(),remoteId=providerTaskId();
      const post=vi.fn(async()=>Response.json({task_id:remoteId},{status:202}));
      const {run,store}=fixedAsr({...storage,read:async()=>Readable.from([Buffer.alloc(32044)])},post,db);
      await run(taskId);
      expect(post).toHaveBeenCalledTimes(1);
      const {rows:[job]}=await db.query('SELECT submission_id,remote_task_id FROM funasr_jobs WHERE task_id=$1',[taskId]);
      expect(job.remote_task_id).toBe(remoteId);
      await store.receive(job.submission_id,{taskId:remoteId,eventId:providerEventId(),status:'succeeded',error:null,
        result:{text:'用户录音',durationSeconds:1,processingSeconds:0.1,segments:[],speakers:[]}});
      await run(taskId);
    } finally {
      release();
      try { await upload; } finally { await Promise.all([db.end(),locks.end()]); }
    }
  });

  it('cleans later objects while the first page repeatedly fails, then retries the failed page',async()=>{
    const article=await discover();
    const bucket=randomUUID();
    const {rows}=await root.query(`INSERT INTO world_asr_parts(article_id,ordinal,part_id,object_id,bucket)
      SELECT $1,n,n::text,gen_random_uuid(),$2 FROM generate_series(0,32) n RETURNING object_id`,[article.id,bucket]);
    await root.query("UPDATE world_ingest_items SET next_action='idle',asr_material='{}' WHERE article_id=$1",[article.id]);
    const keys=rows.map(r=>r.object_id as string).sort();
    const {storage}=audioFixture();
    const readHead=storage.head!.bind(storage);
    let fault=true;
    storage.head=async key=>{
      if (fault && !key.includes(keys[32]!)) throw Error('temporary OSS failure');
      return readHead(key);
    };
    const clean=worldAudioCleaner(worker,{storage,bucket});
    await expect(clean()).rejects.toThrow('WORLD_AUDIO_CLEANUP_FAILED');
    await clean();
    expect((await root.query('SELECT count(*)::int AS n FROM world_asr_parts WHERE article_id=$1',[article.id])).rows[0].n).toBe(32);
    fault=false;
    await clean();
    expect((await article.row()).asr_material).toBeNull();
  });

  it('reads fresh block and chunk ranges only after INSERT and verifies both before publication',async()=>{
    const a=await discover('正文。');
    const blocks=vi.spyOn(writer,'readBlocks'), chunks=vi.spyOn(writer,'readChunks');
    const insertBlocks=vi.spyOn(writer,'insertBlocks'), insertChunks=vi.spyOn(writer,'insertChunks');
    try {
      await a.run();
      expect(blocks).toHaveBeenCalledTimes(1);
      expect(insertBlocks).toHaveBeenCalledBefore(blocks);
      await a.offline();
      expect(chunks).toHaveBeenCalledTimes(1);
      expect(insertChunks).toHaveBeenCalledBefore(chunks);
      expect((await a.row()).next_action).toBe('idle');
    } finally {
      blocks.mockRestore(); chunks.mockRestore(); insertBlocks.mockRestore(); insertChunks.mockRestore();
    }
  });

  it('blocks a rewound build counter before inserting into the visible build',async()=>{
    const a=await discover();
    await a.run();
    await a.offline();
    const [head]=await reader.readArticles([2*a.id]);
    const build=head!.active_build_id;
    expect(build).toBeGreaterThan(0);
    expect(await requestRebuild(worker,a.id)).toBe(true);
    const insert=vi.spyOn(writer,'insertChunks');
    try {
      await root.query("UPDATE world_counters SET last_value=$1 WHERE counter_key='build'",[build-1]);
      await expect(a.offline()).rejects.toThrow('WORLD_BUILD_REGRESSION');
      expect(insert).not.toHaveBeenCalled();
      expect(await reader.readArticles([2*a.id])).toEqual([head]);
      expect(await a.row()).toMatchObject({next_action:'blocked',pending_plan:null,lease_token:null});
      expect(await a.events()).toEqual(['article_collected','content_ready']);
    } finally {
      insert.mockRestore();
      await root.query("UPDATE world_counters SET last_value=greatest(last_value,$1) WHERE counter_key='build'",[build]);
    }
  });

  it('does not overwrite a directory changed during indexing even if the input hash is unchanged',async()=>{
    const a=await discover();
    await a.run();
    const [head]=await reader.readArticles([2*a.id]);
    const changed={...head!,published_ms:head!.published_ms+1};
    const insert=writer.insertChunks.bind(writer);
    const race=vi.spyOn(writer,'insertChunks').mockImplementationOnce(async (...args)=>{
      await insert(...args);
      await writer.replaceArticle(changed);
    });
    try {
      await expect(a.offline()).rejects.toThrow('WORLD_STALE_HEAD');
      expect(await reader.readArticles([2*a.id])).toEqual([changed]);
      expect(await a.row()).toMatchObject({next_action:'blocked',last_error_code:'WORLD_STALE_HEAD',lease_token:null});
    } finally { race.mockRestore(); }
  });

  it.each([
    ['reconcile',{stage:'save'}],
    ['index',{stage:'cleanup',previous:1,current:2}],
    ['reconcile',{stage:'cleanup',previous:2,current:1}],
    ['fetch',{remote_rounds:-1}],
  ] as const)('isolates invalid persisted work %s %j but permits withdrawal',async(action,plan)=>{
    const a=await discover();
    await root.query('UPDATE world_ingest_items SET next_action=$2,pending_plan=$3 WHERE article_id=$1',[a.id,action,plan]);
    await expect(a.run()).rejects.toThrow('WORLD_PLAN_INVALID');
    expect(await a.row()).toMatchObject({next_action:'blocked',last_error_code:'WORLD_PLAN_INVALID',lease_token:null});
    expect(await a.events()).toEqual([]);
    expect(await requestWithdrawal(worker,a.id)).toBe(true);
    await a.offline();
    expect(await a.events()).toEqual(['withdrawn']);
  });

  it('preserves a remote metadata-only decision across a lost reply and an offline recovery',async()=>{
    const a=await discover('');
    const replace=writer.replaceArticle.bind(writer);
    const lost=vi.spyOn(writer,'replaceArticle').mockImplementationOnce(async head=>{
      await replace(head);
      throw Error('LOST_ACK');
    });
    try {
      await expect(processWorldItem(worker,writer,a.id,{...authorizedWorldProvider(feed(a.work)),remote:true}))
        .rejects.toThrow('LOST_ACK');
      await a.due();
      await a.offline();
      expect(lost).toHaveBeenCalledTimes(1);
      expect(await a.row()).toMatchObject({next_action:'idle',pending_plan:null});
      expect(await a.events()).toEqual(['article_collected']);
    } finally { lost.mockRestore(); }
  });

  it('does not spend the provider failure budget on unrelated storage failures',async()=>{
    const a=await discover();
    await root.query("UPDATE world_ingest_items SET attempts=4,last_error_code='WORLD_IO_FAILED' WHERE article_id=$1",[a.id]);
    const run=()=>processWorldItem(worker,writer,a.id,{remote:true,async detail(_item,_signal,lease){
      await lease!.beginRemoteRound();
      throw new WorldProviderError('WORLD_ASR_FAILED');
    }});
    for (let n=1;n<=5;n++) {
      await a.due();
      await expect(run()).rejects.toThrow('WORLD_ASR_FAILED');
      expect(await a.row()).toMatchObject({next_action:n===5?'blocked':'fetch',pending_plan:{remote_rounds:n}});
    }
  });

  it('debits remote rounds once per lease, including crashes, without exhausting retries just waiting for CPU',async()=>{
    const a=await discover();
    const waiting=await claim(worker,a.id);
    await waiting!.fail('WORLD_ASR_WAITING',false);
    expect(await a.row()).toMatchObject({pending_plan:null,attempts:0});
    for (let i=1;i<=5;i++) {
      await a.due();
      const lease=(await claim(worker,a.id))!;
      await Promise.all([lease.beginRemoteRound(),lease.beginRemoteRound()]);
      expect((await a.row()).pending_plan).toEqual({remote_rounds:i});
      await root.query("UPDATE world_ingest_items SET lease_until=now()-interval '1 second' WHERE article_id=$1",[a.id]);
    }
    let requests=0;
    const run=()=>processWorldItem(worker,writer,a.id,{remote:true,async detail(_item,_signal,lease) {
      await lease!.beginRemoteRound();
      requests++;
      throw new Error('UNEXPECTED_CALL');
    }});
    await expect(run()).rejects.toThrow('WORLD_REMOTE_ROUND_LIMIT');
    expect(requests).toBe(0);
    expect(await a.row()).toMatchObject({next_action:'blocked',last_error_code:'WORLD_REMOTE_ROUND_LIMIT'});
  });

  it('reconciles a lost withdrawal acknowledgement without reopening or inserting twice',async()=>{
    const a=await discover();
    await a.run();
    expect(await requestWithdrawal(worker,a.id)).toBe(true);
    const insert=writer.insertWithdrawal.bind(writer);
    const lost=vi.spyOn(writer,'insertWithdrawal').mockImplementationOnce(async (...args)=>{
      await insert(...args);
      throw Error('LOST_ACK');
    });
    try {
      await expect(a.offline()).rejects.toThrow('LOST_ACK');
      expect(await readWorldArticle(reader,a.id)).toBeUndefined();
      expect(await a.row()).toMatchObject({next_action:'revoke',lease_token:null});
      expect(await a.events()).toEqual(['article_collected','content_ready']);
      await a.due();
      await a.offline();
      expect(lost).toHaveBeenCalledTimes(1);
      expect(await a.events()).toEqual(['article_collected','content_ready','withdrawn']);
      expect(await readWorldArticle(reader,a.id)).toBeUndefined();
    } finally { lost.mockRestore(); }
  });

  it('keeps independent search, metadata and withdrawal consumers running while ASR and Bilibili search are blocked',async()=>{
    if (!/^redis:\/\/127\.0\.0\.1:\d+\/15$/.test(process.env.REDIS_QUEUE_URL!)) throw Error('ISOLATED_REDIS_REQUIRED');
    const candidate=await discover(), other=await discover();
    await other.run();
    const cfg=loadTestConfig('worker',{...process.env,DATABASE_URL:process.env.TEST_DATABASE_WORKER_URL,
      WORKER_QUEUES:'maintenance',REDIS_KEY_PREFIX:'isolate-'+tagId,WORLD_ENABLED:'true',WORLD_REMOTE_ENABLED:'true',
      STORAGE_DRIVER:'aliyun-oss',STORAGE_ALIYUN_OSS_ENDPOINT:'https://oss-cn-beijing.aliyuncs.com',
      STORAGE_ALIYUN_OSS_BUCKET:'fixture',ALIYUN_RAM_ACCESS_KEY_ID:'fixture',ALIYUN_RAM_ACCESS_KEY_SECRET:'fixture',
      JUSTONE_API_TOKEN:'fixture',TIKHUB_API_TOKEN:'fixture',FUNASR_API_TOKEN:'fixture',
      FUNASR_COMPUTE_PROVIDER:'fixed',FUNASR_COMPUTE_CALLBACK_ORIGIN:'https://server.internal',
      FUNASR_COMPUTE_FIXED_BASE_URL:'http://funasr.internal:8000',
      MANTICORE_TOKEN:process.env.TEST_MANTICORE_WRITER,MANTICORE_URL:endpoint});
    const publisher=new QueuePublisher(cfg);
    let release!:()=>void;
    const gate=new Promise<void>(resolve=>{release=resolve;});
    const seen:unknown[]=[];
    const workers=new TaskWorkers(worker,cfg,new TaskEngine(worker),{queueJobs:{
      'world-transcribe:world.process':{run:async job=>{seen.push(job.data);await gate;}},
      'world-search-bilibili:world.process':{run:async job=>{seen.push(job.data);await gate;}},
      'world-search-douyin:world.process':{run:async job=>{seen.push(job.data);}},
      'world-search-xiaohongshu:world.process':{run:async job=>{seen.push(job.data);}},
      'world-collect:world.process':{run:async job=>{seen.push(job.data);}},
      'maintenance:world.process':{run:async job=>{seen.push(job.data);await other.offline();}},
    }});
    const publish=(id:number)=>scheduleWorld(scheduler,true,async(jobs,collection)=>{
      const batch=jobs.filter(j=>'articleId' in j && j.articleId===String(id));
      if (batch.length) await publisher.wakeWorld(batch,collection);
    },true);
    try {
      await publisher.queues.get('maintenance')!.waitUntilReady();
      await vi.waitFor(()=>expect(workers.healthy()).toBe(true),{timeout:5000});
      await publish(candidate.id);
      await vi.waitFor(()=>expect(seen).toEqual([{articleId:String(candidate.id)}]),{timeout:5000});
      expect(await requestWithdrawal(worker,other.id)).toBe(true);
      await publish(other.id);
      // The marker becomes visible before the Worker can commit its PG event.
      await vi.waitFor(async()=>{
        expect(await readWorldArticle(reader,other.id)).toBeUndefined();
        expect(await other.events()).toContain('withdrawn');
      },{timeout:5000});
      expect(seen).toEqual([{articleId:String(candidate.id)},{articleId:String(other.id)}]);
      await publisher.wakeWorld([{sourceKey:'bilibili'}],'world-search-bilibili');
      await vi.waitFor(()=>expect(seen).toContainEqual({sourceKey:'bilibili'}));
      await publisher.wakeWorld([{sourceKey:'douyin'}],'world-search-douyin');
      await publisher.wakeWorld([{sourceKey:'xiaohongshu'}],'world-search-xiaohongshu');
      await publisher.wakeWorld([{articleId:'900'}],'world-collect');
      await vi.waitFor(()=>expect(seen).toEqual(expect.arrayContaining([
        {sourceKey:'douyin'},{sourceKey:'xiaohongshu'},{articleId:'900'},
      ])),{timeout:5000});
    } finally {
      release();
      await workers.close();
      await publisher.close();
    }
  },20000);

  it('shares a search hit across workers, uploads one audio stream and indexes only the transcript',async()=>{
    const redis=process.env.REDIS_QUEUE_URL!;
    if (!/^redis:\/\/127\.0\.0\.1:\d+\/15$/.test(redis)) throw Error('ISOLATED_REDIS_REQUIRED');
    const key='douyin:topic:'+tagId;
    const config=loadTestConfig('worker',{...process.env,DATABASE_URL:process.env.TEST_DATABASE_WORKER_URL,
      REDIS_KEY_PREFIX:'remote-'+tagId,WORLD_ENABLED:'true',WORLD_REMOTE_ENABLED:'true',
      STORAGE_DRIVER:'aliyun-oss',STORAGE_ALIYUN_OSS_ENDPOINT:'https://oss-cn-beijing.aliyuncs.com',
      STORAGE_ALIYUN_OSS_BUCKET:'fixture',ALIYUN_RAM_ACCESS_KEY_ID:'fixture',ALIYUN_RAM_ACCESS_KEY_SECRET:'fixture',
      JUSTONE_API_TOKEN:'fixture-jo',TIKHUB_API_TOKEN:'fixture-tik',FUNASR_API_TOKEN:'fixture-asr',
      FUNASR_COMPUTE_PROVIDER:'fixed',FUNASR_COMPUTE_CALLBACK_ORIGIN:'https://server.internal',
      FUNASR_COMPUTE_FIXED_BASE_URL:'http://funasr.internal:8000',
      MANTICORE_TOKEN:process.env.TEST_MANTICORE_WRITER,MANTICORE_URL:endpoint});
    const cache=new Redis(redis);
    const workId='7589815227173645678';
    const signed='https://v1.zjcdn.com/video.mp4?expires=fixture-sensitive';
    const info={aweme_id:workId,aweme_type:0,status:{is_private:false,is_delete:false},
      desc:'搜索摘要',author:{nickname:'作者'},video:{play_addr_h264:{url_list:[signed]}}};
    const transcript='机器人技术的音轨原文。';
    const paths:string[]=[];
    let keyword='',body='',auth='';
    const {storage,objects,target}=audioFixture();
    const cleanAudio=worldAudioCleaner(worker,target);
    const remoteId=providerTaskId();
    const fetchImpl:typeof fetch=async(input,init)=>{
      const url=new URL(String(input));
      paths.push(url.pathname);
      if (url.hostname==='api.justoneapi.com') {
        keyword=url.searchParams.get('keyword')!;
        return Response.json({code:0,data:{business_config:{has_more:0},business_data:[{type:1,data:{aweme_info:info}}]}});
      }
      if (url.host!=='funasr.internal:8000') throw new Error('UNEXPECTED_ENDPOINT');
      auth=new Headers(init?.headers).get('authorization')!;
      body=await new Response(init?.body).text();
      return Response.json({task_id:remoteId},{status:202});
    };
    const metrics=new ApplicationMetrics(config);
    const search=worldHandler(worker,config,{cache,fetchImpl})!;
    const collect=worldHandler(worker,config,{cache,fetchImpl,target,audio:async(platform,urls,wav,_directory,signal)=>{
      signal.throwIfAborted();
      expect([platform,urls]).toEqual(['douyin',[signed]]);
      await writeFile(wav,Buffer.alloc(32044,1));
    }})!;
    try {
      await root.query("INSERT INTO collection_topics(platform,tag_id) VALUES('douyin',$1)",[tagId]);
      await root.query("UPDATE collection_config SET platforms=jsonb_set(platforms,'{douyin,enabled}','true') WHERE singleton");
      await syncWorldSources(scheduler,['bilibili','douyin']);
      await root.query('UPDATE world_sources SET next_run_at=now() WHERE source_key=$1',[key]);
      await search({sourceKey:key},'world-collect');
      await search({sourceKey:key},'world-search-bilibili');
      expect(paths).toHaveLength(0);
      await withApplicationMetrics(metrics,()=>search({sourceKey:key},'world-search-douyin'));
      expect(keyword).toBe('技术');
      const [cached]=await cache.keys(config.queuePrefix+':world:play:*');
      expect(await cache.ttl(cached!)).toBeGreaterThan(0);
      expect(await cache.get(cached!)).not.toContain('fixture-sensitive');
      const row=async()=>(await worker.query("SELECT * FROM world_ingest_items WHERE platform='douyin' AND platform_item_id=$1",[workId])).rows[0];
      const articleId=String((await row()).article_id);
      expect(JSON.stringify(await row())).not.toContain('fixture-sensitive');
      await withApplicationMetrics(metrics,async()=>{
        await collect({articleId},'world-collect');
        expect(await row()).toMatchObject({next_action:'fetch',pending_plan:null,attempts:0,lease_token:null});
        await Promise.all([collect({articleId},'world-transcribe'),collect({articleId},'world-transcribe')]);
        expect(await row()).toMatchObject({next_action:'waiting_asr',lease_token:null,attempts:0});
        expect(objects.size).toBe(1);
        const {rows:[job]}=await worker.query('SELECT * FROM funasr_jobs WHERE world_article_id=$1',[articleId]);
        const store=new FunAsrStore(worker,new ContentAssetService(worker,'fixture',config));
        const settings=config.funAsr!;
        if (settings.role!=='worker') throw new Error('WORKER_REQUIRED');
        const asr=new FunAsrJobs(worker,settings,{compute:{
          start:vi.fn(),release:vi.fn(),status:async()=>({state:'ready',baseUrl:'http://funasr.internal:8000',slots:2}),
        }},new FunAsrClient({apiToken:settings.apiToken,fetchImpl}),storage,'aliyun-oss','fixture',store,new BillingService(worker,config));
        const engine=new TaskEngine(worker,30_000,{delivery:workerDeliveryPolicy(true)});
        await asr.collect();
        const read=vi.spyOn(storage,'read').mockRejectedValueOnce(new Error('OSS unavailable'));
        await asr.execute((await engine.claim(job.task_id,randomUUID(),'transcription',true))!);
        read.mockRestore();
        const {rows:[parked]}=await worker.query(`SELECT t.external_state,t.available_at='infinity' AS parked,
          j.gpu_waiting_at>now() AS backing_off,j.gpu_enqueued_at,j.allocation_id,j.upload_attempts
          FROM tasks t JOIN funasr_jobs j ON j.task_id=t.id WHERE t.id=$1`,[job.task_id]);
        expect(parked).toEqual({external_state:'none',parked:true,backing_off:true,gpu_enqueued_at:job.gpu_enqueued_at,
          allocation_id:null,upload_attempts:0});
        await root.query('UPDATE funasr_jobs SET gpu_waiting_at=now() WHERE task_id=$1',[job.task_id]);
        await asr.collect();
        await asr.execute((await engine.claim(job.task_id,randomUUID(),'transcription',true))!);
        const receipt={eventId:providerEventId(),taskId:remoteId,status:'succeeded' as const,error:null,
          result:{text:transcript,durationSeconds:1,processingSeconds:0.2,segments:[],speakers:[]}};
        await Promise.all([store.receive(job.submission_id,receipt),store.receive(job.submission_id,receipt)]);
        await asr.execute((await engine.claim(job.task_id,randomUUID(),'transcription'))!);
        const ready:WorldWake[]=[];
        await scheduleWorld(scheduler,true,async jobs=>{ready.push(...jobs);},true);
        expect(ready).toContainEqual({articleId});
        const failed=vi.spyOn(writer,'insertBlocks').mockRejectedValueOnce(new Error('temporary outage'));
        await expect(processWorldItem(worker,writer,Number(articleId))).rejects.toThrow('temporary outage');
        failed.mockRestore();
        await cleanAudio();
        expect(objects.size).toBe(1);
        await root.query('UPDATE world_ingest_items SET due_at=now() WHERE article_id=$1',[articleId]);
        await collect({articleId},'world-collect');
        await collect({articleId});
        await cleanAudio();
        expect(objects.size).toBe(0);
      });
      const ingestion=await metrics.registry.metrics();
      expect(ingestion).toMatch(/world_changes_total\{[^}]*event="content_ready"[^}]*\} 1\n/);
      expect(ingestion).toMatch(/world_jobs_total\{[^}]*stage="discovery"[^}]*\} 1\n/);
      expect(paths).toEqual(['/api/douyin/search-video/v4','/v1/tasks']);
      expect(auth).toBe('Bearer fixture-asr');
      expect(body).toContain('callback_url');
      expect(await row()).toMatchObject({next_action:'idle',pending_plan:null});
      const article=await readWorldArticle(reader,Number(articleId));
      expect(article?.parts).toEqual([{origin:'asr',part:'transcript',text:transcript}]);
      expect(article?.head.active_build_id).toBeGreaterThan(0);
      expect(JSON.stringify(article)).not.toContain('fixture-sensitive');
      const tls=await worldTlsFixture();
      try {
        let calls=0;
        const app=await buildApiServer({dependencies:dependencies(),config:loadTestConfig('api-server',{
          ...tls.flags,WORLD_SAG2_ENABLED:'true',WORLD_SAG2_MAX_HOPS:'0',TYPESAFE_API_KEY:'test-only',JEV_MODEL:'jev-1.16.0',
        }),jevFetch:async (_url,init)=>{
          calls++;
          const input=JSON.parse(String(init?.body));
          return Response.json({model:input.model,usage:{input_tokens:100,output_tokens:10},
            answers:Object.fromEntries(Object.keys(input.questions).map(k=>[k,{type:'noul',noul:0.9}]))});
        }});
        try {
          await app.ready();
          const payload={query:'机器人技术 音轨原文',platforms:['douyin'],strategy:'sag2'};
          const direct=await tls.post('reader',searchPath,payload,{'x-allow-jev':'true'});
          expect(JSON.parse(direct.body).data).toMatchObject({executedStrategy:'direct',stopReason:'disabled'});
          expect(calls).toBe(0);
          const ranked=JSON.parse((await tls.post('research',searchPath,payload)).body).data;
          expect(ranked).toMatchObject({executedStrategy:'sag2',scoringRounds:1});
          expect(calls).toBe(1);
          const hit=ranked.items.find((item:{articleId:string})=>item.articleId===articleId);
          const back=await tls.post('research',citationPath,hit.evidence[0].citation);
          expect(JSON.parse(back.body).data.text).toBe(transcript);
          const counters=await app.metrics.registry.metrics();
          expect(counters).toMatch(/world_jev_tokens_total\{[^}]*direction="input"[^}]*\} 100\n/);
          expect(counters).toMatch(/world_search_requests_total\{[^}]*reason="disabled"[^}]*\} 1\n/);
          expect(counters).not.toContain(transcript);
          expect(counters).not.toContain('research');
          await app.lifecycle.drain();
          await expect(tls.post('reader',searchPath,payload)).rejects.toThrow();
        } finally { await app.close(); }
      } finally { tls.close(); }
    } finally {
      cache.disconnect();
      await root.query("DELETE FROM collection_topics WHERE platform='douyin' AND tag_id=$1",[tagId]);
      await root.query('UPDATE world_sources SET enabled=false WHERE source_key=$1',[key]);
    }
  },15000);

  it('queues only an ID, reads without PG, rebuilds after losing the input and retires old fragments',async()=>{
    const a=await discover();
    const dir=await mkdtemp(join(tmpdir(),'huahuo-world-'));
    const file=join(dir,'authorized.json');
    const redis=process.env.REDIS_QUEUE_URL!;
    if (!/^redis:\/\/127\.0\.0\.1:\d+\/15$/.test(redis)) throw Error('ISOLATED_REDIS_REQUIRED');
    const config=loadTestConfig('worker',{...process.env, DATABASE_URL:process.env.TEST_DATABASE_WORKER_URL,
      REDIS_KEY_PREFIX:'world-'+tagId, WORLD_ENABLED:'true',WORLD_SOURCE_FILE:file,
      MANTICORE_TOKEN:process.env.TEST_MANTICORE_WRITER,MANTICORE_URL:endpoint});
    const publisher=new QueuePublisher(config);
    const handle=worldHandler(worker,config)!;
    const connection=new Redis(redis,{maxRetriesPerRequest:null});
    const seen:unknown[]=[];
    const consumer=new Worker('maintenance',async job=>{
      seen.push(job.data);
      await handle(job.data);
    },{connection,prefix:config.queuePrefix});
    const wake=async(jobs:WorldWake[])=>publisher.wakeWorld(jobs.filter(j=>'articleId' in j && j.articleId===String(a.id)));
    try {
      await writeFile(file,JSON.stringify(feed(a.work)));
      await publisher.queues.get('maintenance')!.waitUntilReady();
      await consumer.waitUntilReady();
      await scheduleWorld(scheduler,true,wake);
      await vi.waitFor(async()=>expect((await a.row()).next_action).toBe('index'),{timeout:5000});
      expect(seen).toEqual([{articleId:String(a.id)}]);
      expect((await readWorldArticle(reader,a.id))?.head.active_build_id).toBe(0);
      expect(await a.events()).toEqual(['article_collected','content_ready']);
    } finally {
      await consumer.close(); connection.disconnect(); await publisher.close();
      await rm(dir,{recursive:true,force:true});
    }
    const writes=vi.spyOn(writer,'insertChunks');
    expect(await a.offline()).toBe('done');
    const chunks=writes.mock.calls[0]![0];
    writes.mockRestore();
    expect(chunks).toHaveLength(6);
    const c=chunks[3]!;
    expect(c.last_block_id).toBe(c.first_block_id+1);
    const citation=await readWorldFragment(reader,c.id);
    expect(citation).toMatchObject({start:3948,end:4450,text:subtitle.slice(3948,4450)});
    const query=await new ManticoreClient({url:endpoint!,token:process.env.TEST_MANTICORE_READER!},'WORLD')
      .post('search',JSON.stringify({table:worldTables.chunks,query:{bool:{must:[
        {equals:{id:c.id}},{match:{body_terms:'x7'}},
      ]}}}));
    expect(query).toMatchObject({hits:{total:1}});
    expect(await requestRebuild(worker,a.id)).toBe(true);
    await a.offline();
    expect(await readWorldFragment(reader,c.id)).toBeUndefined();
    await a.due(); await a.offline();
    expect(await reader.readChunks([c.id])).toEqual([]);
    expect(await readWorldCitation(reader,citation!)).toEqual(citation);
    expect(await a.events()).toEqual(['article_collected','content_ready']);
    expect(await requestWithdrawal(worker,a.id)).toBe(true);
    await a.offline();
    expect(await readWorldArticle(reader,a.id)).toBeUndefined();
    expect(await readWorldCitation(reader,citation!)).toBeUndefined();
    expect(await requestRebuild(worker,a.id)).toBe(false);
    expect(await a.run()).toBe('skipped');
    expect(await a.events()).toEqual(['article_collected','content_ready','withdrawn']);
  },20_000);

  it('renews only a live lease and rejects a stale completion after takeover',async()=>{
    const a=await discover();
    const lease=(await claim(worker,a.id))!;
    const until=(await a.row()).lease_until;
    await root.query("UPDATE world_ingest_items SET lease_until=now()+interval '1 second' WHERE article_id=$1",[a.id]);
    await lease.renew();
    expect((await a.row()).lease_until.getTime()).toBeGreaterThanOrEqual(until.getTime());
    await root.query('UPDATE world_ingest_items SET lease_until=now() WHERE article_id=$1',[a.id]);
    expect(await a.run()).toBe('done');
    await expect(lease.renew()).rejects.toThrow('WORLD_LEASE_LOST');
    await expect(lease.finish('idle',(await a.row()).input_hash)).rejects.toThrow('WORLD_LEASE_LOST');
    expect((await a.row()).next_action).toBe('index');
  });

  it('repairs a partial batch without mixing sources and prevents concurrent claims',async()=>{
    const a=await discover();
    const insert=writer.insertBlocks.bind(writer);
    const fault=vi.spyOn(writer,'insertBlocks').mockImplementationOnce(async rows=>{
      await insert([rows[0]!]); throw Error('PARTIAL_WRITE');
    });
    await expect(a.run()).rejects.toThrow('PARTIAL_WRITE');
    expect(await readWorldArticle(reader,a.id)).toBeUndefined();
    const plan=(await a.row()).pending_plan;
    expect(JSON.stringify(plan)).not.toContain('甲甲');
    expect(plan.hashes).toHaveLength(2);
    await root.query('UPDATE collection_config SET enabled=false WHERE singleton');
    try {
      await a.due();
      const detail=vi.fn();
      await expect(processWorldItem(worker,writer,a.id,{detail})).rejects.toThrow('WORLD_SOURCE_PAUSED');
      expect(detail).not.toHaveBeenCalled();
    } finally { await root.query('UPDATE collection_config SET enabled=true WHERE singleton'); }
    await a.due();
    expect((await Promise.all([a.run(),a.run()])).sort()).toEqual(['done','skipped']);
    expect(fault.mock.calls[1]![0]).toHaveLength(1);
    fault.mockRestore();
    expect((await readWorldArticle(reader,a.id))?.parts[0]?.text).toBe(subtitle);
    expect(await a.events()).toEqual(['article_collected','content_ready']);
  });

  it('does not reissue a directory replace after a lost reply or duplicate an event',async()=>{
    const a=await discover('🚀 中文 \t X7\r\n');
    const replace=writer.replaceArticle.bind(writer);
    const lost=vi.spyOn(writer,'replaceArticle').mockImplementation(async head=>{
      await replace(head); throw Error('LOST_ACK');
    });
    await expect(a.run()).rejects.toThrow('LOST_ACK');
    expect(await a.events()).toEqual([]);
    expect((await readWorldArticle(reader,a.id))?.parts[0]?.text).toBe(a.work.subtitle);
    await a.due(); await a.offline();
    expect(await a.events()).toEqual(['article_collected','content_ready']);
    await expect(a.offline()).rejects.toThrow('LOST_ACK');
    await a.due(); await a.offline();
    expect(lost).toHaveBeenCalledTimes(2);
    lost.mockRestore();
    expect((await a.row()).next_action).toBe('idle');
    expect(await a.events()).toEqual(['article_collected','content_ready']);
  });

  it('will not re-send an unresolved head change, even when the lease is recovered',async()=>{
    const a=await discover();
    const fault=vi.spyOn(writer,'replaceArticle').mockRejectedValueOnce(Error('UNCONFIRMED'));
    await expect(a.run()).rejects.toThrow('UNCONFIRMED');
    await a.due();
    await expect(a.offline()).rejects.toThrow('WORLD_HEAD_UNCONFIRMED');
    expect(fault).toHaveBeenCalledTimes(1);
    const [head] = fault.mock.calls[0]!;
    fault.mockRestore();
    expect(await readWorldArticle(reader,a.id)).toBeUndefined();
    expect(await a.events()).toEqual([]);
    await writer.replaceArticle(head); // the delayed write eventually lands
    await a.due(); await a.offline();
    expect(await a.events()).toEqual(['article_collected','content_ready']);
  });

  it('refuses to mix a new input into an incomplete batch',async()=>{
    const a=await discover();
    const insert=writer.insertBlocks.bind(writer);
    const fault=vi.spyOn(writer,'insertBlocks').mockImplementationOnce(async rows=>{
      await insert([rows[0]!]); throw Error('PARTIAL_WRITE');
    });
    await expect(a.run()).rejects.toThrow('PARTIAL_WRITE');
    fault.mockRestore();
    await a.due();
    const changed = authorizedWorldProvider(feed({...a.work,subtitle:subtitle.slice(0,-1)+'变'}));
    await expect(processWorldItem(worker,writer,a.id,changed)).rejects.toThrow('WORLD_CHANGED_SOURCE');
    expect((await a.row()).next_action).toBe('blocked');
    expect(await readWorldArticle(reader,a.id)).toBeUndefined();
    expect(await a.events()).toEqual([]);
  });

  it('does not expose an unverified build or allow a paused indexer to undo withdrawal',async()=>{
    const a=await discover();
    await a.run(); await a.offline();
    const before=await readWorldArticle(reader,a.id);
    expect(await requestRebuild(worker,a.id)).toBe(true);
    const write=writer.insertChunks.bind(writer);
    const fault=vi.spyOn(writer,'insertChunks').mockImplementationOnce(async rows=>{
      await write(rows.slice(0,1)); throw Error('INDEX_INTERRUPTED');
    });
    await expect(a.offline()).rejects.toThrow('INDEX_INTERRUPTED');
    const partial = fault.mock.calls[0]![0][0]!;
    fault.mockRestore();
    expect(await readWorldFragment(reader,partial.id)).toBeUndefined();
    expect(await readWorldArticle(reader,a.id)).toEqual(before);
    await a.due();
    const race=vi.spyOn(writer,'insertChunks').mockImplementationOnce(async rows=>{
      await write(rows);
      await requestWithdrawal(worker,a.id);
      await a.offline();
    });
    await expect(a.offline()).rejects.toThrow('WORLD_LEASE_LOST');
    race.mockRestore();
    expect(await readWorldArticle(reader,a.id)).toBeUndefined();
    expect(await a.events()).toEqual(['article_collected','content_ready','withdrawn']);
  });

  it('finishes a remote work with no speech once and refuses index rebuilds without source text',async()=>{
    const a=await discover('');
    const provider={...authorizedWorldProvider(feed(a.work)),remote:true};
    const detail=vi.spyOn(provider,'detail');
    await processWorldItem(worker,writer,a.id,provider);
    expect(await a.row()).toMatchObject({next_action:'idle',pending_plan:null});
    expect(await requestRebuild(worker,a.id)).toBe(false);
    expect(await processWorldItem(worker,writer,a.id,provider)).toBe('skipped');
    expect(detail).toHaveBeenCalledTimes(1);
    expect(await a.events()).toEqual(['article_collected']);
    expect((await readWorldArticle(reader,a.id))?.head.material_state).toBe('metadata_only');
  });

  it('keeps metadata separate and emits content_ready once when material arrives',async()=>{
    const a=await discover('');
    await a.run();
    expect((await readWorldArticle(reader,a.id))?.parts).toEqual([]);
    expect(await a.events()).toEqual(['article_collected']);
    await a.due();
    await processWorldItem(worker,writer,a.id,authorizedWorldProvider(feed({...a.work,subtitle})));
    await a.offline();
    expect((await readWorldArticle(reader,a.id))?.parts[0]?.text).toBe(subtitle);
    expect(await a.events()).toEqual(['article_collected','content_ready']);
  });

  it('measures a bounded synthetic backlog and verifies the incremental cursor across pages',async()=>{
    const before=await root.query('SELECT last_value FROM world_counters WHERE counter_key=$1',['change']);
    const cursor=before.rows[0].last_value;
    const rows=[];
    for (const length of [800,6000,50_000]) {
      const text='双目视觉 X7🚀。\r\n'.repeat(Math.ceil(length/11));
      const raw=Array.from(text).slice(0,length).join('');
      for (let i=0;i<4;i++) rows.push(await discover(raw));
    }
    const started=performance.now();
    const times:number[]=[];
    let blocks=0;
    let chunks:number;
    const inserts=vi.spyOn(writer,'insertChunks');
    try {
      for (const a of rows) {
        const start=performance.now();
        await a.run();
        const read=await readWorldArticle(reader,a.id);
        expect(read?.parts[0]?.text).toBe(a.work.subtitle);
        blocks+=JSON.parse(read!.head.parts_json)[0].block_count;
        await a.offline();
        times.push(performance.now()-start);
      }
      chunks=inserts.mock.calls.reduce((n,[group])=>n+group.length,0);
    } finally { inserts.mockRestore(); }
    const elapsed=Math.round(performance.now()-started);
    const first=await worldChanges(api,cursor,7);
    const rest=await worldChanges(api,first.at(-1)!.cursor_id);
    const changes=[...first,...rest];
    expect(changes.map(e=>e.article_id)).toEqual(rows.flatMap(a=>[String(a.id),String(a.id)]));
    expect(new Set(changes.map(e=>e.cursor_id)).size).toBe(24);
    expect(blocks).toBe(64);
    expect(chunks).toBeGreaterThan(blocks);
    console.log({articles:rows.length,blocks,chunks,elapsedMs:elapsed,maxMs:Math.ceil(Math.max(...times))});
  },30_000);
});
