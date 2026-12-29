import { randomUUID } from 'node:crypto';
import { afterAll, beforeAll, expect, it } from 'vitest';
import { migrate } from '../../src/db/migrate.js';
import { ContentAssetService } from '../../src/modules/content-assets/service.js';
import { RecordingProcessing } from '../../src/modules/funasr/recording-processing.js';
import { poolFor } from '../../src/plugins/dependencies.js';
import { loadTestConfig } from '../sms-fixture.js';
import { insertFixtureSession, insertFixtureUser, testJwtEnv } from './jwt-fixture.js';

const migrationUrl = process.env.TEST_DATABASE_MIGRATION_URL;
if (!migrationUrl || !/^\/huahuo_test_/u.test(new URL(migrationUrl).pathname)) throw new Error('ISOLATED_TEST_DB_REQUIRED');
const migrator = loadTestConfig('migrate',{DATABASE_URL:migrationUrl});
const config = loadTestConfig('api-server',{...process.env,...testJwtEnv,APP_ENV:'test',DATABASE_URL:process.env.TEST_DATABASE_API_URL,
  APP_TOKEN_SECRET:'video-transcription-integration-secret',APP_PUBLIC_BASE_URL:'https://video.test',
  STORAGE_DRIVER:'aliyun-oss',STORAGE_ALIYUN_OSS_ENDPOINT:'https://oss.video.test',STORAGE_ALIYUN_OSS_BUCKET:'video-fixture',
  FUNASR_COMPUTE_PROVIDER:'fixed',FUNASR_CALLBACK_SECRET:'video-asr-test-only-callback-secret'});
const root = poolFor(migrator), api = poolFor(config);
const assets = new ContentAssetService(api,config.appTokenSecret!,config);
const processing = new RecordingProcessing(api,config.appTokenSecret!,undefined,config);
beforeAll(async () => { await migrate(migrator); });
afterAll(async () => { await Promise.all([root.end(),api.end()]); });

async function owner() {
  const userId = await insertFixtureUser(root), sessionId = randomUUID();
  await insertFixtureSession(root,userId,sessionId);
  return {userId,sessionId,traceId:randomUUID()};
}

async function resource(userId: string, mime = 'video/quicktime', bytes = 100, bucket = 'video-fixture') {
  const id = randomUUID();
  await root.query(`INSERT INTO resources(resource_id,user_id,file_name,mime_type,size_bytes,object_key,object_version,storage_driver,storage_bucket,status)
    VALUES($1,$2,'source.mov',$3,$4,$5,'oss-version:fixture','aliyun-oss',$6,'ready')`, [id,userId,mime,bytes,randomUUID(),bucket]);
  return id;
}

it('serializes duplicate submissions and retries while preserving the user’s raw edit',async () => {
  const scope = await owner(), videoResourceId = await resource(scope.userId), key = randomUUID();
  const submit = () => assets.submitVideoTranscription(scope,{sourceKind:'home_upload',videoResourceId},key);
  const [receipt,replay] = await Promise.all([submit(),submit()]);
  expect(replay).toEqual(receipt);
  await expect(assets.submitVideoTranscription(scope,{sourceKind:'home_upload',videoResourceId,title:'改标题'},key)).rejects.toMatchObject({code:'IDEMPOTENCY_CONFLICT'});
  const {contentAssetId,taskId} = receipt;
  const detail = await assets.getContentAsset(scope,contentAssetId);
  expect(detail).toMatchObject({title:'source.mov',sourceKind:'home_upload',contentStatus:'processing',processing:{stage:'preparing_audio',taskId},
    resourceRefs:[{resourceId:videoResourceId,usage:'source-video'}]});
  expect((await assets.listContentAssets(scope)).items).toMatchObject([{contentAssetId,processing:{stage:'preparing_audio',taskId}}]);
  expect((await root.query('SELECT task_id FROM task_outbox WHERE task_id=$1',[taskId])).rowCount).toBe(1);
  expect((await root.query('SELECT kind FROM tasks WHERE user_id=$1',[scope.userId])).rows).toEqual([{kind:'content-asset.prepare-video-audio'}]);
  await expect(assets.updateContentAsset(scope,contentAssetId,{resourceRefs:[]},detail.etag,randomUUID()))
    .rejects.toMatchObject({code:'VIDEO_RESOURCE_REFS_IMMUTABLE'});
  await expect(processing.submit(scope,contentAssetId,'start',randomUUID())).rejects.toMatchObject({code:'RECORDING_ACTION_NOT_ALLOWED'});
  // Simulate a closed transient preparation failure. Worker publication has a separate end-to-end test.
  await root.query("UPDATE tasks SET state='failed',error_code='TRANSIENT',retryable=true WHERE id=$1",[taskId]);
  await root.query("UPDATE content_assets SET processing_status='failed' WHERE content_asset_id=$1",[contentAssetId]);
  const retry = () => processing.submit(scope,contentAssetId,'retry',randomUUID());
  const [first,second] = await Promise.all([retry(),retry()]);
  expect(first).toEqual(second);
  expect(first).toMatchObject({stage:'preparing_audio'});
  expect(first.taskId).not.toBe(taskId);
  expect((await root.query("SELECT body::jsonb->>'defaultTitle' AS title FROM task_inputs WHERE id=$1",[first.taskId])).rows)
    .toEqual([{title:'source.mov'}]);
  const jobs = await root.query('SELECT audio_resource_id FROM video_transcription_jobs WHERE asset_id=$1',[contentAssetId]);
  expect(new Set(jobs.rows.map(row=>row.audio_resource_id)).size).toBe(2);
  const current = await assets.getContentAsset(scope,contentAssetId);
  await assets.updateContentAsset(scope,contentAssetId,{parts:{raw:'用户手写正文'}},current.etag,randomUUID());
  expect((await assets.getContentAsset(scope,contentAssetId)).processing).toBeUndefined();
  await expect(retry()).rejects.toMatchObject({code:'VIDEO_SOURCE_CHANGED'});
});

it('rejects invalid or out-of-scope input before creating assets, tasks or pins',async () => {
  const scope = await owner(), other = await owner(), valid = await resource(scope.userId);
  const submit = (videoResourceId:string,folderId?:string) => assets.submitVideoTranscription(scope,{sourceKind:'home_upload',videoResourceId,folderId},randomUUID());
  await expect(submit(await resource(other.userId))).rejects.toMatchObject({code:'RESOURCE_NOT_FOUND'});
  await expect(submit(await resource(scope.userId,'audio/mp4'))).rejects.toMatchObject({code:'VIDEO_TYPE_UNSUPPORTED'});
  await expect(submit(await resource(scope.userId,'video/mp4',2**31+1))).rejects.toMatchObject({code:'VIDEO_INPUT_TOO_LARGE'});
  await expect(submit(await resource(scope.userId,'video/mp4',1,'other-bucket'))).rejects.toMatchObject({code:'RESOURCE_STORAGE_MISMATCH'});
  await expect(submit(valid,randomUUID())).rejects.toMatchObject({code:'FOLDER_NOT_FOUND'});
  expect((await root.query('SELECT 1 FROM content_assets WHERE user_id=$1',[scope.userId])).rowCount).toBe(0);
  expect((await root.query('SELECT 1 FROM tasks WHERE user_id=$1',[scope.userId])).rowCount).toBe(0);
  expect((await root.query('SELECT 1 FROM resource_refs WHERE user_id=$1',[scope.userId])).rowCount).toBe(0);
});

it('keeps a home audio upload without a video job independent of video processing',async () => {
  const scope = await owner(), key = randomUUID();
  const create = () => assets.createContentAsset(scope,{title:'已有视频笔记',sourceKind:'home_upload',assetKind:'audio',parts:{raw:'手记'}},key);
  const asset = await create();
  expect(await create()).toEqual(asset);
  expect((await assets.getContentAsset(scope,asset.contentAssetId)).processing).toBeUndefined();
  await expect(processing.submit(scope,asset.contentAssetId,'retry',randomUUID())).rejects.toMatchObject({code:'CONTENT_ASSET_NOT_FOUND'});
});

it('chooses a valid default title for blank and oversized historical filenames',async () => {
  const scope = await owner(), videoResourceId = await resource(scope.userId);
  const create = (title?: string) => assets.submitVideoTranscription(scope,{sourceKind:'home_upload',videoResourceId,title},randomUUID());
  await root.query("UPDATE resources SET file_name='   ' WHERE resource_id=$1",[videoResourceId]);
  const blank = await create();
  expect((await assets.getContentAsset(scope,blank.contentAssetId)).title).toBe('视频转写');
  await root.query('UPDATE resources SET file_name=$2 WHERE resource_id=$1',[videoResourceId,'🎥'.repeat(241)]);
  const long = await create();
  expect((await assets.getContentAsset(scope,long.contentAssetId)).title).toBe('🎥'.repeat(240));
  for (const title of ['    ','x'.repeat(241),'bad\u0000title']) {
    await expect(create(title)).rejects.toMatchObject({statusCode:400,code:'VIDEO_TITLE_INVALID'});
  }
});

it('keeps a restored asset detached from work that was interrupted by deletion',async () => {
  const scope = await owner(), videoResourceId = await resource(scope.userId);
  const {contentAssetId} = await assets.submitVideoTranscription(scope,{sourceKind:'home_upload',videoResourceId},randomUUID());
  const detail = await assets.getContentAsset(scope,contentAssetId);
  await assets.deleteContentAsset(scope,contentAssetId,detail.etag,randomUUID());
  const deleted = await assets.getContentAsset(scope,contentAssetId);
  expect(deleted.state).toBe('deleted');
  expect(deleted.processing).toBeUndefined();
  await expect(processing.submit(scope,contentAssetId,'retry',randomUUID())).rejects.toMatchObject({code:'CONTENT_ASSET_NOT_FOUND'});
  await assets.deleteContentAsset(scope,contentAssetId,deleted.etag,randomUUID(),true);
  const restored = await assets.getContentAsset(scope,contentAssetId);
  expect(restored.contentStatus).toBe('draft');
  expect(restored.processing).toBeUndefined();
  await expect(processing.submit(scope,contentAssetId,'retry',randomUUID())).rejects.toMatchObject({code:'VIDEO_SOURCE_CHANGED'});
});

it('fences a missing source pin or changed version before offering a retry',async () => {
  const scope = await owner(), videoResourceId = await resource(scope.userId);
  const {contentAssetId,taskId} = await assets.submitVideoTranscription(scope,{sourceKind:'home_upload',videoResourceId},randomUUID());
  await root.query("UPDATE tasks SET state='failed',error_code='TRANSIENT',retryable=true WHERE id=$1",[taskId]);
  await root.query("UPDATE resources SET object_version='replaced' WHERE resource_id=$1",[videoResourceId]);
  const expected = {stage:'failed',errorCode:'VIDEO_SOURCE_CHANGED',failedStage:'audio_preparation',allowedActions:[]};
  expect((await assets.getContentAsset(scope,contentAssetId)).processing).toMatchObject(expected);
  await root.query("UPDATE resources SET object_version='oss-version:fixture' WHERE resource_id=$1",[videoResourceId]);
  await root.query("DELETE FROM content_asset_resource_refs WHERE content_asset_id=$1 AND usage='source-video'",[contentAssetId]);
  expect((await assets.getContentAsset(scope,contentAssetId)).processing).toMatchObject(expected);
  await expect(processing.submit(scope,contentAssetId,'retry',randomUUID())).rejects.toMatchObject({code:'VIDEO_SOURCE_CHANGED'});
  expect((await root.query('SELECT 1 FROM video_transcription_jobs WHERE asset_id=$1',[contentAssetId])).rowCount).toBe(1);
});
