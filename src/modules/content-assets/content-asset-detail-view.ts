import { Type } from '@sinclair/typebox';
import { linkChannelIconUrl } from './link-card.js';
import { DomainError, type Scope } from '../identity/store.js';
import { Id, Strict } from '../identity/schemas.js';
import type { StorageService } from '../storage/service.js';
import type { ContentAssetService } from './service.js';
import { contentAssetSourceUrl, legacyLinkMarkdownUrl } from './source-url.js';

export const ContentAssetDisplayContentSchema = Type.Object({
  text: Type.Union([Type.String(), Type.Null()]),
  format: Type.Union([Type.Literal('text'), Type.Literal('markdown'), Type.Null()]),
  resources: Type.Array(Type.Object({
    resourceId: Id, mimeType: Type.String(), usage: Type.String(),
    alt: Type.Union([Type.String(), Type.Null()]), url: Type.Union([Type.String(), Type.Null()]),
    expiresAt: Type.Union([Type.String({ format: 'date-time' }), Type.Null()]),
  }, Strict)),
  sourceUrl: Type.Optional(Type.String()),
  transcription: Type.Optional(Type.Object({
    transcriptionId: Id, contentRevision: Type.String({ pattern: '^[0-9]+$' }),
    durationMs: Type.Integer({ minimum: 0 }), language: Type.Union([Type.String(), Type.Null()]),
    segments: Type.Array(Type.Object({
      segmentId: Type.String(), revision: Type.Integer({ minimum: 0 }),
      startMs: Type.Integer({ minimum: 0 }), endMs: Type.Integer({ minimum: 0 }), text: Type.String(),
      speakerId: Type.Union([Type.String(), Type.Null()]),
      speakerNumber: Type.Union([Type.Integer({ minimum: 1 }), Type.Null()]),
      speakerName: Type.Union([Type.String(), Type.Null()]),
    }, Strict)),
  }, Strict)),
}, Strict);

type Detail = Awaited<ReturnType<ContentAssetService['getContentAsset']>>;

export async function contentAssetDetailView(
  storage: StorageService, scope: Scope, asset: Omit<Detail, 'audioTranscript' | 'linkPlatform' | 'outlineTemplateTitle'>,
  transcript: Detail['audioTranscript'], linkPlatform?: string,
) {
  const isLink = asset.assetKind === 'link';
  const hideContent = asset.sourceKind !== 'recorder_card' && (asset.contentStatus === 'processing' || asset.contentStatus === 'failed');
  const keepOriginal = hideContent && asset.assetKind === 'file' && asset.resourceRefs.some(ref => ref.usage === 'original');
  if (asset.state !== 'active' || (hideContent && !isLink && !keepOriginal)) return { content: null };
  const raw = asset.parts.raw?.contentMarkdown ?? '';
  const text = keepOriginal ? null : transcript?.text ?? (asset.assetKind === 'creative' || raw.trim() ? raw : null);
  const format = transcript ? 'text' : text === null ? null : 'markdown';
  const hasSourceUrl = isLink || asset.assetKind === 'file' || asset.assetKind === 'image';
  const sourceUrl = hasSourceUrl ? contentAssetSourceUrl(asset.sourceRef?.id)
    ?? (isLink ? contentAssetSourceUrl(legacyLinkMarkdownUrl.exec(raw)?.[1]) : undefined) : undefined;
  const channelIcon = isLink ? linkChannelIconUrl(linkPlatform, sourceUrl) : undefined;
  const refs = asset.resourceRefs.filter(ref => {
    if (keepOriginal) return ref.usage === 'original';
    if (hideContent) return !channelIcon && ref.usage === 'icon' && ref.mimeType.toLowerCase().startsWith('image/');
    if (ref.usage === 'inline-image') return false;
    if (asset.assetKind === 'audio') return ref.usage === 'original' && ref.mimeType.startsWith('audio/');
    if (asset.assetKind === 'image') return ref.usage === 'original' && (ref.anchor == null || ref.anchor === 'raw')
      && ref.mimeType.toLowerCase().startsWith('image/');
    return true;
  });

  const links = new Map<string, Awaited<ReturnType<StorageService['playbacks']>>[number]>();
  try {
    for (let offset = 0; offset < refs.length; offset += 1000) {
      for (const link of await storage.playbacks(scope, refs.slice(offset, offset + 1000).map(ref => ref.resourceId))) {
        links.set(link.resourceId, link);
      }
    }
  } catch (error) {
    if (!(error instanceof DomainError) || error.code !== 'DIRECT_READ_NOT_CONFIGURED') throw error;
  }

  const resources = refs.map(({ resourceId, mimeType, usage, alt }) => ({
    resourceId, mimeType, usage, alt,
    url: links.get(resourceId)?.url ?? null,
    expiresAt: links.get(resourceId)?.expiresAt ?? null,
  }));
  const iconUrl = isLink ? channelIcon ?? resources.find(ref => ref.usage === 'icon'
    && ref.mimeType.toLowerCase().startsWith('image/') && ref.url?.startsWith('https://'))?.url : undefined;
  const content = (hideContent && !keepOriginal) || (text === null && !sourceUrl && !resources.length) ? null : {
    text, format,
    resources,
    ...(sourceUrl ? { sourceUrl } : {}),
    ...(transcript ? { transcription: {
      transcriptionId: transcript.transcriptionId, contentRevision: transcript.contentRevision,
      durationMs: Math.round(transcript.durationSeconds * 1000), language: transcript.language,
      segments: transcript.segments,
    } } : {}),
  };
  return { content, ...(iconUrl && { iconUrl }) };
}
