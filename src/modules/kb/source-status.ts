import type pg from 'pg';
import type { AppConfig } from '../../config/config.js';
import type { AssetKind } from '../../contracts/asset-kind.js';
import type { ContentStatus } from '../../contracts/content-status.js';
import { DomainError, transaction } from '../identity/store.js';
import { terminal, type TaskState } from '../tasks/model.js';
import { documentImportSql } from '../content-assets/file-formats.js';
import { assetBodyExceedsIndexLimit } from '../content-assets/file-formats.js';
import { readDocumentImportStatus } from '../content-assets/part-status.js';
import { auditTargetValues } from './consistency.js';
import { snapshotForSource } from './profile.js';
import { persistedPlanState, sameIndexTarget, sourceBodyTrimCharacters, sourceContent } from './repository.js';
import { tablesForSource, type KbBuild, type KbSnapshot, type KbSourceType } from './types.js';
import { findFileDocument, fullFileBody, isReadyFileDocument, type FileDocument } from '../file-documents/repository.js';

export interface KbSourceSelector { type: KbSourceType; id: string; userId: string; workspaceId?: string }
export type KbSourceProgress = 'saved'|'awaiting_source'|'awaiting_index'|'published'|'empty_index'|'empty_source'|'too_large'|'failed'|'stranded'|'revoked'|'invalid_plan'|'source_damaged'|'changed';
interface SourceRow {
  revision: string|null; visible: boolean; ready: boolean; failed: boolean; chars: number|null;
  age_seconds: number; source_task: TaskState|null; has_body?:boolean; document_import?:boolean;
  initial_outline_pending?:boolean; processing_status?:ContentStatus; asset_kind?:AssetKind;
  file_document_id?:string|null;pending_file_document_id?:string|null;
}
interface BuildRow extends KbBuild {
  empty_plan_reason?: string|null; task_state: TaskState|null; age_seconds: number; error_code: string|null;
}
const age=(column:string)=>`greatest(0,extract(epoch FROM (clock_timestamp()-${column})))::int`;
const live=(state:TaskState|null|undefined)=>!!state&&!terminal(state);

async function readSelectedSource(pool:Pick<pg.Client,'query'>, source:KbSourceSelector) {
  const {type,id,userId,workspaceId}=source;
  if(type!=='content_asset'||workspaceId)throw new DomainError(400,'KB_AUDIT_SCOPE_INVALID');
  const sql=`SELECT p.part_revision_id::text AS revision,
    (a.state='active' AND NOT a.default_asset_unedited AND owner.status='active' AND owner.deleted_at IS NULL) AS visible,
    a.processing_status='ready' AS ready,a.processing_status='failed' AS failed,
    ${documentImportSql('a')} AS document_import,a.initial_outline_pending,a.processing_status,a.asset_kind,
    p.file_document_id,p.pending_file_document_id,
    char_length(p.content_markdown) AS chars,(p.file_document_id IS NOT NULL OR coalesce(length(btrim(p.content_markdown,$3))>0,false)) AS has_body,
    ${age('a.updated_at')} AS age_seconds,NULL::text AS source_task
    FROM content_assets a JOIN users owner ON owner.id=a.user_id
    LEFT JOIN content_asset_parts p ON p.content_asset_id=a.content_asset_id AND p.part='raw'
    WHERE a.content_asset_id=$1 AND a.user_id=$2`;
  const row=(await pool.query<SourceRow>(sql,[id,userId,sourceBodyTrimCharacters])).rows[0];
  if(!row)throw new DomainError(404,'KB_AUDIT_SOURCE_NOT_FOUND');
  return row;
}

export async function selectedBuild(pool:Pick<pg.Client,'query'>, source:KbSourceSelector, snapshot:KbSnapshot, revision:string,
  buildId:string|null=null) {
  const {builds}=tablesForSource(source.type);
  return (await pool.query<BuildRow>(`SELECT b.*,t.state AS task_state,${age('b.created_at')} AS age_seconds FROM ${builds} b
    LEFT JOIN tasks t ON t.id=b.task_id AND t.user_id=b.user_id
     AND t.workspace_id IS NULL AND t.kind='kb.content-asset-index'
    WHERE b.source_type=$1 AND b.source_id=$2 AND b.user_id=$3
     AND $4::uuid IS NULL AND b.source_revision=$5
     AND ${sameIndexTarget('b',6)} AND (b.snapshot->>'indexLayout') IS NOT DISTINCT FROM $9::text
     AND ($10::uuid IS NULL OR b.id=$10) ORDER BY b.published DESC,b.created_at DESC,b.id DESC LIMIT 1`,
    [source.type,source.id,source.userId,source.workspaceId??null,revision,...auditTargetValues(snapshot),buildId])).rows[0];
}

/** An operational read of one revision. User query readiness stays off this path. */
export async function kbSourceProgress(pool:pg.Pool, config:AppConfig, source:KbSourceSelector,
  options:{verifyBody?:boolean;signal?:AbortSignal}={}) {
  const {row,build,plan,parseStatus,document}=await transaction(pool,async tx=>{
    await tx.query('SET TRANSACTION ISOLATION LEVEL REPEATABLE READ, READ ONLY');
    const row=await readSelectedSource(tx,source);
    const snapshot=snapshotForSource(config,source.type,'markdown');
    const documentId=row.pending_file_document_id??row.file_document_id;
    const document:FileDocument|undefined=documentId?await findFileDocument(tx,source.userId,documentId):undefined;
    const pendingDocument=Boolean(row.pending_file_document_id||(row.document_import&&row.initial_outline_pending));
    const parseStatus=row.visible&&pendingDocument?await readDocumentImportStatus(tx,source.userId,{
      content_asset_id:source.id,asset_kind:'file',initial_outline_pending:true,processing_status:row.processing_status??'draft',
    },row.revision??undefined):undefined;
    const build=row.revision&&row.visible&&!pendingDocument&&!document&&row.asset_kind!=='file'?await selectedBuild(tx,source,snapshot,row.revision):undefined;
    const plan=build?.published?await persistedPlanState(tx,source.type,build.id):undefined;
    return {row,build,plan,parseStatus,document};
  });
  const taskState=build?.task_state??row.source_task;
  let state:KbSourceProgress='saved';
  if(!row.visible)state='revoked';
  else if(parseStatus)state=parseStatus==='failed'?'failed':'awaiting_source';
  else if(row.ready&&isReadyFileDocument(document))state='published';
  else if(row.ready&&build?.published){
    const valid=plan?.planned&&plan.total===plan.chunk_count&&plan.ready===plan.total;
    state=!valid?'invalid_plan':plan.total===0
      ?build.empty_plan_reason==='no_model_input'?'empty_index':'invalid_plan'
      :plan.first===0&&plan.last===plan.total-1?'published':'invalid_plan';
  }else if(row.asset_kind!=='file'&&await assetBodyExceedsIndexLimit(pool,config,source.userId,source.id,row.chars??0,row.document_import===true))state='too_large';
  else if(live(taskState))state=build?'awaiting_index':'awaiting_source';
  else if(build&&(build.status==='pending'||build.status==='indexing'))state='stranded';
  else if(row.failed||build?.status==='failed')state='failed';
  else if(row.ready&&!row.has_body)state='empty_source';
  let canonical:'valid'|'damaged'|undefined;
  if(options.verifyBody&&state==='published'&&isReadyFileDocument(document)){
    try{await fullFileBody(config,document,options.signal);canonical='valid';}
    catch(error){if(options.signal?.aborted)throw error;canonical='damaged';state='source_damaged';}
  }else if(options.verifyBody&&build?.published&&row.visible&&row.ready){
    try{await sourceContent(pool,build,options.signal);canonical='valid';}
    catch(error){
      const e=error as {code?:string;name?:string;message?:string};
      if(e?.code==='ENOENT'||e?.name==='NoSuchKey'||e?.message==='KB_BODY_CHANGED'||e?.message==='KB_BODY_TOO_LARGE'){
        canonical='damaged';state='source_damaged';
      }else if(error instanceof DomainError&&(error.statusCode===404||error.code==='KB_SOURCE_SUPERSEDED'))state='changed';
      else throw error;
    }
  }
  return {state,sourceType:source.type,sourceId:source.id,sourceRevision:row.revision,buildId:document?.id??build?.id??null,
    plannedPoints:document?.chunk_count??build?.chunk_count??null,committedReadyPoints:document?.chunk_count??plan?.ready??null,taskState:taskState??null,
    waitingSeconds:['awaiting_source','awaiting_index','stranded'].includes(state)?build?.age_seconds??row.age_seconds:null,
    errorCode:build?.error_code??null,canonical:canonical??null};
}

/** Explicit operator view of outstanding ingestion workflows and their oldest age. */
export async function kbTaskBacklog(pool:pg.Pool){
  return (await pool.query<{kind:string;state:TaskState;count:number;oldestAgeSeconds:number;oldestDueSeconds:number|null}>(`
    SELECT kind,state,count(*)::int AS count,${age('min(created_at)')} AS "oldestAgeSeconds",
      CASE WHEN min(available_at) FILTER (WHERE state IN ('queued','retry_scheduled') AND available_at<=now()) IS NOT NULL
        THEN ${age("min(available_at) FILTER (WHERE state IN ('queued','retry_scheduled') AND available_at<=now())")} END AS "oldestDueSeconds"
    FROM tasks WHERE kind IN ('kb.content-asset-index','file-document.parse')
      AND state IN ('queued','running','retry_scheduled','waiting_external','reconciling','cancel_requested')
    GROUP BY kind,state ORDER BY kind,state`)).rows;
}
