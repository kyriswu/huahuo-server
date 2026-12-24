SELECT 'tianlai_error_columns' AS check_name, count(*) = 2 AS ok
FROM pg_attribute WHERE attrelid IN ('public.funasr_jobs'::regclass, 'public.asr_transcription_logs'::regclass)
  AND attname='tianlai_error_code' AND atttypid='text'::regtype AND NOT attisdropped AND NOT attnotnull
UNION ALL
SELECT 'asr_error_access',
  has_column_privilege('huahuo_worker','public.funasr_jobs','tianlai_error_code','UPDATE')
  AND has_column_privilege('huahuo_admin','public.asr_transcription_logs','tianlai_error_code','SELECT')
  AND NOT has_column_privilege('huahuo_admin','public.asr_transcription_logs','tianlai_error_code','UPDATE')
  AND NOT has_column_privilege('huahuo_admin','public.funasr_jobs','tianlai_error_code','SELECT')
  AND has_column_privilege('huahuo_scheduler','public.funasr_jobs','tianlai_error_code','SELECT')
  AND has_column_privilege('huahuo_api','public.funasr_jobs','tianlai_error_code','SELECT')
UNION ALL
SELECT 'asr_log_indexes', count(*)=3 FROM pg_index WHERE indisvalid AND indisready AND indexrelid IN (
  'public.asr_transcription_logs_finished'::regclass, 'public.asr_transcription_logs_resource_finished'::regclass,
  'public.funasr_jobs_allocation'::regclass
)
UNION ALL
SELECT 'no_business_foreign_keys', NOT EXISTS (
  SELECT 1 FROM pg_constraint WHERE contype='f' AND connamespace='public'::regnamespace
);
