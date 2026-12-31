import type { AppConfig } from '../../config/config.js';
import { digest } from '../../lib/crypto.js';
import type { Dependencies } from '../../plugins/dependencies.js';
import { AuthMessageError, AuthMessages } from '../auth-messages.js';
import { readProviderBalance } from './balances.js';
import { configuredProviders } from './credentials.js';
import { registeredEndpoints, type ProviderId } from './catalog.js';
import type { ProviderHealth } from './health.js';
import { endpointCards, lowBalanceCard, type EndpointChange } from './notification-cards.js';

interface Incident { since:number; confirmed:boolean }
interface Ledger { open:Record<string,Incident>; pendingUntil?:number }

// Reserve a whole batch before contacting Auth. A crashed worker or a lost receipt
// must not cause another worker to replay a possibly delivered message.
const compareAndSet=`
  if (redis.call('GET',KEYS[1]) or '') ~= ARGV[1] then return 0 end
  redis.call('SET',KEYS[1],ARGV[2])
  return 1`;

type Settings=Pick<AppConfig,'appEnv'|'queuePrefix'|'authMessageUrl'|'providerMentionUserIds'|
  'justOneApiToken'|'tikHubApiToken'|'dataXApiKey'>;

function balanceNotifier(config:Settings,cache:Dependencies['cache'],messages:AuthMessages,
  warn:(code:string)=>void,fetchImpl:typeof fetch) {
  const tokens={justone:config.justOneApiToken,tikhub:config.tikHubApiToken,dataxapi:config.dataXApiKey};
  const providers=configuredProviders(config);
  const key=config.queuePrefix+':provider-health:low-balance:'+config.appEnv;
  return async ()=>{
    if (!providers.length || !cache?.eval) return;
    try {
      // Only one worker queries the accounts per interval. Keep account alerts independent of API health.
      if (!await cache.set(key+':poll','1','EX',900,'NX')) return;
      const raw=await cache.get(key);
      const active:Partial<Record<ProviderId,string>>=raw?JSON.parse(raw):{};
      const results=await Promise.all(providers.map(async provider=>{
        const token=tokens[provider]!.trim();
        try {
          const balance=await readProviderBalance(provider,token,fetchImpl);
          return {provider,balance,account:digest(token)};
        } catch {
          warn('PROVIDER_BALANCE_UNKNOWN_'+provider.toUpperCase());
          return null;
        }
      }));
      const newlyLow:{provider:ProviderId;display:string}[]=[];
      for (const result of results) {
        if (!result) continue; // A failed read cannot clear or create an alert.
        const {provider,balance,account}=result;
        if (!balance.low) {
          delete active[provider];
        } else if (active[provider]!==account) {
          active[provider]=account;
          newlyLow.push({provider,display:balance.display});
        }
      }
      const next=JSON.stringify(active);
      if (next===(raw??'{}')) return;
      if (!await cache.eval(compareAndSet,1,key,raw??'',next) || !newlyLow.length) return;
      const now=Date.now();
      const card=lowBalanceCard(config,now,newlyLow);
      try {
        await messages.send({card},'provider-balance:'+digest(JSON.stringify([key,now,newlyLow.map(item=>item.provider)])));
      } catch (error) {
        const rejected=error instanceof AuthMessageError && error.outcome==='rejected';
        warn(rejected?'PROVIDER_BALANCE_NOTIFICATION_REJECTED':'PROVIDER_BALANCE_NOTIFICATION_UNKNOWN');
        if (rejected) {
          for (const {provider} of newlyLow) delete active[provider];
          await cache.eval(compareAndSet,1,key,next,JSON.stringify(active));
        }
      }
    } catch {
      warn('PROVIDER_BALANCE_CACHE_UNAVAILABLE');
    }
  };
}

export function createHealthNotifier(config:Settings,cache:Dependencies['cache'],
  warn:(code:string)=>void,fetchImpl:typeof fetch=fetch) {
  if (!config.authMessageUrl) return;
  const messages=new AuthMessages(config.authMessageUrl,fetchImpl);
  const key=config.queuePrefix+':provider-health:notifications:'+config.appEnv;
  const notifyBalance=balanceNotifier(config,cache,messages,warn,fetchImpl);
  const notifyEndpoints=async (health:ProviderHealth)=>{
    try {
      if (!cache?.eval) return warn('PROVIDER_HEALTH_NOTIFICATION_CACHE_UNAVAILABLE');
      const raw=await cache.get(key);
      const previous:Ledger=raw?JSON.parse(raw):{open:{}};
      const now=Date.now();
      if (previous.pendingUntil && previous.pendingUntil>now) return;
      const snapshots=await health.snapshots([...registeredEndpoints.keys()]);
      const open:Ledger['open']={};
      const added:EndpointChange[]=[], recovered:EndpointChange[]=[];
      for (const [id,snapshot] of snapshots) {
        const incident=previous.open[id];
        if (incident && snapshot.health!=='NORMAL') {
          open[id]=incident;
          continue;
        }
        if (!snapshot.cause) continue;
        if (snapshot.health==='ABNORMAL') {
          open[id]={since:now,confirmed:false};
          added.push({id,cause:snapshot.cause,since:now});
        } else if (snapshot.health==='NORMAL' && incident?.confirmed) {
          recovered.push({id,cause:snapshot.cause,since:incident.since});
        }
      }
      if (!added.length && !recovered.length) {
        // Forget unconfirmed incidents only on positive recovery. UNKNOWN keeps them open.
        if (Object.keys(open).length!==Object.keys(previous.open).length)
          await cache.eval(compareAndSet,1,key,raw??'',JSON.stringify({open}));
        return;
      }
      const batches=[
        ...endpointCards(config,now,'abnormal',added),
        ...endpointCards(config,now,'recovered',recovered),
      ];
      const reserved=JSON.stringify({open,pendingUntil:now+30_000});
      if (!await cache.eval(compareAndSet,1,key,raw??'',reserved)) return;
      // Each card owns separate endpoint IDs. A rejection rolls back only its own transitions.
      await Promise.all(batches.map(async ({card,changes})=>{
        const idempotencyKey='provider-health:'+digest(JSON.stringify([key,now,changes]));
        try {
          await messages.send({card},idempotencyKey);
          for (const {id} of changes) {
            const incident=open[id];
            if (incident) incident.confirmed=true;
          }
        } catch (error) {
          const rejected=error instanceof AuthMessageError && error.outcome==='rejected';
          warn(rejected?'PROVIDER_HEALTH_NOTIFICATION_REJECTED':'PROVIDER_HEALTH_NOTIFICATION_UNKNOWN');
          if (rejected) for (const {id} of changes) {
            const prior=previous.open[id];
            if (prior) open[id]=prior;
            else delete open[id];
          }
        }
      }));
      if (!await cache.eval(compareAndSet,1,key,reserved,JSON.stringify({open})))
        warn('PROVIDER_HEALTH_NOTIFICATION_STATE_CHANGED');
    } catch {
      warn('PROVIDER_HEALTH_NOTIFICATION_CACHE_UNAVAILABLE');
    }
  };
  return async (health:ProviderHealth)=>{
    await Promise.all([notifyEndpoints(health),notifyBalance()]);
  };
}
