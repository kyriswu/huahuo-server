import type { Dependencies } from '../../plugins/dependencies.js';
import { registeredEndpoints } from './catalog.js';

export type HealthStatus = 'NORMAL' | 'ABNORMAL' | 'UNKNOWN';
export type TechnicalOutcome = 'SUCCESS' | 'FAILURE' | 'UNAVAILABLE' | 'IGNORE';
export interface Observation {
  id:string;
  outcome:TechnicalOutcome;
  sample:string;
  at:number;
}

// Callers may read a snapshot. Only the caller decides how to route a request.
export interface HealthReader {
  getStatus(id:string):Promise<HealthStatus>;
  getStatuses(ids:string[]):Promise<Record<string,HealthStatus>>;
  snapshots?(ids:string[]):Promise<Map<string,HealthSnapshot>>;
}

// The transport only reports completed attempts. It never asks for permission.
export interface HealthReporter {
  reportResult(event:Observation):Promise<void>;
}
export const officialLevels = ['HEALTHY','DEGRADED','UNHEALTHY_PARTIAL','UNHEALTHY_ZERO','UNKNOWN','ERROR','PAUSED'] as const;
export type OfficialLevel = typeof officialLevels[number];
export interface Official {level:OfficialLevel; at:number}
interface State {
  official?:Official;
  last?:number;
  success?:number;
  failures?:Array<{at:number; sample:string}>;
  abnormalAt?:number;
  abnormalCause?:'UNAVAILABLE'|'FAILURES';
}

const windowMs=300_000;
const officialTtl=180_000; // three existing one-minute maintenance ticks
const compareAndSet = `
  if (redis.call('GET',KEYS[1]) or '') ~= ARGV[1] then return 0 end
  redis.call('SET',KEYS[1],ARGV[2],'EX',86400)
  return 1`;

export function officialReport(official?:Official):Pick<HealthSnapshot,'level'|'checked'> {
  if (!official || !Number.isFinite(official.at) || !officialLevels.includes(official.level)) return {level:null,checked:null};
  const age=Date.now()-official.at;
  return {level:age>officialTtl || age < -60_000 ? 'STALE' : official.level,checked:official.at};
}

export type HealthCause = 'PAUSED'|'UNHEALTHY_ZERO'|'UNAVAILABLE'|'FAILURES'|'SUCCESS'|'HEALTHY';
export interface HealthSnapshot {
  health:HealthStatus;
  cause?:HealthCause;
  level:OfficialLevel|'STALE'|null;
  checked:number|null;
  officialLevel:OfficialLevel|null;
  successAt?:number;
  // Retain the last unresolved incident across the five-minute status boundary.
  abnormalAt?:number;
}
function statusOf(state:State,level:string|null,now:number):{health:HealthStatus;cause?:HealthCause} {
  if (level==='PAUSED') return {health:'ABNORMAL',cause:level};
  if (state.abnormalAt && state.abnormalAt>now-windowMs) {
    return {health:'ABNORMAL',cause:state.abnormalCause==='UNAVAILABLE'?'UNAVAILABLE':'FAILURES'};
  }
  if (state.success && state.success>now-windowMs) return {health:'NORMAL',cause:'SUCCESS'};
  if (level==='UNHEALTHY_ZERO') return {health:'ABNORMAL',cause:level};
  return level==='HEALTHY'?{health:'NORMAL',cause:level}:{health:'UNKNOWN'};
}

function decode(raw:string|null):State {
  if (!raw) return {};
  try {
    const value:unknown=JSON.parse(raw);
    if (value && typeof value==='object' && !Array.isArray(value)) return value as State;
  } catch { /* ignore malformed snapshots and replace them on the next write */ }
  return {};
}

// A single Redis key per configured endpoint. CAS prevents lost reports across workers.
// Only bounded classifications, timestamps and opaque fingerprints are retained.
export class ProviderHealth implements HealthReader, HealthReporter {
  private readonly prefix:string;
  constructor(queuePrefix:string,private readonly cache:Dependencies['cache']) {
    this.prefix=queuePrefix+':provider-health:';
  }

  async snapshots(ids:string[]):Promise<Map<string,HealthSnapshot>> {
    const unique=[...new Set(ids)].filter(id=>registeredEndpoints.has(id));
    const keys=unique.map(id=>this.prefix+id);
    let raw:(string|null)[]=[];
    const cache=this.cache;
    if (cache && keys.length) {
      raw=cache.mget ? await cache.mget(...keys).catch(()=>[])
        : await Promise.all(keys.map(key=>cache.get(key).catch(()=>null)));
    }
    const now=Date.now();
    return new Map(unique.map((id,index)=>{
      const state=decode(raw[index]??null);
      const report=officialReport(state.official);
      return [id,{
        ...statusOf(state,report.level,now),...report,
        officialLevel:report.checked===null?null:state.official?.level??null,
        abnormalAt:state.abnormalAt,successAt:state.success,
      }];
    }));
  }

  async getStatuses(ids:string[]):Promise<Record<string,HealthStatus>> {
    const rows=await this.snapshots(ids);
    return Object.fromEntries(ids.map(id=>[id,rows.get(id)?.health??'UNKNOWN']));
  }

  async getStatus(id:string):Promise<HealthStatus> {
    return (await this.getStatuses([id]))[id]!;
  }

  private async change(id:string,apply:(state:State)=>boolean) {
    if (!this.cache || !registeredEndpoints.has(id)) return;
    const key=this.prefix+id;
    try {
      for (let attempt=0;attempt<8;attempt++) {
        const raw=await this.cache.get(key);
        const state=decode(raw);
        if (!apply(state)) return;
        const next=JSON.stringify(state);
        if (!this.cache.eval) {
          await this.cache.set(key,next,'EX',86400);
          return;
        }
        if (await this.cache.eval(compareAndSet,1,key,raw??'',next)) return;
      }
    } catch { /* Health reporting is best effort. */ }
  }

  async publish(id:string,official:Official) {
    await this.change(id,state=>{
      const current=state.official;
      // A failed poll cannot cancel a recent explicit outage or mask the next valid reading.
      if (current && current.level!=='ERROR' && current.level!=='UNKNOWN') {
        if (current.at>official.at) return false;
        if ((official.level==='ERROR' || official.level==='UNKNOWN') &&
          ['PAUSED','UNHEALTHY_ZERO'].includes(current.level) && officialReport(current).level!=='STALE') {
          return false;
        }
      }
      state.official=official;
      return true;
    });
  }

  async reportResult({id,outcome,sample,at}:Observation) {
    if (outcome==='IGNORE') return;
    await this.change(id,state=>{
      // Concurrent workers can finish Redis writes in a different order.
      const last=state.last??0;
      if (at<(state.success??0) || at<=last-windowMs || (outcome==='SUCCESS' && at<last)) return false;
      const latest=Math.max(at,last);
      state.last=latest;
      if (outcome==='SUCCESS') {
        delete state.abnormalAt;
        delete state.abnormalCause;
        delete state.failures;
        state.success=at;
        return true;
      }
      const recent=(state.failures??[]).filter(f=>f.at>latest-windowMs && f.sample!==sample);
      recent.push({at,sample});
      const ongoing=(state.abnormalAt??0)>latest-windowMs;
      if (outcome==='UNAVAILABLE' || recent.length>=3 || ongoing) {
        if (!ongoing || outcome==='UNAVAILABLE') state.abnormalCause=outcome==='UNAVAILABLE'?'UNAVAILABLE':'FAILURES';
        state.abnormalAt=latest;
        delete state.failures;
        delete state.success;
      } else state.failures=recent;
      return true;
    });
  }
}
