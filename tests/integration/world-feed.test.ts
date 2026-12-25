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
const base = randomInt(2**40,2**41);
let app: FastifyInstance, writer: ManticoreWorldStore;
type Headers = Record<string,string>;
let a:Headers, b:Headers;
const get = (path:string, headers:Headers=a) => app.inject({url:prefix+path,headers});
const follow = (tag:string, headers:Headers=a, method:'PUT'|'DELETE'='PUT') =>
  app.inject({method,url:prefix+'/follows/'+tag,headers});

async function seed(offset:number, age:string, tags:string[], mode='visible') {
  const id = base + offset;
  const row = work(id,'文章'+offset,'正文'+offset,'douyin',0);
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
      ($3,$2,'网球','l_'||$3::uuid::text),($4,$2,'羽毛球','s_'||$4::uuid::text),
      ($5,$2,'乒乓球','o_'||$5::uuid::text)`,[category,topic,leaf,extra,other]);
    await seed(1,'-1 day -1 microsecond',[leaf]);
    await seed(2,'-1 day',[leaf]);
    await seed(3,'-1 day 1 microsecond',[leaf]);
    await seed(4,'0 seconds',[leaf]);
    await seed(5,'0 seconds',[leaf,extra]);
    await seed(6,'0 seconds',[other]);
    await seed(7,'1 day',[leaf]);
    for (const [i,mode] of ['private','withdrawn','missing','revoked','mismatch','incomplete'].entries()) {
      await seed(10+i,'0 seconds',[leaf],mode);
    }
  },20000);

  afterAll(async () => {
    await app?.close();
    await db.query('DELETE FROM news_tag_follows WHERE tag_id=ANY($1::uuid[])',[[leaf,extra,other]]);
    await db.query('DELETE FROM news_article_tags WHERE article_id BETWEEN $1 AND $2',[base,base+100]);
    await db.query('DELETE FROM world_ingest_items WHERE article_id BETWEEN $1 AND $2',[base,base+100]);
    await db.query('DELETE FROM system_tags WHERE id=ANY($1::uuid[])',[[category,topic,leaf,extra,other]]);
    await db.end();
  });

  it('requires an active account, rejects non-leaves and accepts duplicate follows',async()=>{
    expect((await get('/feed',{})).statusCode).toBe(401);
    expect((await get('/tags',{...a,'x-huahuo-session-id':randomUUID()})).statusCode).toBe(401);
    expect((await get('/feed?limit=51')).statusCode).toBe(400);
    expect((await get('/feed?cursor=invalid')).statusCode).toBe(400);
    expect((await get('/feed',b)).json().data).toEqual({items:[],hasMore:false,nextCursor:null,hasFollows:false});
    for (const id of [category,topic,randomUUID()]) expect((await follow(id)).statusCode).toBe(404);
    const results = await Promise.all([follow(leaf),follow(leaf)]);
    expect(results.map(r=>r.statusCode)).toEqual([200,200]);
    const root = (await get('/tags')).json().data.items.find((row:{id:string})=>row.id===category);
    expect(root.children[0].children).toContainEqual({id:leaf,name:'网球',followed:true,available:true,display:{background:{small:null,large:null}}});
  });

  it('matches existing leaf tags from two Beijing dates with precise, account-bound pagination',async()=>{
    await follow(leaf);
    await follow(extra);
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
        expect(data.items[0].matchedTags.map((t:{tagId:string})=>t.tagId).sort()).toEqual([leaf,extra].sort());
        expect(data.items[0].publishedAt).toBeNull();
        expect((await get('/feed?cursor='+cursor,b)).statusCode).toBe(400);
        expect((await get('/feed?cursor='+cursor+'.extra')).statusCode).toBe(400);
      }
    }
    expect(cursor).toBeNull();
    expect(ids).toEqual([5,4,3,2].map(n=>String(base+n)));
    const detail = await get('/articles/'+(base+5));
    expect(detail.statusCode,detail.body).toBe(200);
    expect(detail.json().data.parts).toEqual([{part:'body',origin:'platform',text:'正文5'}]);
    expect((await get('/articles/'+(base+5),b)).statusCode).toBe(404);
    for (const i of [1,6,7,10,11,12,13,14,15]) expect((await get('/articles/'+(base+i))).statusCode,'offset '+i).toBe(404);
    expect((await get('/feed',b)).json().data.items).toEqual([]);
  });

  it('advances past an entirely missing batch and distinguishes reader failure from no matches',async()=>{
    await follow(other,b);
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
    } finally { await follow(other,b,'DELETE'); }
  });

  it('applies unfollows, retagging, disabled ancestors and withdrawal on the next pull',async()=>{
    await follow(leaf);
    await follow(extra);
    await follow(leaf,a,'DELETE');
    expect((await follow(leaf,a,'DELETE')).statusCode).toBe(200);
    const remaining = (await get('/feed')).json().data.items;
    expect(remaining).toHaveLength(1);
    expect(remaining[0].matchedTags).toEqual([{tagId:extra,name:'羽毛球'}]);
    try {
      await db.query('UPDATE system_tags SET enabled=false WHERE id=$1',[category]);
      expect((await follow(leaf)).statusCode).toBe(404);
      expect((await get('/feed')).json().data.items).toEqual([]);
      expect((await get('/articles/'+(base+5))).statusCode).toBe(404);
      const tree = (await get('/tags')).json().data.items.find((row:{id:string})=>row.id===category);
      expect(tree.children[0].children).toEqual([{id:extra,name:'羽毛球',available:false,followed:true,display:{background:{small:null,large:null}}}]);
      expect((await follow(extra,a,'DELETE')).statusCode).toBe(200);
    } finally {
      await db.query('UPDATE system_tags SET enabled=true WHERE id=$1',[category]);
    }
    await follow(extra);
    await db.query('DELETE FROM news_article_tags WHERE article_id=$1 AND tag_id=$2',[base+5,extra]);
    expect((await get('/feed')).json().data).toMatchObject({items:[],hasFollows:true});
    await db.query('INSERT INTO news_article_tags(article_id,tag_id,score) VALUES($1,$2,1)',[base+5,extra]);
    await writer.insertWithdrawal(base+5,Date.now());
    expect((await get('/feed')).json().data.items).toEqual([]);
    expect((await get('/articles/'+(base+5))).statusCode).toBe(404);
  });
});
