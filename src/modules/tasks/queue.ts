import { DelayedError, Worker, type Job } from 'bullmq';
import { Redis } from 'ioredis';
import type { FastifyBaseLogger } from 'fastify';
import type pg from 'pg';
import type { AppConfig } from '../../config/config.js';
import { COMPUTE_READINESS_POLL_MS } from '../../lib/compute-readiness.js';
import type { QueueName } from './model.js';
import { defaultTaskConcurrency, isWorldQueue, worldQueues, worldAudioQueue, type WorldQueue } from './task-policy.js';
import type { TaskEngine } from './engine.js';
import type { Attempt } from './execution.js';
import { RuntimeSettings, currentRuntimeConfig } from '../runtime-settings/service.js';
import { observeTaskMetrics, withApplicationMetrics, type TaskMetrics } from '../../plugins/metrics.js';
import { taskLogFields, withTaskTrace } from './observability.js';

interface DedicatedConsumer {
 healthy(): boolean;
 updateConcurrency?(concurrency:number):void;
 stop(): void;
 close(): Promise<void>;
}
export interface TaskWorkerOptions {
 metrics?: TaskMetrics;
 logger?: FastifyBaseLogger;
 queueJobs?: Readonly<Record<string,{ run(job:Job):Promise<unknown>; delayOnDrain?:boolean }>>;
 audioConcurrency?():Promise<number>;
 beforeExecute?(attempt:Attempt):Promise<void>;
 startDedicated?(execute:(attempt:Attempt)=>Promise<void>,concurrency?:number):DedicatedConsumer;
 onConfiguration?():void;
 collect?(signal:AbortSignal):Promise<void>;
 cleanup?: { run():Promise<void>; stop():void };
 close?():Promise<void>;
}
export const concurrency:Record<QueueName,number>={...defaultTaskConcurrency};
export class TaskWorkers {
 private dedicated?:DedicatedConsumer;
 private refreshTimer?:NodeJS.Timeout;private refresh?:Promise<void>;
 private cleanupTimer?:NodeJS.Timeout;private cleanup?:Promise<void>;private cleanupActive=false;
 private computeCollectionTimer?:NodeJS.Timeout;private computeCollection?:Promise<void>;
 private computeCollectionAbort?:AbortController;private computeCollectionActive=false;
 private draining?:Promise<void>;private closing?:Promise<void>;private active=0;
 readonly connection:Redis;readonly workers:Worker[];private stopping=false;
 constructor(pool:pg.Pool,config:AppConfig,engine:TaskEngine,private readonly options:TaskWorkerOptions={}){
  const {metrics,logger}=options;
  const settings=new RuntimeSettings(pool,config);
  this.connection=new Redis(config.redisQueueUrl,{maxRetriesPerRequest:null,connectTimeout:1500,retryStrategy:n=>Math.min(n*200,2000)});
  this.connection.on('error',()=>undefined);
  const runAttempt = (a:Attempt) => {
    return withTaskTrace(a,async()=>{
    const startedAt = performance.now();
    const log=logger;log?.info({event:'task.step.started',...taskLogFields(a)},'Task step started');
    let lost=false;let heartbeatRunning=false;const controller=new AbortController();a.signal=controller.signal;
    const loseLease=()=>{lost=true;clearInterval(timer);controller.abort();};
    const timer=setInterval(()=>{
     if(lost||heartbeatRunning)return;
     heartbeatRunning=true;
     void engine.heartbeat(a).then(ok=>{if(!ok)loseLease();}).catch(loseLease).finally(()=>{heartbeatRunning=false;});
    },Math.max(250,config.taskLeaseMs/3));
    try{
     if(options.beforeExecute)await options.beforeExecute(a);
     if(!lost){await engine.execute(a);log?.info({event:'task.step.finished',...taskLogFields(a),'step.outcome':a.stepOutcome??'stale'},'Task step returned');}
     else log?.info({event:'task.step.finished',...taskLogFields(a),'step.outcome':'stale'},'Task step lease lost');
    }catch(error){
     const failure=error as {code?:unknown;retryable?:boolean;retryAfterMs?:number}|null|undefined;
     const errorCode=typeof failure?.code==='string'?failure.code:'TASK_EXECUTION_FAILED';
     let outcome='unrecorded';
     try{await engine.fail(a,errorCode,failure?.retryable!==false,failure?.retryAfterMs);outcome=a.stepOutcome??'stale';}
     finally{log?.error({event:'task.step.error',...taskLogFields(a),err:error,errorCode,'step.outcome':outcome},'Task step error');}
    }
    finally{
     clearInterval(timer);
     observeTaskMetrics(metrics, m => m.recordTaskStage?.(a.task.queue, 'execution', (performance.now() - startedAt) / 1000));
    }
    });
  };
  const runDedicated=async (attempt:Attempt)=>{
   this.active++;
   try { await withApplicationMetrics(metrics,()=>settings.run(()=>runAttempt(attempt))); }
   finally { this.active--; }
  };
  const names:(QueueName|WorldQueue)[]=[...config.workerQueues];
  if(config.worldRemote && config.workerQueues.includes('maintenance')) {
   names.push(...worldQueues.filter(q=>options.queueJobs?.[q+':world.process']));
  }
  this.workers=names.map(name=>{
   const w=new Worker(name,async (job,token)=>{
    const queueJob=options.queueJobs?.[name+':'+job.name];
    // A delivery already fetched during pause remains recoverable from the PG outbox.
    if(this.stopping){
     if(queueJob?.delayOnDrain){await job.moveToDelayed(Date.now()+1000,token);throw new DelayedError();}
     return;
    }
    this.active++;
    observeTaskMetrics(metrics, m => m.changeTaskWorkerActive?.(name, 1));
    try{
    if(queueJob)return await queueJob.run(job);
    if(isWorldQueue(name))return;
    return await withApplicationMetrics(metrics,()=>settings.run(async()=>{
    if(typeof job.data.taskId!=='string'||!/^[a-f0-9-]{36}$/.test(job.data.taskId))return;
    if(this.stopping)return;
    const attempt=await engine.claim(job.data.taskId,config.instanceId,name);
    if(attempt){
     // Re-armed Redis jobs retain their original timestamp.
     const processedOn = job.processedOn;
     if (job.attemptsStarted === 1 && processedOn != null) {
      observeTaskMetrics(metrics, m => m.recordTaskStage?.(name, 'redis_wait', (processedOn - job.timestamp) / 1000));
     }
     return runAttempt(attempt);
    }
   }));}finally{
    this.active--;
    observeTaskMetrics(metrics, m => m.changeTaskWorkerActive?.(name, -1));
   }
   },{connection:this.connection,prefix:config.queuePrefix,autorun:false,concurrency:isWorldQueue(name)?1:config.taskPolicy.concurrency[name],lockDuration:config.taskLeaseMs*2,maxStalledCount:1});
   w.on('error',()=>undefined);return w;
  });
  const refresh = async () => {
   try {
    const voiceprintConcurrency=await settings.run(async () => {
     options.onConfiguration?.();
     for (const w of this.workers) {
      if (!isWorldQueue(w.name)) w.concurrency = config.taskPolicy.concurrency[w.name as QueueName];
      observeTaskMetrics(metrics, m => m.setTaskWorkerCapacity?.(w.name, w.concurrency));
      if (!w.isRunning() && !this.stopping) void w.run().catch(() => undefined);
     }
     // Start all lanes at their safe initial limits before observing the ASR pool.
     const audio = this.workers.find(w=>w.name===worldAudioQueue);
     if (audio && options.audioConcurrency) {
      audio.concurrency = await options.audioConcurrency().catch(()=>1);
      observeTaskMetrics(metrics, m => m.setTaskWorkerCapacity?.(audio.name, audio.concurrency));
     }
     return currentRuntimeConfig()?.voiceprint?.dispatchConcurrency;
    });
    if(!this.stopping&&options.startDedicated){
     this.dedicated??=options.startDedicated(runDedicated,voiceprintConcurrency);
     if(voiceprintConcurrency!==undefined)this.dedicated.updateConcurrency?.(voiceprintConcurrency);
    }
   } catch { /* Keep last validated limits; task execution still requires a current DB snapshot. */ }
   finally {
    if (!this.stopping) {
     this.refreshTimer = setTimeout(() => { this.refresh = refresh(); }, 5000);
     this.refreshTimer.unref();
    }
   }
  };
  this.refresh=refresh();
  if(options.collect)this.startComputeCollection(options.collect);
  if(options.cleanup){
   const maintenance=options.cleanup;
   const cleanup=async()=>{
    if(this.stopping)return;
    this.cleanupActive=true;
    try{await maintenance.run();}
    catch{logger?.warn({code:'UPLOAD_CLEANUP_UNAVAILABLE'},'Temporary upload cleanup unavailable');}
    finally{this.cleanupActive=false;if(!this.stopping){this.cleanupTimer=setTimeout(()=>{this.cleanup=cleanup();},60_000);this.cleanupTimer.unref();}}
   };
   this.cleanupTimer=setTimeout(()=>{this.cleanup=cleanup();},5000);this.cleanupTimer.unref();
  }
 }
 private startComputeCollection(collect: (signal: AbortSignal) => Promise<void>) {
  const controller = new AbortController();
  this.computeCollectionAbort = controller;
  const run = async () => {
   if (controller.signal.aborted) return;
   this.computeCollectionActive = true;
   try { await collect(controller.signal); }
   catch {
    if (!controller.signal.aborted) this.options.logger?.warn({ code: 'COMPUTE_RECONCILIATION_DEFERRED' }, 'Compute reconciliation deferred');
   } finally {
    this.computeCollectionActive = false;
    if (!controller.signal.aborted) schedule();
   }
  };
  const schedule = () => {
   this.computeCollectionTimer = setTimeout(() => { this.computeCollection = run(); }, COMPUTE_READINESS_POLL_MS);
   this.computeCollectionTimer.unref();
  };
  schedule();
 }
 healthy(){return !this.stopping&&(!this.options.startDedicated||this.dedicated?.healthy()===true)&&this.workers.every(w=>w.isRunning());}
 activeJobs(){return this.active+Number(this.cleanupActive)+Number(this.computeCollectionActive);}
 drain(){
  if(this.draining)return this.draining;
  this.stopping=true;if(this.refreshTimer)clearTimeout(this.refreshTimer);
  if(this.cleanupTimer)clearTimeout(this.cleanupTimer);this.options.cleanup?.stop();
  if (this.computeCollectionTimer) clearTimeout(this.computeCollectionTimer);
  this.computeCollectionAbort?.abort();
  this.dedicated?.stop();
  // Local pause stops fetching immediately, while preserving active job lock/lease renewal.
  this.draining=Promise.all(this.workers.map(w=>w.pause(true))).then(()=>undefined);
  return this.draining;
 }
 close(){
  this.closing??=(async()=>{
   try{
    await this.drain();
    await Promise.all([this.refresh,this.cleanup,this.computeCollection]);
    await Promise.all([...this.workers.map(w=>w.close()),this.dedicated?.close()]);
    await this.options.close?.();
   }finally{this.connection.disconnect();}
  })();
  return this.closing;
 }
}
