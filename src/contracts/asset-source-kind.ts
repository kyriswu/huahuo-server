import { Type } from '@sinclair/typebox';

export const assetSourceKinds = ['home', 'chat', 'recorder_card'] as const;
export type AssetSourceKind = typeof assetSourceKinds[number];
export const AssetSourceKindSchema = Type.Union(assetSourceKinds.map(kind => Type.Literal(kind)));

// Previously source_kind also described the acquisition or processing method.
export const legacyHomeSourceKinds = ['recording', 'video', 'link', 'import', 'audio', 'image', 'photo', 'document', 'file', 'pdf', 'home_upload', 'free_create', 'external_world', 'daily_topic'] as const;
export const legacyChatSourceKinds = ['ai_chat'] as const;

export function isAssetSourceKind(value: unknown): value is AssetSourceKind {
  return assetSourceKinds.some(kind => kind === value);
}

export function isLegacyHomeSourceKind(value: string) {
  return legacyHomeSourceKinds.some(kind => kind === value);
}

export function isLegacyChatSourceKind(value: string) {
  return legacyChatSourceKinds.some(kind => kind === value);
}

/** Preserve the reference's business kind for existing consumers. */
export function assetSourceReferenceKind(sourceKind: string, assetKind: string): string {
  if (sourceKind === 'home' || sourceKind === 'chat') {
    if (assetKind === 'link') return 'link';
    if (assetKind === 'file') return 'import';
    if (assetKind === 'audio') return 'video';
  }
  return sourceKind;
}

/** Legacy manual creative assets could originate from home or chat. */
export function readAssetSourceKind(sourceKind: string, assetKind: string): string {
  if (isLegacyChatSourceKind(sourceKind)) return 'chat';
  if (isLegacyHomeSourceKind(sourceKind) || (sourceKind === 'manual' && assetKind !== 'creative')) return 'home';
  return sourceKind;
}
