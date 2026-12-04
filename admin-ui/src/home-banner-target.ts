import type { BannerInput } from '../../src/modules/home-banners/model.js';

type StoredTarget = Pick<BannerInput, 'type' | 'url'>;
export type BannerTargetType = StoredTarget['type'] | 'external';

function isExternalWebsite(value: string) {
  if (!/^https:\/\/[^/?#]/i.test(value) || /[\s\\]|\p{Cc}|%(?![\da-f]{2})/iu.test(value)) return false;
  try {
    const address = new URL(value);
    return !!address.hostname && !address.username && !address.password;
  } catch {
    return false;
  }
}

function externalParameters(value: string) {
  // Keep the same single-valued outer query and destination syntax as CDSchemeRouter.
  const route = /^huahuoai:\/\/([a-zA-Z]+)\?([^#]+)$/u.exec(value);
  if (route?.[1]?.toLowerCase() !== 'webview' || /[\s\\]|\p{Cc}/u.test(value)) return;
  try {
    decodeURIComponent(value);
  } catch {
    return;
  }
  const params = new URLSearchParams(route[2]);
  const website = params.get('url');
  if (params.get('outside') === '1' && website && isExternalWebsite(website)
      && new Set(params.keys()).size === params.size) return params;
}

export function readBannerTarget(target: StoredTarget): { type: BannerTargetType; url: string } {
  const website = target.type === 'scheme' ? externalParameters(target.url)?.get('url') : undefined;
  return website ? { type: 'external', url: website } : { type: target.type, url: target.url };
}

export function writeBannerTarget(type: BannerTargetType, url: string, original?: StoredTarget): StoredTarget {
  if (type !== 'external') return { type, url };

  const input = url.trim();
  let result = input;
  if (!externalParameters(input)) {
    if (!isExternalWebsite(input)) throw new Error('请填写完整的 HTTPS 网址，例如 https://www.baidu.com。');
    const previous = original?.type === 'scheme' ? externalParameters(original.url) : undefined;
    if (original && previous?.get('url') === input) return { type: 'scheme', url: original.url };
    const params = previous ?? new URLSearchParams();
    params.set('url', input);
    params.set('outside', '1');
    result = 'huahuoai://webview?' + params.toString();
  }
  if (result.length > 4096) throw new Error('生成的跳转地址超过 4096 个字符，请缩短目标网址。');
  return { type: 'scheme', url: result };
}
