SELECT 'shared_file_metadata_not_created' AS check_name,
  to_regclass('public.file_documents') IS NULL
  AND NOT EXISTS (SELECT 1 FROM pg_attribute
    WHERE attrelid IN ('public.content_asset_parts'::regclass, 'public.chat_attachment_contents'::regclass)
      AND attname IN ('file_document_id','pending_file_document_id') AND NOT attisdropped) AS ok
UNION ALL
SELECT 'legacy_file_parsing_drained',
  NOT EXISTS (
    SELECT 1 FROM public.tasks WHERE kind IN ('content-asset.extract-original','chat.prepare-attachment')
      AND state NOT IN ('succeeded','failed','cancelled')
  );
