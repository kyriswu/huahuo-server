import { AssetTitleJobs } from '../modules/content-assets/title-jobs.js';
import { worldHandler } from '../modules/external-world/runtime.js';
import type { WorldAckCapacity } from '../modules/external-world/capacity.js';
import { UnrecoverableError, type Job } from 'bullmq';
import type { FastifyBaseLogger } from 'fastify';
import type pg from 'pg';
import type { AppConfig } from '../config/config.js';
import { createLinkExtractor, configuredProviders } from '../integrations/link-resolution/index.js';
import { milvusOperationGate } from '../integrations/search-index/milvus.js';
import { LinkProviderStatus } from '../integrations/link-resolution/status.js';
import { AiTemplateAgentClient } from '../modules/ai-templates/agent-client.js';
import { BillingService } from '../modules/billing/service.js';
import { PositioningJobs } from '../modules/basic-positioning/jobs.js';
import { cleanDeletedChats } from '../modules/chat/cleanup.js';
import { cleanUnreferencedFileDocuments } from '../modules/file-documents/cleanup.js';
import { ChatAttachmentJobs } from '../modules/chat/attachment-jobs.js';
import { ChatJobs } from '../modules/chat/jobs.js';
import { AssetFileExtractionJobs } from '../modules/content-assets/file-extraction.js';
import { LinkImageInterpretations } from '../modules/content-assets/link-image-interpretation.js';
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
import { TextIngestionJobs } from '../modules/text-ingestion/jobs.js';
import { VoiceprintDispatch } from '../modules/voiceprint/dispatch.js';
import { releaseFinishedVoiceprintSamples, type VoiceprintJobs } from '../modules/voiceprint/jobs.js';
import type { Dependencies } from '../plugins/dependencies.js';
import { withApplicationMetrics, type TaskMetrics } from '../plugins/metrics.js';
import { bindWorkerTasks, type BindWorkerTasks, type WorkerTaskExecutors } from './worker-task-bindings.js';

interface WorkerServices {
  rag: NonNullable<WorkerTaskExecutors['rag']> & { close(): Promise<void> };
  storage?: StoragePort;
  billing?: BillingService;
  asr?: ExternalTaskExecutor & { collect?(signal?: AbortSignal): Promise<void> };
  documentAck?: { collect(signal?: AbortSignal): Promise<void> };
  worldAck?: WorldAckCapacity;
  prepareAudio?: typeof prepareAudioObject;
  voiceprints?: { jobs?: Pick<VoiceprintJobs, 'execute'>; cleanup(): Promise<void>; close(): Promise<void> };
  cache?: Dependencies['cache'];
  bind?: BindWorkerTasks;
}

export function assembleTaskWorkers(pool: pg.Pool, config: AppConfig, services: WorkerServices,
  metrics?: TaskMetrics, logger?: FastifyBaseLogger) {
  const { rag, asr, documentAck, voiceprints, cache } = services;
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
  const providerStatus = new LinkProviderStatus(config.queuePrefix,cache);
  const links = new LinkExtractionJobs(assets,createLinkExtractor(config,providerStatus.record),
    asr && config.funAsr?.role === 'worker' ? linkMedia : undefined);
  const chat = new ChatJobs(pool,new StorageService(pool,config,storage,uploads));
  const chatAttachments = extraction ? new ChatAttachmentJobs(pool,config,storage) : undefined;
  const agent = new AiTemplateAgentClient(config.agentBaseUrl);
  const linkImages = audioStorage && (config.workerQueues.includes('generation') || maintenance)
    ? new LinkImageInterpretations(new StorageService(pool,config,storage,uploads)) : undefined;
  const outline = new RecordingOutlineJobs(pool,agent.available ? new AgentOutlineProvider(agent) : undefined,assets,linkImages);
  const node = new ProcessingNodeJobs(pool,config);
  const textIngestion = new TextIngestionJobs(pool,config,{},storage);
  const binding = (services.bind ?? bindWorkerTasks)(pool,{
    storage:new StorageJobs(pool,storage,config),rag,contentAssetIndex:new ContentAssetIndexJobs(pool,config),
    textIngestion,node,asr,outline,title:new AssetTitleJobs(pool,agent,config),links,video,fileExtraction,voiceprints:voiceprints?.jobs,
    positioning:new PositioningJobs(pool,agent),chat,chatAttachments,
  });
  const engine = new TaskEngine(pool,config.taskLeaseMs,{ billing,metrics,...binding,
    finalizeFailure:finalizeBusinessFailureTx,finalizeSuccess:finalizeBusinessSuccessTx });
  const world = maintenance ? worldHandler(pool,config,{cache,ack:services.worldAck}) : undefined;
  const queueJobs: TaskWorkerOptions['queueJobs'] = {
    'maintenance:world.process': { run: async job => { if (world) await withApplicationMetrics(metrics,()=>world(job.data)); } },
    ...Object.fromEntries(worldQueues.map(queue=>[queue+':world.process',{
      run:async (job:Job)=>{ if (world) await withApplicationMetrics(metrics,()=>world(job.data,queue)); },
    }])),
    'maintenance:links.health': { run: () => providerStatus.checkOfficial() },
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
  const ack=services.worldAck;
  const options: TaskWorkerOptions = {
    metrics, logger, queueJobs,
    audioConcurrency: ack ? async()=>{
      const state=await ack.store.read();
      return Math.max(1,Math.min(4,state.maxConcurrency ?? 1,ack.settings.submissionConcurrency ?? 4));
    } : undefined,
    // The fixture delay is parsed only in test environments.
    beforeExecute: config.testTaskDelayMs ? async attempt => {
      if (attempt.task.kind === 'demo.digest') await new Promise(resolve => setTimeout(resolve,config.testTaskDelayMs));
    } : undefined,
    onConfiguration: () => {
      if (config.milvus.address && config.workerQueues.includes('indexing')) milvusOperationGate(config);
      if (extraction) void providerStatus.publishConfigured(configuredProviders(config));
    },
    startDedicated: transcription && voice && voiceprints?.jobs ? run => new VoiceprintDispatch(engine,config.instanceId,
      voice.dispatchConcurrency,voice.enrollmentWeight,run,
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
    cleanup: maintenance && (voiceprints || cleaner || config.manticore) ? {
      stop: () => cleaner?.stop(),
      async run() {
        if(config.manticore)await cleanUnreferencedFileDocuments(pool,config).catch(()=>
          logger?.warn({code:'FILE_DOCUMENT_CLEANUP_DEFERRED'},'File document cleanup deferred'));
        await voiceprints?.cleanup().catch(() => logger?.warn({code:'VOICEPRINT_CLEANUP_DEFERRED'},'Voiceprint cleanup deferred'));
        if (!cleaner || !video || !linkMedia) return;
        for (const taskId of await video.cleanUnregisteredAudio(10))
          logger?.warn({taskId,code:'VIDEO_AUDIO_CLEANUP_DEFERRED'},'Video audio cleanup deferred');
        for (const resourceId of await linkMedia.cleanTemporaryAudio(10))
          logger?.warn({resourceId,code:'LINK_AUDIO_CLEANUP_DEFERRED'},'Link audio cleanup deferred');
        await releaseFinishedVoiceprintSamples(pool,100);
        for (const failure of (await cleaner.sweep(10)).failures)
          logger?.warn({resourceId:failure.resourceId,code:failure.code},'Temporary upload cleanup deferred');
      },
    } : undefined,
    async close() {
      const results = await Promise.allSettled([
        uploads.close(),voiceprints?.close(),rag.close(),textIngestion.close(),fileExtraction.close(),chat.close(),chatAttachments?.close(),node.close(),
      ]);
      const failures = results.flatMap(result => result.status === 'rejected' ? [result.reason] : []);
      if (failures.length) throw new AggregateError(failures,'WORKER_DEPENDENCY_CLOSE_FAILED');
    },
  };
  return new TaskWorkers(pool,config,engine,options);
}
