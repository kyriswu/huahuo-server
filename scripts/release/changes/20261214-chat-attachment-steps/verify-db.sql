SELECT 'chat_attachment_questions' AS check_name, EXISTS (
  SELECT 1 FROM pg_constraint WHERE conrelid='public.chat_turns'::regclass
    AND conname='chat_turns_input_check' AND contype='c' AND convalidated
) AS ok
UNION ALL
SELECT 'chat_step_column', EXISTS (
  SELECT 1 FROM pg_attribute WHERE attrelid='public.chat_reply_chunks'::regclass
    AND attname='step' AND atttypid='jsonb'::regtype AND NOT attnotnull AND NOT attisdropped
)
UNION ALL
SELECT 'chat_step_permissions',
  has_column_privilege('huahuo_api','public.chat_reply_chunks','step','SELECT')
  AND has_column_privilege('huahuo_worker','public.chat_reply_chunks','step','INSERT')
UNION ALL
SELECT 'chat_indexes', to_regclass('public.chat_turn_resources') IS NOT NULL
  AND to_regclass('public.chat_conversations_history') IS NOT NULL
  AND EXISTS (SELECT 1 FROM pg_index WHERE indrelid='public.chat_reply_chunks'::regclass AND indisprimary AND indisvalid)
UNION ALL
SELECT 'system_tag_dictionary', to_regclass('public.system_tags_parent_order_idx') IS NOT NULL
  AND has_table_privilege('huahuo_admin','public.system_tags','SELECT')
  AND has_table_privilege('huahuo_admin','public.system_tags','INSERT')
  AND has_table_privilege('huahuo_admin','public.system_tags','DELETE')
  AND has_column_privilege('huahuo_admin','public.system_tags','enabled','UPDATE')
  AND NOT has_column_privilege('huahuo_admin','public.system_tags','code','UPDATE')
  AND NOT has_column_privilege('huahuo_admin','public.system_tags','parent_id','UPDATE')
  AND NOT has_table_privilege('huahuo_api','public.system_tags','SELECT,INSERT,UPDATE,DELETE')
  AND EXISTS (SELECT 1 FROM pg_index WHERE indrelid='public.system_tags'::regclass
    AND indisunique AND indnullsnotdistinct AND indisvalid)
UNION ALL
SELECT 'collection_config', to_regclass('public.collection_topics_tag_idx') IS NOT NULL
  AND to_regclass('public.collection_schedule') IS NULL
  AND has_table_privilege('huahuo_admin','public.collection_config','SELECT')
  AND has_column_privilege('huahuo_admin','public.collection_config','daily_minutes','UPDATE')
  AND has_column_privilege('huahuo_admin','public.collection_config','platforms','UPDATE')
  AND has_column_privilege('huahuo_admin','public.collection_config','updated_by','UPDATE')
  AND has_column_privilege('huahuo_admin','public.collection_config','updated_at','UPDATE')
  AND NOT has_table_privilege('huahuo_admin','public.collection_config','INSERT,DELETE')
  AND NOT has_table_privilege('huahuo_api','public.collection_config','SELECT,INSERT,UPDATE,DELETE')
  AND NOT has_table_privilege('huahuo_worker','public.collection_config','SELECT,INSERT,UPDATE,DELETE')
  AND NOT has_table_privilege('huahuo_scheduler','public.collection_config','SELECT,INSERT,UPDATE,DELETE')
  AND has_column_privilege('huahuo_admin','public.collection_topics','item_count','UPDATE')
  AND NOT has_table_privilege('huahuo_api','public.collection_topics','SELECT,INSERT,UPDATE,DELETE')
UNION ALL
SELECT 'removed_collection_platforms' AS check_name, to_regclass('public."collection_platforms"') IS NULL AS ok
UNION ALL
SELECT 'collection_bilibili_policy', (
  SELECT count(*) = 2 FROM pg_constraint
  WHERE (conrelid, conname) IN (
    ('public.collection_config'::regclass, 'collection_config_platforms_check'),
    ('public.collection_topics'::regclass, 'collection_topics_platform_check')
  ) AND convalidated AND pg_get_constraintdef(oid) LIKE '%bilibili%'
    AND pg_get_constraintdef(oid) NOT LIKE '%wechat%'
)
UNION ALL
SELECT 'world_ingest_schema', (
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
)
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
