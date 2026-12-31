import { randomUUID } from 'node:crypto';
import { Redis } from 'ioredis';
import { expect, it, vi } from 'vitest';
import { loadConfig } from '../../src/config/config.js';
import { ProviderHealth } from '../../src/integrations/data-providers/health.js';
import { createHealthNotifier } from '../../src/integrations/data-providers/notifications.js';
import { env } from '../helpers.js';

const redisUrl=process.env.REDIS_CACHE_URL;
if (!redisUrl || new URL(redisUrl).hostname!=='127.0.0.1' || new URL(redisUrl).pathname!=='/14')
  throw Error('ISOLATED_TEST_CACHE_REQUIRED');

it('polls once per interval across workers and alerts once per low balance incident via elon',async()=>{
  const cache=new Redis(redisUrl,{maxRetriesPerRequest:0});
  const queuePrefix='balance-'+randomUUID();
  const auth='http://127.0.0.1:4180/hooks/v1/huahuo-server/'+'k'.repeat(43)+'/elon/messages';
  const config=loadConfig('worker',{...env,REDIS_KEY_PREFIX:queuePrefix,WORKER_QUEUES:'maintenance',
    HUAHUO_MESSAGE_URL:auth,TIKHUB_API_TOKEN:'fake-token',PROVIDER_BALANCE_MENTION_USER_IDS:'userA, userB, userA'});
  const warn=vi.fn();
  const messages:string[]=[];
  let balance:number|null=0.7;
  let queries=0;
  const fake=vi.fn<typeof fetch>(async(url,init)=>{
    if (String(url)===auth) {
      messages.push(JSON.stringify(JSON.parse(String(init?.body)).card));
      return Response.json({deliveryId:'wh_ok'});
    }
    if (String(url)!=='https://api.tikhub.io/api/v1/tikhub/user/get_user_info') throw Error('unexpected request');
    queries++;
    return Response.json({code:200,user_data:{balance,free_credit:200}});
  });
  const tick=()=>Promise.all(Array.from({length:8},()=>createHealthNotifier(config,cache,warn,fake)!(
    new ProviderHealth(queuePrefix,cache))));
  const poll=queuePrefix+':provider-health:low-balance:test:poll';
  async function nextInterval(){
    // Advance just this test's throttle key, without waiting 15 minutes.
    await cache.del(poll);
    await tick();
  }
  try {
    await tick();
    await tick();
    expect(queries).toBe(1);
    expect(await cache.ttl(poll)).toBeGreaterThan(880);
    expect(messages).toHaveLength(1);
    expect(messages[0]).toContain('**TikHub**　$0.7（约 ¥4.9）');
    expect(messages[0]?.match(/<at id=[^>]+>/g)).toEqual(['<at id=userA>','<at id=userB>']);
    balance=null;
    await nextInterval();
    balance=0.01;
    await nextInterval();
    expect(messages).toHaveLength(1);
    balance=1;
    await nextInterval();
    expect(messages).toHaveLength(1);
    balance=0;
    await nextInterval();
    expect(messages).toHaveLength(2);
    expect(queries).toBe(5);
    expect(warn.mock.calls).toEqual([['PROVIDER_BALANCE_UNKNOWN_TIKHUB']]);
  } finally {
    cache.disconnect();
  }
});
