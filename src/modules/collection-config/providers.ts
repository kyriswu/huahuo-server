import type { Platform } from './plan.js';

// Shared with the admin bundle. No client implementations or secrets here.
export const providerLabels = { justone: 'JustOneAPI', tikhub: 'TikHub' };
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

const options: Record<Platform, Capabilities> = {
  bilibili: {videoOnly:true, search:['justone','tikhub'], detail:['justone','tikhub'], media:['tikhub']},
  douyin: {videoOnly:true, search:['justone','tikhub'], detail:['justone','tikhub'], media:[]},
  xiaohongshu: {videoOnly:false, search:['justone','tikhub'], detail:['justone','tikhub'], media:[]},
};
const defaults: Record<Platform, CollectionProviders> = {
  bilibili: {search:'justone', detail:'justone', fallback:'tikhub', media:'tikhub'},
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
