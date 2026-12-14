SELECT 'rag_file_version_baseline' AS check_name,
  EXISTS (
    SELECT 1 FROM pg_constraint
    WHERE conrelid = to_regclass('public.rag_ingestion_versions')
      AND conname = 'rag_ingestion_versions_user_id_idempotency_key_key'
      AND contype = 'u'
  )
  AND NOT EXISTS (
    SELECT 1 FROM pg_attribute
    WHERE attrelid = to_regclass('public.rag_ingestion_versions')
      AND attname IN ('source_key', 'source_version') AND NOT attisdropped
  ) AS ok
UNION ALL
SELECT 'asset_empty_plan_baseline',
  to_regclass('public.kb_content_asset_hybrid_builds') IS NOT NULL
  AND NOT EXISTS (
    SELECT 1 FROM pg_attribute
    WHERE attrelid = to_regclass('public.kb_content_asset_hybrid_builds')
      AND attname = 'empty_plan_reason' AND NOT attisdropped
  );
