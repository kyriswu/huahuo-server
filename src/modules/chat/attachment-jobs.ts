import type pg from 'pg';
import type { AppConfig } from '../../config/config.js';
import { fullDocumentPages, nativeDocumentOptions } from '../content-assets/file-formats.js';
import { decodeDocumentReference } from '../ingestion/document-reference.js';
import { ManagedDocumentExtractor } from '../ingestion/document-extraction.js';
import { DocumentPreparationError } from '../rag/document-preparation.js';
import type { StoragePort } from '../storage/port.js';
import type { Attempt } from '../tasks/execution.js';
import { hash } from '../tasks/model.js';

export class ChatAttachmentJobs {
  readonly extractor: ManagedDocumentExtractor;
  constructor(private readonly pool: pg.Pool, config: AppConfig, private readonly storage: StoragePort) {
    this.extractor = new ManagedDocumentExtractor(pool, config, storage);
  }

  close() { return this.extractor.close(); }

  async execute(attempt: Attempt) {
    const { id: taskId, user_id: userId, external_reference: reference } = attempt.task;
    if (decodeDocumentReference(reference ?? null)?.phase === 'complete') {
      await this.extractor.acknowledgeCompleted(attempt);
      return { digest: hash(taskId), bytes: 0 };
    }
    const current = async () => (await this.pool.query<{
      resource_id: string; object_key: string; object_version: string; file_name: string; mime_type: string; size_bytes: string;
    }>(`SELECT r.resource_id,r.object_key,r.object_version,r.file_name,r.mime_type,r.size_bytes
      FROM chat_attachment_contents c JOIN resources r USING (resource_id,user_id,object_version)
      WHERE c.user_id=$1 AND c.task_id=$2 AND r.status='ready' AND r.reference_count>0`, [userId, taskId])).rows[0];
    const file = await current();
    if (!file) throw new DocumentPreparationError('CHAT_ATTACHMENT_ORIGINAL_UNAVAILABLE');
    await this.extractor.parse(attempt,
      { url: 'urn:uuid:' + file.resource_id, fileName: file.file_name, mimeType: file.mime_type },
      { sourceResourceId: file.resource_id, parseRunId: taskId }, {
        options: nativeDocumentOptions(file.file_name),
        sizeBytes: Number(file.size_bytes),
        validate: async () => {
          if (!(await current())) throw new DocumentPreparationError('CHAT_ATTACHMENT_ORIGINAL_UNAVAILABLE');
        },
        open: (signal) => this.storage.read(file.object_key, undefined, file.object_version, signal ?? attempt.signal),
        save: async (tx, text, document) => {
          if (!text.trim() || text.includes('\0')) throw new DocumentPreparationError('CHAT_ATTACHMENT_EMPTY_TEXT');
          const pageCount = fullDocumentPages(file.file_name, { metadata: document.metadata });
          const saved = await tx.query(`UPDATE chat_attachment_contents c
            SET content_text=$5,page_count=$6
            FROM resources r WHERE c.user_id=$1 AND c.resource_id=$2 AND c.task_id=$3 AND c.object_version=$4
            AND r.user_id=c.user_id AND r.resource_id=c.resource_id AND r.object_version=c.object_version
            AND r.status='ready' AND r.reference_count>0`,
          [userId, file.resource_id, taskId, file.object_version, text, pageCount ?? null]);
          if (!saved.rowCount) throw new DocumentPreparationError('CHAT_ATTACHMENT_ORIGINAL_UNAVAILABLE');
        },
      });
    await this.extractor.acknowledgeCompleted(attempt);
    return { digest: hash(taskId), bytes: 0 };
  }
}
