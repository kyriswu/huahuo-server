import { expect, it } from 'vitest';
import { readBannerTarget, writeBannerTarget } from '../../admin-ui/src/home-banner-target.js';
import { validateBanner } from '../../src/modules/home-banners/model.js';

it('converts an external HTTPS website to the existing App scheme and round-trips the nested URL', () => {
  const website = 'https://www.baidu.com/s?wd=花火&value=a%2Bb+c#本周';
  const target = writeBannerTarget('external', website);
  const parsed = new URL(target.url);
  expect(target.type).toBe('scheme');
  expect(parsed.hostname).toBe('webview');
  expect([...parsed.searchParams]).toEqual([['url', website], ['outside', '1']]);
  expect(() => validateBanner({ ...target, title: '活动', img_url: 'https://example.com/a.png', sortOrder: 1, revision: 0, enabled: true })).not.toThrow();
  expect(readBannerTarget(target)).toEqual({ type: 'external', url: website });
  expect(writeBannerTarget('external', target.url)).toEqual(target);
});

it('accepts the short unescaped example and keeps extra routing parameters on edit', () => {
  const url = 'huahuoai://webview?url=https://www.baidu.com&outside=1&title=活动';
  const stored = writeBannerTarget('external', url);
  expect(stored).toEqual({ type: 'scheme', url });
  const form = readBannerTarget(stored);
  expect(form).toEqual({ type: 'external', url: 'https://www.baidu.com' });
  expect(writeBannerTarget(form.type, form.url, stored)).toEqual(stored);
  const replaced = writeBannerTarget('external', 'https://example.org/#info', stored);
  expect(new URL(replaced.url).searchParams.get('title')).toBe('活动');
  expect(readBannerTarget(replaced).url).toBe('https://example.org/#info');
});

it.each([
  { type: 'h5', url: 'https://example.com' },
  { type: 'scheme', url: 'huahuoai://dubai' },
  { type: 'scheme', url: 'huahuoai://webview?url=https://www.baidu.com' },
] as const)('keeps existing H5 and internal routes intact', (target) => {
  expect(readBannerTarget(target)).toEqual(target);
  expect(writeBannerTarget(target.type, target.url)).toEqual(target);
});

it.each([
  '', 'http://example.com', 'javascript:void(0)', 'https:///page', 'https://u:p@example.com',
  'huahuoai://webview?url=https://example.com&outside=0',
  'huahuoai://webview?url=https://first.com&url=https://second.com&outside=1',
  'huahuoai://webview?url=https://example.com%xx&outside=1',
])('rejects invalid or ambiguous external input %s', (input) => {
  expect(() => writeBannerTarget('external', input)).toThrow('HTTPS');
});

it('checks the length of the encoded scheme sent to the API', () => {
  expect(() => writeBannerTarget('external', 'https://example.com/?q=' + '火'.repeat(500))).toThrow('4096');
});
