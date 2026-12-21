import type { AppConfig } from '../../config/config.js';
import { digest } from '../../lib/crypto.js';
import type { CollectionVendor } from '../../modules/collection-config/providers.js';
import { createJustOneAdapter } from './justone.js';
import { createTikHubAdapter } from './tikhub.js';
import type { CollectionAdapter } from './types.js';

export interface CollectionRegistry {
  adapters: Partial<Record<CollectionVendor,CollectionAdapter>>;
  cacheSecret:string;
}

export function createCollectionRegistry(config:AppConfig, fetchImpl?:typeof fetch):CollectionRegistry {
  const {justOneApiToken:jo,tikHubApiToken:tik} = config;
  const adapters:CollectionRegistry['adapters'] = {};
  if (jo) adapters.justone = createJustOneAdapter(jo,fetchImpl);
  if (tik) adapters.tikhub = createTikHubAdapter(tik,fetchImpl);
  if (!jo && !tik) throw new Error('WORLD_REMOTE_NOT_CONFIGURED');
  return {adapters,cacheSecret:digest(JSON.stringify(['world-play-v2',jo,tik]))};
}
