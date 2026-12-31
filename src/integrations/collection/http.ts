import { randomUUID } from 'node:crypto';
import { digest } from '../../lib/crypto.js';
import { dataXPrices, endpointId, type RecordCall } from '../data-providers/catalog.js';
import type { TechnicalOutcome } from '../data-providers/health.js';
import { type ProviderClient, ProviderRequestError } from '../data-providers/request.js';
import { object } from '../platform-content/normalize.js';
import { LinkError } from '../../lib/link-extraction/index.js';
import { publicData, InvalidEnvelope, requirePublic } from '../platform-content/public.js';
import { WorldProviderError, type CallResult, type Card, type CollectionContext, type Row } from './types.js';

export function checkResponse(ok:unknown):asserts ok {
  if (!ok) throw new WorldProviderError('WORLD_PROVIDER_RESPONSE_INVALID');
}

export function requireDataXPublic(row:Row) {
  for (const item of [row,object(row.ext),object(row.status),object(object(row.ext).status)]) {
    requirePublic(item);
    if (item.paywall || item.is_trial || item.truncated || item.private || item.deleted) {
      throw new LinkError('LINK_ACCESS_UNKNOWN');
    }
  }
}

// A restricted work can arrive inside an error or partial envelope. Check this
// before classifying an incomplete response as safe to retry elsewhere.
function checkAccess(body:Row,dataX:boolean) {
  const data=object(body.data);
  for (const row of [body,data,object(data.data),object(data.item)]) {
    if (dataX) requireDataXPublic(row);
    else requirePublic(row);
    const filter=row.filter_detail;
    if (filter && (typeof filter!=='object' || Object.keys(filter).length)) throw new LinkError('LINK_ACCESS_UNKNOWN');
  }
}

function rejected(status:number, response:Response, businessCode?:unknown):never {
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

// Collection owns the budget and billing checks before dispatch.
export function collectionRequest(client:ProviderClient,record?:RecordCall) {
  const vendor=client.provider;
  return async (path:string, params:Record<string,string|number>, ctx:CollectionContext,
    method:'GET'|'POST'='GET'):Promise<unknown> => {
    const {signal,beforeRequest,startCall,origin}=ctx;
    const receipt:CallResult & {technical?:TechnicalOutcome}={outcome:'failed',elapsedMs:0};
    let finish:Awaited<ReturnType<NonNullable<typeof startCall>>>|undefined;
    let release:((outcome:TechnicalOutcome,retryAfterMs?:number)=>Promise<void>)|undefined;
    let cooldown:number|undefined;
    let started:number|undefined;
    try {
      const price=vendor==='dataxapi'?dataXPrices.get(path):undefined;
      if (vendor==='dataxapi' && !price) throw new WorldProviderError('WORLD_CALL_ENDPOINT_UNKNOWN',true);
      const search='keyword' in params || 'query' in params;
      const {response,body}=await client.request(path,params,{
        signal,method,timeoutMs:30_000,operation:search?'search':'extract',receipt,
        headers:price?{
          'X-Max-Price':price,
          'Idempotency-Key':digest(JSON.stringify([ctx.idempotencyScope??randomUUID(),path,params])),
        }:undefined,
        async beforeSend() {
          if (ctx.acquireEndpoint) {
            const admission=await ctx.acquireEndpoint(endpointId({provider:vendor,path,method}));
            if ('waitMs' in admission) throw new WorldProviderError('WORLD_ENDPOINT_DEFERRED',false,admission.waitMs);
            release=admission.finish;
          }
          await beforeRequest?.();
          signal.throwIfAborted();
          finish=await startCall?.({...origin,provider:vendor,path,method});
          started=performance.now();
          if (signal.aborted) receipt.outcome='cancelled';
        },
      });
      if (vendor==='dataxapi') {
        const meta=object(body.meta), billing=object(meta.billing);
        const amount=typeof billing.amount==='string' && /^\d+(\.\d+)?$/u.test(billing.amount)
          ? Number(billing.amount) : billing.amount;
        receipt.dataXBilling=meta.replayed===true ? 'free' :
          billing.currency==='USD' && typeof amount==='number' && Number.isFinite(amount) && amount>=0 ?
            (amount>0?'billable':'free'):'unknown';
        if (response.status===404 && body.code==='not_found') throw new LinkError('LINK_DELETED');
        if (!search) checkAccess(body,true);
        if (!response.ok) rejected(response.status,response);
        checkResponse(body.code==='ok' && meta.result_status==='complete');
        requirePublic(body,object(body.data));
        receipt.outcome='success';
        return body;
      }
      if (!search) checkAccess(body,false);
      if (!response.ok) rejected(response.status,response);
      checkResponse(body.filter_detail==null);
      if (vendor==='justone') {
        if (receipt.technical==='UNAVAILABLE') throw new WorldProviderError('WORLD_PROVIDER_ENDPOINT_UNAVAILABLE');
        if (body.code===302) rejected(429,response);
        if ([100,101,303,600,601,602].includes(body.code as number)) rejected(401,response);
      }
      if (body.code!==(vendor==='justone'?0:200)) rejected(response.status,response,body.code);
      const data=publicData(vendor,body);
      receipt.outcome='success';
      return data;
    } catch (error) {
      if (error instanceof WorldProviderError && ['WORLD_PROVIDER_THROTTLED','WORLD_PROVIDER_ACCOUNT'].includes(error.code)) {
        cooldown=error.retryAfterMs;
      }
      if (error instanceof ProviderRequestError) throw new WorldProviderError(
        error.reason==='UNKNOWN_ENDPOINT'?'WORLD_CALL_ENDPOINT_UNKNOWN':'WORLD_PROVIDER_UNAVAILABLE');
      if (error instanceof InvalidEnvelope) throw new WorldProviderError('WORLD_PROVIDER_RESPONSE_INVALID');
      if (error instanceof LinkError) receipt.outcome='restricted';
      throw error;
    } finally {
      if (release) await release(receipt.technical??'IGNORE',cooldown).catch(()=>undefined);
      if (started!==undefined) {
        receipt.elapsedMs=performance.now()-started;
        if (receipt.outcome!=='cancelled') record?.(path,receipt.outcome,receipt.elapsedMs);
        await finish?.(receipt);
      }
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
