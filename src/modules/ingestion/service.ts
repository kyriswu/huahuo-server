import type pg from 'pg';
import {randomUUID} from 'node:crypto';
import {isDeepStrictEqual} from 'node:util';
import type {AppConfig} from '../../config/config.js';
import {transaction,assertScope,DomainError,type Scope} from '../identity/store.js';
import {enqueueIntent,event,newTaskMaxAttempts,terminal,type TaskState} from '../tasks/model.js';
import {indexProfile,snapshotForSource} from '../kb/profile.js';
import {createBuild,sourceState} from '../kb/repository.js';
import {digest} from '../../lib/crypto.js';
import type {KbBuild} from '../kb/types.js';
import {requireTocSection,sectionResult} from './sections.js';
import {resolveTraceId} from '../../lib/trace.js';
import {documentImportSql} from '../content-assets/file-formats.js';
import { assetBodyExceedsIndexLimit } from '../content-assets/file-formats.js';
import { fileDocumentStore, readyFileDocument } from '../file-documents/repository.js';
import { analyzeDocumentStructure } from '../../lib/document-processing/structure.js';

const assetBuildsWithOwner=`FROM kb_content_asset_hybrid_builds b LEFT JOIN tasks t
 ON t.id=b.task_id AND t.user_id=b.user_id AND t.workspace_id IS NULL AND t.kind='kb.content-asset-index'`;
// Build status tracks indexing progress. Task state determines whether that progress can continue.
const reportedBuildStatus=`CASE WHEN NOT b.published AND b.status IN ('pending','indexing')
 AND (t.id IS NULL OR t.state IN ('failed','cancelled','succeeded')) THEN 'failed' ELSE b.status END`;

export class ContentAssetIndexService {
 constructor(readonly pool:pg.Pool,readonly config:AppConfig){}
 async schedule(tx:pg.PoolClient,scope:Scope,contentAssetId:string){
  await assertScope(tx,scope);
  return this.scheduleAsset(tx,scope,contentAssetId,'strict');
 }
 scheduleOwned(tx:pg.PoolClient,scope:Pick<Scope,'userId'|'traceId'>,contentAssetId:string){
  return this.scheduleAsset(tx,scope,contentAssetId,'auto');
 }
 private async scheduleAsset(tx:pg.PoolClient,scope:Pick<Scope,'userId'|'traceId'>,contentAssetId:string,mode:'auto'|'strict'){
  const state=await sourceState(tx,{source_type:'content_asset',source_id:contentAssetId,user_id:scope.userId},true);
  if(state.defaultAssetUnedited)return;
  if(state.deleted||!state.revision||state.fileDocumentId||state.pendingFileDocumentId
    ||(state.assetMetadata?.assetKind==='file'&&this.config.manticore)){
   await this.scheduleCleanup(tx,scope,contentAssetId);return;
  }
  const content=state.content??'';
  if(await assetBodyExceedsIndexLimit(tx,this.config,scope.userId,contentAssetId,Array.from(content).length,state.documentImport===true)){
   if(mode==='strict')throw new DomainError(413,'RAG_PLAIN_TEXT_TOO_LARGE');
   await this.scheduleCleanup(tx,scope,contentAssetId);
   return;
  }
  const requested=snapshotForSource(this.config,'content_asset','markdown');
  const candidates=(await tx.query<KbBuild>(`SELECT * FROM kb_content_asset_hybrid_builds
   WHERE source_id=$1 AND user_id=$2 AND (source_revision=$3 OR (published AND status='ready' AND cleanup_status<>'ready'))
   ORDER BY (source_revision=$3) DESC,created_at DESC,id DESC`,[contentAssetId,scope.userId,state.revision])).rows;
  const profile=indexProfile(requested);
  const compatible=candidates.find(build=>build.config_hash&&build.snapshot.pointIdentityHash
   &&build.config_hash===build.snapshot.configHash
   &&isDeepStrictEqual(indexProfile(build.snapshot),profile));
  // Reuse and cleanup agree on config_hash, while the new job records its own execution settings.
  const snapshot=compatible?{...requested,configHash:compatible.config_hash,pointIdentityHash:compatible.snapshot.pointIdentityHash}:requested;
  const current=candidates.find(build=>build.source_revision===state.revision&&build.config_hash===snapshot.configHash);
  if(current){
   if(current.published&&current.status==='ready')return current;
   // The asset row serializes reassignments. Read the owner without locking it:
   // workers take the task row before the asset row.
   const owner=(await tx.query<{state:TaskState;retryable:boolean;error_code:string|null}>(`SELECT state,retryable,error_code FROM tasks
    WHERE id=$1 AND user_id=$2 AND workspace_id IS NULL AND kind='kb.content-asset-index'`,
   [current.task_id,scope.userId])).rows[0];
   if(owner&&!terminal(owner.state))return current;
   // The current revision is eligible again after restoration.
   if(owner?.state==='cancelled'||(owner?.state==='failed'&&!owner.retryable&&owner.error_code!=='KB_SOURCE_SUPERSEDED'))
    return {...current,status:'failed'};
  }
  const taskId=randomUUID(),inputId=randomUUID();
  const build=await createBuild(tx,{type:'content_asset',id:contentAssetId,revision:state.revision,userId:scope.userId,content,format:'markdown'},taskId,snapshot);
  if(current&&!build.published){
   build.status=build.planned?'indexing':'pending';
   await tx.query(`UPDATE kb_content_asset_hybrid_builds SET status=$2,error_code=NULL WHERE id=$1`,[build.id,build.status]);
  }
  await tx.query('INSERT INTO task_inputs(id,user_id,body) VALUES($1,$2,$3)',[inputId,scope.userId,JSON.stringify({buildId:build.id})]);
  await tx.query("INSERT INTO tasks(id,user_id,kind,queue,input_id,state,trace_id,max_attempts) VALUES($1,$2,'kb.content-asset-index','indexing',$3,'queued',$4,$5)",[taskId,scope.userId,inputId,resolveTraceId(scope.traceId),newTaskMaxAttempts()]);
  await enqueueIntent(tx,taskId);await event(tx,taskId);return build;
 }
 async scheduleMetadataRefresh(tx:pg.PoolClient,scope:Pick<Scope,'userId'|'traceId'>,contentAssetId:string,taskId:string=randomUUID()){
  if(!(await tx.query(`SELECT 1 FROM kb_content_asset_hybrid_builds b
   JOIN content_assets asset ON asset.content_asset_id=b.source_id AND asset.user_id=b.user_id
   JOIN content_asset_parts p ON p.content_asset_id=b.source_id AND p.part='raw' AND p.part_revision_id::text=b.source_revision
   WHERE b.source_id=$1 AND b.user_id=$2 AND NOT asset.default_asset_unedited AND (b.published OR b.status='indexing')
   AND NOT (asset.initial_outline_pending AND ${documentImportSql('asset')})
   AND b.snapshot->>'assetMetadata'='true' LIMIT 1`,[contentAssetId,scope.userId])).rowCount)return false;
  const inputId=randomUUID();
  const queued=await tx.query("INSERT INTO tasks(id,user_id,kind,queue,input_id,state,trace_id,max_attempts) VALUES($1,$2,'kb.content-asset-index','indexing',$3,'queued',$4,$5) ON CONFLICT(id) DO NOTHING",[taskId,scope.userId,inputId,resolveTraceId(scope.traceId),newTaskMaxAttempts()]);
  if(!queued.rowCount)return false;
  await tx.query('INSERT INTO task_inputs(id,user_id,body) VALUES($1,$2,$3)',[inputId,scope.userId,JSON.stringify({refreshAssetId:contentAssetId})]);
  await enqueueIntent(tx,taskId);await event(tx,taskId);return true;
 }
 async scheduleCleanup(tx:pg.PoolClient,scope:Pick<Scope,'userId'|'traceId'>,contentAssetId:string){
  if(!(await tx.query('SELECT 1 FROM kb_content_asset_hybrid_builds WHERE source_id=$1 AND user_id=$2 LIMIT 1',[contentAssetId,scope.userId])).rowCount)return;
  const taskId=randomUUID(),inputId=randomUUID();await tx.query('INSERT INTO task_inputs(id,user_id,body) VALUES($1,$2,$3)',[inputId,scope.userId,JSON.stringify({contentAssetId})]);
  await tx.query("INSERT INTO tasks(id,user_id,kind,queue,input_id,state,trace_id,max_attempts) VALUES($1,$2,'kb.content-asset-cleanup','indexing',$3,'queued',$4,$5)",[taskId,scope.userId,inputId,resolveTraceId(scope.traceId),newTaskMaxAttempts()]);await enqueueIntent(tx,taskId);await event(tx,taskId);
 }
 async listContentAssetJobs(scope:Scope,contentAssetId:string){return transaction(this.pool,async tx=>{
  await assertScope(tx,scope);
  const source=await sourceState(tx,{source_type:'content_asset',source_id:contentAssetId,user_id:scope.userId});
  const documentId=source.pendingFileDocumentId??source.fileDocumentId;
  if(documentId){
   const {rows:[document]}=await tx.query<{id:string;task_id:string|null;task_state:TaskState|null;chunk_count:number|null}>(`SELECT
    d.id,d.task_id,d.chunk_count,t.state AS task_state FROM file_documents d
    LEFT JOIN tasks t ON t.id=d.task_id AND t.user_id=d.user_id WHERE d.id=$1 AND d.user_id=$2`,[documentId,scope.userId]);
   if(document){
    const published=Boolean(source.fileDocumentId===document.id && !source.pendingFileDocumentId && !source.deleted && document.chunk_count);
    const failed=Boolean(document.task_state && ['failed','cancelled'].includes(document.task_state));
    return {items:[{buildId:document.id,jobId:document.task_id??document.id,sourceRevision:source.revision,
      status:published?'ready':failed?'failed':'pending',chunkCount:document.chunk_count??0,tocStatus:published?'ready':'pending'}]};
   }
  }
  const {rows}=await tx.query<Pick<KbBuild,'id'|'task_id'|'source_revision'|'status'|'chunk_count'|'toc_status'>>(
   `SELECT b.id,b.task_id,b.source_revision,${reportedBuildStatus} AS status,b.chunk_count,b.toc_status
   ${assetBuildsWithOwner} WHERE b.source_id=$1 AND b.user_id=$2 ORDER BY b.created_at DESC LIMIT 50`,[contentAssetId,scope.userId]);
  return {items:rows.map(b=>({buildId:b.id,jobId:b.task_id,sourceRevision:b.source_revision,status:b.status,chunkCount:b.chunk_count,tocStatus:b.toc_status}))};
 });}
 async contentAssetJob(scope:Scope,contentAssetId:string,jobId:string){return transaction(this.pool,async tx=>{
  await assertScope(tx,scope);
  const row=(await tx.query<KbBuild&{reported_status:string}>(`SELECT b.*,${reportedBuildStatus} AS reported_status
   ${assetBuildsWithOwner} WHERE b.source_id=$1 AND b.user_id=$2 AND b.task_id=$3`,[contentAssetId,scope.userId,jobId])).rows[0];
  if(!row)throw new DomainError(404,'INGEST_JOB_NOT_FOUND');
  const source=await sourceState(tx,row);
  if(source.deleted||source.revision!==row.source_revision)throw new DomainError(409,'KB_SOURCE_SUPERSEDED');
  const {reported_status:status,...build}=row;
  return {...build,status};
 });}
 async contentAssetSection(scope:Scope,contentAssetId:string,jobId:string,sectionId:string){
  const shared=await transaction(this.pool,async tx=>{
   await assertScope(tx,scope);
   const source=await sourceState(tx,{source_type:'content_asset',source_id:contentAssetId,user_id:scope.userId});
   if(!source.fileDocumentId)return;
   if(source.deleted||source.pendingFileDocumentId)throw new DomainError(409,'KB_SOURCE_SUPERSEDED');
   const document=await readyFileDocument(tx,scope.userId,source.fileDocumentId);
   if((document.task_id??document.id)!==jobId)throw new DomainError(404,'INGEST_JOB_NOT_FOUND');
   return {document,revision:source.revision};
  });
  if(shared){
   const body=await fileDocumentStore(this.config).range(shared.document,0,shared.document.source_length);
   if(digest(body)!==shared.document.content_sha256)throw new DomainError(503,'FILE_DOCUMENT_BODY_CHANGED');
   const section=requireTocSection('ready',(await analyzeDocumentStructure(body)).toc,sectionId);
   return sectionResult(section,shared.revision,'markdown',body.slice(section.sourceStart,section.sourceEnd));
  }
  const b=await this.contentAssetJob(scope,contentAssetId,jobId);const section=requireTocSection(b.toc_status,b.toc,sectionId);
  const state=await transaction(this.pool,tx=>sourceState(tx,b));if(state.revision!==b.source_revision||digest(state.content!)!==b.content_hash)
   throw new DomainError(409,'KB_SOURCE_SUPERSEDED');
  return sectionResult(section,b.source_revision,'markdown',state.content!.slice(section.sourceStart,section.sourceEnd));
 }

}
