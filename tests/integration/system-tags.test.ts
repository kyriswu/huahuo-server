import { randomUUID } from 'node:crypto';
import type { FastifyInstance } from 'fastify';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { buildAdminServer } from '../../src/apps/admin.js';
import { loadConfig } from '../../src/config/config.js';
import { migrate } from '../../src/db/migrate.js';
import { hashPassword } from '../../src/modules/identity/crypto.js';
import type { SystemTag } from '../../src/modules/system-tags/plan.js';
import type { Plan, Settings } from '../../src/modules/collection-config/plan.js';
import { poolFor } from '../../src/plugins/dependencies.js';
import { testJwtEnv } from './jwt-fixture.js';

const migrationUrl = process.env.TEST_DATABASE_MIGRATION_URL;
if (!migrationUrl || !/^huahuo_test_[a-z0-9_]+$/.test(new URL(migrationUrl).pathname.slice(1))) {
  throw new Error('ISOLATED_TEST_DATABASE_REQUIRED');
}
const config = loadConfig('admin', {
  ...process.env, ...testJwtEnv, APP_ENV:'test', LOG_LEVEL:'silent', DATABASE_URL:process.env.TEST_DATABASE_ADMIN_URL,
  APP_TOKEN_SECRET:'app-test-'.repeat(8), ADMIN_SESSION_SECRET:'admin-test-'.repeat(8),
  APP_PUBLIC_BASE_URL:'http://localhost:3000', ADMIN_PUBLIC_BASE_URL:'http://localhost:3001',
});
const owner = loadConfig('migrate', {DATABASE_URL:migrationUrl});
const root = poolFor(owner);
const prefix = randomUUID().slice(0,8);
const admins = [randomUUID(),randomUUID()];
const path = '/admin/api/v1/system-tags';
const headers: Record<string,string>[] = [];
let app: FastifyInstance;

beforeAll(async () => {
  await migrate(owner);
  app = await buildAdminServer({config});
  const password = randomUUID();
  for (const [i,id] of admins.entries()) {
    const username = 'tags-'+id;
    await root.query('INSERT INTO admin_users(id,username,password_hash,role) VALUES($1,$2,$3,$4)',
      [id,username,await hashPassword(password),i ? 'operator' : 'superadmin']);
    const response = await app.inject({method:'POST',url:'/admin/api/v1/login',headers:{origin:config.adminOrigin},
      remoteAddress:'127.22.0.'+(i+1),payload:{username,password}});
    expect(response.statusCode).toBe(200);
    headers.push({cookie:String(response.headers['set-cookie']).split(';')[0]!,origin:config.adminOrigin,
      'x-csrf-token':response.json().data.csrfToken});
  }
}, 20000);

afterAll(async () => {
  await app?.close();
  await root.query('DELETE FROM collection_topics WHERE tag_id IN (SELECT id FROM system_tags WHERE left(name,8)=$1)',[prefix]);
  await root.query("DELETE FROM system_tags WHERE left(name,8)=$1",[prefix]);
  for (const table of ['admin_sessions','admin_audit_events']) await root.query('DELETE FROM '+table+' WHERE admin_id=ANY($1::uuid[])',[admins]);
  await root.query('DELETE FROM admin_users WHERE id=ANY($1::uuid[])',[admins]);
  await root.end();
});

const post = (suffix: string, payload: Record<string,unknown>, role=0) =>
  app.inject({method:'POST',url:path+suffix,headers:headers[role]!,payload});
async function list() {
  const result = await app.inject({method:'GET',url:path,headers:headers[1]!});
  expect(result.statusCode).toBe(200);
  return (result.json().data.items as SystemTag[]).filter(tag => tag.name.startsWith(prefix));
}
const category = prefix+'科技';

describe('admin-only system tag dictionary', () => {
  it('requires administrator session, origin, CSRF token and superadmin rights', async () => {
    expect((await app.inject({url:path})).statusCode).toBe(401);
    expect((await app.inject({method:'POST',url:path,headers:{cookie:headers[0]!.cookie,origin:config.adminOrigin},
      payload:{name:category}})).statusCode).toBe(403);
    expect((await post('',{name:category},1)).statusCode).toBe(403);
    const rows = [{category,row:2}];
    expect((await post('/import/preview',{rows},1)).statusCode).toBe(403);
    expect((await post('/import',{rows,revision:'a'.repeat(64)},1)).statusCode).toBe(403);
    expect(await list()).toEqual([]);
  });
  it('creates three levels and serializes concurrent new names', async () => {
    const both = await Promise.all([post('',{name:category}),post('',{name:category})]);
    expect(both.map(r => r.statusCode).sort()).toEqual([200,409]);
    const parent = (await list())[0]!;
    expect(parent.code).toMatch(/^tag_/);
    expect((await post('',{parentId:parent.id,name:prefix+'芯片',code:'chip_'+prefix})).statusCode).toBe(200);
    const topic = (await list()).find(tag => tag.parentId === parent.id)!;
    expect((await post('',{parentId:topic.id,name:prefix+'第三层'})).statusCode).toBe(200);
    const leaf = (await list()).find(tag => tag.parentId === topic.id)!;
    expect(leaf).toMatchObject({path:[category,prefix+'芯片',prefix+'第三层']});
    expect((await post('',{parentId:leaf.id,name:prefix+'第四层'})).statusCode).toBe(409);
    expect((await post('',{parentId:randomUUID(),name:prefix+'未知'})).statusCode).toBe(409);
    expect((await post('',{name:prefix+'新类',code:topic.code})).statusCode).toBe(409);
    expect(await list()).toHaveLength(3);
  });
  it('imports in one transaction, skips duplicates and detects stale previews and changes to rows', async () => {
    const rows = [{row:2,category,topic:prefix+'芯片'}, {row:3,category:prefix+'汽车',topic:prefix+'无人驾驶',subtopic:prefix+'自动泊车'},
      {row:4,category,topic:prefix+'AI',sortOrder:'3',description:'说明'}];
    const preview = (await post('/import/preview',{rows})).json().data;
    expect(preview).toMatchObject({categories:1,topics:2,subtopics:1,errors:0,skipped:1,implicit:[prefix+'汽车',prefix+'汽车 / '+prefix+'无人驾驶']});
    expect(await list()).toHaveLength(3);
    const revision = preview.revision;
    expect((await post('/import',{rows:rows.slice(1),revision})).statusCode).toBe(409);
    const concurrent = await Promise.all([post('/import',{rows,revision}),post('/import',{rows,revision})]);
    expect(concurrent.map(r=>r.statusCode).sort()).toEqual([200,409]);
    const tags = await list();
    expect(tags).toHaveLength(7);
    expect(tags.find(t => t.name===prefix+'自动泊车')?.parentId).toBe(tags.find(t=>t.name===prefix+'无人驾驶')?.id);
    expect(tags.find(t => t.name === prefix+'无人驾驶')?.parentId).toBe(tags.find(t => t.name === prefix+'汽车')?.id);
    expect(tags.find(t => t.name === prefix+'AI')).toMatchObject({description:'说明',sortOrder:3});
    const repeated = (await post('/import/preview',{rows})).json().data;
    expect(repeated).toMatchObject({categories:0,topics:0,skipped:3});
    expect((await post('/import',{rows,revision:repeated.revision})).statusCode).toBe(200);
    const audit = await root.query("SELECT action FROM admin_audit_events WHERE admin_id=$1 AND action LIKE 'system_tag.%'",[admins[0]]);
    expect(audit.rows.map(row => row.action).sort()).toEqual(['system_tag.create','system_tag.create','system_tag.create','system_tag.import']);
  });
  it('previews and imports a full catalog with inferred parents, retaining order on repeat', async () => {
    const rows = Array.from({length:868}, (_,i) => ({
      row: i+8, category: prefix+'类别'+Math.floor((i%81)*12/81), topic: prefix+'主题'+(i%81),
      subtopic: prefix+'项目'+i, sortOrder: String(Math.floor(i/81)+1),
    }));
    const preview = (await post('/import/preview',{rows})).json().data;
    expect(preview).toMatchObject({categories:12,topics:81,subtopics:868,skipped:0,errors:0});
    expect((await post('/import',{rows,revision:preview.revision})).statusCode).toBe(200);
    const items = await list();
    expect(items.filter(t => t.name.startsWith(prefix+'类别')).map(t => t.sortOrder)).toEqual(
      Array.from({length:12}, (_,i) => i+1));
    expect(items.filter(t => t.name.startsWith(prefix+'项目'))).toHaveLength(868);
    const again = (await post('/import/preview',{rows})).json().data;
    expect(again).toMatchObject({categories:0,topics:0,subtopics:0,skipped:868,errors:0});
  });

  it('reports invalid rows and refuses even a direct commit of a batch with errors', async () => {
    const rows=[{row:2,category:prefix+'新大类'}, {row:5,category,subtopic:prefix+'缺失'}];
    const preview = (await post('/import/preview',{rows})).json().data;
    expect(preview.lines[1]).toMatchObject({row:5,status:'error'});
    expect((await post('/import',{rows,revision:preview.revision})).statusCode).toBe(400);
    expect((await list()).some(t => t.name===prefix+'新大类')).toBe(false);
    expect((await post('/import/preview',{rows:Array(1001).fill(rows[0])})).statusCode).toBe(400);
  });
});

const configPath = '/admin/api/v1/collection-config';
const settings = async () => {
  const response = await app.inject({url: configPath, headers: headers[1]!});
  expect(response.statusCode).toBe(200);
  return response.json().data as Settings;
};
const save = (revision: string, plan: Plan, role = 0) => app.inject({
  method: 'PUT', url: configPath, headers: headers[role]!, payload: {revision, plan},
});
async function tagState() {
  const response = await app.inject({url: path, headers: headers[0]!});
  return response.json().data as {revision: string; items: (SystemTag & {available: boolean; path: string[]})[]};
}
function change(tag: SystemTag, revision: string, patch: Partial<SystemTag> | null, role = 0) {
  const payload = patch ? {revision, name: tag.name, description: tag.description ?? '', sortOrder: tag.sortOrder,
    enabled: tag.enabled, ...patch} : {revision};
  return app.inject({method: patch ? 'PUT' : 'DELETE', url: path + '/' + tag.id, headers: headers[role]!, payload});
}
describe('external world configuration', () => {
  const name = prefix + '采集';
  async function setup() {
    const rows = [{row: 2, category: name, topic: name+'中', subtopic: name+'末'}];
    const revision = (await post('/import/preview',{rows})).json().data.revision;
    expect((await post('/import',{rows,revision})).statusCode).toBe(200);
    const tags = await tagState();
    return {parent: tags.items.find(t => t.name === name)!, topic: tags.items.find(t => t.name === name+'中')!,
      leaf: tags.items.find(t => t.name === name+'末')!, revision: tags.revision};
  }

  it('preserves identity, checks revision, permissions, duplicates and inherited state', async () => {
    const {parent, leaf, revision} = await setup();
    expect((await change(parent,revision,null)).json().error.code).toBe('SYSTEM_TAG_HAS_CHILDREN');
    expect((await change(parent,revision,{name:category})).statusCode).toBe(409);
    expect((await change(leaf,revision,{name:'  '})).statusCode).toBe(400);
    expect((await change(leaf,revision,null,1)).statusCode).toBe(403);
    expect((await change(leaf,revision,{enabled:false},1)).statusCode).toBe(403);
    expect((await change(leaf,revision,{description:'  说明 ',sortOrder:88,enabled:false})).statusCode).toBe(200);
    expect((await change(leaf,revision,null)).statusCode).toBe(409);
    const next = await tagState();
    expect(next.items.find(t => t.id === leaf.id)).toMatchObject({code:leaf.code,sortOrder:88,description:'说明',enabled:false});
    const rename = name+'新';
    expect((await change(parent,next.revision,{name:rename,enabled:false})).statusCode).toBe(200);
    const paused = await tagState();
    expect(paused.items.find(t => t.parentId === parent.id)).toMatchObject({enabled:true,available:false});
    expect(paused.items.find(t => t.id === leaf.id)?.path[0]).toBe(rename);
    expect((await post('',{name:prefix+'新增',parentId:parent.id})).statusCode).toBe(409);
    expect((await change(parent,paused.revision,{})).statusCode).toBe(200);
    const resumed = await tagState();
    expect(resumed.items.find(t=>t.id===leaf.id)?.available).toBe(false);
    expect((await change(leaf,resumed.revision,{})).statusCode).toBe(200);
    expect((await change(leaf,(await tagState()).revision,{description:'更新说明'})).statusCode).toBe(200);
  });

  it('protects a followed third-level tag from deletion even without an article', async () => {
    const {leaf,revision} = await setup();
    const user = randomUUID();
    await root.query('INSERT INTO users(id) VALUES($1)',[user]);
    try {
      await root.query('INSERT INTO news_tag_follows(user_id,tag_id) VALUES($1,$2)',[user,leaf.id]);
      const result = await change(leaf,revision,null);
      expect(result.statusCode).toBe(409);
      expect(result.json().error.code).toBe('SYSTEM_TAG_IN_USE');
    } finally {
      await root.query('DELETE FROM news_tag_follows WHERE user_id=$1',[user]);
    }
  });

  it('validates every platform, rejects unavailable or topics outside level two and enforces access checks', async () => {
    const {parent,topic,leaf,revision} = await setup();
    const initial = await settings();
    expect(initial.topics.every(t => t.path.length === 2)).toBe(true);
    expect(initial.topics.find(t => t.id === topic.id)?.path).toEqual([name,name+'中']);
    expect(initial.plan).toMatchObject({enabled:false,times:['06:00','18:00']});
    expect(initial.plan.platforms.map(p => p.platform)).toEqual(['xiaohongshu','douyin','bilibili']);
    expect(initial.plan.platforms[2]).toMatchObject({enabled:false,defaultCount:20,topics:[],
      providers:{search:'tikhub',detail:'justone',fallback:'tikhub',media:'tikhub'}});
    const legacy = structuredClone(initial.plan);
    Object.assign(legacy.platforms[2]!, {platform:'wechat'});
    expect((await save(initial.revision,legacy)).statusCode).toBe(400);
    expect((await app.inject({url:configPath})).statusCode).toBe(401);
    expect((await app.inject({url:configPath,method:'PUT',headers:{cookie:headers[0]!.cookie,origin:config.adminOrigin},
      payload:{revision:initial.revision,plan:initial.plan}})).statusCode).toBe(403);
    expect((await save(initial.revision,initial.plan,1)).statusCode).toBe(403);
    for (const times of [[],['24:00'],['08:00','08:00']]) {
      expect((await save(initial.revision,{...initial.plan,times})).statusCode).toBe(400);
    }
    const invalid = structuredClone(initial.plan);
    invalid.platforms[1] = invalid.platforms[0]!;
    expect((await save(initial.revision,invalid)).statusCode).toBe(400);
    const plan = initial.plan;
    for (const topics of [[{tagId: parent.id,count:1}],[{tagId:leaf.id,count:null}],[{tagId:randomUUID(),count:null}],
      [{tagId:topic.id,count:0}],[{tagId:topic.id,count:1001}],[{tagId:topic.id,count:2},{tagId:topic.id,count:null}]]) {
      plan.platforms[0]!.topics = topics;
      expect((await save(initial.revision,plan)).statusCode).toBe(400);
    }
    expect((await change(parent,revision,{enabled:false})).statusCode).toBe(200);
    plan.platforms[0]!.topics = [{tagId:topic.id,count:null}];
    expect((await save(initial.revision,plan)).statusCode).toBe(409);
    expect((await save((await settings()).revision,plan)).json().error.code).toBe('COLLECTION_TOPIC_DISABLED');
    expect((await change(parent,(await tagState()).revision,{})).statusCode).toBe(200);
  });

  it('persists providers per platform, audits changes and rejects stale or incomplete policies', async () => {
    const initial = await settings();
    const plan = structuredClone(initial.plan);
    const [xhs, dy, bili] = plan.platforms;
    xhs!.providers = {search:'tikhub',detail:'justone',fallback:null,media:null};
    dy!.providers = {search:'justone',detail:'tikhub',fallback:'justone',media:null};
    bili!.providers = {search:'tikhub',detail:'tikhub',fallback:'justone',media:'tikhub'};
    expect((await save(initial.revision,plan,1)).statusCode).toBe(403);
    const result = await save(initial.revision,plan);
    expect(result.statusCode).toBe(200);
    const after = await settings();
    expect(after.plan).toEqual(plan);
    expect(result.json().data).toEqual(after);
    expect(after.revision).not.toBe(initial.revision);
    expect((await save(initial.revision,initial.plan)).statusCode).toBe(409);
    const records = await root.query("SELECT reason FROM admin_audit_events WHERE admin_id=$1 AND action='collection_config.update'",[admins[0]]);
    expect(records.rows.map(r => JSON.parse(r.reason))).toContainEqual({before:initial.plan,after:plan});
    for (const policy of [undefined, {...bili!.providers, detail:'invalid'}, {...bili!.providers, fallback:'tikhub'},
      {...bili!.providers, media:null}, {...bili!.providers, token:'not-a-field'}]) {
      const bad = structuredClone(plan);
      Object.assign(bad.platforms[2]!, {providers:policy});
      expect((await save(after.revision,bad)).statusCode).toBe(400);
    }
    expect(await settings()).toEqual(after);
    expect((await save(after.revision,initial.plan)).statusCode).toBe(200);
  });

  it('saves bulk selections, tracks overrides, rejects concurrent saves and guards referenced tags even when paused', async () => {
    const {parent,topic,leaf,revision} = await setup();
    const initial = await settings();
    const plan = structuredClone(initial.plan);
    plan.enabled = true;
    plan.times = ['19:30','08:05'];
    const first = plan.platforms[0]!;
    first.enabled = true;
    first.defaultCount = 12;
    first.topics = initial.topics.filter(t => t.path[1]!.startsWith(prefix+'主题')).map(t => ({tagId:t.id,count:null}));
    expect(first.topics).toHaveLength(81);
    first.topics.push({tagId:topic.id,count:50});
    plan.platforms[1]!.topics = [{tagId:topic.id,count:null}];
    plan.platforms[2] = {...plan.platforms[2]!,enabled:true,defaultCount:18,topics:[{tagId:topic.id,count:9}]};
    const results = await Promise.all([save(initial.revision,plan), save(initial.revision,plan)]);
    expect(results.map(r=>r.statusCode).sort()).toEqual([200,409]);
    const saved = await settings();
    expect(saved.plan.times).toEqual(['08:05','19:30']);
    const configRow = async () => (await root.query(
      'SELECT enabled, daily_minutes, platforms, updated_by, updated_at FROM collection_config WHERE singleton')).rows[0];
    const stored = await configRow();
    expect(stored).toEqual({enabled:true,daily_minutes:[485,1170],updated_by:admins[0],updated_at:expect.any(Date),
      platforms:{xiaohongshu:{enabled:true,default_count:12,providers:first.providers},
        douyin:{enabled:false,default_count:20,providers:plan.platforms[1]!.providers},
        bilibili:{enabled:true,default_count:18,providers:plan.platforms[2]!.providers}}});
    expect(saved.plan.platforms[2]).toEqual(plan.platforms[2]);
    expect((await save(saved.revision,saved.plan)).statusCode).toBe(200);
    expect(await configRow()).toEqual(stored);
    expect(saved.plan.platforms[0]!.topics).toHaveLength(82);
    expect(saved.plan.platforms[0]!.topics.find(t=>t.tagId===topic.id)?.count).toBe(50);
    expect(saved.plan.platforms[1]!.topics[0]?.count).toBeNull();
    expect((await change(leaf,revision,null)).statusCode).toBe(200);
    const newRevision = (await tagState()).revision;
    expect((await change(topic,newRevision,null)).json().error.code).toBe('SYSTEM_TAG_IN_USE');
    expect(await configRow()).toEqual(stored);
    await change(parent,newRevision,{enabled:false});
    expect((await configRow()).updated_at.getTime()).toBeGreaterThan(stored.updated_at.getTime());
    const paused = await settings();
    expect(paused.topics.find(t=>t.id===topic.id)?.available).toBe(false);
    paused.plan.platforms[0]!.enabled = false;
    const override = paused.plan.platforms[0]!.topics.find(t=>t.tagId!==topic.id)!;
    override.count = 21;
    expect((await save(paused.revision,paused.plan)).statusCode).toBe(200);
    expect((await settings()).plan.platforms[0]!.topics.find(t=>t.tagId===override.tagId)?.count).toBe(21);
    expect((await change(topic,(await tagState()).revision,null)).statusCode).toBe(409);
    expect((await save((await settings()).revision,initial.plan)).statusCode).toBe(200);
    expect((await change(topic,(await tagState()).revision,null)).statusCode).toBe(200);
    const audit = await root.query('SELECT action, reason FROM admin_audit_events WHERE admin_id=$1',[admins[0]]);
    for (const action of ['system_tag.update','system_tag.disable','system_tag.enable','system_tag.delete','collection_config.update']) {
      expect(JSON.parse(audit.rows.find(row=>row.action===action).reason)).toHaveProperty('before');
    }
    expect((await root.query("SELECT 1 FROM pg_constraint WHERE connamespace='public'::regnamespace AND contype='f'")).rowCount).toBe(0);
    expect((await root.query("SELECT to_regclass('public.collection_topics_tag_idx') AS idx")).rows[0].idx).toBeTruthy();
  });

  it('serializes a tag deletion with creating the first collection reference', async () => {
    const rows = [{row: 2,category: prefix+'并发',topic: prefix+'并发主题'}];
    const preview = (await post('/import/preview',{rows})).json().data;
    expect((await post('/import',{rows,revision:preview.revision})).statusCode).toBe(200);
    const tags = await tagState();
    const topic = tags.items.find(t=>t.name === prefix+'并发主题')!;
    const current = await settings();
    const plan = structuredClone(current.plan);
    plan.platforms[0]!.topics.push({tagId:topic.id,count:null});
    const [remove, add] = await Promise.all([
      change(topic,tags.revision,null), save(current.revision,plan),
    ]);
    expect([remove.statusCode,add.statusCode].sort()).toEqual([200,409]);
    const after = await settings();
    const retained = after.topics.some(t=>t.id===topic.id);
    expect(retained).toBe(add.statusCode===200);
    expect(after.plan.platforms[0]!.topics.some(t=>t.tagId===topic.id)).toBe(retained);
    if (retained) expect((await save(after.revision,current.plan)).statusCode).toBe(200);
  });
});
