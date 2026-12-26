import { Type } from '@sinclair/typebox';
import { assetSources } from './asset-source.js';

// Upload records created before the asset-source change can outlive an API rollout.
export const assetSourceKinds = [...Object.values(assetSources), 'home', 'chat'] as const;
export type AssetSourceKind = typeof assetSourceKinds[number];
export const AssetSourceKindSchema = Type.Union(assetSourceKinds.map(kind => Type.Literal(kind)));

export function isAssetSourceKind(value: unknown): value is AssetSourceKind {
  return assetSourceKinds.some(kind => kind === value);
}

/** Preserve the reference's business kind for existing consumers. */
export function assetSourceReferenceKind(sourceKind: string, assetKind: string): string {
  if (isAssetSourceKind(sourceKind) && sourceKind !== assetSources.recorder) {
    if (assetKind === 'link') return 'link';
    if (assetKind === 'file') return 'import';
    if (assetKind === 'audio') return 'video';
  }
  return sourceKind;
}
