import type { AppConfig } from '../../src/config/config.js';
import { loadTestConfig } from '../sms-fixture.js';
import { testJwtEnv } from '../integration/jwt-fixture.js';
import { configureTestMilvus } from './milvus.js';

export function acceptanceConfig(role:'api-server'|'worker'|'scheduler'|'migrate',storage:string,prefix:string):AppConfig{
  const env=process.env;
  const database=env[`TEST_DATABASE_${({ 'api-server':'API',worker:'WORKER',scheduler:'SCHEDULER',migrate:'MIGRATION' })[role]}_URL`];
  const url=database?new URL(database):undefined;
  if(env.TEST_RAG_ACCEPTANCE!=='true'||env.TEST_MILVUS_MODE!=='local'||!url||url.hostname!=='127.0.0.1'
    ||!/^\/huahuo_test_[a-f0-9]{32}$/u.test(url.pathname)||!/^127\.0\.0\.1:\d{1,5}$/u.test(env.TEST_MILVUS_ADDRESS??'')
    ||!['REDIS_CACHE_URL','REDIS_QUEUE_URL'].every(key=>env[key]&&new URL(env[key]!).hostname==='127.0.0.1'))
    throw new Error('RAG_ACCEPTANCE_REQUIRES_ISOLATED_DEPENDENCIES');
  const cfg=loadTestConfig(role,{...env,...testJwtEnv,DATABASE_URL:database,APP_ENV:'test',ALLOW_MOCK_PROVIDERS:'true',
    APP_TOKEN_SECRET:'rag-acceptance-fixture-'.repeat(3),APP_PUBLIC_BASE_URL:'http://rag-acceptance.test',LOG_LEVEL:'silent',
    REDIS_KEY_PREFIX:prefix,STORAGE_DRIVER:'local',STORAGE_LOCAL_ROOT:storage,KB_INDEX_LAYOUT:'sparse-v1',
    RAG_PROVIDER_MODE:'mock',RAG_RERANK_PROVIDER:'disabled',RAG_SOURCE_ALLOWED_HOSTS:'fixture.test',WORKER_QUEUES:'indexing'});
  configureTestMilvus(cfg);
  cfg.kb.contentAssetEnabled=true;
  cfg.workerQueues=['indexing'];
  return cfg;
}

/** Deterministic shared lexical features exercise vector plumbing without an external model. */
export function fixtureVector(text:string):number[]{
  const terms=new Set<string>();
  for(const token of text.normalize('NFKC').toLowerCase().match(/[\p{Script=Han}]+|[a-z\d]+/gu)??[]){
    if(/^[a-z\d]+$/u.test(token)){terms.add(token);continue;}
    const chars=[...token];
    for(const [i,char] of chars.entries()){
      terms.add(char);
      if(chars[i+1])terms.add(char+chars[i+1]);
    }
  }
  const vector=Array<number>(1024).fill(0);
  for(const term of terms){
    let hash=2166136261;
    for(const char of term)hash=Math.imul(hash^char.codePointAt(0)!,16777619);
    const i=1+((hash>>>0)%1023);
    vector[i]=vector[i]!+1;
  }
  if(!terms.size)vector[0]=1;
  return vector;
}

export function percentile(values:number[],q:number):number|null{
  if(!values.length)return null;
  const sorted=[...values].sort((a,b)=>a-b);
  return Math.round(sorted[Math.ceil(sorted.length*q)-1]!*10)/10;
}

export function bump(counts:Record<string,number>, key:string, by=1){counts[key]=(counts[key]??0)+by;}
