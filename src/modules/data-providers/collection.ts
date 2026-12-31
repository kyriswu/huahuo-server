import { providerNames, vendorsFor } from '../../integrations/data-providers/catalog.js';
import type { Platform } from '../collection-config/plan.js';

// Shared with the admin bundle. No client implementations or secrets here.
export const providerLabels = providerNames;
export type CollectionVendor = keyof typeof providerLabels;
export interface CollectionProviders {
  search: CollectionVendor;
  detail: CollectionVendor;
  fallback: CollectionVendor | null;
  media: CollectionVendor | null;
  autoSwitch?: boolean;
}
const providerFields = ['search','detail','fallback','media'] as const;

interface Capabilities {
  videoOnly:boolean;
  search: CollectionVendor[];
  detail: CollectionVendor[];
  media: CollectionVendor[];
}

export const collectionProviderPrefix='collectionProvider.';
export const collectionProviderKey = (platform:Platform) => collectionProviderPrefix+platform;

function optionsFor(platform:Platform):Capabilities {
  // Only providers that handle every part can be the configured stream provider.
  const media=vendorsFor(platform,'media').filter(id=>platform!=='bilibili'||id!=='dataxapi');
  return {videoOnly:platform!=='xiaohongshu',search:vendorsFor(platform,'search'),detail:vendorsFor(platform,'detail'),media};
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

export function providersConfigured(choice:CollectionProviders, available:readonly string[]) {
  return providerFields.every(key=>choice[key]===null || available.includes(choice[key]));
}

export function sameProviders(a:CollectionProviders,b:CollectionProviders) {
  return providerFields.every(key=>a[key]===b[key]) && (a.autoSwitch??false)===(b.autoSwitch??false);
}

export function collectionCandidates(platform:Platform, choice:CollectionProviders, available:readonly string[]) {
  const {search,detail,fallback,media}=choice;
  const selected={search:[search],detail:fallback?[detail,fallback]:[detail],media:media?[media]:[]};
  if (choice.autoSwitch!==true) return selected;
  const allowed=options[platform];
  const ordered=(ids:CollectionVendor[])=>[...new Set(ids)].filter(id=>available.includes(id));
  return {
    search:ordered([...selected.search,...allowed.search]),
    detail:ordered([...selected.detail,...allowed.detail]).filter(id=>
      platform!=='bilibili' || id!=='tikhub' || (media==='tikhub' && available.includes(media))),
    // A DataXAPI stream may be attempted only after the worker verifies a single part.
    media:media ? ordered([media,...vendorsFor(platform,'media')]) : [],
  };
}

export function validProviders(platform:Platform, value:unknown): value is CollectionProviders {
  if (!Object.hasOwn(options,platform) || !value || typeof value!=='object' || Array.isArray(value) ||
      !providerFields.every(key=>Object.hasOwn(value,key))) return false;
  const {search,detail,fallback,media,autoSwitch} = value as CollectionProviders;
  const hasSwitch=Object.hasOwn(value,'autoSwitch');
  if (Object.keys(value).length!==(hasSwitch?5:4) || (hasSwitch?typeof autoSwitch!=='boolean':autoSwitch!==undefined)) return false;
  const allowed = options[platform];
  if (!allowed.search.includes(search) || !allowed.detail.includes(detail) ||
      (fallback!==null && (fallback===detail || !allowed.detail.includes(fallback))) ||
      (media!==null && !allowed.media.includes(media))) return false;
  // TikHub returns a Bilibili directory, and requires a separate call per part.
  return platform!=='bilibili' || (detail!=='tikhub' && fallback!=='tikhub') || media==='tikhub';
}
