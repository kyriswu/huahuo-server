SELECT 'chat_agent_turn_columns' AS check_name, NOT EXISTS (
  SELECT 1 FROM (VALUES ('agent_request','jsonb'),('attachment_task_ids','uuid[]'),('agent_claimed_at','timestamp with time zone')) AS e(col,kind)
  WHERE NOT EXISTS (SELECT 1 FROM pg_attribute a WHERE a.attrelid='public.chat_turns'::regclass
    AND a.attname=e.col AND a.atttypid=to_regtype(e.kind) AND NOT a.attisdropped)
) AS ok
UNION ALL
SELECT 'chat_attachment_dependencies', EXISTS (SELECT 1 FROM pg_index
  WHERE indexrelid='public.chat_turns_attachment_dependencies'::regclass AND indisvalid AND indisready)
UNION ALL
SELECT 'chat_agent_reply_task', EXISTS (SELECT 1 FROM pg_constraint
  WHERE conrelid='public.tasks'::regclass AND conname='tasks_check' AND convalidated
  AND position('chat.agent-reply' IN pg_get_constraintdef(oid))>0)
UNION ALL
SELECT 'chat_agent_turn_permissions',
  has_column_privilege('huahuo_api','public.chat_turns','agent_claimed_at','UPDATE')
  AND has_column_privilege('huahuo_scheduler','public.chat_turns','attachment_task_ids','SELECT')
  AND has_table_privilege('huahuo_worker','public.chat_turns','SELECT')
UNION ALL
SELECT 'no_business_foreign_keys', NOT EXISTS (SELECT 1 FROM pg_constraint c JOIN pg_namespace n ON c.connamespace=n.oid
  WHERE n.nspname='public' AND c.contype='f');
