import type pg from 'pg';
import type { AssetKind } from '../../contracts/asset-kind.js';
import type { ContentStatus } from '../../contracts/content-status.js';
import { transaction, DomainError } from '../identity/store.js';
import { tablesForSource, type KbBuild, type KbSnapshot, type KbSource, type KbSourceType } from './types.js';
import { digest } from '../../lib/crypto.js';
import type { AssetIndexMetadata } from '../../lib/search-index/types.js';
import { documentImportSql } from '../content-assets/file-formats.js';

interface ContentAssetIndexRow {
 state: string;
 processing_status: ContentStatus;
 asset_kind: AssetKind;
 created_at: Date;
 updated_at: Date;
 revision: string | null;
 content?: string | null;
 has_content?: boolean;
 document_import: boolean;
 initial_outline_pending: boolean;
 default_asset_unedited: boolean;
 file_document_id:string|null;
 pending_file_document_id:string|null;
}
type SourceRead = 'full' | 'status';
// Match String.trim() for assets whose saved body consists only of whitespace.
export const sourceBodyTrimCharacters = '\t\n\v\f\r \u00a0\u1680\u2000\u2001\u2002\u2003\u2004\u2005\u2006\u2007\u2008\u2009\u200a\u2028\u2029\u202f\u205f\u3000\ufeff';
export const sameIndexTarget = (alias: string, first = 1) => `
  ${alias}.snapshot #>> '{target,connectionId}'=$${first}
  AND ${alias}.snapshot #>> '{target,database}'=$${first+1}
  AND ${alias}.snapshot #>> '{target,collection}'=$${first+2}`;
export const uuidFor=(value:string)=>{const h=digest(value);return `${h.slice(0,8)}-${h.slice(8,12)}-4${h.slice(13,16)}-a${h.slice(17,20)}-${h.slice(20,32)}`;};
export async function createBuild(tx:Pick<pg.Client,'query'>,source:KbSource,taskId:string,snapshot:KbSnapshot):Promise<KbBuild>{
 const {builds,chunks}=tablesForSource(source.type);
 const id=uuidFor(JSON.stringify([source.type,source.id,source.revision,snapshot.configHash]));
 const fields = [id,source.type,source.id,source.revision,source.userId,taskId,digest(source.content),snapshot.configHash,JSON.stringify(snapshot)];
 const row=(await tx.query<KbBuild>(`INSERT INTO ${builds}(id,source_type,source_id,source_revision,user_id,task_id,content_hash,config_hash,snapshot)
 VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9::jsonb) ON CONFLICT(id) DO UPDATE SET task_id=EXCLUDED.task_id,updated_at=now() RETURNING *`,fields)).rows[0]!;
 if(!row.published&&(row.status==='deleted'||row.cleanup_status==='ready')){
  await tx.query(`DELETE FROM ${chunks} WHERE build_id=$1`,[row.id]);
  await tx.query(`UPDATE ${builds} SET planned=false,status='pending',cleanup_status='pending',chunk_count=0,empty_plan_reason=NULL WHERE id=$1`,[row.id]);
  row.planned=false;row.status='pending';row.cleanup_status='pending';row.chunk_count=0;
 }
 return row;
}
export async function persistedPlanState(tx:Pick<pg.Client,'query'>,type:KbSourceType,id:string){
 const {builds,chunks}=tablesForSource(type);
 const {rows:[state]}=await tx.query<{planned:boolean;chunk_count:number;total:number;ready:number;first:number|null;last:number|null}>(`
  SELECT b.planned,b.chunk_count,c.total,c.ready,c.first,c.last FROM ${builds} b CROSS JOIN LATERAL (
   SELECT count(*)::int AS total,(count(*) FILTER (WHERE index_status='ready'))::int AS ready,
    min(ordinal) AS first,max(ordinal) AS last FROM ${chunks} WHERE build_id=b.id
  ) c WHERE b.id=$1`,[id]);
 return state;
}
export async function sourceState(tx:Pick<pg.Client,'query'>,build:Pick<KbBuild,'source_type'|'source_id'|'user_id'|'workspace_id'>,lock=false,read:SourceRead='full'):Promise<{revision:string;content?:string;deleted:boolean;documentImport?:boolean;defaultAssetUnedited?:boolean;fileDocumentId?:string;pendingFileDocumentId?:string;format:'text'|'markdown';assetMetadata?:Omit<AssetIndexMetadata,'buildId'>}>{
 if(build.source_type!=='content_asset')throw new Error('KB_SOURCE_TYPE_INVALID');
 const statusOnly=read==='status';
  const projection=statusOnly ? 'coalesce(octet_length(btrim(p.content_markdown, $3)) > 0, false) AS has_content' : 'p.content_markdown AS content';
  const assetParams=[build.source_id,build.user_id];
  if(statusOnly)assetParams.push(sourceBodyTrimCharacters);
  const row=(await tx.query<ContentAssetIndexRow>(`SELECT asset.state,asset.processing_status,asset.asset_kind,asset.created_at,asset.updated_at,p.part_revision_id::text AS revision,${projection},
   ${documentImportSql('asset')} AS document_import,asset.initial_outline_pending,asset.default_asset_unedited,p.file_document_id,p.pending_file_document_id
   FROM content_assets asset
   JOIN users u ON u.id=asset.user_id AND u.status='active' AND u.deleted_at IS NULL
   LEFT JOIN content_asset_parts p ON p.content_asset_id=asset.content_asset_id AND p.part='raw'
   WHERE asset.content_asset_id=$1 AND asset.user_id=$2 ${lock?'FOR UPDATE OF asset':''}`,assetParams)).rows[0];
  if(!row)throw new DomainError(404,'CONTENT_ASSET_NOT_FOUND');
  const content=row.content??'';
  const hasContent=Boolean(row.file_document_id)||(statusOnly ? row.has_content : !!content.trim());
  return {revision:row.revision??'',...(statusOnly?{}:{content}),
   deleted:row.default_asset_unedited||row.state!=='active'||row.processing_status!=='ready'||!hasContent||(row.document_import===true&&row.initial_outline_pending),
   documentImport:row.document_import,defaultAssetUnedited:row.default_asset_unedited,fileDocumentId:row.file_document_id??undefined,pendingFileDocumentId:row.pending_file_document_id??undefined,format:'markdown',
   assetMetadata:{assetKind:row.asset_kind,createdAt:row.created_at.getTime(),updatedAt:row.updated_at.getTime()}};
}
export async function sourceContent(pool:pg.Pool,build:KbBuild,signal?:AbortSignal):Promise<KbSource>{
 signal?.throwIfAborted();
 const state=await transaction(pool,tx=>sourceState(tx,build));
 if(state.deleted||state.revision!==build.source_revision)throw new DomainError(409,'KB_SOURCE_SUPERSEDED');
 signal?.throwIfAborted();
 if(state.content===undefined||digest(state.content)!==build.content_hash)throw new Error('KB_BODY_CHANGED');
 return {type:build.source_type,id:build.source_id,revision:build.source_revision,userId:build.user_id,content:state.content,format:build.snapshot.format,assetMetadata:state.assetMetadata};
}
