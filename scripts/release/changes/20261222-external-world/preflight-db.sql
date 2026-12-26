SELECT 'world_collection_disabled' AS check_name,
  EXISTS (SELECT 1 FROM public.collection_config WHERE singleton AND NOT enabled) AS ok
UNION ALL
SELECT 'world_tables_absent',
  to_regclass('public.world_sources') IS NULL AND to_regclass('public.world_ingest_items') IS NULL
  AND to_regclass('public.world_counters') IS NULL AND to_regclass('public.world_changes') IS NULL;
