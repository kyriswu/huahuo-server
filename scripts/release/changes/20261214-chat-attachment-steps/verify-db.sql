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
SELECT 'public_schema_no_foreign_keys', NOT EXISTS (
  SELECT 1 FROM pg_constraint WHERE connamespace='public'::regnamespace AND contype='f'
)
UNION ALL
SELECT 'recording_retry_reads_task_and_original_audio',
  has_column_privilege('huahuo_api', 'public.tasks', 'external_state', 'SELECT')
  AND has_table_privilege('huahuo_api', 'public.content_asset_resource_refs', 'SELECT')
  AND has_table_privilege('huahuo_api', 'public.resources', 'SELECT')
UNION ALL
SELECT 'scheduler_outbox_observation_access',
  has_column_privilege('huahuo_scheduler', 'public.task_outbox', 'status', 'SELECT')
  AND has_column_privilege('huahuo_scheduler', 'public.task_outbox', 'created_at', 'SELECT')
  AND has_column_privilege('huahuo_scheduler', 'public.task_outbox', 'available_at', 'SELECT')
  AND has_column_privilege('huahuo_scheduler', 'public.task_outbox', 'lease_until', 'SELECT')
UNION ALL
SELECT 'app_config_template_relations',
  EXISTS (SELECT 1 FROM pg_index WHERE indrelid='public.app_config_items'::regclass
    AND indexrelid=to_regclass('public.app_config_items_order') AND indisvalid AND indisready)
  AND EXISTS (SELECT 1 FROM pg_index WHERE indrelid='public.app_configs'::regclass
    AND indexrelid=to_regclass('public.app_configs_template') AND indisvalid AND indisready)
  AND has_column_privilege('huahuo_api','public.app_configs','access_scope','SELECT')
  AND has_table_privilege('huahuo_admin','public.app_config_templates','INSERT')
  AND has_table_privilege('huahuo_admin','public.app_config_items','UPDATE')
UNION ALL
SELECT 'removed_home_banners', to_regclass('public.home_banners') IS NULL;
