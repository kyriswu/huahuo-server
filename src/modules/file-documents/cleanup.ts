import type pg from 'pg';
import type { AppConfig } from '../../config/config.js';
import { transaction } from '../identity/store.js';
import { fileDocumentStore, type FileDocument } from './repository.js';

// Keep resource parses available for any surviving original. Asset references
// include soft-deleted assets so normal restoration can read the same revision.
const unreferenced=`NOT EXISTS(SELECT 1 FROM resources r WHERE r.user_id=d.user_id AND r.resource_id=d.resource_id)
  AND NOT EXISTS(SELECT 1 FROM content_asset_parts p WHERE p.file_document_id=d.id OR p.pending_file_document_id=d.id)
  AND NOT EXISTS(SELECT 1 FROM chat_attachment_contents c WHERE c.file_document_id=d.id)
  AND (d.receipt_until IS NULL OR d.receipt_until<=now())`;

export async function cleanUnreferencedFileDocuments(pool:pg.Pool,config:AppConfig,limit=16) {
  if (!config.manticore) return;
  const candidates=(await pool.query<{id:string}>(`SELECT d.id FROM file_documents d WHERE ${unreferenced}
    ORDER BY d.updated_at,d.id LIMIT $1`,[limit])).rows;
  for (const candidate of candidates) {
    await transaction(pool,async tx=>{
      // The same identity lock protects reuse of an earlier private edit.
      await tx.query('SELECT pg_advisory_xact_lock(hashtextextended($1,0))',['file-document:'+candidate.id]);
      const locked=await tx.query<FileDocument>('SELECT * FROM file_documents WHERE id=$1 FOR UPDATE SKIP LOCKED',[candidate.id]);
      if (!locked.rowCount) return;
      const valid=await tx.query(`SELECT 1 FROM file_documents d WHERE d.id=$1 AND ${unreferenced}`,[candidate.id]);
      if (!valid.rowCount) return;
      await fileDocumentStore(config).remove(locked.rows[0]!);
      await tx.query('DELETE FROM file_documents WHERE id=$1',[candidate.id]);
    });
  }
}
