import { isPlatformShortHost } from '../../lib/link-extraction/index.js';
import { isAllowedLink } from './probe.js';
import type { LinkTarget } from './types.js';

// The reader marks the original title captured during import. Never send an
// editable asset title to a third-party search endpoint.
export function canLookup(target: LinkTarget): boolean {
  const {platform,itemId,scope,title} = target;
  if (!itemId) return false;
  if (platform === 'douyin') return /^[1-9]\d{0,19}$/u.test(itemId);
  return platform === 'xiaohongshu' && (scope === 'public' || target.trustedTitle === true)
    && /^[a-f0-9]{24}$/iu.test(itemId) && !!title?.trim();
}

export function localCandidate({platform,sourceUrl,itemId,partId}: LinkTarget): string | undefined {
  if (!isAllowedLink(platform,sourceUrl)) return;
  const url = new URL(sourceUrl);
  switch (platform) {
    case 'wechat':
    case 'wechat_channels':
      return sourceUrl;
    case 'xiaohongshu':
      if (isPlatformShortHost(platform,url.hostname)) return sourceUrl;
      // A bare /explore/<id> is a source identifier, not a known working share.
      return url.searchParams.get('xsec_token')?.trim() ? sourceUrl : undefined;
    case 'douyin': {
      if (isPlatformShortHost(platform,url.hostname) || url.pathname.startsWith('/share/')) return sourceUrl;
      const match = /^\/(video|note|slides)\/(\d+)\/?$/u.exec(url.pathname);
      if (!match || !itemId || match[2] !== itemId) return;
      const type = match[1] === 'video' ? 'video' : 'note';
      return `https://www.iesdouyin.com/share/${type}/${itemId}/`;
    }
    case 'bilibili': {
      if (!itemId) return isPlatformShortHost(platform,url.hostname) ? sourceUrl : undefined;
      if (!/^(?:BV[0-9a-zA-Z]+|[1-9]\d{0,19})$/u.test(itemId)) return;
      const page = partId ?? url.searchParams.get('p');
      if (page != null && !/^[1-9]\d*$/u.test(page)) return;
      const video = itemId.startsWith('BV') ? itemId : 'av'+itemId;
      return 'https://www.bilibili.com/video/'+video+(page ? '?p='+page : '');
    }
  }
}
