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

function fixture(){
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
  const tick=()=>createHealthNotifier(settings,cache,warn,send)!(health);
  const message=(i=0)=>JSON.parse(String(send.mock.calls[i]![1]!.body)).text as string;
  return {health,compareAndSet,send,warn,tick,message};
}
afterEach(()=>{vi.restoreAllMocks();});

describe('provider health notifications via Auth elon',()=>{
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
    const {health,send,tick,message,warn}=fixture();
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
    expect(first).toContain('花火接口健康 · test');
    expect(first).toContain('新增异常 2，恢复 0');
    expect(first).toContain('北京时间 2026-12-31 10:30:00');
    expect(first.split(justOnePaths.douyin)).toHaveLength(2);
    expect(first).toContain('JustOneAPI · 抖音 · 作品详情');
    expect(first).toContain('主动检查 · 官方报告 UNHEALTHY_ZERO');
    expect(first).toContain('POST '+tikHubCollection.douyinSearch);
    expect(first).toContain('实际调用 · 5 分钟内 3 组不同请求发生技术失败');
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
    expect(message(1)).toContain('新增异常 1，恢复 1');
    expect(message(1)).toContain('实际调用 · capability_paused');
    expect(message(1)).toContain('恢复｜TikHub');
    expect(message(1)).toContain('首次发现 2026-12-31 10:30:00，距今 6 分钟');
    expect(message(1)).not.toContain('JustOneAPI');
    now+=60_000;
    await health.publish(justone,{level:'HEALTHY',at:now});
    await tick();
    await tick();
    expect(message(2)).toContain('恢复｜JustOneAPI');
    now+=60_000;
    await health.publish(justone,{level:'UNHEALTHY_ZERO',at:now});
    await tick();
    expect(message(3)).toContain('异常｜JustOneAPI');
    const keys=send.mock.calls.map(([,options])=>new Headers(options!.headers).get('Idempotency-Key'));
    expect(new Set(keys).size).toBe(4);
    expect(keys.every(key=>key?.startsWith('provider-health:'))).toBe(true);
    expect(warn).not.toHaveBeenCalled();
  });

  it('fits all currently registered interfaces in a single Auth message',async()=>{
    const {health,send,message,tick,warn}=fixture();
    for (const id of registeredEndpoints.keys()) await health.publish(id,{level:'PAUSED',at:Date.now()});
    await tick();
    expect(message()).toContain('新增异常 '+registeredEndpoints.size);
    expect(message()).toContain('主动检查 · 官方已暂停接口');
    for (const id of registeredEndpoints.keys()) await health.publish(id,{level:'HEALTHY',at:Date.now()});
    await tick();
    expect(message(1)).toContain('恢复 '+registeredEndpoints.size);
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
