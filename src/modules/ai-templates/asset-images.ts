import { randomUUID } from 'node:crypto';
import { mkdtemp, open, rm, stat } from 'node:fs/promises';
import { isIP } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DomainError, type Scope } from '../identity/store.js';
import { maxModelImageBytes, modelImageInputError } from '../image-interpretations/input.js';
import type { StorageService } from '../storage/service.js';
import type { TemporaryUpload } from '../storage/temporary-uploads.js';
import { validateUploadedObject } from '../storage/upload-session.js';
import { downloadMedia } from '../tasks/video-download.js';
import type { SourcePart } from './asset-source.js';
import { isTemplateImageFailure } from './source-errors.js';

type ModelImage = { type: 'image'; imageUrl: string; mimeType: string };
export type ModelContentPart = Extract<SourcePart, { type: 'text' }> | ModelImage;

function modelImage(image: { url: string; mimeType: string; sizeBytes: number }): ModelImage {
  const issue = modelImageInputError(image);
  if (issue) throw new DomainError(issue === 'PUBLIC_URL_UNAVAILABLE' ? 503 : 400, 'AI_TEMPLATE_IMAGE_' + issue);
  return { type: 'image', imageUrl: image.url, mimeType: image.mimeType };
}

function checkLinkImage(url: URL) {
  // External article images use the public-download DNS and redirect checks,
  // then move to a signed OSS object before they ever reach the model.
  if (url.protocol !== 'https:' || url.username || url.password || url.port
    || isIP(url.hostname.replace(/^\[|\]$/gu, '')) || !url.hostname.includes('.')
    || url.hostname.endsWith('.local') || url.href.length > 8192)
    throw new DomainError(400, 'AI_TEMPLATE_IMAGE_SOURCE_UNSUPPORTED');
}

async function imageType(path: string) {
  const file = await open(path, 'r');
  try {
    const buffer = Buffer.alloc(16);
    await file.read(buffer);
    if (buffer.readUIntBE(0, 3) === 0xffd8ff) return 'image/jpeg';
    if (buffer.subarray(0, 8).equals(Buffer.from('89504e470d0a1a0a', 'hex'))) return 'image/png';
    const header = buffer.toString('latin1');
    if (header.startsWith('RIFF') && header.slice(8, 12) === 'WEBP') return 'image/webp';
    if (header.startsWith('GIF87a') || header.startsWith('GIF89a')) return 'image/gif';
    throw new DomainError(400, 'AI_TEMPLATE_IMAGE_FORMAT_UNSUPPORTED');
  } finally {
    await file.close();
  }
}

/** Resolves all original images in a generation without changing the stored
 * article. Temporary external originals stay available until the model ends. */
export class AssetTemplateImages {
  constructor(private readonly storage: StorageService, private readonly forTask = false,
    private readonly download = downloadMedia) {}

  async resolve(scope: Scope, parts: SourcePart[], signal: AbortSignal) {
    const receipts: TemporaryUpload[] = [];
    const release = async () => {
      await Promise.all(receipts.map(receipt => this.storage.uploads.save({ ...receipt, status: 'cancelled' }).catch(() => undefined)));
    };
    try {
      const ids = [...new Set(parts.filter(part => part.type === 'image').map(part => part.resourceId))];
      const links = [...new Set(parts.filter(part => part.type === 'link-image').map(part => part.url))];
      if (parts.length > 2001 || ids.length + links.length > 1000)
        throw new DomainError(400, 'AI_TEMPLATE_IMAGE_LIMIT_EXCEEDED');
      const sources = links.map(value => {
        const url = URL.parse(value);
        if (!url) throw new DomainError(400, 'AI_TEMPLATE_IMAGE_SOURCE_UNSUPPORTED');
        if (url.protocol === 'http:') url.protocol = 'https:';
        checkLinkImage(url);
        return url;
      });
      signal.throwIfAborted();
      const originals = ids.length
        ? await (this.forTask ? this.storage.playbacksForTask(scope, ids) : this.storage.playbacks(scope, ids))
        : [];
      const owned = new Map(originals.map(image => [image.resourceId, modelImage(image)]));
      if (ids.some(id => !owned.has(id))) throw new DomainError(400, 'AI_TEMPLATE_IMAGE_NOT_FOUND');
      const external = new Map<string, ModelImage>();
      for (const [index, source] of sources.entries()) {
        signal.throwIfAborted();
        external.set(links[index]!, await this.stage(scope, source, signal, receipts));
      }
      signal.throwIfAborted();
      const content: ModelContentPart[] = parts.map(part => {
        if (part.type === 'text') return part;
        return part.type === 'image' ? owned.get(part.resourceId)! : external.get(part.url)!;
      });
      return { content, release };
    } catch (error) {
      await release();
      if (error instanceof DomainError && isTemplateImageFailure(error.code)) throw error;
      const code = (error as {code?: unknown})?.code;
      if (code === 'VIDEO_DOWNLOAD_TOO_LARGE') throw new DomainError(400, 'AI_TEMPLATE_IMAGE_TOO_LARGE');
      if (code === 'VIDEO_DOWNLOAD_ADDRESS_INVALID' || code === 'VIDEO_DOWNLOAD_URL_INVALID')
        throw new DomainError(400, 'AI_TEMPLATE_IMAGE_SOURCE_UNSUPPORTED');
      if (code === 'VIDEO_DOWNLOAD_NOT_MEDIA') throw new DomainError(400, 'AI_TEMPLATE_IMAGE_FORMAT_UNSUPPORTED');
      if (code === 'VIDEO_DOWNLOAD_TIMEOUT' || (error instanceof Error && error.name === 'TimeoutError'))
        throw new DomainError(503, 'AI_TEMPLATE_IMAGE_TIMEOUT');
      throw new DomainError(503, 'AI_TEMPLATE_IMAGE_UNAVAILABLE');
    }
  }

  private async stage(scope: Scope, source: URL, signal: AbortSignal, receipts: TemporaryUpload[]) {
    const { config, storage, uploads } = this.storage;
    const bucket = config.storageAliyunOss?.bucket;
    if (config.storageDriver !== 'aliyun-oss' || !bucket || !storage.putFile || !storage.head || !storage.signUrl)
      throw new DomainError(503, 'AI_TEMPLATE_IMAGE_PUBLIC_URL_UNAVAILABLE');
    const directory = await mkdtemp(join(tmpdir(), 'huahuo-template-image-'));
    try {
      const path = join(directory, 'source-image');
      await this.download(source.href, path, AbortSignal.any([signal, AbortSignal.timeout(30_000)]),
        { remaining: maxModelImageBytes }, checkLinkImage);
      const { size: sizeBytes } = await stat(path);
      const mimeType = await imageType(path);
      signal.throwIfAborted();
      const receipt = await uploads.admit({ userId: scope.userId, fileName: 'source-image', mimeType, sizeBytes,
        storageDriver: 'aliyun-oss', storageBucket: bucket }, randomUUID());
      receipts.push(receipt);
      receipt.completionStartedAt = Date.now();
      await uploads.save(receipt);
      await storage.putFile(receipt.id, path, mimeType, receipt.id);
      const object = await storage.head(receipt.id);
      validateUploadedObject(receipt, object);
      receipt.object = object;
      const url = await storage.signUrl(receipt.id, 900, { version: object.version, contentEncoding: 'identity' });
      return modelImage({ url, mimeType, sizeBytes });
    } finally {
      await rm(directory, { recursive: true, force: true });
    }
  }
}
