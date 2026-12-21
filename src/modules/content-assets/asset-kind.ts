import type { AssetKind } from '../../contracts/asset-kind.js';
import { assetSources, type AssetSource } from '../../contracts/asset-source.js';

export function inferAssetKind(source: AssetSource): AssetKind {
  switch (source) {
    case assetSources.recorder:
      return 'audio';
    case assetSources.externalWorld:
    case assetSources.dailyTopic:
      return 'link';
    case assetSources.home:
    case assetSources.chat:
    case assetSources.freeCreate:
      return 'creative';
  }
}
