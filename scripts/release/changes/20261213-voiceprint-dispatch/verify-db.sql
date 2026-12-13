SELECT 'voiceprint_dispatch_indexes' AS check_name, count(*) = 2 AS ok
FROM pg_index
WHERE indisvalid AND indisready AND indexrelid IN (
  'public.tasks_voiceprint_ready'::regclass,
  'public.tasks_voiceprint_match_source'::regclass
)
UNION ALL
SELECT 'voiceprint_match_progress', EXISTS (
  SELECT 1 FROM pg_attribute
  WHERE attrelid = 'public.funasr_jobs'::regclass AND attname = 'voiceprint_match_offset'
    AND attnotnull AND NOT attisdropped
)
UNION ALL
SELECT 'voiceprint_dispatch_worker_permissions', CASE WHEN current_user = 'huahuo_worker' THEN
  has_table_privilege(current_user, 'public.voiceprint_dispatch', 'SELECT')
  AND has_table_privilege(current_user, 'public.voiceprint_dispatch', 'UPDATE')
  ELSE true END
UNION ALL
SELECT 'voiceprint_dispatch_cursor', EXISTS (
  SELECT 1 FROM pg_constraint
  WHERE conrelid = 'public.voiceprint_dispatch'::regclass AND contype = 'p' AND convalidated
)
UNION ALL
SELECT 'no_business_foreign_keys', NOT EXISTS (
  SELECT 1 FROM pg_constraint WHERE contype = 'f' AND connamespace = 'public'::regnamespace
);
