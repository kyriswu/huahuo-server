-- Widen the validated constraint to accept the new asset chunk size.
-- Old builds and workers use the stricter 500-character rule. No row changes.
ALTER TABLE public.kb_content_asset_hybrid_chunks
  DROP CONSTRAINT kb_content_asset_hybrid_chunks_char_count_check,
  ADD CONSTRAINT kb_content_asset_hybrid_chunks_char_count_check
    CHECK (char_count >= 1 AND char_count <= 800);
