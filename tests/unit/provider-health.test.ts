import {afterEach,describe,expect,it,vi} from 'vitest';
import {createLinkProvider} from '../../src/modules/external-links/provider.js';
import {JustOneApiAdapter} from '../../src/integrations/justone-api.js';
import {collectionRequest} from '../../src/integrations/collection/http.js';
import {collectionRoute} from '../../src/modules/external-world/routing.js';
import {createJustOneAdapter} from '../../src/integrations/collection/justone.js';
import {createTikHubAdapter} from '../../src/integrations/collection/tikhub.js';
import {dataXPaths,endpointId,justOnePaths,tikHubCollection} from '../../src/integrations/data-providers/catalog.js';
import {ProviderHealth,type HealthReporter,type Observation} from '../../src/integrations/data-providers/health.js';
import {createProviderClients,ProviderClient} from '../../src/integrations/data-providers/request.js';
import {protocols} from '../../src/integrations/data-providers/protocol.js';
import {ProviderStatus} from '../../src/integrations/data-providers/status.js';
import type {Dependencies} from '../../src/plugins/dependencies.js';

const path='/api/'+justOnePaths.douyin;
const id=endpointId({provider:'justone',path,method:'GET'});
const videoId=endpointId({provider:'dataxapi',path:dataXPaths.noteVideo,method:'GET'});
const signal=new AbortController().signal;
const fixture=()=>{
  const store=new Map<string,string>();
  const cache={get:async (key:string)=>store.get(key)??null,set:async (key:string,value:string)=>{
    store.set(key,value);return 'OK';
  }} as Dependencies['cache'];
  const status=new ProviderStatus('fixture',cache);
  return {status,health:status.health,store};
};
const record=(health:ProviderHealth,sample:string,outcome:Observation['outcome']='FAILURE')=>
  health.reportResult({id,sample,at:Date.now(),outcome});
afterEach(()=>{vi.restoreAllMocks();});

describe('technical health per physical endpoint',()=>{
  it.each([
    ['justone',429,503,'IGNORE'],['justone',401,301,'IGNORE'],['dataxapi',403,'timeout','IGNORE'],
    ['justone',200,0,'SUCCESS'],['justone',200,301,'FAILURE'],['justone',200,503,'FAILURE'],
    ['justone',200,500,'FAILURE'],['justone',200,302,'IGNORE'],['justone',200,601,'IGNORE'],
    ['justone',200,300,'UNAVAILABLE'],['justone',404,300,'IGNORE'],['justone',200,404,'IGNORE'],['justone',200,999,'IGNORE'],
    ['tikhub',200,300,'IGNORE'],['justone',200,'300','IGNORE'],
    ['tikhub',500,undefined,'FAILURE'],['tikhub',429,undefined,'IGNORE'],['tikhub',200,200,'SUCCESS'],
    ['dataxapi',503,'capability_paused','UNAVAILABLE'],['dataxapi',500,'settlement_unknown','IGNORE'],
    ['dataxapi',502,'cursor_unavailable','IGNORE'],['dataxapi',502,'upstream_failed','FAILURE'],
    ['dataxapi',504,'timeout','FAILURE'],['dataxapi',404,'not_found','IGNORE'],
  ] as const)('classifies %s HTTP %s code %s as %s',(vendor,http,code,expected)=>{
    expect(protocols[vendor].classify(http,code)).toBe(expected);
  });

  it('deduplicates across retries, ages out old failures and recovers through real traffic',async()=>{
    const {health}=fixture();
    let now=Date.now();
    vi.spyOn(Date,'now').mockImplementation(()=>now);
    await record(health,'old');
    now+=300001;
    for(const sample of ['a','a','a','b']) await record(health,sample);
    expect(await health.getStatus(id)).toBe('UNKNOWN');
    await record(health,'ignored','IGNORE');
    await record(health,'c');
    await health.publish(id,{at:now,level:'HEALTHY'});
    expect(await health.getStatuses([id,videoId,'missing'])).toEqual({[id]:'ABNORMAL',[videoId]:'UNKNOWN',missing:'UNKNOWN'});
    await record(health,'d','IGNORE');
    expect(await health.getStatus(id)).toBe('ABNORMAL');
    now+=300001;
    expect(await health.getStatus(id)).toBe('UNKNOWN');
    await record(health,'e','FAILURE');
    expect(await health.getStatus(id)).toBe('UNKNOWN');
    await record(health,'f','SUCCESS');
    await health.publish(id,{at:now,level:'UNHEALTHY_ZERO'});
    expect(await health.getStatus(id)).toBe('NORMAL');
    now+=300001;
    expect(await health.getStatus(id)).toBe('UNKNOWN');
  });

  it('ignores stale checks and server-level outages, and shares a single DataXAPI catalog',async()=>{
    const {status,health,store}=fixture();
    const now=Date.now();
    const fake=vi.fn<typeof fetch>(async input=>{
      const url=new URL(String(input));
      if (url.hostname==='api.tikhub.io') return Response.json({status:'degraded'});
      if (url.hostname==='api.dataxapi.com') return Response.json({code:'ok',data:{live:{
        as_of:new Date(now).toISOString(),status:{'xiaohongshu.videos.get':'paused','bilibili.videos.media.get':'available'},
      }}});
      return Response.json({code:0,data:{api:url.searchParams.get('api'),level:'UNHEALTHY_ZERO',lastCheckedAt:now-300000}});
    });
    await status.checkOfficial(fake);
    expect(fake.mock.calls.filter(([url])=>String(url).includes('dataxapi.com'))).toHaveLength(1);
    const tik=endpointId({provider:'tikhub',path:tikHubCollection.noteSearch,method:'GET'});
    expect(await health.getStatuses([id,tik,videoId])).toEqual({[id]:'UNKNOWN',[tik]:'UNKNOWN',[videoId]:'ABNORMAL'});
    expect([...store.values()].every(value=>!value.includes('xiaohongshu.videos.get'))).toBe(true);
    expect((await status.report()).operations.find(row=>row.path===dataXPaths.bilibili)?.health).toBe('NORMAL');
  });

  it('keeps an explicit pause through a failed check, then expires it without probing a paid API',async()=>{
    const {health,store}=fixture();
    const at=Date.now();
    await health.publish(videoId,{at,level:'PAUSED'});
    await health.publish(videoId,{at:at+1,level:'ERROR'});
    expect(await health.getStatus(videoId)).toBe('ABNORMAL');
    vi.spyOn(Date,'now').mockReturnValue(at+180001);
    expect(await health.getStatus(videoId)).toBe('UNKNOWN');
    store.set([...store.keys()][0]!,'null');
    expect(await health.getStatus(videoId)).toBe('UNKNOWN');
    await health.reportResult({id:videoId,at:Date.now(),sample:'request',outcome:'UNAVAILABLE'});
    expect(await health.getStatus(videoId)).toBe('ABNORMAL');
    expect(await health.getStatus(id)).toBe('UNKNOWN');
  });

  it('preserves local budget checks and accepts a successful request while marked abnormal',async()=>{
    const {health}=fixture();
    const now=Date.now();
    for (const [sample,offset] of [['a',0],['b',200],['c',100]] as const) {
      await health.reportResult({id,sample,outcome:'FAILURE',at:now-offset});
    }
    expect(await health.getStatus(id)).toBe('ABNORMAL');
    const http=vi.fn<typeof fetch>(async()=>Response.json({code:0,data:[]}));
    const request=collectionRequest(new ProviderClient('justone','test',http,health));
    const beforeRequest=async()=>{throw new Error('budget');};
    await expect(request(path,{}, {signal,beforeRequest})).rejects.toThrow('budget');
    expect(http).not.toHaveBeenCalled();
    expect(await health.getStatus(id)).toBe('ABNORMAL');
    await request(path,{}, {signal});
    expect(http).toHaveBeenCalledTimes(1);
    expect(await health.getStatus(id)).toBe('NORMAL');
  });

  it('shares status across three callers without blocking calls or bypassing receipts',async()=>{
    const {health,status,store}=fixture();
    const http=vi.fn<typeof fetch>(async()=>Response.json({code:503,private:'do not save'}));
    const clients=createProviderClients({justOneApiToken:'secret'},http,health);
    const collect=collectionRequest(clients.justone,status.recordCollection);
    const links=new JustOneApiAdapter(clients.justone,status.record);
    const lookup=createLinkProvider({justOneApiToken:'secret',externalLinkProviders:{douyin:'justone'}},http,status.recordAccess,clients);
    const url='https://www.douyin.com/video/';
    await expect(collect(path,{videoId:'111'},{signal})).rejects.toThrow();
    await expect(links.resolve('douyin',url+'222',signal)).rejects.toThrow();
    await lookup({platform:'douyin',itemId:'333'},signal);
    expect(await health.getStatus(id)).toBe('ABNORMAL');
    const beforeRequest=vi.fn(),startCall=vi.fn();
    await expect(collect(path,{videoId:'444'},{signal,beforeRequest,startCall})).rejects.toMatchObject({code:'WORLD_PROVIDER_REJECTED_503'});
    await expect(links.resolve('douyin',url+'555',signal)).rejects.toMatchObject({code:'LINK_PROVIDER_UNAVAILABLE'});
    await lookup({platform:'douyin',itemId:'666'},signal);
    expect(http).toHaveBeenCalledTimes(6);
    expect(beforeRequest).toHaveBeenCalledTimes(1);
    expect(startCall).toHaveBeenCalledTimes(1);
    expect(JSON.stringify([...store])).not.toMatch(/secret|do not save|videoId|douyin\.com/);
    const rows=(await status.report()).operations.filter(row=>row.path===path);
    expect(rows).toHaveLength(3);
    expect(rows.every(row=>row.health==='ABNORMAL')).toBe(true);
  });

  it('leaves selection to the caller even if an official report marks the primary unavailable',async()=>{
    const {health}=fixture();
    await health.publish(id,{at:Date.now(),level:'UNHEALTHY_ZERO'});
    expect(await health.getStatus(id)).toBe('ABNORMAL');
    const data={aweme_detail:{
      aweme_id:'123',aweme_type:0,status:{is_delete:false,is_private:false},desc:'video',
      video:{play_addr:{url_list:['https://v1.zjcdn.com/test.mp4']}},
    }};
    const http=vi.fn<typeof fetch>()
      .mockResolvedValueOnce(Response.json({code:0,data}))
      .mockResolvedValueOnce(new Response(null,{status:503}))
      .mockResolvedValueOnce(Response.json({code:200,data}))
      .mockResolvedValueOnce(new Response(null,{status:503}));
    const clients=createProviderClients({justOneApiToken:'fixture',tikHubApiToken:'fixture'},http,health);
    const registry={cacheSecret:'test',adapters:{
      justone:createJustOneAdapter(clients.justone),tikhub:createTikHubAdapter(clients.tikhub),
    }};
    const item={platform:'douyin',platformItemId:'123',sourceUrl:'https://www.douyin.com/video/123'} as const;
    const policy={search:'justone',detail:'justone',fallback:'tikhub',media:null};
    const startCall=vi.fn(async()=>async()=>{});
    const route=collectionRoute(registry,'douyin',policy);
    await expect(route.resolve(item,{signal,startCall})).resolves.toMatchObject({from:'justone'});
    expect(http).toHaveBeenCalledTimes(1);
    expect(await health.getStatus(id)).toBe('NORMAL');
    await expect(route.resolve(item,{signal,startCall})).resolves.toMatchObject({from:'tikhub'});
    expect(startCall).toHaveBeenCalledTimes(3);
    expect(startCall).toHaveBeenLastCalledWith(expect.objectContaining({provider:'tikhub',reason:'fallback'}));
    const noBackup=collectionRoute(registry,'douyin',{...policy,fallback:null});
    await expect(noBackup.resolve(item,{signal})).rejects.toThrow('WORLD_PROVIDER_HTTP_FAILED');
    expect(http.mock.calls.map(([url])=>new URL(String(url)).hostname)).toEqual([
      'api.justoneapi.com','api.justoneapi.com','api.tikhub.io','api.justoneapi.com',
    ]);
  });

  it('keeps status queries read-only and never consults the health cache before dispatch',async()=>{
    const {health,store}=fixture();
    await health.publish(videoId,{at:Date.now(),level:'PAUSED'});
    const before=[...store];
    expect(await health.getStatus(videoId)).toBe('ABNORMAL');
    expect(await health.getStatuses([videoId,id])).toEqual({[videoId]:'ABNORMAL',[id]:'UNKNOWN'});
    expect([...store]).toEqual(before);
    const read=vi.spyOn(health,'getStatus');
    const batch=vi.spyOn(health,'getStatuses');
    const http=vi.fn<typeof fetch>(async()=>Response.json({code:'capability_paused'},{status:503}));
    const client=new ProviderClient('dataxapi','test',http,health);
    const reply=await client.request(dataXPaths.noteVideo,{id:'123'},{signal,timeoutMs:1000});
    expect(reply.response.status).toBe(503);
    expect(http).toHaveBeenCalledTimes(1);
    expect(read).not.toHaveBeenCalled();
    expect(batch).not.toHaveBeenCalled();
  });

  it('separates missing media from technical failures and never leaks params to the observer',async()=>{
    const reportResult=vi.fn<HealthReporter['reportResult']>(async()=>{});
    const health:HealthReporter={reportResult};
    const adapter=createTikHubAdapter(new ProviderClient('tikhub','token',async()=>Response.json({code:200,data:{}}),health));
    await expect(adapter.detail!({platform:'douyin',platformItemId:'123',sourceUrl:'https://www.douyin.com/video/123'},{signal})).rejects.toThrow();
    expect(reportResult).toHaveBeenCalledTimes(1);
    expect(reportResult.mock.calls[0]![0]).toMatchObject({outcome:'SUCCESS'});
    expect(JSON.stringify(reportResult.mock.calls)).not.toMatch(/token|aweme_id|video\/123/);
  });

  it('isolates network and malformed responses from caller cancellation, limits and cache outages',async()=>{
    const reportResult=vi.fn<HealthReporter['reportResult']>(async()=>{throw Error('cache failed');});
    const health:HealthReporter={reportResult};
    const controller=new AbortController();
    const http=vi.fn<typeof fetch>()
      .mockRejectedValueOnce(new TypeError('network',{cause:{code:'ECONNRESET'}}))
      .mockResolvedValueOnce(new Response('not json'))
      .mockResolvedValueOnce(new Response('not json',{status:429}))
      .mockResolvedValueOnce(Response.json({code:0,data:{}}))
      .mockImplementationOnce(async()=>{controller.abort();throw new DOMException('aborted','AbortError');});
    const client=new ProviderClient('justone','test',http,health);
    const send=()=>client.request(path,{videoId:'123'},{signal:controller.signal,timeoutMs:1000});
    await expect(send()).rejects.toThrow();
    await expect(send()).rejects.toThrow();
    await send();
    expect((await send()).body.code).toBe(0);
    await expect(send()).rejects.toThrow();
    await expect(send()).rejects.toThrow();
    expect(reportResult.mock.calls.map(([item])=>item.outcome)).toEqual(['FAILURE','FAILURE','IGNORE','SUCCESS','IGNORE']);
  });
});
