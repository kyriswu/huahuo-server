import { describe, expect, it, vi } from 'vitest';
import { createCollectionRegistry } from '../../src/integrations/collection/registry.js';
import type { SearchInput, WorldItem } from '../../src/integrations/collection/types.js';
import type { AppConfig } from '../../src/config/config.js';
import { canonicalWorkUrl, WorldProviderError } from '../../src/modules/external-world/provider.js';

const api = {justOneApiToken:'justone-fixture',tikHubApiToken:'tikhub-fixture'};
const first = {page:1,offset:0,limit:1,keyword:'智能科技',tagId:'internal-only'};
const signal = AbortSignal.timeout(60_000);
const aweme = '7591234567890123456';
const dyVideo = 'https://v1.zjcdn.com/video.mp4?expires=1';
const dy = {aweme_id:aweme,aweme_type:0,status:{is_private:false,is_delete:false},
  desc:'抖音视频',create_time:1790000000,author:{nickname:'作者'},video:{
    cover:{url_list:['https://img.example/cover.jpg?token=secret']},
    play_addr_h264:{url_list:[dyVideo]},play_addr:{url_list:[dyVideo,'https://api.amemv.com/video/2']},
  }};
const id = '697c0eee000000000a03c308';
const note = {id,type:'normal',title:'露营',desc:'短预览',timestamp:1790000000,user:{nickname:'露营者'}};
const xhsItem = {platform:'xiaohongshu',platformItemId:id,sourceUrl:'https://www.xiaohongshu.com/explore/'+id} as const;
const aid = '117822780939669', bvid = 'BV1L7SFzvEvh';
const bili = {platform:'bilibili',platformItemId:aid,sourceUrl:'https://www.bilibili.com/video/av'+aid} as const;
const archive = {aid:Number(aid),bvid,title:'网球',owner:{name:'教练'},pubdate:1790000000,rights:{pay:0},state:0,videos:2};
const pages = [{page:2,cid:222},{page:1,cid:111}];
const audio = 'https://upos-sz-mirrorcos.bilivideo.com/audio-';
const jo = (data:unknown)=>({code:0,data});
const tik = (data:unknown)=>({code:200,data:{code:0,data}});
const play = (cid:number)=>tik({cid,bvid,dash:{audio:[
  {base_url:audio+'unsupported',codecs:'opus'},
  {baseUrl:audio+cid,codecs:'mp4a.40.2',backup_url:[audio+cid+'-backup']},
]}});
function fixture(...responses:unknown[]) {
  const http = vi.fn<typeof fetch>(async()=>{
    const next = responses.shift();
    if (next instanceof Error) throw next;
    return next instanceof Response ? next : Response.json(next);
  });
  const {justone,tikhub} = createCollectionRegistry(api as AppConfig,http).adapters;
  const provider = {
    list(input:SearchInput,signal:AbortSignal) {
      return (input.platform==='bilibili'?tikhub:justone)!.search!(input,{signal});
    },
    resolve(item:WorldItem,signal:AbortSignal,beforeRequest?:()=>Promise<void>) {
      return (item.platform==='douyin'?justone:tikhub)!.detail!(item,{signal,beforeRequest});
    },
    play(mediaKey:string,id:string,signal:AbortSignal,beforeRequest?:()=>Promise<void>) {
      const part = {id,urls:[]};
      return tikhub!.resolveMedia!(bili,{mediaKey,media:[part],material:{
        title:'网球',description:'',author:'',coverUrl:'',mediaKind:'video',topics:[],publishedMs:0,parts:[],accessMode:'public',
      }},part,{signal,beforeRequest});
    },
  };
  return {provider,http,
    url:(n=0)=>new URL(String(http.mock.calls[n]![0])),
    headers:(n=0)=>new Headers(http.mock.calls[n]![1]?.headers)};
}

describe('external world keyword adapters with synthetic vendor responses',()=>{
  it('keeps 19-digit IDs exact and reuses the search video with no detail call',async()=>{
    const data = jo({business_config:{has_more:1,next_page:{search_id:'search-session'}},business_data:[
      {type:1,data:{aweme_info:dy}},{type:66667,data:{aweme_info:dy}},
      {type:1,data:{aweme_info:{...dy,aweme_type:68}}},{type:1,data:{aweme_info:{...dy,is_ad:true}}},
      {type:1,data:{aweme_info:{...dy,status:{is_private:true}}}},
    ]});
    const literal = JSON.stringify(data).replaceAll(JSON.stringify(aweme),aweme);
    const {provider,url,http,headers} = fixture(new Response(literal),jo({business_config:{has_more:'0'}}));
    const input = {...first,platform:'douyin'} as const;
    const page = await provider.list(input,signal);
    expect(http).toHaveBeenCalledTimes(1);
    expect(page).toMatchObject({rawCount:5,hasMore:true,cursor:'search-session'});
    expect(page.items).toHaveLength(1);
    const item = page.items[0]!;
    expect(item.platformItemId).toBe(aweme);
    expect(item.candidate?.material).toMatchObject({author:'作者',publishedMs:1790000000000,parts:[],coverUrl:''});
    expect(item.candidate?.media).toEqual([{id:'0',urls:[dyVideo,'https://api.amemv.com/video/2']}]);
    expect(canonicalWorkUrl({...item,platform:input.platform})).toBe('https://www.douyin.com/video/'+aweme);
    expect(url().origin+url().pathname).toBe('https://api.justoneapi.com/api/douyin/search-video/v4');
    expect(Object.fromEntries(url().searchParams)).toEqual({keyword:'智能科技',page:'1',sortType:'_2',token:api.justOneApiToken});
    expect(headers().has('authorization')).toBe(false);
    expect(http.mock.calls[0]![1]?.redirect).toBe('error');
    expect(await provider.list({...input,page:2,cursor:page.cursor},signal)).toEqual({items:[],rawCount:0,hasMore:false});
    expect(url(1).searchParams.get('searchId')).toBe('search-session');
  });

  it('requests a fresh video only at resolution, with exact ID and status checks',async()=>{
    const item = {platform:'douyin',platformItemId:aweme,sourceUrl:'https://www.douyin.com/video/'+aweme} as const;
    const {provider,url} = fixture(jo({aweme_detail:dy}),jo({aweme_detail:{...dy,aweme_id:'999'}}),
      jo({aweme_detail:{...dy,status:{}}}),jo({aweme_detail:{...dy,status:{...dy.status,is_delete:true}}}));
    expect((await provider.resolve(item,signal)).media[0]?.urls[0]).toBe(dyVideo);
    expect(url().pathname).toBe('/api/douyin/get-video-detail/v2');
    expect(url().searchParams.get('videoId')).toBe(aweme);
    for (let i=0;i<3;i++) await expect(provider.resolve(item,signal)).rejects.toMatchObject({blocked:true});
  });

  it('fetches a full text note by ID on TikHub without treating a snippet as a body',async()=>{
    const desc = '正文\n'.repeat(100)+'原文';
    const {provider,url,http,headers} = fixture(jo({items:[
      {model_type:'note',note:{...note,xsec_token:'never-store'}},{model_type:'ads',note},{model_type:'hot_query'},
    ]}),tik([{note_list:[{...note,id:'f'.repeat(24)},{...note,desc}]}]));
    const page = await provider.list({...first,platform:'xiaohongshu'},signal);
    expect(page).toEqual({items:[{platformItemId:id,sourceUrl:xhsItem.sourceUrl}],rawCount:3,hasMore:true});
    expect(url().pathname).toBe('/api/xiaohongshu/search-note/v2');
    expect(url().searchParams.get('sort')).toBe('time_descending');
    expect(http).toHaveBeenCalledTimes(1);
    const result = await provider.resolve(xhsItem,signal);
    expect(result).toMatchObject({media:[],material:{parts:[{part:'body',origin:'platform',text:desc}],description:''}});
    expect(url(1).href).toBe('https://api.tikhub.io/api/v1/xiaohongshu/app_v2/get_note_detail?note_id='+id);
    expect(headers(1).get('authorization')).toBe('Bearer '+api.tikHubApiToken);
  });

  it('keeps XHS playback alternatives separate from permanent metadata and rejects silent streams',async()=>{
    const video = {...note,type:'video',video_info_v2:{media:{stream:{h264:[
      {master_url:'https://example.invalid/silent',audio_duration:0},
      {master_url:'https://sns-video-al.xhscdn.com/a?token=secret',backup_urls:['http://sns-video-hw.xhscdn.com/b']},
    ]}}}};
    const {provider,http} = fixture(jo({items:[{model_type:'note',note:video}]}),tik({note_list:[video]}));
    const p = await provider.list({...first,platform:'xiaohongshu'},signal);
    expect(http).toHaveBeenCalledTimes(1);
    const candidate = p.items[0]?.candidate;
    expect(candidate?.media).toEqual([{id:'0',urls:['https://sns-video-al.xhscdn.com/a?token=secret','https://sns-video-hw.xhscdn.com/b']}]);
    expect(JSON.stringify(candidate?.material)).not.toContain('secret');
    expect(candidate?.material.parts).toEqual([]);
    expect(await provider.resolve(xhsItem,signal)).toEqual(candidate);
  });

  it('never turns a paid HTTP success with invalid or private note data into a public body',async()=>{
    const {provider,http} = fixture(tik({message:'服务异常'}),tik({...note,id:'a'.repeat(24)}),
      tik({...note,is_private:true}),tik({...note,is_paid:1}),tik({items:[{id:'f'.repeat(24),note_card:note}]}));
    for (let i=0;i<5;i++) await expect(provider.resolve(xhsItem,signal)).rejects.toMatchObject({blocked:true});
    expect(http).toHaveBeenCalledTimes(5);
  });

  it('uses outer AV IDs and opaque cursors, verifies the manifest, then resolves each CID in order',async()=>{
    const card = {param:aid,goto:'av',av:{title:'网球',author:'教练'}};
    const {provider,url,http} = fixture(tik({items:[card,{...card,goto:'bangumi'},{...card,av:{is_pay:true}}],
      pagination:{next:'next+/='}}),tik({items:[],pagination:{}}),tik({arc:archive,pages}),play(111),play(222));
    const input = {...first,platform:'bilibili'} as const;
    const page = await provider.list(input,signal);
    expect(page).toEqual({items:[{platformItemId:aid,sourceUrl:bili.sourceUrl}],rawCount:3,hasMore:true,cursor:'next+/='});
    expect(url().pathname).toBe('/api/v1/bilibili/app/fetch_search_by_type');
    expect(Object.fromEntries(url().searchParams)).toEqual({keyword:'智能科技',order:'1',search_type:'video',page_size:'20'});
    expect((await provider.list({...input,page:2,cursor:page.cursor},signal)).hasMore).toBe(false);
    expect(url(1).searchParams.get('cursor')).toBe('next+/=');
    const result = await provider.resolve(bili,signal);
    expect(url(2).searchParams.get('av_id')).toBe(aid);
    expect(url(2).pathname).toBe('/api/v1/bilibili/app/fetch_one_video');
    expect(result).toMatchObject({mediaKey:bvid,media:[{id:'111',urls:[]},{id:'222',urls:[]}]});
    expect(http).toHaveBeenCalledTimes(3);
    const audio1 = await provider.play!(bvid,'111',signal);
    const audio2 = await provider.play!(bvid,'222',signal);
    expect(url(3).pathname).toBe('/api/v1/bilibili/web/fetch_video_playurl');
    expect(Object.fromEntries(url(3).searchParams)).toEqual({cid:'111',bv_id:bvid});
    expect(url(4).searchParams.get('cid')).toBe('222');
    expect(http).toHaveBeenCalledTimes(5);
    expect([audio1,audio2]).toEqual([[audio+'111',audio+'111-backup'],[audio+'222',audio+'222-backup']]);
  });

  it.each([{...archive,aid:123},{...archive,rights:{pay:1}},{...archive,rights:{}},
    {...archive,videos:3},{...archive,pages:[{page:1,cid:1},{page:2,cid:1}]},
    {...archive,pages:[{page:1,cid:1},{page:2,cid:2,rights:{pay:1}}]}])(
    'stops before the playback endpoint on an invalid archive %#',async change=>{
      const {provider,http} = fixture(tik({pages,...change}));
      await expect(provider.resolve(bili,signal)).rejects.toMatchObject({blocked:true});
      expect(http).toHaveBeenCalledTimes(1);
    });

  it('never accepts audio for a different CID or pays for a malformed CID',async()=>{
    const {provider,http} = fixture(play(999));
    await expect(provider.play!(bvid,'222',signal)).rejects.toMatchObject({blocked:true});
    await expect(provider.play!(bvid,'NaN',signal)).rejects.toMatchObject({blocked:true});
    expect(http).toHaveBeenCalledTimes(1);
  });

  it('stops paid requests immediately if the worker loses permission before loading a part',async()=>{
    const {provider,http} = fixture(tik({arc:archive,pages:pages.map(page=>({page}))}),play(111),play(222));
    const guard = vi.fn<()=>Promise<void>>().mockResolvedValueOnce().mockResolvedValueOnce()
      .mockRejectedValueOnce(new WorldProviderError('WORLD_SOURCE_PAUSED'));
    await provider.resolve(bili,signal,guard);
    await provider.play!(bvid,'111',signal,guard);
    await expect(provider.play!(bvid,'222',signal,guard)).rejects.toThrow('WORLD_SOURCE_PAUSED');
    expect(http).toHaveBeenCalledTimes(2);
  });

  it('stops on malformed pages, provider errors and network failures without leaking or replaying',async()=>{
    const {provider,http} = fixture(jo({business_data:[],business_config:{has_more:1}}),
      {code:301},new Error('secret'),new Response('secret',{status:403}),new Response('secret'),
      jo({business_data:[],business_config:{has_more:1,next_page:{search_id:'https://example.invalid/token'}}}));
    for (let i=0;i<6;i++) {
      await expect(provider.list({...first,platform:'douyin'},signal)).rejects.toThrow(
        i===1 ? /^WORLD_PROVIDER_REJECTED_301$/ : /^WORLD_PROVIDER_[A-Z_]+$/);
    }
    await expect(provider.list({...first,platform:'douyin',page:2},signal)).rejects.toThrow();
    await expect(provider.list({...first,platform:'douyin'},AbortSignal.abort())).rejects.toThrow();
    await expect(provider.resolve({...xhsItem,platformItemId:'wrong'},signal)).rejects.toThrow();
    expect(http).toHaveBeenCalledTimes(6);
  });

  it('retains a bounded retry delay for account and throttling errors without exposing vendor payloads',async()=>{
    const {provider,http} = fixture(new Response('sensitive',{status:429,headers:{'retry-after':'120'}}),
      {code:302,message:'sensitive'},{code:303,message:'sensitive'});
    await expect(provider.resolve(xhsItem,signal)).rejects.toMatchObject({
      code:'WORLD_PROVIDER_THROTTLED',retryAfterMs:120000,
    });
    const input = {...first,platform:'douyin'} as const;
    await expect(provider.list(input,signal)).rejects.toMatchObject({code:'WORLD_PROVIDER_THROTTLED',retryAfterMs:60000});
    await expect(provider.list(input,signal)).rejects.toMatchObject({code:'WORLD_PROVIDER_ACCOUNT',retryAfterMs:3600000});
    expect(http).toHaveBeenCalledTimes(3);
  });
});
