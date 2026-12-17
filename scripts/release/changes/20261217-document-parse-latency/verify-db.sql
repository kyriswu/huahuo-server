SELECT 'document_source_and_version_fields' AS check_name,
  NOT EXISTS (
    SELECT 1 FROM (VALUES ('resources','object_version'), ('resources','storage_bucket'),
      ('rag_ingestion_versions','source_object_key'), ('rag_ingestion_versions','processing_snapshot')) AS required(table_name,column_name)
    WHERE NOT EXISTS (
      SELECT 1 FROM pg_attribute
      WHERE attrelid=to_regclass('public.' || required.table_name)
        AND attname=required.column_name AND attnum>0 AND NOT attisdropped
    )
  ) AS ok
UNION ALL
SELECT 'document_task_admission_and_receipts',
  EXISTS (SELECT 1 FROM pg_attribute WHERE attrelid=to_regclass('public.tasks')
    AND attname='pending_document_node_id' AND atttypid='uuid'::regtype AND NOT attisdropped)
  AND to_regclass('public.processing_node_assignments') IS NOT NULL
  AND to_regclass('public.document_parse_callbacks') IS NOT NULL;
