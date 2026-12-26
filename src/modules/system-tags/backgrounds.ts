import { randomUUID } from 'node:crypto';
import { Type, type Static } from '@sinclair/typebox';
import type { FastifyInstance, FastifyReply } from 'fastify';
import type pg from 'pg';
import type { AppConfig } from '../../config/config.js';
import type { Dependencies } from '../../plugins/dependencies.js';
import { PUBLIC_API_PREFIX } from '../../http/public-api.js';
import { AliyunOssStorageAdapter } from '../../integrations/object-storage/aliyun-oss.js';
import { rasterImageFormat, rasterImageMime } from '../../lib/raster-image.js';
import { DomainError } from '../../lib/domain-error.js';
import type { TagDisplay, BackgroundInput } from './contracts.js';
import { Id, Strict } from '../identity/schemas.js';
import type { AdminRouteGuard } from '../admin/routes.js';

const sizes = ['small', 'large', 'icon'] as const;
type Size = typeof sizes[number];
const limits = { icon: 256 * 1024, small: 2 * 1024 ** 2, large: 5 * 1024 ** 2 };
const filePattern = /^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}\.(jpg|png|webp)$/u;
const publicPath = '/system-tag-backgrounds';
const adminPath = '/admin/api/v1/system-tags';
export type StoredDisplay = {featured?:boolean; fontColor?:string; icon?:string; background?: Partial<Record<'small'|'large', string>>};
function imageKey(display:StoredDisplay, size:Size) {
  return size==='icon' ? display.icon : display.background?.[size];
}
export type BackgroundPatch = Partial<Record<Size, string | null>>;

function fileFor(id: string, size: Size, display: StoredDisplay) {
  const key = imageKey(display,size);
  const prefix = 'system-tags/' + id + '/' + size + '/';
  if (typeof key !== 'string' || !key.startsWith(prefix)) return;
  const file = key.slice(prefix.length);
  if (filePattern.test(file)) return file;
}

// Only a generated key belonging to this tag and size can become a URL.
export function tagDisplay(id: string, display: StoredDisplay, base: string | null): TagDisplay {
  const url = (size: Size) => {
    const file = fileFor(id, size, display);
    if (!file) return null;
    const suffix = size + '/' + file;
    if (base === null) return adminPath + '/' + id + '/background/' + suffix;
    return new URL(PUBLIC_API_PREFIX + publicPath + '/' + id + '/' + suffix, base).href;
  };
  const fontColor = typeof display.fontColor==='string' && /^#[0-9A-Fa-f]{6}$/.test(display.fontColor) ? display.fontColor : null;
  return {featured:display.featured===true, fontColor, icon:url('icon'), background: {small: url('small'), large: url('large')}};
}

export function withDisplay(display: StoredDisplay, patch: BackgroundPatch,
  {fontColor,featured}: Pick<StoredDisplay,'featured'> & {fontColor?:string|null} = {}): StoredDisplay {
  if (!Object.keys(patch).length && fontColor===undefined && featured===undefined) return display;
  const result = {...display};
  if (featured!==undefined) result.featured=featured;
  if (fontColor===null) delete result.fontColor;
  else if (fontColor!==undefined) result.fontColor=fontColor.toUpperCase();
  if (patch.icon===null) delete result.icon;
  else if (patch.icon) result.icon=patch.icon;
  const background = {...display.background};
  for (const size of ['small','large'] as const) {
    const key = patch[size];
    if (key === null) delete background[size];
    else if (key) background[size] = key;
  }
  if (Object.keys(background).length) result.background = background;
  else delete result.background;
  return result;
}

function prepare(id: string, size: Size, input: NonNullable<BackgroundInput[Size]>) {
  const {filename, fileBase64} = input;
  const limit = limits[size];
  if (fileBase64.length > Math.ceil(limit / 3) * 4) throw new DomainError(413, 'SYSTEM_TAG_IMAGE_TOO_LARGE');
  const bytes = Buffer.from(fileBase64, 'base64');
  if (bytes.length > limit) throw new DomainError(413, 'SYSTEM_TAG_IMAGE_TOO_LARGE');
  const format = rasterImageFormat(bytes);
  // A header alone can still be a truncated image.
  const truncated = (format === 'png' && bytes.lastIndexOf('IEND') < 33)
    || (format === 'jpg' && bytes.lastIndexOf(Buffer.from([0xff, 0xd9])) < 3);
  if (!format || truncated || bytes.toString('base64') !== fileBase64 ||
      !filename.toLowerCase().replace(/\.jpeg$/u, '.jpg').endsWith('.' + format)) {
    throw new DomainError(400, 'SYSTEM_TAG_IMAGE_INVALID');
  }
  const key = 'system-tags/' + id + '/' + size + '/' + randomUUID() + '.' + format;
  return {key, bytes, mime: rasterImageMime[format]};
}

export class TagBackgrounds {
  private readonly oss?: AliyunOssStorageAdapter;
  private readonly displays = new Map<string, {marker: string | null; expiresAt: number; display: StoredDisplay}>();
  private readonly markerKey: string;

  constructor(private readonly pool: pg.Pool, config: Pick<AppConfig, 'storageAliyunOss' | 'queuePrefix'>,
    private readonly cache?: Dependencies['cache']) {
    if (config.storageAliyunOss) this.oss = new AliyunOssStorageAdapter(config.storageAliyunOss);
    this.markerKey = config.queuePrefix + ':system-tags:display-change:v1';
  }

  // Parent visibility affects every descendant. One shared marker invalidates the
  // whole dictionary, including requests already reading an older version.
  async invalidate() {
    await this.cache?.set(this.markerKey, randomUUID(), 'EX', 86400);
  }

  // The caller authorizes the upload before sending bytes, then checks the
  // session and revision again under the dictionary lock before committing.
  async upload(id: string, input: BackgroundInput, patch: BackgroundPatch) {
    const files = sizes.map(size => {
      const file = input[size];
      if (file === null) patch[size] = null;
      return file && {size, ...prepare(id, size, file)};
    });
    for (const file of files) {
      if (!file) continue;
      if (!this.oss) throw new DomainError(503, 'SYSTEM_TAG_STORAGE_UNAVAILABLE');
      patch[file.size] = file.key;
      try { await this.oss.putBuffer(file.key, file.bytes, file.mime, 'inline'); }
      catch { throw new DomainError(503, 'SYSTEM_TAG_STORAGE_UNAVAILABLE'); }
    }
  }

  async discard(id: string, before: StoredDisplay, after: StoredDisplay) {
    await Promise.allSettled(sizes.map(async size => {
      const key = imageKey(before,size);
      if (key && fileFor(id, size, before) && key !== imageKey(after,size)) await this.oss?.remove(key);
    }));
  }

  private async display(id: string, admin: boolean) {
    const marker = admin ? undefined : await this.cache?.get(this.markerKey).catch(() => undefined);
    const now = Date.now();
    const cached = this.displays.get(id);
    if (marker !== undefined && cached?.marker === marker && cached.expiresAt > now) return cached.display;
    const {rows: [tag]} = await this.pool.query<{display: StoredDisplay}>(`
      SELECT t.display FROM system_tags t
      LEFT JOIN system_tags p ON p.id=t.parent_id
      LEFT JOIN system_tags r ON r.id=p.parent_id
      WHERE t.id=$1 AND ($2::boolean OR (t.enabled AND
        (t.parent_id IS NULL OR (p.enabled AND (p.parent_id IS NULL OR (r.enabled AND r.parent_id IS NULL))))))`, [id, admin]);
    if (tag && marker !== undefined) {
      // Bound memory and the lifetime of data from writers without invalidation.
      if (this.displays.size >= 512) this.displays.delete(this.displays.keys().next().value!);
      this.displays.set(id, {marker, expiresAt: now + 15_000, display: tag.display});
    }
    return tag?.display;
  }

  async send({id, size, file}: Static<typeof target>, admin: boolean, etag: string | undefined, reply: FastifyReply) {
    const display = await this.display(id, admin);
    if (!display || fileFor(id, size, display) !== file) throw new DomainError(404, 'SYSTEM_TAG_IMAGE_NOT_FOUND');
    const version = '"' + file + '"';
    if (!admin && etag === version) return reply.header('Cache-Control', 'public, no-cache').header('ETag', version).code(304).send();
    if (!this.oss) throw new DomainError(503, 'SYSTEM_TAG_STORAGE_UNAVAILABLE');
    const stream = await this.oss.read(imageKey(display,size)!, undefined, undefined, AbortSignal.timeout(30000))
      .catch(() => { throw new DomainError(503, 'SYSTEM_TAG_STORAGE_UNAVAILABLE'); });
    const format = file.split('.')[1] as keyof typeof rasterImageMime;
    return reply.header('Cache-Control', admin ? 'private, no-store' : 'public, no-cache').header('ETag', version)
      .header('X-Content-Type-Options', 'nosniff').type(rasterImageMime[format]).send(stream);
  }
}

const target = Type.Object({id: Id, size: Type.Union([Type.Literal('small'), Type.Literal('large'), Type.Literal('icon')]),
  file: Type.String({pattern: filePattern.source})}, Strict);

export function registerTagFiles(app: FastifyInstance, files: TagBackgrounds, guard?: AdminRouteGuard) {
  const path = guard ? adminPath + '/:id/background' : publicPath + '/:id';
  app.get<{Params: Static<typeof target>}>(path + '/:size/:file', {
    ...(guard ? {onRequest: guard.auth} : {}),
    schema: {params: target, summary: '读取系统标签背景图或图标', tags: ['News']},
  }, (req, reply) => files.send(req.params, !!guard, req.headers['if-none-match'], reply));
}
