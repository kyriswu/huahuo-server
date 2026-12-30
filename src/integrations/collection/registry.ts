import type { RecordCall } from '../data-providers/catalog.js';
import type { AppConfig } from '../../config/config.js';
import { digest } from '../../lib/crypto.js';
import type { CollectionVendor } from '../../modules/data-providers/collection.js';
import { createJustOneAdapter } from './justone.js';
import { createTikHubAdapter } from './tikhub.js';
import type { CollectionAdapter } from './types.js';

export interface CollectionRegistry {
  adapters: Partial<Record<CollectionVendor,CollectionAdapter>>;
  cacheSecret:string;
}

export function collectionCacheSecret({justOneApiToken:jo,tikHubApiToken:tik}:AppConfig) {
  return jo || tik ? digest(JSON.stringify(['world-play-v2',jo,tik])) : undefined;
}

export function createCollectionRegistry(config:AppConfig, fetchImpl?:typeof fetch, record?:RecordCall):CollectionRegistry {
  const {justOneApiToken:jo,tikHubApiToken:tik} = config;
  const adapters:CollectionRegistry['adapters'] = {};
  if (jo) adapters.justone = createJustOneAdapter(jo,fetchImpl,record);
  if (tik) adapters.tikhub = createTikHubAdapter(tik,fetchImpl,record);
  const cacheSecret=collectionCacheSecret(config);
  if (!cacheSecret) throw new Error('WORLD_REMOTE_NOT_CONFIGURED');
  return {adapters,cacheSecret};
}
