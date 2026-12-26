SELECT 'asr_recording_retry_permissions' AS check_name,
  has_column_privilege('huahuo_worker', 'public.tasks', 'external_state', 'UPDATE')
  AND has_column_privilege('huahuo_api', 'public.tasks', 'error_code', 'SELECT')
  AND has_column_privilege('huahuo_api', 'public.funasr_jobs', 'finished_at', 'SELECT') AS ok;
