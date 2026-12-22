WITH expected(col,typ) AS (VALUES ('summary','text'::regtype),('summary_message_at','timestamptz'::regtype))
SELECT 'chat_summary_columns' AS check_name, count(*)=2 AS ok
FROM expected e JOIN pg_attribute a ON a.attname=e.col AND a.atttypid=e.typ
WHERE a.attrelid='public.chat_conversations'::regclass AND NOT a.attisdropped AND NOT a.attnotnull
  AND has_column_privilege('huahuo_api',a.attrelid,a.attnum,'SELECT')
  AND has_column_privilege('huahuo_api',a.attrelid,a.attnum,'INSERT')
  AND has_column_privilege('huahuo_api',a.attrelid,a.attnum,'UPDATE')
UNION ALL SELECT 'chat_summary_check', EXISTS (
  SELECT 1 FROM pg_constraint WHERE conrelid='public.chat_conversations'::regclass
    AND conname='chat_conversations_summary_check' AND contype='c' AND convalidated
)
UNION ALL SELECT 'chat_history_index', EXISTS (
  SELECT 1 FROM pg_index WHERE indrelid='public.chat_conversations'::regclass
    AND indexrelid=to_regclass('public.chat_conversations_history') AND indisvalid
);
