import type { Attempt } from './execution.js';
import type { BindWorkerTasks } from '../../apps/worker-task-bindings.js';
import { VoiceprintDispatch } from '../voiceprint/dispatch.js';
import { cleanDeletedChats } from '../chat/cleanup.js';
import { ChatJobs } from '../chat/jobs.js';
import { AssetFileExtractionJobs } from '../content-assets/file-extraction.js';
import { LinkExtractionJobs } from '../content-assets/link-import.js';
import { LinkMediaJobs } from '../content-assets/link-media.js';
import { LinkImageInterpretations } from '../content-assets/link-image-interpretation.js';
import { ContentAssetService } from '../content-assets/service.js';
import { createLinkExtractor, configuredProviders } from '../../integrations/link-resolution/index.js';
import { LinkProviderStatus } from '../../integrations/link-resolution/status.js';
import type { Dependencies } from '../../plugins/dependencies.js';
import { RecordingOutlineJobs } from '../funasr/recording-outline.js';
import { AiTemplateAgentClient } from '../ai-templates/agent-client.js';
import { PositioningJobs } from '../basic-positioning/jobs.js';
import { AgentOutlineProvider } from '../funasr/outline-provider.js';
import { TextIngestionJobs } from '../text-ingestion/jobs.js';
import { DelayedError, UnrecoverableError, Worker } from 'bullmq';
import { Redis } from 'ioredis';
import type pg from 'pg';
import type { AppConfig } from '../../config/config.js';
import type { QueueName } from './model.js';
import { defaultTaskConcurrency } from './task-policy.js';
import { TaskEngine } from './engine.js';
import { StorageJobs } from '../storage/jobs.js';
import { StorageService } from '../storage/service.js';
import { storageFor } from '../storage/port.js';
import { BillingService } from '../billing/service.js';
import type { ExternalTaskExecutor, TaskExecutor } from './execution.js';
import { ContentAssetIndexJobs } from '../ingestion/jobs.js';
import {RuntimeSettings} from '../runtime-settings/service.js';
import {ProcessingNodeJobs} from '../processing-nodes/jobs.js';
import { observeTaskMetrics, withApplicationMetrics, type TaskMetrics } from '../../plugins/metrics.js';
import type {FastifyBaseLogger} from 'fastify';
import { taskLogFields, withTaskTrace } from './observability.js';
import { RedisTemporaryUploads } from '../storage/temporary-uploads.js';
import { releaseFinishedVoiceprintSamples, type VoiceprintJobs } from '../voiceprint/jobs.js';
import { TemporaryUploadCleaner } from '../storage/temporary-upload-cleaner.js';
import { audioPreparationJob } from './audio-preparation.js';
import { prepareAudioObject, type AudioPreparationInput } from './audio-object.js';
import { VideoTranscriptionJobs } from './video-transcription-jobs.js';
export const concurrency:Record<QueueName,number>={...defaultTaskConcurrency};
export class TaskWorkers {
 private readonly voiceprintDispatch?: VoiceprintDispatch;
 private refreshTimer?:NodeJS.Timeout;private refresh?:Promise<void>;
 private cleanupTimer?:NodeJS.Timeout;private cleanup?:Promise<void>;private cleanupActive=false;
 private computeCollectionTimer?: NodeJS.Timeout;
 private computeCollection?: Promise<void>;
 private computeCollectionAbort?: AbortController;
 private computeCollectionActive = false;
 private readonly uploads?:RedisTemporaryUploads;private readonly uploadCleaner?:TemporaryUploadCleaner;
 private draining?:Promise<void>;private closing?:Promise<void>;private active=0;
 private readonly chat:ChatJobs;
 private readonly fileExtraction:AssetFileExtractionJobs;
 private readonly nodeJobs:ProcessingNodeJobs;
 readonly connection:Redis;readonly workers:Worker[];private stopping=false;private readonly contentAssetIndex:ContentAssetIndexJobs;private readonly textIngestion:TextIngestionJobs;
 constructor(
  pool: pg.Pool,
  config: AppConfig,
  private readonly rag: TaskExecutor & { close(): Promise<void> },
  bindTasks: BindWorkerTasks,
  metrics?: TaskMetrics,
  private readonly logger?: FastifyBaseLogger,
  asr?: ExternalTaskExecutor & { collect?(signal?: AbortSignal): Promise<void> },
  documentAck?: { collect(signal?: AbortSignal): Promise<void> },
  prepareAudio: typeof prepareAudioObject = prepareAudioObject,
  private readonly voiceprints?: { jobs?: Pick<VoiceprintJobs,'execute'>; cleanup(): Promise<void>; close(): Promise<void> },
  cache?: Dependencies['cache'],
 ){
  const audioStorage = config.storageDriver === 'aliyun-oss' ? storageFor(config) : undefined;
  if (audioStorage && (config.workerQueues.includes('ai') || config.workerQueues.includes('maintenance'))) {
   this.uploads = new RedisTemporaryUploads(config);
  }
  const videoJobs = audioStorage && new VideoTranscriptionJobs(pool,config,audioStorage);
  const linkMedia = audioStorage && new LinkMediaJobs(pool,config,audioStorage);
  const assets = new ContentAssetService(pool,'',config);
  this.fileExtraction = new AssetFileExtractionJobs(pool,config,storageFor(config),assets);
  const providerStatus = new LinkProviderStatus(config.queuePrefix,cache);
  const linkJobs = new LinkExtractionJobs(assets,createLinkExtractor(config,providerStatus.record),
    asr && config.funAsr?.role === 'worker' ? linkMedia : undefined);
  this.chat = new ChatJobs(pool,new StorageService(pool,config));
  const agent = new AiTemplateAgentClient(config.agentBaseUrl);
  const positioning = new PositioningJobs(pool,agent);
  const provider = agent.available ? new AgentOutlineProvider(agent) : undefined;
  const linkImages = audioStorage && this.uploads && new LinkImageInterpretations(new StorageService(pool,config,audioStorage,this.uploads));
  const outline = new RecordingOutlineJobs(pool,provider,assets,linkImages);
  this.nodeJobs=new ProcessingNodeJobs(pool,config);
  this.connection=new Redis(config.redisQueueUrl,{maxRetriesPerRequest:null,connectTimeout:1500,retryStrategy:n=>Math.min(n*200,2000)});
  this.connection.on('error',()=>undefined);this.contentAssetIndex=new ContentAssetIndexJobs(pool,config);this.textIngestion=new TextIngestionJobs(pool,config);const settings=new RuntimeSettings(pool,config);
  const resolveTask=bindTasks(pool,{
   storage:new StorageJobs(pool,storageFor(config),config),rag:this.rag,contentAssetIndex:this.contentAssetIndex,
   textIngestion:this.textIngestion,node:this.nodeJobs,asr,outline,links:linkJobs,video:videoJobs,
   fileExtraction:this.fileExtraction,voiceprints:voiceprints?.jobs,positioning,chat:this.chat,
  });
  const makeEngine=()=>new TaskEngine(pool,config.taskLeaseMs,{billing:new BillingService(pool,config),metrics,asr,resolveTask});
  const runAttempt = (engine: TaskEngine, a: Attempt) => {
    return withTaskTrace(a,async()=>{
    const startedAt = performance.now();
    const log=this.logger;log?.info({event:'task.step.started',...taskLogFields(a)},'Task step started');
    let lost=false;let heartbeatRunning=false;const controller=new AbortController();a.signal=controller.signal;
    const timer=setInterval(()=>{if(heartbeatRunning)return;heartbeatRunning=true;void engine.heartbeat(a).then(ok=>{if(!ok){lost=true;controller.abort();}}).catch(()=>{lost=true;controller.abort();}).finally(()=>{heartbeatRunning=false;});},Math.max(250,config.taskLeaseMs/3));
    try{
     // Explicit test-only processing barrier for kill/SIGTERM acceptance; never enabled in production.
     if(config.testTaskDelayMs&&a.task.kind==='demo.digest')await new Promise(r=>setTimeout(r,config.testTaskDelayMs));
     if(!lost){await engine.execute(a);log?.info({event:'task.step.finished',...taskLogFields(a),'step.outcome':a.stepOutcome??'stale'},'Task step returned');}
     else log?.info({event:'task.step.finished',...taskLogFields(a),'step.outcome':'stale'},'Task step lease lost');
    }catch(error){
     const failure=error as {code?:unknown;retryable?:boolean}|null|undefined;
     const errorCode=typeof failure?.code==='string'?failure.code:'TASK_EXECUTION_FAILED';
     let outcome='unrecorded';
     try{await engine.fail(a,errorCode,failure?.retryable!==false);outcome=a.stepOutcome??'stale';}
     finally{log?.error({event:'task.step.error',...taskLogFields(a),err:error,errorCode,'step.outcome':outcome},'Task step error');}
    }
    finally{
     clearInterval(timer);
     observeTaskMetrics(metrics, m => m.recordTaskStage?.(a.task.queue, 'execution', (performance.now() - startedAt) / 1000));
    }
    });
  };
  const voiceprintConfig = config.voiceprint;
  if (voiceprintConfig && voiceprints?.jobs && config.workerQueues.includes('content')) {
   this.voiceprintDispatch = new VoiceprintDispatch(makeEngine(), config.instanceId,
    voiceprintConfig.dispatchConcurrency, voiceprintConfig.enrollmentWeight, async attempt => {
     this.active++;
     try { await withApplicationMetrics(metrics, () => settings.run(() => runAttempt(makeEngine(),attempt))); }
     finally { this.active--; }
    }, () => this.logger?.warn({code:'VOICEPRINT_DISPATCH_UNAVAILABLE'},'Voiceprint dispatch deferred'),
     { match: voiceprintConfig.asrEnabled, enroll: Boolean(config.storageAliyunOss) });
  }
  this.workers=config.workerQueues.map(name=>{
   const w=new Worker(name,async (job,token)=>{
    // A delivery already fetched during pause remains recoverable from the PG outbox.
    if(this.stopping){
     if(job.name===audioPreparationJob){await job.moveToDelayed(Date.now()+1000,token);throw new DelayedError();}
     return;
    }
    this.active++;
    observeTaskMetrics(metrics, m => m.changeTaskWorkerActive?.(name, 1));
    try{
    if(name==='maintenance'&&job.name==='links.health')return providerStatus.checkOfficial();
    if(name==='maintenance'&&job.name==='chat.cleanup')return cleanDeletedChats(pool,config.agentBaseUrl);
    if(name==='content'&&job.name===audioPreparationJob){
     if(!audioStorage)throw new UnrecoverableError('AUDIO_STORAGE_NOT_CONFIGURED');
     try{
      const output=await prepareAudio(job.data as AudioPreparationInput,audioStorage,AbortSignal.timeout(65*60_000));
      this.logger?.info({event:'audio.preparation.succeeded',jobId:job.id,sizeBytes:output.sizeBytes},'Audio prepared');
      return output;
     }catch(error){
      const candidate=error instanceof Error?error.message:'';
      const code=/^(?:AUDIO_|VIDEO_|STORAGE_|UPLOAD_)[A-Z_]+$/u.test(candidate)?candidate:'AUDIO_PREPARATION_FAILED';
      this.logger?.warn({event:'audio.preparation.failed',jobId:job.id,code},'Audio preparation failed');
      if(/INVALID|MISMATCH|NOT_CONFIGURED|TOO_LARGE|AUDIO_EXTRACTION_FAILED|VIDEO_DOWNLOAD_(?:FORBIDDEN|NOT_MEDIA)/u.test(code))throw new UnrecoverableError(code);
      throw new Error(code,{cause:error});
     }
    }
    return await withApplicationMetrics(metrics,()=>settings.run(async()=>{
    const engine=makeEngine();
    if(typeof job.data.taskId!=='string'||!/^[a-f0-9-]{36}$/.test(job.data.taskId))return;
    if(this.stopping)return;
    const attempt=await engine.claim(job.data.taskId,config.instanceId,true);
    if(attempt){
     // Re-armed Redis jobs retain their original timestamp.
     const processedOn = job.processedOn;
     if (job.attemptsStarted === 1 && processedOn != null) {
      observeTaskMetrics(metrics, m => m.recordTaskStage?.(name, 'redis_wait', (processedOn - job.timestamp) / 1000));
     }
     return runAttempt(engine,attempt);
    }
   }));}finally{
    this.active--;
    observeTaskMetrics(metrics, m => m.changeTaskWorkerActive?.(name, -1));
   }
   },{connection:this.connection,prefix:config.queuePrefix,autorun:false,concurrency:config.taskPolicy.concurrency[name],lockDuration:config.taskLeaseMs*2,maxStalledCount:1});
   w.on('error',()=>undefined);return w;
  });
  const refresh = async () => {
   try {
    await settings.run(async () => {
     if (config.workerQueues.includes('content')) void providerStatus.publishConfigured(configuredProviders(config));
     for (const w of this.workers) {
      w.concurrency = config.taskPolicy.concurrency[w.name as QueueName];
      observeTaskMetrics(metrics, m => m.setTaskWorkerCapacity?.(w.name, w.concurrency));
      if (!w.isRunning() && !this.stopping) void w.run().catch(() => undefined);
     }
    });
   } catch { /* Keep last validated limits; task execution still requires a current DB snapshot. */ }
   finally {
    if (!this.stopping) {
     this.refreshTimer = setTimeout(() => { this.refresh = refresh(); }, 5000);
     this.refreshTimer.unref();
    }
   }
  };
  this.refresh=refresh();
  if ((asr?.collect || documentAck) && config.workerQueues.includes('content')) this.startComputeCollection(async signal => {
   const [audio, document] = await Promise.allSettled([asr?.collect?.(signal), documentAck?.collect(signal)]);
   if (!signal.aborted && audio.status === 'rejected') this.logger?.warn({ code: 'FUNASR_ALLOCATION_CLEANUP_DEFERRED' }, 'FunASR allocation cleanup deferred');
   if (!signal.aborted && document.status === 'rejected') this.logger?.warn({ code: 'DOCUMENT_ACK_RECONCILIATION_DEFERRED' }, 'Document ACK reconciliation deferred');
  });
  if(config.workerQueues.includes('maintenance')&&(voiceprints||(audioStorage&&this.uploads))){
   if(audioStorage&&this.uploads)this.uploadCleaner=new TemporaryUploadCleaner(pool,audioStorage,this.uploads,config);
   const cleanup=async()=>{
    if(this.stopping)return;
    this.cleanupActive=true;
    try{
     await voiceprints?.cleanup().catch(()=>this.logger?.warn({code:'VOICEPRINT_CLEANUP_DEFERRED'},'Voiceprint cleanup deferred'));
     if(this.uploadCleaner&&videoJobs&&linkMedia){
      for(const taskId of await videoJobs.cleanUnregisteredAudio(10))this.logger?.warn({taskId,code:'VIDEO_AUDIO_CLEANUP_DEFERRED'},'Video audio cleanup deferred');
      for(const resourceId of await linkMedia.cleanTemporaryAudio(10))this.logger?.warn({resourceId,code:'LINK_AUDIO_CLEANUP_DEFERRED'},'Link audio cleanup deferred');
      await releaseFinishedVoiceprintSamples(pool, 100);
      const result=await this.uploadCleaner.sweep(10);
      for(const failure of result.failures)this.logger?.warn({resourceId:failure.resourceId,code:failure.code},'Temporary upload cleanup deferred');
     }
    }catch{this.logger?.warn({code:'UPLOAD_CLEANUP_UNAVAILABLE'},'Temporary upload cleanup unavailable');}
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
    if (!controller.signal.aborted) this.logger?.warn({ code: 'COMPUTE_RECONCILIATION_DEFERRED' }, 'Compute reconciliation deferred');
   } finally {
    this.computeCollectionActive = false;
    if (!controller.signal.aborted) schedule();
   }
  };
  const schedule = () => {
   this.computeCollectionTimer = setTimeout(() => { this.computeCollection = run(); }, 2000);
   this.computeCollectionTimer.unref();
  };
  schedule();
 }
 healthy(){return !this.stopping&&(this.voiceprintDispatch?.healthy()??true)&&this.workers.every(w=>w.isRunning());}
 activeJobs(){return this.active+Number(this.cleanupActive)+Number(this.computeCollectionActive);}
 drain(){
  if(this.draining)return this.draining;
  this.stopping=true;if(this.refreshTimer)clearTimeout(this.refreshTimer);
  if(this.cleanupTimer)clearTimeout(this.cleanupTimer);this.uploadCleaner?.stop();
  if (this.computeCollectionTimer) clearTimeout(this.computeCollectionTimer);
  this.computeCollectionAbort?.abort();
  this.voiceprintDispatch?.stop();
  // Local pause stops fetching immediately, while preserving active job lock/lease renewal.
  this.draining=Promise.all(this.workers.map(w=>w.pause(true))).then(()=>undefined);
  return this.draining;
 }
 close(){
  this.closing??=(async()=>{await this.drain();await Promise.all([this.refresh,this.cleanup,this.computeCollection]);await Promise.all([...this.workers.map(w=>w.close()),this.voiceprintDispatch?.close()]);await this.uploads?.close();await this.voiceprints?.close();await this.rag.close();await this.textIngestion.close();await this.fileExtraction.close();await this.chat.close();await this.nodeJobs.close();this.connection.disconnect();})();
  return this.closing;
 }
}
