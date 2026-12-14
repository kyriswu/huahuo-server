import { randomUUID } from 'node:crypto';
import { afterAll, beforeAll, expect, it, vi } from 'vitest';
import { buildApiServer } from '../../src/apps/api-server.js';
import { migrate } from '../../src/db/migrate.js';
import { poolFor } from '../../src/plugins/dependencies.js';
import { TaskWorkers } from '../../src/modules/tasks/queue.js';
import { workerTaskBindings } from '../../src/apps/worker-task-bindings.js';
import { loadTestConfig } from '../sms-fixture.js';
import { testJwtEnv } from './jwt-fixture.js';

const db=process.env.TEST_DATABASE_MIGRATION_URL,redis=process.env.REDIS_QUEUE_URL;
if(!db||new URL(db).hostname!=='127.0.0.1'||!/^\/huahuo_test_[a-z0-9_]+$/u.test(new URL(db).pathname)
  ||!redis||new URL(redis).hostname!=='127.0.0.1'||Number(new URL(redis).pathname.slice(1))<10)throw Error('ISOLATED_DEPENDENCIES_REQUIRED');
const rootConfig=loadTestConfig('migrate',{DATABASE_URL:db}),root=poolFor(rootConfig);
beforeAll(()=>migrate(rootConfig),20000);
afterAll(()=>root.end());

it('awaits file results from API internals on existing Worker concurrency without assets, ASR jobs or business rows',async()=>{
  const env={...testJwtEnv,APP_ENV:'test',LOG_LEVEL:'silent',APP_TOKEN_SECRET:'audio-preparation-isolated-test-secret-only',
    APP_PUBLIC_BASE_URL:'http://127.0.0.1:3000',
    REDIS_QUEUE_URL:redis,REDIS_CACHE_URL:process.env.REDIS_CACHE_URL,REDIS_KEY_PREFIX:'audio-prepare-'+randomUUID(),
    STORAGE_DRIVER:'aliyun-oss',STORAGE_ALIYUN_OSS_ENDPOINT:'https://oss-cn-beijing.aliyuncs.com',STORAGE_ALIYUN_OSS_BUCKET:'fixture-audio',
    PROCESSING_NODES_CLOUD_CONTROL_ENABLED:'false',WORKER_QUEUES:'content'};
  const config=loadTestConfig('worker',{...env,DATABASE_URL:process.env.TEST_DATABASE_WORKER_URL});
  const pool=poolFor(config),api=await buildApiServer({config:loadTestConfig('api-server',{...env,DATABASE_URL:process.env.TEST_DATABASE_API_URL})});
  let active=0,maxActive=0,release!:()=>void;
  const gate=new Promise<void>(resolve=>{release=resolve;});
  const convert=vi.fn(async input=>{
    active++;maxActive=Math.max(maxActive,active);await gate;active--;
    return {objectKey:`audio-extractions/${input.requestId}.wav`,version:'etag:fixture',mimeType:'audio/wav' as const,sizeBytes:84};
  });
  const workers=new TaskWorkers(pool,config,{execute:async()=>{throw Error('BUSINESS_EXECUTOR_MUST_NOT_RUN');},close:async()=>undefined}, workerTaskBindings,
    undefined,undefined,undefined,undefined,convert);
  try{
    await vi.waitFor(()=>expect(workers.healthy()).toBe(true),{timeout:5000});
    const limit=workers.workers[0]!.concurrency;
    const inputs=Array.from({length:limit+2},()=>({requestId:randomUUID(),videoUrl:'https://video.example.test/a.mp4'}));
    const pending=inputs.map(input=>api.prepareAudio(input));
    try{await vi.waitFor(()=>expect(active).toBe(limit),{timeout:5000});expect(convert).toHaveBeenCalledTimes(limit);}
    finally{release();}
    const results=await Promise.all(pending);
    expect(maxActive).toBe(limit);expect(convert).toHaveBeenCalledTimes(inputs.length);
    for(const [index,result]of results.entries())expect(result).toMatchObject({objectKey:`audio-extractions/${inputs[index]!.requestId}.wav`,mimeType:'audio/wav',sizeBytes:84,url:expect.stringContaining('https://')});
    expect((await api.prepareAudio(inputs[0]!)).objectKey).toBe(results[0]!.objectKey);
    expect(convert).toHaveBeenCalledTimes(inputs.length);
    await expect(api.prepareAudio({...inputs[0]!,videoUrl:'https://video.example.test/other.mp4'})).rejects.toThrow('AUDIO_PREPARATION_REQUEST_CONFLICT');
    const ids=inputs.map(input=>input.requestId);
    for(const [table,column]of [['tasks','id'],['resources','resource_id'],['content_assets','content_asset_id'],['funasr_jobs','task_id']]){
      expect((await root.query(`SELECT 1 FROM ${table} WHERE ${column}=ANY($1::uuid[])`,[ids])).rows).toEqual([]);
    }
  }finally{release();await workers.close();await api.close();await pool.end();}
},20000);
