import { ServiceHttpClient, readJsonResponse } from './http-client.js';
import { identifyPlatform, isPlatformShortHost, imageMarkdown, LinkError, mediaUrl, plainText, type LinkMediaSource, type LinkNode, type LinkProvider, type Platform } from '../lib/link-extraction/index.js';
import { articleNodes } from '../lib/link-extraction/wechat.js';

function object(value: unknown): Record<string, unknown> {
  return value && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, unknown> : {};
}
const string = (value: unknown) => typeof value === 'string' ? value : '';
const list = (value: unknown): unknown[] => Array.isArray(value) ? value : [];
const text = (value: string): LinkNode => ({ kind: 'markdown', value });
function gallery(description: string, urls: string[]) {
  const images = urls.map(src => imageMarkdown(src));
  if (!images.length || images.some(image => !image)) throw new LinkError('LINK_ACCESS_UNKNOWN');
  return [text(plainText(description)), ...images.map(text)];
}
function access(item: Record<string, unknown>) {
  const flagged = (key: string) => item[key] === true || item[key] === 1;
  if (['is_paid','is_pay','is_paywall'].some(flagged)) throw new LinkError('LINK_PAID_CONTENT');
  if (flagged('is_private') || flagged('is_prohibited')) throw new LinkError('LINK_PRIVATE');
  if (flagged('is_delete')) throw new LinkError('LINK_DELETED');
  if (flagged('is_preview') || flagged('is_partial')) throw new LinkError('LINK_ACCESS_UNKNOWN');
}

interface AddressGroup { urls: unknown[]; hash?: string }

function mediaSources(candidates: AddressGroup[]) {
  const sources: LinkMediaSource[] = [];
  const byUrl = new Map<string, LinkMediaSource>();
  const byHash = new Map<string, LinkMediaSource>();
  for (const {urls, hash} of candidates) {
    const valid = urls.map(mediaUrl).filter((url): url is string => url !== undefined);
    if (!valid.length) continue;
    // Douyin variants can share a work-level uri despite containing different bytes.
    const sharedUrl = valid.find(url => byUrl.has(url));
    let group = (hash && byHash.get(hash)) || (sharedUrl && byUrl.get(sharedUrl));
    if (!group) {
      group = {urls: []};
      sources.push(group);
    }
    if (hash) byHash.set(hash, group);
    for (const url of valid) {
      if (byUrl.has(url)) continue;
      byUrl.set(url, group);
      group.urls.push(url);
    }
  }
  return {url: sources[0]?.urls[0], sources};
}

function sizeRank(value: unknown): number {
  return typeof value === 'number' && Number.isSafeInteger(value) && value > 0 ? value : Number.MAX_SAFE_INTEGER;
}

function dashAudioGroups(dash: Record<string, unknown>): AddressGroup[] {
  const tracks = list(dash.audio).map(object).filter(track => {
    const mime = string(track.mimeType ?? track.mime_type).toLowerCase();
    const codec = string(track.codecs).toLowerCase();
    return (!mime || mime === 'audio/mp4') && (!codec || /^mp4a\.40\.(?:2|5|29)$/u.test(codec));
  });
  tracks.sort((a,b) => Number(b.codecs === 'mp4a.40.2') - Number(a.codecs === 'mp4a.40.2')
    || sizeRank(a.bandwidth) - sizeRank(b.bandwidth));
  return tracks.map(track => ({urls:[track.baseUrl, track.base_url, ...list(track.backupUrl), ...list(track.backup_url)]}));
}

function mapBilibili(data: unknown, id: string) {
  const response = object(data), video = object(response.videoData), rights = object(video.rights);
  const info = object(response.dash_info), dash = object(info.dash);
  if (['pay','ugc_pay','ugc_pay_preview','arc_pay'].some(key => rights[key] === 1 || rights[key] === true) || object(video.ugc_season).is_pay_season === true)
    throw new LinkError('LINK_PAID_CONTENT');
  access(video);
  access(info);
  if (video.state !== 0 || video.bvid !== id || (response.bvid !== undefined && response.bvid !== id)
    || rights.pay !== 0 || info.is_preview_play === 1 || info.is_preview_play === true) throw new LinkError('LINK_ACCESS_UNKNOWN');
  const pages = list(video.pages).map(object).sort((a,b) => Number(a.page) - Number(b.page));
  if (!pages.length || pages.length !== video.videos || pages.some((page,i) => page.page !== i+1 || !Number.isSafeInteger(page.cid) || Number(page.cid) <= 0))
    throw new LinkError('LINK_ACCESS_UNKNOWN');
  if (new Set(pages.map(page => page.cid)).size !== pages.length) throw new LinkError('LINK_ACCESS_UNKNOWN');
  // The manifest describes one current CID, even when the page directory contains several parts.
  const manifestCids = [response.cid, video.cid, info.cid, dash.cid].filter(cid => cid !== undefined);
  const nodes = pages.map(page => {
    const candidates: AddressGroup[] = [];
    if (manifestCids.length && manifestCids.every(cid => cid === page.cid || cid === String(page.cid))
      && (response.p === undefined || response.p === page.page || response.p === String(page.page))) {
      candidates.push(...dashAudioGroups(dash));
      const segments = list(info.durl);
      if (segments.length === 1) {
        const segment = object(segments[0]);
        candidates.push({urls:[segment.url, ...list(segment.backup_url), ...list(segment.backupUrl)]});
      }
    }
    const link = mediaUrl(page.weblink);
    if (link && /\.(?:mp4|mov|m4a)$/iu.test(new URL(link).pathname)) candidates.push({urls:[link]});
    return {kind:'media', format:'video', id:String(page.cid), title:string(page.part), ...mediaSources(candidates)} satisfies LinkNode;
  });
  return { title: string(video.title), nodes };
}
function douyinGalleryImage(image: unknown): string {
  let standard: string | undefined;
  let fallback: string | undefined;
  for (const candidate of list(object(image).url_list)) {
    const url = URL.parse(string(candidate));
    if (!url || url.protocol !== 'https:' || url.username || url.password) continue;
    if (/\.jpe?g$/iu.test(url.pathname)) return url.href;
    if (/\.(?:png|webp|gif)$/iu.test(url.pathname)) standard ??= url.href;
    // Preserve opaque display URLs unless the path identifies a VVIC rendition.
    if (!/(?:_vvic~|\.vvic$)/iu.test(url.pathname)) fallback ??= url.href;
  }
  return standard ?? fallback ?? '';
}

function mapDouyin(data: unknown, id: string) {
  const item = object(object(data).aweme_detail);
  access(item);
  access(object(item.status));
  if (item.aweme_id !== id) throw new LinkError('LINK_ACCESS_UNKNOWN');
  const desc = string(item.desc), title = string(item.item_title) || desc || '抖音作品';
  if (item.aweme_type === 68) return {title, nodes:gallery(desc,list(item.images).map(douyinGalleryImage))};
  if (item.aweme_type !== 0) throw new LinkError('LINK_ACCESS_UNKNOWN');
  const allowDownload = object(item.video_control).allow_download;
  const video = object(item.video);
  const playback = object(video.play_addr_h264);
  // The download setting applies to the download rendition, not public playback.
  const download = object(allowDownload === false || allowDownload === 0 ? undefined : video.download_addr);
  const rates = list(video.bit_rate).map(object).map(rate => ({format: string(rate.format), address: object(rate.play_addr)}))
    .sort((a,b) => sizeRank(a.address.data_size) - sizeRank(b.address.data_size));
  // Try one smaller, explicitly MP4 rendition first. Keep proven alternate encodings directly behind it.
  const knownSize = Math.min(sizeRank(playback.data_size), sizeRank(download.data_size));
  const compact = rates.find(rate => rate.format.toLowerCase() === 'mp4'
    && sizeRank(rate.address.data_size) < knownSize && list(rate.address.url_list).some(mediaUrl));
  const alternates = [object(video.play_addr), object(video.play_addr_265), ...rates.map(rate => rate.address)]
    .sort((a,b) => sizeRank(a.data_size) - sizeRank(b.data_size));
  const addresses = [...(compact ? [compact.address] : []), playback, download, ...alternates];
  const sources = mediaSources(addresses.map(address => ({urls:list(address.url_list), hash:string(address.file_hash)})));
  return {title, nodes:[{kind:'media',format:'video',id,...sources} satisfies LinkNode]};
}
async function mapNote(data: unknown, id: string, loadVideo: () => Promise<unknown>) {
  const item = list(data).flatMap(g => list(object(g).note_list)).map(object).find(note => note.id === id);
  if (!item) throw new LinkError('LINK_ACCESS_UNKNOWN');
  access(item);
  const desc = string(item.desc), title = string(item.title) || desc || '小红书笔记';
  if (item.type === 'video') {
    const video = object(item.video);
    let url = [video.url, ...list(video.url_info_list).map(variant => object(variant).url)].map(mediaUrl).find(Boolean);
    if (!url) {
      const note = list(await loadVideo()).map(object).find(row => row.id === id);
      if (!note) throw new LinkError('LINK_MEDIA_URL_UNAVAILABLE');
      if (note.type !== 'video') throw new LinkError('LINK_ACCESS_UNKNOWN');
      access(note);
      const streams = object(object(object(note.video_info_v2).media).stream);
      const renditions = [...list(streams.h264), ...list(streams.h265)].map(object).filter(stream =>
        (!stream.format || string(stream.format).toLowerCase() === 'mp4') && stream.audio_duration !== 0
        && (!stream.audio_codec || string(stream.audio_codec).toLowerCase() === 'aac'));
      url = renditions.flatMap(stream => [stream.master_url, ...list(stream.backup_urls)]).map(mediaUrl).find(Boolean);
    }
    return {title, nodes:[{kind:'media',format:'video',id,url} satisfies LinkNode]};
  }
  if (item.type !== 'normal') throw new LinkError('LINK_ACCESS_UNKNOWN');
  const caption = desc.replace(/#[^#\r\n]+\[话题\]#/gu, ' ')
    .replace(/(?:^|\s)#[\p{L}\p{M}\p{N}_-]+#?(?=\s|$)/gu, ' ').trim();
  return {title, nodes:gallery(desc,list(item.images_list).map(i => string(object(i).url) || string(object(i).original))),
    ...(!caption && {imageOnly:true as const})};
}
const endpoints = {
  xiaohongshu:{ path:'xiaohongshu/get-note-detail/v1', key:'noteId', id:/\/(?:explore|discovery\/item)\/([a-f\d]{24})(?:\/|$)/iu },
  bilibili:{ path:'bilibili/get-video-detail/v2', key:'bvid', id:/\/video\/(BV[\da-zA-Z]+)(?:\/|$)/u },
  douyin:{ path:'douyin/get-video-detail/v2', key:'videoId', id:/\/(?:video|note|slides)\/(\d+)(?:\/|$)/u },
};
function redirectWorkId(platform: keyof typeof endpoints, target: URL) {
  try {
    if (identifyPlatform(target.href) === platform) {
      return isPlatformShortHost(platform,target.hostname) ? undefined : endpoints[platform].id.exec(target.pathname)?.[1];
    }
  } catch (error) {
    if (!(error instanceof LinkError)) throw error;
  }
  throw new LinkError('LINK_ACCESS_UNKNOWN');
}

export class JustOneApiAdapter implements LinkProvider {
  private readonly http: ServiceHttpClient;
  constructor(private readonly token?: string, private readonly fetchImpl: typeof fetch = fetch) {
    this.http = new ServiceHttpClient({fetchImpl});
  }
  private async get(path: string, key: string, value: string, signal: AbortSignal) {
    if (!this.token) throw new LinkError('LINK_PROVIDER_UNAVAILABLE');
    const url = new URL('/api/' + path, 'https://api.justoneapi.com');
    url.searchParams.set('token',this.token);
    url.searchParams.set(key,value);
    try {
      return await this.http.request(url,{signal},{timeoutMs:60_000},async response => {
        if (!response.ok) throw new LinkError('LINK_PROVIDER_UNAVAILABLE');
        const body = object(await readJsonResponse(response,4 * 1024 * 1024));
        if (body.code !== 0) throw new LinkError('LINK_PROVIDER_UNAVAILABLE');
        return body.data;
      });
    } catch (error) {
      if (signal.aborted || error instanceof Error && error.name === 'TimeoutError') throw new LinkError('LINK_EXTRACTION_TIMEOUT');
      throw new LinkError('LINK_PROVIDER_UNAVAILABLE');
    }
  }
  // Read only the platform's first response. Do not send provider credentials or trace headers.
  private async firstRedirect(url: URL, signal: AbortSignal): Promise<URL | undefined> {
    const deadline = AbortSignal.any([signal, AbortSignal.timeout(4000)]);
    let response: Response | undefined;
    try {
      response = await this.fetchImpl(url, {method:'GET',redirect:'manual',credentials:'omit',signal:deadline});
      const location = response.headers.get('location');
      if ([301,302,303,307,308].includes(response.status) && location) return new URL(location,url);
    } catch {
      signal.throwIfAborted();
      // A malformed Location, short timeout or network failure can use the provider resolver.
    } finally {
      await response?.body?.cancel().catch(() => undefined);
    }
  }

  private async workId(platform: keyof typeof endpoints, original: string, signal: AbortSignal) {
    if (identifyPlatform(original) !== platform) throw new LinkError('LINK_UNSUPPORTED');
    const source = new URL(original);
    const pattern = endpoints[platform].id;
    if (isPlatformShortHost(platform,source.hostname)) {
      const target = await this.firstRedirect(source,signal);
      if (target) {
        const id = redirectWorkId(platform,target);
        if (id) return id;
      }
    } else {
      const id = pattern.exec(source.pathname)?.[1];
      if (id) return id;
    }

    signal.throwIfAborted();
    const result = object(await this.get(platform + '/share-url-transfer/v1','shareUrl',original,signal));
    const target = string(result.redirect_url);
    const url = URL.parse(target);
    const id = url && redirectWorkId(platform,url);
    if (!id) throw new LinkError('LINK_ACCESS_UNKNOWN');
    return id;
  }

  async resolve(platform: Platform, original: string, signal: AbortSignal) {
    if (platform === 'wechat') {
      const article = object(await this.get('weixin/get-article-detail/v6','articleUrl',original,signal));
      access(article);
      if (!string(article.html).trim()) throw new LinkError('LINK_ACCESS_UNKNOWN');
      return {title:string(article.title),nodes:articleNodes(string(article.html))};
    }
    if (platform === 'huahuo' || platform === 'xiaoyuzhou') throw new LinkError('LINK_SOURCE_UNAVAILABLE');
    if (!this.token) throw new LinkError('LINK_PROVIDER_UNAVAILABLE');
    const endpoint = endpoints[platform];
    const id = await this.workId(platform,original,signal);
    const data = await this.get(endpoint.path, endpoint.key, id, signal);
    if (platform === 'bilibili') return mapBilibili(data,id);
    if (platform === 'douyin') return mapDouyin(data,id);
    return mapNote(data,id,() => this.get('xiaohongshu/get-note-detail/v6','noteId',id,signal));
  }
}
