import { Type, type Static } from '@sinclair/typebox';
import { Id, Strict, Text } from '../identity/schemas.js';
import { DomainError } from '../identity/store.js';
import { maxEncodedImageLength } from './image-limits.js';

const fields = {
  img_url: Type.String({ minLength: 1, maxLength: 4096, description: '轮播图片的 HTTPS 地址。' }),
  title: Text(120),
  type: Type.Union([Type.Literal('scheme'), Type.Literal('h5')], { description: 'scheme 打开 App 内页面，h5 打开 HTTPS 网页。' }),
  url: Type.String({ minLength: 1, maxLength: 4096, description: '点击目标，与 type 匹配。' }),
};
const editable = {
  ...fields, sortOrder: Type.Integer({ minimum: 0, maximum: 2147483647 }), enabled: Type.Boolean(),
};
export const BannerItem = Type.Object(fields, Strict);
export const BannerEdit = Type.Object({ ...editable, revision: Type.Integer({ minimum: 0, maximum: 2147483647 }) }, Strict);
const ImageEdit = Type.Composite([
  Type.Omit(BannerEdit, ['img_url']),
  Type.Object({ imageBase64: Type.String({ minLength: 1, maxLength: maxEncodedImageLength }) }),
], Strict);
export const BannerSaveBody = Type.Union([BannerEdit, ImageEdit]);
export type BannerSaveInput = Static<typeof BannerSaveBody>;
export const BannerDeleteBody = Type.Object({
  expectedRevision: Type.Integer({ minimum: 1, maximum: 2147483647 }),
}, Strict);
export type BannerDeleteInput = Static<typeof BannerDeleteBody>;
export const AdminBanner = Type.Object({ ...editable, id: Id, revision: Type.Integer({ minimum: 1 }),
  previewUrl: Type.Optional(Type.String()) }, Strict);
export type BannerInput = Static<typeof BannerEdit>;
export type BannerRow = Static<typeof AdminBanner>;

function httpsLink(value: string) {
  if (!/^https:\/\/[^/?#]/u.test(value) || /[\s\\]/u.test(value)) return false;
  const link = URL.parse(value);
  return link !== null && !!link.hostname && !link.username && !link.password;
}

function appLink(value: string) {
  // Match the App router's destination syntax and single-valued query parameters.
  if (!/^huahuoai:\/\/[a-zA-Z][a-zA-Z0-9_-]*(?:\?[^#]*)?$/u.test(value) || /[\s\\]/u.test(value)) return false;
  try {
    decodeURIComponent(value);
  } catch { return false; }
  const params = new URL(value).searchParams;
  return new Set(params.keys()).size === params.size;
}

export function validateBanner(input: BannerInput) {
  if ([input.title, input.img_url, input.url].some(value => /\p{Cc}/u.test(value))) {
    throw new DomainError(400, 'HOME_BANNER_TEXT_INVALID');
  }
  if (!httpsLink(input.img_url)) throw new DomainError(400, 'HOME_BANNER_IMAGE_URL_INVALID');
  if (!(input.type === 'h5' ? httpsLink(input.url) : appLink(input.url))) {
    throw new DomainError(400, 'HOME_BANNER_TARGET_INVALID');
  }
}
