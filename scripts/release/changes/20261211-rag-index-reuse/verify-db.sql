SELECT 'rag_asset_raw_body'::text AS check_name,
  EXISTS (
    SELECT 1 FROM pg_attribute
    WHERE attrelid = to_regclass('public.content_asset_parts')
      AND attname = 'content_markdown' AND atttypid = 'text'::regtype AND NOT attisdropped
  ) AS ok
UNION ALL
SELECT 'rag_asset_build_identity',
  EXISTS (
    SELECT 1 FROM pg_constraint
    WHERE conrelid = to_regclass('public.kb_content_asset_hybrid_builds')
      AND conname = 'kb_content_asset_hybrid_builds_source_config_key'
      AND contype = 'u' AND convalidated
  )
UNION ALL
SELECT 'rag_asset_index_lookup', count(*) = 2
FROM pg_index
WHERE indexrelid IN (
  to_regclass('public.kb_content_asset_hybrid_builds_published'),
  to_regclass('public.kb_content_asset_hybrid_chunks_point')
) AND indisready AND indisvalid;
