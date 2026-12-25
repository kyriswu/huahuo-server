SELECT 'world_schedule_index' AS check_name, EXISTS (
  SELECT 1 FROM pg_index WHERE indexrelid='public.world_sources_due'::regclass
    AND indrelid='public.world_sources'::regclass AND indisvalid AND indisready
) AS ok
UNION ALL
SELECT 'collection_refresh_stamp',
  has_column_privilege('huahuo_admin','public.collection_config','updated_at','UPDATE')
  AND has_table_privilege('huahuo_admin','public.collection_topics','SELECT')
  AND has_column_privilege('huahuo_scheduler','public.collection_config','updated_at','SELECT')
  AND has_column_privilege('huahuo_scheduler','public.world_sources','next_run_at','SELECT')
  AND has_column_privilege('huahuo_worker','public.world_ingest_items','platform_item_id','SELECT')
UNION ALL
SELECT 'collection_runtime_access',
  CASE WHEN current_user IN ('huahuo_admin','huahuo_normal') THEN
    has_column_privilege('public.collection_config','updated_at','UPDATE')
    AND has_table_privilege('public.collection_topics','SELECT')
  ELSE true END
  AND CASE WHEN current_user IN ('huahuo_scheduler','huahuo_normal') THEN
    has_column_privilege('public.collection_config','updated_at','SELECT')
    AND has_column_privilege('public.world_sources','next_run_at','SELECT')
  ELSE true END;
