SELECT 'published_build_implies_ready' AS check_name, count(*) = 2 AS ok
FROM pg_constraint
WHERE (conrelid, conname) IN (
  ('public.kb_content_asset_hybrid_builds'::regclass, 'kb_content_asset_hybrid_builds_published_status_check'),
  ('public.kb_document_keyword_builds'::regclass, 'kb_document_keyword_builds_check')
) AND contype = 'c' AND convalidated
UNION ALL
SELECT 'rag_lookup_indexes', count(*) = 3 FROM pg_index
WHERE indexrelid IN (
  to_regclass('public.resource_refs_owner'),
  to_regclass('public.kb_content_asset_hybrid_chunks_point'),
  to_regclass('public.kb_document_keyword_chunks_point')
) AND indisvalid AND indisready;
