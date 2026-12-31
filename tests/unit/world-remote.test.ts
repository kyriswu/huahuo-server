import { describe, expect, it, vi } from 'vitest';
import type { StoragePort } from '../../src/modules/storage/port.js';
import { preparePart, reserveParts } from '../../src/modules/external-world/asr.js';

vi.mock('../../src/modules/external-world/asr.js',()=>({
  resumePreparation:async()=>false,
  reserveParts:vi.fn(async (_lease:Lease,_bucket:string,candidate:import('../../src/integrations/collection/types.js').WorldCandidate)=>candidate.media.map((part:{id:string},ordinal:number)=>({ordinal,part_id:part.id}))),
  preparePart:vi.fn(async (_lease:Lease,_storage:StoragePort,_part:unknown,generate:(wav:string,directory:string)=>Promise<void>)=>generate('audio.wav','fixture')),
  registerWorldAsr:vi.fn(),
}));
import { collectionCacheSecret } from '../../src/integrations/collection/registry.js';
import { collectedKey, readCollectedNote } from '../../src/modules/external-links/collected.js';
import type { AppConfig } from '../../src/config/config.js';
import { Lease } from '../../src/modules/external-world/ledger.js';
import { WorldProviderError, type WorldItem } from '../../src/modules/external-world/provider.js';
import { createRemoteWorldProvider, type RemoteDependencies } from '../../src/modules/external-world/remote.js';

const config = {
  queuePrefix:'fixture',justOneApiToken:'jo-fixture',tikHubApiToken:'tik-fixture',
  funAsr:{role:'worker',apiToken:'token-fixture',compute:{provider:'fixed',baseUrl:'https://asr.invalid'}},
} as AppConfig;
const aid = '117822780939669', bvid = 'BV1L7SFzvEvh';
const bili:WorldItem = {platform:'bilibili',platformItemId:aid,sourceUrl:'https://www.bilibili.com/video/av'+aid};
const aweme = '7591234567890123456';
const dy:WorldItem = {platform:'douyin',platformItemId:aweme,sourceUrl:'https://www.douyin.com/video/'+aweme};
const first = {platform:dy.platform,page:1,offset:0,limit:1,keyword:'球类',tagId:'local'};
const tik = <T>(data:T)=>({code:200,data:{code:0,data}});
const manifest = tik({
  arc:{aid,bvid,title:'网球',owner:{name:'教练'},pubdate:1790000000,rights:{pay:0},state:0,videos:2},
  pages:[{page:2,cid:222},{page:1,cid:111}],
});
const stream = (cid:number)=>tik({cid,bvid,dash:{audio:[
  {baseUrl:'https://upos-sz-mirrorcos.bilivideo.com/'+cid+'.m4s',codecs:'mp4a.40.2'},
]}});
const alternative = {
  bvid,cid:111,videoData:{...manifest.data.data.arc,cid:111,pages:manifest.data.data.pages},
  dash_info:{cid:111,dash:{audio:[
    {baseUrl:'https://upos-sz-mirrorcos.bilivideo.com/alternative.m4s',codecs:'mp4a.40.2'},
  ]}},
};
const video = (origin:string)=>({
  aweme_id:aweme,aweme_type:0,status:{is_private:false,is_delete:false},
  desc:'发球训练',create_time:1790000000,author:{nickname:'教练'},
  video:{play_addr_h264:{url_list:['https://v.zjcdn.com/'+origin+'.mp4?sig=private']}},
});
const search = {code:0,data:{business_data:[{type:1,data:{aweme_info:video('search')}}],business_config:{has_more:0}}};
const detail = {code:0,data:{aweme_detail:video('detail')}};
const throttle = ()=>new Response('sensitive',{status:429,headers:{'retry-after':'35'}});

// Exercise provider parsers, cache, source guards and ordered preparation.
function fixture(item:WorldItem,...responses:unknown[]) {
  const steps:string[] = [];
  const state = {allowed:true,cacheValue:'',badDownloads:0,cooling:false};
  const query = vi.fn(async()=>({rows:[{allowed:state.allowed,cooling:state.cooling ? 1 : 0}]}));
  const pool = {query} as unknown as Lease['pool'];
  const lease = new Lease(pool,{
    article_id:'21',platform:item.platform,platform_item_id:item.platformItemId,source_url:item.sourceUrl,
    first_seen_at:new Date(),last_seen_at:new Date(),next_action:'fetch',lease_token:'lease',attempts:0,
    providers:item.platform==='bilibili'?{search:'tikhub',detail:'tikhub',fallback:'justone',media:'tikhub'}:undefined,
    input_hash:null,revoked_at:null,pending_plan:null,
  });
  const begin = vi.spyOn(lease,'beginRemoteRound').mockResolvedValue(undefined);
  const cache = {
    get:async()=>state.cacheValue,
    set:vi.fn(async(_id:string,value:string)=>{state.cacheValue=value;return 'OK';}),
  };
  const fetchImpl:typeof fetch = async(input)=>{
    const url = new URL(String(input));
    const cid = url.searchParams.get('cid');
    steps.push(url.pathname.split('/').pop()! + (cid ? '-'+cid : ''));
    if (url.hostname==='asr.invalid') throw new Error('Unexpected synchronous ASR');
    const response = responses.shift();
    if (typeof response==='function') return response(state);
    return response instanceof Response ? response : Response.json(response);
  };
  const audio:RemoteDependencies['audio'] = async(_platform,urls)=>{
    steps.push(new URL(urls[0]!).pathname);
    if (state.badDownloads>0) {
      state.badDownloads--;
      throw new WorldProviderError('WORLD_MEDIA_UNAVAILABLE');
    }
  };
  const target={storage:{} as StoragePort,bucket:'fixture'};
  const startCall=vi.fn<NonNullable<RemoteDependencies['startCall']>>(async()=>async()=>{});
  const provider = createRemoteWorldProvider(config,{fetchImpl,audio,target,startCall,cache:cache as unknown as RemoteDependencies['cache']});
  return {steps,state,cache,lease,provider,begin,query,startCall,
    prepare:()=>provider.prepare(item,lease.signal,lease),
    list:async()=>{
      const page=await provider.list(first,lease.signal);
      await page.cacheSelected?.(page.items.map(hit=>hit.platformItemId));
      return page;
    },
    read:()=>provider.detail(item,lease.signal,lease)};
}

describe('external world remote provider with simulated vendors, cache, audio and handoff',()=>{
  it('keeps staged notes readable when the collection worker gains DataXAPI credentials',()=>{
    expect(collectionCacheSecret({...config,dataXApiKey:'dx'})).toBe(collectionCacheSecret(config));
    expect(collectionCacheSecret({dataXApiKey:'dx'} as AppConfig)).toBeTruthy();
  });

  it('does not debit a cached directory while all eligible requests are paused',async()=>{
    const {lease,state,begin,startCall,cache}=fixture(bili);
    lease.item.providers={search:'tikhub',detail:'tikhub',media:'tikhub',fallback:null,autoSwitch:true};
    const upstream=vi.fn<typeof fetch>(async()=>Response.json(manifest));
    const target={storage:{} as StoragePort,bucket:'fixture'};
    const deps={fetchImpl:upstream,target,cache:cache as unknown as RemoteDependencies['cache'],startCall};
    const blocked={getStatus:async()=>'ABNORMAL' as const,getStatuses:async()=>({})};
    const warm=createRemoteWorldProvider({...config,justOneApiToken:''},{...deps,
      health:{...blocked,getStatus:async key=>key.includes('fetch_one_video')?'NORMAL':'ABNORMAL'}});
    await expect(warm.detail(bili,lease.signal,lease)).rejects.toMatchObject({code:'WORLD_ENDPOINT_DEFERRED'});
    expect(state.cacheValue).toBeTruthy();
    begin.mockClear();
    startCall.mockClear();
    const next=createRemoteWorldProvider({...config,justOneApiToken:''},{...deps,health:blocked});
    await expect(next.detail(bili,lease.signal,lease)).rejects.toMatchObject({code:'WORLD_ENDPOINT_DEFERRED'});
    expect(begin).not.toHaveBeenCalled();
    expect(startCall).not.toHaveBeenCalled();
    expect(upstream).toHaveBeenCalledTimes(1);
  });

  it.each([false,true])('uses TikHub search media before buying a detail refresh (expired URL: %s)',async stale=>{
    const {provider,lease,steps,state,read}=fixture(dy,tik(search.data),tik(detail.data));
    const policy={search:'tikhub',detail:'tikhub',fallback:null,media:null};
    lease.item.providers=policy;
    const page=await provider.list(first,lease.signal,policy);
    await page.cacheSelected!([aweme]);
    state.badDownloads=stale?1:0;
    await expect(read()).resolves.toBe('waiting_asr');
    expect(steps).toEqual(['fetch_video_search_v2','/search.mp4',...(stale?['fetch_one_video','/detail.mp4']:[])]);
  });

  it('defers playback writes until selection and writes at most once per selected ID',async()=>{
    const hits=search.data.business_data;
    const {provider,lease,cache}=fixture(dy,{...search,data:{...search.data,business_data:[...hits,...hits]}});
    const page=await provider.list(first,lease.signal);
    expect(cache.set).not.toHaveBeenCalled();
    await page.cacheSelected!(['unrelated']);
    expect(cache.set).not.toHaveBeenCalled();
    await page.cacheSelected!([aweme]);
    expect(cache.set).toHaveBeenCalledTimes(1);
  });

  it('can still fetch details after a playback cache write fails',async()=>{
    const {list,cache,steps,read}=fixture(dy,search,detail);
    cache.set.mockRejectedValueOnce(new Error('redis down'));
    await list();
    await read();
    expect(steps).toEqual(['v4','v2','/detail.mp4']);
  });

  it('defaults to TikHub search and JustOneAPI details, requesting playback only for the missing part',async()=>{
    const card={param:aid,goto:'av',av:{title:'网球',author:'教练'}};
    const {read,steps,lease,provider} = fixture(bili,tik({items:[card]}),{code:0,data:alternative},
      stream(222));
    lease.item.providers=undefined;
    const page=await provider.list({...first,platform:'bilibili'},lease.signal);
    expect(page.items).toEqual([{platformItemId:aid,sourceUrl:bili.sourceUrl}]);
    expect(await read()).toBe('waiting_asr');
    expect(steps).toEqual(['fetch_search_by_type','v2','/alternative.m4s',
      'fetch_video_playurl-222','/222.m4s']);
  });

  it('uses independent playback after a bad embedded URL without requesting the same directory twice',async()=>{
    const single = {...alternative,videoData:{...alternative.videoData,videos:1,pages:[{page:1,cid:111}]}};
    const {read,steps,lease,state} = fixture(bili,{code:0,data:single},stream(111));
    lease.item.providers=undefined;
    state.badDownloads=1;
    expect(await read()).toBe('waiting_asr');
    expect(steps).toEqual(['v2','/alternative.m4s','fetch_video_play_info','/111.m4s']);
  });

  it('only consults the alternative detail endpoint on transient failures, never on a restricted work',async()=>{
    const denied = fixture(bili,{code:0,data:{...alternative,is_paid:true}});
    denied.lease.item.providers=undefined;
    await expect(denied.read()).rejects.toMatchObject({blocked:true});
    expect(denied.steps).toEqual(['v2']);
    const retry = fixture(bili,new Response('',{status:503}),manifest,stream(111),stream(222));
    retry.lease.item.providers=undefined;
    await expect(retry.read()).resolves.toBe('waiting_asr');
    expect(retry.steps.slice(0,3)).toEqual(['v2','fetch_one_video','fetch_video_playurl-111']);
  });

  it('never reuses encrypted media after a provider change and rejects an invalid policy before a request',async()=>{
    const {read,list,steps,lease} = fixture(dy,search,detail);
    await list();
    lease.item.providers={search:'justone',detail:'justone',fallback:'justone',media:null};
    await expect(read()).rejects.toThrow('WORLD_ROUTE_INVALID');
    lease.item.providers={search:'tikhub',detail:'justone',fallback:null,media:null};
    expect(await read()).toBe('waiting_asr');
    expect(steps).toEqual(['v4','v2','/detail.mp4']);
  });

  it('prepares Bilibili parts in page order and hands off once',async()=>{
    vi.mocked(reserveParts).mockClear();
    const {read,steps} = fixture(bili,manifest,stream(111),stream(222));
    expect(await read()).toBe('waiting_asr');
    expect(steps).toEqual(['fetch_one_video','fetch_video_playurl-111','/111.m4s',
      'fetch_video_playurl-222','/222.m4s']);
    expect(vi.mocked(reserveParts).mock.calls[0]![2].media.map((p:{id:string})=>p.id)).toEqual(['111','222']);
  });

  it('refreshes failed P1 media once via JustOneAPI and continues with the original P2',async()=>{
    const {state,read,steps,begin} = fixture(bili,manifest,stream(111),{code:0,data:alternative},
      stream(222));
    state.badDownloads=1;
    expect(await read()).toBe('waiting_asr');
    expect(steps).toEqual(['fetch_one_video','fetch_video_playurl-111','/111.m4s','v2','/alternative.m4s',
      'fetch_video_playurl-222','/222.m4s']);
    // Each outbound API call checks the same lease. The lease counts the round once.
    expect(begin).toHaveBeenCalledTimes(4);
  });

  it.each([
    [{...alternative,bvid:'BV1Wrong'},'WORLD_WORK_INVALID'],
    [{...alternative,videoData:{...alternative.videoData,aid:'123'}},'WORLD_WORK_INVALID'],
    [{...alternative,dash_info:{...alternative.dash_info,cid:222}},'WORLD_WORK_INVALID'],
    [{...alternative,p:2},'WORLD_WORK_INVALID'],
    [{...alternative,dash_info:{...alternative.dash_info,is_preview:1}},'WORLD_WORK_RESTRICTED'],
  ] as const)('rejects a mismatched or restricted detail before downloading case %#',async(data,code)=>{
    const {state,read,steps} = fixture(bili,manifest,stream(111),{code:0,data});
    state.badDownloads=1;
    await expect(read()).rejects.toMatchObject({code,blocked:true});
    expect(steps.at(-1)).toBe('v2');
  });

  it('does not use the first part as a substitute for the second',async()=>{
    const later = fixture(bili,manifest,stream(111),stream(222));
    vi.mocked(preparePart).mockImplementationOnce(async (_lease,_storage,_part,generate)=>{
      await generate('audio.wav','fixture');
      later.state.badDownloads=1;
    });
    await expect(later.read()).rejects.toMatchObject({code:'WORLD_MEDIA_UNAVAILABLE'});
    expect(later.steps.at(-1)).toBe('/222.m4s');
  });

  it('rechecks the source before paying for replacement media',async()=>{
    const {read,steps} = fixture(bili,manifest,(state:{allowed:boolean,badDownloads:number})=>{
      state.allowed=false;
      state.badDownloads=1;
      return Response.json(stream(111));
    });
    await expect(read()).rejects.toMatchObject({code:'WORLD_SOURCE_PAUSED'});
    expect(steps).not.toContain('v2');
  });

  it('checks the source again before the next paid stream request',async()=>{
    const {read,steps,state} = fixture(bili,manifest,stream(111));
    vi.mocked(preparePart).mockImplementationOnce(async (_lease,_storage,_part,generate)=>{
      await generate('audio.wav','fixture');
      state.allowed=false;
    });
    await expect(read()).rejects.toMatchObject({code:'WORLD_SOURCE_PAUSED'});
    expect(steps).toEqual(['fetch_one_video','fetch_video_playurl-111','/111.m4s']);
  });

  it('does not start a cached download after the remote round limit',async()=>{
    const {list,read,steps,begin} = fixture(dy,search);
    await list();
    begin.mockRejectedValueOnce(new WorldProviderError('WORLD_REMOTE_ROUND_LIMIT',true));
    await expect(read()).rejects.toThrow('WORLD_REMOTE_ROUND_LIMIT');
    expect(steps).toEqual(['v4']);
  });

  it('does not download a cached search video after the topic is paused',async()=>{
    const {list,read,steps,state,begin} = fixture(dy,search);
    await list();
    state.allowed=false;
    await expect(read()).rejects.toThrow('WORLD_SOURCE_PAUSED');
    expect(steps).toEqual(['v4']);
    expect(begin).not.toHaveBeenCalled();
  });

  it('keeps a TikHub row token only for selected public IDs, including rediscovered notes',async()=>{
    const id='a'.repeat(24), other='b'.repeat(24);
    const hit=(id:string)=>({model_type:'note',id,note_card:{type:'normal'},xsec_token:'raw+token='});
    const {provider,lease,cache,state}=fixture(dy,tik({items:[hit(id),hit(other),hit(id)],has_more:false}));
    const page=await provider.list({...first,platform:'xiaohongshu'},lease.signal,
      {search:'tikhub',detail:'tikhub',fallback:null,media:null});
    expect(JSON.stringify(page)).not.toContain('raw+token');
    expect(cache.set).not.toHaveBeenCalled();
    await page.cacheSelected!([], [id]);
    expect(cache.set).toHaveBeenCalledExactlyOnceWith(collectedKey('fixture',id),expect.any(String),'EX',2592000);
    expect(state.cacheValue).not.toContain('raw+token');
    const read=(note:string)=>readCollectedNote(cache as unknown as RemoteDependencies['cache'],
      'fixture',collectionCacheSecret(config),note);
    expect(await read(id)).toContain('xsec_token=raw%2Btoken%3D');
    expect(await read(other)).toBeUndefined();
    state.cacheValue='corrupt';
    expect(await read(id)).toBeUndefined();
  });

  it('rejects conflicting wrapper identity or tokens without staging an address',async()=>{
    const id='d'.repeat(24);
    const note={id,type:'normal',xsec_token:'valid'};
    const {provider,lease,cache}=fixture(dy,{code:0,data:{items:[
      {model_type:'note',id:'e'.repeat(24),note},{model_type:'note',note,xsec_token:'wrong'},
      {model_type:'note',note:{...note,xsec_token:'invalid token'}},
    ]}});
    const page=await provider.list({...first,platform:'xiaohongshu'},lease.signal);
    await page.cacheSelected!([id]);
    expect(cache.set).not.toHaveBeenCalled();
  });

  it('offers detail tokens without making a cache outage fail collection',async()=>{
    const id='697c0eee000000000a03c308';
    const item:WorldItem={platform:'xiaohongshu',platformItemId:id,sourceUrl:'https://www.xiaohongshu.com/explore/'+id};
    const {prepare,cache}=fixture(item,tik([{note_list:[{id,type:'normal',desc:'正文',xsec_token:'private-token'}]}]));
    cache.set.mockRejectedValueOnce(new Error('offline'));
    const result=await prepare();
    expect(result).toMatchObject({parts:[{text:'正文'}]});
    expect(JSON.stringify(result)).not.toContain('private-token');
    expect(cache.set).toHaveBeenCalledTimes(1);
  });

  it('uses the full note body without downloading media, caching playback or calling ASR',async()=>{
    const id = '697c0eee000000000a03c308';
    const item:WorldItem = {platform:'xiaohongshu',platformItemId:id,sourceUrl:'https://www.xiaohongshu.com/explore/'+id};
    const {prepare,steps,cache,state} = fixture(item,tik([{note_list:[{
      id,type:'normal',desc:'图文正文',title:'网球',user:{nickname:'教练'},timestamp:1790000000,
    }]}]));
    state.cooling=true;
    await expect(prepare()).resolves.toMatchObject({parts:[{part:'body',origin:'platform',text:'图文正文'}]});
    expect(steps).toEqual(['get_note_detail']);
    expect(cache.set).not.toHaveBeenCalled();
  });

  it.each([false,true])('refreshes a selected video directly only when the cached URL fails (expired: %s)',async stale=>{
    const id='697c0eee000000000a03c308';
    const item:WorldItem={platform:'xiaohongshu',platformItemId:id,sourceUrl:'https://www.xiaohongshu.com/explore/'+id};
    const note={id,type:'video',title:'网球',video:{url:'https://sns-v11.rednotecdn.com/search.mp4'}};
    const page = {items:[{model_type:'note',note}],has_more:false};
    const refresh = [{note_list:[{...note,video:{url:'https://sns-v28.rednotecdn.com/refreshed.mp4'}}]}];
    const {provider,lease,prepare,read,steps,state}=fixture(item,tik(page),tik(refresh));
    const policy={search:'tikhub',detail:'tikhub',fallback:null,media:null};
    lease.item.providers=policy;
    const result=await provider.list({...first,platform:item.platform},lease.signal,policy);
    await result.cacheSelected!([id]);
    await expect(prepare()).resolves.toBe('transcribe');
    state.badDownloads=stale?1:0;
    await expect(read()).resolves.toBe('waiting_asr');
    expect(steps).toEqual(['search_notes','/search.mp4',...(stale?['get_video_note_detail','/refreshed.mp4']:[])]);
  });

  it('hands a mixed-feed video to the audio worker without a second lookup',async()=>{
    const id='697c0eee000000000a03c308';
    const item:WorldItem={platform:'xiaohongshu',platformItemId:id,sourceUrl:'https://www.xiaohongshu.com/explore/'+id};
    const note={id,type:'video',title:'网球',user:{nickname:'教练'},timestamp:1790000000,
      video_info_v2:{media:{stream:{h264:[{master_url:'https://sns-video-al.xhscdn.com/video.mp4'}]}}}};
    const {prepare,read,steps,cache,begin}=fixture(item,tik([{note_list:[note]}]));
    await expect(prepare()).resolves.toBe('transcribe');
    expect(steps).toEqual(['get_note_detail']);
    expect(cache.set).toHaveBeenCalledTimes(1);
    begin.mockClear();
    await expect(read()).resolves.toBe('waiting_asr');
    expect(steps).toEqual(['get_note_detail','/video.mp4']);
  });

  it('also captures a token returned when a stale playback URL forces a new detail request',async()=>{
    const id='697c0eee000000000a03c308';
    const item:WorldItem={platform:'xiaohongshu',platformItemId:id,sourceUrl:'https://www.xiaohongshu.com/explore/'+id};
    const detail=(name:string)=>tik([{note_list:[{
      id,type:'video',title:'网球',user:{nickname:'教练'},timestamp:1790000000,
      ...(name==='fresh' && {xsec_token:'fresh-token'}),
      video_info_v2:{media:{stream:{h264:[{master_url:'https://sns-video-al.xhscdn.com/'+name+'.mp4'}]}}},
    }]}]);
    const {prepare,read,steps,cache,state,startCall}=fixture(item,detail('stale'),detail('fresh'));
    await expect(prepare()).resolves.toBe('transcribe');
    state.badDownloads=1;
    await expect(read()).resolves.toBe('waiting_asr');
    expect(steps).toEqual(['get_note_detail','/stale.mp4','get_video_note_detail','/fresh.mp4']);
    expect(startCall.mock.calls.map(([req])=>[req.reason,req.path])).toEqual([
      ['regular','/api/v1/xiaohongshu/app_v2/get_note_detail'],
      ['refresh','/api/v1/xiaohongshu/app_v2/get_video_note_detail'],
    ]);
    expect(JSON.stringify(startCall.mock.calls)).not.toContain('fresh-token');
    expect(cache.set).toHaveBeenLastCalledWith(collectedKey('fixture',id),expect.any(String),'EX',2592000);
    expect(state.cacheValue).not.toContain('fresh-token');
  });

  it('keeps playback out of discovery records and hands the cached video to storage',async()=>{
    const {list,read,steps,cache,state} = fixture(dy,search);
    expect((await list()).items).toEqual([{platformItemId:aweme,sourceUrl:dy.sourceUrl}]);
    expect(cache.set).toHaveBeenCalledWith(expect.any(String),expect.any(String),'EX',900);
    expect(state.cacheValue).not.toContain('sig=private');
    await expect(read()).resolves.toBe('waiting_asr');
    expect(steps).toEqual(['v4','/search.mp4']);
  });

  it('does not accept encrypted playback copied to a different work',async()=>{
    const {list,state} = fixture(dy,search);
    await list();
    const other = '7591234567890123457';
    const recipient = fixture({
      platform:'douyin',platformItemId:other,sourceUrl:'https://www.douyin.com/video/'+other,
    },throttle());
    expect(state.cacheValue).toBeTruthy();
    // A cache returning data for the wrong key must trigger the usual detail path.
    recipient.state.cacheValue=state.cacheValue;
    await expect(recipient.read()).rejects.toMatchObject({code:'WORLD_PROVIDER_THROTTLED',retryAfterMs:35000});
    expect(recipient.steps).toEqual(['v2']);
  });

  it.each(['corrupt','expired'])('recovers from a %s playback entry using one detail lookup',async reason=>{
    const {list,read,steps,state} = fixture(dy,search,detail);
    await list();
    expect(state.cacheValue.length).toBeGreaterThan(0);
    if (reason==='corrupt') state.cacheValue='invalid-ciphertext';
    const now = Date.now();
    const clock = vi.spyOn(Date,'now').mockReturnValue(now+(reason==='expired'?901000:0));
    try {
      expect(await read()).toBe('waiting_asr');
      expect(steps).toEqual(['v4','v2','/detail.mp4']);
    } finally { clock.mockRestore(); }
  });

  it.each([1,2])('refreshes stale URLs once even when %i downloads fail',async failures=>{
    const {list,read,steps,state} = fixture(dy,search,detail);
    await list();
    state.badDownloads=failures;
    if (failures===1) expect(await read()).toBe('waiting_asr');
    else await expect(read()).rejects.toMatchObject({code:'WORLD_MEDIA_UNAVAILABLE'});
    expect(steps).toEqual(['v4','/search.mp4','v2','/detail.mp4']);
  });

  it('stops before billing on an absent or unrelated lease, paused source or aborted signal',async()=>{
    const {read,provider,steps,state,lease,begin} = fixture(dy);
    await expect(provider.detail(dy,lease.signal)).rejects.toThrow('WORLD_LEASE_REQUIRED');
    await expect(provider.detail(bili,lease.signal,lease)).rejects.toThrow('WORLD_LEASE_REQUIRED');
    state.allowed=false;
    await expect(read()).rejects.toThrow('WORLD_SOURCE_PAUSED');
    state.allowed=true;
    await expect(provider.detail(dy,AbortSignal.abort(new Error('stop')),lease)).rejects.toThrow('stop');
    expect(steps).toEqual([]);
    expect(begin).not.toHaveBeenCalled();
  });

  it('keeps the round limit terminal and does not issue a detail request after budget denial',async()=>{
    const {read,steps,begin} = fixture(bili);
    begin.mockRejectedValueOnce(new WorldProviderError('WORLD_REMOTE_ROUND_LIMIT',true));
    await expect(read()).rejects.toMatchObject({code:'WORLD_REMOTE_ROUND_LIMIT',blocked:true});
    expect(steps).toEqual([]);
  });
});
