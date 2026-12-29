import { createTestTaskEngine } from '../support/task-engine.js';
import { randomUUID } from 'node:crypto';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Readable } from 'node:stream';
import { setTimeout as delay } from 'node:timers/promises';
import { afterAll, afterEach, beforeAll, beforeEach, expect, it, vi } from 'vitest';
import { isolatedDatabaseFixture } from '../support/isolated-database.js';
import { ContentAssetService } from '../../src/modules/content-assets/service.js';
import { AssetTitleJobs } from '../../src/modules/content-assets/title-jobs.js';
import { AiTemplateAgentClient } from '../../src/modules/ai-templates/agent-client.js';
import { transaction } from '../../src/modules/identity/store.js';
import { titleGenerationKind } from '../../src/modules/tasks/model.js';
import { createTaskScheduler } from '../../src/apps/task-workflows.js';
import { TaskService } from '../../src/modules/tasks/service.js';
import { prepareVideoResourceAudio } from '../../src/modules/tasks/video-resource-audio.js';
import { VideoTranscriptionJobs } from '../../src/modules/tasks/video-transcription-jobs.js';
import { poolFor } from '../../src/plugins/dependencies.js';
import { loadTestConfig } from '../sms-fixture.js';
import { MockOssStorageAdapter, testOssConfig } from '../support/oss-upload.js';
import { insertFixtureSession, insertFixtureUser, testJwtEnv } from './jwt-fixture.js';

const databases=isolatedDatabaseFixture('video');
let database:ReturnType<typeof databases.open>;
const env = { ...process.env, ...testJwtEnv, APP_ENV:'test', LOG_LEVEL:'silent',
  APP_TOKEN_SECRET:'video-preparation-test-fixture-secret', APP_PUBLIC_BASE_URL:'http://127.0.0.1:3000',
  STORAGE_DRIVER:'aliyun-oss', STORAGE_ALIYUN_OSS_BUCKET:testOssConfig.bucket, STORAGE_ALIYUN_OSS_ENDPOINT:testOssConfig.endpoint,
  FUNASR_COMPUTE_PROVIDER:'fixed', FUNASR_COMPUTE_FIXED_BASE_URL:'http://127.0.0.1:12090',
  BILLING_MODE:'development', FUNASR_TASK_CREDITS:'1',
  FUNASR_API_TOKEN:'test-token', FUNASR_COMPUTE_CALLBACK_ORIGIN:'http://127.0.0.1:3000', FUNASR_CALLBACK_SECRET:'video-callback-fixture-'.repeat(2) };
let config:ReturnType<typeof loadTestConfig>;
let root:ReturnType<typeof poolFor>,api:ReturnType<typeof poolFor>,worker:ReturnType<typeof poolFor>,scheduling:ReturnType<typeof poolFor>;
let scheduler:ReturnType<typeof createTaskScheduler>,assets:ContentAssetService,tasks:TaskService;
let directory:string|undefined,storage:MockOssStorageAdapter;
beforeAll(()=>databases.prepare(),30_000);
beforeEach(async()=>{
  database=databases.open();
  const apiConfig=loadTestConfig('api-server',{...env,DATABASE_URL:database.url('API')});
  config=loadTestConfig('worker',{...env,DATABASE_URL:database.url('WORKER'),DATABASE_POOL_MAX:'1'});
  root=poolFor(loadTestConfig('migrate',{DATABASE_URL:database.url('MIGRATION')}));
  api=poolFor(apiConfig);
  worker=poolFor(config);
  scheduling=poolFor(loadTestConfig('scheduler',{...env,DATABASE_URL:database.url('SCHEDULER')}));
  scheduler=createTaskScheduler(scheduling,{publish:async()=>{}});
  assets=new ContentAssetService(api,env.APP_TOKEN_SECRET,apiConfig);
  tasks=new TaskService(api,env.APP_TOKEN_SECRET);
  directory=await mkdtemp(join(tmpdir(),'video-preparation-test-'));
  storage=new MockOssStorageAdapter(directory);
},15_000);
afterEach(async()=>{
  try{
    await Promise.all([root?.end(),api?.end(),worker?.end(),scheduling?.end()]);
  }finally{
    try{if(directory)await rm(directory,{recursive:true,force:true});}
    finally{directory=undefined;database?.close();}
  }
},20_000);
afterAll(()=>databases.close(),15_000);

async function fixture(prepare: typeof prepareVideoResourceAudio, quota = config.storageQuotaBytes, leaseMs = 60000, title?: string) {
  const userId = await insertFixtureUser(root), scope = {userId,sessionId:randomUUID(),traceId:randomUUID()};
  await insertFixtureSession(root,userId,scope.sessionId);
  const id = randomUUID();
  await storage.put(id,Readable.from([Buffer.from('video')]),'video/mp4',5);
  const source = await storage.head(id);
  await root.query(`INSERT INTO resources(resource_id,user_id,file_name,mime_type,size_bytes,object_key,object_version,storage_driver,storage_bucket,status)
    VALUES($1,$2,'sample.mp4','video/mp4',5,$1,$3,'aliyun-oss',$4,'ready')`,[id,userId,source.version,testOssConfig.bucket]);
  const {taskId,contentAssetId} = await assets.submitVideoTranscription(scope,{sourceKind:'home_upload',videoResourceId:id,title},randomUUID());
  const output = String((await root.query('SELECT audio_resource_id FROM video_transcription_jobs WHERE task_id=$1',[taskId])).rows[0].audio_resource_id);
  const video = new VideoTranscriptionJobs(worker,{...config,storageQuotaBytes:quota},storage,prepare);
  const engine = createTestTaskEngine(worker, leaseMs, { video: video });
  const claim = () => vi.waitFor(async()=>{
    const attempt=await engine.claim(taskId,randomUUID());
    expect(attempt).not.toBeNull();
    return attempt!;
  },{timeout:5000,interval:50});
  const expire = () => root.query("UPDATE tasks SET lease_until='1900-01-01' WHERE id=$1",[taskId]);
  const task = async () => (await root.query('SELECT state,error_code FROM tasks WHERE id=$1',[taskId])).rows[0];
  const asr = async () => (await root.query('SELECT resource_id FROM funasr_jobs WHERE asset_id=$1',[contentAssetId])).rows;
  return {scope,contentAssetId,taskId,output,video,engine,claim,expire,task,asr};
}

const convert = async (_source: string, wav: string) => { await writeFile(wav,Buffer.alloc(128)); };
const prepareAudio: typeof prepareVideoResourceAudio = (storage,input,signal,options) =>
  prepareVideoResourceAudio(storage,input,signal,{...options,convert});

it.each([
  {mode:'implicit file name',title:undefined,generate:true},
  {mode:'explicit file name',title:'sample.mp4',generate:false},
  {mode:'explicit title resembling a mobile upload',title:'video_1767225600000_ABC123',generate:false},
  {mode:'rename during transcription',title:undefined,generate:false},
])('protects video title intent for $mode',async ({title,generate,mode})=>{
  const f = await fixture(prepareAudio,undefined,undefined,title);
  await f.engine.execute(await f.claim());
  const {userId,traceId} = f.scope;
  const read = () => assets.getContentAsset(f.scope,f.contentAssetId);
  const asset = await read();
  if (mode==='rename during transcription') {
    await assets.updateContentAsset(f.scope,f.contentAssetId,{title:'手动标题'},asset.etag,randomUUID());
  }
  const before = await read();
  const jobs = async () => (await worker.query<{id:string}>('SELECT id FROM tasks WHERE user_id=$1 AND kind=$2',[userId,titleGenerationKind])).rows;
  expect(await jobs()).toHaveLength(0);
  expect(await transaction(worker,tx => assets.finishAudioTranscription(tx,{userId,traceId},{
    assetId:f.contentAssetId,resourceId:f.output,rawRevisionId:asset.parts.raw!.partRevisionId,text:'评审新版本的发布计划'
  }))).toBe(true);
  const tasks = await jobs();
  expect(tasks).toHaveLength(generate?1:0);
  if (generate) {
    const agent = new AiTemplateAgentClient('https://model.invalid',async () => Response.json({text:'新版本发布计划'}));
    const engine = createTestTaskEngine(worker,60_000,{title:new AssetTitleJobs(worker,agent)});
    await engine.execute((await engine.claim(tasks[0]!.id,randomUUID()))!);
  }
  expect((await read()).title).toBe(generate?'新版本发布计划':before.title);
});

function barrier() {
  let release!: () => void;
  const wait = new Promise<void>(resolve => { release = resolve; });
  return { wait, release };
}

it('renews during a long WAV PUT with a single worker database connection', async () => {
  const f = await fixture(prepareAudio,config.storageQuotaBytes,9000);
  const started = barrier(), resume = barrier();
  const write = storage.putFile.bind(storage);
  const put = vi.spyOn(storage,'putFile').mockImplementationOnce(async (...args) => {
    started.release();
    await resume.wait;
    return write(...args);
  });
  const attempt = await f.claim(), execution = f.engine.execute(attempt);
  try {
    await started.wait;
    for (let beat = 0; beat < 5; beat++) {
      await delay(2000);
      expect(await f.engine.heartbeat(attempt)).toBe(true);
    }
  } finally {
    resume.release();
    put.mockRestore();
  }
  expect(await execution).toBe(true);
  expect(await f.asr()).toEqual([{resource_id:f.output}]);
},20_000);

it('atomically records permanent extractor failure without a generated file or ASR task', async () => {
  const f = await fixture(async () => { throw new Error('AUDIO_EXTRACTION_FAILED'); });
  await f.engine.execute(await f.claim());
  expect(await f.task()).toEqual({state:'failed',error_code:'AUDIO_EXTRACTION_FAILED'});
  expect((await assets.getContentAsset(f.scope,f.contentAssetId)).contentStatus).toBe('failed');
  expect(await f.asr()).toEqual([]);
  expect((await root.query('SELECT cleanup_after,output_identity FROM video_transcription_jobs WHERE task_id=$1',[f.taskId])).rows[0])
    .toEqual({cleanup_after:null,output_identity:null});
});

it('recovers after a lost worker between WAV publication and handoff without a second conversion, charge or ASR job', async () => {
  const once = vi.fn(convert);
  let calls = 0;
  const f = await fixture(async (storage,input,signal,options) => {
    const object = await prepareVideoResourceAudio(storage,input,signal,{...options,convert:once});
    if (++calls === 1) throw new Error('SIMULATED_PROCESS_LOSS');
    return object;
  });
  const first = await f.claim();
  await expect(f.engine.execute(first)).rejects.toThrow('SIMULATED_PROCESS_LOSS');
  await f.expire();
  await scheduler.recover();
  const second = await f.claim();
  expect(await f.engine.execute(first)).toBe(false);
  expect(await f.engine.execute(second)).toBe(true);
  expect(once).toHaveBeenCalledTimes(1);
  expect(await f.asr()).toEqual([{resource_id:f.output}]);
  expect((await root.query(`SELECT r.reserved_credits,r.status FROM credit_reservations r
    JOIN funasr_jobs j ON j.task_id=r.task_id WHERE j.asset_id=$1`,[f.contentAssetId])).rows)
    .toEqual([{reserved_credits:'1',status:'reserved'}]);
  expect((await root.query('SELECT confirmed_bytes FROM storage_reservations WHERE resource_key=$1',['resource:' + f.output])).rows)
    .toEqual([{confirmed_bytes:'128'}]);
  expect((await root.query('SELECT reference_count FROM resources WHERE resource_id=$1',[f.output])).rows[0].reference_count).toBe('1');
  expect(await f.video.cleanUnregisteredAudio(10)).toEqual([]);
  expect((await storage.head(f.output)).bytes).toBe(128);
});

it('rolls back registration at quota exhaustion and only deletes the verified orphan version', async () => {
  const f = await fixture(prepareAudio,127);
  await f.engine.execute(await f.claim());
  expect(await f.task()).toEqual({state:'failed',error_code:'STORAGE_QUOTA_EXCEEDED'});
  expect(await f.asr()).toEqual([]);
  expect((await root.query('SELECT 1 FROM resources WHERE resource_id=$1',[f.output])).rowCount).toBe(0);
  expect((await root.query('SELECT storage_used_bytes FROM users WHERE id=$1',[f.scope.userId])).rows[0].storage_used_bytes).toBe('0');
  const own = await storage.head(f.output);
  storage.setHeadMetadata(f.output,{uploadSessionId:'another-publisher'});
  expect(await f.video.cleanUnregisteredAudio(10)).toContain(f.taskId);
  expect((await storage.head(f.output)).version).toBe(own.version);
  storage.setHeadMetadata(f.output,{uploadSessionId:own.uploadSessionId});
  await root.query("UPDATE video_transcription_jobs SET cleanup_after='1900-01-01' WHERE task_id=$1",[f.taskId]);
  expect(await f.video.cleanUnregisteredAudio(10)).toEqual([]);
  await expect(storage.head(f.output)).rejects.toMatchObject({code:'NoSuchKey'});
});

it('rechecks an uncertain PUT for seven days and retires the missing object without deleting a key', async () => {
  const f = await fixture(async (_storage,_input,_signal,options) =>
    options!.publish!(async () => { throw new Error('AUDIO_EXTRACTION_FAILED'); }));
  await f.engine.execute(await f.claim());
  const remove = vi.spyOn(storage,'remove');
  try {
    expect(await f.video.cleanUnregisteredAudio(10)).toEqual([]);
    expect((await root.query('SELECT cleanup_after>now() AS scheduled FROM video_transcription_jobs WHERE task_id=$1',
      [f.taskId])).rows[0].scheduled).toBe(true);
    await root.query("UPDATE tasks SET updated_at=now()-interval '8 days' WHERE id=$1",[f.taskId]);
    await root.query("UPDATE video_transcription_jobs SET cleanup_after='1900-01-01' WHERE task_id=$1",[f.taskId]);
    expect(await f.video.cleanUnregisteredAudio(10)).toEqual([]);
    expect((await root.query('SELECT cleanup_after FROM video_transcription_jobs WHERE task_id=$1',[f.taskId])).rows[0].cleanup_after).toBeNull();
    expect(remove).not.toHaveBeenCalled();
  } finally { remove.mockRestore(); }
});

it('fences a cancelled attempt after publication and cleans its output through scheduler recovery', async () => {
  const ready = barrier(), resume = barrier();
  const f = await fixture(async (...args) => {
    const object = await prepareAudio(...args);
    ready.release();
    await resume.wait;
    return object;
  });
  const execution = f.engine.execute(await f.claim());
  await ready.wait;
  try {
    await tasks.mutate(f.scope,f.taskId,'cancel',randomUUID(),{});
    await f.expire();
    expect((await scheduler.recover()).failures).toEqual([]);
  } finally { resume.release(); }
  expect(await execution).toBe(false);
  expect((await f.task()).state).toBe('cancelled');
  expect((await assets.getContentAsset(f.scope,f.contentAssetId)).contentStatus).toBe('failed');
  expect(await f.asr()).toEqual([]);
  expect(await f.video.cleanUnregisteredAudio(10)).toEqual([]);
  await expect(storage.head(f.output)).rejects.toMatchObject({code:'NoSuchKey'});
});
