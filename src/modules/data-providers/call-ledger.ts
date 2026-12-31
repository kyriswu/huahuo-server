import type pg from 'pg';
import { WorldProviderError, type CallResult, type StartCall } from '../../integrations/collection/types.js';
import { operations } from '../../integrations/data-providers/catalog.js';
import { collectionCurrencies, collectionPrice } from './call-pricing.js';
import type { CollectionVendor } from './collection.js';

export const collectionEndpoints=operations.filter(op=>op.module==='collection');
export function chargeRule(provider:CollectionVendor,{httpStatus,vendorCode,outcome,dataXBilling}:CallResult) {
  if (outcome==='cancelled') return 'free'; // cancelled before dispatch
  if (httpStatus===undefined) return 'unknown';
  if (provider==='dataxapi') return dataXBilling??'unknown';
  if (provider==='tikhub') return httpStatus===200?'billable':'free';
  if (vendorCode===undefined) return 'unknown';
  return vendorCode===0?'billable':'free';
}

export function collectionRecorder(pool:pg.Pool, warn:(code:string)=>void):StartCall {
  return async ({provider,path,method,topicId,articleId,page,reason})=>{
    const op=collectionEndpoints.find(item=>item.provider===provider && item.method===method && item.path===path);
    if (!op) throw new WorldProviderError('WORLD_CALL_ENDPOINT_UNKNOWN');
    const tag=topicId && /^[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}$/iu.test(topicId) ? topicId : null;
    const quote=collectionPrice(path);
    const currency=collectionCurrencies[provider];
    // Reserve a durable receipt before issuing a paid request. On abrupt exit
    // its charge stays unknown. Never replay the HTTP request to repair the log.
    const {rows}=await pool.query<{id:string}>(`
      INSERT INTO provider_calls(module,provider,platform,capability,label,method,path,topic_id,topic_name,
        article_id,page,reason,currency,unit_price,cny_rate,price_basis)
      SELECT 'collection',$1,$2,$3,$4,$5,$6,$7,(SELECT name FROM system_tags WHERE id=$7),
        $8,$9,$10,$11,COALESCE(rate.unit_price,$12::numeric),$13,
        CASE WHEN rate.unit_price IS NULL THEN $14::text ELSE 'manual' END
      FROM (SELECT (SELECT unit_price FROM provider_call_rates WHERE path=$6) AS unit_price) rate
      RETURNING id`,[provider,op.source,op.capability,op.label,method,path,tag,articleId,page,reason??'regular',
      currency,quote.unitPrice,currency==='USD'?7:1,quote.priceBasis]).catch(()=>{
      warn('PROVIDER_CALL_START_FAILED');
      throw new WorldProviderError('WORLD_CALL_LOG_UNAVAILABLE');
    });
    const id=rows[0]!.id;
    return async result=>{
      try {
        await pool.query(`UPDATE provider_calls SET http_status=$2,vendor_code=$3,elapsed_ms=$4,outcome=$5,billing=$6
          WHERE id=$1 AND outcome='pending'`,[id,result.httpStatus,result.vendorCode,Math.round(result.elapsedMs),
          result.outcome,chargeRule(provider,result)]);
      } catch { warn('PROVIDER_CALL_FINISH_FAILED'); }
    };
  };
}

// Calendar subtraction in China local time also handles short months and leap days.
// The boundary day itself remains visible and is never deleted by that day's sweep.
export const callCutoff = "(((statement_timestamp() AT TIME ZONE 'Asia/Shanghai')::date - interval '6 months') AT TIME ZONE 'Asia/Shanghai')";
const batchSize=1000;
export async function cleanExpiredProviderCalls(pool:pg.Pool) {
  const result=await pool.query(`WITH expired AS (
    SELECT id FROM provider_calls WHERE started_at < ${callCutoff}
    ORDER BY started_at,id LIMIT $1 FOR UPDATE SKIP LOCKED
  ) DELETE FROM provider_calls c USING expired e WHERE c.id=e.id`,[batchSize]);
  return result.rowCount;
}

// The existing maintenance loop ticks once per minute. Drain a backlog in
// separate, bounded transactions and leave other maintenance work a turn.
export function callCleaner(pool:pg.Pool) {
  let doneDay='';
  return async ()=>{
    const day=new Date(Date.now()+8*3600_000).toISOString().slice(0,10);
    if (day===doneDay || (await cleanExpiredProviderCalls(pool))===batchSize) return;
    // A short batch may have skipped rows locked by another transaction.
    // Only stop for today once the time index confirms nothing remains.
    const remaining=await pool.query(`SELECT 1 FROM provider_calls WHERE started_at < ${callCutoff} LIMIT 1`);
    if (remaining.rowCount===0) doneDay=day;
  };
}
