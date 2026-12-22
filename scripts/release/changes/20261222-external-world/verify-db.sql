-- All runtime roles execute this statement. Inspect grants without opening business rows.
SELECT 'world_ingest_schema' AS check_name, (
  SELECT count(*) = 4 FROM pg_index WHERE indisprimary AND indisvalid
    AND indrelid IN ('public.world_sources'::regclass, 'public.world_ingest_items'::regclass,
      'public.world_counters'::regclass, 'public.world_changes'::regclass)
) AND (
  SELECT count(*) = 5 FROM pg_index WHERE indisvalid AND indisready AND indexrelid IN (
    'public.world_sources_due'::regclass, 'public.world_ingest_ready'::regclass, 'public.world_ingest_source'::regclass,
    'public.world_ingest_items_platform_platform_item_id_key'::regclass, 'public.world_changes_article_id_event_kind_key'::regclass)
) AND EXISTS (
  SELECT 1 FROM pg_sequence WHERE seqrelid='public.world_ingest_items_article_id_seq'::regclass
    AND seqmax=4503599627370495 AND NOT seqcycle
) AS ok
UNION ALL
SELECT 'world_runtime_grants',
  has_column_privilege('huahuo_scheduler','public.collection_config','platforms','SELECT')
  AND has_column_privilege('huahuo_worker','public.system_tags','enabled','SELECT')
  AND has_table_privilege('huahuo_scheduler','public.world_sources','INSERT')
  AND has_column_privilege('huahuo_scheduler','public.world_ingest_items','due_at','SELECT')
  AND has_column_privilege('huahuo_scheduler','public.world_ingest_items','source_keys','SELECT')
  AND NOT has_column_privilege('huahuo_scheduler','public.world_ingest_items','pending_plan','SELECT')
  AND has_column_privilege('huahuo_worker','public.world_sources','scan_state','UPDATE')
  AND has_column_privilege('huahuo_worker','public.world_ingest_items','platform_item_id','INSERT')
  AND has_column_privilege('huahuo_worker','public.world_ingest_items','source_keys','INSERT')
  AND has_column_privilege('huahuo_worker','public.world_ingest_items','source_keys','UPDATE')
  AND NOT has_column_privilege('huahuo_worker','public.world_ingest_items','source_key','UPDATE')
  AND has_column_privilege('huahuo_worker','public.world_ingest_items','pending_plan','UPDATE')
  AND has_column_privilege('huahuo_worker','public.world_counters','last_value','UPDATE')
  AND has_table_privilege('huahuo_worker','public.world_changes','INSERT')
  AND NOT has_any_column_privilege('huahuo_worker','public.world_changes','UPDATE')
  AND NOT has_table_privilege('huahuo_worker','public.world_changes','DELETE')
  AND has_table_privilege('huahuo_api','public.world_changes','SELECT')
  AND NOT has_any_column_privilege('huahuo_api','public.world_changes','INSERT,UPDATE')
  AND NOT has_table_privilege('huahuo_api','public.world_changes','DELETE')
  AND NOT has_any_column_privilege('huahuo_api','public.world_ingest_items','SELECT,INSERT,UPDATE')
  AND NOT has_any_column_privilege('huahuo_admin','public.world_ingest_items','SELECT,INSERT,UPDATE')
UNION ALL
SELECT 'public_schema_no_foreign_keys', NOT EXISTS (
  SELECT 1 FROM pg_constraint WHERE connamespace='public'::regnamespace AND contype='f'
);
