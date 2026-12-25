import { createTestTaskEngine } from '../support/task-engine.js';
import { buildApiServer } from '../../src/apps/api-server.js';
import { randomUUID } from 'node:crypto';
import { afterAll, beforeAll, expect, it, vi } from 'vitest';
import { migrate } from '../../src/db/migrate.js';
import { poolFor } from '../../src/plugins/dependencies.js';
import { loadTestConfig } from '../sms-fixture.js';
import { insertFixtureSession, insertFixtureUser, testJwtEnv } from './jwt-fixture.js';
import { transaction } from '../../src/modules/identity/store.js';
import { ContentAssetService } from '../../src/modules/content-assets/service.js';
import type { FunAsrEvent } from '../../src/integrations/funasr/client.js';
import { FixedFunAsrCompute } from '../../src/integrations/funasr-compute/fixed.js';
import { FunAsrAllocations } from '../../src/modules/funasr/allocations.js';
import { RecordingProcessing, readRecordingProcessing } from '../../src/modules/funasr/recording-processing.js';
import { AiTemplateRuns } from '../../src/modules/ai-templates/runs.js';
import type { Catalog } from '../../src/modules/ai-templates/model.js';
import { RecordingOutlineJobs, OutlineError } from '../../src/modules/funasr/recording-outline.js';
import { enqueueRecordingTranscription } from '../../src/modules/funasr/recording-transcription.js';
import { FunAsrStore, transcriptionQueue } from '../../src/modules/funasr/store.js';
import { BillingService } from '../../src/modules/billing/service.js';
import type { TaskRow } from '../../src/modules/tasks/model.js';
import { finalizeBusinessFailureTx } from '../../src/modules/tasks/business-finalization.js';

const migrationUrl = process.env.TEST_DATABASE_MIGRATION_URL;
if (!migrationUrl || !/^huahuo_test_/u.test(new URL(migrationUrl).pathname.slice(1))) throw new Error('ISOLATED_TEST_DB_REQUIRED');
const migrator = loadTestConfig('migrate',{DATABASE_URL:migrationUrl});
const apiConfig = loadTestConfig('api-server',{...process.env,...testJwtEnv,APP_ENV:'test', DATABASE_URL:process.env.TEST_DATABASE_API_URL,
  APP_TOKEN_SECRET:'recording-processing-integration-secret', APP_PUBLIC_BASE_URL:'https://recording.test'});
const workerConfig = loadTestConfig('worker',{...process.env,APP_ENV:'test',DATABASE_URL:process.env.TEST_DATABASE_WORKER_URL});
const root=poolFor(migrator),api=poolFor(apiConfig),worker=poolFor(workerConfig);
const workerAssets = new ContentAssetService(worker,'',apiConfig);
const apiAssets = new ContentAssetService(api,apiConfig.appTokenSecret!,apiConfig);
const recorderFixtures:string[]=[];
const recorderAcsAllocations:string[]=[];
const fixedAllocations = new FunAsrAllocations(worker, new FixedFunAsrCompute('http://127.0.0.1:1'), 'fixed', 0);
beforeAll(async () => { await migrate(migrator); });
afterAll(async () => {
  try {
    // Simulated unfinished ASR receipts must not register demand against a later suite's CPU pool.
    await root.query('UPDATE funasr_jobs SET finished_at=now() WHERE asset_id=ANY($1::uuid[]) AND finished_at IS NULL',[recorderFixtures]);
    await root.query("UPDATE funasr_allocations SET state='released' WHERE id=ANY($1::uuid[]) AND state='active'", [recorderAcsAllocations]);
  } finally { await Promise.all([root.end(),api.end(),worker.end()]); }
});

async function fixture(raw: string) {
  const userId = await insertFixtureUser(root), sessionId=randomUUID(), scope={userId,sessionId,authMethod:'bearer' as const,traceId:randomUUID()};
  await insertFixtureSession(root,userId,sessionId);
  let asset = await apiAssets.createContentAsset(scope,
    {sourceKind:'home_upload',title:'卡内录音',assetKind:'audio',parts:{raw:''}},randomUUID());
  recorderFixtures.push(asset.contentAssetId);
  // The recorder ingest flow has its own tests. Seed an existing owned recording here.
  await root.query("UPDATE content_assets SET source_kind='recorder_card',source_id=$2,initial_outline_pending=DEFAULT WHERE content_asset_id=$1",[asset.contentAssetId,randomUUID()]);
  if(raw)asset=await apiAssets.updateContentAsset(scope,asset.contentAssetId,{parts:{raw}},asset.etag,randomUUID());
  const queue = transcriptionQueue(0,new BillingService(api,apiConfig));
  const service = new RecordingProcessing(api,apiConfig.appTokenSecret!,queue);
  const status = () => transaction(api,tx=>readRecordingProcessing(tx,userId,asset.contentAssetId));
  return {scope,asset,service,status};
}

async function claimReady(engine: ReturnType<typeof createTestTaskEngine>, taskId: string) {
  const owner = randomUUID();
  return vi.waitFor(async () => {
    const attempt = await engine.claim(taskId, owner);
    expect(attempt).not.toBeNull();
    return attempt!;
  }, { timeout: 2000, interval: 25 });
}

it('lets HuoX read a recording before transcription without exposing tasks or changing state', async () => {
  const { scope, asset, status } = await fixture('');
  const other = await fixture('');
  const app = await buildApiServer({ config: apiConfig });
  const read = (owner: typeof scope) => app.inject({
    method: 'POST', url: '/internal/v1/content-assets/recording-status',
    headers: { 'x-huahuo-user-id': owner.userId, 'x-huahuo-session-id': owner.sessionId, 'x-huahuo-auth-method': owner.authMethod },
    payload: { contentAssetId: asset.contentAssetId },
  });
  try {
    const before = await status();
    const result = await read(scope);
    expect(result.statusCode, result.body).toBe(200);
    expect(result.json().data).toEqual({ stage: 'pending', failedStage: null, retryable: false });
    expect(await status()).toEqual(before);
    expect((await read(other.scope)).statusCode).toBe(404);
    await root.query('UPDATE user_sessions SET revoked_at=now() WHERE id=$1', [scope.sessionId]);
    expect((await read(scope)).statusCode).toBe(401);
  } finally { await app.close(); }
});

it('reuses an in-flight outline, finishes the accepted retry after logout without a replacement session',async () => {
  const {scope,asset,service,status} = await fixture('可读的转写正文');
  const submit = (action:'start'|'retry') => service.submit(scope,asset.contentAssetId,action,randomUUID());
  const [first,second] = await Promise.all([submit('start'),submit('start')]);
  expect(first.stage).toBe('outlining'); expect(first.taskId).toBe(second.taskId);
  const engine = createTestTaskEngine(worker);
  const unavailable = await claimReady(engine, first.taskId!);
  await expect(engine.execute(unavailable)).rejects.toMatchObject({code:'RECORDING_OUTLINE_PROVIDER_UNAVAILABLE'});
  await engine.fail(unavailable,'RECORDING_OUTLINE_PROVIDER_UNAVAILABLE',false);
  expect(await status()).toMatchObject({stage:'failed',failedStage:'outline',allowedActions:['retry']});
  expect(await apiAssets.recordingStatusForChat(scope, asset.contentAssetId))
    .toEqual({ stage: 'failed', failedStage: 'outline', retryable: true });
  // Previously queued recordings have a revision snapshot but no originating session.
  await root.query("UPDATE task_inputs SET body=(body::jsonb - 'sessionId' - 'authMethod')::text WHERE id=$1",[first.taskId]);
  const retried=await submit('retry');
  await root.query('UPDATE user_sessions SET revoked_at=now() WHERE id=$1',[scope.sessionId]);
  const generate=vi.fn().mockResolvedValue('这是纲要');
  const jobs = new RecordingOutlineJobs(worker,{generate},workerAssets);
  const attempt=await claimReady(engine, retried.taskId!);
  const result=await jobs.execute(attempt);
  expect(await engine.finish(attempt,result.digest,result.bytes,result.apply)).toBe(true);
  expect(await engine.finish(attempt,result.digest,result.bytes,result.apply)).toBe(false);
  expect(generate).toHaveBeenCalledTimes(1);
  await expect(apiAssets.getContentAsset(scope,asset.contentAssetId)).rejects.toMatchObject({code:'AUTH_SESSION_EXPIRED'});
  const sessionId=randomUUID();
  await insertFixtureSession(root,scope.userId,sessionId);
  expect(await status()).toMatchObject({stage:'completed',outlineRunId:retried.taskId});
  const reopened=await apiAssets.getContentAsset({...scope,sessionId},asset.contentAssetId);
  expect(reopened.outlineSelection).toMatchObject({runId:retried.taskId,itemKey:'smart_outline',sourceRevision:asset.parts.raw!.partRevisionId});
  expect(reopened.parts.outline!.contentMarkdown).toBe('这是纲要');
  expect((await root.query('SELECT result_text FROM ai_template_runs WHERE id=$1',[retried.taskId])).rows[0].result_text).toBe('这是纲要');
  expect((await root.query('SELECT 1 FROM funasr_jobs WHERE asset_id=$1',[asset.contentAssetId])).rowCount).toBe(0);
});

it('does not send an outline to the model for a suspended account',async()=>{
  const {scope,asset,service}=await fixture('转写正文');
  const queued=await service.submit(scope,asset.contentAssetId,'start',randomUUID());
  await root.query("UPDATE users SET status='suspended' WHERE id=$1",[scope.userId]);
  const generate=vi.fn();
  const attempt=await claimReady(createTestTaskEngine(worker),queued.taskId!);
  await expect(new RecordingOutlineJobs(worker,{generate},workerAssets).execute(attempt))
    .rejects.toMatchObject({code:'AI_TEMPLATE_SOURCE_CHANGED'});
  expect(generate).not.toHaveBeenCalled();
});

it.each(['cleared','legacy'])('preserves a blank outline without a matching queued revision: %s',async mode=>{
  const {scope,asset,service,status}=await fixture('转写正文');
  const id=asset.contentAssetId;
  const queued=await service.submit(scope,id,'start',randomUUID());
  if (mode==='cleared') {
    const edited=await apiAssets.updateContentAsset(scope,id,{parts:{outline:'手改'}},asset.etag,randomUUID());
    await apiAssets.updateContentAsset(scope,id,{parts:{outline:''}},edited.etag,randomUUID());
  } else {
    await root.query('UPDATE tasks SET input_id=NULL WHERE id=$1',[queued.taskId]);
  }
  const engine=createTestTaskEngine(worker);
  const attempt=await claimReady(engine, queued.taskId!);
  const jobs=new RecordingOutlineJobs(worker,{generate:async ()=>'自动纲要'},workerAssets);
  const result=await jobs.execute(attempt);
  await engine.finish(attempt,result.digest,result.bytes,result.apply);
  expect(await status()).toMatchObject({stage:'completed',outlineRunId:queued.taskId});
  const reopened=await apiAssets.getContentAsset(scope,id);
  expect(reopened.parts.outline!.contentMarkdown).toBe('');
  expect(reopened.outlineSelection).toBeNull();
});

async function recordingWithAudio() {
  const recording=await fixture('');
  const {scope,asset}=recording;
  const audio=randomUUID(), assetId=asset.contentAssetId;
  await root.query(`INSERT INTO resources(resource_id,user_id,file_name,mime_type,size_bytes,object_key,object_version,storage_driver,status)
    VALUES($1,$2,'card.m4a','audio/mp4',10,$3,'1','local','ready')`,[audio,scope.userId,randomUUID()]);
  await root.query("INSERT INTO content_asset_resource_refs(content_asset_id,resource_id,usage,ref_order) VALUES($1,$2,'original',0)",[assetId,audio]);
  return {...recording,assetId,audio};
}

it.each(['unavailable','rejected'] as const)('retains the original audio and permits a retry after ASR admission fails (%s)', async mode => {
  const {scope,asset,service,status,assetId,audio}=await recordingWithAudio();
  const input = {assetId,resourceId:audio,rawRevisionId:asset.parts.raw!.partRevisionId};
  const state=await transaction(api,tx=>enqueueRecordingTranscription(tx,scope,input,undefined));
  expect(state).toBe('failed');
  expect(await status()).toMatchObject({stage:'failed',failedStage:'transcription',errorCode:'RECORDING_TRANSCRIPTION_UNAVAILABLE'});
  const recorded = await status();
  if (mode === 'rejected') {
    // All uploads were explicitly refused with 429. The job expired back in the admission queue.
    await root.query(`UPDATE funasr_jobs SET upload_attempts=2,error_code='FUNASR_COMPUTE_TIMEOUT',
      gpu_enqueued_at=now(),gpu_waiting_at=now() WHERE task_id=$1`, [recorded!.taskId]);
    await root.query("UPDATE tasks SET error_code='FUNASR_COMPUTE_TIMEOUT' WHERE id=$1", [recorded!.taskId]);
    expect((await status())?.allowedActions).toEqual(['retry']);
  } else {
    // Simulate a task recovered before its local ASR job was closed.
    await root.query('UPDATE funasr_jobs SET finished_at=NULL WHERE task_id=$1',[recorded!.taskId]);
  }
  const retry=await service.submit(scope,assetId,'retry',randomUUID());
  expect(retry).toMatchObject({stage:'transcribing',allowedActions:[]});
  expect((await root.query('SELECT 1 FROM funasr_jobs WHERE asset_id=$1',[assetId])).rowCount).toBe(2);
  expect(JSON.parse((await root.query('SELECT i.body FROM task_inputs i JOIN tasks t ON t.input_id=i.id WHERE t.id=$1',[retry.taskId])).rows[0].body)).toMatchObject({language:'auto',sessionId:scope.sessionId,authMethod:'bearer'});
});

it('prevents a second Agent call after a lost response, including recovery before failure is recorded',async () => {
  const {scope,asset,service,status}=await fixture('记录正文');
  const queued=await service.submit(scope,asset.contentAssetId,'start',randomUUID());
  const engine=createTestTaskEngine(worker);
  const attempt=await claimReady(engine, queued.taskId!);
  const firstRemote=vi.fn().mockRejectedValue(new Error('response lost'));
  await expect(new RecordingOutlineJobs(worker,{generate:firstRemote},workerAssets).execute(attempt)).rejects
    .toMatchObject({code:'RECORDING_OUTLINE_OUTCOME_UNKNOWN'});
  await expect(new RecordingOutlineJobs(worker,{generate:firstRemote},workerAssets).execute(attempt)).rejects
    .toMatchObject({code:'RECORDING_OUTLINE_OUTCOME_UNKNOWN'});
  expect(firstRemote).toHaveBeenCalledTimes(1);
  await engine.fail(attempt,'RECORDING_OUTLINE_OUTCOME_UNKNOWN',false);
  expect((await status())?.allowedActions).toEqual([]);
  await expect(service.submit(scope,asset.contentAssetId,'retry',randomUUID())).rejects.toMatchObject({code:'RECORDING_ACTION_NOT_ALLOWED'});
});

it('reuses the compiled prompt after an explicit rejection and fences an edited source',async () => {
  const { rows: [publication] } = await root.query<{ catalog: Catalog; revision: number }>(
    'SELECT catalog,revision FROM ai_template_published WHERE scene_key=$1', ['content_asset_outline']);
  const catalog = structuredClone(publication!.catalog);
  const { rows: [settings] } = await root.query('SELECT constants FROM ai_template_scenes WHERE scene_key=$1', ['content_asset_outline']);
  await root.query('UPDATE ai_template_scenes SET constants=$2 WHERE scene_key=$1',
    ['content_asset_outline', JSON.stringify([{ name: '重试上下文', value: '服务端时间：{{currentTime}}' }])]);
  catalog.items = catalog.items.map(item => item.kind === 'template' ? { ...item, prompt: item.prompt + '\n{{重试上下文}}' } : item);
  await root.query('UPDATE ai_template_versions SET catalog=$3 WHERE scene_key=$1 AND revision=$2',
    ['content_asset_outline', publication!.revision, catalog]);
  try {
    const {scope,asset,service,status}=await fixture('记录正文');
    const queued=await service.submit(scope,asset.contentAssetId,'start',randomUUID());
    const engine=createTestTaskEngine(worker);
    let attempt=await claimReady(engine, queued.taskId!);
    const firstRemote=vi.fn().mockRejectedValue(new OutlineError('RECORDING_OUTLINE_PROVIDER_REJECTED'));
    await expect(new RecordingOutlineJobs(worker,{generate:firstRemote},workerAssets).execute(attempt)).rejects
      .toMatchObject({code:'RECORDING_OUTLINE_PROVIDER_REJECTED'});
    await engine.fail(attempt,'RECORDING_OUTLINE_PROVIDER_REJECTED',false);
    expect((await status())?.allowedActions).toEqual(['retry']);
    expect(firstRemote.mock.calls[0]?.[1].prompt).toContain('服务端时间：');
    await root.query('UPDATE ai_template_scenes SET constants=$2 WHERE scene_key=$1',
      ['content_asset_outline', JSON.stringify([{ name: '重试上下文', value: '已经改变的常量' }])]);
    const retry=await service.submit(scope,asset.contentAssetId,'retry',randomUUID());
    expect(retry.taskId).toBe(queued.taskId);
    await root.query('UPDATE content_assets SET title=$2 WHERE content_asset_id=$1',[asset.contentAssetId,'已改名']);
    const secondRemote=vi.fn().mockImplementation(async () => {
      await root.query(`UPDATE content_asset_parts SET part_revision_id=$2,content_markdown='人工编辑'
        WHERE content_asset_id=$1 AND part='raw'`,[asset.contentAssetId,randomUUID()]);
      return '旧纲要';
    });
    attempt=await claimReady(engine, retry.taskId!);
    const result=await new RecordingOutlineJobs(worker,{generate:secondRemote},workerAssets).execute(attempt);
    await expect(engine.finish(attempt,result.digest,result.bytes,result.apply)).rejects
      .toMatchObject({code:'AI_TEMPLATE_SOURCE_CHANGED'});
    expect(secondRemote.mock.calls[0]?.slice(0,2)).toEqual(firstRemote.mock.calls[0]?.slice(0,2));
    expect((await root.query('SELECT result_text FROM ai_template_runs WHERE id=$1',[retry.taskId])).rows[0].result_text).toBeNull();
  } finally {
    await root.query('UPDATE ai_template_versions SET catalog=$3 WHERE scene_key=$1 AND revision=$2',
      ['content_asset_outline', publication!.revision, publication!.catalog]);
    await root.query('UPDATE ai_template_scenes SET constants=$2 WHERE scene_key=$1',
      ['content_asset_outline', JSON.stringify(settings!.constants)]);
  }
});

it.each([
  { provider: 'acs', errorCode: 'FUNASR_TASK_TIMEOUT', accepted: true },
  { provider: 'fixed', errorCode: 'FUNASR_REMOTE_TASK_LOST', accepted: true },
  { provider: 'ack', errorCode: 'FUNASR_DELIVERY_RECONCILIATION_REQUIRED', accepted: false },
] as const)('retries a closed recording failure on $provider while its compute can still be present', async ({provider,errorCode,accepted})=>{
  const {scope,asset,assetId,audio,status}=await recordingWithAudio();
  const billing = new BillingService(api,{...apiConfig,billingMode:'development'});
  await billing.grantPermanentCredits(scope.userId,1n,'admin_grant',randomUUID());
  const paidService = new RecordingProcessing(api,apiConfig.appTokenSecret!,transcriptionQueue(1,billing));
  const old=await paidService.submit(scope,assetId,'start',randomUUID());
  const taskId = old.taskId;
  if (!taskId) throw new Error('Recording fixture must submit a transcription task');
  const remote=accepted ? randomUUID() : null;
  const retry=(key=randomUUID())=>paidService.submit(scope,assetId,'retry',key);
  let allocation: string | null = null;
  if (provider === 'fixed') {
    allocation = await transaction(worker, tx => fixedAllocations.assign(tx, taskId));
  } else if (provider === 'acs') {
    const acsAllocation = randomUUID();
    await root.query("INSERT INTO funasr_allocations(id,provider,state) VALUES($1,'acs','active')", [acsAllocation]);
    recorderAcsAllocations.push(acsAllocation);
    allocation = acsAllocation;
  }
  await root.query(`UPDATE tasks SET state='reconciling',external_state=$2,
    created_at=now()-interval '3 days' WHERE id=$1`,[old.taskId,accepted ? 'submitted' : 'unknown']);
  const { rows: [job] } = await root.query<{ submission_id:string }>(`UPDATE funasr_jobs
    SET allocation_id=$2,ack_pool_key=$3,base_url='http://original.test',upload_attempts=1,remote_task_id=$4,
        deadline_at=clock_timestamp()-interval '1 hour'
    WHERE task_id=$1 RETURNING submission_id`, [old.taskId,allocation,provider === 'ack' ? 'ack-fixture' : null,remote]);
  expect(await status()).toMatchObject({stage:'transcribing',allowedActions:[],taskId:old.taskId});
  expect(await retry()).toMatchObject({taskId:old.taskId});

  // Simulate provider failure and use the real terminal transition and credit release.
  await transaction(worker,async tx=>{
    const { rows: [task] } = await tx.query<TaskRow>(`UPDATE tasks SET external_state='none' WHERE id=$1 RETURNING *`,[old.taskId]);
    await tx.query('UPDATE funasr_jobs SET finished_at=clock_timestamp(),error_code=$2 WHERE task_id=$1',[old.taskId,errorCode]);
    await workerAssets.finishAudioTranscription(tx,scope,{assetId,resourceId:audio,rawRevisionId:asset.parts.raw!.partRevisionId,text:null});
    await finalizeBusinessFailureTx(tx,task!,{state:'failed',errorCode,retryable:false});
  });
  const eligible={stage:'failed',failedStage:'transcription',errorCode,allowedActions:['retry'],taskId:old.taskId};
  expect((await apiAssets.getContentAsset(scope,assetId)).processing).toMatchObject(eligible);
  expect((await apiAssets.listContentAssets(scope)).items[0]?.processing).toMatchObject(eligible);
  const key=randomUUID();
  const [first,second]=await Promise.all([retry(key),retry()]);
  expect(first).toMatchObject({stage:'transcribing',allowedActions:[]});
  expect(first.taskId).not.toBe(old.taskId);
  expect(second.taskId).toBe(first.taskId);
  expect((await retry(key)).taskId).toBe(first.taskId);
  if (remote) {
    const store = new FunAsrStore(api,apiAssets);
    const receipt:FunAsrEvent = {taskId:remote,eventId:randomUUID(),status:'succeeded',error:null,
      result:{text:'late transcript',durationSeconds:1,processingSeconds:1,segments:[],speakers:[]}};
    await expect(store.receive(job!.submission_id,{...receipt,taskId:randomUUID()}))
      .rejects.toMatchObject({code:'FUNASR_CALLBACK_TASK_CONFLICT'});
    await expect(store.receive(job!.submission_id,receipt)).resolves.toBeUndefined();
  }
  expect((await apiAssets.getContentAsset(scope,assetId)).parts.raw!.contentMarkdown).toBe('');
  expect((await status())?.taskId).toBe(first.taskId);
  expect((await root.query('SELECT task_id,status FROM credit_reservations WHERE user_id=$1 ORDER BY status',[scope.userId])).rows).toEqual([
    {task_id:old.taskId,status:'released'}, {task_id:first.taskId,status:'reserved'},
  ]);
  expect((await root.query(`SELECT task_id,resource_id,remote_task_id,event_id,finished_at IS NULL AS open
    FROM funasr_jobs WHERE asset_id=$1 ORDER BY open`,[assetId])).rows).toEqual([
    {task_id:old.taskId,resource_id:audio,remote_task_id:remote,event_id:null,open:false},
    {task_id:first.taskId,resource_id:audio,remote_task_id:null,event_id:null,open:true},
  ]);
});

it('keeps an unresolved or unfinished submitted recording blocked',async()=>{
  const {scope,assetId,service,status}=await recordingWithAudio();
  const old=await service.submit(scope,assetId,'start',randomUUID());
  await root.query("UPDATE tasks SET state='failed',external_state='unknown',error_code='FUNASR_TASK_TIMEOUT' WHERE id=$1",[old.taskId]);
  await root.query(`UPDATE funasr_jobs SET finished_at=now(),error_code='FUNASR_TASK_TIMEOUT',upload_attempts=1,
    base_url='http://original.test' WHERE task_id=$1`,[old.taskId]);
  expect((await status())?.allowedActions).toEqual([]);
  // A historical HTTP error without a remote task ID cannot settle an unknown submission.
  await root.query("UPDATE funasr_jobs SET error_code='FUNASR_PROVIDER_HTTP_ERROR' WHERE task_id=$1",[old.taskId]);
  expect((await status())?.allowedActions).toEqual([]);
  await expect(service.submit(scope,assetId,'retry',randomUUID())).rejects.toMatchObject({code:'RECORDING_ACTION_NOT_ALLOWED'});
  await root.query("UPDATE tasks SET external_state='none' WHERE id=$1",[old.taskId]);
  await root.query('UPDATE funasr_jobs SET finished_at=NULL WHERE task_id=$1',[old.taskId]);
  expect((await status())?.allowedActions).toEqual([]);
  await expect(service.submit(scope,assetId,'retry',randomUUID())).rejects.toMatchObject({code:'RECORDING_ACTION_NOT_ALLOWED'});
});

it('omits retry when no playable original resource is registered',async () => {
  const {scope,asset,service,status}=await fixture('');
  const input={assetId:asset.contentAssetId,resourceId:randomUUID(),rawRevisionId:asset.parts.raw!.partRevisionId};
  await transaction(api,tx=>enqueueRecordingTranscription(tx,scope,input,undefined));
  expect((await status())?.allowedActions).toEqual([]);
  await expect(service.submit(scope,asset.contentAssetId,'retry',randomUUID())).rejects.toMatchObject({code:'RECORDING_ACTION_NOT_ALLOWED'});
});

it.each(['created','draft','legacy','long','preexisting-outline','preexisting-at-create','queued-edited-outline','edited-outline','changed-source'] as const)(
  'generates and conditionally adopts a new note’s first outline (%s)',async mode=>{
    const userId=await insertFixtureUser(root),sessionId=randomUUID(),scope={userId,sessionId,authMethod:'bearer' as const,traceId:randomUUID()};
    await insertFixtureSession(root,userId,sessionId);
    const atCreation=mode==='created'||mode==='preexisting-at-create';
    const preexisting=mode==='preexisting-outline'||mode==='preexisting-at-create';
    const createKey=randomUUID(),input={sourceKind:'home_upload' as const,title:'手写笔记',assetKind:'creative' as const,parts:{raw:atCreation?'首段正文':'',outline:preexisting?'用户保存的纲要':''}};
    const asset=await apiAssets.createContentAsset(scope,input,createKey);
    const id=asset.contentAssetId;
    const tasks=async()=>(await root.query<{id:string}>("SELECT id FROM tasks WHERE user_id=$1 AND kind='content-asset.initial-outline'",[userId])).rows;
    expect((await apiAssets.createContentAsset(scope,input,createKey)).contentAssetId).toBe(id);
    let current=asset;
    if(!atCreation){
      expect(await tasks()).toEqual([]);
      if(mode==='legacy')await root.query('UPDATE content_assets SET initial_outline_pending=DEFAULT WHERE content_asset_id=$1',[id]);
      const saveKey=randomUUID(),text=mode==='long'?'字'.repeat(50001):'首段正文';
      current=await apiAssets.updateContentAsset(scope,id,{parts:{raw:text}},asset.etag,saveKey);
      await apiAssets.updateContentAsset(scope,id,{parts:{raw:text}},asset.etag,saveKey);
    }
    if(mode==='legacy'||preexisting){
      expect(await tasks()).toEqual([]);
      if(preexisting)expect((await apiAssets.getContentAsset(scope,id)).parts.outline!.contentMarkdown).toBe('用户保存的纲要');
      return;
    }
    const queued=await tasks();
    expect(queued).toHaveLength(1);
    const generate=vi.fn().mockResolvedValue('自动生成的纲要');
    const jobs=new RecordingOutlineJobs(worker,{generate},workerAssets);
    const engine=createTestTaskEngine(worker);
    const attempt=await claimReady(engine, queued[0]!.id);
    if(mode==='long'){
      await expect(jobs.execute(attempt)).rejects.toMatchObject({code:'AI_TEMPLATE_SOURCE_INVALID'});
      await engine.fail(attempt,'AI_TEMPLATE_SOURCE_INVALID',false);
      expect(await apiAssets.contentAssetPart(scope,id,'outline')).toMatchObject({status:'failed'});
      expect(generate).not.toHaveBeenCalled();
      return;
    }
    if(mode==='queued-edited-outline'){
      await apiAssets.updateContentAsset(scope,id,{parts:{outline:'用户保存的纲要'}},current.etag,randomUUID());
      const skipped=await jobs.execute(attempt);
      await engine.finish(attempt,skipped.digest,skipped.bytes,skipped.apply);
      expect(generate).not.toHaveBeenCalled();
      expect((await apiAssets.getContentAsset(scope,id)).parts.outline!.contentMarkdown).toBe('用户保存的纲要');
      return;
    }
    const result=await jobs.execute(attempt);
    if(mode==='edited-outline')await apiAssets.updateContentAsset(scope,id,{parts:{outline:'用户保存的纲要'}},current.etag,randomUUID());
    if(mode==='changed-source'){
      await apiAssets.updateContentAsset(scope,id,{parts:{raw:'第二次修改'}},current.etag,randomUUID());
      await expect(engine.finish(attempt,result.digest,result.bytes,result.apply)).rejects.toMatchObject({code:'AI_TEMPLATE_SOURCE_CHANGED'});
    }else expect(await engine.finish(attempt,result.digest,result.bytes,result.apply)).toBe(true);
    const detail=await apiAssets.getContentAsset(scope,id);
    expect(generate).toHaveBeenCalledTimes(1);
    const results=await new AiTemplateRuns(api).outlineResults(scope,id);
    expect(results.items).toEqual(mode==='changed-source'?[]:[expect.objectContaining({runId:attempt.task.id,itemKey:'smart_outline'})]);
    if(mode==='changed-source')expect(detail.parts.outline!.contentMarkdown).toBe('');
    else if(mode==='edited-outline'){
      expect(detail.parts.outline!.contentMarkdown).toBe('用户保存的纲要');
      expect(detail.outlineSelection).toBeNull();
      expect((await root.query('SELECT state FROM ai_template_runs WHERE id=$1',[attempt.task.id])).rows).toEqual([{state:'succeeded'}]);
    }
    else{
      expect(detail.outlineSelection).toMatchObject({runId:attempt.task.id,itemKey:'smart_outline',sourceRevision:current.parts.raw!.partRevisionId});
      expect(detail.outlineTemplateTitle).toBe('智能纲要');
      expect(detail.parts.outline!.contentMarkdown).toBe('自动生成的纲要');
    }
    expect(await tasks()).toEqual(queued);
  });
