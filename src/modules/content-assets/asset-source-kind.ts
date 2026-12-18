import { isAssetSourceKind, isLegacyChatSourceKind, isLegacyHomeSourceKind, type AssetSourceKind } from '../../contracts/asset-source-kind.js';
import { DomainError } from '../identity/store.js';

/** Normalize old callers at the write boundary. Public clients cannot claim recorder origin. */
export function assetSourceForCreate(value?: string): AssetSourceKind {
  const source = value?.trim().toLowerCase();
  if (source === undefined || source === 'manual' || isLegacyHomeSourceKind(source)) return 'home';
  if (isLegacyChatSourceKind(source)) return 'chat';
  if (isAssetSourceKind(source)) return source;
  throw new DomainError(400, 'CONTENT_ASSET_SOURCE_INVALID');
}
