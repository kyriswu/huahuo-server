SELECT 'docling_image_read_sources' AS check_name,
  has_table_privilege('huahuo_api', 'public.rag_ingestion_versions', 'SELECT')
  AND has_table_privilege('huahuo_api', 'public.rag_document_assets', 'SELECT')
  AND has_table_privilege('huahuo_api', 'public.text_ingestion_jobs', 'SELECT')
  AND has_table_privilege('huahuo_api', 'public.workspaces', 'SELECT')
  AND has_column_privilege('huahuo_api', 'public.tasks', 'external_reference', 'SELECT')
  AND has_column_privilege('huahuo_api', 'public.task_inputs', 'body', 'SELECT') AS ok;
