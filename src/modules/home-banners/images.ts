import { createHash } from 'node:crypto';
import { Readable } from 'node:stream';
import { imageSize } from 'image-size';
import { AliyunOssStorageAdapter } from '../../integrations/object-storage/aliyun-oss.js';
import { DomainError } from '../identity/store.js';
import { bannerImageHeight, bannerImageWidth, maxBannerImageBytes, maxEncodedImageLength } from './image-limits.js';

const formats = { png: 'image/png', jpg: 'image/jpeg', webp: 'image/webp' } as const;
function imageFormat(bytes: Buffer): keyof typeof formats {
  if (bytes.length >= 33 && bytes.subarray(0, 8).equals(Buffer.from('89504e470d0a1a0a', 'hex'))
    && bytes.readUInt32BE(8) === 13 && bytes.toString('latin1', 12, 16) === 'IHDR') return 'png';
  if (bytes.length > 4 && bytes.readUInt16BE(0) === 0xffd8 && bytes[2] === 0xff) return 'jpg';
  if (bytes.length >= 20 && bytes.toString('latin1', 0, 4) === 'RIFF' && bytes.readUInt32LE(4) === bytes.length - 8
    && bytes.toString('latin1', 8, 12) === 'WEBP' && ['VP8 ', 'VP8L', 'VP8X'].includes(bytes.toString('latin1', 12, 16))) return 'webp';
  throw new DomainError(400, 'HOME_BANNER_IMAGE_FORMAT_INVALID');
}

export class BannerImages {
  constructor(private readonly oss: AliyunOssStorageAdapter) {}

  prepare(id: string, encoded: string) {
    if (encoded.length > maxEncodedImageLength) throw new DomainError(413, 'HOME_BANNER_IMAGE_TOO_LARGE');
    const bytes = Buffer.from(encoded, 'base64');
    if (bytes.length > maxBannerImageBytes) throw new DomainError(413, 'HOME_BANNER_IMAGE_TOO_LARGE');
    if (bytes.toString('base64') !== encoded) throw new DomainError(400, 'HOME_BANNER_IMAGE_FORMAT_INVALID');
    const format = imageFormat(bytes);
    let metadata: ReturnType<typeof imageSize>;
    try { metadata = imageSize(bytes); }
    catch { throw new DomainError(400, 'HOME_BANNER_IMAGE_FORMAT_INVALID'); }
    // A quarter-turn in EXIF swaps the dimensions seen when the image is displayed.
    const transposed = metadata.orientation !== undefined && metadata.orientation >= 5 && metadata.orientation <= 8;
    const width = transposed ? metadata.height : metadata.width;
    const height = transposed ? metadata.width : metadata.height;
    if (width !== bannerImageWidth || height !== bannerImageHeight) {
      throw new DomainError(400, 'HOME_BANNER_IMAGE_DIMENSIONS_INVALID');
    }
    const hash = createHash('sha256').update(bytes).digest('hex');
    const key = `home-banners/${id.toLowerCase()}/${hash}.${format}`;
    const url = this.oss.objectUrl(key);
    if (!url.startsWith('https://')) throw new DomainError(503, 'HOME_BANNER_OSS_UNAVAILABLE');
    return { url, upload: async () => {
      try { await this.oss.put(key, Readable.from([bytes]), formats[format], maxBannerImageBytes); }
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
