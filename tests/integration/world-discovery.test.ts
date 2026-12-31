import { randomUUID } from 'node:crypto';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import pg from 'pg';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { loadConfig } from '../../src/config/config.js';
import { migrate } from '../../src/db/migrate.js';
import { discoverWorldPage, mayFetchWorldDetail, syncWorldSources } from '../../src/modules/external-world/discovery.js';
import { createRemoteWorldProvider } from '../../src/modules/external-world/remote.js';
import { collectionRoute } from '../../src/modules/external-world/routing.js';
import { createCollectionRegistry } from '../../src/integrations/collection/registry.js';
import { collectionRecorder } from '../../src/modules/data-providers/call-ledger.js';
import { claim } from '../../src/modules/external-world/ledger.js';
import { coolingDown, recordFailure } from '../../src/modules/external-world/backoff.js';
import { ManticoreWorldStore } from '../../src/integrations/search-index/world.js';
import { scheduleWorld, type WorldWake } from '../../src/modules/external-world/schedule.js';
import { worldHandler } from '../../src/modules/external-world/runtime.js';
import { readWorldArticle } from '../../src/modules/external-world/read.js';
import { lockDictionary } from '../../src/modules/system-tags/service.js';
import { loadTestConfig } from '../sms-fixture.js';
import { authorizedWorldProvider, WorldProviderError, type WorldProvider } from '../../src/modules/external-world/provider.js';

function isolated(role: 'MIGRATION' | 'WORKER' | 'SCHEDULER') {
  const url = new URL(process.env['TEST_DATABASE_' + role + '_URL'] ?? '');
  if (url.hostname !== '127.0.0.1' || !url.port || url.search || url.hash ||
      url.username !== 'huahuo_' + (role === 'MIGRATION' ? 'migrator' : role.toLowerCase()) ||
      !/^\/huahuo_test_[a-z0-9_]+$/.test(url.pathname)) throw new Error('ISOLATED_TEST_DATABASE_REQUIRED');
  return url.href;
}

const database = isolated('MIGRATION');
const root = new pg.Pool({connectionString:database});
const scheduler = new pg.Pool({connectionString:isolated('SCHEDULER')});
const worker = new pg.Pool({connectionString:isolated('WORKER')});
const category = randomUUID(), leaf = randomUUID(), tagId = randomUUID();
const key = 'bilibili:topic:' + tagId;
const other = randomUUID(), secondKey = 'bilibili:topic:' + other;
const prefix = 'BV' + tagId.slice(0,8);
const work = (i: number) => ({
  platformItemId:prefix + i, sourceUrl:'https://www.bilibili.com/video/' + prefix + i,
});
const provider = authorizedWorldProvider({authorized:true, items:[1,2,3].map(i => ({
  ...work(i), platform:'bilibili', tagIds:[tagId], mediaKind:'video', title:'标题', accessMode:'public',
}))});
const sync = () => syncWorldSources(scheduler, provider.platforms);
const page = (list: WorldProvider['list'] = provider.list) => discoverWorldPage(worker, key, {...provider, list});
const source = async () => (await root.query('SELECT * FROM world_sources WHERE source_key=$1',[key])).rows[0];
const due = () => root.query('UPDATE world_sources SET next_run_at=now() WHERE source_key=$1',[key]);
const articles = async () => (await root.query(
  'SELECT * FROM world_ingest_items WHERE source_key=$1 ORDER BY platform_item_id',[key])).rows;
async function pending(remote=false,collect=true) {
  const jobs:WorldWake[]=[];
  await scheduleWorld(scheduler,collect,async batch=>{jobs.push(...batch);},remote);
  return jobs;
}
let original: {enabled:boolean; platforms:unknown} | undefined;

async function clearFixture() {
  await root.query('DELETE FROM world_ingest_items WHERE source_key=ANY($1::text[])',[[key,secondKey]]);
  await root.query('DELETE FROM world_sources WHERE source_key=ANY($1::text[])',[[key,secondKey]]);
  await root.query('DELETE FROM collection_topics WHERE tag_id=ANY($1::uuid[])',[[tagId,other]]);
}

beforeAll(async () => {
  await migrate(loadConfig('migrate',{DATABASE_URL:database}));
  original = (await root.query('SELECT enabled, platforms FROM collection_config WHERE singleton')).rows[0];
  await root.query(`INSERT INTO system_tags(id,parent_id,name,code) VALUES
    ($1,NULL,$1::uuid::text,'root_'||$1::uuid::text),
    ($2,$1,'技术','parent_'||$2::uuid::text),
    ($3,$2,'发球机','leaf_'||$3::uuid::text),
    ($4,$1,'机器人','topic_'||$4::uuid::text)`, [category,tagId,leaf,other]);
}, 20000);

beforeEach(async () => {
  await clearFixture();
  await root.query('UPDATE system_tags SET enabled=true WHERE id=$1',[category]);
  await root.query("INSERT INTO collection_topics(platform,tag_id) VALUES ('bilibili',$1)",[tagId]);
  await root.query(`UPDATE collection_config SET enabled=true,updated_at=clock_timestamp(),
    platforms=jsonb_set(platforms,'{bilibili}','{"enabled":true,"default_count":2}') WHERE singleton`);
});

afterAll(async () => {
  try {
    if (original) await root.query('UPDATE collection_config SET enabled=$1, platforms=$2 WHERE singleton',
      [original.enabled, original.platforms]);
    await clearFixture();
    await root.query('DELETE FROM system_tags WHERE id=ANY($1::uuid[])',[[tagId,leaf,category,other]]);
  } finally {
    await Promise.all([root.end(), scheduler.end(), worker.end()]);
  }
});

describe('world discovery with real scheduler and worker roles and an authorized fixture', () => {
  it('retires an old leaf cursor and sends only the selected second-level keyword', async () => {
    const oldKey = 'bilibili:topic:' + leaf;
    try {
      await root.query(`INSERT INTO world_sources(source_key,platform,enabled,scan_state)
        VALUES ($1,'bilibili',true,'{"cursor":"old-page"}')`,[oldKey]);
      await sync();
      await due();
      expect((await root.query('SELECT enabled FROM world_sources WHERE source_key=$1',[oldKey])).rows[0].enabled).toBe(false);
      const requests: Parameters<WorldProvider['list']>[0][] = [];
      const adapter: WorldProvider = {...provider, list: async input => {
        requests.push(input);
        return {items:[],hasMore:false};
      }};
      await discoverWorldPage(worker,oldKey,adapter);
      await discoverWorldPage(worker,key,adapter);
      expect(requests).toMatchObject([{keyword:'技术',tagId,page:1,limit:2}]);
      expect(requests[0]?.cursor).toBeUndefined();
    } finally {
      await root.query('DELETE FROM world_sources WHERE source_key=$1',[oldKey]);
    }
  });

  function remoteConfig() {
    return loadTestConfig('worker',{...process.env,DATABASE_URL:process.env.TEST_DATABASE_WORKER_URL,
      REDIS_KEY_PREFIX:'routing-'+tagId,WORLD_ENABLED:'true',WORLD_REMOTE_ENABLED:'true',
      STORAGE_DRIVER:'aliyun-oss',STORAGE_ALIYUN_OSS_ENDPOINT:'https://oss-cn-beijing.aliyuncs.com',
      STORAGE_ALIYUN_OSS_BUCKET:'fixture',ALIYUN_RAM_ACCESS_KEY_ID:'fixture',ALIYUN_RAM_ACCESS_KEY_SECRET:'fixture',
      JUSTONE_API_TOKEN:'fixture-jo',TIKHUB_API_TOKEN:'fixture-tik',DATAXAPI_KEY:'fixture-dx',FUNASR_API_TOKEN:'fixture-asr',
      FUNASR_COMPUTE_PROVIDER:'fixed',FUNASR_COMPUTE_CALLBACK_ORIGIN:'https://server.internal',
      FUNASR_COMPUTE_FIXED_BASE_URL:'http://funasr.internal:8000',
      MANTICORE_TOKEN:'f'.repeat(64),MANTICORE_URL:'http://manticore.invalid:9308'});
  }

  it('continues a Xiaohongshu search from TikHub HTTP 400 through JustOneAPI code 300 to DataXAPI',async()=>{
    const sourceKey='xiaohongshu:topic:'+tagId;
    const id=tagId.replaceAll('-','').slice(0,24);
    const old=(await root.query('SELECT "values" FROM runtime_configuration WHERE singleton')).rows[0].values;
    const plan=(await root.query('SELECT platforms FROM collection_config WHERE singleton')).rows[0].platforms;
    const remote=createRemoteWorldProvider(remoteConfig(),{
      startCall:collectionRecorder(worker,code=>{throw new Error(code);}),
      fetchImpl:async url=>{
        const {hostname}=new URL(String(url));
        if (hostname==='api.tikhub.io') return new Response(null,{status:400});
        if (hostname==='api.justoneapi.com') return Response.json({code:300});
        return Response.json({code:'ok',data:{items:[{id,type:'image'}]},page:{has_more:false},
          meta:{result_status:'complete',billing:{currency:'USD',amount:'0.020'}}});
      },
    });
    try {
      await root.query(`UPDATE runtime_configuration SET "values"=jsonb_set("values",'{collectionProvider.xiaohongshu}',$1)
        WHERE singleton`,[JSON.stringify({search:'tikhub',detail:'tikhub',fallback:null,media:null,autoSwitch:true})]);
      await root.query(`UPDATE collection_config SET platforms=jsonb_set(platforms,'{xiaohongshu}',
        '{"enabled":true,"default_count":5}') WHERE singleton`);
      await root.query("INSERT INTO collection_topics(platform,tag_id) VALUES ('xiaohongshu',$1)",[tagId]);
      await syncWorldSources(scheduler,remote.platforms);
      await root.query('UPDATE world_sources SET next_run_at=now() WHERE source_key=$1',[sourceKey]);
      // Only the first lease is forced due. Both fallbacks must be immediately eligible.
      for (const n of [0,0,1]) expect(await discoverWorldPage(worker,sourceKey,remote)).toBe(n);
      const scan=await root.query('SELECT scan_state FROM world_sources WHERE source_key=$1',[sourceKey]);
      expect(scan.rows[0].scan_state).toMatchObject({requests:3,pages_done:1,valid_count:1,new_count:1,stop_reason:'exhausted'});
      const calls=await root.query(`SELECT provider,reason,http_status,vendor_code,billing FROM provider_calls
        WHERE topic_id=$1 ORDER BY id`,[tagId]);
      expect(calls.rows).toEqual([
        {provider:'tikhub',reason:'regular',http_status:400,vendor_code:null,billing:'free'},
        {provider:'justone',reason:'fallback',http_status:200,vendor_code:300,billing:'free'},
        {provider:'dataxapi',reason:'fallback',http_status:200,vendor_code:null,billing:'billable'},
      ]);
    } finally {
      await root.query('DELETE FROM provider_calls WHERE topic_id=$1',[tagId]);
      await root.query('DELETE FROM world_provider_backoff WHERE route=ANY($1::text[])',
        [['tikhub','justone','dataxapi'].map(v=>'world-v2:xiaohongshu:'+v)]);
      await root.query('DELETE FROM world_ingest_items WHERE source_key=$1',[sourceKey]);
      await root.query('DELETE FROM world_sources WHERE source_key=$1',[sourceKey]);
      await root.query("DELETE FROM collection_topics WHERE platform='xiaohongshu' AND tag_id=$1",[tagId]);
      await root.query('UPDATE collection_config SET platforms=$1 WHERE singleton',[plan]);
      await root.query('UPDATE runtime_configuration SET "values"=$1 WHERE singleton',[old]);
    }
  });

  it('resolves a Bilibili directory with TikHub in the same lease after JustOneAPI code 300',async()=>{
    const old=(await root.query('SELECT "values" FROM runtime_configuration WHERE singleton')).rows[0].values;
    const item={platform:'bilibili',...work(1)} as const;
    const registry=createCollectionRegistry(remoteConfig(),async url=>{
      if (new URL(String(url)).hostname==='api.justoneapi.com') return Response.json({code:300});
      return Response.json({code:200,data:{code:0,data:{
        arc:{aid:'117822780939669',bvid:item.platformItemId,title:'技术',rights:{pay:0},state:0,videos:1},
        pages:[{page:1,cid:111}],
      }}});
    });
    try {
      await root.query(`UPDATE runtime_configuration SET "values"=jsonb_set("values",'{collectionProvider.bilibili}',$1)
        WHERE singleton`,[JSON.stringify({search:'tikhub',detail:'justone',fallback:'tikhub',media:'tikhub',autoSwitch:true})]);
      await sync();
      await due();
      await page(async()=>({items:[item],hasMore:false}));
      const articleId=(await articles())[0].article_id;
      const lease=(await claim(worker,Number(articleId),'audio'))!;
      const route=collectionRoute(registry,item.platform,lease.item.providers);
      const result=await route.resolve(item,{signal:lease.signal,beforeRequest:()=>lease.beginRemoteRound(),
        startCall:collectionRecorder(worker,code=>{throw new Error(code);}),origin:{topicId:tagId,articleId}});
      expect(result).toMatchObject({from:'tikhub',candidate:{mediaKey:item.platformItemId,media:[{id:'111'}]}});
      expect((await articles())[0].pending_plan.remote_rounds).toBe(1);
      const calls=await root.query(`SELECT provider,reason,vendor_code,billing FROM provider_calls
        WHERE article_id=$1 ORDER BY id`,[articleId]);
      expect(calls.rows).toEqual([
        {provider:'justone',reason:'regular',vendor_code:300,billing:'free'},
        {provider:'tikhub',reason:'fallback',vendor_code:200,billing:'billable'},
      ]);
    } finally {
      await root.query('DELETE FROM provider_calls WHERE topic_id=$1',[tagId]);
      await root.query('UPDATE runtime_configuration SET "values"=$1 WHERE singleton',[old]);
    }
  });

  it('records all three attempts and reuses a manual DataXAPI page key across leases',async()=>{
    const old=(await root.query('SELECT "values" FROM runtime_configuration WHERE singleton')).rows[0].values;
    const select=(search:string,autoSwitch:boolean)=>root.query(
      `UPDATE runtime_configuration SET "values"=jsonb_set("values",'{collectionProvider.bilibili}',$1) WHERE singleton`,
      [JSON.stringify({search,detail:'justone',fallback:null,media:'tikhub',autoSwitch})]);
    const routes=['justone','tikhub','dataxapi'].map(id=>'world-v2:bilibili:'+id);
    const keys:(string|null)[]=[];
    const remote=createRemoteWorldProvider(remoteConfig(),{
      startCall:collectionRecorder(worker,code=>{throw new Error(code);}),
      fetchImpl:async(url,init)=>{
        const {hostname}=new URL(String(url));
        if (hostname==='api.tikhub.io') return new Response(null,{status:503});
        if (hostname==='api.justoneapi.com') return Response.json({code:301});
        keys.push(new Headers(init?.headers).get('Idempotency-Key'));
        if (keys.length===2) throw new Error('lost reply');
        return Response.json({code:'ok',data:{items:[{id:prefix+'1',type:'video',ext:{aid:'5123456789012'}}]},
          page:{has_more:false},meta:{result_status:'complete',billing:{currency:'USD',amount:'0.002'},replayed:keys.length===3}});
      },
    });
    try {
      await select('tikhub',true);
      await sync();
      await due();
      for (const n of [0,0,1]) expect(await discoverWorldPage(worker,key,remote)).toBe(n);
      expect((await source()).scan_state).toMatchObject({requests:3,valid_count:1,stop_reason:'exhausted'});
      await select('dataxapi',false);
      await due();
      await expect(discoverWorldPage(worker,key,remote)).rejects.toMatchObject({code:'WORLD_PROVIDER_UNAVAILABLE'});
      await due();
      await discoverWorldPage(worker,key,remote);
      expect(keys).toHaveLength(3);
      expect(keys[1]).toBeTruthy();
      expect(keys[1]).toBe(keys[2]);
      expect(keys[0]).not.toBe(keys[1]);
      expect(await articles()).toHaveLength(1);
      const calls=await root.query(`SELECT provider,reason,billing,unit_price FROM provider_calls WHERE topic_id=$1 ORDER BY id`,[tagId]);
      expect(calls.rows).toEqual([
        {provider:'tikhub',reason:'regular',billing:'free',unit_price:'0.001000'},
        {provider:'justone',reason:'fallback',billing:'free',unit_price:'0.100000'},
        {provider:'dataxapi',reason:'fallback',billing:'billable',unit_price:'0.002000'},
        {provider:'dataxapi',reason:'regular',billing:'unknown',unit_price:'0.002000'},
        {provider:'dataxapi',reason:'retry',billing:'free',unit_price:'0.002000'},
      ]);
    } finally {
      await root.query('DELETE FROM provider_calls WHERE topic_id=$1',[tagId]);
      await root.query('DELETE FROM world_provider_backoff WHERE route=ANY($1::text[])',[routes]);
      await root.query('UPDATE runtime_configuration SET "values"=$1 WHERE singleton',[old]);
    }
  });

  it('routes the next page and work using persisted policy without carrying a cursor or duplicating an AV',async()=>{
    const config = remoteConfig();
    const routes:string[]=[];
    const aid='115888999333444', bvid='BV1L7SFzvEvh';
    const remote = createRemoteWorldProvider(config,{startCall:collectionRecorder(worker,code=>{throw new Error(code);}),fetchImpl:async url=>{
      const u = new URL(String(url));
      routes.push(u.pathname);
      if (u.hostname==='api.justoneapi.com') {
        expect(u.searchParams.get('page')).toBe('1');
        return Response.json({code:0,data:{code:0,data:{result:[{type:'video',aid,bvid}],numPages:1}}});
      }
      return Response.json({code:200,data:{code:0,data:{
        items:[{param:aid,goto:'av',av:{}}],pagination:{next:'only-for-tikhub'},
      }}});
    }});
    const select = async (search:string) => root.query(
      `UPDATE runtime_configuration SET "values"=jsonb_set("values",'{collectionProvider.bilibili}',$1) WHERE singleton`,
      [JSON.stringify({search,detail:search,fallback:null,media:'tikhub'})]);
    const old=(await root.query('SELECT "values" FROM runtime_configuration WHERE singleton')).rows[0].values;
    try {
      await select('tikhub');
      await sync();
      await due();
      await discoverWorldPage(worker,key,remote);
      expect((await source()).scan_state.cursor).toBe('only-for-tikhub');
      await select('justone');
      await due();
      await discoverWorldPage(worker,key,remote);
      expect((await source()).scan_state.stop_reason).toBe('source_changed');
      expect(routes).toHaveLength(1);
      await due();
      await discoverWorldPage(worker,key,remote);
      expect(routes).toEqual(['/api/v1/bilibili/app/fetch_search_by_type','/api/bilibili/search-video/v2']);
      const receipts=await root.query('SELECT provider,topic_name,page,billing,price_basis,unit_price FROM provider_calls WHERE topic_id=$1 ORDER BY id',[tagId]);
      expect(receipts.rows).toEqual(['tikhub','justone'].map(provider=>({provider,topic_name:'技术',page:1,billing:'billable',
        price_basis:provider==='tikhub'?'published':'reference',unit_price:provider==='tikhub'?'0.001000':'0.100000'})));
      const works = await articles();
      expect(works).toHaveLength(1);
      const current = await claim(worker,Number(works[0].article_id));
      await select('tikhub');
      expect(current?.item.providers).toMatchObject({search:'justone',detail:'justone'});
    } finally {
      await root.query('DELETE FROM provider_calls WHERE topic_id=$1',[tagId]);
      await root.query('UPDATE runtime_configuration SET "values"=$1 WHERE singleton',[old]);
    }
  });

  it('preserves the paid request and failure budget across first-page provider changes',async()=>{
    await sync();
    for (let round=1;round<=3;round++) {
      await due();
      await expect(discoverWorldPage(worker,key,{...provider,revision:'v'+round,
        list:async input=>{ expect(input.retry).toBe(round>1);throw new WorldProviderError('WORLD_PROVIDER_UNAVAILABLE'); }}))
        .rejects.toThrow('WORLD_PROVIDER_UNAVAILABLE');
      expect((await source()).scan_state).toMatchObject({requests:round,attempts:round});
    }
    expect((await source()).scan_state.stop_reason).toBe('failed');
  });
  it.skipIf(!process.env.TEST_MANTICORE_URL)('drives a selected topic from source backoff to verified material and index',async()=>{
    const url=process.env.TEST_MANTICORE_URL!;
    if (!/^http:\/\/127\.0\.0\.1:\d+$/.test(url)) throw Error('ISOLATED_MANTICORE_REQUIRED');
    const dir=await mkdtemp(join(tmpdir(),'huahuo-world-feed-'));
    const file=join(dir,'feed.json');
    try {
      const config=loadTestConfig('worker',{...process.env,DATABASE_URL:isolated('WORKER'),WORLD_ENABLED:'true',
        WORLD_SOURCE_FILE:file,MANTICORE_TOKEN:process.env.TEST_MANTICORE_WRITER,MANTICORE_URL:url});
      const handle=worldHandler(worker,config)!;
      const reader=new ManticoreWorldStore({url,token:process.env.TEST_MANTICORE_READER!});
      await sync(); await due();
      expect(await pending()).toContainEqual({sourceKey:key});
      await expect(handle({sourceKey:key})).rejects.toThrow('WORLD_JOB_FAILED');
      expect((await source()).scan_state).toMatchObject({attempts:1,last_error_code:'WORLD_SOURCE_UNAVAILABLE'});
      expect(await pending()).not.toContainEqual({sourceKey:key});
      const subtitle='字幕原文 🚀\r\n末尾空格  ';
      await writeFile(file,JSON.stringify({authorized:true,items:[{...work(8),platform:'bilibili',tagIds:[tagId],
        title:'受控示例',accessMode:'public',mediaKind:'video',subtitle}]}));
      await due(); await handle({sourceKey:key});
      const [item]=await articles();
      const job={articleId:String(item.article_id)};
      expect(await pending()).toContainEqual(job);
      await handle(job);
      expect((await readWorldArticle(reader,Number(job.articleId)))?.head.active_build_id).toBe(0);
      expect(await pending()).toContainEqual(job);
      await handle(job);
      const stored=await readWorldArticle(reader,Number(job.articleId));
      expect(stored?.head.active_build_id).toBeGreaterThan(0);
      expect(stored?.parts[0]?.text).toBe(subtitle);
      expect(await pending()).not.toContainEqual(job);
    } finally { await rm(dir,{recursive:true,force:true}); }
  });

  it('uses the global switch, adapter allowlist, enabled ancestors and inherited quota', async () => {
    await root.query('UPDATE collection_config SET enabled=false WHERE singleton');
    await sync();
    expect(await source()).toBeUndefined();
    await root.query('UPDATE collection_config SET enabled=true WHERE singleton');
    await syncWorldSources(scheduler, ['douyin']);
    expect(await source()).toBeUndefined();
    await sync();
    expect(await source()).toMatchObject({enabled:true, lease_token:null});
    await due();
    expect(await sync()).toContain(key);
    expect(await page(async (input,signal) => {
      expect(input).toMatchObject({tagId,keyword:'技术',page:1,offset:0,limit:2});
      expect(await page()).toBe(0); // the other worker cannot take the live lease
      return provider.list(input,signal);
    })).toBe(2);
    expect(await articles()).toHaveLength(2);
    expect((await source()).scan_state).toMatchObject({pages_done:1, items_seen:2, completed_at:expect.any(String)});
    expect(await sync()).not.toContain(key);
  });

  it('continues an open page on the next tick and refreshes on a new configuration',async()=>{
    await pending();
    await due();
    expect(await page(async()=>({items:[work(1)],hasMore:true,cursor:'page2'}))).toBe(1);
    expect(await pending()).toContainEqual({sourceKey:key});
    await root.query('UPDATE collection_config SET enabled=false,updated_at=clock_timestamp() WHERE singleton');
    expect(await pending()).not.toContainEqual({sourceKey:key});
    expect((await source()).enabled).toBe(false);
  });

  it('dispatches withdrawal before a dictionary lock timeout stops discovery', async () => {
    await sync();
    await due();
    await page();
    const id = (await articles())[0].article_id;
    await root.query("UPDATE world_ingest_items SET revoked_at=now(),next_action='revoke' WHERE article_id=$1",[id]);
    const blocked = new pg.Pool({connectionString:isolated('SCHEDULER'),lock_timeout:100});
    const editor = await root.connect();
    try {
      await editor.query('BEGIN');
      await lockDictionary(editor);
      const jobs:WorldWake[] = [];
      await expect(scheduleWorld(blocked,true,async (batch,collection)=>{
        if (!collection) jobs.push(...batch);
      },true)).rejects.toMatchObject({code:'55P03'});
      expect(jobs).toContainEqual({articleId:id});
    } finally {
      await editor.query('ROLLBACK');
      editor.release();
      await blocked.end();
    }
  });

  it('does not buy the current minute again after quota changes or pause and resume', async () => {
    const {daily_minutes} = (await root.query('SELECT daily_minutes FROM collection_config WHERE singleton')).rows[0];
    try {
      await root.query(`UPDATE collection_config SET daily_minutes=
        ARRAY[mod(floor(extract(epoch FROM now())/60)::int+480,1440)::smallint] WHERE singleton`);
      await sync();
      await due();
      expect(await page()).toBe(2);
      const {scan_state,next_run_at} = await source();
      expect(scan_state.claimed_minute).toEqual(expect.any(Number));
      await root.query('UPDATE collection_topics SET item_count=3 WHERE tag_id=$1',[tagId]);
      expect(await sync()).not.toContain(key);
      await root.query('UPDATE system_tags SET enabled=false WHERE id=$1',[category]);
      await sync();
      await root.query('UPDATE system_tags SET enabled=true WHERE id=$1',[category]);
      expect(await sync()).not.toContain(key);
      expect(await source()).toMatchObject({next_run_at,scan_state:{claimed_minute:scan_state.claimed_minute}});
      expect(await page()).toBe(0);
      await due();
      expect(await page()).toBe(3);
    } finally {
      await root.query('UPDATE collection_config SET daily_minutes=$1 WHERE singleton',[daily_minutes]);
    }
  });

  it('stops a damaged continuation without issuing a request and starts fresh next round', async () => {
    await sync();
    await due();
    expect(await page(async () => ({items:[work(1)],hasMore:true,cursor:'next'}))).toBe(1);
    await root.query("UPDATE world_sources SET scan_state=scan_state-'requests' WHERE source_key=$1",[key]);
    let requests = 0;
    expect(await page(async () => { requests++; return {items:[],hasMore:false}; })).toBe(0);
    expect(requests).toBe(0);
    expect(await source()).toMatchObject({lease_token:null,lease_until:null,
      scan_state:{stop_reason:'failed',last_error_code:'WORLD_SCAN_INVALID'}});
    expect(await sync()).not.toContain(key);
    await due();
    expect(await page()).toBe(2);
    expect((await source()).scan_state).toMatchObject({requests:1,valid_count:2,stop_reason:'quota'});
  });

  it('isolates a full video backlog by platform and routes image/text separately from videos',async()=>{
    const names=['bilibili','douyin','xiaohongshu'];
    const keys=names.map(name=>name+':topic:'+tagId);
    const old=(await root.query('SELECT platforms FROM collection_config')).rows[0].platforms;
    try{
      await root.query("INSERT INTO collection_topics(platform,tag_id) VALUES ('douyin',$1),('xiaohongshu',$1)",[tagId]);
      await root.query(`UPDATE collection_config SET updated_at=clock_timestamp(),platforms=
        jsonb_set(jsonb_set(platforms,'{douyin,enabled}','true'),'{xiaohongshu,enabled}','true')`);
      await syncWorldSources(scheduler,['bilibili','douyin','xiaohongshu']);
      await root.query('UPDATE world_sources SET next_run_at=now() WHERE source_key=ANY($1)',[keys]);
      await root.query(`INSERT INTO world_ingest_items(platform,platform_item_id,source_key,source_url)
        SELECT 'bilibili',$1::text||n,$2,'test' FROM generate_series(1,100) n`,[prefix,key]);
      const rows=(await root.query(`INSERT INTO world_ingest_items(platform,platform_item_id,source_key,source_url)
        VALUES ('douyin',$1,$2,'test'),('xiaohongshu',$1,$3,'test') RETURNING article_id`,[prefix,keys[1],keys[2]])).rows;
      const batches=new Map<string,WorldWake[]>();
      const tick=()=>scheduleWorld(scheduler,true,async(jobs,lane)=>{batches.set(lane??'maintenance',jobs);},true);
      await tick();
      expect(batches.has('world-search-bilibili')).toBe(false);
      expect(batches.get('world-search-douyin')).toContainEqual({sourceKey:keys[1]});
      expect(batches.get('world-search-xiaohongshu')).toContainEqual({sourceKey:keys[2]});
      expect(batches.get('world-collect')).toContainEqual({articleId:rows[1].article_id});
      expect(batches.get('world-transcribe')?.slice(0,2)).toContainEqual({articleId:rows[0].article_id});
      await recordFailure(worker,'asr',35_000);
      expect(await coolingDown(worker,'asr')).toBe(true);
      batches.clear();
      await tick();
      expect(batches.get('world-transcribe')).toContainEqual({articleId:rows[0].article_id});
      expect(batches.get('world-collect')).toContainEqual({articleId:rows[1].article_id});
      expect(batches.get('world-search-douyin')).toContainEqual({sourceKey:keys[1]});
      await root.query("UPDATE world_provider_backoff SET retry_at=now() WHERE route='asr'");
      expect(await coolingDown(worker,'asr')).toBe(false);
      const lease=await claim(worker,Number(rows[1].article_id));
      await lease!.beginRemoteRound();
      await lease!.deferAudio();
      batches.clear();
      await tick();
      expect(batches.get('world-collect')??[]).not.toContainEqual({articleId:rows[1].article_id});
      expect(batches.get('world-transcribe')).toContainEqual({articleId:rows[1].article_id});
      const res=await worker.query('SELECT attempts,pending_plan FROM world_ingest_items WHERE article_id=$1',[rows[1].article_id]);
      expect(res.rows[0]).toEqual({attempts:0,pending_plan:{remote_rounds:1}});
    } finally {
      await root.query("DELETE FROM world_provider_backoff WHERE route='asr'");
      await root.query('DELETE FROM world_ingest_items WHERE source_key=ANY($1)',[keys]);
      await root.query('DELETE FROM world_sources WHERE source_key=ANY($1)',[keys]);
      await root.query('UPDATE collection_config SET platforms=$1,updated_at=clock_timestamp()',[old]);
    }
  });

  it('keeps one scan while failing over twice, restarting supplier pagination without losing progress',async()=>{
    const vendors=['tikhub','justone','dataxapi'].map(id=>id+'-'+tagId);
    const routes=vendors.map(id=>'world-v2:bilibili:'+id);
    const calls:Array<[string|undefined,number,number,string|undefined,string|undefined]>=[];
    const preference:string[]=[];
    const search:WorldProvider={...provider,remote:true,searchRevision:()=>'auto',
      prepareSearch:async k=>new Set(calls.length && k===key ? [vendors[0]!] : []),
      searchVendors(_platform,_policy,last) {
        const order=[...vendors].sort((a,b)=>Number(last.has(a))-Number(last.has(b)));
        preference.push(order[0]!);
        return order;
      },
      async list(input,_signal,_providers,vendor) {
        calls.push([vendor,input.page,input.offset,input.cursor,input.scanId]);
        if (calls.length===1) return {items:[work(1)],hasMore:true,cursor:'tikhub-only'};
        if (calls.length<4) throw new WorldProviderError('WORLD_PROVIDER_THROTTLED',false,60_000);
        return {items:[work(1),work(2)],hasMore:false};
      }};
    try {
      await sync(); await due();
      for (const result of [1,0,0,1]) expect(await discoverWorldPage(worker,key,search)).toBe(result);
      const {scan_state:state}=await source();
      expect(preference.slice(0,2)).toEqual(vendors.slice(0,2)); // Healthy page 2 keeps its existing cursor owner.
      expect(calls).toEqual([[vendors[0],1,0,undefined,state.scan_id],[vendors[0],2,1,'tikhub-only',state.scan_id],
        [vendors[1],1,0,undefined,state.scan_id],[vendors[2],1,0,undefined,state.scan_id]]);
      expect(state).toMatchObject({provider_rev:'auto',requests:4,valid_count:2,duplicate_items:1,pages_done:2,stop_reason:'quota'});
      expect(await articles()).toHaveLength(2);
      for (const [i,route] of routes.entries()) expect(await coolingDown(root,route)).toBe(i<2);
    } finally {
      await root.query('DELETE FROM world_provider_backoff WHERE route=ANY($1::text[])',[routes]);
    }
  });

  it('skips PG cooldowns and refunds all provisional page debits when remaining endpoints defer',async()=>{
    const vendors=['a','b','c'].map(id=>id+'-'+tagId);
    const routes=vendors.map(id=>'world-v2:bilibili:'+id);
    const calls:string[]=[];
    const search:WorldProvider={...provider,remote:true,searchRevision:()=>'auto',searchVendors:()=>vendors,
      async list(_input,_signal,_providers,vendor) {
        calls.push(vendor!);
        throw new WorldProviderError('WORLD_ENDPOINT_DEFERRED',false,60_000);
      }};
    try {
      await sync(); await due();
      await recordFailure(worker,routes[0]!,120_000);
      for (let i=0;i<3;i++) expect(await discoverWorldPage(worker,key,search)).toBe(0);
      expect(calls).toEqual(vendors.slice(1));
      const delayed=await source();
      expect(delayed.scan_state).toMatchObject({requests:0,attempts:0,pages_done:0});
      expect(delayed.scan_state.stop_reason).toBeUndefined();
      expect(delayed.next_run_at.getTime()).toBeGreaterThan(Date.now()+45_000);
      expect((await root.query('SELECT route FROM world_provider_backoff WHERE route=ANY($1::text[])',[routes])).rows)
        .toEqual([{route:routes[0]}]);
    } finally {
      await root.query('DELETE FROM world_provider_backoff WHERE route=ANY($1::text[])',[routes]);
    }
  });

  it('stops buying pages for a failing search route and immediately admits another vendor',async()=>{
    const route='test-bili-'+tagId;
    let calls=0;
    const search={...provider,remote:true,searchRevision:()=>route,
      list:async()=>{calls++;throw new WorldProviderError('WORLD_PROVIDER_REJECTED_301');}};
    try {
      await sync();
      for(let i=0;i<3;i++){
        await due();
        await expect(discoverWorldPage(worker,key,search)).rejects.toThrow('WORLD_PROVIDER_REJECTED_301');
      }
      await due();
      const before=(await source()).scan_state;
      expect(await discoverWorldPage(worker,key,search)).toBe(0);
      expect(calls).toBe(3);
      expect((await source()).scan_state).toEqual(before);
      expect(await discoverWorldPage(worker,key,{...provider,remote:true,searchRevision:()=>route+'-backup'})).toBe(2);
    } finally {
      await root.query('DELETE FROM world_provider_backoff WHERE route=$1',[route]);
    }
  });

  it('pauses remote discovery at 100 ready fetches while continuing work and syncing disabled topics', async () => {
    await root.query("INSERT INTO collection_topics(platform,tag_id) VALUES ('bilibili',$1)",[other]);
    await sync();
    await due();
    await root.query("UPDATE world_sources SET next_run_at=now()+interval '1 hour' WHERE source_key=$1",[secondKey]);
    const backlog=await root.query<{article_id:string}>(`INSERT INTO world_ingest_items(platform,platform_item_id,source_key,source_url)
      SELECT 'bilibili',$1::text||n,$2,$3::text||n FROM generate_series(1,100) n RETURNING article_id`,
    [prefix, secondKey, 'https://www.bilibili.com/video/'+prefix]);
    const controls=await root.query<{article_id:string;next_action:string}>(`
      INSERT INTO world_ingest_items(platform,platform_item_id,source_key,source_url,next_action,revoked_at,due_at)
      SELECT 'bilibili',$1::text||n,$2,$3::text||n,action,CASE WHEN action='revoke' THEN now() END,now()-interval '1 minute'
      FROM (VALUES (101,'index'),(102,'revoke')) t(n,action) RETURNING article_id,next_action`,
    [prefix,key,'https://www.bilibili.com/video/'+prefix]);
    const id = (action:string) => controls.rows.find(r=>r.next_action===action)!.article_id;
    const ids = new Set([...backlog.rows,...controls.rows].map(row=>row.article_id));
    const ours = (jobs:WorldWake[])=>jobs.filter(j=>'articleId' in j ? ids.has(j.articleId) : [key,secondKey].includes(j.sourceKey));
    const queued=await pending(true);
    expect(ours(queued)).toHaveLength(6); // two priority tasks, four ready video wake-ups
    const priority=[{articleId:id('revoke')},{articleId:id('index')}];
    expect(ours(queued).slice(0,2)).toEqual(priority);
    expect(ours(queued).length).toBeGreaterThan(2);
    expect(queued).not.toContainEqual({sourceKey:key});
    expect(await pending()).toContainEqual({sourceKey:key}); // local snapshot mode
    expect(ours(await pending(true,false))).toEqual(priority);

    await root.query("UPDATE world_ingest_items SET due_at=now()+interval '1 hour' WHERE platform_item_id=$1",[prefix+'1']);
    expect(await pending(true)).toContainEqual({sourceKey:key});
    await root.query('UPDATE world_ingest_items SET due_at=now() WHERE source_key=$1',[secondKey]);
    // Mirror the admin transaction which invalidates the configuration on tag changes.
    await root.query(`WITH paused AS (UPDATE system_tags SET enabled=false WHERE id=$1)
      UPDATE collection_config SET updated_at=clock_timestamp() WHERE singleton`,[other]);
    try {
      expect(ours(await pending(true))).toEqual([...priority,{sourceKey:key}]);
      expect((await root.query('SELECT enabled FROM world_sources WHERE source_key=$1',[secondKey])).rows[0].enabled).toBe(false);
    } finally { await root.query('UPDATE system_tags SET enabled=true WHERE id=$1',[other]); }
  });

  it('prioritizes active cursors and counts ongoing searches towards the remote page limit', async () => {
    await root.query("INSERT INTO collection_topics(platform,tag_id) VALUES ('bilibili',$1)",[other]);
    await sync();
    await due();
    await page(async () => ({items:[work(1)],hasMore:true,cursor:'session'}));
    await root.query("UPDATE world_sources SET next_run_at=now()-interval '1 hour' WHERE source_key=$1",[secondKey]);
    expect((await pending(true)).filter(x=>'sourceKey' in x)).toEqual([{sourceKey:key},{sourceKey:secondKey}]);
    await root.query("UPDATE world_sources SET lease_token=$2,lease_until=now()+interval '1 minute' WHERE source_key=$1",
      [secondKey,other]);
    await root.query(`INSERT INTO world_ingest_items(platform,platform_item_id,source_key,source_keys,source_url)
      SELECT 'bilibili',$1::text||n,$2,ARRAY[$3::text],$4::text||n FROM generate_series(2,99) n`,
    [prefix,secondKey,key,'https://www.bilibili.com/video/'+prefix]);
    // 99 due fetches allow one page, which the other live search already occupies.
    expect(await pending(true)).not.toContainEqual({sourceKey:key});
    await root.query("UPDATE world_sources SET lease_until=now()-interval '1 second' WHERE source_key=$1",[secondKey]);
    expect((await pending(true)).filter(x=>'sourceKey' in x)).toEqual([{sourceKey:key}]);
  });

  it('resumes a page after a transient failure, deduplicates and preserves the existing write plan', async () => {
    await sync();
    await due();
    expect(await page()).toBe(2);
    await root.query('UPDATE collection_topics SET item_count=5 WHERE tag_id=$1',[tagId]);
    await sync();
    await due();
    await root.query(`UPDATE world_ingest_items SET next_action='save',pending_plan='{"stage":"save"}',
      lease_token=$2,lease_until=now()+interval '1 minute' WHERE source_key=$1`,[key,tagId]);
    const ids = (await articles()).map(item => item.article_id);
    expect(await page(async () => ({items:[work(1),work(1),{...work(2),platformItemId:''}],
      hasMore:true, cursor:'next+page/2='}))).toBe(1);
    const first = (await source()).scan_state;
    expect(first).toMatchObject({next_page:2, pages_done:1, items_seen:3, invalid_items:1, valid_count:1, new_count:0,
      duplicate_items:1, cursor:'next+page/2=', seen_ids:[work(1).platformItemId]});
    await expect(page(async () => {
      throw new WorldProviderError('WORLD_PROVIDER_THROTTLED',false,180_000);
    })).rejects.toThrow('WORLD_PROVIDER_THROTTLED');
    const delayed = await source();
    expect(delayed.scan_state).toMatchObject({...first, requests:2, attempts:1, last_error_code:'WORLD_PROVIDER_THROTTLED'});
    expect(delayed.next_run_at.getTime()).toBeGreaterThan(Date.now()+150_000);
    expect(await page()).toBe(0);
    await due();
    expect(await page(async input => {
      expect(input).toMatchObject({page:2,offset:3,limit:4,cursor:'next+page/2='});
      return {items:[work(2),work(3)],hasMore:false};
    })).toBe(2);
    const rows = await articles();
    expect(rows).toHaveLength(3);
    for (const [i,id] of ids.entries()) {
      expect(rows[i]).toMatchObject({article_id:id, next_action:'save', pending_plan:{stage:'save'}, lease_token:tagId});
    }
    expect(rows[2]).toMatchObject({next_action:'fetch',platform_item_id:prefix+'3'});
    expect((await source()).scan_state).toMatchObject({scan_id:first.scan_id,pages_done:2,items_seen:5,attempts:0,
      valid_count:3,new_count:1,requests:3,stop_reason:'exhausted'});
  });

  it('counts only distinct valid works, allows a fixed-size page and discards playback data', async () => {
    await root.query('UPDATE collection_topics SET item_count=3 WHERE tag_id=$1',[tagId]);
    await sync();
    await due();
    const first = {...work(1), sourceUrl:work(1).sourceUrl+'?key=temporary', candidate:{
      material:{title:'private title',description:'',author:'',coverUrl:'',mediaKind:'video',topics:[],
        publishedMs:0,parts:[],accessMode:'public' as const},media:[{id:'0',urls:['https://cdn.example/video?key=temporary']}],
    }};
    expect(await page(async () => ({items:[first],rawCount:2,cursor:'same',hasMore:true}))).toBe(1);
    const sourceState = (await source()).scan_state;
    expect(JSON.stringify([sourceState,await articles()])).not.toMatch(/temporary|private title/);
    expect(await page(async input => {
      expect(input).toMatchObject({limit:2,cursor:'same',page:2,offset:2});
      return {items:[work(1),work(2)],cursor:'same',hasMore:true};
    })).toBe(1);
    expect(await page(async input => {
      expect(input).toMatchObject({limit:1,cursor:'same',page:3,offset:4});
      return {items:[work(2),work(3),work(4)],rawCount:4,cursor:'unused',hasMore:true};
    })).toBe(1);
    const state = (await source()).scan_state;
    expect(state).toMatchObject({items_seen:8, valid_count:3, new_count:3, duplicate_items:2, invalid_items:2,
      excess_items:1, pages_done:3, stop_reason:'quota'});
    expect(state).not.toHaveProperty('cursor');
    expect(state).not.toHaveProperty('seen_ids');
    expect((await articles()).map(item=>item.source_url)).toEqual([1,2,3].map(i=>work(i).sourceUrl));
  });

  it('excludes a withdrawn work without changing it or spending a quota slot', async () => {
    await sync();
    await due();
    await page();
    const id = (await articles())[0]!.article_id;
    await root.query("UPDATE world_ingest_items SET revoked_at=now(),next_action='blocked' WHERE article_id=$1",[id]);
    const withdrawn = (await articles())[0];
    await due();
    const cached:string[]=[], accepted:string[]=[];
    expect(await page(async () => ({
      items:[work(1),work(2),work(3),work(3),work(4)],hasMore:false,
      async cacheSelected(ids,all) {
        accepted.push(...all!);
        // A separate connection must already see the commit before the cache write.
        expect((await articles()).map(row=>row.platform_item_id)).toContain(work(3).platformItemId);
        cached.push(...ids);
      },
    }))).toBe(2);
    expect(cached).toEqual([work(3).platformItemId]);
    expect(accepted).toEqual([work(2).platformItemId,work(3).platformItemId]);
    expect((await articles())[0]).toEqual(withdrawn);
    expect((await source()).scan_state).toMatchObject({valid_count:2,new_count:1,invalid_items:1,stop_reason:'quota'});
  });

  it('stops on consecutive empty or overlapping pages and caps sparse but progressing searches', async () => {
    await root.query('UPDATE collection_topics SET item_count=20 WHERE tag_id=$1',[tagId]);
    await sync();
    await due();
    const repeat = async () => ({items:[work(1)],hasMore:true});
    expect(await page(repeat)).toBe(1);
    expect(await page(repeat)).toBe(0);
    expect(await page(async () => ({items:[],rawCount:1,hasMore:true}))).toBe(0);
    expect((await source()).scan_state).toMatchObject({requests:3,valid_count:1,stagnant_pages:2,stop_reason:'no_progress'});
    expect(await sync()).not.toContain(key);
    await due();
    for (let i=1; i<=6; i++) expect(await page(async () => ({items:[work(i)],hasMore:true}))).toBe(1);
    expect((await source()).scan_state).toMatchObject({requests:6,valid_count:6,new_count:5,stop_reason:'budget'});
    expect(await sync()).not.toContain(key);
  });

  it('bounds failed attempts and never persists malformed cursors or upstream messages', async () => {
    await sync();
    await due();
    for (const cursor of ['https://example.org/?token=secret','x'.repeat(4097),'bad\u0000cursor']) {
      await due();
      await expect(page(async () => ({items:[work(1)],hasMore:true,cursor}))).rejects.toThrow('WORLD_PAGE_INVALID');
      expect(await sync()).not.toContain(key);
    }
    const state = (await source()).scan_state;
    expect(state).toMatchObject({attempts:3, requests:3, stop_reason:'failed', interrupted_at:expect.any(String)});
    expect(state).not.toHaveProperty('cursor');
    expect(await articles()).toHaveLength(0);
    await due();
    await expect(page(async () => { throw new WorldProviderError('secret details',true); })).rejects.toThrow('WORLD_PAGE_FAILED');
    expect((await source()).scan_state).toMatchObject({requests:1, stop_reason:'failed', last_error_code:'WORLD_PAGE_FAILED'});
    await due();
    expect(await page()).toBe(2);
  });

  it('rejects stale results after takeover or disabling an ancestor during the provider call', async () => {
    await sync();
    await due();
    expect(await page(async () => {
      await root.query("UPDATE world_sources SET lease_until=now()-interval '1 minute' WHERE source_key=$1",[key]);
      expect(await page(async () => ({items:[work(4)],hasMore:false}))).toBe(1);
      return {items:[work(5)],hasMore:false,cacheSelected:async()=>{throw Error('STALE_PAGE_CACHED');}};
    })).toBe(0);
    await due();
    expect(await page(async () => {
      await root.query('UPDATE system_tags SET enabled=false WHERE id=$1',[category]);
      return {items:[work(6)],hasMore:false};
    })).toBe(0);
    expect(await sync()).not.toContain(key);
    expect(await source()).toMatchObject({enabled:false,lease_token:null});
    expect((await articles()).map(r => r.platform_item_id)).toEqual([prefix+'4']);
  });

  it('preserves first discovery and deduplicates the second source even when the first is disabled', async () => {
    await sync();
    await due();
    await page();
    const id = Number((await articles())[0]!.article_id);
    await root.query('DELETE FROM collection_topics WHERE tag_id=$1',[tagId]);
    await root.query("INSERT INTO collection_topics(platform,tag_id) VALUES ('bilibili',$1)",[other]);
    expect(await mayFetchWorldDetail(worker,id)).toBe(false);
    await sync();
    expect(await mayFetchWorldDetail(worker,id)).toBe(false);
    expect(await claim(worker,id)).toBeUndefined();
    for (let i=0; i<2; i++) {
      await root.query('UPDATE world_sources SET next_run_at=now() WHERE source_key=$1',[secondKey]);
      await discoverWorldPage(worker,secondKey,{...provider,list:async () => ({items:[work(1)],hasMore:false})});
    }
    expect((await articles())[0]).toMatchObject({source_key:key,source_keys:[key,secondKey]});
    expect(await mayFetchWorldDetail(worker,id)).toBe(true);
    expect(await mayFetchWorldDetail(worker,Number((await articles())[1]!.article_id))).toBe(false);
    expect(await claim(worker,id)).toBeDefined();
    await root.query('UPDATE system_tags SET enabled=false WHERE id=$1',[other]);
    expect(await mayFetchWorldDetail(worker,id)).toBe(false);
    await root.query('UPDATE system_tags SET enabled=true WHERE id=$1',[other]);
  });

  it('checks the live configuration before detail even when the source projection is stale', async () => {
    await sync();
    await due();
    await page();
    const id = Number((await articles())[0]!.article_id);
    const allowed = () => mayFetchWorldDetail(worker,id);
    expect(await allowed()).toBe(true);
    await root.query('UPDATE system_tags SET enabled=false WHERE id=$1',[leaf]);
    expect(await allowed()).toBe(true);
    await root.query('UPDATE system_tags SET enabled=true WHERE id=$1',[leaf]);
    for (const tag of [category,tagId]) {
      await root.query('UPDATE system_tags SET enabled=false WHERE id=$1',[tag]);
      expect(await allowed()).toBe(false);
      await root.query('UPDATE system_tags SET enabled=true WHERE id=$1',[tag]);
    }
    await root.query('UPDATE collection_config SET enabled=false WHERE singleton');
    expect(await allowed()).toBe(false);
    await root.query(`UPDATE collection_config SET enabled=true,
      platforms=jsonb_set(platforms,'{bilibili,enabled}','false') WHERE singleton`);
    expect(await allowed()).toBe(false);
    expect((await source()).enabled).toBe(true);
    await root.query(`UPDATE collection_config SET platforms=jsonb_set(platforms,'{bilibili,enabled}','true') WHERE singleton`);
    expect(await allowed()).toBe(true);
    await root.query('UPDATE world_sources SET enabled=false WHERE source_key=$1',[key]);
    expect(await allowed()).toBe(false);
    await root.query('UPDATE world_sources SET enabled=true WHERE source_key=$1',[key]);
    await root.query('UPDATE world_ingest_items SET revoked_at=now() WHERE article_id=$1',[id]);
    expect(await allowed()).toBe(false);
  });

  it('starts with a new offset on the next scheduled run after replacing a list mid-scan', async () => {
    await sync();
    await due();
    await page(async () => ({items:[work(2)],hasMore:true}));
    const changed = {...provider,revision:'changed'};
    expect(await discoverWorldPage(worker,key,changed)).toBe(0);
    expect((await source()).scan_state).toMatchObject({last_error_code:'WORLD_SOURCE_CHANGED',items_seen:1});
    expect(await sync()).not.toContain(key);
    await due();
    expect(await discoverWorldPage(worker,key,changed)).toBe(2);
    expect((await source()).scan_state).toMatchObject({items_seen:2, pages_done:1, provider_rev:'changed'});
  });
});
