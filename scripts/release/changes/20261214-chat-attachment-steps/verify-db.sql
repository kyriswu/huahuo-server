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
  AND NOT has_table_privilege('huahuo_admin','public.system_tags','UPDATE,DELETE')
  AND NOT has_table_privilege('huahuo_api','public.system_tags','SELECT,INSERT,UPDATE,DELETE')
  AND EXISTS (SELECT 1 FROM pg_index WHERE indrelid='public.system_tags'::regclass
    AND indisunique AND indnullsnotdistinct AND indisvalid)
UNION ALL
SELECT 'public_schema_no_foreign_keys', NOT EXISTS (
  SELECT 1 FROM pg_constraint WHERE connamespace='public'::regnamespace AND contype='f'
);
