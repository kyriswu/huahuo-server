import type { AppConfig } from '../../config/config.js';
import { digest } from '../../lib/crypto.js';
import { readTextResponse, ServiceHttpClient, ServiceHttpError } from '../http-client.js';
import { endpointId, registeredEndpoints, type Operation, type ProviderId } from './catalog.js';
import type { HealthReporter, TechnicalOutcome } from './health.js';
import { protocols, transportOutcome } from './protocol.js';

type Params=Record<string,string|number|boolean>;
interface Options {
  signal:AbortSignal;
  timeoutMs:number;
  method?:Operation['method'];
  operation?:string;
  headers?:Record<string,string>;
  beforeSend?:()=>Promise<void>;
  receipt?:{httpStatus?:number;vendorCode?:number;technical?:TechnicalOutcome};
}
export class ProviderRequestError extends Error {
  constructor(readonly reason:'UNKNOWN_ENDPOINT'|'UNAVAILABLE') { super(reason); }
}

// One call per dispatch. No automatic retry, fallback, or billable health probe.
export class ProviderClient<P extends ProviderId=ProviderId> {
  private readonly http:ServiceHttpClient;
  constructor(readonly provider:P,private readonly token:string|undefined,readonly fetchImpl:typeof fetch,
    private readonly health?:HealthReporter) {
    this.http=new ServiceHttpClient({publicEndpoint:true,fetchImpl,dependency:provider});
  }

  get configured() { return Boolean(this.token?.trim()); }

  async request(path:string,params:Params,options:Options) {
    const {method='GET',signal,receipt}=options;
    signal.throwIfAborted();
    const id=endpointId({provider:this.provider,method,path});
    if (!registeredEndpoints.has(id)) throw new ProviderRequestError('UNKNOWN_ENDPOINT');
    if (!this.token?.trim()) throw new ProviderRequestError('UNAVAILABLE');
    const protocol=protocols[this.provider];
    const url=new URL(path,protocol.origin);
    if (url.origin!==protocol.origin || url.username || url.password || url.search || url.hash) {
      throw new ProviderRequestError('UNKNOWN_ENDPOINT');
    }
    const headers=new Headers(options.headers);
    if (method==='POST') headers.set('Content-Type','application/json');
    else for (const [key,value] of Object.entries(params)) url.searchParams.set(key,String(value));
    protocol.authorize(url,headers,this.token);
    // Retries for the same input count once. Neither input nor credentials go to Redis.
    const sample=digest(JSON.stringify(Object.entries(params).sort(([a],[b])=>a.localeCompare(b))));
    await options.beforeSend?.();
    signal.throwIfAborted();
    let outcome:TechnicalOutcome='IGNORE';
    try {
      return await this.http.request(url,{method,signal,headers,...(method==='POST'?{body:JSON.stringify(params)}:{})},
        {timeoutMs:options.timeoutMs,operation:options.operation},async response=>{
          if (receipt) receipt.httpStatus=response.status;
          // Never turn a 401/429 HTML response into a broken JSON endpoint.
          let body:Record<string,unknown>={};
          try {
            const raw=await readTextResponse(response,4*1024*1024);
            // Preserve 19-digit platform IDs; native JSON numbers would round them.
            const value:unknown=JSON.parse(raw,(_key:string,v:unknown,ctx?:{source?:string})=>
              typeof v==='number' && Number.isInteger(v) && !Number.isSafeInteger(v)?ctx?.source:v);
            if (value && typeof value==='object' && !Array.isArray(value)) body=value as Record<string,unknown>;
          } catch (error) {
            if (response.ok) throw error instanceof SyntaxError ? new ServiceHttpError('HTTP_RESPONSE_INVALID') : error;
          }
          if (response.ok && receipt && typeof body.code==='number' && Number.isInteger(body.code) && Math.abs(body.code)<2147483648) {
            receipt.vendorCode=body.code;
          }
          outcome=protocol.classify(response.status,body.code);
          return {response,body};
        });
    } catch (error) {
      outcome=transportOutcome(error);
      throw error;
    } finally {
      // Return the same technical observation to the caller's probe lease.
      // Business validation happens later and must not affect this signal.
      if (signal.aborted) outcome='IGNORE';
      if (receipt) receipt.technical=outcome;
      if (this.health) {
        void this.health.reportResult({id,sample,at:Date.now(),outcome}).catch(()=>undefined);
      }
    }
  }
}

type Credentials=Pick<AppConfig,'justOneApiToken'|'tikHubApiToken'|'dataXApiKey'>;
export type ProviderClients={ [P in ProviderId]:ProviderClient<P> };

export function createProviderClients(config:Credentials,fetchImpl:typeof fetch=fetch,health?:HealthReporter):ProviderClients {
  return {
    justone:new ProviderClient('justone',config.justOneApiToken,fetchImpl,health),
    tikhub:new ProviderClient('tikhub',config.tikHubApiToken,fetchImpl,health),
    dataxapi:new ProviderClient('dataxapi',config.dataXApiKey,fetchImpl,health),
  };
}
