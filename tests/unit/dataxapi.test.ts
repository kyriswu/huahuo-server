import { describe, expect, it, vi } from 'vitest';
import { loadConfig } from '../../src/config/config.js';
import { candidates, endpoints, sourceIds } from '../../src/integrations/data-providers/catalog.js';
import { configuredProviders } from '../../src/integrations/data-providers/credentials.js';
import { createLinkExtractor } from '../../src/integrations/link-resolution/index.js';
import { LinkTranscriptPending, type LinkResolutionRun } from '../../src/lib/link-extraction/index.js';
import { env } from '../helpers.js';

const providers = {douyin:'dataxapi',xiaohongshu:'dataxapi',bilibili:'dataxapi',
  wechat:'dataxapi',wechat_channels:'dataxapi'} as const;
const channel = 'https://weixin.qq.com/sph/abc';
const article = 'https://mp.weixin.qq.com/s/abc';
const id = '697c0eee000000000a03c308';
const note = 'https://www.xiaohongshu.com/explore/'+id;
const bv = 'https://www.bilibili.com/video/BV123';
const signal = () => AbortSignal.timeout(2000);
const video = 'https://cdn.example/video.mp4';
const done = {post_id:'18446744073709551610',status:'done',post:{text:'天空'},text:'向上看',segments:[{text:'向上看'}]};
const ok = (item:unknown) => Response.json({code:'ok',meta:{result_status:'complete'},data:{item}});
function fixture(...responses:Response[]) {
  const fetchImpl=vi.fn<typeof fetch>(async ()=>{
    const response=responses.shift();
    if (!response) throw Error('UNEXPECTED_REQUEST');
    return response;
  });
  const record=vi.fn();
  const extractor=createLinkExtractor({linkProviders:providers,dataXApiKey:'fixture',justOneApiToken:'other'},record,fetchImpl);
  const url=(n=0)=>new URL(String(fetchImpl.mock.calls[n]![0]));
  const headers=(n=0)=>new Headers(fetchImpl.mock.calls[n]![1]?.headers);
  return {extractor,fetchImpl,record,url,headers};
}

describe('DataXAPI manual link provider',()=>{
  it('advertises only configured Worker keys, and lists only one transcript endpoint',()=>{
    const values={...env,DATAXAPI_KEY:'  fixture  '};
    expect(configuredProviders(loadConfig('worker',values))).toEqual(['dataxapi']);
    expect(configuredProviders(loadConfig('worker',{...values,DATAXAPI_KEY:'  '}))).toEqual([]);
    expect(loadConfig('api-server',values).dataXApiKey).toBeUndefined();
    expect(loadConfig('admin',values).dataXApiKey).toBeUndefined();
    for(const source of sourceIds)expect(candidates(source)).toContain('dataxapi');
    expect(endpoints.filter(e=>e.provider==='dataxapi'&&e.path.includes('/transcript/')).map(e=>e.source))
      .toEqual(['wechat_channels']);
  });
  it('preserves WeChat markdown and rejects media-only or partial articles',async()=>{
    const markdown='# 标题\n\n正文\n\n![图](https://mmbiz.qpic.cn/image.png)';
    const {extractor,url,headers,fetchImpl}=fixture(
      ok({type:'article',title:'标题',text:'正文',ext:{content_type:'article',markdown}}),
      ok({type:'article',title:'视频',text:'描述',ext:{content_type:'video'}}),
      ok({type:'article',title:'试读',text:'部分',is_partial:true}));
    await expect(extractor.extract(article,signal())).resolves.toMatchObject({markdown,contentType:'article'});
    expect(url().origin+url().pathname).toBe('https://api.dataxapi.com/v1/wechat_mp/articles/get');
    expect(url().searchParams.get('view')).toBe('full');
    expect(url().href).not.toContain('fixture');
    expect(headers().get('authorization')).toBe('Bearer fixture');
    expect(fetchImpl.mock.calls[0]![1]?.redirect).toBe('error');
    await expect(extractor.extract(article,signal())).rejects.toMatchObject({code:'LINK_MEDIA_URL_UNAVAILABLE'});
    await expect(extractor.extract(article,signal())).rejects.toMatchObject({code:'LINK_ACCESS_UNKNOWN'});
  });
  it('uses a single Channels transcript, escapes markup and keeps video type',async()=>{
    const {extractor,fetchImpl,url}=fixture(ok({...done,text:'<hi>',segments:[{text:'<hi>'}]}));
    await expect(extractor.extract(channel,signal())).resolves.toEqual({
      platform:'wechat_channels',title:'天空',markdown:'&lt;hi&gt;',contentType:'video',
    });
    expect(fetchImpl).toHaveBeenCalledTimes(1);
    expect(url().pathname).toBe('/v1/wechat_channels/videos/transcript/get');
  });
  it('reuses a submission key on retry, then polls the job with a distinct key and no URL',async()=>{
    const {extractor,headers,url}=fixture(new Response(null,{status:503}),
      ok({status:'processing',job:'job-1',retry_after_seconds:5}),ok(done));
    const run:LinkResolutionRun={taskId:'fixture-job',admit:vi.fn(async state=>{run.transcript=state;})};
    await expect(extractor.extract(channel,signal(),run)).rejects.toMatchObject({code:'LINK_PROVIDER_UNAVAILABLE'});
    const pending=await extractor.extract(channel,signal(),run).catch((e:unknown)=>e);
    if (!(pending instanceof LinkTranscriptPending)) throw Error('EXPECTED_PENDING');
    expect(pending.delayMs).toBe(5000);
    expect(run.admit).toHaveBeenCalledTimes(1);
    run.transcript=pending.state;
    await expect(extractor.extract(channel,signal(),run)).resolves.toMatchObject({markdown:'向上看'});
    expect(headers(0).get('idempotency-key')).toBe(headers(1).get('idempotency-key'));
    expect(headers(1).get('idempotency-key')).not.toBe(headers(2).get('idempotency-key'));
    expect(url(2).searchParams.get('job')).toBe('job-1');
    expect(url(2).searchParams.has('url')).toBe(false);
  });
  it.each([ok({...done,text:''}),ok({...done,text:'错稿'}),ok({status:'processing'}),
    Response.json({code:'ok',meta:{result_status:'partial'},data:{item:done}})])('rejects incomplete Channels responses',async response=>{
    const {extractor,record}=fixture(response);
    await expect(extractor.extract(channel,signal())).rejects.toMatchObject({code:'LINK_ACCESS_UNKNOWN'});
    expect(record).toHaveBeenCalledWith('/v1/wechat_channels/videos/transcript/get','restricted',expect.any(Number));
  });
  it('does not call on unsupported previews, cancellation or missing credentials',async()=>{
    const {extractor,fetchImpl}=fixture();
    await expect(extractor.extract('https://channels.weixin.qq.com/web/pages/feed?id=x',signal())).rejects.toMatchObject({code:'LINK_UNSUPPORTED'});
    await expect(extractor.extract(channel,AbortSignal.abort())).rejects.toMatchObject({name:'AbortError'});
    const empty=createLinkExtractor({linkProviders:providers,justOneApiToken:'fixture'},undefined,fetchImpl);
    await expect(empty.extract(channel,signal())).rejects.toMatchObject({code:'LINK_PROVIDER_UNAVAILABLE'});
    expect(fetchImpl).not.toHaveBeenCalled();
  });
  it('keeps all ordered Douyin photos and rejects a different returned ID',async()=>{
    const input='https://www.douyin.com/note/123';
    const {extractor}=fixture(ok({id:'123',text:'图集',type:'image',images:['https://i/a','https://i/b'],ext:{images_jpeg:['https://i/a']}}),
      ok({id:'456',type:'video',ext:{video_url:video}}));
    expect((await extractor.extract(input,signal())).markdown).toMatch(/图集[\s\S]*https:\/\/i\/a[\s\S]*https:\/\/i\/b/u);
    await expect(extractor.resolve(input,signal())).rejects.toMatchObject({code:'LINK_ACCESS_UNKNOWN'});
  });
  it('handles a short XHS link without giving the redirect host the key',async()=>{
    const {extractor,url,headers}=fixture(Response.redirect(note),ok({id,type:'image',title:'图片',images:['https://i/a.jpg']}));
    const result=await extractor.extract('https://xhslink.cn/a/short',signal());
    expect(result.markdown).toContain('a.jpg');
    expect(headers(0).has('authorization')).toBe(false);
    expect(url(1).searchParams.get('id')).toBe(id);
  });
  it('only looks up XHS video details when needed, never using platform subtitles as a transcript',async()=>{
    const item={id,type:'video',title:'视频',ext:{video_url:video,srt:'外部字幕'}};
    const {extractor,url,fetchImpl}=fixture(ok({id,type:'video'}),ok(item),ok(item));
    await expect(extractor.resolve(note,signal())).resolves.toMatchObject({nodes:[{kind:'media',url:video}]});
    await expect(extractor.resolve(note+'?type=video',signal())).resolves.toMatchObject({nodes:[{kind:'media',url:video}]});
    expect([url(0).pathname,url(1).pathname,url(2).pathname]).toEqual([
      '/v1/xiaohongshu/notes/get','/v1/xiaohongshu/videos/get','/v1/xiaohongshu/videos/get',
    ]);
    expect(fetchImpl).toHaveBeenCalledTimes(3);
  });
  it('rejects multi-part, paid and mismatched Bilibili audio before import',async()=>{
    const work={bvid:'BV123',state:0,rights:{pay:0},title:'视频',videos:1,pages:[{page:1,cid:321}]};
    const view=(data:unknown)=>Response.json({code:0,data});
    const {extractor,headers,url,fetchImpl}=fixture(view({...work,videos:2,pages:[...work.pages,{page:2,cid:654}]}),
      view({...work,rights:{pay:1}}),view(work),ok({type:'video',post_id:'BV123',files:[{kind:'audio',url:'https://cdn.example/654/a'}]}));
    for(const [input,code] of [[bv+'?p=2','LINK_PART_MEDIA_UNAVAILABLE'],[bv,'LINK_PART_MEDIA_UNAVAILABLE'],[bv,'LINK_PAID_CONTENT'],
      [bv,'LINK_MEDIA_URL_UNAVAILABLE']] as const){
      await expect(extractor.resolve(input,signal())).rejects.toMatchObject({code});
    }
    expect(fetchImpl).toHaveBeenCalledTimes(4);
    for(const i of [0,1,2])expect(headers(i).has('authorization')).toBe(false);
    expect(url(3).pathname).toBe('/v1/bilibili/videos/media/get');
  });
});
