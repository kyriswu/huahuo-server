import { createTestTaskEngine } from '../support/task-engine.js';
import { randomUUID } from 'node:crypto';
import { afterAll, beforeAll, expect, it, vi } from 'vitest';
import { migrate } from '../../src/db/migrate.js';
import { FunAsrClient, type FunAsrEvent } from '../../src/integrations/funasr/client.js';
import { FixedFunAsrCompute } from '../../src/integrations/funasr-compute/fixed.js';
import { BillingService } from '../../src/modules/billing/service.js';
import { ContentAssetService } from '../../src/modules/content-assets/service.js';
import { FunAsrJobs } from '../../src/modules/funasr/jobs.js';
import { enqueueLinkTranscription, FunAsrStore } from '../../src/modules/funasr/store.js';
import { enqueueVoiceprintMatch } from '../../src/modules/voiceprint/match-jobs.js';
import { voiceprintMatchTimeoutMs } from '../../src/modules/voiceprint/model.js';
import { LinkMediaJobs } from '../../src/modules/content-assets/link-media.js';
import { transaction } from '../../src/modules/identity/store.js';
import { LocalStorageAdapter } from '../../src/modules/storage/port.js';
import { linkExtractionKind, type TaskRow } from '../../src/modules/tasks/model.js';
import { finalizeBusinessFailureTx } from '../../src/modules/tasks/business-finalization.js';
import { poolFor } from '../../src/plugins/dependencies.js';
import { loadTestConfig } from '../sms-fixture.js';
import { insertFixtureUser, testJwtEnv } from './jwt-fixture.js';

const database = process.env.TEST_DATABASE_MIGRATION_URL;
if (!database || new URL(database).hostname !== '127.0.0.1' || !/^\/huahuo_test_[a-z0-9_]+$/u.test(new URL(database).pathname)) {
  throw new Error('ISOLATED_TEST_DB_REQUIRED');
}
const base = 'http://127.0.0.1:12090';
const env = {...process.env,...testJwtEnv,APP_ENV:'test',APP_TOKEN_SECRET:'link-asr-integration-test-secret',
  APP_PUBLIC_BASE_URL:'http://127.0.0.1:3000',BILLING_MODE:'development',FUNASR_COMPUTE_PROVIDER:'fixed',
  FUNASR_COMPUTE_FIXED_BASE_URL:base,FUNASR_COMPUTE_CALLBACK_ORIGIN:base,FUNASR_API_TOKEN:'test-token',
  FUNASR_CALLBACK_SECRET:'link-callback-integration-fixture-secret'};
const rootConfig = loadTestConfig('migrate',{...env,DATABASE_URL:database});
const workerConfig = loadTestConfig('worker',{...env,DATABASE_URL:process.env.TEST_DATABASE_WORKER_URL});
const apiConfig = loadTestConfig('api-server',{...env,DATABASE_URL:process.env.TEST_DATABASE_API_URL});
const root = poolFor(rootConfig), worker = poolFor(workerConfig), api = poolFor(apiConfig);
const billing = new BillingService(worker,workerConfig);
const callbacks = new FunAsrStore(api,new ContentAssetService(api,env.APP_TOKEN_SECRET,apiConfig));
const parentTasks:string[] = [];
beforeAll(async () => migrate(rootConfig));
afterAll(async () => {
  try {
    // Some linkage fixtures deliberately leave provider demand parked.
    await root.query('UPDATE funasr_jobs SET finished_at=now() WHERE link_task_id=ANY($1::uuid[]) AND finished_at IS NULL',[parentTasks]);
  } finally {
    await Promise.all([root.end(),worker.end(),api.end()]);
  }
});

async function fixture(waitForVoiceprint = false) {
  const scope = {userId:await insertFixtureUser(root),traceId:randomUUID()};
  const input = {linkTaskId:randomUUID(),resourceId:randomUUID()};
  parentTasks.push(input.linkTaskId);
  await root.query("INSERT INTO tasks(id,user_id,kind,queue,state,trace_id) VALUES($1,$2,$3,'transcription','running',$4)",
    [input.linkTaskId,scope.userId,linkExtractionKind,scope.traceId]);
  await root.query(`INSERT INTO link_media_parts(link_task_id,node_index,resource_id,output_identity,output_bucket,output_version,output_bytes)
    VALUES($1,0,$2,'test-identity','test-bucket','v1',100)`,[input.linkTaskId,input.resourceId]);
  const enqueue = (userId = scope.userId) => transaction(worker,tx =>
    enqueueLinkTranscription(tx,{...scope,userId},input,1,billing,waitForVoiceprint));
  return {scope,input,enqueue};
}

async function executeChild(child: string, fetchImpl: typeof fetch = async () => { throw new Error('UNEXPECTED_NETWORK'); }, done = true) {
  const config = workerConfig.funAsr;
  if (config?.role !== 'worker') throw new Error('FUNASR_REQUIRED');
  const asr = new FunAsrJobs(worker,config,{compute:new FixedFunAsrCompute(base)},
    new FunAsrClient({ apiToken:env.FUNASR_API_TOKEN,fetchImpl }),
    new LocalStorageAdapter(workerConfig.storageLocalRoot),'local',undefined,
    new FunAsrStore(worker,new ContentAssetService(worker,env.APP_TOKEN_SECRET,workerConfig)),billing);
  const engine = createTestTaskEngine(worker, 15000, { billing: billing, asr: asr });
  const owner=randomUUID();
  const attempt=await vi.waitFor(async()=>{
    const claimed=await engine.claim(child,owner);
    expect(claimed,'link transcription must become claimable').not.toBeNull();
    return claimed!;
  },{timeout:1500,interval:25});
  expect(await engine.execute(attempt)).toBe(done);
}

it('rejects cross-account media and makes one ASR reservation even for concurrent admission', async () => {
  const f = await fixture();
  await expect(f.enqueue(await insertFixtureUser(root))).rejects.toMatchObject({code:'LINK_MEDIA_SOURCE_CHANGED'});
  const [first,second] = await Promise.all([f.enqueue(),f.enqueue()]);
  expect(second).toBe(first);
  const rows = await root.query(`SELECT j.asset_id,j.resource_id,j.raw_revision_id,p.asr_task_id,r.status
    FROM funasr_jobs j JOIN credit_reservations r ON r.task_id=j.task_id
    JOIN link_media_parts p ON p.asr_task_id=j.task_id WHERE j.link_task_id=$1`,[f.input.linkTaskId]);
  expect(rows.rows).toEqual([{asset_id:null,raw_revision_id:null,resource_id:f.input.resourceId,asr_task_id:first,status:'reserved'}]);
  await root.query("UPDATE tasks SET state='cancelled',cancel_requested_at=now() WHERE id=$1",[f.input.linkTaskId]);
  await executeChild(first);
});

it.each(['before','after'] as const)('releases the reservation when a receipt arrives %s parent cancellation and is replayed', async timing => {
  const f = await fixture(), child = await f.enqueue();
  const remoteId = 'task_' + randomUUID().replaceAll('-','');
  const receipt: FunAsrEvent = {taskId:remoteId,eventId:'evt_' + randomUUID().replaceAll('-',''),
    status:'succeeded',error:null,result:{text:'已取消的转写',durationSeconds:1,processingSeconds:1,speakers:[],segments:[]}};
  const {rows:[job]} = await root.query(`UPDATE funasr_jobs SET base_url=$2,remote_task_id=$3,upload_attempts=1,
    deadline_at=now()+interval '1 minute' WHERE task_id=$1 RETURNING submission_id`,[child,base,remoteId]);
  if (timing === 'before') await callbacks.receive(job.submission_id,receipt);
  await transaction(worker,async tx => {
    const parent = (await tx.query<TaskRow>('SELECT * FROM tasks WHERE id=$1 FOR UPDATE',[f.input.linkTaskId])).rows[0]!;
    await finalizeBusinessFailureTx(tx,parent,{state:'cancelled'});
  });
  expect((await root.query('SELECT state FROM tasks WHERE id=$1',[child])).rows[0].state).toBe('cancel_requested');
  if (timing === 'after') await callbacks.receive(job.submission_id,receipt);
  await callbacks.receive(job.submission_id,receipt);

  await executeChild(child);
  const {rows} = await root.query(`SELECT t.state,j.transcript,j.asset_applied,j.error_code,r.status FROM tasks t
    JOIN funasr_jobs j ON j.task_id=t.id JOIN credit_reservations r ON r.task_id=t.id WHERE t.id=$1`,[child]);
  expect(rows).toEqual([{state:'cancelled',transcript:null,asset_applied:false,error_code:'FUNASR_ASSET_SUPERSEDED',status:'released'}]);
  expect((await root.query('SELECT 1 FROM content_assets WHERE user_id=$1',[f.scope.userId])).rowCount).toBe(0);
});

it.each([
  {text:'轮询恢复的正文',state:'succeeded',status:'committed',error:null},
  {text:' ',state:'failed',status:'released',error:'FUNASR_NO_SPEECH'},
])('settles a $state link poll after an old callback cannot record an empty success', async expected => {
  const f = await fixture(), child = await f.enqueue();
  const ids = {task_id:'task_'+randomUUID().replaceAll('-',''),event_id:'evt_'+randomUUID().replaceAll('-','')};
  // The worker's clock must already be past poll_at, regardless of the database clock.
  await root.query(`UPDATE funasr_jobs SET base_url=$2,remote_task_id=$3,upload_attempts=1,poll_at='epoch',
    deadline_at=now()+interval '1 minute' WHERE task_id=$1`,[child,base,ids.task_id]);

  // This reproduces the old API's receipt write when its asset-only lookup returns no row.
  await expect(transaction(api,tx => tx.query(`UPDATE funasr_jobs SET event_id=$2,event_hash='digest',
    delivery='callback',transcript=NULL,error_code=NULL,asset_applied=false WHERE task_id=$1`,
  [child,ids.event_id]))).rejects.toMatchObject({code:'23514',constraint:'funasr_link_receipt_has_outcome'});
  expect((await root.query('SELECT event_id FROM funasr_jobs WHERE task_id=$1',[child])).rows[0].event_id).toBeNull();

  const calls: string[] = [];
  await executeChild(child,async (url,init) => {
    const path = new URL(url instanceof Request ? url.url : url).pathname;
    calls.push(path);
    if (path.endsWith('/result')) return Response.json({...ids,event:'task.succeeded',status:'succeeded',error:null,
      result:{text:expected.text,duration_seconds:1,processing_seconds:1,segments:[]}});
    expect(init?.method).toBe('POST');
    return Response.json({...ids,acknowledged:true,consumed_by:'ack'});
  });
  expect(calls).toEqual([`/v1/tasks/${ids.task_id}/result`,`/v1/tasks/${ids.task_id}/ack`]);
  const row = (await root.query(`SELECT t.state,r.status,j.error_code AS error,j.transcript->>'text' AS text,j.delivery
    FROM tasks t JOIN credit_reservations r ON r.task_id=t.id JOIN funasr_jobs j ON j.task_id=t.id
    WHERE t.id=$1`,[child])).rows[0];
  expect(row).toEqual({...expected,text:expected.text.trim() || null,delivery:'poll'});
});

it('holds the versioned source past ASR completion until the voiceprint matching task settles', async () => {
  const f = await fixture(), child = await f.enqueue();
  await root.query(`INSERT INTO account_memberships(membership_id,user_id,level_code,status,policy_version,source,expires_at,voiceprint_enabled)
    VALUES($1,$2,'pro','active','fixture','test',now()+interval '1 day',true)
    ON CONFLICT (user_id) DO UPDATE SET voiceprint_enabled=true`, [randomUUID(), f.scope.userId]);
  await root.query('UPDATE link_media_parts SET cleanup_after=now() WHERE asr_task_id=$1', [child]);
  await transaction(worker, async tx => {
    const task = (await tx.query<TaskRow>('SELECT * FROM tasks WHERE id=$1 FOR UPDATE', [child])).rows[0]!;
    await enqueueVoiceprintMatch(tx, task);
    await tx.query("UPDATE tasks SET state='succeeded',result_id=$2 WHERE id=$1", [child,randomUUID()]);
  });
  const removed: string[] = [];
  const storage = Object.assign(new LocalStorageAdapter(workerConfig.storageLocalRoot), {
    head: async () => ({ uploadSessionId: 'test-identity', version: 'v1', bytes: 100, contentType: 'audio/wav' }),
    remove: async (id: string) => { removed.push(id); },
  });
  const config = loadTestConfig('worker', { ...env, DATABASE_URL: process.env.TEST_DATABASE_WORKER_URL,
    STORAGE_DRIVER: 'aliyun-oss', STORAGE_ALIYUN_OSS_BUCKET: 'test-bucket', STORAGE_ALIYUN_OSS_REGION: 'cn-beijing',
    STORAGE_ALIYUN_OSS_ENDPOINT: 'https://oss-cn-beijing.aliyuncs.com' });
  const cleaner = new LinkMediaJobs(worker, config, storage);
  await cleaner.cleanTemporaryAudio(10);
  expect(removed).toEqual([]);
  await root.query("UPDATE tasks SET state='cancelled' WHERE kind='voiceprint.match-transcript' AND external_reference=$1", [child]);
  await cleaner.cleanTemporaryAudio(10);
  expect(removed).toEqual([f.input.resourceId]);
});

it('keeps the link ASR child open for voiceprint matching and releases it on timeout', async () => {
  const f = await fixture(true), child = await f.enqueue(), personId = randomUUID();
  await root.query(`INSERT INTO account_memberships(membership_id,user_id,level_code,status,policy_version,source,expires_at,voiceprint_enabled)
    VALUES($1,$2,'pro','active','fixture','test',now()+interval '1 day',true)
    ON CONFLICT(user_id) DO UPDATE SET voiceprint_enabled=true`,[randomUUID(),f.scope.userId]);
  await root.query(`INSERT INTO voiceprint_people(user_id,person_id,is_self,display_name,consent_version,consented_at)
    VALUES($1,$2,true,'我','v1',now())`,[f.scope.userId,personId]);
  await root.query(`INSERT INTO voiceprint_templates(template_id,user_id,person_id,model_id,state)
    VALUES($1,$2,$3,'fixture-192','active')`,[randomUUID(),f.scope.userId,personId]);
  const remote = 'task_'+randomUUID().replaceAll('-','');
  const {rows:[job]} = await root.query(`UPDATE funasr_jobs SET base_url=$2,remote_task_id=$3,upload_attempts=1,
    deadline_at=now()+interval '1 minute' WHERE task_id=$1 RETURNING submission_id`,[child,base,remote]);
  const voiceprintCallbacks = new FunAsrStore(api,new ContentAssetService(api,env.APP_TOKEN_SECRET,apiConfig),'v1');
  const receipt: FunAsrEvent = {taskId:remote,eventId:'evt_'+randomUUID().replaceAll('-',''),status:'succeeded',error:null,
    result:{text:'链接音频原文',durationSeconds:5,processingSeconds:1,speakers:[{speakerId:'speaker_0'}],
      segments:[{startMs:0,endMs:5000,speakerId:'speaker_0',text:'链接音频原文'}]}};
  await voiceprintCallbacks.receive(job.submission_id,receipt);
  await executeChild(child,undefined,false);
  expect((await root.query('SELECT state FROM tasks WHERE id=$1',[child])).rows).toEqual([{state:'waiting_external'}]);
  const {rows:[match]} = await root.query(`UPDATE tasks SET created_at=now()-$2*interval '1 millisecond'
    WHERE kind='voiceprint.match-transcript' AND external_reference=$1 RETURNING id,state`,[child,voiceprintMatchTimeoutMs+1000]);
  expect(match).toMatchObject({id:expect.any(String),state:'waiting_external'});
  await root.query('UPDATE tasks SET available_at=now()-interval \'1 second\' WHERE id=$1',[child]);
  await executeChild(child);
  expect((await root.query(`SELECT state,error_code FROM tasks WHERE id=$1`,[match.id])).rows)
    .toEqual([{state:'failed',error_code:'VOICEPRINT_MATCH_TIMEOUT'}]);
  expect((await root.query(`SELECT t.state,j.transcript->>'text' AS text,r.status FROM tasks t
    JOIN funasr_jobs j ON j.task_id=t.id JOIN credit_reservations r ON r.task_id=t.id WHERE t.id=$1`,[child])).rows)
    .toEqual([{state:'succeeded',text:'链接音频原文',status:'committed'}]);
});
