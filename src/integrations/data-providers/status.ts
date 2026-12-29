import type { Dependencies } from '../../plugins/dependencies.js';
import { ServiceHttpClient, readJsonResponse } from '../http-client.js';
import { operations, type ModuleId, providerIds, type ProviderId, type RecordAccess, type RecordCall, type Source } from './catalog.js';
import { object, string } from '../link-resolution/normalize.js';

const outcomes = ['success','failed','restricted'];
const levels = ['HEALTHY','DEGRADED','UNHEALTHY_PARTIAL','UNHEALTHY_ZERO','UNKNOWN','ERROR'];
const justOnePaths = new Set(operations.filter(item=>item.provider==='justone').map(item=>item.path));
const day = (at:number) => new Date(at+8*3600_000).toISOString().slice(0,10);
const metricId = (module:ModuleId,path:string) => module+':'+path;
const known = new Set(operations.map(item=>metricId(item.module,item.path)));
const tikHubHealth = new URL('https://api.tikhub.io/api/v1/health/deep');

function healthReport(raw: unknown) {
  const report = object(raw);
  const checked = typeof report.at === 'number' ? report.at : null;
  const level = checked && Date.now()-checked>180_000 ? 'STALE'
    : levels.includes(string(report.level)) ? string(report.level) : null;
  return {level,checked};
}

// Advisory only. Neither health observations nor Redis outages affect selection.
export class ProviderStatus {
  private readonly prefix: string;
  constructor(queuePrefix: string, private readonly cache: Dependencies['cache']) {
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
    const http = new ServiceHttpClient({ publicEndpoint: true, fetchImpl});
    const check = async (url: URL, key: string, parse: (body: Record<string,unknown>) => string) => {
      const level = await http.request(url,{}, {timeoutMs:5000},async response => {
        if (!response.ok) return 'ERROR';
        return parse(object(await readJsonResponse(response,256*1024)));
      }).catch(()=>'ERROR');
      await this.cache?.set(this.prefix+'health:'+key,JSON.stringify({level,at:Date.now()}),'EX',86400).catch(()=>undefined);
    };
    const checks = [...justOnePaths].map(path => {
      const url = new URL('https://api.justoneapi.com/status/api-health/detail');
      url.searchParams.set('api',path);
      return check(url,path,body => {
        const data = object(body.data);
        if (body.code !== 0 || data.api !== path) return 'ERROR';
        const value = string(data.level).toUpperCase();
        return levels.includes(value) ? value : 'UNKNOWN';
      });
    });
    // A single dependency probe cannot establish the availability of individual APIs.
    checks.push(check(tikHubHealth,'provider:tikhub',body =>
      body.status === 'ok' ? 'HEALTHY' : body.status === 'degraded' ? 'DEGRADED' : 'ERROR'));
    await Promise.all(checks);
  }

  async platformHealth() {
    return {tikhub:healthReport(await this.read('health:provider:tikhub'))};
  }

  async snapshot() {
    return (await this.report()).operations.filter(item=>item.module==='import');
  }

  async report() {
    const date=day(Date.now());
    const metrics=await this.cache?.hgetall?.(this.prefix+'daily:'+date).catch(()=>null);
    const official=new Map([...justOnePaths].map(path=>[path,this.read('health:'+path)]));
    const rows=await Promise.all(operations.map(async item=>{
      const id=metricId(item.module,item.path);
      const last=object(await this.read('last:'+id));
      const count=(name:string)=>Number(metrics?.[id+':'+name]??0);
      const success=count('success'), failed=count('failed'), restricted=count('restricted');
      const calls=success+failed+restricted;
      return {...item,...healthReport(await official.get(item.path)),
        outcome:outcomes.includes(string(last.outcome)) ? string(last.outcome) : null,
        called:typeof last.at==='number' ? last.at : null,
        today:metrics ? {calls,success,failed,restricted,averageMs:calls?Math.round(count('ms')/calls):null} : null};
    }));
    return {date,operations:rows};
  }
}
