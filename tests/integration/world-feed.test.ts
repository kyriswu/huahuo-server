import { randomInt, randomUUID } from 'node:crypto';
import type { FastifyInstance } from 'fastify';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { buildApiServer } from '../../src/apps/api-server.js';
import { migrate } from '../../src/db/migrate.js';
import { ManticoreWorldStore } from '../../src/integrations/search-index/world.js';
import { poolFor } from '../../src/plugins/dependencies.js';
import { loadTestConfig } from '../sms-fixture.js';
import { work } from '../world-search-fixture.js';
import { fixtureScopeHeaders, insertFixtureSession, insertFixtureUser, testJwtEnv } from './jwt-fixture.js';

const url = process.env.TEST_MANTICORE_URL;
const migrationUrl = process.env.TEST_DATABASE_MIGRATION_URL;
if (!migrationUrl || !/^huahuo_test_[a-f0-9]{32}$/.test(new URL(migrationUrl).pathname.slice(1))) {
  throw Error('ISOLATED_TEST_DATABASE_REQUIRED');
}
const migrator = loadTestConfig('migrate',{DATABASE_URL:migrationUrl});
const db = poolFor(migrator);
const config = loadTestConfig('api-server',{...process.env,...testJwtEnv,APP_ENV:'test',
  DATABASE_URL:process.env.TEST_DATABASE_API_URL,APP_TOKEN_SECRET:'news-feed-integration-secret-for-test',
  APP_PUBLIC_BASE_URL:'https://feed.test',LOG_LEVEL:'silent'});
const prefix = '/api/v1/news';
const category = randomUUID(), topic = randomUUID(), leaf = randomUUID(), extra = randomUUID(), other = randomUUID();
const sibling = randomUUID(), second = randomUUID(), third = randomUUID(), empty = randomUUID(), future = randomUUID();
const base = randomInt(2**40,2**41);
let app: FastifyInstance, writer: ManticoreWorldStore;
type Headers = Record<string,string>;
let a:Headers, b:Headers;
const get = (path:string, headers:Headers=a) => app.inject({url:prefix+path,headers});
const follow = (tag:string, headers:Headers=a, method:'PUT'|'DELETE'='PUT') =>
  app.inject({method,url:prefix+'/follows/'+tag,headers});

async function seed(offset:number, age:string, tags:string[], mode='visible') {
  const id = base + offset;
  const row = await work(id,'文章'+offset,'正文'+offset,'douyin',0);
  const {rows:[item]} = await db.query(`INSERT INTO world_ingest_items
    (article_id,platform,platform_item_id,source_key,source_url,input_hash,first_seen_at,next_action)
    OVERRIDING SYSTEM VALUE VALUES ($1,'douyin',$2,'test-feed',$3,$4,
      date_trunc('day',now(),'Asia/Shanghai')+$5::interval,'idle') RETURNING first_seen_at`,
  [id,String(id),row.head.source_url,row.head.input_hash,age]);
  await db.query(`INSERT INTO news_article_tags(article_id,tag_id,score)
    SELECT $1,id,0.98 FROM unnest($2::uuid[]) id`,[id,tags]);
  if (mode==='missing') return;
  row.head.first_seen_ms = item.first_seen_at.getTime();
  if (mode==='private') row.head.access_mode='private';
  if (mode==='incomplete') row.head.material_state='pending';
  if (mode==='mismatch') row.head.input_hash='f'.repeat(64);
  await writer.insertBlocks(row.blocks);
  await writer.replaceArticle(row.head);
  if (mode==='withdrawn') await writer.insertWithdrawal(id,Date.now());
  if (mode==='revoked') await db.query('UPDATE world_ingest_items SET revoked_at=now() WHERE article_id=$1',[id]);
}

describe.skipIf(!url)('personal news feed', () => {
  beforeAll(async () => {
    if (!url || !/^http:\/\/127\.0\.0\.1:\d+$/.test(url)) throw Error('TEST_MANTICORE_LOOPBACK_REQUIRED');
    await migrate(migrator);
    writer = new ManticoreWorldStore({url,token:process.env.TEST_MANTICORE_WRITER!});
    app = await buildApiServer({config});
    a = fixtureScopeHeaders(await insertFixtureSession(db,await insertFixtureUser(db)));
    b = fixtureScopeHeaders(await insertFixtureSession(db,await insertFixtureUser(db)));
    await db.query(`INSERT INTO system_tags(id,parent_id,name,code) VALUES
      ($1,NULL,$1::uuid::text,'r_'||$1::uuid::text),($2,$1,'运动','p_'||$2::uuid::text),
      ($3,$2,'网球','l_'||$3::uuid::text),($4,$6,'音乐','s_'||$4::uuid::text),
      ($5,$7,'数码','o_'||$5::uuid::text),($6,$1,'文艺','p_'||$6::uuid::text),
      ($7,$1,'科技','p_'||$7::uuid::text),($8,$2,'羽毛球','l_'||$8::uuid::text),
      ($9,$1,'旅行','p_'||$9::uuid::text)`,[category,topic,leaf,extra,other,second,third,sibling,empty]);
    await seed(1,'-1 day -1 microsecond',[leaf]);
    await seed(2,'-1 day',[leaf]);
    await seed(3,'-1 day 1 microsecond',[sibling]);
    await seed(4,'0 seconds',[leaf]);
    await seed(5,'0 seconds',[leaf,sibling,extra]);
    await seed(6,'0 seconds',[other]);
    await seed(7,'1 day',[leaf]);
    for (const [i,mode] of ['private','withdrawn','missing','revoked','mismatch','incomplete'].entries()) {
      await seed(10+i,'0 seconds',[leaf],mode);
    }
  },20000);

  afterAll(async () => {
    await app?.close();
    await db.query('DELETE FROM news_tag_follows WHERE tag_id=ANY($1::uuid[])',[[topic,second,third,empty]]);
    await db.query('DELETE FROM news_article_tags WHERE article_id BETWEEN $1 AND $2',[base,base+100]);
    await db.query('DELETE FROM world_ingest_items WHERE article_id BETWEEN $1 AND $2',[base,base+100]);
    await db.query('DELETE FROM system_tags WHERE id=ANY($1::uuid[])',[[category,topic,leaf,extra,other,second,third,sibling,empty,future]]);
    await db.end();
  });

  it('requires an active account, rejects non-topics and accepts duplicate follows',async()=>{
    expect((await get('/feed',{})).statusCode).toBe(401);
    expect((await get('/tags',{...a,'x-huahuo-session-id':randomUUID()})).statusCode).toBe(401);
    expect((await get('/feed?limit=51')).statusCode).toBe(400);
    expect((await get('/feed?cursor=invalid')).statusCode).toBe(400);
    expect((await get('/feed',b)).json().data).toEqual({items:[],hasMore:false,nextCursor:null,hasFollows:false});
    for (const id of [category,leaf,randomUUID()]) {
      const response = await follow(id);
      expect(response.statusCode).toBe(404);
      expect(response.json().error.code).toBe('NEWS_TAG_NOT_AVAILABLE');
    }
    const results = await Promise.all([follow(topic),follow(topic)]);
    expect(results.map(r=>r.statusCode)).toEqual([200,200]);
    const root = (await get('/tags')).json().data.items.find((row:{id:string})=>row.id===category);
    const sports = root.children.find((row:{id:string})=>row.id===topic);
    expect(sports).toMatchObject({followed:true,available:true});
    expect(sports.children).toContainEqual({id:leaf,name:'网球',display:{featured:false,icon:null,fontColor:null,background:{small:null,large:null}}});
    expect(root.children).toContainEqual(expect.objectContaining({id:second,available:true,followed:false}));
  });

  it('shares article saves across feeds and keeps the binding through deletion and restore',async()=>{
    await follow(topic);
    const sourceId=String(base+5), path='/api/v1/content-assets', key=randomUUID();
    const save=(headers=a,k:string=randomUUID(),id=sourceId,title='原题')=>app.inject({
      method:'POST',url:path,headers:{...headers,'x-idempotency-key':k},
      payload:{sourceKind:'external_world',assetKind:'link',sourceId:id,title,parts:{raw:'正文'}},
    });
    const domain='/domains/'+topic+'/articles';
    const check=async(status:string,contentAssetId:string|null)=>{
      for(const url of ['/feed','/articles/'+sourceId,domain,domain+'/'+sourceId]){
        const data=(await get(url)).json().data;
        const article=data.items?.find((item:{articleId:string})=>item.articleId===sourceId)??data;
        expect(article.assetSave,url).toEqual({status,contentAssetId});
      }
    };
    await check('not_saved',null);
    expect((await save(a,randomUUID(),'01')).statusCode).toBe(400);
    for(const offset of [1,10,11,12,13,14,15])
      expect((await save(a,randomUUID(),String(base+offset))).statusCode).toBe(404);
    const [first,secondSave]=await Promise.all([save(a,key),save()]);
    expect(first.statusCode,first.body).toBe(200);
    const {contentAssetId,etag}=first.json().data;
    expect(secondSave.json().data.contentAssetId).toBe(contentAssetId);
    expect((await save(a,randomUUID(),sourceId,'改题')).json().data.title).toBe('原题');
    await check('saved',contentAssetId);
    expect((await get(domain+'/'+sourceId,b)).json().data.assetSave).toEqual({status:'not_saved',contentAssetId:null});
    const otherSave=await save(b);
    expect(otherSave.statusCode,otherSave.body).toBe(200);
    expect(otherSave.json().data.contentAssetId).not.toBe(contentAssetId);
    const change=(restore:boolean,version:string)=>app.inject({
      method:restore?'POST':'DELETE',url:path+'/'+contentAssetId+(restore?'/restore':''),
      headers:{...a,'if-match':version,'x-idempotency-key':randomUUID()},payload:{},
    });
    expect((await change(false,etag)).statusCode).toBe(200);
    await check('deleted',contentAssetId);
    for(const k of [key,randomUUID()]){
      const retry=await save(a,k);
      expect(retry.statusCode).toBe(409);
      expect(retry.json().error.code).toBe('NEWS_ASSET_DELETED');
    }
    const {rows:[deleted]}=await db.query('SELECT etag FROM content_assets WHERE content_asset_id=$1',[contentAssetId]);
    expect((await change(true,deleted.etag)).statusCode).toBe(200);
    await check('saved',contentAssetId);
    expect((await save()).json().data.contentAssetId).toBe(contentAssetId);
  },20000);

  it('returns account domains and the complete enabled two-level catalog without leaves',async()=>{
    expect((await get('/domains',{})).statusCode).toBe(401);
    const bare = randomUUID();
    await db.query(`INSERT INTO system_tags(id,name,code) VALUES ($1,$1::uuid::text,'r_'||$1::uuid::text)`,[bare]);
    try {
      await follow(topic,b);
      const read = async () => (await get('/domains',b)).json().data;
      const page = await read();
      const mine = {id:topic,name:'运动',followed:true,available:true,display:{featured:false,icon:null,fontColor:null,background:{small:null,large:null}}};
      expect(page.myDomains).toEqual([mine]);
      const group = page.recommendedDomains.find((r:{id:string})=>r.id===category);
      expect(group.children).toHaveLength(4);
      expect(group.children).toContainEqual(mine);
      expect(group.children).toContainEqual(expect.objectContaining({id:empty,followed:false}));
      expect(page.recommendedDomains).toContainEqual(expect.objectContaining({id:bare,children:[]}));
      for (const id of [topic,category]) {
        await db.query('UPDATE system_tags SET enabled=false WHERE id=$1',[id]);
        const paused = await read();
        expect(paused.myDomains).toEqual([{...mine,available:false}]);
        expect(JSON.stringify(paused.recommendedDomains)).not.toContain(topic);
        await db.query('UPDATE system_tags SET enabled=true WHERE id=$1',[id]);
      }
      await follow(topic,b,'DELETE');
      expect((await read()).myDomains).toEqual([]);
    } finally {
      await db.query('DELETE FROM system_tags WHERE id=$1',[bare]);
      await db.query('UPDATE system_tags SET enabled=true WHERE id=ANY($1::uuid[])',[[category,topic]]);
      await follow(topic,b,'DELETE');
    }
  });

  it('browses a public topic without following, enforcing topic, window and cursor boundaries',async()=>{
    const path = (id:string) => '/domains/'+id+'/articles';
    const url = path(topic);
    expect((await get(url,{})).statusCode).toBe(401);
    for (const id of [category,leaf,randomUUID()]) expect((await get(path(id),b)).statusCode).toBe(404);
    expect((await get(path(empty),b)).json().data.items).toEqual([]);
    const first = (await get(url+'?limit=1',b)).json().data;
    const matchedTags = [{tagId:topic,name:'运动'}];
    expect(first).toMatchObject({domain:{id:topic,name:'运动',followed:false,display:{featured:false,icon:null,fontColor:null,background:{large:null,small:null}}},
      items:[{articleId:String(base+5),matchedTags}],hasMore:true});
    expect(first).not.toHaveProperty('hasFollows');
    const query = '?cursor='+first.nextCursor;
    for (const route of [path(second),'/feed']) expect((await get(route+query,b)).statusCode).toBe(400);
    expect((await get(url+query,a)).statusCode).toBe(400);
    const next = (await get(url+query,b)).json().data;
    expect(next.items.map((x:{articleId:string})=>x.articleId)).toEqual([4,3,2].map(i=>String(base+i)));
    expect((await get(url+'/'+(base+5),b)).json().data).toMatchObject({matchedTags,parts:[{text:'正文5'}]});
    expect((await get('/articles/'+(base+5),b)).statusCode).toBe(404);
    for (const i of [1,6,7,10,11,12,13,14,15]) expect((await get(url+'/'+(base+i),b)).statusCode).toBe(404);
    try {
      await follow(topic,b);
      const followed = (await get(url+'?limit=1',b)).json().data;
      expect(followed.domain.followed).toBe(true);
      expect(followed.items).toEqual(first.items);
      await db.query('UPDATE system_tags SET enabled=false WHERE id=$1',[category]);
      expect((await get(url,b)).statusCode).toBe(404);
      expect((await get(url+'/'+(base+5),b)).statusCode).toBe(404);
    } finally {
      await db.query('UPDATE system_tags SET enabled=true WHERE id=$1',[category]);
      await follow(topic,b,'DELETE');
    }
  });

  it('matches existing leaf tags from two Beijing dates with precise, account-bound pagination',async()=>{
    await follow(topic);
    await follow(second);
    const ids = [];
    let cursor:string|null = null;
    for (let page=0;page<4;page++) {
      const response = await get('/feed?limit=1'+(cursor ? '&cursor='+cursor : ''));
      expect(response.statusCode,response.body).toBe(200);
      const data = response.json().data;
      expect(data.items).toHaveLength(1);
      ids.push(data.items[0].articleId);
      expect(data.hasMore).toBe(page<3);
      cursor=data.nextCursor;
      if (!page) {
        expect(data.items[0].matchedTags.map((t:{tagId:string})=>t.tagId).sort()).toEqual([topic,second].sort());
        expect(data.items[0].publishedAt).toBeNull();
        expect((await get('/feed?cursor='+cursor,b)).statusCode).toBe(400);
        expect((await get('/feed?cursor='+cursor+'.extra')).statusCode).toBe(400);
      }
    }
    expect(cursor).toBeNull();
    expect(ids).toEqual([5,4,3,2].map(n=>String(base+n)));
    const detail = await get('/articles/'+(base+5));
    expect(detail.statusCode,detail.body).toBe(200);
    expect(detail.json().data.matchedTags).toEqual(expect.arrayContaining([
      {tagId:topic,name:'运动'}, {tagId:second,name:'文艺'},
    ]));
    expect(detail.json().data.matchedTags).toHaveLength(2);
    expect(detail.json().data.parts).toEqual([{part:'body',origin:'platform',text:'正文5'}]);
    expect((await get('/articles/'+(base+5),b)).statusCode).toBe(404);
    for (const i of [1,6,7,10,11,12,13,14,15]) expect((await get('/articles/'+(base+i))).statusCode,'offset '+i).toBe(404);
    expect((await get('/feed',b)).json().data.items).toEqual([]);
  });

  it('includes new leaves on the next pull and filters disabled leaves and topics',async()=>{
    const path = '/articles/'+(base+8);
    expect((await follow(empty,b)).json().data).toEqual({tagId:empty,followed:true});
    try {
      expect((await get('/feed',b)).json().data).toMatchObject({items:[],hasFollows:true});
      await db.query(`INSERT INTO system_tags(id,parent_id,name,code)
        VALUES ($1,$2,'徒步','l_'||$1::uuid::text)`,[future,empty]);
      await seed(8,'0 seconds',[future]);
      const matchedTags = [{tagId:empty,name:'旅行'}];
      expect((await get('/feed',b)).json().data.items).toMatchObject([{articleId:String(base+8),matchedTags}]);
      expect((await get(path,b)).json().data.matchedTags).toEqual(matchedTags);
      for (const id of [future,empty]) {
        await db.query('UPDATE system_tags SET enabled=false WHERE id=$1',[id]);
        expect((await get('/feed',b)).json().data).toMatchObject({items:[],hasFollows:true});
        expect((await get(path,b)).statusCode).toBe(404);
        if (id===empty) expect((await follow(empty,b)).statusCode).toBe(404);
        await db.query('UPDATE system_tags SET enabled=true WHERE id=$1',[id]);
        expect((await get(path,b)).statusCode).toBe(200);
      }
    } finally { await follow(empty,b,'DELETE'); }
    expect((await get(path,b)).statusCode).toBe(404);
  });

  it('advances past an entirely missing batch and distinguishes reader failure from no matches',async()=>{
    await follow(third,b);
    try {
      await db.query(`INSERT INTO world_ingest_items
        (article_id,platform,platform_item_id,source_key,source_url,first_seen_at,input_hash,next_action)
        OVERRIDING SYSTEM VALUE
        SELECT n,'douyin',n::text,'test-feed','https://example.org/'||n,now(),repeat('a',64),'idle'
        FROM generate_series($1::bigint,$2::bigint) n`,[base+20,base+51]);
      await db.query(`INSERT INTO news_article_tags(article_id,tag_id,score)
        SELECT n,$3,1 FROM generate_series($1::bigint,$2::bigint) n`,[base+20,base+51,other]);
      const first = (await get('/feed?limit=1',b)).json().data;
      expect(first).toMatchObject({items:[],hasMore:true,hasFollows:true});
      const next = (await get('/feed?limit=1&cursor='+first.nextCursor,b)).json().data;
      expect(next).toMatchObject({items:[{articleId:String(base+6)}],hasMore:false,nextCursor:null});
      const unavailable = await buildApiServer({config:{...config,worldSearch:undefined,manticore:undefined}});
      try {
        const response = await unavailable.inject({url:prefix+'/feed',headers:b});
        expect(response.statusCode).toBe(503);
        expect(response.json().error.code).toBe('NEWS_FEED_UNAVAILABLE');
      } finally { await unavailable.close(); }
    } finally { await follow(third,b,'DELETE'); }
  });

  it('applies unfollows, retagging, disabled ancestors and withdrawal on the next pull',async()=>{
    await follow(topic);
    await follow(second);
    await follow(topic,a,'DELETE');
    expect((await follow(topic,a,'DELETE')).statusCode).toBe(200);
    const remaining = (await get('/feed')).json().data.items;
    expect(remaining).toHaveLength(1);
    expect(remaining[0].matchedTags).toEqual([{tagId:second,name:'文艺'}]);
    try {
      await db.query('UPDATE system_tags SET enabled=false WHERE id=$1',[category]);
      expect((await follow(topic)).statusCode).toBe(404);
      expect((await get('/feed')).json().data.items).toEqual([]);
      expect((await get('/articles/'+(base+5))).statusCode).toBe(404);
      const tree = (await get('/tags')).json().data.items.find((row:{id:string})=>row.id===category);
      expect(tree.children).toEqual([{id:second,name:'文艺',available:false,followed:true,children:[],display:{featured:false,icon:null,fontColor:null,background:{small:null,large:null}}}]);
      expect((await follow(second,a,'DELETE')).statusCode).toBe(200);
    } finally {
      await db.query('UPDATE system_tags SET enabled=true WHERE id=$1',[category]);
    }
    await follow(second);
    await db.query('DELETE FROM news_article_tags WHERE article_id=$1 AND tag_id=$2',[base+5,extra]);
    expect((await get('/feed')).json().data).toMatchObject({items:[],hasFollows:true});
    await db.query('INSERT INTO news_article_tags(article_id,tag_id,score) VALUES($1,$2,1)',[base+5,extra]);
    await writer.insertWithdrawal(base+5,Date.now());
    expect((await get('/feed')).json().data.items).toEqual([]);
    expect((await get('/articles/'+(base+5))).statusCode).toBe(404);
  });
});
