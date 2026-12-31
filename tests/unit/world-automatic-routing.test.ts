import { describe, expect, it, vi } from 'vitest';
import type { AppConfig } from '../../src/config/config.js';
import { dataXPaths, endpointId, justOnePaths, justOneSearch, tikHubCollection } from '../../src/integrations/data-providers/catalog.js';
import type { HealthReader, HealthSnapshot } from '../../src/integrations/data-providers/health.js';
import { createProviderClients } from '../../src/integrations/data-providers/request.js';
import type { CollectionContext, StartCall, WorldItem } from '../../src/integrations/collection/types.js';
import { Lease } from '../../src/modules/external-world/ledger.js';
import { createRemoteWorldProvider } from '../../src/modules/external-world/remote.js';
import { defaultProviders } from '../../src/modules/data-providers/collection.js';
import { createCollectionRegistry } from '../../src/integrations/collection/registry.js';
import { collectionRoute } from '../../src/modules/external-world/routing.js';

const config={queuePrefix:'test',justOneApiToken:'jo',tikHubApiToken:'tik',dataXApiKey:'dx'} as AppConfig;
const id='a'.repeat(24);
const note:WorldItem={platform:'xiaohongshu',platformItemId:id,sourceUrl:'https://www.xiaohongshu.com/explore/'+id};
const jo='/api/'+justOnePaths.xiaohongshu;
const tik=tikHubCollection.noteDetail;
const sample={code:'ok',meta:{result_status:'complete',billing:{currency:'USD',amount:'0.02'}},
  data:{item:{type:'image',id,text:'完整配文',title:'露营'}}};
const choice={...defaultProviders(note.platform),detail:'justone' as const,fallback:'tikhub' as const,autoSwitch:true};
const signal=new AbortController().signal;
const paused:HealthSnapshot={health:'ABNORMAL',cause:'PAUSED',officialLevel:'PAUSED',level:'PAUSED',checked:Date.now()};
const endpoint=(path:string)=>endpointId({provider:path.startsWith('/v1/')?'dataxapi':
  path.startsWith('/api/v1/')?'tikhub':'justone',method:'GET',path});

function fixture(states:Record<string,HealthSnapshot>,...responses:Response[]) {
  const reportResult=vi.fn(async()=>{});
  const fetchImpl=vi.fn<typeof fetch>(async()=>responses.shift()!);
  const calls=vi.fn<StartCall>(async()=>async()=>{});
  const health:HealthReader={getStatus:async()=>'UNKNOWN',getStatuses:async()=>({}),
    snapshots:async ids=>new Map(ids.filter(k=>states[k]).map(k=>[k,states[k]!]))};
  const clients=createProviderClients(config,fetchImpl,{reportResult});
  const remote=createRemoteWorldProvider(config,{clients,health,startCall:calls});
  const lease=new Lease({query:async()=>({rows:[{allowed:true}]})} as unknown as Lease['pool'],{
    article_id:'21',platform:note.platform,platform_item_id:id,source_url:note.sourceUrl,first_seen_at:new Date(),
    last_seen_at:new Date(),next_action:'fetch',lease_token:'current',attempts:0,providers:choice,input_hash:null,
    revoked_at:null,pending_plan:null,
  });
  const debit=vi.spyOn(lease,'beginRemoteRound').mockResolvedValue(undefined);
  return {remote,lease,debit,calls,fetchImpl,reportResult,run:()=>remote.prepare(note,signal,lease)};
}

describe('automatic collection routes',()=>{
  const video={id,type:'video',title:'视频'};
  const playable={...video,video:{url:'https://v.xhscdn.com/movie.mp4'}};

  it('carries the checked video type to the next provider without repeating generic detail',async()=>{
    const test=fixture({},Response.json({code:0,data:[{note_list:[video]}]}),
      new Response(null,{status:503}),Response.json({code:200,data:playable}));
    await expect(test.run()).resolves.toBe('transcribe');
    expect(test.calls.mock.calls.map(([r])=>r.path)).toEqual([jo,'/api/'+justOnePaths.noteVideo,tikHubCollection.noteVideoDetail]);
  });

  it('uses a healthy TikHub video endpoint before requesting another generic detail',async()=>{
    const test=fixture({},Response.json({code:200,data:video}),Response.json({code:200,data:playable}));
    test.lease.item.providers={...choice,detail:'tikhub',fallback:null};
    await expect(test.run()).resolves.toBe('transcribe');
    expect(test.calls.mock.calls.map(([r])=>r.path)).toEqual([tik,tikHubCollection.noteVideoDetail]);
  });

  it('allows another source for an identified public Douyin video without playback',async()=>{
    const work={aweme_id:'123',aweme_type:0,status:{is_private:0,is_delete:0},video:{}};
    const responses=[Response.json({code:0,data:{aweme_detail:work}}),Response.json({code:200,data:{aweme_detail:work}}),
      Response.json({...sample,data:{item:{type:'video',id:'123',ext:{video_url:'https://v1.zjcdn.com/sample.mp4'}}}})];
    const fetchImpl=vi.fn<typeof fetch>(async()=>responses.shift()!);
    const route=collectionRoute(createCollectionRegistry(config,fetchImpl),'douyin',choice);
    const item:WorldItem={platform:'douyin',platformItemId:'123',sourceUrl:'https://www.douyin.com/video/123'};
    await expect(route.resolve(item,{signal})).resolves.toMatchObject({from:'dataxapi'});
    expect(fetchImpl).toHaveBeenCalledTimes(3);
  });

  const filtered={filter_detail:{detail_msg:'deleted'}};
  it.each([
    ['tikhub',{code:200,...filtered}],['tikhub',{code:200,data:filtered}],['tikhub',{code:200,data:{data:filtered}}],
    ['dataxapi',{...sample,data:{...sample.data,private:true}}],
    ['dataxapi',{...sample,meta:{result_status:'partial'},data:{item:{...sample.data.item,private:true}}}],
  ] as const)('stops on %s restricted wrappers even in an incomplete reply %#',async(detail,body)=>{
    const test=fixture({},Response.json(body),Response.json(sample));
    test.lease.item.providers={...choice,detail,fallback:null};
    await expect(test.run()).rejects.toMatchObject({blocked:true,code:'WORLD_WORK_RESTRICTED'});
    expect(test.calls).toHaveBeenCalledTimes(1);
  });

  it('tries three physical endpoints in order and accepts DataXAPI after two failures',async()=>{
    const test=fixture({},Response.json({code:301}),new Response(null,{status:503}),Response.json(sample));
    await expect(test.run()).resolves.toMatchObject({parts:[{text:'完整配文'}]});
    expect(test.calls.mock.calls.map(([r])=>[r.path,r.reason])).toEqual([
      [jo,'regular'],[tik,'fallback'],[dataXPaths.xiaohongshu,'fallback'],
    ]);
    expect(test.reportResult).toHaveBeenCalledTimes(3);
  });

  it('skips a paused primary with no receipt or debit, allowing the next two to run',async()=>{
    const test=fixture({[endpoint(jo)]:paused},new Response(null,{status:404}),Response.json(sample));
    await test.run();
    expect(test.calls.mock.calls.map(([r])=>r.path)).toEqual([tik,dataXPaths.xiaohongshu]);
    expect(test.debit).toHaveBeenCalledTimes(2);
    expect(test.reportResult).toHaveBeenCalledTimes(2);
  });

  it('parks a fully paused work without buying a detail or consuming an attempt',async()=>{
    const test=fixture(Object.fromEntries([jo,tik,dataXPaths.xiaohongshu].map(path=>[endpoint(path),paused])));
    await expect(test.run()).rejects.toMatchObject({code:'WORLD_ENDPOINT_DEFERRED',retryAfterMs:60_000});
    for (const mock of [test.fetchImpl,test.calls,test.debit,test.reportResult]) expect(mock).not.toHaveBeenCalled();
  });

  it('keeps the manual policy independent and stops when the work itself is private',async()=>{
    const test=fixture({[endpoint(jo)]:paused},Response.json({code:0,data:[{note_list:[{id,type:'normal',is_private:true}]}]}));
    test.lease.item.providers={...choice,autoSwitch:false};
    await expect(test.run()).rejects.toMatchObject({blocked:true});
    expect(test.calls.mock.calls.map(([r])=>r.path)).toEqual([jo]);
  });

  it('never switches on an authorization failure, even if another supplier is healthy',async()=>{
    const test=fixture({},Response.json({code:0,data:[{note_list:[{id,type:'normal',is_paid:true}]}]}));
    await expect(test.run()).rejects.toMatchObject({blocked:true});
    expect(test.fetchImpl).toHaveBeenCalledTimes(1);
    expect(test.reportResult).toHaveBeenCalledWith(expect.objectContaining({outcome:'SUCCESS'}));
  });

  it('does not confuse a failed note detail with another operation, or drop an unverified source entirely',async()=>{
    const stale:HealthSnapshot={health:'UNKNOWN',level:'STALE',officialLevel:'UNHEALTHY_ZERO',checked:Date.now()-2100_000};
    const test=fixture({[endpoint(justOneSearch.xiaohongshu)]:stale},
      Response.json({code:0,data:[{note_list:[{id,type:'normal',desc:'测试内容'}]}]}));
    const last=await test.remote.prepareSearch!('xiaohongshu:topic:abc');
    expect(test.remote.searchVendors!(note.platform,choice,last)).toEqual(['tikhub','dataxapi','justone']);
    await test.run();
    expect(test.calls.mock.calls.map(([r])=>r.path)).toEqual([jo]);
  });

  it('uses the independently healthy DataXAPI track only for a confirmed single P',async()=>{
    const fetchImpl=vi.fn<typeof fetch>(async()=>Response.json({...sample,data:{item:{
      post_id:'BV1Example',type:'video',files:[{kind:'audio',url:'https://upos-sz-mirrorcos.bilivideo.com/123-1.m4s'}],
    }}}));
    const route=collectionRoute(createCollectionRegistry(config,fetchImpl),'bilibili',
      {...defaultProviders('bilibili'),autoSwitch:true});
    const item:WorldItem={platform:'bilibili',platformItemId:'1234',sourceUrl:'https://www.bilibili.com/video/av1234'};
    const work={from:'justone' as const,candidate:{declaredParts:1,mediaKey:'BV1Example',media:[{id:'123',urls:[]}],
      material:{mediaKind:'video',accessMode:'public' as const,title:'单 P',topics:[],author:'',publishedMs:0,
        description:'',coverUrl:'',parts:[]}}};
    const ctx:CollectionContext={signal,acquireEndpoint:async key=>key.includes('tikhub:')?{waitMs:3000}:{finish:async()=>{}}};
    const prepare=vi.fn(async()=>{});
    await route.preparePart(item,work,0,false,ctx,prepare);
    expect(fetchImpl).toHaveBeenCalledTimes(1);
    expect(prepare).toHaveBeenCalledTimes(1);
    work.candidate.declaredParts=2;
    work.candidate.media.push({id:'456',urls:[]});
    await expect(route.preparePart(item,work,1,false,ctx,prepare)).rejects.toMatchObject({code:'WORLD_ENDPOINT_DEFERRED'});
    expect(fetchImpl).toHaveBeenCalledTimes(1);
  });
});
