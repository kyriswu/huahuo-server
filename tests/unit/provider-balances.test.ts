import { describe, expect, it, vi } from 'vitest';
import { loadConfig } from '../../src/config/config.js';
import { readProviderBalance } from '../../src/integrations/data-providers/balances.js';
import { dataXPaths, endpointId } from '../../src/integrations/data-providers/catalog.js';
import { ProviderHealth } from '../../src/integrations/data-providers/health.js';
import { createHealthNotifier } from '../../src/integrations/data-providers/notifications.js';
import type { Dependencies } from '../../src/plugins/dependencies.js';
import { env } from '../helpers.js';

const auth='https://auth.hzkeyouxiang.cn/hooks/v1/huahuo-server/'+'k'.repeat(43)+'/elon/messages';
const account='https://api.dataxapi.com/v1/account';
const settings={appEnv:'test',queuePrefix:'test',authMessageUrl:auth};
const available=(balance:unknown)=>Response.json({code:'ok',data:{balance,currency:'USD'}});
function fixture(){
  const store=new Map<string,string>();
  const cache={
    get:async (key:string)=>store.get(key)??null,
    set:async (key:string,value:string,_ex:string,_seconds:number,nx:string)=>{
      if (nx==='NX' && store.has(key)) return null;
      store.set(key,value);
      return 'OK';
    },
    eval:async (_script:string,_count:number,key:string,expected:string,next:string)=>{
      if ((store.get(key)??'')!==expected) return 0;
      store.set(key,next);
      return 1;
    },
  } as unknown as NonNullable<Dependencies['cache']>;
  const health=new ProviderHealth(settings.queuePrefix,cache);
  const warn=vi.fn();
  const advance=()=>store.delete('test:provider-health:low-balance:test:poll');
  return {store,cache,health,warn,advance};
}
function justOneReply(amount:unknown,stream=false) {
  return vi.fn<typeof fetch>(async(_url,init)=>{
    const {method,id}=JSON.parse(String(init?.body));
    if (method==='initialize') return Response.json({jsonrpc:'2.0',id,result:{protocolVersion:'2025-03-26'}},
      {headers:{'mcp-session-id':'test-session'}});
    if (method==='notifications/initialized') return new Response(null,{status:202});
    const payload={code:0,data:{balance:amount,ledgerBalance:100,currency:'CNY'}};
    const body={jsonrpc:'2.0',id,result:stream?{content:[{type:'text',text:JSON.stringify(payload)}]}:{structuredContent:payload}};
    return stream?new Response('event: message\r\ndata: '+JSON.stringify(body)+'\r\n\r\n',
      {headers:{'content-type':'text/event-stream'}}):Response.json(body);
  });
}

describe('balance endpoint contracts',()=>{
  it.each([['4.9999',true],['5',false],['5.0001',false],['0',true],['-0.01',true]] as const)(
    'compares JustOneAPI CNY %s before rounding',async(value,low)=>{
      const http=justOneReply(value,value==='4.9999');
      expect((await readProviderBalance('justone','token',http)).low).toBe(low);
      expect(http).toHaveBeenCalledTimes(3);
      const [url,options]=http.mock.calls[2]!;
      expect(String(url)).toBe('https://mcp.justoneapi.com/mcp');
      expect(options?.redirect).toBe('error');
      const headers=new Headers(options?.headers);
      expect(headers.get('Authorization')).toBe('Bearer token');
      expect(headers.get('Mcp-Session-Id')).toBe('test-session');
      expect(JSON.parse(String(options?.body))).toMatchObject({method:'tools/call',params:{name:'get_account_balance',arguments:{}}});
    });
  it('reads the actual account balance, not a key budget, free credit or usage counter',async()=>{
    const get=vi.fn<typeof fetch>(async()=>Response.json({code:'ok',data:{balance:'0.714285',currency:'USD',
      key:{budget:{daily:{remaining:'99'}}}}}));
    expect(await readProviderBalance('dataxapi','test-key',get)).toEqual({low:true,display:'$0.714285（约 ¥4.999995）'});
    expect(String(get.mock.calls[0]![0])).toBe(account);
    expect(new Headers(get.mock.calls[0]![1]?.headers).get('authorization')).toBe('Bearer test-key');
    expect((await readProviderBalance('dataxapi','fixture',async()=>available('0.714286'))).low).toBe(false);
    expect((await readProviderBalance('tikhub','fixture',async()=>Response.json({code:200,
      user_data:{balance:0,free_credit:100}})))).toEqual({low:true,display:'$0（约 ¥0）'});
  });
  it.each([null,undefined,false,'',' ','NaN','1.2x','-','100元',{},[]])('refuses invalid amounts (%j)',async value=>{
    await expect(readProviderBalance('dataxapi','test',async()=>available(value))).rejects.toThrow();
  });
  it('rejects unexpected currency, RPC errors and failed account responses',async()=>{
    await expect(readProviderBalance('dataxapi','test',async()=>Response.json({code:'ok',data:{balance:0,currency:'EUR'}}))).rejects.toThrow();
    await expect(readProviderBalance('tikhub','test',async()=>Response.json({code:401,user_data:{balance:0}}))).rejects.toThrow();
    await expect(readProviderBalance('justone','test',async()=>Response.json({id:1,error:{message:'not authorized'}}))).rejects.toThrow();
  });
});

describe('low balance notification',()=>{
  it('merges low balances, mentions the same owners on both orange alerts, and keeps technical health independent',async()=>{
    const {cache,health,warn,store,advance}=fixture();
    const config={...settings,justOneApiToken:'secret-jo',tikHubApiToken:'secret-tik',dataXApiKey:'secret-dx',
      providerMentionUserIds:['person_a','ou_personB']};
    const messages:string[]=[];
    const justone=justOneReply('1.05');
    const fake=vi.fn<typeof fetch>(async(url,init)=>{
      if (String(url)===auth) {
        messages.push(JSON.stringify(JSON.parse(String(init?.body)).card));
        return Response.json({deliveryId:'wh_test'});
      }
      if (String(url).includes('mcp.justoneapi.com')) return justone(url,init);
      if (String(url)===account) return available('0.70');
      return Response.json({code:200,user_data:{balance:5,free_credit:0,email:'private@example.test'}});
    });
    const notify=createHealthNotifier(config,cache,warn,fake)!;
    const id=endpointId({provider:'dataxapi',method:'GET',path:dataXPaths.douyin});
    await health.publish(id,{level:'HEALTHY',at:Date.now()});
    await notify(health);
    await notify(health);
    expect(await health.getStatus(id)).toBe('NORMAL');
    expect(fake).toHaveBeenCalledTimes(6);
    expect(messages).toHaveLength(1);
    expect(messages[0]).toContain('低于 5 元');
    expect(messages[0]).toContain('orange-50');
    expect(messages[0]).toContain('2 家余额不足');
    expect(messages[0]).toContain('**JustOneAPI**　¥1.05');
    expect(messages[0]).toContain('**DataXAPI**　$0.7（约 ¥4.9）');
    expect(messages[0]).not.toContain('TikHub');
    expect(messages[0]).toContain('<at id=person_a></at> <at id=ou_personB></at>');
    expect(messages[0]).not.toMatch(/secret-|private@|hooks/);
    expect(JSON.stringify([...store.values()])).not.toMatch(/secret-|private@|hooks|person_a|1\.05/);
    await health.publish(id,{level:'PAUSED',at:Date.now()});
    advance();
    await notify(health);
    expect(messages).toHaveLength(2);
    expect(messages[1]).toContain('接口异常');
    expect(messages[1]).toContain('orange-50');
    expect(messages[1]).toContain('<at id=person_a></at> <at id=ou_personB></at>');
    expect(warn).not.toHaveBeenCalled();
  });

  it('isolates an unavailable supplier and never guesses or logs private data',async()=>{
    const {cache,health,warn}=fixture();
    const fake=vi.fn<typeof fetch>(async(url)=>{
      if (String(url)===auth) return Response.json({deliveryId:'wh_test'});
      if (String(url)===account) return available('0.01');
      throw Error('private token');
    });
    await createHealthNotifier({...settings,tikHubApiToken:'t',dataXApiKey:'d'},cache,warn,fake)!(health);
    const deliveries=fake.mock.calls.filter(([target])=>target===auth);
    expect(deliveries).toHaveLength(1);
    expect(deliveries[0]![1]?.body).toContain('DataXAPI');
    expect(deliveries[0]![1]?.body).not.toMatch(/<at |TikHub|private/);
    expect(warn.mock.calls).toEqual([['PROVIDER_BALANCE_UNKNOWN_TIKHUB']]);
  });

  it.each([401,409,503])('retries only definite rejections (HTTP %i)',async status=>{
    const {cache,health,warn,advance}=fixture();
    let sends=0;
    const notify=createHealthNotifier({...settings,dataXApiKey:'test'},cache,warn,async url=>{
      if (String(url)===account) return available('0');
      sends++;
      return sends===1?new Response(null,{status}):Response.json({deliveryId:'wh_ok'});
    })!;
    await notify(health);
    advance();await notify(health);
    advance();await notify(health);
    expect(sends).toBe(status===401?2:1);
    expect(warn).toHaveBeenCalledOnce();
  });

  it('makes no request without a channel, account credential or atomic cache',async()=>{
    const {cache,health,warn}=fixture();
    const fake=vi.fn<typeof fetch>();
    expect(createHealthNotifier({...settings,authMessageUrl:undefined,dataXApiKey:'key'},cache,warn,fake)).toBeUndefined();
    await createHealthNotifier(settings,cache,warn,fake)!(health);
    await createHealthNotifier({...settings,dataXApiKey:'key'},undefined,warn,fake)!(health);
    expect(fake).not.toHaveBeenCalled();
  });
  it('allows explicit group members only for maintenance workers and rejects all or markup injection',()=>{
    const configured={...env,HUAHUO_MESSAGE_URL:auth,PROVIDER_BALANCE_MENTION_USER_IDS:'userA, ou_userB, userA'};
    expect(loadConfig('worker',configured).providerMentionUserIds).toEqual(['userA','ou_userB']);
    expect(loadConfig('worker',{...configured,WORKER_QUEUES:'extraction'}).providerMentionUserIds).toBeUndefined();
    expect(loadConfig('api-server',configured).providerMentionUserIds).toBeUndefined();
    for (const ids of ['all','ALL','u1,all','u1,<at user_id="all">','u1,"oops"'])
      expect(()=>loadConfig('worker',{...configured,PROVIDER_BALANCE_MENTION_USER_IDS:ids})).toThrow('INVALID_CONFIG:PROVIDER_BALANCE_MENTION_USER_IDS');
  });
});
