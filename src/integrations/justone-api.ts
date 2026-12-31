import { linkRequest } from './link-resolution/request.js';
import type { ProviderClient } from './data-providers/request.js';
import { LinkError, type LinkProvider, type Platform } from '../lib/link-extraction/index.js';
import { articleNodes } from '../lib/link-extraction/wechat.js';
import { justOnePaths, transferPath, type RecordCall } from './data-providers/catalog.js';
import { localWorkId, redirectWorkId } from './platform-content/work-id.js';
import { access, mapBilibili, mapDouyin, mapNote, object, string } from './platform-content/normalize.js';

const endpoints = {
  xiaohongshu:{ path:justOnePaths.xiaohongshu, key:'noteId' },
  bilibili:{ path:justOnePaths.bilibili, key:'bvid' },
  douyin:{ path:justOnePaths.douyin, key:'videoId' },
};

export class JustOneApiAdapter implements LinkProvider {
  private readonly call;
  constructor(private readonly client:ProviderClient<'justone'>,record?:RecordCall) {
    this.call=linkRequest(client,record);
  }
  private get(path:string,params:Record<string,string>,signal:AbortSignal) {
    return this.call('/api/'+path,params,{signal,timeoutMs:60_000},({response,body})=>{
      if (!response.ok || body.code!==0) throw new LinkError('LINK_PROVIDER_UNAVAILABLE');
      return body.data;
    });
  }

  private async workId(platform: keyof typeof endpoints, original: string, signal: AbortSignal) {
    const local = await localWorkId(platform, original, signal, this.client.fetchImpl);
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
    if (!this.client.configured) throw new LinkError('LINK_PROVIDER_UNAVAILABLE');
    const endpoint = endpoints[platform];
    const id = await this.workId(platform,original,signal);
    const data = await this.get(endpoint.path, {[endpoint.key]:id}, signal);
    if (platform === 'bilibili') return mapBilibili(data,id);
    if (platform === 'douyin') return mapDouyin(data,id);
    return mapNote(data,id,() => this.get(justOnePaths.noteVideo,{noteId:id},signal));
  }
}
