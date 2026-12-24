-- RDS can give the platform account extra effective rights. Check the grants
-- on the two application tables separately from the actual runtime login.
WITH admin_grants AS (
  SELECT c.oid AS table_id, g.grantee, g.privilege_type, g.is_grantable
  FROM pg_class c CROSS JOIN LATERAL aclexplode(c.relacl) g
  WHERE c.oid IN ('public.funasr_jobs'::regclass, 'public.asr_transcription_logs'::regclass)
    AND g.grantee IN (0, 'huahuo_admin'::regrole)
  UNION ALL
  SELECT a.attrelid, g.grantee, g.privilege_type, g.is_grantable
  FROM pg_attribute a CROSS JOIN LATERAL aclexplode(a.attacl) g
  WHERE a.attrelid IN ('public.funasr_jobs'::regclass, 'public.asr_transcription_logs'::regclass)
    AND a.attname='tianlai_error_code' AND NOT a.attisdropped AND g.grantee IN (0, 'huahuo_admin'::regrole)
)
SELECT 'tianlai_error_columns' AS check_name, count(*) = 2 AS ok
FROM pg_attribute WHERE attrelid IN ('public.funasr_jobs'::regclass, 'public.asr_transcription_logs'::regclass)
  AND attname='tianlai_error_code' AND atttypid='text'::regtype AND NOT attisdropped AND NOT attnotnull
UNION ALL
SELECT 'asr_error_access',
  has_column_privilege('huahuo_worker','public.funasr_jobs','tianlai_error_code','UPDATE')
  AND has_column_privilege('huahuo_admin','public.asr_transcription_logs','tianlai_error_code','SELECT')
  AND NOT EXISTS (SELECT 1 FROM admin_grants WHERE table_id='public.funasr_jobs'::regclass
    OR grantee=0 OR privilege_type<>'SELECT' OR is_grantable)
  AND has_column_privilege('huahuo_scheduler','public.funasr_jobs','tianlai_error_code','SELECT')
  AND has_column_privilege('huahuo_api','public.funasr_jobs','tianlai_error_code','SELECT')
  AND has_column_privilege('huahuo_worker','public.asr_transcription_logs','tianlai_error_code','INSERT')
  AND has_column_privilege('huahuo_api','public.asr_transcription_logs','tianlai_error_code','INSERT')
  AND has_column_privilege('huahuo_scheduler','public.asr_transcription_logs','tianlai_error_code','INSERT')
UNION ALL
SELECT 'asr_runtime_access', CASE WHEN current_user='huahuo_normal' THEN
  has_column_privilege('public.funasr_jobs','tianlai_error_code','SELECT')
  AND has_column_privilege('public.funasr_jobs','tianlai_error_code','UPDATE')
  AND has_column_privilege('public.asr_transcription_logs','tianlai_error_code','SELECT')
  AND has_column_privilege('public.asr_transcription_logs','tianlai_error_code','INSERT')
  AND NOT has_column_privilege('public.asr_transcription_logs','tianlai_error_code','UPDATE')
  AND NOT has_table_privilege('public.asr_transcription_logs','DELETE,TRUNCATE')
  ELSE true END
UNION ALL
SELECT 'asr_log_indexes', count(*)=3 FROM pg_index WHERE indisvalid AND indisready AND indexrelid IN (
  'public.asr_transcription_logs_finished'::regclass, 'public.asr_transcription_logs_resource_finished'::regclass,
  'public.funasr_jobs_allocation'::regclass
)
UNION ALL
SELECT 'no_business_foreign_keys', NOT EXISTS (
  SELECT 1 FROM pg_constraint WHERE contype='f' AND connamespace='public'::regnamespace
);
