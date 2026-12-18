import type pg from 'pg';
import type { AppConfig } from '../../config/config.js';
import type { IdempotencyCodec } from '../../lib/idempotency.js';
import { DomainError } from '../identity/store.js';
import { fullFileBody, readyFileDocument } from './repository.js';

interface PartDto { partRevisionId: string; contentMarkdown: string; contentSha256: string }
interface AssetDto {
  contentAssetId: string;
  parts: Record<string, PartDto>;
}
type Stored<T> = T & { fileDocumentReceipt?: string };

/** Idempotency preserves the original completed revision without copying its full
 * file text into api_idempotency. Keep the referenced document until the receipt expires. */
export function fileAssetReceiptCodec<T extends AssetDto>(tx: pg.PoolClient, config: AppConfig, userId: string): IdempotencyCodec<T> {
  return {
    async encode(value) {
      const raw = value.parts.raw;
      if (!raw) return value;
      const {rows:[row]} = await tx.query<{file_document_id:string|null}>(`SELECT p.file_document_id
        FROM content_asset_parts p JOIN content_assets a ON a.content_asset_id=p.content_asset_id
        WHERE p.content_asset_id=$1 AND a.user_id=$2 AND p.part='raw' AND p.part_revision_id=$3`,
        [value.contentAssetId,userId,raw.partRevisionId]);
      if (!row?.file_document_id) return value;
      await tx.query(`UPDATE file_documents SET receipt_until=greatest(receipt_until,now()+interval '24 hours')
        WHERE id=$1 AND user_id=$2`,[row.file_document_id,userId]);
      return {...value,fileDocumentReceipt:row.file_document_id,parts:{...value.parts,raw:{...raw,contentMarkdown:''}}};
    },
    async decode(value) {
      const stored = value as Stored<T>;
      if (!stored.fileDocumentReceipt) return stored;
      const {fileDocumentReceipt} = stored;
      const result={...stored};
      delete result.fileDocumentReceipt;
      const raw = result.parts.raw;
      const document = await readyFileDocument(tx,userId,fileDocumentReceipt);
      if (!raw || raw.contentSha256 !== document.content_sha256) throw new DomainError(503,'FILE_DOCUMENT_BODY_CHANGED');
      result.parts={...result.parts,raw:{...raw,contentMarkdown:await fullFileBody(config,document)}};
      return result;
    },
  };
}
