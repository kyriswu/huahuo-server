import { randomUUID } from 'node:crypto';
import { createServer } from 'node:http';
import { Readable } from 'node:stream';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { buildApiServer } from '../../src/apps/api-server.js';
import { createTaskWorkers } from '../../src/apps/worker.js';
import { migrate } from '../../src/db/migrate.js';
import { AliyunOssStorageAdapter } from '../../src/integrations/object-storage/aliyun-oss.js';
import { RedisTemporaryUploads } from '../../src/modules/storage/temporary-uploads.js';
import { QueuePublisher } from '../../src/modules/tasks/publisher.js';
import { poolFor } from '../../src/plugins/dependencies.js';
import { loadTestConfig } from '../sms-fixture.js';
import { mockOssUploadConfig, testOssConfig } from '../support/oss-upload.js';
import { fixtureScopeHeaders, insertFixtureSession, insertFixtureUser, testJwtEnv } from './jwt-fixture.js';

const db = process.env.TEST_DATABASE_MIGRATION_URL;
const redis = process.env.REDIS_QUEUE_URL;
if (!db || new URL(db).hostname !== '127.0.0.1' || !/^\/huahuo_test_[a-z0-9_]+$/u.test(new URL(db).pathname)
    || !redis || new URL(redis).hostname !== '127.0.0.1' || Number(new URL(redis).pathname.slice(1)) < 10)
  throw new Error('ISOLATED_TEST_DB_AND_REDIS_REQUIRED');
const migrateConfig = loadTestConfig('migrate', { DATABASE_URL: db });
const root = poolFor(migrateConfig);
const base = '/api/v1/chat/conversations';
const objects = new Map<string, Buffer>();
const threads = new Map<string, string>();
const calls: { user: string; session: string; thread: string; text: string }[] = [];
const contentByThread = new Map<string, unknown>();
let imageCalls = 0;
const ragAssets = [randomUUID(),randomUUID()];
let continueAgent: (() => void) | undefined;
const agent = createServer(async (req, res) => {
  const chunks: Buffer[] = [];
  for await (const chunk of req) chunks.push(chunk);
  const body = JSON.parse(Buffer.concat(chunks).toString());
  if (req.url === '/internal/v1/image-interpretations' && body.mimeType === 'image/png' && body.imageUrl) {
    imageCalls++;
    res.writeHead(200, {'content-type':'application/json'}).end(JSON.stringify({text:'图中有三颗蓝莓'}));
    return;
  }
  const user = String(req.headers['x-huahuo-user-id']);
  if (req.url !== '/api/agents/huox/stream' || req.method !== 'POST' || body.memory?.resource !== user ||
    body.messages?.length !== 1 || body.messages[0].role !== 'user') { res.writeHead(400).end(); return; }
  const thread = String(body.memory.thread), text = String(body.messages[0].content);
  contentByThread.set(thread,body.messages[0].content);
  calls.push({ user, session: String(req.headers['x-huahuo-session-id']), thread, text });
  const key = user + '/' + thread;
  if (text === '请求被拒绝') { res.writeHead(403).end(); return; }
  const previous = threads.get(key);
  threads.set(key, text);
  const frame = (type: string, payload: object) => 'data: ' + JSON.stringify({type, payload, runId:'agent-run-1', from:'AGENT'}) + '\n\n';
  res.writeHead(200, {'content-type':'text/event-stream'});
  if (text === '实时重连') {
    res.write(frame('start', {id:'huox', messageId:'agent-message-live'}));
    await new Promise<void>(resolve => { continueAgent = resolve; });
    res.end(frame('text-delta',{text:'连接恢复'}) + frame('finish',{stepResult:{reason:'stop'}}));
    return;
  }
  if (text === '执行步骤' || text === '执行时断流') {
    res.write(frame('start', {id:'huox', messageId:'agent-message-1'}));
    res.write(frame('reasoning-start', {id:'r1'}));
    res.write(frame('reasoning-delta', {id:'r1', text:'fixture-private-thought'}));
    res.write(frame('reasoning-end', {id:'r1'}));
    res.write(frame('text-delta', {text:'答'}));
    res.write(frame('text-delta', {text:'案'}));
    const search = {toolCallId:'call-1', toolName:'onlineSearch', args:{query:'fixture-private-query'}};
    res.write(frame('tool-call', search));
    res.write(frame('tool-call', search));
    res.write(frame('tool-result', {...search, preliminary:true}));
    if (text === '执行时断流') { res.end(); return; }
    res.write(frame('tool-call', {toolCallId:'call-2', toolName:'skill', args:{name:'an-opening-design'}}));
    res.write(frame('tool-result', {...search, result:{results:['fixture-private-result']}}));
    res.write(frame('tool-result', {...search, result:{results:[]}}));
    res.write(frame('tool-error', {toolCallId:'call-2', error:'fixture-private-error'}));
    res.write(frame('tool-result', {toolCallId:'call-rag',toolName:'huahuoRagQueryTool',result:{
      results:[...ragAssets,ragAssets[0]].map(documentKey=>({sourceType:'content_asset',documentKey,title:'fixture-private-spoof'}))}}));
    res.write(frame('tool-call', {toolCallId:'call-3', toolName:'urlFetch'}));
    res.end(frame('finish', {stepResult:{reason:'stop'}}));
    return;
  }
  res.write(frame('reasoning-delta', {text:'fixture-private-reasoning'}));
  res.write(frame('text-delta', {text: previous ?? '首次对话'}));
  res.end(text === '断流' ? '' : frame('finish', {stepResult:{reason:'stop'}}) + 'data: [DONE]\n\n');
});
let api: Awaited<ReturnType<typeof buildApiServer>>;
let workers: ReturnType<typeof createTaskWorkers>;
let pool: ReturnType<typeof poolFor>;
let publisher: QueuePublisher;
let uploads: RedisTemporaryUploads;
beforeAll(async () => {
  await migrate(migrateConfig);
  vi.spyOn(AliyunOssStorageAdapter.prototype, 'read').mockImplementation(async (key, range, version) => {
    const bytes = objects.get(key);
    if (!bytes || version !== 'oss-version:' + key) throw Error('UNEXPECTED_FIXTURE_READ');
    return Readable.from([range ? bytes.subarray(range.start,range.end+1) : bytes]);
  });
  await new Promise<void>(done => agent.listen(0, '127.0.0.1', done));
  const address = agent.address();
  if (!address || typeof address === 'string') throw Error('FIXTURE_ADDRESS_REQUIRED');
  const env = { ...testJwtEnv, APP_ENV:'test', LOG_LEVEL:'silent', WORKER_QUEUES:'ai', REDIS_QUEUE_URL:redis,
    REDIS_CACHE_URL:process.env.REDIS_CACHE_URL, REDIS_KEY_PREFIX:'chat-' + randomUUID(),
    APP_TOKEN_SECRET:'chat-fixture'.repeat(4), APP_PUBLIC_BASE_URL:'http://api.test', HUAHUO_AGENT_BASE_URL:'http://127.0.0.1:' + address.port };
  api = await buildApiServer({config:mockOssUploadConfig(loadTestConfig('api-server', {...env, DATABASE_URL:process.env.TEST_DATABASE_API_URL}))});
  const config = mockOssUploadConfig(loadTestConfig('worker', {...env, DATABASE_URL:process.env.TEST_DATABASE_WORKER_URL}));
  pool = poolFor(config);
  workers = createTaskWorkers(pool, config);
  uploads = new RedisTemporaryUploads(config);
  publisher = new QueuePublisher(loadTestConfig('scheduler', {...env,DATABASE_URL:process.env.TEST_DATABASE_SCHEDULER_URL}));
  await vi.waitFor(() => expect(workers.healthy()).toBe(true));
}, 20000);
afterAll(async () => {
  await workers?.close();
  agent.closeAllConnections();
  agent.close();
  await Promise.all([api?.close(),pool?.end(),publisher?.close(),uploads?.close(),root.end()]);
  vi.restoreAllMocks();
});

async function account() {
  const user = await insertFixtureUser(root);
  const headers = fixtureScopeHeaders(await insertFixtureSession(root,user,randomUUID(),randomUUID()));
  const post = (url:string, payload:object, key:string=randomUUID()) => api.inject({
    method:'POST',url,headers:{...headers,'idempotency-key':key},payload,
  });
  const create = async () => {
    const res = await post(base,{});
    expect(res.statusCode,res.body).toBe(201);
    return String(res.json().data.conversationId);
  };
  return {user,headers,post,create,get:(url:string,extra={}) => api.inject({url,headers:{...headers,...extra}})};
}
async function deliver(id:string,state:string) {
  const {rows:[delivery]} = await root.query('SELECT o.id,o.task_id,o.attempts,t.queue FROM task_outbox o JOIN tasks t ON t.id=o.task_id WHERE t.id=$1', [id]);
  await publisher.publish(delivery);
  await vi.waitFor(async () => {
    const {rows:[row]} = await root.query('SELECT state,error_code FROM tasks WHERE id=$1',[id]);
    expect(row,JSON.stringify(row)).toMatchObject({state});
  },{timeout:6000,interval:50});
}
async function resource(user:string,mime:string,bytes:Buffer) {
  const id = randomUUID();
  objects.set(id,bytes);
  await root.query(`INSERT INTO resources(resource_id,user_id,file_name,mime_type,size_bytes,object_key,object_version,storage_driver,storage_bucket,status)
    VALUES($1,$2,$3,$4,$5,$6,$7,'aliyun-oss',$8,'ready')`,[id,user,'附件',mime,bytes.length,id,'oss-version:' + id,testOssConfig.bucket]);
  return id;
}
describe('chat', () => {
  it('persists two turns, isolates threads and accounts, and replays idempotent sends and public events', async () => {
    const a = await account(), b = await account(), thread = await a.create();
    const url = base + '/' + thread + '/messages';
    const key = randomUUID(), body = {input:{type:'text',text:'我的代号是松鼠'}};
    const [first,replay] = await Promise.all([a.post(url,body,key),a.post(url,body,key)]);
    expect(first.statusCode,first.body).toBe(202);
    expect(replay.json().data).toEqual(first.json().data);
    const firstRun = first.json().data.runId;
    expect((await a.post(url,{input:{type:'text',text:'同时发送'}})).statusCode).toBe(409);
    expect((await b.get(url)).statusCode).toBe(404);
    expect((await b.get('/api/v1/chat/runs/'+firstRun+'/events')).statusCode).toBe(404);
    await deliver(firstRun,'succeeded');
    const second = await a.post(url,{input:{type:'text',text:'代号是什么？'}});
    expect(second.statusCode,second.body).toBe(202);
    const run = second.json().data.runId;
    await deliver(run,'succeeded');
    const path = '/api/v1/chat/runs/'+run;
    expect((await a.get(path)).json().data.phase).toBe('completed');
    expect((await a.get(base)).json().data.items[0]).toMatchObject({conversationId:thread,title:body.input.text});
    expect((await b.get(base)).json().data.items).toEqual([]);
    expect((await a.get(path)).json().data.answer).toBe(body.input.text);
    const history = (await a.get(url)).json().data.items;
    expect(history.map((m:{role:string})=>m.role)).toEqual(['user','assistant','user','assistant']);
    expect(history.at(-1).text).toBe(body.input.text);
    const events = await a.get(path+'/events');
    expect(events.body).toContain('event: delta');
    expect(events.body).toContain('event: result');
    expect(events.body).not.toContain('fixture-private-reasoning');
    expect((await a.get(path+'/events',{'last-event-id':'1'})).body).not.toContain('event: delta');
    expect((await a.get(path+'/events',{'last-event-id':'2'})).body).toBe('');
    expect(calls.filter(c=>c.thread===thread).map(c=>c.session)).toEqual(Array(2).fill(a.headers['x-huahuo-session-id']));
    const separate = await a.create();
    const fresh = await a.post(base+'/'+separate+'/messages',{input:{type:'text',text:'代号是什么？'}});
    await deliver(fresh.json().data.runId,'succeeded');
    expect((await a.get('/api/v1/chat/runs/'+fresh.json().data.runId)).json().data.answer).toBe('首次对话');
    const dbCheck = await root.query("SELECT count(*) FROM pg_constraint WHERE contype='f' AND connamespace='public'::regnamespace");
    expect(dbCheck.rows[0].count).toBe('0');
  });
  it('interleaves durable steps with text, resumes by event ID and returns the latest snapshots in history', async () => {
    const a = await account(), b = await account(), thread = await a.create(), url = base+'/'+thread+'/messages';
    await root.query(`INSERT INTO content_assets(content_asset_id,user_id,title,content_asset_revision_id,etag)
      VALUES($1,$2,'本轮素材',$5,'1'),($3,$4,'其他用户的素材',$6,'1')`,[ragAssets[0],a.user,ragAssets[1],b.user,randomUUID(),randomUUID()]);
    for (const interrupted of [false, true]) {
      const sent = await a.post(url, {input:{type:'text', text:interrupted ? '执行时断流' : '执行步骤'}});
      const path = '/api/v1/chat/runs/'+sent.json().data.runId+'/events';
      await deliver(sent.json().data.runId, interrupted ? 'reconciling' : 'succeeded');
      const body = (await a.get(path)).body;
      const frames = body.trimEnd().split('\n\n').map(block => {
        const [id, name, data] = block.split('\n');
        return {id:Number(id!.slice(4)), name:name!.slice(7), data:JSON.parse(data!.slice(6))};
      });
      expect(frames.map(f=>f.id)).toEqual(frames.map((_,i)=>i+1));
      expect(frames.at(-1)?.name).toBe(interrupted ? 'error' : 'result');
      expect(frames.filter(f=>f.name==='delta').map(f=>f.data.text).join('')).toBe('答案');
      const steps = frames.filter(f=>f.name==='step').map(f=>f.data);
      const firstTool = frames.findIndex(f=>f.data.toolCallId==='call-1');
      expect(frames.slice(0,firstTool).filter(f=>f.name==='delta').map(f=>f.data.text).join('')).toBe('答案');
      expect((await a.get(path, {'last-event-id':String(frames[firstTool]!.id)})).body).toBe(
        body.split('\n\n').slice(firstTool+1).join('\n\n'));
      expect((await a.get(path, {'last-event-id':String(frames.at(-1)!.id)})).body).toBe('');
      expect((await b.get(path)).statusCode).toBe(404);
      expect(steps[0]).toMatchObject({kind:'agent',agentId:'huox',status:'running',agentRunId:'agent-run-1',agentMessageId:'agent-message-1'});
      expect(steps.filter(s=>s.toolCallId==='call-1').map(s=>s.status)).toEqual(['running',interrupted ? 'unknown' : 'completed']);
      const history = (await a.get(url+'?limit=1')).json().data.items.at(-1);
      expect(history.text).toBe('答案');
      expect(history.steps).toEqual(Array.from(new Map(steps.map(s=>[s.stepId,s])).values()));
      expect(history.steps[0].status).toBe(interrupted ? 'unknown' : 'completed');
      expect(history.steps[1]).toMatchObject({kind:'reasoning',status:'completed',endedAt:expect.any(String)});
      if (!interrupted) {
        expect(history.steps[2]).toMatchObject({resultCount:1});
        expect(history.steps[3]).toMatchObject({toolName:'skill',requestedSkill:'an-opening-design',status:'failed'});
        expect(history.steps[4]).toMatchObject({resultCount:3,sources:[{contentAssetId:ragAssets[0],title:'本轮素材'}]});
        expect(history.steps[4]).not.toHaveProperty('startedAt');
        expect(history.steps[5]).toMatchObject({toolName:'urlFetch',status:'unknown'});
      }
      expect(JSON.stringify(history)+body).not.toContain('fixture-private');
      expect(body).not.toContain(ragAssets[1]);
      expect(body).not.toContain('sourceAssetIds');
      if (!interrupted) {
        await root.query("UPDATE content_assets SET state='deleted' WHERE content_asset_id=$1",[ragAssets[0]]);
        expect((await a.get(path)).body).not.toContain('本轮素材');
        expect((await a.get(url)).body).not.toContain('本轮素材');
      }
    }
  });
  it('continues the same dispatch after disconnecting an active SSE subscription', async () => {
    const a = await account(), thread = await a.create(), url = base+'/'+thread+'/messages';
    const address = await api.listen({host:'127.0.0.1',port:0});
    const sent = await a.post(url, {input:{type:'text',text:'实时重连'}});
    const runId = sent.json().data.runId, path = '/api/v1/chat/runs/'+runId;
    const delivered = deliver(runId,'succeeded');
    const disconnect = new AbortController();
    try {
      const response = await fetch(address+path+'/events', {headers:a.headers,signal:disconnect.signal});
      const first = await response.body!.pipeThrough(new TextDecoderStream()).getReader().read();
      expect(first.value).toContain('id: 1\nevent: step');
      const {items} = (await a.get(url)).json().data;
      expect(items[1].steps[0]).toMatchObject({agentId:'huox',status:'running'});
      expect(items[1].startedAt).toBe((await a.get(path)).json().data.startedAt);
    } finally {
      disconnect.abort();
      continueAgent?.();
      await delivered;
    }
    const rest = (await a.get(path+'/events',{'last-event-id':'1'})).body;
    expect(rest).not.toContain('id: 1\n');
    expect(rest).toContain('连接恢复');
    expect(rest).toContain('event: result');
    expect(calls.filter(c=>c.thread===thread)).toHaveLength(1);
  });
  it('sends one interpreted image or one UTF-8 file and rejects mixed or foreign input', async () => {
    const a = await account(), b = await account(), thread = await a.create(), url = base+'/'+thread+'/messages';
    const png = await resource(a.user,'image/png',Buffer.from('89504e470d0a1a0a','hex'));
    const bytes = Buffer.from('测试文件正文');
    const receipt = await uploads.admit({userId:a.user,fileName:'材料.txt',mimeType:'text/plain',sizeBytes:bytes.length,
      storageBucket:testOssConfig.bucket,storageDriver:'aliyun-oss'},randomUUID());
    const txt = receipt.id;
    await uploads.save({...receipt,status:'completed',object:{bytes:bytes.length,contentType:'text/plain',etag:'fixture',
      version:'oss-version:'+txt,uploadSessionId:txt}});
    objects.set(txt,bytes);
    for (const input of [{type:'text',text:123},{type:'text',text:' '},{type:'text',text:'含\0字'},
      {type:'file',resourceId:[txt]},{type:'image',resourceId:png,text:' '},{type:'file',resourceId:txt,text:42},{type:'video',resourceId:png},{type:'file',resourceId:[txt,txt]},
      [{type:'image',resourceId:png},{type:'file',resourceId:txt}],{type:'file',resourceId:png}])
      expect((await a.post(url,{input})).statusCode).toBe(400);
    const denied = await b.post(base+'/'+await b.create()+'/messages',{input:{type:'file',resourceId:txt}});
    expect(denied.statusCode).toBe(404);
    for (const [type,id,expected] of [['image',png,'图中有三颗蓝莓'],['file',txt,'测试文件正文']] as const) {
      const res = await a.post(url,{input:{type,resourceId:id}});
      expect(res.statusCode,res.body).toBe(202);
      await deliver(res.json().data.runId,'succeeded');
      expect(calls.at(-1)?.text).toContain(expected);
      expect(calls.at(-1)?.text).not.toContain('https://');
      const question = await a.post(url,{input:{type:'text',text:'这份材料中写了什么？'}});
      await deliver(question.json().data.runId,'succeeded');
      expect((await a.get('/api/v1/chat/runs/'+question.json().data.runId)).json().data.answer).toContain(expected);
    }
    expect(imageCalls).toBe(1);
    expect((await root.query('SELECT reference_count FROM resources WHERE resource_id=$1',[txt])).rows[0].reference_count).toBe('1');
    expect((await root.query('SELECT 1 FROM content_assets WHERE user_id=$1',[a.user])).rowCount).toBe(0);
    const invalid = await resource(a.user,'text/plain',Buffer.from([0xff,0xff]));
    const bad = await a.post(url,{input:{type:'file',resourceId:invalid}});
    await deliver(bad.json().data.runId,'failed');
    expect((await a.get('/api/v1/chat/runs/'+bad.json().data.runId)).json().data.errorCode).toBe('CHAT_FILE_UNREADABLE');
  });
  it('keeps the question and its single attachment in one turn and sends the original image directly', async () => {
    const user = await account(), thread = await user.create(), url = base+'/'+thread+'/messages';
    const before = imageCalls;
    const image = await resource(user.user,'image/png',Buffer.from('89504e470d0a1a0a','hex'));
    const file = await resource(user.user,'text/plain',Buffer.from('报名日：周五'));
    for (const [type,resourceId] of [['image',image],['file',file]] as const) {
      const input = {type,resourceId,text:'报名日是哪天？'};
      const key = randomUUID();
      const sent = await user.post(url,{input},key);
      expect(sent.statusCode,sent.body).toBe(202);
      expect((await user.post(url,{input},key)).json().data).toEqual(sent.json().data);
      expect((await user.post(url,{input:{...input,text:'其他问题'}},key)).statusCode).toBe(409);
      await deliver(sent.json().data.runId,'succeeded');
      const content = contentByThread.get(thread);
      if (type==='image') {
        expect(content).toEqual([{type:'text',text:input.text},{type:'image',mimeType:'image/png',image:expect.stringContaining(resourceId)}]);
      } else {
        expect(content).toContain(input.text);
        expect(content).toContain('报名日：周五');
      }
      const history = (await user.get(url)).json().data.items;
      expect(history.at(-2).input).toMatchObject(input);
      expect(history.at(-2).input).not.toHaveProperty('url');
    }
    expect(calls.filter(c=>c.thread===thread)).toHaveLength(2);
    expect(imageCalls).toBe(before);
  });
  it('permits a later turn after the Agent explicitly rejects a request', async () => {
    const a = await account(), thread = await a.create(), url = base+'/'+thread+'/messages';
    const rejected = await a.post(url,{input:{type:'text',text:'请求被拒绝'}});
    await deliver(rejected.json().data.runId,'failed');
    expect((await a.get('/api/v1/chat/runs/'+rejected.json().data.runId)).json().data).toMatchObject({
      phase:'generating',errorCode:'CHAT_AGENT_REJECTED',answer:null,
    });
    const next = await a.post(url,{input:{type:'text',text:'重新提问'}});
    expect(next.statusCode,next.body).toBe(202);
    await deliver(next.json().data.runId,'succeeded');
  });
  it('does not automatically repeat a dispatched turn after a truncated response', async () => {
    const a = await account(), thread = await a.create(), url = base+'/'+thread+'/messages';
    const res = await a.post(url,{input:{type:'text',text:'断流'}});
    const run = res.json().data.runId;
    await deliver(run,'reconciling');
    expect((await a.get('/api/v1/chat/runs/'+run)).json().data.answer).toBeNull();
    expect((await a.post(url,{input:{type:'text',text:'继续'}})).statusCode).toBe(409);
    expect(calls.filter(c=>c.thread===thread)).toHaveLength(1);
  });
});
