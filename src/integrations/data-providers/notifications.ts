import type { AppConfig } from '../../config/config.js';
import { digest } from '../../lib/crypto.js';
import type { Dependencies } from '../../plugins/dependencies.js';
import { AuthMessageError, AuthMessages } from '../auth-messages.js';
import { endpointId, operations, providerNames, registeredEndpoints, sources } from './catalog.js';
import type { HealthCause, ProviderHealth } from './health.js';

const reasons:Record<HealthCause,string>={
  PAUSED:'主动检查 · 官方已暂停接口',
  UNHEALTHY_ZERO:'主动检查 · 官方报告 UNHEALTHY_ZERO',
  UNAVAILABLE:'实际调用 · capability_paused',
  FAILURES:'实际调用 · 5 分钟内 3 组不同请求发生技术失败',
  SUCCESS:'实际调用 · 请求成功',
  HEALTHY:'主动检查 · 官方报告正常',
};
const beijing=(at:number)=>new Date(at+8*3600_000).toISOString().slice(0,19).replace('T',' ');

interface Incident { since:number; confirmed:boolean }
interface Ledger { open:Record<string,Incident>; pendingUntil?:number }

// Reserve a whole batch before contacting Auth. A crashed worker or a lost receipt
// must not cause another worker to replay a possibly delivered message.
const compareAndSet=`
  if (redis.call('GET',KEYS[1]) or '') ~= ARGV[1] then return 0 end
  redis.call('SET',KEYS[1],ARGV[2])
  return 1`;

type Settings=Pick<AppConfig,'appEnv'|'queuePrefix'|'providerHealthMessageUrl'>;

export function createHealthNotifier(config:Settings,cache:Dependencies['cache'],
  warn:(code:string)=>void,fetchImpl:typeof fetch=fetch) {
  if (!config.providerHealthMessageUrl) return;
  const messages=new AuthMessages(config.providerHealthMessageUrl,fetchImpl);
  const key=config.queuePrefix+':provider-health:notifications:'+config.appEnv;
  return async (health:ProviderHealth)=>{
    try {
      if (!cache?.eval) return warn('PROVIDER_HEALTH_NOTIFICATION_CACHE_UNAVAILABLE');
      const raw=await cache.get(key);
      const previous:Ledger=raw?JSON.parse(raw):{open:{}};
      const now=Date.now();
      if (previous.pendingUntil && previous.pendingUntil>now) return;
      const snapshots=await health.snapshots([...registeredEndpoints.keys()]);
      const open:Ledger['open']={};
      const added:string[]=[], recovered:string[]=[];
      const lines:string[]=[];
      for (const [id,snapshot] of snapshots) {
        const incident=previous.open[id];
        if (incident && snapshot.health!=='NORMAL') {
          open[id]=incident;
          continue;
        }
        if (!snapshot.cause) continue;
        const down=snapshot.health==='ABNORMAL';
        if (down) {
          open[id]={since:now,confirmed:false};
          added.push(id);
        } else if (incident?.confirmed) recovered.push(id);
        else continue;
        // Use the primary catalog label even when the endpoint also serves link management.
        const op=operations.find(item=>endpointId(item)===id)!;
        const title=providerNames[op.provider]+' · '+sources[op.source]+' · '+op.label;
        const duration=down?'':'\n首次发现 '+beijing(incident!.since)+'，距今 '+Math.max(0,Math.floor((now-incident!.since)/60000))+' 分钟';
        lines.push((down?'异常':'恢复')+'｜'+title+'\n'+op.method+' '+op.path+'\n'+reasons[snapshot.cause]+duration);
      }
      if (!lines.length) {
        // Forget unconfirmed incidents only on positive recovery. UNKNOWN keeps them open.
        if (Object.keys(open).length!==Object.keys(previous.open).length)
          await cache.eval(compareAndSet,1,key,raw??'',JSON.stringify({open}));
        return;
      }
      const header='【花火接口健康 · '+config.appEnv+'】新增异常 '+added.length+'，恢复 '+recovered.length;
      const text=[header+'\n北京时间 '+beijing(now),...lines].join('\n\n');
      const idempotencyKey='provider-health:'+digest(JSON.stringify([key,now,added,recovered]));
      const reserved=JSON.stringify({open,pendingUntil:now+30_000});
      if (!await cache.eval(compareAndSet,1,key,raw??'',reserved)) return;
      let next:Ledger={open};
      try {
        await messages.send({text},idempotencyKey);
        for (const id of added) open[id]!.confirmed=true;
      } catch (error) {
        const rejected=error instanceof AuthMessageError && error.outcome==='rejected';
        if (rejected) next=previous; // The next scheduled check will reassess the current state.
        warn(rejected?'PROVIDER_HEALTH_NOTIFICATION_REJECTED':'PROVIDER_HEALTH_NOTIFICATION_UNKNOWN');
      }
      if (!await cache.eval(compareAndSet,1,key,reserved,JSON.stringify(next)))
        warn('PROVIDER_HEALTH_NOTIFICATION_STATE_CHANGED');
    } catch {
      warn('PROVIDER_HEALTH_NOTIFICATION_CACHE_UNAVAILABLE');
    }
  };
}
