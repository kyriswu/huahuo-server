import { describe, expect, it, vi } from 'vitest';
import type { LookupAddress } from 'node:dns';
import { ProxyAgent, getGlobalDispatcher } from 'undici';
import { isAllowedLink, probeLink } from '../../src/modules/external-links/probe.js';
import { createLinkProbe } from '../../src/modules/external-links/transport.js';
import type { LinkTarget } from '../../src/modules/external-links/types.js';

const lookup = vi.hoisted(() => vi.fn<(
  host:string, options:unknown, done:(error:Error|null, answers:LookupAddress[])=>void
) => void>((_host, _options, callback) => callback(null, [
    {address:'::ffff:127.0.0.1',family:6}, {address:'10.4.5.6',family:4},
  ])));
vi.mock('node:dns',async importOriginal => ({
  ...await importOriginal<typeof import('node:dns')>(), lookup,
}));
const allowOnce = () => lookup.mockImplementationOnce((_host,_opts,done) =>
  done(null,[{address:'93.184.216.34',family:4}]));
const cluster = {
  KUBERNETES_SERVICE_HOST:'10.0.0.1', HTTPS_PROXY:'http://proxy.example:3128',
  NODE_USE_ENV_PROXY:'1', NO_PROXY:'localhost,127.0.0.1,.svc',
};

const noteId = '6b320b97000000000f03096c';
const xhs: LinkTarget = {platform:'xiaohongshu',itemId:noteId,sourceUrl:'https://xhslink.com/o/abc',scope:'public'};
const bili: LinkTarget = {platform:'bilibili',itemId:'BV123',sourceUrl:'https://b23.tv/abc',scope:'public'};
const signal = () => new AbortController().signal;
const redirect = (location:string,status=302) => new Response(null,{status,headers:{location}});
const state = (data:unknown) => new Response('<script>window.__INITIAL_STATE__='+JSON.stringify(data)+';(function(){})()</script>');
const check = (target:LinkTarget,...responses:Response[]) => {
  const request = vi.fn<typeof fetch>();
  for (const response of responses) request.mockResolvedValueOnce(response);
  return probeLink(target,target.sourceUrl,signal(),request);
};

describe('external link transport and expiration evidence',()=>{
  it('checks the platform, host and work path before each hop and never forwards credentials',async()=>{
    for (const url of [
      'http://xhslink.com/o/abc','https://xhslink.com:8443/abc','https://user@xhslink.com/abc',
      'https://xhslink.com.evil.invalid/abc','https://www.xiaohongshu.com/api/private',
      'https://www.douyin.com/video/999','https://127.0.0.1/abc',
    ]) {
      expect(isAllowedLink(xhs.platform,url)).toBe(false);
      const request = vi.fn<typeof fetch>().mockResolvedValueOnce(redirect(url));
      expect(await probeLink(xhs,xhs.sourceUrl,signal(),request)).toEqual({status:'unavailable'});
      expect(request).toHaveBeenCalledTimes(1);
      const options = request.mock.calls[0]![1];
      expect(options).toMatchObject({method:'GET',redirect:'manual',credentials:'omit'});
      expect(Object.keys(options!.headers!)).toEqual(['user-agent','accept','accept-language']);
    }
  });

  it('blocks private and mapped loopback DNS addresses at connection time',async()=>{
    const pages=createLinkProbe({});
    try {
      expect(pages.transport).toBe('direct');
      expect(await pages.probe(xhs,xhs.sourceUrl,signal())).toEqual({status:'unavailable'});
      expect(lookup).toHaveBeenCalledWith('xhslink.com',{all:true},expect.any(Function));
    } finally { await pages.close(); }
  });

  it('uses the same scoped CONNECT agent for the short link and its destination',async()=>{
    const global=getGlobalDispatcher();
    const url='https://www.xiaohongshu.com/discovery/item/'+noteId;
    const send=vi.fn<typeof fetch>().mockResolvedValueOnce(redirect(url))
      .mockResolvedValueOnce(state({noteData:{data:{noteData:{noteId,desc:'original'}}}}));
    const pages=createLinkProbe(cluster,send);
    allowOnce(); allowOnce();
    try {
      expect(pages.transport).toBe('proxy');
      expect(await pages.probe(xhs,xhs.sourceUrl,signal())).toEqual({status:'available',itemId:noteId});
      expect(send).toHaveBeenCalledTimes(2);
      const [first,second]=send.mock.calls.map(([,options])=>Reflect.get(options!,'dispatcher'));
      expect(first).toBeInstanceOf(ProxyAgent);
      expect(first).toBe(second);
      expect(getGlobalDispatcher()).toBe(global);
    } finally { await pages.close(); }
  });

  it('rejects private DNS on a redirected host and never retries a failed proxy directly',async()=>{
    const send=vi.fn<typeof fetch>().mockResolvedValueOnce(redirect('https://www.xiaohongshu.com/explore/'+noteId))
      .mockRejectedValueOnce(new Error('proxy unavailable'));
    const pages=createLinkProbe(cluster,send);
    try {
      allowOnce();
      expect(await pages.probe(xhs,xhs.sourceUrl,signal())).toEqual({status:'unavailable'});
      expect(lookup).toHaveBeenLastCalledWith('www.xiaohongshu.com',{all:true},expect.any(Function));
      expect(send).toHaveBeenCalledTimes(1);
      allowOnce();
      expect(await pages.probe(xhs,xhs.sourceUrl,signal())).toEqual({status:'unavailable'});
      expect(send).toHaveBeenCalledTimes(2);
    } finally { await pages.close(); }
  });

  it('cancels an outstanding destination check within the page deadline',async()=>{
    const send=vi.fn<typeof fetch>(), pages=createLinkProbe(cluster,send);
    const controller=new AbortController();
    lookup.mockImplementationOnce(()=>{});
    try {
      const result=pages.probe(xhs,xhs.sourceUrl,controller.signal);
      controller.abort();
      await expect(result).rejects.toThrow();
      expect(send).not.toHaveBeenCalled();
    } finally { await pages.close(); }
  });

  it('requires a known work and two matching first-hop responses',async()=>{
    const home = () => redirect('http://www.xiaohongshu.com/',307);
    const missing = () => Response.json({code:-404});
    expect(await check(xhs,home(),home())).toEqual({status:'expired'});
    expect(await check({...xhs,itemId:undefined},home(),home())).toEqual({status:'unavailable'});
    expect(await check(xhs,home(),new Response('gate'))).toEqual({status:'unavailable'});
    expect(await check(xhs,redirect('https://www.xiaohongshu.com/'))).toEqual({status:'unavailable'});
    expect(await check(bili,missing(),missing())).toEqual({status:'expired'});
    expect(await check(bili,missing(),Response.json({code:0}))).toEqual({status:'unavailable'});
    expect(await check(bili,redirect('https://m.bilibili.com/video/BV123'),missing())).toEqual({status:'unavailable'});
    expect(await check(bili,Response.json({code:-404},{status:404}))).toEqual({status:'unavailable'});
  });

  it('stops on network errors, size limits, redirect loops and cancellation',async()=>{
    expect(await check(xhs)).toEqual({status:'unavailable'});
    expect(await check(bili,new Response(' '.repeat(8500)+'{"code":-404}'))).toEqual({status:'unavailable'});
    const request = vi.fn<typeof fetch>().mockImplementation(async()=>redirect(xhs.sourceUrl));
    expect(await probeLink(xhs,xhs.sourceUrl,signal(),request)).toEqual({status:'unavailable'});
    expect(request).toHaveBeenCalledTimes(6);
    await expect(probeLink(xhs,xhs.sourceUrl,AbortSignal.abort(),request)).rejects.toThrow();
    expect(request).toHaveBeenCalledTimes(6);
  });
});

describe('mobile primary page data',()=>{
  it('binds XHS noteData to the redirected path and the known work, ignoring unrelated content',async()=>{
    const url = 'https://www.xiaohongshu.com/discovery/item/'+noteId+'?xsec_token=example';
    const body = () => new Response('<script>window.__INITIAL_STATE__={"optional":undefined,"noteData":{"hasError":false,"data":{"noteData":{"noteId":"'+noteId+'","imageList":[{"url":"test"}]}}}}</script>');
    expect(await check({...xhs,itemId:undefined},redirect(url),body())).toEqual({status:'available',itemId:noteId,verifiedUrl:url});
    expect(await check({...xhs,itemId:'a'.repeat(24)},redirect(url),body())).toEqual({status:'unavailable'});
    expect(await check(xhs,redirect(url),state({related:[{noteId,desc:'推荐笔记'}]}))).toEqual({status:'unavailable'});
    expect(await check(xhs,redirect(url),new Response('300031 仅支持在 App 内查看'))).toEqual({status:'unavailable'});
  });

  it('reads only the Douyin page item, requiring its own media',async()=>{
    const id = '7721651154601446694';
    const target:LinkTarget = {platform:'douyin',sourceUrl:'https://www.iesdouyin.com/share/video/'+id+'/',itemId:id,scope:'public'};
    const page = (items:unknown[]) => new Response('<script>window._ROUTER_DATA = '+JSON.stringify({
      loaderData:{'video_(id)/page':{videoInfoRes:{item_list:items}}},
    })+'</script>');
    expect(await check(target,page([{aweme_id:id,video:{play_addr:{url_list:['media']}}}]))).toEqual({status:'available',itemId:id});
    for (const items of [[],[{aweme_id:id}],[{aweme_id:'123',images:[1]}]]) {
      expect(await check(target,page(items))).toEqual({status:'unavailable'});
    }
  });

  it('rejects dropped Bilibili page numbers, missing CIDs and paid previews',async()=>{
    const target = {...bili,partId:'2'};
    const url = 'https://m.bilibili.com/video/BV123';
    const page = (cid=99,pay=0) => state({video:{p:2,error:0,viewInfo:{
      bvid:'BV123',aid:1234,state:0,rights:{pay},videos:2,pages:[{page:1,cid:98},{page:2,cid}],
    }}});
    expect(await check(target,redirect(url+'?p=2'),page())).toEqual({status:'available',itemId:'BV123',verifiedUrl:url+'?p=2'});
    expect(await check({...bili,itemId:undefined},redirect(url+'?p=2'),page())).toEqual({status:'available',itemId:'BV123',partId:'2',verifiedUrl:url+'?p=2'});
    expect(await check({...bili,itemId:undefined},redirect(url+'?p=3'),page())).toEqual({status:'unavailable'});
    expect(await check({...target,itemId:'1234'},redirect(url+'?p=2'),page())).toEqual({status:'available',itemId:'1234',verifiedUrl:url+'?p=2'});
    const request=vi.fn<typeof fetch>().mockResolvedValueOnce(redirect('https://www.bilibili.com/video/BV123?p=2'))
      .mockResolvedValueOnce(page());
    expect(await probeLink(target,target.sourceUrl,signal(),request)).toMatchObject({verifiedUrl:url+'?p=2'});
    expect(String(request.mock.calls[1]![0])).toBe(url+'?p=2');
    expect(await check(target,redirect(url),page())).toEqual({status:'unavailable'});
    expect(await check(target,redirect(url+'?p=2'),page(0))).toEqual({status:'unavailable'});
    expect(await check(target,redirect(url+'?p=2'),page(99,1))).toEqual({status:'unavailable'});
  });

  it('extracts article identity only from a trusted WeChat original with a non-empty body',async()=>{
    const target:LinkTarget = {platform:'wechat',sourceUrl:'https://mp.weixin.qq.com/s/example',scope:'asset:1'};
    const article = (content:string) => new Response('<script>var biz = "abc=="; var mid="123"; var idx="2";</script><div id="js_content">'+content+'</div>');
    expect(await check(target,article('正文'))).toEqual({status:'available',itemId:'abc==_123_2'});
    expect(await check({...target,itemId:'abc==_123_1'},article('正文'))).toEqual({status:'unavailable'});
    expect(await check(target,article(''))).toEqual({status:'unavailable'});
    expect(await check(target,article('<mp-pay-preview>试读</mp-pay-preview>'))).toEqual({status:'unavailable'});
    expect(await probeLink(target,target.sourceUrl+'2',signal(),vi.fn().mockResolvedValue(article('正文')))).toEqual({status:'unavailable'});
  });

  it('does not treat a Channels shortcode or viewer shell as verified content',async()=>{
    const target:LinkTarget = {platform:'wechat_channels',sourceUrl:'https://weixin.qq.com/sph/abc',scope:'asset:1'};
    const shell = 'https://channels.weixin.qq.com/finder-preview/pages/sph?id=abc';
    expect(await check(target,redirect(shell),new Response('<title>视频号</title>'))).toEqual({status:'unavailable'});
  });
});
