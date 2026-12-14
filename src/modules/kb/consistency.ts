import type pg from 'pg';
import { digest } from '../../lib/crypto.js';
import { assetJoins, documentJoins, visibleDocument } from './read.js';
import { sameIndexTarget } from './repository.js';
import { tablesForSource, type KbSnapshot, type KbSourceType } from './types.js';

export const auditMaxPageSize = 128;
export const assetPointMetadataFields = new Set(['asset_kind','created_at','updated_at','build_id']);
const retirementGraceSeconds = 3600;
export interface AuditBuildCursor { buildId: string; ordinal: number }
export interface AuditCursor { postgres?: AuditBuildCursor | null; milvus?: string | null }
export type ExternalPoint = Readonly<Record<string, unknown>>;
export interface PointInspection {
  lookup(ids: readonly string[]): Promise<ExternalPoint[]>;
  page(after: string | undefined, limit: number): Promise<ExternalPoint[]>;
}

export interface ExpectedPoint {
  build_id: string; point_id: string; ordinal: number; user_id: string; source_id: string;
  source_type: KbSourceType; workspace_id?: string; content_hash: string;
  source_start: number; source_end: number; index_status: string; input_hash?: string;
  asset_kind?: string; created_at?: Date; updated_at?: Date;
}
type Finding = { pointId: string; buildId?: string; reason: 'missing' | 'metadata' | 'protected' | 'recent' | 'retired' | 'untracked' | 'changed'; fields?: string[] };

export const auditPrimary = (snapshot: KbSnapshot) => snapshot.assetMetadata ? 'chunk_id' : 'id';
export function auditIndexFields(snapshot: KbSnapshot): string[] {
  const identity = [auditPrimary(snapshot),'user_id','source_id'];
  return snapshot.assetMetadata
    ? [...identity,'build_id','asset_kind','created_at','updated_at']
    : [...identity,'source_type','workspace_id','index_status',...(snapshot.indexLayout ? [] : ['text'])];
}
export const auditTargetValues = ({ target, indexLayout }: KbSnapshot) => [target.connectionId,target.database,target.collection,indexLayout ?? null];
// Physical deletes and reverse checks bind to the collection independently of layout or config hash.
const currentLayout = "(b.snapshot->>'indexLayout') IS NOT DISTINCT FROM $4::text";

function expectedQuery(type: KbSourceType) {
  const { builds,chunks } = tablesForSource(type), asset = type === 'content_asset';
  return `SELECT b.id AS build_id,c.point_id,c.ordinal,b.user_id,b.source_id,b.source_type,c.content_hash,
    c.source_start,c.source_end,c.index_status
    ${asset?',c.input_hash,asset.asset_kind,asset.created_at,asset.updated_at':',b.workspace_id'}
    FROM ${builds} b JOIN ${chunks} c ON c.build_id=b.id AND c.index_status='ready'
    JOIN users owner ON owner.id=b.user_id AND owner.status='active' AND owner.deleted_at IS NULL
    ${asset?assetJoins:documentJoins}
    WHERE b.published AND b.status='ready' AND ${sameIndexTarget('b')} AND ${currentLayout}
    ${asset?'':`AND ${visibleDocument}`}`;
}

/** Compare only fields the selected layout actually stores. The point ID binds the saved chunk plan. */
export function mismatchedPointFields(snapshot: KbSnapshot, point: ExpectedPoint, row: ExternalPoint): string[] {
  const expected: Record<string,unknown> = { user_id:point.user_id,source_id:point.source_id };
  if (snapshot.assetMetadata) Object.assign(expected,{build_id:point.build_id,asset_kind:point.asset_kind,
    created_at:point.created_at?.getTime(),updated_at:point.updated_at?.getTime()});
  else Object.assign(expected,{source_type:point.source_type,workspace_id:point.workspace_id,index_status:'ready'});
  const fields = Object.entries(expected).flatMap(([key,value]) => {
    const observed = row[key];
    return (typeof value==='number' && (typeof observed==='string'||typeof observed==='number') ? Number(observed) : observed)===value ? [] : [key];
  });
  if (!snapshot.assetMetadata&&!snapshot.indexLayout&&(typeof row.text!=='string'||digest(row.text)!==point.content_hash)) fields.push('text');
  return fields;
}

export async function expectedBuildPoints(pool: pg.Pool, type: KbSourceType, snapshot: KbSnapshot, buildId: string, after: number, limit: number) {
  return (await pool.query<ExpectedPoint>(`${expectedQuery(type)} AND b.id=$5 AND c.ordinal>$6 ORDER BY c.ordinal LIMIT $7`,
    [...auditTargetValues(snapshot),buildId,after,limit])).rows;
}

export async function expectedPointsById(pool: Pick<pg.Client,'query'>,type:KbSourceType,snapshot:KbSnapshot,ids:string[],buildId?:string) {
  return (await pool.query<ExpectedPoint>(`${expectedQuery(type)} AND c.point_id=ANY($5::text[])
    AND ($6::uuid IS NULL OR b.id=$6)`,[...auditTargetValues(snapshot),ids,buildId??null])).rows;
}

/** A bounded forward and reverse page. Observations may change between stores, so findings are confirmed once. */
export async function auditKbPage(pool: pg.Pool, type: 'content_asset'|'file', snapshot: KbSnapshot, index: PointInspection,
  cursor: AuditCursor = {}, limit = auditMaxPageSize, signal?: AbortSignal) {
  if(!Number.isSafeInteger(limit)||limit<1||limit>auditMaxPageSize)throw new Error('KB_AUDIT_PAGE_SIZE_INVALID');
  const {builds,chunks}=tablesForSource(type),sql=expectedQuery(type),target=auditTargetValues(snapshot),key=auditPrimary(snapshot);
  const findings:Finding[]=[];
  const pointId=(row:ExternalPoint)=>String(row[key]);
  const byId=(rows:ExternalPoint[])=>new Map(rows.map(row=>[pointId(row),row]));
  const check=()=>signal?.throwIfAborted();
  const lookup=async(ids:string[])=>{check();return byId(ids.length?await index.lookup(ids):[]);};
  const expectedByPoints=async(ids:string[])=>{
    check();
    return expectedPointsById(pool,type,snapshot,ids);
  };
  const referenceStates=async(ids:string[])=>{
    check();
    const {rows}=await pool.query<{point_id:string;protected:boolean;recent:boolean}>(`SELECT c.point_id,
      bool_or(NOT (${currentLayout}) OR b.status IN ('pending','indexing')
        OR (b.status='failed' AND b.planned AND b.cleanup_status<>'ready')
        OR coalesce(t.state NOT IN ('succeeded','failed','cancelled'),false)) AS protected,
      bool_or(greatest(b.updated_at,coalesce(t.updated_at,b.updated_at))>=now()-$6*interval '1 second') AS recent
      FROM ${chunks} c JOIN ${builds} b ON b.id=c.build_id
      LEFT JOIN tasks t ON t.id=b.task_id AND t.user_id=b.user_id
        AND t.workspace_id IS NOT DISTINCT FROM ${type==='content_asset'?'NULL::uuid':'b.workspace_id'}
      WHERE c.point_id=ANY($5::text[]) AND ${sameIndexTarget('b')} GROUP BY c.point_id`,[...target,ids,retirementGraceSeconds]);
    return new Map(rows.map(row=>[row.point_id,row]));
  };
  check();
  const fromPg=cursor.postgres===null?[]:(await pool.query<ExpectedPoint>(`${sql}
    AND ($5::uuid IS NULL OR (b.id,c.ordinal)>($5::uuid,$6::integer))
    ORDER BY b.id,c.ordinal LIMIT $7`,[...target,cursor.postgres?.buildId??null,cursor.postgres?.ordinal??-1,limit+1])).rows;
  const expected=fromPg.slice(0,limit);
  const remote=await lookup(expected.map(item=>item.point_id));
  const uncertain=expected.filter(item=>{
    const row=remote.get(item.point_id);
    return !row||mismatchedPointFields(snapshot,item,row).length;
  });
  if(uncertain.length){
    const ids=[...new Set(uncertain.map(item=>item.point_id))];
    const again=await lookup(ids);
    const observed=new Map((await expectedByPoints(ids)).map(item=>[item.point_id,item]));
    for(const candidate of uncertain){
      const item=observed.get(candidate.point_id);
      if(!item||item.build_id!==candidate.build_id||item.ordinal!==candidate.ordinal){
        findings.push({reason:'changed',pointId:candidate.point_id,buildId:candidate.build_id});continue;
      }
      const row=again.get(item.point_id);
      if(!row)findings.push({reason:'missing',pointId:item.point_id,buildId:item.build_id});
      else{
        const fields=mismatchedPointFields(snapshot,item,row);
        if(fields.length)findings.push({reason:'metadata',pointId:item.point_id,buildId:item.build_id,fields});
      }
    }
  }
  check();
  const fromMilvus=cursor.milvus===null?[]:await index.page(cursor.milvus,limit+1),actual=fromMilvus.slice(0,limit);
  if(actual.length){
    const ids=actual.map(pointId);
    const expectedIds=new Set((await expectedByPoints(ids)).map(item=>item.point_id));
    const possible=ids.filter(id=>!expectedIds.has(id));
    if(possible.length){
      const first=await referenceStates(possible);
      const unclear=possible.filter(id=>!first.get(id)?.protected&&!first.get(id)?.recent);
      const stillPresent=await lookup(unclear);
      const nowExpected=unclear.length?new Set((await expectedByPoints(unclear)).map(row=>row.point_id)):new Set<string>();
      const nowRefs=unclear.length?await referenceStates(unclear):first;
      for(const pointId of possible){
        const initial=first.get(pointId),latest=nowRefs.get(pointId);
        const reason=initial?.protected?'protected':initial?.recent?'recent'
          :!stillPresent.has(pointId)||nowExpected.has(pointId)?'changed'
           :latest?.protected?'protected':latest?.recent?'recent':latest?'retired':'untracked';
        findings.push({pointId,reason});
      }
    }
  }
  const lastPg=expected.at(-1),lastMilvus=actual.at(-1);
  const postgres=fromPg.length>limit&&lastPg?{buildId:lastPg.build_id,ordinal:lastPg.ordinal}:null;
  const milvus=fromMilvus.length>limit&&lastMilvus?pointId(lastMilvus):null;
  return {next:postgres||milvus?{postgres,milvus}:null,expected:expected.length,observed:actual.length,findings};
}
