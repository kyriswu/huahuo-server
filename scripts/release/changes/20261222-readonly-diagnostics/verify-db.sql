WITH expected(relation,column_name) AS (VALUES
  ('client_logs','object_version'),('client_logs','expires_at'),('client_logs','user_id'),
  ('resources','object_version'),('resources','status'),('resources','user_id'),
  ('content_assets','user_id'),('content_asset_resource_refs','resource_id'),
  ('tasks','trace_id'),('tasks','user_id'),('tasks','state'),
  ('funasr_jobs','gpu_accepted_at'),('asr_transcription_logs','finished_at'),
  ('file_documents','task_id'),('file_documents','object_version'),
  ('content_asset_parts','file_document_id'),('content_asset_parts','pending_file_document_id'),
  ('admin_document_asset_parse_files','task_id'),('rag_ingestion_versions','task_id')
)
SELECT 'diagnostic_query_columns' AS check_name, NOT EXISTS (
  SELECT 1 FROM expected e WHERE NOT EXISTS (
    SELECT 1 FROM pg_attribute a
    WHERE a.attrelid=to_regclass('public.'||e.relation) AND a.attname=e.column_name AND a.attnum>0 AND NOT a.attisdropped
  )
) AS ok;
