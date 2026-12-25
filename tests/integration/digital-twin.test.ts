import { randomUUID } from 'node:crypto';
import { createServer } from 'node:http';
import { once } from 'node:events';
import { setTimeout as sleep } from 'node:timers/promises';
import pg from 'pg';
import { afterAll, beforeAll, expect, it } from 'vitest';
import { buildApiServer } from '../../src/apps/api-server.js';
import { migrate } from '../../src/db/migrate.js';
import { poolFor } from '../../src/plugins/dependencies.js';
import { loadTestConfig } from '../sms-fixture.js';
import { insertFixtureSession, insertFixtureUser, testJwtEnv } from './jwt-fixture.js';
import { TaskEngine } from '../../src/modules/tasks/engine.js';
import { AgentReplyJobs } from '../../src/modules/chat/agent-reply-jobs.js';

const db = process.env.TEST_DATABASE_MIGRATION_URL;
const apiDb = process.env.TEST_DATABASE_API_URL;
if (!db || !apiDb || new URL(db).hostname !== '127.0.0.1' || !/^\/huahuo_test_[a-z0-9_]+$/u.test(new URL(db).pathname)
    || new URL(db).host !== new URL(apiDb).host || new URL(db).pathname !== new URL(apiDb).pathname)
  throw new Error('ISOLATED_TEST_DB_REQUIRED');
const migrator = loadTestConfig('migrate', { DATABASE_URL: db });
const root = poolFor(migrator);
const observer = new pg.Pool({ connectionString:apiDb, max:1 });
let app: Awaited<ReturnType<typeof buildApiServer>>;
beforeAll(async () => {
  await migrate(migrator);
  app = await buildApiServer({ config: loadTestConfig('api-server', {
    ...testJwtEnv, APP_ENV: 'test', LOG_LEVEL: 'error', DATABASE_URL: apiDb,
    REDIS_KEY_PREFIX: 'twin-' + randomUUID(), REDIS_QUEUE_URL: process.env.REDIS_QUEUE_URL,
    REDIS_CACHE_URL: process.env.REDIS_CACHE_URL, APP_TOKEN_SECRET: 'twin-fixture'.repeat(4),
    APP_PUBLIC_BASE_URL: 'http://api.test',
  }) });
});
afterAll(async () => { await app?.close(); await Promise.all([root.end(),observer.end()]); });

async function user() {
  const userId = await insertFixtureUser(root), sessionId = randomUUID();
  await insertFixtureSession(root, userId, sessionId);
  return { 'x-huahuo-user-id': userId, 'x-huahuo-session-id': sessionId, 'x-huahuo-auth-method': 'bearer' };
}
const post = (headers: Record<string,string>, action: string, payload: object) =>
  app.inject({ method: 'POST', url: '/internal/v1/digital-twin/' + action, headers, payload });
const position = { dimension: 'deep_positioning', markdown: '# 我的定位\n\n幼儿阅读', sourceThreadId: 'thread-一' };
const style = { dimension: 'language_style', markdown: '# 我的表达\n\n简练', sourceThreadId: 'thread-二' };

async function claimedTurn() {
  const headers=await user(), owner=headers['x-huahuo-user-id'], session=headers['x-huahuo-session-id'];
  const thread=randomUUID(), run=randomUUID(), dispatch=randomUUID();
  await root.query('INSERT INTO chat_conversations(id,user_id,title,agent_inflight) VALUES($1,$2,$3,$4)',[thread,owner,'Fixture',run]);
  await root.query(`INSERT INTO chat_turns(run_id,conversation_id,user_id,message_id,assistant_id,turn_no,session_id,auth_method,input_type,input_text,agent_request,agent_claimed_at)
    VALUES($1,$2,$3,$1,$4,1,$5,'bearer','text','Fixture','{}',clock_timestamp())`,[run,thread,owner,randomUUID(),session]);
  await root.query(`INSERT INTO tasks(id,user_id,kind,queue,state,trace_id,max_attempts)
    VALUES($1,$2,'chat.agent-reply','generation','queued',$3,9)`,[run,owner,randomUUID()]);
  const engine=new TaskEngine(root),attempt=await engine.claim(run,randomUUID(),'generation');
  expect(attempt).not.toBeNull();
  await root.query("UPDATE tasks SET external_state='submitted',external_reference=$2 WHERE id=$1",[run,'huox:'+dispatch]);
  return {headers,owner,session,thread,run,engine,attempt:attempt!,capability:{...headers,'x-huahuo-chat-run-id':run,'x-huahuo-chat-execution':dispatch}};
}

async function waitForLock(fragment:string) {
  for (let i=0;i<100;i++) {
    if ((await observer.query(`SELECT 1 FROM pg_stat_activity WHERE datname=current_database()
      AND usename='huahuo_api' AND wait_event_type='Lock' AND query LIKE $1`,['%'+fragment+'%'])).rowCount) return;
    await sleep(20);
  }
  throw new Error('Expected durable write lock wait');
}

it.each(['cancel','delete'] as const)('checks the committed %s before persisting a background tool result',async stop=>{
  const f=await claimedTurn(), input={...position,sourceThreadId:f.thread};
  await root.query('UPDATE user_sessions SET revoked_at=now() WHERE id=$1',[f.session]);
  expect((await post(f.capability,'save',input)).statusCode).toBe(200);
  const activity = () => app.inject({method:'POST',url:'/internal/v1/content-assets/activity',
    headers:f.capability,payload:{days:7}});
  const recording = () => app.inject({method:'POST',url:'/internal/v1/content-assets/recording-status',
    headers:f.capability,payload:{contentAssetId:randomUUID()}});
  expect((await activity()).statusCode).toBe(200);
  expect((await recording()).statusCode).toBe(404);
  const blocker=await root.connect();
  let pending:ReturnType<typeof post>|undefined;
  try {
    await blocker.query('BEGIN');
    if(stop==='cancel')await blocker.query('UPDATE tasks SET cancel_requested_at=now() WHERE id=$1',[f.run]);
    else await blocker.query("UPDATE chat_conversations SET deleted_at=now() WHERE id=$1",[f.thread]);
    pending=post(f.capability,'save',{...input,markdown:'迟到的结果'});
    await waitForLock(stop==='cancel'?'SELECT id FROM tasks':'FOR SHARE OF u,c');
    await blocker.query('COMMIT');
    expect((await pending).statusCode).toBe(401);
    expect((await activity()).statusCode).toBe(401);
    expect((await recording()).statusCode).toBe(401);
    const {rows:[row]}=await blocker.query('SELECT deep_positioning_markdown,deep_positioning_version FROM user_digital_twins WHERE user_id=$1',[f.owner]);
    expect(row).toEqual({deep_positioning_markdown:input.markdown,deep_positioning_version:1});
    const record=await app.inject({method:'POST',url:'/internal/v1/chat/conversations/record',headers:f.capability,
      payload:{conversationId:f.thread,title:'Late',messageAt:new Date().toISOString()}});
    expect(record.statusCode).toBe(401);
  } finally { await blocker.query('ROLLBACK'); blocker.release(); await pending; }
});

it('settles an already received remote reply against the current cancellation state',async()=>{
  const f=await claimedTurn();
  let entered!:()=>void,release!:()=>void;
  const received=new Promise<void>(resolve=>{entered=resolve;});
  const wait=new Promise<void>(resolve=>{release=resolve;});
  const agent=createServer(async(_request,response)=>{
    entered();await wait;
    response.writeHead(200,{'content-type':'application/json'}).end(JSON.stringify({messages:[
      {role:'user',id:f.run},
      {role:'assistant',content:{metadata:{huahuoFinishReason:'stop'},parts:[{type:'text',text:'已生成'}]}},
    ]}));
  });
  agent.listen(0,'127.0.0.1');await once(agent,'listening');
  const address=agent.address();
  if(!address||typeof address==='string')throw new Error('Fixture Agent required');
  const pending=new AgentReplyJobs(root,`http://127.0.0.1:${address.port}`).execute(f.attempt,f.engine);
  try {
    await received;
    const cancel=await app.inject({method:'POST',url:'/internal/v1/chat/agent-turns/cancel',headers:f.headers,
      payload:{threadId:f.thread,runId:f.run}});
    expect(cancel.statusCode).toBe(200);
    release();
    expect(await pending).toBe(true);
    expect((await root.query('SELECT state,result_id FROM tasks WHERE id=$1',[f.run])).rows[0])
      .toEqual({state:'cancelled',result_id:null});
  } finally {
    release();await pending;
    await new Promise<void>(resolve=>agent.close(()=>resolve()));
  }
});

it('keeps concurrent saves in one indexed row, with independent versions, retries and per-user reads', async () => {
  const alice = await user(), bob = await user();
  const read = async (dimension: string, headers = alice) => {
    const response = await post(headers, 'read', { dimension });
    expect(response.statusCode, response.body).toBe(200);
    expect(response.headers['cache-control']).toBe('no-store');
    return response.json().data.document;
  };
  expect(await read(position.dimension)).toBeNull();
  const save = async (payload: typeof position) => {
    const response = await post(alice, 'save', payload);
    expect(response.statusCode, response.body).toBe(200);
    expect(response.json().data).not.toHaveProperty('markdown');
    return response.json().data;
  };
  const [first] = await Promise.all([save(position), save(style)]);
  expect(first).toMatchObject({ version: 1, updatedAt: expect.any(String) });
  expect(await save(position)).toEqual(first);
  const revision = { ...position, markdown: '# 修订稿', sourceThreadId: 'new-thread' };
  expect(await save(revision)).toMatchObject({ version: 2 });
  expect(await read(position.dimension)).toMatchObject({ markdown: revision.markdown, sourceThreadId: revision.sourceThreadId, version: 2 });
  expect(await read(style.dimension)).toMatchObject({ markdown: style.markdown, version: 1 });
  expect(await read(position.dimension, bob)).toBeNull();
  const ids = [alice['x-huahuo-user-id'], bob['x-huahuo-user-id']];
  expect((await root.query('SELECT user_id FROM user_digital_twins WHERE user_id=ANY($1)', [ids])).rows)
    .toEqual([{ user_id: ids[0] }]);
  expect((await root.query("SELECT 1 FROM pg_constraint WHERE contype='f' AND connamespace='public'::regnamespace")).rowCount).toBe(0);
  expect((await root.query("SELECT 1 FROM pg_index WHERE indrelid='user_digital_twins'::regclass AND indisprimary AND indisvalid")).rowCount).toBe(1);
  expect((await root.query('DELETE FROM user_digital_twins WHERE user_id=$1', [ids[0]])).rowCount).toBe(1);
  expect(await read(position.dimension)).toBeNull();
});

it('requires a live matching session, rejects injected owners, blank documents and unknown dimensions', async () => {
  const alice = await user(), bob = await user();
  for (const action of ['read', 'save']) {
    const payload = action === 'save' ? position : { dimension: position.dimension };
    for (const headers of [{}, { ...alice, 'x-huahuo-user-id': bob['x-huahuo-user-id'] }])
      expect((await post(headers, action, payload)).statusCode).toBe(401);
    for (const extra of [{ userId: bob['x-huahuo-user-id'] }, { dimension: 'unknown' }])
      expect((await post(alice, action, { ...payload, ...extra })).statusCode).toBe(400);
  }
  expect((await post(alice, 'save', { ...position, markdown: '  ' })).statusCode).toBe(400);
  await root.query('UPDATE user_sessions SET revoked_at=now() WHERE id=$1', [alice['x-huahuo-session-id']]);
  expect((await post(alice, 'save', position)).statusCode).toBe(401);
});
