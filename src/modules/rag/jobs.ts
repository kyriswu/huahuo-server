import pg from 'pg';
import { Readable } from 'node:stream';
import type { AppConfig } from '../../config/config.js';
import { DOCUMENT_CANONICAL_MAX_BYTES } from '../../config/document-extraction.js';
import type { Attempt } from '../tasks/execution.js';
import { handoffTaskTx, lockOwnedAttemptTx } from '../tasks/lifecycle.js';
import type { StoragePort } from '../storage/port.js';
import { transaction } from '../identity/store.js';
import { digest as sha256 } from '../../lib/crypto.js';
import { KbJobError, KnowledgeIndexJobs, type KbDependencies } from '../kb/jobs.js';
import { KbSourceLockError } from '../kb/source-lock.js';
import { analyzeDocumentStructure } from '../../lib/document-processing/structure.js';
import { readingToc } from '../../lib/document-processing/toc.js';
import { type FileProcessingSnapshot } from './processing-profile.js';
import { indexTocBytes, type CanonicalTocItem } from './canonical-toc.js';
import { EmbeddingError } from '../../integrations/embedding.js';
import { SearchIndexError } from '../../lib/search-index/types.js';
import { RagIngestionRepository, type RagVersionRow } from './repository.js';
import { fileSourceValues, lockFileSource, type FileSourceScope } from './file-source.js';
import { DocumentPreparationError } from './document-preparation.js';
import {ManagedDocumentExtractor,ManagedExtractionError,type SavedExtraction} from '../ingestion/document-extraction.js';
import type {ExtractionDocument} from '../../integrations/document-extraction.js';
import {ParserExecutionDeferred} from '../../lib/document-parser-machine/index.js';
import type {RagStage} from './types.js';

export class RagJobError extends Error {
  constructor(readonly code: string, message: string, readonly retryable = false, options?: { cause?: unknown }) { super(message, options); this.name = 'RagJobError'; }
}
type LockedVersion = Pick<RagVersionRow,'task_id'|'status'|'current_stage'|'active'|'deleted_at'|'content_hash'|'toc_status'|'source_key'|'source_version'>;
type StageFields = Partial<Pick<RagVersionRow,
  'attempt_count'|'last_attempt_at'|'status'|'current_stage'|'failed_stage'|'error_code'|'error_message'|'retryable'>>;
const canIngest = (version: LockedVersion, attempt: Attempt) =>
  version.task_id===attempt.task.id && version.active && !version.deleted_at && version.status!=='SUCCEEDED';
const supersededVersion = () => new RagJobError('RAG_VERSION_SUPERSEDED','A newer file version is already indexed',false);
function utf8(bytes: Uint8Array): string { try { return new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(bytes); } catch (error) { throw new RagJobError('RAG_TEXT_NOT_UTF8', 'Saved canonical body is not valid UTF-8', false, { cause: error }); } }
async function readCanonicalBytes(stream: Readable): Promise<Uint8Array> {
  const parts: Buffer[] = [];let bytes=0;
  try{for await(const chunk of stream){const buffer=Buffer.isBuffer(chunk)?chunk:Buffer.from(chunk);bytes+=buffer.length;if(bytes>DOCUMENT_CANONICAL_MAX_BYTES)throw new RagJobError('RAG_CANONICAL_TOO_LARGE','Saved body exceeds the extraction limit');parts.push(buffer);}}
  finally{stream.destroy();}
  return Buffer.concat(parts);
}

export class RagIngestionJobs {
  private readonly versions: RagIngestionRepository;
  private readonly extractor:ManagedDocumentExtractor;
  constructor(readonly pool: pg.Pool, readonly config: AppConfig, readonly storage: StoragePort, private readonly dependencies:{analyze?:typeof analyzeDocumentStructure;kb?:KbDependencies}={}) {
    this.versions = new RagIngestionRepository(pool,config);
    this.extractor=new ManagedDocumentExtractor(pool,config,storage);
  }
  async close(): Promise<void> {await this.extractor.close();}

  async execute(attempt: Attempt): Promise<{ digest: string; bytes: number } | boolean> {
    const input = (await this.pool.query('SELECT body FROM task_inputs WHERE id=$1 AND user_id=$2 AND workspace_id=$3', [attempt.task.input_id, attempt.task.user_id, attempt.task.workspace_id])).rows[0];
    if (!input) throw new RagJobError('RAG_INPUT_UNAVAILABLE', 'RAG task input is unavailable', false);
    let versionId: string;
    try { versionId = String(JSON.parse(String(input.body)).versionId); } catch (error) { throw new RagJobError('RAG_INPUT_INVALID', 'RAG task input is invalid', false, { cause: error }); }
    const version = await this.versions.byId(versionId, attempt.task.user_id, attempt.task.workspace_id);
    if (!version) throw new RagJobError('RAG_VERSION_NOT_FOUND', 'RAG document version is unavailable', false);
    if(attempt.task.kind==='rag.document-cleanup'){await this.cleanupVersion(attempt,version.id);return {digest:version.content_hash??version.id,bytes:0};}
    if(attempt.task.kind==='rag.toc-refresh'){
      if(!version.deleted_at&&version.toc_status!=='ready')await this.retryToc(version,attempt);
      return {digest:version.content_hash??version.id,bytes:0};
    }
    if(version.task_id!==attempt.task.id)throw new RagJobError('RAG_STALE_ATTEMPT','Source task changed');
    if(version.deleted_at||(!version.active&&version.status!=='SUCCEEDED')){
      const parser=(version.processing_snapshot as FileProcessingSnapshot|null)?.parser;
      if(parser&&await this.extractor.pending(attempt))await this.extractor.parse(attempt,{url:version.source_url,fileName:version.source_file_name,mimeType:version.source_mime_type},parser,async()=>{throw new ManagedExtractionError('DOCUMENT_EXTRACTION_STALE_ATTEMPT');});
      await this.cleanupVersion(attempt,version.id);
      if(!version.deleted_at)throw supersededVersion();
      return {digest:version.content_hash??version.id,bytes:0};
    }
    if(version.status==='SUCCEEDED'){
      if(version.toc_status==='failed'&&version.active)await this.retryToc(version,attempt);
      await this.cleanupRetired(version,attempt);
      return {digest:version.content_hash??version.id,bytes:Number(version.source_size??0)};
    }

    try {
      const attemptCount=attempt.task.attempt_no-attempt.task.resume_count;
      if(attemptCount>version.attempt_count)await this.updateStage(attempt,version.id,{attempt_count:attemptCount,last_attempt_at:new Date()});
      const snapshot = version.processing_snapshot as FileProcessingSnapshot | null;
      if(!snapshot || snapshot.version!=='file-processing' || snapshot.keyword?.mode!=='keyword')throw new RagJobError('RAG_PROFILE_UNAVAILABLE','Processing snapshot is unavailable');
      if(attempt.task.queue==='extraction'){
        if(!snapshot.parser)throw new RagJobError('DOCUMENT_EXTRACTION_SNAPSHOT_INVALID','Document parser snapshot is unavailable');
        await this.mark(attempt,version.id,'PARSING');
        await this.extractor.parse(attempt,{url:version.source_url,fileName:version.source_file_name,mimeType:version.source_mime_type},snapshot.parser,
          async(tx,result)=>{
            await this.saveExtraction(tx,attempt,version,result);
            await this.writeStage(tx,version.id,{status:'PARSED',current_stage:'PARSED'});
            await handoffTaskTx(tx,attempt,'indexing');
          });
        attempt.stepOutcome='deferred';
        return false;
      }
      if(!version.canonical_content_uri||!version.content_hash)
        throw new RagJobError('RAG_CANONICAL_UNAVAILABLE','Parsed document is unavailable',false);
      await this.extractor.acknowledgeCompleted(attempt);
      const canonicalHash=version.content_hash;
      const canonical=await this.loadCanonical(version.canonical_content_uri,canonicalHash);
      const storedBytes=Number(version.source_size??0);
      await this.mark(attempt,version.id,'SEGMENTING');
      const latest=await this.versions.byId(version.id,version.user_id,version.workspace_id);
      if(latest?.toc_status!=='ready'){
        try{
          const structure=await (this.dependencies.analyze??analyzeDocumentStructure)(canonical,{format:snapshot.format});
          await this.writeToc(attempt,version.id,canonicalHash,{toc:indexTocBytes(canonical,readingToc(canonical,structure.toc))});
        }catch(error){
          if(error instanceof RagJobError&&error.code==='RAG_STALE_ATTEMPT')throw error;
          await this.writeToc(attempt,version.id,canonicalHash,{error:'STRUCTURE_OR_TOC_FAILED'});
        }
      }
      await new KnowledgeIndexJobs(this.pool,this.config,this.dependencies.kb).indexSource({type:'file',id:version.id,revision:canonicalHash,userId:version.user_id,workspaceId:version.workspace_id,content:canonical,format:snapshot.format},attempt,snapshot.keyword);
      // Serialize only the visibility change for versions of this logical file.
      await transaction(this.pool,async tx=>{
        const current=await this.lockVersion(tx,attempt,version.id,version);
        if(!current.active&&!current.deleted_at)throw supersededVersion();
        if(!canIngest(current,attempt)||current.content_hash!==canonicalHash||current.source_key!==version.source_key
          ||current.source_version!==version.source_version)throw new RagJobError('RAG_STALE_ATTEMPT','Source changed');
        const values=[...fileSourceValues(version),current.source_version];
        // A later successful version still fences older attempts after it is deleted.
        const newer=await tx.query(`SELECT 1 FROM rag_ingestion_versions WHERE user_id=$1 AND workspace_id=$2 AND source_key=$3
          AND source_version>$4 AND status='SUCCEEDED' LIMIT 1`,values);
        if(newer.rowCount)throw supersededVersion();
        await tx.query(`UPDATE rag_ingestion_versions SET active=false,updated_at=now()
          WHERE user_id=$1 AND workspace_id=$2 AND source_key=$3 AND source_version<$4 AND active`,values);
        await tx.query("UPDATE rag_ingestion_versions SET status='SUCCEEDED',current_stage='SUCCEEDED',active=true,error_code=NULL,error_message=NULL WHERE id=$1",[version.id]);
        await this.assertLease(tx,attempt);
      });
      await this.cleanupRetired(version,attempt);
      return {digest:canonicalHash,bytes:storedBytes};
    } catch (error) {
      if(error instanceof ParserExecutionDeferred)throw error;
      const mapped = error instanceof RagJobError ? error
        : error instanceof DocumentPreparationError || error instanceof ManagedExtractionError || error instanceof EmbeddingError
          || error instanceof SearchIndexError || error instanceof KbSourceLockError || error instanceof KbJobError
          ? new RagJobError(error.code,error.message,error.retryable,{cause:error})
          : new RagJobError('RAG_INGEST_FAILED',error instanceof Error?error.message:'RAG ingestion failed',true,{cause:error});
      const retired=await transaction(this.pool,async tx=>{
        const current=await this.lockVersion(tx,attempt,version.id);
        if(current.deleted_at||!current.active)return current;
        if(canIngest(current,attempt))await this.writeStage(tx,version.id,{
          status:'FAILED',current_stage:'FAILED',failed_stage:current.current_stage,
          error_code:mapped.code,error_message:mapped.message.slice(0,500),retryable:mapped.retryable,
        });
      });
      if(retired&&!retired.deleted_at&&retired.status!=='SUCCEEDED'){
        await this.cleanupVersion(attempt,version.id);
        throw supersededVersion();
      }
      if(retired?.deleted_at&&mapped.code==='RAG_STALE_ATTEMPT')await this.cleanupVersion(attempt,version.id);
      throw mapped;
    }
  }

  private async saveExtraction(tx:pg.PoolClient,attempt:Attempt,version:RagVersionRow,saved:SavedExtraction){
    const current=await this.lockVersion(tx,attempt,version.id);
    if(!canIngest(current,attempt))throw new ManagedExtractionError('DOCUMENT_EXTRACTION_STALE_ATTEMPT');
    const doc=saved.response.results[0] as ExtractionDocument;
    await tx.query(`UPDATE rag_ingestion_versions SET canonical_content_uri=$2,raw_markdown_uri=$2,content_hash=$3,parse_artifact_uri=$4,
      asset_manifest_uri=$5,parser_provider='xberg',parser_version='kb-markdown-v1',parser_config_hash=$6,
      parser_metadata=$7::jsonb,toc=NULL,toc_status='pending',toc_error=NULL WHERE id=$1`,
      [version.id,saved.canonicalUri,saved.contentHash,saved.artifactUri,saved.manifestUri,
        saved.configHash,
        JSON.stringify({sourceResourceId:doc.source_resource_id,parseRunId:doc.parse_run_id,contentFormat:doc.content_format,requestId:saved.requestId,fingerprint:saved.fingerprint})]);
    for(const receipt of doc.kb.uploaded_resources){
      await tx.query(`INSERT INTO rag_document_assets(id,version_id,object_key,sha256,mime_type,byte_size,asset_type,page_no,metadata,
        source_asset_key,asset_ref,source_path,upload_status) VALUES($1::uuid,$2,$3,$4,$5,$6,'image',$7,$8::jsonb,$1::text,$1::text,$3,'ready')
        ON CONFLICT(id) DO NOTHING`,[receipt.resource_id,version.id,receipt.object_key,receipt.sha256,receipt.mime_type,receipt.bytes,
        typeof receipt.page_number==='number'?receipt.page_number:null,JSON.stringify(receipt)]);
      const stored=(await tx.query('SELECT version_id,sha256,object_key FROM rag_document_assets WHERE id=$1',[receipt.resource_id])).rows[0];
      if(!stored||stored.version_id!==version.id||stored.sha256!==receipt.sha256||stored.object_key!==receipt.object_key)throw new ManagedExtractionError('DOCUMENT_EXTRACTION_RESOURCE_CONFLICT');
    }
  }
  private async cleanupVersion(attempt:Attempt,id:string):Promise<void>{
    try{
      await new KnowledgeIndexJobs(this.pool,this.config,this.dependencies.kb).cleanup('file',id,attempt);
    }catch(error){
      await this.recordCleanup(attempt,id,'failed');
      throw new RagJobError('RAG_CLEANUP_FAILED','Index cleanup needs retry',true,{cause:error});
    }
    await this.recordCleanup(attempt,id,'ready');
  }
  private async cleanupRetired(version:RagVersionRow,attempt:Attempt):Promise<void>{
    const {rows}=await this.pool.query<{id:string}>(`SELECT id FROM rag_ingestion_versions
      WHERE user_id=$1 AND workspace_id=$2 AND source_key=$3 AND source_version<$4 AND NOT active AND cleanup_status<>'ready'
      ORDER BY source_version`,[...fileSourceValues(version),version.source_version]);
    for(const old of rows)await this.cleanupVersion(attempt,old.id);
  }

  private async loadCanonical(key: string, hash: string): Promise<string> {
    const content = utf8(await readCanonicalBytes(await this.storage.read(key)));
    if (sha256(content) !== hash) throw new RagJobError('RAG_CANONICAL_CHANGED', 'Saved body changed');
    return content;
  }
  private async retryToc(version: RagVersionRow, attempt: Attempt): Promise<void> {
    const snapshot = version.processing_snapshot as FileProcessingSnapshot | null;
    if (!version.canonical_content_uri || !version.content_hash || !snapshot?.format) throw new RagJobError('RAG_TOC_NOT_AVAILABLE', 'Canonical document is unavailable');
    try {
      const content = await this.loadCanonical(version.canonical_content_uri, version.content_hash);
      const structure = await (this.dependencies.analyze ?? analyzeDocumentStructure)(content, {
        format: snapshot.format,
      });
      await this.writeToc(attempt,version.id,version.content_hash,{toc:indexTocBytes(content,readingToc(content,structure.toc))});
    } catch (error) {
      if(error instanceof RagJobError&&error.code==='RAG_STALE_ATTEMPT')throw error;
      await this.writeToc(attempt,version.id,version.content_hash,{error:'TOC_RETRY_FAILED'});
      throw new RagJobError('TOC_RETRY_FAILED', 'Could not regenerate document TOC', true, { cause: error });
    }
  }

  private async writeToc(attempt:Attempt,id:string,contentHash:string,result:{toc:CanonicalTocItem[]}|{error:string}){
    await transaction(this.pool,async tx=>{
      const version=await this.lockVersion(tx,attempt,id);
      const eligible=attempt.task.kind==='rag.toc-refresh'
        ? version.status==='SUCCEEDED'
        : version.task_id===attempt.task.id&&version.active;
      if(!eligible||version.deleted_at||version.content_hash!==contentHash||version.toc_status==='ready')return;
      const values='toc' in result ? ['ready',JSON.stringify(result.toc),null] : ['failed',null,result.error];
      await tx.query(`UPDATE rag_ingestion_versions SET toc_status=$2,toc=$3::jsonb,toc_error=$4,updated_at=now() WHERE id=$1`,[id,...values]);
    });
  }

  private async mark(attempt:Attempt,id:string,status:RagStage){
    await this.updateStage(attempt,id,{status,current_stage:status});
  }

  private async assertLease(tx:pg.PoolClient,attempt:Attempt){
    const task=await lockOwnedAttemptTx(tx,attempt);
    if(!task?.user_id||task.user_id!==attempt.task.user_id||task.workspace_id!==attempt.task.workspace_id)
      throw new RagJobError('RAG_STALE_ATTEMPT','Task lease lost');
  }

  private async lockVersion(tx:pg.PoolClient,attempt:Attempt,id:string,source?:FileSourceScope){
    await this.assertLease(tx,attempt);
    if(source)await lockFileSource(tx,source);
    const version=(await tx.query<LockedVersion>(`SELECT task_id,status,current_stage,active,deleted_at,content_hash,toc_status,source_key,source_version
      FROM rag_ingestion_versions WHERE id=$1 AND user_id=$2 AND workspace_id=$3 FOR UPDATE`,
    [id,attempt.task.user_id,attempt.task.workspace_id])).rows[0];
    if(!version)throw new RagJobError('RAG_STALE_ATTEMPT','Source changed');
    await this.assertLease(tx,attempt);
    return version;
  }

  private async updateStage(attempt:Attempt,id:string,fields:StageFields){
    await transaction(this.pool,async tx=>{
      const version=await this.lockVersion(tx,attempt,id);
      if(!canIngest(version,attempt))throw new RagJobError('RAG_STALE_ATTEMPT','Source changed');
      await this.writeStage(tx,id,fields);
    });
  }

  private async writeStage(tx:pg.PoolClient,id:string,fields:StageFields){
    const entries=Object.entries(fields);
    const sets=entries.map(([key],i)=>`${key}=$${i+2}`);
    await tx.query(`UPDATE rag_ingestion_versions SET ${sets.join(',')},updated_at=now() WHERE id=$1`,
    [id,...entries.map(([,value])=>value)]);
  }

  private async recordCleanup(attempt:Attempt,id:string,status:'ready'|'failed'){
    await transaction(this.pool,async tx=>{
      const version=await this.lockVersion(tx,attempt,id);
      if(!version.active||version.deleted_at)await tx.query(
        "UPDATE rag_ingestion_versions SET cleanup_status=$2,updated_at=now() WHERE id=$1 AND cleanup_status<>'ready'",[id,status]);
    });
  }
}
