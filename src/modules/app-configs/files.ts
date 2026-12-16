import { randomUUID } from 'node:crypto';
import { extname } from 'node:path';
import type { AliyunOssStorageAdapter } from '../../integrations/object-storage/aliyun-oss.js';
import { PUBLIC_API_PREFIX } from '../../http/public-api.js';
import { DomainError } from '../../lib/domain-error.js';
import { rasterImageFormat, rasterImageMime } from '../../lib/raster-image.js';
import { configFileLimit } from './file-limits.js';
import type { TemplateField } from './template.js';
import type { JsonValue } from './model.js';

export const configFilesPath = '/app-config/files';
export const configObjectNamePattern = '^[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}(\\.[a-z0-9]{1,12})?$';

function configFilePath(key: string, name: string) {
  return `${PUBLIC_API_PREFIX}${configFilesPath}/${key}/${name}`;
}

export function configFileUrl(base: string, key: string, name: string) {
  const url = new URL(configFilePath(key, name), base);
  if (!['https:', 'http:'].includes(url.protocol) || url.username || url.password) {
    throw new DomainError(503, 'APP_CONFIG_FILE_URL_UNAVAILABLE');
  }
  return url.href;
}

export function referencesConfigFile(value: JsonValue, key: string, name: string): boolean {
  const expectedPath = configFilePath(key, name);
  const values = [value];
  while (values.length) {
    const candidate = values.pop();
    if (typeof candidate === 'string') {
      if (!/^https?:\/\//iu.test(candidate)) continue;
      const url = URL.parse(candidate);
      if (url?.pathname === expectedPath && !url.username && !url.password && !url.search && !url.hash) return true;
    } else if (candidate && typeof candidate === 'object') {
      for (const child of Object.values(candidate)) values.push(child);
    }
  }
  return false;
}

export function configObjectKey(key: string, name: string) {
  return `app-configs/${key}/${name}`;
}

export function configOssUrl(oss: AliyunOssStorageAdapter, objectKey: string) {
  const location = URL.parse(oss.objectUrl(objectKey));
  if (!location || location.protocol !== 'https:' || location.hostname.includes('-internal.') ||
      location.username || location.password) {
    throw new DomainError(503, 'APP_CONFIG_OSS_UNAVAILABLE');
  }
  return location.origin + location.pathname;
}

export function validateConfigFile(field: TemplateField, filename: string, size: number) {
  if (size > configFileLimit(field)) throw new DomainError(413, 'APP_CONFIG_FILE_TOO_LARGE');
  if (!size || !filename.trim() || filename.length > 255 || /[\\/\p{Cc}\p{Surrogate}]/u.test(filename)) {
    throw new DomainError(400, 'APP_CONFIG_FILE_INVALID');
  }
  if (field.component === 'image') {
    return Object.keys(rasterImageMime).filter(format => !field.accept?.length || field.accept.includes(format));
  }
  const ext = filename.split('.').pop()?.toLowerCase().replace(/^jpeg$/, 'jpg');
  if (field.component !== 'file' || !ext || (field.accept?.length && !field.accept.includes(ext))) {
    throw new DomainError(400, 'APP_CONFIG_VALUE_INVALID');
  }
}

export function configFileMetadata(oss: AliyunOssStorageAdapter, base: string, key: string,
  filename: string, first: Buffer, size: number, images: string[] | undefined) {
  const image = rasterImageFormat(first, size);
  if (images && (!image || !images.includes(image))) throw new DomainError(400, 'APP_CONFIG_VALUE_INVALID');
  const extension = extname(filename).toLowerCase();
  const suffix = image ? '.' + image : (/^\.[a-z0-9]{1,12}$/.test(extension) ? extension : '');
  const name = randomUUID() + suffix;
  const objectKey = configObjectKey(key, name);
  let url: string;
  try {
    configOssUrl(oss, objectKey);
    url = configFileUrl(base, key, name);
  }
  catch { throw new DomainError(503, 'APP_CONFIG_OSS_UNAVAILABLE'); }
  const encodedName = encodeURIComponent(filename).replace(/[!'()*]/g, char => '%' + char.charCodeAt(0).toString(16));
  const disposition = `${image ? 'inline' : 'attachment'}; filename*=UTF-8''${encodedName}`;
  return { name, objectKey, url, mime: image ? rasterImageMime[image] : 'application/octet-stream', disposition };
}

export function uploadFailure(error: unknown): never {
  const code = typeof error === 'object' && error && 'code' in error && typeof error.code === 'string'
    && /^[A-Za-z0-9_-]{1,80}$/.test(error.code) ? error.code : 'OSS_REQUEST_FAILED';
  throw new DomainError(502, 'APP_CONFIG_FILE_UPLOAD_FAILED', false, { cause: new Error(code) });
}

export function prepareConfigFile(oss: AliyunOssStorageAdapter | undefined, base: string, key: string,
  field: TemplateField, filename: string, encoded: string) {
  if (!oss) throw new DomainError(503, 'APP_CONFIG_OSS_UNAVAILABLE');
  if (encoded.length > 4 * Math.ceil(configFileLimit(field) / 3)) throw new DomainError(413, 'APP_CONFIG_FILE_TOO_LARGE');
  const bytes = Buffer.from(encoded, 'base64');
  const images = validateConfigFile(field, filename, bytes.length);
  if (bytes.toString('base64') !== encoded) throw new DomainError(400, 'APP_CONFIG_FILE_INVALID');
  const file = configFileMetadata(oss, base, key, filename, bytes, bytes.length, images);
  return {
    url: file.url,
    upload: async () => {
      try { await oss.putBuffer(file.objectKey, bytes, file.mime, file.disposition); }
      catch (error) { uploadFailure(error); }
    },
  };
}
