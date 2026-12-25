SELECT 'asset_hybrid_chunks_char_count_800' AS check_name, EXISTS (
  SELECT 1 FROM pg_constraint
  WHERE conrelid='public.kb_content_asset_hybrid_chunks'::regclass
    AND conname='kb_content_asset_hybrid_chunks_char_count_check' AND contype='c' AND convalidated
    AND pg_get_expr(conbin,conrelid)='((char_count >= 1) AND (char_count <= 800))'
) AS ok
UNION ALL
SELECT 'rag_source_and_title_readable',
  has_table_privilege('public.content_assets','SELECT')
  AND has_table_privilege('public.kb_content_asset_hybrid_builds','SELECT')
  AND has_table_privilege('public.kb_document_keyword_builds','SELECT')
UNION ALL
SELECT 'no_business_foreign_keys', NOT EXISTS (
  SELECT 1 FROM pg_constraint WHERE contype='f' AND connamespace='public'::regnamespace
);
