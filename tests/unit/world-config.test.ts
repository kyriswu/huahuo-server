import { readFileSync } from 'node:fs';
import { Script } from 'node:vm';
import { describe, expect, it } from 'vitest';
import { loadConfig } from '../../src/config/config.js';
import { env } from '../helpers.js';

const worker = {...env,WORLD_ENABLED:'true',MANTICORE_URL:'http://manticore:9308',MANTICORE_TOKEN:'f'.repeat(64)};
const remote = {...worker,WORLD_REMOTE_ENABLED:'true',JUSTONE_API_TOKEN:'fixture-jo',TIKHUB_API_TOKEN:'fixture-tik',
  FUNASR_COMPUTE_PROVIDER:'fixed',FUNASR_COMPUTE_FIXED_BASE_URL:'http://funasr.internal:8000',
  FUNASR_COMPUTE_CALLBACK_ORIGIN:'https://server.internal',FUNASR_API_TOKEN:'fixture'};
describe('external world remote opt-in',()=>{
  it('keeps all remote activity off by default and rejects mixed file and remote inputs',()=>{
    expect(loadConfig('worker',{...remote,WORLD_ENABLED:'false'}).worldRemote).toBe(false);
    expect(loadConfig('worker',worker).worldRemote).toBe(false);
    expect(loadConfig('worker',remote).worldRemote).toBe(true);
    expect(()=>loadConfig('worker',{...remote,WORLD_SOURCE_FILE:'/feed.json'})).toThrow('WORLD_SOURCE_FILE');
  });
  it('uses the same credential minimum in the local deployment check',()=>{
    const script = new Script(readFileSync('scripts/release/changes/20261214-chat-attachment-steps/verify-config.mjs','utf8'));
    const check = (jo:string,tik:string)=>script.runInNewContext({process:{env:{
      ...remote,SERVICE_ROLE:'worker',WORKER_QUEUES:'maintenance',JUSTONE_API_TOKEN:jo,TIKHUB_API_TOKEN:tik,
    }}});
    expect(()=>check('jo','')).not.toThrow();
    expect(()=>check('','tik')).not.toThrow();
    expect(()=>check(' ','')).toThrow('WORLD_REMOTE_CONFIGURATION_INVALID');
  });
  it('only requires and exposes remote credentials where used',()=>{
    const schedule=loadConfig('scheduler',{...env,WORLD_ENABLED:'true',WORLD_REMOTE_ENABLED:'true'});
    expect(schedule.worldRemote).toBe(true);
    expect(schedule.justOneApiToken).toBeUndefined();
    expect(schedule.tikHubApiToken).toBeUndefined();
    expect(loadConfig('worker',{...worker,WORLD_REMOTE_ENABLED:'true',WORKER_QUEUES:'indexing'}).worldRemote).toBe(true);
    for (const key of ['JUSTONE_API_TOKEN','TIKHUB_API_TOKEN']) {
      expect(loadConfig('worker',{...remote,[key]:''}).worldRemote).toBe(true);
    }
    expect(()=>loadConfig('worker',{...remote,JUSTONE_API_TOKEN:'',TIKHUB_API_TOKEN:' '}))
      .toThrow('WORLD_PROVIDER_NOT_CONFIGURED');
    expect(()=>loadConfig('worker',{...remote,FUNASR_COMPUTE_PROVIDER:'disabled'})).toThrow('WORLD_FUNASR_ENDPOINT');
  });
});
