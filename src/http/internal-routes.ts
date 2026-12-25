import type { FastifyInstance } from 'fastify';
import type { IdentityService } from '../modules/identity/service.js';
import type { DocumentCallbacks } from '../modules/ingestion/document-callbacks.js';
import type { RagQueryService } from '../modules/rag/query-service.js';
import type { RuntimeSettings } from '../modules/runtime-settings/service.js';
import { registerGatewayAuthRoute } from '../modules/gateway/routes.js';
import { registerDocumentCallbacks } from '../modules/ingestion/document-callback-routes.js';
import { registerInternalRagRoutes } from '../modules/rag/internal-routes.js';
import { registerInternalContentAssetRoutes } from '../modules/content-assets/internal-routes.js';
import type { ContentAssetService } from '../modules/content-assets/service.js';
import type { AssetTemplateImages } from '../modules/ai-templates/asset-images.js';
import { registerInternalChatAttachmentRoutes } from '../modules/chat/attachment-routes.js';
import type { ChatAttachments } from '../modules/chat/attachments.js';
import { registerInternalChatAgentTurnRoutes } from '../modules/chat/agent-turn-routes.js';
import type { ChatAgentTurns } from '../modules/chat/agent-turns.js';
import { registerInternalChatConversationRoutes } from '../modules/chat/routes.js';
import type { ChatService } from '../modules/chat/service.js';
import { registerInternalApi } from './internal-api.js';
import { registerFunAsrCallbacks } from '../modules/funasr/routes.js';
import type { FunAsrStore } from '../modules/funasr/store.js';
import { registerVoiceprintRoutes } from '../modules/voiceprint/routes.js';
import type { VoiceprintService } from '../modules/voiceprint/service.js';

import { registerDigitalTwinRoutes } from '../modules/digital-twin/routes.js';
import type { DigitalTwin } from '../modules/digital-twin/service.js';
import { registerJevRoutes, type VerifyJevWorkload } from '../modules/jev/internal-routes.js';
import type { JevService } from '../modules/jev/service.js';
import type { WorkGate } from '../lib/work-gate.js';
import { registerWorldSearchRoutes, type VerifyWorldWorkload } from '../modules/external-world/search/internal-routes.js';
import type { WorldSearchService } from '../modules/external-world/search/service.js';

/** The only application entry point for service-to-service routes. */
export function registerInternalRoutes(app: FastifyInstance, services: {
  digitalTwin: Pick<DigitalTwin, 'read' | 'save'>;
  jev: JevService;
  verifyJevWorkload?: VerifyJevWorkload;
  worldSearch?: WorldSearchService;
  verifyWorldWorkload?: VerifyWorldWorkload;
  assets: Pick<ContentAssetService, 'readForChat' | 'queryMessageAssets' | 'assetActivity' | 'recordingStatusForChat'>;
  templateImages: Pick<AssetTemplateImages, 'resolve'>;
  chatAttachments?: ChatAttachments;
  chatAgentTurns?: ChatAgentTurns;
  chatConversations?: Pick<ChatService, 'recordHuoxMessage'>;
  identity: IdentityService; callbacks: DocumentCallbacks; ragQuery: RagQueryService; settings: RuntimeSettings;
  backgroundReads?: WorkGate;
  funAsr?: { store: FunAsrStore; secret: string };
  voiceprints?: VoiceprintService;
}) {
  registerInternalApi(app, internal => {
    registerGatewayAuthRoute(internal, services.identity, services.backgroundReads);
    registerDigitalTwinRoutes(internal, services.digitalTwin);
    registerJevRoutes(internal, services.jev, services.verifyJevWorkload);
    if (services.worldSearch && services.verifyWorldWorkload) {
      registerWorldSearchRoutes(internal,services.worldSearch,services.verifyWorldWorkload);
    }
    registerInternalRagRoutes(internal, services.ragQuery);
    registerInternalContentAssetRoutes(internal, services.assets, services.templateImages);
    if (services.chatConversations) registerInternalChatConversationRoutes(internal, services.chatConversations);
    if (services.chatAttachments) registerInternalChatAttachmentRoutes(internal, services.chatAttachments);
    if (services.chatAgentTurns) registerInternalChatAgentTurnRoutes(internal, services.chatAgentTurns);
    registerDocumentCallbacks(internal, services.callbacks);
    if (services.funAsr) registerFunAsrCallbacks(internal, services.funAsr.store, services.funAsr.secret, services.settings);
    if (services.voiceprints) registerVoiceprintRoutes(internal, services.voiceprints);
  }, services.settings);
}
