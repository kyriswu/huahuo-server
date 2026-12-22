import { createHash, randomUUID } from 'node:crypto';
import { createServer } from 'node:http';
import { Readable } from 'node:stream';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { buildApiServer } from '../../src/apps/api-server.js';
import { createTaskWorkers } from '../../src/apps/worker.js';
import { migrate } from '../../src/db/migrate.js';
import { AliyunOssStorageAdapter } from '../../src/integrations/object-storage/aliyun-oss.js';
import { RedisTemporaryUploads } from '../../src/modules/storage/temporary-uploads.js';
import { cleanDeletedChats, scheduleChatCleanup } from '../../src/modules/chat/cleanup.js';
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
let resumeReply: (()=>void)|undefined;
let refuseLookup = false;
let loseDeleteResponse = false;
let agentOrigin = '';
let apiOrigin = '';
const agent = createServer(async (req, res) => {
  const chunks: Buffer[] = [];
  for await (const chunk of req) chunks.push(chunk);
  const user = String(req.headers['x-huahuo-user-id']);
  const url = new URL(req.url!, 'http://fixture');
  if (url.pathname.endsWith('/messages')) {
    const threadId = decodeURIComponent(url.pathname.split('/')[4]!);
    if (!threads.has(user+'/'+threadId)) { res.writeHead(403).end(); return; }
    const [requested] = JSON.parse(url.searchParams.get('include') ?? '[]');
    if (!req.headers['x-huahuo-session-id'] || !req.headers['x-huahuo-auth-method'] ||
        url.searchParams.get('agentId')!=='huox' || requested?.threadId!==threadId ||
        requested.id==='offline') { res.writeHead(503).end(); return; }
    res.end(JSON.stringify({messages:[{
      id:requested.id,role:requested.id==='question'?'user':'assistant',
      threadId:requested.id==='other-thread'?'another':threadId,
      resourceId:requested.id==='foreign'?randomUUID():user,
    }]}));
    return;
  }
  const threadPath = /^\/api\/memory\/threads\/([a-f0-9-]+)\?agentId=huox$/u.exec(req.url ?? '');
  if (threadPath) {
    const id = threadPath[1]!, key = user+'/'+id;
    if (!req.headers['x-huahuo-session-id'] || !req.headers['x-huahuo-auth-method']) { res.writeHead(401).end(); return; }
    if (refuseLookup) { res.writeHead(404).end('Route not found'); return; }
    if (!threads.has(key)) { res.writeHead(404).end(JSON.stringify({error:'Thread not found'})); return; }
    if (req.method === 'DELETE') { threads.delete(key); if (loseDeleteResponse) {res.destroy();return;} res.end('{"result":"Thread deleted"}'); return; }
    res.end(JSON.stringify({id,resourceId:user})); return;
  }
  const body = JSON.parse(Buffer.concat(chunks).toString());
  if (req.url === '/internal/v1/image-interpretations' && body.mimeType === 'image/png' && body.imageUrl) {
    imageCalls++;
    res.writeHead(200, {'content-type':'application/json'}).end(JSON.stringify({text:'图中有三颗蓝莓'}));
    return;
  }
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
  if (text === '暂停生成') {
    await new Promise<void>(resolve => { resumeReply = resolve; });
    threads.set(key,'最后一段');
    res.write(frame('tool-call',{toolCallId:'late-tool',toolName:'onlineSearch'}));
    res.write(frame('text-delta',{text:'最后一段'}));
  }
  res.end(text === '断流' ? '' : frame('finish', {stepResult:{reason:'stop'}}) + 'data: [DONE]\n\n');
});
let api: Awaited<ReturnType<typeof buildApiServer>>;
let workers: ReturnType<typeof createTaskWorkers>;
let startWorkers: ()=>typeof workers;
let pool: ReturnType<typeof poolFor>;
let publisher: QueuePublisher;
let schedulerPool: ReturnType<typeof poolFor>;
let uploads: RedisTemporaryUploads;
beforeAll(async () => {
  await migrate(migrateConfig);
  vi.spyOn(AliyunOssStorageAdapter.prototype, 'read').mockImplementation(async (key, range, version) => {
    const bytes = objects.get(key);
    if (!bytes || version !== 'oss-version:' + key) throw Error('UNEXPECTED_FIXTURE_READ');
    return Readable.from([range ? bytes.subarray(range.start,range.end+1) : bytes]);
  });
  vi.spyOn(AliyunOssStorageAdapter.prototype,'remove').mockImplementation(async (key,version)=>{
    expect(version).toBe('oss-version:'+key);
    objects.delete(key);
  });
  await new Promise<void>(done => agent.listen(0, '127.0.0.1', done));
  const address = agent.address();
  if (!address || typeof address === 'string') throw Error('FIXTURE_ADDRESS_REQUIRED');
  agentOrigin = 'http://127.0.0.1:' + address.port;
  const env = { ...testJwtEnv, APP_ENV:'test', LOG_LEVEL:'silent', WORKER_QUEUES:'generation,maintenance', REDIS_QUEUE_URL:redis,
    REDIS_CACHE_URL:process.env.REDIS_CACHE_URL, REDIS_KEY_PREFIX:'chat-' + randomUUID(),
    APP_TOKEN_SECRET:'chat-fixture'.repeat(4), APP_PUBLIC_BASE_URL:'http://api.test', HUAHUO_AGENT_BASE_URL:'http://127.0.0.1:' + address.port };
  api = await buildApiServer({config:mockOssUploadConfig(loadTestConfig('api-server', {...env, DATABASE_URL:process.env.TEST_DATABASE_API_URL}))});
  apiOrigin=await api.listen({host:'127.0.0.1',port:0});
  const config = mockOssUploadConfig(loadTestConfig('worker', {...env, DATABASE_URL:process.env.TEST_DATABASE_WORKER_URL}));
  pool = poolFor(config);
  startWorkers=()=>createTaskWorkers(pool,config);
  workers=startWorkers();
  uploads = new RedisTemporaryUploads(config);
  const schedulerConfig=loadTestConfig('scheduler',{...env,DATABASE_URL:process.env.TEST_DATABASE_SCHEDULER_URL});
  publisher = new QueuePublisher(schedulerConfig);
  schedulerPool=poolFor(schedulerConfig);
  await vi.waitFor(() => expect(workers.healthy()).toBe(true));
}, 20000);
afterAll(async () => {
  await workers?.close();
  agent.closeAllConnections();
  agent.close();
  await Promise.all([api?.close(),pool?.end(),schedulerPool?.end(),publisher?.close(),uploads?.close(),root.end()]);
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
  const rename = (id:string,title:unknown) => api.inject({method:'PATCH',url:base+'/'+id,headers,payload:{title}});
  const remove = (id:string) => api.inject({method:'DELETE',url:base+'/'+id,headers});
  return {user,headers,post,create,rename,remove,get:(url:string,extra={}) => api.inject({url,headers:{...headers,...extra}})};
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
  await root.query(`INSERT INTO storage_reservations(reservation_id,user_id,resource_key,requested_bytes,confirmed_bytes,status,expires_at)
    VALUES($1,$2,$3,$4,$4,'confirmed',now())`,[randomUUID(),user,'resource:'+id,bytes.length]);
  await root.query('UPDATE users SET storage_used_bytes=storage_used_bytes+$2 WHERE id=$1',[user,bytes.length]);
  return id;
}
async function sweep(id:string) {
  await root.query('UPDATE chat_conversation_deletions SET cleanup_after=now() WHERE id=$1 AND cleaned_at IS NULL',[id]);
  await cleanDeletedChats(pool,agentOrigin);
}
describe('chat', () => {
  const createAsset='/api/v1/content-assets', lookup='/internal/v1/chat/message-assets/query';
  const reply={title:'选题',sourceKind:'ai_chat',parts:{raw:'正文'}};
  it('deduplicates chat saves across request keys and reads live deletion and restore state',async()=>{
    const a=await account(), b=await account(), threadId='native-'+randomUUID(), messageId='reply:🌸:1';
    threads.set(a.user+'/'+threadId,'选题');
    const payload={...reply,assetKind:'creative',chatSource:{threadId,messageId}};
    const query={threadId,messageIds:[messageId,'missing',messageId]};
    const missing={status:'not_saved',contentAssetId:null};
    const read=async()=>{
      const result=await a.post(lookup,query);
      expect(result.statusCode,result.body).toBe(200);
      const data=result.json().data;
      expect(data.threadId).toBe(threadId);
      expect(data.items).toHaveLength(2);
      expect(data.items[1]).toEqual({messageId:'missing',assetSave:missing});
      expect(data.items[0].messageId).toBe(messageId);
      return data.items[0].assetSave;
    };
    // The old request remains valid but has no durable message association.
    expect((await a.post(createAsset,reply)).statusCode).toBe(200);
    expect(await read()).toEqual(missing);
    const key=randomUUID();
    const results=await Promise.all([key,randomUUID(),key,randomUUID()].map(k=>a.post(createAsset,payload,k)));
    for(const result of results)expect(result.statusCode,result.body).toBe(200);
    const {contentAssetId,etag}=results[0]!.json().data;
    expect(new Set(results.map(r=>r.json().data.contentAssetId))).toEqual(new Set([contentAssetId]));
    const sourceId='chat_msg:'+createHash('sha256').update(JSON.stringify([threadId,messageId])).digest('hex');
    expect((await root.query('SELECT content_asset_id FROM content_assets WHERE user_id=$1 AND source_id=$2',
      [a.user,sourceId])).rows).toEqual([{content_asset_id:contentAssetId}]);
    expect(await read()).toEqual({status:'saved',contentAssetId});
    expect((await b.post(lookup,query)).json().data.items[0].assetSave).toEqual(missing);
    expect((await a.post(lookup,{...query,threadId:'other'})).json().data.items[0].assetSave).toEqual(missing);
    expect((await a.post(createAsset,{...payload,title:'不同'},key)).statusCode).toBe(409);
    expect((await a.post(createAsset,{...payload,title:'不同'})).json().data.title).toBe(reply.title);
    const path=createAsset+'/'+contentAssetId;
    const change=(restore:boolean,version:string)=>api.inject({
      method:restore?'POST':'DELETE',url:path+(restore?'/restore':''),
      headers:{...a.headers,'if-match':version,'x-idempotency-key':randomUUID()},payload:{},
    });
    const removed=await change(false,etag);
    expect(removed.statusCode,removed.body).toBe(200);
    expect(await read()).toEqual({status:'deleted',contentAssetId});
    for(const k of [key,randomUUID()])
      expect((await a.post(createAsset,payload,k)).json().error.code).toBe('CHAT_ASSET_DELETED');
    const {rows:[deleted]}=await root.query('SELECT etag FROM content_assets WHERE content_asset_id=$1',[contentAssetId]);
    const restored=await change(true,deleted.etag);
    expect(restored.statusCode,restored.body).toBe(200);
    expect(await read()).toEqual({status:'saved',contentAssetId});
    expect((await a.post(createAsset,payload)).json().data.contentAssetId).toBe(contentAssetId);
  });
  it('validates the assistant source, scopes reads and rolls back failed chat asset writes',async()=>{
    const a=await account(), b=await account(), threadId='thread-'+randomUUID(), messageId='ans-1';
    threads.set(a.user+'/'+threadId,'选题');
    const chatSource={threadId,messageId}, payload={...reply,chatSource}, query={threadId,messageIds:[messageId]};
    expect((await api.inject({method:'POST',url:lookup,payload:query})).statusCode).toBe(401);
    for (const invalid of [{...query,userId:a.user},{threadId,messageIds:[]},{threadId,messageIds:[123]},
      {threadId,messageIds:Array(101).fill('x')},{threadId,messageIds:['a'.repeat(256)]}])
      expect((await a.post(lookup,invalid)).statusCode).toBe(400);
    expect((await a.post(lookup,{threadId,messageIds:Array.from({length:100},(_,i)=>String(i))})).json().data.items).toHaveLength(100);
    for (const invalid of [{...payload,sourceKind:'free_create'},{...payload,assetKind:'image'},
      {...payload,sourceId:'external'},{...reply,sourceId:'chat_msg:spoof'},
      {...payload,chatSource:{threadId,messageId:42}},{...payload,chatSource:{threadId,messageId:' '}}])
      expect((await a.post(createAsset,invalid)).statusCode).toBe(400);
    expect((await b.post(createAsset,payload)).statusCode).toBe(404);
    for(const id of ['question','other-thread','foreign','offline']){
      const response=await a.post(createAsset,{...reply,chatSource:{threadId,messageId:id}});
      expect(response.statusCode,response.body).toBe(id==='offline'?503:404);
    }
    const invalidFolder=await a.post(createAsset,{...payload,folderId:randomUUID()});
    expect(invalidFolder.statusCode,invalidFolder.body).toBe(404);
    expect((await a.post(lookup,query)).json().data.items[0].assetSave.status).toBe('not_saved');
    expect((await a.post(createAsset,payload)).statusCode).toBe(200);
  });
  it('registers each native HuoX parent once, keeps the newest user-message time and respects deletion', async () => {
    const a = await account(), b = await account(), conversationId = randomUUID();
    const path = '/internal/v1/chat/conversations/record';
    const first = {conversationId, title:'第一轮', messageAt:'2026-12-18T10:00:00.000Z'};
    const second = {...first, title:'第二轮', messageAt:'2026-12-18T11:00:00.000Z'};
    expect((await a.get(base)).json().data.items).toEqual([]);
    expect((await api.inject({method:'POST', url:path, payload:first})).statusCode).toBe(401);
    threads.set(a.user+'/'+conversationId, first.title);
    for (const response of await Promise.all([a.post(path,first), a.post(path,first)])) {
      expect(response.statusCode,response.body).toBe(200);
      expect(response.json().data).toEqual({conversationId});
    }
    expect((await a.get(base)).json().data).toEqual({
      items:[{conversationId,title:first.title,summary:null,lastMessageAt:'2026-12-18T10:00:00.000000Z'}],nextCursor:null,
    });
    expect((await b.post(path,second)).statusCode).toBe(404);
    expect((await b.get(base)).json().data.items).toEqual([]);
    expect((await a.rename(conversationId,'手动标题')).statusCode).toBe(200);
    expect((await a.post(path,second)).statusCode).toBe(200);
    expect((await a.post(path,first)).statusCode).toBe(200);
    expect((await a.get(base)).json().data).toEqual({
      items:[{conversationId,title:'手动标题',summary:null,lastMessageAt:'2026-12-18T11:00:00.000000Z'}],nextCursor:null,
    });
    expect((await root.query('SELECT agent_contacted,title_edited FROM chat_conversations WHERE id=$1',[conversationId])).rows)
      .toEqual([{agent_contacted:true,title_edited:true}]);
    expect((await a.remove(conversationId)).statusCode).toBe(202);
    expect((await a.post(path,{...second,summary:'删除后迟到的摘要'})).statusCode).toBe(404);
    await sweep(conversationId);
    expect(threads.has(a.user+'/'+conversationId)).toBe(false);
    expect((await root.query('SELECT 1 FROM chat_conversations WHERE id=$1',[conversationId])).rowCount).toBe(0);
    expect((await a.post(path,second)).statusCode).toBe(404);
    expect((await a.get(base)).json().data.items).toEqual([]);
  });
  it('accepts asynchronous HuoX summaries without regressing message time, summary coverage or title', async () => {
    const a = await account(), b = await account(), conversationId = randomUUID();
    const path = '/internal/v1/chat/conversations/record';
    const first = {conversationId,title:'选题',messageAt:'2026-12-18T10:00:00.000Z'};
    const second = {...first,messageAt:'2026-12-18T11:00:00.000Z'};
    const third = {...first,messageAt:'2026-12-18T12:00:00.000Z'};
    const item = async () => (await a.get(base)).json().data.items[0];
    expect((await a.post(path,{...first,summary:'  已确定主题  '})).statusCode).toBe(200);
    expect((await item()).summary).toBe('已确定主题');
    expect((await a.rename(conversationId,'我的选题')).statusCode).toBe(200);
    expect((await a.post(path,third)).statusCode).toBe(200);
    expect((await item()).summary).toBe('已确定主题');
    const update = {...second,summary:'已确定主题和拍摄时间'};
    for (const response of await Promise.all([a.post(path,update),a.post(path,update)])) {
      expect(response.statusCode,response.body).toBe(200);
      expect(response.json().data).toEqual({conversationId});
    }
    for (const input of [{...first,summary:'迟到的旧摘要'}, {...second,summary:'重复回调'}, {...third,summary:null}, {...third,summary:'  '}])
      expect((await a.post(path,input)).statusCode).toBe(200);
    expect((await b.post(path,{...third,summary:'其他账号'})).statusCode).toBe(404);
    expect((await b.get(base)).json().data.items).toEqual([]);
    expect(await item()).toEqual({conversationId,title:'我的选题',summary:update.summary,lastMessageAt:'2026-12-18T12:00:00.000000Z'});
    const summary = '🌸'.repeat(500);
    expect((await a.post(path,{...third,summary})).statusCode).toBe(200);
    expect((await item()).summary).toBe(summary);
  });
  it('validates summaries and can fill a previously created Server conversation', async () => {
    const a = await account(), conversationId = await a.create();
    const input = {conversationId,title:'来自 HuoX',messageAt:'2026-12-18T10:00:00.000Z'};
    const path = '/internal/v1/chat/conversations/record';
    for (const summary of [123, false, ['摘要'], {}, '带\0空字符', '摘'.repeat(501)])
      expect((await a.post(path,{...input,summary})).statusCode).toBe(400);
    expect((await a.get(base)).json().data.items[0].summary).toBeNull();
    expect((await a.post(path,{...input,summary:'活动安排'})).statusCode).toBe(200);
    expect((await a.get(base)).json().data.items[0]).toMatchObject({conversationId,title:'新聊天',summary:'活动安排'});
  });
  it('paginates recorded HuoX parents by the existing time and ID cursor', async () => {
    const a = await account();
    const ids = [randomUUID(),randomUUID(),randomUUID()].sort().reverse();
    const messageAt = '2026-12-18T12:00:00.123Z';
    for (const conversationId of ids) {
      threads.set(a.user+'/'+conversationId, '会话');
      const result = await a.post('/internal/v1/chat/conversations/record',{conversationId,title:'会话',messageAt});
      expect(result.statusCode,result.body).toBe(200);
    }
    const first = (await a.get(base+'?limit=1')).json().data;
    expect(first.items.map((item:{conversationId:string})=>item.conversationId)).toEqual(ids.slice(0,1));
    expect(first.nextCursor).toBe('2026-12-18T12:00:00.123000Z|'+ids[0]);
    // A deleted cursor row still identifies the correct boundary for the next page.
    expect((await a.remove(ids[0]!)).statusCode).toBe(202);
    const second = (await a.get(base+'?limit=1&cursor='+encodeURIComponent(first.nextCursor))).json().data;
    expect(second.items.map((item:{conversationId:string})=>item.conversationId)).toEqual(ids.slice(1,2));
    const last = (await a.get(base+'?limit=1&cursor='+encodeURIComponent(second.nextCursor))).json().data;
    expect(last.items.map((item:{conversationId:string})=>item.conversationId)).toEqual(ids.slice(2));
    expect(last.nextCursor).toBeNull();
    await sweep(ids[0]!);
    expect((await a.remove(ids[0]!)).statusCode).toBe(204);
  });
  it('cleans up the native HuoX conversation and releases its attachment references', async () => {
    const a = await account(), b = await account(), threadId = randomUUID(), messageId = randomUUID();
    const id = await resource(a.user,'image/png',Buffer.from('89504e470d0a1a0a0000000d49484452','hex'));
    const payload = {threadId,messageId,resourceId:id};
    threads.set(a.user+'/'+threadId,'A Mastra-only conversation');
    const prep = await a.post('/internal/v1/chat/attachments/prepare',payload);
    expect(prep.statusCode,prep.body).toBe(200);
    const commit = await a.post('/internal/v1/chat/attachments/refs',{
      action:'commit',threadId,messageId,attachments:[{resourceId:id}],
    });
    expect(commit.statusCode,commit.body).toBe(200);
    const read = await a.post('/internal/v1/chat/attachments/read',payload);
    expect(read.statusCode,read.body).toBe(200);
    expect(read.json().data).toMatchObject({state:'ready',kind:'image',resourceId:id,url:expect.any(String)});
    expect((await b.remove(threadId)).statusCode).toBe(404);
    expect((await a.remove(threadId)).statusCode).toBe(202);
    expect((await a.post('/internal/v1/chat/attachments/prepare',{...payload,statusOnly:true})).statusCode).toBe(404);
    await sweep(threadId);
    expect(threads.has(a.user+'/'+threadId)).toBe(false);
    expect((await a.remove(threadId)).statusCode).toBe(204);
    const {rows:[job]} = await root.query('SELECT task_id FROM storage_jobs WHERE resource_id=$1',[id]);
    await deliver(job.task_id,'succeeded');
    expect(objects.has(id)).toBe(false);
    expect((await root.query('SELECT reference_count FROM resources WHERE resource_id=$1',[id])).rowCount).toBe(0);
  });
  it('renames without changing history order or losing a manual title on first send', async () => {
    const a=await account(), b=await account(), first=await a.create(), second=await a.create();
    const before=(await a.get(base)).json().data.items;
    for (const title of [null,23,'  ','😀'.repeat(49)]) expect((await a.rename(first,title)).statusCode).toBe(400);
    expect((await b.rename(first,'越权')).statusCode).toBe(404);
    const title='😀'.repeat(48);
    expect((await a.rename(first,' '+title+' ')).json().data.title).toBe(title);
    expect((await a.get(base)).json().data.items).toEqual([before[0],{...before[1],title}]);
    const run=(await a.post(base+'/'+first+'/messages',{input:{type:'text',text:'第一条'}})).json().data.runId;
    expect((await a.get(base)).json().data.items[0].title).toBe(title);
    expect((await a.remove(first)).statusCode).toBe(202);
    await scheduleChatCleanup(schedulerPool,()=>publisher.wakeChatCleanup());
    await vi.waitFor(async()=>expect((await a.remove(first)).statusCode).toBe(204));
    expect((await root.query('SELECT status FROM task_outbox WHERE task_id=$1',[run])).rows[0].status).toBe('superseded');
    expect((await root.query('SELECT state FROM tasks WHERE id=$1',[run])).rows[0].state).toBe('cancelled');
    expect((await a.get(base)).json().data.items[0].conversationId).toBe(second);
  });
  it('deletes during generation, drains the upstream reply and preserves saved asset and its shared Resource', async () => {
    const a=await account(), b=await account(), createKey=randomUUID();
    const id=(await a.post(base,{},createKey)).json().data.conversationId, url=base+'/'+id+'/messages';
    const png=await resource(a.user,'image/png',Buffer.from('89504e470d0a1a0a','hex'));
    const saved=await a.post('/api/v1/content-assets',{sourceKind:'ai_chat',title:'已保存的资产',parts:{raw:'![图](asset://'+png+')'}});
    expect(saved.statusCode,saved.body).toBe(200);
    const assetId=saved.json().data.contentAssetId;
    const send=async(input:object) => (await a.post(url,{input})).json().data.runId;
    await deliver(await send({type:'image',resourceId:png}),'succeeded');
    const txt=await resource(a.user,'text/plain',Buffer.from('仅聊天引用'));
    await deliver(await send({type:'file',resourceId:txt}),'succeeded');
    const other=await a.create();
    const otherRun=(await a.post(base+'/'+other+'/messages',{input:{type:'text',text:'另一会话'}})).json().data.runId;
    await deliver(otherRun,'succeeded');
    const key=randomUUID(), body={input:{type:'text',text:'暂停生成'}};
    const run=(await a.post(url,body,key)).json().data.runId, path='/api/v1/chat/runs/'+run;
    const active=deliver(run,'cancelled');
    try {
      await vi.waitFor(()=>expect(resumeReply).toBeTypeOf('function'));
      await vi.waitFor(async()=>expect((await root.query('SELECT 1 FROM chat_reply_chunks WHERE run_id=$1',[run])).rowCount).toBe(1));
      const response=await fetch(apiOrigin+path+'/events',{headers:a.headers,signal:AbortSignal.timeout(5000)});
      const reader=response.body!.pipeThrough(new TextDecoderStream()).getReader();
      expect((await reader.read()).value).toContain('event: delta');
      expect((await b.remove(id)).statusCode).toBe(404);
      expect((await a.remove(id)).statusCode).toBe(202);
      expect((await a.get(base)).json().data.items.map((i:{conversationId:string})=>i.conversationId)).toEqual([other]);
      for(const response of await Promise.all([a.get(url),a.get(path),a.get(path+'/events'),a.get('/api/v1/tasks/'+run),a.post('/api/v1/tasks/'+run+'/retry',{}),a.rename(id,'改名'),a.post(url,body,key),a.post(base,{},createKey)]))
        expect(response.statusCode).toBe(404);
      await sweep(id);
      expect((await a.remove(id)).statusCode).toBe(202);
      expect(threads.has(a.user+'/'+id)).toBe(true);
      expect((await reader.read()).done).toBe(true);
    } finally { resumeReply?.(); resumeReply=undefined; await active; }
    expect((await root.query('SELECT 1 FROM chat_reply_chunks WHERE run_id=$1',[run])).rowCount).toBe(0);
    refuseLookup=true;
    try { await sweep(id); expect((await a.remove(id)).statusCode).toBe(202); }
    finally { refuseLookup=false; }
    loseDeleteResponse=true;
    try { await sweep(id); expect((await a.remove(id)).statusCode).toBe(202); }
    finally { loseDeleteResponse=false; }
    expect(threads.has(a.user+'/'+id)).toBe(false);
    await workers.close();
    workers=startWorkers();
    await root.query('UPDATE chat_conversation_deletions SET cleanup_after=now() WHERE id=$1',[id]);
    await scheduleChatCleanup(schedulerPool,()=>publisher.wakeChatCleanup());
    await vi.waitFor(async()=>expect((await a.remove(id)).statusCode).toBe(204));
    expect((await a.remove(id)).statusCode).toBe(204);
    expect(threads.has(a.user+'/'+id)).toBe(false);
    expect(threads.get(a.user+'/'+other)).toBe('另一会话');
    expect((await a.get('/api/v1/content-assets/'+assetId)).json().data).toMatchObject({title:'已保存的资产',resourceRefs:[{resourceId:png}]});
    expect((await root.query('SELECT reference_count,status FROM resources WHERE resource_id=$1',[png])).rows[0]).toEqual({reference_count:'1',status:'ready'});
    expect((await root.query('SELECT reference_count,status FROM resources WHERE resource_id=$1',[txt])).rows[0]).toEqual({reference_count:'0',status:'deleting'});
    const storage=await root.query('SELECT task_id FROM storage_jobs WHERE resource_id=$1',[txt]);
    expect(storage.rowCount).toBe(1);
    await deliver(storage.rows[0].task_id,'succeeded');
    expect(objects.has(txt)).toBe(false);
    expect((await root.query('SELECT 1 FROM resources WHERE resource_id=$1',[txt])).rowCount).toBe(0);
    expect(objects.get(png)).toEqual(Buffer.from('89504e470d0a1a0a','hex'));
    expect((await a.get('/api/v1/media/resources/'+png+'/playback')).statusCode).toBe(200);
    expect((await root.query('SELECT 1 FROM chat_conversations WHERE id=$1',[id])).rowCount).toBe(0);
    expect((await root.query('SELECT 1 FROM chat_turns WHERE conversation_id=$1',[id])).rowCount).toBe(0);
    expect((await root.query('SELECT 1 FROM chat_reply_chunks WHERE run_id=$1',[run])).rowCount).toBe(0);
  });
  it('serializes a concurrent asset save and release of the last chat Resource reference', async () => {
    const a=await account(), id=await a.create();
    const image=await resource(a.user,'image/png',Buffer.from('89504e470d0a1a0a','hex'));
    const sent=await a.post(base+'/'+id+'/messages',{input:{type:'image',resourceId:image}});
    expect(sent.statusCode).toBe(202);
    const payload={sourceKind:'ai_chat',title:'并发保存',parts:{raw:'![图](asset://'+image+')'}};
    const [saved]=await Promise.all([a.post('/api/v1/content-assets',payload), (async()=>{
      expect((await a.remove(id)).statusCode).toBe(202);
      await sweep(id);
    })()]);
    const remaining=(await root.query('SELECT reference_count,status FROM resources WHERE resource_id=$1',[image])).rows[0];
    if(saved.statusCode===200){
      expect(remaining).toEqual({reference_count:'1',status:'ready'});
      const asset=await a.get('/api/v1/content-assets/'+saved.json().data.contentAssetId);
      expect(asset.json().data.resourceRefs[0].resourceId).toBe(image);
    }else{
      expect(saved.statusCode,saved.body).toBe(404);
      expect(remaining).toEqual({reference_count:'0',status:'deleting'});
      expect((await root.query('SELECT 1 FROM content_assets WHERE user_id=$1',[a.user])).rowCount).toBe(0);
    }
  });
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
    const sent = await a.post(url, {input:{type:'text',text:'实时重连'}});
    const runId = sent.json().data.runId, path = '/api/v1/chat/runs/'+runId;
    const delivered = deliver(runId,'succeeded');
    const disconnect = new AbortController();
    try {
      const response = await fetch(apiOrigin+path+'/events', {headers:a.headers,signal:disconnect.signal});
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
    const initialImageCalls=imageCalls;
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
    expect(imageCalls).toBe(initialImageCalls+1);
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
    await a.remove(thread);
    await sweep(thread);
    expect((await a.remove(thread)).statusCode).toBe(202);
    expect(threads.has(a.user+'/'+thread)).toBe(true);
  });
});
