import { MilvusClient } from '@zilliz/milvus2-sdk-node';
import { monitorEventLoopDelay } from 'node:perf_hooks';
import { setTimeout as wait } from 'node:timers/promises';
import { buildApiServer } from '../../src/apps/api-server.js';
import { createDependencies } from '../../src/plugins/dependencies.js';
import { acceptanceConfig,bump,fixtureVector } from './rag-acceptance-fixtures.js';

const config=acceptanceConfig('api-server',process.env.TEST_RAG_STORAGE!,process.env.TEST_RAG_QUEUE_PREFIX!);
config.logLevel='info';
const dependencies=createDependencies(config),pool=dependencies.pool!;
const delay=monitorEventLoopDelay({resolution:10});
const counters=()=>({pgCalls:0,pgPointChecks:0,pgWaitPeak:0,sdkSearches:0,sdkAnalyses:0,modelCalls:0,
  candidates:0,originBytes:0,limits:{} as Record<string,number>,stops:{} as Record<string,number>});
let count=counters(),rssPeak=process.memoryUsage.rss(),modelDelay=25,modelActive=0,modelPeak=0,closing=false;
delay.enable();
const sample=setInterval(()=>{
  rssPeak=Math.max(rssPeak,process.memoryUsage.rss());
  count.pgWaitPeak=Math.max(count.pgWaitPeak,pool.waitingCount);
},25);
sample.unref();
pool.on('connect',client=>{
  const query=client.query;
  client.query=function(...args:unknown[]){
    count.pgCalls++;
    const sql=typeof args[0]==='string'?args[0]:undefined;
    if(sql?.includes('AS chunk')&&Array.isArray(args[1])&&Array.isArray(args[1][3])) count.pgPointChecks+=args[1][3].length;
    return Reflect.apply(query,client,args);
  } as typeof client.query;
});
const prototype=MilvusClient.prototype;
for(const [method,counter] of [['search','sdkSearches'],['runAnalyzer','sdkAnalyses']] as const){
  const original=Reflect.get(prototype,method);
  if(typeof original==='function')Object.defineProperty(prototype,method,{configurable:true,value:function(this:MilvusClient,...args:unknown[]){
    count[counter]++;
    return Reflect.apply(original,this,args);
  }});
}

async function main(){
  const app=await buildApiServer({config,dependencies,loggerStream:{write(line:string){
    if(!line.includes('rag.query.finished'))return;
    const record=JSON.parse(line) as {event?:string;limits?:string[];originBytes?:number;recall?:{requestedCandidates?:number;stop?:string}};
    if(record.event!=='rag.query.finished')return;
    for(const reason of record.limits??[])bump(count.limits,reason);
    if(record.recall?.stop)bump(count.stops,record.recall.stop);
    count.candidates+=record.recall?.requestedCandidates??0;
    count.originBytes+=record.originBytes??0;
  }},ragQueryDependencies:{embedding:{model:config.rag.embeddingModel,dimensions:1024,embed:async(texts,options)=>{
    count.modelCalls++;
    modelPeak=Math.max(modelPeak,++modelActive);
    try{await wait(modelDelay,undefined,{signal:options?.signal});return texts.map(fixtureVector);}
    finally{modelActive--;}
  }}}});
  const close=async()=>{
    if(closing)return;
    closing=true;
    clearInterval(sample);delay.disable();
    try{await app.close();}
    finally{if(process.connected)process.disconnect();}
  };
  process.once('disconnect',()=>{void close();});
  process.once('SIGTERM',()=>{void close();});
  process.on('message',(message:{type:string;id:number;delay?:number})=>{
    if(message.type==='stop'){void close();return;}
    if(message.type==='reset'){
      count=counters();delay.reset();rssPeak=process.memoryUsage.rss();modelPeak=modelActive;
      if(message.delay!==undefined)modelDelay=message.delay;
    }
    process.send?.({id:message.id,...count,rssPeak,modelPeak,eventLoopP99:Math.round(delay.percentile(99)/100_000)/10});
  });
  const address=await app.listen({host:'127.0.0.1',port:0});
  process.send?.({ready:address});
}
main().catch(error=>{
  process.send?.({failed:true});
  console.error(error instanceof Error?error.name:'RAG_ACCEPTANCE_API_FAILED');
  process.exitCode=1;
  if(process.connected)process.disconnect();
  clearInterval(sample);delay.disable();
  void dependencies.close();
});
