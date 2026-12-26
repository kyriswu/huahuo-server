import { randomUUID } from 'node:crypto';
import type pg from 'pg';
import type { AppConfig } from '../../config/config.js';
import { digest } from '../../lib/crypto.js';
import { ManticoreFileDocuments } from '../../integrations/search-index/file-documents.js';
import { DomainError, type TaskScope } from '../identity/store.js';
import { initialDocumentQueue } from '../ingestion/lightweight-document.js';
import { sharedDocumentReceipt } from '../ingestion/parser-task-continuation.js';
import { enqueueIntent, event, fileDocumentParseKind, newTaskMaxAttempts, terminal, type TaskState } from '../tasks/model.js';
import { planFileContent, type FileContentPlan } from './content.js';


export interface FileDocument {
  id: string;
  user_id: string;
  resource_id: string | null;
  object_version: string | null;
  task_id: string | null;
  summary_markdown: string | null;
  content_sha256: string | null;
  source_length: number | null;
  char_count: number | null;
  word_count: number | null;
  chunk_count: number | null;
  page_count: number | null;
}

export interface ReadyFileDocument extends FileDocument {
  summary_markdown: string;
  content_sha256: string;
  source_length: number;
  char_count: number;
  word_count: number;
  chunk_count: number;
}

export interface FileParseSource {
  resourceId: string;
  objectVersion: string;
  fileName: string;
  mimeType: string;
  sizeBytes: number;
}
export interface FileParseTaskInput extends FileParseSource {
  documentId:string;
  objectKey:string;
  driver:string;
  bucket:string|null;
}

type Db = Pick<pg.PoolClient, 'query'>;

export function isReadyFileDocument(row: FileDocument | undefined): row is ReadyFileDocument {
  return Boolean(row?.summary_markdown != null && row.content_sha256 && row.source_length != null
    && row.char_count != null && row.word_count != null && row.chunk_count != null);
}

export async function findFileDocument(db: Db, userId: string, id: string) {
  return (await db.query<FileDocument>('SELECT * FROM file_documents WHERE user_id=$1 AND id=$2', [userId,id])).rows[0];
}

export async function readyFileDocument(db: Db, userId: string, id: string) {
  const row = await findFileDocument(db,userId,id);
  if (!isReadyFileDocument(row)) throw new DomainError(503,'FILE_DOCUMENT_UNAVAILABLE');
  return row;
}

export function fileDocumentStore(config?: AppConfig) {
  if (!config?.manticore) throw new DomainError(503,'FILE_DOCUMENT_STORE_UNAVAILABLE');
  return new ManticoreFileDocuments(config.manticore);
}

async function enqueueParse(tx: pg.PoolClient, scope: TaskScope, source: FileParseTaskInput, config: AppConfig) {
  const task = randomUUID();
  await tx.query('INSERT INTO task_inputs(id,user_id,body) VALUES($1,$2,$3)',[task,scope.userId,JSON.stringify(source)]);
  await tx.query(`INSERT INTO tasks(id,user_id,kind,queue,state,trace_id,max_attempts,input_id,pending_document_node_id)
    VALUES($1,$2,$3,'extraction','queued',$4,$5,$1,$6)`,
    [task,scope.userId,fileDocumentParseKind,scope.traceId,newTaskMaxAttempts(),initialDocumentQueue(config,source,source.sizeBytes)]);
  await enqueueIntent(tx,task);
  await event(tx,task);
  return task;
}

/** The resource lock and version uniqueness serialize admissions across both entry points.
 * A committed result has no dependency on which user-facing reference admitted the task. */
export async function prepareResourceDocument(tx: pg.PoolClient, scope: TaskScope, source: FileParseSource,
  config: AppConfig, retryOf?: string | true) {
  if (!config.manticore) throw new DomainError(503,'FILE_DOCUMENT_STORE_UNAVAILABLE');
  const {rows:[resource]}=await tx.query<{object_key:string;storage_driver:string;storage_bucket:string|null}>(`SELECT
    object_key,storage_driver,storage_bucket FROM resources WHERE user_id=$1 AND resource_id=$2 AND object_version=$3
    AND status='ready' AND reference_count>0 FOR UPDATE`,[scope.userId,source.resourceId,source.objectVersion]);
  if (!resource) throw new DomainError(404,'RESOURCE_NOT_FOUND');
  const parseInput=(documentId:string):FileParseTaskInput=>({documentId,resourceId:source.resourceId,objectVersion:source.objectVersion,
    fileName:source.fileName,mimeType:source.mimeType,sizeBytes:source.sizeBytes,objectKey:resource.object_key,
    driver:resource.storage_driver,bucket:resource.storage_bucket});

  const row = (await tx.query<FileDocument & { task_state: TaskState | null;task_kind:string|null;external_state:'none'|'submitted'|'unknown'|null;external_reference:string|null }>(`SELECT d.*,t.state AS task_state,t.kind AS task_kind,t.external_state,t.external_reference
    FROM file_documents d LEFT JOIN tasks t ON t.id=d.task_id AND t.user_id=d.user_id
    WHERE d.user_id=$1 AND d.resource_id=$2 AND d.object_version=$3 FOR UPDATE OF d`,
    [scope.userId,source.resourceId,source.objectVersion])).rows[0];
  if (row) {
    if (isReadyFileDocument(row) || !retryOf || (retryOf !== true && retryOf !== row.task_id)
      || (row.task_state && !terminal(row.task_state))) return row;
    // A confirmed parser result awaiting settlement belongs to the original
    // task. The existing audited recovery must finish it before another parse.
    if(row.task_kind&&row.external_state&&sharedDocumentReceipt({kind:row.task_kind,external_state:row.external_state,
      external_reference:row.external_reference}))return row;
    const taskId = await enqueueParse(tx,scope,parseInput(row.id),config);
    await tx.query('UPDATE file_documents SET task_id=$2,updated_at=now() WHERE id=$1',[row.id,taskId]);
    await tx.query('UPDATE chat_attachment_contents SET task_id=$2 WHERE file_document_id=$1 AND user_id=$3',
      [row.id,taskId,scope.userId]);
    return {...row,task_id:taskId,task_state:'queued' as const};
  }

  const id = randomUUID();
  const taskId = await enqueueParse(tx,scope,parseInput(id),config);
  const inserted = (await tx.query<FileDocument>(`INSERT INTO file_documents(id,user_id,resource_id,object_version,task_id)
    VALUES($1,$2,$3,$4,$5) RETURNING *`,[id,scope.userId,source.resourceId,source.objectVersion,taskId])).rows[0]!;
  return {...inserted,task_state:'queued' as const};
}

function planValues(plan: FileContentPlan, pageCount?: number) {
  return [plan.summary, plan.contentHash, plan.sourceLength, plan.charCount, plan.wordCount, plan.chunks.length, pageCount ?? null];
}

export async function publishParsedFileDocument(tx: pg.PoolClient, config: AppConfig, owner: {userId:string;documentId:string;taskId:string},
  text: string, pageCount?: number, signal?: AbortSignal, verifyLease?:()=>Promise<void>) {
  const row = (await tx.query<FileDocument>(`SELECT d.* FROM file_documents d
    JOIN resources r ON r.user_id=d.user_id AND r.resource_id=d.resource_id AND r.object_version=d.object_version
    WHERE d.id=$1 AND d.user_id=$2 AND d.task_id=$3 AND r.status='ready' AND r.reference_count>0 FOR UPDATE OF d`,
    [owner.documentId,owner.userId,owner.taskId])).rows[0];
  // The final reference may be released while the parser is running. Its
  // receipt can settle without publishing an inaccessible document.
  if (!row) return undefined;
  if (isReadyFileDocument(row)) {
    if (row.content_sha256 !== digest(text)) throw new Error('FILE_DOCUMENT_IMMUTABLE');
    return row;
  }

  const plan = await planFileContent(text,signal);
  await fileDocumentStore(config).replace(row,plan,signal);
  await verifyLease?.();
  const saved = (await tx.query<ReadyFileDocument>(`UPDATE file_documents SET
    summary_markdown=$2,content_sha256=$3,source_length=$4,char_count=$5,word_count=$6,chunk_count=$7,page_count=$8,updated_at=now()
    WHERE id=$1 RETURNING *`,[row.id,...planValues(plan,pageCount)])).rows[0]!;
  return saved;
}

function privateDocumentId(userId: string, assetId: string, content: string) {
  const hex = digest(JSON.stringify(['file-document-edit',userId,assetId,digest(content)]));
  return [hex.slice(0,8),hex.slice(8,12),'4'+hex.slice(13,16),'a'+hex.slice(17,20),hex.slice(20,32)].join('-');
}

/** Direct user edits get an independent immutable document. They cannot replace a
 * resource parse which is also referenced by a chat message. */
export async function saveEditedFileDocument(tx: pg.PoolClient, config: AppConfig | undefined, userId: string, assetId: string, text: string) {
  if (!text.trim()) return undefined;
  const id = privateDocumentId(userId,assetId,text);
  await tx.query('SELECT pg_advisory_xact_lock(hashtextextended($1,0))',['file-document:'+id]);
  const prior = await findFileDocument(tx,userId,id);
  if (isReadyFileDocument(prior)) return prior;
  const plan = await planFileContent(text);
  await fileDocumentStore(config).replace({id,user_id:userId},plan);
  return (await tx.query<ReadyFileDocument>(`INSERT INTO file_documents
    (id,user_id,summary_markdown,content_sha256,source_length,char_count,word_count,chunk_count,page_count)
    VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9) RETURNING *`,[id,userId,...planValues(plan)])).rows[0]!;
}

export async function fullFileBody(config: AppConfig | undefined, row: ReadyFileDocument, signal?: AbortSignal) {
  const text = await fileDocumentStore(config).range(row,0,row.source_length,signal);
  if (text.length !== row.source_length || digest(text) !== row.content_sha256) throw new DomainError(503,'FILE_DOCUMENT_BODY_CHANGED');
  return text;
}

export interface FileBodyPart {
  content_markdown: string;
  file_document_id?: string | null;
  content_sha256?: string;
}

/** Callers select the part through their existing ownership/visibility boundary. */
export async function filePartBody(db: Db, config: AppConfig | undefined, userId: string, row: FileBodyPart) {
  if (!row.file_document_id) return row.content_markdown;
  const document=await readyFileDocument(db,userId,row.file_document_id);
  if (row.content_sha256 && row.content_sha256!==document.content_sha256)
    throw new DomainError(503,'FILE_DOCUMENT_BODY_CHANGED');
  return fullFileBody(config,document);
}
