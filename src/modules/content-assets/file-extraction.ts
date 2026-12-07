import { randomUUID } from 'node:crypto';
import type pg from 'pg';
import type { AppConfig } from '../../config/config.js';
import { configuredDocumentAck } from '../../config/processing-nodes.js';
import type { Scope } from '../identity/store.js';
import { ManagedDocumentExtractor } from '../ingestion/document-extraction.js';
import { decodeDocumentReference } from '../ingestion/document-reference.js';
import { DocumentPreparationError } from '../rag/document-preparation.js';
import type { StoragePort } from '../storage/port.js';
import type { Attempt } from '../tasks/execution.js';
import { enqueueIntent, event, extractOriginalKind, hash, newTaskMaxAttempts } from '../tasks/model.js';
import { replaceContentAssetImages } from './content-asset-word-count.js';
import type { ContentAssetService } from './service.js';

export interface FileExtractionInput {
  assetId: string;
  rawRevision: string;
  resourceId: string;
  objectKey: string;
  objectVersion: string;
  fileName: string;
  mimeType: string;
}
interface OriginalFile extends FileExtractionInput { driver: string; bucket: string | null }

export async function pendingFileOriginal(db: Pick<pg.PoolClient,'query'>, userId: string, assetId: string, rawRevision: string) {
  const { rows } = await db.query<OriginalFile>(`SELECT a.content_asset_id AS "assetId",p.part_revision_id AS "rawRevision",
      r.resource_id AS "resourceId",r.object_version AS "objectVersion",r.file_name AS "fileName",r.mime_type AS "mimeType",
      r.storage_driver AS driver,r.storage_bucket AS bucket,r.object_key AS "objectKey"
    FROM content_assets a JOIN users u ON u.id=a.user_id AND u.status='active' AND u.deleted_at IS NULL
    JOIN content_asset_parts p ON p.content_asset_id=a.content_asset_id AND p.part='raw'
    JOIN content_asset_resource_refs ref ON ref.content_asset_id=a.content_asset_id AND ref.usage='original'
    JOIN resources r ON r.resource_id=ref.resource_id AND r.user_id=a.user_id AND r.status='ready'
    WHERE a.content_asset_id=$1 AND a.user_id=$2 AND a.state='active' AND a.asset_kind='file'
      AND a.initial_outline_pending AND p.part_revision_id=$3
    ORDER BY (ref.anchor IS NULL OR ref.anchor='raw') DESC,ref.ref_order LIMIT 1`,[assetId,userId,rawRevision]);
  return rows[0];
}

export async function enqueueOriginalExtraction(tx: pg.PoolClient, scope: Scope, assetId: string, rawRevision: string, config?: AppConfig, previousId?: string) {
  const original = await pendingFileOriginal(tx,scope.userId,assetId,rawRevision);
  if (!original || original.resourceId === previousId || /^(?:image|audio|video)\//iu.test(original.mimeType)) return;
  // These are the document formats accepted by the existing Docling parser.
  if (!/\.(?:pdf|docx|pptx|xlsx|txt|md|html?|csv)$/iu.test(original.fileName)) return;
  const {resourceId,objectKey,objectVersion,fileName,mimeType} = original;
  const input: FileExtractionInput = {assetId,rawRevision,resourceId,objectKey,objectVersion,fileName,mimeType};
  const id = randomUUID();
  await tx.query('INSERT INTO task_inputs(id,user_id,body) VALUES($1,$2,$3)',[id,scope.userId,JSON.stringify(input)]);
  await tx.query(`INSERT INTO tasks(id,user_id,kind,queue,state,trace_id,max_attempts,input_id,pending_document_node_id)
    VALUES($1,$2,$3,'content','queued',$4,$5,$1,$6)`,[id,scope.userId,extractOriginalKind,scope.traceId,newTaskMaxAttempts(),
    config && configuredDocumentAck(config.processingNodes)?.nodeId]);
  await enqueueIntent(tx,id);
  await event(tx,id);
}

export class AssetFileExtractionJobs {
  private readonly extractor: ManagedDocumentExtractor;
  constructor(private readonly pool: pg.Pool, private readonly config: AppConfig, private readonly storage: StoragePort,
    private readonly assets: ContentAssetService) {
    this.extractor = new ManagedDocumentExtractor(pool,config,storage);
  }
  close() { return this.extractor.close(); }

  async execute(a: Attempt) {
    const {task} = a;
    const userId = task.user_id;
    if (!userId || task.workspace_id || task.input_id !== task.id) throw new DocumentPreparationError('DOCUMENT_EXTRACTION_INPUT_MISSING');
    const {rows:[row]} = await this.pool.query<{body:string}>(
      'SELECT body FROM task_inputs WHERE id=$1 AND user_id=$2 AND workspace_id IS NULL',[task.id,userId]);
    if (!row) throw new DocumentPreparationError('DOCUMENT_EXTRACTION_INPUT_MISSING');
    const input: FileExtractionInput = JSON.parse(row.body);
    const state = decodeDocumentReference(task.external_reference ?? null);
    // The parser receipt and the asset write share a commit. A redelivery only acknowledges that receipt.
    if (state?.phase !== 'complete') {
      // This URI identifies the immutable input for reconciliation. The parser receives the file bytes.
      const source = {url:'urn:uuid:'+input.resourceId,fileName:input.fileName,mimeType:input.mimeType};
      const validate = async () => {
        const current = await pendingFileOriginal(this.pool,userId,input.assetId,input.rawRevision);
        if (!current || current.resourceId !== input.resourceId || current.objectVersion !== input.objectVersion)
          throw new DocumentPreparationError('DOCUMENT_EXTRACTION_SOURCE_CHANGED');
        const bucket = this.config.storageDriver === 'aliyun-oss' ? this.config.storageAliyunOss?.bucket
          : this.config.storageDriver === 's3' ? this.config.storageS3?.bucket : null;
        if (current.objectKey !== input.objectKey || current.driver !== this.config.storageDriver || current.bucket !== bucket)
          throw new DocumentPreparationError('DOCUMENT_SOURCE_RESOURCE_UNAVAILABLE');
      };
      await this.extractor.parse(a,source,{sourceResourceId:input.resourceId,parseRunId:task.id},{
        validate,
        open:()=>this.storage.read(input.objectKey,undefined,input.objectVersion),
        save:(tx,text)=>this.assets.saveExtractedFileText(tx,{userId,sessionId:'',traceId:task.trace_id},input,replaceContentAssetImages(text,'')),
      });
    }
    await this.extractor.acknowledgeCompleted(a);
    return {digest:hash(''),bytes:0};
  }
}
