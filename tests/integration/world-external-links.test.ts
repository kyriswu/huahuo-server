import { randomInt, randomUUID } from 'node:crypto';
import { Worker } from 'bullmq';
import { Redis } from 'ioredis';
import { readFile } from 'node:fs/promises';
import type { FastifyInstance } from 'fastify';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { buildApiServer } from '../../src/apps/api-server.js';
import { migrate } from '../../src/db/migrate.js';
import { createDependencies, poolFor } from '../../src/plugins/dependencies.js';
import { runDatabaseAssertions } from '../../src/release/gates.js';
import { createRemoteWorldProvider } from '../../src/modules/external-world/remote.js';
import { collectedKey } from '../../src/modules/external-links/collected.js';
import { collectionCacheSecret } from '../../src/integrations/collection/registry.js';
import { handleLookup, LinkLookupClient, reserveLookup } from '../../src/modules/external-links/lookup.js';
import { ExternalLinks } from '../../src/modules/external-links/service.js';
import { digest } from '../../src/lib/crypto.js';
import { parseSourceUrl } from '../../src/modules/external-links/source.js';
import { LinkRepository, linkKey } from '../../src/modules/external-links/repository.js';
import * as probes from '../../src/modules/external-links/probe.js';
import type { LinkTarget } from '../../src/modules/external-links/types.js';
import { loadTestConfig } from '../sms-fixture.js';
import { fixtureScopeHeaders, insertFixtureSession, insertFixtureUser, testJwtEnv } from './jwt-fixture.js';

const migrationUrl=process.env.TEST_DATABASE_MIGRATION_URL;
if (!migrationUrl || !/^huahuo_test_[a-f0-9]{32}$/.test(new URL(migrationUrl).pathname.slice(1))) {
  throw Error('ISOLATED_TEST_DATABASE_REQUIRED');
}
const migrator=loadTestConfig('migrate',{DATABASE_URL:migrationUrl});
const db=poolFor(migrator);
const config=loadTestConfig('api-server',{...process.env,...testJwtEnv,APP_ENV:'test',REDIS_KEY_PREFIX:'links-'+randomUUID(),
  DATABASE_URL:process.env.TEST_DATABASE_API_URL,APP_TOKEN_SECRET:'external-links-integration-test-secret',
  APP_PUBLIC_BASE_URL:'https://links.test',LOG_LEVEL:'silent'});
const deps=createDependencies(config);
const store=new LinkRepository(deps.pool!,config.appTokenSecret!);
const id=String(randomInt(2**40,2**41)),owner=randomUUID();
const original='https://www.douyin.com/video/'+id;
const mobile='https://www.iesdouyin.com/share/video/'+id+'/';
const endpoint='/api/v1/links/open';
const forUrl=(sourceUrl:string)=>endpoint+'?'+new URLSearchParams({sourceUrl});
const path=forUrl(original);
const active=async()=>true;
let app: FastifyInstance,headers:Record<string,string>,other:Record<string,string>;
const inspect=probes.probeLink;
const probe=vi.spyOn(probes,'probeLink').mockImplementation(async (target,url)=>
  url===mobile && target.itemId===id ? {status:'available',itemId:id} : {status:'unavailable'});

beforeAll(async()=>{
  await migrate(migrator);
  await insertFixtureUser(db,owner);
  headers=fixtureScopeHeaders(await insertFixtureSession(db,owner));
  other=fixtureScopeHeaders(await insertFixtureSession(db,await insertFixtureUser(db)));
  app=await buildApiServer({config,dependencies:deps});
});
afterAll(async()=>{
  probe.mockRestore();
  await app?.close();
  await db.end();
});

describe('verified external links with isolated PostgreSQL and Redis',()=>{
  it('checks the link indexes and grants without reading any user link',async()=>{
    const sql=await readFile('scripts/release/changes/20261230-xhs-collected-links/verify-db.sql','utf8');
    for (const role of [migrator,config]) await expect(runDatabaseAssertions(role,sql)).resolves.toBe(3);
  });

  it('accepts only one sourceUrl and checks the session before any platform request',async()=>{
    for (const url of [endpoint,endpoint+'?ref=example',endpoint+'?sourceType=article&sourceId='+id,
      endpoint+'?sourceType=asset&sourceId='+randomUUID(),forUrl(''),forUrl('file:///etc/hosts'),
      forUrl('https://example.org/'+'x'.repeat(8192)),path+'&sourceUrl=extra',path+'&title=extra',
      path+'&topicId='+randomUUID(),path+'&ref=extra',path+'&sourceId='+id,path+'&url=abc']) {
      const response=await app.inject({url,headers});
      expect(response.statusCode).toBe(400);
      expect(response.headers.location).toBeUndefined();
    }
    expect((await app.inject({url:path})).statusCode).toBe(401);
    expect((await app.inject({url:path,headers:{...headers,'x-idempotency-key':randomUUID()}})).statusCode).toBe(400);
    expect((await app.inject({method:'HEAD',url:path,headers})).statusCode).not.toBe(302);
    for (const sourceUrl of ['https://example.org/article','https://127.0.0.1/','https://user@douyin.com/video/1',
      'https://www.douyin.com/other','https://mp.weixin.qq.com/s?__biz=none']) {
      const result=await app.inject({url:forUrl(sourceUrl),headers});
      expect(result.statusCode).toBe(200);
      expect(result.headers['content-type']).toContain('text/html');
      expect(result.body).toContain('原文暂时无法访问');
      expect(result.headers.location).toBeUndefined();
    }
    expect(probe).not.toHaveBeenCalled();
  });

  it('opens a URL without any article or asset and shares only verified public results across sessions',async()=>{
    const result=await app.inject({url:path,headers});
    expect(result.statusCode).toBe(302);
    expect(result.headers).toMatchObject({location:mobile,'cache-control':'no-store','referrer-policy':'no-referrer'});
    const read=()=>db.query('SELECT access_url,updated_at::text FROM external_links WHERE id=$1',[linkKey(parseSourceUrl(original)!)]);
    const saved=(await read()).rows;
    expect(saved).toHaveLength(1);
    expect(saved[0].access_url).not.toContain('douyin');
    expect((await app.inject({url:path,headers:other})).headers.location).toBe(mobile);
    expect((await app.inject({url:path,headers:{...headers,'x-huahuo-session-id':randomUUID()}})).statusCode).toBe(401);
    expect((await read()).rows).toEqual(saved);
    expect(probe).toHaveBeenCalledTimes(1);
  });

  it('preserves nested query encoding, isolates different share tokens and refuses an unverifiable page',async()=>{
    const itemId='b'.repeat(24);
    const url='https://www.xiaohongshu.com/discovery/item/'+itemId+'?xsec_token=ab%2Bcd%3D&xsec_source=pc_search';
    probe.mockResolvedValueOnce({status:'available',itemId});
    expect((await app.inject({url:forUrl(url),headers})).headers.location).toBe(url);
    expect(probe).toHaveBeenLastCalledWith(expect.objectContaining({sourceUrl:url,itemId}),url,expect.any(AbortSignal),expect.any(Function));
    const otherUrl=url.replace('ab%2Bcd','different');
    const otherResult=await app.inject({url:forUrl(otherUrl),headers});
    expect(otherResult.statusCode).toBe(200);
    expect(otherResult.headers.location).toBeUndefined();
    expect(otherResult.body).not.toContain('xsec_token');
    expect(await store.read(parseSourceUrl(otherUrl)!)).toBeUndefined();
  });

  it('promotes an accepted search signature only after a real queue handoff and a matching probe',async()=>{
    const itemId=randomUUID().replaceAll('-','').slice(0,24);
    const bare='https://www.xiaohongshu.com/explore/'+itemId;
    const target=parseSourceUrl(bare)!;
    const {queuePrefix:prefix,redisQueueUrl}=config;
    const connection=new Redis(redisQueueUrl,{maxRetriesPerRequest:null});
    const workerConfig={...config,justOneApiToken:'fixture-collection-secret',tikHubApiToken:'fixture-detail-secret'};
    const secret=collectionCacheSecret(workerConfig);
    const paid=vi.fn(async()=>undefined);
    const jobs:string[]=[];
    const worker=new Worker('extraction',async job=>{
      const result=await handleLookup(job,prefix,deps.cache,paid,secret);
      jobs.push(JSON.stringify([job.data,result]));
      return result;
    },{prefix,connection});
    const token='collected+fixture=';
    const signed='https://www.xiaohongshu.com/discovery/item/'+itemId+'?xsec_token=collected%2Bfixture%3D&xsec_source=pc_search';
    const search=vi.fn(async()=>Response.json({code:0,data:{has_more:false,items:[
      {model_type:'note',note:{type:'normal',id:itemId,xsec_token:token}},
    ]}}));
    try {
      await worker.waitUntilReady();
      const provider=createRemoteWorldProvider(workerConfig,{cache:deps.cache,fetchImpl:search});
      const page=await provider.list({platform:'xiaohongshu',keyword:'笔记',tagId:'local',offset:0,limit:1,page:1},
        AbortSignal.timeout(3000));
      expect(page.items).toEqual([{sourceUrl:bare,platformItemId:itemId}]);
      const key=collectedKey(prefix,itemId);
      expect(await deps.cache!.get(key)).toBeNull();
      await page.cacheSelected!([itemId]);
      const staged=await deps.cache!.get(key);
      expect(staged).toBeTruthy();
      expect(staged).not.toContain('collected');
      expect(await store.read(target)).toBeUndefined();
      expect((await app.inject({url:forUrl(bare)})).statusCode).toBe(401);
      expect(jobs).toHaveLength(0);
      probe.mockResolvedValueOnce({status:'available',itemId});
      const result=await app.inject({url:forUrl(bare),headers});
      expect(result.statusCode).toBe(302);
      expect(result.headers.location).toBe(signed);
      expect(await deps.cache!.get(prefix+':links:budget:'+digest(owner))).toBeNull();
      const saved=await store.read(target);
      expect(saved?.url).toBe(signed);
      expect(saved?.ciphertext).not.toContain('collected');
      expect((await app.inject({url:forUrl(bare),headers:other})).headers.location).toBe(signed);
      expect(search).toHaveBeenCalledTimes(1);
      expect(paid).not.toHaveBeenCalled();
      expect(jobs).toHaveLength(1);
      expect(jobs[0]).not.toMatch(/collected|xsec_token|xiaohongshu/);
    } finally {
      await worker.close();
      connection.disconnect();
    }
  },25_000);

  it('bounds billable lookups per user while direct pages and other sessions stay independent',async()=>{
    const note='c'.repeat(24);
    const signed='https://www.xiaohongshu.com/discovery/item/'+note+'?xsec_token=fixture';
    const url=forUrl('https://www.xiaohongshu.com/explore/'+note);
    const user=await insertFixtureUser(db);
    const limited=fixtureScopeHeaders(await insertFixtureSession(db,user));
    const lookup=vi.spyOn(LinkLookupClient.prototype,'lookup').mockResolvedValue(signed);
    try {
      const budget=await Promise.all(Array.from({length:11},()=>reserveLookup(deps.cache,config.queuePrefix,user)));
      expect(budget.filter(Boolean)).toHaveLength(10);
      expect((await app.inject({url,headers:limited})).statusCode).toBe(200);
      expect(lookup).not.toHaveBeenCalled();
      expect((await app.inject({url:path,headers:limited})).headers.location).toBe(mobile);
      probe.mockResolvedValueOnce({status:'available',itemId:note});
      expect((await app.inject({url,headers})).headers.location).toBe(signed);
      expect(lookup).toHaveBeenCalledExactlyOnceWith({platform:'xiaohongshu',itemId:note},expect.any(AbortSignal));
      expect((await app.inject({url,headers:limited})).headers.location).toBe(signed);
    } finally { lookup.mockRestore(); }
  });

  it('merges concurrent expired opens across API instances and rejects stale writes',async()=>{
    const itemId=randomUUID().replaceAll('-','').slice(0,24);
    const target=parseSourceUrl('https://xhslink.com/o/'+randomUUID())!;
    const next='https://www.xiaohongshu.com/discovery/item/'+itemId+'?xsec_token=new';
    const lookup=vi.fn(async()=>next);
    const services={store,cache:deps.cache,prefix:config.queuePrefix,lookup,
      probe:async (_target:LinkTarget,url:string)=>url===next ? {status:'available' as const,itemId} : {status:'expired' as const}};
    expect(await store.save(target,itemId,target.sourceUrl)).toBe(true);
    const old=await store.read(target);
    const replicas=[new ExternalLinks(services),new ExternalLinks(services)];
    const urls=await Promise.all(Array.from({length:100},(_,i)=>
      replicas[i%2]!.open(target,AbortSignal.timeout(4000),active)));
    expect(new Set(urls)).toEqual(new Set([next]));
    expect(lookup).toHaveBeenCalledTimes(1);
    expect(await store.save(target,itemId,target.sourceUrl,old)).toBe(false);
    expect((await store.read(target))?.url).toBe(next);
  });

  it('pins the part revealed by b23.tv and rebuilds its direct URL without a provider',async()=>{
    const target=parseSourceUrl('https://b23.tv/'+randomUUID())!;
    const direct='https://m.bilibili.com/video/BV123?p=2';
    const lookup=vi.fn();
    const page=()=>new Response('<script>window.__INITIAL_STATE__='+JSON.stringify({video:{p:2,viewInfo:{
      bvid:'BV123',aid:1234,state:0,rights:{pay:0},videos:2,pages:[{page:1,cid:98},{page:2,cid:99}],
    }}})+'</script>');
    const request=vi.fn<typeof fetch>()
      .mockResolvedValueOnce(new Response(null,{status:302,headers:{location:direct}}))
      .mockResolvedValueOnce(page())
      .mockResolvedValueOnce(Response.json({code:-404})).mockResolvedValueOnce(Response.json({code:-404}))
      .mockResolvedValueOnce(page()).mockResolvedValueOnce(page());
    const service=new ExternalLinks({store,cache:deps.cache,prefix:config.queuePrefix,lookup,
      probe:(t,u,s)=>inspect(t,u,s,request)});
    const open=()=>service.open(target,AbortSignal.timeout(3000),active);
    expect(await open()).toBe(direct);
    expect(await store.read(target)).toMatchObject({partId:'2',itemId:'BV123',url:direct});
    // A previously saved short link can still expire after the upgrade.
    expect(await store.save(target,'BV123',target.sourceUrl,await store.read(target))).toBe(true);
    // Expire the positive validation cache for this address only.
    const key=config.queuePrefix+':links:verified:'+digest(JSON.stringify([linkKey(target),target.sourceUrl,'BV123','2']));
    await deps.cache!.del!(key);
    expect(await open()).toBe(direct);
    expect(await open()).toBe(direct);
    expect(await store.read(target)).toMatchObject({partId:'2',url:direct});
    expect(lookup).not.toHaveBeenCalled();
  });

});
