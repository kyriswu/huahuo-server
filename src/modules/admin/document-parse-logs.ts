import type { FastifyInstance } from 'fastify';
import type pg from 'pg';
import { DocumentParseLogList, DocumentParseLogQuery, type DocumentParseLog } from '../../contracts/document-parse-logs.js';
import { ErrorSchema, success } from '../../contracts/envelope.js';
import { Envelope } from '../identity/schemas.js';
import type { AdminRouteGuard } from './routes.js';

export function registerDocumentParseLogAdminRoute(app: FastifyInstance, pool: pg.Pool, auth: AdminRouteGuard['auth']) {
  app.get<{Querystring: DocumentParseLogQuery}>('/admin/api/v1/document-parser/logs', {
    preHandler: auth,
    schema: {
      querystring: DocumentParseLogQuery,
      response: { 200: Envelope(DocumentParseLogList), 400: ErrorSchema, 401: ErrorSchema, 403: ErrorSchema },
    },
  }, async (req, reply) => {
    reply.header('Cache-Control', 'no-store');
    const { rows } = await pool.query<DocumentParseLog>(`
      SELECT t.id AS "taskId", coalesce(file.file_name, rag.source_file_name) AS "fileName",
        t.created_at AS "createdAt", t.error_code AS "errorCode",
        CASE
          WHEN t.state IN ('succeeded','failed','cancelled') THEN t.state
          WHEN t.state='cancel_requested' THEN 'cancelling'
          WHEN t.state='retry_scheduled' THEN 'queued'
          WHEN assignment.started OR rag.current_stage IN ('PARSED','SEGMENTING') THEN 'processing'
          ELSE 'queued'
        END AS state
      FROM tasks t
      LEFT JOIN admin_document_asset_parse_files file ON file.task_id=t.id AND file.user_id=t.user_id
        AND t.kind='content-asset.extract-original'
      LEFT JOIN rag_ingestion_versions rag ON rag.task_id=t.id AND rag.user_id=t.user_id
        AND rag.workspace_id=t.workspace_id AND t.kind='rag.document-ingest'
      LEFT JOIN processing_node_assignments assignment ON assignment.request_id=
        CASE WHEN t.external_reference IS JSON OBJECT THEN t.external_reference::json->>'requestId' END
      WHERE t.user_id=$1 AND t.kind IN ('content-asset.extract-original','rag.document-ingest')
        AND (file.task_id IS NOT NULL OR t.kind='rag.document-ingest')
      ORDER BY t.created_at DESC, t.id DESC
      LIMIT 50`, [req.query.userId]);
    return success({ items: rows }, req.id);
  });
}
