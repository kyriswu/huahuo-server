import { providerNames, vendorsFor } from '../../integrations/data-providers/catalog.js';
import type { Platform } from '../collection-config/plan.js';

// Shared with the admin bundle. No client implementations or secrets here.
export const providerLabels = { justone: providerNames.justone, tikhub: providerNames.tikhub };
export type CollectionVendor = keyof typeof providerLabels;
export interface CollectionProviders {
  search: CollectionVendor;
  detail: CollectionVendor;
  fallback: CollectionVendor | null;
  media: CollectionVendor | null;
}

interface Capabilities {
  videoOnly:boolean;
  search: CollectionVendor[];
  detail: CollectionVendor[];
  media: CollectionVendor[];
}

export const collectionProviderPrefix='collectionProvider.';
export const collectionProviderKey = (platform:Platform) => collectionProviderPrefix+platform;

function optionsFor(platform:Platform):Capabilities {
  const vendors = (capability:'search'|'detail'|'media') => vendorsFor(platform,capability)
    .filter((id):id is CollectionVendor => Object.hasOwn(providerLabels,id));
  return {videoOnly:platform!=='xiaohongshu',search:vendors('search'),detail:vendors('detail'),media:vendors('media')};
}
const options:Record<Platform,Capabilities> = {
  xiaohongshu:optionsFor('xiaohongshu'), douyin:optionsFor('douyin'), bilibili:optionsFor('bilibili'),
};
const defaults: Record<Platform, CollectionProviders> = {
  bilibili: {search:'tikhub', detail:'justone', fallback:'tikhub', media:'tikhub'},
  douyin: {search:'justone', detail:'justone', fallback:null, media:null},
  xiaohongshu: {search:'justone', detail:'tikhub', fallback:null, media:null},
};

export function defaultProviders(platform:Platform):CollectionProviders {
  return {...defaults[platform]};
}

export function providerOptions(platform:Platform):Capabilities {
  return options[platform];
}

export function validProviders(platform:Platform, value:unknown): value is CollectionProviders {
  if (!Object.hasOwn(options,platform) || !value || typeof value!=='object' || Array.isArray(value) ||
      Object.keys(value).length!==4) return false;
  const {search,detail,fallback,media} = value as CollectionProviders;
  const allowed = options[platform];
  if (!allowed.search.includes(search) || !allowed.detail.includes(detail) ||
      (fallback!==null && (fallback===detail || !allowed.detail.includes(fallback))) ||
      (media!==null && !allowed.media.includes(media))) return false;
  // TikHub returns a Bilibili directory, and requires a separate call per part.
  return platform!=='bilibili' || (detail!=='tikhub' && fallback!=='tikhub') || media==='tikhub';
}
