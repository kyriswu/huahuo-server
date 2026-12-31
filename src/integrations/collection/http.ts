import type { RecordCall } from '../data-providers/catalog.js';
import { ServiceHttpClient, readTextResponse } from '../http-client.js';
import { object } from '../link-resolution/normalize.js';
import { LinkError } from '../../lib/link-extraction/index.js';
import { requirePublic } from './normalize.js';
import { WorldProviderError, type CallResult, type Card, type CollectionContext, type Row } from './types.js';

export function checkResponse(ok:unknown):asserts ok {
  if (!ok) throw new WorldProviderError('WORLD_PROVIDER_RESPONSE_INVALID');
}

export function checkEnvelope(data:Row) {
  requirePublic(data);
  checkResponse(!Object.keys(object(data.filter_detail)).length &&
    data.ok!==false && data.success!==false && (data.code==null || data.code===0 || data.code===200) &&
    (data.status_code==null || data.status_code===0 || data.status_code==='0'));
}

export function rejected(status:number, response:Response, businessCode?:unknown):never {
  if (status===429) {
    const seconds = Number(response.headers.get('Retry-After'));
    const delay = Number.isSafeInteger(seconds) && seconds>0 ? Math.min(seconds,86400)*1000 : 60_000;
    throw new WorldProviderError('WORLD_PROVIDER_THROTTLED',false,delay);
  }
  if (status===401 || status===402 || status===403) {
    throw new WorldProviderError('WORLD_PROVIDER_ACCOUNT',false,3600_000);
  }
  // Never persist the vendor body. A bounded numeric code distinguishes
  // upstream collection failure from invalid parameters and exhausted credit.
  const suffix=typeof businessCode==='number' && Number.isInteger(businessCode) && businessCode>0 && businessCode<1_000_000
    ? '_'+businessCode : '';
  throw new WorldProviderError(status===200 ? 'WORLD_PROVIDER_REJECTED'+suffix : 'WORLD_PROVIDER_HTTP_FAILED');
}

// Each adapter owns its fixed origin, authorization and wire format. No URLs or credentials from admin input.
interface Transport {
  vendor:'justone'|'tikhub';
  origin:string;
  authorize(url:URL, headers:Headers):void;
  unwrap(body:Row, response:Response):unknown;
}

function createRequest({origin,authorize,unwrap,vendor}:Transport, fetchImpl:typeof fetch, record?:RecordCall) {
  const client = new ServiceHttpClient({ publicEndpoint: true, fetchImpl,dependency:vendor});
  return async (path:string, params:Record<string,string|number>, {signal,beforeRequest,startCall,origin:callOrigin}:CollectionContext,
    method:'GET'|'POST'='GET'):Promise<unknown> => {
    const url = new URL(path,origin);
    checkResponse(url.origin===origin && !url.username && !url.password && !url.search && !url.hash);
    const headers = new Headers();
    if (method==='POST') headers.set('Content-Type','application/json');
    else for (const [key,value] of Object.entries(params)) url.searchParams.set(key,String(value));
    authorize(url,headers);
    const operation = 'keyword' in params ? 'search':'extract';
    signal.throwIfAborted();
    await beforeRequest?.();
    signal.throwIfAborted();
    // Only collection workers supply this recorder. Do not pass the URL, headers or body.
    const finish=await startCall?.({...callOrigin,provider:vendor,path,method});
    const started=performance.now();
    let httpStatus:number|undefined, vendorCode:number|undefined;
    let outcome:CallResult['outcome']='failed';
    try {
      if (signal.aborted) {
        outcome='cancelled';
        signal.throwIfAborted();
      }
      const result=await client.request(url,{method,signal,headers,...(method==='POST'?{body:JSON.stringify(params)}:{})},
        {timeoutMs:30_000,operation},async response=>{
        httpStatus=response.status;
        if (!response.ok) rejected(response.status,response);
        const text = await readTextResponse(response,4*1024*1024);
        // Native JSON.parse can round 19-digit aweme IDs. Node 26 exposes the original number literal.
        const body = object(JSON.parse(text,(_key:string,value:unknown,context?:{source?:string})=>
          typeof value==='number' && Number.isInteger(value) && !Number.isSafeInteger(value)
            ? context?.source : value));
        if (typeof body.code==='number' && Number.isInteger(body.code) && Math.abs(body.code)<2147483648) vendorCode=body.code;
        checkResponse(body.filter_detail==null);
        const data = unwrap(body,response);
        checkResponse(data!=null);
        checkEnvelope(object(data));
        return data;
      });
      outcome='success';
      return result;
    } catch (error) {
      if (error instanceof LinkError) outcome='restricted';
      throw error;
    } finally {
      const elapsedMs=performance.now()-started;
      if (outcome!=='cancelled') record?.(path,outcome,elapsedMs);
      await finish?.({httpStatus,vendorCode,outcome,elapsedMs});
    }
  };
}

export function validCursor(value:unknown):value is string {
  return typeof value==='string' && value.length>0 && Buffer.byteLength(value)<=4096 &&
    !/[\p{Cc}\p{Surrogate}]|:\/\//u.test(value);
}

export function cards(rows:unknown,parse:(row:Row)=>Card|undefined) {
  checkResponse(Array.isArray(rows) && rows.length<=100);
  const items:Card[] = [];
  for (const row of rows) {
    try {
      const item = parse(object(row));
      if (item) items.push(item);
    } catch (error) {
      if (!(error instanceof LinkError)) throw error;
    }
  }
  return {items,rawCount:rows.length};
}

export async function safely<T>(signal:AbortSignal, run:()=>Promise<T>):Promise<T> {
  try {
    signal.throwIfAborted();
    const result = await run();
    signal.throwIfAborted();
    return result;
  } catch (error) {
    signal.throwIfAborted();
    if (error instanceof WorldProviderError) throw error;
    if (error instanceof LinkError) throw new WorldProviderError('WORLD_WORK_RESTRICTED',true);
    // Never forward a vendor's error body, signed URLs or credentials to persistent jobs.
    throw new WorldProviderError('WORLD_PROVIDER_UNAVAILABLE');
  }
}

export function createJustOneRequest(token:string,fetchImpl:typeof fetch,record?:RecordCall) {
  return createRequest({
    vendor:'justone',
    origin:'https://api.justoneapi.com',
    authorize(url) { url.searchParams.set('token',token); },
    unwrap(body,response) {
      if (body.code===302) rejected(429,response);
      if ([100,101,303,600].includes(body.code as number)) rejected(401,response);
      if (body.code!==0) rejected(response.status,response,body.code);
      return body.data;
    },
  },fetchImpl,record);
}

export function createTikHubRequest(token:string,fetchImpl:typeof fetch,record?:RecordCall) {
  return createRequest({
    vendor:'tikhub',
    origin:'https://api.tikhub.io',
    authorize(_url,headers) { headers.set('Authorization','Bearer '+token); },
    unwrap(body,response) {
      if (body.code!==200) rejected(response.status,response,body.code);
      const wrapper = object(body.data);
      if (!('data' in wrapper)) return body.data;
      checkEnvelope(wrapper);
      return wrapper.data;
    },
  },fetchImpl,record);
}
