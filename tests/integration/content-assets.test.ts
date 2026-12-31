import { ProviderClient } from '../../src/integrations/data-providers/request.js';
import { createTestTaskEngine } from '../support/task-engine.js';
import { RecordingOutlineJobs, OutlineError } from '../../src/modules/funasr/recording-outline.js';
import { AgentOutlineProvider } from '../../src/modules/funasr/outline-provider.js';
import { AiTemplateAgentClient } from '../../src/modules/ai-templates/agent-client.js';
import { LinkExtractionJobs } from '../../src/modules/content-assets/link-import.js';
import { AssetTemplateImages, type ModelContentPart } from '../../src/modules/ai-templates/asset-images.js';
import {LinkError,LinkExtractor} from '../../src/lib/link-extraction/index.js';
import { JustOneApiAdapter } from '../../src/integrations/justone-api.js';
import {beforeAll,afterAll,describe,it,expect,vi} from 'vitest';
import {randomUUID} from 'node:crypto';
import {buildApiServer} from '../../src/apps/api-server.js';
import {insertFixtureUser,insertFixtureSession,testJwtEnv} from './jwt-fixture.js';
import { fixtureScopeHeaders } from './jwt-fixture.js';
import {loadTestConfig as loadConfig} from '../sms-fixture.js';
import {createDependencies,poolFor} from '../../src/plugins/dependencies.js';
import {migrate} from '../../src/db/migrate.js';
import {ContentAssetService} from '../../src/modules/content-assets/service.js';
import {createServer} from 'node:http';
import {once} from 'node:events';
import {mkdtemp,rm,writeFile} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {StorageService} from '../../src/modules/storage/service.js';
import {TemporaryUploadCleaner} from '../../src/modules/storage/temporary-upload-cleaner.js';
import {mockOssUploadConfig,MockOssStorageAdapter} from '../support/oss-upload.js';
type GraphEdge={source:string;target:string;relationType:string;evidence?:{sharedTags?:Array<{tagName:string}>}};const edgeList=(graph:{edges:readonly unknown[]})=>graph.edges as GraphEdge[];
const migrationUrl=process.env.TEST_DATABASE_MIGRATION_URL;if(!migrationUrl)throw new Error('TEST_DB_REQUIRED');
const root=poolFor(loadConfig('migrate',{...process.env,APP_ENV:'test',DATABASE_URL:migrationUrl}));const cfg=loadConfig('api-server',{...process.env,...testJwtEnv,APP_ENV:'test',LOG_LEVEL:'silent',APP_TOKEN_SECRET:'asset-test-'.repeat(8),APP_PUBLIC_BASE_URL:'http://contentAssets.test',DATABASE_URL:process.env.TEST_DATABASE_API_URL});const pool=poolFor(cfg),worker=poolFor({...cfg,role:'worker',databaseUrl:process.env.TEST_DATABASE_WORKER_URL!});const contentAssets=new ContentAssetService(pool,cfg.appTokenSecret!,cfg);const engine=createTestTaskEngine(worker);
async function fixture(){
 const userId=await insertFixtureUser(root),sessionId=randomUUID(),workspaceId=randomUUID();
 const bearer=await insertFixtureSession(root,userId,sessionId,'fixture-fixture');
 await root.query("INSERT INTO workspaces(id,user_id,display_name,is_default,bootstrap_receipt_id) VALUES($1,$2,'fixture',true,$3)",[workspaceId,userId,randomUUID()]);
 return {userId,workspaceId,bearer,scope:{userId,sessionId,traceId:randomUUID()}};
}
async function makeContentAsset(u:Awaited<ReturnType<typeof fixture>>){return contentAssets.createContentAsset(u.scope,{sourceKind:'home_upload',title:'素材',parts:{raw:'正文 alpha'}},randomUUID());}
describe('P06 personal contentAssets, revisions and search',()=>{beforeAll(()=>migrate(loadConfig('migrate',{...process.env,APP_ENV:'test',DATABASE_URL:migrationUrl})));afterAll(async()=>{await Promise.all([pool.end(),root.end(),worker.end()]);});
 it('aggregates active assets by account, local creation date and source without pagination', async () => {
  const a = await fixture(), b = await fixture();
  const api = await buildApiServer({ config: cfg, dependencies: createDependencies(cfg) });
  const read = (bearer: string, payload: object) => api.inject({
   method:'POST', url:'/internal/v1/content-assets/activity', headers:fixtureScopeHeaders(bearer), payload,
  });
  try {
   const zone = 'America/New_York';
   await root.query('UPDATE users SET time_zone=$1 WHERE id=$2',[zone,a.userId]);
   const {rows:[window]} = await root.query<{day:string;offset:number}>(`
    SELECT day::text AS day, (now() AT TIME ZONE $1)::date-day-1 AS "offset"
    FROM (SELECT (now() AT TIME ZONE $1)::date-i AS day FROM generate_series(1,62) i) dates
    ORDER BY abs(extract(epoch FROM ((day+1)::timestamp AT TIME ZONE $1) -
      (day::timestamp AT TIME ZONE $1))-86400) DESC, day DESC LIMIT 1`, [zone]);
   const {day, offset} = window!;
   const add = (owner:string, kind:string, source:string, n:number, at:string, state='active', preset=false) =>
    root.query(`INSERT INTO content_assets(content_asset_id,user_id,title,content_asset_revision_id,etag,
     asset_kind,source_kind,created_at,state,default_asset_unedited,processing_status)
     SELECT gen_random_uuid(),$1,'private',gen_random_uuid(),'etag',$2,$3,
       ($4::date + $5::interval) AT TIME ZONE $6,$7,$8,'processing' FROM generate_series(1,$9::int)`,
     [owner,kind,source,day,at,zone,state,preset,n]);
   await add(a.userId,'audio','recorder_card',23,'0 hours');
   await add(a.userId,'audio','home_upload',1,'23 hours 59 minutes');
   await add(a.userId,'creative','ai_chat',2,'12 hours');
   await add(a.userId,'audio','home',2,'12 hours');
   await add(a.userId,'creative','manual',3,'12 hours');
   await add(a.userId,'creative','free_create',1,'12 hours','deleted');
   await add(a.userId,'creative','home_upload',1,'12 hours','active',true);
   await add(a.userId,'audio','home_upload',1,'-1 microsecond');
   await add(a.userId,'audio','home_upload',1,'1 day');
   await add(b.userId,'audio','home_upload',1,'12 hours');
   const request = {days:1,offsetDays:offset};
   const res = await read(a.bearer,request);
   expect(res.statusCode,res.body).toBe(200);
   expect(res.json().data).toEqual({
    fromDate:day, toDateExclusive:new Date(Date.parse(day)+86400000).toISOString().slice(0,10),
    timeZone:zone, asOf:expect.any(String), complete:true,
    rows:[
     {date:day,assetKind:'audio',sourceKind:'home_upload',count:1},
     {date:day,assetKind:'audio',sourceKind:'recorder_card',count:23},
     {date:day,assetKind:'creative',sourceKind:'ai_chat',count:2},
    ],
   });
   expect((await read(b.bearer,{days:1})).json().data.rows).toEqual([]);
   await root.query("UPDATE content_assets SET state='active' WHERE user_id=$1 AND state='deleted'",[a.userId]);
   expect((await read(a.bearer,request)).json().data.rows.at(-1)).toMatchObject({sourceKind:'free_create',count:1});
   await root.query('UPDATE user_sessions SET revoked_at=now() WHERE id=$1',[a.scope.sessionId]);
   expect((await read(a.bearer,request)).statusCode).toBe(401);
  } finally { await api.close(); }
 });
 it('reads only the current raw prefix of an authorized asset, counting Unicode code points', async () => {
  const account = await fixture(), other = await fixture();
  const asset = await contentAssets.createContentAsset(account.scope, {sourceKind:'home_upload',
   assetKind: 'creative', title: '退货规则', parts: { raw: '📦'.repeat(50_000) + '\n请保存运单', outline: '不作为聊天正文的纲要' },
  }, randomUUID());
  const api = await buildApiServer({ config: cfg, dependencies: createDependencies(cfg) });
  const url = '/internal/v1/content-assets/read';
  const read = (bearer: string, payload: Record<string, unknown>) => api.inject({
   method: 'POST', url, headers: fixtureScopeHeaders(bearer), payload: { contentAssetId: asset.contentAssetId, ...payload },
  });
  try {
   expect((await read(other.bearer, {})).statusCode).toBe(404);
   const pending = await contentAssets.createContentAsset(account.scope, {sourceKind:'home_upload',
    assetKind: 'file', title: '待提取文档', parts: {},
   }, randomUUID());
   const unavailable = await read(account.bearer, { contentAssetId: pending.contentAssetId });
   expect(unavailable.statusCode, unavailable.body).toBe(409);
   expect(unavailable.json().error.code).toBe('CONTENT_ASSET_BODY_UNAVAILABLE');
   const first = await read(account.bearer, {});
   expect(first.statusCode, first.body).toBe(200);
   const receipt = first.json().data;
   expect(receipt).toMatchObject({ title: '退货规则', totalChars: 50_006, truncated: true, text: '📦'.repeat(50_000) });
   expect((await read(account.bearer, { offset: 50_000 })).statusCode).toBe(400);
   const outlineRun = randomUUID();
   const outline = '保留运单作为退货凭证。';
   await root.query(`INSERT INTO ai_template_runs(id,user_id,scene_key,item_key,template_version,content_asset_id,source_revision,
    idempotency_key,request_hash,state,result_text,trace_id,deadline_at,finished_at)
    VALUES($1,$2,'content_asset_outline','general',1,$3,$4,$1::uuid::text,'fixture','succeeded',$5,'test',now(),now())`,
    [outlineRun,account.userId,asset.contentAssetId,receipt.partRevisionId,outline]);
   const selected = await contentAssets.selectOutline(account.scope, asset.contentAssetId, outlineRun, asset.etag, randomUUID());
   const overview = await read(account.bearer, {});
   expect(overview.statusCode, overview.body).toBe(200);
   expect(overview.json().data.text).toBe(receipt.text);
   await contentAssets.updateContentAsset(account.scope, asset.contentAssetId, { parts: { raw: '新版本' } }, selected.etag, randomUUID());
   const revised = await read(account.bearer, {});
   expect(revised.statusCode, revised.body).toBe(200);
   expect(revised.json().data).toMatchObject({ text: '新版本', totalChars: 3, truncated: false });
   expect(revised.json().data.partRevisionId).not.toBe(receipt.partRevisionId);
  } finally {
   await api.close();
  }
 });
it('accepts once, returns the current asset and fences duplicate delivery and cross-user reads',async()=>{
 const f=await fixture(), other=await fixture();
 const raw='A ![](<https://cdn.example/cover>) B';
 const resolve=vi.fn(async (_platform: unknown, url:string)=>{
  if(url.endsWith('/paid')) throw new LinkError('LINK_PAID_CONTENT');
  if(url.endsWith('/video')) return {title:'video',nodes:[{kind:'media' as const,id:'p1',format:'video' as const,url:'https://media.example/public.mp4'}]};
  return {title:'article',nodes:[{kind:'markdown' as const,value:raw}]};
 });
 const jobs=new LinkExtractionJobs(new ContentAssetService(worker,'',cfg),new LinkExtractor({resolve}));
 const api=await buildApiServer({config:cfg});
 const path='/api/v1/link-extractions', origin='https://mp.weixin.qq.com/s';
 const headers=fixtureScopeHeaders(f.bearer);
 const post=(url:string,key:string=randomUUID())=>api.inject({method:'POST',url:path,headers:{...headers,'x-idempotency-key':key},payload:{url,sourceKind:'external_world'}});
 const get=(id:string,h=headers)=>api.inject({url:path+'/'+id,headers:h});
 const run=async(id:string)=>{
  const attempt=await engine.claim(id,randomUUID());
  expect(attempt).toBeTruthy();
  await jobs.execute(attempt!,engine);
  expect(await engine.claim(id,randomUUID())).toBeNull();
 };
 try {
  expect((await api.inject({method:'POST',url:path,payload:{url:origin,sourceKind:'home_upload'}})).statusCode).toBe(401);
  expect((await post('https://unknown.example')).statusCode).toBe(400);
  const key=randomUUID(),[first,again]=await Promise.all([post(origin,key),post(origin,key)]);
  expect(first.statusCode,first.body).toBe(202);
  expect(again.json().data).toEqual(first.json().data);
  const {taskId}=first.json().data;
  expect((await get(taskId)).json().data).toEqual({taskId,state:'queued'});
  const input = await root.query('SELECT body FROM task_inputs WHERE id=(SELECT input_id FROM tasks WHERE id=$1)',[taskId]);
  expect(JSON.parse(input.rows[0].body.split('\n')[0])).toMatchObject({sourceKind:'external_world'});
  expect((await post(origin+'/other',key)).statusCode).toBe(409);
  expect((await get(taskId,fixtureScopeHeaders(other.bearer))).statusCode).toBe(404);
  expect(resolve).not.toHaveBeenCalled();
  for(const [suffix,code] of [['paid','LINK_PAID_CONTENT'],['video','LINK_ASR_UNAVAILABLE']]){
   const id=(await post(origin+'/'+suffix)).json().data.taskId;
   await run(id);
   expect((await get(id)).json().data).toMatchObject({state:'failed',error:{code,retryable:false}});
  }
  await run(taskId);
  const {result,state}=(await get(taskId)).json().data;
  expect(state).toBe('succeeded');
  expect(result).toMatchObject({markdown:raw,title:'article',platform:'wechat',contentType:'article'});
  const tags=await contentAssets.contentAssetTags(f.scope,result.contentAssetId);
  expect(tags.extraction).toBeNull();
  const asset=await contentAssets.getContentAsset(f.scope,result.contentAssetId);
  expect(asset.sourceKind).toBe('external_world');
  expect(asset.parts.raw?.contentMarkdown).toBe(raw);
  const edited=await contentAssets.updateContentAsset(f.scope,result.contentAssetId,{title:'新标题',parts:{raw:raw+' edited'}},asset.etag,randomUUID());
  expect((await get(taskId)).json().data.result).toEqual({...result,title:'新标题',markdown:raw+' edited'});
  const detailUrl='/api/v1/content-assets/'+result.contentAssetId;
  const detail=await api.inject({url:detailUrl,headers});
  expect(detail.statusCode,detail.body).toBe(200);
  expect(detail.json().data).toMatchObject({title:'新标题',subtitle:'article',
   iconUrl:expect.stringMatching(/^https:\/\/res\.wx\.qq\.com\//u),content:{sourceUrl:origin}});
  expect(detail.json().data).not.toHaveProperty('linkPlatform');
  expect((await api.inject({url:detailUrl,headers:fixtureScopeHeaders(other.bearer)})).statusCode).toBe(404);
  const list=async (h=headers)=>{
   const response=await api.inject({url:'/api/v1/content-assets',headers:h});
   expect(response.statusCode,response.body).toBe(200);
   return response.json().data.items;
  };
  const [listed]=await list();
  expect(listed).toMatchObject({contentAssetId:result.contentAssetId,title:'新标题',
   iconUrl:detail.json().data.iconUrl,subtitle:detail.json().data.subtitle});
  expect(listed).not.toHaveProperty('linkPlatform');
  const otherLink=await contentAssets.createContentAsset(other.scope,{sourceKind:'home_upload',title:'手动链接',assetKind:'link',
   sourceId:origin,parts:{raw:'另一账号的正文'}},randomUUID());
  expect(await list(fixtureScopeHeaders(other.bearer))).toMatchObject([
   {contentAssetId:otherLink.contentAssetId,iconUrl:listed.iconUrl,subtitle:null},
  ]);
  // Early imports recorded the channel before they began snapshotting the title.
  await root.query("UPDATE content_jobs SET outline_task_id=NULL WHERE task_id=$1",[taskId]);
  const legacyDetail=(await api.inject({url:detailUrl,headers})).json().data;
  expect(legacyDetail.iconUrl).toBe(detail.json().data.iconUrl);
  expect(legacyDetail).not.toHaveProperty('subtitle');
  // The direct fixture edit simulates old data without advancing the account cursor.
  // A targeted card read sees it immediately, and the default page sees it after expiry.
  const legacyCard = [{contentAssetId:result.contentAssetId,iconUrl:legacyDetail.iconUrl,subtitle:null}];
  const refreshed = await api.inject({url:'/api/v1/content-assets',headers,query:{contentAssetId:result.contentAssetId}});
  expect(refreshed.json().data.items).toMatchObject(legacyCard);
  const afterExpiry = performance.now() + 3100;
  const clock = vi.spyOn(performance, 'now').mockReturnValue(afterExpiry);
  try { expect(await list()).toMatchObject(legacyCard); } finally { clock.mockRestore(); }
  expect((await get(taskId,fixtureScopeHeaders(other.bearer))).statusCode).toBe(404);
  expect((await post(origin,key)).json().data).toEqual({taskId});
  expect((await pool.query('SELECT count(*)::int n FROM content_assets WHERE user_id=$1',[f.userId])).rows[0].n).toBe(1);
  await contentAssets.deleteContentAsset(f.scope,result.contentAssetId,edited.etag,randomUUID());
  expect((await get(taskId)).statusCode).toBe(404);
 } finally {await api.close();}
});
it('uses the original URL to recover a channel icon for links saved without import metadata',async()=>{
 const f=await fixture(),api=await buildApiServer({config:cfg});
 try {
  for(const [sourceId,hasIcon] of [
   ['https://xhslink.com/a/example',true],
   ['https://xhslink.com.example.org/a/example',false],
  ] as const){
   const link=await contentAssets.createContentAsset(f.scope,{title:'自己的标题',assetKind:'link',sourceKind:'home_upload',
    sourceId,parts:{raw:'正文'}},randomUUID());
   const response=await api.inject({url:'/api/v1/content-assets/'+link.contentAssetId,headers:fixtureScopeHeaders(f.bearer)});
   expect(response.statusCode,response.body).toBe(200);
   const data=response.json().data;
   expect(data.content.sourceUrl).toBe(sourceId);
   expect(data).not.toHaveProperty('subtitle');
   if(hasIcon) expect(new URL(data.iconUrl).hostname).toBe('picasso-static.xiaohongshu.com');
   else expect(data).not.toHaveProperty('iconUrl');
   const list=await api.inject({url:'/api/v1/content-assets',headers:fixtureScopeHeaders(f.bearer)});
   expect(list.statusCode,list.body).toBe(200);
   expect(list.json().data.items).toContainEqual(expect.objectContaining({
    contentAssetId:link.contentAssetId,iconUrl:data.iconUrl??null,subtitle:null,
   }));
  }
 } finally {await api.close();}
});
it.each(['default','custom','retry','edit','legacy'])('generates the link outline independently: %s',async mode=>{
 const f=await fixture();
 const assets=new ContentAssetService(worker,'',cfg);
 const url='https://mp.weixin.qq.com/s/abc', raw='第一句。第二句。第三句。';
 const resolve=vi.fn(async()=>({title:'文章',nodes:[{kind:'markdown' as const,value:raw}]}));
 const extract=new LinkExtractionJobs(assets,new LinkExtractor({resolve}));
 const api=await buildApiServer({config:cfg});
 const headers=fixtureScopeHeaders(f.bearer), key=randomUUID(), instruction='请提取开头两句';
 const path='/api/v1/link-extractions';
 const post=(thoughts?:string)=>api.inject({method:'POST',url:path,headers:{...headers,'x-idempotency-key':key},payload:{url,thoughts,sourceKind:'daily_topic'}});
 const get=async(id:string)=>(await api.inject({url:path+'/'+id,headers})).json().data;
 const generate=vi.fn(async()=> '第一句。第二句。');
 const executor=new RecordingOutlineJobs(worker,{generate},assets);
 const runner=createTestTaskEngine(worker, 15000, { outline: executor, links: extract });
 const claim=(id:string)=>vi.waitFor(async()=>{
  const attempt=await runner.claim(id,randomUUID());
  expect(attempt).not.toBeNull();
  return attempt!;
 },{interval:20});
 try {
  const custom=mode==='custom'||mode==='retry';
  const receipt=await post(custom?' '+instruction+' ':'  ');
  expect(receipt.statusCode,receipt.body).toBe(202);
  const {taskId}=receipt.json().data;
  expect((await post(custom?instruction:undefined)).json().data.taskId).toBe(taskId);
  expect((await post('其他要求')).statusCode).toBe(409);
  expect((await post('测'.repeat(1001))).statusCode).toBe(400);
  if(mode==='legacy') await root.query('UPDATE task_inputs SET body=$2 WHERE id=(SELECT input_id FROM tasks WHERE id=$1)',[taskId,f.scope.sessionId+'\n'+url]);
  await runner.execute(await claim(taskId));
  const {result}=await get(taskId);
  expect(result.outline.state).toBe('queued');
  expect(result.markdown).toBe(raw);
  const outlineId=result.outline.taskId;
  const assetUrl='/api/v1/content-assets/'+result.contentAssetId;
  const readOutline=async()=> (await api.inject({url:assetUrl+'/parts/outline',headers})).json().data;
  const detail=(await api.inject({url:assetUrl,headers})).json().data;
  expect(detail).toMatchObject({contentStatus:'ready',content:{text:raw}});
  expect(await readOutline()).toMatchObject({status:'processing',taskId:outlineId,contentMarkdown:''});
  const attempt=await claim(outlineId);
  if(mode==='legacy'){
   await root.query('UPDATE user_sessions SET revoked_at=now() WHERE id=$1',[f.scope.sessionId]);
   await runner.execute(attempt);
   expect(generate).toHaveBeenCalledTimes(1);
   expect((await api.inject({url:assetUrl,headers})).statusCode).toBe(401);
   await root.query('UPDATE user_sessions SET revoked_at=NULL WHERE id=$1',[f.scope.sessionId]);
  }else if(mode==='retry'){
   generate.mockRejectedValueOnce(new OutlineError('RECORDING_OUTLINE_PROVIDER_REJECTED'));
   const code='LINK_OUTLINE_PROVIDER_REJECTED';
   await expect(runner.execute(attempt)).rejects.toMatchObject({code});
   // Exhaust the automatic budget to exercise the same manual-retry route used by the client.
   await root.query('UPDATE tasks SET max_attempts=attempt_no WHERE id=$1',[outlineId]);
   await runner.fail(attempt,code,true);
   expect(await readOutline()).toMatchObject({status:'failed',taskId:outlineId,error:{code,retryable:true}});
   expect((await get(taskId)).result).toMatchObject({markdown:raw,outline:{state:'failed',error:{retryable:true}}});
   const retry=await api.inject({method:'POST',url:'/api/v1/tasks/'+outlineId+'/retry',headers:{...headers,'x-idempotency-key':randomUUID()},payload:{stage:'runtime'}});
   expect(retry.statusCode,retry.body).toBe(200);
   await runner.execute(await claim(outlineId));
  }else if(mode==='edit'){
   generate.mockImplementationOnce(async()=>{
    const asset=await contentAssets.getContentAsset(f.scope,result.contentAssetId);
    await contentAssets.updateContentAsset(f.scope,result.contentAssetId,{parts:{outline:'用户已编辑'}},asset.etag,randomUUID());
    return '旧的自动纲要';
   });
   await runner.execute(attempt);
   const edited=await contentAssets.getContentAsset(f.scope,result.contentAssetId);
   expect(edited.parts.outline!.contentMarkdown).toBe('用户已编辑');
   expect(edited.outlineSelection).toBeNull();
   expect(await readOutline()).toMatchObject({status:'ready',contentMarkdown:'用户已编辑',taskId:null});
   expect((await get(taskId)).result.outline).toMatchObject({state:'succeeded',markdown:'旧的自动纲要'});
   const history=await api.inject({url:'/api/v1/content-assets/'+result.contentAssetId+'/ai-outline-results',headers});
   expect(history.json().data.items).toMatchObject([{runId:outlineId,itemKey:'smart_outline'}]);
   return;
  }else await runner.execute(attempt);
  expect(resolve).toHaveBeenCalledTimes(1);
  expect(generate).toHaveBeenCalledWith(outlineId,{text:'标题：文章\n\n'+raw,prompt:custom?expect.stringContaining(instruction):expect.stringContaining('按该类材料最合适的结构')},expect.any(AbortSignal),expect.objectContaining({sessionId:f.scope.sessionId,authMethod:'bearer'}));
  expect((await get(taskId)).result).toMatchObject({markdown:raw,outline:{state:'succeeded',markdown:'第一句。第二句。'}});
  const saved=await contentAssets.getContentAsset(f.scope,result.contentAssetId);
  expect(saved.parts.outline!.contentMarkdown).toBe('第一句。第二句。');
  expect(saved.outlineSelection).toMatchObject({runId:outlineId,itemKey:'smart_outline',sourceRevision:saved.parts.raw!.partRevisionId});
  expect((await root.query('SELECT source_revision FROM ai_template_runs WHERE id=$1',[outlineId])).rows[0].source_revision).toBe(saved.parts.raw!.partRevisionId);
 }finally{await api.close();}
});
it.each(['images','many','retry','caption','badImage','badHost'] as const)('summarizes imported Xiaohongshu image notes in one model request (%s)',async mode=>{
 const f=await fixture();
 const directory=await mkdtemp(join(tmpdir(),'link-images-test-'));
 const blobs=new MockOssStorageAdapter(directory);
 const uploads=vi.spyOn(blobs,'putFile');
 const images=['z','a','y','b','x','c','w','d','v'].slice(0,mode==='many'?9:3).map(name=>`https://sns-img.xhscdn.com/${name}.png`);
 if(mode==='badHost')images[1]='https://127.0.0.1/a.png';
 const desc=mode==='caption'?'有可读正文。 #旅行[话题]#':'';
 const automaticInputs:{runId:string;images:string[];text:string}[]=[];
 const manualInputs:{images:string[];text:string}[]=[];
 const errors:string[]=[];
 const upstream=createServer(async (request,response)=>{
  try {
   expect(request.url).toBe('/internal/v1/ai-template-runs');
   expect(request.headers['x-huahuo-user-id']).toBe(f.userId);
   expect(request.headers['x-huahuo-session-id']).toBe(f.scope.sessionId);
   const chunks:Buffer[]=[];
   for await(const chunk of request)chunks.push(Buffer.from(chunk));
   const input=JSON.parse(Buffer.concat(chunks).toString()) as {text?:string;content?:ModelContentPart[]};
   const content=input.content??[];
   const seen:string[]=[];
   for(const part of content){
    if(part.type!=='image')continue;
    expect(part.mimeType).toBe('image/png');
    const signed=new URL(part.imageUrl);
    expect(signed.hostname).toBe('fixture-assets.oss-cn-beijing.aliyuncs.com');
    expect(signed.searchParams.has('x-oss-signature')).toBe(true);
    const key=signed.pathname.split('/').at(-1)!;
    const bytes:Buffer[]=[];
    for await(const chunk of await blobs.read(key))bytes.push(Buffer.from(chunk));
    seen.push(Buffer.concat(bytes).subarray(16).toString());
    expect((await blobs.head(key)).uploadSessionId).toBe(key);
   }
   const text=input.text??content.filter(part=>part.type==='text').map(part=>part.text).join('');
   const runId=request.headers['x-idempotency-key'];
   if(typeof runId==='string'){
    automaticInputs.push({runId,images:seen,text});
    if(mode==='retry'&&automaticInputs.length===1){response.writeHead(429).end();return;}
    response.writeHead(200,{'content-type':'application/json'}).end(JSON.stringify({text:'基于整组图片的纲要'}));
   }else{
    manualInputs.push({images:seen,text});
    response.writeHead(200,{'content-type':'application/json'}).end(JSON.stringify({text:'手动生成的纲要'}));
   }
  }catch(error){errors.push(String(error));response.writeHead(500).end();}
 });
 upstream.listen(0,'127.0.0.1');
 await once(upstream,'listening');
 const address=upstream.address();
 if(!address||typeof address==='string')throw new Error('LINK_IMAGE_TEST_LISTENER_MISSING');
 const workerConfig=mockOssUploadConfig({...cfg,role:'worker',queuePrefix:'link-image-'+randomUUID(),
  agentBaseUrl:'http://127.0.0.1:'+address.port});
 const storage=new StorageService(worker,workerConfig,blobs);
 const assetService=new ContentAssetService(worker,'',workerConfig);
 const download=vi.fn(async (url:string,file:string)=>{
  const header=mode==='badImage'&&download.mock.calls.length===2?'3c68746d6c3e':'89504e470d0a1a0a0000000d49484452';
  await writeFile(file,Buffer.concat([Buffer.from(header,'hex'),Buffer.from(url)]));
 });
 const api=await buildApiServer({config:{...cfg,agentBaseUrl:workerConfig.agentBaseUrl},templateImages:new AssetTemplateImages(storage,false,download)});
 const noteId='1234567890abcdef12345678', url='https://www.xiaohongshu.com/explore/'+noteId;
 const metadata=vi.fn<typeof fetch>(async()=>Response.json({code:0,data:[{note_list:[{id:noteId,title:'小红书笔记',type:'normal',desc,
  images_list:images.map(url=>({url}))}]}]}));
 const linkJobs=new LinkExtractionJobs(assetService,new LinkExtractor(new JustOneApiAdapter(new ProviderClient('justone','fixture',metadata))));
 const provider=new AgentOutlineProvider(new AiTemplateAgentClient(workerConfig.agentBaseUrl,fetch,new AssetTemplateImages(storage,true,download)));
 const outline=new RecordingOutlineJobs(worker,provider,assetService);
 const runner=createTestTaskEngine(worker, 15000, { outline, links: linkJobs });
 const claim=async(id:string)=>{
  const attempt=await runner.claim(id,randomUUID());
  expect(attempt).toBeTruthy();
  return attempt!;
 };
 const headers=fixtureScopeHeaders(f.bearer), path='/api/v1/link-extractions';
 try {
  const receipt=await api.inject({method:'POST',url:path,headers:{...headers,'x-idempotency-key':randomUUID()},payload:{url,sourceKind:'external_world'}});
  expect(receipt.statusCode,receipt.body).toBe(202);
  const {taskId}=receipt.json().data;
  await runner.execute(await claim(taskId));
  const get=async()=>(await api.inject({url:path+'/'+taskId,headers})).json().data.result;
  const result=await get(), outlineId=result.outline.taskId;
  const imported=await contentAssets.getContentAsset(f.scope,result.contentAssetId);
  const rawRevision=imported.parts.raw!.partRevisionId;
  const generateManually=(sourceRevision:string)=>api.inject({
   method:'POST',url:'/api/v1/ai-template-runs',headers:{...headers,'x-idempotency-key':randomUUID()},
   payload:{sceneKey:'content_asset_outline',itemKey:'smart_outline',input:{contentAssetId:result.contentAssetId,sourceRevision}},
  });
  expect(result.outline.state).toBe('queued');
  expect(download).not.toHaveBeenCalled();
  const attempt=await claim(outlineId);
  if(mode==='badImage'||mode==='badHost'){
   const code=mode==='badImage'?'AI_TEMPLATE_IMAGE_FORMAT_UNSUPPORTED':'AI_TEMPLATE_IMAGE_SOURCE_UNSUPPORTED';
   await expect(runner.execute(attempt)).rejects.toMatchObject({code});
   await runner.fail(attempt,code,false);
   expect(await get()).toMatchObject({markdown:result.markdown,outline:{state:'failed',error:{code}}});
   expect(download).toHaveBeenCalledTimes(mode==='badImage'?2:0);
   expect(automaticInputs).toEqual([]);
  }else{
   if(mode==='retry'){
    await expect(runner.execute(attempt)).rejects.toMatchObject({code:'LINK_OUTLINE_PROVIDER_REJECTED'});
    await root.query('UPDATE tasks SET max_attempts=attempt_no WHERE id=$1',[outlineId]);
    await runner.fail(attempt,'LINK_OUTLINE_PROVIDER_REJECTED',true);
    const retry=await api.inject({method:'POST',url:'/api/v1/tasks/'+outlineId+'/retry',headers:{...headers,'x-idempotency-key':randomUUID()},payload:{stage:'runtime'}});
    expect(retry.statusCode,retry.body).toBe(200);
    await runner.execute(await claim(outlineId));
   }else await runner.execute(attempt);
   expect(automaticInputs).toHaveLength(mode==='retry'?2:1);
   for(const input of automaticInputs){
    expect(input).toMatchObject({runId:outlineId,images});
    expect(input.text).toContain('标题：小红书笔记');
    if(desc)expect(input.text).toContain('有可读正文。');
    expect(input.text).not.toContain('xhscdn.com');
   }
   expect(await get()).toMatchObject({markdown:result.markdown,outline:{state:'succeeded',markdown:'基于整组图片的纲要'}});
   const saved=await contentAssets.getContentAsset(f.scope,result.contentAssetId);
   expect(saved.outlineSelection).toMatchObject({itemKey:'smart_outline',runId:outlineId});
   const manual=await generateManually(rawRevision);
   expect(manual.statusCode,manual.body).toBe(200);
   expect(manual.json().data.result).toMatchObject({sourceRevision:rawRevision,outlineMarkdown:'手动生成的纲要'});
   expect(manualInputs).toEqual([{images,text:automaticInputs[0]!.text}]);
   expect(download.mock.calls.map(call=>call[0])).toEqual(Array.from({length:mode==='retry'?3:2},()=>images).flat());
   const edited=await contentAssets.updateContentAsset(f.scope,result.contentAssetId,{parts:{raw:'人工补充的新正文'}},saved.etag,randomUUID());
   expect((await generateManually(rawRevision)).statusCode).toBe(409);
   expect((await generateManually(edited.parts.raw!.partRevisionId)).statusCode).toBe(200);
   expect(manualInputs.at(-1)).toEqual({images:[],text:'标题：小红书笔记\n\n人工补充的新正文'});
  }
  expect(errors).toEqual([]);
  const stagedIds=uploads.mock.calls.map(call=>call[0]);
  const receipts = await Promise.all(stagedIds.map(id=>storage.uploads.get(id)));
  expect(receipts.map(receipt=>receipt?.status)).toEqual(stagedIds.map(()=>'cancelled'));
  await vi.waitFor(async () => {
   expect(await storage.uploads.due()).toEqual(expect.arrayContaining(stagedIds));
  }, { timeout: 2000 });
  const cleaner=new TemporaryUploadCleaner(worker,blobs,storage.uploads,workerConfig);
  expect(await cleaner.sweep()).toMatchObject({removed:stagedIds.length,failures:[]});
 }finally{
  await api.close();await storage.close();
  await new Promise<void>(resolve=>upstream.close(()=>resolve()));
  await rm(directory,{recursive:true,force:true});
 }
},15000);
it('saves assets and schedules indexes without creating tag jobs',async()=>{
 const u=await fixture(),settings:typeof cfg={...cfg,kb:{...cfg.kb,contentAssetEnabled:true},rag:{...cfg.rag,providerMode:'mock'}};
 const service=new ContentAssetService(pool,cfg.appTokenSecret!,settings);
 const created=await service.createContentAsset(u.scope,{sourceKind:'home_upload',title:'original',parts:{raw:'first body'}},randomUUID());
 const edited=await service.updateContentAsset(u.scope,created.contentAssetId,{parts:{raw:'second body'}},created.etag,randomUUID());
 let current=await service.updateContentAsset(u.scope,created.contentAssetId,{title:'renamed'},edited.etag,randomUUID());
 expect(current).toMatchObject({title:'renamed',parts:{raw:{contentMarkdown:'second body'}}});
 expect((await root.query('SELECT count(*)::int n FROM content_jobs WHERE content_asset_id=$1',[created.contentAssetId])).rows[0].n).toBe(0);
 expect((await root.query('SELECT count(*)::int n FROM kb_content_asset_hybrid_builds WHERE source_id=$1',[created.contentAssetId])).rows[0].n).toBe(2);
 expect((await root.query('SELECT kind FROM tasks WHERE user_id=$1 ORDER BY kind',[u.userId])).rows.map(t=>t.kind)).toEqual(['content-asset.initial-outline','kb.content-asset-index','kb.content-asset-index']);
 current=await service.updateContentAsset(u.scope,created.contentAssetId,{parts:{raw:'third body'}},current.etag,randomUUID());
 expect(current.parts.raw!.contentMarkdown).toBe('third body');
 expect((await root.query('SELECT count(*)::int n FROM content_jobs WHERE content_asset_id=$1',[created.contentAssetId])).rows[0].n).toBe(0);
 expect((await root.query('SELECT count(*)::int n FROM kb_content_asset_hybrid_builds WHERE source_id=$1',[created.contentAssetId])).rows[0].n).toBe(3);
 expect((await root.query('SELECT change_type FROM content_events WHERE user_id=$1 AND object_id=$2 ORDER BY cursor',[u.userId,created.contentAssetId])).rows.map(e=>e.change_type)).toEqual(['created','updated','updated','updated']);
});
it('settles a legacy tag job without changing existing labels',async()=>{
 const u=await fixture(),asset=await makeContentAsset(u),taskId=randomUUID();
 const manual=await contentAssets.addContentAssetTag(u.scope,asset.contentAssetId,'自定义',`"tags-${asset.contentAssetId}-0"`,randomUUID());
 await root.query(`INSERT INTO tasks(id,user_id,kind,queue,state,trace_id)
  VALUES($1,$2,'content-asset.tag-extract','indexing','queued','legacy-tag-fixture')`,[taskId,u.userId]);
 const attempt=await engine.claim(taskId,randomUUID());
 expect(attempt).not.toBeNull();
 expect(await engine.execute(attempt!)).toBe(true);
 expect((await root.query('SELECT state,error_code,retryable FROM tasks WHERE id=$1',[taskId])).rows[0])
  .toEqual({state:'failed',error_code:'TASK_KIND_UNSUPPORTED',retryable:false});
 expect(await contentAssets.contentAssetTags(u.scope,asset.contentAssetId)).toMatchObject({
  tags:manual.tags,tagEtag:manual.tagEtag,suggestions:[],extraction:null,
 });
});
it('validates folder, ContentAsset and tag relationship targets within the owning account',async()=>{
 const a=await fixture(),b=await fixture(),contentAssetA=await makeContentAsset(a),contentAssetB=await makeContentAsset(b);
 const foreignFolder=await contentAssets.createFolder(b.scope,{displayName:'foreign'},randomUUID());
 await expect(contentAssets.getContentAsset(a.scope,contentAssetB.contentAssetId)).rejects.toMatchObject({code:'CONTENT_ASSET_NOT_FOUND'});
 await expect(contentAssets.contentAssetTags(a.scope,contentAssetB.contentAssetId)).rejects.toMatchObject({code:'CONTENT_ASSET_NOT_FOUND'});
 expect((await contentAssets.listContentAssets(a.scope)).items.map(item=>item.contentAssetId)).toEqual([contentAssetA.contentAssetId]);
 await expect(contentAssets.createFolder(a.scope,{displayName:'missing parent',parentFolderId:randomUUID()},randomUUID())).rejects.toMatchObject({code:'PARENT_FOLDER_NOT_FOUND'});
 await expect(contentAssets.createContentAsset(a.scope,{sourceKind:'home_upload',title:'foreign folder',folderId:foreignFolder.folderId,parts:{raw:'body'}},randomUUID())).rejects.toMatchObject({code:'FOLDER_NOT_FOUND'});
 await expect(contentAssets.createContentAssetRelation(a.scope,contentAssetA.contentAssetId,{targetContentAssetId:contentAssetB.contentAssetId,relationType:'references',rationale:'foreign'},randomUUID())).rejects.toMatchObject({code:'CONTENT_ASSET_NOT_FOUND'});
 await expect(contentAssets.createContentAssetRelation(a.scope,contentAssetA.contentAssetId,{targetContentAssetId:randomUUID(),relationType:'references',rationale:'absent'},randomUUID())).rejects.toMatchObject({code:'CONTENT_ASSET_NOT_FOUND'});
 const tagsB=await contentAssets.addContentAssetTag(b.scope,contentAssetB.contentAssetId,'foreign label',`"tags-${contentAssetB.contentAssetId}-0"`,randomUUID());
 await expect(contentAssets.removeContentAssetTag(a.scope,contentAssetA.contentAssetId,tagsB.tags[0]!.tagId,`"tags-${contentAssetA.contentAssetId}-0"`,randomUUID())).rejects.toMatchObject({code:'TAG_NOT_FOUND'});
 expect((await root.query('SELECT count(*)::int n FROM content_asset_relations WHERE source_content_asset_id=$1',[contentAssetA.contentAssetId])).rows[0].n).toBe(0);
 expect((await contentAssets.contentAssetTags(b.scope,contentAssetB.contentAssetId)).tags).toHaveLength(1);
});
it('soft deletion preserves revisions, labels and explicit relationships for restoration',async()=>{
 const u=await fixture(),source=await makeContentAsset(u),target=await makeContentAsset(u);
 const tags=await contentAssets.addContentAssetTag(u.scope,source.contentAssetId,'retained',`"tags-${source.contentAssetId}-0"`,randomUUID());
 const relation=await contentAssets.createContentAssetRelation(u.scope,source.contentAssetId,{targetContentAssetId:target.contentAssetId,relationType:'references',rationale:'retain'},randomUUID());
 await contentAssets.deleteContentAsset(u.scope,source.contentAssetId,source.etag,randomUUID());
 expect((await root.query('SELECT count(*)::int n FROM content_asset_parts WHERE content_asset_id=$1',[source.contentAssetId])).rows[0].n).toBe(3);
 expect((await root.query('SELECT count(*)::int n FROM content_asset_tags WHERE content_asset_id=$1 AND tag_id=$2',[source.contentAssetId,tags.tags[0]!.tagId])).rows[0].n).toBe(1);
 expect((await root.query('SELECT count(*)::int n FROM content_asset_relations WHERE relation_id=$1',[relation.relationId])).rows[0].n).toBe(1);
 const deleted=await contentAssets.getContentAsset(u.scope,source.contentAssetId);
 await contentAssets.deleteContentAsset(u.scope,source.contentAssetId,deleted.etag,randomUUID(),true);
 expect((await contentAssets.getContentAsset(u.scope,source.contentAssetId)).parts.raw!.contentMarkdown).toBe('正文 alpha');
 expect((await contentAssets.contentAssetTags(u.scope,source.contentAssetId)).tags).toHaveLength(1);
});
it('folders enforce scope, duplicate names, cycles and ETags',async()=>{const u=await fixture();const f=await contentAssets.createFolder(u.scope,{displayName:'资料'},randomUUID());await expect(contentAssets.createFolder(u.scope,{displayName:'资料'},randomUUID())).rejects.toMatchObject({code:'FOLDER_NAME_CONFLICT'});const child=await contentAssets.createFolder(u.scope,{displayName:'子',parentFolderId:f.folderId},randomUUID());await expect(contentAssets.moveFolder(u.scope,f.folderId,child.folderId,f.etag,randomUUID())).rejects.toMatchObject({code:'FOLDER_CYCLE'});await expect(contentAssets.updateFolder(u.scope,f.folderId,'x','bad-etag',randomUUID())).rejects.toMatchObject({statusCode:412});});
it('lists account folders in order with one query for the folders and cursor',async()=>{
 const owner=await fixture(),other=await fixture();
 const lastRoot=await contentAssets.createFolder(owner.scope,{displayName:'Zulu root'},randomUUID());
 const firstRoot=await contentAssets.createFolder(owner.scope,{displayName:'Alpha root'},randomUUID());
 const lastChild=await contentAssets.createFolder(owner.scope,{displayName:'Delta child',parentFolderId:firstRoot.folderId},randomUUID());
 const firstChild=await contentAssets.createFolder(owner.scope,{displayName:'Charlie child',parentFolderId:firstRoot.folderId},randomUUID());
 await contentAssets.deleteFolder(owner.scope,lastChild.folderId,lastChild.etag,randomUUID());
 const deletedChild=await contentAssets.getFolder(owner.scope,lastChild.folderId);
 const foreign=await contentAssets.createFolder(other.scope,{displayName:'Foreign root'},randomUUID());
 const cursor='9007199254740993';
 await root.query('UPDATE account_content_state SET next_cursor=$2 WHERE user_id=$1',[owner.userId,cursor]);
 await root.query('DELETE FROM account_content_state WHERE user_id=$1',[other.userId]);

 const dependencies=createDependencies(cfg);
 let app:Awaited<ReturnType<typeof buildApiServer>>|undefined;
 try{
  let folderReads=0;
  dependencies.pool!.on('connect',client=>{
   const query=client.query.bind(client);
   vi.spyOn(client,'query').mockImplementation(((...args:unknown[])=>{
    const input=args[0];
    const sql=typeof input==='string'?input:(input as {text?:string}|undefined)?.text;
    if(sql&&/\b(?:asset_folders|account_content_state)\b/i.test(sql))folderReads++;
    return (query as (...args:unknown[])=>unknown)(...args);
   }) as typeof client.query);
  });
  const api=await buildApiServer({config:cfg,dependencies});
  app=api;
  const list=async (bearer:string)=>{
   folderReads=0;
   const response=await api.inject({url:'/api/v1/folders',headers:fixtureScopeHeaders(bearer)});
   expect(response.statusCode,response.body).toBe(200);
   expect(folderReads).toBe(1);
   return response.json().data.folders;
  };
  expect(await list(owner.bearer)).toEqual([
   {...firstRoot,contentCursor:cursor},
   {...lastRoot,contentCursor:cursor},
   {...firstChild,contentCursor:cursor},
   {...deletedChild,state:'deleted',contentCursor:cursor},
  ]);
  expect(await list(other.bearer)).toEqual([{...foreign,contentCursor:'0'}]);
 }finally{
  if(app)await app.close();
  else await dependencies.close();
 }
});
it('folder deletion and restoration only affect organization and leave contentAsset state and revisions intact',async()=>{
 const u=await fixture(),folder=await contentAssets.createFolder(u.scope,{displayName:'restore root'},randomUUID());
 const child=await contentAssets.createFolder(u.scope,{displayName:'independent child',parentFolderId:folder.folderId},randomUUID());
 const create=(title:string,folderId=folder.folderId)=>contentAssets.createContentAsset(u.scope,{sourceKind:'home_upload',title,folderId,parts:{raw:'retained content'}},randomUUID());
 const active=await create('active'),removed=await create('independent contentAsset'),childContentAsset=await create('child contentAsset',child.folderId);
 await contentAssets.deleteContentAsset(u.scope,removed.contentAssetId,removed.etag,randomUUID());
 await contentAssets.deleteFolder(u.scope,child.folderId,child.etag,randomUUID());
 const removedBefore=await contentAssets.getContentAsset(u.scope,removed.contentAssetId),childBefore=await contentAssets.getContentAsset(u.scope,childContentAsset.contentAssetId);
 const deleted=await contentAssets.deleteFolder(u.scope,folder.folderId,folder.etag,randomUUID());
 expect(deleted.affectedObjectCount).toBe(1);
 expect(await contentAssets.getContentAsset(u.scope,active.contentAssetId))
  .toMatchObject({state:'active',folderId:null,etag:active.etag,parts:active.parts});
 expect((await contentAssets.listContentAssets(u.scope)).items).toEqual(expect.arrayContaining([
  expect.objectContaining({contentAssetId:active.contentAssetId,folderId:null}),
 ]));
 const rootDeleted=await contentAssets.getFolder(u.scope,folder.folderId);
 const key=randomUUID(),restored=await contentAssets.deleteFolder(u.scope,folder.folderId,rootDeleted.etag,key,true);
 expect(await contentAssets.deleteFolder(u.scope,folder.folderId,rootDeleted.etag,key,true)).toEqual(restored);
 expect(restored.affectedObjectCount).toBe(1);
 expect(await contentAssets.getContentAsset(u.scope,active.contentAssetId)).toMatchObject({state:'active',folderId:folder.folderId,etag:active.etag});
 expect(await contentAssets.getContentAsset(u.scope,removed.contentAssetId)).toMatchObject({state:'deleted',etag:removedBefore.etag});
 expect(await contentAssets.getContentAsset(u.scope,childContentAsset.contentAssetId)).toMatchObject({state:'active',folderId:null,etag:childBefore.etag});
 expect((await contentAssets.getFolder(u.scope,child.folderId)).state).toBe('deleted');
 const events=(await root.query("SELECT change_type FROM content_events WHERE user_id=$1 AND object_id=$2 ORDER BY cursor",[u.userId,active.contentAssetId])).rows;
 expect(events.map(e=>e.change_type)).toEqual(['created']);
});
it('moves an asset between single folders and clears the placement through batch move',async()=>{
 const u=await fixture(),asset=await makeContentAsset(u);
 const first=await contentAssets.createFolder(u.scope,{displayName:'First'},randomUUID());
 const second=await contentAssets.createFolder(u.scope,{displayName:'Second'},randomUUID());
 const move=async(folderId:string|null,etag:string)=>{
  const receipt=await contentAssets.moveContentAssets(u.scope,folderId,[{contentAssetId:asset.contentAssetId,etag}],randomUUID());
  expect(receipt.contentAssets).toEqual([{contentAssetId:asset.contentAssetId,status:'moved',etag:expect.any(String)}]);
  const detail=await contentAssets.getContentAsset(u.scope,asset.contentAssetId);
  expect(detail.folderId).toBe(folderId);
  return detail.etag;
 };
 const placed=await move(first.folderId,asset.etag);
 const moved=await move(second.folderId,placed);
 expect((await contentAssets.listContentAssets(u.scope)).items).toEqual(expect.arrayContaining([
  expect.objectContaining({contentAssetId:asset.contentAssetId,folderId:second.folderId}),
 ]));
 await move(null,moved);
});
it('serializes opposing folder moves so they cannot introduce a cycle',async()=>{
 const u=await fixture(),a=await contentAssets.createFolder(u.scope,{displayName:'A'},randomUUID()),b=await contentAssets.createFolder(u.scope,{displayName:'B'},randomUUID());
 const results=await Promise.allSettled([contentAssets.moveFolder(u.scope,a.folderId,b.folderId,a.etag,randomUUID()),contentAssets.moveFolder(u.scope,b.folderId,a.folderId,b.etag,randomUUID())]);
 expect(results.filter(r=>r.status==='fulfilled')).toHaveLength(1);
 expect(results.find(r=>r.status==='rejected')).toMatchObject({reason:{code:'FOLDER_CYCLE'}});
});
it('keeps folder and relation idempotency bound to the complete resource scope',async()=>{
 const u=await fixture(),otherWorkspace=randomUUID();
 await root.query("INSERT INTO workspaces(id,user_id,display_name,is_default,bootstrap_receipt_id) VALUES($1,$2,'second',false,$3)",[otherWorkspace,u.userId,randomUUID()]);
 const key=randomUUID(),a=await contentAssets.createFolder(u.scope,{displayName:'same'},key),b=await contentAssets.createFolder(u.scope,{displayName:'same'},key);
 expect(a.folderId).toBe(b.folderId);
 const source=await makeContentAsset(u),differentSource=await makeContentAsset(u),target=await makeContentAsset(u),relationKey=randomUUID(),body={targetContentAssetId:target.contentAssetId,relationType:'references',rationale:'same'};
 await contentAssets.createContentAssetRelation(u.scope,source.contentAssetId,body,relationKey);
 await expect(contentAssets.createContentAssetRelation(u.scope,differentSource.contentAssetId,body,relationKey)).rejects.toMatchObject({code:'IDEMPOTENCY_CONFLICT'});
});
it('restores a contentAsset independently and allows detaching its inactive folder link',async()=>{
 const u=await fixture(),folder=await contentAssets.createFolder(u.scope,{displayName:'parent'},randomUUID()),contentAsset=await contentAssets.createContentAsset(u.scope,{sourceKind:'home_upload',title:'child',folderId:folder.folderId,parts:{raw:'body'}},randomUUID());
 await contentAssets.deleteContentAsset(u.scope,contentAsset.contentAssetId,contentAsset.etag,randomUUID());
 await contentAssets.deleteFolder(u.scope,folder.folderId,folder.etag,randomUUID());
 const deleted=await contentAssets.getContentAsset(u.scope,contentAsset.contentAssetId);
 await contentAssets.deleteContentAsset(u.scope,contentAsset.contentAssetId,deleted.etag,randomUUID(),true);
 const restored=await contentAssets.getContentAsset(u.scope,contentAsset.contentAssetId);
 expect(restored).toMatchObject({state:'active',folderId:null,parts:contentAsset.parts});
 await contentAssets.updateContentAsset(u.scope,contentAsset.contentAssetId,{folderId:null},restored.etag,randomUUID());
 const removedFolder=await contentAssets.getFolder(u.scope,folder.folderId);
 await contentAssets.deleteFolder(u.scope,folder.folderId,removedFolder.etag,randomUUID(),true);
 expect(await contentAssets.getContentAsset(u.scope,contentAsset.contentAssetId)).toMatchObject({state:'active',folderId:null});
});
it('overwrites the current part with ETag protection without storing previous bodies',async()=>{
 const u=await fixture(),contentAsset=await makeContentAsset(u),key=randomUUID();
 const updated=await contentAssets.updateContentAsset(u.scope,contentAsset.contentAssetId,{parts:{raw:'next'}},contentAsset.etag,key);
 expect(updated.parts.raw!.contentMarkdown).toBe('next');
 expect(await contentAssets.updateContentAsset(u.scope,contentAsset.contentAssetId,{parts:{raw:'next'}},contentAsset.etag,key)).toEqual(updated);
 await expect(contentAssets.updateContentAsset(u.scope,contentAsset.contentAssetId,{parts:{raw:'overwritten'}},contentAsset.etag,randomUUID())).rejects.toMatchObject({code:'CONTENT_ASSET_REVISION_MISMATCH'});
 expect((await contentAssets.contentAssetPart(u.scope,contentAsset.contentAssetId,'raw')).contentMarkdown).toBe('next');
 expect((await root.query('SELECT part,revision,content_markdown FROM content_asset_parts WHERE content_asset_id=$1 ORDER BY part',[contentAsset.contentAssetId])).rows).toEqual([
  {part:'germination',revision:1,content_markdown:''},{part:'outline',revision:1,content_markdown:''},{part:'raw',revision:2,content_markdown:'next'},
 ]);
});
it('imports only extracted text and rejects binary formats without creating placeholder contentAssets',async()=>{
 const u=await fixture(),content='  已提取正文 😀\n\n第二段\n';
 for(const mimeType of ['text/plain','text/markdown']){
  const ready=await contentAssets.importContentAsset(u.scope,{sourceKind:'home_upload',title:'导入',mimeType,content},randomUUID());
  expect(ready.status).toBe('ready');expect(ready.contentAsset.parts.raw!.contentMarkdown).toBe(content);
 }
 for(const mimeType of ['application/pdf','application/vnd.openxmlformats-officedocument.wordprocessingml.document','text/x-markdown'])
  await expect(contentAssets.importContentAsset(u.scope,{sourceKind:'home_upload',title:'不支持',mimeType,content},randomUUID())).rejects.toMatchObject({code:'IMPORT_CONTENT_TYPE_UNSUPPORTED'});
 for(const invalid of ['', ' \n\t '])
  await expect(contentAssets.importContentAsset(u.scope,{sourceKind:'home_upload',title:'空正文',mimeType:'text/plain',content:invalid},randomUUID())).rejects.toMatchObject({code:'IMPORT_CONTENT_INVALID'});
 await expect(contentAssets.importContentAsset(u.scope,{sourceKind:'home_upload',title:'超限规范正文',mimeType:'text/plain',content:'x'.repeat(500001)},randomUUID())).rejects.toMatchObject({code:'CONTENT_ASSET_CONTENT_TOO_LARGE'});
 expect((await root.query('SELECT count(*)::int n FROM content_assets WHERE user_id=$1',[u.userId])).rows[0].n).toBe(2);
});
it('requires a valid client source for each creation route before accepting work',async()=>{
 const f=await fixture(), app=await buildApiServer({config:cfg});
 const post=(path:string,payload:object,key:string=randomUUID())=>app.inject({
  method:'POST',url:'/api/v1/'+path,headers:{...fixtureScopeHeaders(f.bearer),'x-idempotency-key':key},payload,
 });
 const draft={title:'本地提取音频',assetKind:'audio',parts:{raw:'已提取的内容'}};
 try {
  for(const [path,input] of [
   ['content-assets',draft],
   ['content-asset-imports',{title:'文本',mimeType:'text/plain',content:'正文'}],
   ['link-extractions',{url:'https://mp.weixin.qq.com/s/article'}],
   ['video-transcriptions',{videoResourceId:randomUUID()}],
   ['recorder-recordings',{deviceId:'test-device',recordingKey:'test-key',uploadId:randomUUID()}],
  ] as const){
   for(const sourceKind of [undefined,'',null,'unknown','home','chat','manual','recording','video','link','import',path==='content-assets'?'recorder_card':'free_create']){
    const rejected=await post(path,{...input,sourceKind});
    expect(rejected.statusCode,path+' '+sourceKind+' '+rejected.body).toBe(400);
    expect(rejected.json().error.code).toBe(sourceKind==='recorder_card'?'CONTENT_ASSET_SOURCE_RESERVED':'BAD_REQUEST');
   }
  }
  expect((await post('content-assets/search',{query:'正文',sourceKinds:['unknown']})).statusCode).toBe(400);
  const key=randomUUID(), body={...draft,sourceKind:'home_upload'};
  const saved=await post('content-assets',body,key);
  expect(saved.statusCode,saved.body).toBe(200);
  expect(saved.json().data.sourceKind).toBe('home_upload');
  expect((await post('content-assets',body,key)).json().data).toEqual(saved.json().data);
  expect((await post('content-assets',{...body,sourceKind:'ai_chat'},key)).statusCode).toBe(400);
  const creative={title:'稿件',assetKind:'creative',parts:{raw:'正文'}}, creativeKey=randomUUID();
  expect((await post('content-assets',{...creative,sourceKind:'free_create'},creativeKey)).statusCode).toBe(200);
  expect((await post('content-assets',{...creative,sourceKind:'ai_chat'},creativeKey)).statusCode).toBe(409);
  const page=await app.inject({url:'/api/v1/content-assets?assetKind=audio&sourceKind=home_upload',headers:fixtureScopeHeaders(f.bearer)});
  expect(page.json().data.items).toMatchObject([{contentAssetId:saved.json().data.contentAssetId,sourceKind:'home_upload'}]);
  expect(page.json().data.items[0]).not.toHaveProperty('processing');
 }finally{await app.close();}
});

it('accepts the source and asset kind matrix and reserves recorder imports for device sync',async()=>{
 const f=await fixture(), app=await buildApiServer({config:cfg});
 const allowed:Record<string,string[]>={
  home_upload:['image','file','audio','link','creative'],
  free_create:['creative'],
  ai_chat:['image','file','creative'],
  external_world:['link'],
  daily_topic:['link'],
  recorder_card:[],
 };
 const url='/api/v1/content-assets',headers=fixtureScopeHeaders(f.bearer);
 try {
  for(const [sourceKind,kinds] of Object.entries(allowed)){
   for(const assetKind of ['image','file','audio','link','creative']){
    const title=sourceKind+' '+assetKind;
    const response=await app.inject({method:'POST',url,headers:{...headers,'x-idempotency-key':randomUUID()},
      payload:{title,sourceKind,assetKind,parts:{raw:'正文'}}});
    expect(response.statusCode,title+' '+response.body).toBe(kinds.includes(assetKind)?200:400);
    if(kinds.includes(assetKind)){
     const detail=await app.inject({url:url+'/'+response.json().data.contentAssetId,headers});
     expect(detail.json().data).toMatchObject({assetKind,sourceKind});
    }
   }
   const page=await app.inject({url,headers,query:{sourceKind}});
   expect(page.json().data.items.map((item:{assetKind:string})=>item.assetKind).sort()).toEqual([...kinds].sort());
  }
 }finally{await app.close();}
});

it('HTTP text imports reject file payloads, preserve replay and enforce account ownership',async()=>{
 const u=await fixture(),other=await fixture(),app=await buildApiServer({config:cfg});
 const url=`/api/v1/content-asset-imports`,headers={...fixtureScopeHeaders(u.bearer),'x-idempotency-key':randomUUID()};
 const payload={sourceKind:'home_upload',title:'提取结果',mimeType:'text/markdown',content:'# 外部提取结果\n\n正文 😀\n',sourceUrl:'https://fixture.test/original.pdf'};
 try{
  for(const invalid of [
   {...payload,contentBase64:'UEsDBAoAAAAAAA=='},
   {...payload,mimeType:'application/pdf'},
   {...payload,mimeType:'application/vnd.openxmlformats-officedocument.wordprocessingml.document'},
   {sourceKind:'home_upload',title:payload.title,mimeType:payload.mimeType,sourceUrl:payload.sourceUrl},
   {...payload,content:' \n\t '},
  ]){
   const rejected=await app.inject({method:'POST',url,headers,payload:invalid});expect(rejected.statusCode,rejected.body).toBe(400);
  }
  expect((await root.query('SELECT count(*)::int n FROM content_assets WHERE user_id=$1',[u.userId])).rows[0].n).toBe(0);
  const first=await app.inject({method:'POST',url,headers,payload});expect(first.statusCode,first.body).toBe(200);
  expect(first.json().data).toMatchObject({status:'ready',contentAsset:{parts:{raw:{contentMarkdown:payload.content}}}});
  const replay=await app.inject({method:'POST',url,headers,payload});expect(replay.statusCode,replay.body).toBe(200);expect(replay.json().data.contentAsset.contentAssetId).toBe(first.json().data.contentAsset.contentAssetId);
  expect((await root.query('SELECT count(*)::int n FROM content_assets WHERE user_id=$1',[u.userId])).rows[0].n).toBe(1);
  const foreign=await app.inject({url:`/api/v1/content-assets/${first.json().data.contentAsset.contentAssetId}`,headers:fixtureScopeHeaders(other.bearer)});expect(foreign.statusCode,foreign.body).toBe(404);
 }finally{await app.close();}
});
it('content navigation and explicit relations expose evidence-based graph edges',async()=>{const u=await fixture();const a=await contentAssets.createContentAsset(u.scope,{sourceKind:'home_upload',title:'A',parts:{raw:'alpha',outline:'',germination:''}},randomUUID());const b=await contentAssets.createContentAsset(u.scope,{sourceKind:'home_upload',title:'B',parts:{raw:'beta',outline:'',germination:''}},randomUUID());const rel=await contentAssets.createContentAssetRelation(u.scope,a.contentAssetId,{targetContentAssetId:b.contentAssetId,relationType:'references',rationale:'explicit source'},randomUUID());expect(rel.origin).toBe('explicit');expect((await contentAssets.contentAssetRelations(u.scope,a.contentAssetId)).items).toHaveLength(1);expect((await contentAssets.navigation(u.scope,'graph')).nodes.length).toBeGreaterThanOrEqual(2);});
it('uses only effective tags for graph edges and keeps other contentAssets unchanged after removal',async()=>{const u=await fixture();const a=await contentAssets.createContentAsset(u.scope,{sourceKind:'home_upload',title:'A',parts:{raw:'alpha',outline:'',germination:''}},randomUUID());const b=await contentAssets.createContentAsset(u.scope,{sourceKind:'home_upload',title:'B',parts:{raw:'beta',outline:'',germination:''}},randomUUID());const c=await contentAssets.createContentAsset(u.scope,{sourceKind:'home_upload',title:'C',parts:{raw:'gamma',outline:'',germination:''}},randomUUID());const at=await contentAssets.replaceContentAssetTags(u.scope,a.contentAssetId,['AI','内容创作'],`"tags-${a.contentAssetId}-0"`,randomUUID());const bt=await contentAssets.replaceContentAssetTags(u.scope,b.contentAssetId,['内容创作','短视频'],`"tags-${b.contentAssetId}-0"`,randomUUID());await contentAssets.replaceContentAssetTags(u.scope,c.contentAssetId,['旅行'],`"tags-${c.contentAssetId}-0"`,randomUUID());let graph=await contentAssets.navigation(u.scope,'graph',{maxNodes:20,maxEdges:20});const shared=edgeList(graph).find(edge=>edge.relationType==='co_tagged'&&edge.evidence?.sharedTags?.some(tag=>tag.tagName==='内容创作'));expect(shared).toBeTruthy();expect(edgeList(graph).some(edge=>edge.relationType==='co_tagged'&&(edge.source===a.contentAssetId&&edge.target===c.contentAssetId||edge.source===c.contentAssetId&&edge.target===a.contentAssetId))).toBe(false);const sharedTag=at.tags.find(x=>x.displayName==='内容创作')!;const after=await contentAssets.removeContentAssetTag(u.scope,a.contentAssetId,sharedTag.tagId,at.tagEtag,randomUUID());expect(after.tags.map(x=>x.displayName)).toEqual(['AI']);graph=await contentAssets.navigation(u.scope,'graph',{maxNodes:20,maxEdges:20});expect(edgeList(graph).some(edge=>edge.relationType==='co_tagged'&&edge.evidence?.sharedTags?.some(tag=>tag.tagName==='内容创作'))).toBe(false);expect((await contentAssets.contentAssetTags(u.scope,b.contentAssetId)).tags.map(x=>x.displayName)).toEqual(['内容创作','短视频']);expect(bt.tagSetVersion).toBe(1);});
it('HTTP tag CRUD uses tag ETags, scoped rename, replay and App navigation/search shapes',async()=>{
 const u=await fixture(),other=await fixture();const app=await buildApiServer({config:cfg});
 try{
  const base='/api/v1',auth={...fixtureScopeHeaders(u.bearer)};
  const created=await app.inject({method:'POST',url:base+'/content-assets',headers:{...auth,'x-idempotency-key':randomUUID()},payload:{sourceKind:'home_upload',title:'HTTP 素材',parts:{raw:'正文 keyword'}}});expect(created.statusCode,created.body).toBe(200);const n=created.json().data;
  const url=base+`/content-assets/${n.contentAssetId}/tags`;const initial=await app.inject({url,headers:auth});expect(initial.statusCode,initial.body).toBe(200);expect(initial.headers['cache-control']).toBe('no-store');
  const headers={...auth,'x-idempotency-key':randomUUID(),'if-match':initial.json().data.tagEtag};
  const add=await app.inject({method:'POST',url,headers,payload:{name:' ＡＩ '}});expect(add.statusCode,add.body).toBe(200);const tags=add.json().data;expect(tags.tags).toHaveLength(1);expect(tags.tags[0].normalizedName).toBe('ai');
  const replay=await app.inject({method:'POST',url,headers,payload:{name:' ＡＩ '}});expect(replay.json().data).toEqual(tags);
  const stale=await app.inject({method:'POST',url,headers:{...headers,'x-idempotency-key':randomUUID(),'if-match':n.etag},payload:{name:'覆盖'}});expect(stale.statusCode).toBe(412);
  const rename=await app.inject({method:'PATCH',url:url+'/'+tags.tags[0].tagId,headers:{...headers,'x-idempotency-key':randomUUID(),'if-match':tags.tagEtag},payload:{name:'写作'}});expect(rename.statusCode,rename.body).toBe(200);
  const renamed=rename.json().data;expect(renamed.tags[0].displayName).toBe('写作');
  const foreign=await app.inject({url,headers:{...fixtureScopeHeaders(other.bearer)}});expect(foreign.statusCode).toBe(404);
  const graph=await app.inject({url:base+'/content-navigation/overview',headers:auth});expect(graph.statusCode,graph.body).toBe(200);expect(graph.headers['cache-control']).toBe('no-store');const g=graph.json().data;
  expect(g.map).toBe('overview');expect(typeof g.contentCursor).toBe('string');expect(g.items).toHaveLength(2);
  for(const item of g.items){expect(item.path.startsWith('/')).toBe(false);expect((typeof item.revisionId==='string')!==(typeof item.version==='number')).toBe(true);expect(item.ownerRef).not.toHaveProperty('workspaceId');}
  const search=await app.inject({method:'POST',url:base+'/content-assets/search',headers:{...auth,'x-idempotency-key':randomUUID()},payload:{query:'keyword',mode:'hybrid'}});expect(search.statusCode,search.body).toBe(200);expect(search.json().data).toMatchObject({mode:'keyword',keywordReadiness:'current',vectorReadiness:'unavailable',vectorStatus:'unavailable'});expect(search.json().data.results).toEqual([]); // Milvus is disabled in this fixture; the Manticore branch is available.
  const over=await app.inject({method:'PUT',url,headers:{...headers,'x-idempotency-key':randomUUID(),'if-match':renamed.tagEtag},payload:{tags:Array.from({length:21},(_,i)=>({name:String(i)}))}});expect(over.statusCode).toBe(400);
  const removed=await app.inject({method:'DELETE',url:url+'/'+renamed.tags[0].tagId,headers:{...headers,'x-idempotency-key':randomUUID(),'if-match':renamed.tagEtag},payload:{}});expect(removed.statusCode,removed.body).toBe(200);expect(removed.json().data.tags).toEqual([]);
 }finally{await app.close();}
});
it('serializes concurrent edits; rename affects only one contentAsset and remaining evidence survives',async()=>{
 const u=await fixture();const a=await makeContentAsset(u),b=await makeContentAsset(u);
 const at=await contentAssets.replaceContentAssetTags(u.scope,a.contentAssetId,['共同','第二'],`"tags-${a.contentAssetId}-0"`,randomUUID());await contentAssets.replaceContentAssetTags(u.scope,b.contentAssetId,['共同','第二'],`"tags-${b.contentAssetId}-0"`,randomUUID());
 const outcomes=await Promise.allSettled(['新一','新二'].map(name=>contentAssets.renameContentAssetTag(u.scope,a.contentAssetId,at.tags.find(t=>t.displayName==='共同')!.tagId,name,at.tagEtag,randomUUID())));
 expect(outcomes.filter(x=>x.status==='fulfilled')).toHaveLength(1);expect(outcomes.find(x=>x.status==='rejected')).toMatchObject({reason:{code:'TAG_REVISION_MISMATCH'}});
 expect((await contentAssets.contentAssetTags(u.scope,b.contentAssetId)).tags.map(t=>t.displayName)).toContain('共同');
 const g=await contentAssets.navigation(u.scope,'graph');const edge=edgeList(g).find(e=>e.relationType==='co_tagged')!;expect(edge.evidence!.sharedTags!.map(t=>t.tagName)).toEqual(['第二']);
 await contentAssets.deleteContentAsset(u.scope,a.contentAssetId,a.etag,randomUUID());const after=await contentAssets.navigation(u.scope,'graph');expect(after.totalContentAssets).toBe(1);expect(edgeList(after).some(e=>e.relationType==='co_tagged')).toBe(false);
 for(const node of after.nodes)if('count' in node)expect(node.count).toBe(1);
});
it('lists account assets with no workspace and excludes removed and foreign assets',async()=>{
 const u=await fixture(),other=await fixture();
 await root.query("DELETE FROM workspaces WHERE user_id=$1",[u.userId]);
 const active=await makeContentAsset(u),deleted=await makeContentAsset(u),foreign=await makeContentAsset(other);
 await contentAssets.deleteContentAsset(u.scope,deleted.contentAssetId,deleted.etag,randomUUID());
 const ownList=await contentAssets.listContentAssets(u.scope);
 expect(ownList.items.map(row=>row.contentAssetId)).toEqual([active.contentAssetId]);
 expect(ownList.items[0]).not.toHaveProperty('workspaceId');
 expect((await contentAssets.listContentAssets(other.scope)).items.map(row=>row.contentAssetId)).toEqual([foreign.contentAssetId]);
});
it('100k-material high-frequency topic returns bounded pages, global counts and invalidates old cursors',async()=>{
 const u=await fixture(),tagId=randomUUID();await root.query("INSERT INTO asset_tags(tag_id,user_id,normalized_name,display_name,source) VALUES($1,$2,'common','Common','manual')",[tagId,u.userId]);
 await root.query(`WITH inserted AS (
  INSERT INTO content_assets(content_asset_id,user_id,title,content_asset_revision_id,etag)
  SELECT gen_random_uuid(),$1,'scale material',gen_random_uuid(),'fixture' FROM generate_series(1,100000) RETURNING content_asset_id
 ) INSERT INTO content_asset_tags(content_asset_id,tag_id,source) SELECT content_asset_id,$2,'manual' FROM inserted`,[u.userId,tagId]);
 await root.query('ANALYZE content_assets');await root.query('ANALYZE content_asset_tags');
 const started=Date.now(),g=await contentAssets.navigation(u.scope,'graph',{tagId,maxNodes:12,maxEdges:8});expect(g.totalContentAssets).toBe(100000);expect(g.nodes.length).toBeLessThanOrEqual(12);expect(g.edges.length).toBeLessThanOrEqual(8);expect(g.hasMore).toBe(true);expect(g.edgesTruncated).toBe(true);expect(g.nodes.find(n=>'count' in n)).toMatchObject({count:100000});
 const focus=await contentAssets.navigation(u.scope,'graph',{contentAssetId:g.nodes[0]!.id,maxNodes:1});expect(focus.nodes[0]!.id).toBe(g.nodes[0]!.id);const focusNext=await contentAssets.navigation(u.scope,'graph',{contentAssetId:g.nodes[0]!.id,maxNodes:1,cursor:focus.nextCursor!});expect(focusNext.nodes[0]!.id).not.toBe(g.nodes[0]!.id);
 const next=await contentAssets.navigation(u.scope,'graph',{tagId,maxNodes:12,maxEdges:8,cursor:g.nextCursor!});const ids=g.nodes.filter(n=>n.kind==='content_asset').map(n=>n.id);expect(next.nodes.filter(n=>n.kind==='content_asset').some(n=>ids.includes(n.id))).toBe(false);
 const plan=await root.query(`EXPLAIN (ANALYZE,BUFFERS,FORMAT JSON)
  SELECT n.content_asset_id FROM content_assets n
  WHERE n.user_id=$1 AND n.state='active' AND EXISTS(SELECT 1 FROM content_asset_tags m WHERE m.content_asset_id=n.content_asset_id AND m.tag_id=$2)
  ORDER BY n.content_asset_id LIMIT 7`,[u.userId,tagId]);
 const serialized=JSON.stringify(plan.rows);expect(serialized).toContain('Index');console.log('P06 scale: materials=100000 maxNodes=12 maxEdges=8 two-page-ms='+String(Date.now()-started)+' plan='+serialized);
 const first=ids[0]!;const view=await contentAssets.contentAssetTags(u.scope,first);await contentAssets.removeContentAssetTag(u.scope,first,tagId,view.tagEtag,randomUUID());await expect(contentAssets.navigation(u.scope,'graph',{tagId,cursor:g.nextCursor!})).rejects.toMatchObject({code:'GRAPH_CURSOR_STALE'});
 const fresh=await contentAssets.navigation(u.scope,'graph',{tagId,maxNodes:12});expect(fresh.totalContentAssets).toBe(99999);expect(fresh.nodes.find(n=>'count' in n)).toMatchObject({count:99999});
},60000);

});
