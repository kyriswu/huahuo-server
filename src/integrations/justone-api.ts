import { ServiceHttpClient, readJsonResponse } from './http-client.js';
import { LinkError, type LinkProvider, type Platform } from '../lib/link-extraction/index.js';
import { articleNodes } from '../lib/link-extraction/wechat.js';
import { justOnePaths, transferPath, type RecordCall } from './data-providers/catalog.js';
import { localWorkId, redirectWorkId } from './link-resolution/work-id.js';
import { access, mapBilibili, mapDouyin, mapNote, object, string } from './link-resolution/normalize.js';

const endpoints = {
  xiaohongshu:{ path:justOnePaths.xiaohongshu, key:'noteId' },
  bilibili:{ path:justOnePaths.bilibili, key:'bvid' },
  douyin:{ path:justOnePaths.douyin, key:'videoId' },
};

export class JustOneApiAdapter implements LinkProvider {
  private readonly http: ServiceHttpClient;
  constructor(private readonly token?: string, private readonly fetchImpl: typeof fetch = fetch, private readonly record?: RecordCall) {
    this.http = new ServiceHttpClient({ publicEndpoint: true, fetchImpl});
  }
  private async get(path: string, params: Record<string,string>, signal: AbortSignal) {
    if (!this.token) throw new LinkError('LINK_PROVIDER_UNAVAILABLE');
    const url = new URL('/api/' + path, 'https://api.justoneapi.com');
    url.searchParams.set('token',this.token);
    for (const [key,value] of Object.entries(params)) url.searchParams.set(key,value);
    const started=performance.now();
    try {
      return await this.http.request(url,{signal},{timeoutMs:60_000},async response => {
        if (!response.ok) throw new LinkError('LINK_PROVIDER_UNAVAILABLE');
        const body = object(await readJsonResponse(response,4 * 1024 * 1024));
        if (body.code !== 0) throw new LinkError('LINK_PROVIDER_UNAVAILABLE');
        this.record?.(url.pathname,'success',performance.now()-started);
        return body.data;
      });
    } catch (error) {
      if (!signal.aborted) this.record?.(url.pathname,'failed',performance.now()-started);
      if (signal.aborted || error instanceof Error && error.name === 'TimeoutError') throw new LinkError('LINK_EXTRACTION_TIMEOUT');
      throw new LinkError('LINK_PROVIDER_UNAVAILABLE');
    }
  }

  private async workId(platform: keyof typeof endpoints, original: string, signal: AbortSignal) {
    const local = await localWorkId(platform, original, signal, this.fetchImpl);
    if (local) return local;
    signal.throwIfAborted();
    const result = object(await this.get(transferPath(platform),{shareUrl:original},signal));
    const target = string(result.redirect_url);
    const url = URL.parse(target);
    const id = url && redirectWorkId(platform,url);
    if (!id) throw new LinkError('LINK_ACCESS_UNKNOWN');
    return id;
  }

  async resolve(platform: Platform, original: string, signal: AbortSignal) {
    if (platform === 'wechat_channels') {
      const info = object(await this.get(justOnePaths.wechat_channels,{feedInfo:original},signal));
      access(info);
      const objectId = string(info.object_id);
      if (!objectId.trim()) throw new LinkError('LINK_ACCESS_UNKNOWN');
      const objectNonceId = string(info.object_nonce_id);
      signal.throwIfAborted();
      const download = object(await this.get(justOnePaths.channelDownload,{
        objectId, ...(objectNonceId && {objectNonceId}),
      },signal));
      access(download);
      if (download.object_id != null && download.object_id !== objectId) throw new LinkError('LINK_ACCESS_UNKNOWN');
      const title = string(info.title).trim() || string(download.title).trim() || '微信视频号视频';
      return {title,nodes:[{kind:'media' as const,format:'video' as const,id:objectId,url:string(download.download_url)}]};
    }
    if (platform === 'wechat') {
      const article = object(await this.get(justOnePaths.wechat,{articleUrl:original},signal));
      access(article);
      if (!string(article.html).trim()) throw new LinkError('LINK_ACCESS_UNKNOWN');
      return {title:string(article.title),nodes:articleNodes(string(article.html))};
    }
    if (platform === 'huahuo' || platform === 'xiaoyuzhou') throw new LinkError('LINK_SOURCE_UNAVAILABLE');
    if (!this.token) throw new LinkError('LINK_PROVIDER_UNAVAILABLE');
    const endpoint = endpoints[platform];
    const id = await this.workId(platform,original,signal);
    const data = await this.get(endpoint.path, {[endpoint.key]:id}, signal);
    if (platform === 'bilibili') return mapBilibili(data,id);
    if (platform === 'douyin') return mapDouyin(data,id);
    return mapNote(data,id,() => this.get(justOnePaths.noteVideo,{noteId:id},signal));
  }
}
