import { createHash } from 'node:crypto';
import { kbImages } from '../../lib/kb-images.js';
import { renderEditableKbImages } from '../../lib/kb-image-markdown.js';
import { DomainError } from '../identity/store.js';
import type { Scope } from '../identity/store.js';
import type { StorageService } from '../storage/service.js';

interface Part { contentMarkdown: string }
interface ContentAsset { parts: Record<string, Part> }

type ListMedia = { imageResourceIds: string[]; iconResourceIds: string[]; channelIconUrl?: string };

export const listThumbnailLimit = 2;

export async function contentAssetListImageViews<T extends ListMedia>(storage: StorageService, scope: Scope, items: T[]) {
  const urls = new Map<string, string>();
  const attempted = new Set<string>();
  const resolveImages = async (candidates: string[]) => {
    const ids = [...new Set(candidates)].filter(id => !attempted.has(id));
    for (let offset = 0; offset < ids.length; offset += 1000) {
      const batch = ids.slice(offset, offset + 1000);
      for (const id of batch) attempted.add(id);
      const links = await storage.playbacks(scope, batch, undefined, 'thumbnail');
      for (const link of links) {
        if (link.mimeType.toLowerCase().startsWith('image/') && link.url.startsWith('https://')) urls.set(link.resourceId, link.url);
      }
    }
  };
  try {
    await resolveImages(items.flatMap(item => [
      ...item.imageResourceIds.slice(0, listThumbnailLimit), ...(item.channelIconUrl ? [] : item.iconResourceIds),
    ]));
    // A historical original can lack an accessible URL. Only then resolve later candidates.
    await resolveImages(items.flatMap(({ imageResourceIds }) =>
      imageResourceIds.slice(0, listThumbnailLimit).some(id => !urls.has(id))
        ? imageResourceIds.slice(listThumbnailLimit) : []));
  } catch (error) {
    if (!(error instanceof DomainError) || error.code !== 'DIRECT_READ_NOT_CONFIGURED') throw error;
  }
  return items.map(({ imageResourceIds, iconResourceIds, channelIconUrl, ...item }) => {
    const iconResourceId = iconResourceIds.find(id => urls.has(id));
    const iconUrl = channelIconUrl ?? (iconResourceId && urls.get(iconResourceId)) ?? null;
    const thumbnails: { url: string }[] = [];
    for (const id of imageResourceIds) {
      if (thumbnails.length === listThumbnailLimit) break;
      const url = urls.get(id);
      if (url) thumbnails.push({ url });
    }
    return { ...item, thumbnails, iconUrl };
  });
}

/** The client receives one editable Markdown field. Stored canonical content,
 * hashes and idempotency receipts never contain download tokens. */
export async function contentAssetImageViews<T extends ContentAsset>(storage: StorageService, scope: Scope, contentAssets: T[]) {
  const images = contentAssets.map(contentAsset => Object.fromEntries(Object.entries(contentAsset.parts).map(([part, value]) => [part, kbImages(value.contentMarkdown)])));
  const ids = [...new Set(images.flatMap(parts => Object.values(parts).flatMap(list => list.map(image => image.resourceId))))];
  const links = new Map<string, Awaited<ReturnType<StorageService['playbacks']>>[number]>();
  for (let offset = 0; offset < ids.length; offset += 1000)
    for (const link of await storage.playbacks(scope, ids.slice(offset, offset + 1000)))
      if (link.mimeType.startsWith('image/')) links.set(link.resourceId, link);
  return contentAssets.map((contentAsset, i) => ({ ...contentAsset, parts: Object.fromEntries(Object.entries(contentAsset.parts).map(([part, value]) => {
    const list = images[i]![part]!;
    const replacements = new Map(list.flatMap(image => {
      const link = links.get(image.resourceId);
      return link ? [[image.resourceId, link.url] as const] : [];
    }));
    if (list.some(image => !replacements.has(image.resourceId))) throw new DomainError(503, 'CONTENT_ASSET_IMAGE_UNAVAILABLE');
    const contentMarkdown = renderEditableKbImages(value.contentMarkdown, list, replacements);
    return [part, { ...value, contentMarkdown,
      ...('contentSha256' in value ? { contentSha256: createHash('sha256').update(contentMarkdown).digest('hex') } : {}) }];
  })) }));
}

export async function contentAssetPartImageView<T extends Part>(storage: StorageService, scope: Scope, part: T) {
  const [contentAsset] = await contentAssetImageViews(storage, scope, [{ parts: { part } }]);
  return { ...part, ...contentAsset!.parts.part };
}
