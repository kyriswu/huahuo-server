import type { Dependencies } from '../../plugins/dependencies.js';
import { ProviderHealth, officialReport, type Official } from './health.js';
import { checkOfficial } from './official.js';
import { operations, endpointId, type ModuleId, providerIds, type ProviderId, type RecordAccess, type RecordCall, type Source } from './catalog.js';
import { object, string } from '../platform-content/normalize.js';

const outcomes = ['success','failed','restricted'];
const day = (at:number) => new Date(at+8*3600_000).toISOString().slice(0,10);
const metricId = (module:ModuleId,path:string) => module+':'+path;
const known = new Set(operations.map(item=>metricId(item.module,item.path)));

export class ProviderStatus {
  readonly health:ProviderHealth;
  private readonly prefix: string;
  constructor(queuePrefix: string, private readonly cache: Dependencies['cache']) {
    this.health=new ProviderHealth(queuePrefix,cache);
    this.prefix = queuePrefix + ':link-providers:';
  }

  async publishConfigured(ids: ProviderId[], role:'extraction'|'collection'='extraction') {
    await this.cache?.set(this.prefix+'configured:'+role,JSON.stringify(ids),'EX',30).catch(()=>undefined);
  }

  private async read(key: string): Promise<unknown> {
    try {
      const raw = await this.cache?.get(this.prefix+key);
      return raw ? JSON.parse(raw) : null;
    } catch { return null; }
  }

  async configured(role:'extraction'|'collection'='extraction') {
    const ids = await this.read('configured:'+role);
    return Array.isArray(ids) ? providerIds.filter(id => ids.includes(id)) : null;
  }

  private observe(module:ModuleId,path:string,outcome:string,elapsedMs=0) {
    const id=metricId(module,path);
    if (!known.has(id)) return; // Never use request parameters or user URLs as Redis keys.
    const at=Date.now();
    const daily=this.prefix+'daily:'+day(at);
    const last=this.prefix+'last:'+id;
    const value=JSON.stringify({outcome,at});
    const batch=this.cache?.multi?.();
    if (!batch) {
      void this.cache?.set(last,value,'EX',86400).catch(()=>undefined);
      return;
    }
    void batch.hincrby(daily,id+':'+outcome,1)
      .hincrby(daily,id+':ms',Math.max(0,Math.round(elapsedMs)))
      .expire(daily,172800).set(last,value,'EX',86400).exec().catch(()=>undefined);
  }

  record:RecordCall = (path,outcome,elapsed) => this.observe('import',path,outcome,elapsed);
  recordCollection:RecordCall = (path,outcome,elapsed) => this.observe('collection',path,outcome,elapsed);

  recordAccess:RecordAccess = (source,provider,path,outcome,elapsed) => {
    const item=operations.find(op=>op.module==='access' && op.source===source && op.provider===provider && op.path===path);
    if (!item) return;
    this.observe('access',item.path,outcome,elapsed);
    const value=JSON.stringify({provider,outcome,called:Date.now()});
    void this.cache?.set(this.prefix+'access:'+source,value,'EX',86400).catch(()=>undefined);
  };

  async lastAccess(source:Source) {
    const {provider,outcome,called} = object(await this.read('access:'+source));
    const vendor = providerIds.find(id => id===provider);
    if (!vendor || (outcome!=='success' && outcome!=='failed') || typeof called!=='number' || !Number.isSafeInteger(called)) return null;
    return {provider:vendor,outcome,called};
  }

  async checkOfficial(fetchImpl: typeof fetch = fetch) {
    if (!this.cache) return;
    const report=await checkOfficial(this.health,fetchImpl);
    await this.cache.set(this.prefix+'health:provider:tikhub',JSON.stringify(report),'EX',86400).catch(()=>undefined);
  }

  async platformHealth() {
    return {tikhub:officialReport(await this.read('health:provider:tikhub') as Official|undefined)};
  }

  async snapshot() {
    return (await this.report()).operations.filter(item=>item.module==='import');
  }

  async report() {
    const date=day(Date.now());
    const metrics=await this.cache?.hgetall?.(this.prefix+'daily:'+date).catch(()=>null);
    const snapshots=await this.health.snapshots(operations.map(endpointId));
    const rows=await Promise.all(operations.map(async item=>{
      const id=metricId(item.module,item.path);
      const last=object(await this.read('last:'+id));
      const count=(name:string)=>Number(metrics?.[id+':'+name]??0);
      const success=count('success'), failed=count('failed'), restricted=count('restricted');
      const calls=success+failed+restricted;
      const {health,level,checked}=snapshots.get(endpointId(item))!;
      return {...item,health,level,checked,
        outcome:outcomes.includes(string(last.outcome)) ? string(last.outcome) : null,
        called:typeof last.at==='number' ? last.at : null,
        today:metrics ? {calls,success,failed,restricted,averageMs:calls?Math.round(count('ms')/calls):null} : null};
    }));
    return {date,operations:rows};
  }
}
