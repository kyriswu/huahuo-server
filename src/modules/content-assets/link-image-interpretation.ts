import { randomUUID } from 'node:crypto';
import { mkdtemp, open, rm, stat } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DomainError } from '../../lib/domain-error.js';
import { inputImages } from '../../lib/markdown-images.js';
import type { Scope } from '../identity/store.js';
import { createImageInterpretations, maxInterpretationImageBytes } from '../image-interpretations/service.js';
import type { StorageService } from '../storage/service.js';
import { validateUploadedObject } from '../storage/upload-session.js';
import { downloadMedia } from '../tasks/video-download.js';

function checkImageSource(url: URL) {
  const host = url.hostname.toLowerCase();
  if (url.protocol !== 'https:' || url.username || url.password || url.port
      || (host !== 'xhscdn.com' && !host.endsWith('.xhscdn.com'))) {
    throw new DomainError(422,'LINK_IMAGE_SOURCE_UNSUPPORTED');
  }
}

async function imageType(path: string) {
  const file = await open(path,'r');
  try {
    const buffer = Buffer.alloc(16);
    await file.read(buffer);
    if (buffer.readUIntBE(0,3) === 0xffd8ff) return 'image/jpeg';
    if (buffer.subarray(0,8).equals(Buffer.from('89504e470d0a1a0a','hex'))) return 'image/png';
    const header = buffer.toString('latin1');
    if (header.startsWith('RIFF') && header.slice(8,12) === 'WEBP') return 'image/webp';
    if (header.startsWith('GIF87a') || header.startsWith('GIF89a')) return 'image/gif';
    throw new DomainError(422,'LINK_IMAGE_FORMAT_UNSUPPORTED');
  } finally {
    await file.close();
  }
}

export class LinkImageInterpretations {
  private readonly interpreter: ReturnType<typeof createImageInterpretations>;
  constructor(private readonly storage: StorageService, private readonly download = downloadMedia) {
    this.interpreter = createImageInterpretations(storage,true);
  }

  async interpret(scope: Scope, raw: string, signal: AbortSignal) {
    const sources = inputImages(raw).filter(image => image.kind === 'markdown').map(image => new URL(image.url));
    if (!sources.length) throw new DomainError(422,'LINK_IMAGE_SOURCE_UNSUPPORTED');
    for (const source of sources) {
      if (source.protocol === 'http:') source.protocol = 'https:';
      checkImageSource(source);
    }
    const texts: string[] = [];
    for (const source of sources) {
      signal.throwIfAborted();
      texts.push(await this.interpretImage(scope,source,signal));
    }
    return texts;
  }

  private async interpretImage(scope: Scope, source: URL, signal: AbortSignal) {
    const { config, storage, uploads } = this.storage;
    const bucket = config.storageAliyunOss?.bucket;
    if (config.storageDriver !== 'aliyun-oss' || !bucket || !storage.putFile || !storage.head || !storage.signUrl) {
      throw new DomainError(503,'LINK_IMAGE_STORAGE_UNAVAILABLE');
    }
    const directory = await mkdtemp(join(tmpdir(),'huahuo-link-image-'));
    try {
      const path = join(directory,'source-image');
      await this.download(source.href,path,AbortSignal.any([signal,AbortSignal.timeout(30_000)]),
        {remaining:maxInterpretationImageBytes},checkImageSource);
      const {size:sizeBytes} = await stat(path);
      const mimeType = await imageType(path);
      signal.throwIfAborted();
      // Admit the object before the PUT so a crashed attempt leaves cleanup work.
      const receipt = await uploads.admit({userId:scope.userId,fileName:'source-image',mimeType,sizeBytes,
        storageDriver:'aliyun-oss',storageBucket:bucket},randomUUID());
      receipt.completionStartedAt = Date.now();
      await uploads.save(receipt);
      try {
        await storage.putFile(receipt.id,path,mimeType,receipt.id);
        const object = await storage.head(receipt.id);
        validateUploadedObject(receipt,object);
        receipt.object = object;
        const url = await storage.signUrl(receipt.id,300,{version:object.version,contentEncoding:'identity'});
        signal.throwIfAborted();
        return await this.interpreter.interpretSignedImage(scope,{url,mimeType,sizeBytes},signal);
      } finally {
        // The existing cleaner removes the exact object version. Expiry remains
        // a cleanup fallback if Redis is unavailable here.
        await uploads.save({...receipt,status:'cancelled'}).catch(()=>undefined);
      }
    } finally {
      await rm(directory,{recursive:true,force:true});
    }
  }
}
