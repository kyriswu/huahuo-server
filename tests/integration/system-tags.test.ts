import { randomUUID } from 'node:crypto';
import type { FastifyInstance } from 'fastify';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { buildAdminServer } from '../../src/apps/admin.js';
import { loadConfig } from '../../src/config/config.js';
import { migrate } from '../../src/db/migrate.js';
import { hashPassword } from '../../src/modules/identity/crypto.js';
import type { SystemTag } from '../../src/modules/system-tags/plan.js';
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
