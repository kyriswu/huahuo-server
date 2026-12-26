import { sourcesForKind, type AssetSource } from '../../contracts/asset-source.js';
import type { AssetKind } from '../../contracts/asset-kind.js';
import { DomainError } from '../identity/store.js';
import { inferAssetKind } from './asset-kind.js';

export function assetKindForCreate(source: AssetSource, requested?: AssetKind): AssetKind {
  const kind = requested ?? inferAssetKind(source);
  if (!sourcesForKind(kind).includes(source)) throw new DomainError(400, 'BAD_REQUEST');
  return kind;
}
