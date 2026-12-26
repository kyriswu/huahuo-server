WITH expected_columns(relation_name, column_name, column_type, required) AS (
  VALUES
    ('public.chat_attachment_contents', 'user_id', 'uuid', true),
    ('public.chat_attachment_contents', 'resource_id', 'uuid', true),
    ('public.chat_attachment_contents', 'task_id', 'uuid', true),
    ('public.chat_attachment_contents', 'object_version', 'text', true),
    ('public.chat_attachment_contents', 'content_text', 'text', false),
    ('public.chat_attachment_contents', 'page_count', 'integer', false),
    ('public.funasr_jobs', 'chat_media_kind', 'text', false),
    ('public.funasr_jobs', 'chat_audio_identity', 'text', false),
    ('public.funasr_jobs', 'chat_audio_version', 'text', false),
    ('public.funasr_jobs', 'chat_audio_bytes', 'bigint', false),
    ('public.funasr_jobs', 'chat_audio_ready_at', 'timestamptz', false)
)
SELECT 'chat_attachment_columns' AS check_name, NOT EXISTS (
  SELECT 1 FROM expected_columns e WHERE NOT EXISTS (
    SELECT 1 FROM pg_attribute a WHERE a.attrelid = to_regclass(e.relation_name)
    AND a.attname = e.column_name AND a.atttypid = to_regtype(e.column_type)
    AND a.attnotnull = e.required AND NOT a.attisdropped
  )
) AS ok
UNION ALL
SELECT 'chat_attachment_keys_and_pages',
  EXISTS (SELECT 1 FROM pg_constraint WHERE conrelid = to_regclass('public.chat_attachment_contents')
    AND contype = 'p' AND pg_get_constraintdef(oid) = 'PRIMARY KEY (user_id, resource_id)')
  AND EXISTS (SELECT 1 FROM pg_constraint WHERE conrelid = to_regclass('public.chat_attachment_contents')
    AND contype = 'u' AND pg_get_constraintdef(oid) = 'UNIQUE (task_id)')
  AND EXISTS (SELECT 1 FROM pg_constraint WHERE conrelid = to_regclass('public.chat_attachment_contents')
    AND contype = 'c' AND convalidated AND position('page_count > 0' IN pg_get_constraintdef(oid)) > 0)
UNION ALL
SELECT 'chat_attachment_runtime_permissions',
  NOT EXISTS (SELECT 1 FROM (VALUES
    ('huahuo_api', 'SELECT'), ('huahuo_api', 'INSERT'), ('huahuo_api', 'UPDATE'),
    ('huahuo_worker', 'SELECT'), ('huahuo_worker', 'UPDATE'), ('huahuo_worker', 'DELETE')
  ) AS grants(role_name, action)
  WHERE NOT has_table_privilege(grants.role_name, 'public.chat_attachment_contents', grants.action))
  AND has_column_privilege('huahuo_scheduler', 'public.resource_refs', 'ref_kind', 'SELECT')
  AND has_column_privilege('huahuo_scheduler', 'public.resource_refs', 'created_at', 'SELECT')
UNION ALL
SELECT 'chat_attachment_cleanup_indexes', (
  SELECT count(*) = 2 FROM pg_index
  WHERE indexrelid IN (to_regclass('public.resource_refs_expired_chat_drafts'),
    to_regclass('public.funasr_jobs_chat_audio_cleanup'))
  AND indisvalid AND indisready
)
UNION ALL
SELECT 'chat_attachment_task_and_transcription',
  EXISTS (SELECT 1 FROM pg_constraint WHERE conrelid = to_regclass('public.tasks')
    AND conname = 'tasks_check' AND convalidated
    AND position('chat.prepare-attachment' IN pg_get_constraintdef(oid)) > 0)
  AND EXISTS (SELECT 1 FROM pg_constraint WHERE conrelid = to_regclass('public.funasr_jobs')
    AND conname = 'funasr_jobs_input_owner' AND convalidated
    AND position('chat_media_kind' IN pg_get_constraintdef(oid)) > 0);
