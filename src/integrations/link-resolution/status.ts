import type { Dependencies } from '../../plugins/dependencies.js';
import { ServiceHttpClient, readJsonResponse } from '../http-client.js';
import { endpoints, providerIds, type ProviderId, type RecordCall } from './catalog.js';
import { object, string } from './normalize.js';

const outcomes = ['success','failed','restricted'];
const levels = ['HEALTHY','DEGRADED','UNHEALTHY_PARTIAL','UNHEALTHY_ZERO','UNKNOWN','ERROR'];
const justOneEndpoints = endpoints.filter(item => item.provider === 'justone');
const tikHubHealth = new URL('https://api.tikhub.io/api/v1/health/deep');

function healthReport(raw: unknown) {
  const report = object(raw);
  const checked = typeof report.at === 'number' ? report.at : null;
  const level = checked && Date.now()-checked>180_000 ? 'STALE'
    : levels.includes(string(report.level)) ? string(report.level) : null;
  return {level,checked};
}

// Advisory only. Neither health observations nor Redis outages affect selection.
export class LinkProviderStatus {
  private readonly prefix: string;
  constructor(queuePrefix: string, private readonly cache: Dependencies['cache']) {
    this.prefix = queuePrefix + ':link-providers:';
  }

  async publishConfigured(ids: ProviderId[]) {
    await this.cache?.set(this.prefix+'configured',JSON.stringify(ids),'EX',30).catch(()=>undefined);
  }

  private async read(key: string): Promise<unknown> {
    try {
      const raw = await this.cache?.get(this.prefix+key);
      return raw ? JSON.parse(raw) : null;
    } catch { return null; }
  }

  async configured() {
    const ids = await this.read('configured');
    return Array.isArray(ids) ? providerIds.filter(id => ids.includes(id)) : null;
  }

  record: RecordCall = (path, outcome) => {
    const value = JSON.stringify({outcome,at:Date.now()});
    void this.cache?.set(this.prefix+'last:'+path,value,'EX',86400).catch(()=>undefined);
  };

  async checkOfficial(fetchImpl: typeof fetch = fetch) {
    if (!this.cache) return;
    const http = new ServiceHttpClient({fetchImpl});
    const check = async (url: URL, key: string, parse: (body: Record<string,unknown>) => string) => {
      const level = await http.request(url,{}, {timeoutMs:5000},async response => {
        if (!response.ok) return 'ERROR';
        return parse(object(await readJsonResponse(response,256*1024)));
      }).catch(()=>'ERROR');
      await this.cache?.set(this.prefix+'health:'+key,JSON.stringify({level,at:Date.now()}),'EX',86400).catch(()=>undefined);
    };
    const checks = justOneEndpoints.map(({path}) => {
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
    return Promise.all(endpoints.map(async item => {
      const [recent,official] = await Promise.all([this.read('last:'+item.path),
        item.provider === 'justone' ? this.read('health:'+item.path) : null]);
      const last = object(recent);
      return {...item,...healthReport(official),
        outcome:outcomes.includes(string(last.outcome)) ? string(last.outcome) : null,
        called:typeof last.at === 'number' ? last.at : null};
    }));
  }
}
