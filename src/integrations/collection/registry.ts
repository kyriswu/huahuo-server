import { createProviderClients } from '../data-providers/request.js';
import type { RecordCall } from '../data-providers/catalog.js';
import type { AppConfig } from '../../config/config.js';
import { digest } from '../../lib/crypto.js';
import type { CollectionVendor } from '../../modules/data-providers/collection.js';
import { createJustOneAdapter } from './justone.js';
import { createTikHubAdapter } from './tikhub.js';
import { createDataXAdapter } from './dataxapi.js';
import type { CollectionAdapter } from './types.js';

export interface CollectionRegistry {
  adapters: Partial<Record<CollectionVendor,CollectionAdapter>>;
  cacheSecret:string;
}

export function collectionCacheSecret({justOneApiToken:jo,tikHubApiToken:tik,dataXApiKey:dx}:AppConfig) {
  // Keep previously staged note credentials readable when DataXAPI is added.
  if (jo || tik) return digest(JSON.stringify(['world-play-v2',jo,tik]));
  return dx ? digest(JSON.stringify(['world-play-dataxapi',dx])) : undefined;
}

export function createCollectionRegistry(config:AppConfig, fetchImpl?:typeof fetch, record?:RecordCall, clients=createProviderClients(config,fetchImpl)):CollectionRegistry {
  const adapters:CollectionRegistry['adapters'] = {};
  if (clients.justone.configured) adapters.justone = createJustOneAdapter(clients.justone,record);
  if (clients.tikhub.configured) adapters.tikhub = createTikHubAdapter(clients.tikhub,record);
  if (clients.dataxapi.configured) adapters.dataxapi = createDataXAdapter(clients.dataxapi,record);
  const cacheSecret=collectionCacheSecret(config);
  if (!cacheSecret) throw new Error('WORLD_REMOTE_NOT_CONFIGURED');
  return {adapters,cacheSecret};
}
