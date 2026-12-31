import { randomUUID } from 'node:crypto';
import type pg from 'pg';
import type { ProviderCallQuery, ProviderCallRates, ProviderCallReport, RateChange } from '../../contracts/provider-calls.js';
import { assertSuperadmin, type AdminScope } from '../admin/service.js';
import { DomainError, transaction } from '../identity/store.js';
import { callCutoff, collectionEndpoints } from './call-ledger.js';
import { collectionCurrencies, collectionPrice, comparisonRates } from './call-pricing.js';

export async function callRates(pool:pg.Pool):Promise<ProviderCallRates> {
  const result=await pool.query<{path:string;unit_price:string;revision:number}>('SELECT path,unit_price,revision FROM provider_call_rates');
  const prices=new Map(result.rows.map(row=>[row.path,row]));
  const rates:ProviderCallRates=collectionEndpoints.map(({provider,source,method,path,capability,label})=>{
    const rate=prices.get(path), quote=collectionPrice(path);
    return {provider,platform:source,method,path,capability,label,currency:collectionCurrencies[provider],
      unitPrice:rate?.unit_price??quote.unitPrice,revision:rate?.revision??0,
      priceBasis:rate?'manual':quote.priceBasis,comparisonOnly:false};
  });
  return [...rates,...comparisonRates];
}

export async function saveCallRate(pool:pg.Pool,scope:AdminScope,{path,unitPrice,revision}:RateChange,traceId:string) {
  return transaction(pool,async tx=>{
    await assertSuperadmin(tx,scope);
    if (!collectionEndpoints.some(op=>op.path===path)) throw new DomainError(400,'PROVIDER_RATE_INVALID');
    const prior=await tx.query<{unit_price:string;revision:number}>(
      'SELECT unit_price,revision FROM provider_call_rates WHERE path=$1 FOR UPDATE',[path]);
    const row=prior.rows[0];
    if ((row?.revision??0)!==revision) throw new DomainError(409,'PROVIDER_RATE_CONFLICT');
    const result=await tx.query(`INSERT INTO provider_call_rates(path,unit_price) VALUES ($1,$2)
      ON CONFLICT (path) DO UPDATE SET unit_price=EXCLUDED.unit_price,revision=provider_call_rates.revision+1
      WHERE provider_call_rates.revision=$3 RETURNING revision`,[path,unitPrice,revision]);
    if (!result.rowCount) throw new DomainError(409,'PROVIDER_RATE_CONFLICT');
    const before=row?.unit_price??collectionPrice(path).unitPrice;
    await tx.query(`INSERT INTO admin_audit_events(id,admin_id,action,reason,trace_id)
      VALUES ($1,$2,'provider.rate.update',$3,$4)`,[randomUUID(),scope.adminId,JSON.stringify({path,before,unitPrice,revision}),traceId]);
    return {revision:Number(result.rows[0].revision)};
  });
}

const charge=`CASE WHEN billing='billable' THEN CASE WHEN unit_price IS NULL THEN 'unpriced' ELSE 'estimated' END ELSE billing END`;
const estimate="CASE WHEN billing='free' THEN 0 WHEN billing='billable' THEN unit_price END";
const fields='provider,platform,method,path,label,capability,currency';
const sums=`count(*)::int AS calls, count(*) FILTER (WHERE billing='billable')::int AS billable,
  count(*) FILTER (WHERE billing='unknown')::int AS unknown,
  count(*) FILTER (WHERE billing='billable' AND unit_price IS NULL)::int AS unpriced,
  sum((${estimate})*cny_rate)::text AS "estimatedCny"`;

export async function callReport(pool:pg.Pool,q:ProviderCallQuery):Promise<ProviderCallReport> {
  if (q.from>q.to || (q.before && BigInt(q.before)>9223372036854775807n)) throw new DomainError(400,'PROVIDER_CALL_RANGE_INVALID');
  const values:(string|number)[]=[q.from,q.to];
  const clauses=[`started_at >= ${callCutoff}`,`started_at >= ($1::date::timestamp AT TIME ZONE 'Asia/Shanghai')`,
    `started_at < (($2::date+1)::timestamp AT TIME ZONE 'Asia/Shanghai')`];
  for(const key of ['module','platform','provider','capability','outcome','path','reason'] as const) {
    const value=q[key];
    if (value) clauses.push(key+'=$'+values.push(value));
  }
  if (q.topic) clauses.push(`strpos(lower(topic_name),lower($${values.push(q.topic)}))>0`);
  if (q.charge) clauses.push(`(${charge})=$${values.push(q.charge)}`);
  if (q.view!=='details') {
    // Aggregate native amounts only for a single endpoint. The overall total
    // uses the per-call exchange rate and never treats an unknown charge as free.
    const {rows}=await pool.query(`SELECT ${fields},${sums},sum(${estimate})::text AS estimated,
      CASE WHEN count(price_basis)=0 THEN NULL
        WHEN count(price_basis)=count(*) AND min(price_basis)=max(price_basis) THEN min(price_basis)
        ELSE 'mixed' END AS "priceBasis",
      (min(unit_price)<>max(unit_price) OR count(unit_price)<count(*)) AND count(unit_price)>0 AS "multiplePrices",
      CASE WHEN count(unit_price)=count(*) AND min(unit_price)=max(unit_price) THEN min(unit_price)::text END AS "unitPrice"
      FROM provider_calls WHERE ${clauses.join(' AND ')}
      GROUP BY GROUPING SETS ((${fields}),())
      ORDER BY sum((${estimate})*cny_rate) DESC NULLS LAST,path`,values);
    const total=rows.find(r=>r.path===null);
    return {totals:total,groups:rows.filter(r=>r.path!==null),items:[],next:null};
  }
  const size=q.limit??30;
  if (q.before) clauses.push(`(started_at,id)<(SELECT started_at,id FROM provider_calls WHERE id=$${values.push(q.before)})`);
  const {rows}=await pool.query<ProviderCallReport['items'][number]>(`
    SELECT id::text AS id,started_at AS "startedAt",module,${fields},topic_name AS "topicName",article_id::text AS "articleId",
      page,reason,outcome,http_status AS "httpStatus",vendor_code AS "vendorCode",elapsed_ms AS "elapsedMs",
      ${charge} AS charge,price_basis AS "priceBasis",unit_price::text AS "unitPrice",cny_rate::text AS "cnyRate",
      (${estimate})::text AS estimated,((${estimate})*cny_rate)::text AS "estimatedCny"
    FROM provider_calls WHERE ${clauses.join(' AND ')}
    ORDER BY started_at DESC,provider_calls.id DESC LIMIT $${values.push(size+1)}`,values);
  return {items:rows.slice(0,size),next:rows.length>size?rows[size-1]!.id:null};
}
