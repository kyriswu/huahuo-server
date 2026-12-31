import { randomUUID } from 'node:crypto';
import type { HealthReader, HealthSnapshot, TechnicalOutcome } from '../../integrations/data-providers/health.js';
import type { Dependencies } from '../../plugins/dependencies.js';

const minute=60_000;
const initialWait=5*minute;
const probeLease=minute; // Collection HTTP requests time out after 30 seconds.
const maxWait=24*60*minute;
const compareAndSet=`
  if (redis.call('GET',KEYS[1]) or '') ~= ARGV[1] then return 0 end
  redis.call('SET',KEYS[1],ARGV[2],'PX',ARGV[3])
  return 1`;

type Permit = {waitMs:number} | {finish:(outcome:TechnicalOutcome,retryAfterMs?:number)=>Promise<void>};
type Reading=Pick<HealthSnapshot,'health'|'cause'|'abnormalAt'> & {checked?:number|null};
interface Gate {
  until:number;
  failures:number;
  owner?:string;
  officialOnly?:boolean;
  recoveredAt?:number;
}

function decode(raw:string|null):Gate|undefined {
  if (!raw) return;
  try {
    const gate=JSON.parse(raw) as Gate;
    if (Number.isSafeInteger(gate.until) && gate.until>=0 && gate.until<=Date.now()+maxWait+minute &&
        Number.isInteger(gate.failures) && gate.failures>=0 && gate.failures<=3) return gate;
  } catch { /* A corrupt key is a miss. Replace it only by comparing the original bytes. */ }
}

// Collection owns admission. Health and other consumers of the same endpoint
// continue reporting actual requests, independently of this cooldown.
export class EndpointCircuit {
  constructor(private readonly queuePrefix:string,private readonly cache:Dependencies['cache'],
    private readonly health:HealthReader) {}

  private async read(id:string):Promise<Reading> {
    try {
      if (this.health.snapshots) return (await this.health.snapshots([id])).get(id)??{health:'UNKNOWN'};
      return {health:await this.health.getStatus(id)};
    } catch { return {health:'UNKNOWN'}; }
  }

  private async save(key:string,raw:string|null,next:Gate) {
    // Keep the gate beyond the deadline so expiration admits one probe, not every worker.
    const ttl=Math.max(maxWait,next.until-Date.now()+probeLease);
    return this.cache?.eval?.(compareAndSet,1,key,raw??'',JSON.stringify(next),ttl);
  }

  async acquire(id:string):Promise<Permit> {
    const key=this.queuePrefix+':world:endpoint-circuit:'+id;
    const reading=await this.read(id);
    if (reading.cause==='PAUSED') return {waitMs:minute};
    const abnormal=reading.health==='ABNORMAL';
    let knownOpen=abnormal || reading.abnormalAt!==undefined;
    try {
      if (this.cache?.eval) {
        for (let i=0;i<5;i++) {
          const raw=await this.cache.get(key);
          const gate=decode(raw);
          const now=Date.now();
          let next:Gate;
          if (gate?.until) {
            knownOpen=true;
            // Only a fresh official outage may hold traffic without evidence from a real call.
            if (gate.until>now && (!gate.officialOnly || abnormal)) return {waitMs:gate.until-now};
            next=gate;
          } else {
            // A passive incident still needs one real probe when its status ages to UNKNOWN.
            // Conversely the shared health write may still be in flight after probe success.
            const recovered=gate?.recoveredAt??0;
            const incident=reading.abnormalAt && reading.abnormalAt>recovered ? reading.abnormalAt : undefined;
            if (!incident && (!abnormal || (gate?.recoveredAt!==undefined && recovered>now-initialWait))) {
              return this.permit(key);
            }
            const since=incident??reading.checked??now;
            next={until:Math.min(now,since)+initialWait,failures:0,officialOnly:!incident};
          }
          if (!gate?.until && next.until>now) {
            if (await this.save(key,raw,next)) return {waitMs:next.until-now};
            continue;
          }
          const probe={until:now+probeLease,failures:next.failures,owner:randomUUID()};
          if (await this.save(key,raw,probe)) return this.permit(key,probe);
        }
        return {waitMs:1000}; // Contention must not admit an unreserved probe.
      }
    } catch { /* Cache loss alone must not stop collection. */ }
    return knownOpen?{waitMs:minute}:this.permit(key);
  }

  private permit(key:string,probe?:Gate):Permit {
    let finished=false;
    return {finish:async (outcome,retryAfterMs)=>{
      if (finished) return;
      finished=true;
      const delay=retryAfterMs && Number.isFinite(retryAfterMs) && retryAfterMs>0
        ? Math.min(maxWait,Math.ceil(retryAfterMs)):0;
      const now=Date.now();
      try {
        if (probe) {
          if (probe.until<=now) return;
          let next:Gate;
          if (delay || outcome==='IGNORE') next={until:now+(delay||5000),failures:probe.failures};
          else if (outcome==='SUCCESS') next={until:0,failures:0,recoveredAt:now};
          else {
            const failures=Math.min(3,probe.failures+1);
            next={until:now+failures*10*minute,failures};
          }
          // Compare the reservation, including its random owner, before releasing it.
          await this.save(key,JSON.stringify(probe),next);
        } else if (this.cache?.eval && (delay || outcome==='UNAVAILABLE')) {
          const until=now+(delay||initialWait);
          for (let i=0;i<5;i++) {
            const raw=await this.cache.get(key);
            const gate=decode(raw);
            if (gate && !gate.owner && !gate.officialOnly && gate.until>=until) return;
            // A concurrent refusal invalidates a probe's release. Do not shorten its lease.
            const next={until:Math.max(gate?.until??0,until),failures:gate?.failures??0};
            if (await this.save(key,raw,next)) return;
          }
        }
      } catch { /* Reporting must never replace the request result. A lost lease expires. */ }
    }};
  }
}
