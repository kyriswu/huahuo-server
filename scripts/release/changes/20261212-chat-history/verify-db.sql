SELECT 'funasr_gpu_recovered_at' AS check_name, EXISTS (
  SELECT 1 FROM pg_attribute WHERE attrelid='public.funasr_jobs'::regclass
    AND attname='gpu_recovered_at' AND atttypid='timestamptz'::regtype AND NOT attnotnull AND NOT attisdropped
) AS ok
UNION ALL
SELECT 'funasr_gpu_recovery_roles',
  has_column_privilege('huahuo_api','public.funasr_jobs','gpu_recovered_at','SELECT')
  AND has_column_privilege('huahuo_worker','public.funasr_jobs','gpu_recovered_at','SELECT')
  AND has_column_privilege('huahuo_worker','public.funasr_jobs','gpu_recovered_at','UPDATE')
UNION ALL
SELECT 'chat_history_schema',
  to_regclass('public.chat_conversations_history') IS NOT NULL
  AND to_regclass('public.chat_conversation_cleanup_due') IS NOT NULL
  AND to_regclass('public.chat_conversation_receipt_expiry') IS NOT NULL
  AND to_regclass('public.chat_turn_resources') IS NOT NULL
  AND EXISTS (SELECT 1 FROM pg_attribute WHERE attrelid='public.chat_conversations'::regclass AND attname='agent_inflight' AND NOT attisdropped)
UNION ALL
SELECT 'chat_api_permissions',
  has_table_privilege('huahuo_api','public.chat_conversations','UPDATE')
  AND has_table_privilege('huahuo_api','public.chat_turns','INSERT')
  AND has_table_privilege('huahuo_api','public.chat_conversation_deletions','INSERT')
UNION ALL
SELECT 'chat_worker_permissions',
  has_table_privilege('huahuo_worker','public.chat_conversations','DELETE')
  AND has_table_privilege('huahuo_worker','public.chat_turns','DELETE')
  AND has_table_privilege('huahuo_worker','public.chat_reply_chunks','DELETE')
  AND has_column_privilege('huahuo_worker','public.chat_conversation_deletions','cleanup_after','UPDATE')
  AND has_table_privilege('huahuo_worker','public.resource_refs','DELETE')
  AND has_table_privilege('huahuo_worker','public.storage_jobs','INSERT')
UNION ALL
SELECT 'chat_scheduler_read',has_column_privilege('huahuo_scheduler','public.chat_conversation_deletions','cleanup_after','SELECT')
UNION ALL
SELECT 'public_schema_no_foreign_keys',NOT EXISTS (SELECT 1 FROM pg_constraint WHERE contype='f' AND connamespace='public'::regnamespace);
