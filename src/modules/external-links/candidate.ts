import { isPlatformShortHost } from '../../lib/link-extraction/index.js';
import { isAllowedLink } from './probe.js';
import type { LinkTarget, WorkIdentity } from './types.js';

export function canLookup({platform,itemId}: WorkIdentity): boolean {
  if (!itemId) return false;
  if (platform === 'douyin') return /^[1-9]\d{0,19}$/u.test(itemId);
  return platform === 'xiaohongshu' && /^[a-f0-9]{24}$/iu.test(itemId);
}

export function signedNoteAddress(id:string,token:string) {
  const query=new URLSearchParams({xsec_token:token,xsec_source:'pc_search'});
  return 'https://www.xiaohongshu.com/discovery/item/'+id+'?'+query;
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
      return 'https://m.bilibili.com/video/'+video+(page ? '?p='+page : '');
    }
  }
}
