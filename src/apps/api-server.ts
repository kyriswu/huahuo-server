import { TencentSpeechSts, type SpeechCredentialIssuer } from '../integrations/tencent-sts.js';
import { SpeechCredentialCache, speechRedis } from '../modules/speech/cache.js';
import { SpeechService } from '../modules/speech/service.js';
import { registerSpeechRoutes } from '../modules/speech/routes.js';
import { PublishedTemplates } from '../modules/ai-templates/published.js';
import { registerTaskRoutes } from '../modules/tasks/routes.js';
import { TaskService } from '../modules/tasks/service.js';
import { createDependencies, poolFor } from '../plugins/dependencies.js';
import { buildBase, type BuildOptions } from './base.js';
import { IdentityService, type IdentityOptions } from '../modules/identity/service.js';
import { WorkspaceService } from '../modules/workspaces/service.js';
import { registerIdentityRoutes } from '../modules/identity/routes.js';
import { BillingService } from '../modules/billing/service.js';
import { registerBillingRoutes } from '../modules/billing/routes.js';
import { registerMembershipRoutes } from '../modules/membership-redemption/routes.js';
import { RecorderMembershipRedemption } from '../modules/membership-redemption/service.js';
import { StorageService } from '../modules/storage/service.js';
import { DigitalTwin } from '../modules/digital-twin/service.js';
import { createJevService, type JevService } from '../modules/jev/service.js';
import type { VerifyJevWorkload } from '../modules/jev/internal-routes.js';
import { createWorldSearch, type WorldSearchService } from '../modules/external-world/search/service.js';
import { ManticoreWorldStore } from '../integrations/search-index/world.js';
import { NewsFeed } from '../modules/news-feed/service.js';
import { TagBackgrounds, registerTagFiles } from '../modules/system-tags/backgrounds.js';
import { registerNewsFeed } from '../modules/news-feed/routes.js';
import { registerExternalLinks } from '../modules/external-links/routes.js';
import type { VerifyWorldWorkload } from '../modules/external-world/search/internal-routes.js';
import { createWorldMtls } from '../http/world-mtls.js';
import { ChatService } from '../modules/chat/service.js';
import { ManticoreChatMessages } from '../integrations/search-index/chat-messages.js';
import { registerChatRoutes } from '../modules/chat/routes.js';
import { RedisTemporaryUploads } from '../modules/storage/temporary-uploads.js';
import { ResourceClaims } from '../modules/storage/resource-claims.js';
import { assetGraphPath, registerContentAssetRoutes } from '../modules/content-assets/routes.js';
import { AssetReadCache } from '../modules/content-assets/asset-read-cache.js';
import { AssetPageCache } from '../modules/content-assets/home-page-cache.js';
import { ContentAssetService } from '../modules/content-assets/service.js';
import { registerClientLogRoute } from '../modules/client-logs/registration.js';
import { registerStorageRoutes } from '../modules/storage/routes.js';
import { registerIngestionRoutes } from '../modules/ingestion/routes.js';
import { ContentAssetIndexService } from '../modules/ingestion/service.js';
import { registerRagRoutes } from '../modules/rag/routes.js';
import { RagQueryService, type RagQueryDependencies } from '../modules/rag/query-service.js';
import { RagImageLinks } from '../modules/rag/image-links.js';
import {RuntimeSettings} from '../modules/runtime-settings/service.js';
import {DocumentCallbacks} from '../modules/ingestion/document-callbacks.js';
import { registerInternalRoutes } from '../http/internal-routes.js';
import { ChatAttachments } from '../modules/chat/attachments.js';
import { ChatAgentTurns } from '../modules/chat/agent-turns.js';
import { registerPublicApi } from '../http/public-api.js';
import { registerDefaultAssetFileRoutes } from '../modules/default-content-assets/files.js';
import { AiTemplateAgentClient } from '../modules/ai-templates/agent-client.js';
import { AssetTemplateImages } from '../modules/ai-templates/asset-images.js';
import { registerAiTemplateRoutes } from '../modules/ai-templates/routes.js';
import { AiTemplateRuns } from '../modules/ai-templates/runs.js';
import { HomeModules } from '../modules/app-configs/home-modules.js';
import { AppConfigs } from '../modules/app-configs/service.js';
import { registerAuthenticatedConfig } from '../modules/app-configs/template-routes.js';
import { registerAppReviewRoute } from '../modules/app-configs/review-route.js';
import { registerAppConfigRoutes } from '../modules/app-configs/routes.js';
import { BearerCache } from '../modules/identity/bearer-cache.js';
import { PgEvents } from '../lib/pg-events.js';
import { appEventsPath, registerAppEvents } from '../modules/app-events/routes.js';
import { createBackgroundReadGate } from '../http/background-reads.js';
import { FunAsrStore, transcriptionQueue } from '../modules/funasr/store.js';
import { registerFunAsrTranscripts } from '../modules/funasr/transcript-routes.js';
import { FunAsrTranscripts } from '../modules/funasr/transcript.js';
import { registerRecorderBindingRoutes } from '../modules/recorder-bindings/routes.js';
import { RecorderBindingService } from '../modules/recorder-bindings/service.js';
import { RecordingProcessing, registerRecordingProcessing } from '../modules/funasr/recording-processing.js';
import { AudioPreparationClient } from '../modules/tasks/audio-preparation.js';
import { audioObjectLink, type AudioFileResult, type AudioPreparationInput } from '../modules/tasks/audio-object.js';
import { DomainError } from '../lib/domain-error.js';
import { createVoiceprints } from '../modules/voiceprint/matching.js';
import { registerBasicPositioning } from '../modules/basic-positioning/routes.js';
import { BasicPositioning } from '../modules/basic-positioning/service.js';
import { registerVoiceprints } from '../modules/voiceprint/app-routes.js';
import { Voiceprints } from '../modules/voiceprint/people.js';
import { VoiceprintService } from '../modules/voiceprint/service.js';
declare module 'fastify' { interface FastifyInstance {
 jev?: JevService;
 worldSearch?: WorldSearchService;
 prepareAudio(input: AudioPreparationInput): Promise<AudioFileResult>;
} }
// These GET handlers read stored state and do not consume a runtime policy snapshot.
const settingsIndependentReads = new Set([
 '/api/v1/content-assets', '/api/v1/tasks/running', '/api/v1/tasks/:taskId',
 '/api/v1/chat/conversations', '/api/v1/me/profile', '/api/v1/news/domains', '/api/v1/news/tags',
 '/api/v1/tasks/:taskId/events', '/api/v1/tasks/:taskId/result', '/api/v1/asset-tags',
 '/api/v1/folders', '/api/v1/folders/:folderId', '/api/v1/recorder-bindings',
 '/api/v1/recorder-bindings/status', '/api/v1/media/resources/:resourceId/playback',
 '/api/v1/app-config/:key', '/api/v1/ai-template-scenes/:sceneKey/items',
 '/api/v1/ai-template-runs/:runId', '/api/v1/content-assets/:contentAssetId/ai-outline-results',
]);
export async function buildApiServer(options: BuildOptions & IdentityOptions & {
 ragQueryDependencies?: Omit<RagQueryDependencies, 'resolveImages'>;
 templateImages?: AssetTemplateImages;
 jevFetch?: typeof fetch;
 verifyJevWorkload?: VerifyJevWorkload;
 verifyWorldWorkload?: VerifyWorldWorkload;
 speechIssuer?: SpeechCredentialIssuer;
}) {
 if(options.config.role!=='api-server')throw new Error('INVALID_API_ROLE');
 if(options.config.worldSearchMtls && (!options.config.worldSearch || options.verifyWorldWorkload)) {
   throw new Error('INVALID_CONFIG:WORLD_SEARCH_MTLS_VERIFIER');
 }
 const worldMtls=options.config.worldSearchMtls && createWorldMtls(options.config.worldSearchMtls);
 const dependencies=options.dependencies??createDependencies(options.config);
 const pool=dependencies.pool??poolFor(options.config);
 const backgroundReads=createBackgroundReadGate(options.config.poolMax);
 const app=await buildBase({...options,dependencies});
 const settings=new RuntimeSettings(pool,options.config);
 app.addHook('onRequest', (req, _reply, done) => {
   const path = req.routeOptions.url;
   // AI generation uses the published template, live scene constants and static Agent settings.
   if (path === assetGraphPath || path === appEventsPath || (req.method==='POST' && path==='/api/v1/ai-template-runs') ||
     (req.method==='GET' && path && settingsIndependentReads.has(path))) return done();
   if (path?.startsWith('/api/v1/') && !path.startsWith('/api/v1/auth/') && !req.routeOptions.config.publicApi) {
     void settings.enter(done);
   } else done();
 });
 const callbacks=new DocumentCallbacks(pool,options.config);
 if(!dependencies.pool)app.addHook('onClose',async()=>{await pool.end();});
 const uploads=new RedisTemporaryUploads(options.config);
 const resourceClaims=new ResourceClaims(options.config,uploads);
 app.addHook('onClose',async()=>{await uploads.close();});
 let nextCacheWarning = 0;
 const cacheWarning = () => {
  if (Date.now() < nextCacheWarning) return;
  nextCacheWarning = Date.now() + 60_000;
  app.log.warn({ event: 'auth.bearer_cache_unavailable' }, 'Bearer session cache unavailable');
 };
 const bearerCache = dependencies.bearerCache &&
  new BearerCache(dependencies.bearerCache, options.config.queuePrefix, options.config.jwt.keyId, cacheWarning);
 const identity=new IdentityService(pool,options.config,{sms:options.sms,limitCache:dependencies.cache},bearerCache);
 const eventPool = poolFor({ ...options.config, poolMax: 1 });
 eventPool.on('error', cacheWarning);
 const events = new PgEvents(eventPool, ['bearer_auth_cache', 'app_events', 'home_module_changes', 'asset_read_changes']);
 if (bearerCache) app.addHook('onReady', async () => {
   await events.subscribe('bearer_auth_cache', null, payload => {
     if (payload) void identity.invalidateBearerEvent(payload).catch(cacheWarning);
   });
 });
 registerAppEvents(app,pool,events,backgroundReads,options.config.appEventsMaxConnections);
 app.addHook('preClose', async () => { await events.close(); await eventPool.end(); });
 registerIdentityRoutes(app,identity,new WorkspaceService(pool,options.config.appTokenSecret!,resourceClaims));
 const speech = options.config.speech;
 const speechCache = speech && speechRedis(options.config);
 if (speechCache) {
  app.addHook('onReady', async () => { await speechCache.connect(); });
  app.addHook('onClose', async () => { speechCache.disconnect(); });
 }
 registerSpeechRoutes(app, new SpeechService(pool, speech && speechCache
  ? new SpeechCredentialCache(speechCache, speech, `${options.config.queuePrefix}:${options.config.appEnv}`,
    options.speechIssuer ?? new TencentSpeechSts(speech), fields => app.log.info(fields, 'Speech credentials issued'))
  : undefined));
 const billing=new BillingService(pool,options.config);
 if (options.config.billingMode !== 'disabled') registerBillingRoutes(app,billing);
 registerMembershipRoutes(app,pool,new RecorderMembershipRedemption(pool,options.config));
 const storageService = new StorageService(pool,options.config,undefined,uploads);
 let audioPreparation: AudioPreparationClient | undefined;
 // Internal business callers decide what to do with the file. Preparation creates no asset or ASR task.
 app.decorate('prepareAudio', async (input: AudioPreparationInput) => {
  if(options.config.storageDriver!=='aliyun-oss')throw new DomainError(503,'AUDIO_STORAGE_NOT_CONFIGURED');
  audioPreparation ??= new AudioPreparationClient(options.config);
  return audioObjectLink(await audioPreparation.prepare(input), storageService.storage);
 });
 app.addHook('onClose',async()=>{await audioPreparation?.close();});
 registerStorageRoutes(app,storageService);
 registerClientLogRoute(app,storageService,resourceClaims);
 const chatIndex = options.config.manticore && new ManticoreChatMessages(options.config.manticore);
 const chat = new ChatService(pool,options.config.appTokenSecret!,resourceClaims,options.config.agentBaseUrl,chatIndex,app.log);
 registerChatRoutes(app, chat);
 registerIngestionRoutes(app,new ContentAssetIndexService(pool,options.config));
 const imageLinks=new RagImageLinks(storageService);
 const ragQuery = new RagQueryService(pool,options.config,{
  ...options.ragQueryDependencies,
  resolveImages: (scope,images,budget)=>imageLinks.resolve(scope,images,budget),
 });
 app.addHook('onClose',async()=>{await ragQuery.close();});
 const funAsr=options.config.funAsr?.role==='api-server'?options.config.funAsr:undefined;
 const transcription=funAsr ? transcriptionQueue(funAsr.taskCredits,billing) : undefined;
 const cache = dependencies.cache;
 const homeModules = cache && new HomeModules(pool, options.config, cache, events, app.log);
 if (homeModules) app.addHook('onReady', () => homeModules.listen());
 const listCache = cache && homeModules && {pages: new AssetPageCache(options.config, cache, app.log), modules: homeModules};
 const assetReads = cache && new AssetReadCache(options.config, cache, app.log);
 if (assetReads) app.addHook('onReady', async () => {
  await events.subscribe('asset_read_changes', null, payload => {
   if (payload) void assetReads.invalidate(payload);
  });
 });
 const newsIndex = options.config.worldSearch ?? options.config.manticore;
 const worldReader = newsIndex && new ManticoreWorldStore(newsIndex);
 const newsFeed = new NewsFeed(pool,worldReader,options.config.appTokenSecret!);
 registerExternalLinks(app,pool,options.config,cache);
 const assets=new ContentAssetService(pool,options.config.appTokenSecret!,options.config,ragQuery,resourceClaims,transcription,listCache,assetReads,newsFeed);
 registerRecorderBindingRoutes(app, new RecorderBindingService(pool,options.config.appTokenSecret!));
 registerRecordingProcessing(app,new RecordingProcessing(pool,options.config.appTokenSecret!,transcription,options.config));
 registerBasicPositioning(app, new BasicPositioning(pool, options.config.appTokenSecret!));
 const voiceprint = options.config.voiceprint;
 const voice = voiceprint && createVoiceprints(voiceprint, pool);
 registerVoiceprints(app, new Voiceprints(pool, resourceClaims, options.config.appTokenSecret!, options.config.billingPolicyVersion,
   options.config.storageDriver === 'aliyun-oss' ? voiceprint?.consentVersion : undefined,
   voiceprint?.asrEnabled ? voice?.matching : undefined));
 if (voice) app.addHook('onClose', async () => voice.store.close());
 const jev=createJevService(pool,options.config,app.log,options.jevFetch);
 app.decorate('jev',jev);
 const worldSearch=createWorldSearch(options.config,app.log,jev);
 if (worldSearch) app.decorate('worldSearch',worldSearch);
 registerNewsFeed(app,pool,newsFeed,options.config.appPublicBaseUrl);
 const chatAttachments=new ChatAttachments(pool,resourceClaims,storageService,options.config,billing);
 const templateImages = options.templateImages ?? new AssetTemplateImages(storageService);
 registerInternalRoutes(app,{digitalTwin:new DigitalTwin(pool),identity,callbacks,ragQuery,settings,jev,verifyJevWorkload:options.verifyJevWorkload,assets,backgroundReads,
  templateImages,
  worldSearch,verifyWorldWorkload:worldMtls?.verify ?? options.verifyWorldWorkload,
  chatConversations:chat,chatAttachments,chatAgentTurns:new ChatAgentTurns(pool,chatAttachments),
  ...(funAsr ? { funAsr: { store: new FunAsrStore(pool,assets,voiceprint?.asrEnabled ? voiceprint.consentVersion : undefined), secret: funAsr.callbackSecret } } : {}),
  ...(voiceprint && voice ? { voiceprints: new VoiceprintService(pool, voice.store, voice.roster, voice.inference, voice.matching,
   storageService.storage, resourceClaims, options.config.storageDriver,
   options.config.storageAliyunOss?.bucket ?? options.config.storageS3?.bucket, voiceprint) } : {})});
 const agent = new AiTemplateAgentClient(options.config.agentBaseUrl,fetch,templateImages);
 registerAiTemplateRoutes(app, new AiTemplateRuns(pool,options.config,
  PublishedTemplates.forService(options.config, dependencies.cache, app.log)), agent);
 const appConfigs = new AppConfigs(pool, options.config, homeModules);
 registerPublicApi(app, publicApi => {
  registerAppConfigRoutes(publicApi, appConfigs);
  registerAppReviewRoute(publicApi, pool);
  registerDefaultAssetFileRoutes(publicApi,pool,options.config);
  registerTagFiles(publicApi,new TagBackgrounds(pool,options.config,cache));
 });
 registerAuthenticatedConfig(app, appConfigs.templates);
 registerContentAssetRoutes(app,assets,storageService,backgroundReads);
 registerFunAsrTranscripts(app,new FunAsrTranscripts(pool,options.config.appTokenSecret!,assets,assetReads));
 registerRagRoutes(app,ragQuery);
 registerTaskRoutes(app,new TaskService(pool,options.config.appTokenSecret!,options.config.billingMode === 'disabled' ? undefined : billing,options.config),options.config.demoTasks);

 worldMtls?.attach(app);
 return app;
}
