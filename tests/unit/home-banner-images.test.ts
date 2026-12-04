import { readFile } from 'node:fs/promises';
import { expect, it } from 'vitest';
import { AliyunOssStorageAdapter } from '../../src/integrations/object-storage/aliyun-oss.js';
import { BannerImages } from '../../src/modules/home-banners/images.js';
import { testOssConfig } from '../support/oss-upload.js';

const images = new BannerImages(new AliyunOssStorageAdapter(testOssConfig));

it.each(['1400x520.png', '1400x520.webp', 'rotated-1400x520.jpg'])(
  'accepts an image that displays at 1400 × 520 (%s)', async filename => {
    const encoded = await readFile(new URL(`../fixtures/home-banners/${filename}`, import.meta.url), 'base64');
    expect(images.prepare('banner', encoded).url).toMatch(/\/home-banners\/banner\/[0-9a-f]{64}\.(png|webp|jpg)$/);
  },
);

it.each(['350x130.png', '350x130.webp', 'rotated-350x130.jpg', '700x260.png'])(
  'rejects smaller images even with the same aspect ratio (%s)', async filename => {
    const encoded = await readFile(new URL(`../fixtures/home-banners/${filename}`, import.meta.url), 'base64');
    expect(() => images.prepare('banner', encoded)).toThrow('HOME_BANNER_IMAGE_DIMENSIONS_INVALID');
  },
);
