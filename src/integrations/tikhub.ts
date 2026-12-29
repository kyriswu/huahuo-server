import { identifyPlatform, isPlatformShortHost, LinkError, type LinkProvider, type Platform } from '../lib/link-extraction/index.js';
import { articleNodes } from '../lib/link-extraction/wechat.js';
import { ServiceHttpClient, readJsonResponse } from './http-client.js';
import { tikHubPaths as paths, type RecordCall } from './data-providers/catalog.js';
import { access, list, mapBilibili, mapDouyin, mapNote, object, partSources, string } from './link-resolution/normalize.js';
import { localWorkId } from './link-resolution/work-id.js';

// TikHub wraps platform responses. A successful (billable) lookup can still be
// a restricted work, an upstream error or an empty result.
function unwrap(value: unknown) {
  const data = object(value);
  access(data);
  if (data.filter_detail != null && Object.keys(object(data.filter_detail)).length ||
      data.ok === false || data.success === false || data.code !== undefined && data.code !== 0 && data.code !== 200) {
    throw new LinkError('LINK_ACCESS_UNKNOWN');
  }
  return data.data ?? value;
}

async function noteResult(value: unknown, expected?: string) {
  const items = list(object(value).items).map(object);
  const item = expected ? items.find(row => row.id === expected) : items.length === 1 ? items[0] : undefined;
  const card = object(item?.note_card);
  const id = string(card.note_id);
  if (!item || item.id !== id || !/^[a-f\d]{24}$/iu.test(id)) throw new LinkError('LINK_ACCESS_UNKNOWN');
  access(item);
  const note = {
    ...card, id, video_info_v2:card.video,
    images_list:list(card.image_list).map(object).map(image => ({url:string(image.url_default) || string(image.url)})),
  };
  return mapNote([{note_list:[note]}], id, async () => [note]);
}

export class TikHubAdapter implements LinkProvider {
  private readonly http: ServiceHttpClient;
  constructor(private readonly token?: string, private readonly fetchImpl: typeof fetch = fetch,
    private readonly record?: RecordCall) {
    this.http = new ServiceHttpClient({ publicEndpoint: true, fetchImpl});
  }

  private async request(path: string, params: Record<string, string>, signal: AbortSignal) {
    signal.throwIfAborted();
    const url = new URL(path, 'https://api.tikhub.io');
    const headers = new Headers({authorization:'Bearer ' + this.token});
    const init: RequestInit = {headers,signal};
    if (path === paths.wechat) {
      headers.set('content-type','application/json');
      init.method = 'POST';
      init.body = JSON.stringify({...params,raw:false});
    } else {
      url.search = new URLSearchParams(params).toString();
    }
    const started=performance.now();
    try {
      const value = await this.http.request(url, init, {timeoutMs:path === paths.wechat ? 30_000 : 60_000}, async response => {
        if (!response.ok) throw new LinkError('LINK_PROVIDER_UNAVAILABLE');
        const body = object(await readJsonResponse(response,4 * 1024 * 1024));
        if (body.code !== 200) throw new LinkError('LINK_PROVIDER_UNAVAILABLE');
        if (body.data == null || body.filter_detail != null) throw new LinkError('LINK_ACCESS_UNKNOWN');
        return unwrap(body.data);
      });
      this.record?.(path,'success',performance.now()-started);
      return value;
    } catch (error) {
      signal.throwIfAborted();
      this.record?.(path,error instanceof LinkError && error.code !== 'LINK_PROVIDER_UNAVAILABLE' ? 'restricted' : 'failed',performance.now()-started);
      if (error instanceof LinkError) throw error;
      throw new LinkError(error instanceof Error && error.name === 'TimeoutError' ? 'LINK_EXTRACTION_TIMEOUT' : 'LINK_PROVIDER_UNAVAILABLE');
    }
  }

  async resolve(platform: Platform, original: string, signal: AbortSignal, partIndex?: number) {
    if (platform === 'wechat_channels' || platform === 'huahuo' || platform === 'xiaoyuzhou') throw new LinkError('LINK_SOURCE_UNAVAILABLE');
    if (identifyPlatform(original) !== platform) throw new LinkError('LINK_UNSUPPORTED');
    if (!this.token) throw new LinkError('LINK_PROVIDER_UNAVAILABLE');
    if (platform === 'wechat') {
      const data = object(await this.request(paths.wechat,{url:original},signal));
      const article = object(data.content);
      access(article);
      const html = string(article.content_noencode);
      if (!html.trim() || article._content_type === 'unknown') throw new LinkError('LINK_ACCESS_UNKNOWN');
      return {title:string(article.title),nodes:articleNodes(html)};
    }
    const id = await localWorkId(platform,original,signal,this.fetchImpl);
    const source = new URL(original);
    const short = isPlatformShortHost(platform,source.hostname);
    if (!id && !short) throw new LinkError('LINK_ACCESS_UNKNOWN');
    if (platform === 'douyin') {
      const data = object(id
        ? await this.request(paths.douyin,{aweme_id:id,need_anchor_info:'false'},signal)
        : await this.request(paths.douyinShare,{share_url:original},signal));
      const work = id ?? string(object(data.aweme_detail).aweme_id);
      if (!/^\d+$/u.test(work)) throw new LinkError('LINK_ACCESS_UNKNOWN');
      return mapDouyin(data,work);
    }
    if (platform === 'xiaohongshu') {
      // Web V3 can recover the share token from a short link even when its ID is already known.
      const params: Record<string,string> = id && !short ? {note_id:id} : {share_text:original};
      const token = source.searchParams.get('xsec_token');
      if (!short && token) params.xsec_token = token;
      return noteResult(await this.request(paths.xiaohongshu,params,signal),id);
    }
    if (!id) throw new LinkError('LINK_ACCESS_UNKNOWN');
    const data = object(await this.request(paths.bilibili,{bv_id:id},signal));
    const video = object(data.View ?? data.videoData ?? data);
    const result = mapBilibili({videoData:video},id);
    // The media worker only needs a fresh signed address for the current part.
    for (const [index, node] of result.nodes.entries()) {
      if (partIndex !== undefined && index !== partIndex) continue;
      const play = object(await this.request(paths.bilibiliPlay,{bv_id:id,cid:node.id},signal));
      Object.assign(node,partSources(play,id,node.id));
      if (!node.url) throw new LinkError(result.nodes.length > 1 ? 'LINK_PART_MEDIA_UNAVAILABLE' : 'LINK_MEDIA_URL_UNAVAILABLE');
    }
    return {...result,resolvedPart:partIndex};
  }
}
