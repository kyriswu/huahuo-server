import { describe, expect, it, vi } from 'vitest';
import { createLinkExtractor } from '../../src/integrations/link-resolution/index.js';
import { ProviderStatus } from '../../src/integrations/data-providers/status.js';
import type { Dependencies } from '../../src/plugins/dependencies.js';

const signal = () => AbortSignal.timeout(2000);
const linkProviders = {douyin:'tikhub',xiaohongshu:'tikhub',bilibili:'tikhub',wechat:'tikhub',wechat_channels:'justone'} as const;
const id = '697c0eee000000000a03c308';
const note = 'https://www.xiaohongshu.com/explore/'+id;
const douyin = 'https://www.douyin.com/video/7372484719365098803';
const bili = 'https://www.bilibili.com/video/BV123';
const wechat = 'https://mp.weixin.qq.com/s/example';
const media = 'https://cdn.example/track.mp4?signed=1';
const video = {aweme_id:'7372484719365098803',aweme_type:0,desc:'短片',video:{play_addr:{url_list:[media]}}};
const view = {bvid:'BV123',state:0,rights:{pay:0},title:'分段',videos:2,pages:[{cid:22,page:2,part:'乙'},{cid:11,page:1,part:'甲'}]};
function fixture(...results: unknown[]) {
  const fetchImpl = vi.fn<typeof fetch>(async()=>{
    const data=results.shift();
    if(data instanceof Error)throw data;
    return data instanceof Response ? data : Response.json({code:200,data});
  });
  const extractor=createLinkExtractor({linkProviders,tikHubApiToken:'fixture',justOneApiToken:'other'},undefined,fetchImpl);
  return {extractor,fetchImpl,url:(index=0)=>new URL(String(fetchImpl.mock.calls[index]![0]))};
}

describe('TikHub protocol using synthetic responses',()=>{
  it('sends the exact long ID and Bearer only to the TikHub endpoint',async()=>{
    const {extractor,fetchImpl,url}=fixture({aweme_detail:video});
    const result=await extractor.resolve(douyin,signal());
    expect(result.nodes[0]).toMatchObject({id:video.aweme_id,url:media,format:'video'});
    expect(url().href).toBe('https://api.tikhub.io/api/v1/douyin/web/fetch_one_video?aweme_id=7372484719365098803&need_anchor_info=false');
    const init=fetchImpl.mock.calls[0]![1];
    expect(new Headers(init?.headers).get('authorization')).toBe('Bearer fixture');
    expect(init?.redirect).toBe('error');
  });
  it('prefers a complete gallery over playback and falls back to video for unusable images',async()=>{
    const image = 'https://img.example/photo.jpg';
    const {extractor}=fixture(
      {aweme_detail:{...video,images:[{url_list:[image]}]}},
      {aweme_detail:{...video,aweme_type:61,images:[{url_list:[]}]}}
    );
    expect((await extractor.extract(douyin,signal())).markdown).toContain(image);
    expect((await extractor.resolve(douyin,signal())).nodes[0]).toMatchObject({format:'video',url:media});
  });
  it('requests a gallery by share URL only if no ID was obtained locally',async()=>{
    const {extractor,fetchImpl,url}=fixture(new Response(null,{status:403}),
      {aweme_detail:{...video,aweme_type:68,images:[{url_list:['https://img.example/x.jpg']}]}} );
    const original='https://v.douyin.com/share/';
    const body=await extractor.extract(original,signal());
    expect(body.markdown).toContain('https://img.example/x.jpg');
    expect(fetchImpl.mock.calls[0]![1]).not.toHaveProperty('headers');
    expect(url(1).pathname).toBe('/api/v1/douyin/web/fetch_one_video_by_share_url');
    expect(url(1).searchParams.get('share_url')).toBe(original);
  });
  it.each([{filter_detail:{detail_msg:'deleted'}},{aweme_detail:{...video,aweme_id:'1'}},null])(
    'does not retry billable HTTP 200 without a matching public work',async data=>{
    const {extractor,fetchImpl}=fixture(data);
    await expect(extractor.resolve(douyin,signal())).rejects.toMatchObject({code:'LINK_ACCESS_UNKNOWN'});
    expect(fetchImpl).toHaveBeenCalledTimes(1);
  });
  const card = {note_id:id,type:'video',title:'笔记',video:{media:{stream:{h264:[
    {master_url:'https://cdn.example/silent.mp4',audio_duration:0},
    {master_url:media,audio_codec:'aac',format:'mp4'},
  ]}}}};
  const item = {id,note_card:card};
  const detail = {ok:true,success:true,code:0,data:{items:[item]}};
  it('retains ordered images and passes only the note ID and share token for long links',async()=>{
    const {extractor,url,fetchImpl}=fixture({data:{items:[{id,note_card:{note_id:id,type:'normal',title:'笔记',
      image_list:[{url_default:'https://img.example/a.jpg',url:''},{url:'https://img.example/b.jpg'}]}}]}});
    const result=await extractor.extract(note+'?xsec_token=test%2Bvalue%3D&source=other',signal());
    expect(result).toMatchObject({contentType:'article',platform:'xiaohongshu'});
    expect(result.markdown).toMatch(/a\.jpg[\s\S]*b\.jpg/u);
    expect(url().pathname).toBe('/api/v1/xiaohongshu/web_v3/fetch_note_detail');
    expect(Object.fromEntries(url().searchParams)).toEqual({note_id:id,xsec_token:'test+value='});
    expect(fetchImpl).toHaveBeenCalledTimes(1);
  });
  it.each([Response.redirect(note),new Response(null,{status:403})])(
    'retains the short link for Web V3 whether or not the first hop supplies the ID',async first=>{
    const {extractor,url,fetchImpl}=fixture(first,detail);
    const short='https://xhslink.com/o/share';
    expect((await extractor.resolve(short,signal())).nodes[0]).toMatchObject({id,url:media});
    expect(fetchImpl.mock.calls[0]![1]).not.toHaveProperty('headers');
    expect(Object.fromEntries(url(1).searchParams)).toEqual({share_text:short});
    expect(fetchImpl).toHaveBeenCalledTimes(2);
  });
  it('rejects a different work after a short-link redirect',async()=>{
    const {extractor}=fixture(Response.redirect(note.replace(id,'a'.repeat(24))),detail);
    await expect(extractor.resolve('https://xhslink.cn/o/share',signal())).rejects.toMatchObject({code:'LINK_ACCESS_UNKNOWN'});
  });
  it.each([{...detail,success:false},{data:{items:[]}},{data:{items:[{id,note_card:{...card,note_id:'a'.repeat(24)}}]}}])(
    'rejects unavailable or inconsistent Web V3 notes without a second lookup',async data=>{
      const {extractor,fetchImpl,url}=fixture(data);
      await expect(extractor.resolve(note,signal())).rejects.toMatchObject({code:'LINK_ACCESS_UNKNOWN'});
      expect(Object.fromEntries(url().searchParams)).toEqual({note_id:id});
      expect(fetchImpl).toHaveBeenCalledTimes(1);
    });
  it('validates the public BVID before requesting stream URLs in page order',async()=>{
    const {extractor,url}=fixture({data:{View:view}},{data:{dash:{audio:[{baseUrl:media}]}}},{durl:[{url:media}]});
    expect((await extractor.resolve(bili,signal())).nodes.map(n=>n.kind==='media'&&n.id)).toEqual(['11','22']);
    expect(url().searchParams.get('bv_id')).toBe('BV123');
    expect([1,2].map(index=>url(index).searchParams.get('cid'))).toEqual(['11','22']);
  });
  it('requests only the current CID when a media job resumes from b23.tv',async()=>{
    const {extractor,url,fetchImpl}=fixture(Response.redirect(bili),view,{cid:22,durl:[{url:media}]});
    const result=await extractor.resolve('https://b23.tv/short',signal(),1);
    expect(result.nodes[1]).toMatchObject({id:'22',url:media});
    expect(url(2).pathname).toBe('/api/v1/bilibili/web/fetch_video_playurl');
    expect(url(2).searchParams.get('cid')).toBe('22');
    expect(fetchImpl).toHaveBeenCalledTimes(3);
  });
  it('does not request paid streams or accept mismatched parts',async()=>{
    const {extractor,fetchImpl}=fixture({...view,rights:{pay:1}});
    await expect(extractor.resolve(bili,signal())).rejects.toMatchObject({code:'LINK_PAID_CONTENT'});
    expect(fetchImpl).toHaveBeenCalledTimes(1);
    await expect(fixture(view,{cid:22,durl:[{url:media}]}).extractor.resolve(bili,signal(),0)).rejects.toMatchObject({code:'LINK_ACCESS_UNKNOWN'});
  });
  it('posts an article URL for H5 and processes full HTML, never the summary',async()=>{
    const {extractor,fetchImpl,url}=fixture({content:{title:'标题',content_noencode:'<p>第一段</p>',desc:'摘要'}});
    expect(await extractor.extract(wechat,signal())).toMatchObject({title:'标题',markdown:'第一段'});
    expect(url().pathname).toBe('/api/v1/wechat_mp/v2/fetch_article_detail_h5');
    expect(fetchImpl.mock.calls[0]![1]).toMatchObject({method:'POST',body:JSON.stringify({url:wechat,raw:false})});
    await expect(fixture({content:{title:'标题',desc:'摘要'}}).extractor.resolve(wechat,signal())).rejects.toMatchObject({code:'LINK_ACCESS_UNKNOWN'});
    await expect(fixture({content:{title:'标题',content_noencode:'<mp-pay-preview>预览</mp-pay-preview>'}}).extractor.resolve(wechat,signal())).rejects.toMatchObject({code:'LINK_PAID_CONTENT'});
  });
  it.each([new Response('',{status:503}),Response.json({code:429}),new Error('network')])(
    'never contacts JustOneAPI on provider failure',async failure=>{
      const {extractor,fetchImpl,url}=fixture(failure);
      await expect(extractor.resolve(douyin,signal())).rejects.toMatchObject({code:'LINK_PROVIDER_UNAVAILABLE'});
      expect(fetchImpl).toHaveBeenCalledTimes(1);
      expect(url().hostname).toBe('api.tikhub.io');
    });
  it('does not use the original provider when the chosen token is missing or the job is cancelled',async()=>{
    const fetchImpl=vi.fn<typeof fetch>();
    const extractor=createLinkExtractor({linkProviders,justOneApiToken:'fixture'},undefined,fetchImpl);
    await expect(extractor.resolve(douyin,signal())).rejects.toMatchObject({code:'LINK_PROVIDER_UNAVAILABLE'});
    await expect(extractor.resolve(note,AbortSignal.abort())).rejects.toMatchObject({name:'AbortError'});
    expect(fetchImpl).not.toHaveBeenCalled();
  });
  it('checks unique JustOneAPI paths, one DataXAPI catalog and one TikHub platform report without credentials or business probes',async()=>{
    const values=new Map<string,string>();
    const cache={get:async(key:string)=>values.get(key),set:async(key:string,value:string)=>{values.set(key,value);return 'OK' as const;}} as Dependencies['cache'];
    const status=new ProviderStatus('test',cache);
    const fetchImpl=vi.fn<typeof fetch>(async input=>{
      const url=new URL(String(input));
      if(url.hostname==='api.tikhub.io')return Response.json({status:'ok',checks:{process:'secret'}});
      if(url.hostname==='api.dataxapi.com')return Response.json({code:'ok',data:{live:{status:{'douyin.videos.get':'available'}}}});
      const api=url.searchParams.get('api');
      return Response.json({code:0,data:{api,level:api?.includes('get-note-detail/v6')?'UNHEALTHY_ZERO':'HEALTHY',private:'secret'}});
    });
    await status.checkOfficial(fetchImpl);
    const result=await status.snapshot();
    expect(result.filter(item=>item.level==='HEALTHY')).toHaveLength(10);
    expect(result.find(item=>item.path.endsWith('get-note-detail/v6'))?.level).toBe('UNHEALTHY_ZERO');
    expect(result.filter(item=>item.provider==='tikhub'&&item.level===null)).toHaveLength(6);
    expect(await status.platformHealth()).toEqual({tikhub:{level:'HEALTHY',checked:expect.any(Number)}});
    expect([...values.values()].join()).not.toContain('secret');
    expect(JSON.stringify(result)).not.toContain('secret');
    expect(fetchImpl).toHaveBeenCalledTimes(15);
    for(const [input,init] of fetchImpl.mock.calls){
      const url=new URL(String(input));
      if(url.hostname==='api.tikhub.io')expect(url.href).toBe('https://api.tikhub.io/api/v1/health/deep');
      else if(url.hostname==='api.dataxapi.com')expect(url.href).toBe('https://api.dataxapi.com/v1/catalog/status');
      else {
        expect(url.origin+url.pathname).toBe('https://api.justoneapi.com/status/api-health/detail');
        expect([...url.searchParams.keys()]).toEqual(['api']);
      }
      expect(new Headers(init?.headers).has('authorization')).toBe(false);
    }
  });
  it('keeps degraded, missing, expired and failed TikHub checks distinct from business activity',async()=>{
    const values=new Map<string,string>();
    const cache={get:async(key:string)=>values.get(key),set:async(key:string,value:string)=>{values.set(key,value);return 'OK' as const;}} as Dependencies['cache'];
    const status=new ProviderStatus('test',cache);
    expect(await status.platformHealth()).toEqual({tikhub:{level:null,checked:null}});
    const probe=(response:()=>Response)=>status.checkOfficial(async input=>
      new URL(String(input)).hostname==='api.tikhub.io'?response():new Response(null,{status:503}));
    await probe(()=>Response.json({status:'degraded'}));
    const {tikhub}=await status.platformHealth();
    expect(tikhub.level).toBe('DEGRADED');
    const clock=vi.spyOn(Date,'now').mockReturnValue(tikhub.checked!+180001);
    try{expect((await status.platformHealth()).tikhub.level).toBe('STALE');}finally{clock.mockRestore();}
    for(const bad of [()=>Response.json({status:'unknown'}),()=>Response.json({status:'ok'},{status:503}),
      ()=>{throw new Error('timeout');}]){
      await probe(bad);
      expect((await status.platformHealth()).tikhub.level).toBe('ERROR');
    }
    expect((await status.snapshot()).every(e=>e.called===null)).toBe(true);
  });
});
