import { createHash, randomUUID } from 'node:crypto';
import { createServer } from 'node:http';
import { Readable } from 'node:stream';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { buildApiServer } from '../../src/apps/api-server.js';
import { createTaskWorkers } from '../../src/apps/worker.js';
import { createTestTaskEngine } from '../support/task-engine.js';
import { migrate } from '../../src/db/migrate.js';
import { AliyunOssStorageAdapter } from '../../src/integrations/object-storage/aliyun-oss.js';
import { ManticoreClient } from '../../src/integrations/search-index/manticore.js';
import { cleanDeletedChats, scheduleChatCleanup } from '../../src/modules/chat/cleanup.js';
import { QueuePublisher } from '../../src/modules/tasks/publisher.js';
import { poolFor } from '../../src/plugins/dependencies.js';
import { transaction } from '../../src/modules/identity/store.js';
import { RuntimeSettings } from '../../src/modules/runtime-settings/service.js';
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
let resumeReply: (()=>void)|undefined;
let refuseLookup = false;
let denyLookup: 'before' | 'after' | 'foreign' | undefined;
let loseDeleteResponse = false;
let agentOrigin = '';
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
    if (denyLookup === 'before' || (denyLookup === 'after' && !threads.has(key))) {
      res.writeHead(403).end('Forbidden'); return;
    }
    if (denyLookup === 'foreign') { res.end(JSON.stringify({id,resourceId:'foreign-user'})); return; }
    // Mastra 1.89 reports an absent or inaccessible native thread this way,
    // including a follow-up lookup after a successful DELETE.
    if (!threads.has(key)) {
      res.writeHead(404).end(JSON.stringify({error:{code:'BRANCH_NOT_FOUND',message:'Thread branch was not found or is not accessible.'}}));
      return;
    }
    if (req.method === 'DELETE') { threads.delete(key); if (loseDeleteResponse) {res.destroy();return;} res.end('{"result":"Thread deleted"}'); return; }
    res.end(JSON.stringify({id,resourceId:user})); return;
  }
  if (req.method !== 'POST' || url.pathname !== '/api/chat/agent-turns/dispatch') { res.writeHead(404).end(); return; }
  const body = JSON.parse(Buffer.concat(chunks).toString());
  const [message] = body.messages;
  if (!body.runId || message?.id !== body.runId || body.memory.resource !== user) { res.writeHead(400).end(); return; }
  const threadId = String(body.memory.thread), prompt = String(message.parts[0].text);
  const claim = await api.inject({method:'POST',url:'/internal/v1/chat/agent-turns/claim',headers:{
    'x-huahuo-user-id':user,'x-huahuo-session-id':String(req.headers['x-huahuo-session-id']),
    'x-huahuo-auth-method':String(req.headers['x-huahuo-auth-method']),
  },payload:{threadId,runId:body.runId,dispatchId:req.headers['x-huahuo-chat-dispatch'],
    request:{prompt,attachments:message.metadata.attachments}}});
  if (claim.statusCode !== 200) { res.writeHead(claim.statusCode).end(claim.body); return; }
  threads.set(user+'/'+threadId, prompt);
  res.writeHead(200, {'content-type':'text/event-stream'});
  res.write('data: {"type":"text-delta","payload":{"text":"回复"}}\n\n');
  await new Promise<void>(resolve => { resumeReply = resolve; });
  res.end('data: {"type":"finish","payload":{"stepResult":{"reason":"stop"}}}\n\ndata: [DONE]\n\n');
});
let api: Awaited<ReturnType<typeof buildApiServer>>;
let workers: ReturnType<typeof createTaskWorkers>;
let startWorkers: ()=>typeof workers;
let pool: ReturnType<typeof poolFor>;
let publisher: QueuePublisher;
let schedulerPool: ReturnType<typeof poolFor>;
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
  const search = process.env.TEST_MANTICORE_URL ? {
    MANTICORE_URL:process.env.TEST_MANTICORE_URL, MANTICORE_TOKEN:process.env.TEST_MANTICORE_READER,
  } : {};
  api = await buildApiServer({config:mockOssUploadConfig(loadTestConfig('api-server', {...env, ...search, DATABASE_URL:process.env.TEST_DATABASE_API_URL}))});
  const config = mockOssUploadConfig(loadTestConfig('worker', {...env, DATABASE_URL:process.env.TEST_DATABASE_WORKER_URL}));
  pool = poolFor(config);
  startWorkers=()=>createTaskWorkers(pool,config);
  workers=startWorkers();
  const schedulerConfig=loadTestConfig('scheduler',{...env,DATABASE_URL:process.env.TEST_DATABASE_SCHEDULER_URL});
  publisher = new QueuePublisher(schedulerConfig);
  schedulerPool=poolFor(schedulerConfig);
  await vi.waitFor(() => expect(workers.healthy()).toBe(true));
}, 20000);
afterAll(async () => {
  await workers?.close();
  agent.closeAllConnections();
  agent.close();
  await Promise.all([api?.close(),pool?.end(),schedulerPool?.end(),publisher?.close(),root.end()]);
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
  it('reads history without loading runtime settings and distinguishes empty pages from expired sessions', async () => {
    const a = await account();
    const settings = vi.spyOn(RuntimeSettings.prototype, 'enter');
    try {
      const empty = await a.get(base);
      expect(empty.statusCode).toBe(200);
      expect(empty.json().data).toEqual({items: [], nextCursor: null});
      expect((await a.get(base + '?cursor=invalid')).json().error.code).toBe('CHAT_CURSOR_INVALID');
      await root.query('UPDATE user_sessions SET revoked_at=now() WHERE user_id=$1', [a.user]);
      const expired = await a.get(base);
      expect(expired.statusCode).toBe(401);
      expect(expired.json().error.code).toBe('AUTH_SESSION_EXPIRED');
      expect(settings).not.toHaveBeenCalled();
    } finally {
      settings.mockRestore();
    }
  });

  it.runIf(Boolean(process.env.TEST_MANTICORE_URL))('Manticore write failures leave the saved conversation available', async () => {
    const a = await account(), conversationId = randomUUID(), messageAt = new Date().toISOString();
    let rejectWrite!: (error: Error) => void;
    const pending = new Promise<void>((_, reject) => { rejectWrite = reject; });
    const write = vi.spyOn(ManticoreClient.prototype, 'write').mockReturnValueOnce(pending);
    try {
      const result = await a.post('/internal/v1/chat/conversations/record', {
        conversationId, title:'登记成功', messageAt,
        searchMessages:[{messageId:randomUUID(), role:'user', text:'问题', createdAt:messageAt}],
      });
      expect(result.statusCode).toBe(200);
      expect(write).toHaveBeenCalledOnce();
      rejectWrite(new Error('unavailable'));
      expect((await a.get(base)).json().data.items).toMatchObject([{conversationId, title:'登记成功'}]);
      expect(write).toHaveBeenCalledOnce();
    } finally {
      write.mockRestore();
    }
  });
  it.runIf(Boolean(process.env.TEST_MANTICORE_URL))('Manticore searches only visible chat messages and highlights phrases across pages', async () => {
    const a = await account(), b = await account();
    const conversationId = randomUUID(), messageAt = '2026-12-24T10:00:00.000Z';
    const searchMessages = [
      {messageId:randomUUID(), role:'user', text:'🌸年度预算有多少？', createdAt:messageAt},
      {messageId:randomUUID(), role:'assistant', text:'预算是30万元。', createdAt:messageAt},
    ];
    const receipt = {conversationId, title:'标题', messageAt, searchMessages};
    const record = '/internal/v1/chat/conversations/record', search = '/api/v1/chat/messages/search';
    for (const input of [receipt, receipt, {...receipt, searchMessages:[
      {...searchMessages[0], messageId:randomUUID(), text:'预计明天结算'},
    ]}]) {
      const res = await a.post(record, input);
      expect(res.statusCode, res.body).toBe(200);
    }
    expect((await a.rename(conversationId, '最新标题')).statusCode).toBe(200);
    const keyword = '预算';
    await vi.waitFor(async () => {
      const res = await a.post(search, {keyword});
      expect(res.statusCode, res.body).toBe(200);
      expect(res.json().data.items).toHaveLength(2);
    }, {timeout:3000});
    const first = (await a.post(search, {keyword, limit:1})).json().data;
    expect(first.hasMore).toBe(true);
    const second = (await a.post(search, {keyword, limit:1, cursor:first.nextCursor})).json().data;
    expect(second).toMatchObject({hasMore:false, nextCursor:null});
    const items = [...first.items, ...second.items];
    expect(items.map(item => item.messageId).sort()).toEqual(searchMessages.map(message => message.messageId).sort());
    for (const item of items) {
      expect(item).toMatchObject({conversationId, conversationTitle:'最新标题', createdAt:messageAt});
      expect(item.snippet.slice(item.highlights[0].start, item.highlights[0].end)).toBe(keyword);
      if (item.role === 'user') expect(item.highlights[0].start).toBe(4);
    }
    expect((await b.post(search, {keyword})).json().data.items).toEqual([]);
    expect((await a.post(search, {keyword, userId:b.user})).statusCode).toBe(400);
    expect((await a.post(search, {keyword, cursor:'bad'})).statusCode).toBe(400);
    expect((await a.remove(conversationId)).statusCode).toBe(202);
    expect((await a.post(search, {keyword})).json().data.items).toEqual([]);
  });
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
    const {contentAssetId,etag,parts}=results[0]!.json().data;
    expect(new Set(results.map(r=>r.json().data.contentAssetId))).toEqual(new Set([contentAssetId]));
    const detail=await a.get(createAsset+'/'+contentAssetId);
    expect(detail.statusCode,detail.body).toBe(200);
    expect(detail.json().data).toMatchObject({state:'active',assetKind:'creative',sourceKind:'ai_chat',
      contentStatus:'ready',content:{text:reply.parts.raw,format:'markdown'}});
    const outline=await root.query(`SELECT t.state FROM tasks t JOIN task_outbox o ON o.task_id=t.id
      WHERE t.user_id=$1 AND t.kind='content-asset.initial-outline' AND t.external_reference=$2`,
     [a.user,`initial-outline:${contentAssetId}:${parts.raw.partRevisionId}`]);
    expect(outline.rows).toEqual([{state:'queued'}]);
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
      {...payload,sourceId:'external'},{...reply,sourceId:'chat_msg:spoof'},{...payload,parts:{raw:' \n '}},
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
  it('keeps legacy HuoX writes compatible with new conversation summaries', async () => {
    const a = await account(), conversationId = randomUUID();
    const legacy = poolFor({...migrateConfig, databaseUrl: process.env.TEST_DATABASE_API_URL!});
    // SQL used by the API before migration 0078, including during a rolling update.
    const record = (time: string) => legacy.query(`INSERT INTO chat_conversations(id,user_id,title,updated_at,agent_contacted)
      VALUES($1,$2,$3,$4,true) ON CONFLICT(id) DO UPDATE
      SET updated_at=greatest(chat_conversations.updated_at,excluded.updated_at),agent_contacted=true
      WHERE chat_conversations.user_id=excluded.user_id AND chat_conversations.deleted_at IS NULL
      RETURNING id`, [conversationId,a.user,'原会话',time]);
    try {
      const messageAt = '2026-12-18T10:00:00.000Z';
      expect((await record(messageAt)).rowCount).toBe(1);
      expect((await a.get(base)).json().data.items[0].summary).toBeNull();
      const result = await a.post('/internal/v1/chat/conversations/record',
        {conversationId,title:'原会话',messageAt,summary:'已确认主题'});
      expect(result.statusCode,result.body).toBe(200);
      expect((await record('2026-12-18T11:00:00.000Z')).rowCount).toBe(1);
      expect((await a.get(base)).json().data.items).toEqual([
        {conversationId,title:'原会话',summary:'已确认主题',lastMessageAt:'2026-12-18T11:00:00.000000Z'},
      ]);
    } finally { await legacy.end(); }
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
    const run=randomUUID(), image=await resource(a.user,'image/png',Buffer.from('89504e470d0a1a0a0000000d49484452','hex'));
    const sent=await a.post('/internal/v1/chat/agent-turns/submit',{
      threadId:first,runId:run,prompt:'第一条',attachments:[{resourceId:image}],
    });
    expect(sent.statusCode,sent.body).toBe(202);
    expect((await a.get(base)).json().data.items[0]).toMatchObject({conversationId:first,title,pendingRunId:run});
    expect((await a.remove(first)).statusCode).toBe(202);
    await scheduleChatCleanup(schedulerPool,()=>publisher.wakeChatCleanup());
    await vi.waitFor(async()=>expect((await a.remove(first)).statusCode).toBe(204));
    expect((await root.query('SELECT status FROM task_outbox WHERE task_id=$1',[run])).rows[0].status).toBe('superseded');
    expect((await root.query('SELECT state FROM tasks WHERE id=$1',[run])).rows[0].state).toBe('cancelled');
    expect((await a.get(base)).json().data.items[0].conversationId).toBe(second);
  });
  it('deletes during generation, drains the upstream reply and preserves saved asset and its shared Resource', async () => {
    const a=await account(), b=await account(), createKey=randomUUID();
    const id=(await a.post(base,{},createKey)).json().data.conversationId;
    const bytes=Buffer.from('89504e470d0a1a0a0000000d49484452','hex');
    const png=await resource(a.user,'image/png',bytes), temporaryImage=await resource(a.user,'image/png',bytes);
    const saved=await a.post('/api/v1/content-assets',{sourceKind:'ai_chat',title:'已保存的资产',parts:{raw:'![图](asset://'+png+')'}});
    expect(saved.statusCode,saved.body).toBe(200);
    const assetId=saved.json().data.contentAssetId;
    const other=randomUUID();
    threads.set(a.user+'/'+other,'另一会话');
    expect((await a.post('/internal/v1/chat/conversations/record',{
      conversationId:other,title:'另一会话',messageAt:new Date().toISOString(),
    })).statusCode).toBe(200);
    const run=randomUUID(), submit='/internal/v1/chat/agent-turns/submit', status='/internal/v1/chat/agent-turns/status';
    const input={threadId:id,runId:run,prompt:'暂停生成',attachments:[{resourceId:png},{resourceId:temporaryImage}]};
    const send=await a.post(submit,input);
    expect(send.statusCode,send.body).toBe(202);
    const active=deliver(run,'cancelled');
    try {
      await vi.waitFor(()=>expect(resumeReply).toBeTypeOf('function'));
      expect((await a.post(status,{threadId:id,runId:run})).json().data.state).toBe('generating');
      expect((await b.remove(id)).statusCode).toBe(404);
      expect((await a.remove(id)).statusCode).toBe(202);
      expect((await a.get(base)).json().data.items.map((i:{conversationId:string})=>i.conversationId)).toEqual([other]);
      for (const response of await Promise.all([a.post(status,{threadId:id,runId:run}),
        a.post(submit,input),a.rename(id,'改名'),a.post(base,{},createKey)]))
        expect(response.statusCode).toBe(404);
      await sweep(id);
      expect((await a.remove(id)).statusCode).toBe(202);
      expect(threads.has(a.user+'/'+id)).toBe(true);
    } finally { resumeReply?.(); resumeReply=undefined; await active; }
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
    expect((await root.query('SELECT reference_count,status FROM resources WHERE resource_id=$1',[temporaryImage])).rows[0]).toEqual({reference_count:'0',status:'deleting'});
    const storage=await root.query('SELECT task_id FROM storage_jobs WHERE resource_id=$1',[temporaryImage]);
    expect(storage.rowCount).toBe(1);
    await deliver(storage.rows[0].task_id,'succeeded');
    expect(objects.has(temporaryImage)).toBe(false);
    expect((await root.query('SELECT 1 FROM resources WHERE resource_id=$1',[temporaryImage])).rowCount).toBe(0);
    expect(objects.get(png)).toEqual(bytes);
    expect((await a.get('/api/v1/media/resources/'+png+'/playback')).statusCode).toBe(200);
    expect((await root.query('SELECT 1 FROM chat_conversations WHERE id=$1',[id])).rowCount).toBe(0);
    expect((await root.query('SELECT 1 FROM chat_turns WHERE conversation_id=$1',[id])).rowCount).toBe(0);
  });
  it('serializes a concurrent asset save and release of the last chat Resource reference', async () => {
    const a=await account(), id=await a.create();
    const image=await resource(a.user,'image/png',Buffer.from('89504e470d0a1a0a0000000d49484452','hex'));
    const sent=await a.post('/internal/v1/chat/agent-turns/submit',{
      threadId:id,runId:randomUUID(),prompt:'保存这张图',attachments:[{resourceId:image}],
    });
    expect(sent.statusCode,sent.body).toBe(202);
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
  it('has no Server message, run or event routes and queues no work for retired sends', async () => {
    const a=await account(), thread=await a.create();
    const messages=base+'/'+thread+'/messages', run='/api/v1/chat/runs/'+randomUUID();
    for (const response of await Promise.all([a.post(messages,{input:{type:'text',text:'正文'}}),
      a.post(messages,{input:{type:'image',resourceId:randomUUID()}}),a.get(messages),a.get(run),a.get(run+'/events')]))
      expect(response.statusCode,response.body).toBe(404);
    expect((await root.query('SELECT 1 FROM chat_turns WHERE conversation_id=$1',[thread])).rowCount).toBe(0);
    expect((await root.query('SELECT 1 FROM tasks WHERE user_id=$1',[a.user])).rowCount).toBe(0);
  });

  it.each(['before','after','foreign'] as const)('keeps the cleanup receipt when thread ownership cannot be confirmed (%s)', async mode => {
    const a=await account(),id=randomUUID(), key=a.user+'/'+id;
    threads.set(key,'retained');
    expect((await a.post('/internal/v1/chat/conversations/record',{conversationId:id,title:'Keep',messageAt:'2026-12-18T10:00:00.000Z'})).statusCode).toBe(200);
    expect((await a.remove(id)).statusCode).toBe(202);
    denyLookup=mode;
    try {
      await sweep(id);
      expect((await a.remove(id)).statusCode).toBe(202);
      const {rows:[receipt]}=await root.query('SELECT cleaned_at,session_id,auth_method,cleanup_error FROM chat_conversation_deletions WHERE id=$1',[id]);
      expect(receipt).toMatchObject({cleaned_at:null,session_id:expect.any(String),auth_method:expect.any(String),cleanup_error:'CHAT_CLEANUP_RETRY'});
      expect(threads.has(key)).toBe(mode!=='after');
    } finally { denyLookup=undefined; }
    await sweep(id);
    expect((await a.remove(id)).statusCode).toBe(204);
    expect(threads.has(key)).toBe(false);
  });

  it('closes only the current attempt when a cancelled agent turn is deleted before dispatch',async()=>{
    const a=await account(),threadId=randomUUID(),runId=randomUUID();
    const image=await resource(a.user,'image/png',Buffer.from('89504e470d0a1a0a0000000d49484452','hex'));
    const native='/internal/v1/chat/agent-turns/';
    expect((await a.post(native+'submit',{threadId,runId,prompt:'Read this image',attachments:[{resourceId:image}]})).statusCode).toBe(202);
    const engine=createTestTaskEngine(pool);
    const first=(await engine.claim(runId,randomUUID(),'generation'))!;
    await engine.fail(first,'FIXTURE_PRE_DISPATCH_FAILURE',true);
    await root.query('UPDATE tasks SET available_at=now() WHERE id=$1',[runId]);
    const current=(await engine.claim(runId,randomUUID(),'generation'))!;
    expect(current.attempt).toBe(2);
    expect((await a.post(native+'cancel',{threadId,runId})).statusCode).toBe(200);
    expect((await root.query('SELECT state FROM tasks WHERE id=$1',[runId])).rows[0].state).toBe('cancel_requested');
    expect(await a.remove(threadId)).toMatchObject({statusCode:202});
    await sweep(threadId);
    expect((await root.query('SELECT state FROM tasks WHERE id=$1',[runId])).rows[0].state).toBe('cancelled');
    expect((await root.query('SELECT state,finished_at,error_code FROM task_attempts WHERE task_id=$1 ORDER BY attempt_no',[runId])).rows)
      .toEqual([{state:'failed',finished_at:expect.any(Date),error_code:'FIXTURE_PRE_DISPATCH_FAILURE'},
        {state:'abandoned',finished_at:expect.any(Date),error_code:null}]);
    expect(await engine.finish(current,'late-reply',1)).toBe(false);
    expect((await root.query("SELECT count(*)::int n FROM task_events WHERE task_id=$1 AND state='cancelled'",[runId])).rows[0].n).toBe(1);
    expect((await root.query("SELECT count(*)::int n FROM task_outbox WHERE task_id=$1 AND status IN ('pending','delivering')",[runId])).rows[0].n).toBe(0);
  });

  it('checks image bytes outside the claim transaction and fences a changed object version',async()=>{
    const a=await account(), threadId=randomUUID(), runId=randomUUID();
    const bytes=Buffer.from('89504e470d0a1a0a0000000d49484452','hex');
    const image=await resource(a.user,'image/png',bytes);
    const payload={threadId,runId,prompt:'Read this image',attachments:[{resourceId:image}]};
    const url='/internal/v1/chat/agent-turns/submit';
    let started!:()=>void, resume!:()=>void;
    const entered=new Promise<void>(resolve=>{started=resolve;});
    const gate=new Promise<void>(resolve=>{resume=resolve;});
    const read=vi.mocked(AliyunOssStorageAdapter.prototype.read);
    const original=read.getMockImplementation()!;
    read.mockImplementationOnce(async()=>{started();await gate;return Readable.from([bytes.subarray(0,12)]);});
    const pending=a.post(url,payload);
    try {
      await entered;
      // If the cloud read holds the account/resource locks, these writes time out.
      await transaction(root,async tx=>{
        await tx.query("SET LOCAL lock_timeout='500ms'");
        await tx.query('UPDATE users SET storage_used_bytes=storage_used_bytes WHERE id=$1',[a.user]);
        await tx.query("UPDATE resources SET object_version='oss-version:changed' WHERE resource_id=$1",[image]);
      });
      resume();
      const rejected=await pending;
      expect(rejected.statusCode,rejected.body).toBe(409);
      expect((await root.query('SELECT 1 FROM chat_turns WHERE run_id=$1',[runId])).rowCount).toBe(0);
      await root.query('UPDATE resources SET object_version=$2 WHERE resource_id=$1',[image,'oss-version:'+image]);
      const accepted=await a.post(url,payload);
      expect(accepted.statusCode,accepted.body).toBe(202);
      // Replaying an accepted turn must remain available during an OSS outage.
      read.mockRejectedValueOnce(new Error('FIXTURE_OSS_UNAVAILABLE'));
      const replay=await a.post(url,payload);
      expect(replay.statusCode,replay.body).toBe(202);
      expect(replay.json().data.runId).toBe(runId);
    } finally {
      resume();
      await pending;
      read.mockReset().mockImplementation(original);
    }
  });
});
