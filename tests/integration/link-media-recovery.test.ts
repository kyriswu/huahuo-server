import { createTestTaskEngine } from '../support/task-engine.js';
import { randomUUID } from 'node:crypto';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, afterEach, beforeAll, beforeEach, expect, it, vi } from 'vitest';
import { isolatedDatabaseFixture } from '../support/isolated-database.js';
import { createLinkExtractor } from '../../src/integrations/link-resolution/index.js';
import { LinkExtractor, type LinkNode } from '../../src/lib/link-extraction/index.js';
import { LinkExtractionJobs, submitLink } from '../../src/modules/content-assets/link-import.js';
import { LinkMediaJobs } from '../../src/modules/content-assets/link-media.js';
import { ContentAssetService } from '../../src/modules/content-assets/service.js';
import { BillingService } from '../../src/modules/billing/service.js';
import { prepareLinkMediaObject } from '../../src/modules/tasks/audio-object.js';
import { createTaskScheduler } from '../../src/apps/task-workflows.js';
import { TaskService } from '../../src/modules/tasks/service.js';
import { poolFor } from '../../src/plugins/dependencies.js';
import { loadTestConfig } from '../sms-fixture.js';
import { MockOssStorageAdapter, testOssConfig } from '../support/oss-upload.js';
import { insertFixtureSession, insertFixtureUser, testJwtEnv } from './jwt-fixture.js';

const databases=isolatedDatabaseFixture('link');
let database:ReturnType<typeof databases.open>;
const env = {...process.env,...testJwtEnv,APP_ENV:'test',LOG_LEVEL:'silent',APP_TOKEN_SECRET:'local-link-media-recovery-test-secret',
  APP_PUBLIC_BASE_URL:'http://127.0.0.1:3000', STORAGE_DRIVER:'aliyun-oss',
  STORAGE_ALIYUN_OSS_BUCKET:testOssConfig.bucket, STORAGE_ALIYUN_OSS_ENDPOINT:testOssConfig.endpoint,
  FUNASR_COMPUTE_PROVIDER:'fixed',FUNASR_COMPUTE_FIXED_BASE_URL:'http://127.0.0.1:12090',
  FUNASR_COMPUTE_CALLBACK_ORIGIN:'http://127.0.0.1:3000',FUNASR_API_TOKEN:'test-token',
  FUNASR_CALLBACK_SECRET:'link-media-recovery-callback-secret',FUNASR_TASK_CREDITS:'0'};
let workerConfig:ReturnType<typeof loadTestConfig>;
let root:ReturnType<typeof poolFor>,api:ReturnType<typeof poolFor>,worker:ReturnType<typeof poolFor>,scheduling:ReturnType<typeof poolFor>;
let scheduler:ReturnType<typeof createTaskScheduler>,assets:ContentAssetService;
let tmp:string;
beforeAll(()=>databases.prepare(),30_000);
beforeEach(async()=>{
  database=databases.open();
  const apiConfig=loadTestConfig('api-server',{...env,DATABASE_URL:database.url('API')});
  workerConfig=loadTestConfig('worker',{...env,DATABASE_URL:database.url('WORKER')});
  root=poolFor(loadTestConfig('migrate',{DATABASE_URL:database.url('MIGRATION')}));
  api=poolFor(apiConfig);
  worker=poolFor(workerConfig);
  scheduling=poolFor(loadTestConfig('scheduler',{...env,DATABASE_URL:database.url('SCHEDULER')}));
  scheduler=createTaskScheduler(scheduling,{publish:async()=>{}});
  assets=new ContentAssetService(api,env.APP_TOKEN_SECRET,apiConfig);
  tmp=await mkdtemp(join(tmpdir(),'link-media-recovery-'));
},15_000);
afterEach(async()=>{
  try{
    await Promise.all([root?.end(),api?.end(),worker?.end(),scheduling?.end()]);
  }finally{
    try{if(tmp)await rm(tmp,{recursive:true,force:true});}
    finally{database?.close();}
  }
},20_000);
afterAll(()=>databases.close(),15_000);

async function scenario(options: {parts?:number; loseFirstAck?:boolean; extractor?:LinkExtractor; url?:string; credits?:number} = {}) {
  const userId = await insertFixtureUser(root), scope = {userId,sessionId:randomUUID(),traceId:randomUUID()};
  await insertFixtureSession(root,userId,scope.sessionId);
  // Each scenario owns its object-store bucket and database.
  const config = {...workerConfig,storageAliyunOss:{...workerConfig.storageAliyunOss!,bucket:'fixture-' + randomUUID()}};
  const storage = new MockOssStorageAdapter(tmp);
  const nodes: LinkNode[] = [{kind:'markdown',value:'before'}];
  for (let i=0; i<(options.parts ?? 1); i++) nodes.push({kind:'media',id:String(i),format:'video',url:'https://cdn.example/'+i});
  const resolve = vi.fn(async () => ({title:'分段视频',nodes}));
  const convert = vi.fn(async (_url:string, wav:string) => writeFile(wav,Buffer.alloc(128)));
  let lose = options.loseFirstAck;
  const media = new LinkMediaJobs(worker,config,storage,(input,s,signal,publish) => prepareLinkMediaObject(input,s,signal,
    operation => publish!(async () => {
      const object = await operation();
      if (lose) { lose = false; throw new Error('SIMULATED_PUBLICATION_CRASH'); }
      return object;
    }),convert));
  const links = new LinkExtractionJobs(new ContentAssetService(worker,'',config),options.extractor ?? new LinkExtractor({resolve}),media);
  if (options.credits) {
    config.billingMode='development';
    assets.config!.linkTranscriptCredits=options.credits;
  }
  const engine = createTestTaskEngine(worker, 60_000, { billing:new BillingService(worker,config),asr: {execute:async () => false}, links });
  const {taskId} = await submitLink(assets,scope,randomUUID(),{sourceKind:'home_upload',url:options.url ?? 'https://www.douyin.com/video/12345'});
  const claim = (id: string = taskId) => engine.claim(id,randomUUID());
  const claimRequired=(id:string=taskId)=>vi.waitFor(async()=>{
    const attempt=await claim(id);
    expect(attempt,'link task must become claimable').not.toBeNull();
    return attempt!;
  },{timeout:5000,interval:50});
  const run = async () => engine.execute(await claimRequired());
  const parts = async () => (await root.query<{asr_task_id:string|null;resource_id:string;output_version:string|null}>(`
    SELECT asr_task_id,resource_id,output_version FROM link_media_parts WHERE link_task_id=$1 ORDER BY node_index`,[taskId])).rows;
  return {scope,taskId,engine,media,storage,parts,resolve,convert,claim,claimRequired,run};
}

it.each(['done','cancel','empty'] as const)('resumes DataXAPI after a manual switch, settles once and skips local ASR (%s)',async outcome=>{
  const linkProviders:NonNullable<typeof workerConfig.linkProviders>={
    douyin:'justone',xiaohongshu:'justone',bilibili:'justone',wechat:'justone',wechat_channels:'dataxapi',
  };
  const reply=(item:unknown)=>Response.json({code:'ok',meta:{result_status:'complete'},data:{item}});
  const fetchImpl=vi.fn<typeof fetch>()
    .mockResolvedValueOnce(reply({status:'processing',job:'job-1',retry_after_seconds:3}))
    .mockResolvedValueOnce(reply({status:'done',post_id:'18446744073709551610',post:{title:'天空'},
      text:outcome==='empty'?'':'蓝色天空'}));
  const extractor=createLinkExtractor({linkProviders,dataXApiKey:'fixture'},undefined,fetchImpl);
  const f=await scenario({extractor,url:'https://weixin.qq.com/sph/abc',credits:1});
  await f.run();
  const credits=async()=> (await root.query('SELECT status FROM credit_reservations WHERE task_id=$1',[f.taskId])).rows;
  expect(await credits()).toEqual([{status:'reserved'}]);
  expect(await f.claim()).toBeNull();
  linkProviders.wechat_channels='justone';
  if(outcome==='cancel'){
    await new TaskService(api,env.APP_TOKEN_SECRET).mutate(f.scope,f.taskId,'cancel',randomUUID(),{});
    expect(await credits()).toEqual([{status:'released'}]);
    expect(fetchImpl).toHaveBeenCalledTimes(1);
    return;
  }
  await root.query('UPDATE tasks SET available_at=now() WHERE id=$1',[f.taskId]);
  await f.run();
  expect(fetchImpl).toHaveBeenCalledTimes(2);
  expect(new URL(String(fetchImpl.mock.calls[1]![0])).searchParams.get('job')).toBe('job-1');
  expect(await f.parts()).toEqual([]);
  expect(f.convert).not.toHaveBeenCalled();
  expect(await credits()).toEqual([{status:outcome==='empty'?'released':'committed'}]);
  const saved=await root.query(`SELECT j.source_content_type,p.content_markdown,o.kind FROM content_jobs j
    JOIN content_asset_parts p ON p.content_asset_id=j.content_asset_id AND p.part='raw'
    JOIN tasks o ON o.id=j.outline_task_id AND o.user_id=$2 WHERE j.task_id=$1`,[f.taskId,f.scope.userId]);
  expect(saved.rows).toEqual(outcome==='empty'?[]:[
    {source_content_type:'video',content_markdown:'蓝色天空',kind:'content-asset.link-outline'},
  ]);
});

it('parks without spending attempts, cancels the in-flight child and keeps its WAV until settlement',async () => {
  const f = await scenario();
  await f.run();
  const [part] = await f.parts();
  const events = () => root.query('SELECT state,attempt_no,event_sequence FROM tasks WHERE id=$1',[f.taskId]);
  const parked = (await events()).rows[0];
  expect(parked).toMatchObject({state:'waiting_external',attempt_no:1});
  expect(await f.claim()).toBeNull();
  await scheduler.recover();
  expect((await events()).rows[0]).toEqual(parked);
  await new TaskService(api,env.APP_TOKEN_SECRET).mutate(f.scope,f.taskId,'cancel',randomUUID(),{});
  expect((await events()).rows[0]?.state).toBe('cancelled');
  expect((await root.query('SELECT state FROM tasks WHERE id=$1',[part!.asr_task_id])).rows[0].state).toBe('cancel_requested');
  await f.media.cleanTemporaryAudio(10);
  expect((await f.storage.head(part!.resource_id)).version).toBe(part!.output_version);
  // A remote reconciler settling cancellation is covered independently by the FunASR integration suite.
  await root.query("UPDATE tasks SET state='cancelled' WHERE id=$1",[part!.asr_task_id]);
  await vi.waitFor(async()=>{
    expect(await f.media.cleanTemporaryAudio(10)).toEqual([]);
    await expect(f.storage.head(part!.resource_id)).rejects.toMatchObject({code:'NoSuchKey'});
  },{timeout:5000,interval:50});
  expect(await f.media.cleanTemporaryAudio(10)).toEqual([]);
});

it('recovers an acknowledged OSS PUT with no recorded version after the provider URL has expired',async () => {
  const f = await scenario({loseFirstAck:true});
  await expect(f.run()).rejects.toThrow('SIMULATED_PUBLICATION_CRASH');
  const [part] = await f.parts();
  expect(part!.output_version).toBeNull();
  const published = await f.storage.head(part!.resource_id);
  f.resolve.mockRejectedValue(new Error('SOURCE_GONE'));
  await root.query("UPDATE tasks SET lease_until='1900-01-01' WHERE id=$1",[f.taskId]);
  await scheduler.recover();
  await f.run();
  const [recovered] = await f.parts();
  expect(recovered!.output_version).toBe(published.version);
  expect(recovered!.asr_task_id).toBeTruthy();
  expect(f.resolve).toHaveBeenCalledTimes(1);
  expect(f.convert).toHaveBeenCalledTimes(1);
});

it('cleans a lost-acknowledgement publication on cancellation only after its immutable identity matches',async () => {
  const f = await scenario({loseFirstAck:true});
  await expect(f.run()).rejects.toThrow('SIMULATED_PUBLICATION_CRASH');
  const [part] = await f.parts();
  const key = part!.resource_id;
  expect(part!.output_version).toBeNull();
  const own = await f.storage.head(key);
  await new TaskService(api,env.APP_TOKEN_SECRET).mutate(f.scope,f.taskId,'cancel',randomUUID(),{});
  await root.query("UPDATE tasks SET lease_until='1900-01-01' WHERE id=$1",[f.taskId]);
  await scheduler.recover();
  f.storage.setHeadMetadata(key,{uploadSessionId:'another-publication'});
  expect(await f.media.cleanTemporaryAudio(10)).toContain(key);
  expect((await f.storage.head(key)).version).toBe(own.version);
  f.storage.setHeadMetadata(key,{uploadSessionId:own.uploadSessionId});
  await root.query("UPDATE link_media_parts SET cleanup_after='1900-01-01' WHERE resource_id=$1",[key]);
  expect(await f.media.cleanTemporaryAudio(10)).toEqual([]);
  await expect(f.storage.head(key)).rejects.toMatchObject({code:'NoSuchKey'});
});

it('drains multiple cleanup batches for one user while leaving active link audio alone',async () => {
  const f = await scenario();
  await f.run();
  const [active] = await f.parts();
  const {rows:[owner]} = await root.query('SELECT output_bucket FROM link_media_parts WHERE resource_id=$1',[active!.resource_id]);
  const file = join(tmp,randomUUID());
  await writeFile(file,Buffer.alloc(128));
  const keys: string[] = [];
  for (let i=0; i<11; i++) {
    const id = randomUUID(), key = randomUUID();
    await f.storage.putFile(key,file,'audio/wav',key);
    const object = await f.storage.head(key);
    await root.query(`INSERT INTO tasks(id,user_id,kind,queue,state,trace_id)
      VALUES ($1,$2,'content-asset.link-extract','extraction','cancelled',$3)`,[id,f.scope.userId,f.scope.traceId]);
    await root.query(`INSERT INTO link_media_parts(link_task_id,node_index,resource_id,output_identity,output_bucket,
      output_version,output_bytes,cleanup_after) VALUES($1,0,$2,$3,$4,$5,$6,'1900-01-01')`,[id,key,key,owner.output_bucket,object.version,object.bytes]);
    keys.push(key);
  }
  const due = () => root.query('SELECT 1 FROM link_media_parts WHERE resource_id=ANY($1::uuid[]) AND cleanup_after IS NOT NULL',[keys]);
  expect(await f.media.cleanTemporaryAudio(10)).toEqual([]);
  expect((await due()).rowCount).toBe(1);
  expect(await f.media.cleanTemporaryAudio(10)).toEqual([]);
  expect((await due()).rowCount).toBe(0);
  for (const key of keys) await expect(f.storage.head(key)).rejects.toMatchObject({code:'NoSuchKey'});
  expect((await f.storage.head(active!.resource_id)).version).toBe(active!.output_version);
});

it('preserves completed parts and stops before admitting the third part when the second fails',async () => {
  const f = await scenario({parts:3});
  await f.run();
  let parts = await f.parts();
  const firstChild = parts[0]!.asr_task_id;
  expect(firstChild).toBeTruthy();
  const first = await f.claimRequired(firstChild!);
  expect(await f.engine.finish(first,'0'.repeat(64),5,async tx => {
    await tx.query("UPDATE funasr_jobs SET transcript=$2,finished_at=now() WHERE task_id=$1",[first.task.id,JSON.stringify({text:'first'})]);
  })).toBe(true);
  await root.query("UPDATE task_outbox SET status='sent',sent_at='1900-01-01' WHERE task_id=$1",[f.taskId]);
  // The parent becomes eligible at the database's persisted continuation deadline.
  await vi.waitFor(async()=>{
    await scheduler.recover();
    expect((await root.query("SELECT 1 FROM task_outbox WHERE task_id=$1 AND status='pending'",[f.taskId])).rowCount).toBe(1);
  },{timeout:5000,interval:50});
  await f.run();
  parts = await f.parts();
  expect(parts[0]!.asr_task_id).toBe(first.task.id);
  expect(parts[1]!.asr_task_id).toBeTruthy();
  const second = await f.claimRequired(parts[1]!.asr_task_id!);
  expect(await f.engine.fail(second,'FUNASR_NO_SPEECH',false)).toBe(true);
  await f.run();
  expect((await root.query('SELECT state,error_code FROM tasks WHERE id=$1',[f.taskId])).rows[0])
    .toEqual({state:'failed',error_code:'FUNASR_NO_SPEECH'});
  expect((await f.parts())[2]!.asr_task_id).toBeNull();
  expect((await root.query('SELECT 1 FROM content_assets WHERE user_id=$1',[f.scope.userId])).rowCount).toBe(0);
  await vi.waitFor(async()=>{
    expect(await f.media.cleanTemporaryAudio(10)).toEqual([]);
    for (const part of parts.slice(0,2)) await expect(f.storage.head(part.resource_id)).rejects.toMatchObject({code:'NoSuchKey'});
  },{timeout:5000,interval:50});
},15_000);

it.each(['douyin','xiaohongshu','bilibili'] as const)('uses one local ASR child for DataXAPI %s and saves its transcript',async platform=>{
  const id='1234567890abcdef12345678', media='https://cdn.example/365/video.mp4';
  const urls={douyin:'https://www.douyin.com/video/123',xiaohongshu:'https://www.xiaohongshu.com/explore/'+id,
    bilibili:'https://www.bilibili.com/video/BV123'};
  const fetchImpl=vi.fn<typeof fetch>(async input=>{
    const url=new URL(String(input));
    if(url.hostname==='api.bilibili.com')return Response.json({code:0,data:{bvid:'BV123',title:'稿件',state:0,
      rights:{pay:0},videos:1,pages:[{page:1,cid:365,part:'完整视频'}]}});
    const item=platform==='bilibili'?{post_id:'BV123',type:'video',files:[{kind:'audio',codec:'aac',url:media}]}:
      {type:'video',id:platform==='douyin'?'123':id,title:'视频',text:'视频描述',ext:{video_url:media,srt:'外部字幕'}};
    return Response.json({code:'ok',meta:{result_status:'complete'},data:{item}});
  });
  const extractor=createLinkExtractor({linkProviders:{
    douyin:'dataxapi',xiaohongshu:'dataxapi',bilibili:'dataxapi',wechat:'justone',wechat_channels:'dataxapi',
  },dataXApiKey:'fixture'},undefined,fetchImpl);
  const f=await scenario({extractor,url:urls[platform]});
  await f.run();
  const parts=await f.parts();
  expect(parts).toHaveLength(1);
  expect(f.convert.mock.calls[0]?.[0]).toBe(media);
  const child=await f.claimRequired(parts[0]!.asr_task_id!);
  await f.engine.finish(child,'0'.repeat(64),5,async tx=>{
    await tx.query('UPDATE funasr_jobs SET transcript=$2,finished_at=now() WHERE task_id=$1',
      [child.task.id,JSON.stringify({text:'内部转写'})]);
  });
  await f.run();
  expect(f.convert).toHaveBeenCalledTimes(1);
  expect(fetchImpl.mock.calls.filter(([u])=>new URL(String(u)).hostname==='api.dataxapi.com')).toHaveLength(1);
  expect(fetchImpl.mock.calls.some(([u])=>String(u).includes('/transcript/'))).toBe(false);
  const result=await root.query(`SELECT j.source_content_type,p.content_markdown,o.kind FROM content_jobs j
    JOIN content_asset_parts p ON p.content_asset_id=j.content_asset_id AND p.part='raw'
    JOIN tasks o ON o.id=j.outline_task_id AND o.user_id=$2 WHERE j.task_id=$1`,[f.taskId,f.scope.userId]);
  const markdown=platform==='bilibili'?'## 完整视频\n\n内部转写':'内部转写';
  expect(result.rows).toEqual([{source_content_type:'video',content_markdown:markdown,kind:'content-asset.link-outline'}]);
});

it.each(['xiaohongshu','wechat_channels'])('saves one %s video asset after transcription without repeating provider calls',async platform=>{
  const id='1234567890abcdef12345678', media='https://cdn.example/video.mp4';
  const card={note_id:id,type:'video',title:'笔记',video:{media:{stream:{h264:[{master_url:media,audio_codec:'aac'}]}}}};
  const channels=platform==='wechat_channels';
  const fetchImpl=channels ? vi.fn<typeof fetch>()
    .mockResolvedValueOnce(Response.json({code:0,data:{object_id:'18446744073709551610',title:'视频号'}}))
    .mockResolvedValueOnce(Response.json({code:0,data:{download_url:media}}))
    : vi.fn<typeof fetch>()
    .mockResolvedValueOnce(Response.redirect('https://www.xiaohongshu.com/discovery/item/'+id))
    .mockResolvedValueOnce(Response.json({code:200,data:{success:true,code:0,data:{items:[{id,note_card:card}]}}}));
  const extractor=createLinkExtractor({linkProviders:{
    douyin:'justone',xiaohongshu:'tikhub',bilibili:'justone',wechat:'justone',wechat_channels:'justone',
  },justOneApiToken:'fixture',tikHubApiToken:'fixture'},undefined,fetchImpl);
  const f=await scenario({extractor,url:channels?'https://weixin.qq.com/sph/abc':'https://xhslink.com/o/share'});
  await f.run();
  expect(f.convert.mock.calls[0]?.[0]).toBe(media);
  const child=await f.claimRequired((await f.parts())[0]!.asr_task_id!);
  await f.engine.finish(child,'0'.repeat(64),5,async tx=>{
    await tx.query('UPDATE funasr_jobs SET transcript=$2,finished_at=now() WHERE task_id=$1',[child.task.id,JSON.stringify({text:'hello'})]);
  });
  await f.run();
  expect(fetchImpl).toHaveBeenCalledTimes(2);
  expect(f.convert).toHaveBeenCalledTimes(1);
  expect((await root.query(`SELECT t.state,j.source_platform,j.source_content_type,p.content_markdown FROM tasks t
    JOIN content_jobs j ON j.task_id=t.id JOIN content_assets a ON a.content_asset_id=j.content_asset_id
    JOIN content_asset_parts p ON p.content_asset_id=a.content_asset_id AND p.part='raw'
    WHERE t.id=$1 AND a.user_id=$2 AND a.state='active'`,[f.taskId,f.scope.userId])).rows)
    .toEqual([{state:'succeeded',source_platform:platform,source_content_type:'video',content_markdown:'hello'}]);
});

it.each([false,true])('resumes a Bilibili import after a manual switch without repeating the first ASR (changed directory %s)',async changed=>{
  const linkProviders: NonNullable<typeof workerConfig.linkProviders> = {
    douyin:'justone',xiaohongshu:'justone',bilibili:'justone',wechat:'justone',wechat_channels:'justone',
  };
  const videoData={bvid:'BV123',title:'分段',rights:{pay:0},state:0,videos:2,pages:[
    {page:1,cid:11,weblink:'https://media.example/a.mp4'},{page:2,cid:22,weblink:'https://media.example/b.mp4'},
  ]};
  const fetchImpl=vi.fn<typeof fetch>()
    .mockResolvedValueOnce(Response.json({code:0,data:{videoData}}))
    .mockResolvedValueOnce(Response.json({code:200,data:{...videoData,pages:[
      {page:1,cid:changed?33:11},{page:2,cid:22},
    ]}}))
    .mockResolvedValueOnce(Response.json({code:200,data:{cid:22,durl:[{url:'https://cdn.example/fresh.mp4'}]}}));
  const extractor=createLinkExtractor({linkProviders,justOneApiToken:'fixture',tikHubApiToken:'fixture'},undefined,fetchImpl);
  const f=await scenario({extractor,url:'https://www.bilibili.com/video/BV123'});
  await f.run();
  const first=await f.claimRequired((await f.parts())[0]!.asr_task_id!);
  linkProviders.bilibili='tikhub';
  await f.engine.finish(first,'0'.repeat(64),5,async tx=>{
    await tx.query('UPDATE funasr_jobs SET transcript=$2,finished_at=now() WHERE task_id=$1',[first.task.id,JSON.stringify({text:'first'})]);
  });
  await f.run();
  const parts=await f.parts();
  expect(parts[0]!.asr_task_id).toBe(first.task.id);
  expect(new URL(String(fetchImpl.mock.calls[2]![0])).searchParams.get('cid')).toBe('22');
  expect(fetchImpl).toHaveBeenCalledTimes(3);
  if(changed){
    expect(parts[1]!.asr_task_id).toBeNull();
    expect((await root.query('SELECT error_code FROM tasks WHERE id=$1',[f.taskId])).rows[0].error_code).toBe('LINK_ACCESS_UNKNOWN');
  }else{
    expect(parts[1]!.asr_task_id).toBeTruthy();
  }
  expect(f.convert).toHaveBeenCalledTimes(changed?1:2);
});
