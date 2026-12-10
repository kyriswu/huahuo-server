SELECT 'voiceprint_indexes' AS check_name,
  to_regclass('public.voiceprint_active_person_model') IS NOT NULL
    AND to_regclass('public.voiceprint_cleanup_due') IS NOT NULL AS ok
UNION ALL
SELECT 'voiceprint_api_grants',
  has_table_privilege('huahuo_api', 'public.voiceprint_templates', 'SELECT')
    AND has_table_privilege('huahuo_api', 'public.voiceprint_templates', 'INSERT')
    AND has_table_privilege('huahuo_api', 'public.voiceprint_templates', 'UPDATE')
    AND has_table_privilege('huahuo_api', 'public.voiceprint_templates', 'DELETE')
UNION ALL
SELECT 'voiceprint_worker_grants',
  has_table_privilege('huahuo_worker', 'public.voiceprint_templates', 'SELECT')
    AND has_table_privilege('huahuo_worker', 'public.voiceprint_templates', 'DELETE')
    AND has_column_privilege('huahuo_worker', 'public.voiceprint_templates', 'state', 'UPDATE')
    AND NOT has_table_privilege('huahuo_worker', 'public.voiceprint_templates', 'INSERT')
UNION ALL
SELECT 'funasr_derived_speaker_links',
  EXISTS (SELECT 1 FROM pg_attribute WHERE attrelid='public.funasr_jobs'::regclass
    AND attname='speaker_links' AND atttypid='jsonb'::regtype AND NOT attisdropped)
