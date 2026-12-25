SELECT 'legacy_import_work_drained' AS check_name, NOT EXISTS (
  SELECT 1 FROM public.tasks
  WHERE kind IN ('rag.document-ingest','rag.toc-refresh','rag.document-cleanup','text.ingest','chat.prepare-attachment')
    AND state NOT IN ('succeeded','failed','cancelled')
) AS ok
UNION ALL
SELECT 'shared_file_metadata_readable',
  has_table_privilege('public.file_documents','SELECT')
UNION ALL
SELECT 'asset_index_readable',
  has_table_privilege('public.kb_content_asset_hybrid_builds','SELECT')
UNION ALL
SELECT 'no_business_foreign_keys', NOT EXISTS (
  SELECT 1 FROM pg_constraint WHERE contype='f' AND connamespace='public'::regnamespace
);
