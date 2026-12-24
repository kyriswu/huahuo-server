import { randomUUID } from 'node:crypto';
import pg from 'pg';
import Fastify from 'fastify';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { loadConfig } from '../../src/config/config.js';
import { env } from '../helpers.js';
import { createJevClient } from '../../src/lib/jev/index.js';
import { startNewsTagging } from '../../src/modules/news-tagging/worker.js';
import { ManticoreWorldStore } from '../../src/integrations/search-index/world.js';
import { syncWorldSources } from '../../src/modules/external-world/discovery.js';
import { processWorldItem } from '../../src/modules/external-world/ingest.js';
import { requestWithdrawal } from '../../src/modules/external-world/ledger.js';
import { authorizedWorldProvider } from '../../src/modules/external-world/provider.js';
import { createClassifier } from '../../src/modules/news-tagging/classifier.js';
import { createJevJudge } from '../../src/modules/news-tagging/jev.js';
import { processNext, worldReader } from '../../src/modules/news-tagging/processor.js';
import { claimJob, finishJob, loadCatalog, receiveChanges, requeueArticle } from '../../src/modules/news-tagging/repository.js';

const endpoint = process.env.TEST_MANTICORE_URL;
function pool(role: string) {
  const url = new URL(process.env['TEST_DATABASE_'+role+'_URL']!);
  if (url.hostname!=='127.0.0.1' || !url.port || url.search || url.hash || !/^\/huahuo_test_[a-f0-9]{32}$/.test(url.pathname) ||
    url.username!=='huahuo_'+(role==='MIGRATION'?'migrator':role.toLowerCase())) throw Error('ISOLATED_DATABASE_REQUIRED');
  return new pg.Pool({connectionString:url.href});
}

describe.skipIf(!endpoint)('news tagging on PostgreSQL and Manticore with a local judge', () => {
  const root = randomUUID(), parent = randomUUID(), leaf = randomUUID(), other = randomUUID();
  const source = 'bilibili:topic:'+parent;
  let owner: pg.Pool, worker: pg.Pool, scheduler: pg.Pool, store: ManticoreWorldStore;
  let previous: {enabled:boolean;platforms:unknown;cursor_id:string;eligible_from:Date|null};
  const signal = new AbortController().signal;
  const state = async (id:string) => (await owner.query('SELECT * FROM news_tagging_jobs WHERE article_id=$1',[id])).rows[0];
  const visible = async (id:string) => (await worker.query('SELECT tag_id FROM news_active_article_tags WHERE article_id=$1',[id])).rows.map(t=>t.tag_id);
  beforeAll(async () => {
    if (!endpoint || !/^http:\/\/127\.0\.0\.1:\d+$/.test(endpoint)) throw Error('ISOLATED_MANTICORE_REQUIRED');
    owner=pool('MIGRATION'); worker=pool('WORKER'); scheduler=pool('SCHEDULER');
    store=new ManticoreWorldStore({url:endpoint,token:process.env.TEST_MANTICORE_WRITER!});
    previous=(await owner.query('SELECT enabled,platforms,cursor_id,eligible_from FROM collection_config CROSS JOIN news_tagging_cursor')).rows[0];
    // Other world suites share this disposable DB. Start the normal-run tests at the current tail.
    await owner.query(`UPDATE news_tagging_cursor SET cursor_id=coalesce((SELECT max(cursor_id) FROM world_changes),0),
      eligible_from=date_trunc('day',now(),'Asia/Shanghai')`);
    await owner.query(`INSERT INTO system_tags(id,parent_id,name,code) VALUES
      ($1,NULL,$1::uuid::text,'r_'||$1::uuid::text),($2,$1,'技术','p_'||$2::uuid::text),
      ($3,$2,'机器人','l_'||$3::uuid::text),($4,$2,'摄影','s_'||$4::uuid::text)`,[root,parent,leaf,other]);
    await owner.query("INSERT INTO collection_topics(platform,tag_id) VALUES('bilibili',$1)",[parent]);
    await owner.query(`UPDATE collection_config SET enabled=true,
      platforms=jsonb_set(platforms,'{bilibili,enabled}','true') WHERE singleton`);
    await syncWorldSources(scheduler,['bilibili']);
  });
  afterAll(async () => {
    try {
      if (previous) {
        await owner.query('UPDATE collection_config SET enabled=$1,platforms=$2 WHERE singleton',[previous.enabled,previous.platforms]);
        await owner.query('DELETE FROM collection_topics WHERE tag_id=$1',[parent]);
        await owner.query("UPDATE world_sources SET enabled=false WHERE source_key=$1",[source]);
        await owner.query('DELETE FROM system_tags WHERE id=ANY($1::uuid[])',[[root,parent,leaf,other]]);
        await owner.query('UPDATE news_tagging_cursor SET cursor_id=$1,eligible_from=$2',[previous.cursor_id,previous.eligible_from]);
      }
    } finally { await Promise.all([owner,worker,scheduler].map(p=>p?.end())); }
  });

  async function collect(secondsFromMidnight=0, ready=true) {
    const platformItemId='BV'+randomUUID().replaceAll('-','').slice(0,10);
    const work={platform:'bilibili',platformItemId,sourceUrl:'https://www.bilibili.com/video/'+platformItemId,
      title:'机器人',mediaKind:'video',tagIds:[parent],accessMode:'public',subtitle:'用机器人稳定云台，讲解摄影的构图和曝光设置。'};
    const id:string=(await worker.query(`INSERT INTO world_ingest_items(platform,platform_item_id,source_key,source_keys,source_url,first_seen_at)
      VALUES('bilibili',$1,$2,$3,$4,date_trunc('day',now(),'Asia/Shanghai')+$5*interval '1 second')
      RETURNING article_id`,[platformItemId,source,[source],work.sourceUrl,secondsFromMidnight])).rows[0].article_id;
    const complete=()=>processWorldItem(worker,store,Number(id),authorizedWorldProvider({authorized:true,items:[work]}));
    if (ready) await complete();
    return {id,work,complete};
  }

  it('runs on content_ready before indexing, survives replay and respects withdrawal',async()=>{
    const before=(await worker.query('SELECT cursor_id FROM news_tagging_cursor')).rows[0].cursor_id;
    const {id,work,complete}=await collect(0,false);
    expect(await receiveChanges(worker)).toBe(0);
    expect(await state(id)).toBeUndefined();
    await complete();
    const counts=await Promise.all([receiveChanges(worker),receiveChanges(worker)]);
    expect(counts.sort()).toEqual([0,2]);
    expect(await state(id)).toMatchObject({state:'pending'});
    const read=worldReader(store);
    const classifier=createClassifier('fixture-v1',{judge:async (a,c)=>{
      expect(a.text).toBe(work.subtitle);
      expect(a.sourceTagIds).toEqual([parent]);
      expect(c.map(t=>t.id).sort()).toEqual([leaf,other].sort());
      expect(c.every(t=>t.fromSource)).toBe(true);
      return c.map(t=>({tagId:t.id,score:t.id===leaf||t.id===other?0.98:0}));
    }});
    expect(await processNext(worker,read,classifier,signal)).toBe(true);
    expect(await visible(id)).toEqual(expect.arrayContaining([leaf,other]));
    expect(await state(id)).toMatchObject({state:'tagged',classifier:'fixture-v1'});
    await owner.query('UPDATE news_tagging_cursor SET cursor_id=$1',[before]);
    await receiveChanges(worker);
    expect(await state(id)).toMatchObject({state:'tagged',classifier:'fixture-v1'});
    expect(await claimJob(worker)).toBeUndefined();
    expect(await requeueArticle(worker,id)).toBe(true);
    const [a,b] = await Promise.all([claimJob(worker),claimJob(worker)]);
    expect([a,b].filter(Boolean)).toHaveLength(1);
    const stale=(a??b)!;
    await owner.query("UPDATE news_tagging_jobs SET due_at=now()-interval '1 second' WHERE article_id=$1",[id]);
    const current=(await claimJob(worker))!;
    const catalog=await loadCatalog(worker);
    const empty={scores:[],selected:[]};
    expect(await finishJob(worker,stale,catalog,'stale',empty)).toBe(false);
    await owner.query('UPDATE system_tags SET enabled=false WHERE id=$1',[parent]);
    expect(await visible(id)).toEqual([]);
    await expect(finishJob(worker,current,catalog,'v2',empty)).rejects.toThrow('TAGGING_CATALOG_CHANGED');
    await owner.query('UPDATE system_tags SET enabled=true WHERE id=$1',[parent]);
    expect(await visible(id)).toHaveLength(2);
    await owner.query("UPDATE news_tagging_jobs SET due_at=now()-interval '1 second' WHERE article_id=$1",[id]);
    await expect(processNext(worker,read,{version:'bad',async classify(){
      return {scores:[{tagId:parent,score:1}],selected:[parent]};
    }},signal)).rejects.toThrow('TAGGING_INVALID_SCORE');
    expect(await state(id)).toMatchObject({state:'pending',attempts:1});
    expect(await visible(id)).toHaveLength(2);
    await owner.query('UPDATE news_tagging_jobs SET due_at=now() WHERE article_id=$1',[id]);
    await processNext(worker,read,{version:'v2',async classify(){return empty;}},signal);
    expect(await visible(id)).toHaveLength(0);
    expect(await state(id)).toMatchObject({state:'unmatched',classifier:'v2'});
    await requeueArticle(worker,id);
    const app=Fastify({logger:false});
    const config=loadConfig('worker',{...env,WORKER_QUEUES:'maintenance',WORLD_ENABLED:'true',
      MANTICORE_URL:endpoint,MANTICORE_TOKEN:process.env.TEST_MANTICORE_WRITER,
      TYPESAFE_API_KEY:'test-only',JEV_MODEL:'jev-1.16.0'});
    const fetchImpl=vi.fn<typeof fetch>(async()=>Response.json({
      model:'jev-1.16.0',usage:{input_tokens:10,output_tokens:3},
      answers:{t1:{type:'noul',noul:1},t2:{type:'noul',noul:.95}},
    }));
    const runner=startNewsTagging(worker,config,app.log,createJevClient(config.jev!,{fetchImpl}));
    try {
      await vi.waitFor(async()=>expect((await state(id)).classifier).toBe('news-v2/jev-1.16.0'),{timeout:3000});
      expect(await visible(id)).toHaveLength(2);
      expect(fetchImpl).toHaveBeenCalledOnce();
    } finally {
      runner?.drain();
      await runner?.close();
      await app.close();
    }
    await requeueArticle(worker,id);
    const late=(await claimJob(worker))!;
    await requestWithdrawal(worker,Number(id));
    expect(await visible(id)).toEqual([]);
    expect(await finishJob(worker,late,catalog,'late',empty)).toBe(false);
    await processWorldItem(worker,store,Number(id));
    expect(await receiveChanges(worker)).toBe(1);
    expect(await state(id)).toMatchObject({state:'withdrawn',lease_token:null,scores:[]});
    expect(await requeueArticle(worker,id)).toBe(false);
    expect((await worker.query('SELECT tag_id FROM news_article_tags WHERE article_id=$1',[id])).rowCount).toBe(0);
  },20000);

  it('queues without Jev and finishes the backlog while collection is paused',async()=>{
    const app=Fastify({logger:false});
    const warn=vi.spyOn(app.log,'warn');
    const base={...env,WORLD_ENABLED:'true',WORKER_QUEUES:'maintenance',
      MANTICORE_URL:endpoint,MANTICORE_TOKEN:process.env.TEST_MANTICORE_WRITER};
    const config=loadConfig('worker',base);
    const {id}=await collect();
    const withdrawn=await collect();
    await requestWithdrawal(worker,Number(withdrawn.id));
    await processWorldItem(worker,store,Number(withdrawn.id));
    let runner:ReturnType<typeof startNewsTagging>;
    try {
      expect(startNewsTagging(worker,loadConfig('scheduler',base),app.log)).toBeUndefined();
      expect(startNewsTagging(worker,loadConfig('worker',{...base,WORKER_QUEUES:'generation'}),app.log)).toBeUndefined();
      expect(warn).not.toHaveBeenCalled();
      runner=startNewsTagging(worker,config,app.log);
      expect(runner).toBeDefined();
      await vi.waitFor(async()=>expect(await state(id)).toMatchObject({state:'pending',attempts:0,lease_token:null}));
      expect(await state(withdrawn.id)).toBeUndefined();
      expect(warn).toHaveBeenCalledExactlyOnceWith(
        {event:'news_tagging.judge_unavailable',code:'JEV_NOT_CONFIGURED'},expect.any(String));
      await runner!.close();
      await owner.query('UPDATE collection_config SET enabled=false WHERE singleton');
      const restored=loadConfig('worker',{...base,TYPESAFE_API_KEY:'test-only',JEV_MODEL:'jev-1.16.0'});
      const fetchImpl=vi.fn<typeof fetch>(async()=>Response.json({
        model:'jev-1.16.0',usage:{input_tokens:10,output_tokens:3},
        answers:{t1:{type:'noul',noul:1},t2:{type:'noul',noul:.95}},
      }));
      runner=startNewsTagging(worker,restored,app.log,createJevClient(restored.jev!,{fetchImpl}));
      await vi.waitFor(async()=>expect(await state(id)).toMatchObject({state:'tagged',attempts:0}),{timeout:5000});
      expect(fetchImpl).toHaveBeenCalledOnce();
    } finally {
      await runner?.close();
      warn.mockRestore();
      await app.close();
      await owner.query('UPDATE collection_config SET enabled=true WHERE singleton');
    }
  },15000);

  it('defers a Jev service outage without consuming the last article attempt',async()=>{
    const {id}=await collect();
    await receiveChanges(worker);
    await owner.query('UPDATE news_tagging_jobs SET attempts=4 WHERE article_id=$1',[id]);
    const config=loadConfig('worker',{...env,TYPESAFE_API_KEY:'test-only',JEV_MODEL:'jev-1.16.0'});
    const fetchImpl=vi.fn<typeof fetch>(async()=>new Response(null,{status:503}));
    const read=worldReader(store);
    const judge=createJevClient(config.jev!,{fetchImpl});
    const classifier=createClassifier('outage',{judge:createJevJudge(judge)});
    await expect(processNext(worker,read,classifier,signal)).rejects.toMatchObject({code:'JEV_PROVIDER_ERROR'});
    expect(await state(id)).toMatchObject({state:'pending',attempts:4,lease_token:null});
    expect(await claimJob(worker)).toBeUndefined();
    await owner.query('UPDATE news_tagging_jobs SET due_at=now() WHERE article_id=$1',[id]);
    expect(await processNext(worker,read,{version:'resumed',async classify(){return {scores:[],selected:[]};}},signal)).toBe(true);
    expect(await state(id)).toMatchObject({state:'unmatched',classifier:'resumed'});
  });

  it('keeps the original start across pauses and midnight, even for a late transcript',async()=>{
    // Simulate a worker first activated yesterday, with a transcript arriving after midnight.
    const start=(await owner.query(`UPDATE news_tagging_cursor
      SET eligible_from=date_trunc('day',now(),'Asia/Shanghai')-interval '24 hours'
      RETURNING eligible_from`)).rows[0].eligible_from;
    const pending=await collect(-1,false), today=await collect(), history=await collect(-86401), revoked=await collect();
    await requestWithdrawal(worker,Number(revoked.id));
    const classify=vi.fn(async()=>({scores:[],selected:[]}));
    const config=loadConfig('worker',{...env,WORKER_QUEUES:'maintenance',
      MANTICORE_URL:endpoint,MANTICORE_TOKEN:process.env.TEST_MANTICORE_WRITER});
    const app=Fastify({logger:false});
    const replacement={version:'ready-v3',classify};
    expect(startNewsTagging(worker,config,app.log,undefined,replacement)).toBeUndefined();
    expect(await state(today.id)).toBeUndefined();
    const resume=()=>startNewsTagging(worker,{...config,worldEnabled:true},app.log,undefined,replacement)!;
    const runUntilTagged=async(id:string)=>{
      const runner=resume();
      try {
        await vi.waitFor(async()=>expect(await state(id)).toMatchObject({state:'unmatched'}),{timeout:6000});
      } finally {
        runner.drain();
        await runner.close();
      }
    };
    try {
      await runUntilTagged(today.id);
      expect(await state(pending.id)).toBeUndefined();
      await pending.complete();
      await runUntilTagged(pending.id);
    } finally { await app.close(); }
    expect((await worker.query('SELECT eligible_from FROM news_tagging_cursor')).rows[0].eligible_from).toEqual(start);
    expect(classify).toHaveBeenCalledTimes(2);
    for (const item of [history,revoked]) expect(await state(item.id)).toBeUndefined();
    expect(await claimJob(worker)).toBeUndefined();
  },20000);

  it('never claims older legacy jobs, including after a cursor replay',async()=>{
    const {id}=await collect(-172800);
    await owner.query(`INSERT INTO news_tagging_jobs(article_id,input_hash)
      SELECT article_id,input_hash FROM world_ingest_items WHERE article_id=$1`,[id]);
    await receiveChanges(worker);
    expect(await claimJob(worker)).toBeUndefined();
  });

  it('initializes at Beijing midnight including earlier ready events, skips delayed history and deduplicates',async()=>{
    const start=await collect(0), old=await collect(-1,false);
    await owner.query('UPDATE news_tagging_cursor SET eligible_from=NULL,cursor_id=0');
    const app=Fastify({logger:false});
    try {
      expect(startNewsTagging(worker,loadConfig('worker',env),app.log)).toBeUndefined();
      expect((await worker.query('SELECT eligible_from FROM news_tagging_cursor')).rows[0].eligible_from).toBeNull();
    } finally { await app.close(); }
    await Promise.all([receiveChanges(worker),receiveChanges(worker)]);
    // The first activation can also see ready rows produced by earlier suites.
    const catchUp=async()=>{
      for(let n=0;n<100;n++) if(!await receiveChanges(worker)) return;
      throw new Error('CURSOR_NOT_CAUGHT_UP');
    };
    await catchUp();
    const check=await owner.query(`SELECT eligible_from=date_trunc('day',now(),'Asia/Shanghai') AS correct
      FROM news_tagging_cursor`);
    expect(check.rows[0].correct).toBe(true);
    expect(await state(start.id)).toMatchObject({state:'pending'});
    await old.complete();
    await owner.query('UPDATE world_ingest_items SET last_seen_at=now() WHERE article_id=$1',[old.id]);
    const later=await collect();
    await catchUp();
    expect(await state(old.id)).toBeUndefined();
    expect(await state(later.id)).toMatchObject({state:'pending'});
    // A daily-mode cursor may already have passed today's event before the upgrade.
    await owner.query('UPDATE news_tagging_cursor SET eligible_from=NULL');
    const skipped=await collect();
    await owner.query('UPDATE news_tagging_cursor SET cursor_id=(SELECT max(cursor_id) FROM world_changes)');
    await catchUp();
    expect(await state(skipped.id)).toMatchObject({state:'pending'});
    expect(await state(old.id)).toBeUndefined();
  });

  it('restricts dictionary writes and has indexed relationships without physical foreign keys',async()=>{
    await expect(scheduler.query('SELECT batch_id FROM news_tagging_batches')).rejects.toMatchObject({code:'42501'});
    await expect(worker.query('SELECT batch_id FROM news_tagging_batches')).rejects.toMatchObject({code:'42501'});
    await expect(scheduler.query('UPDATE news_tagging_cursor SET eligible_from=NULL')).rejects.toMatchObject({code:'42501'});
    const byDay=await owner.query(`SELECT indexdef FROM pg_indexes WHERE schemaname='public' AND indexname='news_tagging_by_day'`);
    expect(byDay.rows[0].indexdef).toContain('(collection_date, state)');
    await expect(worker.query("UPDATE system_tags SET enabled=false WHERE false")).rejects.toMatchObject({code:'42501'});
    const constraints=await owner.query(`SELECT 1 FROM pg_constraint WHERE contype='f' AND connamespace='public'::regnamespace`);
    expect(constraints.rowCount).toBe(0);
    const indexes=await owner.query(`SELECT indexdef FROM pg_indexes WHERE schemaname='public' AND tablename='news_article_tags'`);
    expect(indexes.rows.map(r=>r.indexdef)).toEqual(expect.arrayContaining([
      expect.stringContaining('(article_id, tag_id)'),expect.stringContaining('(tag_id, article_id)')]));
  });
});
