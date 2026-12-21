import { randomUUID } from 'node:crypto';
import type pg from 'pg';
import type { AppConfig } from '../../config/config.js';
import type { BillingService } from '../billing/service.js';
import { chatTextPrefixSql, chatTextReceipt, type ChatTextPrefix } from '../../lib/chat-text.js';
import { isDocumentImport } from '../content-assets/file-formats.js';
import { drainWork } from '../../lib/work-gate.js';
import { isReadyFileDocument, prepareResourceDocument, readyFileDocument } from '../file-documents/repository.js';
import { readFileIntent, type FileReadRequest } from '../file-documents/reader.js';
import { initialDocumentQueue } from '../ingestion/lightweight-document.js';
import { enqueueChatTranscription } from '../funasr/store.js';
import { assertScope, DomainError, transaction, type Scope } from '../identity/store.js';
import { attachResource, replaceResourceRefs } from '../storage/references.js';
import type { ResourceClaims } from '../storage/resource-claims.js';
import type { StorageService } from '../storage/service.js';
import { enqueueIntent, event, newTaskMaxAttempts, terminal, type TaskState } from '../tasks/model.js';
import { chatAttachmentKind } from './model.js';

export const attachmentDraft = 'agent_chat_draft';
export const attachmentMessage = 'agent_chat_message';
const imageMime = /^image\/(?:jpeg|png|webp|gif)$/u;
const videoMime = /^video\/(?:mp4|quicktime)$/u;
const audioMime = /^audio\/(?:mpeg|mp3|mp4|x-m4a|m4a|wav|x-wav|wave)$/u;

export interface AttachmentMessage { threadId: string; messageId: string }
interface AttachmentPrepare extends AttachmentMessage {
  resourceId: string;
  statusOnly?: boolean;
  retryOfTaskId?: string;
}
interface AttachmentRead extends AttachmentMessage, FileReadRequest {
  resourceId: string;
}
interface AttachmentCommit extends AttachmentMessage {
  attachments: AttachmentPointer[];
}
export interface AttachmentPointer { resourceId: string; sourceMessageId?: string }
interface AttachmentRow {
  resource_id: string;
  file_name: string;
  mime_type: string;
  object_key: string;
  object_version: string;
  storage_driver: string;
  storage_bucket: string | null;
  size_bytes: string;
  task_id: string | null;
  task_state: TaskState | null;
  error_code: string | null;
  has_content: boolean;
  file_document_id: string | null;
  page_count: number | null;
}
type ImageSource = Pick<AttachmentRow, 'resource_id' | 'mime_type' | 'object_key' | 'object_version' | 'storage_driver' | 'storage_bucket' | 'size_bytes'>;

const referenceKey = ({ threadId, messageId }: AttachmentMessage) => threadId + '/' + messageId;
const draftExpiry = "now()-interval '24 hours'";

async function assertThreadOpen(tx: pg.PoolClient, scope: Scope, threadId: string) {
  if ((await tx.query(`SELECT 1 FROM chat_conversation_deletions WHERE id=$1 AND user_id=$2`,
    [threadId, scope.userId])).rowCount) throw new DomainError(404, 'CHAT_CONVERSATION_NOT_FOUND');
}

export async function releaseThreadAttachments(tx: pg.PoolClient, userId: string, threadId: string) {
  await tx.query('SELECT id FROM users WHERE id=$1 FOR UPDATE', [userId]);
  const { rows } = await tx.query<{ref_kind:string;ref_id_external:string}>(`
    SELECT DISTINCT ref_kind, ref_id_external FROM resource_refs WHERE user_id=$1
      AND ref_kind=ANY($2::text[]) AND ref_id_external LIKE $3`, [userId, [attachmentDraft, attachmentMessage], threadId+'/%']);
  for (const row of rows) await replaceResourceRefs(tx, userId, row.ref_kind, row.ref_id_external, []);
}

export async function cleanExpiredAttachmentDrafts(pool: pg.Pool) {
  const {rows} = await pool.query<{user_id:string;ref_id_external:string}>(`
    SELECT DISTINCT rr.user_id,rr.ref_id_external FROM resource_refs rr
    LEFT JOIN chat_attachment_contents c USING(user_id,resource_id)
    LEFT JOIN tasks t ON c.task_id=t.id AND t.user_id=rr.user_id
    WHERE rr.ref_kind=$1 AND rr.created_at<${draftExpiry}
      AND (t.id IS NULL OR t.state IN ('succeeded','failed','cancelled'))
    LIMIT 32`, [attachmentDraft]);
  for (const draft of rows) await transaction(pool, async tx => {
    await tx.query('SELECT id FROM users WHERE id=$1 FOR UPDATE', [draft.user_id]);
    const { rows: retained } = await tx.query<{resource_id:string}>(`
      SELECT rr.resource_id FROM resource_refs rr LEFT JOIN chat_attachment_contents c USING(user_id,resource_id)
      LEFT JOIN tasks t ON c.task_id=t.id AND t.user_id=rr.user_id
      WHERE rr.user_id=$1 AND rr.ref_kind=$2 AND rr.ref_id_external=$3 AND (
        rr.created_at>=${draftExpiry} OR t.state NOT IN ('succeeded','failed','cancelled')
      )`, [draft.user_id, attachmentDraft, draft.ref_id_external]);
    await replaceResourceRefs(tx, draft.user_id, attachmentDraft, draft.ref_id_external, retained.map(row => row.resource_id));
  });
}

function isImage(row: AttachmentRow) {
  return imageMime.test(row.mime_type);
}

function receipt(row: AttachmentRow) {
  const image = isImage(row);
  const ready = image || (row.has_content && (row.file_document_id!==null || row.task_state === 'succeeded'));
  const failed = !ready && row.task_state !== null && terminal(row.task_state);
  return {
    resourceId: row.resource_id, fileName: row.file_name, mimeType: row.mime_type,
    kind: image ? 'image' as const : 'document' as const,
    state: ready ? 'ready' as const : failed ? 'failed' as const : 'processing' as const,
    ...(row.task_id && { taskId: row.task_id }),
    ...(failed && { errorCode: row.error_code ?? 'CHAT_ATTACHMENT_PARSE_FAILED' }),
    ...(ready && row.page_count !== null && { pageCount: row.page_count }),
  };
}

async function resource(tx: pg.PoolClient, userId: string, resourceId: string) {
    const { rows: [row] } = await tx.query<AttachmentRow>(`
      SELECT r.resource_id,r.file_name,r.mime_type,r.object_key,r.object_version,r.size_bytes,r.storage_driver,r.storage_bucket,
        coalesce(d.task_id,c.task_id) AS task_id,t.state AS task_state,t.error_code,
        (c.content_text IS NOT NULL OR d.summary_markdown IS NOT NULL) AS has_content,c.file_document_id,
        coalesce(d.page_count,c.page_count) AS page_count
      FROM resources r
      LEFT JOIN chat_attachment_contents c ON c.user_id=r.user_id AND c.resource_id=r.resource_id
        AND c.object_version=r.object_version
      LEFT JOIN file_documents d ON d.id=c.file_document_id AND d.user_id=r.user_id
        AND d.resource_id=r.resource_id AND d.object_version=r.object_version
      LEFT JOIN tasks t ON t.user_id=r.user_id AND t.id=coalesce(d.task_id,c.task_id)
      WHERE r.user_id=$1 AND r.resource_id=$2 AND r.status='ready'
        AND r.meta->>'purpose' IS DISTINCT FROM 'voiceprint'`, [userId, resourceId]);
    if (!row) throw new DomainError(404, 'RESOURCE_NOT_FOUND');
    return row;
}

async function requireRef(tx: pg.PoolClient, userId: string, resourceId: string, kind: string, key: string) {
    const found = await tx.query(
      `SELECT 1 FROM resource_refs WHERE user_id=$1 AND resource_id=$2 AND ref_kind=$3 AND ref_id_external=$4`,
      [userId, resourceId, kind, key]);
    if (!found.rowCount) throw new DomainError(404, 'CHAT_ATTACHMENT_NOT_FOUND');
}

export async function committedAttachmentReceipts(tx: pg.PoolClient, userId: string, input: AttachmentCommit) {
  const items = [];
  for (const pointer of input.attachments) {
    await requireRef(tx, userId, pointer.resourceId, attachmentMessage, referenceKey(input));
    items.push({...receipt(await resource(tx, userId, pointer.resourceId)),
      ...(pointer.sourceMessageId && {sourceMessageId:pointer.sourceMessageId})});
  }
  return items;
}

export class ChatAttachments {
  constructor(private readonly pool: pg.Pool, private readonly claims: ResourceClaims,
    private readonly storage: StorageService, private readonly config: AppConfig, private readonly billing: BillingService) {}

  async prepare(scope: Scope, input: AttachmentPrepare) {
    if (input.statusOnly) return transaction(this.pool, async tx => {
      await assertScope(tx, scope);
      await assertThreadOpen(tx, scope, input.threadId);
      await requireRef(tx, scope.userId, input.resourceId, attachmentDraft, referenceKey(input));
      return receipt(await resource(tx, scope.userId, input.resourceId));
    });
    const images = await transaction(this.pool, async tx => {
      await assertScope(tx, scope);
      await assertThreadOpen(tx, scope, input.threadId);
      return this.imageSources(tx, scope, [input.resourceId]);
    });
    await this.checkImages(images);
    return transaction(this.pool, async tx => {
      await assertScope(tx, scope);
      await this.claims.ensure(tx, scope, undefined, [input.resourceId], undefined, undefined, 'chat');
      return this.prepareTx(tx, scope, input, attachmentDraft, images);
    });
  }

  /** Read only the authorized object identities. Cloud reads run after this transaction. */
  async imageSources(tx: pg.PoolClient, scope: Scope, resourceIds: readonly string[]) {
    const ids = [...new Set(resourceIds.map(id => id.toLowerCase()))];
    const { rows } = await tx.query<ImageSource & {user_id: string; status: string; private_sample: boolean}>(`
      SELECT resource_id, user_id, status, mime_type, object_key, object_version, storage_driver, storage_bucket, size_bytes,
        COALESCE(meta->>'purpose'='voiceprint',false) AS private_sample
      FROM resources WHERE resource_id=ANY($1::uuid[])`, [ids]);
    if (rows.some(row => row.user_id !== scope.userId || row.status !== 'ready' || row.private_sample)) {
      throw new DomainError(404, 'RESOURCE_NOT_FOUND');
    }
    const found = new Set(rows.map(row => row.resource_id));
    const sources: ImageSource[] = [...rows];
    const temporary = await Promise.all(ids.filter(id => !found.has(id)).map(id => this.claims.requireCompletedUpload(scope, id)));
    for (const upload of temporary) sources.push({
      resource_id: upload.id, mime_type: upload.mimeType, object_key: upload.id,
      object_version: upload.object!.version, storage_driver: upload.storageDriver,
      storage_bucket: upload.storageBucket, size_bytes: String(upload.sizeBytes),
    });
    return new Map(sources.filter(row => imageMime.test(row.mime_type)).map(row => [row.resource_id, row]));
  }

  async checkImages(images: ReadonlyMap<string, ImageSource>) {
    // A message has at most nine attachments. Use one overall deadline for
    // these tiny parallel reads, and wait for every stream to be released.
    const signal = AbortSignal.timeout(5_000);
    await drainWork([...images.values()].map(row => this.checkImage(row, signal)));
  }

  /** A submitted message owns its references immediately, even while parsing.
   * The caller saves the parent turn and task in this same transaction. */
  async acceptForTurn(tx: pg.PoolClient, scope: Scope, input: AttachmentCommit, images: ReadonlyMap<string, ImageSource>) {
    await this.claims.ensure(tx, scope, undefined, input.attachments.map(pointer => pointer.resourceId), undefined, undefined, 'chat');
    const items = [];
    for (const pointer of input.attachments) {
      if (pointer.sourceMessageId) {
        await requireRef(tx,scope.userId,pointer.resourceId,attachmentMessage,
          referenceKey({threadId:input.threadId,messageId:pointer.sourceMessageId}));
      }
      const item = await this.prepareTx(tx,scope,{...input,resourceId:pointer.resourceId},attachmentMessage,images);
      items.push({...item,...(pointer.sourceMessageId && {sourceMessageId:pointer.sourceMessageId})});
    }
    await replaceResourceRefs(tx,scope.userId,attachmentDraft,referenceKey(input),[]);
    return items;
  }

  private async prepareTx(tx: pg.PoolClient, scope: Scope, input: AttachmentPrepare,
    refKind: typeof attachmentDraft | typeof attachmentMessage, images: ReadonlyMap<string, ImageSource>) {
      await assertThreadOpen(tx, scope, input.threadId);
      const row = await resource(tx, scope.userId, input.resourceId);
      const mediaKind = /\.(?:mp4|mov)$/iu.test(row.file_name) && videoMime.test(row.mime_type) ? 'video'
        : /\.(?:mp3|m4a|wav)$/iu.test(row.file_name) && audioMime.test(row.mime_type) ? 'audio' : undefined;
      if (isImage(row)) {
        const checked = images.get(row.resource_id);
        if (!checked || checked.object_key !== row.object_key || checked.object_version !== row.object_version ||
            checked.storage_driver !== row.storage_driver || checked.storage_bucket !== row.storage_bucket ||
            checked.mime_type !== row.mime_type || Number(checked.size_bytes) !== Number(row.size_bytes)) {
          throw new DomainError(409, 'CHAT_ATTACHMENT_ORIGINAL_CHANGED', false, {retryable: true});
        }
      } else if (!mediaKind && (!isDocumentImport(row.file_name)
        || /^(?:audio|image|video)\//iu.test(row.mime_type))) {
        throw new DomainError(400, 'CHAT_ATTACHMENT_FORMAT_UNSUPPORTED');
      }
      await attachResource(tx, scope.userId, row.resource_id, refKind, referenceKey(input));
      if (isImage(row)) return receipt(row);
      const retryOf = input.retryOfTaskId ?? (refKind === attachmentMessage && receipt(row).state === 'failed'
        ? row.task_id ?? undefined : undefined);
      if (!mediaKind && this.config.manticore) {
        const document = await prepareResourceDocument(tx,scope,{
          resourceId:row.resource_id,objectVersion:row.object_version,fileName:row.file_name,
          mimeType:row.mime_type,sizeBytes:Number(row.size_bytes),
        },this.config,retryOf);
        if (!document.task_id) throw new Error('FILE_DOCUMENT_TASK_MISSING');
        await tx.query(`INSERT INTO chat_attachment_contents(user_id,resource_id,object_version,task_id,file_document_id)
          VALUES($1,$2,$3,$4,$5) ON CONFLICT(user_id,resource_id) DO UPDATE SET
          object_version=excluded.object_version,task_id=excluded.task_id,file_document_id=excluded.file_document_id,
          content_text=NULL,page_count=NULL`,[scope.userId,row.resource_id,row.object_version,document.task_id,document.id]);
        return receipt({...row,task_id:document.task_id,task_state:document.task_state,has_content:isReadyFileDocument(document),
          page_count:document.page_count,file_document_id:document.id});
      }
      if (row.task_id && (receipt(row).state !== 'failed' || row.task_id !== retryOf)) return receipt(row);

      const taskId = randomUUID();
      await tx.query(`INSERT INTO chat_attachment_contents(user_id,resource_id,object_version,task_id)
        VALUES($1,$2,$3,$4) ON CONFLICT(user_id,resource_id) DO UPDATE
        SET task_id=excluded.task_id,object_version=excluded.object_version,content_text=NULL,
          file_document_id=NULL,page_count=NULL`, [scope.userId, row.resource_id, row.object_version, taskId]);
      if (mediaKind) {
        const asr = this.config.funAsr;
        if (asr?.role !== 'api-server') throw new DomainError(503, 'CHAT_ATTACHMENT_TRANSCRIPTION_UNAVAILABLE');
        await enqueueChatTranscription(tx, scope, { taskId, resourceId: row.resource_id, chatMediaKind: mediaKind },
          asr.taskCredits, this.billing);
      } else {
        await tx.query(`INSERT INTO task_inputs(id,user_id,body) VALUES($1,$2,$3)`,
          [taskId, scope.userId, JSON.stringify({ resourceId: row.resource_id })]);
        await tx.query(`INSERT INTO tasks(id,user_id,kind,queue,state,trace_id,max_attempts,input_id,pending_document_node_id)
          VALUES($1,$2,$3,'extraction','queued',$4,$5,$1,$6)`,
          [taskId, scope.userId, chatAttachmentKind, scope.traceId, newTaskMaxAttempts(),
            initialDocumentQueue(this.config, { fileName: row.file_name, mimeType: row.mime_type }, Number(row.size_bytes))]);
        await enqueueIntent(tx, taskId);
        await event(tx, taskId);
      }
      return receipt({ ...row, task_id: taskId, task_state: 'queued', has_content: false });
  }

  private async checkImage(row: ImageSource, signal: AbortSignal) {
    const bytes = Number(row.size_bytes);
    if (!Number.isSafeInteger(bytes) || bytes < 12 || bytes > 20 * 1024 * 1024) throw new DomainError(413, 'CHAT_ATTACHMENT_IMAGE_SIZE_INVALID');
    const {storageDriver, storageAliyunOss, storageS3} = this.config;
    const bucket = storageDriver === 'aliyun-oss' ? storageAliyunOss?.bucket : storageDriver === 's3' ? storageS3?.bucket : null;
    if (row.storage_driver !== storageDriver || row.storage_bucket !== bucket) throw new DomainError(503, 'CHAT_ATTACHMENT_ORIGINAL_UNAVAILABLE');
    let head = Buffer.alloc(0);
    try {
      const original = await this.storage.storage.read(row.object_key, {start: 0, end: 11}, row.object_version, signal);
      try {
        for await (const chunk of original) {
          head = Buffer.concat([head, Buffer.from(chunk).subarray(0, 12 - head.length)]);
          if (head.length === 12) break;
        }
        signal.throwIfAborted();
      } finally { original.destroy(); }
    } catch (cause) {
      throw new DomainError(503, 'CHAT_ATTACHMENT_ORIGINAL_UNAVAILABLE', false, {cause});
    }
    const signature = head.toString('latin1');
    const valid = row.mime_type === 'image/jpeg' ? head.subarray(0,3).equals(Buffer.from([0xff,0xd8,0xff]))
      : row.mime_type === 'image/png' ? head.subarray(0,8).equals(Buffer.from([0x89,80,78,71,13,10,26,10]))
        : row.mime_type === 'image/gif' ? /^GIF8[79]a/u.test(signature)
          : signature.startsWith('RIFF') && signature.slice(8,12)==='WEBP';
    if (!valid) throw new DomainError(400, 'CHAT_ATTACHMENT_IMAGE_INVALID');
  }

  async commit(scope: Scope, input: AttachmentCommit) {
    return transaction(this.pool, async tx => {
      await assertScope(tx, scope, input.threadId);
      const execution = scope.chatExecution;
      if (execution && input.messageId.toLowerCase() !== execution.runId) throw new DomainError(401, 'CHAT_EXECUTION_EXPIRED');
      if (!execution) await this.claims.lockAccount(tx, scope);
      await assertThreadOpen(tx, scope, input.threadId);
      const key = referenceKey(input), results = [];
      for (const {resourceId, sourceMessageId} of input.attachments) {
        const linked = await tx.query(`SELECT 1 FROM resource_refs
          WHERE user_id=$1 AND resource_id=$2 AND ref_kind=$3 AND ref_id_external=$4`,
          [scope.userId, resourceId, attachmentMessage, key]);
        // Background calls can fetch the already committed receipts, never add a draft.
        if (execution && !linked.rowCount) throw new DomainError(401, 'CHAT_EXECUTION_EXPIRED');
        if (!linked.rowCount) await requireRef(tx, scope.userId, resourceId,
          sourceMessageId ? attachmentMessage : attachmentDraft,
          sourceMessageId ? referenceKey({threadId: input.threadId, messageId: sourceMessageId}) : key);
        const row = await resource(tx, scope.userId, resourceId);
        const item = receipt(row);
        if (item.state !== 'ready') throw new DomainError(409, 'CHAT_ATTACHMENT_NOT_READY');
        const url = item.kind === 'image' ? await this.signImage(row) : undefined;
        if (!execution) await attachResource(tx, scope.userId, resourceId, attachmentMessage, key);
        results.push({ ...item, ...(url && { url }) });
      }
      if (!execution) await replaceResourceRefs(tx, scope.userId, attachmentDraft, key, []);
      return { attachments: results };
    });
  }

  private async signImage(row: AttachmentRow) {
    const { storageDriver, storageAliyunOss, storageS3 } = this.config;
    const bucket = storageDriver === 'aliyun-oss' ? storageAliyunOss?.bucket : storageDriver === 's3' ? storageS3?.bucket : null;
    const port = this.storage.storage;
    if (!port.signUrl || row.storage_driver !== storageDriver || row.storage_bucket !== bucket) {
      throw new DomainError(503, 'CHAT_ATTACHMENT_ORIGINAL_UNAVAILABLE');
    }
    return port.signUrl(row.object_key, 900, { version: row.object_version, contentEncoding: 'identity' });
  }

  async removeDraft(scope: Scope, input: AttachmentMessage & { resourceId: string }) {
    return transaction(this.pool, async tx => {
      await assertScope(tx, scope);
      await this.claims.lockAccount(tx, scope);
      const key = referenceKey(input);
      const { rows } = await tx.query<{resource_id: string}>(
        `SELECT resource_id FROM resource_refs WHERE user_id=$1 AND ref_kind=$2 AND ref_id_external=$3 AND resource_id<>$4`,
        [scope.userId, attachmentDraft, key, input.resourceId]);
      await replaceResourceRefs(tx, scope.userId, attachmentDraft, key, rows.map(row => row.resource_id));
      return { removed: true };
    });
  }

  async read(scope: Scope, input: AttachmentRead) {
    const item = await transaction(this.pool, async tx => {
      await assertScope(tx, scope, input.threadId);
      await assertThreadOpen(tx, scope, input.threadId);
      await requireRef(tx, scope.userId, input.resourceId, attachmentMessage, referenceKey(input));
      const original = await resource(tx, scope.userId, input.resourceId);
      const item = receipt(original);
      if (item.state !== 'ready') throw new DomainError(409, 'CHAT_ATTACHMENT_NOT_READY');
      if (item.kind === 'image') return item;
      if (original.file_document_id) {
        const document=await readyFileDocument(tx,scope.userId,original.file_document_id);
        if (document.resource_id!==original.resource_id || document.object_version!==original.object_version)
          throw new DomainError(409,'CHAT_ATTACHMENT_NOT_READY');
        return {...item,...await readFileIntent(this.config,document,input)};
      }
      if (isDocumentImport(original.file_name) && this.config.manticore)
        throw new DomainError(409,'FILE_DOCUMENT_NOT_PUBLISHED');
      if (input.mode) throw new DomainError(400,'FILE_DOCUMENT_READ_UNSUPPORTED');
      const { rows: [row] } = await tx.query<ChatTextPrefix>(`SELECT ${chatTextPrefixSql('content_text')}
        FROM chat_attachment_contents WHERE user_id=$1 AND resource_id=$2 AND object_version=$3
          AND task_id=$4 AND content_text IS NOT NULL`, [scope.userId, input.resourceId, original.object_version, original.task_id]);
      if (!row) throw new DomainError(409, 'CHAT_ATTACHMENT_NOT_READY');
      return { ...item, ...chatTextReceipt(row) };
    });
    if (item.kind !== 'image') return item;
    const link = await this.storage.playback(scope, input.resourceId);
    return { ...item, url: link.url };
  }
}
