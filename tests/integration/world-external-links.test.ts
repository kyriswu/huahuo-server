import { randomInt, randomUUID } from 'node:crypto';
import type { FastifyInstance } from 'fastify';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { buildApiServer } from '../../src/apps/api-server.js';
import { migrate } from '../../src/db/migrate.js';
import { ManticoreWorldStore } from '../../src/integrations/search-index/world.js';
import { createDependencies, poolFor } from '../../src/plugins/dependencies.js';
import { ExternalLinks } from '../../src/modules/external-links/service.js';
import { LinkRepository } from '../../src/modules/external-links/repository.js';
import * as probes from '../../src/modules/external-links/probe.js';
import type { LinkTarget } from '../../src/modules/external-links/types.js';
import { loadTestConfig } from '../sms-fixture.js';
import { work } from '../world-search-fixture.js';
import { fixtureScopeHeaders, insertFixtureSession, insertFixtureUser, testJwtEnv } from './jwt-fixture.js';

const migrationUrl=process.env.TEST_DATABASE_MIGRATION_URL;
if (!migrationUrl || !/^huahuo_test_[a-f0-9]{32}$/.test(new URL(migrationUrl).pathname.slice(1))) {
  throw Error('ISOLATED_TEST_DATABASE_REQUIRED');
}
const migrator=loadTestConfig('migrate',{DATABASE_URL:migrationUrl});
const db=poolFor(migrator);
const config=loadTestConfig('api-server',{...process.env,...testJwtEnv,APP_ENV:'test',
  DATABASE_URL:process.env.TEST_DATABASE_API_URL,APP_TOKEN_SECRET:'external-links-integration-test-secret',
  APP_PUBLIC_BASE_URL:'https://links.test',LOG_LEVEL:'silent'});
const deps=createDependencies(config);
const store=new LinkRepository(deps.pool!,config.appTokenSecret!);
const id=String(randomInt(2**40,2**41)),asset=randomUUID(),owner=randomUUID();
const ref={sourceType:'asset' as const,sourceId:asset};
const original='https://www.douyin.com/video/'+id;
const mobile='https://www.iesdouyin.com/share/video/'+id+'/';
const path='/api/v1/links/open?sourceType=asset&sourceId='+asset;
let app: FastifyInstance,headers:Record<string,string>,other:Record<string,string>;
const inspect=probes.probeLink;
const probe=vi.spyOn(probes,'probeLink').mockImplementation(async (target,url)=>
  url===mobile && target.itemId===id ? {status:'available',itemId:id} : {status:'unavailable'});

beforeAll(async()=>{
  await migrate(migrator);
  await insertFixtureUser(db,owner);
  headers=fixtureScopeHeaders(await insertFixtureSession(db,owner));
  other=fixtureScopeHeaders(await insertFixtureSession(db,await insertFixtureUser(db)));
  await db.query(`INSERT INTO content_assets(content_asset_id,user_id,title,content_asset_revision_id,etag,asset_kind,source_kind,source_id)
    VALUES($1,$2,'已导入文章',$1,'external-links','link','link',$3)`,[asset,owner,original]);
  app=await buildApiServer({config,dependencies:deps});
});
afterAll(async()=>{
  probe.mockRestore();
  await app?.close();
  await db.end();
});

describe('verified external links with isolated PostgreSQL and Redis',()=>{
  it('isolates owners, rejects arbitrary URLs and stores only verified encrypted addresses',async()=>{
    expect((await app.inject({url:path})).statusCode).toBe(401);
    expect((await app.inject({url:path+'&url=https://example.org',headers})).statusCode).toBe(400);
    expect((await app.inject({method:'HEAD',url:path,headers})).statusCode).not.toBe(302);
    const alien=await app.inject({url:path,headers:other});
    expect(alien.body).toContain('原文暂时无法访问');
    expect(alien.headers.location).toBeUndefined();
    expect(probe).not.toHaveBeenCalled();
    const result=await app.inject({url:path,headers});
    expect(result.statusCode).toBe(302);
    expect(result.headers).toMatchObject({location:mobile,'cache-control':'no-store','referrer-policy':'no-referrer'});
    const sql='SELECT access_url,updated_at::text FROM external_links WHERE access_scope=$1';
    const saved=(await db.query(sql,['asset:'+asset])).rows;
    expect(saved).toHaveLength(1);
    expect(saved[0].access_url).not.toContain('douyin');
    expect((await app.inject({url:path,headers})).headers.location).toBe(mobile);
    expect((await db.query(sql,['asset:'+asset])).rows).toEqual(saved);
    expect((await db.query('SELECT source_id FROM content_assets WHERE content_asset_id=$1',[asset])).rows[0].source_id).toBe(original);
    expect(probe).toHaveBeenCalledTimes(2);
  });

  it('merges concurrent expired opens across API instances and rejects stale writes',async()=>{
    const itemId=randomUUID().replaceAll('-','').slice(0,24);
    const target:LinkTarget={platform:'xiaohongshu',scope:'asset:'+randomUUID(),trustedTitle:true,title:'原始标题',
      sourceUrl:'https://xhslink.com/o/abc'};
    const next='https://www.xiaohongshu.com/discovery/item/'+itemId+'?xsec_token=new';
    const lookup=vi.fn(async()=>next);
    const services={source:async()=>target,store,cache:deps.cache,prefix:config.queuePrefix,lookup,
      probe:async (_target:LinkTarget,url:string)=>url===next ? {status:'available' as const,itemId} : {status:'expired' as const}};
    expect(await store.save(target,itemId,target.sourceUrl)).toBe(true);
    const old=await store.read(target);
    const replicas=[new ExternalLinks(services),new ExternalLinks(services)];
    const scope={userId:owner,sessionId:randomUUID(),traceId:randomUUID()};
    const urls=await Promise.all(Array.from({length:100},(_,i)=>
      replicas[i%2]!.open(scope,ref,AbortSignal.timeout(4000))));
    expect(new Set(urls)).toEqual(new Set([next]));
    expect(lookup).toHaveBeenCalledTimes(1);
    expect(await store.save(target,itemId,target.sourceUrl,old)).toBe(false);
    expect((await store.read(target))?.url).toBe(next);
  });

  it('pins the part revealed by b23.tv and rebuilds its direct URL without a provider',async()=>{
    const scope={userId:owner,sessionId:randomUUID(),traceId:randomUUID()};
    const target:LinkTarget={platform:'bilibili',scope:'asset:'+randomUUID(),sourceUrl:'https://b23.tv/abc'};
    const direct='https://www.bilibili.com/video/BV123?p=2';
    const lookup=vi.fn();
    const page=()=>new Response('<script>window.__INITIAL_STATE__='+JSON.stringify({video:{p:2,viewInfo:{
      bvid:'BV123',aid:1234,state:0,rights:{pay:0},videos:2,pages:[{page:1,cid:98},{page:2,cid:99}],
    }}})+'</script>');
    const request=vi.fn<typeof fetch>()
      .mockResolvedValueOnce(new Response(null,{status:302,headers:{location:direct}}))
      .mockResolvedValueOnce(page())
      .mockResolvedValueOnce(Response.json({code:-404})).mockResolvedValueOnce(Response.json({code:-404}))
      .mockResolvedValueOnce(page()).mockResolvedValueOnce(page());
    const service=new ExternalLinks({source:async()=>target,store,cache:deps.cache,prefix:config.queuePrefix,lookup,
      probe:(t,u,s)=>inspect(t,u,s,request)});
    const open=()=>service.open(scope,ref,AbortSignal.timeout(3000));
    expect(await open()).toBe(target.sourceUrl);
    expect(await store.read(target)).toMatchObject({partId:'2',itemId:'BV123'});
    expect(await open()).toBe(direct);
    expect(await open()).toBe(direct);
    expect(await store.read(target)).toMatchObject({partId:'2',url:direct});
    expect(lookup).not.toHaveBeenCalled();
  });

  it.skipIf(!process.env.TEST_MANTICORE_URL)('rechecks current news access, saved history and ledger revocation',async()=>{
    const writer=new ManticoreWorldStore({url:process.env.TEST_MANTICORE_URL!,token:process.env.TEST_MANTICORE_WRITER!});
    const row=await work(Number(id),'新闻原题','正文','douyin',0);
    row.head.source_url=original;
    await writer.replaceArticle(row.head);
    const root=randomUUID(),topic=randomUUID(),leaf=randomUUID(),saved=randomUUID();
    await db.query(`INSERT INTO system_tags(id,parent_id,name,code) VALUES
      ($1,NULL,$1::uuid::text,'r_'||$1::uuid::text),($2,$1,'主题','p_'||$2::uuid::text),($3,$2,'标签','l_'||$3::uuid::text)`,[root,topic,leaf]);
    try {
      await db.query(`INSERT INTO world_ingest_items(article_id,platform,platform_item_id,source_key,source_url,input_hash,first_seen_at,next_action)
        OVERRIDING SYSTEM VALUE VALUES ($1,'douyin',$2,'test-external',$3,$4,now(),'idle')`,[id,id,original,row.head.input_hash]);
      await db.query('INSERT INTO news_article_tags(article_id,tag_id,score) VALUES ($1,$2,0.98)',[id,leaf]);
      const article='/api/v1/links/open?sourceType=article&sourceId='+id;
      expect((await app.inject({url:article,headers})).headers.location).toBeUndefined();
      expect((await app.inject({url:article+'&topicId='+topic,headers})).headers.location).toBe(mobile);
      await db.query('INSERT INTO news_tag_follows(user_id,tag_id) VALUES ($1,$2)',[owner,topic]);
      expect((await app.inject({url:article,headers})).headers.location).toBe(mobile);
      await db.query("UPDATE world_ingest_items SET first_seen_at=now()-interval '8 days' WHERE article_id=$1",[id]);
      await db.query(`INSERT INTO content_assets(content_asset_id,user_id,title,content_asset_revision_id,etag,asset_kind,source_kind,source_id,news_article_id)
        VALUES($1,$2,'保存的原文',$1,'history','link','link',$3,$4)`,[saved,owner,original,id]);
      const history='/api/v1/links/open?sourceType=asset&sourceId='+saved;
      expect((await app.inject({url:article,headers})).headers.location).toBeUndefined();
      expect((await app.inject({url:history,headers})).headers.location).toBe(mobile);
      expect((await app.inject({url:history,headers:other})).headers.location).toBeUndefined();
      await db.query('UPDATE world_ingest_items SET revoked_at=now() WHERE article_id=$1',[id]);
      expect((await app.inject({url:history,headers})).headers.location).toBeUndefined();
    } finally {
      await db.query('DELETE FROM news_tag_follows WHERE tag_id=$1',[topic]);
      await db.query('DELETE FROM news_article_tags WHERE article_id=$1',[id]);
      await db.query('DELETE FROM world_ingest_items WHERE article_id=$1',[id]);
      await db.query('DELETE FROM system_tags WHERE id=ANY($1::uuid[])',[[root,topic,leaf]]);
    }
  });
});
