import { imageMarkdown, LinkError, mediaUrl, plainText, type LinkMediaSource, type LinkNode } from '../../lib/link-extraction/index.js';

export function object(value: unknown): Record<string, unknown> {
  return value && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, unknown> : {};
}
export const string = (value: unknown) => typeof value === 'string' ? value : '';
export const list = (value: unknown): unknown[] => Array.isArray(value) ? value : [];
const text = (value: string): LinkNode => ({ kind: 'markdown', value });
function gallery(description: string, urls: string[]) {
  const images = urls.map(src => imageMarkdown(src));
  if (!images.length || images.some(image => !image)) throw new LinkError('LINK_ACCESS_UNKNOWN');
  return [text(plainText(description)), ...images.map(text)];
}
export function access(item: Record<string, unknown>) {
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

function playbackGroups(info: Record<string, unknown>) {
  const groups = dashAudioGroups(object(info.dash));
  const segments = list(info.durl);
  if (segments.length === 1) {
    const segment = object(segments[0]);
    groups.push({urls:[segment.url, ...list(segment.backup_url), ...list(segment.backupUrl)]});
  }
  return groups;
}

export function partSources(info: Record<string, unknown>, bvid: string, cid: string) {
  access(info);
  if (info.is_preview_play === 1 || info.is_preview_play === true ||
    (info.bvid !== undefined && info.bvid !== bvid) ||
    [info.cid, object(info.dash).cid].some(value => value !== undefined && String(value) !== cid)) {
    throw new LinkError('LINK_ACCESS_UNKNOWN');
  }
  return mediaSources(playbackGroups(info));
}

export function mapBilibili(data: unknown, id: string) {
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
      candidates.push(...playbackGroups(info));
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

export function mapDouyin(data: unknown, id: string) {
  const item = object(object(data).aweme_detail);
  access(item);
  access(object(item.status));
  if (item.aweme_id !== id) throw new LinkError('LINK_ACCESS_UNKNOWN');
  const desc = string(item.desc), title = string(item.item_title) || desc || '抖音作品';
  // Galleries may also carry playback metadata. Preserve the full gallery in order.
  const images = list(item.images).map(douyinGalleryImage);
  if (images.length && images.every(Boolean)) return {title, nodes:gallery(desc,images)};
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
  if (images.length && !sources.url) throw new LinkError('LINK_ACCESS_UNKNOWN');
  return {title, nodes:[{kind:'media',format:'video',id,...sources} satisfies LinkNode]};
}
export async function mapNote(data: unknown, id: string, loadVideo: () => Promise<unknown>) {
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
