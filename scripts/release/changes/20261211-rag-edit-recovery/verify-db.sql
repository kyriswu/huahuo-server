SELECT 'rag_asset_chunk_token_budget'::text AS check_name,
  EXISTS (
    SELECT 1 FROM pg_constraint
    WHERE conrelid = to_regclass('public.kb_content_asset_hybrid_chunks')
      AND conname = 'kb_content_asset_hybrid_chunks_token_count_check'
      AND contype = 'c' AND convalidated
  ) AS ok;
