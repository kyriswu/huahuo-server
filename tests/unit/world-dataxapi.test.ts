import { describe, expect, it, vi } from 'vitest';
import { createDataXAdapter } from '../../src/integrations/collection/dataxapi.js';
import type { CallResult, CollectionContext, SearchInput, WorldCandidate, WorldItem } from '../../src/integrations/collection/types.js';
import { ProviderClient } from '../../src/integrations/data-providers/request.js';

const douyin={platform:'douyin',platformItemId:'7434500000000000123',
  sourceUrl:'https://www.douyin.com/video/7434500000000000123'} as const;
const note={platform:'xiaohongshu',platformItemId:'67d5e2be00000000d803d22d',
  sourceUrl:'https://www.xiaohongshu.com/explore/67d5e2be00000000d803d22d'} as const;
const bili={platform:'bilibili',platformItemId:'117823485575488',
  sourceUrl:'https://www.bilibili.com/video/av117823485575488'} as const;
const bvid='BV1ab411c7cd';
const part={id:'322817576',urls:[]};
const audio='https://audio.bilivideo.com/upgcxcode/322817576-30216.m4s';
const single:WorldCandidate={mediaKey:bvid,declaredParts:1,media:[part],material:{
  title:'单集',author:'作者',description:'',topics:[],parts:[],publishedMs:0,mediaKind:'video',accessMode:'public',coverUrl:'',
}};
const search=(platform:WorldItem['platform'],extra:Partial<SearchInput>={}):SearchInput=>({
  platform,keyword:' 网球 ',tagId:'topic',page:1,limit:10,offset:0,...extra,
});
const video={id:douyin.platformItemId,url:douyin.sourceUrl+'?share=1',type:'video',text:'配文',title:'网球',
  author:{name:'作者'},published_at:'2026-12-25T10:00:00Z',hashtags:['网球','网球'],
  ext:{video_url:'http://v1.zjcdn.com/sample.mp4',cover_url:'https://cover.zjcdn.com/1.jpg?signature=temporary'}};
const photo={id:note.platformItemId,url:note.sourceUrl+'?xsec_token=temporary',type:'image',text:'正文摘录'};
const meta={result_status:'complete',replayed:false,billing:{amount:'0.0200',currency:'USD'}};
const page=(items:unknown[],next?:string)=>Response.json({code:'ok',data:{items},
  page:{has_more:next!==undefined,next_cursor:next,returned:items.length},meta});
const detail=(item:unknown,extra:Record<string,unknown>={})=>Response.json({code:'ok',data:{item},meta:{...meta,...extra}});

function fixture(...responses:Response[]) {
  const http=vi.fn<typeof fetch>(async()=>{
    const response=responses.shift();
    if (!response) throw Error('Unexpected upstream request');
    return response;
  });
  const record=vi.fn();
  const adapter=createDataXAdapter(new ProviderClient('dataxapi','fixture-key',http),record);
  const finish=vi.fn<(result:CallResult)=>Promise<void>>().mockResolvedValue(undefined);
  const startCall=vi.fn(async()=>finish);
  const release=vi.fn(async()=>{});
  const acquireEndpoint=vi.fn(async()=>({finish:release}));
  const beforeRequest=vi.fn(async()=>{});
  const ctx:CollectionContext={signal:new AbortController().signal,idempotencyScope:'scan-1',
    origin:{topicId:'topic',page:1},startCall,acquireEndpoint,beforeRequest};
  const url=(i:number)=>new URL(String(http.mock.calls[i]![0]));
  const headers=(i:number)=>new Headers(http.mock.calls[i]![1]?.headers);
  const key=(i:number)=>headers(i).get('idempotency-key');
  const price=(i:number)=>headers(i).get('x-max-price');
  const resolve=(candidate=single)=>adapter.resolveMedia!(bili,candidate,part,ctx);
  return {adapter,http,ctx,record,finish,startCall,release,acquireEndpoint,beforeRequest,url,headers,key,price,resolve};
}

describe('DataXAPI collection with simulated HTTP and usage receipts',()=>{
  it('uses the opaque cursor, latest order, full view, price cap and stable per-page retry identity',async()=>{
    const cursor='c1.next+opaque/==';
    const f=fixture(page([video,{...video,type:'image'},{...video,is_ad:true}],cursor),page([video],cursor),
      page([]),page([]));
    const first=search('douyin');
    const result=await f.adapter.search!(first,f.ctx);
    expect(result).toMatchObject({hasMore:true,cursor,rawCount:3,items:[{
      platformItemId:douyin.platformItemId,sourceUrl:douyin.sourceUrl,
      candidate:{media:[{id:'0',urls:['https://v1.zjcdn.com/sample.mp4']}],material:{
        description:'配文',author:'作者',topics:['网球'],publishedMs:Date.parse(video.published_at),coverUrl:'',parts:[],
      }},
    }]});
    await f.adapter.search!(first,f.ctx);
    const second=search('douyin',{page:2,cursor:result.cursor});
    expect(await f.adapter.search!(second,f.ctx)).toMatchObject({hasMore:false,items:[]});
    await f.adapter.search!(second,{...f.ctx,idempotencyScope:'scan-2'});
    expect(f.url(0).origin+f.url(0).pathname).toBe('https://api.dataxapi.com/v1/douyin/videos/search');
    expect(Object.fromEntries(f.url(0).searchParams)).toEqual({query:'网球',sort:'latest',view:'full'});
    expect(f.url(2).searchParams.get('cursor')).toBe(cursor);
    expect(f.headers(0).get('authorization')).toBe('Bearer fixture-key');
    expect(f.price(0)).toBe('0.020');
    expect(f.key(0)).toMatch(/^[a-f0-9]{64}$/u);
    expect(f.key(1)).toBe(f.key(0));
    expect(f.key(2)).not.toBe(f.key(1));
    expect(f.key(3)).not.toBe(f.key(2));
    expect(f.acquireEndpoint).toHaveBeenCalledWith('dataxapi:GET:/v1/douyin/videos/search');
    expect(f.startCall).toHaveBeenCalledWith({method:'GET',provider:'dataxapi',path:f.url(0).pathname,topicId:'topic',page:1});
    expect(f.finish.mock.calls[0]![0]).toMatchObject({outcome:'success',httpStatus:200,dataXBilling:'billable'});
    expect(f.record).toHaveBeenCalledWith(f.url(0).pathname,'success',expect.any(Number));
    expect(f.release).toHaveBeenCalledWith('SUCCESS',undefined);
  });

  it('drops cards with the wrong origin, work identity or missing AV while preserving valid neighbors',async()=>{
    const good={id:bvid,type:'video',url:'https://www.bilibili.com/video/'+bvid,ext:{aid:bili.platformItemId}};
    const f=fixture(page([{...video,url:note.sourceUrl},video]),page([{...photo,url:note.sourceUrl.slice(0,-1)+'0'},photo]),
      page([{...good,ext:{}},{...good,url:'https://www.bilibili.com/video/BVwrong'},good]));
    for (const item of [douyin,note,bili]) {
      const result=await f.adapter.search!(search(item.platform),f.ctx);
      expect(result.items).toHaveLength(1);
      expect(result.items[0]).toMatchObject({platformItemId:item.platformItemId,sourceUrl:item.sourceUrl});
      expect(result.rawCount).toBe(item===bili?3:2);
    }
  });

  it('rejects invalid pagination before charging, then validates response pagination',async()=>{
    const f=fixture(page([],''),page([],'https://invalid.test/page'),Response.json({code:'ok',data:{items:[]},meta}));
    for (const extra of [{page:2},{page:0},{page:1,cursor:'bad'},{page:3,cursor:'bad\nvalue'},{keyword:' '}]) {
      await expect(f.adapter.search!(search('douyin',extra),f.ctx)).rejects.toMatchObject({code:'WORLD_PROVIDER_RESPONSE_INVALID'});
    }
    expect(f.startCall).not.toHaveBeenCalled();
    for (let i=0;i<3;i++) await expect(f.adapter.search!(search('douyin'),f.ctx)).rejects.toMatchObject({
      code:'WORLD_PROVIDER_RESPONSE_INVALID',
    });
    expect(f.http).toHaveBeenCalledTimes(3);
  });

  it('uses only the full note body and never persists a signed share URL or a preview',async()=>{
    const f=fixture(page([photo,{...photo,ext:{status:{is_private:true}}},{...photo,paywall:true}]),
      detail({...photo,text:'图文的完整正文',images:['https://img.xhscdn.com/1.jpg']}),detail({...photo,text:'',images:['https://img.xhscdn.com/2.jpg']}));
    const result=await f.adapter.search!(search('xiaohongshu'),f.ctx);
    expect(result.items).toEqual([{platformItemId:note.platformItemId,sourceUrl:note.sourceUrl}]);
    const full=await f.adapter.detail!(note,f.ctx);
    expect(full.material.parts).toEqual([{part:'body',origin:'platform',text:'图文的完整正文'}]);
    expect(JSON.stringify(full)).not.toContain('temporary');
    expect((await f.adapter.detail!(note,f.ctx)).material.parts).toEqual([]);
    expect(f.url(0).pathname).toBe('/v1/xiaohongshu/notes/search');
    expect(f.url(1).pathname).toBe('/v1/xiaohongshu/notes/get');
    expect(Object.fromEntries(f.url(1).searchParams)).toEqual({id:note.platformItemId,view:'full'});
    expect([f.price(0),f.price(1)]).toEqual(['0.020','0.020']);
  });

  it('charges separate note and video calls only when the note needs a second lookup',async()=>{
    const noStream={...photo,type:'video'};
    const movie={...noStream,ext:{video_url:'https://v.xhscdn.com/movie.mp4',srt:'not a transcript'}};
    const f=fixture(detail(noStream),detail(movie),detail(movie));
    const first=await f.adapter.detail!(note,f.ctx);
    expect(first).toMatchObject({media:[{urls:[movie.ext.video_url]}],material:{parts:[],mediaKind:'video'}});
    await f.adapter.detail!({...note,candidate:first},f.ctx);
    expect([0,1,2].map(i=>f.url(i).pathname)).toEqual(['/v1/xiaohongshu/notes/get',
      '/v1/xiaohongshu/videos/get','/v1/xiaohongshu/videos/get']);
    expect(f.price(1)).toBe('0.020');
    expect(f.key(0)).not.toBe(f.key(1));
    expect(f.key(1)).toBe(f.key(2));
    expect(f.finish).toHaveBeenCalledTimes(3);
  });

  it('keeps Bilibili discovery on AV identity and matches single-P AAC files by CID in the filename',async()=>{
    const backup='https://backup.bilivideo.com/322817576-30216.m4s';
    const f=fixture(page([{id:bvid,type:'video',url:'https://www.bilibili.com/video/'+bvid,ext:{aid:bili.platformItemId}}]),
      detail({post_id:bvid,type:'video',files:[
        {kind:'video',url:audio},{kind:'audio',codec:'flac',url:audio},
        {kind:'audio',codec:'mp4a.40.2',url:audio,backup_urls:[backup,'https://cdn.bilivideo.com/42-30216.m4s']},
      ]}));
    const result=await f.adapter.search!(search('bilibili'),f.ctx);
    expect(result.items).toEqual([{platformItemId:bili.platformItemId,sourceUrl:bili.sourceUrl}]);
    expect(await f.resolve()).toEqual([audio,backup]);
    expect(f.url(0).pathname).toBe('/v1/bilibili/videos/search');
    expect(f.url(1).pathname).toBe('/v1/bilibili/videos/media/get');
    expect(f.url(1).searchParams.get('id')).toBe(bvid);
    expect([f.price(0),f.price(1)]).toEqual(['0.002','0.002']);
  });

  it('never buys a Bilibili directory or media for an unknown part count, multi-P, or a conflicting CID',async()=>{
    const f=fixture();
    await expect(f.adapter.detail!(bili,f.ctx)).rejects.toMatchObject({blocked:true});
    for (const work of [{...single,declaredParts:undefined},{...single,declaredParts:2},
      {...single,media:[part,{id:'123',urls:[]}]},{...single,media:[{id:'123',urls:[]}]}]) {
      await expect(f.resolve(work)).rejects.toMatchObject({blocked:true});
    }
    expect(f.http).not.toHaveBeenCalled();
  });

  it.each([
    [{post_id:'BVdifferent'},'WORLD_WORK_INVALID'],[{cid:12},'WORLD_WORK_INVALID'],
    [{files:[{kind:'audio',cid:12,url:audio}]},'WORLD_WORK_INVALID'],
    [{files:[{kind:'audio',is_paid:true,url:audio}]},'WORLD_WORK_RESTRICTED'],
    [{files:[{kind:'audio',url:'https://cdn.bilivideo.com/322817576/11-322817576.m4s?cid=322817576'}]},'WORLD_PLAYBACK_UNAVAILABLE'],
  ] as const)('rejects inconsistent or restricted Bilibili media %#',async(extra,code)=>{
    const f=fixture(detail({type:'video',post_id:bvid,files:[{kind:'audio',url:audio}],...extra}));
    await expect(f.resolve()).rejects.toMatchObject({code});
  });

  it.each([
    [{id:'456'},'WORLD_WORK_INVALID'],[{url:'https://www.douyin.com/video/456'},'WORLD_SOURCE_INVALID'],
    [{url:'https://other.example/video/'+douyin.platformItemId},'WORLD_SOURCE_INVALID'],
    [{ext:{status:{is_paywall:true}}},'WORLD_WORK_RESTRICTED'],[{private:true},'WORLD_WORK_RESTRICTED'],
    [{status:{is_trial:true}},'WORLD_WORK_RESTRICTED'],[{ext:{video_url:'file:///tmp/movie.mp4'}},'WORLD_PLAYBACK_UNAVAILABLE'],
  ] as const)('rejects a mismatched, restricted or unusable Douyin detail %#',async(extra,code)=>{
    const f=fixture(detail({...video,...extra}));
    await expect(f.adapter.detail!(douyin,f.ctx)).rejects.toMatchObject({code});
  });

  it('separates provider charges from idempotent replay, zero fee and missing evidence',async()=>{
    const f=fixture(detail(video,{billing:{currency:'USD',amount:0.002}}),detail(video,{replayed:true}),
      detail(video,{billing:{currency:'USD',amount:'0.0000'}}),detail(video,{billing:{currency:'CNY',amount:'0.01'}}),
      detail(video,{billing:undefined}));
    for(let i=0;i<5;i++) expect((await f.adapter.detail!(douyin,f.ctx)).media[0]?.urls[0]).toBe('https://v1.zjcdn.com/sample.mp4');
    expect(f.url(0).pathname).toBe('/v1/douyin/videos/get');
    expect(f.price(0)).toBe('0.002');
    expect(f.finish.mock.calls.map(([r])=>r.dataXBilling)).toEqual(['billable','free','free','unknown','unknown']);
  });

  it('keeps a charge for a partial response, distinguishes 404 from throttle, and honors a paused capability',async()=>{
    const f=fixture(detail(video,{result_status:'partial'}),Response.json({code:'not_found'},{status:404}),
      Response.json({code:'rate_limited'},{status:429,headers:{'Retry-After':'30'}}),
      Response.json({code:'capability_paused'},{status:503}));
    for(const code of ['WORLD_PROVIDER_RESPONSE_INVALID','WORLD_WORK_RESTRICTED','WORLD_PROVIDER_THROTTLED','WORLD_PROVIDER_HTTP_FAILED']){
      await expect(f.adapter.detail!(douyin,f.ctx)).rejects.toMatchObject({code});
    }
    expect(f.finish.mock.calls[0]![0]).toMatchObject({outcome:'failed',dataXBilling:'billable'});
    expect(f.finish.mock.calls[1]![0]).toMatchObject({outcome:'restricted',httpStatus:404});
    expect(f.release).toHaveBeenCalledWith('IGNORE',30_000);
    expect(f.release).toHaveBeenCalledWith('UNAVAILABLE',undefined);
  });

  it('skips the call and budget when the source URL is invalid or the endpoint was deferred',async()=>{
    const f=fixture();
    await expect(f.adapter.detail!({...note,sourceUrl:'https://other.example/explore/'+note.platformItemId},f.ctx))
      .rejects.toMatchObject({code:'WORLD_SOURCE_INVALID'});
    await expect(f.adapter.detail!(note,{...f.ctx,acquireEndpoint:async()=>({waitMs:1234})}))
      .rejects.toMatchObject({code:'WORLD_ENDPOINT_DEFERRED',retryAfterMs:1234});
    expect(f.beforeRequest).not.toHaveBeenCalled();
    expect(f.startCall).not.toHaveBeenCalled();
    expect(f.http).not.toHaveBeenCalled();
  });

  it('releases a probe without recording a paid request if the budget check fails before send',async()=>{
    const f=fixture();
    f.beforeRequest.mockRejectedValueOnce(new Error('budget unavailable'));
    await expect(f.adapter.detail!(note,f.ctx)).rejects.toMatchObject({code:'WORLD_PROVIDER_UNAVAILABLE'});
    expect(f.release).toHaveBeenCalledWith('IGNORE',undefined);
    expect(f.startCall).not.toHaveBeenCalled();
    expect(f.http).not.toHaveBeenCalled();
    expect(f.record).not.toHaveBeenCalled();
  });
});
