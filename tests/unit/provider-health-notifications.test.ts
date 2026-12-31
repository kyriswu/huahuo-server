import {afterEach,describe,expect,it,vi} from 'vitest';
import {loadConfig} from '../../src/config/config.js';
import {dataXPaths,endpointId,justOnePaths,registeredEndpoints,tikHubCollection} from '../../src/integrations/data-providers/catalog.js';
import {ProviderHealth} from '../../src/integrations/data-providers/health.js';
import {createHealthNotifier} from '../../src/integrations/data-providers/notifications.js';
import {createErrorSerializer} from '../../src/lib/error-log.js';
import type {Dependencies} from '../../src/plugins/dependencies.js';
import {env} from '../helpers.js';

const url='https://auth.hzkeyouxiang.cn/hooks/v1/huahuo-server/'+'k'.repeat(43)+'/elon/messages';
const settings={appEnv:'test',queuePrefix:'fixture',authMessageUrl:url};
const justone=endpointId({provider:'justone',method:'GET',path:'/api/'+justOnePaths.douyin});
const tikhub=endpointId({provider:'tikhub',method:'POST',path:tikHubCollection.douyinSearch});
const datax=endpointId({provider:'dataxapi',method:'GET',path:dataXPaths.noteVideo});

function fixture(providerMentionUserIds: string[] = []){
  const store=new Map<string,string>();
  const compareAndSet=vi.fn(async (_script:string,_count:number,key:string,expected:string,next:string)=>{
    if ((store.get(key)??'')!==expected) return 0;
    store.set(key,next);
    return 1;
  });
  const cache={
    get:async (key:string)=>store.get(key)??null,eval:compareAndSet,
  } as unknown as NonNullable<Dependencies['cache']>;
  const health=new ProviderHealth(settings.queuePrefix,cache);
  const send=vi.fn<typeof fetch>(async()=>Response.json({deliveryId:'wh_ok'}));
  const warn=vi.fn();
  const tick=()=>createHealthNotifier({...settings,providerMentionUserIds},cache,warn,send)!(health);
  const message=(i=0)=>{
    const body=JSON.parse(String(send.mock.calls[i]![1]!.body));
    expect(Object.keys(body)).toEqual(['card']);
    expect(body.card.schema).toBe('2.0');
    return JSON.stringify(body.card);
  };
  return {health,compareAndSet,send,warn,tick,message};
}
afterEach(()=>{vi.restoreAllMocks();});

describe('provider health notifications via Auth elon',()=>{
  it('keeps per-provider reasons for unavailable endpoints grouped in one card',async()=>{
    const {health,tick,message}=fixture();
    for (const id of [justone,datax]) {
      await health.reportResult({id,at:Date.now(),outcome:'UNAVAILABLE',sample:'request'});
    }
    await tick();
    expect(message()).toContain('接口不存在或已失效 · `300`');
    expect(message()).toContain('capability_paused');
  });

  it('shares the elon address with API test OTPs and limits health notifications to maintenance workers',()=>{
    const config={...env,HUAHUO_MESSAGE_URL:' '+url+' '};
    const api=loadConfig('api-server',config);
    const worker=loadConfig('worker',{...config,WORKER_QUEUES:'maintenance'});
    expect(api.smsAuth?.messageUrl).toBe(url);
    expect(worker.authMessageUrl).toBe(api.smsAuth?.messageUrl);
    expect(worker.smsAuth).toBeUndefined();
    expect(createHealthNotifier(worker,undefined,vi.fn())).toBeTypeOf('function');
    for (const role of ['admin','api-server','scheduler','migrate'] as const)
      expect(loadConfig(role,config).authMessageUrl).toBeUndefined();
    expect(loadConfig('worker',{...config,WORKER_QUEUES:'extraction'}).authMessageUrl).toBeUndefined();
    expect(loadConfig('worker',{...config,APP_ENV:'production',DATABASE_SSL_MODE:'verify-full'}).authMessageUrl).toBe(url);
    const diagnostic=JSON.stringify(createErrorSerializer(worker,{})(new Error(url)));
    expect(diagnostic).not.toContain('k'.repeat(43));
  });

  it('disables notifications without an address and validates the shared setting only where used',()=>{
    for (const value of [undefined,'','   ']) {
      const disabled=loadConfig('worker',{...env,HUAHUO_MESSAGE_URL:value});
      expect(createHealthNotifier(disabled,undefined,vi.fn())).toBeUndefined();
    }
    const invalid={...env,HUAHUO_MESSAGE_URL:url.replace('/elon/','/other/')};
    for (const role of ['worker','api-server'] as const)
      expect(()=>loadConfig(role,invalid)).toThrow('INVALID_CONFIG:HUAHUO_MESSAGE_URL');
    expect(loadConfig('worker',{...invalid,WORKER_QUEUES:'extraction'}).authMessageUrl).toBeUndefined();
  });

  it('merges current active and passive incidents, one line per physical endpoint, with no request data',async()=>{
    const {health,send,tick,message,warn}=fixture(['ou_aa','ou_bb']);
    let now=Date.parse('2026-12-31T02:30:00Z');
    vi.spyOn(Date,'now').mockImplementation(()=>now);
    await health.publish(justone,{level:'ERROR',at:now});
    await health.publish(datax,{level:'DEGRADED',at:now});
    for (const sample of ['private-content','private-content','user-url'])
      await health.reportResult({id:tikhub,at:now,outcome:'FAILURE',sample});
    await tick();
    expect(send).not.toHaveBeenCalled();
    await health.reportResult({id:tikhub,at:now,outcome:'FAILURE',sample:'user-id'});
    await health.publish(justone,{level:'UNHEALTHY_ZERO',at:now});
    await tick();
    expect(send).toHaveBeenCalledOnce();
    expect(send.mock.calls[0]![0]).toBe(url);
    const first=message();
    expect(first).toContain('花火服务端 · 接口异常');
    expect(first).toContain('orange-50');
    expect(first).toContain('2 个异常');
    expect(first).toContain('检测时间（北京时间）');
    expect(first).toContain('2026-12-31 10:30:00');
    expect(first.split(justOnePaths.douyin)).toHaveLength(2);
    expect(first).toContain('JustOneAPI · 抖音 · 作品详情');
    expect(first).toContain('潜在影响模块');
    expect(first).toContain('内容采集、链接解析（链接识别）、链接管理');
    expect(first).toContain('UNHEALTHY_ZERO');
    expect(first).toContain('POST');
    expect(first).toContain(tikHubCollection.douyinSearch);
    expect(first).toContain('实际调用 · 5 分钟内 3 组不同请求发生技术失败');
    expect(first.match(/<at id=[^>]+><\/at>/g)).toEqual(['<at id=ou_aa></at>', '<at id=ou_bb></at>']);
    expect(first).not.toMatch(/private-content|user-url|user-id|hooks|DataXAPI/);
    now+=60_000;
    await health.reportResult({id:tikhub,at:now,outcome:'FAILURE',sample:'another'});
    await health.publish(justone,{level:'UNHEALTHY_ZERO',at:now});
    await tick();
    expect(send).toHaveBeenCalledOnce();
    now+=300_001;
    await tick();
    expect(await health.getStatus(tikhub)).toBe('UNKNOWN');
    expect(send).toHaveBeenCalledOnce();
    await health.publish(justone,{level:'UNHEALTHY_ZERO',at:now});
    await health.reportResult({id:tikhub,at:now,outcome:'SUCCESS',sample:'request'});
    await health.reportResult({id:datax,at:now,outcome:'UNAVAILABLE',sample:'request'});
    await tick();
    expect(send).toHaveBeenCalledTimes(3);
    expect(message(1)).toContain('orange-50');
    expect(message(1)).toContain('capability_paused');
    expect(message(1)).toContain('<at id=ou_aa></at>');
    expect(message(1)).not.toMatch(/JustOneAPI|TikHub/);
    expect(message(2)).toContain('接口恢复');
    expect(message(2)).toContain('green-50');
    expect(message(2)).toContain('TikHub');
    expect(message(2)).toContain('首次发现 2026-12-31 10:30:00，持续 6 分钟');
    expect(message(2)).not.toMatch(/<at |ou_aa|ou_bb|JustOneAPI|DataXAPI/);
    now+=60_000;
    await health.publish(justone,{level:'HEALTHY',at:now});
    await tick();
    await tick();
    expect(message(3)).toContain('1 个恢复');
    now+=60_000;
    await health.publish(justone,{level:'UNHEALTHY_ZERO',at:now});
    await tick();
    expect(message(4)).toContain('1 个异常');
    const keys=send.mock.calls.map(([,options])=>new Headers(options!.headers).get('Idempotency-Key'));
    expect(new Set(keys).size).toBe(5);
    expect(keys.every(key=>key?.startsWith('provider-health:'))).toBe(true);
    expect(warn).not.toHaveBeenCalled();
  });

  it('limits the three JustOneAPI example paths to the actual consuming module',async()=>{
    const {health,tick,message,send}=fixture();
    const paths=['/api/douyin/share-url-transfer/v1','/api/weixin-channels/get-video-basic-info/v1',
      '/api/weixin-channels/get-video-download-url/v1'];
    for (const path of paths) await health.publish(endpointId({provider:'justone',method:'GET',path}),
      {level:'UNHEALTHY_ZERO',at:Date.now()});
    await tick();
    const preview=message();
    expect(send).toHaveBeenCalledOnce();
    expect(preview).toContain('链接解析（链接识别）');
    expect(preview).toContain('3 个异常');
    expect(preview).not.toMatch(/内容采集|链接管理|<at |测试预览/);
    expect(preview.match(/UNHEALTHY_ZERO/g)).toHaveLength(1);
    for(const path of paths) expect(preview.split(path)).toHaveLength(2);
  });

  it.each(['orange-50','green-50'])('only retries the rejected %s card when another one was delivered',async rejected=>{
    const {health,tick,send,message,warn}=fixture(['ou_123']);
    const now=Date.now();
    await health.publish(justone,{level:'PAUSED',at:now});
    await tick();
    await health.publish(justone,{level:'HEALTHY',at:now+1});
    await health.publish(datax,{level:'PAUSED',at:now+1});
    send.mockImplementation(async(_url,init)=>String(init?.body).includes(rejected)
      ? new Response(null,{status:400}) : Response.json({deliveryId:'wh_accepted'}));
    await tick();
    expect(send).toHaveBeenCalledTimes(3);
    send.mockImplementation(async()=>Response.json({deliveryId:'wh_retried'}));
    await tick();
    await tick();
    expect(send).toHaveBeenCalledTimes(4);
    expect(message(3)).toContain(rejected);
    expect(message(3).includes('<at id=ou_123></at>')).toBe(rejected==='orange-50');
    expect(warn.mock.calls).toEqual([['PROVIDER_HEALTH_NOTIFICATION_REJECTED']]);
  });

  it('fits all currently registered interfaces in a single Auth message',async()=>{
    const {health,send,message,tick,warn}=fixture();
    for (const id of registeredEndpoints.keys()) await health.publish(id,{level:'PAUSED',at:Date.now()});
    await tick();
    expect(message()).toContain(registeredEndpoints.size+' 个异常');
    expect(message()).toContain('供应商已暂停接口');
    for (const id of registeredEndpoints.keys()) await health.publish(id,{level:'HEALTHY',at:Date.now()});
    await tick();
    expect(message(1)).toContain(registeredEndpoints.size+' 个恢复');
    expect(send).toHaveBeenCalledTimes(2);
    expect(warn).not.toHaveBeenCalled();
  });

  it('does not replay an ambiguous receipt or announce an unconfirmed recovery',async()=>{
    const {health,send,warn,tick}=fixture();
    send.mockRejectedValueOnce(new Error('secret '+url));
    await health.publish(justone,{level:'UNHEALTHY_ZERO',at:Date.now()});
    await tick();
    await tick();
    expect(await health.getStatus(justone)).toBe('ABNORMAL');
    await health.publish(justone,{level:'HEALTHY',at:Date.now()});
    await tick();
    expect(send).toHaveBeenCalledOnce();
    expect(warn.mock.calls).toEqual([['PROVIDER_HEALTH_NOTIFICATION_UNKNOWN']]);
    await health.publish(justone,{level:'UNHEALTHY_ZERO',at:Date.now()});
    await tick();
    expect(send).toHaveBeenCalledTimes(2);
  });

  it('reassesses a definite rejection on the next check and keeps the channel separate from health',async()=>{
    const {health,send,warn,tick}=fixture();
    send.mockResolvedValueOnce(new Response(null,{status:401}));
    await health.publish(datax,{level:'PAUSED',at:Date.now()});
    await tick();
    expect(send).toHaveBeenCalledOnce();
    expect(warn.mock.calls).toEqual([['PROVIDER_HEALTH_NOTIFICATION_REJECTED']]);
    await tick();
    await tick();
    expect(send).toHaveBeenCalledTimes(2);
    expect(await health.getStatus(datax)).toBe('ABNORMAL');
  });

  it('skips delivery when the cache cannot atomically claim a notification',async()=>{
    const {health,send,warn,tick,compareAndSet}=fixture();
    await health.publish(datax,{level:'PAUSED',at:Date.now()});
    compareAndSet.mockRejectedValueOnce(new Error('secret '+url));
    await expect(tick()).resolves.toBeUndefined();
    expect(send).not.toHaveBeenCalled();
    expect(warn.mock.calls).toEqual([['PROVIDER_HEALTH_NOTIFICATION_CACHE_UNAVAILABLE']]);
    await tick();
    expect(send).toHaveBeenCalledOnce();
  });
});
