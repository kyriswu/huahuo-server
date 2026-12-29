import { randomUUID } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { migrate } from '../../src/db/migrate.js';
import { poolFor } from '../../src/plugins/dependencies.js';
import { createTaskScheduler } from '../../src/apps/task-workflows.js';
import { ContentAssetService, type AudioTranscriptionQueue } from '../../src/modules/content-assets/service.js';
import { AssetTitleJobs, titleOutcomeUnknown } from '../../src/modules/content-assets/title-jobs.js';
import { enqueueAssetTitle } from '../../src/modules/content-assets/title-generation.js';
import { AiTemplateAgentClient } from '../../src/modules/ai-templates/agent-client.js';
import { transaction, type TaskScope } from '../../src/modules/identity/store.js';
import { recordingSourceId } from '../../src/modules/recorder-sync/source.js';
import { titleGenerationKind } from '../../src/modules/tasks/model.js';
import { createTestTaskEngine } from '../support/task-engine.js';
import { loadTestConfig } from '../sms-fixture.js';
import { mockOssUploadConfig } from '../support/oss-upload.js';
import { insertFixtureSession, insertFixtureUser, testJwtEnv } from './jwt-fixture.js';

const url = process.env.TEST_DATABASE_MIGRATION_URL;
if (!url || !/^huahuo_test_/u.test(new URL(url).pathname.slice(1))) throw new Error('ISOLATED_TEST_DB_REQUIRED');
const migration = loadTestConfig('migrate',{DATABASE_URL:url});
const config = loadTestConfig('api-server',{...process.env,...testJwtEnv,APP_ENV:'test',LOG_LEVEL:'silent',
  DATABASE_URL:process.env.TEST_DATABASE_API_URL,APP_TOKEN_SECRET:'asset-title-test-secret-'.repeat(3),APP_PUBLIC_BASE_URL:'https://titles.test'});
const root = poolFor(migration), pool = poolFor(config);
const worker = poolFor({...config,role:'worker',databaseUrl:process.env.TEST_DATABASE_WORKER_URL!});
const assets = new ContentAssetService(pool,config.appTokenSecret!);
beforeAll(() => migrate(migration));
afterAll(async () => { await Promise.all([root.end(),pool.end(),worker.end()]); });

async function fixture() {
  const userId = await insertFixtureUser(root), sessionId = randomUUID();
  const bearer = await insertFixtureSession(root,userId,sessionId);
  return {bearer,scope:{userId,sessionId,authMethod:'bearer' as const,traceId:randomUUID()}};
}
async function titleTasks(userId: string) {
  return (await root.query<{id:string;state:string;error_code:string|null}>(
    'SELECT id,state,error_code FROM tasks WHERE user_id=$1 AND kind=$2 ORDER BY created_at,id',[userId,titleGenerationKind])).rows;
}
function runner(request: typeof fetch = vi.fn(async () => Response.json({text:'新品上线安排'}))) {
  const jobs = new AssetTitleJobs(worker,new AiTemplateAgentClient('https://model.invalid',request));
  return {jobs,request,engine:createTestTaskEngine(worker,60_000,{title:jobs})};
}
async function run(userId: string, engine: ReturnType<typeof runner>['engine'], index = 0) {
  const task = (await titleTasks(userId))[index]!;
  const attempt = await engine.claim(task.id,randomUUID());
  expect(attempt).not.toBeNull();
  await engine.execute(attempt!);
  return attempt!;
}

async function waitForBlockedTransaction(blocker: number) {
  await expect.poll(async () => (await root.query(`SELECT EXISTS(SELECT 1 FROM pg_stat_activity
    WHERE datname=current_database() AND $1::int=ANY(pg_blocking_pids(pid))) AS waiting`,[blocker])).rows[0].waiting, {timeout:3000}).toBe(true);
}

async function imageAsset(scope: Awaited<ReturnType<typeof fixture>>['scope'], title = '图片笔记') {
  const resourceId = randomUUID(), imageConfig = mockOssUploadConfig(config);
  const service = new ContentAssetService(pool,config.appTokenSecret!,imageConfig);
  await root.query(`INSERT INTO resources(resource_id,user_id,file_name,mime_type,size_bytes,object_key,object_version,storage_driver,storage_bucket,status)
    VALUES($1,$2,'photo.png','image/png',100,$3,'v1','aliyun-oss',$4,'ready')`,
    [resourceId,scope.userId,randomUUID(),imageConfig.storageAliyunOss!.bucket]);
  const asset = await service.createContentAsset(scope,{sourceKind:'home_upload',assetKind:'image',title,
    parts:{raw:`![图片](asset://${resourceId})`}},randomUUID());
  const finish = () => transaction(worker,tx => service.saveImageInterpretation(tx,scope,
    {assetId:asset.contentAssetId,rawRevision:asset.parts.raw!.partRevisionId,resourceIds:[resourceId]},['白板上的新品上线安排与分工。']));
  return {asset,service,finish};
}
async function create(scope: Awaited<ReturnType<typeof fixture>>['scope']) {
  const {asset,service,finish} = await imageAsset(scope);
  await finish();
  return service.getContentAsset(scope,asset.contentAssetId);
}

async function recordingAsset(scope: Awaited<ReturnType<typeof fixture>>['scope'], source: 'recording' | 'recorder_card', title?: string) {
  const resourceId = randomUUID(), filename = '20261223_103000.m4a';
  await root.query(`INSERT INTO resources(resource_id,user_id,file_name,mime_type,size_bytes,object_key,object_version,storage_driver,status)
    VALUES($1,$2,$3,'audio/mp4',100,$4,'v1','local','ready')`,[resourceId,scope.userId,filename,randomUUID()]);
  const enqueue = vi.fn<AudioTranscriptionQueue['enqueue']>().mockResolvedValue(undefined);
  const service = new ContentAssetService(pool,config.appTokenSecret!,undefined,undefined,undefined,{enqueue});
  const asset = await service.createContentAsset(scope,{title:title ?? (source === 'recording' ? 'recording_1798012973000_Ab12Cd' : filename),
    sourceKind:'home_upload',assetKind:'audio',parts:{raw:''},resourceRefs:[{resourceId,usage:'original'}]},randomUUID());
  if (source === 'recorder_card') await root.query("UPDATE content_assets SET source_kind='recorder_card' WHERE content_asset_id=$1",[asset.contentAssetId]);
  const finish = (origin: TaskScope = scope) => transaction(worker,tx => service.finishAudioTranscription(tx,origin,
    {...enqueue.mock.calls[0]![2],text:'讨论新品上线安排和人员分工'}));
  return {asset,service,finish};
}
async function autoOutline(scope: Awaited<ReturnType<typeof fixture>>['scope'], service: ContentAssetService, assetId: string, beforeCommit?: (pid: number) => Promise<void>) {
  const asset = await service.getContentAsset(scope,assetId), runId = randomUUID();
  await root.query(`INSERT INTO ai_template_runs(id,user_id,scene_key,item_key,template_version,content_asset_id,source_revision,
    idempotency_key,request_hash,state,result_text,trace_id,deadline_at,finished_at)
    VALUES($1,$2,'content_asset_outline','general',1,$3,$4,$1::uuid::text,'fixture','succeeded','自动生成的会议纲要','test',now(),now())`,
  [runId,scope.userId,assetId,asset.parts.raw!.partRevisionId]);
  await transaction(worker,async tx => {
    await service.autoSelectOutline(tx,scope,assetId,runId,asset.parts.outline!.partRevisionId);
    if (beforeCommit) await beforeCommit((await tx.query<{pid:number}>('SELECT pg_backend_pid() AS pid')).rows[0]!.pid);
  });
}

describe('default titles for interpreted pictures and media transcripts', () => {
  it('preserves legacy task writes after expanding the kind constraint', async () => {
    const {scope} = await fixture();
    for (const kind of ['chat.agent-reply','content-asset.recording-outline','content-asset.extract-original']) {
      const id = randomUUID();
      await pool.query(`INSERT INTO tasks(id,user_id,kind,queue,state,trace_id)
        VALUES($1,$2,$3,'generation','queued',$4)`,[id,scope.userId,kind,scope.traceId]);
      await worker.query("UPDATE tasks SET state='failed',error_code='FIXTURE_FAILURE' WHERE id=$1",[id]);
      expect((await pool.query('SELECT kind,state FROM tasks WHERE id=$1 AND user_id=$2',[id,scope.userId])).rows[0])
        .toEqual({kind,state:'failed'});
    }
  });
  it('does not add asset columns or permit missing titles', async () => {
    expect((await root.query(`SELECT column_name FROM information_schema.columns WHERE table_name='content_assets'
      AND column_name IN ('title_generation_context','title_generation_revision')`)).rows).toEqual([]);
    const {scope} = await fixture(), asset = await create(scope);
    await expect(root.query("UPDATE content_assets SET title='' WHERE content_asset_id=$1",[asset.contentAssetId])).rejects.toMatchObject({code:'23514'});
  });
  it('waits for interpretation, deduplicates and publishes only metadata', async () => {
    const {scope} = await fixture(), {asset,service,finish} = await imageAsset(scope);
    expect(await titleTasks(scope.userId)).toHaveLength(0);
    await finish(); await finish();
    const ready = await service.getContentAsset(scope,asset.contentAssetId);
    expect(ready.title).toBe('图片笔记');
    expect(await titleTasks(scope.userId)).toHaveLength(1);
    const {engine,request} = runner(); await run(scope.userId,engine);
    const saved = await service.getContentAsset(scope,asset.contentAssetId);
    expect(saved.title).toBe('新品上线安排');
    expect(saved.parts.raw!.partRevisionId).toBe(ready.parts.raw!.partRevisionId);
    expect(saved.etag).not.toBe(ready.etag);
    expect(request).toHaveBeenCalledTimes(1);
    const other = await fixture();
    await expect(service.getContentAsset(other.scope,asset.contentAssetId)).rejects.toMatchObject({statusCode:404});
  });
  it('completes without publishing a title when the Agent returns NO_TITLE', async () => {
    const {scope} = await fixture(), {asset,service,finish} = await imageAsset(scope);
    await finish();
    const ready = await service.getContentAsset(scope,asset.contentAssetId);
    const request = vi.fn<typeof fetch>(async () => Response.json({text:'  NO_TITLE\n'}));
    await run(scope.userId,runner(request).engine);
    expect(request).toHaveBeenCalledTimes(1);
    expect(JSON.parse(String(request.mock.calls[0]![1]?.body)).prompt).toContain('NO_TITLE');
    expect(await titleTasks(scope.userId)).toEqual([
      expect.objectContaining({state:'succeeded',error_code:null}),
    ]);
    const saved = await service.getContentAsset(scope,asset.contentAssetId);
    expect(saved.title).toBe(ready.title);
    expect(saved.etag).toBe(ready.etag);
  });
  it.each(['before-interpretation','queued','queued-rename-back','running','rename-back','delete','restore','edit-body'] as const)('protects %s changes', async action => {
    const {scope} = await fixture(), {asset,service,finish} = await imageAsset(scope);
    if (action === 'before-interpretation') {
      await service.updateContentAsset(scope,asset.contentAssetId,{title:'我的照片'},asset.etag,randomUUID());
      await finish(); expect(await titleTasks(scope.userId)).toHaveLength(0); return;
    }
    await finish();
    const ready = await service.getContentAsset(scope,asset.contentAssetId);
    const edit = async () => {
      if (action === 'delete' || action === 'restore') {
        await service.deleteContentAsset(scope,asset.contentAssetId,ready.etag,randomUUID());
        if (action === 'restore') {
          const deleted = await service.getContentAsset(scope,asset.contentAssetId);
          await service.deleteContentAsset(scope,asset.contentAssetId,deleted.etag,randomUUID(),true);
        }
      } else {
        const changed = await service.updateContentAsset(scope,asset.contentAssetId,
          action === 'edit-body' ? {parts:{raw:'用户修改后的内容'}} : {title:'我的照片'},ready.etag,randomUUID());
        if (action === 'rename-back' || action === 'queued-rename-back') await service.updateContentAsset(scope,asset.contentAssetId,{title:'图片笔记'},changed.etag,randomUUID());
      }
    };
    if (action === 'queued' || action === 'queued-rename-back') await edit();
    const request = vi.fn(async () => {if (action !== 'queued' && action !== 'queued-rename-back') await edit(); return Response.json({text:'不能覆盖的标题'});});
    await run(scope.userId,runner(request).engine);
    const saved = (await root.query('SELECT title FROM content_assets WHERE content_asset_id=$1',[asset.contentAssetId])).rows[0];
    expect(saved.title).not.toBe('不能覆盖的标题');
    if (action === 'queued' || action === 'queued-rename-back') expect(request).not.toHaveBeenCalled();
  });
  it('keeps a custom image title and does not title other asset kinds', async () => {
    const {scope} = await fixture(), image = await imageAsset(scope,'旅行见闻'); await image.finish();
    for (const assetKind of ['creative','file','link'] as const)
      await assets.createContentAsset(scope,{title:'图片笔记',assetKind,sourceKind:'home_upload',parts:{raw:assetKind==='file'?'':'完整正文'}},randomUUID());
    expect(await titleTasks(scope.userId)).toHaveLength(0);
  });
  it.each(['recorder','recording-key','long-key','custom-stem','custom','ordinary','empty'] as const)('handles %s transcription', async mode => {
    const {scope} = await fixture(), resourceId = randomUUID(), key = mode === 'long-key' ? '录音卡🎤'.repeat(8) : '20261223103000';
    const filename = key + '.mp3', usesKey = mode === 'recording-key' || mode === 'long-key';
    await root.query(`INSERT INTO resources(resource_id,user_id,file_name,mime_type,size_bytes,object_key,object_version,storage_driver,status)
      VALUES($1,$2,$3,'audio/mpeg',100,$4,'v1','local','ready')`,[resourceId,scope.userId,filename,randomUUID()]);
    const enqueue = vi.fn<AudioTranscriptionQueue['enqueue']>().mockResolvedValue(undefined);
    const service = new ContentAssetService(pool,config.appTokenSecret!,undefined,undefined,undefined,{enqueue});
    const title = mode === 'custom' ? '用户会议名称' : usesKey || mode === 'custom-stem' ? key : filename;
    const asset = await service.createContentAsset(scope,{title,sourceKind:'home_upload',assetKind:'audio',parts:{raw:''},resourceRefs:[{resourceId,usage:'original'}]},randomUUID());
    // The archive endpoint is covered by storage.test; seed its persisted source here.
    if (mode !== 'ordinary') await root.query(
      "UPDATE content_assets SET source_kind='recorder_card',source_id=$2 WHERE content_asset_id=$1",
      [asset.contentAssetId,recordingSourceId('device',mode === 'custom-stem' ? 'different-key' : key)]);
    expect(await titleTasks(scope.userId)).toHaveLength(0);
    await transaction(worker,tx => service.finishAudioTranscription(tx,scope,
      {...enqueue.mock.calls[0]![2],text:mode === 'empty' ? null : '本次会议讨论新品上线安排'}));
    if (mode === 'recorder' || usesKey) {
      expect(await titleTasks(scope.userId)).toHaveLength(1); await run(scope.userId,runner().engine);
      expect((await root.query('SELECT title FROM content_assets WHERE content_asset_id=$1',[asset.contentAssetId])).rows[0].title).toBe('新品上线安排');
      expect((await root.query('SELECT file_name FROM resources WHERE resource_id=$1',[resourceId])).rows[0].file_name).toBe(filename);
    } else expect(await titleTasks(scope.userId)).toHaveLength(0);
  });
  it.each(['access-expired','logout','no-session'] as const)('titles an admitted recording with %s', async mode => {
    const {scope} = await fixture(), {asset,service,finish} = await recordingAsset(scope,'recorder_card');
    if (mode === 'access-expired')
      await root.query("UPDATE user_sessions SET access_expires_at=now()-interval '1 second' WHERE id=$1",[scope.sessionId]);
    await finish(mode === 'no-session' ? {userId:scope.userId,traceId:scope.traceId} : scope);
    if (mode === 'logout') await root.query('UPDATE user_sessions SET revoked_at=now() WHERE id=$1',[scope.sessionId]);
    expect(await titleTasks(scope.userId)).toHaveLength(1);
    const {engine,request} = runner();
    const {task} = await run(scope.userId,engine);
    expect(request).toHaveBeenCalledTimes(1);
    const headers = new Headers(vi.mocked(request).mock.calls[0]![1]?.headers);
    expect(headers.get('x-huahuo-user-id')).toBe(scope.userId);
    expect(headers.get('x-huahuo-session-id')).toBe(mode === 'no-session' ? task.id : scope.sessionId);
    expect(headers.get('x-huahuo-auth-method')).toBe('bearer');
    expect(headers.get('x-idempotency-key')).toBe(task.id);
    expect(headers.has('authorization')).toBe(false);
    expect(headers.has('cookie')).toBe(false);
    expect(await titleTasks(scope.userId)).toEqual([{id:task.id,state:'succeeded',error_code:null}]);
    expect((await root.query('SELECT title FROM content_assets WHERE content_asset_id=$1',[asset.contentAssetId])).rows[0].title).toBe('新品上线安排');
    if (mode !== 'no-session')
      await expect(service.getContentAsset(scope,asset.contentAssetId)).rejects.toMatchObject({code:'AUTH_SESSION_EXPIRED'});
  });
  it('waits for account suspension before locking the recording or sending a request', async () => {
    const {scope} = await fixture(), {asset,finish} = await recordingAsset(scope,'recorder_card');
    await finish();
    const {engine,request} = runner();
    let naming: ReturnType<typeof run> | undefined;
    try {
      await transaction(pool,async tx => {
        const {rows:[owner]} = await tx.query<{pid:number}>(
          "UPDATE users SET status='suspended' WHERE id=$1 RETURNING pg_backend_pid() AS pid",[scope.userId]);
        naming = run(scope.userId,engine);
        await waitForBlockedTransaction(owner!.pid);
        // A concurrent account-first operation must still be able to take the asset lock.
        await tx.query('SELECT 1 FROM content_assets WHERE content_asset_id=$1 FOR UPDATE NOWAIT',[asset.contentAssetId]);
      });
    } finally { await naming; }
    expect(request).not.toHaveBeenCalled();
  });
  it('discards a generated title if the account was suspended during the request', async () => {
    const {scope} = await fixture(), {asset,finish} = await recordingAsset(scope,'recorder_card');
    await finish();
    const request = vi.fn(async () => {
      await root.query("UPDATE users SET status='suspended' WHERE id=$1",[scope.userId]);
      return Response.json({text:'不能写入的标题'});
    });
    await run(scope.userId,runner(request).engine);
    expect(request).toHaveBeenCalledTimes(1);
    expect((await root.query('SELECT title FROM content_assets WHERE content_asset_id=$1',[asset.contentAssetId])).rows[0].title).toBe(asset.title);
  });
  it.each(['recording','audio','video','album_video','recorder_card'])('titles %s after transcription', async mode => {
    const {scope} = await fixture();
    const {asset,service,finish} = mode === 'recorder_card' ? await recordingAsset(scope,'recorder_card')
      : await recordingAsset(scope,'recording',mode + '_1767225600000_ABC123');
    expect(await titleTasks(scope.userId)).toHaveLength(0);
    await finish(); await finish();
    expect(await titleTasks(scope.userId)).toHaveLength(1);
    await run(scope.userId,runner().engine);
    expect((await service.getContentAsset(scope,asset.contentAssetId)).title).toBe('新品上线安排');
  });
  it.each(['会议记录','recording_自定义标题','recording_1798012973000_Ab12Cd修改','video_1767225600000_ABC123.mp4',
    'album_video_1767225600_ABC123','audio_1767225600000_','my_video_1767225600000_ABC123'])('keeps custom media title %s', async title => {
    const {scope} = await fixture(), {finish} = await recordingAsset(scope,'recording',title);
    await finish(); expect(await titleTasks(scope.userId)).toHaveLength(0);
  });
  it.each(['recording','recorder_card'] as const)('preserves %s title generation across automatic outlines and user edits', async source => {
    for (const timing of ['queued','running','user-before','user-after','rename-back'] as const) {
      const {scope} = await fixture(), {asset,service,finish} = await recordingAsset(scope,source);
      await finish();
      // Other task inputs may be plain text, not JSON; the title updater must not parse them.
      const legacyId = randomUUID();
      await root.query('INSERT INTO task_inputs(id,user_id,body) VALUES($1,$2,$3)',[legacyId,scope.userId,'legacy plain text']);
      await root.query(`INSERT INTO tasks(id,user_id,kind,queue,state,trace_id,input_id)
        VALUES($1,$2,'content-asset.recording-outline','generation','failed',$3,$1)`,[legacyId,scope.userId,scope.traceId]);
      const rename = async (title: string) => {
        const current = await service.getContentAsset(scope,asset.contentAssetId);
        await service.updateContentAsset(scope,asset.contentAssetId,{title},current.etag,randomUUID());
      };
      const outline = async () => {
        if (timing === 'user-before' || timing === 'rename-back') await rename('用户指定的会议标题');
        if (timing === 'rename-back') await rename(asset.title);
        await autoOutline(scope,service,asset.contentAssetId);
        if (timing === 'user-after') await rename('用户指定的会议标题');
      };
      if (timing === 'queued') await outline();
      const request = vi.fn(async () => {
        if (timing !== 'queued') await outline();
        return Response.json({text:'新品上线安排'});
      });
      await run(scope.userId,runner(request).engine);
      const saved = await service.getContentAsset(scope,asset.contentAssetId);
      expect(saved.parts.outline!.contentMarkdown).toBe('自动生成的会议纲要');
      expect(saved.title).toBe(timing === 'rename-back' ? asset.title : timing.startsWith('user-') ? '用户指定的会议标题' : '新品上线安排');
    }
  });
  it('waits for an in-flight auto outline and reads its committed task snapshot', async () => {
    const {scope} = await fixture(), {asset,service,finish} = await recordingAsset(scope,'recorder_card');
    await finish();
    let markLocked!: (pid: number) => void, unlock!: () => void;
    const locked = new Promise<number>(resolve => { markLocked = resolve; });
    const release = new Promise<void>(resolve => { unlock = resolve; });
    const outlining = autoOutline(scope,service,asset.contentAssetId,async pid => { markLocked(pid); await release; });
    const blocker = await locked;
    const naming = run(scope.userId,runner().engine);
    try {
      await waitForBlockedTransaction(blocker);
    } finally { unlock(); await outlining; await naming; }
    expect((await service.getContentAsset(scope,asset.contentAssetId)).title).toBe('新品上线安排');
  });
  it('deduplicates callback scheduling', async () => {
    const {scope} = await fixture(), asset = await create(scope);
    await transaction(worker,async tx => {
      await tx.query('SELECT 1 FROM content_assets WHERE content_asset_id=$1 FOR UPDATE',[asset.contentAssetId]);
      await enqueueAssetTitle(tx,scope,asset.contentAssetId);
    });
    expect(await titleTasks(scope.userId)).toHaveLength(1);
  });
  it('retries an explicitly rejected request but rejects invalid titles without modifying the asset', async () => {
    const {scope} = await fixture(), asset = await create(scope);
    const model = vi.fn<typeof fetch>().mockResolvedValueOnce(new Response('',{status:429}))
      .mockResolvedValueOnce(Response.json({text:'第一行\n第二行'}));
    const {engine} = runner(model), task = (await titleTasks(scope.userId))[0]!;
    const first = (await engine.claim(task.id,randomUUID()))!;
    await expect(engine.execute(first)).rejects.toMatchObject({code:'ASSET_TITLE_PROVIDER_REJECTED',retryable:true});
    await engine.fail(first,'ASSET_TITLE_PROVIDER_REJECTED',true);
    await root.query('UPDATE tasks SET available_at=now() WHERE id=$1',[task.id]);
    const second = (await engine.claim(task.id,randomUUID()))!;
    await expect(engine.execute(second)).rejects.toMatchObject({code:'ASSET_TITLE_RESPONSE_INVALID'});
    await engine.fail(second,'ASSET_TITLE_RESPONSE_INVALID',false);
    expect((await titleTasks(scope.userId))[0]).toMatchObject({state:'failed',error_code:'ASSET_TITLE_RESPONSE_INVALID'});
    expect((await assets.getContentAsset(scope,asset.contentAssetId)).title).toBe('图片笔记');
    expect(model).toHaveBeenCalledTimes(2);
  });

  it('terminates an uncertain provider call without duplicate dispatch or blocking content', async () => {
    const {scope} = await fixture(), asset = await create(scope);
    const model = vi.fn(async () => { throw new Error('connection lost'); });
    const {engine} = runner(model), task = (await titleTasks(scope.userId))[0]!;
    const attempt = (await engine.claim(task.id,randomUUID()))!;
    await expect(engine.execute(attempt)).rejects.toMatchObject({code:titleOutcomeUnknown});
    await engine.fail(attempt,titleOutcomeUnknown,false);
    expect((await titleTasks(scope.userId))[0]).toMatchObject({state:'failed',error_code:titleOutcomeUnknown});
    expect((await assets.getContentAsset(scope,asset.contentAssetId)).contentStatus).toBe('ready');
    expect(model).toHaveBeenCalledTimes(1);
  });

  it('recovers a crashed dispatch without another AI call', async () => {
    const {scope} = await fixture(); await create(scope);
    const {engine} = runner(), task = (await titleTasks(scope.userId))[0]!;
    await engine.claim(task.id,randomUUID());
    await root.query("UPDATE tasks SET external_state='unknown',lease_until=now()-interval '1 minute' WHERE id=$1",[task.id]);
    // Recovery also repairs Outbox deliveries, which requires the Scheduler role.
    const schedulerPool=poolFor({...config,role:'scheduler',databaseUrl:process.env.TEST_DATABASE_SCHEDULER_URL!});
    try {
      await createTaskScheduler(schedulerPool,{publish:async () => {}}).recover();
    } finally { await schedulerPool.end(); }
    expect((await titleTasks(scope.userId))[0]).toMatchObject({state:'failed',error_code:titleOutcomeUnknown});
  });
});
