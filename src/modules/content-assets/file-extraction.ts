import { randomUUID } from 'node:crypto';
import type pg from 'pg';
import type { AppConfig } from '../../config/config.js';
import { fullDocumentPages, isDocumentImport, nativeDocumentOptions } from './file-formats.js';
import { initialDocumentQueue } from '../ingestion/lightweight-document.js';
import { transaction, type Scope } from '../identity/store.js';
import { DomainError } from '../../lib/domain-error.js';
import { kbImages } from '../../lib/kb-images.js';
import { ManagedDocumentExtractor, ManagedExtractionError } from '../ingestion/document-extraction.js';
import { decodeDocumentReference } from '../ingestion/document-reference.js';
import { DocumentPreparationError } from '../rag/document-preparation.js';
import type { StoragePort } from '../storage/port.js';
import { StorageService } from '../storage/service.js';
import type { TemporaryUploadStore } from '../storage/temporary-uploads.js';
import { createImageInterpretations } from '../image-interpretations/service.js';
import type { Attempt } from '../tasks/execution.js';
import { enqueueIntent, event, extractOriginalKind, fileDocumentParseKind, hash, newTaskMaxAttempts } from '../tasks/model.js';
import { replaceContentAssetImages } from './content-asset-word-count.js';
import type { ContentAssetService } from './service.js';
import { findFileDocument, isReadyFileDocument, publishParsedFileDocument, type FileDocument, type FileParseTaskInput } from '../file-documents/repository.js';
import { lockOwnedAttemptTx } from '../tasks/lifecycle.js';
import { digest } from '../../lib/crypto.js';

export interface FileExtractionInput {
  sessionId?: string;
  authMethod?: Scope['authMethod'];
  source?: 'single-image';
  assetId: string;
  rawRevision: string;
  resourceId: string;
  objectKey: string;
  objectVersion: string;
  fileName: string;
  mimeType: string;
  sizeBytes?: number;
}
interface OriginalFile extends FileExtractionInput { raw: string; driver: string; bucket: string | null; storedSize: string }

interface ImageNoteInput {
  source: 'image-interpretation';
  assetId: string;
  rawRevision: string;
  resourceIds: string[];
  sessionId: string;
  authMethod?: Scope['authMethod'];
}

export function uploadedNoteImages(raw: string) {
  const images = kbImages(raw);
  if (!images.length || images.length > 9) return [];
  let end = 0;
  for (const image of images) {
    if (raw.slice(end,image.nodeStart).trim()) return [];
    end = image.nodeEnd;
  }
  return raw.slice(end).trim() ? [] : images;
}

export async function enqueueImageInterpretation(tx: pg.PoolClient, scope: Scope, assetId: string,
  assetRevision: string, rawRevision: string, resourceIds: string[]) {
  const id = randomUUID();
  const input: ImageNoteInput = {source:'image-interpretation',assetId,rawRevision,resourceIds,
    sessionId:scope.sessionId,authMethod:scope.authMethod};
  await tx.query('INSERT INTO task_inputs(id,user_id,body) VALUES($1,$2,$3)',[id,scope.userId,JSON.stringify(input)]);
  await tx.query(`INSERT INTO tasks(id,user_id,kind,queue,state,trace_id,max_attempts,input_id)
    VALUES($1,$2,$3,'extraction','queued',$4,$5,$1)`,[id,scope.userId,extractOriginalKind,scope.traceId,newTaskMaxAttempts()]);
  await tx.query(`INSERT INTO content_jobs(task_id,content_asset_id,content_asset_revision_id,operation,provider)
    VALUES($1,$2,$3,'import','image-interpretation')`,[id,assetId,assetRevision]);
  await enqueueIntent(tx,id);
  await event(tx,id);
}

export async function readImageOcrStatus(tx: pg.PoolClient, userId: string, assetId: string) {
  const {rows:[job]}=await tx.query<{outcome:'succeeded'|'no_text'|'failed'|'superseded'|null; state:string}>(`
    SELECT c.outcome,t.state FROM content_jobs c JOIN tasks t ON t.id=c.task_id AND t.user_id=$2 AND t.workspace_id IS NULL
    WHERE c.content_asset_id=$1 AND c.provider IN ('image-ocr','image-interpretation') AND c.operation='import' AND t.kind=$3
    ORDER BY t.created_at DESC LIMIT 1`,[assetId,userId,extractOriginalKind]);
  if (!job || job.outcome==='superseded') return undefined;
  return job.outcome ?? (['failed','cancelled'].includes(job.state) ? 'failed' : 'processing');
}

export async function fileOriginal(db: Pick<pg.PoolClient,'query'>, userId: string, assetId: string, rawRevision: string, imageId?: string, requirePending = true) {
  const { rows } = await db.query<OriginalFile>(`SELECT p.content_markdown AS raw,a.content_asset_id AS "assetId",p.part_revision_id AS "rawRevision",
      r.resource_id AS "resourceId",r.object_version AS "objectVersion",r.file_name AS "fileName",r.mime_type AS "mimeType",
      r.storage_driver AS driver,r.storage_bucket AS bucket,r.object_key AS "objectKey",r.size_bytes AS "storedSize"
    FROM content_assets a JOIN users u ON u.id=a.user_id AND u.status='active' AND u.deleted_at IS NULL
    JOIN content_asset_parts p ON p.content_asset_id=a.content_asset_id AND p.part='raw'
    JOIN content_asset_resource_refs ref ON ref.content_asset_id=a.content_asset_id
    JOIN resources r ON r.resource_id=ref.resource_id AND r.user_id=a.user_id AND r.status='ready'
    WHERE a.content_asset_id=$1 AND a.user_id=$2 AND a.state='active' AND (($4::uuid IS NULL AND a.asset_kind='file' AND ref.usage='original') OR
           (a.asset_kind='image' AND (ref.usage='original' OR (ref.usage='inline-image' AND ref.anchor='raw')) AND ref.resource_id=$4
             AND r.mime_type LIKE 'image/%'))
      AND (NOT $5::boolean OR a.initial_outline_pending) AND p.part_revision_id=$3
    ORDER BY (ref.anchor IS NULL OR ref.anchor='raw') DESC,ref.ref_order LIMIT 1`,[assetId,userId,rawRevision,imageId??null,requirePending]);
  return rows[0];
}

export async function enqueueOriginalExtraction(tx: pg.PoolClient, scope: Scope, original: OriginalFile | undefined,
  config?: AppConfig): Promise<boolean> {
  if (!original || /^(?:image|audio|video)\//iu.test(original.mimeType)) return false;
  if (!isDocumentImport(original.fileName)) return false;
  const { assetId, rawRevision } = original;
  const {resourceId,objectKey,objectVersion,fileName,mimeType} = original;
  const sizeBytes = Number(original.storedSize);
  const input: FileExtractionInput = {sessionId:scope.sessionId,authMethod:scope.authMethod,assetId,rawRevision,resourceId,objectKey,objectVersion,fileName,mimeType,sizeBytes};
  const id = randomUUID();
  await tx.query('INSERT INTO task_inputs(id,user_id,body) VALUES($1,$2,$3)',[id,scope.userId,JSON.stringify(input)]);
  await tx.query(`INSERT INTO tasks(id,user_id,kind,queue,state,trace_id,max_attempts,input_id,pending_document_node_id)
    VALUES($1,$2,$3,'extraction','queued',$4,$5,$1,$6)`,[id,scope.userId,extractOriginalKind,scope.traceId,newTaskMaxAttempts(),
    config && initialDocumentQueue(config,original,sizeBytes)]);
  await enqueueIntent(tx,id);
  await event(tx,id);
  return true;
}

export class AssetFileExtractionJobs {
  readonly extractor: ManagedDocumentExtractor;
  private readonly imageStorage: StorageService;
  private readonly images: ReturnType<typeof createImageInterpretations>;
  constructor(private readonly pool: pg.Pool, private readonly config: AppConfig, private readonly storage: StoragePort,
    private readonly assets: ContentAssetService, uploads?: TemporaryUploadStore) {
    this.extractor = new ManagedDocumentExtractor(pool,config,storage);
    this.imageStorage = new StorageService(pool,config,storage,uploads);
    this.images = createImageInterpretations(this.imageStorage,true);
  }
  async close() { await Promise.all([this.extractor.close(),this.imageStorage.close()]); }

  private async interpretImages(a: Attempt, input: ImageNoteInput, userId: string) {
    const scope: Scope = {userId,sessionId:input.sessionId,authMethod:input.authMethod,traceId:a.task.trace_id};
    const outcome = (value: string) => ({digest:hash(value),bytes:0,apply:async (tx:pg.PoolClient)=>{
      await tx.query('UPDATE content_jobs SET outcome=$2 WHERE task_id=$1',[a.task.id,value]);
    }});
    const current = async () => (await this.pool.query(`SELECT 1 FROM content_assets a
      JOIN content_asset_parts p ON p.content_asset_id=a.content_asset_id AND p.part='raw'
      WHERE a.content_asset_id=$1 AND a.user_id=$2 AND a.state='active' AND a.asset_kind='image'
        AND p.part_revision_id=$3`,[input.assetId,userId,input.rawRevision])).rowCount===1;
    const texts: string[] = [];
    // Keep each batch bounded while preserving the image order in the saved note.
    for (let offset=0;offset<input.resourceIds.length;offset+=3) {
      a.signal?.throwIfAborted();
      if (!await current()) return outcome('superseded');
      const results=await Promise.allSettled(input.resourceIds.slice(offset,offset+3)
        .map(resourceId=>this.images.interpret(scope,resourceId,a.signal)));
      for (const result of results) {
        if (result.status==='rejected') {
          if (result.reason instanceof DomainError) throw new DocumentPreparationError(result.reason.code);
          throw result.reason;
        }
        texts.push(result.value.text);
      }
    }
    return {digest:hash(JSON.stringify(texts)),bytes:Buffer.byteLength(JSON.stringify(texts)),apply:async (tx:pg.PoolClient)=>{
      const result=await this.assets.saveImageInterpretation(tx,scope,input,texts);
      await tx.query('UPDATE content_jobs SET outcome=$2 WHERE task_id=$1',[a.task.id,result]);
    }};
  }

  private async executeShared(a: Attempt,userId:string,input:FileParseTaskInput) {
    if (!this.config.manticore) throw new ManagedExtractionError('FILE_DOCUMENT_STORE_UNAVAILABLE',true);
    const {documentId,resourceId,objectVersion,fileName,mimeType,objectKey}=input;
    const current = async (db:Pick<pg.PoolClient,'query'>=this.pool) => (await db.query<FileDocument & {
      object_key:string;storage_driver:string;storage_bucket:string|null;
    }>(`SELECT d.*,r.object_key,r.storage_driver,r.storage_bucket
      FROM file_documents d JOIN resources r ON r.user_id=d.user_id AND r.resource_id=d.resource_id AND r.object_version=d.object_version
      WHERE d.id=$1 AND d.user_id=$2 AND d.task_id=$3 AND d.resource_id=$4 AND d.object_version=$5
        AND r.status='ready' AND r.reference_count>0`,
      [documentId,userId,a.task.id,resourceId,objectVersion])).rows[0];
    const reference=decodeDocumentReference(a.task.external_reference??null);
    const file=await current();
    if (!file && !reference) throw new DocumentPreparationError('DOCUMENT_EXTRACTION_SOURCE_CHANGED');
    if (reference?.phase!=='complete' && (!isReadyFileDocument(file) || reference)) {
      const bucket=this.config.storageDriver==='aliyun-oss'?this.config.storageAliyunOss?.bucket
        :this.config.storageDriver==='s3'?this.config.storageS3?.bucket:null;
      const validate=async()=>{
        const row=await current();
        if (!row || row.resource_id!==resourceId || row.object_version!==objectVersion || row.object_key!==objectKey
          || row.storage_driver!==input.driver || row.storage_bucket!==input.bucket
          || row.storage_driver!==this.config.storageDriver || row.storage_bucket!==bucket)
          throw new DocumentPreparationError('DOCUMENT_EXTRACTION_SOURCE_CHANGED');
      };
      await this.extractor.parse(a,{url:'urn:uuid:'+resourceId,fileName,mimeType},
        {sourceResourceId:resourceId,parseRunId:a.task.id},{
          options:nativeDocumentOptions(fileName),sizeBytes:input.sizeBytes,validate,
          open:signal=>signal??a.signal
            ?this.storage.read(objectKey,undefined,objectVersion,signal??a.signal)
            :this.storage.read(objectKey,undefined,objectVersion),
          prepareSave:async(text,document)=>{
            const pageCount=fullDocumentPages(fileName,{metadata:document.metadata});
            const content=replaceContentAssetImages(text,'');
            if (!content.trim() || content.includes('\0')) throw new DocumentPreparationError('DOCUMENT_EXTRACTION_EMPTY_TEXT');
            await transaction(this.pool,tx=>publishParsedFileDocument(tx,this.config,{userId,documentId,taskId:a.task.id},
              content,pageCount,a.signal,async()=>{
                if(!await lockOwnedAttemptTx(tx,a))throw new DomainError(503,'FILE_DOCUMENT_LEASE_LOST');
              }));
          },
          save:async(tx,text)=>{
            const row=await findFileDocument(tx,userId,documentId);
            if (isReadyFileDocument(row) && row.content_sha256!==digest(replaceContentAssetImages(text,'')))
              throw new DomainError(409,'FILE_DOCUMENT_BODY_CHANGED');
            if (row && !isReadyFileDocument(row) && (await tx.query(`SELECT 1 FROM resources WHERE user_id=$1 AND resource_id=$2
              AND object_version=$3 AND status='ready' AND reference_count>0`,[userId,resourceId,objectVersion])).rowCount)
              throw new DomainError(503,'FILE_DOCUMENT_NOT_PUBLISHED');
          },
        });
    }
    if (reference?.phase==='complete') await this.extractor.acknowledgeCompleted(a);
    if(a.task.cancel_requested_at)throw new ManagedExtractionError('DOCUMENT_EXTRACTION_CANCELLED');
    return {digest:hash(documentId),bytes:0,apply:async(tx:pg.PoolClient)=>{
      const document=await current(tx);
      if(!document)return;
      if(!isReadyFileDocument(document))throw new ManagedExtractionError('FILE_DOCUMENT_NOT_PUBLISHED',true);
      await this.assets.publishFileDocumentForAssets(tx,{userId,sessionId:'',traceId:a.task.trace_id},documentId);
    }};
  }

  async execute(a: Attempt): Promise<{digest:string;bytes:number;apply?:(tx:pg.PoolClient)=>Promise<void>}> {
    const {task} = a;
    const userId = task.user_id;
    if (!userId || task.workspace_id || task.input_id !== task.id) throw new DocumentPreparationError('DOCUMENT_EXTRACTION_INPUT_MISSING');
    const {rows:[row]} = await this.pool.query<{body:string}>(
      'SELECT body FROM task_inputs WHERE id=$1 AND user_id=$2 AND workspace_id IS NULL',[task.id,userId]);
    if (!row) throw new DocumentPreparationError('DOCUMENT_EXTRACTION_INPUT_MISSING');
    if (task.kind===fileDocumentParseKind) return this.executeShared(a,userId,JSON.parse(row.body));
    const input: FileExtractionInput | ImageNoteInput = JSON.parse(row.body);
    if (input.source==='image-interpretation') return this.interpretImages(a,input,userId);
    const state = decodeDocumentReference(task.external_reference ?? null);
    // The parser receipt and the asset write share a commit. A redelivery only acknowledges that receipt.
    if (state?.phase !== 'complete') {
      // This URI identifies the immutable input for reconciliation. The parser receives the file bytes.
      const source = {url:'urn:uuid:'+input.resourceId,fileName:input.fileName,mimeType:input.mimeType};
      const validate = async () => {
        const current = await fileOriginal(this.pool,userId,input.assetId,input.rawRevision,input.source==='single-image'?input.resourceId:undefined);
        if (!current || current.resourceId !== input.resourceId || current.objectVersion !== input.objectVersion)
          throw new DocumentPreparationError('DOCUMENT_EXTRACTION_SOURCE_CHANGED');
        const bucket = this.config.storageDriver === 'aliyun-oss' ? this.config.storageAliyunOss?.bucket
          : this.config.storageDriver === 's3' ? this.config.storageS3?.bucket : null;
        if (current.objectKey !== input.objectKey || current.driver !== this.config.storageDriver || current.bucket !== bucket)
          throw new DocumentPreparationError('DOCUMENT_SOURCE_RESOURCE_UNAVAILABLE');
      };
      await this.extractor.parse(a,source,{sourceResourceId:input.resourceId,parseRunId:task.id},{
        ...(input.source !== 'single-image' && { options: nativeDocumentOptions(input.fileName) }),
        validate,
        sizeBytes: input.sizeBytes,
        open:signal=>signal ? this.storage.read(input.objectKey,undefined,input.objectVersion,signal)
          : this.storage.read(input.objectKey,undefined,input.objectVersion),
        save:async(tx,text,document)=>{
          const photo=input.source==='single-image';
          if (!photo) fullDocumentPages(input.fileName, { metadata: document.metadata });
          const outcome=await this.assets.saveExtractedFileText(tx,{userId,sessionId:input.sessionId ?? '',authMethod:input.authMethod,traceId:task.trace_id},input,photo?text:replaceContentAssetImages(text,''));
          if (photo) await tx.query('UPDATE content_jobs SET outcome=$2 WHERE task_id=$1',[task.id,outcome]);
        },
      });
    }
    await this.extractor.acknowledgeCompleted(a);
    return {digest:hash(''),bytes:0};
  }
}
