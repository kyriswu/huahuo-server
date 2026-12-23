import {AsyncLocalStorage} from 'node:async_hooks';
import {randomUUID} from 'node:crypto';
import {captureTraceContext} from '../observability/telemetry.js';
export {currentTelemetryFields,captureTraceContext,withTraceContext,tracedOperation,normalizeTraceContext} from '../observability/telemetry.js';

const context=new AsyncLocalStorage<{traceId:string;taskId?:string}>();
export const validTraceId=(value:unknown):value is string=>typeof value==='string'&&/^[A-Za-z0-9._:-]{6,96}$/.test(value);
export const currentTraceId=()=>context.getStore()?.traceId;
export const currentTaskId=()=>context.getStore()?.taskId;
export const resolveTraceId=(value?:unknown)=>validTraceId(value)?value:currentTraceId()??randomUUID();
export function withTraceId<T>(traceId:string,execute:()=>T,taskId?:string):T{
 if(!validTraceId(traceId))throw new Error('TRACE_ID_INVALID');
 return context.run({traceId,taskId},execute);
}
export function traceHeaders(headers?:HeadersInit):Headers{
 const result=new Headers(headers),id=currentTraceId();
 if(id)result.set('X-Trace-Id',id);
 for(const [key,value]of Object.entries(captureTraceContext()))if(value)result.set(key,value);
 return result;
}
