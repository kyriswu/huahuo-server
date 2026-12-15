SELECT 'asr_recording_retry_permissions' AS check_name,
  has_column_privilege(current_user, 'public.tasks', 'external_state', 'SELECT')
  AND has_column_privilege(current_user, 'public.tasks', 'external_state', 'UPDATE')
  AND has_column_privilege(current_user, 'public.funasr_jobs', 'finished_at', 'SELECT') AS ok;
