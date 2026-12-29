import { digest } from '../../lib/crypto.js';
import { isPlatformShortHost, linkPlatformForUrl } from '../../lib/link-extraction/index.js';
import { isAllowedLink } from './probe.js';
import type { LinkTarget } from './types.js';

// Resolve from the supplied address alone. Never interpret a share code as a work ID.
export function parseSourceUrl(input: string): LinkTarget | undefined {
  if (input.length > 8192 || /[\p{Cc}\s\\]/u.test(input) || !/^https?:\/\/[a-z0-9.-]+(?::(?:80|443))?\//iu.test(input)) return;
  const url = URL.parse(input);
  if (!url || url.port || url.username || url.password) return;
  url.protocol = 'https:';
  url.hash = '';
  const sourceUrl = url.href;
  const platform = linkPlatformForUrl(sourceUrl);
  if (!platform || platform==='huahuo' || platform==='xiaoyuzhou' || !isAllowedLink(platform,sourceUrl)) return;

  // Keep signed addresses and short codes separate, including all share parameters.
  const target: LinkTarget = {platform,sourceUrl,scope:'url:'+digest(sourceUrl)};
  if (platform==='wechat') {
    if (url.pathname==='/s') target.itemId = ['__biz','mid','idx'].map(key=>url.searchParams.get(key)).join('_');
    return target;
  }
  if (platform==='wechat_channels') return target;
  if (platform==='xiaohongshu' && url.searchParams.has('xsec_token') &&
      (url.searchParams.getAll('xsec_token').length!==1 || !url.searchParams.get('xsec_token')?.trim())) return;
  if (platform==='bilibili' && url.searchParams.has('p')) target.partId = url.searchParams.get('p')!;
  if (isPlatformShortHost(platform,url.hostname)) return target;

  const last = url.pathname.split('/').filter(Boolean).at(-1)!;
  target.itemId = platform==='bilibili' ? last.replace(/^av/u,'') : last;
  // Reuse existing public work keys only for addresses reconstructed from a work ID.
  if (platform==='bilibili' || (platform==='douyin' && url.pathname.startsWith('/video/')) ||
      (platform==='xiaohongshu' && !url.searchParams.has('xsec_token'))) target.scope='public';
  return target;
}
