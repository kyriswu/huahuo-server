SELECT 'title_task_kind' AS check_name, EXISTS (
  SELECT 1 FROM pg_constraint WHERE conrelid='public.tasks'::regclass AND conname='tasks_check'
    AND convalidated AND pg_get_constraintdef(oid) LIKE '%content-asset.generate-title%'
    AND pg_get_constraintdef(oid) LIKE '%chat.agent-reply%'
) AS ok
UNION ALL SELECT 'asset_title_unchanged', EXISTS (
  SELECT 1 FROM pg_attribute WHERE attrelid='public.content_assets'::regclass
    AND attname='title' AND atttypid='text'::regtype AND attnotnull AND NOT attisdropped
) AND NOT EXISTS (
  SELECT 1 FROM pg_attribute WHERE attrelid='public.content_assets'::regclass AND NOT attisdropped
    AND attname IN ('title_generation_context','title_generation_revision')
);
