SELECT 'world_collection_paused' AS check_name,
  EXISTS (SELECT 1 FROM public.collection_config WHERE singleton AND NOT enabled)
  AND NOT EXISTS (SELECT 1 FROM public.collection_topics) AS ok
UNION ALL
SELECT 'world_sources_drained',
  NOT EXISTS (SELECT 1 FROM public.world_sources WHERE enabled OR lease_until > now())
  AND NOT EXISTS (SELECT 1 FROM public.world_ingest_items WHERE next_action NOT IN ('idle','blocked'));
