import { AssetTitleJobs } from '../modules/content-assets/title-jobs.js';
import { PublishedTemplates } from '../modules/ai-templates/published.js';
import { worldHandler } from '../modules/external-world/runtime.js';
import { handleLookup, linkLookupJob } from '../modules/external-links/lookup.js';
import { createLinkProvider } from '../modules/external-links/provider.js';
import { collectionCacheSecret } from '../integrations/collection/registry.js';
import { RuntimeSettings } from '../modules/runtime-settings/service.js';
import { worldAudioCleaner } from '../modules/external-world/asr.js';
import { UnrecoverableError, type Job } from 'bullmq';
import type { FastifyBaseLogger } from 'fastify';
import type pg from 'pg';
import type { AppConfig } from '../config/config.js';
import { configuredProviders } from '../integrations/data-providers/credentials.js';
import { createLinkExtractor } from '../integrations/link-resolution/index.js';
import { milvusOperationGate } from '../integrations/search-index/milvus.js';
import { createProviderClients } from '../integrations/data-providers/request.js';
import { createHealthNotifier } from '../integrations/data-providers/notifications.js';
import { ProviderStatus } from '../integrations/data-providers/status.js';
import { callCleaner, collectionRecorder } from '../modules/data-providers/call-ledger.js';
import { AiTemplateAgentClient } from '../modules/ai-templates/agent-client.js';
import { BillingService } from '../modules/billing/service.js';
import { PositioningJobs } from '../modules/basic-positioning/jobs.js';
import { cleanDeletedChats } from '../modules/chat/cleanup.js';
import { cleanUnreferencedFileDocuments } from '../modules/file-documents/cleanup.js';
import { AgentReplyJobs } from '../modules/chat/agent-reply-jobs.js';
import { InsightJobs } from '../modules/content-assets/insight-jobs.js';
import { AssetFileExtractionJobs } from '../modules/content-assets/file-extraction.js';
import { AssetTemplateImages } from '../modules/ai-templates/asset-images.js';
import { LinkExtractionJobs } from '../modules/content-assets/link-import.js';
import { LinkMediaJobs } from '../modules/content-assets/link-media.js';
import { ContentAssetService } from '../modules/content-assets/service.js';
import { AgentOutlineProvider } from '../modules/funasr/outline-provider.js';
import { RecordingOutlineJobs } from '../modules/funasr/recording-outline.js';
import { ContentAssetIndexJobs } from '../modules/ingestion/jobs.js';
import { ProcessingNodeJobs } from '../modules/processing-nodes/jobs.js';
import { StorageJobs } from '../modules/storage/jobs.js';
import { storageFor, type StoragePort } from '../modules/storage/port.js';
import { StorageService } from '../modules/storage/service.js';
import { cleanExpiredClientLogs } from '../modules/client-logs/cleanup.js';
import { TemporaryUploadCleaner } from '../modules/storage/temporary-upload-cleaner.js';
import { RedisTemporaryUploads } from '../modules/storage/temporary-uploads.js';
import { prepareAudioObject, type AudioPreparationInput } from '../modules/tasks/audio-object.js';
import { audioPreparationJob, audioPreparationQueue } from '../modules/tasks/audio-preparation.js';
import { finalizeBusinessFailureTx, finalizeBusinessSuccessTx } from '../modules/tasks/business-finalization.js';
import { TaskEngine } from '../modules/tasks/engine.js';
import type { ExternalTaskExecutor } from '../modules/tasks/execution.js';
import { TaskWorkers, type TaskWorkerOptions } from '../modules/tasks/queue.js';
import { worldQueues } from '../modules/tasks/task-policy.js';
import { VideoTranscriptionJobs } from '../modules/tasks/video-transcription-jobs.js';
import { VoiceprintDispatch } from '../modules/voiceprint/dispatch.js';
import { releaseFinishedVoiceprintSamples, type VoiceprintJobs } from '../modules/voiceprint/jobs.js';
import { poolFor, type Dependencies } from '../plugins/dependencies.js';
import { withApplicationMetrics, type TaskMetrics } from '../plugins/metrics.js';
import { bindWorkerTasks, type BindWorkerTasks } from './worker-task-bindings.js';

interface WorkerServices {
  storage?: StoragePort;
  billing?: BillingService;
  asr?: ExternalTaskExecutor & { collect?(signal?: AbortSignal): Promise<void> };
  documentAck?: { collect(signal?: AbortSignal): Promise<void> };
  prepareAudio?: typeof prepareAudioObject;
  voiceprints?: { jobs?: Pick<VoiceprintJobs, 'execute'>; cleanup(): Promise<void>; close(): Promise<void> };
  cache?: Dependencies['cache'];
  bind?: BindWorkerTasks;
}

export function assembleTaskWorkers(pool: pg.Pool, config: AppConfig, services: WorkerServices,
  metrics?: TaskMetrics, logger?: FastifyBaseLogger) {
  const { asr, documentAck, voiceprints, cache } = services;
  const storage = services.storage ?? storageFor(config);
  const billing = services.billing ?? new BillingService(pool,config);
  const prepareAudio = services.prepareAudio ?? prepareAudioObject;
  const transcription = config.workerQueues.includes('transcription');
  const extraction = config.workerQueues.includes('extraction');
  const maintenance = config.workerQueues.includes('maintenance');
  const audioStorage = config.storageDriver === 'aliyun-oss' ? storage : undefined;
  const uploads = new RedisTemporaryUploads(config);
  const video = audioStorage && new VideoTranscriptionJobs(pool,config,audioStorage);
  const linkMedia = audioStorage && new LinkMediaJobs(pool,config,audioStorage);
  const assets = new ContentAssetService(pool,'',config);
  const fileExtraction = new AssetFileExtractionJobs(pool,config,storage,assets,uploads);
  const providerStatus = new ProviderStatus(config.queuePrefix,cache);
  const notifyHealth = maintenance ? createHealthNotifier(config,cache,
    code=>logger?.warn({code},'Provider health notification unavailable')) : undefined;
  const clients=createProviderClients(config,fetch,providerStatus.health);
  const links = new LinkExtractionJobs(assets,createLinkExtractor(config,providerStatus.record,fetch,clients),
    asr && config.funAsr?.role === 'worker' ? linkMedia : undefined);
  const modelStorage = new StorageService(pool,config,storage,uploads);
  const agent = new AiTemplateAgentClient(config.agentBaseUrl,fetch,new AssetTemplateImages(modelStorage,true));
  const outline = new RecordingOutlineJobs(pool,agent.available ? new AgentOutlineProvider(agent) : undefined,assets,
    PublishedTemplates.forService(config, cache, logger));
  const node = new ProcessingNodeJobs(pool,config);
  const binding = (services.bind ?? bindWorkerTasks)(pool,{
    storage:new StorageJobs(pool,storage,config),contentAssetIndex:new ContentAssetIndexJobs(pool,config),
    node,asr,outline,title:new AssetTitleJobs(pool,agent,config),links,video,fileExtraction,voiceprints:voiceprints?.jobs,
    insight:new InsightJobs(pool,agent,assets),
    positioning:new PositioningJobs(pool,agent),agentReply:new AgentReplyJobs(pool,config.agentBaseUrl),
  });
  const engine = new TaskEngine(pool,config.taskLeaseMs,{ billing,metrics,...binding,
    finalizeFailure:finalizeBusinessFailureTx,finalizeSuccess:finalizeBusinessSuccessTx });
  // A slow OSS PUT or versioned DELETE holds its advisory-lock session until
  // completion. Combined Workers keep one such session outside the user pool.
  const worldLockPool = config.worldRemote && maintenance && transcription ? poolFor({...config,poolMax:1}) : undefined;
  worldLockPool?.on('error',()=>logger?.warn({code:'WORLD_AUDIO_LOCK_CONNECTION_LOST'},'World audio lock connection lost'));
  const worldTarget = config.worldRemote && config.storageAliyunOss
    ? {storage,bucket:config.storageAliyunOss.bucket,lockPool:worldLockPool} : undefined;
  const cleanAudio = maintenance && worldTarget ? worldAudioCleaner(pool,worldTarget) : undefined;
  const cleanCalls = callCleaner(pool);
  const world = maintenance ? worldHandler(pool,config,{cache,target:worldTarget,record:providerStatus.recordCollection,clients,health:providerStatus.health,
    startCall:collectionRecorder(pool,code=>logger?.warn({code},'Collection call receipt unavailable'))}) : undefined;
  const settings=new RuntimeSettings(pool,config);
  const lookup=createLinkProvider(config,fetch,providerStatus.recordAccess,clients);
  const collectionSecret=collectionCacheSecret(config);
  const queueJobs: TaskWorkerOptions['queueJobs'] = {
    ['extraction:'+linkLookupJob]: {run:job=>settings.run(()=>handleLookup(job,config.queuePrefix,cache,lookup,collectionSecret))},
    'maintenance:world.process': { run: async job => { if (world) await withApplicationMetrics(metrics,()=>world(job.data)); } },
    ...Object.fromEntries(worldQueues.map(queue=>[queue+':world.process',{
      run:async (job:Job)=>{ if (world) await withApplicationMetrics(metrics,()=>world(job.data,queue)); },
    }])),
    'maintenance:links.health': { run: async () => {
      await providerStatus.checkOfficial();
      await notifyHealth?.(providerStatus.health);
    } },
    'maintenance:chat.cleanup': { run: () => cleanDeletedChats(pool,config.agentBaseUrl) },
    [audioPreparationQueue + ':' + audioPreparationJob]: { delayOnDrain: true, async run(job) {
      if (!audioStorage) throw new UnrecoverableError('AUDIO_STORAGE_NOT_CONFIGURED');
      try {
        const output = await prepareAudio(job.data as AudioPreparationInput,audioStorage,AbortSignal.timeout(65*60_000));
        logger?.info({event:'audio.preparation.succeeded',jobId:job.id,sizeBytes:output.sizeBytes},'Audio prepared');
        return output;
      } catch (error) {
        const candidate = error instanceof Error ? error.message : '';
        const code = /^(?:AUDIO_|VIDEO_|STORAGE_|UPLOAD_)[A-Z_]+$/u.test(candidate) ? candidate : 'AUDIO_PREPARATION_FAILED';
        logger?.warn({event:'audio.preparation.failed',jobId:job.id,code},'Audio preparation failed');
        if (/INVALID|MISMATCH|NOT_CONFIGURED|TOO_LARGE|AUDIO_EXTRACTION_FAILED|VIDEO_DOWNLOAD_(?:FORBIDDEN|NOT_MEDIA)/u.test(code))
          throw new UnrecoverableError(code);
        throw new Error(code,{cause:error});
      }
    } },
  };
  const voice = config.voiceprint;
  const cleaner = maintenance && audioStorage ? new TemporaryUploadCleaner(pool,audioStorage,uploads,config) : undefined;
  const options: TaskWorkerOptions = {
    metrics, logger, queueJobs,
    // The fixture delay is parsed only in test environments.
    beforeExecute: config.testTaskDelayMs ? async attempt => {
      if (attempt.task.kind === 'demo.digest') await new Promise(resolve => setTimeout(resolve,config.testTaskDelayMs));
    } : undefined,
    onConfiguration: () => {
      if (config.milvus.address && config.workerQueues.includes('indexing')) milvusOperationGate(config);
      if (world && config.worldRemote) void providerStatus.publishConfigured(configuredProviders(config),'collection');
      if (extraction) void providerStatus.publishConfigured(configuredProviders(config));
    },
    startDedicated: transcription && voice && voiceprints?.jobs ? (run,concurrency) => new VoiceprintDispatch(engine,config.instanceId,
      concurrency??voice.dispatchConcurrency,voice.enrollmentWeight,run,
      () => logger?.warn({code:'VOICEPRINT_DISPATCH_UNAVAILABLE'},'Voiceprint dispatch deferred'),
      {match:voice.asrEnabled,enroll:Boolean(config.storageAliyunOss)}) : undefined,
    collect: (transcription && asr?.collect) || (extraction && documentAck) ? async signal => {
      const [audio, document] = await Promise.allSettled([
        transcription ? asr?.collect?.(signal) : undefined,
        extraction ? documentAck?.collect(signal) : undefined,
      ]);
      if (!signal.aborted && audio.status === 'rejected') logger?.warn({code:'FUNASR_ALLOCATION_CLEANUP_DEFERRED'},'FunASR allocation cleanup deferred');
      if (!signal.aborted && document.status === 'rejected') logger?.warn({code:'DOCUMENT_ACK_RECONCILIATION_DEFERRED'},'Document ACK reconciliation deferred');
    } : undefined,
    cleanup: maintenance ? {
      stop: () => cleaner?.stop(),
      async run() {
        await cleanCalls().catch(()=>logger?.warn({code:'PROVIDER_CALL_CLEANUP_DEFERRED'},'Collection call cleanup deferred'));
        if(config.manticore)await cleanUnreferencedFileDocuments(pool,config).catch(()=>
          logger?.warn({code:'FILE_DOCUMENT_CLEANUP_DEFERRED'},'File document cleanup deferred'));
        await voiceprints?.cleanup().catch(() => logger?.warn({code:'VOICEPRINT_CLEANUP_DEFERRED'},'Voiceprint cleanup deferred'));
        await cleanAudio?.().catch(()=>
          logger?.warn({code:'WORLD_AUDIO_CLEANUP_DEFERRED'},'World audio cleanup deferred'));
        if (!cleaner || !video || !linkMedia) return;
        for (const taskId of await video.cleanUnregisteredAudio(10))
          logger?.warn({taskId,code:'VIDEO_AUDIO_CLEANUP_DEFERRED'},'Video audio cleanup deferred');
        for (const resourceId of await linkMedia.cleanTemporaryAudio(10))
          logger?.warn({resourceId,code:'LINK_AUDIO_CLEANUP_DEFERRED'},'Link audio cleanup deferred');
        for (const resourceId of await cleanExpiredClientLogs(pool,storage,config.storageAliyunOss!.bucket,uploads))
          logger?.warn({resourceId,code:'CLIENT_LOG_CLEANUP_DEFERRED'},'Client log cleanup deferred');
        await releaseFinishedVoiceprintSamples(pool,100);
        for (const failure of (await cleaner.sweep(10)).failures)
          logger?.warn({resourceId:failure.resourceId,code:failure.code},'Temporary upload cleanup deferred');
      },
    } : undefined,
    async close() {
      const results = await Promise.allSettled([
        worldLockPool?.end(),uploads.close(),voiceprints?.close(),fileExtraction.close(),modelStorage.close(),node.close(),
      ]);
      const failures = results.flatMap(result => result.status === 'rejected' ? [result.reason] : []);
      if (failures.length) throw new AggregateError(failures,'WORKER_DEPENDENCY_CLOSE_FAILED');
    },
  };
  return new TaskWorkers(pool,config,engine,options);
}
