import { randomUUID } from 'node:crypto';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Readable } from 'node:stream';
import { setTimeout as delay } from 'node:timers/promises';
import { afterAll, beforeAll, expect, it, vi } from 'vitest';
import { migrate } from '../../src/db/migrate.js';
import { ContentAssetService } from '../../src/modules/content-assets/service.js';
import { TaskEngine } from '../../src/modules/tasks/engine.js';
import { TaskScheduler } from '../../src/modules/tasks/scheduler.js';
import { TaskService } from '../../src/modules/tasks/service.js';
import { prepareVideoResourceAudio } from '../../src/modules/tasks/video-resource-audio.js';
import { VideoTranscriptionJobs } from '../../src/modules/tasks/video-transcription-jobs.js';
import { poolFor } from '../../src/plugins/dependencies.js';
import { loadTestConfig } from '../sms-fixture.js';
import { MockOssStorageAdapter, testOssConfig } from '../support/oss-upload.js';
import { insertFixtureSession, insertFixtureUser, testJwtEnv } from './jwt-fixture.js';

const database = process.env.TEST_DATABASE_MIGRATION_URL;
if (!database || !new URL(database).pathname.startsWith('/huahuo_test_')) throw new Error('ISOLATED_TEST_DB_REQUIRED');
const env = { ...process.env, ...testJwtEnv, APP_ENV:'test', LOG_LEVEL:'silent',
  APP_TOKEN_SECRET:'video-preparation-test-fixture-secret', APP_PUBLIC_BASE_URL:'http://127.0.0.1:3000',
  STORAGE_DRIVER:'aliyun-oss', STORAGE_ALIYUN_OSS_BUCKET:testOssConfig.bucket, STORAGE_ALIYUN_OSS_ENDPOINT:testOssConfig.endpoint,
  FUNASR_COMPUTE_PROVIDER:'fixed', FUNASR_COMPUTE_FIXED_BASE_URL:'http://127.0.0.1:12090',
  BILLING_MODE:'development', FUNASR_TASK_CREDITS:'1',
  FUNASR_API_TOKEN:'test-token', FUNASR_COMPUTE_CALLBACK_ORIGIN:'http://127.0.0.1:3000', FUNASR_CALLBACK_SECRET:'video-callback-fixture-'.repeat(2) };
const migrateConfig = loadTestConfig('migrate',{...env,DATABASE_URL:database});
const apiConfig = loadTestConfig('api-server',{...env,DATABASE_URL:process.env.TEST_DATABASE_API_URL});
const config = loadTestConfig('worker',{...env,DATABASE_URL:process.env.TEST_DATABASE_WORKER_URL,DATABASE_POOL_MAX:'1'});
const root = poolFor(migrateConfig), api = poolFor(apiConfig), worker = poolFor(config);
const scheduling = poolFor(loadTestConfig('scheduler',{...env,DATABASE_URL:process.env.TEST_DATABASE_SCHEDULER_URL}));
const scheduler = new TaskScheduler(scheduling,{ publish: async () => {} });
const assets = new ContentAssetService(api,env.APP_TOKEN_SECRET,apiConfig);
const tasks = new TaskService(api,env.APP_TOKEN_SECRET);
const createdAssetIds: string[] = [];
let directory: string, storage: MockOssStorageAdapter;
beforeAll(async () => {
  await migrate(migrateConfig);
  directory = await mkdtemp(join(tmpdir(),'video-preparation-test-'));
  storage = new MockOssStorageAdapter(directory);
});
afterAll(async () => {
  try {
    // These fixtures stop after creating their ASR child. Keep the shared test queue clean.
    if (createdAssetIds.length) await root.query(`WITH cancelled AS (
      UPDATE tasks t SET state='cancelled',cancel_requested_at=now() FROM funasr_jobs j
      WHERE t.id=j.task_id AND t.state='queued' AND j.asset_id=ANY($1::uuid[]) RETURNING t.id
    ) UPDATE funasr_jobs j SET finished_at=now() FROM cancelled WHERE j.task_id=cancelled.id`,[createdAssetIds]);
  } finally {
    await Promise.all([root.end(),api.end(),worker.end(),scheduling.end()]);
    if (directory) await rm(directory,{recursive:true,force:true});
  }
});

async function fixture(prepare: typeof prepareVideoResourceAudio, quota = config.storageQuotaBytes, leaseMs = 60000) {
  const userId = await insertFixtureUser(root), scope = {userId,sessionId:randomUUID(),traceId:randomUUID()};
  await insertFixtureSession(root,userId,scope.sessionId);
  const id = randomUUID();
  await storage.put(id,Readable.from([Buffer.from('video')]),'video/mp4',5);
  const source = await storage.head(id);
  await root.query(`INSERT INTO resources(resource_id,user_id,file_name,mime_type,size_bytes,object_key,object_version,storage_driver,storage_bucket,status)
    VALUES($1,$2,'sample.mp4','video/mp4',5,$1,$3,'aliyun-oss',$4,'ready')`,[id,userId,source.version,testOssConfig.bucket]);
  const {taskId,contentAssetId} = await assets.submitVideoTranscription(scope,{videoResourceId:id},randomUUID());
  createdAssetIds.push(contentAssetId);
  const output = String((await root.query('SELECT audio_resource_id FROM video_transcription_jobs WHERE task_id=$1',[taskId])).rows[0].audio_resource_id);
  const video = new VideoTranscriptionJobs(worker,{...config,storageQuotaBytes:quota},storage,prepare);
  const engine = new TaskEngine(worker,leaseMs,undefined,undefined,undefined,undefined,undefined,undefined,undefined,undefined,undefined,undefined,undefined,video);
  const claim = async () => (await engine.claim(taskId,randomUUID()))!;
  const expire = () => root.query("UPDATE tasks SET lease_until=now()-interval '1 second' WHERE id=$1",[taskId]);
  const task = async () => (await root.query('SELECT state,error_code FROM tasks WHERE id=$1',[taskId])).rows[0];
  const asr = async () => (await root.query('SELECT resource_id FROM funasr_jobs WHERE asset_id=$1',[contentAssetId])).rows;
  return {scope,contentAssetId,taskId,output,video,engine,claim,expire,task,asr};
}

const convert = async (_source: string, wav: string) => { await writeFile(wav,Buffer.alloc(128)); };
const prepareAudio: typeof prepareVideoResourceAudio = (storage,input,signal,options) =>
  prepareVideoResourceAudio(storage,input,signal,{...options,convert});

function barrier() {
  let release!: () => void;
  const wait = new Promise<void>(resolve => { release = resolve; });
  return { wait, release };
}

it('renews during a long WAV PUT with a single worker database connection', async () => {
  const f = await fixture(prepareAudio,config.storageQuotaBytes,1000);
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
    for (let beat = 0; beat < 4; beat++) {
      await delay(350);
      expect(await f.engine.heartbeat(attempt)).toBe(true);
    }
  } finally {
    resume.release();
    put.mockRestore();
  }
  expect(await execution).toBe(true);
  expect(await f.asr()).toEqual([{resource_id:f.output}]);
});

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
  await root.query('UPDATE video_transcription_jobs SET cleanup_after=now() WHERE task_id=$1',[f.taskId]);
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
    await root.query('UPDATE video_transcription_jobs SET cleanup_after=now() WHERE task_id=$1',[f.taskId]);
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
