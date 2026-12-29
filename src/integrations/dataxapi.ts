import { createHash, randomUUID } from 'node:crypto';
import { identifyPlatform, isPlatformShortHost, LinkError, LinkTranscriptPending, plainText, mediaUrl,
  type LinkProvider, type LinkResolutionRun, type LinkTranscriptState, type Platform, type ResolvedLink } from '../lib/link-extraction/index.js';
import { readJsonResponse, ServiceHttpClient } from './http-client.js';
import { dataXPaths, sources, type RecordCall } from './data-providers/catalog.js';
import { access, gallery, list, mapBilibili, object, string } from './link-resolution/normalize.js';
import { localWorkId } from './link-resolution/work-id.js';

type Result = Omit<ResolvedLink,'platform'>;
type Item = Record<string,unknown>;
const invalid = () => new LinkError('LINK_ACCESS_UNKNOWN');
const maxBytes = 4 * 1024 * 1024;
const text = (value:unknown) => string(value).trim();

function checkAccess(item: Item) {
  access(item);
  access(object(item.ext));
  if (item.is_preview_play || item.paywall || item.is_trial || item.truncated) throw invalid();
}

function article(item: Item): Result {
  const ext = object(item.ext);
  const kind = text(ext.content_type) || item.type;
  if (!['article','images','text','repost'].includes(string(kind)) || ['video','audio'].includes(string(item.type))) {
    throw new LinkError('LINK_MEDIA_URL_UNAVAILABLE');
  }
  const markdown = text(ext.markdown);
  const value = markdown || plainText(text(item.text));
  if (!value || !text(item.title) || (kind === 'images' && !markdown.includes('!['))) throw invalid();
  if (/<mp-pay-preview\b|js_pay_preview/iu.test(value)) throw new LinkError('LINK_PAID_CONTENT');
  if (/<(?:script|iframe|video|audio|mp-video)\b/iu.test(value)) throw invalid();
  return {title:text(item.title),nodes:[{kind:'markdown',value}]};
}

function note(platform:'douyin'|'xiaohongshu', item:Item): Result {
  const body = text(item.text);
  const title = text(item.title) || body || sources[platform]+'图文';
  if (item.type==='text' && body) return {title,nodes:[{kind:'markdown',value:plainText(body)}]};
  if (item.type!=='image') throw invalid();
  const images = list(item.images);
  const variants = list(object(item.ext).images_jpeg);
  const urls = variants.length && (!images.length || variants.length===images.length) ? variants : images;
  return {title,nodes:gallery(body,urls.map(string))};
}

function video(platform:'douyin'|'xiaohongshu',item:Item):Result {
  const url = mediaUrl(object(item.ext).video_url);
  if (!url) throw new LinkError('LINK_MEDIA_URL_UNAVAILABLE');
  return {title:text(item.title)||text(item.text)||sources[platform]+'视频',
    nodes:[{kind:'media',format:'video',id:text(item.id),url}]};
}

function validateTranscript(item:Item):Result {
  const post = object(item.post);
  checkAccess(post);
  const id = text(item.post_id);
  if (!id || (post.id && post.id!==id)) throw invalid();
  const body = text(item.text);
  if (item.status!=='done' || !body) throw invalid();
  const segments = list(item.segments);
  if (segments.length) {
    const joined = segments.map(s=>text(object(s).text)).join('');
    if (joined.replace(/\s/gu,'')!==body.replace(/\s/gu,'')) throw invalid();
  }
  return {title:text(post.title)||text(post.text)||text(item.title)||'微信视频号视频',
    nodes:[{kind:'transcript',value:body}]};
}

export class DataXApiAdapter implements LinkProvider {
  private readonly http: ServiceHttpClient;
  constructor(private readonly key?:string, private readonly fetchImpl:typeof fetch=fetch, private readonly record?:RecordCall) {
    this.http = new ServiceHttpClient({ publicEndpoint: true, fetchImpl,dependency:'dataxapi'});
  }

  private async request<T>(path:string, params:{url:string}|{id:string}|{job:string}, signal:AbortSignal,
    taskId:string, poll:number, maxPrice:number, parse:(item:Item)=>T) {
    signal.throwIfAborted();
    const url = new URL(path,'https://api.dataxapi.com');
    url.search = new URLSearchParams({...params,view:'full'}).toString();
    const idempotency = createHash('sha256').update(JSON.stringify([taskId,path,params,poll])).digest('hex');
    const started=performance.now();
    try {
      const result = await this.http.request(url,{signal,headers:{
        authorization:'Bearer '+this.key,'Idempotency-Key':idempotency,'X-Max-Price':maxPrice.toFixed(4),
      }},{timeoutMs:55_000},async response=>{
        const body = object(await readJsonResponse(response,maxBytes));
        if (response.status===404 && body.code==='not_found') {
          throw new LinkError(body.reason==='private_or_deleted'?'LINK_PRIVATE':'LINK_DELETED');
        }
        if (response.status===400 && ['invalid_params','request_not_served','max_price_exceeded'].includes(string(body.code))) {
          throw invalid();
        }
        if (!response.ok || body.code!=='ok') throw new LinkError('LINK_PROVIDER_UNAVAILABLE');
        const meta = object(body.meta);
        if (meta.result_status!=='complete') throw invalid();
        const item = object(object(body.data).item);
        checkAccess(item);
        return parse(item);
      });
      this.record?.(path,'success',performance.now()-started);
      return result;
    } catch(error) {
      signal.throwIfAborted();
      this.record?.(path,error instanceof LinkError && error.code!=='LINK_PROVIDER_UNAVAILABLE' ? 'restricted' : 'failed',performance.now()-started);
      if (error instanceof LinkError) throw error;
      throw new LinkError(error instanceof Error && error.name==='TimeoutError'?'LINK_EXTRACTION_TIMEOUT':'LINK_PROVIDER_UNAVAILABLE');
    }
  }

  // DataXAPI reports only the first CID and omits Bilibili's pay flags. Check the
  // public page directory before buying a media URL, then verify its CID too.
  private async checkSinglePart(id:string, signal:AbortSignal) {
    const url = new URL('https://api.bilibili.com/x/web-interface/view');
    url.searchParams.set('bvid',id);
    try {
      return await new ServiceHttpClient({ publicEndpoint: true, fetchImpl:this.fetchImpl}).request(url,
        {signal,headers:{referer:'https://www.bilibili.com/','user-agent':'Mozilla/5.0'}},{timeoutMs:8000},async response=>{
          if (!response.ok) throw new LinkError('LINK_PROVIDER_UNAVAILABLE');
          const body = object(await readJsonResponse(response,maxBytes));
          if (body.code!==0) throw invalid();
          const work = mapBilibili({videoData:body.data},id);
          if (work.nodes.length!==1) throw new LinkError('LINK_PART_MEDIA_UNAVAILABLE');
          return {title:work.title,part:work.nodes[0]!};
        });
    } catch(error) {
      signal.throwIfAborted();
      if (error instanceof LinkError) throw error;
      throw new LinkError('LINK_PROVIDER_UNAVAILABLE');
    }
  }

  private async channel(original:string, signal:AbortSignal, taskId:string, run?:LinkResolutionRun) {
    const state:LinkTranscriptState = run?.transcript ??
      {provider:'dataxapi',platform:'wechat_channels',poll:0,started:Date.now()};
    if (state.poll>=240 || Date.now()-state.started>=23*3600_000) throw new LinkError('LINK_EXTRACTION_TIMEOUT');
    if (!run?.transcript) await run?.admit(state);
    const params = state.job ? {job:state.job} : {url:original};
    // Only Channels uses paid transcription. Limit the job to the published two-hour maximum.
    const maxPrice = 0.02 + 120 * 0.0038;
    const result = await this.request(dataXPaths.wechat_channels,params,signal,taskId,state.poll,maxPrice,item=>{
      if (item.status!=='processing') return validateTranscript(item);
      const job = text(item.job);
      if (!job || job.length>1024 || (state.job && job!==state.job)) throw invalid();
      const seconds = Number(item.retry_after_seconds);
      const delay = Number.isFinite(seconds) && seconds>0 ? Math.max(1,seconds) : 10;
      if (delay>3600) throw invalid();
      return new LinkTranscriptPending({...state,job,poll:state.poll+1},Math.ceil(delay*1000));
    });
    if (result instanceof LinkTranscriptPending) throw result;
    return result;
  }

  async resolve(platform:Platform, original:string, signal:AbortSignal, partIndex?:number, run?:LinkResolutionRun):Promise<Result> {
    if (platform==='huahuo'||platform==='xiaoyuzhou') throw new LinkError('LINK_SOURCE_UNAVAILABLE');
    signal.throwIfAborted();
    if (identifyPlatform(original)!==platform) throw new LinkError('LINK_UNSUPPORTED');
    if (!this.key?.trim()) throw new LinkError('LINK_PROVIDER_UNAVAILABLE');
    const taskId = run?.taskId ?? randomUUID();
    if (run?.transcript && platform!==run.transcript.platform) throw invalid();
    if (platform==='wechat') return this.request(dataXPaths.wechat,{url:original},signal,taskId,0,0.02,article);
    const url = new URL(original);
    if (platform==='wechat_channels') {
      if (url.hostname!=='weixin.qq.com') throw new LinkError('LINK_UNSUPPORTED');
      return this.channel(original,signal,taskId,run);
    }
    if (platform==='bilibili' && (partIndex || url.searchParams.getAll('p').some(p=>p!=='1'))) {
      throw new LinkError('LINK_PART_MEDIA_UNAVAILABLE');
    }
    const id = await localWorkId(platform,original,signal,this.fetchImpl);
    if (platform==='bilibili') {
      if (!id) throw invalid();
      const {title,part} = await this.checkSinglePart(id,signal);
      return this.request(dataXPaths.bilibili,{id},signal,taskId,0,0.002,item=>{
        if (item.post_id!==id || item.type!=='video') throw invalid();
        const tracks = list(item.files).map(object).filter(f=>f.kind==='audio' &&
          (!f.codec || /^(aac|mp4a)/iu.test(string(f.codec))));
        tracks.sort((a,b)=>Number(a.bitrate)-Number(b.bitrate));
        const sources = tracks.map(track=>{
          const urls = [track.url,...list(track.backup_urls)].map(mediaUrl).filter((v):v is string=>
            !!v && new URL(v).pathname.split(/\D+/u).includes(part.id));
          return {urls};
        }).filter(group=>group.urls.length);
        if (!sources.length) throw new LinkError('LINK_MEDIA_URL_UNAVAILABLE');
        return {title,nodes:[{...part,url:sources[0]!.urls[0],sources}]};
      });
    }
    if (!id && !isPlatformShortHost(platform,url.hostname)) throw invalid();
    const params = id && (url.hostname==='xhslink.cn' || url.pathname.startsWith('/slides/')) ? {id} : {url:original};
    const directVideo = platform==='xiaohongshu' && url.searchParams.get('type')==='video';
    const result = await this.request(directVideo?dataXPaths.noteVideo:dataXPaths[platform],
      params,signal,taskId,0,platform==='douyin'?0.002:0.02,item=>{
        const actual = text(item.id);
        if (id && id!==actual || !(platform==='douyin'?/^\d+$/u:/^[a-f\d]{24}$/iu).test(actual)) throw invalid();
        if (item.type!=='video') return note(platform,item);
        if (platform==='xiaohongshu' && !directVideo && !object(item.ext).video_url) return actual;
        return video(platform,item);
      });
    if (typeof result!=='string') return result;
    return this.request(dataXPaths.noteVideo,params,signal,taskId,0,0.02,item=>{
      if (item.id!==result || item.type!=='video') throw invalid();
      return video('xiaohongshu',item);
    });
  }
}
