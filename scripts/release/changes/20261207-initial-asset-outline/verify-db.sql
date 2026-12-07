SELECT 'initial_outline_opt_in' AS check_name, EXISTS (
  SELECT 1 FROM pg_attribute a JOIN pg_attrdef d ON d.adrelid=a.attrelid AND d.adnum=a.attnum
  WHERE a.attrelid='public.content_assets'::regclass AND a.attname='initial_outline_pending'
    AND a.atttypid='boolean'::regtype AND a.attnotnull AND pg_get_expr(d.adbin,d.adrelid)='false'
) AS ok
UNION ALL
SELECT 'initial_outline_account_tasks', EXISTS (
  SELECT 1 FROM pg_constraint WHERE conrelid='public.tasks'::regclass AND conname='tasks_check'
    AND pg_get_constraintdef(oid) LIKE '%content-asset.initial-outline%'
    AND pg_get_constraintdef(oid) LIKE '%content-asset.extract-original%'
);
