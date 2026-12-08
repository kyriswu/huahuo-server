import { RecordingOutlineJobs, OutlineError } from '../../src/modules/funasr/recording-outline.js';
import { AgentOutlineProvider } from '../../src/modules/funasr/outline-provider.js';
import { AiTemplateAgentClient } from '../../src/modules/ai-templates/agent-client.js';
import { LinkExtractionJobs } from '../../src/modules/content-assets/link-import.js';
import { LinkImageInterpretations } from '../../src/modules/content-assets/link-image-interpretation.js';
import {LinkError,LinkExtractor} from '../../src/lib/link-extraction/index.js';
import { JustOneApiAdapter } from '../../src/integrations/justone-api.js';
import {beforeAll,afterAll,describe,it,expect,vi} from 'vitest';
import {randomUUID} from 'node:crypto';
import {buildApiServer} from '../../src/apps/api-server.js';
import {insertFixtureUser,insertFixtureSession,testJwtEnv} from './jwt-fixture.js';
import { fixtureScopeHeaders } from './jwt-fixture.js';
import type {TagExtractor} from '../../src/modules/content-assets/tag-extractor.js';
import {loadTestConfig as loadConfig} from '../sms-fixture.js';
import {createDependencies,poolFor} from '../../src/plugins/dependencies.js';
import {migrate} from '../../src/db/migrate.js';
import {ContentAssetService} from '../../src/modules/content-assets/service.js';
import {DeterministicTagExtractor} from '../../src/modules/content-assets/tag-extractor.js';
import {TaskEngine} from '../../src/modules/tasks/engine.js';
import {TaskService} from '../../src/modules/tasks/service.js';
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
const root=poolFor(loadConfig('migrate',{...process.env,APP_ENV:'test',DATABASE_URL:migrationUrl}));const cfg=loadConfig('api-server',{...process.env,...testJwtEnv,APP_ENV:'test',LOG_LEVEL:'silent',APP_TOKEN_SECRET:'asset-test-'.repeat(8),APP_PUBLIC_BASE_URL:'http://contentAssets.test',DATABASE_URL:process.env.TEST_DATABASE_API_URL});const pool=poolFor(cfg),worker=poolFor({...cfg,role:'worker',databaseUrl:process.env.TEST_DATABASE_WORKER_URL!});const contentAssets=new ContentAssetService(pool,cfg.appTokenSecret!);const engine=new TaskEngine(worker,15000,undefined,undefined,new DeterministicTagExtractor());
async function fixture(){
 const userId=await insertFixtureUser(root),sessionId=randomUUID(),workspaceId=randomUUID();
 const bearer=await insertFixtureSession(root,userId,sessionId,'fixture-fixture');
 await root.query("INSERT INTO workspaces(id,user_id,display_name,is_default,bootstrap_receipt_id) VALUES($1,$2,'fixture',true,$3)",[workspaceId,userId,randomUUID()]);
 return {userId,workspaceId,bearer,scope:{userId,sessionId,traceId:randomUUID()}};
}
async function makeContentAsset(u:Awaited<ReturnType<typeof fixture>>){return contentAssets.createContentAsset(u.scope,{title:'素材',parts:{raw:'正文 alpha'}},randomUUID());}
async function jobFor(contentAssetId:string){return String((await root.query("SELECT task_id FROM content_jobs WHERE content_asset_id=$1 AND operation='tag_extract'",[contentAssetId])).rows[0].task_id);}
describe('P06 personal contentAssets, revisions and search',()=>{beforeAll(()=>migrate(loadConfig('migrate',{...process.env,APP_ENV:'test',DATABASE_URL:migrationUrl})));afterAll(async()=>{await Promise.all([pool.end(),root.end(),worker.end()]);});
it('accepts once, returns the current asset and fences duplicate delivery and cross-user reads',async()=>{
 const f=await fixture(), other=await fixture();
 const raw='A ![](<https://cdn.example/cover>) B';
 const resolve=vi.fn(async (_platform: unknown, url:string)=>{
  if(url.endsWith('/paid')) throw new LinkError('LINK_PAID_CONTENT');
  if(url.endsWith('/video')) return {title:'video',nodes:[{kind:'media' as const,id:'p1',format:'video' as const,url:'https://media.example/public.mp4'}]};
  return {title:'article',nodes:[{kind:'markdown' as const,value:raw}]};
 });
 const jobs=new LinkExtractionJobs(new ContentAssetService(worker,'',{...cfg,tagExtractorProvider:'disabled'}),new LinkExtractor({resolve}));
 const api=await buildApiServer({config:cfg});
 const path='/api/v1/link-extractions', origin='https://mp.weixin.qq.com/s';
 const headers=fixtureScopeHeaders(f.bearer);
 const post=(url:string,key:string=randomUUID())=>api.inject({method:'POST',url:path,headers:{...headers,'x-idempotency-key':key},payload:{url}});
 const get=(id:string,h=headers)=>api.inject({url:path+'/'+id,headers:h});
 const run=async(id:string)=>{
  const attempt=await engine.claim(id,randomUUID());
  expect(attempt).toBeTruthy();
  await jobs.execute(attempt!,engine);
  expect(await engine.claim(id,randomUUID())).toBeNull();
 };
 try {
  expect((await api.inject({method:'POST',url:path,payload:{url:origin}})).statusCode).toBe(401);
  expect((await post('https://unknown.example')).statusCode).toBe(400);
  const key=randomUUID(),[first,again]=await Promise.all([post(origin,key),post(origin,key)]);
  expect(first.statusCode,first.body).toBe(202);
  expect(again.json().data).toEqual(first.json().data);
  const {taskId}=first.json().data;
  expect((await get(taskId)).json().data).toEqual({taskId,state:'queued'});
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
  const otherLink=await contentAssets.createContentAsset(other.scope,{title:'手动链接',assetKind:'link',
   sourceId:origin,parts:{raw:'另一账号的正文'}},randomUUID());
  expect(await list(fixtureScopeHeaders(other.bearer))).toMatchObject([
   {contentAssetId:otherLink.contentAssetId,iconUrl:listed.iconUrl,subtitle:null},
  ]);
  // Early imports recorded the channel before they began snapshotting the title.
  await root.query("UPDATE content_jobs SET outline_task_id=NULL WHERE task_id=$1",[taskId]);
  const legacyDetail=(await api.inject({url:detailUrl,headers})).json().data;
  expect(legacyDetail.iconUrl).toBe(detail.json().data.iconUrl);
  expect(legacyDetail).not.toHaveProperty('subtitle');
  expect(await list()).toMatchObject([{contentAssetId:result.contentAssetId,iconUrl:legacyDetail.iconUrl,subtitle:null}]);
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
   const link=await contentAssets.createContentAsset(f.scope,{title:'自己的标题',assetKind:'link',sourceKind:'link',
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
 const assets=new ContentAssetService(worker,'',{...cfg,tagExtractorProvider:'disabled'});
 const url='https://mp.weixin.qq.com/s/abc', raw='第一句。第二句。第三句。';
 const resolve=vi.fn(async()=>({title:'文章',nodes:[{kind:'markdown' as const,value:raw}]}));
 const extract=new LinkExtractionJobs(assets,new LinkExtractor({resolve}));
 const api=await buildApiServer({config:cfg});
 const headers=fixtureScopeHeaders(f.bearer), key=randomUUID(), instruction='请提取开头两句';
 const path='/api/v1/link-extractions';
 const post=(thoughts?:string)=>api.inject({method:'POST',url:path,headers:{...headers,'x-idempotency-key':key},payload:{url,thoughts}});
 const get=async(id:string)=>(await api.inject({url:path+'/'+id,headers})).json().data;
 const generate=vi.fn(async()=> '第一句。第二句。');
 const executor=new RecordingOutlineJobs(worker,{generate},assets);
 const runner=new TaskEngine(worker,15000,undefined,undefined,undefined,undefined,undefined,undefined,undefined,undefined,undefined,executor,extract);
 const claim=async(id:string)=>(await runner.claim(id,randomUUID()))!;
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
  const attempt=await claim(outlineId);
  if(mode==='retry'||mode==='legacy'){
   if(mode==='retry') generate.mockRejectedValueOnce(new OutlineError('RECORDING_OUTLINE_PROVIDER_REJECTED'));
   const code=mode==='retry'?'LINK_OUTLINE_PROVIDER_REJECTED':'AUTH_SESSION_EXPIRED';
   await expect(runner.execute(attempt)).rejects.toMatchObject({code});
   // Exhaust the automatic budget to exercise the same manual-retry route used by the client.
   await root.query('UPDATE tasks SET max_attempts=attempt_no WHERE id=$1',[outlineId]);
   await runner.fail(attempt,code,mode==='retry');
   expect((await get(taskId)).result).toMatchObject({markdown:raw,outline:{state:'failed',error:{retryable:true}}});
   const retry=await api.inject({method:'POST',url:'/api/v1/tasks/'+outlineId+'/retry',headers:{...headers,'x-idempotency-key':randomUUID()},payload:{stage:'runtime'}});
   expect(retry.statusCode,retry.body).toBe(200);
   await runner.execute(await claim(outlineId));
  }else if(mode==='edit'){
   generate.mockImplementationOnce(async()=>{
    const asset=await contentAssets.getContentAsset(f.scope,result.contentAssetId);
    await contentAssets.putContentAssetPart(f.scope,result.contentAssetId,'outline','用户已编辑',asset.etag,randomUUID());
    return '旧的自动纲要';
   });
   await runner.execute(attempt);
   const edited=await contentAssets.getContentAsset(f.scope,result.contentAssetId);
   expect(edited.parts.outline!.contentMarkdown).toBe('用户已编辑');
   expect(edited.outlineSelection).toBeNull();
   expect((await get(taskId)).result.outline).toMatchObject({state:'succeeded',markdown:'旧的自动纲要'});
   const history=await api.inject({url:'/api/v1/content-assets/'+result.contentAssetId+'/ai-outline-results',headers});
   expect(history.json().data.items).toMatchObject([{runId:outlineId,itemKey:'smart_outline'}]);
   return;
  }else await runner.execute(attempt);
  expect(resolve).toHaveBeenCalledTimes(1);
  expect(generate).toHaveBeenCalledWith(outlineId,{text:raw,prompt:custom?expect.stringContaining(instruction):expect.stringContaining('按该类材料最合适的结构')},expect.any(AbortSignal),expect.objectContaining({sessionId:f.scope.sessionId,authMethod:'bearer'}));
  expect((await get(taskId)).result).toMatchObject({markdown:raw,outline:{state:'succeeded',markdown:'第一句。第二句。'}});
  const saved=await contentAssets.getContentAsset(f.scope,result.contentAssetId);
  expect(saved.parts.outline!.contentMarkdown).toBe('第一句。第二句。');
  expect(saved.outlineSelection).toMatchObject({runId:outlineId,itemKey:'smart_outline',sourceRevision:saved.parts.raw!.partRevisionId});
  expect((await root.query('SELECT source_revision FROM ai_template_runs WHERE id=$1',[outlineId])).rows[0].source_revision).toBe(saved.parts.raw!.partRevisionId);
 }finally{await api.close();}
});
it.each(['images','long','retry','caption','legacy','badImage','badHost'] as const)('generates outlines for newly imported Xiaohongshu image notes (%s)',async mode=>{
 const f=await fixture();
 const directory=await mkdtemp(join(tmpdir(),'link-images-test-'));
 const blobs=new MockOssStorageAdapter(directory);
 const interpreted=mode==='long'
  ? Array.from({length:9},(_,i)=>i===0?'第一张长图'.padEnd(9995,'文'):`甲乙🐈 第${i+1}张长图`.padEnd(2100,'字'))
  : ['第一张公告的正文','第二张草地上的小猫','第三张牌子上的文字'];
 const retriesOutline=mode==='retry'||mode==='long';
 const modelCalls:string[]=[];
 const automaticInputs:{runId:string;text:string}[]=[];
 const manualInputs:string[]=[];
 const upstream=createServer(async (request,response)=>{
  const chunks:Buffer[]=[];
  for await(const chunk of request)chunks.push(Buffer.from(chunk));
  const input=JSON.parse(Buffer.concat(chunks).toString());
  expect(request.headers['x-huahuo-user-id']).toBe(f.userId);
  expect(request.headers['x-huahuo-session-id']).toBe(f.scope.sessionId);
  if(request.url==='/internal/v1/ai-template-runs'){
   const runId=request.headers['x-idempotency-key'];
   if(typeof runId==='string'){
    automaticInputs.push({runId,text:input.text});
    if(retriesOutline&&automaticInputs.length===1){
     response.writeHead(429).end();
     return;
    }
    response.writeHead(200,{'content-type':'application/json'}).end(JSON.stringify({text:'基于原帖全部图片的纲要'}));
    return;
   }
   manualInputs.push(input.text);
   response.writeHead(200,{'content-type':'application/json'}).end(JSON.stringify({text:'手动生成的纲要'}));
   return;
  }
  expect(request.url).toBe('/internal/v1/image-interpretations');
  expect(input.prompt).toContain('请根据图片内容选择解读方式');
  expect(input.mimeType).toBe('image/png');
  const media=await blobs.head(new URL(input.imageUrl).pathname.split('/').at(-1)!);
  expect(media.uploadSessionId).toBeTruthy();
  modelCalls.push(media.uploadSessionId!);
  response.writeHead(200,{'content-type':'application/json'}).end(JSON.stringify({text:interpreted[modelCalls.length-1]}));
 });
 upstream.listen(0,'127.0.0.1');
 await once(upstream,'listening');
 const address=upstream.address();
 if(!address||typeof address==='string')throw new Error('LINK_IMAGE_TEST_LISTENER_MISSING');
 const workerConfig=mockOssUploadConfig({...cfg,role:'worker',tagExtractorProvider:'disabled',queuePrefix:'link-image-'+randomUUID(),
  agentBaseUrl:'http://127.0.0.1:'+address.port});
 const storage=new StorageService(worker,workerConfig,blobs);
 const assetService=new ContentAssetService(worker,'',workerConfig);
 const api=await buildApiServer({config:{...cfg,agentBaseUrl:workerConfig.agentBaseUrl}});
 const images=['z','a','y','b','x','c','w','d','v'].slice(0,interpreted.length).map(name=>`https://sns-img.xhscdn.com/${name}.png`);
 if(mode==='badHost')images[1]='https://xhscdn.com.example.test/a.png';
 const download=vi.fn(async (_url:string,file:string)=>{
  const fixture=mode==='badImage' && download.mock.calls.length===2
   ? '3c68746d6c3e' : '89504e470d0a1a0a0000000d49484452';
  await writeFile(file,Buffer.from(fixture,'hex'));
 });
 const upstreamImages=new LinkImageInterpretations(storage,download);
 const noteId='1234567890abcdef12345678', url='https://www.xiaohongshu.com/explore/'+noteId;
 const desc=mode==='caption'?'有可读正文。 #旅行[话题]#':'#旅行[话题]# #随手拍';
 const metadata=vi.fn<typeof fetch>(async()=>Response.json({code:0,data:[{note_list:[{id:noteId,title:'小红书笔记',type:'normal',desc,
  images_list:images.map(url=>({url}))}]}]}));
 const linkJobs=new LinkExtractionJobs(assetService,new LinkExtractor(new JustOneApiAdapter('fixture',metadata)));
 const provider=new AgentOutlineProvider(new AiTemplateAgentClient(workerConfig.agentBaseUrl));
 const outline=new RecordingOutlineJobs(worker,provider,assetService,upstreamImages);
 const runner=new TaskEngine(worker,15000,undefined,undefined,undefined,undefined,undefined,undefined,undefined,undefined,undefined,outline,linkJobs);
 const claim=async(id:string)=>{
  const attempt=await runner.claim(id,randomUUID());
  expect(attempt).toBeTruthy();
  return attempt!;
 };
 const headers=fixtureScopeHeaders(f.bearer), path='/api/v1/link-extractions';
 try {
  const receipt=await api.inject({method:'POST',url:path,headers:{...headers,'x-idempotency-key':randomUUID()},payload:{url}});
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
  if(mode==='images'){
   const pending=await generateManually(rawRevision);
   expect(pending.statusCode,pending.body).toBe(400);
   expect(pending.json().error.code).toBe('AI_TEMPLATE_SOURCE_INVALID');
   expect(manualInputs).toEqual([]);
  }
  if(mode==='legacy')await root.query(`UPDATE task_inputs SET body=(body::jsonb-'linkImageOutline')::text
    WHERE id=(SELECT input_id FROM tasks WHERE id=$1)`,[outlineId]);
  const attempt=await claim(outlineId);
  if(mode==='badImage'||mode==='badHost'){
   await expect(runner.execute(attempt)).rejects.toMatchObject({code:'LINK_IMAGE_INTERPRETATION_FAILED'});
   await runner.fail(attempt,'LINK_IMAGE_INTERPRETATION_FAILED',false);
   expect(await get()).toMatchObject({markdown:result.markdown,outline:{state:'failed',error:{code:'LINK_IMAGE_INTERPRETATION_FAILED'}}});
   expect(modelCalls).toHaveLength(mode==='badImage'?1:0);
   expect(download).toHaveBeenCalledTimes(mode==='badImage'?2:0);
   expect(automaticInputs).toEqual([]);
  }else{
   if(retriesOutline){
    await expect(runner.execute(attempt)).rejects.toMatchObject({code:'LINK_OUTLINE_PROVIDER_REJECTED'});
    await root.query('UPDATE tasks SET max_attempts=attempt_no WHERE id=$1',[outlineId]);
    await runner.fail(attempt,'LINK_OUTLINE_PROVIDER_REJECTED',true);
    const retry=await api.inject({method:'POST',url:'/api/v1/tasks/'+outlineId+'/retry',headers:{...headers,'x-idempotency-key':randomUUID()},payload:{stage:'runtime'}});
    expect(retry.statusCode,retry.body).toBe(200);
    await runner.execute(await claim(outlineId));
   }else await runner.execute(attempt);
   const text=mode==='caption'||mode==='legacy'?result.markdown:interpreted.join('\n\n');
   if(mode==='caption'||mode==='legacy'){
    expect(download).not.toHaveBeenCalled();
   }else{
    expect(download.mock.calls.map(call=>call[0])).toEqual(images);
    expect(modelCalls).toHaveLength(images.length);
   }
   expect(automaticInputs).toEqual(Array.from({length:retriesOutline?2:1},()=>({runId:outlineId,text})));
   expect(await get()).toMatchObject({markdown:result.markdown,outline:{state:'succeeded',markdown:'基于原帖全部图片的纲要'}});
   const saved=await contentAssets.getContentAsset(f.scope,result.contentAssetId);
   expect(saved.outlineSelection).toMatchObject({itemKey:'smart_outline',runId:outlineId});
   const manual=await generateManually(rawRevision);
   expect(manual.statusCode,manual.body).toBe(200);
   expect(manual.json().data.result).toMatchObject({sourceRevision:rawRevision,outlineMarkdown:'手动生成的纲要'});
   expect(manualInputs).toEqual([text]);
   if(mode==='images'){
    const edited=await contentAssets.putContentAssetPart(f.scope,result.contentAssetId,'raw','人工补充的新正文',saved.etag,randomUUID());
    const stale=await generateManually(rawRevision);
    expect(stale.statusCode,stale.body).toBe(409);
    expect(stale.json().error.code).toBe('AI_TEMPLATE_SOURCE_CHANGED');
    const regenerated=await generateManually(edited.parts.raw!.partRevisionId);
    expect(regenerated.statusCode,regenerated.body).toBe(200);
    expect(manualInputs).toEqual([interpreted.join('\n\n'),'人工补充的新正文']);
    expect(download).toHaveBeenCalledTimes(images.length);
   }
  }
  expect(await storage.uploads.due()).toEqual(expect.arrayContaining(modelCalls));
  const cleaner=new TemporaryUploadCleaner(worker,blobs,storage.uploads,workerConfig);
  expect(await cleaner.sweep()).toMatchObject({removed:modelCalls.length,failures:[]});
 }finally{
  await api.close(); await storage.close();
  await new Promise<void>(resolve=>upstream.close(()=>resolve()));
  await rm(directory,{recursive:true,force:true});
 }
},15000);
it('skips disabled automatic tags while preserving ContentAsset saves, content events, indexing and explicit request outcomes',async()=>{
 const u=await fixture(),settings:typeof cfg={...cfg,tagExtractorProvider:'disabled',kb:{...cfg.kb,contentAssetEnabled:true},rag:{...cfg.rag,providerMode:'mock'}};
 const service=new ContentAssetService(pool,cfg.appTokenSecret!,settings);
 const created=await service.createContentAsset(u.scope,{title:'original',parts:{raw:'first body'}},randomUUID());
 const edited=await service.updateContentAsset(u.scope,created.contentAssetId,{parts:{raw:'second body'}},created.etag,randomUUID());
 let current=await service.updateContentAsset(u.scope,created.contentAssetId,{title:'renamed'},edited.etag,randomUUID());
 expect(current).toMatchObject({title:'renamed',parts:{raw:{contentMarkdown:'second body'}}});
 expect((await root.query('SELECT count(*)::int n FROM content_jobs WHERE content_asset_id=$1',[created.contentAssetId])).rows[0].n).toBe(0);
 expect((await root.query('SELECT count(*)::int n FROM kb_content_asset_hybrid_builds WHERE source_id=$1',[created.contentAssetId])).rows[0].n).toBe(2);
 expect((await root.query('SELECT kind FROM tasks WHERE user_id=$1 ORDER BY kind',[u.userId])).rows.map(t=>t.kind)).toEqual(['content-asset.initial-outline','kb.content-asset-index','kb.content-asset-index']);
 const key=randomUUID();
 await expect(service.requestTagExtraction(u.scope,created.contentAssetId,key)).rejects.toMatchObject({statusCode:503,code:'TAG_PROVIDER_UNAVAILABLE'});
 expect((await root.query('SELECT count(*)::int n FROM api_idempotency WHERE key=$1',[key])).rows[0].n).toBe(0);
 settings.tagExtractorProvider='deterministic';
 const explicit=await service.requestTagExtraction(u.scope,created.contentAssetId,key);
 current=await service.updateContentAsset(u.scope,created.contentAssetId,{title:'enabled rename'},current.etag,randomUUID());
 expect((await root.query('SELECT count(*)::int n FROM content_jobs WHERE content_asset_id=$1',[created.contentAssetId])).rows[0].n).toBe(2);
 settings.tagExtractorProvider='disabled';
 expect(await service.requestTagExtraction(u.scope,created.contentAssetId,key)).toEqual(explicit);
 await expect(service.requestTagExtraction(u.scope,created.contentAssetId,randomUUID())).rejects.toMatchObject({code:'TAG_PROVIDER_UNAVAILABLE'});
 current=await service.updateContentAsset(u.scope,created.contentAssetId,{parts:{raw:'third body'}},current.etag,randomUUID());
 expect(current.parts.raw!.contentMarkdown).toBe('third body');
 expect((await root.query('SELECT count(*)::int n FROM content_jobs WHERE content_asset_id=$1',[created.contentAssetId])).rows[0].n).toBe(2);
 expect((await root.query('SELECT count(*)::int n FROM kb_content_asset_hybrid_builds WHERE source_id=$1',[created.contentAssetId])).rows[0].n).toBe(3);
 expect((await root.query('SELECT change_type FROM content_events WHERE user_id=$1 AND object_id=$2 ORDER BY cursor',[u.userId,created.contentAssetId])).rows.map(e=>e.change_type)).toEqual(['created','updated','updated','updated','updated']);
});
it('creates ContentAsset tag jobs alongside plain-text task inputs under hash-join query plans',async()=>{
 const f=await fixture(),isolated=poolFor({...cfg,poolMax:1});
 try{
  // One connection keeps these planner settings local to this test's service.
  await isolated.query("SELECT set_config('enable_nestloop','off',false),set_config('enable_mergejoin','off',false)");
  const text='plain task input is not JSON';
  const plain=await new TaskService(isolated,cfg.appTokenSecret!).create(f.scope,{workspaceId:f.workspaceId,text},randomUUID());
  const contentAsset=await new ContentAssetService(isolated,cfg.appTokenSecret!).createContentAsset(f.scope,{title:'mixed task inputs',parts:{raw:'readable ContentAsset body'}},randomUUID());
  expect(contentAsset.parts.raw!.contentMarkdown).toBe('readable ContentAsset body');
  expect((await root.query('SELECT count(*)::int n FROM content_jobs WHERE content_asset_id=$1',[contentAsset.contentAssetId])).rows[0].n).toBe(1);
  expect((await root.query('SELECT i.body FROM task_inputs i JOIN tasks t ON t.input_id=i.id WHERE t.id=$1',[plain.task.taskId])).rows[0].body).toBe(text);
 }finally{await isolated.end();}
});
it('validates folder, ContentAsset and tag relationship targets within the owning account',async()=>{
 const a=await fixture(),b=await fixture(),contentAssetA=await makeContentAsset(a),contentAssetB=await makeContentAsset(b);
 const foreignFolder=await contentAssets.createFolder(b.scope,{displayName:'foreign'},randomUUID());
 await expect(contentAssets.getContentAsset(a.scope,contentAssetB.contentAssetId)).rejects.toMatchObject({code:'CONTENT_ASSET_NOT_FOUND'});
 await expect(contentAssets.contentAssetTags(a.scope,contentAssetB.contentAssetId)).rejects.toMatchObject({code:'CONTENT_ASSET_NOT_FOUND'});
 expect((await contentAssets.listContentAssets(a.scope)).items.map(item=>item.contentAssetId)).toEqual([contentAssetA.contentAssetId]);
 await expect(contentAssets.createFolder(a.scope,{displayName:'missing parent',parentFolderId:randomUUID()},randomUUID())).rejects.toMatchObject({code:'PARENT_FOLDER_NOT_FOUND'});
 await expect(contentAssets.createContentAsset(a.scope,{title:'foreign folder',folderId:foreignFolder.folderId,parts:{raw:'body'}},randomUUID())).rejects.toMatchObject({code:'FOLDER_NOT_FOUND'});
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
 const create=(title:string,folderId=folder.folderId)=>contentAssets.createContentAsset(u.scope,{title,folderId,parts:{raw:'retained content'}},randomUUID());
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
 const u=await fixture(),folder=await contentAssets.createFolder(u.scope,{displayName:'parent'},randomUUID()),contentAsset=await contentAssets.createContentAsset(u.scope,{title:'child',folderId:folder.folderId,parts:{raw:'body'}},randomUUID());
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
 const updated=await contentAssets.putContentAssetPart(u.scope,contentAsset.contentAssetId,'raw','next',contentAsset.etag,key);
 expect(updated.parts.raw!.contentMarkdown).toBe('next');
 expect(await contentAssets.putContentAssetPart(u.scope,contentAsset.contentAssetId,'raw','next',contentAsset.etag,key)).toEqual(updated);
 await expect(contentAssets.putContentAssetPart(u.scope,contentAsset.contentAssetId,'raw','overwritten',contentAsset.etag,randomUUID())).rejects.toMatchObject({code:'CONTENT_ASSET_REVISION_MISMATCH'});
 expect((await contentAssets.contentAssetPart(u.scope,contentAsset.contentAssetId,'raw')).contentMarkdown).toBe('next');
 expect((await root.query('SELECT part,revision,content_markdown FROM content_asset_parts WHERE content_asset_id=$1 ORDER BY part',[contentAsset.contentAssetId])).rows).toEqual([
  {part:'germination',revision:1,content_markdown:''},{part:'outline',revision:1,content_markdown:''},{part:'raw',revision:2,content_markdown:'next'},
 ]);
});
it('keeps original text on tag task failure/stale revision and returns extracted tags for current revision',async()=>{const u=await fixture();const n=await contentAssets.createContentAsset(u.scope,{title:'中文项目 Alpha',parts:{raw:'这是一个中文项目资产 with mixed English',outline:'',germination:''}},randomUUID());const changed=await contentAssets.updateContentAsset(u.scope,n.contentAssetId,{parts:{raw:'最新内容 beta'}},n.etag,randomUUID());const task=(await root.query("SELECT task_id FROM content_jobs WHERE content_asset_id=$1 AND content_asset_revision_id=$2",[n.contentAssetId,n.contentAssetRevisionId])).rows[0];const stale=await vi.waitFor(async()=>{const attempt=await engine.claim(task.task_id,randomUUID());expect(attempt).not.toBeNull();return attempt!;},{timeout:3000,interval:20});await engine.execute(stale!);const tags=(await root.query('SELECT count(*)::int n FROM content_asset_tags WHERE content_asset_id=$1',[n.contentAssetId])).rows[0].n;expect(tags).toBe(0);const task2=(await root.query("SELECT task_id FROM content_jobs WHERE content_asset_id=$1 AND content_asset_revision_id=$2",[n.contentAssetId,changed.contentAssetRevisionId])).rows[0];const current=await vi.waitFor(async()=>{const attempt=await engine.claim(task2.task_id,randomUUID());expect(attempt).not.toBeNull();return attempt!;},{timeout:3000,interval:20});await engine.execute(current);expect((await root.query('SELECT count(*)::int n FROM content_asset_tags WHERE content_asset_id=$1',[n.contentAssetId])).rows[0].n).toBeGreaterThan(0);expect((await contentAssets.getContentAsset(u.scope,n.contentAssetId)).parts.raw!.contentMarkdown).toBe('最新内容 beta');});
it('imports only extracted text and rejects binary formats without creating placeholder contentAssets',async()=>{
 const u=await fixture(),content='  已提取正文 😀\n\n第二段\n';
 for(const mimeType of ['text/plain','text/markdown']){
  const ready=await contentAssets.importContentAsset(u.scope,{title:'导入',mimeType,content},randomUUID());
  expect(ready.status).toBe('ready');expect(ready.contentAsset.parts.raw!.contentMarkdown).toBe(content);
 }
 for(const mimeType of ['application/pdf','application/vnd.openxmlformats-officedocument.wordprocessingml.document','text/x-markdown'])
  await expect(contentAssets.importContentAsset(u.scope,{title:'不支持',mimeType,content},randomUUID())).rejects.toMatchObject({code:'IMPORT_CONTENT_TYPE_UNSUPPORTED'});
 for(const invalid of ['', ' \n\t '])
  await expect(contentAssets.importContentAsset(u.scope,{title:'空正文',mimeType:'text/plain',content:invalid},randomUUID())).rejects.toMatchObject({code:'IMPORT_CONTENT_INVALID'});
 await expect(contentAssets.importContentAsset(u.scope,{title:'超限规范正文',mimeType:'text/plain',content:'x'.repeat(500001)},randomUUID())).rejects.toMatchObject({code:'CONTENT_ASSET_CONTENT_TOO_LARGE'});
 expect((await root.query('SELECT count(*)::int n FROM content_assets WHERE user_id=$1',[u.userId])).rows[0].n).toBe(2);
});
it('HTTP text imports reject file payloads, preserve replay and enforce account ownership',async()=>{
 const u=await fixture(),other=await fixture(),app=await buildApiServer({config:cfg});
 const url=`/api/v1/content-asset-imports`,headers={...fixtureScopeHeaders(u.bearer),'x-idempotency-key':randomUUID()};
 const payload={title:'提取结果',mimeType:'text/markdown',content:'# 外部提取结果\n\n正文 😀\n',sourceUrl:'https://fixture.test/original.pdf'};
 try{
  for(const invalid of [
   {...payload,contentBase64:'UEsDBAoAAAAAAA=='},
   {...payload,mimeType:'application/pdf'},
   {...payload,mimeType:'application/vnd.openxmlformats-officedocument.wordprocessingml.document'},
   {title:payload.title,mimeType:payload.mimeType,sourceUrl:payload.sourceUrl},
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
it('content navigation and explicit relations expose evidence-based graph edges',async()=>{const u=await fixture();const a=await contentAssets.createContentAsset(u.scope,{title:'A',parts:{raw:'alpha',outline:'',germination:''}},randomUUID());const b=await contentAssets.createContentAsset(u.scope,{title:'B',parts:{raw:'beta',outline:'',germination:''}},randomUUID());const rel=await contentAssets.createContentAssetRelation(u.scope,a.contentAssetId,{targetContentAssetId:b.contentAssetId,relationType:'references',rationale:'explicit source'},randomUUID());expect(rel.origin).toBe('explicit');expect((await contentAssets.contentAssetRelations(u.scope,a.contentAssetId)).items).toHaveLength(1);expect((await contentAssets.navigation(u.scope,'graph')).nodes.length).toBeGreaterThanOrEqual(2);});
it('uses only effective tags for graph edges and keeps other contentAssets unchanged after removal',async()=>{const u=await fixture();const a=await contentAssets.createContentAsset(u.scope,{title:'A',parts:{raw:'alpha',outline:'',germination:''}},randomUUID());const b=await contentAssets.createContentAsset(u.scope,{title:'B',parts:{raw:'beta',outline:'',germination:''}},randomUUID());const c=await contentAssets.createContentAsset(u.scope,{title:'C',parts:{raw:'gamma',outline:'',germination:''}},randomUUID());const at=await contentAssets.replaceContentAssetTags(u.scope,a.contentAssetId,['AI','内容创作'],`"tags-${a.contentAssetId}-0"`,randomUUID());const bt=await contentAssets.replaceContentAssetTags(u.scope,b.contentAssetId,['内容创作','短视频'],`"tags-${b.contentAssetId}-0"`,randomUUID());await contentAssets.replaceContentAssetTags(u.scope,c.contentAssetId,['旅行'],`"tags-${c.contentAssetId}-0"`,randomUUID());let graph=await contentAssets.navigation(u.scope,'graph',{maxNodes:20,maxEdges:20});const shared=edgeList(graph).find(edge=>edge.relationType==='co_tagged'&&edge.evidence?.sharedTags?.some(tag=>tag.tagName==='内容创作'));expect(shared).toBeTruthy();expect(edgeList(graph).some(edge=>edge.relationType==='co_tagged'&&(edge.source===a.contentAssetId&&edge.target===c.contentAssetId||edge.source===c.contentAssetId&&edge.target===a.contentAssetId))).toBe(false);const sharedTag=at.tags.find(x=>x.displayName==='内容创作')!;const after=await contentAssets.removeContentAssetTag(u.scope,a.contentAssetId,sharedTag.tagId,at.tagEtag,randomUUID());expect(after.tags.map(x=>x.displayName)).toEqual(['AI']);graph=await contentAssets.navigation(u.scope,'graph',{maxNodes:20,maxEdges:20});expect(edgeList(graph).some(edge=>edge.relationType==='co_tagged'&&edge.evidence?.sharedTags?.some(tag=>tag.tagName==='内容创作'))).toBe(false);expect((await contentAssets.contentAssetTags(u.scope,b.contentAssetId)).tags.map(x=>x.displayName)).toEqual(['内容创作','短视频']);expect(bt.tagSetVersion).toBe(1);});
it('manual tag changes fence old extraction and keep suggestions separate',async()=>{const u=await fixture();const n=await contentAssets.createContentAsset(u.scope,{title:'标签素材',parts:{raw:'原始内容 alpha',outline:'',germination:''}},randomUUID());const manual=await contentAssets.replaceContentAssetTags(u.scope,n.contentAssetId,['用户标签'],`"tags-${n.contentAssetId}-0"`,randomUUID());const task=(await root.query("SELECT task_id FROM content_jobs WHERE content_asset_id=$1 AND content_asset_revision_id=$2",[n.contentAssetId,n.contentAssetRevisionId])).rows[0];const attempt=await engine.claim(task.task_id,randomUUID());expect(attempt).not.toBeNull();await engine.execute(attempt!);const tags=await contentAssets.contentAssetTags(u.scope,n.contentAssetId);expect(tags.tags.map(x=>x.displayName)).toEqual(['用户标签']);expect(tags.suggestions.length).toBe(0);expect(tags.tagSetVersion).toBe(manual.tagSetVersion);const changed=await contentAssets.updateContentAsset(u.scope,n.contentAssetId,{parts:{raw:'新正文 beta'}},n.etag,randomUUID());const task2=(await root.query("SELECT task_id FROM content_jobs WHERE content_asset_id=$1 AND content_asset_revision_id=$2",[n.contentAssetId,changed.contentAssetRevisionId])).rows[0];const attempt2=await engine.claim(task2.task_id,randomUUID());await engine.execute(attempt2!);expect((await contentAssets.contentAssetTags(u.scope,n.contentAssetId)).tags.map(x=>x.displayName)).toEqual(['用户标签']);expect((await contentAssets.getContentAsset(u.scope,n.contentAssetId)).parts.raw!.contentMarkdown).toBe('新正文 beta');});
it('HTTP tag CRUD uses tag ETags, scoped rename, replay and App navigation/search shapes',async()=>{
 const u=await fixture(),other=await fixture();const app=await buildApiServer({config:cfg});
 try{
  const base='/api/v1',auth={...fixtureScopeHeaders(u.bearer)};
  const created=await app.inject({method:'POST',url:base+'/content-assets',headers:{...auth,'x-idempotency-key':randomUUID()},payload:{title:'HTTP 素材',parts:{raw:'正文 keyword'}}});expect(created.statusCode,created.body).toBe(200);const n=created.json().data;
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
  const search=await app.inject({method:'POST',url:base+'/content-assets/search',headers:{...auth,'x-idempotency-key':randomUUID()},payload:{query:'keyword',mode:'hybrid'}});expect(search.statusCode,search.body).toBe(200);expect(search.json().data).toMatchObject({mode:'hybrid',keywordReadiness:'current',vectorReadiness:'current',vectorStatus:'ready'});expect(search.json().data.results).toEqual([]); // No ContentAsset build exists in this tag-only fixture; real indexed search is covered by knowledge-base.test.ts.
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
it('re-extraction after manual edits only suggests, explicit application and duplicate completion are idempotent',async()=>{
 const u=await fixture(),n=await makeContentAsset(u);await contentAssets.replaceContentAssetTags(u.scope,n.contentAssetId,['人工'],`"tags-${n.contentAssetId}-0"`,randomUUID());
 const job=await contentAssets.requestTagExtraction(u.scope,n.contentAssetId,randomUUID());expect((await contentAssets.requestTagExtraction(u.scope,n.contentAssetId,randomUUID())).taskId).toBe(job.taskId);
 const attempt=await engine.claim(job.taskId,randomUUID());expect(await engine.execute(attempt!)).toBe(true);expect(await engine.execute(attempt!)).toBe(false);
 const view=await contentAssets.contentAssetTags(u.scope,n.contentAssetId);expect(view.tags.map(t=>t.displayName)).toEqual(['人工']);expect(view.suggestions).toHaveLength(1);
 const key=randomUUID(),suggestion=view.suggestions[0]!;const applied=await contentAssets.applyTagSuggestion(u.scope,n.contentAssetId,suggestion.suggestionId,view.tagEtag,key);
 expect(applied.tags.map(t=>t.displayName)).toEqual([...suggestion.labels].sort());expect(applied.suggestions).toHaveLength(0);
 expect(await contentAssets.applyTagSuggestion(u.scope,n.contentAssetId,suggestion.suggestionId,view.tagEtag,key)).toEqual(applied);
 expect((await root.query('SELECT count(*)::int n FROM task_results WHERE task_id=$1',[job.taskId])).rows[0].n).toBe(1);
});
it.each(['manual','revision','delete','folder'] as const)('fences tag results correctly when %s changes during extraction',async(mode)=>{
 const u=await fixture();const folder=mode==='folder'?await contentAssets.createFolder(u.scope,{displayName:'folder'},randomUUID()):null;
 const n=await contentAssets.createContentAsset(u.scope,{title:'素材',folderId:folder?.folderId,parts:{raw:'正文 alpha'}},randomUUID());
 const provider:TagExtractor={provider:'race-fixture',async extract(){
  if(mode==='manual')await contentAssets.replaceContentAssetTags(u.scope,n.contentAssetId,[],`"tags-${n.contentAssetId}-0"`,randomUUID());
  if(mode==='revision')await contentAssets.updateContentAsset(u.scope,n.contentAssetId,{parts:{raw:'新正文'}},n.etag,randomUUID());
  if(mode==='delete')await contentAssets.deleteContentAsset(u.scope,n.contentAssetId,n.etag,randomUUID());
  if(mode==='folder')await contentAssets.deleteFolder(u.scope,folder!.folderId,folder!.etag,randomUUID());
  return {provider:this.provider,labels:['不能复活']};
 }};
 const e=new TaskEngine(worker,15000,undefined,undefined,provider),job=await jobFor(n.contentAssetId);const a=await e.claim(job,randomUUID());await e.execute(a!);
 expect((await contentAssets.contentAssetTags(u.scope,n.contentAssetId)).tags.map(t=>t.displayName)).toEqual(mode==='folder'?['不能复活']:[]);
 expect((await root.query('SELECT outcome FROM content_jobs WHERE task_id=$1',[job])).rows[0].outcome).toBe(mode==='folder'?'applied':'stale');
 expect((await root.query('SELECT count(*)::int n FROM content_asset_parts WHERE content_asset_id=$1',[n.contentAssetId])).rows[0].n).toBeGreaterThanOrEqual(3);
});
it('rejects tag task inputs without the current captured version',async()=>{
 const u=await fixture(),n=await makeContentAsset(u),id=await jobFor(n.contentAssetId);
 await root.query("UPDATE task_inputs SET body=(body::jsonb-'tagSetVersion')::text WHERE id=(SELECT input_id FROM tasks WHERE id=$1)",[id]);
 const attempt=await engine.claim(id,randomUUID());await engine.execute(attempt!);
 expect((await root.query('SELECT state,error_code,retryable FROM tasks WHERE id=$1',[id])).rows[0]).toMatchObject({state:'failed',error_code:'TAG_INPUT_INVALID',retryable:false});
 expect((await contentAssets.contentAssetTags(u.scope,n.contentAssetId)).tags).toEqual([]);
});
it('expired attempt cannot write tags/results; disabled, malformed and failed providers preserve original text',async()=>{
 const u=await fixture();
 for(const provider of [undefined,{provider:'bad-fixture',async extract(){return {provider:this.provider,labels:['ok',12]};}},{provider:'error-fixture',async extract(){throw new Error('offline');}}] as Array<TagExtractor|undefined>){
  const n=await makeContentAsset(u),e=new TaskEngine(worker,15000,undefined,undefined,provider),id=await jobFor(n.contentAssetId),a=await e.claim(id,randomUUID());await e.execute(a!);
  expect((await contentAssets.getContentAsset(u.scope,n.contentAssetId)).parts.raw!.contentMarkdown).toBe('正文 alpha');expect((await contentAssets.contentAssetTags(u.scope,n.contentAssetId)).tags).toEqual([]);
  expect((await root.query('SELECT state,error_code FROM tasks WHERE id=$1',[id])).rows[0]).toMatchObject({state:provider?.provider==='error-fixture'?'retry_scheduled':'failed',error_code:provider?.provider==='bad-fixture'?'TAG_OUTPUT_INVALID':'TAG_PROVIDER_UNAVAILABLE'});
 }
 const n=await makeContentAsset(u),id=await jobFor(n.contentAssetId),attempt=await engine.claim(id,randomUUID());await root.query("UPDATE tasks SET lease_until=now()-interval '1 second' WHERE id=$1",[id]);expect(await engine.execute(attempt!)).toBe(false);expect((await contentAssets.contentAssetTags(u.scope,n.contentAssetId)).tagSetVersion).toBe(0);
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
