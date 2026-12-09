import { createHash } from 'node:crypto';
import { Readable } from 'node:stream';
import { AliyunOssStorageAdapter } from '../../integrations/object-storage/aliyun-oss.js';
import { rasterImageFormat, rasterImageMime } from '../../lib/raster-image.js';
import { DomainError } from '../identity/store.js';
import { maxBannerImageBytes, maxEncodedImageLength } from './image-limits.js';

export class BannerImages {
  constructor(private readonly oss: AliyunOssStorageAdapter) {}

  prepare(id: string, encoded: string) {
    if (encoded.length > maxEncodedImageLength) throw new DomainError(413, 'HOME_BANNER_IMAGE_TOO_LARGE');
    const bytes = Buffer.from(encoded, 'base64');
    if (bytes.length > maxBannerImageBytes) throw new DomainError(413, 'HOME_BANNER_IMAGE_TOO_LARGE');
    if (bytes.toString('base64') !== encoded) throw new DomainError(400, 'HOME_BANNER_IMAGE_FORMAT_INVALID');
    const format = rasterImageFormat(bytes);
    if (!format) throw new DomainError(400, 'HOME_BANNER_IMAGE_FORMAT_INVALID');
    const hash = createHash('sha256').update(bytes).digest('hex');
    const key = `home-banners/${id.toLowerCase()}/${hash}.${format}`;
    const url = this.oss.objectUrl(key);
    if (!url.startsWith('https://')) throw new DomainError(503, 'HOME_BANNER_OSS_UNAVAILABLE');
    return { url, upload: async () => {
      try { await this.oss.put(key, Readable.from([bytes]), rasterImageMime[format], maxBannerImageBytes); }
      catch { throw new DomainError(502, 'HOME_BANNER_IMAGE_UPLOAD_FAILED'); }
    } };
  }

  async previewUrl(id: string, url: string) {
    const filename = url.slice(url.lastIndexOf('/') + 1);
    if (!/^[a-f0-9]{64}\.(jpg|png|webp)$/u.test(filename)) return undefined;
    const key = `home-banners/${id.toLowerCase()}/${filename}`;
    if (this.oss.objectUrl(key) !== url) return undefined;
    return this.oss.signUrl(key, 3600);
  }
}
