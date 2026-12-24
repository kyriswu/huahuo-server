import { randomUUID } from 'node:crypto';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Readable } from 'node:stream';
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
      return Response.json({text:transcript});
    };
    const metrics=new ApplicationMetrics(config);
    const search=worldHandler(worker,config,{cache,fetchImpl})!;
    const collect=worldHandler(worker,config,{cache,fetchImpl,audio:async(platform,urls,signal,consume)=>{
      signal.throwIfAborted();
      expect([platform,urls]).toEqual(['douyin',[signed]]);
      const data=Buffer.from('RIFF-fixture');
      return consume({sizeBytes:data.length,body:Readable.from([data]),filename:'audio.wav',mimeType:'audio/wav'});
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
        await collect({articleId});
      });
      const ingestion=await metrics.registry.metrics();
      expect(ingestion).toMatch(/world_changes_total\{[^}]*event="content_ready"[^}]*\} 1\n/);
      expect(ingestion).toMatch(/world_jobs_total\{[^}]*stage="discovery"[^}]*\} 1\n/);
      expect(paths).toEqual(['/api/douyin/search-video/v4','/v1/transcriptions']);
      expect(auth).toBe('Bearer fixture-asr');
      expect(body).toContain('RIFF-fixture');
      expect(body).not.toContain('callback_url');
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
    expect(citation).toMatchObject({start:3950,end:4450,text:subtitle.slice(3950,4450)});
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
