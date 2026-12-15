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
SELECT 'positioning_single_report', NOT EXISTS (
  SELECT 1 FROM pg_attribute WHERE attrelid='public.basic_positioning_analyses'::regclass
    AND attname IN ('result','is_active') AND NOT attisdropped
) AND EXISTS (
  SELECT 1 FROM pg_constraint WHERE conrelid='public.user_digital_twins'::regclass
    AND conname='twin_basic_positioning_complete' AND convalidated
) AND EXISTS (
  SELECT 1 FROM pg_index WHERE indrelid='public.user_digital_twins'::regclass AND indisprimary AND indisvalid
)
UNION ALL
SELECT 'positioning_twin_permissions',
  has_column_privilege('huahuo_worker','public.user_digital_twins','basic_positioning_version','SELECT')
  AND has_column_privilege('huahuo_worker','public.user_digital_twins','basic_positioning_profile','INSERT')
  AND has_column_privilege('huahuo_worker','public.user_digital_twins','basic_positioning_markdown','UPDATE')
  AND has_column_privilege('huahuo_api','public.user_digital_twins','basic_positioning_profile','SELECT')
  AND has_column_privilege('huahuo_api','public.user_digital_twins','deep_positioning_markdown','INSERT')
  AND CASE WHEN current_user='huahuo_normal' THEN
    has_column_privilege(current_user,'public.user_digital_twins','basic_positioning_profile','UPDATE')
    AND has_column_privilege(current_user,'public.user_digital_twins','basic_positioning_profile','INSERT')
    AND has_column_privilege(current_user,'public.user_digital_twins','basic_positioning_profile','SELECT')
  ELSE true END;
