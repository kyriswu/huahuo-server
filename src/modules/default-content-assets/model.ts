import type { AssetKind } from '../../contracts/asset-kind.js';

export const defaultAssetMediaMaxBytes = 8 * 1024 * 1024;
export const defaultAssetMarkdownMaxChars = 100_000;

export interface DefaultAssetTemplate {
  id: string;
  title: string;
  assetKind: AssetKind;
  contentMarkdown: string;
  sourceUrl: string | null;
  enabled: boolean;
  media: { fileName: string; mimeType: string; sizeBytes: number } | null;
  versionId: string;
  updatedAt: string;
}

export interface DefaultAssetInput {
  title: string;
  assetKind: AssetKind;
  contentMarkdown: string;
  sourceUrl?: string;
  enabled: boolean;
  media?: { fileName: string; mimeType: string; base64: string };
}
