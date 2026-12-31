import { readFileSync } from 'node:fs';
import { Script } from 'node:vm';
import { describe, expect, it } from 'vitest';
import { loadConfig } from '../../src/config/config.js';
import { env } from '../helpers.js';

const worker = {...env,WORLD_ENABLED:'true',MANTICORE_URL:'http://manticore:9308',MANTICORE_TOKEN:'f'.repeat(64)};
const remote = {...worker,STORAGE_DRIVER:'aliyun-oss',STORAGE_ALIYUN_OSS_ENDPOINT:'https://oss-cn-beijing.aliyuncs.com',
  STORAGE_ALIYUN_OSS_BUCKET:'fixture',ALIYUN_RAM_ACCESS_KEY_ID:'fixture',ALIYUN_RAM_ACCESS_KEY_SECRET:'fixture',WORLD_REMOTE_ENABLED:'true',JUSTONE_API_TOKEN:'fixture-jo',TIKHUB_API_TOKEN:'fixture-tik',
  FUNASR_COMPUTE_PROVIDER:'fixed',FUNASR_COMPUTE_FIXED_BASE_URL:'http://funasr.internal:8000',
  FUNASR_COMPUTE_CALLBACK_ORIGIN:'https://server.internal',FUNASR_API_TOKEN:'fixture'};
describe('external world remote opt-in',()=>{
  it('keeps all remote activity off by default and rejects mixed file and remote inputs',()=>{
    expect(loadConfig('worker',{...remote,WORLD_ENABLED:'false'}).worldRemote).toBe(false);
    expect(loadConfig('worker',worker).worldRemote).toBe(false);
    expect(loadConfig('worker',remote).worldRemote).toBe(true);
    expect(loadConfig('worker',remote).funAsr).toMatchObject({worldMaxWaitMs:43_200_000});
    expect(loadConfig('worker',{...remote,WORLD_ASR_MAX_WAIT_MS:'60000'}).funAsr).toMatchObject({worldMaxWaitMs:60000});
    expect(()=>loadConfig('worker',{...remote,WORLD_ASR_MAX_WAIT_MS:'-1'})).toThrow('WORLD_ASR_MAX_WAIT_MS');
    expect(()=>loadConfig('worker',{...remote,STORAGE_DRIVER:'local'})).toThrow('WORLD_AUDIO_STORAGE_UNAVAILABLE');
    expect(()=>loadConfig('worker',{...remote,WORLD_SOURCE_FILE:'/feed.json'})).toThrow('WORLD_SOURCE_FILE');
  });
  it('checks deployment defaults and blocks unplanned remote traffic or a new listener',()=>{
    const script = new Script(readFileSync('scripts/release/changes/20261222-external-world/verify-config.mjs','utf8'));
    const check = (role:string, extra:Record<string,string>={})=>
      script.runInNewContext({process:{env:{SERVICE_ROLE:role,...extra}}});
    for (const role of ['worker','scheduler','api-server']) expect(()=>check(role)).not.toThrow();
    for (const role of ['worker','scheduler']) {
      expect(()=>check(role,{WORLD_REMOTE_ENABLED:'true'})).toThrow('WORLD_DEPLOYMENT_SWITCH_UNEXPECTED');
      expect(()=>check(role,{WORLD_SOURCE_FILE:'/feed.json'})).toThrow('WORLD_SOURCE_FILE_UNEXPECTED');
    }
    for (const key of ['WORLD_SEARCH_ENABLED','WORLD_SAG2_ENABLED','WORLD_SEARCH_MTLS_ENABLED']) {
      expect(()=>check('api-server',{[key]:'true'})).toThrow('WORLD_DEPLOYMENT_SWITCH_UNEXPECTED');
    }
    expect(()=>check('api-server',{WORLD_SAG2_MAX_HOPS:'3'})).toThrow('WORLD_HOPS_INVALID');
  });
  it('only requires and exposes remote credentials where used',()=>{
    const schedule=loadConfig('scheduler',{...env,WORLD_ENABLED:'true',WORLD_REMOTE_ENABLED:'true'});
    expect(schedule.worldRemote).toBe(true);
    expect(schedule.justOneApiToken).toBeUndefined();
    expect(schedule.tikHubApiToken).toBeUndefined();
    expect(schedule.dataXApiKey).toBeUndefined();
    expect(loadConfig('worker',{...remote,JUSTONE_API_TOKEN:'',TIKHUB_API_TOKEN:'',DATAXAPI_KEY:'fixture-dx'}))
      .toMatchObject({worldRemote:true,dataXApiKey:'fixture-dx'});
    expect(loadConfig('worker',{...worker,WORLD_REMOTE_ENABLED:'true',WORKER_QUEUES:'indexing'}).worldRemote).toBe(true);
    for (const key of ['JUSTONE_API_TOKEN','TIKHUB_API_TOKEN']) {
      expect(loadConfig('worker',{...remote,[key]:''}).worldRemote).toBe(true);
    }
    expect(()=>loadConfig('worker',{...remote,JUSTONE_API_TOKEN:'',TIKHUB_API_TOKEN:' '}))
      .toThrow('WORLD_PROVIDER_NOT_CONFIGURED');
    expect(()=>loadConfig('worker',{...remote,FUNASR_COMPUTE_PROVIDER:'disabled'})).toThrow('WORLD_FUNASR_ENDPOINT');
  });
});
