import { readTextResponse } from '../../integrations/http-client.js';
import { isPlatformShortHost, linkPlatformForUrl } from '../../lib/link-extraction/index.js';
import type { LinkTarget, ProbeResult } from './types.js';
import { identifyPage } from './probe-page.js';

// Never forward application credentials, cookies or trace headers.
const headers = {
  'user-agent':'Mozilla/5.0 (iPhone; CPU iPhone OS 18_4 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Mobile/15E148',
  accept:'text/html,application/xhtml+xml,application/json;q=0.9,*/*;q=0.8',
  'accept-language':'zh-CN,zh;q=0.9',
};
const redirects = new Set([301,302,303,307,308]);
const unavailable = {status:'unavailable'} as const;

export function isAllowedLink(platform: LinkTarget['platform'], input: string): boolean {
  if (input.length > 8192 || !/^https:\/\/[a-z0-9.-]+(?::443)?\//i.test(input) || /[\s\\]/u.test(input)) return false;
  const url = URL.parse(input);
  if (!url || url.username || url.password || url.port) return false;
  const {hostname, pathname, searchParams} = url;
  if (!(platform === 'douyin' && hostname === 'm.douyin.com') && linkPlatformForUrl(input) !== platform) return false;
  switch (platform) {
    case 'xiaohongshu':
      return isPlatformShortHost(platform,hostname)
        ? /^\/(?:[a-z]\/)?[\w-]+\/?$/u.test(pathname)
        : /^\/(?:explore|discovery\/item)\/[a-f\d]{24}\/?$/iu.test(pathname);
    case 'douyin':
      return isPlatformShortHost(platform,hostname)
        ? /^\/[\w-]+\/?$/u.test(pathname)
        : /^\/(?:share\/)?(?:video|note|slides)\/\d{1,20}\/?$/u.test(pathname);
    case 'bilibili':
      if (searchParams.has('p') && (searchParams.getAll('p').length !== 1 || !/^[1-9]\d{0,5}$/.test(searchParams.get('p')!))) return false;
      return isPlatformShortHost(platform,hostname)
        ? /^\/[\w-]+\/?$/u.test(pathname)
        : /^\/video\/(?:BV[\da-zA-Z]+|av\d+)\/?$/u.test(pathname);
    case 'wechat':
      return /^\/s\/[\w-]+\/?$/u.test(pathname) || (pathname === '/s' &&
        ['__biz','mid','idx','sn'].every(key => searchParams.getAll(key).length === 1 && !!searchParams.get(key)));
    case 'wechat_channels':
      return !/\/qrcode\/?$/.test(pathname);
  }
}

async function inspect(target: LinkTarget, original: string, init: RequestInit, request: typeof fetch): Promise<ProbeResult> {
  let url = new URL(original);
  for (let hop=0; hop<=5; hop++) {
    init.signal?.throwIfAborted();
    if (!isAllowedLink(target.platform,url.href)) return unavailable;
    // Bilibili's desktop endpoint can reject the mobile WebView request.
    // Only rewrite a validated video path and retain its exact page selection.
    if (target.platform==='bilibili' && ['www.bilibili.com','bilibili.com'].includes(url.hostname)) {
      url.hostname='m.bilibili.com';
    }
    const response = await request(url,init);
    try {
      const location = response.headers.get('location');
      if (redirects.has(response.status) && location) {
        const next = new URL(location,url);
        // A lost short-link mapping can point at the plain HTTP homepage.
        // Inspect Location only. Never issue an HTTP request.
        if (!hop && response.status === 307 && target.platform === 'xiaohongshu'
          && isPlatformShortHost(target.platform,url.hostname)
          && /^https?:\/\/(?:www\.)?xiaohongshu\.com\/$/u.test(next.href)) return {status:'expired'};
        url = next;
        continue;
      }
      if (response.status !== 200 || location) return unavailable;
      if (!hop && target.platform === 'bilibili' && url.hostname === 'b23.tv') {
        const body = JSON.parse(await readTextResponse(response, 8192));
        return body?.code === -404 ? {status:'expired'} : unavailable;
      }
      const body = await readTextResponse(response, 8 * 1024 * 1024);
      // Some b23.tv codes first reveal the selected part at the last hop.
      // Pin it only on the first verified open, never on later redirects.
      const partId = target.platform==='bilibili' && !target.partId
        && new URL(original).hostname==='b23.tv' ? url.searchParams.get('p') : null;
      const itemId = identifyPage(partId ? {...target,partId} : target,url,body);
      if (!itemId || (target.itemId && target.itemId!==itemId)) return unavailable;
      const signedNote = target.platform==='xiaohongshu' && !isPlatformShortHost(target.platform,url.hostname)
        && url.searchParams.getAll('xsec_token').length===1 && url.searchParams.get('xsec_token')?.trim();
      const verifiedUrl = url.href!==original && (target.platform==='bilibili' || signedNote) ? url.href : undefined;
      return {status:'available',itemId,...(partId && {partId}),...(verifiedUrl && {verifiedUrl})};
    } finally {
      await response.body?.cancel().catch(() => undefined);
    }
  }
  return unavailable;
}

export async function probeLink(target: LinkTarget, url: string, signal: AbortSignal, request: typeof fetch): Promise<ProbeResult> {
  if (!isAllowedLink(target.platform,url) || (!target.itemId && url !== target.sourceUrl)) return unavailable;
  const init = {method:'GET',redirect:'manual',credentials:'omit',headers,
    signal:AbortSignal.any([signal, AbortSignal.timeout(8000)])} as const;
  try {
    const result = await inspect(target,url,init,request);
    if (result.status !== 'expired') return result;
    // Only two matching first-hop observations on a known work can authorize
    // refresh. A different second response means the result is inconclusive.
    if (target.itemId && (await inspect(target,url,init,request)).status === 'expired') return result;
  } catch {
    // Outages, truncated pages, parser changes and timeouts are not expiration.
    signal.throwIfAborted();
    if (init.signal.aborted) return {status:'unavailable',reason:'timeout'};
  }
  return unavailable;
}
