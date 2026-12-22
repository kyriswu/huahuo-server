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
SELECT 'shared_chat_dependency_constraint', EXISTS (
  SELECT 1 FROM pg_constraint WHERE conrelid='public.chat_turns'::regclass
    AND conname='chat_turns_agent_request_check' AND convalidated
    AND position('input_type' IN pg_get_constraintdef(oid))>0
    AND position('cardinality(attachment_task_ids) = 1' IN pg_get_constraintdef(oid))>0
)
UNION ALL
SELECT 'no_business_foreign_keys', NOT EXISTS (
  SELECT 1 FROM pg_constraint WHERE contype='f' AND connamespace='public'::regnamespace
);
