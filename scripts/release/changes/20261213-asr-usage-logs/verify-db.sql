SELECT 'voiceprint_dispatch_indexes' AS check_name, count(*) = 3 AS ok
FROM pg_index
WHERE indisvalid AND indisready AND indexrelid IN (
  'public.tasks_voiceprint_active'::regclass,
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
  SELECT 1 FROM public.voiceprint_dispatch WHERE id
)
UNION ALL
SELECT 'no_business_foreign_keys', NOT EXISTS (
  SELECT 1 FROM pg_constraint WHERE contype = 'f' AND connamespace = 'public'::regnamespace
)
UNION ALL
SELECT 'asr_log_indexes' AS check_name, count(*)=6 AS ok
FROM pg_index WHERE indisvalid AND indisready AND indexrelid IN (
  'public.asr_transcription_logs_finished'::regclass,
  'public.asr_transcription_logs_user_finished'::regclass,
  'public.asr_transcription_logs_resource_finished'::regclass,
  'public.asr_transcription_logs_source_finished'::regclass,
  'public.asr_transcription_logs_allocation_delivered'::regclass,
  'public.funasr_allocations_pod_ready'::regclass
)
UNION ALL
SELECT 'asr_log_admin_permissions', current_user<>'huahuo_admin' OR (
  has_table_privilege(current_user,'public.asr_transcription_logs','SELECT')
  AND NOT has_table_privilege(current_user,'public.asr_transcription_logs','INSERT')
  AND NOT has_any_column_privilege(current_user,'public.asr_transcription_logs','UPDATE')
)
UNION ALL
SELECT 'asr_log_writer_permissions', current_user NOT IN ('huahuo_api','huahuo_worker','huahuo_scheduler')
  OR has_table_privilege(current_user,'public.asr_transcription_logs','INSERT');
